// The server against a hub that says exactly what the test tells it to: what browsers are sent, dropped
// connections, the next session, stopping and starting again.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { applyItem } from '../public/merge.js';
import { removeDir, sleep, startFake, startServer, tempDir, until } from './helpers/run.js';
import { startHub } from './helpers/hub.js';
import { lapDone, sessionInfo, sessionState } from './helpers/fixtures.js';

const closing = [];
after(async () => { for (const f of closing.reverse()) await f(); });
const NOW = Date.now(), YEAR = new Date(NOW).getUTCFullYear();
const race = (o = {}) => sessionState({ start: Math.floor(NOW / 1000) * 1000, status: 'Started', ...o });

async function setup({ state = race(), dataDir, env = {}, hubOptions } = {}) {
  const hub = await startHub(state, hubOptions);
  closing.push(hub.close);
  const s = await startServer({ dataDir, env: { LIVE_ALWAYS: '1', LIVETIMING_URL: hub.url, ...env } });
  closing.push(s.close);
  await until(async () => (await s.api('/api/state')).body.SessionInfo, { what: 'the first snapshot' });
  return { hub, s };
}
const historyOf = async (s) => { const st = await s.stream(); const { data } = await st.wait((e) => e.event === 'init'); st.close(); return data.history; };
const laps = (h) => h.filter((e) => e.k === 'lap').map((e) => `${e.n}/${e.lap}`);
const folder = (dataDir) => path.join(dataDir, 'sessions', String(YEAR), 'R05 - Testville', 'R');

// Side by side: each has a server and a hub of its own, and most of the time is waiting.
describe('live', { concurrency: 4 }, () => {
test('a browser gets everything to start with, then each update as it comes', async () => {
  const { hub, s } = await setup();
  hub.feed('TimingData', lapDone('1', 1, 80));
  await until(async () => laps(await historyOf(s)).length === 1);
  const st = await s.stream();
  assert.equal(st.status, 200);
  assert.match(st.headers['content-type'], /text\/event-stream/);
  assert.equal(st.headers['x-accel-buffering'], 'no');
  const { event, data } = await st.wait(() => true);
  assert.equal(event, 'init');
  assert.ok(Math.abs(data.serverNow - Date.now()) < 5000);
  assert.deepEqual(Object.keys(data).sort(), ['base', 'history', 'items', 'serverNow', 'status']);
  for (const k of ['build', 'lastActivityAt', 'demo', 'liveWindow', 'live', 'token', 'secretConfigured', 'bufferSeconds']) assert.ok(k in data.status, k);
  assert.equal(data.status.live.status, 'connected');
  assert.equal(data.status.demo, false);
  // Put together, it is the state the server has.
  let state = data.base;
  for (const it of data.items) state = applyItem(state, it);
  assert.deepEqual(state, (await s.api('/api/state')).body);
  // From here on it is told.
  hub.feed('TrackStatus', { Status: '4', Message: 'SCDeployed' });
  const item = (await st.wait((e) => e.event === 'message' && e.data.topic === 'TrackStatus')).data;
  assert.deepEqual([item.kind, item.data.Status], ['u', '4']);
  const hist = (await st.wait((e) => e.event === 'hist')).data;
  assert.deepEqual([hist.k, hist.status, hist.lap], ['ts', '4', 1]);
  st.close();
});

test('a dropped connection: it comes back by itself, laps are not logged twice, and it can go on', async () => {
  const { hub, s } = await setup();
  hub.feed('TimingData', lapDone('1', 1, 80));
  hub.feed('TimingData', lapDone('4', 1, 81));
  hub.feed('PitLaneTimeCollection', { PitTimes: { 4: { RacingNumber: '4', Duration: '22.6', Lap: '1' } } });
  await until(async () => (await historyOf(s)).some((e) => e.k === 'pit'));
  const st = await s.stream();
  hub.drop();
  await st.wait((e) => e.event === 'status' && e.data.live.status === 'disconnected');
  hub.feed('TimingData', lapDone('1', 2, 80)); // nobody hears this one
  await hub.snapshot(2);
  await st.wait((e) => e.event === 'message' && e.data.kind === 'snap');
  hub.feed('TimingData', lapDone('1', 2, 80));
  hub.feed('PitLaneTimeCollection', { PitTimes: { 4: { RacingNumber: '4', Duration: '22.6', Lap: '1' } } });
  hub.feed('TimingData', lapDone('1', 3, 80));
  await until(async () => laps(await historyOf(s)).includes('1/3'));
  const h = await historyOf(s);
  assert.deepEqual(laps(h), ['1/1', '4/1', '1/3']);
  assert.equal(h.filter((e) => e.k === 'pit').length, 1);
  assert.equal((await s.api('/api/state')).body.TimingData.Lines[1].NumberOfLaps, 3);
  st.close();
});

test('messages that make no sense are skipped; the connection stays', async () => {
  const { hub, s } = await setup();
  hub.raw('{this is not json');
  hub.raw(JSON.stringify({ type: 1, target: 'feed', arguments: ['CarData.z', 'not base64 of anything', 'x'] }));
  hub.raw(JSON.stringify({ type: 1, target: 'feed', arguments: ['__proto__', { polluted: 1 }, 'x'] }));
  hub.raw(JSON.stringify({ type: 1, target: 'feed' }));
  hub.feed('TimingData', lapDone('16', 1, 80));
  await until(async () => laps(await historyOf(s)).includes('16/1'));
  assert.equal(hub.snapshots, 1);
  assert.equal((await s.api('/api/status')).body.polluted, undefined);
});

test('the next session: the one before is saved, and nothing of it carries over', async () => {
  const start = Math.floor(NOW / 1000) * 1000 - 3 * 3600000;
  const { hub, s } = await setup({ state: race({ start, name: 'Practice 1' }) });
  hub.feed('TimingData', lapDone('63', 1, 90));
  await until(async () => laps(await historyOf(s)).length === 1);
  const st = await s.stream();
  await st.wait((e) => e.event === 'init');
  const next = sessionInfo({ start: start + 3 * 3600000, name: 'Practice 2' });
  const nextState = race({ start: start + 3 * 3600000, name: 'Practice 2' });
  delete nextState.DriverList['63'];
  hub.feed('SessionInfo', next); // over the same connection, as F1 does
  hub.state = nextState;
  const snap = (await st.wait((e) => e.event === 'message' && e.data.kind === 'snap')).data;
  assert.deepEqual(Object.keys(snap.data), ['SessionInfo'], 'only the new name until the full snapshot is there');
  await hub.snapshot(2);
  await until(async () => (await s.api('/api/state')).body.TimingData, { what: 'the new snapshot' });
  const state = (await s.api('/api/state')).body;
  assert.equal(state.SessionInfo.Name, 'Practice 2');
  assert.equal(state.DriverList['63'], undefined);
  assert.deepEqual(laps(await historyOf(s)), []);
  const late = await s.stream(), init = (await late.wait((e) => e.event === 'init')).data;
  late.close();
  assert.ok(!JSON.stringify([init.base, init.items]).includes('Practice 1'), 'someone who joins now, with a delay, isn\'t shown the one before');
  const saved = await until(async () => (await s.api('/api/sessions')).body.find((x) => x.code === 'P1'), { what: 'the saved session' });
  const d = (await s.api(`/api/session?id=${encodeURIComponent(saved.id)}`)).body;
  assert.deepEqual(laps(d.history.entries), ['63/1']);
  assert.ok(d.state.DriverList['63']);
  st.close();
});

test('stopping saves everything, starting again carries on: state, history, recording, no lap twice', async () => {
  const dataDir = tempDir();
  closing.push(() => removeDir(dataDir));
  const { hub, s } = await setup({ dataDir });
  hub.feed('TimingData', lapDone('1', 1, 80));
  hub.feed('TimingData', lapDone('1', 2, 80.5));
  await until(async () => laps(await historyOf(s)).length === 2);
  const before = { state: (await s.api('/api/state')).body, history: await historyOf(s) };
  const exit = await s.stop('SIGTERM');
  assert.deepEqual(exit, { code: 0, signal: null });
  const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepEqual(read(path.join(dataDir, 'last-session.json')), before.state);
  assert.deepEqual(read(path.join(dataDir, 'last-history.json')).entries, before.history);
  assert.deepEqual(read(path.join(folder(dataDir), 'state.json')), before.state);
  const lines = zlib.gunzipSync(fs.readFileSync(path.join(folder(dataDir), 'feed.jsonl.gz'))).toString().trim().split('\n').map((l) => JSON.parse(l)); // a whole file, not one cut short
  assert.equal(lines.filter((l) => l.data?.Lines?.[1]?.NumberOfLaps).length, 2 + (lines[0].kind === 'snap' && lines[0].data.TimingData?.Lines[1].NumberOfLaps ? 1 : 0));

  // Up again without F1: what was there is there.
  const off = await startServer({ dataDir });
  assert.deepEqual((await off.api('/api/state')).body, before.state);
  assert.deepEqual(await historyOf(off), before.history);
  await off.close();
  // Up again in the middle of the session.
  const again = await setup({ dataDir, state: hub.state });
  again.hub.feed('TimingData', lapDone('1', 2, 80.5));
  again.hub.feed('TimingData', lapDone('1', 3, 81));
  await until(async () => laps(await historyOf(again.s)).includes('1/3'));
  assert.deepEqual(laps(await historyOf(again.s)), ['1/1', '1/2', '1/3']);
  await again.s.stop();
  assert.deepEqual(fs.readdirSync(folder(dataDir)).filter((f) => f.startsWith('feed')).sort(), ['feed-2.jsonl.gz', 'feed.jsonl.gz']);
  assert.equal(fs.readdirSync(path.join(dataDir, 'sessions', String(YEAR))).length, 1);
});

test('unreadable files from before: it starts, and takes the history from the session\'s folder', async () => {
  const dataDir = tempDir();
  closing.push(() => removeDir(dataDir));
  const { hub, s } = await setup({ dataDir });
  hub.feed('TimingData', lapDone('1', 1, 80));
  await until(async () => laps(await historyOf(s)).length === 1);
  await s.stop();
  fs.writeFileSync(path.join(dataDir, 'last-history.json'), '{"key":"x","entr');
  const a = await startServer({ dataDir });
  assert.deepEqual(laps(await historyOf(a)), ['1/1']);
  await a.close();
  for (const f of ['last-session.json', 'last-history.json', 'seen.json', 'schedule.json', 'f1tv-token-meta.json']) fs.writeFileSync(path.join(dataDir, f), '{"cut sho');
  const b = await startServer({ dataDir });
  assert.deepEqual((await b.api('/api/state')).body, {});
  assert.equal((await b.api('/api/sessions')).body.length, 1);
  await b.close();
});

test('a token F1 refuses: it goes on without it, says so, and tells nobody the token', async () => {
  const token = 'badtokenbadtoken.badtoken.badtoken';
  const { hub, s } = await setup({ env: { F1TV_TOKEN: token }, hubOptions: { reject: () => true } });
  const { body, text } = await s.api('/api/status');
  assert.deepEqual([body.live.tokenRejected, body.live.positionEnabled], [true, false]);
  assert.deepEqual(hub.tokens, [token, null]);
  assert.ok(!text.includes(token) && !s.log.includes(token));
});

test('the stand-in hub with its simulated race, end to end: car positions, telemetry and a recording that plays', async () => {
  const fake = await startFake('hub', { FAKE_PATH: `${YEAR}/test/`, FAKE_SPEED: '4', DEMO_FFWD: '200' });
  closing.push(fake.close);
  const s = await startServer({ env: { LIVE_ALWAYS: '1', LIVETIMING_URL: fake.url, F1TV_TOKEN: 'good.token.sig' } });
  closing.push(s.close);
  const st = await s.stream();
  await st.wait((e) => e.data.topic === 'CarData');
  await st.wait((e) => e.data.topic === 'Position');
  await st.wait((e) => e.event === 'hist' && e.data.k === 'lap', { ms: 20000 });
  assert.equal((await s.api('/api/status')).body.live.positionEnabled, true);
  const [saved] = await until(async () => { const l = (await s.api('/api/sessions')).body; return l.length && l; });
  await sleep(5200); // the recording is flushed every five seconds
  const r = await s.api(`/api/replay?id=${encodeURIComponent(saved.id)}&t=0&span=10000&marks=1`);
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.equal(r.body.state.SessionInfo.Name, 'Race');
  assert.ok(r.body.items.some((i) => i.topic === 'CarData'));
  st.close();
});
});
