// Past sessions, trends and seasons, as promised in docs/beta/CONTRACTS.md §5, with values by hand.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startServer } from './helpers/run.js';
import { missing } from './helpers/checks.js';
import { Archive } from '../lib/archive.js';
import { DRIVERS, lapTime, sessionState } from './helpers/fixtures.js';

// A Jolpica with one season of two rounds.
const jolpica = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname.replace(/^\/f1\//, '').replace(/\/$/, '');
  const who = (code) => ({ code, driverId: code.toLowerCase(), givenName: 'Test', familyName: code });
  const row = (code, position, o) => ({ number: '1', position: String(position), positionText: String(position), Driver: who(code), Constructor: { name: code === 'CHA' ? 'Test Blue' : 'Test Red', constructorId: 'x' }, status: 'Finished', laps: '50', ...o });
  const races = [1, 2].map((n) => ({ season: '2023', round: String(n), raceName: `Test GP ${n}`, date: `2023-04-0${n}`, time: '13:00:00Z', Circuit: { circuitName: 'x', Location: {} } }));
  const Results = [
    [row('ALF', 1, { grid: '1', points: '25' }), row('BRA', 2, { grid: '3', points: '18' }), row('CHA', 3, { grid: '2', points: '15' })],
    [row('BRA', 1, { grid: '2', points: '26' }), row('CHA', 2, { grid: '1', points: '18' }), row('ALF', 3, { grid: '3', points: '0', positionText: 'R', status: 'Engine' })]];
  const quali = (code, pos, q3) => row(code, pos, { Q1: '1:22.000', Q2: '1:21.000', Q3: q3 });
  // Pole 80 s; the gaps in percent: ALF 0 and 1.5, BRA 1 and 0.5, CHA 0.5 and 0.
  const QualifyingResults = [[quali('ALF', 1, '1:20.000'), quali('CHA', 2, '1:20.400'), quali('BRA', 3, '1:20.800')], [quali('CHA', 1, '1:20.000'), quali('BRA', 2, '1:20.400'), quali('ALF', 3, '1:21.200')]];
  let m, body;
  if (p === '2023/races') body = { RaceTable: { Races: races } };
  else if ((m = /^2023\/([12])\/(results|qualifying)$/.exec(p))) body = { RaceTable: { Races: [{ ...races[m[1] - 1], [m[2] === 'results' ? 'Results' : 'QualifyingResults']: (m[2] === 'results' ? Results : QualifyingResults)[m[1] - 1] }] } };
  else if (/^\d{4}\/(races|\d+\/(sprint|results|qualifying))$/.test(p)) body = { RaceTable: { Races: [] } };
  if (!body) { res.writeHead(404); return res.end('{}'); }
  res.end(JSON.stringify({ MRData: { total: '20', limit: '100', offset: '0', ...body } }));
});
await new Promise((r) => jolpica.listen(0, '127.0.0.1', r));
const s = await startServer({ env: { JOLPICA_URL: `http://127.0.0.1:${jolpica.address().port}/f1` } });
after(async () => { await s.close(); await new Promise((r) => { jolpica.close(r); jolpica.closeAllConnections(); }); });
const skip = await missing(s, '/api/history/search');

// ---------- saved sessions ----------
const QUALI = { // best time in each part
  1: ['1:21.000', '1:20.500', '1:20.000'], 4: ['1:21.100', '1:20.600', '1:20.400'], 16: ['1:21.200', '1:20.800'], 44: ['1:21.300', '1:21.200'], 63: ['1:21.500'], 81: ['1:21.600'] };
function quali(start, o = {}, add = 0) {
  const st = sessionState({ start, name: 'Qualifying', status: 'Finalised', ...o });
  Object.entries(QUALI).forEach(([n, parts], i) => {
    const p = parts.map((v) => { const [m, x] = v.split(':'); return lapTime(m * 60 + Number(x) + add); });
    Object.assign(st.TimingData.Lines[n], { Position: String(i + 1), KnockedOut: parts.length < 3, BestLapTimes: [0, 1, 2].map((k) => ({ Value: p[k] || '' })), BestLapTime: { Value: p.at(-1) }, NumberOfLaps: 12 });
  });
  return { state: st, history: { key: 'q', entries: [] } };
}
const PACE = { 1: 82, 4: 83, 16: 84, 44: 84, 63: 85, 81: 86 };
function race(start, o = {}) {
  const LAPS = 20, st = sessionState({ start, name: 'Race', status: 'Finalised', totalLaps: LAPS, ...o }), entries = [];
  Object.entries(PACE).forEach(([n, secs], i) => {
    let t = start;
    for (let lap = 1; lap <= LAPS; lap++) {
      // Everyone stops at the end of lap 10; the first lap, in and out laps are slow. Laps 5 and 6 are behind the safety car.
      const slow = lap === 1 ? 7 : lap === 10 ? 3 : lap === 11 ? 20 : lap === 5 || lap === 6 ? 30 : 0;
      t += (secs + slow) * 1000;
      entries.push({ t, s: 'r', k: 'lap', n, lap, gap: i ? i * lap : 0, pos: i + 1, time: lapTime(secs + slow) });
      if (lap === 10) entries.push({ t: t + 1000, s: 'r', k: 'pit', n, lap, dur: 22 + i });
    }
    Object.assign(st.TimingData.Lines[n], { Position: String(i + 1), NumberOfLaps: LAPS, NumberOfPitStops: 1, BestLapTime: { Value: lapTime(secs) } });
    st.TimingAppData.Lines[n].Stints = [{ Compound: 'MEDIUM', New: 'true', TotalLaps: 10, StartLaps: 0 }, { Compound: 'HARD', New: 'true', TotalLaps: 10, StartLaps: 0 }];
  });
  st.TimingAppData.Lines[81].GridPos = '1';
  st.LapCount.CurrentLap = LAPS;
  st.PitStopSeries = { PitTimes: Object.fromEntries(DRIVERS.map(([n], i) => [n, [{ Timestamp: 'x', PitStop: { RacingNumber: n, PitStopTime: (2.2 + i / 10).toFixed(1), PitLaneTime: String(22 + i), Lap: '10' } }]])) };
  entries.push({ t: start + 4.1 * 82000, s: 'r', k: 'ts', status: '4', lap: 4 }, { t: start + 6.2 * 82000 + 60000, s: 'r', k: 'ts', status: '1', lap: 6 });
  entries.sort((a, b) => a.t - b.t);
  return { state: st, history: { key: 'r', entries } };
}
const at = (d) => Date.parse(d), ids = {};
const archive = new Archive({ dataDir: s.dataDir, getRaces: () => [] });
const save = async (name, { state, history }) => { ids[name] = (await archive.save(state, history)).split(path.sep).join('/'); };
if (!skip) {
  await save('q24', quali(at('2024-05-04T13:00:00Z'), {}, 1)); // a second slower
  await save('q25', quali(at('2025-05-03T13:00:00Z')));
  await save('r25', race(at('2025-05-04T13:00:00Z')));
  await save('q25b', quali(at('2025-05-10T13:00:00Z'), { circuit: 'Otherville', number: 6 }, 5));
  await save('p25', { state: sessionState({ start: at('2025-05-02T13:00:00Z'), name: 'Practice 1', status: 'Finalised' }), history: { entries: [] } });
}
const get = (p, q = {}) => s.api(`/api/history/${p}?${new URLSearchParams(q)}`, { ms: 30000 });

test('search: every filter, facets for all of it, newest first, in pages', { skip }, async () => {
  const all = (await get('search')).body;
  assert.equal(all.total, 5);
  assert.deepEqual(all.sessions.map((x) => x.id), [ids.q25b, ids.r25, ids.q25, ids.p25, ids.q24]);
  const r = all.sessions[1];
  assert.deepEqual([r.year, r.round, r.circuit, r.code, r.name, r.recorded], [2025, 5, 'Testville', 'R', 'Race', false]);
  assert.ok(Array.isArray(r.missing) && typeof r.complete === 'boolean' && Date.parse(r.start));
  assert.deepEqual([...all.facets.seasons].map((x) => Number(x.id ?? x.value ?? x)).sort(), [2024, 2025]);
  assert.ok(all.facets.drivers.some((d) => d.tla === 'ALF' && d.name === 'Test ALFA') && all.facets.drivers.length === 6);
  for (const k of ['events', 'teams', 'codes']) assert.ok(Array.isArray(all.facets[k]) && all.facets[k].length, k);
  const n = async (q) => (await get('search', q)).body.sessions.map((x) => Object.keys(ids).find((k) => ids[k] === x.id)).sort().join();
  assert.equal(await n({ season: 2024 }), 'q24');
  assert.equal(await n({ code: 'Q', season: 2025 }), 'q25,q25b');
  assert.equal(await n({ driver: 'BRA', code: 'R' }), 'r25');
  assert.equal(await n({ driver: 'XXX' }), '');
  assert.equal(await n({ q: 'otherville' }), 'q25b');
  assert.equal(await n({ team: 'Test Team Blue' }), 'p25,q24,q25,q25b,r25');
  const page = (await get('search', { limit: 2, offset: 2 })).body;
  assert.deepEqual([page.total, page.sessions.map((x) => x.id)], [5, [ids.q25, ids.p25]]);
  assert.deepEqual((await get('search', { offset: 99 })).body.sessions, []);
  assert.deepEqual((await get('search', { q: '.*(' })).body.sessions, [], 'text, not a pattern');
});

test('a session\'s digest: results, stints, stops and interruptions', { skip }, async () => {
  const d = (await get('session', { id: ids.r25 })).body;
  for (const k of ['version', 'id', 'savedAt', 'session', 'complete', 'missing', 'results', 'stints', 'stops', 'neutralised', 'best', 'pace']) assert.ok(k in d, k);
  assert.equal(d.id, ids.r25);
  assert.deepEqual(d.results.map((r) => String(r.num ?? r.n)), ['1', '4', '16', '44', '63', '81']);
  assert.deepEqual(d.neutralised, { sc: 1, vsc: 0, red: 0 });
  assert.equal(d.stops.length, 6);
  assert.equal(d.complete, true, JSON.stringify(d.missing));
  const q = (await get('session', { id: ids.q25 })).body;
  assert.deepEqual(q.results.map((r) => r.tla), ['ALF', 'BRA', 'CHA', 'DEL', 'ECH', 'FOX']);
});

test('the digest is kept, and made again when the session was saved again', { skip }, async () => {
  const one = (await get('session', { id: ids.q24 })).body;
  assert.deepEqual((await get('session', { id: ids.q24 })).body, one);
  assert.ok(fs.readdirSync(path.join(s.dataDir, 'analytics'), { recursive: true }).length > 0);
  const { state, history } = quali(at('2024-05-04T13:00:00Z'), {}, 1);
  Object.assign(state.TimingData.Lines[1], { Position: '2' });
  Object.assign(state.TimingData.Lines[4], { Position: '1' });
  await archive.save(state, history);
  const two = (await get('session', { id: ids.q24 })).body;
  assert.deepEqual(two.results.slice(0, 2).map((r) => r.tla), ['BRA', 'ALF']);
  assert.notEqual(two.savedAt, one.savedAt);
});

test('a damaged kept digest is made again', { skip }, async () => {
  const before = (await get('session', { id: ids.p25 })).body;
  const dir = path.join(s.dataDir, 'analytics');
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) if (f.isFile()) fs.writeFileSync(path.join(f.parentPath, f.name), '{"cut');
  const again = await startServer({ dataDir: s.dataDir });
  const r = await again.api(`/api/history/session?id=${encodeURIComponent(ids.p25)}`);
  assert.equal(r.status, 200, r.text.slice(0, 200));
  assert.deepEqual(r.body.results, before.results);
  await again.close();
});

// By hand, for Testville 2025: the session's fastest lap is 80.000. Last part each driver ran in:
// ALF Q3 80.0 → 0; BRA Q3 80.4 → 0.5; CHA Q2 80.8 → 1.0; DEL Q2 81.2 → 1.5; FOX Q1 81.6 → 2.0 percent.
test('quali trend: percent off the fastest lap, from the last part each driver ran in', { skip }, async () => {
  const { body: t } = await get('trends', { metric: 'quali', season: 2025, code: 'Q' });
  assert.deepEqual([t.metric, t.lowerIsBetter], ['quali', true]);
  const v = (tla, id = ids.q25) => t.series.find((x) => x.key === tla || x.label === tla)?.points.find((p) => p.id === id)?.value;
  for (const [tla, want] of [['ALF', 0], ['BRA', 0.5], ['CHA', 1], ['DEL', 1.5], ['FOX', 2]]) assert.ok(Math.abs(v(tla) - want) < 0.002, `${tla}: ${v(tla)}, by hand ${want}`);
  const bra = t.series.find((x) => x.key === 'BRA' || x.label === 'BRA');
  assert.deepEqual(bra.points.map((p) => [p.x, p.round]), [['R05', 5], ['R06', 6]]);
  // Round 6 is 5 s slower for all: 85.4 against 85.0 is 0.4706 percent. Mean of the two: 0.4853.
  const sum = t.summary.find((x) => x.key === bra.key);
  assert.ok(Math.abs(v('BRA', ids.q25b) - 0.4706) < 0.002);
  assert.deepEqual([sum.n, sum.trendP], [2, null]);
  assert.ok(Math.abs(sum.mean - 0.4853) < 0.002 && Math.abs(sum.median - 0.4853) < 0.002 && sum.trendPerRound === null, JSON.stringify(sum));
  assert.deepEqual([t.source.sessions, t.source.rounds], [2, 2]);
  const two = (await get('trends', { metric: 'quali', season: 2025, code: 'Q', drivers: 'ALF,FOX' })).body;
  assert.equal(two.series.length, 2);
});

// Clean laps: not lap 1, nor 5 and 6 (safety car), nor 10 and 11 (in and out). What is left is each
// driver's plain pace, and the field's median is 84: (82 / 84 − 1) = −2.381 percent and so on.
test('race trend: median clean lap against the field\'s', { skip }, async () => {
  const { body: t } = await get('trends', { metric: 'race', season: 2025, code: 'R' });
  const v = (tla) => t.series.find((x) => x.key === tla || x.label === tla)?.points[0].value;
  for (const [tla, want] of [['ALF', -2.381], ['BRA', -1.19], ['CHA', 0], ['ECH', 1.19], ['FOX', 2.381]]) assert.ok(Math.abs(v(tla) - want) < 0.02, `${tla}: ${v(tla)}, by hand ${want}`);
});

test('pit and tyre trends answer in the same shape', { skip }, async () => {
  for (const metric of ['pits', 'tyres']) {
    const { status, body: t } = await get('trends', { metric, season: 2025 });
    assert.equal(status, 200, metric);
    for (const k of ['metric', 'unit', 'lowerIsBetter', 'series', 'summary', 'source', 'notes']) assert.ok(k in t, `${metric}: ${k}`);
    for (const x of t.series) for (const p of x.points) assert.ok(p.value === null || Number.isFinite(p.value));
  }
});

// ALF: a win and an engine failure; BRA second and first; CHA third and second.
test('a season from Jolpica, added up by hand', { skip }, async () => {
  const { status, body: b } = await get('season', { year: 2023 });
  assert.equal(status, 200, JSON.stringify(b).slice(0, 200));
  assert.equal(Number(b.season), 2023);
  const d = Object.fromEntries(b.drivers.map((x) => [x.code, x]));
  const pick = (x) => [x.starts, x.wins, x.podiums, x.poles, x.points, x.dnfs];
  assert.deepEqual([pick(d.ALF), pick(d.BRA), pick(d.CHA)], [[2, 1, 1, 1, 25, 1], [2, 1, 2, 0, 44, 0], [2, 0, 2, 1, 33, 0]]);
  assert.deepEqual([d.BRA.avgGrid, d.BRA.avgFinish, d.CHA.avgGrid], [2.5, 1.5, 1.5]);
  assert.ok(Math.abs(d.BRA.qualiGapMedianPct - 0.75) < 0.01 && Math.abs(d.CHA.qualiGapMedianPct - 0.25) < 0.01, `${d.BRA.qualiGapMedianPct} ${d.CHA.qualiGapMedianPct}`);
  assert.equal(b.teams.length, 2);
});

test('the best lap per year and driver at a circuit', { skip }, async () => {
  const { status, text } = await get('laps', { circuit: 'Testville', code: 'Q' });
  assert.equal(status, 200);
  assert.ok(text.includes('1:20.000') || text.includes(':80'), 'ALF in 2025');
  assert.ok(text.includes('1:21.000') || text.includes(':81'), 'and in 2024, a second slower');
  assert.ok(!text.includes('1:25.000'), 'nothing from the other circuit');
});

test('bad requests are 400, unknown sessions 404', { skip }, async () => {
  for (const [p, q] of [['trends', {}], ['trends', { metric: 'luck', season: 2025 }], ['trends', { metric: 'constructor', season: 2025 }], ['trends', { metric: 'quali', season: 'x' }], ['season', { year: '1949' }], ['season', { year: 'abc' }], ['session', {}]]) {
    const r = await get(p, q);
    assert.ok([400, 404].includes(r.status), `${p} ${JSON.stringify(q)}: ${r.status}`);
    assert.equal(typeof r.body.error, 'string');
  }
  for (const id of ['../../../etc', 'a/b/c', '2025/../../x']) assert.ok([400, 404].includes((await get('session', { id })).status), id);
  for (const q of [{ limit: -1 }, { limit: 'x' }, { offset: -5 }, { limit: 1e9 }, { season: '__proto__' }]) assert.ok((await get('search', q)).status < 500, JSON.stringify(q));
  assert.ok(s.running);
});
