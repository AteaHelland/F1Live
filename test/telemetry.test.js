import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { CarStore, LiveTelemetry, Lru, RecordedTelemetry, deltaOf, lineUp, resample, shapeLap } from '../lib/telemetry.js';
import { Archive } from '../lib/archive.js';
import { LENGTH, LINES, drive, speedAt, timeAt } from './helpers/track.js';

const near = (a, b, d, what = '') => assert.ok(Math.abs(a - b) <= d, `${what} ${a} should be within ${d} of ${b}`);
const cars = [{ num: '1', laps: [0.9, ...Array(17).fill(1), 1], every: 240 }, { num: '44', laps: [0.9, ...Array(17).fill(0.98)], every: 330 }];
const load = (run, key = 'k') => { const s = new LiveTelemetry(); for (const i of run.items) s.see(i, key); return s; };
const lapOf = (store, run, num, i) => { const r = run.truth[num][i]; return shapeLap(store.between(num, r.t - r.secs * 1000 - 2000, r.t + 2000), r.t, r.secs); };

test('the clock is set by the speeds at the finish line, not by when things arrived', () => {
  const store = load(drive({ cars, late: 2050, timing: 2550, jitter: 60 }));
  const c = store.clock();
  assert.equal(c.source, 'finish-line speeds');
  assert.ok(c.pairs >= 15 && c.errorKmh < 1.5, JSON.stringify(c));
  near(c.offsetMs, 2550, 50);
});

test('a speed that changes quickly finds the offset to a few hundredths', () => {
  const store = new CarStore(), t0 = Date.UTC(2026, 0, 1);
  const v = (t) => 200 + 100 * Math.sin(t / 3000);
  for (let t = 0; t < 400000; t += 250) store.samples(t0 + t + 2050 + (t % 700), { Entries: [{ Utc: new Date(t0 + t).toISOString(), Cars: { 5: [11000, Math.round(v(t)), 5, 50, 0] } }] });
  for (let i = 1; i < 40; i++) store.timing(t0 + i * 9100 + 2620, { Lines: { 5: { Speeds: { FL: { Value: String(Math.round(v(i * 9100))) } } } } });
  const c = store.clock();
  assert.equal(c.source, 'finish-line speeds');
  near(c.offsetMs, 2620, 40);
  assert.equal(c.pairs, 39);
});

test('without enough speeds, or when nothing matches, it falls back to the arrival times and says so', () => {
  const none = load(drive({ cars, fl: false })).clock();
  assert.equal(none.source, 'arrival');
  assert.equal(none.errorKmh, null);
  near(none.offsetMs, 2050, 5);
  const run = drive({ cars });
  for (const i of run.items) if (i.topic === 'TimingData') for (const l of Object.values(i.data.Lines)) if (l.Speeds?.FL) l.Speeds.FL.Value = String(100 + (i.t % 97));
  assert.equal(load(run).clock().source, 'arrival');
  assert.equal(new CarStore().clock(), null);
});

test('a lap: speeds at the right places, the length, the official time', () => {
  const run = drive({ cars }), store = load(run);
  const lap = lapOf(store, run, '1', 5), r = resample(lap, 501);
  near(lap.total, LENGTH, 40, 'length');
  assert.equal(lap.complete, true);
  assert.equal(lap.coverage, 1);
  near(lap.medianGapMs, 240, 2);
  for (const m of [500, 600, 900, 2500, 3200, 4100, 4500]) near(r.speed[m / 10], speedAt(m), 9, `at ${m} m`);
  near(r.time[250] * 1000, timeAt(run.truth['1'][5], 2500), 150);
  assert.ok(r.brake.every((b) => b === 0 || b === 1) && r.gear.every(Number.isInteger));
  assert.equal(r.brake[60], 1); // the corner at 600 m
  near(r.time[500], lap.secs, 1e-6);
});

test('two laps with different sample rates: the delta follows the truth and ends at the official difference', () => {
  const run = drive({ cars }), store = load(run);
  const a = run.truth['1'][6], b = run.truth['44'][6];
  const A = lapOf(store, run, '1', 6), B = lapOf(store, run, '44', 6);
  const marks = lineUp([{ lap: A, s: a.s3 }, { lap: B, s: b.s3 }]);
  assert.ok(marks[0] && marks[1]);
  const ra = resample(A, 401, marks[0]), rb = resample(B, 401, marks[1]);
  const d = deltaOf(rb.time, B.secs, ra.time, A.secs);
  assert.equal(d[0], 0);
  assert.equal(d[400], Math.round((B.secs - A.secs) * 1000) / 1000);
  assert.ok(d.every((v) => v != null));
  for (const m of [1000, 2000, 3000, 4500]) near(d[(m / LENGTH) * 400], (timeAt(b, m) - timeAt(a, m)) / 1000, 0.08, `delta at ${m} m`);
  // At the sector lines it's the difference in F1's sector times.
  for (const [i, m] of LINES.entries()) near(d[Math.round((m / LENGTH) * 400)], (i ? b.s3[0] + b.s3[1] - a.s3[0] - a.s3[1] : b.s3[0] - a.s3[0]), 0.02, `sector ${i + 1}`);
});

test('a hole stays a hole, and what comes after it is still in its place', () => {
  const drop = (t, lap) => lap === 6 && t > 20000 && t < 26000;
  const run = drive({ cars: [{ ...cars[0], drop }] }), store = load(run);
  const r = run.truth['1'][5], raw = store.between('1', r.t - r.secs * 1000 - 2000, r.t + 2000);
  const lap = shapeLap(raw, r.t, r.secs, LENGTH), out = resample(lap, 501);
  assert.equal(lap.complete, false);
  near(lap.coverage, 1 - 6.1 / r.secs, 0.01);
  near(lap.total, LENGTH, 1);
  const from = r.path.find((p) => p[0] >= 20300)[1], to = r.path.find((p) => p[0] >= 25700)[1];
  for (let i = Math.ceil(from / 10) + 2; i < Math.floor(to / 10) - 2; i++) for (const k of ['speed', 'throttle', 'brake', 'gear', 'rpm', 'time']) assert.equal(out[k][i], null, `${k} at ${i * 10} m`);
  near(out.speed[410], speedAt(4100), 12, 'the last corner');
  near(out.time[410] * 1000, timeAt(r, 4100), 200);
  const d = deltaOf(out.time, lap.secs, out.time, lap.secs);
  assert.ok(d.includes(null) && d[500] === 0);
});

test('samples that say nothing are left out: all zeroes, odd values, repeats', () => {
  const s = new CarStore(), at = (t, c) => s.samples(t, { Entries: [{ Utc: new Date(t).toISOString(), Cars: { 1: c } }] });
  at(1000, [0, 0, 0, 0, 0]); at(2000, [11000, 250, 7, 104, 104]); at(2000, [11000, 100, 7, 50, 0]); at(1500, [11000, 100, 7, 50, 0]);
  at(3000, [11000, 9999, 7, 50, 0]); at(4000, [11000, 0, 1, 0, 0]); s.samples(5000, { Entries: [{ Utc: 'x', Cars: { 1: [1, 2, 3, 4, 5] } }, null, {}] }); s.samples(1, null); s.timing(1, null);
  const car = s.cars.get('1');
  assert.equal(car.n, 2); // 250 km/h, and standing with the engine running
  assert.ok(Number.isNaN(car.v[3]) && car.v[4] === 1);
});

test('memory stays within bounds', () => {
  const s = new CarStore(3000);
  for (let i = 0; i < 10000; i++) s.samples(i * 250, { Entries: [{ Utc: new Date(1e12 + i * 250).toISOString(), Cars: { 1: [11000, 200, 5, 50, 0] } }] });
  const c = s.cars.get('1');
  assert.ok(c.n <= 3000 && c.t.length <= 3000 && c.t[c.n - 1] === 1e12 + 9999 * 250);
  for (let i = 1; i < c.n; i++) assert.ok(c.t[i] > c.t[i - 1]);
  for (let i = 0; i < 100; i++) s.samples(1, { Entries: [{ Utc: '2030-01-01T00:00:00Z', Cars: { [i]: [11000, 200, 5, 50, 0] } }] });
  assert.ok(s.cars.size <= 40 && s.arrivals.length <= 400);
  const l = new Lru(2); l.set('a', 1); l.set('b', 2); l.get('a'); l.set('c', 3);
  assert.deepEqual([l.get('a'), l.get('b'), l.get('c')], [1, undefined, 3]);
});

test('another session begins empty', () => {
  const run = drive({ cars }), s = load(run);
  s.see({ t: 1, kind: 'u', topic: 'Heartbeat', data: {} }, 'next');
  assert.equal(s.cars.size, 0);
  assert.equal(s.clock(), null);
  assert.deepEqual(s.between('1', 0, Infinity), []);
});

test('recordings: several files, one cut short, read once and again only when it grew and is needed', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'f1-tele-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const abs = path.join(dir, 'sessions', '2026', 'R01 - Ring', 'Q');
  await fs.mkdir(abs, { recursive: true });
  const run = drive({ cars }), half = run.items.length >> 1, text = (a) => a.map((i) => JSON.stringify(i)).join('\n') + '\n';
  const archive = new Archive({ dataDir: dir, getRaces: () => [] }), rec = new RecordedTelemetry({ archive });
  assert.equal(await rec.store('2026/R01 - Ring/Q'), null);
  const one = zlib.gzipSync(text([{ t: 1, kind: 'snap', data: { CarData: {} } }, ...run.items.slice(0, half)]));
  await fs.writeFile(path.join(abs, 'feed.jsonl.gz'), one.subarray(0, one.length - 20));
  await fs.writeFile(path.join(abs, 'feed-2.jsonl.gz'), zlib.gzipSync(text(run.items.slice(half)) + '{"t":1,"kind":"u","topic":"CarData","data":{"En'));
  const [a, b] = await Promise.all([rec.store('2026/R01 - Ring/Q'), rec.store('2026/R01 - Ring/Q')]);
  assert.equal(a, b);
  const whole = load(run);
  assert.ok(a.cars.get('1').n > whole.cars.get('1').n * 0.98);
  await fs.appendFile(path.join(abs, 'feed-2.jsonl.gz'), zlib.gzipSync('\n'));
  rec.stores.get('2026/R01 - Ring/Q').at = 0;
  assert.equal(await rec.store('2026/R01 - Ring/Q', () => true), a);   // grew, but has what is wanted
  assert.notEqual(await rec.store('2026/R01 - Ring/Q', () => false), a);
  await assert.rejects(rec.store('../../etc'));
});

// With the owner's own recordings (never part of the repository): F1LIVE_REAL_DATA=<folder>.
const REAL = process.env.F1LIVE_REAL_DATA;
test('real recordings: the clock is found, corners line up', { skip: !REAL && 'F1LIVE_REAL_DATA is not set' }, async () => {
  const { lapsOf } = await import('../lib/laps.js');
  const archive = new Archive({ dataDir: REAL, getRaces: () => [] }), rec = new RecordedTelemetry({ archive });
  let seen = 0;
  for (const s of (await archive.list()).filter((x) => x.recorded)) {
    const store = await rec.store(s.id), c = store.clock();
    if (!c) continue;
    seen++;
    assert.equal(c.source, 'finish-line speeds', s.id);
    assert.ok(c.errorKmh < 2 && c.offsetMs > 1000 && c.offsetMs < 5000, `${s.id} ${JSON.stringify(c)}`);
    const { state, history } = await archive.load(s.id);
    const best = Object.entries(lapsOf(state, history.entries)).flatMap(([num, rows]) => rows.filter((r) => r.best && r.s).map((r) => ({ ...r, num }))).sort((a, b) => a.secs - b.secs).slice(0, 10);
    const laps = best.map((r) => ({ s: r.s, lap: shapeLap(store.between(r.num, r.t - r.secs * 1000 - 2000, r.t + 2000), r.t, r.secs) })).filter((x) => x.lap);
    const marks = lineUp(laps), slow = laps.map((x, i) => { const v = resample(x.lap, 1000, marks[i]).speed; return v.indexOf(Math.min(...v.filter((y) => y != null))); });
    const mid = [...slow].sort((a, b) => a - b)[slow.length >> 1];
    assert.ok(slow.filter((x) => Math.abs(x - mid) <= 10).length >= slow.length * 0.7, `${s.id}: slowest points ${slow}`);
  }
  assert.ok(seen > 0);
});
