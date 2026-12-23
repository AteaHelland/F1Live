// Comparing laps: which laps there are, and the telemetry of up to six of them side by side.
import { fail } from './errors.js';
import { driversOf, lapsOf } from './laps.js';
import { MAX_GAP, deltaOf, lineUp, medianOf, resample, shapeLap } from './telemetry.js';

const MAX_SEL = 6, MAX_SESSIONS = 2;
const ENOUGH = 0.5;       // a lap with less than half its telemetry isn't worth showing
const LOOK = MAX_GAP + 500;

// "<session id>~<car>~<lap|best>"
export function parseSel(s) {
  const m = typeof s === 'string' && s.length < 200 ? /^(.+)~(\d{1,3})~(best|[1-9]\d{0,2})$/.exec(s) : null;
  if (!m) throw fail(400, 'A lap is given as <session>~<car number>~<lap number or best>.');
  return { key: s, id: m[1], num: String(Number(m[2])), lap: m[3] === 'best' ? 'best' : Number(m[3]) };
}

export class Compare {
  // sessions.get(id) → { id, key, session, state, entries, recorded, folder }; `live` has the samples of the
  // session that is on, `recorded` those of recordings.
  constructor({ sessions, live, recorded, demo = false }) { Object.assign(this, { sessions, live, recorded, demo }); }

  // Where the samples of these laps are: in memory for the session that is on, as far as that goes
  // back, else in the recording. One list of [store, …] per call, best first.
  async stores(s, want = []) {
    const out = [], has = (st) => want.length > 0 && want.every((w) => st.covered(w.num, w.t - w.secs * 1000, w.t) >= 0.9);
    if (s.key && s.key === this.live.key && this.live.seen) out.push(this.live);
    if (out.length && has(out[0])) return out;
    if (!this.demo && s.recorded) {
      const st = await this.recorded.store(s.folder || s.id, has).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
      if (st) out.push(st);
    }
    return out;
  }

  static better(stores, w) {
    let best = null, most = 0;
    for (const st of stores) { const c = st.covered(w.num, w.t - w.secs * 1000, w.t); if (c > most) { most = c; best = st; } }
    return most >= ENOUGH ? best : null;
  }

  async laps(id) {
    const s = await this.sessions.get(id);
    const all = lapsOf(s.state, s.entries);
    const timed = Object.entries(all).flatMap(([num, rows]) => rows.filter((r) => r.secs != null).map((r) => ({ num, t: r.end, secs: r.secs })));
    const stores = await this.stores(s, timed.slice(-20));
    let yes = 0, n = 0;
    for (const [num, rows] of Object.entries(all)) {
      for (const r of rows) {
        r.telemetry = r.secs != null && Compare.better(stores, { num, t: r.end, secs: r.secs }) !== null;
        if (r.secs == null || r.pit) continue; // a car in its garage sends nothing
        n++;
        if (r.telemetry) yes++;
      }
    }
    const telemetry = !yes ? 'no' : yes >= n * 0.95 ? 'yes' : 'partial';
    return { id: s.id, session: s.session, telemetry, telemetryNote: this.why(s, stores, telemetry), drivers: driversOf(s.state), laps: all };
  }

  why(s, stores, telemetry) {
    if (telemetry === 'yes') return null;
    const live = s.key && s.key === this.live.key;
    if (telemetry === 'partial') return live && !s.recorded ? 'Telemetry begins when the dashboard connected.' : 'Some laps have no car telemetry in the recording.';
    if (stores.length) return 'This session was recorded without car telemetry: that needs an F1 TV token.';
    if (this.demo) return 'No laps with telemetry yet: the demo keeps it from when it started.';
    if (live) return 'No car telemetry in the feed: that needs an F1 TV token.';
    return 'There is no recording of this session, so only lap and sector times can be compared.';
  }

  async telemetry(refSel, withSel, points = 400) {
    const sels = [refSel, ...withSel].map(parseSel);
    if (sels.length < 2 || sels.length > MAX_SEL) throw fail(400, `Pick 2 to ${MAX_SEL} laps to compare.`);
    if (new Set(sels.map((x) => x.key)).size < sels.length) throw fail(400, 'The same lap is picked twice.');
    const ids = [...new Set(sels.map((x) => x.id))];
    if (ids.length > MAX_SESSIONS) throw fail(400, `Laps can come from ${MAX_SESSIONS} different sessions at most.`);
    const by = new Map();
    for (const id of ids) { const s = await this.sessions.get(id); by.set(id, { s, laps: lapsOf(s.state, s.entries), drivers: driversOf(s.state) }); }
    const picks = sels.map((sel) => {
      const x = by.get(sel.id), rows = Object.hasOwn(x.laps, sel.num) ? x.laps[sel.num] : [];
      const row = sel.lap === 'best' ? rows.find((r) => r.best) : rows.find((r) => r.lap === sel.lap);
      const driver = x.drivers.find((d) => d.num === sel.num) || { num: sel.num, tla: sel.num, color: null };
      if (!row) throw fail(404, sel.lap === 'best' ? `${driver.tla} has no lap time in this session.` : `Lap ${sel.lap} of ${driver.tla} isn't in this session.`);
      return { sel, s: x.s, row, driver };
    });

    const notes = [], note = (level, text) => { if (!notes.some((n) => n.text === text)) notes.push({ level, text }); };
    const where = (p) => (ids.length > 1 ? ` (${p.s.session.year ?? ''} ${p.s.session.code || p.s.session.name || ''})`.replace('( ', '(') : '');
    const nameOf = (p) => `${p.driver.tla} lap ${p.row.lap}${where(p)}`;
    const circuits = new Set(ids.map((id) => circuitKey(by.get(id).s)));
    let compatible = circuits.size === 1;
    if (!compatible) note('warn', 'These laps are from different circuits. Their telemetry can\'t be laid over each other; lap times can only be compared as they are.');
    else if (ids.length > 1 && new Set(ids.map((id) => by.get(id).s.session.year)).size > 1) note('info', 'The laps are from different seasons: the cars, the tyres and sometimes the track differ.');

    // The samples, and each lap's shape. Laps without a hole say how long the lap is; that fills in
    // how far a car went where another lap has one.
    for (const [id, x] of by) {
      const want = picks.filter((p) => p.sel.id === id && p.row.secs != null).map((p) => ({ num: p.sel.num, t: p.row.end, secs: p.row.secs }));
      x.stores = await this.stores(x.s, want);
    }
    for (const p of picks) {
      const w = { num: p.sel.num, t: p.row.end, secs: p.row.secs };
      p.store = w.secs != null ? Compare.better(by.get(p.sel.id).stores, w) : null;
      if (!p.store) continue;
      w.t = p.end = p.store.endOf(w.num, p.row.time, p.row.t) ?? w.t;
      p.clock = p.store.clock();
      p.samples = p.store.between(w.num, w.t - w.secs * 1000 - LOOK, w.t + LOOK);
      p.lap = shapeLap(p.samples, w.t, w.secs);
    }
    const whole = picks.filter((p) => p.lap?.complete).map((p) => p.lap.total);
    const length = medianOf(whole);
    for (const p of picks) if (p.lap && !p.lap.complete && length) p.lap = shapeLap(p.samples, p.end, p.row.secs, length);

    for (const p of picks) {
      const n = nameOf(p), r = p.row;
      if (r.secs == null) { note('warn', `F1 sent no lap time for ${n}.`); compatible = false; }
      else if (!p.lap) { note('warn', `No telemetry for ${n}. ${this.why(p.s, by.get(p.sel.id).stores.slice(0, 1), 'no')}`); compatible = false; }
      else {
        if (p.lap.coverage < 0.995) note('warn', `${n}: ${Math.round((1 - p.lap.coverage) * 100) || '<1'}% of the telemetry is missing. The gaps stay empty, and what comes after them is lined up less exactly.`);
        if (r.off != null && Math.abs(r.off) > 1 && !r.pit) note('warn', `${n}: the feed's clock and the lap time differ by ${Math.abs(r.off).toFixed(1)} s, so its trace may be shifted.`);
        if (length && Math.abs(p.lap.total / length - 1) > 0.03) note('warn', `${n} comes out ${Math.abs(Math.round((p.lap.total / length - 1) * 100))}% ${p.lap.total > length ? 'longer' : 'shorter'} than the others: a different line, a changed track or missing data.`);
      }
      if (r.pit) note('warn', `${n} is ${r.pit === 'in' ? 'an in lap' : 'an out lap'}, with part of it in the pit lane.`);
      if (r.neutralised) note('warn', `${n} was driven under a safety car, VSC or red flag.`);
      if (r.deleted) note('info', `${n} was deleted by race control.`);
      if (r.derived) note('info', `${n}: the lap time is its three sectors added up.`);
    }
    for (const p of picks) {
      if (!p.lap) continue;
      if (p.clock.source === 'arrival') note('warn', `Positions${where(p)} are uncertain by about 50 m: there were too few speeds at the finish line to set the telemetry's clock by.`);
    }
    const overlay = circuits.size === 1, ref = picks[0];
    const marks = lineUp(picks.map((p) => ({ lap: p.lap, s: p.row.s })));
    const lined = marks.some(Boolean);
    if (overlay && picks.some((p) => p.lap)) note('info', `F1 sends no distance. Positions are the speed added up over the lap, from about four samples a second, ${lined ? 'lined up at the start, both sector lines and the finish' : 'lined up at the start and the finish'}. In between they can be some ${lined ? 10 : 25} m off.`);
    const traces = picks.map((p, i) => {
      const on = overlay && p.lap ? resample(p.lap, points, marks[i]) : null;
      p.on = on;
      const { row: r, driver: d } = p;
      return {
        key: p.sel.key, id: p.s.id, num: d.num, tla: d.tla, color: d.color, lap: r.lap, secs: r.secs, time: r.time, s: r.s, compound: r.compound, tyreAge: r.tyreAge,
        pit: r.pit, neutralised: r.neutralised, deleted: r.deleted, clock: p.clock || null,
        samples: p.lap?.samples ?? 0, medianGapMs: p.lap?.medianGapMs ?? null, coverage: p.lap ? Math.round(p.lap.coverage * 1000) / 1000 : 0,
        lengthM: p.lap?.complete ? Math.round(p.lap.total) : null,
        speed: on?.speed ?? null, throttle: on?.throttle ?? null, brake: on?.brake ?? null, gear: on?.gear ?? null, rpm: on?.rpm ?? null,
        delta: on && ref.on ? deltaOf(on.time, r.secs, ref.on.time, ref.row.secs) : null,
      };
    });
    return {
      basis: 'progress', points, lengthM: length && overlay ? Math.round(length) : null, lengthSource: 'speed integrated over the lap',
      clock: ref.clock || null, compatible, linedUpAt: lined ? 'sectors' : 'finish', notes, corners: [], traces,
    };
  }
}

// Which track a session was on. F1's key where there is one: names have changed over the years.
function circuitKey(s) {
  const c = s.state?.SessionInfo?.Meeting?.Circuit;
  return c?.Key ? `k${c.Key}` : String(c?.ShortName || s.session.circuit || '').toLowerCase();
}
