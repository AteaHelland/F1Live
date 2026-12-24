// The review of round 2 as a whole.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, until } from './helpers/run.js';
import { makeRace, noiseOf } from './helpers/race.js';
import { writeSession } from './helpers/telemetry.js';
import { lapStints } from '../public/stints.js';
import { review } from '../public/strategy.js';

test('qualifying: back out on the same tyres without a stop in the history, and the next set still gets its own laps', () => {
  // F1 lists four laps on mediums, two more on the same set, then five on softs. The only stops: laps 7 and 12.
  const stints = [{ Compound: 'MEDIUM', New: 'true', StartLaps: 0, TotalLaps: 4 }, { Compound: 'MEDIUM', New: 'false', StartLaps: 4, TotalLaps: 6 }, { Compound: 'SOFT', New: 'true', StartLaps: 0, TotalLaps: 5, LapNumber: 9 }];
  const on = (lap) => lapStints(stints, 12, new Set([7, 12]), false).find((r) => lap > r.from && lap <= r.to)?.compound;
  assert.deepEqual([3, 7].map(on), ['MEDIUM', 'MEDIUM']);
  assert.equal(on(9), 'SOFT', 'F1 says itself that lap 9 was on softs');
});

test('when an answer says that the log says why, it does', async (t) => {
  const s = await startServer();
  t.after(s.close);
  const car = [{ num: '1', laps: [82, 81, 80] }], ids = [];
  for (const circuit of ['Testville', 'Otherville']) ids.push(await writeSession(s.dataDir, { start: Date.now() - (circuit === 'Testville' ? 20 : 40) * 86400000, number: circuit.length, circuit, name: 'Race', cars: car }));
  for (const id of ids) {
    const f = path.join(s.dataDir, 'sessions', ...id.split('/'), 'state.json');
    fs.rmSync(f);
    fs.mkdirSync(f);
    assert.match((await s.api(`/api/session?id=${encodeURIComponent(id)}`)).body.error, /the log says why/);
  }
  for (const id of ids) assert.ok(s.log.includes(id), `nothing in the log about ${id}`);
  assert.match(s.log, /session [^\n]*Testville\/R: EISDIR[^\n]*, state\.json/);
  // Damaged: said, without what is in the file; and asked for again it isn't said again.
  const f = path.join(s.dataDir, 'sessions', ...ids[0].split('/'), 'state.json');
  fs.rmdirSync(f);
  fs.writeFileSync(f, '{"private": tru');
  for (let i = 0; i < 5; i++) await s.api(`/api/session?id=${encodeURIComponent(ids[0])}`);
  assert.equal(s.log.split('damaged, not valid JSON, state.json').length, 2, s.log);
  assert.ok(!s.log.includes('private'));
});

test('the race review says that it takes tyres to wear alike on every car', () => {
  const { state, history } = makeRace({ total: 50, done: 50, status: 'Finalised', noise: noiseOf(0.2), model: { SOFT: [-0.6, 0.12], MEDIUM: [0, 0.07], HARD: [0.5, 0.04] },
    cars: Array.from({ length: 10 }, (_, i) => ({ num: String(i + 1), base: 80 + i * 0.1, stints: i % 2 ? [{ c: 'MEDIUM', laps: 18 }, { c: 'HARD' }] : [{ c: 'SOFT', laps: 14 }, { c: 'HARD' }] })) });
  const r = review({ state, history, driver: '1' });
  assert.equal(r.ok, true);
  assert.match([...r.assumptions, ...r.limitations].join('\n'), /(every|all|other) (cars?|drivers?)[^\n]*(wear|tyres|same)|(wear|tyres)[^\n]*(every|all|each) (cars?|drivers?)/i);
});

test('wrong guesses don\'t lock out who has given the right secret, nor the sign-in container', async (t) => {
  const s = await startServer({ env: { F1LIVE_SECRET: 'the-right-one' } });
  t.after(s.close);
  const token = `aaaa.${Buffer.from(JSON.stringify({ exp: 4e9 })).toString('base64url')}.cccc`;
  const post = (secret, from) => s.api('/api/token', { method: 'POST', body: { token, source: 'auto' }, headers: { 'X-F1Live-Secret': secret, ...(from ? { 'X-Forwarded-For': from } : {}) } }).then((r) => r.status);
  assert.deepEqual([await post('the-right-one', '10.0.0.9'), await post('the-right-one')], [200, 200]);
  const got = [];
  for (let i = 0; i < 200; i++) got.push(await post(`guess-${i}`, `6.6.${i >> 8}.${i & 255}`));
  assert.ok(got.filter((x) => x === 401).length <= 100, 'a made-up address each time is held back too');
  assert.deepEqual([await post('the-right-one', '10.0.0.9'), await post('the-right-one')], [200, 200]);
});

test('qualifying: laps that F1 left out of the counts don\'t move the sets after them', () => {
  // A lap through the garage the history knows no stop of, and one set used twice: as F1 sent it for a car
  // in Melbourne in 2026, laps and stops made up.
  const set = (Compound, StartLaps, TotalLaps, LapNumber) => ({ Compound, New: String(!StartLaps), StartLaps, TotalLaps, LapNumber });
  const stints = [set('MEDIUM', 0, 5, 4), set('MEDIUM', 5, 7, 8), set('SOFT', 0, 6, 10), set('SOFT', 0, 3, 17), set('SOFT', 3, 8, 22)], r = lapStints(stints, 22, new Set([8, 14, 17]), false);
  assert.deepEqual(r.map((x) => [x.from, x.to]), [[0, 6], [6, 8], [8, 14], [14, 17], [17, 22]]);
  assert.deepEqual([4, 8, 10, 22].map((l) => l + r.find((x) => l > x.from && l <= x.to).startAge), [3, 7, 2, 8]);
  // Without stops or best laps to go by, the counts alone; fewer laps than counted; nothing at all.
  assert.deepEqual(lapStints(stints.map(({ LapNumber, ...x }) => x), 22, undefined, false).map((x) => x.to), [6, 8, 14, 17, 22]);
  assert.equal(lapStints(stints, 10, new Set(), false).at(-1).to, 21);
  assert.deepEqual(lapStints([], 10, new Set(), false), []);
  assert.deepEqual(lapStints(undefined, 0, undefined, false), []);
});

test('live timing that can\'t be reached: the page hears that, the log hears why', async (t) => {
  const s = await startServer({ env: { LIVE_ALWAYS: '1', LIVETIMING_URL: 'http://127.0.0.1:1/some-path?key=hush' } });
  t.after(s.close);
  await until(async () => (await s.api('/api/status')).body.live.lastError, { what: 'an error' });
  assert.equal((await s.api('/api/status')).body.live.lastError, 'F1\'s live timing can\'t be reached');
  assert.match(s.log, /live timing: F1's live timing can't be reached: fetch failed \([\w ]+\)/);
  const bad = await startServer({ env: { LIVE_ALWAYS: '1', LIVETIMING_URL: 'no address' } });
  t.after(bad.close);
  await until(async () => (await bad.api('/api/status')).body.live.lastError, { what: 'an error' });
  assert.ok(!/Invalid|parse|no address/i.test((await bad.api('/api/status')).text));
});
