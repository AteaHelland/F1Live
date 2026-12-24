// The new routes as a whole: limits, and work that isn't done twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Beta } from '../lib/api.js';
import { Archive } from '../lib/archive.js';
import { startServer } from './helpers/run.js';
import { makeRace } from './helpers/race.js';

const cars = Array.from({ length: 10 }, (_, i) => ({ num: String(i + 1), base: 90 + i / 10, stints: [{ c: 'MEDIUM', laps: 12 + i }, { c: 'HARD' }] }));
const model = { MEDIUM: [0, 0.07], HARD: [0.5, 0.04] };

test('the same strategy asked for many times is worked out once, until something changes', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'f1-api-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const race = makeRace({ cars, model, total: 50, done: 30 }), abs = path.join(dir, 'sessions', '2026', 'R01 - X', 'R');
  await fs.mkdir(abs, { recursive: true });
  const put = (f, d) => fs.writeFile(path.join(abs, f), JSON.stringify(d));
  await Promise.all([put('info.json', { key: 'k', name: 'Race', code: 'R', savedAt: '1' }), put('state.json', race.state), put('history.json', { entries: race.history })]);
  const archive = new Archive({ dataDir: dir, getRaces: () => [] });
  let loads = 0; const load = archive.load.bind(archive); archive.load = (...a) => { loads++; return load(...a); };
  const b = new Beta({ dataDir: dir, env: {}, archive, getRaces: () => [], live: () => ({ state: race.state, entries: race.history, key: 'live-key' }), log: () => {}, broadcast: () => {} });
  const ask = (q) => b.strategy(new URLSearchParams(q));
  const all = await Promise.all(Array.from({ length: 50 }, () => ask({ id: '2026/R01 - X/R', driver: '1', lap: '20' })));
  assert.equal(loads, 1);
  assert.ok(all[0].ok && all.every((x) => x === all[0]));
  assert.notEqual(await ask({ id: '2026/R01 - X/R', driver: '2', lap: '20' }), all[0]);
  b.saved('2026/R01 - X/R');
  assert.notEqual(await ask({ id: '2026/R01 - X/R', driver: '1', lap: '20' }), all[0]);
  const one = await ask({ id: 'live', driver: '1' });
  assert.equal(await ask({ id: 'live', driver: '1' }), one);
  b.plans.get('live|1|').at -= 2001;
  assert.notEqual(await ask({ id: 'live', driver: '1' }), one); // two seconds later the race has moved on
  for (let i = 1; i < 200; i++) b.plans.set(i, {});
  assert.ok(b.plans.size <= 100);
});

test('history routes refuse what they can\'t answer', async (t) => {
  const s = await startServer();
  t.after(() => s.close());
  for (const p of ['search?', 'trends?metric=race&', 'laps?', 'strategies?']) {
    assert.equal((await s.api(`/api/history/${p}compound=HARD`)).status, 200, p);
    for (const c of ['hard', 'HYPERSOFT', '__proto__']) assert.equal((await s.api(`/api/history/${p}compound=${c}`)).status, 400, p + c);
  }
  assert.equal((await s.api('/api/history/trends?metric=pits&compound=HARD')).status, 400);
  assert.equal((await s.api('/api/history/strategies?circuit=X&code=Q')).status, 400);
  assert.equal((await s.api('/api/strategy/review?id=2026/R01/R&driver=1')).status, 404);
  assert.equal((await s.api('/api/strategy/review?id=live&driver=x')).status, 400);
});

test('a body that is too big is 413 everywhere, and alerts that are off are 503', async (t) => {
  const s = await startServer({ env: { ALERTS: '0' } });
  t.after(() => s.close());
  const big = { x: 'a'.repeat(70000) };
  for (const p of ['/api/seen', '/api/import', '/api/token', '/api/profiles', '/api/alerts/push']) assert.equal((await s.api(p, { body: big })).status, 413, p);
  const r = await s.api('/api/alerts/config', { method: 'PUT', body: { discord: { enabled: true } } });
  assert.equal(r.status, 503);
  assert.match(r.body.error, /ALERTS=0/);
});
