// Looking back at a race: review() in public/strategy.js, on made-up races whose answer is known.
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse, review } from '../public/strategy.js';
import { pitClosures } from '../public/racecontrol.js';
import { parseLap } from '../public/stints.js';
import { fmtLap, makeRace, noiseOf, START } from './helpers/race.js';

const near = (a, b, d, what = '') => assert.ok(Math.abs(a - b) <= d, `${what} ${a} should be within ${d} of ${b}`);
const model = { SOFT: [-0.7, 0.14], MEDIUM: [0, 0.07], HARD: [0.5, 0.035] };
const N = 50;
// Car 1 is the one looked at; the rest stop at different times, so that the tyres can be told apart.
const field = (first) => [{ num: '1', tla: 'ONE', base: 90, ...first }, ...Array.from({ length: 19 }, (_, i) => ({
  num: String(i + 2), base: 90.3 + i * 0.05,
  stints: i % 3 === 0 ? [{ c: 'SOFT', laps: 9 + i }, { c: 'HARD' }] : i % 3 === 1 ? [{ c: 'MEDIUM', laps: 16 + i }, { c: 'HARD' }] : [{ c: 'HARD', laps: 18 + i }, { c: 'MEDIUM' }] }))];
const race = (first, o = {}) => makeRace({ cars: field(first), model, total: N, done: N, status: 'Finalised', noise: noiseOf(0.2), ...o });
// The time of a race with these stints, lap by lap, without what every plan shares.
const byHand = (stints, m = model, price = () => 21) => { let sum = 0, lap = 0; stints.forEach(([c, laps, start = 0], i) => { if (i) sum += price(lap) + 0.6; for (let k = 1; k <= laps; k++) { lap++; sum += m[c][0] + m[c][1] * (start + k); } }); return sum; };

test('a stop far too early: how much it cost, and that it is said', () => {
  // Driven: medium for 6 laps, hard for 44. By hand: the best with those tyres is about lap 24.
  const r = review({ ...race({ stints: [{ c: 'MEDIUM', laps: 6 }, { c: 'HARD', laps: 14 }, { c: 'HARD' }] }), driver: '1' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.driven.stops, [{ lap: 6, compound: 'HARD', under: null }, { lap: 20, compound: 'HARD', under: null }]);
  assert.equal(r.driven.position, r.driven.position | 0);
  const p = r.plans.find((x) => x.start === 'MEDIUM' && x.stops.length === 1 && x.stops[0].compound === 'HARD');
  const want = byHand([['MEDIUM', p.stops[0].lap], ['HARD', N - p.stops[0].lap]]) - byHand([['MEDIUM', 6], ['HARD', 14], ['HARD', 30]]);
  near(p.delta, want, 3, 'against the answer by hand');
  assert.ok(want < -10);
  assert.ok(p.delta <= -p.margin && !p.hindsight && !p.assumed);
  assert.equal(r.verdict.level, 'quicker');
  assert.match(r.verdict.text, /quicker \(give or take \d+ s\), in clear air/);
  near(r.driven.modelled + p.delta, p.modelled, 0.11);
});

test('the driven race in the model is close to the real one, and that is what plans are held against', () => {
  const r = review({ ...race({ stints: [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }] }), driver: '1' });
  near(r.fit.totalErrorS, 0, 4);
  near(r.driven.modelled - r.driven.measured, r.fit.totalErrorS, 0.11);
  assert.ok(r.fit.medianErrorS < 0.15 && r.fit.laps > 35);
  // A race made 40 s longer by something that isn't the tyres changes no plan.
  const slow = race({ stints: [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }] }, { noise: (n, lap) => noiseOf(0.2)(n, lap) + (n === '1' && lap % 12 === 0 ? 10 : 0) });
  const s = review({ ...slow, driver: '1' });
  near(s.fit.totalErrorS, r.fit.totalErrorS - 40, 4);
  near(s.plans[0].delta, r.plans[0].delta, 2.5);
});

test('a good race: nothing is made out to be better than it can be told to be', () => {
  const r = review({ ...race({ stints: [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }] }), driver: '1' });
  assert.notEqual(r.verdict.level, 'quicker');
  assert.ok(r.plans.every((p) => p.delta > -p.margin));
  assert.notEqual(r.confidence.level === 'high' && r.verdict.level, 'close');
});

test('one plan clearly ahead of all others is the best there was', () => {
  // Tyres that don't wear, a dear stop and only two compounds: any second stop loses half a minute.
  const flat = { MEDIUM: [0, 0], HARD: [3, 0] };
  const cars = Array.from({ length: 20 }, (_, i) => ({ num: String(i + 1), base: 90 + i * 0.05, stints: i ? [{ c: 'HARD', laps: 6 + i }, { c: 'MEDIUM' }] : [{ c: 'HARD', laps: 5 }, { c: 'MEDIUM' }] }));
  const r = review({ ...makeRace({ cars, model: flat, total: N, done: N, loss: 40, status: 'Finalised', noise: noiseOf(0.1) }), driver: '1' });
  assert.equal(r.verdict.level, 'best', r.verdict.text);
  assert.match(r.verdict.text, /Nothing else that was possible comes out quicker/);
});

test('every plan is the quickest with its tyres, tried out the slow way', () => {
  const r = review({ ...race({ stints: [{ c: 'MEDIUM', laps: 12 }, { c: 'HARD' }] }), driver: '1' });
  const m = Object.fromEntries(Object.entries(r.model.compounds).map(([c, x]) => [c, [x.offset, x.deg]])), price = () => r.model.pitLoss.secs;
  const driven = byHand([['MEDIUM', 12], ['HARD', N - 12]], m, price), L = r.model.longest;
  let checked = 0;
  for (const p of r.plans) {
    const seq = [p.start, ...p.stops.map((x) => x.compound)];
    let best = Infinity;
    const go = (i, at, stints) => {
      if (i === seq.length - 1) { const n = N - at; if (n >= 5 && n <= L[seq[i]]) best = Math.min(best, byHand([...stints, [seq[i], n]], m, price)); return; }
      for (let n = 5; at + n <= N - 5 && n <= L[seq[i]]; n++) go(i + 1, at + n, [...stints, [seq[i], n]]);
    };
    go(0, 0, []);
    near(p.delta, best - driven, 0.35, p.label);
    checked++;
  }
  assert.ok(checked >= 5);
});

// A VSC over laps 19 and 20: those laps are 35 s longer for everyone, and a stop then costs 9 s instead of 21.
const zone = [['6', START + 18.05 * 90600, 19], ['7', START + 20.4 * 90600 + 60000, 20], ['1', START + 20.4 * 90600 + 70000, 20]];
const under = (n, lap) => (lap === 19 ? 9 : 21);
function vsc(stints) {
  const cars = field({ stints }).map((c, i) => (i && i % 4 === 0 ? { ...c, stints: [{ c: 'MEDIUM', laps: 19 }, { c: 'HARD' }] } : c));
  return makeRace({ cars, model, total: N, done: N, status: 'Finalised', loss: under, neutral: zone, noise: (n, lap) => noiseOf(0.2)(n, lap) + (lap === 19 || lap === 20 ? 35 : 0) });
}
test('a stop under the VSC keeps its lower price, is marked, and the best without one is there too', () => {
  const a = review({ ...vsc([{ c: 'MEDIUM', laps: 19 }, { c: 'HARD' }]), driver: '1' });
  assert.deepEqual(a.driven.stops, [{ lap: 19, compound: 'HARD', under: 'vsc' }]);
  near(a.model.pitLoss.vsc, 9, 1.5, 'price under the VSC');
  near(a.model.pitLoss.secs, 21, 1.5, 'price at racing speed');
  near(a.fit.totalErrorS, 0, 5);
  const b = review({ ...vsc([{ c: 'MEDIUM', laps: 23 }, { c: 'HARD' }]), driver: '1' });
  const cheap = b.plans.find((p) => p.start === 'MEDIUM' && p.stops.length === 1 && p.stops[0].under === 'vsc');
  // Four laps earlier: 12 s off the stop, and what that does to the tyres.
  near(cheap.delta, byHand([['MEDIUM', 19], ['HARD', 31]], model, () => 9) - byHand([['MEDIUM', 23], ['HARD', 27]]), 3, 'against the answer by hand');
  assert.equal(cheap.hindsight, true);
  assert.ok(b.plans.some((p) => p.stops.length && !p.hindsight));
  assert.ok(b.assumptions.some((x) => /hindsight/i.test(x)));
});

test('no stop while the pit entry was closed', () => {
  const r = vsc([{ c: 'MEDIUM', laps: 23 }, { c: 'HARD' }]), iso = (t) => new Date(t).toISOString().slice(0, 19);
  const lap = review({ ...r, driver: '1' }).plans.flatMap((p) => p.stops).find((x) => x.under).lap;
  const at = r.history.find((e) => e.k === 'lap' && e.n === '1' && e.lap === lap).t;
  r.state.RaceControlMessages.Messages = [{ Utc: iso(at - 20000), Message: 'PIT LANE ENTRY CLOSED' }, { Utc: iso(at + 20000), Message: 'PIT LANE ENTRY OPEN' }];
  assert.ok(!review({ ...r, driver: '1' }).plans.some((p) => p.stops.some((x) => x.lap === lap)));
  assert.deepEqual(pitClosures([{ Utc: '2026-01-01T00:00:00', Message: 'PIT ENTRY CLOSED' }, null, { Message: 'x' }]), [[Date.UTC(2026, 0, 1), Infinity]]);
});

test('what the model can\'t judge, it doesn\'t', () => {
  const bad = [{ c: 'MEDIUM', laps: 6 }, { c: 'HARD', laps: 14 }, { c: 'HARD' }]; // 'quicker', without any of this
  const repair = race({ stints: bad }); repair.history.find((e) => e.k === 'pit' && e.n === '1').dur = 700;
  const a = review({ ...repair, driver: '1' });
  assert.deepEqual([a.verdict.level, a.confidence.level], ['close', 'low']);
  assert.match(a.verdict.text, /12 minutes in the pits on lap 6/);
  const sc = race({ stints: bad }, { neutral: [['4', START + 30 * 91000, 30], ['1', START + 33 * 91000, 33]] });
  const b = review({ ...sc, driver: '1' });
  assert.equal(b.verdict.level, 'close');
  assert.match(b.verdict.text, /safety car, which closes the gaps up/);
  const wet = race({ stints: bad }); wet.state.TimingAppData.Lines['9'].Stints[0].Compound = 'INTERMEDIATE';
  assert.equal(review({ ...wet, driver: '1' }).verdict.level, 'close');
});

test('says why when there is nothing to look back on', () => {
  const good = [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }];
  const why = (x, o = {}) => { const r = review({ ...x, driver: '1', ...o }); assert.equal(r.ok, false); assert.deepEqual([r.plans, r.verdict, r.driven], [[], null, null]); return r.reason; };
  const of = (fn) => { const x = race({ stints: good }); fn(x); return x; };
  assert.match(why(of((x) => { x.state.SessionInfo.Type = 'Qualifying'; })), /races and sprints/i);
  assert.match(why(makeRace({ cars: field({ stints: good }), model, total: N, done: 30 })), /isn't over/);
  assert.match(why(race({ stints: [{ c: 'MEDIUM', laps: 10 }], out: 10 })), /didn't finish/);
  assert.match(why(race({ stints: [{ c: 'INTERMEDIATE', laps: 10 }, { c: 'HARD' }] }, { model: { ...model, INTERMEDIATE: [5, 0] } })), /intermediate or wet/);
  assert.match(why(race({ stints: good }, { neutral: [['5', START + 20 * 91000, 20], ['1', START + 21 * 91000, 21]] })), /red flag/);
  assert.match(why(of((x) => { delete x.state.LapCount; })), /number of laps/);
  assert.match(why(of((x) => { x.state.TimingAppData.Lines['1'].Stints = []; })), /no tyres/);
  for (const d of ['99', '__proto__', 'constructor', '', null, undefined]) assert.equal(review({ ...race({ stints: good }), driver: d }).ok, false);
  for (const s of [undefined, {}, { SessionInfo: { Type: 'Race' } }]) assert.equal(review({ state: s, history: [], driver: '1' }).ok, false);
});

test('a lapped car is home when it takes the flag; a red flag after that is nothing to it', () => {
  const x = race({ stints: [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }] }), last = x.history.filter((e) => e.k === 'lap' && e.n === '1').pop();
  // Car 1 did 49 laps, the last of them ending after the winner's 50th.
  const flag = Math.min(...x.history.filter((e) => e.k === 'lap' && e.lap === N && e.n !== '1').map((e) => e.t));
  x.history = x.history.filter((e) => e !== last);
  x.history.find((e) => e.k === 'lap' && e.n === '1' && e.lap === 49).t = flag + 5000;
  x.history.push({ k: 'ts', t: flag + 200000, status: '5', lap: 50 });
  Object.assign(x.state.TimingData.Lines['1'], { NumberOfLaps: 49, Stopped: true }); // parked after the flag
  const r = review({ ...x, driver: '1' });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual([r.laps, r.totalLaps], [49, 50]);
});

test('the model\'s own error on this driver\'s race counts in what a plan has to beat', () => {
  // The early stop of the first test is worth some 15 s. Lose 30 s that nothing explains, and that says nothing any more.
  const bad = [{ c: 'MEDIUM', laps: 6 }, { c: 'HARD', laps: 14 }, { c: 'HARD' }], lose = { noise: (n, lap) => noiseOf(0.2)(n, lap) + (n === '1' && lap % 10 === 5 ? 6 : 0) };
  const good = review({ ...race({ stints: bad }), driver: '1' }), r = review({ ...race({ stints: bad }, lose), driver: '1' });
  assert.equal(good.verdict.level, 'quicker');
  near(r.fit.leftErrorS, -30, 5);
  assert.deepEqual(r.fit.attributed, []);
  assert.equal(r.verdict.level, 'close', r.verdict.text);
  assert.ok(r.plans.every((p) => p.margin >= Math.abs(r.fit.leftErrorS) - 0.1));
});

test('a long stop and a penalty served on the same tyres are taken out, and named', () => {
  const x = race({ stints: [{ c: 'MEDIUM', laps: 6 }, { c: 'HARD', laps: 14 }, { c: 'HARD' }] }), plain = review({ ...x, driver: '1' });
  // 12 s too long at the stop on lap 20: every time after it is 12 s later.
  const slow = structuredClone(x), stop = slow.history.find((e) => e.k === 'pit' && e.n === '1' && e.lap === 20), out = slow.history.find((e) => e.k === 'lap' && e.n === '1' && e.lap === 21);
  stop.dur += 12; out.time = fmtLap(parseLap(out.time) + 12);
  for (const e of slow.history) if (e.k === 'lap' && e.n === '1' && e.lap > 20) { e.t += 12000; e.gap += 12; }
  const a = review({ ...slow, driver: '1' });
  assert.deepEqual(a.fit.attributed, [{ lap: 20, secs: 12, what: 'longer at a stop than usual' }]);
  near(a.fit.totalErrorS, plain.fit.totalErrorS - 12, 1.5);
  near(a.fit.leftErrorS, plain.fit.totalErrorS, 1.5);
  assert.equal(a.verdict.level, 'quicker');
  assert.ok(a.inputs.some((i) => /^Lap 20: longer at a stop/.test(i.label) && /12 s/.test(i.value)));
  // In on lap 9 and out on the same hards: no stop of its own, but 21 s that any plan would have lost too.
  const y = race({ stints: [{ c: 'HARD', laps: 9 }, { c: 'HARD', laps: 21, start: 9 }, { c: 'MEDIUM' }] }), b = review({ ...y, driver: '1' });
  assert.deepEqual(b.driven.stops, [{ lap: 30, compound: 'MEDIUM', under: null }]);
  assert.deepEqual(b.fit.attributed.map((e) => [e.lap, e.what]), [[9, 'in the pits without new tyres']]);
  near(b.fit.attributed[0].secs, 21, 1.5);
  near(b.fit.leftErrorS, 0, 4);
  assert.notEqual(b.verdict.level, 'quicker');
});

test('a plan on tyres that hardly anybody drove that far says so, and is no winner', () => {
  // Softs that cost nothing, on two cars for 30 laps and on five more for 8: the model loves them.
  const cars = field({ stints: [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }] }).map((c, i) => ({ ...c, stints: i === 5 || i === 9 ? [{ c: 'SOFT', laps: 30 }, { c: 'HARD' }] : i > 14 ? [{ c: 'SOFT', laps: 8 }, { c: 'HARD', laps: 21 }, { c: 'MEDIUM' }] : c.stints.map((s) => ({ ...s, c: s.c === 'SOFT' ? 'MEDIUM' : s.c })) }));
  const r = review({ ...makeRace({ cars, model: { ...model, SOFT: [-2.5, 0.01] }, total: N, done: N, status: 'Finalised', noise: noiseOf(0.2) }), driver: '1' }), p = r.plans[0];
  assert.ok(p.delta < -p.margin && [p.start, ...p.stops.map((s) => s.compound)].includes('SOFT'), JSON.stringify(p));
  assert.match(p.thin, /Only 2 cars had clean laps on soft tyres as old as this plan drives them \(\d+ laps\); there are \d+ clean laps on them by 7 cars, 3 of which got to 7/);
  assert.equal(r.verdict.level, 'close');
  assert.match(r.verdict.text, /too few cars did\. Only 2 cars/);
  assert.ok(r.confidence.score <= 64 && r.confidence.reasons.some((x) => /Only 2 cars/.test(x)));
  assert.ok(r.plans.some((x) => x.thin === null) && r.assumptions.some((x) => /soft 7 \(\d+ clean laps, 7 cars\)/.test(x)));
});

// The early stopper of the first test, on tyres that wear `more` s a lap faster for this car than for the others.
const worn = (more, stints = [{ c: 'MEDIUM', laps: 6 }, { c: 'HARD', laps: 14 }, { c: 'HARD' }]) => {
  const at = (lap) => { let a = 0; for (const s of stints) { const n = s.laps ?? N - a; if (lap <= a + n) return [s.c, lap - a]; a += n; } };
  return race({ stints }, { noise: (n, lap) => noiseOf(0.2)(n, lap) + (n === '1' && at(lap)[0] === 'HARD' ? more * at(lap)[1] : 0) });
};
test('a car whose tyres clearly wore unlike the others\': wider margins, less confidence, and said', () => {
  const same = review({ ...worn(0), driver: '1' }), more = review({ ...worn(0.06), driver: '1' }), hard = (r) => r.fit.wear.find((w) => w.compound === 'HARD');
  assert.ok(!hard(same).clear && Math.abs(hard(same).diff) < 0.01);
  near(hard(more).diff, 0.06, 0.012, 's a lap more');
  assert.ok(hard(more).clear && hard(more).laps > 30);
  const p = (r) => r.plans.find((x) => x.start === 'MEDIUM' && x.stops.length === 1 && x.stops[0].compound === 'HARD');
  // By hand: hards for 44 - a laps from new instead of 14 and 30, each lap 0.06 s dearer for every lap of its age.
  const n = N - p(more).stops[0].lap, sum = (k) => (k * (k + 1)) / 2, off = 0.06 * (sum(n) - sum(14) - sum(30));
  assert.ok(p(more).margin >= p(same).margin + Math.abs(off) * 0.8 - 1, `${p(more).margin} ${p(same).margin} ${off}`);
  assert.ok(more.confidence.score <= 64 && more.confidence.reasons.some((x) => /On hard tyres this driver lost 0\.0\d+ s a lap more than the field did/.test(x)));
});

test('quicker, on a tyre this driver had no long stint on: medium at most, and said', () => {
  const r = review({ ...worn(0), driver: '1' });
  assert.equal(r.verdict.level, 'quicker');
  assert.ok(!r.fit.wear.some((w) => w.compound === 'MEDIUM')); // six laps
  assert.equal(r.confidence.level, 'medium');
  assert.ok(r.confidence.reasons.some((x) => /no long stint on [a-z ]*medium/.test(x)), r.confidence.reasons.join());
  assert.ok([r.assumptions, r.limitations].every((x) => /wear alike on every car/.test(x.join())));
  // Three long stints, one too many: the driver's own laps say it all, and then it can be high.
  const own = review({ ...race({ stints: [{ c: 'MEDIUM', laps: 12 }, { c: 'HARD', laps: 12 }, { c: 'HARD', laps: 13 }, { c: 'MEDIUM' }] }), driver: '1' });
  assert.deepEqual(own.fit.wear.map((w) => w.compound), ['MEDIUM', 'HARD']);
  assert.equal(own.verdict.level, 'quicker');
  assert.equal(own.confidence.level, 'high', own.confidence.reasons.join());
});

// Races in which every car wears each tyre in its own way, and the model isn't told.
test('with hidden wear of their own on every car, what is called quicker is, within its margin', () => {
  const rnd = (() => { let x = 4711; return () => { x = (x * 48271) % 2147483647; return x / 2147483647; }; })();
  let quicker = 0, plans = 0, outside = 0;
  for (let k = 0; k < 6; k++) {
    const cars = field({ stints: [{ c: 'MEDIUM', laps: 6 }, { c: 'HARD', laps: 14 }, { c: 'HARD' }] }).map((c) => ({ ...c, d: Object.fromEntries(Object.entries(model).map(([t, [, d]]) => [t, d + (k % 2 ? 0.05 : 0.08) * (rnd() - 0.5)])) }));
    const lapsOf = (c) => { let a = 0; return c.stints.map((s) => { const n = s.laps ?? N - a; a += n; return [s.c, n]; }); };
    const on = (c, lap) => { let a = 0; for (const [t, n] of lapsOf(c)) { if (lap <= a + n) return [t, lap - a]; a += n; } };
    const x = makeRace({ cars, model, total: N, done: N, status: 'Finalised', noise: (n, lap) => { const c = cars[n - 1], [t, age] = on(c, lap); return noiseOf(0.4, k + 1)(n, lap) + (c.d[t] - model[t][1]) * age; } });
    for (const c of cars) {
      const own = Object.fromEntries(Object.entries(model).map(([t, [o]]) => [t, [o, c.d[t]]])), r = review({ ...x, driver: c.num }), driven = byHand(lapsOf(c), own);
      const gain = (p) => { const l = [0, ...p.stops.map((s) => s.lap), N]; return byHand([p.start, ...p.stops.map((s) => s.compound)].map((t, i) => [t, l[i + 1] - l[i]]), own) - driven; };
      for (const p of r.plans) { plans++; if (Math.abs(gain(p) - p.delta) > p.margin) outside++; }
      if (r.verdict.level === 'quicker') { quicker++; const p = r.plans.find((y) => r.verdict.text.startsWith(`${y.label} (lap ${y.stops.map((s) => s.lap).join(' and ')})`)); assert.ok(gain(p) < 0 && Math.abs(gain(p) - p.delta) <= p.margin, `${c.num}: ${r.verdict.text} really ${gain(p)}`); }
    }
  }
  assert.ok(quicker > 0 && outside <= 2, `${quicker} ${outside} of ${plans}`);
});

test('sprint: no stop needed; three stops driven: plans with three are tried as well', () => {
  const s = makeRace({ cars: field({ stints: [{ c: 'MEDIUM' }] }).map((c, i) => ({ ...c, stints: [{ c: ['MEDIUM', 'HARD', 'SOFT'][i % 3] }] })), model, total: 20, done: 20, name: 'Sprint', status: 'Finalised', noise: noiseOf(0.2) });
  const a = review({ ...s, driver: '1' });
  assert.equal(a.ok, true, a.reason);
  assert.ok(a.plans.some((p) => p.stops.length === 0));
  const three = review({ ...race({ stints: [{ c: 'MEDIUM', laps: 10 }, { c: 'HARD', laps: 12 }, { c: 'HARD', laps: 12 }, { c: 'MEDIUM' }] }), driver: '1' });
  assert.ok(three.plans.some((p) => p.stops.length === 3));
});

test('no compound for longer than somebody ran it, none that nobody ran, and the same answer every time', () => {
  const x = race({ stints: [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }] }), r = review({ ...x, driver: '1' });
  for (const p of r.plans) { const at = [0, ...p.stops.map((s) => s.lap), N]; [p.start, ...p.stops.map((s) => s.compound)].forEach((c, i) => assert.ok(at[i + 1] - at[i] >= 5 && at[i + 1] - at[i] <= r.model.longest[c])); }
  assert.deepEqual(review({ ...x, driver: '1' }), r);
  assert.deepEqual(review({ state: JSON.parse(JSON.stringify(x.state)), history: { entries: x.history }, driver: 1 }), r);
  const two = race({ stints: [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }] }); // no softs
  const cars = field({ stints: [{ c: 'MEDIUM', laps: 22 }, { c: 'HARD' }] }).map((c) => ({ ...c, stints: c.stints.map((s) => ({ ...s, c: s.c === 'SOFT' ? 'MEDIUM' : s.c })) }));
  const q = review({ ...makeRace({ cars, model, total: N, done: N, status: 'Finalised' }), driver: '1' });
  assert.ok(two && q.plans.length && q.plans.every((p) => p.start !== 'SOFT' && p.stops.every((s) => s.compound !== 'SOFT')) && !('SOFT' in q.model.compounds));
  assert.ok(!/measured/i.test(JSON.stringify([q.model, q.confidence, q.assumptions])) && q.inputs.every((i) => i.kind !== 'measured'));
  assert.equal(analyse({ ...x, driver: '1' }).ok, false); // analyse() still says the race is over
});

const REAL = process.env.F1LIVE_REAL_DATA;
test('real races: close to the real race time, and no claims the model can\'t carry', { skip: !REAL && 'F1LIVE_REAL_DATA is not set' }, async () => {
  const { Archive } = await import('../lib/archive.js');
  const archive = new Archive({ dataDir: REAL, getRaces: () => [] });
  for (const s of (await archive.list()).filter((x) => x.code === 'R')) {
    const { state, history } = await archive.load(s.id), all = Object.keys(state.TimingData.Lines).map((n) => review({ state, history, driver: n })).filter((r) => r.ok);
    if (all.length < 5) continue;
    const off = all.filter((r) => r.fit.totalErrorS != null).map((r) => Math.abs(r.fit.totalErrorS)).sort((a, b) => a - b);
    assert.ok(off[off.length >> 1] < 20, `${s.id}: ${off}`);
    assert.ok(all.every((r) => r.verdict.level !== 'quicker' || r.plans.some((p) => p.delta <= -p.margin && -p.delta > Math.abs(r.fit.leftErrorS) && !p.thin)));
    assert.ok(all.filter((r) => r.verdict.level === 'quicker').length <= all.length / 3, 'most teams know what they are doing');
  }
});
