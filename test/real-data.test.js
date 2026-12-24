// Checks against real sessions, for whoever has some:
//
//   F1LIVE_REAL_DATA=<folder with sessions/2026/R01 - Melbourne/{Q,R}> node --test test/real-data.test.js
//
// The data is F1's and stays out of this repository, so nothing here quotes it: these are rules that
// must hold (a lap is as long as F1 says, cars cross the line at the speed F1 measured, …). What they
// are checked against is worked out here from the raw recording, not by the code being tested.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { History } from '../lib/history.js';
import { Archive } from '../lib/archive.js';
import { Player } from '../lib/recorder.js';
import { applyItem, clone, sessionKey } from '../public/merge.js';
import { removeDir, startServer, tempDir } from './helpers/run.js';
import { assertStrategy, median, missing, optional, secsOf } from './helpers/checks.js';

const SOURCE = process.env.F1LIVE_REAL_DATA;
const skip = SOURCE ? false : 'needs F1LIVE_REAL_DATA=<folder>';
const WEEKEND = '2026/R01 - Melbourne', Q = `${WEEKEND}/Q`, R = `${WEEKEND}/R`;

let dataDir, server;
const noCompare = { skip }, noHistory = { skip }, noStrategy = { skip };
if (SOURCE) {
  dataDir = tempDir(); // a copy: the original is only read
  fs.cpSync(path.join(SOURCE, 'sessions'), path.join(dataDir, 'sessions'), { recursive: true });
  for (const f of fs.readdirSync(dataDir, { recursive: true })) fs.chmodSync(path.join(dataDir, f), 0o755);
  server = await startServer({ dataDir });
  noCompare.skip = await missing(server, '/api/compare/laps?id=x');
  noHistory.skip = await missing(server, '/api/history/session?id=x');
  noStrategy.skip = await missing(server, '/api/strategy?id=x');
}
after(async () => { await server?.close(); if (dataDir) removeDir(dataDir); });

// ---------- the recording, read here ----------
const cache = new Map();
function session(id) {
  if (cache.has(id)) return cache.get(id);
  const dir = path.join(dataDir, 'sessions', ...id.split('/'));
  const file = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  const items = zlib.gunzipSync(fs.readFileSync(path.join(dir, 'feed.jsonl.gz'))).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
  const s = { id, items, state: file('state.json'), history: file('history.json'), laps: {}, samples: {} };
  // laps[num][lap] = { t, secs, s, fl }: when it was completed, F1's time, sectors, and speed at the line.
  const sec = {};
  for (const it of items) {
    if (it.topic === 'CarData') {
      for (const e of it.data.Entries) for (const [n, c] of Object.entries(e.Cars)) (s.samples[n] ||= []).push([Date.parse(e.Utc), c[1]]);
    }
    if (it.topic !== 'TimingData') continue;
    for (const [n, l] of Object.entries(it.data.Lines || {})) {
      for (const [i, x] of Object.entries(l.Sectors || {})) if (x?.Value) { if (i === '0') sec[n] = []; (sec[n] ||= [])[i] = Number(x.Value); }
      if (!l.NumberOfLaps) continue;
      (s.laps[n] ||= {})[l.NumberOfLaps] = { t: it.t, secs: secsOf(l.LastLapTime?.Value), s: sec[n]?.length === 3 ? [...sec[n]] : null, fl: Number(l.Speeds?.FL?.Value) || null };
    }
  }
  cache.set(id, s);
  return s;
}
// F1's merge rules once more, written apart from public/merge.js.
function merge(a, b) {
  if (b === null || typeof b !== 'object' || Array.isArray(b)) return structuredClone(b);
  const out = Array.isArray(a) ? [...a] : a && typeof a === 'object' ? { ...a } : {};
  for (const k in b) if (k !== '_deleted' || !Array.isArray(b[k])) out[k] = merge(out[k], b[k]);
  for (const k of Array.isArray(b._deleted) ? b._deleted : []) if (Array.isArray(out)) out[k] = null; else delete out[k];
  return out;
}
const stateAt = (s, t) => {
  let st = {};
  for (const it of s.items) {
    if (it.t > t) break;
    if (it.kind === 'snap') st = it.data;
    else st = { ...st, [it.topic]: ['Position', 'CarData', 'Heartbeat'].includes(it.topic) ? it.data : merge(st[it.topic], it.data) };
  }
  return JSON.parse(JSON.stringify(st));
};
const tlaOf = (s, n) => s.state.DriverList[n].Tla;
const order = (s) => Object.entries(s.state.TimingData.Lines).sort((a, b) => a[1].Position - b[1].Position).map(([n]) => n);
// A driver's quickest lap with a whole set of sectors.
const best = (s, n) => Object.entries(s.laps[n] || {}).filter(([, l]) => l.secs && l.s).sort((a, b) => a[1].secs - b[1].secs).map(([lap]) => Number(lap))[0];

// ---------- today's code ----------
function rebuilt(s) {
  if (s.rebuilt) return s.rebuilt;
  const h = new History();
  let st = {};
  for (const it of s.items) { st = applyItem(st, clone(it)); h.observe(it, st); }
  h.last();
  return (s.rebuilt = h);
}
for (const id of [Q, R]) {
  test(`${id.slice(-1)}: history rebuilt from the recording is the history that was saved`, { skip }, () => {
    const s = session(id), h = rebuilt(s);
    const from = s.items[0].t;
    for (const k of ['lap', 'pit', 'pass', 'ts']) {
      const pick = (e) => e.k === k && e.t > from;
      assert.deepEqual(h.entries.filter(pick), s.history.entries.filter(pick), k);
    }
    // The version that saved these joined sectors of different laps now and then (see
    // regress-history.test.js), so only those that add up to their lap are held to.
    const secs = h.entries.filter((e) => e.k === 'sec').map((e) => JSON.stringify(e));
    for (const e of s.history.entries) if (e.k === 'sec' && Math.abs(e.s3[0] + e.s3[1] + e.s3[2] - s.laps[e.n]?.[e.lap]?.secs) < 0.0025) assert.ok(secs.includes(JSON.stringify(e)), `sectors of ${e.n}, lap ${e.lap}`);
  });

  test(`${id.slice(-1)}: every lap F1 counted is in the history once, with F1's time`, { skip }, () => {
    const s = session(id), seen = new Set();
    for (const e of s.history.entries.filter((x) => x.k === 'lap')) {
      const key = `${e.n}|${e.lap}`, mine = s.laps[e.n]?.[e.lap];
      assert.ok(!seen.has(key), `${key} twice`);
      seen.add(key);
      assert.ok(mine, `${key} is not in the recording`);
      if (mine.secs) assert.equal(secsOf(e.time), mine.secs, key);
    }
    for (const [n, l] of Object.entries(s.laps)) for (const lap of Object.keys(l)) assert.ok(seen.has(`${n}|${lap}`), `lap ${lap} of car ${n} is missing`);
  });

  test(`${id.slice(-1)}: sectors belong to the lap they are filed under`,
    { skip }, () => {
    const s = session(id);
    let checked = 0, off = 0;
    for (const e of rebuilt(s).entries.filter((x) => x.k === 'sec')) {
      const lap = s.laps[e.n]?.[e.lap];
      if (!lap?.secs) continue;
      checked++;
      if (Math.abs(e.s3[0] + e.s3[1] + e.s3[2] - lap.secs) > 0.0025) off++;
    }
    assert.ok(checked > 100);
    assert.equal(off, 0, `${off} of ${checked} laps are not the sum of their sectors`);
  });

  test(`${id.slice(-1)}: opening the recording anywhere gives the state as it was`, { skip }, async () => {
    const s = session(id), first = s.items[0].t, last = s.items.at(-1).t;
    const player = new Player({ archive: new Archive({ dataDir, getRaces: () => [] }) });
    for (const f of [0, 0.31, 0.77, 1]) {
      const w = JSON.parse(await player.window(id, first + f * (last - first), 20000, false, true));
      assert.ok(w.t >= w.start && w.t <= w.end);
      assert.deepEqual(w.state, stateAt(s, w.t), `at ${f}`);
      assert.equal(w.items.length, s.items.filter((i) => i.t > w.t && i.t <= w.t + 20000).length);
    }
  });
}

test('R: one mark per VSC in the replay bar, and the front page counts the same', { skip }, async () => {
  const s = session(R);
  // A VSC runs from status 6 to the next that is neither 6 nor 7.
  let vsc = 0, on = false;
  for (const it of s.items) {
    if (it.topic !== 'TrackStatus' || !it.data.Status) continue;
    if (it.data.Status === '6' && !on) vsc++;
    on = it.data.Status === '6' || it.data.Status === '7';
  }
  assert.ok(vsc > 0);
  const w = (await server.api(`/api/replay?id=${encodeURIComponent(R)}&marks=1&span=10000`)).body;
  assert.equal(w.marks.filter((m) => m.k === 'vsc').length, vsc);
  assert.equal((await server.api(`/api/summary?id=${encodeURIComponent(R)}`)).body.vsc, vsc);
});

// ---------- comparison ----------
const sel = (id, n, lap) => encodeURIComponent(`${id}~${n}~${lap}`);
async function telemetry(sels, points = 400) {
  const [ref, ...rest] = sels.map((x) => sel(...x));
  const r = await server.api(`/api/compare/telemetry?ref=${ref}${rest.map((x) => `&with=${x}`).join('')}&points=${points}`, { ms: 60000 });
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.body.compatible, true, JSON.stringify(r.body.notes));
  return r.body;
}
// Laps to try: the best of the first six in qualifying, and single race laps of six cars.
const qualiSet = () => order(session(Q)).slice(0, 6).map((n) => [Q, n, best(session(Q), n)]);
const raceSet = (lap) => order(session(R)).filter((n) => session(R).laps[n]?.[lap]?.secs).slice(0, 6).map((n) => [R, n, lap]);
const official = ([id, n, lap]) => session(id).laps[n][lap];

test('compare: the delta at the finish is the difference in F1\'s lap times', noCompare, async () => {
  for (const set of [qualiSet(), raceSet(8), raceSet(30), [qualiSet()[0], raceSet(50)[0]]]) {
    const r = await telemetry(set);
    r.traces.forEach((tr, i) => {
      assert.ok(Math.abs(tr.secs - official(set[i]).secs) < 1e-6);
      assert.equal(tr.delta.length, 400);
      const want = official(set[i]).secs - official(set[0]).secs;
      assert.ok(Math.abs(tr.delta.at(-1) - want) <= 0.005, `${set[i]}: ${tr.delta.at(-1)}, F1 says ${want.toFixed(3)}`);
    });
    assert.ok(r.traces[0].delta.every((d) => d === null || Math.abs(d) < 0.0005), 'the reference is level with itself');
  }
});

test('compare: at the end of sectors 1 and 2 the delta is what F1\'s sector times say', noCompare, async () => {
  const errs = [];
  for (const set of [qualiSet(), raceSet(8), raceSet(30)]) {
    const r = await telemetry(set, 1000), ref = official(set[0]);
    // Where the reference car is after s seconds, from its own returned speeds: time runs as 1/speed.
    const v = r.traces[0].speed, cum = [0];
    for (let i = 1; i < v.length; i++) cum.push(cum[i - 1] + 2 / ((v[i] ?? v[i - 1]) + v[i - 1]));
    set.forEach((x, k) => {
      if (!k || !official(x).s || !ref.s) return;
      for (const sectors of [1, 2]) {
        const sum = (l) => l.s.slice(0, sectors).reduce((a, b) => a + b, 0);
        const i = cum.findIndex((c) => c / cum.at(-1) >= sum(ref) / ref.secs);
        if (r.traces[k].delta[i] != null) errs.push(Math.abs(r.traces[k].delta[i] - (sum(official(x)) - sum(ref))));
      }
    });
  }
  assert.ok(errs.length >= 20, `only ${errs.length} compared`);
  assert.ok(median(errs) < 0.08, `median ${median(errs).toFixed(3)} s off`);
});

test('compare: cars cross the line at the speed F1 measured there', noCompare, async () => {
  const errs = { [Q]: [], [R]: [] };
  for (const set of [qualiSet(), raceSet(5), raceSet(20), raceSet(40), raceSet(55)]) {
    const r = await telemetry(set);
    r.traces.forEach((tr, i) => {
      const fl = official(set[i]).fl;
      if (fl > 200 && tr.speed.at(-1) != null) errs[set[i][0]].push(Math.abs(tr.speed.at(-1) - fl));
    });
  }
  assert.ok(errs[R].length >= 15 && errs[Q].length >= 2, `${errs[R].length} and ${errs[Q].length} laps to compare`);
  assert.ok(median([...errs[R], ...errs[Q]]) <= 3, `median ${median([...errs[R], ...errs[Q]])} km/h off`);
});

test('compare: the slow corners of six drivers are at the same place in the lap', noCompare, async () => {
  for (const set of [qualiSet(), raceSet(30)]) {
    const { traces } = await telemetry(set, 1000);
    const v0 = traces[0].speed;
    const low = (v, a, b) => { let k = -1; for (let i = Math.max(0, a); i <= Math.min(v.length - 1, b); i++) if (v[i] != null && (k < 0 || v[i] < v[k])) k = i; return k; };
    // A corner: the slowest point within 3% of the lap either side, with at least 40 km/h more on both.
    const corners = [];
    for (let i = 30; i < 970; i++) {
      if (v0[i] == null || low(v0, i - 30, i + 30) !== i) continue;
      if (Math.max(...v0.slice(i - 30, i)) - v0[i] > 40 && Math.max(...v0.slice(i, i + 31)) - v0[i] > 40) corners.push(i);
    }
    assert.ok(corners.length >= 4, `${corners.length} corners found`);
    const off = traces.slice(1).flatMap((tr) => corners.map((c) => Math.abs(low(tr.speed, c - 25, c + 25) - c) / 1000));
    assert.ok(median(off) <= 0.005, `median ${(median(off) * 100).toFixed(2)}% of the lap apart`);
  }
});

test('compare: speeds are the car\'s own, holes stay holes, and the length is a lap of Melbourne', noCompare, async () => {
  const set = qualiSet(), r = await telemetry(set, 1000);
  assert.ok(Math.abs(r.lengthM - 5278) < 5278 * 0.03, `${r.lengthM} m`); // the circuit's published length
  r.traces.forEach((tr, i) => {
    const { t, secs } = official(set[i]);
    const mine = session(Q).samples[set[i][1]].filter(([u]) => u > t - secs * 1000 - 4000 && u < t).map((x) => x[1]);
    const real = tr.speed.filter((x) => x != null);
    assert.ok(Math.max(...real) <= Math.max(...mine) && Math.min(...real) >= Math.min(...mine), 'nothing above or below what was sent');
    assert.ok(tr.coverage > 0.8 && tr.coverage <= 1, `coverage ${tr.coverage}`);
    for (const g of tr.gear) assert.ok(g === null || (Number.isInteger(g) && g >= 0 && g <= 8));
    for (const b of tr.brake) assert.ok(b === null || b === 0 || b === 1);
    for (const x of tr.throttle) assert.ok(x === null || (x >= 0 && x <= 100), `throttle ${x}`);
  });
});

test('compare: the list of laps is F1\'s, with one best per driver', noCompare, async () => {
  for (const id of [Q, R]) {
    const s = session(id), r = await server.api(`/api/compare/laps?id=${encodeURIComponent(id)}`, { ms: 60000 });
    assert.equal(r.status, 200);
    for (const [n, laps] of Object.entries(r.body.laps)) {
      for (const l of laps) {
        const mine = s.laps[n]?.[l.lap];
        assert.ok(mine, `${n} lap ${l.lap}`);
        if (mine.secs && l.secs != null) assert.ok(Math.abs(l.secs - mine.secs) < 1e-6, `${n} lap ${l.lap}`);
      }
      assert.ok(laps.filter((l) => l.best).length <= 1);
    }
    assert.equal(r.body.telemetry, 'yes');
    assert.ok(Object.keys(r.body.laps).length >= 18);
  }
});

// ---------- digests ----------
const numOf = (x) => String(x.num ?? x.n ?? x.number ?? x.driver);
test('digest: results in F1\'s final order, stints as F1 lists them, the VSCs counted once', noHistory, async () => {
  for (const id of [Q, R]) {
    const s = session(id), r = await server.api(`/api/history/session?id=${encodeURIComponent(id)}`, { ms: 60000 });
    assert.equal(r.status, 200, r.text.slice(0, 200));
    assert.deepEqual(r.body.results.map(numOf), order(s));
    r.body.results.forEach((x, i) => assert.equal(Number(x.pos ?? x.position), i + 1));
    // F1 names the best lap of every stint: it has to be on that stint here too.
    for (const [n, l] of Object.entries(s.state.TimingAppData.Lines)) Object.values(l.Stints || {}).forEach((x, i) => {
      const st = r.body.stints.find((y) => numOf(y) === n && y.stint === i + 1);
      if (st && x.LapNumber && x.LapTime) assert.ok(x.LapNumber > st.from && x.LapNumber <= st.to, `${id} ${tlaOf(s, n)}: lap ${x.LapNumber} in ${st.from}-${st.to}`);
    });
    if (id !== R) continue;
    const mine = {};
    for (const [n, l] of Object.entries(s.state.TimingAppData.Lines)) {
      mine[n] = Object.values(l.Stints || {}).filter((x) => x && x.TotalLaps - (x.StartLaps || 0) > 0).map((x) => x.Compound);
    }
    const theirs = {};
    for (const x of r.body.stints) {
      const rows = Array.isArray(x.stints) ? x.stints : [x];
      for (const y of rows) (theirs[numOf(x)] ||= []).push(String(y.compound));
    }
    for (const n of Object.keys(mine)) if (mine[n].length) assert.deepEqual(theirs[n], mine[n], tlaOf(s, n));
    const vsc = s.items.filter((i) => i.topic === 'TrackStatus' && i.data.Status === '6').length;
    assert.equal(r.body.neutralised.vsc, vsc);
  }
});

test('trends: quali gap to the fastest lap, race pace around the field\'s', noHistory, async () => {
  const s = session(Q);
  const r = (await server.api('/api/history/trends?metric=quali&season=2026')).body;
  // From the last part each driver ran in, against the session's fastest lap.
  const part = (l) => Object.values(l.BestLapTimes || {}).map((x) => secsOf(x?.Value)).filter(Boolean).at(-1);
  const top = Math.min(...Object.values(s.state.TimingData.Lines).flatMap((l) => Object.values(l.BestLapTimes || {}).map((x) => secsOf(x?.Value)).filter(Boolean)));
  let n = 0;
  for (const x of r.series) {
    const num = Object.keys(s.state.DriverList).find((k) => tlaOf(s, k) === x.key || tlaOf(s, k) === x.label);
    const p = x.points.find((y) => y.id === Q);
    if (!num || !p || p.value == null) continue;
    n++;
    assert.ok(Math.abs(p.value - (part(s.state.TimingData.Lines[num]) / top - 1) * 100) < 0.002, `${x.label}: ${p.value}`);
  }
  assert.ok(n >= 10, `${n} drivers compared`);
  const race = (await server.api('/api/history/trends?metric=race&season=2026')).body;
  const vals = race.series.flatMap((x) => x.points.map((p) => p.value)).filter((v) => v != null);
  assert.ok(vals.length >= 10 && vals.some((v) => v < 0) && vals.some((v) => v > 0) && vals.every((v) => Math.abs(v) < 8), vals.join(' '));
});

// ---------- strategy ----------
const engine = SOURCE && await optional('../../public/strategy.js', 'strategy.js');
test('strategy at laps 10, 25 and 45: finite, the same twice, labelled', { skip: skip || (!engine && 'public/strategy.js isn\'t in this build yet') }, () => {
  const s = session(R), total = Number(s.state.LapCount.TotalLaps);
  let answered = 0;
  for (const lap of [10, 25, 45]) {
    const t = Math.min(...Object.values(s.laps).map((l) => l[lap]?.t ?? Infinity));
    const state = stateAt(s, t), history = s.history.entries.filter((e) => e.t <= t);
    const before = JSON.stringify([state, history]);
    for (const driver of order(s)) {
      const args = () => ({ state: clone(state), history: clone(history), driver });
      const a = engine.analyse(args()), b = engine.analyse(args());
      assert.deepEqual(a, b);
      assertStrategy(a, { lap: Number(state.TimingData.Lines[driver].NumberOfLaps), total });
      if (a.ok) answered++;
      engine.analyse({ state, history, driver });
    }
    assert.equal(JSON.stringify([state, history]), before, 'what it is given is left as it was');
  }
  assert.ok(answered >= 30, `an answer for ${answered} of ${3 * order(s).length}`);
});

test('strategy over HTTP is the engine\'s, and a finished race is refused', noStrategy, async () => {
  const s = session(R), n = order(s)[3];
  const get = (q) => server.api(`/api/strategy?id=${encodeURIComponent(R)}&driver=${n}${q}`, { ms: 60000 });
  const a = await get('&lap=25'), b = await get('&lap=25');
  assert.equal(a.status, 200, a.text.slice(0, 200));
  assert.deepEqual(a.body, b.body);
  assertStrategy(a.body, { lap: 25, total: Number(s.state.LapCount.TotalLaps) });
  assert.equal(a.body.ok, true, a.body.reason);
  const over = await get('');
  assert.equal(over.body.ok, false);
  assertStrategy(over.body);
});

// ---------- alerts ----------
const watch = SOURCE && await optional('../../lib/events.js', 'events.js');
const noEvents = { skip: skip || (!watch && 'lib/events.js isn\'t in this build yet') };
// The recording as the server would see it. `cuts`: moments the connection drops, for `away` ms; with
// `restart` the server starts again as well. `known` is what is kept on disk.
function replay(s, { cuts = [], away = 0, restart = false, known = new Set() } = {}) {
  const events = [], make = () => new watch.EventWatch({ known: (id) => known.has(id), note: (id) => known.add(id) });
  let w = make(), state = {}, left = [...cuts], until = null;
  for (const it of s.items) {
    state = applyItem(state, clone(it));
    if (until == null && left.length && it.t >= left[0]) { until = left.shift() + away; if (restart) w = make(); }
    if (until != null) { // away: nothing is heard until the snapshot after it
      if (it.t < until) continue;
      until = null;
      events.push(...w.see({ t: it.t, kind: 'snap', data: clone(state) }, state, sessionKey(state)));
      continue;
    }
    events.push(...w.see(it, state, sessionKey(state)));
  }
  return { events, known };
}
const deployed = (l, c) => l.filter((e) => e.category === c && !/End$/.test(e.data?.kind || ''));

test('alerts from the real feed: every id once, one per VSC, and no flood', noEvents, () => {
  const rules = Object.fromEntries(['sc', 'vsc', 'red', 'session'].map((c) => [c, true])); // on by default
  for (const id of [Q, R]) {
    const s = session(id), { events } = replay(s);
    assert.ok(events.length > 5, `${events.length} events`);
    assert.equal(new Set(events.map((e) => e.id)).size, events.length, 'an id came twice');
    // Track status by itself, read here: how often each kind began.
    const began = { sc: 0, vsc: 0, red: 0 };
    let on = null;
    for (const it of s.items) {
      const k = it.topic === 'TrackStatus' && { 4: 'sc', 5: 'red', 6: 'vsc', 7: on }[it.data.Status];
      if (it.topic !== 'TrackStatus') continue;
      if (k && k !== on) began[k]++;
      on = k || null;
    }
    for (const c of Object.keys(began)) assert.equal(deployed(events, c).length, began[c], `${id} ${c}`);
    const usual = events.filter((e) => rules[e.category]);
    assert.ok(usual.length <= 25, `${usual.length} alerts with the usual rules`);
    for (const l of [events, usual]) {
      const t = l.map((e) => e.t), most = Math.max(...t.map((x) => t.filter((y) => y >= x && y < x + 60000).length));
      assert.ok(most <= (l === usual ? 5 : 40), `${most} in one minute`);
    }
    for (const e of events) {
      assert.ok(e.title && ['info', 'warn', 'critical'].includes(e.severity), JSON.stringify(e));
      assert.ok(e.drivers.every((n) => s.state.DriverList[n]) && e.drivers.length === e.tlas.length, JSON.stringify(e));
    }
  }
});

test('alerts: the same recording again, a dropped line or a restart add none', noEvents, () => {
  for (const id of [Q, R]) {
    const s = session(id), first = replay(s), ids = new Set(first.events.map((e) => e.id));
    assert.deepEqual(replay(s, { known: new Set(ids) }).events, [], 'played again');
    const t0 = s.items[0].t, span = s.items.at(-1).t - t0;
    const cuts = [0.12, 0.2, 0.35, 0.5, 0.66, 0.8, 0.95].map((f) => t0 + f * span);
    // And right after each safety car, VSC and red flag, when a repeat is most likely.
    for (const it of s.items) if (it.topic === 'TrackStatus' && '4567'.includes(it.data.Status)) cuts.push(it.t + 500, it.t + 15000);
    cuts.sort((a, b) => a - b);
    for (const restart of [false, true]) {
      const { events } = replay(s, { cuts, restart });
      assert.equal(new Set(events.map((e) => e.id)).size, events.length);
      for (const c of ['sc', 'vsc', 'red', 'session', 'penalty', 'pit']) {
        const n = (l) => deployed(l, c).length;
        assert.ok(n(events) <= n(first.events), `${id} ${c}: ${n(events)} with ${restart ? 'restarts' : 'drops'}, ${n(first.events)} without`);
      }
    }
    for (const away of [20000, 90000]) {
      const { events } = replay(s, { cuts: cuts.filter((c, i) => !i || c - cuts[i - 1] > 2 * away), away });
      for (const c of ['sc', 'vsc', 'red', 'session', 'penalty', 'pit']) assert.ok(deployed(events, c).length <= deployed(first.events, c).length, `${id} ${c}, away for ${away / 1000} s`);
    }
  }
});
