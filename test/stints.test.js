import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanLaps, cleanStints, fitTrend, median, neutralLaps, parseLap, weightedMedian } from '../public/stints.js';
import { list, stintRanges } from '../public/merge.js';
import { makeRace, noiseOf, START } from './helpers/race.js';

// cleanStints() as it was in app.js before it moved, to hold the shared one to the same answers.
function before(state, h, race) {
  const app = state.TimingAppData?.Lines || {};
  const dirty = new Set();
  let cur = '1', from = 0;
  const mark = (a, b) => { for (let k = a; k <= b + 1; k++) dirty.add(k); };
  for (const e of h.filter((x) => x.k === 'ts')) {
    if (['4', '5', '6', '7'].includes(cur)) mark(from, e.lap || from);
    cur = e.status; from = e.lap || 0;
  }
  if (['4', '5', '6', '7'].includes(cur)) mark(from, 999);
  const pitLaps = {};
  for (const e of h) if (e.k === 'pit') (pitLaps[e.n] ||= new Set()).add(e.lap);
  const laps = {};
  for (const e of h) if (e.k === 'lap' && e.time) (laps[e.n] ||= []).push(e);
  const out = [];
  for (const [num, ls] of Object.entries(laps)) {
    const ranges = stintRanges(app[num]?.Stints);
    if (!ranges.length) continue;
    ranges.forEach((r, si) => {
      const inStint = ls.filter((e) => e.lap > r.from && e.lap <= r.to);
      let pts = inStint.filter((e) => {
        if (race && e.lap <= 1) return false;
        if (e.lap === r.from + 1) return false;
        if (si < ranges.length - 1 && e.lap === r.to) return false;
        if (pitLaps[num]?.has(e.lap) || pitLaps[num]?.has(e.lap - 1)) return false;
        if (race && dirty.has(e.lap)) return false;
        return true;
      }).map((e) => ({ lap: e.lap, t: parseLap(e.time) })).filter((p) => p.t > 0);
      if (pts.length < 3) return;
      const sorted = pts.map((p) => p.t).sort((a, b) => a - b);
      const med = sorted[Math.floor(sorted.length / 2)];
      pts = pts.filter((p) => p.t <= med * 1.07);
      if (pts.length < 3) return;
      const n = pts.length;
      const avg = pts.reduce((a, p) => a + p.t, 0) / n;
      let slope = null;
      if (n >= 4) {
        const mx = pts.reduce((a, p) => a + p.lap, 0) / n;
        let num2 = 0, den = 0;
        for (const p of pts) { num2 += (p.lap - mx) * (p.t - avg); den += (p.lap - mx) ** 2; }
        slope = den ? num2 / den : null;
      }
      out.push({ num, stint: si + 1, compound: r.compound, fresh: r.fresh, laps: n, of: r.to - r.from, avg, best: sorted[0], slope });
    });
  }
  return out;
}

const model = { SOFT: [0, 0.1], MEDIUM: [0.6, 0.06], HARD: [1.1, 0.04] };
const cars = [
  { num: '1', base: 90, stints: [{ c: 'MEDIUM', laps: 18 }, { c: 'HARD' }] },
  { num: '44', base: 90.3, stints: [{ c: 'SOFT', laps: 9, start: 3 }, { c: 'MEDIUM', laps: 15 }, { c: 'HARD' }] },
  { num: '63', base: 90.5, stints: [{ c: 'HARD' }], out: 12 },
];

test('lap times', () => {
  assert.equal(parseLap('1:23.456'), 83.456);
  assert.equal(parseLap('59.9'), 59.9);
  for (const v of ['', null, undefined, 'LAP 3', '1:2:3', {}, '-1.0']) assert.equal(parseLap(v), null);
});

test('medians', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  assert.equal(weightedMedian([[1, 1], [2, 1], [10, 5]]), 10);
  assert.equal(weightedMedian([[1, 1], [2, 1]]), 1.5);
  assert.equal(weightedMedian([]), null);
});

test('trend: finds the line, and one odd point doesn\'t move it', () => {
  const pts = Array.from({ length: 12 }, (_, i) => [i, 90 + 0.05 * i]);
  const f = fitTrend(pts);
  assert.ok(Math.abs(f.slope - 0.05) < 1e-9 && Math.abs(f.intercept - 90) < 1e-9 && f.r2 > 0.999);
  pts[6][1] += 8;
  assert.ok(Math.abs(fitTrend(pts).slope - 0.05) < 1e-6);
  assert.equal(fitTrend([[1, 2]]), null);
  assert.equal(fitTrend([[1, 2], [1, 3]]), null);
});

test('stint pace: the same answers as the page had', () => {
  const neutral = [['4', START + 9 * 91000, 9], ['1', START + 12 * 91000, 12], ['6', START + 30 * 91000, 30], ['7', START + 31 * 91000, 31], ['1', START + 31.2 * 91000, 31]];
  for (const size of [0, 0.5, 3, 15]) {
    const { state, history } = makeRace({ cars, model, done: 40, noise: noiseOf(size), neutral });
    for (const race of [true, false]) {
      const mine = cleanStints(state, history, { race });
      assert.ok(mine.length >= 3);
      assert.deepEqual(mine, before(state, history, race));
    }
    assert.deepEqual(cleanStints(state, { entries: history }), before(state, history, true)); // race taken from the session
  }
  // An open neutralisation, and stints that have turned into an index-keyed object after merging.
  const { state, history } = makeRace({ cars, model, done: 40, noise: noiseOf(1), neutral: [['5', START + 25 * 91000, 25]] });
  state.TimingAppData.Lines['44'].Stints = Object.fromEntries(list(state.TimingAppData.Lines['44'].Stints).map((s, i) => [i, s]));
  assert.deepEqual(cleanStints(state, history, { race: true }), before(state, history, true));
});

test('clean laps: which are left out, and tyre age counts laps from before', () => {
  const { state, history } = makeRace({ cars, model, done: 40, neutral: [['4', START, 14], ['1', START, 15]] });
  const s = cleanLaps(state, history, { race: true }).filter((x) => x.num === '44');
  assert.deepEqual(s.map((x) => x.compound), ['SOFT', 'MEDIUM', 'HARD']);
  assert.deepEqual(s[0].laps.map((p) => p.lap), [2, 3, 4, 5, 6, 7, 8]); // not 1, not the in lap 9
  assert.equal(s[0].laps[0].age, 5); // three laps old when fitted, and lap 2 is its second
  assert.deepEqual(s[1].laps.map((p) => p.lap), [11, 12, 13, 17, 18, 19, 20, 21, 22, 23]); // 14–16: safety car
  assert.deepEqual([...neutralLaps([{ k: 'ts', status: '6', lap: 3 }, { k: 'ts', status: '1', lap: 3 }])], [3, 4]);
});

test('missing data gives nothing rather than an error', () => {
  for (const [s, h] of [[{}, []], [null, null], [{ TimingAppData: {} }, { entries: [{ k: 'lap', n: '1', lap: 1, time: '1:30.0' }] }]]) assert.deepEqual(cleanStints(s, h), []);
});
