// Recording a session and playing it back, including files a hard stop or a bad disk left behind.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { applyItem, clone } from '../public/merge.js';
import { Archive } from '../lib/archive.js';
import { AFTER_FINAL_MS, AFTER_FLAG_MS, EndWatch, Player, Recorder, feedFiles } from '../lib/recorder.js';
import { removeDir, sleep, tempDir, unrefLongTimers, until } from './helpers/run.js';
import { lapDone, sessionState } from './helpers/fixtures.js';

unrefLongTimers();
const dirs = [];
after(() => dirs.forEach(removeDir));

const START = Date.parse('2026-05-03T13:00:00Z'), MIN = 60000;
const setup = (o = {}) => {
  const dataDir = tempDir();
  dirs.push(dataDir);
  const archive = new Archive({ dataDir, getRaces: () => [] });
  return { dataDir, archive, recorder: new Recorder({ archive, getRaces: () => [], ...o }), player: new Player({ archive }) };
};
const u = (t, topic, data) => ({ t, kind: 'u', topic, data });
const ID = '2026/R05 - Testville/R';

// Feed items to a recorder as the server does; returns the state after the last one.
async function record(recorder, items, state = {}) {
  for (const it of items) { state = applyItem(state, it); recorder.record(it, state); }
  await until(() => !recorder.pending, { what: 'the recording to open' });
  return state;
}
const snap = (t, o = {}) => ({ t, kind: 'snap', data: sessionState({ start: START, status: 'Inactive', ...o }) });
const RACE = [
  snap(START - 2 * MIN),
  u(START + 1000, 'SessionStatus', { Status: 'Started' }),
  u(START + 81000, 'TimingData', lapDone('1', 1, 80)),
  u(START + 90000, 'TimingData', { Lines: { 44: { InPit: true } } }),
  u(START + 120000, 'TrackStatus', { Status: '4', Message: 'SCDeployed' }),
  u(START + 161000, 'TimingData', lapDone('1', 2, 80)),
  u(START + 170000, 'SessionStatus', { Status: 'Finished' }),
  u(START + 171000, 'WeatherData', { AirTemp: '20.0' }),
];

test('what was recorded plays back: state at any moment, the items after it, and the marks', async () => {
  const { archive, recorder, player } = setup();
  const end = await record(recorder, RACE);
  await recorder.close();
  await archive.save(end, { key: 'x', entries: [] });
  const w = JSON.parse(await player.window(ID, 0, 10 * MIN, false, true));
  assert.equal(w.start, START - 2 * MIN);
  assert.equal(w.end, START + 171000);
  assert.equal(w.state.SessionStatus.Status, 'Inactive');
  assert.deepEqual(w.items, RACE.slice(1));
  assert.deepEqual(w.marks.map((m) => m.k), ['start', 'pit', 'sc', 'flag']);
  assert.equal(w.marks[1].n, '44');
  // Opening half-way gives the same state as playing up to there.
  const mid = START + 130000, at = JSON.parse(await player.window(ID, mid, 10000, false));
  let expected = {};
  for (const it of RACE) if (it.t <= mid) expected = applyItem(expected, clone(it));
  assert.deepEqual(at.state, expected);
  assert.deepEqual(at.items, []);
});

test('recording waits until the lead time before the start and stops after the end', async () => {
  const { archive, recorder } = setup();
  let s = await record(recorder, [snap(START - 30 * MIN), u(START - 20 * MIN, 'WeatherData', { AirTemp: '19' })]);
  assert.equal(recorder.out, null, 'half an hour ahead nothing is written');
  s = await record(recorder, [u(START - 2 * MIN, 'WeatherData', { AirTemp: '20' }), u(START + MIN, 'SessionStatus', { Status: 'Started' }), u(START + 5 * MIN, 'SessionStatus', { Status: 'Finalised' })], s);
  assert.ok(recorder.out);
  await record(recorder, [u(START + 5 * MIN + AFTER_FINAL_MS, 'WeatherData', { AirTemp: '21' }), u(START + 9 * MIN, 'WeatherData', { AirTemp: '22' })], s);
  assert.equal(recorder.out, null);
  await until(async () => (await feedFiles(path.join(archive.root, ...ID.split('/')))).length === 1);
  await sleep(50);
  const lines = zlib.gunzipSync(fs.readFileSync(path.join(archive.root, ...ID.split('/'), 'feed.jsonl.gz'))).toString().trim().split('\n').map(JSON.parse);
  assert.equal(lines[0].kind, 'snap');
  assert.equal(lines[0].t, START - 2 * MIN);
  assert.equal(lines.at(-1).data.AirTemp, '21');
});

test('the demo, and a session that was over before we connected, are not recorded', async () => {
  const a = setup();
  const demo = snap(START);
  demo.data.SessionInfo.Path = 'demo/';
  await record(a.recorder, [demo]);
  assert.equal(a.recorder.out, null);
  await record(a.recorder, [snap(START + 3 * 60 * MIN, { status: 'Finalised' })]);
  assert.equal(a.recorder.out, null);
});

test('a second start of the server writes a second file, and both play as one', async () => {
  const { archive, recorder, player, dataDir } = setup();
  let s = await record(recorder, RACE.slice(0, 4));
  await recorder.close();
  await archive.save(s, { entries: [] });
  const again = new Recorder({ archive: new Archive({ dataDir, getRaces: () => [] }), getRaces: () => [] });
  s = applyItem(s, RACE[4]);
  await record(again, [{ t: RACE[4].t, kind: 'snap', data: clone(s) }, ...RACE.slice(5)]);
  await again.close();
  const files = await feedFiles(path.join(archive.root, ...ID.split('/')));
  assert.deepEqual(files.map((f) => path.basename(f)), ['feed.jsonl.gz', 'feed-2.jsonl.gz']);
  const w = JSON.parse(await player.window(ID, 0, 10 * MIN, false, true));
  assert.equal(w.items.length, 7);
  assert.equal(w.marks.filter((m) => m.k === 'start').length, 1, 'the start is not marked twice');
});

test('feed-10 comes after feed-9', async () => {
  const d = tempDir();
  dirs.push(d);
  for (const n of ['feed-10.jsonl.gz', 'feed.jsonl.gz', 'feed-9.jsonl.gz', 'feed-2.jsonl.gz', 'feed.jsonl.gz.bak', 'state.json']) fs.writeFileSync(path.join(d, n), '');
  assert.deepEqual((await feedFiles(d)).map((f) => path.basename(f)), ['feed.jsonl.gz', 'feed-2.jsonl.gz', 'feed-9.jsonl.gz', 'feed-10.jsonl.gz']);
});

// 2000 weather updates, one a second, with a number in each that can't be guessed or compressed away.
const noise = (i) => ((i + 1) * 2654435761 % 4294967296).toString(36);
const LONG = [snap(START - 2 * MIN), u(START, 'SessionStatus', { Status: 'Started' }), ...Array.from({ length: 2000 }, (_, i) => u(START + 1000 * (i + 1), 'WeatherData', { AirTemp: String(i), Pressure: noise(i) + noise(i * 7 + 3) }))];
const gz = (items) => zlib.gzipSync(`${items.map((x) => JSON.stringify(x)).join('\n')}\n`, { level: 6 });
async function folder(files) {
  const x = setup();
  await x.archive.save(sessionState({ start: START }), { entries: [] });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(x.archive.root, ...ID.split('/'), name), body);
  return x;
}

test('a recording cut short by a hard stop plays up to the cut, and the next file still plays', async () => {
  const whole = gz(LONG), cut = whole.subarray(0, Math.floor(whole.length * 0.6));
  const there = zlib.gunzipSync(cut, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString().split('\n').length - 1; // whole lines in what is left
  assert.ok(there > 500 && there < 1900, `the cut is in the middle (${there} lines)`);
  const later = [{ ...snap(START + 40 * MIN), t: START + 40 * MIN }, u(START + 41 * MIN, 'WeatherData', { AirTemp: 'later' })];
  const { player } = await folder({ 'feed.jsonl.gz': cut, 'feed-2.jsonl.gz': gz(later) });
  const { lines } = await player.get(ID);
  assert.equal(lines.length, there + 2);
  assert.equal(JSON.parse(lines[there - 1]).data.AirTemp, String(there - 3));
  assert.equal(JSON.parse(lines.at(-1)).data.AirTemp, 'later');
});

test('a damaged recording gives what comes before the damage, in order, and the next file still plays', async () => {
  const bad = Buffer.from(gz(LONG));
  bad.fill(0xff, Math.floor(bad.length * 0.7), Math.floor(bad.length * 0.7) + 64);
  const { player } = await folder({ 'feed.jsonl.gz': bad, 'feed-2.jsonl.gz': gz([u(START + 41 * MIN, 'WeatherData', { AirTemp: 'later' })]) });
  const idx = await player.get(ID);
  assert.ok(idx.lines.length > 200, `only ${idx.lines.length} of 2002 lines read`);
  assert.deepEqual(JSON.parse(idx.lines[100]), LONG[100]);
  assert.equal(JSON.parse(idx.lines.at(-1)).data.AirTemp, 'later');
});

test('files that are no recording at all: an error, not a crash', async () => {
  const { player } = await folder({ 'feed.jsonl.gz': Buffer.from('this is not gzip') });
  await assert.rejects(player.window(ID, 0, 1000), /empty recording/);
  const none = await folder({});
  await assert.rejects(none.player.window(ID, 0, 1000), { code: 'ENOENT' });
  await assert.rejects(none.player.window('../../etc/passwd', 0, 1000), /bad session id/);
});

test('older weekends lose their recording but keep the session; imported ones keep both', async () => {
  const { archive } = setup();
  const rec = new Recorder({ archive, getRaces: () => [], keepWeekends: 1 });
  const at = {};
  for (const [n, imported, week = n] of [[1, false], ['1 imported', true, 1], [2, true], [3, false]]) {
    const dir = await archive.save(sessionState({ start: START + week * 7 * 86400000, number: week, circuit: `Town ${week}`, ...(n === week ? {} : { name: 'Practice 1' }) }), { entries: [] });
    at[n] = path.join(archive.root, dir);
    fs.writeFileSync(path.join(at[n], 'feed.jsonl.gz'), 'x');
    if (imported) fs.writeFileSync(path.join(at[n], 'info.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(at[n], 'info.json'))), imported }));
  }
  await rec.prune();
  assert.deepEqual([1, '1 imported', 2, 3].map((n) => fs.existsSync(path.join(at[n], 'feed.jsonl.gz'))), [false, true, true, true]);
  assert.ok(fs.existsSync(path.join(at[1], 'state.json')));
});

test('EndWatch: ten minutes after the flag or two after the results, unless it goes green again', () => {
  const w = new EndWatch();
  w.see(0, 'Started');
  assert.equal(w.stopAt, null);
  w.see(1000, 'Finished');
  assert.equal(w.stopAt, 1000 + AFTER_FLAG_MS);
  w.see(2000, 'Started'); // the next part of qualifying
  assert.equal(w.stopAt, null);
  w.see(5000, 'Finished');
  w.see(6000, 'Finished');
  assert.equal(w.stopAt, 5000 + AFTER_FLAG_MS, 'counted from the first time it was said');
  w.see(60000, 'Finalised');
  assert.equal(w.stopAt, 60000 + AFTER_FINAL_MS);
  const late = new EndWatch();
  late.see(0, 'Finished');
  late.see(AFTER_FLAG_MS - 1000, 'Ends');
  assert.equal(late.stopAt, AFTER_FLAG_MS, 'whichever comes first');
});
