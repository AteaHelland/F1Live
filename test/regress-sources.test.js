// Standings and results (Jolpica), the summaries made from them, the calendar feed and small parsers.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Jolpica } from '../lib/jolpica.js';
import { summarize } from '../lib/summary.js';
import { teammates } from '../lib/teammates.js';
import { buildIcs } from '../lib/ics.js';
import { inLiveWindow, nextWeekend, normalizeRaces, raceDay } from '../lib/schedule.js';
import { parseSeasonStart } from '../lib/f1calendar.js';
import { extractToken } from '../lib/token.js';
import { decodeZ, normalize } from '../lib/livetiming.js';
import { titleFight } from '../public/title.js';
import { deletedLaps, parseDeleted } from '../public/tracklimits.js';
import { applyItem } from '../public/merge.js';
import zlib from 'node:zlib';
import { removeDir, tempDir } from './helpers/run.js';
import { sessionState } from './helpers/fixtures.js';

const cleanup = [];
after(async () => { for (const f of cleanup) await f(); });

// ---------- Jolpica ----------
// An API that answers what the test says and counts what it was asked.
async function api(answer) {
  const asked = [];
  const s = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname.replace(/^\/f1\//, '').replace(/\/$/, '');
    asked.push(p);
    const a = answer(p, asked.length);
    if (typeof a === 'number') { res.writeHead(a, { 'Retry-After': '1' }); return res.end('no'); }
    res.end(JSON.stringify({ MRData: a }));
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const dataDir = tempDir();
  cleanup.push(() => removeDir(dataDir), () => new Promise((r) => { s.close(r); s.closeAllConnections(); }));
  const base = `http://127.0.0.1:${s.address().port}/f1`;
  return { asked, dataDir, make: (log) => new Jolpica({ dataDir, base, log }) };
}
const row = (code, position, extra = {}) => ({ number: '1', position, positionText: position, Driver: { code, givenName: 'Test', familyName: code }, Constructor: { name: 'Test Team' }, ...extra });
const RESULT = { RaceTable: { Races: [{ raceName: 'Test Grand Prix', date: '2025-03-16', Results: [
  row('ALF', '1', { grid: '3', laps: '57', status: 'Finished', points: '25', Time: { time: '1:32:00.123' }, FastestLap: { rank: '1', Time: { time: '1:18.765' } } }),
  row('BRA', '2', { grid: '0', laps: '20', status: 'Retired', points: '0', positionText: 'R' })] }] } };

test('Jolpica: numbers are numbers, and people asking together share one request', async () => {
  const { make, asked } = await api(() => RESULT);
  const j = make();
  const [a, b] = await Promise.all([j.results(2025, 1, 'race'), j.results(2025, 1, 'race')]);
  assert.equal(asked.length, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(a.rows.map((r) => [r.code, r.pos, r.posText, r.grid, r.points, r.fastest]), [['ALF', 1, '1', 3, 25, true], ['BRA', 2, 'R', 0, 0, false]]);
});

test('Jolpica: answers that can\'t be kept are said once, and given all the same', async () => {
  const { make, dataDir } = await api(() => RESULT), lines = [];
  fs.writeFileSync(path.join(dataDir, 'jolpica'), ''); // a file where the folder should be
  const j = make((l) => lines.push(l));
  for (const round of [1, 2, 3]) assert.equal((await j.results(2025, round, 'race')).rows.length, 2);
  assert.equal(lines.filter((l) => /can't be kept/.test(l)).length, 1, lines.join('\n'));
  // Nobody there: which address was tried is for the log only.
  await assert.rejects(new Jolpica({ dataDir, base: 'http://127.0.0.1:1/secret-path' }).results(2025, 1, 'race'), (e) => /Jolpica: can't be reached/.test(e.message));
});

test('Jolpica: kept on disk over a restart, and still there when the API is not', async () => {
  let up = true;
  const { make, asked, dataDir } = await api(() => (up ? RESULT : 503));
  await make().results(2025, 1, 'race');
  assert.equal((await make().results(2025, 1, 'race')).rows.length, 2);
  assert.equal(asked.length, 1, 'the second one came from disk');
  up = false;
  const file = path.join(dataDir, 'jolpica', '2025_1_results.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), at: 1 })); // long out of date
  const j = make();
  assert.equal((await j.results(2025, 1, 'race')).rows.length, 2);
  await j.results(2025, 1, 'race');
  assert.equal(asked.length, 2, 'after a failure it is left alone for a while');
});

test('Jolpica: nothing kept and the API down is an error that says so; a damaged cache file is fetched again', async () => {
  let up = false;
  const { make, dataDir } = await api(() => (up ? RESULT : 500));
  await assert.rejects(make().results(2025, 1, 'race'), /Jolpica: HTTP 500/);
  up = true;
  fs.mkdirSync(path.join(dataDir, 'jolpica'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'jolpica', '2025_1_results.json'), '{"at":17');
  assert.equal((await make().results(2025, 1, 'race')).rows.length, 2);
});

test('Jolpica: "too many requests" is waited out and tried once more', async () => {
  const { make, asked } = await api((_, n) => (n === 1 ? 429 : RESULT));
  const t = Date.now();
  assert.equal((await make().results(2025, 1, 'race')).rows.length, 2);
  assert.equal(asked.length, 2);
  assert.ok(Date.now() - t >= 1900, 'it waited');
});

test('Jolpica: results that are not out yet are an empty list; last season\'s standings fill in before round 1', async () => {
  const { make } = await api((p) => (p.startsWith('current/') ? { StandingsTable: { StandingsLists: [] } }
    : /driverstandings$/.test(p) ? { StandingsTable: { StandingsLists: [{ season: '2025', round: '24', DriverStandings: [{ position: '1', points: '400.5', wins: '9', Driver: { code: 'ALF' }, Constructors: [{ name: 'Old' }, { name: 'New' }] }] }] } }
      : { RaceTable: { Races: [] } }));
  const j = make();
  assert.deepEqual((await j.results(2025, 9, 'sprint')).rows, []);
  const s = await j.standings();
  assert.deepEqual([s.season, s.round, s.drivers[0].points, s.drivers[0].team], [2025, 24, 400.5, 'New']);
});

test('a kind of result that does not exist is refused before asking Jolpica', async () => {
  const { make, asked } = await api(() => RESULT);
  await assert.rejects(make().results(2025, 1, 'fastest'), /bad kind/);
  assert.equal(asked.length, 0);
});

test('…also when it is the name of something every object has', async () => {
    const { make, asked } = await api(() => 404);
    await assert.rejects(make().results(2025, 1, 'constructor'), /bad kind/);
    assert.equal(asked.length, 0);
  });

// ---------- made from results ----------
test('teammates: who was ahead, both classified only, and the gap in the last part both ran in', () => {
  const q = (code, pos, q1, q2 = '', q3 = '') => ({ code, name: code, team: 'T', pos, q1, q2, q3 });
  const r = (code, pos, posText = String(pos)) => ({ code, name: code, team: 'T', pos, posText });
  const [p] = teammates([
    // Q2 is the last part both ran in: BRA - ALF = 0.300
    { qualifying: [q('BRA', 11, '1:20.900', '1:20.400'), q('ALF', 5, '1:20.800', '1:20.100', '1:19.900')], race: [r('ALF', 2), r('BRA', 3)] },
    // only Q1: 0.100; BRA retired, so the race counts for nobody
    { qualifying: [q('ALF', 16, '1:21.000'), q('BRA', 17, '1:21.100')], race: [r('ALF', 9), r('BRA', 19, 'R')] },
    // BRA ahead by 0.050 in Q3
    { qualifying: [q('ALF', 2, '1:20.0', '1:19.5', '1:19.150'), q('BRA', 1, '1:20.0', '1:19.5', '1:19.100')], race: [r('ALF', 4), r('BRA', 1)] },
  ]);
  assert.deepEqual([p.a.code, p.b.code, p.rounds], ['ALF', 'BRA', 3]);
  assert.deepEqual([p.quali, p.race, p.dnf], [{ a: 2, b: 1 }, { a: 1, b: 1 }, { a: 0, b: 1 }]);
  assert.equal(p.gap, 0.1, 'the median of 0.3, 0.1 and -0.05');
});

test('teammates: a team that ran three drivers in a round is left out of that round', () => {
  const r = (code, pos) => ({ code, team: 'T', pos, posText: String(pos) });
  assert.deepEqual(teammates([{ qualifying: [], race: [r('A', 1), r('B', 2), r('C', 3)] }]), []);
});

test('summary of a race: podium, fastest lap, most places gained, stops and interruptions', () => {
  let s = sessionState({ start: Date.UTC(2026, 4, 3, 13), status: 'Finalised' });
  const L = (n, o) => { s = applyItem(s, { kind: 'u', topic: 'TimingData', data: { Lines: { [n]: o } } }); };
  // Finish: 16, 1, 4, 81, 63; 44 out. Grid: 1, 4, 16, 44, 63, 81.
  ['16', '1', '4', '81', '63', '44'].forEach((n, i) => L(n, { Position: String(i + 1), BestLapTime: { Value: `1:2${i}.000` } }));
  L('44', { Retired: true });
  L('63', { BestLapTime: { Value: '1:19.500' } });
  s.LapCount.CurrentLap = 50;
  s.PitStopSeries = { PitTimes: { 1: [{ PitStop: { PitStopTime: '2.4' } }], 4: { 0: { PitStop: { PitStopTime: '3.1' } }, 1: { PitStop: { PitStopTime: '2.2' } } } } };
  const ts = ['1', '4', '1', '6', '7', '1', '5', '4', '4', '1'].map((status) => ({ k: 'ts', status }));
  const r = summarize(s, { entries: ts });
  assert.deepEqual(r.top.map((x) => x.tla), ['CHA', 'ALF', 'BRA']);
  assert.deepEqual([r.fastest.tla, r.fastest.time], ['ECH', '1:19.500']);
  assert.deepEqual([r.gainer.tla, r.gainer.places], ['CHA', 2], 'FOX gained 2 as well; the first one there wins');
  assert.deepEqual([r.stop.tla, r.stop.time, r.retired, r.laps], ['BRA', '2.2', 1, 50]);
  assert.deepEqual([r.sc, r.vsc, r.red], [2, 1, 1]);
});

test('summary of practice goes by best lap; an empty session has none', () => {
  let s = sessionState({ start: 0, name: 'Practice 1' });
  s = applyItem(s, { kind: 'u', topic: 'TimingData', data: { Lines: { 63: { BestLapTime: { Value: '1:19.0' } }, 4: { BestLapTime: { Value: '1:20.0' } } } } });
  const r = summarize(s, null);
  assert.deepEqual(r.top.slice(0, 2).map((x) => [x.tla, x.time]), [['ECH', '1:19.0'], ['BRA', '1:20.0']]);
  assert.equal(r.sc, undefined);
  assert.equal(summarize({ SessionInfo: { Name: 'Race' } }, null), null);
});

test('title fight: what the leader needs at the next race, by hand', () => {
  const rem = [{ round: 23, name: 'A', kind: 'race' }, { round: 24, name: 'B', kind: 'race' }];
  // 30 ahead with 50 to win. After the next race 25 are left, so the lead must be 26 then: the rival may
  // score up to 4 more than the leader. Leader first (25): any result. Second (18): up to 22, so 18, but
  // the leader holds second: third. Third (15): up to 19, second. No points: up to 4, which is eighth.
  const f = titleFight([{ label: 'A', pts: 330 }, { label: 'B', pts: 300 }, { label: 'C', pts: 279 }], rem);
  assert.deepEqual([f.decided, f.left, f.after, f.canClinch], [false, 50, 25, true]);
  assert.deepEqual(f.vs.map((v) => [v.rival.label, v.lead, v.need]), [['B', 30, -4]], 'C is 51 behind and out of it');
  assert.deepEqual([1, 2, 3, 11].map((p) => f.table[p - 1].cells[0]), [0, 3, 2, 8]);
});

test('title fight: settled when nobody can catch up; drawing level still counts as in it', () => {
  const rem = [{ round: 24, name: 'B', kind: 'race' }];
  assert.equal(titleFight([{ pts: 300 }, { pts: 274 }], rem).decided, true);
  assert.equal(titleFight([{ pts: 300 }, { pts: 275 }], rem).decided, false);
  assert.equal(titleFight([{ pts: 300 }, { pts: 258 }], [{ round: 24, kind: 'race' }], 'team').decided, false, 'a team can score 43');
  assert.equal(titleFight([{ pts: 300 }], rem), null);
});

// "As it stands" in the last race of the season, or once it is over: nothing is left to run.
test('title fight: level on points with nothing left to run is said to be level, with no next race', () => {
  const f = titleFight([{ pts: 300 }, { pts: 300 }, { pts: 100 }], []);
  assert.equal(f.decided, false);
  assert.equal(f.level, true); // the page checks this before it names a next race
  assert.equal(f.vs.length, 1);
});

// ---------- calendar ----------
const RACES = normalizeRaces([{ season: '2026', round: '5', raceName: 'Test, "Grand"; Prix', date: '2026-05-03', time: '13:00:00Z',
  Circuit: { circuitName: 'Autódromo de Testville with a name so long that the line has to be folded', Location: { locality: 'Testville', country: 'Testland' } },
  FirstPractice: { date: '2026-05-01', time: '11:30:00Z' }, Qualifying: { date: '2026-05-02', time: '14:00:00Z' } }]);

test('calendar feed: valid lines, escaped text, stable ids', () => {
  const ics = buildIcs(RACES, { alarm: 15, url: 'https://f1.test/' });
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
  assert.ok(!/[^\r]\n/.test(ics), 'CRLF everywhere');
  for (const l of ics.split('\r\n')) assert.ok(Buffer.byteLength(l) <= 75, l);
  const lines = ics.replace(/\r\n /g, '').split('\r\n');
  assert.ok(lines.includes('SUMMARY:F1 Race · Test\\, "Grand"\\; Prix'));
  assert.ok(lines.includes('UID:f1live-2026-5-Race@f1live'));
  assert.ok(lines.includes('DTSTART:20260503T130000Z') && lines.includes('DTEND:20260503T150000Z'));
  assert.equal(lines.filter((l) => l === 'TRIGGER:-PT15M').length, 3);
});

test('calendar feed: main sessions only leaves practice and testing out', () => {
  const testing = { season: 2026, startDate: '2026-02-11', endDate: '2026-02-13', place: 'Testville' };
  const uids = (o) => buildIcs(RACES, { testing, ...o }).match(/UID:\S+/g);
  assert.equal(uids({}).length, 4);
  assert.deepEqual(uids({ main: true }), ['UID:f1live-2026-5-Qualifying@f1live', 'UID:f1live-2026-5-Race@f1live']);
  assert.match(buildIcs(RACES, { testing }), /DTSTART;VALUE=DATE:20260211\r\nDTEND;VALUE=DATE:20260214/, 'the end day is exclusive');
});

test('the live window: 45 minutes before to 90 after, and race day from eight hours ahead', () => {
  const T = Date.parse('2026-05-03T13:00:00Z'), M = 60000;
  assert.deepEqual([-46, -44, 120 + 89, 120 + 91].map((m) => inLiveWindow(RACES, T + m * M)), [false, true, true, false]);
  assert.deepEqual([-481, -479, 1].map((m) => raceDay(RACES, T + m * M)), [false, true, false]);
  assert.equal(nextWeekend(RACES, T)?.round, 5);
  assert.equal(nextWeekend(RACES, T + 86400000), null);
});

test('F1\'s calendar page: testing and round 1', () => {
  const html = '<script>ROUND 1 01 - 02 Jan</script><a href="/en/racing/2027/pre-season-testing">NEXT <b>Flag of Testland Testland</b> FORMULA 1 X PRE-SEASON TESTING 2027</a>24 - 26 Feb<a>ROUND 1 Flag of Otherland Otherland FORMULA 1 Y GRAND PRIX 2027</a> 12 - 14 Mar <a>ROUND 2 Z</a> 30 Apr - 02 May';
  const r = parseSeasonStart(html, 2027, Date.UTC(2027, 0, 1));
  assert.deepEqual([r.testing.startDate, r.testing.endDate], ['2027-02-24', '2027-02-26']);
  assert.deepEqual([r.first.place, r.first.startDate], ['Otherland', '2027-03-12']);
  assert.deepEqual(parseSeasonStart('<html>nothing here</html>', 2027), { testing: null, first: null });
});

// ---------- small parsers ----------
test('the token: as it is, in the cookie, or nothing', () => {
  const t = 'aaa.bbb-_1.ccc', json = JSON.stringify({ data: { subscriptionToken: t } });
  for (const i of [t, ` ${t}\n`, json, encodeURIComponent(json), JSON.stringify({ subscriptionToken: t })]) assert.equal(extractToken(i), t);
  for (const i of ['', null, 'hello', 'a.b', 'a.b.c.d', '{"data":{}}', '{broken', '{"subscriptionToken":{"a":1}}', 'a.b.c\r\nX: y']) assert.equal(extractToken(i), null, String(i));
});

test('compressed topics: telemetry slimmed to five channels in order, the last position, nothing oversized or too deep', () => {
  const z = (o) => zlib.deflateRawSync(JSON.stringify(o)).toString('base64');
  const [topic, d] = normalize('CarData.z', z({ Entries: [{ Utc: 'x', Cars: { 1: { Channels: { 0: 11000, 2: 301, 3: 8, 4: 100, 5: 0, 45: 12 } } } }] }));
  assert.equal(topic, 'CarData');
  assert.deepEqual(d.Entries[0].Cars[1], [11000, 301, 8, 100, 0]);
  assert.deepEqual(normalize('Position.z', z({ Position: [{ n: 1 }, { n: 2 }] })), ['Position', { n: 2 }]);
  assert.throws(() => decodeZ(zlib.deflateRawSync(Buffer.alloc(21 * 1024 * 1024)).toString('base64')));
  let deep = {};
  for (let i = 0; i < 60; i++) deep = { deep };
  assert.equal(normalize('TimingData', deep), null);
  assert.equal(normalize('Something.z', 'x'), null);
  assert.equal(normalize('__proto__', {}), null);
});

test('deleted laps, as race control words them', () => {
  const at = (Message, i) => ({ Utc: `2026-05-03T13:0${i}:00`, Message });
  const { laps, flagged } = deletedLaps([
    'CAR 4 (BRA) TIME 1:21.563 DELETED - TRACK LIMITS AT TURN 10 LAP 13 13:51:46',
    'CAR 4 (BRA) TIME 1:21.563 DELETED - TRACK LIMITS AT TURN 12 LAP 13 13:51:46',
    'CAR 44 (DEL) LAP  DELETED - TRACK LIMITS AT TURN 3 LAP 7 13:31:44 (PIT)',
    'CAR 81 (FOX) TIME 1:22.173 DELETED - TRACK LIMITS AT TURN 1 LAP 9 13:41:44',
    'CAR 81 (FOX) TIME 1:22.173 WILL BE REINSTATED',
    'BLACK AND WHITE FLAG FOR CAR 4 (BRA) - TRACK LIMITS',
    'FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 1 (ALF) - TRACK LIMITS',
  ].map(at));
  assert.deepEqual(laps.map((l) => [l.car, l.time, l.lap, l.turns]), [['4', '1:21.563', 13, ['10', '12']], ['44', '', 7, ['3']]]);
  assert.deepEqual([...flagged], [['4', ['TRACK LIMITS']]]);
  assert.equal(parseDeleted(null), null);
});
