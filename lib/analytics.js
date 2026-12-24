// Looking back over many sessions. Each saved session is boiled down once to a digest of some 20 kB
// (results, stints, stops, pace), kept in data/analytics; everything else is read from those.
// A digest is made again when the session was saved anew or VERSION changed.
//
// Nothing is filled in: a session that lacks something says so in `missing`, and a round that isn't
// saved here is listed as missing, not skipped quietly.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { list } from '../public/merge.js';
import { cleanLaps, fitTrend, lapStints, median, parseLap, setsOf } from '../public/stints.js';
import { causeOf, fail, plain, seldom } from './errors.js';
import { SETTLED } from './jolpica.js';
import { driversOf, fmtLap, lapsOf } from './laps.js';
import { Lru } from './telemetry.js';

export const VERSION = 3;
const ALL = 400;          // digests kept in memory
const SEASONS = 2;        // seasons fetched at the same time
const PATIENCE = 1500;    // ms a search waits for digests still to be made
const OVER = ['Finished', 'Finalised', 'Ends'];
const LONG_STOP = 60;     // s: longer than this is a repair or a red flag, not a stop to compare
const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const breathe = () => new Promise((r) => setImmediate(r));
const lower = (s) => String(s || '').toLowerCase();
export const COMPOUNDS = ['SOFT', 'MEDIUM', 'HARD', 'INTERMEDIATE', 'WET'];
const tyreWord = { SOFT: 'softs', MEDIUM: 'mediums', HARD: 'hards', INTERMEDIATE: 'intermediates', WET: 'wets' };

// ---------- one session ----------
export function digestOf({ id, info, state, history }) {
  const si = state?.SessionInfo;
  if (!si?.Name || !state.TimingData?.Lines) throw new Error('no timing in it');
  const type = si.Type === 'Race' ? 'race' : si.Type === 'Qualifying' ? 'qualifying' : 'practice', race = type === 'race';
  const entries = (Array.isArray(history?.entries) ? history.entries : []).filter((e) => e && typeof e === 'object');
  const lines = state.TimingData.Lines, app = state.TimingAppData?.Lines || {}, missing = [];
  const laps = lapsOf(state, entries), who = driversOf(state);
  // In qualifying the laps that aren't in or out laps are flat out one by one: no pace over a stint.
  const stintPace = type === 'qualifying' ? [] : cleanLaps(state, entries, { race });
  // What the whole field did in each lap (fuel burning off, a track getting quicker), so that a stint
  // can be held against it.
  const usual = {}, byLap = {}, felt = {};
  for (const s of stintPace) (usual[s.num] ||= []).push(...s.laps.map((p) => p.t));
  for (const s of stintPace) for (const p of s.laps) (byLap[p.lap] ||= []).push(p.t - median(usual[s.num]));
  for (const [lap, v] of Object.entries(byLap)) if (v.length >= 5) felt[lap] = median(v);

  // ---------- results ----------
  const parts = type === 'qualifying' ? list(state.TimingData.NoEntries).length || 3 : 0;
  let results = who.filter((d) => lines[d.num]).map((d) => {
    const l = lines[d.num], best = (laps[d.num] || []).find((r) => r.best);
    // F1's own best first: the history may have begun later than the session.
    const own = parseLap(l.BestLapTime?.Value) ?? (parts ? null : best?.secs ?? null);
    const q = parts ? Array.from({ length: parts }, (_, i) => r3(parseLap((l.BestLapTimes?.[i] ?? l.BestLapTimes?.[String(i)])?.Value))) : null;
    const secs = q?.some((v) => v != null) ? Math.min(...q.filter((v) => v != null)) : own;
    const out = Boolean(l.Retired || l.Stopped);
    return {
      ...d, pos: Number(l.Position) || null, laps: Number(l.NumberOfLaps) || 0, best: r3(secs), ...(q ? { q } : {}),
      ...(race ? { grid: Number(app[d.num]?.GridPos) || null, gap: typeof l.GapToLeader === 'string' && String(l.Position) !== '1' ? l.GapToLeader : '', out, stops: Number(l.NumberOfPitStops) || 0 } : {}),
    };
  });
  // Practice is ordered by best lap; the feed's own order isn't reliable there.
  if (type === 'practice') results = results.sort((a, b) => (a.best ?? 1e9) - (b.best ?? 1e9)).map((r, i) => ({ ...r, pos: r.best == null ? null : i + 1 }));
  if (!results.length) throw new Error('no drivers in it');

  // ---------- tyres ----------
  const driftOf = (p) => {
    const pts = (p?.laps || []).filter((x) => felt[x.lap] !== undefined).map((x) => [x.lap, x.t - felt[x.lap]]);
    return race && pts.length >= 8 ? r3(fitTrend(pts).slope) : null;
  };
  const stints = [], kindOf = {};
  for (const d of who) {
    const own = laps[d.num] || [], sets = app[d.num]?.Stints;
    const ranges = lapStints(sets, own.length ? own[own.length - 1].lap : Number(lines[d.num]?.NumberOfLaps) || 0, new Set(own.filter((r) => r.pit === 'in').map((r) => r.lap)), race);
    kindOf[d.num] = ranges;
    ranges.forEach((r, i) => {
      const p = stintPace.find((s) => s.num === d.num && s.stint === i + 1), f = p && p.laps.length >= 5 ? fitTrend(p.laps.map((x) => [x.age, x.t])) : null;
      stints.push({ num: d.num, stint: i + 1, compound: r.compound, fresh: r.fresh, from: r.from, to: r.to, startAge: Number(list(sets)[i]?.StartLaps) || 0, clean: p?.laps.length || 0, median: p ? r3(median(p.laps.map((x) => x.t))) : null, slope: f ? r3(f.slope) : null, drift: driftOf(p) });
    });
  }

  // ---------- stops ----------
  const stops = [];
  if (race) {
    const box = {};
    for (const [n, s] of Object.entries(state.PitStopSeries?.PitTimes || {})) for (const x of list(s)) if (x?.PitStop) (box[n] ||= []).push({ lap: Number(x.PitStop.Lap) || null, t: Date.parse(x.Timestamp), still: Number(x.PitStop.PitStopTime) || null, lane: Number(x.PitStop.PitLaneTime) || null });
    const lanes = {};
    for (const e of entries) if (e.k === 'pit') (lanes[e.n] ||= []).push({ lap: e.lap, t: e.t, lane: Number(e.dur) || null });
    for (const n of new Set([...Object.keys(box), ...Object.keys(lanes)])) {
      const all = (lanes[n] || []).map((x) => ({ ...x, still: null }));
      for (const b of box[n] || []) {
        // F1 often leaves the lap empty (20 of 28 in Melbourne 2026): then it's the stop at that time
        // that took as long in the pit lane.
        const hit = all.find((x) => (b.lap ? x.lap === b.lap : Math.abs(x.t - b.t) < 120000 && Math.abs(x.lane - b.lane) < 0.15));
        if (hit) { hit.still = b.still; hit.lane = b.lane ?? hit.lane; } else if (b.lap) all.push(b);
      }
      for (const s of all.sort((a, b) => a.lap - b.lap)) {
        const i = (kindOf[n] || []).findIndex((r) => Math.abs(r.to - s.lap) <= 1), row = (laps[n] || []).find((r) => r.lap === s.lap);
        stops.push({ num: n, lap: s.lap, lane: r3(s.lane), still: r3(s.still), from: kindOf[n]?.[i]?.compound || null, to: (i >= 0 && kindOf[n][i + 1]?.compound) || null, neutralised: Boolean(row?.neutralised) });
      }
    }
  }

  // ---------- pace ----------
  const own = who.map((d) => { const t = stintPace.filter((s) => s.num === d.num).flatMap((s) => s.laps.map((p) => p.t)); return { num: d.num, n: t.length, median: median(t) }; }).filter((x) => x.n >= 3);
  const field = median(own.map((x) => x.median));
  const pace = own.map((x) => ({ num: x.num, n: x.n, median: r3(x.median), gapPct: r3((x.median / field - 1) * 100) })).sort((a, b) => a.median - b.median);

  // The same per compound. A tyre is only used in a part of the race, so each lap is first held
  // against what the field did in that lap: otherwise the last tyre looks quick for the light car.
  const paceBy = {}, bestBy = {};
  for (const c of COMPOUNDS) {
    const each = race ? who.map((d) => { const t = stintPace.filter((s) => s.num === d.num && s.compound === c).flatMap((s) => s.laps.filter((p) => felt[p.lap] !== undefined).map((p) => p.t - felt[p.lap])); return { num: d.num, n: t.length, median: median(t) }; }).filter((x) => x.n >= 3) : [];
    const all = median(each.map((x) => x.median));
    if (each.length >= 3) paceBy[c] = each.map((x) => ({ num: x.num, n: x.n, gapPct: r3((x.median / all - 1) * 100) })).sort((a, b) => a.gapPct - b.gapPct);
    const top = who.flatMap((d) => { const r = (laps[d.num] || []).filter((x) => x.compound === c && x.secs != null && !x.deleted).reduce((a, x) => (a && a.secs <= x.secs ? a : x), null); return r ? [{ num: d.num, lap: r.lap, secs: r.secs, time: r.time, s: r.s, tyreAge: r.tyreAge }] : []; });
    if (top.length) bestBy[c] = top.sort((a, b) => a.secs - b.secs);
  }

  // ---------- the rest ----------
  const KIND = { 4: 'sc', 5: 'red', 6: 'vsc', 7: 'vsc' }, neutralised = { sc: 0, vsc: 0, red: 0 }, neutral = [];
  let was = null;
  for (const e of entries) {
    if (e.k !== 'ts') continue;
    const k = KIND[e.status] || null;
    if (k !== was && was) neutral[neutral.length - 1].to = e.lap || null;
    if (k && k !== was) { neutralised[k]++; neutral.push({ kind: k, from: e.lap || null, to: null }); }
    was = k;
  }
  const wx = entries.filter((e) => e.k === 'wx'), span = (k) => { const v = wx.map((e) => e[k]).filter(Number.isFinite); return v.length ? { min: Math.min(...v), max: Math.max(...v), median: r3(median(v)) } : null; };
  const best = Object.entries(laps).flatMap(([num, rows]) => rows.filter((r) => r.best).map((r) => ({ num, lap: r.lap, secs: r.secs, time: r.time, s: r.s, compound: r.compound, tyreAge: r.tyreAge }))).sort((a, b) => a.secs - b.secs);

  const lapEntries = entries.filter((e) => e.k === 'lap'), over = OVER.includes(state.SessionStatus?.Status);
  if (!over) missing.push('The session wasn\'t over when it was last saved.');
  if (!lapEntries.length) missing.push('No laps: the dashboard wasn\'t running, or F1 sent none.');
  else if (race && Math.min(...lapEntries.map((e) => e.lap)) > 2) missing.push(`Laps before lap ${Math.min(...lapEntries.map((e) => e.lap))} are missing.`);
  if (!Object.keys(app).length) missing.push('No tyres.');
  if (race && stops.length && !stops.some((s) => s.still != null)) missing.push('No times standing still at the stops, only in the pit lane.');
  return {
    version: VERSION, id, savedAt: info.savedAt || null,
    session: { name: info.name || si.Name, code: info.code || '', type, year: info.year ?? null, round: info.round ?? null, circuit: info.circuit || '', meeting: info.meeting || '', start: info.start || null, laps: Number(state.LapCount?.TotalLaps) || null },
    over, complete: !missing.length, missing, results, stints, stops, neutralised, neutral, best, bestBy, pace, paceBy,
    fieldMedian: r3(field), weather: wx.length ? { air: span('air'), track: span('track'), rain: wx.some((e) => e.rain === true) } : null,
  };
}

// ---------- all of them ----------
export class Digests {
  constructor({ archive, dir, log = () => {} }) {
    Object.assign(this, { archive, dir, log, rarely: seldom(log) });
    this.mem = new Lru(ALL);  // id → digest
    this.bad = new Lru(ALL);  // id → { savedAt, why }
    this.jobs = new Map();    // id → digest being made
    this.turn = Promise.resolve();
    this.swept = false;
  }
  file(id) { return path.join(this.dir, `${crypto.createHash('sha1').update(id).digest('hex').slice(0, 20)}.json`); }
  good(d, s) { return d?.version === VERSION && d.id === s.id && d.savedAt === (s.savedAt || null); }

  // The digest of a session from the list, or a rejection saying why there is none.
  get(s) {
    const hit = this.mem.get(s.id);
    if (this.good(hit, s)) return Promise.resolve(hit);
    const bad = this.bad.get(s.id);
    if (bad && bad.savedAt === s.savedAt) return Promise.reject(new Error(bad.why));
    if (!this.jobs.has(s.id)) {
      const job = this.turn.then(() => this.make(s)).finally(() => this.jobs.delete(s.id));
      this.turn = job.catch(() => {});
      this.jobs.set(s.id, job);
    }
    return this.jobs.get(s.id);
  }

  async make(s) {
    await breathe(); // the live feed goes first
    try {
      const d = JSON.parse(await fs.readFile(this.file(s.id), 'utf8'));
      if (this.good(d, s)) return this.mem.set(s.id, d);
    } catch (e) { if (e.code !== 'ENOENT') this.rarely(`history: a kept digest can't be read (${e.code || 'damaged'}); it is made again`); }
    let d;
    try {
      const x = await this.archive.load(s.id);
      await breathe();
      d = digestOf(x);
      d.savedAt = s.savedAt || null;
    } catch (e) {
      const why = e instanceof SyntaxError ? 'its files are damaged' : e.code === 'ENOENT' ? 'files are missing' : plain(e, 'its files can\'t be read');
      this.bad.set(s.id, { savedAt: s.savedAt, why });
      this.log(`history: ${s.id} left out: ${why}${why === e.message ? '' : ` (${causeOf(e)})`}`);
      throw new Error(why);
    }
    this.mem.set(s.id, d);
    try {
      await fs.mkdir(this.dir, { recursive: true });
      const file = this.file(s.id);
      await fs.writeFile(`${file}.tmp`, JSON.stringify(d));
      await fs.rename(`${file}.tmp`, file);
    } catch (e) { this.rarely(`history: digests can't be kept in ${this.dir} (${e.code || e.message}); each is made again after a restart`); }
    return d;
  }

  // Digests of these sessions as far as they are there after `patience` ms:
  // { digests: Map id → digest, missing: [{ id, why }], pending }.
  async all(sessions, patience = Infinity) {
    const digests = new Map(), missing = [];
    let left = sessions.length;
    const work = Promise.all(sessions.map((s) => this.get(s).then((d) => { digests.set(s.id, d); }, (e) => { missing.push({ id: s.id, why: e.message }); }).finally(() => { left--; })));
    if (patience === Infinity) await work;
    else { let t; await Promise.race([work, new Promise((r) => { t = setTimeout(r, patience); })]); clearTimeout(t); }
    this.sweep(sessions.length ? sessions : null);
    return { digests: new Map(digests), missing: [...missing], pending: left };
  }

  // Digests of sessions that are gone, once per start.
  async sweep(sessions) {
    if (this.swept || !sessions) return;
    this.swept = true;
    const keep = new Set((await this.archive.list().catch(() => sessions)).map((s) => path.basename(this.file(s.id))));
    for (const f of await fs.readdir(this.dir).catch(() => [])) if (/^[0-9a-f]{20}\.json(?:\.tmp)?$/.test(f) && !keep.has(f)) await fs.rm(path.join(this.dir, f), { force: true }).catch(() => {});
  }
}

// ---------- questions over many sessions ----------
export const METRICS = {
  quali: { code: ['Q', 'SQ'], unit: '%', label: 'Gap to the fastest lap of the session' },
  race: { code: ['R', 'S'], unit: '%', label: 'Median clean lap against the field\'s' },
  pits: { code: ['R'], unit: 's', label: 'Time standing still' },
  tyres: { code: ['R', 'S'], unit: 's/lap', label: 'Lap time lost per lap of a stint, against the field' },
};

// What a digest says about each driver for a metric: [{ num, value, n, note }], or a reason why not.
export function valuesOf(metric, d, compound = null) {
  if (compound && metric === 'quali') {
    const v = d.bestBy[compound] || [];
    return v.length ? v.map((b) => ({ num: b.num, value: (b.secs / v[0].secs - 1) * 100, n: 1, note: `lap ${b.lap}` })) : `no lap times on ${tyreWord[compound]}`;
  }
  if (compound && metric === 'race') return d.paceBy[compound]?.map((p) => ({ num: p.num, value: p.gapPct, n: p.n, note: `${p.n} clean laps` })) || `too few clean laps on ${tyreWord[compound]}`;
  if (metric === 'quali') {
    const fastest = Math.min(...d.results.map((r) => r.best).filter((v) => v > 0));
    if (!Number.isFinite(fastest)) return 'no lap times';
    return d.results.flatMap((r) => {
      const i = r.q ? r.q.findLastIndex((v) => v != null) : -1, t = i >= 0 ? r.q[i] : r.best;
      return t > 0 ? [{ num: r.num, value: (t / fastest - 1) * 100, n: 1, note: i >= 0 ? `${d.session.code === 'SQ' ? 'SQ' : 'Q'}${i + 1}` : '' }] : [];
    });
  }
  if (metric === 'race') return d.pace.length >= 3 ? d.pace.map((p) => ({ num: p.num, value: p.gapPct, n: p.n, note: `${p.n} clean laps` })) : 'too few clean laps';
  if (metric === 'pits') {
    const s = d.stops.filter((x) => x.still > 0 && x.still < LONG_STOP);
    if (!s.length) return d.stops.length ? 'only pit lane times, not the time standing still' : 'no stops';
    return [...new Set(s.map((x) => x.num))].map((num) => { const t = s.filter((x) => x.num === num).map((x) => x.still); return { num, value: median(t), n: t.length, note: `${t.length} ${t.length === 1 ? 'stop' : 'stops'}` }; });
  }
  // `drift` is already against the field: what is left is the tyres, and how hard they were used.
  const s = d.stints.filter((x) => x.drift != null && (!compound || x.compound === compound));
  if (s.length < 5) return `too few long stints${compound ? ` on ${tyreWord[compound]}` : ''}`;
  // On one compound: against the others on it, as a hard tyre always does better than the field's mix.
  const usual = compound ? median(s.map((x) => x.drift)) : 0;
  return [...new Set(s.map((x) => x.num))].map((num) => {
    const mine = s.filter((x) => x.num === num), n = mine.reduce((a, x) => a + x.clean, 0);
    return { num, value: mine.reduce((a, x) => a + (x.drift - usual) * x.clean, 0) / n, n, note: `${mine.length} ${mine.length === 1 ? 'stint' : 'stints'}` };
  });
}

// What the first ten did about tyres in one race, from its digest. Everyone who drove nine tenths of
// the winner's distance is classified, parked after the flag or not.
const TOP = 10;
export function strategiesOf(d) {
  const first = d.results.find((r) => r.pos === 1), full = first?.laps || 0;
  return d.results.filter((r) => r.pos && r.pos <= TOP && r.laps && r.laps >= Math.floor(full * 0.9)).sort((a, b) => a.pos - b.pos).map((r) => {
    const stints = setsOf(d.stints.filter((s) => s.num === r.num && s.to > s.from)).map((s) => ({ compound: s.compound || null, from: s.from + 1, to: Math.min(s.to, r.laps), laps: Math.min(s.to, r.laps) - s.from, startAge: s.startAge, fresh: s.fresh })).filter((s) => s.laps > 0);
    // F1 sometimes leaves a compound out, or the count of laps stops short: then it isn't one to count.
    const known = stints.length > 0 && stints.every((s) => COMPOUNDS.includes(s.compound)) && r.laps - stints[stints.length - 1].to <= 1;
    return { pos: r.pos, tla: r.tla, name: r.name, team: r.team, color: r.color, laps: r.laps, stops: known ? stints.length - 1 : null, strategy: known ? stints.map((s) => s.compound).join('-') : null, stints };
  });
}

export function statsOf(points, possible) {
  const v = points.map((p) => p.value), n = v.length, mean = n ? v.reduce((a, x) => a + x, 0) / n : null;
  const f = n >= 4 ? fitTrend(points.map((p) => [p.round, p.value])) : null;
  return {
    n, median: r3(median(v)), mean: r3(mean), stdev: n > 1 ? r3(Math.sqrt(v.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1))) : null, best: n ? r3(Math.min(...v)) : null,
    trendPerRound: f ? r3(f.slope) : null, trendP: null, coverage: possible ? r3(n / possible) : null,
  };
}

export class History {
  // getRaces() is the calendar the server has; it says which rounds there were.
  constructor({ archive, dir, log, getRaces, jolpica }) {
    Object.assign(this, { archive, getRaces, jolpica });
    this.digests = new Digests({ archive, dir, log });
    this.seasons = new Map(); // year → { at, promise }
    this.jobs = 0; this.queue = []; // seasons being fetched, and those waiting
  }

  async session(id) {
    let ok;
    try { ok = this.archive.resolve(id).id; } catch { throw fail(400, 'That isn\'t a session.'); }
    const s = (await this.archive.list()).find((x) => x.id === ok);
    if (!s) throw fail(404, 'This session isn\'t saved here.');
    try { return await this.digests.get(s); } catch (e) { throw fail(404, `Nothing can be read from this session: ${e.message}.`); }
  }

  async search({ season, event, driver, team, code, compound = null, q, limit, offset }) {
    const all = await this.archive.list();
    const { digests, missing, pending } = await this.digests.all(all, PATIENCE);
    const row = (s) => {
      const d = digests.get(s.id), bad = missing.find((m) => m.id === s.id);
      return {
        id: s.id, year: s.year ?? null, round: s.round ?? null, circuit: s.circuit || '', meeting: s.meeting || '', code: s.code || '', name: s.name || '', start: s.start || null, recorded: Boolean(s.recorded),
        drivers: d ? d.results.map((r) => r.tla) : [], teams: d ? [...new Set(d.results.map((r) => r.team).filter(Boolean))] : [],
        complete: Boolean(d?.complete), missing: d ? d.missing : [bad ? `Can't be read: ${bad.why}.` : 'Still being looked through.'],
      };
    };
    const rows = all.map(row), people = new Map(), names = new Map();
    for (const d of digests.values()) for (const r of d.results) if (r.tla && !people.has(r.tla)) { people.set(r.tla, r.name); names.set(r.tla, lower(r.name)); }
    // Who ran it matters: with a driver or team asked for as well, it's their tyres that count.
    const ran = (r) => { const d = digests.get(r.id); if (!d) return false; const who = new Set(d.results.filter((x) => (!driver || x.tla === driver.toUpperCase()) && (!team || lower(x.team) === lower(team))).map((x) => x.num)); return d.stints.some((s) => s.compound === compound && s.to > s.from && who.has(s.num)); };
    const words = lower(q).split(/\s+/).filter(Boolean);
    const hit = rows.filter((r) => (!season || r.year === season) && (!event || [r.meeting, r.circuit].some((x) => lower(x) === lower(event)))
      && (!driver || r.drivers.includes(driver.toUpperCase())) && (!team || r.teams.some((t) => lower(t) === lower(team))) && (!code || lower(r.code) === lower(code)) && (!compound || ran(r))
      && words.every((w) => lower(`${r.meeting} ${r.circuit} ${r.name} ${r.code} ${r.year} ${r.teams.join(' ')} ${r.drivers.join(' ')}`).includes(w) || r.drivers.some((t) => names.get(t)?.includes(w))));
    const uniq = (a) => [...new Set(a.filter((x) => x != null && x !== ''))];
    return {
      total: hit.length, sessions: hit.slice(offset, offset + limit), pending,
      facets: {
        seasons: uniq(rows.map((r) => r.year)).sort((a, b) => b - a), events: uniq(rows.map((r) => r.meeting || r.circuit)).sort(), codes: uniq(rows.map((r) => r.code)).sort(),
        drivers: [...people].map(([tla, name]) => ({ tla, name })).sort((a, b) => a.tla.localeCompare(b.tla)), teams: uniq(rows.flatMap((r) => r.teams)).sort(),
        compounds: COMPOUNDS.filter((c) => [...digests.values()].some((d) => d.stints.some((s) => s.compound === c && s.to > s.from))),
      },
    };
  }

  // Rounds of a season that are over, by the calendar if the server has it.
  roundsOf(year, saved) {
    const cal = (this.getRaces() || []).filter((r) => r.season === year);
    if (cal.length) return cal.filter((r) => Date.parse(r.sessions?.at(-1)?.start) + 2 * 3600000 < Date.now()).map((r) => r.round);
    const last = Math.max(0, ...saved.map((s) => s.round || 0));
    return Array.from({ length: last }, (_, i) => i + 1);
  }

  async trends({ metric, season, drivers, teams, code, compound = null }) {
    if (compound && metric === 'pits') throw fail(400, 'Time standing still doesn\'t depend on the tyres: leave "compound" out.');
    const m = METRICS[metric];
    code ||= m.code[0];
    if (!m.code.includes(code)) throw fail(400, `"${metric}" is read from ${m.code.join(' or ')} sessions.`);
    const list = await this.archive.list();
    season ||= Math.max(0, ...list.filter((s) => s.code === code && s.round).map((s) => s.year || 0)) || new Date().getUTCFullYear();
    const saved = list.filter((s) => s.year === season && s.code === code && s.round);
    const { digests, missing: bad } = await this.digests.all(saved);
    const rounds = [...new Set([...this.roundsOf(season, saved), ...saved.map((s) => s.round)])].sort((a, b) => a - b);
    const missing = [], used = [], byTeam = Array.isArray(teams), series = new Map();
    for (const round of rounds) {
      const s = saved.find((x) => x.round === round), d = s && digests.get(s.id);
      if (!d) {
        // Not every round has a sprint: a round without one isn't missing.
        if (s || !['S', 'SQ'].includes(code)) missing.push({ round, why: s ? bad.find((b) => b.id === s.id)?.why || 'can\'t be read' : 'not saved here' });
        continue;
      }
      const values = valuesOf(metric, d, compound);
      if (typeof values === 'string') { missing.push({ round, why: values }); continue; }
      used.push(round);
      const at = { x: `R${String(round).padStart(2, '0')}`, id: s.id, round };
      const people = new Map(d.results.map((r) => [r.num, r]));
      const add = (key, label, color, p) => { if (!series.has(key)) series.set(key, { key, label, color, points: [] }); const x = series.get(key); x.label = label; x.color = color || x.color; x.points.push({ ...at, ...p, value: r3(p.value) }); };
      if (!byTeam) { for (const v of values) { const r = people.get(v.num); if (r) add(r.tla, r.name || r.tla, r.color, { value: v.value, n: v.n, note: v.note }); } continue; }
      const cars = new Map();
      for (const v of values) { const r = people.get(v.num); if (r?.team) cars.set(r.team, [...(cars.get(r.team) || []), { ...v, r }]); }
      for (const [team, v] of cars) {
        // In qualifying the quicker of the two shows the car; elsewhere what both did counts.
        const best = v.reduce((a, b) => (b.value < a.value ? b : a));
        add(team, team, v[0].r.color, metric === 'quali' ? { value: best.value, n: v.length, note: best.r.tla } : { value: v.reduce((a, x) => a + x.value, 0) / v.length, n: v.reduce((a, x) => a + x.n, 0), note: v.map((x) => x.r.tla).join(' + ') });
      }
    }
    let out = [...series.values()];
    const want = byTeam ? teams.map(lower) : drivers?.map((x) => x.toUpperCase());
    if (want?.length) out = out.filter((s) => want.includes(byTeam ? lower(s.key) : s.key));
    const summary = out.map((s) => ({ key: s.key, ...statsOf(s.points, used.length) })).sort((a, b) => a.median - b.median);
    out.sort((a, b) => summary.findIndex((s) => s.key === a.key) - summary.findIndex((s) => s.key === b.key));
    const notes = [];
    if (missing.length) notes.push(`${missing.length} of ${rounds.length} rounds are missing here, so this isn't the whole season.`);
    if (used.length < 4) notes.push('A trend needs four rounds or more.');
    if (compound) notes.push({ quali: `Each driver's best lap on ${tyreWord[compound]}, whichever part it was in, against the best lap on them. The track usually gets quicker from part to part.`, race: `Only clean laps on ${tyreWord[compound]}, each held against what the field did in that lap. How old the tyres were still counts.`, tyres: `Only stints on ${tyreWord[compound]}, against the usual stint on them. Derived from lap times: F1 sends no tyre wear.` }[metric]);
    else if (metric === 'quali') notes.push('Measured in the last part each driver ran in, against the fastest lap of the session. The track usually gets quicker from part to part.');
    else if (metric === 'race') notes.push('Clean laps only: no first lap, stops, safety cars or laps far off. Traffic and strategy still count.');
    else if (metric === 'tyres') notes.push('Derived from lap times: below zero, the laps got slower less quickly than the field\'s. F1 sends no tyre wear.');
    return { metric, compound, label: m.label, unit: m.unit, lowerIsBetter: true, season, code, by: byTeam ? 'team' : 'driver', series: out, summary, source: { sessions: used.length, rounds: used.length, missing }, notes };
  }

  // The best lap of every driver, year by year, at one circuit.
  // How races at a circuit were driven over the years: tyres and stops of the first ten.
  async strategies({ circuit, code = 'R', compound = null }) {
    if (!['R', 'S'].includes(code)) throw fail(400, '"code" must be R (races) or S (sprints).');
    const saved = (await this.archive.list()).filter((s) => s.code === code && s.year), circuits = [...new Set(saved.map((s) => s.circuit).filter(Boolean))].sort();
    const mine = saved.filter((s) => circuit && lower(s.circuit) === lower(circuit)), { digests, missing: bad } = await this.digests.all(mine);
    const years = [], missing = bad.map((b) => { const s = mine.find((x) => x.id === b.id); return { id: b.id, year: s.year, why: b.why }; });
    for (const s of mine) {
      const d = digests.get(s.id), skip = (why) => missing.push({ id: s.id, year: s.year, why });
      if (!d) continue;
      if (!d.over) { skip('it wasn\'t over when it was last saved'); continue; }
      const all = strategiesOf(d), drivers = compound ? all.filter((x) => x.stints.some((r) => r.compound === compound)) : all;
      if (!all.some((x) => x.strategy)) { skip('no tyres in it'); continue; }
      const w = d.results.find((r) => r.pos === 1);
      years.push({
        year: s.year, round: s.round ?? null, id: s.id, meeting: s.meeting || '', raceLaps: d.session.laps, rain: d.weather?.rain ?? null, complete: d.complete, missing: d.missing,
        neutralised: d.neutralised, neutral: d.neutral, winner: w ? { tla: w.tla, name: w.name, team: w.team, color: w.color } : null, drivers,
      });
    }
    years.sort((a, b) => b.year - a.year || (b.round || 0) - (a.round || 0));
    missing.sort((a, b) => b.year - a.year);
    const count = (v) => [...v.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map())].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    const known = years.flatMap((y) => y.drivers.filter((x) => x.strategy)), sets = known.flatMap((x) => x.stints), unknown = years.reduce((n, y) => n + y.drivers.length, 0) - known.length;
    const notes = [];
    if (known.length) notes.push('The first ten as live timing left them: penalties given later aren\'t in it.');
    if (known.length) notes.push('A stop here is a change of tyres, also one under a red flag. A stint ends at the flag too, so the last one can be shorter than the tyre would have lasted.');
    if (unknown) notes.push(`${unknown} ${unknown === 1 ? 'driver\'s tyres aren\'t' : 'drivers\' tyres aren\'t'} fully known; they are listed, but not counted.`);
    if (years.length && years.length < 3) notes.push(`${years.length === 1 ? 'One year is' : 'Two years are'} saved here: that shows what was done, not what usually is.`);
    if (years.some((y) => y.neutralised.sc + y.neutralised.vsc + y.neutralised.red)) notes.push('Races with a safety car, VSC or red flag are counted as they went: such a stop is often made because it is cheap.');
    return {
      circuit: mine[0]?.circuit || circuit || null, code, compound, circuits, years, missing, notes,
      summary: {
        years: years.length, drivers: known.length, unknown,
        byYear: years.map((y) => { const c = count(y.drivers.filter((x) => x.strategy).map((x) => x.strategy)), of = c.reduce((a, x) => a + x[1], 0), top = c.filter((x) => x[1] === c[0][1] && (x[1] > 1 || of === 1)); return { year: y.year, id: y.id, strategies: top.map((x) => x[0]), n: top[0]?.[1] || 0, of }; }),
        stops: count(known.map((x) => x.stops)).sort((a, b) => a[0] - b[0]).map(([stops, n]) => ({ stops, n, share: r3(n / known.length) })),
        stints: COMPOUNDS.map((c) => { const v = sets.filter((s) => s.compound === c).map((s) => s.laps); return { compound: c, n: v.length, median: median(v), min: v.length ? Math.min(...v) : null, max: v.length ? Math.max(...v) : null }; }).filter((x) => x.n),
      },
    };
  }

  async laps({ circuit, code = 'Q', compound = null }) {
    const list = (await this.archive.list()).filter((s) => s.code === code && s.round);
    const circuits = [...new Set(list.map((s) => s.circuit))].sort();
    if (!circuit) return { circuit: null, code, compound, circuits, years: [], missing: [] };
    const mine = list.filter((s) => lower(s.circuit) === lower(circuit));
    const { digests, missing } = await this.digests.all(mine);
    const years = mine.filter((s) => digests.has(s.id)).map((s) => {
      const d = digests.get(s.id), lapOf = new Map((compound ? d.bestBy[compound] || [] : d.best).map((b) => [b.num, b]));
      return {
        year: s.year, round: s.round, id: s.id, rain: d.weather?.rain ?? null,
        drivers: compound ? d.results.flatMap((r) => { const b = lapOf.get(r.num); return b ? [{ tla: r.tla, name: r.name, team: r.team, color: r.color, secs: b.secs, time: fmtLap(b.secs), lap: b.lap, s: b.s, compound }] : []; }).sort((a, b) => a.secs - b.secs) : d.results.filter((r) => r.best).map((r) => { const b = lapOf.get(r.num), same = b && Math.abs(b.secs - r.best) < 0.0015; return { tla: r.tla, name: r.name, team: r.team, color: r.color, secs: r.best, time: fmtLap(r.best), lap: same ? b.lap : null, s: same ? b.s : null, compound: same ? b.compound : null }; }).sort((a, b) => a.secs - b.secs),
      };
    }).sort((a, b) => b.year - a.year);
    return { circuit: mine[0]?.circuit || circuit, code, compound, circuits, years, missing };
  }

  // ---------- a season's results (Jolpica) ----------
  // From every finished round's race, qualifying and sprint, one after the other. Settled rounds are
  // kept on disk for a week, so only the first time takes long (some 20 s). Shared, for half an hour.
  season(year) {
    const hit = this.seasons.get(year);
    if (hit && Date.now() - hit.at < 30 * 60000) return hit.promise;
    const entry = { at: Date.now() };
    entry.promise = this.loadSeason(year, entry);
    this.seasons.set(year, entry);
    if (this.seasons.size > 20) this.seasons.delete(this.seasons.keys().next().value);
    entry.promise.catch(() => { if (this.seasons.get(year) === entry) this.seasons.delete(year); });
    return entry.promise;
  }
  // At most two at a time, in the room Jolpica's limit leaves for it.
  async loadSeason(year, entry) {
    let room;
    try { room = await this.jolpica.book?.(year); }
    catch (e) { throw fail(503, `Too many seasons were asked for: Jolpica allows 500 requests an hour, and a season takes some 60. Seasons fetched before still work; try this one again in about ${e.minutes || 60} ${e.minutes === 1 ? 'minute' : 'minutes'}.`); }
    try {
      while (this.jobs >= SEASONS) await new Promise((r) => this.queue.push(r));
      this.jobs++;
      try { return await this.readSeason(year, entry, room); } finally { this.jobs--; this.queue.shift()?.(); }
    } finally { this.jolpica.release?.(room); }
  }
  async readSeason(year, entry, room) {
    const down = (e) => fail(502, `The results couldn't be fetched (${plain(e, 'the log says why')}). Try again in a while.`);
    const cal = await this.jolpica.season(year, room).catch((e) => { throw down(e); });
    const done = cal.races.filter((r) => r.done), rounds = [], missing = [];
    for (const r of done) {
      const ttl = r === done[done.length - 1] ? 30 * 60000 : SETTLED, gone = [];
      const get = async (kind, what) => { try { const x = (await this.jolpica.results(year, r.round, kind, ttl, room)).rows; if (!x.length) gone.push(what); return x; } catch { gone.push(what); return []; } };
      const race = await get('race', 'race'), quali = await get('qualifying', 'qualifying'), sprint = r.hasSprint ? await get('sprint', 'sprint') : [];
      if (gone.length) missing.push({ round: r.round, why: `no ${gone.join(' and ')} results` });
      if (race.length || quali.length) rounds.push({ round: r.round, race, quali, sprint });
    }
    if (done.length && !rounds.length) throw fail(502, 'No round of this season could be fetched. Try again in a while.');
    if (missing.length) entry.at = Date.now() - 28 * 60000; // look again in two minutes
    return { season: year, rounds: rounds.length, finished: done.length, planned: cal.races.length, ...seasonStats(rounds), source: 'Jolpica', missing };
  }
}

// rounds: [{ race, quali, sprint }] with rows as Jolpica.results() gives them.
export function seasonStats(rounds) {
  const drivers = new Map(), teams = new Map();
  const of = (map, key, first) => { if (!map.has(key)) map.set(key, { ...first, starts: 0, wins: 0, podiums: 0, poles: 0, points: 0, dnfs: 0, grid: [], finish: [], gaps: [] }); return map.get(key); };
  for (const rd of rounds) {
    const time = (r) => [r.q3, r.q2, r.q1].map(parseLap).find((v) => v > 0);
    const fastest = Math.min(...rd.quali.flatMap((r) => [r.q1, r.q2, r.q3].map(parseLap)).filter((v) => v > 0));
    const each = (r) => (r.code || r.name ? [of(drivers, r.code || r.name, { code: r.code || '', name: r.name }), ...(r.team ? [of(teams, r.team, { name: r.team })] : [])] : []);
    for (const r of rd.quali) for (const x of each(r)) {
      if (r.pos === 1) x.poles++;
      if (time(r) && Number.isFinite(fastest)) x.gaps.push((time(r) / fastest - 1) * 100);
      if (r.team && x.code !== undefined) x.team = r.team;
    }
    for (const r of rd.race) for (const x of each(r)) {
      x.points += r.points || 0;
      if (r.team && x.code !== undefined) x.team = r.team;
      if (/^[WF]$/.test(r.posText)) continue; // didn't start, or didn't qualify
      const placed = /^\d+$/.test(r.posText);
      x.starts++;
      if (!placed) x.dnfs++; else { x.finish.push(r.pos); if (r.pos === 1) x.wins++; if (r.pos <= 3) x.podiums++; }
      if (r.grid > 0) x.grid.push(r.grid);
    }
    for (const r of rd.sprint) for (const x of each(r)) x.points += r.points || 0;
  }
  const avg = (a) => (a.length ? Math.round((a.reduce((n, v) => n + v, 0) / a.length) * 100) / 100 : null);
  const out = (map) => [...map.values()].map(({ grid, finish, gaps, ...x }) => ({ ...x, points: Math.round(x.points * 100) / 100, avgGrid: avg(grid), avgFinish: avg(finish), bestFinish: finish.length ? Math.min(...finish) : null, qualiGapMedianPct: r3(median(gaps)) }))
    .sort((a, b) => b.points - a.points || b.wins - a.wins || (a.avgFinish ?? 99) - (b.avgFinish ?? 99));
  return { drivers: out(drivers), teams: out(teams) };
}
