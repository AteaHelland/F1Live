import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse, pitLossFor } from '../public/strategy.js';
import { makeRace, noiseOf, START } from './helpers/race.js';

const near = (a, b, d, what = '') => assert.ok(Math.abs(a - b) <= d, `${what} ${a} should be within ${d} of ${b}`);
const model = { SOFT: [-0.6, 0.12], MEDIUM: [0, 0.07], HARD: [0.5, 0.04] };
// Stops spread over some laps, as in a real race: that's what tells the tyres from the track.
const field = (n = 10, stops = 15) => Array.from({ length: n }, (_, i) => ({
  num: String(i + 1), tla: `D${i}`, base: 90 + i * 0.12,
  // Every third car has stopped already, from each compound, so all three show up.
  stints: i % 3 === 0 ? [{ c: 'SOFT', laps: stops + (i % 5) - 2 }, { c: 'HARD' }] : i % 3 === 1 ? [{ c: 'MEDIUM' }] : [{ c: 'MEDIUM', laps: stops + ((i * 2) % 7) }, { c: 'HARD' }],
}));

test('finds the degradation and offsets the laps were made with, also on a track that gets quicker', () => {
  const real = { SOFT: [-0.9, 0.16], MEDIUM: [0, 0.1], HARD: [0.4, 0.06] };
  for (const evolution of [0, 2]) {
    const noise = noiseOf(0.4);
    const { state, history } = makeRace({ cars: field(20), model: real, total: 60, done: 42, noise: (n, lap) => noise(n, lap) + evolution * Math.exp(-lap / 6) });
    const r = analyse({ state, history, driver: '1' });
    assert.equal(r.ok, true, r.reason);
    const m = r.model.compounds;
    near(m.MEDIUM.deg, 0.1, 0.015, 'medium'); near(m.HARD.deg, 0.06, 0.02, 'hard'); near(m.SOFT.deg, 0.16, 0.025, 'soft');
    near(m.HARD.offset - m.MEDIUM.offset, 0.4, 0.15, 'hard offset');
    near(m.SOFT.offset - m.MEDIUM.offset, -0.9, 0.2, 'soft offset');
    assert.deepEqual([m.SOFT.source, m.MEDIUM.source, m.HARD.source], ['session', 'session', 'session']);
    near(r.model.fuelPerLap, 2.1 / 60, 1e-4); // 70 kg, 2026
    near(r.model.base - r.model.fuelPerLap * 42 + m.HARD.offset + m.HARD.deg * r.tyre.age, 90 + 0.4 + 0.06 * r.tyre.age - 42 * 0.035, 0.15, 'the pace now');
  }
});

test('before anyone has stopped, the laps say little about the tyres, whatever the times do', () => {
  const cars = Array.from({ length: 20 }, (_, i) => ({ num: String(i + 1), base: 90 + i * 0.1, stints: [{ c: i % 2 ? 'MEDIUM' : 'HARD' }] }));
  const { state, history } = makeRace({ cars, model, total: 60, done: 12, noise: (n, lap) => 2.5 * Math.exp(-lap / 5) });
  const r = analyse({ state, history, driver: '1' });
  assert.equal(r.confidence.level, 'low');
  assert.ok(r.model.compounds.HARD.deg > 0.01 && r.model.compounds.MEDIUM.deg > 0.03, 'a quicker track is not taken for tyres that don\'t wear');
});

test('pit loss: measured from the stops when there are enough, yours before that, the table last', () => {
  const { state, history } = makeRace({ cars: field(), model, total: 60, done: 30, loss: 24 });
  const r = analyse({ state, history, driver: '2' });
  assert.match(r.model.pitLoss.source, /worked out from \d stops/);
  near(r.model.pitLoss.secs, 24, 2.5);
  assert.equal(analyse({ state, history, driver: '2', pitLossManual: 19 }).model.pitLoss.secs, 19);
  const none = makeRace({ cars: field(6, 99), model, total: 60, done: 20, circuit: 'Monza' });
  assert.deepEqual(analyse({ ...none, driver: '2' }).model.pitLoss, { secs: 24, source: 'typical for this circuit', sc: 13.2, vsc: 15.6 });
  assert.equal(pitLossFor({}).source, 'default');
});

// The best race the slow way: every stop lap and compound, adding lap by lap.
function slow(r, total) {
  const m = r.model, out = [];
  const C = ['SOFT', 'MEDIUM', 'HARD'];
  const run = (stops) => {
    let c = r.tyre.compound, age = r.tyre.age, sum = 0, out2 = 0;
    for (let l = r.lap + 1; l <= total; l++) {
      age++;
      sum += m.base + m.compounds[c].offset + m.compounds[c].deg * age - m.fuelPerLap * l + out2;
      out2 = 0;
      const s = stops.find((x) => x.lap === l);
      if (s) { sum += m.pitLoss.secs; c = s.compound; age = 0; out2 = m.outLap; }
    }
    return sum;
  };
  const two = (list) => new Set([r.tyre.compound, ...list.map((s) => s.compound)]).size > 1;
  for (let a = r.lap + 1; a <= total - 5; a++) for (const x of C) {
    const one = [{ lap: a, compound: x }];
    if (two(one)) out.push([run(one), one]);
    for (let b = a + 5; b <= total - 5; b++) for (const y of C) { const p = [...one, { lap: b, compound: y }]; if (two(p)) out.push([run(p), p]); }
  }
  return out.sort((p, q) => p[0] - q[0]);
}

test('the best plan is the best of all plans, worked out the slow way', () => {
  for (const [loss, harsh] of [[21, 1], [14, 2.5]]) {
    const hard = Object.fromEntries(Object.entries(model).map(([c, [o, d]]) => [c, [o, d * harsh]]));
    const { state, history } = makeRace({ cars: field(), model: hard, total: 50, done: 20, loss });
    const r = analyse({ state, history, driver: '2' });
    const all = slow(r, 50);
    const quickest = r.plans.find((p) => p.delta === 0), first = r.plans[0];
    near(quickest.total, all[0][0], 0.1);
    assert.deepEqual(quickest.stops, all[0][1]);
    assert.ok(r.plans.every((p) => p.delta >= 0));
    // The one put first is the best with that many stops, and only another one for having fewer.
    near(first.total, all.find(([, p]) => p.length === first.stops.length)[0], 0.1);
    assert.equal(Boolean(first.why), first !== quickest);
    if (first !== quickest) assert.ok(first.stops.length < quickest.stops.length);
    // The window is the best race for each lap of the next stop, with as many stops.
    for (const w of r.window.laps) near(w.total, all.find(([, p]) => p[0].lap === w.lap && p.length <= first.stops.length)[0], 0.1, `lap ${w.lap}`);
    assert.ok(r.window.from <= r.window.best && r.window.best <= r.window.to);
    assert.equal(r.window.best, r.plans[0].stops[0].lap);
    assert.ok(r.plans.some((p) => p.stops.length === 1) && r.plans.some((p) => p.stops.length === 2));
  }
});

test('the rules: two dry compounds in a race, not in a sprint, not once it has been wet; stints of five laps', () => {
  const cars = field(8, 99);
  const { state, history } = makeRace({ cars, model, total: 60, done: 25 });
  const r = analyse({ state, history, driver: '2' });
  assert.ok(r.plans.length && r.plans.every((p) => new Set([r.tyre.compound, ...p.stops.map((s) => s.compound)]).size > 1));
  assert.ok(r.plans.every((p) => p.stops.every((s, i) => s.lap <= 55 && (i === 0 || s.lap - p.stops[i - 1].lap >= 5))));
  const sprint = analyse({ ...makeRace({ cars, model, total: 20, done: 8, name: 'Sprint' }), driver: '2' });
  assert.equal(sprint.plans[0].stops.length, 0);
  assert.equal(sprint.window.needed, false);
  assert.match(sprint.assumptions.join(), /No compulsory stop/);
  const wet = makeRace({ cars: cars.map((c) => ({ ...c, stints: [{ c: 'INTERMEDIATE', laps: 6 }, { c: 'MEDIUM' }] })), model: { ...model, INTERMEDIATE: [8, 0.1] }, total: 60, done: 45 });
  const w = analyse({ ...wet, driver: '2' });
  assert.equal(w.ok, true, w.reason);
  assert.ok(w.plans.some((p) => p.stops.length === 0)); // one dry compound to the end is allowed
  assert.notEqual(w.confidence.level, 'high');
  // A compulsory stop still to make with three laps to go: the last chance is used.
  const late = analyse({ ...makeRace({ cars, model, total: 60, done: 57 }), driver: '2' });
  assert.equal(late.ok, true, late.reason);
  assert.equal(late.plans[0].stops.length, 1);
});

test('says why when there is nothing to say', () => {
  const race = (o = {}) => makeRace({ cars: field(6, 99), model, total: 60, done: 20, ...o });
  const why = (x, o = {}) => { const r = analyse({ ...x, driver: '2', ...o }); assert.equal(r.ok, false); assert.equal(r.plans.length, 0); assert.equal(r.window, null); return r.reason; };
  const q = race(); q.state.SessionInfo.Type = 'Qualifying';
  assert.match(why(q), /races and sprints/);
  assert.match(why(race({ done: 3 })), /three clean laps/);
  assert.match(why(race({ status: 'Finished' })), /over/);
  assert.match(why(race({ done: 60 })), /over/);
  const l = race(); delete l.state.LapCount;
  assert.match(why(l), /number of laps/);
  const w = race(); w.state.TimingAppData.Lines['5'].Stints[0].Compound = 'INTERMEDIATE';
  assert.match(why(w), /intermediate/i);
  const o = race(); o.state.TimingData.Lines['2'].Retired = true;
  assert.match(why(o), /out of the race/);
  const u = race(); u.state.TimingAppData.Lines['2'].Stints[0].Compound = 'UNKNOWN';
  assert.equal(analyse({ ...u, driver: '2' }).ok, false);
  for (const d of ['99', '__proto__', 'constructor', '', null, undefined]) assert.equal(analyse({ ...race(), driver: d }).ok, false);
  for (const s of [{}, { SessionInfo: { Type: 'Race' } }]) assert.equal(analyse({ state: s, history: [], driver: '1' }).ok, false);
  assert.match(why(race(), { atLap: 40 }), /Lap 40/);
});

test('two compounds are compared by way of the third when no driver ran both', () => {
  // Soft then hard, and medium then hard: nobody ran both soft and medium.
  const real = { SOFT: [-1.1, 0.12], MEDIUM: [0, 0.07], HARD: [0.5, 0.04] };
  const m = analyse({ ...makeRace({ cars: field(24).filter((c, i) => i % 3 !== 1), model: real, total: 60, done: 40 }), driver: '1' }).model.compounds;
  near(m.SOFT.offset - m.MEDIUM.offset, -1.1, 0.3); // typical would be -0.6
});

test('compounds nobody ran are typical values, say so, and keep confidence low', () => {
  const cars = Array.from({ length: 12 }, (_, i) => ({ num: String(i + 1), base: 90 + i * 0.1, stints: [{ c: 'MEDIUM', laps: 8 + i }, { c: 'MEDIUM' }] }));
  const r = analyse({ ...makeRace({ cars, model, total: 60, done: 35 }), driver: '1' });
  assert.equal(r.model.compounds.MEDIUM.source, 'session');
  assert.equal(r.model.compounds.HARD.source, 'assumed');
  assert.equal(r.model.compounds.HARD.learnt, 0);
  assert.ok(r.plans[0].assumed);
  assert.equal(r.confidence.level, 'low');
  assert.match(r.assumptions.join(), /Hard: .*typical values/);
});

test('confidence grows with laps and falls with scatter', () => {
  const at = (done, size) => analyse({ ...makeRace({ cars: field(20), model, total: 60, done, noise: noiseOf(size) }), driver: '1' }).confidence;
  assert.ok(at(40, 0.2).score > at(21, 0.2).score);
  assert.ok(at(40, 0.2).score > at(40, 3).score);
  assert.notEqual(at(40, 3).level, 'high');
  assert.equal(at(50, 0.2).level, 'high');
  const sc = analyse({ ...makeRace({ cars: field(12), model, total: 60, done: 40, neutral: [['4', START + 45 * 90000, 40]] }), driver: '1' });
  assert.ok(sc.confidence.score <= 100);
  const { state, history } = makeRace({ cars: field(12), model, total: 60, done: 40 });
  state.TrackStatus.Status = '4';
  assert.notEqual(analyse({ state, history, driver: '1' }).confidence.level, 'high');
});

test('undercut: a close car on old tyres is there to be had, a far one isn\'t', () => {
  const pair = (gapBase) => [
    { num: '1', base: 90, stints: [{ c: 'MEDIUM' }] }, { num: '2', base: 90 + gapBase, stints: [{ c: 'MEDIUM' }] },
    ...Array.from({ length: 14 }, (_, i) => ({ num: String(i + 3), base: 92 + i / 10, stints: [{ c: i % 2 ? 'MEDIUM' : 'SOFT', laps: 7 + i }, { c: 'HARD' }] })),
  ];
  const worn = { SOFT: [-0.5, 0.12], MEDIUM: [0, 0.12], HARD: [0.4, 0.05] };
  const get = (g) => analyse({ ...makeRace({ cars: pair(g), model: worn, total: 60, done: 25 }), driver: '2' });
  const close = get(0.05).undercut[0], far = get(0.6).undercut[0];
  assert.equal(close.target, '1');
  near(close.gap, 1.25, 0.05);
  assert.equal(close.verdict, 'likely');
  // Three laps: new hard tyres against 26, 27 and 28 laps old mediums, less the cold out lap.
  assert.ok(close.gain >= close.gap);
  assert.equal(far.verdict, 'unlikely');
  assert.equal(get(0.05).overcut[0].verdict, 'unlikely');
  const lead = analyse({ ...makeRace({ cars: pair(0.05), model: worn, total: 60, done: 25 }), driver: '1' });
  assert.equal(lead.undercut.length, 0);
  assert.equal(lead.threats[0].target, '2');
});

test('a stop under a safety car gains about the time it saves near the window', () => {
  const r = analyse({ ...makeRace({ cars: field(), model, total: 60, done: 30 }), driver: '2' });
  assert.ok(r.neutral.sc.gain > 0 && r.neutral.sc.gain <= r.model.pitLoss.secs - r.model.pitLoss.sc + 0.1);
  assert.ok(r.neutral.sc.gain > r.neutral.vsc.gain);
});

test('about as quick with fewer stops: that one goes first, says why, and confidence isn\'t high', () => {
  // Late in the race on hard tyres that have worn some: a stop for new ones is worth next to nothing.
  let seen = 0;
  for (let done = 34; done <= 52; done += 2) {
    const r = analyse({ ...makeRace({ cars: field(20), model: { ...model, HARD: [0.5, 0.07] }, total: 60, done, noise: noiseOf(0.2) }), driver: '1' });
    const [first] = r.plans, quickest = r.plans.find((p) => p.delta === 0);
    if (first === quickest) { assert.equal(first.why, null); continue; }
    seen++;
    assert.ok(first.stops.length < quickest.stops.length);
    assert.match(first.why, /fewer stops, less risk/);
    assert.notEqual(r.confidence.level, 'high');
    assert.ok(first.delta <= 3 || /can't be told/.test(first.why));
  }
  assert.ok(seen > 0);
});

test('places: the band is wider early, and with tyres nobody knows', () => {
  const width = (done, cars) => { const r = analyse({ ...makeRace({ cars, model, total: 60, done, noise: noiseOf(0.3) }), driver: '7' }), p = r.plans[0].position; assert.ok(p.low <= p.est && p.est <= p.high); return p.high - p.low; };
  assert.ok(width(16, field(20)) > width(52, field(20)));
  assert.ok(width(16, field(20)) >= 4);
});

test('says that no more safety cars are assumed', () => {
  const r = analyse({ ...makeRace({ cars: field(), model, total: 60, done: 30 }), driver: '1' });
  assert.match(r.timeNote, /No safety cars/);
  assert.ok(r.assumptions.some((a) => /No safety cars/.test(a)));
  assert.ok(!/measured/i.test(JSON.stringify([r.model, r.inputs.filter((i) => /Degradation|Pit loss/.test(i.label)), r.assumptions, r.confidence])));
});

test('finishing position: only with enough of the field known', () => {
  const race = makeRace({ cars: field(), model, total: 60, done: 30 });
  const r = analyse({ ...race, driver: '1' });
  const p = r.plans[0].position;
  assert.ok(p && p.low <= p.est && p.est <= p.high);
  assert.equal(p.est, 1);
  const last = analyse({ ...race, driver: '10' }).plans[0].position;
  assert.ok(last.est >= 7, `last car estimated P${last.est}`);
  for (const n of ['3', '4', '5']) { race.state.TimingAppData.Lines[n].Stints = []; }
  assert.equal(analyse({ ...race, driver: '1' }).plans[0].position, null);
});

test('at an earlier lap it knows only what was known then', () => {
  const cars = field();
  const full = makeRace({ cars, model, total: 60, done: 60, status: 'Finished' });
  const then = makeRace({ cars, model, total: 60, done: 30 });
  assert.equal(analyse({ ...full, driver: '2' }).ok, false); // over
  const a = analyse({ ...full, driver: '2', atLap: 30 });
  assert.equal(a.ok, true, a.reason);
  assert.equal(a.lap, 30);
  const b = analyse({ ...then, driver: '2' });
  assert.deepEqual(a.tyre, b.tyre);
  assert.deepEqual(a.plans[0].stops, b.plans[0].stops);
  near(a.plans[0].total, b.plans[0].total, 1);
  assert.ok(a.stints.every((s) => s.to <= 30 && s.points.every((p) => p.lap <= 30)));
});

test('a saved state after merges: numbers as text, lists as objects; and the same answer every time', () => {
  const { state, history } = makeRace({ cars: field(), model, total: 60, done: 30, noise: noiseOf(0.4) });
  const a = analyse({ state, history, driver: '4' });
  const odd = JSON.parse(JSON.stringify(state));
  for (const l of Object.values(odd.TimingAppData.Lines)) l.Stints = Object.fromEntries(l.Stints.map((s, i) => [i, { ...s, TotalLaps: String(s.TotalLaps), StartLaps: String(s.StartLaps) }]));
  odd.LapCount.TotalLaps = '60';
  odd.TimingData.Lines['4'].NumberOfLaps = '30';
  assert.deepEqual(analyse({ state: odd, history: { entries: history }, driver: 4 }), a);
  assert.deepEqual(analyse({ state, history, driver: '4' }), a);
  assert.ok(a.inputs.every((i) => ['measured', 'derived', 'estimate'].includes(i.kind)) && a.limitations.length >= 4);
});

test('quick enough to run on every lap', () => {
  const race = makeRace({ cars: field(20), model, total: 78, done: 20 });
  const t = performance.now();
  for (let i = 0; i < 5; i++) analyse({ ...race, driver: '2' });
  assert.ok((performance.now() - t) / 5 < 400);
});

test('race time so far: from the session clock, and none once a red flag has stopped it', () => {
  const race = makeRace({ cars: field(), model, total: 60, done: 30 });
  const own = race.history.filter((e) => e.k === 'lap' && e.n === '1').pop();
  near(analyse({ ...race, driver: '1' }).elapsed, (own.t - START) / 1000, 0.2);
  assert.equal(analyse({ state: race.state, history: [...race.history, { k: 'ts', t: START + 1e6, status: '5', lap: 10 }, { k: 'ts', t: START + 1.1e6, status: '1', lap: 10 }], driver: '1' }).elapsed, null);
});

// With the owner's own recordings (never part of the repository): F1LIVE_REAL_DATA=<folder>.
const REAL = process.env.F1LIVE_REAL_DATA;
test('real races: what was left at 60% distance, and where cars finished', { skip: !REAL && 'F1LIVE_REAL_DATA is not set' }, async () => {
  const { Archive } = await import('../lib/archive.js');
  const archive = new Archive({ dataDir: REAL, getRaces: () => [] });
  for (const s of (await archive.list()).filter((x) => x.code === 'R')) {
    const { state, history } = await archive.load(s.id), total = Number(state.LapCount.TotalLaps), at60 = Math.round(total * 0.6);
    if (history.entries.some((e) => e.k === 'ts' && ['4', '5'].includes(e.status) && e.lap > at60)) continue;
    const times = [], places = [];
    for (const [n, l] of Object.entries(state.TimingData.Lines)) {
      const r = analyse({ state, history, driver: n, atLap: at60 });
      if (!r.ok || Number(l.NumberOfLaps) < total) continue;
      const at = (lap) => history.entries.find((e) => e.k === 'lap' && e.n === n && e.lap === lap).t;
      times.push(Math.abs(r.plans[0].total - (at(total) - at(at60)) / 1000) / (total - at60));
      if (r.plans[0].position) places.push(Math.abs(r.plans[0].position.est - Number(l.Position)));
    }
    times.sort((a, b) => a - b);
    assert.ok(times.length && times[times.length >> 1] < 1.5, `${s.id}: ${times[times.length >> 1]?.toFixed(2)} s a lap off`);
    assert.ok(places.reduce((a, b) => a + b, 0) / places.length < 2, `${s.id}: places ${places}`);
  }
});

test('after a stop, before F1 says which tyres went on: nothing to say yet, and marked as passing', () => {
  const { state, history } = makeRace({ cars: field(), model, noise: noiseOf(0.2) });
  const n = Object.keys(state.TimingData.Lines)[0];
  assert.equal(analyse({ state, history, driver: n }).ok, true);
  state.TimingAppData.Lines[n].Stints.push({ Compound: 'UNKNOWN', New: 'false', TotalLaps: 0, StartLaps: 0 });
  const r = analyse({ state, history, driver: n });
  assert.equal(r.ok, false);
  assert.equal(r.wait, true);
  state.TimingData.Lines[n].Retired = true; // this one doesn't pass
  assert.equal(analyse({ state, history, driver: n }).wait, undefined);
});
