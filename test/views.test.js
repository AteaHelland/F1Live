// The drawing side of the views, as far as it goes without a browser: scales, line patterns, and the
// laps the Compare view reads off the screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DASHES, dashList, lapChart, lapStack, stepDigits, wholeStep, xyChart } from '../public/charts.js';
import { lapsOnScreen, nextLap } from '../public/compare-view.js';

const labels = (svg, cls) => [...svg.matchAll(new RegExp(`class="${cls}"[^>]*>([^<]*)<`, 'g'))].map((m) => m[1]);
const evenly = (v) => v.slice(1).every((x, i) => Math.abs((x - v[i]) - (v[1] - v[0])) < 1e-9);
const toNum = (s) => Number(s.replace('−', '-').replace('+', ''));

test('a scale is labelled with as many digits as its steps need', () => {
  assert.deepEqual([1, 50, 0.5, 0.25, 0.025, 2.5, 0.1].map(stepDigits), [0, 0, 1, 2, 3, 1, 1]);
  for (const top of [0.12, 0.3, 0.7, 0.75, 1, 2.4, 9, 31]) {
    const delta = Array.from({ length: 101 }, (_, i) => (i / 100) * top), flat = delta.map(() => 0);
    const t = (label, d) => ({ label, color: '#fff', dash: '', delta: d, speed: flat, throttle: flat, brake: flat, gear: flat });
    const { svg } = lapStack([t('A', flat), t('B', delta)], { width: 900, points: 101, lengthM: 5000 });
    const axis = labels(svg.slice(svg.indexOf('Time behind'), svg.indexOf('Speed (')), 'rt-ylbl').map(toNum);
    assert.ok(axis.length > 2 && evenly(axis), `delta to ${top}: ${axis}`);
    const lap = lapChart([{ color: '#fff', points: [[1, 0], [2, top]] }], { id: 'x', width: 600, height: 200, maxLap: 10, yMin: 0, yMax: top });
    assert.ok(evenly(labels(lap.svg, 'rt-ylbl').map(Number)), `lap chart to ${top}`);
    const xy = xyChart([{ color: '#fff', points: [[1, 0], [2, top]] }], { id: 'x', width: 600, xMin: 1, xMax: 9, yFmt: (v, d) => v.toFixed(d) });
    assert.ok(evenly(labels(xy.svg, 'rt-ylbl').map(Number)), `xy chart to ${top}`);
  }
});

test('laps are whole numbers on every scale', () => {
  assert.deepEqual([[3, 8], [25, 10], [24, 10], [33, 5]].map(([s, n]) => wholeStep(s, n)), [1, 5, 5, 10]);
  for (const [a, b] of [[22, 58], [34, 58], [50, 53], [2, 16], [1, 78]]) for (const width of [300, 560, 900, 1500]) {
    const x = labels(xyChart([{ color: '#fff', points: [[a, 1], [b, 2]] }], { id: 'x', width, xMin: a, xMax: b }).svg, 'rt-xlbl');
    assert.ok(x.length > 1 && x.every((v) => /^\d+$/.test(v)), `${a} to ${b} at ${width}: ${x}`);
  }
});

test('lines in one colour each get their own pattern', () => {
  const six = Array.from({ length: 6 }, () => ({ color: '#00d7b6' }));
  assert.equal(new Set(dashList(six)).size, 6);
  assert.equal(new Set(dashList(six, () => true)).size, 6); // all of them the second driver of the team
  assert.deepEqual(dashList([{ color: 'a' }, { color: 'b' }]), [DASHES[0], DASHES[0]]);
});

test('another lap of a driver: the best of another part first, then the next quickest', () => {
  const d = { parts: { 63: [8, 15, 22] }, laps: { 63: [{ lap: 8, secs: 79.5 }, { lap: 9, secs: 78, deleted: true }, { lap: 15, secs: 78.9 }, { lap: 19, secs: 79 }, { lap: 22, secs: 78.5 }, { lap: 23, secs: null }] } };
  assert.equal(nextLap(d, '63', [22]), 'q2');
  assert.equal(nextLap(d, '63', [22, 15]), 'q1');
  assert.equal(nextLap(d, '63', [22, 15, 8]), 19);
  assert.equal(nextLap(d, '63', [22, 15, 8, 19]), 'best');
  assert.equal(nextLap({ laps: d.laps }, '63', [22]), 15);
});

test('laps on screen: a repeated time is no lap time, sectors only where they add up', () => {
  const hist = [
    { k: 'lap', n: '1', lap: 1, t: 90000, time: '1:30.000' }, { k: 'sec', n: '1', t: 180000, s3: [30, 30, 29] }, { k: 'lap', n: '1', lap: 2, t: 179000, time: '1:29.000' },
    { k: 'pit', n: '1', lap: 3, t: 268000, dur: 20 }, { k: 'lap', n: '1', lap: 3, t: 268000, time: '1:29.000' }, { k: 'lap', n: '1', lap: 4, t: 360000, time: '1:32.000' },
  ];
  const state = { TimingAppData: { Lines: { 1: { Stints: [{ Compound: 'SOFT', TotalLaps: 3 }, { Compound: 'HARD', New: 'false', StartLaps: 2, TotalLaps: 3 }] } } } };
  const l = lapsOnScreen(state, hist, true)['1'];
  assert.deepEqual(l.map((x) => x.secs), [90, 89, null, 92]);
  assert.deepEqual(l.map((x) => x.s), [null, [30, 30, 29], null, null]);
  assert.deepEqual(l.map((x) => x.pit), [null, null, 'in', 'out']);
  assert.deepEqual([l[3].compound, l[3].tyreAge, l[3].fresh], ['HARD', 3, false]);
  assert.deepEqual(l.map((x) => x.best), [false, true, false, false]);
});
