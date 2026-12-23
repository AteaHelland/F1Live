import test from 'node:test';
import assert from 'node:assert/strict';
import { Compare, parseSel } from '../lib/compare.js';
import { fail } from '../lib/errors.js';
import { fmtLap, lapsOf } from '../lib/laps.js';
import { lapStints } from '../public/stints.js';
import { LiveTelemetry } from '../lib/telemetry.js';
import { drive, stateFor } from './helpers/track.js';

const cars = [{ num: '1', tla: 'AAA', laps: [0.9, ...Array(17).fill(1), 1.01], every: 240 }, { num: '44', tla: 'BBB', laps: [0.9, ...Array(17).fill(0.98)], every: 330, drop: (t, lap) => [9, 12, 14].includes(lap) || (lap === 10 && t > 30000 && t < 34000) }];
const run = drive({ cars });
const none = { store: async () => null };
function setup({ circuit = 'Ring', withTele = true, extra = {} } = {}) {
  const live = new LiveTelemetry(); if (withTele) for (const i of run.items) live.see(i, 'k');
  const base = { id: 'live', key: 'k', session: { name: 'Qualifying', year: 2026, code: 'Q' }, state: stateFor(cars), entries: run.history, recorded: false };
  const other = { id: '2025/R01 - X/Q', key: 'z', session: { name: 'Qualifying', year: 2025, code: 'Q' }, state: stateFor(cars, { circuit }), entries: run.history, recorded: false };
  const all = { live: { ...base, ...extra }, '2025/R01 - X/Q': other, '2024/R01 - X/Q': { ...other, id: '2024/R01 - X/Q' } };
  return new Compare({ sessions: { get: async (id) => { if (!Object.hasOwn(all, id)) throw fail(404, 'no'); return all[id]; } }, live, recorded: none });
}
const rejects = (p, status) => assert.rejects(p, (e) => e.expose && e.status === status);

test('laps: what is known about each', async () => {
  const r = await setup().laps('live');
  assert.equal(r.telemetry, 'partial'); // some laps have no samples
  assert.deepEqual(r.drivers.map((d) => d.tla), ['AAA', 'BBB']);
  const own = r.laps['1'];
  assert.equal(own.length, 19);
  assert.equal(own.filter((l) => l.best).length, 1);
  assert.equal(own.find((l) => l.best).lap, 19);
  assert.ok(own.every((l) => l.telemetry && l.s && Math.abs(l.s[0] + l.s[1] + l.s[2] - l.secs) < 0.01));
  assert.equal(r.laps['44'][8].telemetry, false);
  const without = await setup({ withTele: false }).laps('live');
  assert.equal(without.telemetry, 'no');
  assert.match(without.telemetryNote, /no recording/);
});

test('telemetry: same length, delta ends at the official difference, a hole stays empty', async () => {
  const c = setup(), r = await c.telemetry('live~1~best', ['live~44~10', 'live~44~5'], 200);
  assert.equal(r.compatible, true);
  assert.equal(r.linedUpAt, 'sectors');
  assert.equal(r.traces.length, 3);
  for (const t of r.traces) for (const k of ['speed', 'throttle', 'brake', 'gear', 'rpm', 'delta']) assert.equal(t[k].length, 200, k);
  const [a, b, d] = r.traces;
  for (const t of [b, d]) assert.ok(Math.abs(t.delta[199] - (t.secs - a.secs)) < 0.005);
  assert.ok(b.speed.includes(null) && b.coverage < 0.97 && !d.speed.includes(null) && d.coverage === 1);
  assert.ok(r.notes.some((n) => n.level === 'warn' && /missing/.test(n.text)));
  assert.equal(r.clock.source, 'finish-line speeds');
});

test('no telemetry for a lap: says so, and still gives lap and sector times', async () => {
  const r = await setup().telemetry('live~1~best', ['live~44~9']);
  assert.equal(r.compatible, false);
  assert.ok(r.traces[1].secs > 0 && r.traces[1].s.length === 3);
  for (const k of ['speed', 'throttle', 'brake', 'gear', 'rpm', 'delta']) assert.equal(r.traces[1][k], null);
  assert.ok(r.traces[0].speed);
  assert.ok(r.notes.some((n) => /No telemetry for BBB lap 9/.test(n.text)));
});

test('different circuits can\'t be laid over each other', async () => {
  const r = await setup({ circuit: 'Oval' }).telemetry('live~1~best', ['2025/R01 - X/Q~1~best']);
  assert.equal(r.compatible, false);
  assert.ok(r.traces.every((t) => t.speed === null && t.secs > 0));
  assert.match(r.notes[0].text, /different circuits/);
});

test('what is asked is checked', async () => {
  const c = setup();
  assert.deepEqual(parseSel('2026/R20 - São Paulo/Q~4~best'), { key: '2026/R20 - São Paulo/Q~4~best', id: '2026/R20 - São Paulo/Q', num: '4', lap: 'best' });
  for (const s of ['', 'live', 'live~1', 'live~x~1', 'live~1~0', 'live~1~-1', 'live~1~1.5', 'live~1234~1', `${'a'.repeat(300)}~1~1`, null, 5]) assert.throws(() => parseSel(s), (e) => e.status === 400, String(s));
  await rejects(c.telemetry('live~1~best', []), 400);
  await rejects(c.telemetry('live~1~1', ['live~1~1']), 400);
  await rejects(c.telemetry('live~1~1', [2, 3, 4, 5, 6, 7].map((n) => `live~1~${n}`)), 400);
  await rejects(c.telemetry('live~1~1', ['2025/R01 - X/Q~1~1', '2024/R01 - X/Q~1~1']), 400);
  await rejects(c.telemetry('live~1~99', ['live~1~1']), 404);
  await rejects(c.telemetry('live~99~best', ['live~1~1']), 404);
  await rejects(c.telemetry('nope~1~1', ['live~1~1']), 404);
});

test('laps: a repeated time is no time, and sectors must add up', () => {
  const e = (lap, time, t) => ({ k: 'lap', n: '1', lap, time, t }), sec = (lap, s3, t) => ({ k: 'sec', n: '1', lap, s3, t });
  const rows = lapsOf({ SessionInfo: { Type: 'Qualifying' } }, [
    e(1, null, 0), e(2, '1:20.000', 80000), sec(2, [27, 18, 35], 80000), e(3, '1:20.000', 170000), sec(3, [30, 20, 40.02], 170010), e(4, '1:21.000', 251000), sec(4, [27, 18, 39], 251000),
  ])['1'];
  assert.deepEqual(rows.map((r) => r.secs), [null, 80, 90.02, 81]); // the third is its sectors added up
  assert.equal(rows[2].derived, true);
  assert.equal(rows[2].time, '1:30.020');
  assert.equal(rows[3].s, null);
  assert.equal(rows.find((r) => r.best).lap, 2);
});

test('laps: deleted, neutralised, and the best is one that counts', () => {
  const msg = (Message) => ({ Utc: '2026-01-01T00:00:00', Message });
  const rows = lapsOf({ SessionInfo: { Type: 'Qualifying' }, RaceControlMessages: { Messages: { 0: msg('CAR 1 (AAA) TIME 1:19.000 DELETED - TRACK LIMITS AT TURN 3 LAP 2 12:00:00') } } }, [
    { k: 'lap', n: '1', lap: 1, time: '1:21.000', t: 81000 }, { k: 'lap', n: '1', lap: 2, time: '1:19.000', t: 160000 }, { k: 'lap', n: '1', lap: 3, time: '1:20.000', t: 240000 },
    { k: 'ts', t: 200000, status: '5' }, { k: 'ts', t: 210000, status: '1' },
  ])['1'];
  assert.deepEqual(rows.map((r) => [r.deleted, r.neutralised, r.best]), [[false, false, false], [true, false, false], [false, true, true]]);
});

test('stints outside races follow the laps the car came in on', () => {
  // As in a real qualifying: F1's counts leave out the first lap and one through the garage.
  const st = (n, fresh = 'true', start = 0) => ({ Compound: 'SOFT', New: fresh, TotalLaps: n + start, StartLaps: start });
  const r = lapStints([st(3), st(3, 'false', 3), st(3), st(0), st(3)], 15, new Set([4, 7, 10, 11]), false);
  assert.deepEqual(r.map((x) => x.to), [4, 7, 10, 11, 15]);
  assert.equal(5 + r[1].startAge, 4); // its fifth lap is the fourth on the set
  const race = lapStints([st(11), st(47)], 58, new Set([11]), true);
  assert.deepEqual(race.map((x) => [x.from, x.to, x.startAge]), [[0, 11, 0], [11, 58, -11]]);
});

test('lap times as text', () => { assert.equal(fmtLap(59.9996), '1:00.000'); assert.equal(fmtLap(83.4561), '1:23.456'); });
