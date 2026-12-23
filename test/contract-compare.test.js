// Comparison, as promised in docs/beta/CONTRACTS.md §5, on made-up telemetry with known answers.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { removeDir, startServer, tempDir } from './helpers/run.js';
import { median, missing } from './helpers/checks.js';
import { CORNERS, LENGTH, speedAt, timeAt, writeSession } from './helpers/telemetry.js';

const START = Date.parse('2025-05-03T13:00:00Z'), WEEK = 7 * 86400000;
const s = await startServer();
after(() => s.close());
const skip = await missing(s, '/api/compare/laps?id=x');

// Enough laps with telemetry (15) for the clocks to be matched at the finish line.
const LAPS = { 1: [82, 80, 81.234, 85, 83.1, 84], 4: [83, 81, 80.5, 82.2, 84.4, 86], 16: [84, 82, 83, 85.5, 82.7, 81.9], 44: [84, 83, 82.5] };
let Q, OTHER, SILENT;
if (!skip) {
  Q = await writeSession(s.dataDir, { start: START, cars: [
    { num: '1', laps: LAPS[1] }, { num: '4', laps: LAPS[4] },
    { num: '16', laps: LAPS[16], hole: { lap: 2, from: 0.4, to: 0.47 } }, // 0.07 × 82 s = 5.7 s without a sample
    { num: '44', laps: LAPS[44], silent: true }] });
  OTHER = await writeSession(s.dataDir, { start: START - WEEK, number: 4, circuit: 'Otherville', cars: [{ num: '1', laps: [90, 91, 92] }, { num: '4', laps: [91, 90.5, 92] }] });
  SILENT = await writeSession(s.dataDir, { start: START - 365 * 86400000, record: false, cars: [{ num: '1', laps: [82, 80.7, 83] }, { num: '4', laps: [84, 83, 82] }] });
}
const sel = (id, n, lap) => encodeURIComponent(`${id}~${n}~${lap}`);
const ask = (sels, extra = '') => s.api(`/api/compare/telemetry?${sels.map((x, i) => `${i ? 'with' : 'ref'}=${sel(...x)}`).join('&')}${extra}`, { ms: 30000 });

test('laps: every driver\'s laps with times, sectors, tyres and whether there is telemetry', { skip }, async () => {
  const { status, body } = await s.api(`/api/compare/laps?id=${encodeURIComponent(Q)}`);
  assert.equal(status, 200);
  assert.equal(body.id, Q);
  assert.deepEqual(Object.keys(body.session).sort().filter((k) => ['circuit', 'code', 'name', 'round', 'start', 'year'].includes(k)), ['circuit', 'code', 'name', 'round', 'start', 'year']);
  assert.deepEqual([body.session.year, body.session.round, body.session.code, body.session.circuit], [2025, 5, 'Q', 'Testville']);
  assert.ok(['yes', 'partial'].includes(body.telemetry), body.telemetry);
  const d = body.drivers.find((x) => x.num === '4');
  assert.deepEqual([d.tla, d.name, d.team, d.color.replace('#', '')], ['BRA', 'Test BRAVO', 'Test Team Red', 'E8002D']);
  for (const [n, laps] of Object.entries(LAPS)) {
    const got = body.laps[n];
    assert.deepEqual(got.map((l) => [l.lap, l.secs]), laps.map((x, i) => [i + 1, x]), n);
    for (const l of got) {
      assert.ok(Math.abs(l.s[0] + l.s[1] + l.s[2] - l.secs) < 0.002);
      assert.deepEqual([l.compound, l.stint, l.fresh, l.neutralised, l.deleted, l.telemetry], ['MEDIUM', 1, true, false, false, n !== '44'].map((x, i) => (i === 1 ? l.stint : x)));
      assert.equal(typeof l.stint, 'number');
      assert.equal(typeof l.tyreAge, 'number');
      assert.ok(['in', 'out', null].includes(l.pit));
    }
    assert.deepEqual(got.filter((l) => l.best).map((l) => l.secs), [Math.min(...laps)]);
  }
});

test('laps: a session without a recording says so, and still has its times', { skip }, async () => {
  const { body } = await s.api(`/api/compare/laps?id=${encodeURIComponent(SILENT)}`);
  assert.equal(body.telemetry, 'no');
  assert.ok(typeof body.telemetryNote === 'string' && body.telemetryNote.length > 10);
  assert.deepEqual(body.laps[1].map((l) => [l.secs, l.telemetry]), [[82, false], [80.7, false], [83, false]]);
});

test('traces: the shape, at equal parts of the lap, with the values that were sent', { skip }, async () => {
  const { status, body } = await ask([[Q, '1', 'best'], [Q, '4', 3]], '&points=200');
  assert.equal(status, 200);
  assert.deepEqual([body.basis, body.points, body.compatible, body.lengthSource], ['progress', 200, true, 'speed integrated over the lap']);
  assert.ok(Array.isArray(body.corners) && Array.isArray(body.notes));
  assert.ok(Math.abs(body.lengthM - LENGTH) < LENGTH * 0.01, `${body.lengthM} m`);
  assert.deepEqual(body.traces.map((t) => [t.id, t.num, t.tla, t.lap, t.secs, t.compound]), [[Q, '1', 'ALF', 2, 80, 'MEDIUM'], [Q, '4', 'BRA', 3, 80.5, 'MEDIUM']]);
  assert.equal(new Set(body.traces.map((t) => t.key)).size, 2);
  for (const t of body.traces) {
    for (const k of ['speed', 'throttle', 'brake', 'gear', 'rpm', 'delta']) assert.equal(t[k].length, 200, k);
    assert.ok(t.samples > 300 && Math.abs(t.medianGapMs - 240) <= 1 && t.coverage > 0.98 && t.coverage <= 1, JSON.stringify([t.samples, t.medianGapMs, t.coverage]));
    // Not the very first and last: the laps around this one were driven at another speed. Braking, a
    // tenth of a second is 7 km/h.
    const off = t.speed.slice(1, -1).map((v, i) => Math.abs(v - speedAt((i + 1) / 199, t.secs)));
    assert.ok(Math.max(...off) < 15 && median(off) < 1.5, `speeds up to ${Math.max(...off).toFixed(1)} km/h off, half of them more than ${median(off).toFixed(1)}`);
    assert.ok(t.brake.every((b) => b === 0 || b === 1) && t.brake.includes(1), 'on or off, also when F1 says 104');
    assert.ok(t.gear.every(Number.isInteger));
  }
  assert.equal((await ask([[Q, '1', 1], [Q, '4', 1]])).body.points, 400, 'without being asked');
});

test('delta: the lap time difference at the finish, and the right share of it on the way', { skip }, async () => {
  const picks = [[Q, '1', 2], [Q, '4', 2], [Q, '1', 3], [Q, '4', 3], [Q, '1', 1]];
  const { body } = await ask(picks);
  body.traces.forEach((t, k) => {
    const diff = LAPS[picks[k][1]][picks[k][2] - 1] - 80;
    assert.ok(Math.abs(t.delta.at(-1) - diff) <= 0.005, `at the finish ${t.delta.at(-1)}, by the times ${diff.toFixed(3)}`);
    assert.ok(Math.abs(t.delta[0]) <= 0.005, 'level at the start');
    // Slower by the same part everywhere, so at any point it has lost that part of the time so far.
    for (const i of [60, 120, 200, 280, 340]) assert.ok(Math.abs(t.delta[i] - diff * timeAt(i / 399)) < 0.05, `at ${i}: ${t.delta[i]}, really ${(diff * timeAt(i / 399)).toFixed(3)}`);
  });
});

test('the clocks are lined up: corners are where they are, for every lap', { skip }, async () => {
  const { body } = await ask([[Q, '1', 2], [Q, '4', 1], [Q, '4', 3]], '&points=1000');
  for (const t of body.traces) {
    for (const c of CORNERS) {
      const from = Math.round((c - 0.05) * 999), part = t.speed.slice(from, Math.round((c + 0.05) * 999));
      const at = (from + part.indexOf(Math.min(...part))) / 999;
      assert.ok(Math.abs(at - c) < 0.006, `${t.key}: slowest at ${at.toFixed(4)}, the corner is at ${c}`); // 0.5 s of clock error is 0.01 here
    }
  }
});

test('too few laps to match the clocks: said in the notes, not hidden', { skip }, async () => {
  const { body } = await ask([[OTHER, '1', 1], [OTHER, '4', 2]]);
  assert.ok(body.notes.some((n) => n.level === 'warn' && n.text.length > 10), JSON.stringify(body.notes));
  assert.ok(Math.abs(body.traces[1].delta.at(-1) - 0.5) <= 0.005, 'the finish is right all the same');
});

test('samples that never came stay missing: no line is drawn over the hole', { skip }, async () => {
  const { body } = await ask([[Q, '1', 2], [Q, '16', 2]], '&points=1000');
  const [ref, t] = body.traces;
  assert.ok(ref.speed.every((v) => v !== null));
  const where = t.speed.flatMap((v, i) => (v === null ? [i] : []));
  assert.ok(where.length > 0, 'the hole is there');
  assert.equal(where.at(-1) - where[0] + 1, where.length, 'one hole, in one piece');
  for (const k of ['throttle', 'brake', 'gear', 'rpm', 'delta']) assert.ok(where.slice(3, -3).every((i) => t[k][i] === null), k);
  assert.ok(t.speed[where[0] - 5] > 0 && t.speed[where.at(-1) + 5] > 0);
  assert.ok(Math.abs(t.coverage - 0.93) < 0.02, `coverage ${t.coverage}, really 0.93`);
  assert.ok(Math.abs(t.delta.at(-1) - 2) <= 0.005, 'the finish is measured by the times');
});

test('what can\'t be compared says why and still gives the times', { skip }, async () => {
  for (const [picks, what] of [[[[Q, '1', 'best'], [OTHER, '1', 'best']], 'another circuit'], [[[Q, '1', 'best'], [SILENT, '1', 'best']], 'no recording'], [[[Q, '1', 'best'], [Q, '44', 'best']], 'no telemetry for that car']]) {
    const { status, body } = await ask(picks);
    assert.equal(status, 200, what);
    assert.equal(body.compatible, false, what);
    assert.ok(body.notes.some((n) => n.level === 'warn' && n.text.length > 10), what);
    assert.equal(body.traces.length, 2);
    for (const t of body.traces) assert.ok(t.secs > 79 && t.s.length === 3, what);
    for (const k of ['speed', 'delta', 'gear']) assert.equal(body.traces[1][k], null, `${what}: ${k}`);
    if (what !== 'another circuit') assert.ok(body.traces[0].speed.some((v) => v > 0), 'the lap that has telemetry keeps it');
  }
});

test('bad requests are 400 and unknown things 404, never a crash', { skip }, async () => {
  const one = [Q, '1', 'best'];
  assert.ok([400, 404].includes((await s.api('/api/compare/laps')).status), 'no id');
  const bad = {
    'no selection at all': '/api/compare/telemetry',
    'only one': `/api/compare/telemetry?ref=${sel(...one)}`,
    'only "with"': `/api/compare/telemetry?with=${sel(...one)}`,
    'half a selection': `/api/compare/telemetry?ref=${sel(...one)}&with=${encodeURIComponent(`${Q}~1`)}`,
    'lap 0': `/api/compare/telemetry?ref=${sel(...one)}&with=${sel(Q, '1', 0)}`,
    'a lap that is no number': `/api/compare/telemetry?ref=${sel(...one)}&with=${sel(Q, '1', '2e1')}`,
  };
  for (const [what, p] of Object.entries(bad)) {
    const r = await s.api(p);
    assert.equal(r.status, 400, `${what}: ${r.status} ${r.text.slice(0, 100)}`);
    assert.equal(typeof r.body.error, 'string');
  }
  assert.equal((await ask([one, ...Array(6).fill([Q, '4', 1])])).status, 400, 'seven');
  assert.equal((await ask([one, [OTHER, '1', 1], [SILENT, '1', 1]])).status, 400, 'three sessions');
  for (const points of ['99', '1001', '-5', 'abc', '1e9', '']) {
    const r = await ask([one, [Q, '4', 1]], `&points=${points}`);
    assert.ok(r.status === 400 || (r.status === 200 && r.body.points >= 100 && r.body.points <= 1000), `points=${points}: ${r.status} ${r.body?.points}`);
  }
  for (const picks of [[one, [Q, '99', 1]], [one, [Q, '1', 77]], [one, [Q, '__proto__', 1]], [one, ['2025/R05 - Testville/Nope', '1', 1]]]) {
    const r = await ask(picks);
    assert.ok([400, 404].includes(r.status), `${picks[1]}: ${r.status}`);
  }
  for (const id of ['../../../etc', '2025/../..', 'a/b/c/d']) {
    const r = await s.api(`/api/compare/laps?id=${encodeURIComponent(id)}`);
    assert.ok([400, 404].includes(r.status), id);
    assert.ok(!r.text.includes(s.dataDir));
  }
  assert.equal((await s.api(`/api/compare/laps?id=${encodeURIComponent('2025/R05 - Testville/Nope')}`)).status, 404);
  assert.ok(s.running);
});
