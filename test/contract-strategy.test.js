// The strategy engine, as promised in docs/beta/CONTRACTS.md §6, on a race with exact lap times whose
// best stop can be worked out by hand.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { applyItem } from '../public/merge.js';
import { History } from '../lib/history.js';
import { Archive } from '../lib/archive.js';
import { assertStrategy, missing, optional } from './helpers/checks.js';
import { startServer } from './helpers/run.js';
import { lapDone, sessionState } from './helpers/fixtures.js';

const engine = await optional('../../public/strategy.js', 'strategy.js');
const skip = engine ? false : 'public/strategy.js isn\'t in this build yet';
const s = await startServer();
after(() => s.close());
const noHttp = await missing(s, '/api/strategy?id=x&driver=1');

// lap time = 80 + car + tyre + wear × age − 0.066 × lap; the fuel is 3.3 s over 50 laps.
const TOTAL = 50, FUEL = 3.3 / TOTAL, LOSS = 38;
// Ordinary tyres: the engine starts out from typical values and moves away from them only as far as the
// laps are worth, so with unusual ones it would rightly answer something in between.
const TYRE = { MEDIUM: [0, 0.06], HARD: [0.5, 0.04], SOFT: [-0.6, 0.1] };
// Twenty cars, so that in every lap there are tyres of different ages to compare: number → what it
// started on, and [lap, tyre] of its stop. Each is 0.05 s a lap slower than the one before.
const M = 'MEDIUM', H = 'HARD', S = 'SOFT';
const FIELD = { 1: [M], 4: [M], 16: [M], 44: [M], 63: [M], 81: [M], 2: [M, 8, H], 3: [M, 9, H], 5: [M, 10, H], 6: [M, 11, H], 7: [H, 7, M], 8: [H, 9, M], 9: [H, 11, M], 10: [H, 13, M], 11: [S, 8, M], 12: [S, 10, M], 14: [S, 9, H], 15: [S, 11, H], 17: [S, 13, M], 18: [S, 14, H] };
const START = Date.parse('2025-05-04T13:00:00Z');

// The race after `done` laps.
function race({ done = 20, field = FIELD, info = {}, patch } = {}) {
  const CARS = Object.fromEntries(Object.keys(field).map((n) => [n, Object.keys(FIELD).indexOf(n) * 0.05]));
  let state = {}, t = START;
  const h = new History();
  const go = (item) => { state = applyItem(state, item); h.observe(item, state); };
  const first = sessionState({ start: START, status: 'Started', totalLaps: TOTAL, ...info });
  for (const part of [first.DriverList, first.TimingData.Lines, first.TimingAppData.Lines]) {
    for (const n of Object.keys(field)) part[n] ||= { ...structuredClone(part[81]), RacingNumber: n, ...(part[81].Tla ? { Tla: `T${n}` } : {}) };
    for (const n of Object.keys(part)) if (!field[n]) delete part[n];
  }
  for (const [n, l] of Object.entries(first.TimingAppData.Lines)) l.Stints[0].Compound = field[n][0];
  go({ t, kind: 'snap', data: first });
  const clock = Object.fromEntries(Object.keys(CARS).map((n) => [n, 0]));
  for (let lap = 1; lap <= done; lap++) {
    const ups = [];
    for (const n of Object.keys(CARS)) {
      const [start, ...stop] = field[n], second = stop.length && lap > stop[0];
      const [offset, wear] = TYRE[second ? stop[1] : start] || [0, 0], age = second ? lap - stop[0] : lap;
      const secs = 80 + CARS[n] + offset + wear * age - FUEL * lap + (second && age === 1 ? 22 : 0) + (lap === 1 ? 6 : 0);
      clock[n] += secs;
      ups.push([clock[n], n, secs, second ? 1 : 0, age, stop]);
    }
    ups.sort((a, b) => a[0] - b[0]);
    ups.forEach(([at, n, secs, stint, age, stop], i) => {
      t = START + Math.round(at * 1000);
      go({ t, kind: 'u', topic: 'TimingData', data: lapDone(n, lap, secs, { pos: i + 1, gap: i ? `+${(at - ups[0][0]).toFixed(3)}` : `LAP ${lap}` }) });
      go({ t, kind: 'u', topic: 'TimingAppData', data: { Lines: { [n]: { Stints: { [stint]: { ...(age === 1 && stint ? { Compound: stop[1], New: 'true', StartLaps: 0 } : {}), TotalLaps: age } } } } } });
      if (stop?.[0] === lap) go({ t: t + 1000, kind: 'u', topic: 'PitLaneTimeCollection', data: { PitTimes: { [n]: { RacingNumber: n, Duration: '23.0', Lap: String(lap) } } } });
    });
    go({ t, kind: 'u', topic: 'LapCount', data: { CurrentLap: Math.min(TOTAL, lap + 1) } });
  }
  patch?.(state);
  return { state, history: h.entries };
}
const analyse = (r, o = {}) => engine.analyse({ ...r, driver: '1', pitLossManual: LOSS, ...o });

test('the tyre model comes back out of the lap times', { skip }, () => {
  const r = analyse(race());
  assertStrategy(r, { lap: 20, total: TOTAL });
  assert.deepEqual([r.ok, r.driver, r.lap, r.totalLaps, r.tyre.compound, r.tyre.age], [true, '1', 20, TOTAL, 'MEDIUM', 20]);
  const { MEDIUM, HARD } = r.model.compounds;
  assert.deepEqual([MEDIUM.source, HARD.source], ['session', 'session']);
  for (const [c, m] of [['MEDIUM', MEDIUM], ['HARD', HARD], ['SOFT', r.model.compounds.SOFT]]) {
    assert.ok(Math.abs(m.deg - TYRE[c][1]) < 0.02, `${c} wears ${m.deg} a lap, really ${TYRE[c][1]}`);
    assert.ok(Math.abs(m.offset - MEDIUM.offset - TYRE[c][0]) < 0.15, `${c} is ${m.offset - MEDIUM.offset} off the medium, really ${TYRE[c][0]}`);
  }
  assert.equal(r.model.pitLoss.secs, LOSS);
});

// By hand. Car 1 has 20 laps on its mediums and 30 to go. Stopping at the end of lap p leaves 50 − p
// laps on the new tyre. One lap more on the mediums costs 0.06 (p + 1) and saves the last lap on the new
// ones. For softs that is −0.6 + 0.1 (50 − p), so staying out is worth it as long as
//   0.06 p + 0.06 < −0.6 + 5 − 0.1 p   →   p < 27.1
// so 27 → 28 still gains and 28 → 29 doesn't: softs on lap 28. Mediums for laps 21 to 28 lose 0.06 ×
// 196 = 11.76, softs for 22 laps −13.2 + 0.1 × 253 = 12.1: 23.86 together. Every lap away from that
// costs 0.08 x², so within 1.5 s is x ≤ 4.3: laps 24 to 32.
// For hards 0.06 p + 0.06 < 0.5 + 2 − 0.04 p, lap 25: 0.06 × 115 + 12.5 + 0.04 × 325 = 32.4, so 8.5 worse.
// Two stops can do no better than lap 21 and two sets of softs, 1.26 + 2.1 + 3.0: 17.5 better on tyres
// for 38 s in the pits.
test('the best stop is the one worked out by hand', { skip }, () => {
  const r = analyse(race());
  assert.ok(Math.abs(r.window.best - 28) <= 1, `best on lap ${r.window.best}`);
  assert.ok(Math.abs(r.window.from - 24) <= 2 && Math.abs(r.window.to - 32) <= 2, `${r.window.from}–${r.window.to}`);
  const [best] = [...r.plans].sort((a, b) => a.total - b.total);
  assert.deepEqual([best.delta, best.stops], [0, [{ lap: r.window.best, compound: S }]]);
  const hard = r.plans.find((p) => p.stops.length === 1 && p.stops[0].compound === H);
  if (hard) assert.ok(Math.abs(hard.delta - 8.5) < 3 && Math.abs(hard.stops[0].lap - 25) <= 1, JSON.stringify(hard));
  for (const p of r.plans.filter((x) => x.stops.length === 2)) assert.ok(p.delta > 19 && p.delta < 60, JSON.stringify(p));
  for (const p of r.plans) assert.ok(p.stops.some((x) => x.compound !== M), 'two dry compounds have to be used');
  // 30 laps at 80 s, less the fuel (0.066 × the laps 21 to 50, which add up to 1065), the tyres and the pits.
  assert.ok(Math.abs(best.total - (2400 - 70.29 + 23.86 + LOSS)) < 5, `${best.total}, by hand ${(2400 - 70.29 + 23.86 + LOSS).toFixed(1)}`);
  assert.notEqual(r.confidence.level, 'low', r.confidence.reasons.join('; '));
});

// Whatever it takes the tyres to be, the plan must be the best there is with those: every plan with one
// or two stops, tried one after the other.
test('no plan beats the one it gives, going by its own tyre model', { skip }, () => {
  for (const done of [12, 20, 31]) {
    const r = analyse(race({ done })), m = r.model.compounds;
    const run = (c, age, n) => { let t = 0; for (let k = 1; k <= n; k++) t += m[c].offset + m[c].deg * (age + k); return t; };
    let best = Infinity, first;
    for (let p = done + 1; p <= TOTAL - 5; p++) {
      for (const c of [S, M, H]) {
        if (c !== M) { const t = run(M, done, p - done) + run(c, 0, TOTAL - p) + LOSS; if (t < best) [best, first] = [t, p]; }
        for (let q = p + 5; q <= TOTAL - 5; q++) for (const d of [S, M, H]) {
          if (c === M && d === M) continue;
          const t = run(M, done, p - done) + run(c, 0, q - p) + run(d, 0, TOTAL - q) + 2 * LOSS;
          if (t < best) [best, first] = [t, p];
        }
      }
    }
    assert.ok(Math.abs(r.window.best - first) <= 1, `after lap ${done}: lap ${r.window.best}, by trying them all ${first}`);
  }
});

test('the same in, the same out; and what goes in is left alone', { skip }, () => {
  const a = race(), before = JSON.stringify(a);
  const one = analyse(a), two = analyse(structuredClone(a));
  assert.deepEqual(one, two);
  assert.equal(JSON.stringify(a), before);
});

test('asked about an earlier lap, it doesn\'t know what came after', { skip }, () => {
  const a = race({ done: 20 }), b = structuredClone(a);
  for (const e of b.history) if (e.k === 'lap' && e.lap > 16) e.time = '1:59.000';
  const [x, y] = [a, b].map((r) => analyse(r, { atLap: 16 }));
  assert.equal(x.ok, true, x.reason);
  assert.equal(x.lap, 16);
  assert.equal(x.tyre.age, 16);
  assert.deepEqual(x, y);
});

test('when everybody is on the same tyre, all it can do is guess, and it says so', { skip }, () => {
  const r = analyse(race({ field: { 1: [M], 4: [M], 16: [M], 44: [M], 63: [M], 81: [M] } }));
  assertStrategy(r, { lap: 20, total: TOTAL });
  for (const c of [S, H]) assert.equal(r.model.compounds[c].source, 'assumed', c);
  assert.equal(r.confidence.level, 'low');
  assert.ok(r.plans.every((p) => p.assumed === true));
});

test('when there is no honest answer it refuses, with a reason', { skip }, () => {
  const cases = {
    qualifying: race({ info: { name: 'Qualifying' } }),
    practice: race({ info: { name: 'Practice 2' } }),
    'two laps in': race({ done: 2 }),
    'no lap count': race({ patch: (st) => { delete st.LapCount; } }),
    intermediates: race({ field: { 1: ['INTERMEDIATE'], 4: ['INTERMEDIATE'], 16: ['INTERMEDIATE'] } }),
    'wet tyres fitted': race({ field: { ...FIELD, 1: [M, 15, 'WET'] } }),
    'the race is over': race({ patch: (st) => { st.SessionStatus.Status = 'Finished'; } }),
    'the last lap is done': race({ done: TOTAL, patch: (st) => { st.SessionStatus.Status = 'Finalised'; } }),
    'nothing at all': { state: {}, history: [] },
  };
  for (const [what, r] of Object.entries(cases)) {
    const x = analyse(r);
    assert.equal(x.ok, false, what);
    assertStrategy(x);
  }
  for (const driver of ['99', '', '__proto__', undefined]) {
    const x = analyse(race(), { driver });
    assert.equal(x.ok, false, `driver ${driver}`);
    assert.ok(x.reason);
  }
});

test('odd input: a retired car, holes in the history, junk entries', { skip }, () => {
  assertStrategy(analyse(race({ patch: (st) => { st.TimingData.Lines[1].Retired = true; } })));
  const r = race();
  r.history = r.history.filter((e) => !(e.k === 'lap' && e.lap % 4 === 0)).concat([{ k: 'lap', n: '1', lap: null, time: 'x' }, { k: 'lap' }, {}]);
  assertStrategy(analyse(r));
});

test('over HTTP: the engine\'s answer for a saved session; refusals and errors', { skip: skip || noHttp }, async () => {
  const archive = new Archive({ dataDir: s.dataDir, getRaces: () => [] });
  const r = race();
  const id = (await archive.save(r.state, { key: 'k', entries: r.history })).replaceAll('\\', '/');
  const get = (q) => s.api(`/api/strategy?${q}`);
  const a = await get(`id=${encodeURIComponent(id)}&driver=1`), b = await get(`id=${encodeURIComponent(id)}&driver=1`);
  assert.equal(a.status, 200);
  assertStrategy(a.body, { lap: 20, total: TOTAL });
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(a.body.model.compounds.MEDIUM, JSON.parse(JSON.stringify(engine.analyse({ ...r, driver: '1' }).model.compounds.MEDIUM)));
  assert.equal((await get(`id=${encodeURIComponent(id)}&driver=1&lap=12`)).body.lap, 12);
  for (const [q, codes] of [[`id=${encodeURIComponent(id)}`, [400]], ['driver=1', [400, 404]], ['id=../../x&driver=1', [400, 404]], [`id=${encodeURIComponent('2025/R09 - Nope/R')}&driver=1`, [404]], [`id=${encodeURIComponent(id)}&driver=1&lap=abc`, [400]], [`id=${encodeURIComponent(id)}&driver=1&lap=-3`, [400]]]) {
    const x = await get(q);
    assert.ok(codes.includes(x.status), `${q}: ${x.status} ${x.text.slice(0, 80)}`);
    assert.equal(typeof x.body.error, 'string');
  }
  const live = await get('id=live&driver=1'); // nothing is on
  assert.ok(live.status === 404 || live.body.ok === false, live.text.slice(0, 100));
});
