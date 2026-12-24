// Compare: two to six laps next to each other, from one session or from two at the same circuit.
// Lap times and sectors, the lap itself over an estimated distance, the stints and the whole session's
// lap times. The session on screen is read from the page's own state and history, so it never runs
// ahead of the broadcast delay or a replay; saved sessions come from the server.
import { list } from './merge.js';
import { deletedLaps } from './tracklimits.js';
import { lapStints, neutralTimes, parseLap, pitLapsOf } from './stints.js';
import { shaped } from './ask.js';
import { lapStack, lapChart, strategyChart, dashList, swatch, patch, kind, source } from './charts.js';

const MAX = 6;
const NOW = 'now'; // the session on screen, in the address
const isQuali = (code) => /^(Q|SQ|SS)$/.test(code || '');

// The same shape as /api/compare/laps, worked out from what the page is showing.
export function lapsOnScreen(state, hist, race) {
  const app = state.TimingAppData?.Lines || {};
  const gone = deletedLaps(list(state.RaceControlMessages?.Messages)).laps;
  const neutral = neutralTimes(hist), pits = pitLapsOf(hist);
  const secs = {}, by = {}, out = {};
  for (const e of hist) if (e.k === 'sec') (secs[e.n] ||= []).push(e); else if (e.k === 'lap') (by[e.n] ||= []).push(e);
  for (const [n, ls] of Object.entries(by)) {
    ls.sort((a, b) => a.lap - b.lap);
    const ranges = lapStints(app[n]?.Stints, ls[ls.length - 1].lap, pits[n], race);
    const rows = ls.map((e, i) => {
      const before = ls[i - 1]?.lap === e.lap - 1 ? ls[i - 1] : null;
      const time = e.time && e.time !== before?.time ? e.time : null; // no new time: F1 repeats the last one
      const t = parseLap(time), k = ranges.findIndex((r) => e.lap > r.from && e.lap <= r.to), r = ranges[k];
      const from = t ? e.t - t * 1000 : before?.t ?? e.t;
      return {
        lap: e.lap, time, secs: t, compound: r?.compound || null, stint: r ? k + 1 : null, fresh: r ? r.fresh : null,
        // Sectors that don't add up to the lap belong to another one.
        s: (t && secs[n]?.find((x) => Math.abs(x.t - e.t) < 5000 && Math.abs(x.s3[0] + x.s3[1] + x.s3[2] - t) < 0.06)?.s3) || null,
        tyreAge: r ? Math.max(0, e.lap + r.startAge) : null,
        pit: pits[n]?.has(e.lap) ? 'in' : pits[n]?.has(e.lap - 1) || (r && e.lap === r.from + 1 && (k > 0 || !race)) ? 'out' : null,
        neutralised: neutral.some(([a, b]) => a < e.t && b > from), deleted: Boolean(time) && gone.some((l) => l.car === n && l.time === time), best: false, telemetry: Boolean(t),
      };
    });
    const best = rows.filter((l) => l.secs && !l.deleted).sort((a, c) => a.secs - c.secs)[0];
    if (best) best.best = true;
    out[n] = rows;
  }
  return out;
}
// Fastest lap of each part of qualifying: the lap whose time F1 lists as the best of that part.
export function partLaps(state, laps) {
  const out = {};
  for (const [n, ls] of Object.entries(laps)) {
    const best = state?.TimingData?.Lines?.[n]?.BestLapTimes;
    if (!best) continue;
    out[n] = [0, 1, 2].map((i) => { const v = best[i]?.Value; return (v && ls.find((l) => l.time === v)?.lap) || null; });
  }
  return out;
}
// The next lap of a driver worth putting next to the ones already there: the best of another part of
// qualifying, else their quickest lap that isn't in it yet.
export function nextLap(d, num, had) {
  const part = [2, 1, 0].find((i) => d?.parts?.[num]?.[i] && !had.includes(d.parts[num][i]));
  if (part !== undefined) return `q${part + 1}`;
  const l = (d?.laps?.[num] || []).filter((x) => x.secs && !x.deleted && !had.includes(x.lap)).sort((a, b) => a.secs - b.secs)[0];
  return l ? l.lap : 'best';
}
// Where the sectors end along the lap: the reference's own sector times, walked along its speed.
export function sectorEnds(speed, lap) {
  if (!speed || !lap?.s || !lap.secs) return [];
  const known = speed.filter((v) => v != null);
  if (known.length < speed.length * 0.97) return [];
  let last = known[0];
  const dt = speed.map((v) => 1 / Math.max(20, (last = v ?? last)));
  const total = dt.reduce((a, b) => a + b, 0), want = [lap.s[0], lap.s[0] + lap.s[1]].map((s) => (s / lap.secs) * total);
  const out = [];
  let sum = 0;
  dt.forEach((d, i) => { sum += d; if (out.length < 2 && sum >= want[out.length]) out.push(i / (speed.length - 1)); });
  return out;
}

export function createCompare(ctx, root) {
  const { esc } = ctx;
  // picks: [{ b: from the second session?, num, lap }]; a driver can be in it with several laps.
  let sel = { s: null, b: null, picks: [], whole: false };
  let want = null;        // picks from the address, until the session's drivers are here
  const data = new Map(); // session id → { loading } | { error } | { …, laps, parts }
  const teles = new Map(); // request → answer
  let tele = null, teleTimer = null, shown = []; // shown: the rows of the table, as drawn last
  let view = [0, 1], cur = null, chart = null, showing = null;
  let localKey = '', local = null, localAt = 0, localEpoch = -1;

  root.innerHTML = `<div class="page-in">
    <section class="card cv-pick">
      <div class="card-head"><h2>Compare laps</h2><span class="cv-sub muted" id="cvSub"></span></div>
      <div class="cv-ses" id="cvSes"></div>
      <div id="cvDrivers" class="cv-drivers"></div>
      <div id="cvTable"></div>
    </section>
    <section class="card cv-tele"><div class="card-head"><h2>The lap</h2><div class="chips" id="cvZoom" role="group" aria-label="Part of the lap"></div></div>
      <div id="cvNotes"></div>
      <div class="cv-lap" id="cvLap"><div class="cv-stack" id="cvStack" tabindex="0" aria-label="Lap telemetry. Left and right arrows move the reading line."></div><div class="cv-read" id="cvRead" aria-live="off"></div></div>
    </section>
    <div class="page-2">
      <section class="card"><div class="card-head"><h2>Lap times</h2></div><div class="page-body" id="cvLaps"></div></section>
      <section class="card"><div class="card-head"><h2>Stints</h2></div><div class="page-body" id="cvStints"></div></section>
    </div></div>`;
  const $ = (id) => root.querySelector(`#${id}`);

  // ---------- which sessions ----------
  const saved = (id) => ctx.sessions?.find((s) => s.id === id) || null;
  const screenId = () => ctx.viewing?.id || (ctx.status?.demo || ctx.hasSession() ? 'live' : null);
  // The running session is in the saved list too, without the delay: it's always read off the screen.
  const isNow = (id) => id === 'live' || (Boolean(id) && !ctx.viewing && ctx.hasSession() && saved(id)?.key === ctx.sessionKey());
  const onScreen = (id) => id === NOW || (id && id === ctx.viewing?.id);
  const realId = (id) => (id === NOW ? screenId() : id);
  const usable = () => ctx.hasSession() && !ctx.spoilerHold();
  // The session on screen up to the moment shown, or all of a replay that was watched before.
  const isLocal = (id) => onScreen(id) && !(sel.whole && ctx.viewing && !ctx.secretSession(ctx.viewing.id));
  function info(id) {
    if (id === NOW && !ctx.viewing) {
      const si = ctx.state.SessionInfo || {};
      return { id: 'live', name: ctx.sessionName() || 'Session', circuit: si.Meeting?.Circuit?.ShortName || si.Meeting?.Location || '', year: String(si.StartDate || '').slice(0, 4), code: ctx.qInfo() ? 'Q' : ctx.isRace() ? 'R' : 'P' };
    }
    const r = realId(id);
    return saved(r) || (r === ctx.viewing?.id ? ctx.viewing : null) || data.get(r)?.session || null;
  }
  function pickDefault() {
    if (usable()) return NOW;
    const s = (ctx.sessions || []).filter((x) => !ctx.hiddenSession(x.id));
    return (s.find((x) => x.recorded) || s[0])?.id || null;
  }

  // ---------- its laps ----------
  function localData() {
    const h = ctx.shownHist(), last = h[h.length - 1];
    const key = `${ctx.epoch}|${ctx.sessionKey()}|${h.length}|${last?.t}|${Object.keys(ctx.drivers()).length}|${ctx.qInfo()?.part}`;
    if (key !== localKey && (Date.now() - localAt > 1000 || !local || ctx.epoch !== localEpoch)) {
      const laps = lapsOnScreen(ctx.state, h, ctx.isRace());
      localKey = key; localAt = Date.now(); localEpoch = ctx.epoch;
      local = {
        laps, parts: ctx.qInfo() ? partLaps(ctx.state, laps) : {}, telemetry: 'yes',
        drivers: ctx.runningOrder().map(([n]) => ({ num: n, tla: ctx.tlaOf(n), name: ctx.drivers()[n]?.FullName || '', team: ctx.drivers()[n]?.TeamName || '', color: ctx.colorOf(n) })),
      };
    } else if (key !== localKey) setTimeout(ctx.touch, 1000);
    return local;
  }
  async function load(id) {
    if (data.has(id)) return;
    data.set(id, { loading: true });
    try {
      const d = shaped(await ctx.getJson(`api/compare/laps?id=${encodeURIComponent(id)}`), 'drivers');
      shaped(d.laps);
      d.drivers = d.drivers.map((x) => ({ ...x, num: String(x.num), color: ctx.hex(x.color, '#888') }));
      d.parts = {};
      const now = ctx.liveNow(); // not before the broadcast has got there
      for (const n of Object.keys(d.laps)) d.laps[n] = d.laps[n].filter((l) => !(l.t > now));
      if (isQuali(d.session?.code || saved(id)?.code)) {
        const full = await ctx.getJson(`api/session?id=${encodeURIComponent(id)}`).catch(() => null);
        d.parts = partLaps(full?.state, d.laps);
      }
      data.set(id, d);
      while (data.size > 6) data.delete([...data.keys()].find((k) => k !== sel.s && k !== sel.b));
    } catch (e) { data.set(id, { error: e.message, tooMany: e.status === 429, at: Date.now() }); }
    ctx.touch();
  }
  function get(id) {
    if (!id) return null;
    if (isLocal(id)) return usable() ? localData() : { error: 'Nothing on screen to compare yet.' };
    const r = realId(id);
    const d = data.get(r);
    // "Too many requests" has been tried twice by then: that waits for a tap.
    if (d?.error && !d.tooMany && Date.now() - d.at > 30000) data.delete(r);
    if (!data.has(r)) load(r);
    return data.get(r);
  }
  // Covered until it's known that it may show; nothing of it is fetched before.
  const hidden = (id) => (id && !isLocal(id) ? ctx.secretSession(realId(id)) : null);

  // ---------- the picks ----------
  const sid = (p) => (p.b ? sel.b : sel.s);
  function resolve(p) {
    const d = get(sid(p)), ls = d?.laps?.[p.num] || [];
    let lap = null;
    if (p.lap === 'best') lap = ls.find((l) => l.best);
    else if (/^q[123]$/.test(p.lap)) { const n = d?.parts?.[p.num]?.[Number(p.lap[1]) - 1]; lap = ls.find((l) => l.lap === n); }
    else lap = ls.find((l) => l.lap === Number(p.lap));
    return { ...p, pick: p, d, id: realId(sid(p)), lapData: lap || null, driver: d?.drivers?.find((x) => x.num === p.num) || null };
  }
  function seed() { // who to start with: your driver and the car next to them, else the first two
    const d = get(sel.s);
    if (!d?.drivers?.length) return;
    const has = new Set(Object.keys(d.laps || {}).filter((n) => d.laps[n].some((l) => l.secs)));
    if (want) {
      sel.picks = want.filter((p) => p.b || d.drivers.some((x) => x.num === p.num));
      want = null;
      if (sel.picks.length) return;
    }
    if (sel.picks.length || !has.size) return;
    const order = d.drivers.filter((x) => has.has(x.num));
    if (d !== local) { const best = (n) => d.laps[n].find((l) => l.best)?.secs ?? 1e9; order.sort((a, b) => best(a.num) - best(b.num)); }
    const i = Math.max(0, order.findIndex((x) => x.tla === ctx.fav));
    const a = order[i], b = order[i ? i - 1 : 1];
    sel.picks = [a, b].filter(Boolean).map((x) => ({ b: false, num: x.num, lap: 'best' }));
  }
  function address() {
    const p = new URLSearchParams();
    if (sel.s && sel.s !== NOW) p.set('s', sel.s);
    else if (ctx.viewing) p.set('s', ctx.viewing.id);
    if (sel.b) p.set('b', sel.b);
    if (sel.picks.length) p.set('d', sel.picks.map((x) => `${x.b ? 'b.' : ''}${x.num}:${x.lap}`).join(','));
    ctx.sync(p);
  }
  function changed() { address(); ctx.touch(); }

  function show(params) {
    ctx.wantSessions();
    const s = params.get('s'), b = params.get('b'), d = params.get('d');
    const next = s ? (s === ctx.viewing?.id || s === 'live' ? NOW : s) : null;
    const picks = (d || '').split(',').map((x) => /^(b\.)?(\d{1,3}):(best|q[123]|\d{1,3})$/.exec(x)).filter(Boolean).slice(0, MAX)
      .map((m) => ({ b: Boolean(m[1]), num: m[2], lap: m[3] }));
    if (s || d || !sel.s) {
      sel = { s: next || (d ? NOW : null), b: b || null, picks: [], whole: sel.whole };
      want = picks.length ? picks : null;
    }
    root.classList.remove('stale');
  }

  // ---------- telemetry ----------
  const lapKey = (r) => `${r.id}~${r.num}~${r.lapData.lap}`;
  function askTele(rs) {
    // "Fastest" and "Fastest in Q3" can be one and the same lap: it's drawn once.
    const seen = new Set(), ok = rs.filter((r) => r.lapData?.secs && !hidden(sid(r)) && !seen.has(lapKey(r)) && seen.add(lapKey(r)));
    const key = ok.length > 1 ? ok.map(lapKey).join('|') : '';
    if (key === tele?.key) return;
    tele = { key };
    clearTimeout(teleTimer);
    if (!key) return;
    if (teles.has(key)) { tele.data = teles.get(key); return; }
    tele.loading = true;
    const mine = tele;
    // Wait a moment: picking three drivers in a row is one question, not three.
    teleTimer = setTimeout(async () => {
      const [ref, ...rest] = key.split('|');
      const url = `api/compare/telemetry?ref=${encodeURIComponent(ref)}${rest.map((x) => `&with=${encodeURIComponent(x)}`).join('')}&points=400`;
      try {
        const d = shaped(await ctx.getJson(url), 'traces');
        mine.data = d;
        teles.set(key, d);
        while (teles.size > 8) teles.delete(teles.keys().next().value);
      } catch (e) { mine.error = e.message; }
      mine.loading = false;
      ctx.touch();
    }, 250);
  }

  // ---------- drawing ----------
  const diff = (v, d = 3) => (v == null ? '' : Math.abs(v) < 0.0005 ? '±0' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}`);
  const sesOption = (s, on) => `<option value="${esc(s.id)}"${on ? ' selected' : ''}>${esc(`${s.name}${s.recorded ? ' ●' : ''}${ctx.hiddenSession(s.id) ? ' (not watched)' : ''}`)}</option>`;
  function sesOptions(cur, filter) {
    const wk = new Map();
    for (const s of ctx.sessions || []) if (!filter || filter(s)) { const k = `${s.year} · ${ctx.weekendLabel(s)}`; if (!wk.has(k)) wk.set(k, []); wk.get(k).push(s); }
    return [...wk].map(([k, ss]) => `<optgroup label="${esc(k)}">${ss.map((s) => sesOption(s, s.id === cur)).join('')}</optgroup>`).join('');
  }
  function renderPickers() {
    const here = usable(), a = info(sel.s), same = (s) => s.circuit === a?.circuit;
    const key = JSON.stringify([sel.s, sel.b, here && ctx.sessionKey(), ctx.sessions?.length, ctx.sessions?.[0]?.id, ctx.unseen().length, sel.whole, isLocal(sel.s), a?.circuit]);
    const others = (s) => s.id !== realId(sel.s) && !isNow(s.id);
    patch($('cvSes'), key, () => `
      <label class="cv-f"><span>Session</span><select class="sel" data-cv="s">
        ${here ? `<option value="${NOW}"${sel.s === NOW ? ' selected' : ''}>On screen now: ${esc(`${info(NOW)?.name || ''} · ${info(NOW)?.circuit || ''}`)}</option>` : ''}
        ${!sel.s ? '<option value="" selected>Pick a session</option>' : ''}
        ${sesOptions(sel.s, (s) => !(here && (s.id === ctx.viewing?.id || isNow(s.id))))}</select></label>
      <label class="cv-f"><span>And from another session</span><select class="sel" data-cv="b">
        <option value="">None</option>
        ${sesOptions(sel.b, (s) => others(s) && same(s))}
        ${ctx.sessions?.some((s) => others(s) && !same(s)) ? `<optgroup label="Other circuits (lap times only)">${ctx.sessions.filter((s) => others(s) && !same(s)).slice(0, 200).map((s) => `<option value="${esc(s.id)}"${s.id === sel.b ? ' selected' : ''}>${esc(`${s.year} ${s.circuit} · ${s.name}`)}</option>`).join('')}</optgroup>` : ''}</select></label>
      ${ctx.viewing && onScreen(sel.s) && !ctx.secretSession(ctx.viewing.id) && ctx.replay ? `<div class="chips cv-upto" role="group" aria-label="How much of the replay"><button type="button" class="chip-btn${sel.whole ? '' : ' on'}" data-cv-whole="0" aria-pressed="${!sel.whole}">Up to the replay</button><button type="button" class="chip-btn${sel.whole ? ' on' : ''}" data-cv-whole="1" aria-pressed="${sel.whole}">Whole session</button></div>` : ''}`);
  }
  const againBtn = '<button type="button" class="btn sm" data-cv-again>Try again</button>';
  function renderDrivers() {
    const groups = [[false, sel.s], [true, sel.b]].filter(([, id]) => id);
    const model = groups.map(([b, id]) => {
      const h = hidden(id), d = h ? null : get(id);
      return { b, id, h, err: d?.error, again: Boolean(d?.at), loading: !h && (!d || d.loading), ds: (d?.drivers || []).map((x) => [x.num, x.tla, x.color, (d.laps?.[x.num] || []).some((l) => l.secs)]) };
    });
    const full = sel.picks.length >= MAX;
    patch($('cvDrivers'), JSON.stringify([model, sel.picks.map((p) => [p.b, p.num]), full]), () => model.map((g) => {
      const head = groups.length > 1 ? `<span class="cv-g">${esc(ctx.sesLabel(info(g.id) || { name: '', circuit: '' }))} ${esc(info(g.id)?.year || '')}</span>` : '';
      if (g.h) return `<div class="cv-row">${head}${ctx.oneCover(g.h)}</div>`;
      if (g.loading) return `<div class="cv-row">${head}<span class="muted">Loading the laps…</span></div>`;
      if (g.err) return `<div class="cv-row">${head}<span class="muted">Couldn't load this session: ${esc(g.err)}</span>${g.again ? againBtn : ''}</div>`;
      if (!g.ds.some((x) => x[3])) return `<div class="cv-row">${head}<span class="muted">No lap times yet. They come in as the laps are completed.</span></div>`;
      return `<div class="cv-row">${head}<div class="cv-chips" role="group" aria-label="Drivers">${g.ds.filter((x) => x[3]).map(([n, tla, color]) => {
        const times = sel.picks.filter((p) => p.b === g.b && p.num === n).length, on = times > 0;
        return `<button type="button" class="drv-chip${on ? ' on' : ''}" data-cv-drv="${g.b ? 'b.' : ''}${esc(n)}" aria-pressed="${on}"${!on && full ? ' disabled title="Six laps at most"' : ''}><span class="bar" style="background:${esc(color)}"></span>${esc(tla)}${times > 1 ? `<span class="muted" aria-label="${times} laps">×${times}</span>` : ''}</button>`;
      }).join('')}</div></div>`;
    }).join(''));
  }
  const lapLabel = (l) => `Lap ${l.lap} · ${l.time || 'no time'}${l.compound ? ` · ${l.compound[0]}${l.tyreAge ?? ''}` : ''}${l.pit ? ` · ${l.pit}` : ''}${l.neutralised ? ' · SC' : ''}${l.deleted ? ' · deleted' : ''}${l.derived ? ' · sectors added up' : ''}`;
  function renderTable(rs) {
    const ref = rs[0]?.lapData;
    const key = JSON.stringify(rs.map((r) => [r.b, r.num, r.lap, r.color, r.dash, r.d?.laps?.[r.num]?.length, r.lapData?.lap, r.lapData?.secs, r.lapData?.compound, r.lapData?.tyreAge, r.lapData?.deleted, r.d?.parts?.[r.num]])) + Boolean(sel.b);
    if (!rs.length) return patch($('cvTable'), 'none', '');
    patch($('cvTable'), key, () => {
      const min = (f) => Math.min(...rs.map(f).filter((v) => v > 0));
      const bestLap = min((r) => r.lapData?.secs), bestS = [0, 1, 2].map((i) => min((r) => r.lapData?.s?.[i]));
      const cell = (v, d, best) => (v ? `<b class="${v === best && rs.length > 1 ? 't-ob' : ''}">${v.toFixed(3)}</b><i>${d == null ? '' : diff(d)}</i>` : '<b class="muted">–</b><i></i>');
      return `<div class="table-wrap"><table class="tbl cmp"><thead><tr><th>Driver</th><th>Lap</th><th class="num-c">Time</th><th class="num-c">Diff</th><th class="num-c">S1</th><th class="num-c">S2</th><th class="num-c">S3</th><th>Tyre</th><th><span class="sr">Actions</span></th></tr></thead>
        <tbody>${rs.map((r, i) => {
          const l = r.lapData, ls = (r.d?.laps?.[r.num] || []), parts = r.d?.parts?.[r.num];
          const prefix = /sprint/i.test(info(sid(r))?.name || '') ? 'SQ' : 'Q';
          const opts = `<option value="best"${r.lap === 'best' ? ' selected' : ''}>Fastest</option>${(parts || []).map((n, k) => (n ? `<option value="q${k + 1}"${r.lap === `q${k + 1}` ? ' selected' : ''}>Fastest in ${prefix}${k + 1}</option>` : '')).join('')}${ls.filter((x) => x.secs).map((x) => `<option value="${x.lap}"${String(r.lap) === String(x.lap) ? ' selected' : ''}>${esc(lapLabel(x))}</option>`).join('')}`;
          const who = esc(`${r.driver?.tla || r.num}${r.twice && l ? ` lap ${l.lap}` : ''}`);
          return `<tr class="${i ? '' : 'ref'}">
            <td class="cmp-d"><span class="drv">${swatch(r.color, r.dash)}<span class="tla">${esc(r.driver?.tla || r.num)}</span>${r.twice && l ? `<span class="cmp-n">L${l.lap}</span>` : ''}${sel.b ? `<span class="muted cmp-y">${esc(info(sid(r))?.year || '')} ${esc(info(sid(r))?.code || '')}</span>` : ''}</span></td>
            <td class="cmp-l"><select class="sel" data-cv-lap="${i}" aria-label="Lap for ${who}">${opts}</select><button type="button" class="btn sm cmp-more" data-cv-more="${i}" title="Another lap by ${esc(r.driver?.tla || r.num)}" aria-label="Another lap by ${esc(r.driver?.tla || r.num)}"${rs.length >= MAX ? ' disabled' : ''}>+<span class="wide-t"> Lap</span></button></td>
            <td class="num-c cmp-t"><b class="${l?.secs && l.secs === bestLap && rs.length > 1 ? 't-ob' : ''}">${esc(l?.time || '–')}</b></td>
            <td class="num-c cmp-f">${i ? (l?.secs && ref?.secs ? diff(l.secs - ref.secs) : '') : '<span class="muted">reference</span>'}</td>
            ${[0, 1, 2].map((j) => `<td class="num-c cmp-s" data-s="S${j + 1}">${cell(l?.s?.[j], i && ref?.s && l?.s ? l.s[j] - ref.s[j] : null, bestS[j])}</td>`).join('')}
            <td class="cmp-c">${l?.compound ? `${ctx.tyreChip(l.compound)} <span class="muted">${l.tyreAge ?? ''}${l.fresh === false ? ' u' : ''}</span>` : '<span class="muted">–</span>'}${l?.deleted ? ' <span class="cmp-del" title="Lap deleted">deleted</span>' : ''}</td>
            <td class="cmp-a">${i ? `<button type="button" class="btn sm" data-cv-ref="${i}" aria-label="Compare with ${who} instead"><span class="wide-t">Set as reference</span><span class="narrow-t">Ref</span></button>` : ''}<button type="button" class="x-btn" data-cv-x="${i}" aria-label="Remove ${who}">✕</button></td>
          </tr>`;
        }).join('')}</tbody></table></div>
        <p class="hint cv-foot">${kind('measured')} Times are F1's own. ${kind('derived')} Differences are against the first lap here, by ${esc(rs[0].driver?.tla || rs[0].num)}: + is slower. Purple is the quickest of the laps here. Tyre: the laps on the set at the end of that lap${rs.some((r) => r.lapData?.fresh === false) ? ' (u: a used set)' : ''}.</p>`;
    });
  }

  // One driver with two laps, or from two sessions, needs more than a name: "RUS L22", "RUS Q".
  const nameOf = (r) => {
    const tla = r.driver?.tla || r.tla || r.num;
    if (r.twice && r.lapData) return `${sesName(r)} L${r.lapData.lap}`;
    return sesName(r, tla);
  };
  const sesName = (r, tla = r.driver?.tla || r.tla || r.num) => {
    if (!sel.b) return tla;
    const a = info(sel.s), b = info(sel.b), me = info(sid(r));
    return `${tla} ${a?.year !== b?.year ? `'${String(me?.year || '').slice(2)}` : me?.code || ''}`.trim();
  };
  function renderLap(rs) {
    const box = $('cvStack'), notes = [];
    const width = box.clientWidth;
    const d = tele?.data, timed = rs.filter((r) => r.lapData?.secs);
    // What F1 sent for it, and what's missing.
    const none = rs.length < 2 ? 'Pick at least two drivers above.'
      : !tele?.key ? (timed.length > 1 ? 'These picks are all the same lap. Choose another one in the list.' : 'It takes two laps with a time.')
        : tele.loading ? 'Reading the telemetry… A whole race takes a few seconds the first time.'
          : tele.error ? `No telemetry to show: ${tele.error}`
            : null;
    if (d) for (const n of d.notes || []) notes.push([n.level, n.text]);
    const asked = tele?.key?.split('|') || [];
    const traces = (d?.traces || []).map((t, i) => ({ ...t, ...timed.find((r) => lapKey(r) === asked[i]) })).filter((t) => t.lapData);
    timed.forEach((r, i) => { if (timed.findIndex((x) => lapKey(x) === lapKey(r)) < i) notes.push(['info', `${r.driver.tla}: two of the picks are the same lap, lap ${r.lapData.lap}. It's drawn once.`]); });
    const drawn = traces.filter((t) => t.speed?.some((v) => v != null));
    // The server says so itself; this is for one that doesn't.
    const told = (re) => notes.some(([, t]) => re.test(t));
    if (drawn.some((t) => (t.clock || d.clock)?.source === 'arrival') && !told(/uncertain/)) notes.push(['warn', 'Where on the lap things happen is less certain here: the car data couldn\'t be set to the timing\'s clock.']);
    if (!told(/missing/)) for (const t of drawn) if (t.coverage < 0.985) notes.push(['warn', `${t.driver?.tla || t.tla}, lap ${t.lapData.lap}: F1 sent data for ${Math.round(t.coverage * 100)}% of the lap. The rest is left open.`]);
    const why = none || (d && !drawn.length ? noTelemetry(rs, d) : null);
    patch($('cvNotes'), JSON.stringify(notes), notes.map(([lv, t]) => `<p class="cv-note ${lv === 'warn' ? 'warn-n' : ''}">${esc(t)}</p>`).join(''));
    if (why) {
      chart = null;
      patch($('cvZoom'), 'none', '');
      patch($('cvRead'), 'none', '');
      patch(box, `none|${why}`, `<div class="empty">${why.startsWith('<') ? why : esc(why)}${tele?.error ? `<br><br>${againBtn}` : ''}</div>`);
      return;
    }
    if (!width) return;
    const T = drawn.map((t) => ({ ...t, label: nameOf(t) }));
    const sectors = sectorEnds(T[0].speed, T[0].lapData);
    const parts = sectors.length === 2 ? [['Full lap', 0, 1], ['S1', 0, sectors[0]], ['S2', ...sectors], ['S3', sectors[1], 1]] : [['Full lap', 0, 1]];
    const near = (a, b) => Math.abs(a - b) < 1e-6;
    patch($('cvZoom'), JSON.stringify([parts, view]), () => parts.map(([l, a, b]) => { const on = near(view[0], a) && near(view[1], b); return `<button type="button" class="chip-btn${on ? ' on' : ''}" aria-pressed="${on}" data-cv-zoom="${a},${b}">${l}</button>`; }).join('') + (parts.some(([, a, b]) => near(view[0], a) && near(view[1], b)) ? '' : '<span class="chip-btn on">Zoomed in</span>'));
    const imperial = ctx.speedUnit() === 'mph';
    const key = `${tele.key}|${width}|${view}|${imperial}|${T.map((t) => t.color + t.dash).join()}`;
    if (box.drawnKey !== key) {
      chart = lapStack(T, { width, from: view[0], to: view[1], points: d.points, lengthM: d.lengthM, sectors, compact: width < 560,
        speedUnit: ctx.speedUnit(), ...(imperial ? { speedOf: (v) => v * 0.621371, speedMax: 220, speedTicks: [50, 100, 150, 200] } : {}) });
      chart.T = T; chart.d = d;
      patch(box, key, chart.svg);
      patch($('cvRead'), `${tele.key}|${T.length}|${T.map((t) => t.dash).join()}`, () => `<div class="rd-at" data-rd="at"></div><table class="rd"><thead><tr><th></th>${T.length > 1 ? '<th>Diff</th>' : ''}<th>${esc(ctx.speedUnit())}</th><th>Thr</th><th>Brk</th><th>Gear</th></tr></thead><tbody>${T.map((t, i) => `<tr><th scope="row">${swatch(t.color, t.dash, 18)}${esc(t.label)}</th>${T.length > 1 ? `<td data-rd="d${i}"></td>` : ''}<td data-rd="v${i}"></td><td data-rd="t${i}"></td><td data-rd="b${i}"></td><td data-rd="g${i}"></td></tr>`).join('')}</tbody></table>
        <p class="hint">${kind('measured')} F1 sends car data about four times a second, so short events are rounded off. Brake is on or off, not pressure. ${kind('derived')} The difference is worked out from these samples and ends at the official one.${d.lengthM ? ` ${kind('estimate')} Distance: ${esc(d.lengthSource || 'speed added up over the lap')} (${(d.lengthM / 1000).toFixed(2)} km).` : ''}</p>`);
      cross(cur);
    }
  }
  function noTelemetry(rs, d) {
    const flat = rs.map((r) => r.d).filter((x, i, a) => x && a.indexOf(x) === i);
    if (d.compatible === false && sel.b && info(sel.s)?.circuit !== info(sel.b)?.circuit) return 'These sessions are from different circuits, so the laps can\'t be laid on top of each other. The lap and sector times above still stand on their own.';
    const saidNo = flat.find((x) => x.telemetryNote)?.telemetryNote;
    if (saidNo) return saidNo;
    return ctx.viewing || saved(realId(sel.s))
      ? '<span>There is no car data for these laps. It comes from a session\'s full recording, and F1 only sends it with a valid F1 TV token. <button type="button" class="link" data-open-import>Import F1\'s copy</button> to add it.</span>'
      : 'There is no car data for these laps.';
  }

  // The reading line: at one point of the lap, or gone.
  function cross(p) {
    cur = p;
    const line = $('cvStack').querySelector('.rt-cross');
    if (!line || !chart) return;
    const { T, d, x } = chart, on = p != null && p >= view[0] && p <= view[1];
    line.setAttribute('visibility', on ? 'visible' : 'hidden');
    const set = (k, v) => { const el = $('cvRead').querySelector(`[data-rd="${k}"]`); if (el && el.textContent !== v) el.textContent = v; };
    const i = on ? Math.round(p * (d.points - 1)) : -1;
    if (on) { const X = x(p).toFixed(1); line.setAttribute('x1', X); line.setAttribute('x2', X); }
    set('at', !on ? 'Move over the lap to read it' : d.lengthM ? `${((p * d.lengthM) / 1000).toFixed(2)} km · ${Math.round(p * 100)}% of the lap` : `${Math.round(p * 100)}% of the lap`);
    T.forEach((t, k) => {
      const v = (key) => (on ? t[key]?.[i] ?? null : null), text = (y, f) => (!on ? '' : y == null ? 'no data' : f(y));
      set(`d${k}`, k === 0 ? (on ? 'ref' : '') : text(v('delta'), (y) => diff(y)));
      set(`v${k}`, text(v('speed'), (y) => String(ctx.speedVal(y))));
      set(`t${k}`, on && v('speed') == null ? '' : text(v('throttle'), (y) => `${Math.round(y)}%`));
      set(`b${k}`, on && v('speed') == null ? '' : text(v('brake'), (y) => (y ? 'On' : 'Off')));
      set(`g${k}`, on && v('speed') == null ? '' : text(v('gear'), (y) => (y ? String(y) : 'N')));
    });
  }
  const at = (ev) => {
    const svg = $('cvStack').querySelector('svg.lapstack');
    if (!svg || !chart) return null;
    const r = svg.getBoundingClientRect(), px = ((ev.clientX - r.left) / r.width) * chart.W;
    const f = (px - chart.padL) / (chart.W - chart.padL - chart.padR);
    return f < -0.02 || f > 1.02 ? null : view[0] + Math.min(1, Math.max(0, f)) * (view[1] - view[0]);
  };
  let drag = null;
  const stack = $('cvStack');
  stack.addEventListener('pointermove', (ev) => {
    const p = at(ev);
    cross(p);
    if (!drag || p == null) return;
    drag.to = p;
    const z = stack.querySelector('.ls-zoom'), a = chart.x(Math.min(drag.from, p)), b = chart.x(Math.max(drag.from, p));
    z.setAttribute('x', a); z.setAttribute('width', b - a); z.setAttribute('visibility', b - a > 4 ? 'visible' : 'hidden');
  });
  stack.addEventListener('pointerleave', (ev) => { if (ev.pointerType === 'mouse' && !drag) cross(null); });
  stack.addEventListener('pointerdown', (ev) => {
    const p = at(ev);
    if (ev.pointerType !== 'mouse') return cross(p);
    if (ev.button || p == null) return;
    drag = { from: p, to: p };
    try { stack.setPointerCapture(ev.pointerId); } catch {}
  });
  const drop = () => {
    if (!drag) return;
    const a = Math.min(drag.from, drag.to), b = Math.max(drag.from, drag.to);
    drag = null;
    stack.querySelector('.ls-zoom')?.setAttribute('visibility', 'hidden');
    if (b - a > (view[1] - view[0]) * 0.02) { view = [a, b]; ctx.touch(); }
  };
  stack.addEventListener('pointerup', drop);
  stack.addEventListener('pointercancel', drop);
  stack.addEventListener('dblclick', () => { view = [0, 1]; ctx.touch(); });
  stack.addEventListener('keydown', (ev) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[ev.key];
    if (!step || !chart) return;
    ev.preventDefault();
    const n = chart.d.points - 1, by = (ev.shiftKey ? 20 : 2) / n;
    cross(Math.min(view[1], Math.max(view[0], (cur ?? view[0]) + step * by)));
  });

  function renderSession(rs) {
    const box = $('cvLaps'), width = box.clientWidth - 24;
    // One line per driver here, however many of their laps are compared.
    const rows = [];
    for (const r of rs) {
      if (!r.d?.laps?.[r.num]?.length) continue;
      const had = rows.find((x) => x.b === r.b && x.num === r.num);
      if (had) had.rings.push(r.lapData?.lap); else rows.push({ ...r, twice: false, rings: [r.lapData?.lap] });
    }
    const key = `${rows.map((r) => `${r.id}${r.num}${r.d.laps[r.num].length}${r.color}${r.dash}${r.rings}`).join('|')}|${width}`;
    if (!rows.length) { patch(box, 'none', '<div class="empty">Lap times show here once drivers are picked.</div>'); patch($('cvStints'), 'none', '<div class="empty">Stints show here once drivers are picked.</div>'); return; }
    if (width < 100) return;
    if (box.drawnKey !== key) {
      const all = rows.flatMap((r) => r.d.laps[r.num].filter((l) => l.secs && !l.pit && !l.neutralised).map((l) => l.secs)).sort((a, b) => a - b);
      const lo = all[0] ?? 60, med = all[all.length >> 1] ?? lo + 1;
      const hi = Math.max(lo + 1, Math.min(all[all.length - 1] ?? lo + 1, med * 1.04));
      const maxLap = Math.max(...rows.flatMap((r) => r.d.laps[r.num].map((l) => l.lap)));
      const series = rows.map((r) => ({ label: nameOf(r), color: r.color, dash: r.dash, rings: r.rings, points: r.d.laps[r.num].map((l) => [l.lap, l.secs]) }));
      const { svg, scale } = lapChart(series, { id: 'cmpLaps', width, height: width < 520 ? 220 : 280, maxLap, yMin: lo - 0.2, yMax: hi, yFmt: ctx.lapTick, label: 'Lap time by lap' });
      ctx.chartReg.cmpLaps = { scale, tip: (lap) => `<b>Lap ${lap}</b>${rows.map((r) => { const l = r.d.laps[r.num].find((x) => x.lap === lap); return `<div class="tip-row wide">${swatch(r.color, r.dash, 18)}${esc(nameOf(r))}<span>${l?.time ? `${esc(l.time)}${l.pit ? ` · ${l.pit} lap` : l.neutralised ? ' · neutralised' : l.deleted ? ' · deleted' : ''}` : 'no time'}</span></div>`; }).join('')}` };
      patch(box, key, `<div class="legend">${rows.map((r) => `<span class="lg">${swatch(r.color, r.dash)}${esc(nameOf(r))}</span>`).join('')}</div><div class="trace-wrap">${svg}</div><p class="hint chart-note">${kind('measured')} Ringed: the laps compared above. Open markers on the edge are laps off the scale (stops, safety car, cool-down laps).</p>`);
      const strat = rows.map((r) => {
        const ranges = [];
        for (const l of r.d.laps[r.num]) {
          const last = ranges[ranges.length - 1];
          if (last && last.stint === l.stint) last.to = l.lap;
          else if (l.stint) ranges.push({ stint: l.stint, compound: l.compound || 'UNKNOWN', fresh: l.fresh !== false, from: l.lap - 1, to: l.lap });
        }
        const race = /^[RS]$/.test(info(sid(r))?.code || 'R');
        const med = (rg) => { const t = r.d.laps[r.num].filter((l) => l.stint === rg.stint && l.secs && !l.pit && !l.neutralised).map((l) => l.secs).sort((a, b) => a - b); return t.length ? t[race ? t.length >> 1 : 0] : null; };
        return { r, ranges, med: ranges.map(med) };
      });
      const raceLike = /^[RS]$/.test(info(sel.s)?.code || 'R');
      const most = Math.max(...strat.map((s) => s.ranges.length));
      patch($('cvStints'), key, `${strategyChart(strat.map(({ r, ranges }) => ({ num: r.num, pos: '', tla: nameOf(r), color: r.color, out: false, fav: false, ranges })), { totalLaps: maxLap, currentLap: 0 })}
        <div class="table-wrap"><table class="tbl cmp-st"><thead><tr><th>${raceLike ? 'Typical lap' : 'Best lap'}</th>${Array.from({ length: most }, (_, i) => `<th class="num-c">Stint ${i + 1}</th>`).join('')}</tr></thead><tbody>${strat.map(({ r, ranges, med }) => `<tr><td><span class="drv">${swatch(r.color, r.dash, 18)}<span class="tla">${esc(nameOf(r))}</span></span></td>${Array.from({ length: most }, (_, i) => `<td class="num-c">${ranges[i] ? `${med[i] ? ctx.fmtLap(med[i]) : '<span class="muted">–</span>'} ${ctx.tyreChip(ranges[i].compound)}` : ''}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
        <p class="hint chart-note">${raceLike ? `${kind('derived')} Typical lap: the median of the stint, without laps in or out of the pits and laps behind a safety car.` : `${kind('measured')} The best lap on each set of tyres.`}</p>`);
    }
  }

  function render() {
    if (isNow(sel.s) && usable()) sel.s = NOW;
    if (isNow(sel.b)) { sel.b = null; sel.picks = sel.picks.filter((p) => !p.b); }
    // An address for the live session, before the live feed is here: wait for it.
    if (sel.s === NOW && !ctx.viewing && !ctx.status) { $('cvSub').textContent = 'Loading…'; return; }
    if (sel.s === NOW && !usable()) sel.s = null;
    if (sel.s && sel.s !== NOW && sel.s === ctx.viewing?.id && usable()) sel.s = NOW; // opened on the live screen meanwhile
    if (!sel.s && (ctx.sessions || usable())) { sel.s = pickDefault(); if (sel.s && !want) sel.picks = []; }
    const nowKey = sel.s === NOW ? ctx.sessionKey() : null;
    if (nowKey && showing && nowKey !== showing) { sel.picks = []; tele = null; } // the next session began
    showing = nowKey || showing;
    if (sel.s && !hidden(sel.s)) seed();
    if (sel.auto && !hidden(sel.b) && get(sel.b)?.laps) { // the first driver's lap from the other session, to start with
      const d = get(sel.b), tla = resolve(sel.picks[0] || {}).driver?.tla, x = d.drivers.find((y) => y.tla === tla) || d.drivers[0];
      if (x && sel.picks.length < MAX && !sel.picks.some((p) => p.b)) sel.picks.push({ b: true, num: x.num, lap: 'best' });
      sel.auto = null;
      address();
    }
    renderPickers();
    renderDrivers();
    const rs = sel.picks.filter((p) => !hidden(sid(p))).map(resolve).filter((r) => r.driver && !hidden(sid(r)));
    const second = ctx.dashedSet();
    const items = rs.map((r) => ({ ...r, color: r.driver.color }));
    // The second driver of a team is dashed here as everywhere; anyone else with that colour differs too.
    const mates = (r) => (onScreen(sid(r)) ? second.has(r.num) : (r.d.drivers || []).filter((x) => x.team && x.team === r.driver.team).map((x) => Number(x.num)).sort((a, b) => a - b).indexOf(Number(r.num)) > 0);
    const dashes = dashList(items, mates);
    // A driver's second and third lap are lighter, on top of their own pattern: lines that lie this
    // close are hard to tell apart by pattern alone.
    for (const r of items) {
      const own = items.filter((x) => x.b === r.b && x.num === r.num), k = own.indexOf(r);
      r.twice = own.length > 1;
      r.color = k ? `color-mix(in srgb, ${r.driver.color} ${Math.max(20, 100 - k * 40)}%, #fff)` : r.driver.color;
    }
    shown = items;
    items.forEach((r, i) => { r.dash = dashes[i]; });
    const a = info(sel.s);
    const said = !sel.s ? (!ctx.sessions ? 'Loading…' : ctx.sessions.length ? 'Pick a session' : 'No saved session yet') : `${a?.circuit || ''}${a?.year ? ` ${a.year}` : ''}${isLocal(sel.s) ? (ctx.replay ? ' · up to the replay' : ' · as it runs') : ''}`;
    // What's on screen, or a session from the archive.
    const from = [...new Set([sel.s, sel.b].filter(Boolean).map((x) => (isLocal(x) ? ctx.source() : 'historical')))];
    patch($('cvSub'), `${said}|${from}`, `${from.map(source).join(' ')} ${esc(said)}`);
    renderTable(items);
    askTele(items);
    renderLap(items);
    renderSession(items);
  }

  root.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset.cv) {
      const v = t.value || null;
      t.blur();
      if (t.dataset.cv === 's') { sel = { ...sel, s: v, b: null, picks: [] }; want = null; }
      else { sel.b = v; sel.picks = sel.picks.filter((p) => !p.b); if (v) sel.auto = v; }
      view = [0, 1];
      changed();
      return;
    }
    if (t.dataset.cvLap) { t.blur(); const p = shown[Number(t.dataset.cvLap)]?.pick; if (p) p.lap = /^\d+$/.test(t.value) ? Number(t.value) : t.value; changed(); }
  });
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.cvAgain !== undefined) {
      for (const [k, d] of data) if (d.error) data.delete(k);
      if (tele?.error) tele = null;
      ctx.touch();
    } else if (b.dataset.cvDrv) {
      const [, sec, num] = /^(b\.)?(.+)$/.exec(b.dataset.cvDrv), mine = (p) => p.b === Boolean(sec) && p.num === num;
      if (sel.picks.some(mine)) sel.picks = sel.picks.filter((p) => !mine(p)); else if (sel.picks.length < MAX) sel.picks.push({ b: Boolean(sec), num, lap: 'best' });
      changed();
    } else if (b.dataset.cvX) {
      sel.picks = sel.picks.filter((p) => p !== shown[Number(b.dataset.cvX)]?.pick);
      changed();
    } else if (b.dataset.cvMore) {
      const r = shown[Number(b.dataset.cvMore)];
      if (!r || sel.picks.length >= MAX) return;
      sel.picks.splice(sel.picks.indexOf(r.pick) + 1, 0, { b: r.b, num: r.num, lap: nextLap(r.d, r.num, shown.filter((x) => x.b === r.b && x.num === r.num).map((x) => x.lapData?.lap)) });
      changed();
    } else if (b.dataset.cvRef) {
      const p = shown[Number(b.dataset.cvRef)]?.pick;
      if (!p) return;
      sel.picks = [p, ...sel.picks.filter((x) => x !== p)];
      changed();
    } else if (b.dataset.cvZoom) { view = b.dataset.cvZoom.split(',').map(Number); ctx.touch(); }
    else if (b.dataset.cvWhole) { sel.whole = b.dataset.cvWhole === '1'; tele = null; ctx.touch(); }
  });
  return { show, render, hide() { clearTimeout(teleTimer); if (tele?.loading) tele = null; cross(null); } };
}
