// Session folders (lib/archive.js) and importing from F1's archive (lib/f1archive.js).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Archive, describe, startUtc } from '../lib/archive.js';
import { ArchiveClient, Importer, convert, splitLine, streamStart } from '../lib/f1archive.js';
import { Player } from '../lib/recorder.js';
import { removeDir, startFake, tempDir, until, unrefLongTimers } from './helpers/run.js';
import { iso, lapDone, sessionInfo, sessionState } from './helpers/fixtures.js';

unrefLongTimers();
const dirs = [], stops = [];
after(async () => { dirs.forEach(removeDir); for (const s of stops) await s(); });
const START = Date.parse('2026-05-03T13:00:00Z');
const fresh = (races = []) => { const dataDir = tempDir(); dirs.push(dataDir); return new Archive({ dataDir, getRaces: () => races }); };
const read = (a, id, f) => JSON.parse(fs.readFileSync(path.join(a.root, ...id.split('/'), f), 'utf8'));
const entries = (n) => ({ key: 'k', entries: Array.from({ length: n }, (_, i) => ({ k: 'lap', n: '1', lap: i + 1 })) });

const CALENDAR = [{ season: 2026, round: 7, name: 'Testville Grand Prix', locality: 'Testville', sessions: [
  { key: 'FirstPractice', name: 'Practice 1', start: iso(START - 50 * 3600000), minutes: 60 },
  { key: 'Qualifying', name: 'Qualifying', start: iso(START - 23 * 3600000), minutes: 60 },
  { key: 'Race', name: 'Race', start: iso(START), minutes: 120 }] }];

test('the start in UTC, with offsets on both sides of it', () => {
  assert.equal(startUtc({ StartDate: '2026-11-06T11:30:00', GmtOffset: '-03:00:00' }), Date.parse('2026-11-06T14:30:00Z'));
  assert.equal(startUtc({ StartDate: '2026-11-06T11:30:00', GmtOffset: '05:30:00' }), Date.parse('2026-11-06T06:00:00Z'));
  assert.equal(startUtc({ StartDate: '2026-11-06T11:30:00Z' }), Date.parse('2026-11-06T11:30:00Z'));
  assert.equal(startUtc({ StartDate: 'soon' }), null);
  assert.equal(startUtc(null), null);
});

test('a session is named by the calendar: round, and practice that the feed calls the race before', () => {
  const race = describe(sessionState({ start: START, number: 5 }), CALENDAR);
  assert.equal(race.dir, path.join('2026', 'R07 - Testville', 'R'));
  assert.deepEqual([race.year, race.round, race.code, race.start], [2026, 7, 'R', iso(START)]);
  const p1 = describe(sessionState({ start: START - 50 * 3600000, name: 'Race' }), CALENDAR);
  assert.deepEqual([p1.code, p1.name], ['P1', 'Practice 1']);
  const moved = describe(sessionState({ start: START + 5 * 3600000 }), CALENDAR);
  assert.deepEqual([moved.round, moved.code], [7, 'R'], 'moved by hours: still that weekend');
});

test('without a calendar the feed\'s own numbers do; names never make a path of their own', () => {
  assert.equal(describe(sessionState({ start: START, number: 5 }), []).dir, path.join('2026', 'R05 - Testville', 'R'));
  const evil = sessionState({ start: START });
  evil.SessionInfo.Meeting.Circuit.ShortName = '../../../etc';
  evil.SessionInfo.Name = '..';
  const { dir } = describe(evil, []);
  assert.equal(dir.split(path.sep).length, 3);
  assert.ok(!dir.split(path.sep).includes('..'));
  assert.equal(describe({}, []), null);
});

test('testing days are P1, P2… in a folder of their own', () => {
  const s = sessionState({ start: START, name: 'Practice 2' });
  s.SessionInfo.Meeting.Name = 'Pre-Season Testing';
  const d = describe(s, []);
  assert.equal(d.dir, path.join('2026', 'Testing - Testville', 'P2'));
  assert.equal(d.testing, true);
});

test('save, list and load give back the same session', async () => {
  const a = fresh(CALENDAR), st = sessionState({ start: START });
  await a.save(JSON.stringify(st), JSON.stringify(entries(3)));
  await a.save(sessionState({ start: START - 23 * 3600000, name: 'Qualifying' }), entries(1));
  const l = await a.list();
  assert.deepEqual(l.map((s) => s.id), ['2026/R07 - Testville/R', '2026/R07 - Testville/Q'], 'newest first');
  assert.equal(l[0].recorded, false);
  const d = await a.load(l[0].id);
  assert.deepEqual(d.state, st);
  assert.equal(d.history.entries.length, 3);
  assert.ok(Date.parse(d.info.savedAt) > 0);
  assert.equal(d.info.dir, undefined);
  assert.deepEqual(fs.readdirSync(path.join(a.root, '2026', 'R07 - Testville', 'R')).sort(), ['history.json', 'info.json', 'state.json'], 'no half-written files left');
});

test('a session is never replaced by less of itself', async () => {
  const a = fresh(), id = '2026/R05 - Testville/R';
  await a.save(sessionState({ start: START }), entries(5));
  await a.save(sessionState({ start: START, status: 'Started' }), entries(2));
  assert.equal(read(a, id, 'history.json').entries.length, 5);
  assert.equal(read(a, id, 'state.json').SessionStatus.Status, 'Inactive');
  await a.save({ SessionInfo: sessionInfo({ start: START }) }, entries(9)); // a reconnect that only got the name
  assert.ok(read(a, id, 'state.json').TimingData);
  const b = new Archive({ dataDir: path.dirname(a.root), getRaces: () => [] }); // the same after a restart
  await b.save(sessionState({ start: START, status: 'Started' }), entries(2));
  assert.equal(read(a, id, 'history.json').entries.length, 5);
  await b.save(sessionState({ start: START, status: 'Finished' }), entries(6));
  assert.equal(read(a, id, 'state.json').SessionStatus.Status, 'Finished');
});

test('two saves of one session at the same moment: neither fails, the later one stays', async () => {
    for (let i = 0; i < 10; i++) {
      const a = fresh(), st = JSON.stringify(sessionState({ start: START }));
      await Promise.all([a.save(st, JSON.stringify(entries(2000))), a.save(st, JSON.stringify(entries(2001)))]);
      assert.equal(read(a, '2026/R05 - Testville/R', 'history.json').entries.length, 2001);
    }
  });

test('two sessions that would share a folder get one each; the demo gets none', async () => {
  const a = fresh();
  const again = sessionState({ start: START + 60000 });
  assert.equal(await a.save(sessionState({ start: START }), entries(1)), path.join('2026', 'R05 - Testville', 'R'));
  assert.equal(await a.save(again, entries(1)), path.join('2026', 'R05 - Testville', 'R (2)'));
  assert.equal(await a.save(again, entries(2)), path.join('2026', 'R05 - Testville', 'R (2)'));
  const demo = sessionState({ start: START });
  demo.SessionInfo.Path = 'demo/';
  assert.equal(await a.save(demo, entries(1)), null);
  assert.equal(await a.save({}, entries(1)), null);
});

test('a saved session stays in its folder when the calendar changes its round number', async () => {
  const a = fresh([]);
  await a.save(sessionState({ start: START }), entries(1));
  const b = new Archive({ dataDir: path.dirname(a.root), getRaces: () => CALENDAR });
  assert.equal(await b.save(sessionState({ start: START }), entries(2)), path.join('2026', 'R05 - Testville', 'R'));
  assert.equal((await b.list()).length, 1);
});

test('session ids can\'t leave the sessions folder', async () => {
  const a = fresh();
  fs.mkdirSync(a.root, { recursive: true });
  fs.writeFileSync(path.join(a.root, '..', 'info.json'), '{"secret":1}');
  for (const id of ['', null, '..', '../..', '../../x', '2026/../..', '2026/../x', 'a/b', 'a/b/c/d', '/etc/passwd', 'a//b', './a/b', 'a/./b', 'a/b/..', 'a\\..\\b/c/d', 'a/b\0/c', 'a/b/c\n', '2026/R05 /R', '2026/.../R', { toString: () => '../../x' }]) {
    assert.throws(() => a.resolve(id), /bad session id/, JSON.stringify(id));
    await assert.rejects(a.load(id));
  }
  assert.ok(a.resolve('2026/R05 - São Paulo/R').abs.startsWith(a.root + path.sep));
});

test('folders from older versions and damaged ones: the good ones are listed', async () => {
  const a = fresh();
  const put = (id, files) => { const d = path.join(a.root, ...id.split('/')); fs.mkdirSync(d, { recursive: true }); for (const [f, b] of Object.entries(files)) fs.writeFileSync(path.join(d, f), typeof b === 'string' ? b : JSON.stringify(b)); };
  put('2025/R01 - Oldtown/R', { 'info.json': { name: 'Race' }, 'state.json': { SessionInfo: { Name: 'Race' } }, 'history.json': { entries: [] } });
  put('2025/R02 - Broken/R', { 'info.json': '{"name":' });
  put('2025/R03 - Empty/R', {});
  assert.deepEqual((await a.list()).map((s) => s.id), ['2025/R01 - Oldtown/R']);
  assert.equal((await a.load('2025/R01 - Oldtown/R')).state.SessionInfo.Name, 'Race');
});

// ---------- F1's archive ----------
const rowsFrom = (state) => Object.fromEntries(Object.entries(state).map(([t, d]) => [t, [[0, JSON.stringify(d)]]]));

test('lines of a .jsonStream, with and without a day in front', () => {
  assert.deepEqual(splitLine('00:12:03.456{"a":1}'), [723456, '{"a":1}']);
  assert.deepEqual(splitLine('0.01:00:00.5{"a":1}'), [3600500, '{"a":1}']);
  assert.equal(splitLine('{"a":1}'), null);
});

test('the clock of a stream survives one heartbeat that is far off', () => {
  const T = START - 900000, hb = (o, utc) => [o, JSON.stringify({ Utc: iso(utc) })];
  assert.equal(streamStart({ Heartbeat: [hb(0, T - 86400000), hb(15000, T + 15000), hb(30000, T + 30000)] }), T);
  assert.equal(streamStart({ ExtrapolatedClock: [hb(1000, T + 1000)] }), T);
  assert.equal(streamStart({ TimingData: [[0, '{}']] }), null);
});

test('convert: state, laps and recording come out as if it had been live; lines that can\'t be read are counted', async () => {
  const T = START - 15 * 60000, off = (ms) => START + ms - T; // the streams begin a quarter of an hour ahead
  const state = sessionState({ start: START });
  const rows = rowsFrom(state);
  rows.Heartbeat = [[0, JSON.stringify({ Utc: iso(T) })]];
  rows.SessionStatus.push([off(2000), '{"Status":"Started"}'], [off(400000), '{"Status":"Finalised"}']);
  rows.TimingData.push([off(82000), JSON.stringify(lapDone('1', 1, 80))], [off(90000), '{"Lines":{"1":'], [off(162000), JSON.stringify(lapDone('1', 2, 80))]);
  rows.SessionInfo.push([off(1000), JSON.stringify({ Name: 'Something else', Path: 'x/' })]);
  rows.WeatherData.push([off(600000), '{"AirTemp":"30.0"}']); // after the end
  const lines = [];
  const r = await convert(rows, { identity: state.SessionInfo, write: async (l) => lines.push(JSON.parse(l)) });
  assert.equal(r.bad, 1);
  assert.deepEqual(r.history.entries.filter((e) => e.k === 'lap').map((e) => [e.n, e.lap, e.t]), [['1', 1, START + 82000], ['1', 2, START + 162000]]);
  assert.equal(r.state.SessionInfo.Name, 'Race');
  assert.equal(lines[0].kind, 'snap');
  assert.ok(lines[0].t >= START - 3 * 60000, 'the quarter of an hour before is not recorded');
  assert.equal(lines.at(-1).data.AirTemp, '30.0', 'the first line after the end closes it');
  await assert.rejects(convert({ TimingData: rows.TimingData }, { identity: state.SessionInfo, write: async () => {} }), /no clock/);
});

test('importing from the stand-in for F1\'s archive: saved, playable, and not touched by a live save', { timeout: 60000 }, async () => {
  const YEAR = 2025, NAME = 'Melbourne';
  const fake = await startFake('archive', { FAKE_YEAR: String(YEAR), FAKE_GENERATING: 'Las_Vegas' });
  stops.push(fake.close);
  const a = fresh();
  let token = null;
  const saved = [];
  const im = new Importer({ archive: a, client: new ArchiveClient({ base: fake.url, getToken: () => token }), racesOf: async () => [], onSaved: (id) => saved.push(id) });
  await assert.rejects(im.view(YEAR), { code: 'TOKEN' });
  token = 'good.token.sig';
  const list = await im.view(YEAR);
  assert.deepEqual(list.map((s) => [s.code, s.testing, s.has]), [['P1', true, 'none'], ['Q', false, 'none'], ['R', false, 'none'], ['R', false, 'none']]);
  const quali = list.find((s) => s.code === 'Q');
  const notReady = list.find((s) => s.place === 'Las Vegas');
  assert.equal(await im.add(YEAR, [notReady.path, quali.path, '../../etc/passwd', 'not/in/the/index/']), 2);
  await until(() => !im.running, { ms: 45000, what: 'the imports' });
  const [no, yes] = im.status().finished;
  assert.match(no.error, /still putting/);
  assert.equal(yes.ok, true, yes.error);
  assert.deepEqual(saved, [yes.id]);
  assert.equal((await a.list()).length, 1, 'nothing is left of the one that failed');
  const d = await a.load(yes.id);
  assert.equal(d.info.imported, true);
  assert.equal(d.info.positions, true);
  assert.equal(d.state.SessionInfo.Type, 'Qualifying');
  assert.ok(d.history.entries.filter((e) => e.k === 'lap').length > 20);
  const w = JSON.parse(await new Player({ archive: a }).window(yes.id, 0, 600000, false, true));
  assert.ok(w.items.some((i) => i.topic === 'CarData' && Array.isArray(Object.values(i.data.Entries[0].Cars)[0])));
  assert.equal(w.start, Date.parse(quali.start) - 3 * 60000);
  assert.equal(await a.save({ ...d.state, SessionStatus: { Status: 'Started' } }, entries(9000)), null);
  assert.equal((await im.view(YEAR)).find((s) => s.path === quali.path).has, 'imported');
  assert.ok(!fake.log.includes('etc/passwd'));
});
