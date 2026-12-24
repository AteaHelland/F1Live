import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { History, digestOf, seasonStats, statsOf, valuesOf } from '../lib/analytics.js';
import { Archive } from '../lib/archive.js';
import { fmtLap } from '../lib/laps.js';
import { makeRace, noiseOf } from './helpers/race.js';

const near = (a, b, d) => assert.ok(Math.abs(a - b) <= d, `${a} should be within ${d} of ${b}`);
const status = (code) => (e) => e.expose && e.status === code;
const model = { SOFT: [-0.6, 0.12], MEDIUM: [0, 0.07], HARD: [0.5, 0.04] };
const PEOPLE = [['1', 'AAA', 'Red'], ['2', 'BBB', 'Red'], ['3', 'CCC', 'Blue'], ['4', 'DDD', 'Blue'], ['5', 'EEE', 'Green'], ['6', 'FFF', 'Green']];
// Car i is 0.5% slower than the one before; AAA gets 0.1% better every round.
const race = (round) => makeRace({ cars: PEOPLE.map(([num, tla, team], i) => ({ num, tla, team, base: 90 * (1 + i * 0.005 - (i ? 0 : round * 0.001)), stints: [{ c: 'MEDIUM', laps: 14 + i }, { c: 'HARD' }] })), model, total: 40, done: 40, noise: noiseOf(0.1, round), status: 'Finalised', circuit: `C${round}` });
function quali(round, parts = 3) {
  const { state } = race(round);
  state.SessionInfo = { ...state.SessionInfo, Name: 'Qualifying', Type: 'Qualifying' };
  state.TimingData = { SessionPart: 3, NoEntries: [6, 4, 2], Lines: Object.fromEntries(PEOPLE.map(([n], i) => {
    const last = i < 2 ? 3 : i < 4 ? 2 : 1;
    return [n, { Position: String(i + 1), NumberOfLaps: 9, BestLapTimes: Array.from({ length: parts }, (_, p) => ({ Value: p < last ? fmtLap(81 + i * 0.1 - p * 0.5) : '' })) }];
  })) };
  delete state.LapCount;
  return { state, history: [{ k: 'lap', n: '1', lap: 9, t: 1e12, time: fmtLap(80) }] };
}

async function archiveWith(t, sessions) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'f1-hist-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [id, info, x] of sessions) {
    const abs = path.join(dir, 'sessions', ...id.split('/')); await fs.mkdir(abs, { recursive: true });
    await fs.writeFile(path.join(abs, 'info.json'), JSON.stringify({ key: id, savedAt: 's1', start: `${info.year}-05-${String(info.round || 1).padStart(2, '0')}T12:00:00Z`, ...info }));
    await fs.writeFile(path.join(abs, 'state.json'), typeof x === 'string' ? x : JSON.stringify(x.state));
    await fs.writeFile(path.join(abs, 'history.json'), JSON.stringify({ key: id, entries: x.history || [] }));
  }
  const archive = new Archive({ dataDir: dir, getRaces: () => [] }), logs = [];
  const make = (over = {}) => new History({ archive, dir: path.join(dir, 'analytics'), log: (...a) => logs.push(a.join(' ')), getRaces: () => [], jolpica: null, ...over });
  return { dir, archive, make, logs };
}
const R = (round, code = 'R', year = 2025) => [`${year}/R0${round} - C${round}/${code}`, { year, round, circuit: `C${round}`, code, name: code === 'R' ? 'Race' : 'Qualifying', meeting: `Grand Prix ${round}` }, code === 'R' ? race(round) : quali(round)];

test('digest of a race: results, stints, stops, pace', () => {
  const { state, history } = race(1);
  state.PitStopSeries = { PitTimes: { 1: [{ Timestamp: new Date(history.find((e) => e.k === 'pit' && e.n === '1').t).toISOString(), PitStop: { PitStopTime: '2.4', PitLaneTime: '22.040', Lap: '' } }], 2: { 0: { Timestamp: 'x', PitStop: { PitStopTime: '3.1', PitLaneTime: '22.0', Lap: '15' } } } } };
  const d = digestOf({ id: 'x', info: { code: 'R', round: 1, year: 2025 }, state, history: { entries: history } });
  assert.deepEqual(d.results.slice(0, 2).map((r) => [r.tla, r.pos, r.grid, r.laps]), [['AAA', 1, 1, 40], ['BBB', 2, 2, 40]]);
  assert.deepEqual(d.stints.filter((s) => s.num === '1').map((s) => [s.compound, s.from, s.to]), [['MEDIUM', 0, 14], ['HARD', 14, 40]]);
  assert.deepEqual(d.stops.filter((s) => s.num < 3).map((s) => [s.num, s.lap, s.still, s.from, s.to]), [['1', 14, 2.4, 'MEDIUM', 'HARD'], ['2', 15, 3.1, 'MEDIUM', 'HARD']]);
  assert.equal(d.pace[0].num, '1');
  near(d.pace.find((p) => p.num === '5').gapPct - d.pace.find((p) => p.num === '3').gapPct, 1, 0.15);
  assert.deepEqual(d.neutralised, { sc: 0, vsc: 0, red: 0 });
  assert.deepEqual([d.missing, d.complete, d.weather], [[], true, null]);
});

test('digest: what is missing is said, and garbage is refused', () => {
  const { state, history } = race(1);
  const late = digestOf({ id: 'x', info: {}, state: { ...state, SessionStatus: { Status: 'Started' }, TimingAppData: undefined }, history: { entries: history.filter((e) => e.lap > 12) } });
  assert.equal(late.complete, false);
  assert.match(late.missing.join(), /wasn't over.*before lap 13.*No tyres/);
  for (const s of [null, {}, { SessionInfo: { Name: 'x' } }, { SessionInfo: { Name: 'x' }, TimingData: { Lines: {} } }]) assert.throws(() => digestOf({ id: 'x', info: {}, state: s, history: null }));
  assert.doesNotThrow(() => digestOf({ id: 'x', info: {}, state, history: { entries: [null, 5, { k: 'lap' }, { k: 'pit' }] } }));
});

test('qualifying: the last part each driver ran in, against the fastest lap', () => {
  const { state, history } = quali(1), d = digestOf({ id: 'x', info: { code: 'Q' }, state, history: { entries: history } });
  const v = valuesOf('quali', d), of = (n) => v.find((x) => x.num === n);
  assert.deepEqual([of('1').value, of('1').note], [0, 'Q3']);
  near(of('5').value, ((81.4 - 80) / 80) * 100, 1e-6);
  assert.equal(of('5').note, 'Q1');
  assert.equal(valuesOf('race', d), 'too few clean laps');
});

test('trends: per driver and per team, with missing rounds named', async (t) => {
  const x = await archiveWith(t, [R(1), R(2), R(4), R(5), R(1, 'Q'), R(2, 'Q')]), h = x.make();
  const r = await h.trends({ metric: 'race', season: 2025 });
  assert.deepEqual(r.source, { sessions: 4, rounds: 4, missing: [{ round: 3, why: 'not saved here' }] });
  assert.equal(r.series[0].key, 'AAA');
  assert.deepEqual(r.series[0].points.map((p) => p.x), ['R01', 'R02', 'R04', 'R05']);
  near(r.summary[0].trendPerRound, -0.1, 0.03);
  assert.equal(r.summary[0].coverage, 1);
  assert.equal(r.summary[0].trendP, null);
  assert.match(r.notes.join(), /1 of 5 rounds are missing/);
  assert.deepEqual((await h.trends({ metric: 'race', season: 2025, drivers: ['ccc', 'NOBODY'] })).series.map((s) => s.key), ['CCC']);
  const teams = await h.trends({ metric: 'quali', season: 2025, teams: [] });
  assert.deepEqual(teams.series.map((s) => s.key), ['Red', 'Blue', 'Green']);
  assert.equal(teams.series[0].points[0].note, 'AAA'); // the quicker of the two
  const pits = await h.trends({ metric: 'pits', season: 2025 });
  assert.equal(pits.series.length, 0);
  assert.match(pits.source.missing[0].why, /only pit lane times/);
  assert.ok((await h.trends({ metric: 'tyres', season: 2025 })).series.length === 6);
  await assert.rejects(h.trends({ metric: 'race', code: 'Q' }), status(400));
  assert.equal((await h.trends({ metric: 'race', season: 1999 })).series.length, 0);
});

test('digests are kept, made again when the session is saved anew, and damage is reported', async (t) => {
  const x = await archiveWith(t, [R(1), R(2), [...R(3).slice(0, 2), '{"SessionInfo":']]);
  const r = await x.make().trends({ metric: 'race', season: 2025 });
  assert.deepEqual(r.source.missing, [{ round: 3, why: 'its files are damaged' }]);
  const files = await fs.readdir(path.join(x.dir, 'analytics'));
  assert.equal(files.length, 2);
  // From the kept file: what is in it counts, until the session is saved again.
  const f = path.join(x.dir, 'analytics', files[0]), d = JSON.parse(await fs.readFile(f, 'utf8'));
  d.results[0].name = 'Kept'; await fs.writeFile(f, JSON.stringify(d));
  assert.equal((await x.make().session(d.id)).results[0].name, 'Kept');
  const info = path.join(x.dir, 'sessions', ...d.id.split('/'), 'info.json');
  await fs.writeFile(info, (await fs.readFile(info, 'utf8')).replace('"s1"', '"s2"'));
  assert.notEqual((await x.make().session(d.id)).results[0].name, 'Kept');
  await fs.writeFile(f, 'garbage');
  assert.equal((await x.make().session(d.id)).results.length, 6);
  await assert.rejects(x.make().session('2025/R03 - C3/R'), status(404));
  await assert.rejects(x.make().session('2025/R09 - C9/R'), status(404));
  for (const id of ['../..', '', null, '__proto__']) await assert.rejects(x.make().session(id), status(400));
});

test('digests that can\'t be kept: one line, and everything still works', async (t) => {
  const x = await archiveWith(t, [R(1), R(2), R(3)]);
  await fs.writeFile(path.join(x.dir, 'analytics'), ''); // a file where the folder should be
  const h = x.make();
  assert.equal((await h.trends({ metric: 'race', season: 2025 })).source.sessions, 3);
  assert.equal(x.logs.filter((l) => /digests can't be kept in .* \(/.test(l)).length, 1, x.logs.join('\n'));
  // A session that can't be read: why, without where.
  await fs.rm(path.join(x.dir, 'analytics'));
  const f = path.join(x.dir, 'sessions', ...R(2)[0].split('/'), 'state.json');
  await fs.rm(f); await fs.mkdir(f);
  const r = await x.make().trends({ metric: 'race', season: 2025 });
  assert.deepEqual(r.source.missing, [{ round: 2, why: 'its files can\'t be read' }]);
  assert.match(x.logs.at(-1), /left out: its files can't be read \(EISDIR/);
});

test('search: by season, driver, team, event and words, a page at a time', async (t) => {
  const x = await archiveWith(t, [R(1), R(2), R(2, 'Q'), R(1, 'R', 2024), [...R(3).slice(0, 2), 'x']]), h = x.make();
  const find = (o) => h.search({ limit: 50, offset: 0, ...o });
  const all = await find({});
  assert.equal(all.total, 5);
  assert.equal(all.pending, 0);
  assert.deepEqual(all.facets.seasons, [2025, 2024]);
  assert.deepEqual(all.facets.drivers[0], { tla: 'AAA', name: 'Driver 1' });
  assert.match(all.sessions.find((s) => s.round === 3).missing[0], /damaged/);
  const count = async (o) => (await find(o)).total;
  assert.deepEqual([await count({ season: 2024 }), await count({ driver: 'aaa' }), await count({ driver: 'ZZZ' }), await count({ team: 'blue' }), await count({ event: 'grand prix 2' }), await count({ event: 'C2', code: 'Q' }), await count({ q: 'driver 1 2024' }), await count({ q: 'nothing' })], [1, 4, 0, 4, 2, 1, 1, 0]);
  assert.deepEqual((await find({ limit: 2, offset: 4 })).sessions.length, 1);
});

test('a circuit over the years', async (t) => {
  const x = await archiveWith(t, [R(1, 'Q', 2024), R(1, 'Q', 2025), R(2, 'Q')]);
  const r = await x.make().laps({ circuit: 'c1' });
  assert.deepEqual(r.years.map((y) => [y.year, y.drivers.length, y.drivers[0].tla, y.drivers[0].time]), [[2025, 6, 'AAA', '1:20.000'], [2024, 6, 'AAA', '1:20.000']]);
  assert.deepEqual((await x.make().laps({})).circuits, ['C1', 'C2']);
});

// Ten cars on known tyres: 1–6 medium-hard, 7 and 8 soft-hard-hard, 9 hard-medium, 10 has a stint F1 left unnamed.
function tyres(year, code = 'R', over = {}) {
  const sets = (i) => (i < 6 ? [{ c: 'MEDIUM', laps: 15 + i }, { c: 'HARD' }] : i < 8 ? [{ c: 'SOFT', laps: 8 }, { c: 'HARD', laps: 16 }, { c: 'HARD' }] : [{ c: 'HARD', laps: 22 }, { c: 'MEDIUM' }]);
  const x = makeRace({ cars: Array.from({ length: 12 }, (_, i) => ({ num: String(i + 1), tla: `D${String(i + 1).padStart(2, '0')}`, team: `T${i >> 1}`, base: 90 + i * 0.6, stints: sets(i) })), model, total: 40, done: 40, noise: noiseOf(0.1), status: 'Finalised', circuit: 'Ring', ...over });
  x.state.TimingAppData.Lines['10'].Stints[1].Compound = 'UNKNOWN';
  return [`${year}/R03 - Ring/${code}`, { year, round: 3, circuit: 'Ring', code, name: code === 'R' ? 'Race' : 'Sprint', meeting: 'Ring Grand Prix' }, x];
}
test('tyre strategies over the years, counted by hand', async (t) => {
  const START = Date.UTC(2026, 10, 8, 17, 0, 0), vsc = [['6', START + 20 * 91000, 20], ['1', START + 22 * 91000, 22]];
  const { make } = await archiveWith(t, [tyres(2025, 'R', { neutral: vsc }), tyres(2024), tyres(2023, 'R', { status: 'Started' }), tyres(2025, 'S'), ['2022/R03 - Ring/R', { year: 2022, round: 3, circuit: 'Ring', code: 'R', name: 'Race' }, '{broken'], R(1)]), h = make();
  const none = await h.strategies({});
  assert.deepEqual([none.circuits, none.years, none.circuit], [['C1', 'Ring'], [], null]);
  const x = await h.strategies({ circuit: 'ring' });
  assert.deepEqual(x.years.map((y) => [y.year, y.winner.tla, y.raceLaps, y.drivers.length]), [[2025, 'D01', 40, 10], [2024, 'D01', 40, 10]]);
  assert.deepEqual(x.missing.map((m) => [m.year, m.why]), [[2023, 'it wasn\'t over when it was last saved'], [2022, 'its files are damaged']]);
  assert.deepEqual([x.years[0].neutralised, x.years[0].neutral, x.years[1].neutral], [{ sc: 0, vsc: 1, red: 0 }, [{ kind: 'vsc', from: 20, to: 22 }], []]);
  const d = x.years[0].drivers;
  assert.deepEqual([d[0].pos, d[0].strategy, d[0].stops, d[0].stints.map((s) => [s.compound, s.from, s.to, s.laps])], [1, 'MEDIUM-HARD', 1, [['MEDIUM', 1, 15, 15], ['HARD', 16, 40, 25]]]);
  assert.deepEqual([d.find((r) => r.tla === 'D10').strategy, d.find((r) => r.tla === 'D10').stops], [null, null]);
  const s = x.summary;
  assert.deepEqual([s.years, s.drivers, s.unknown], [2, 18, 2]);
  assert.deepEqual(s.byYear[0], { year: 2025, id: '2025/R03 - Ring/R', strategies: ['MEDIUM-HARD'], n: 6, of: 9 });
  assert.deepEqual(s.stops, [{ stops: 1, n: 14, share: 0.778 }, { stops: 2, n: 4, share: 0.222 }]);
  assert.deepEqual(s.stints.map((c) => [c.compound, c.n, c.median, c.min, c.max]), [['SOFT', 4, 8, 8, 8], ['MEDIUM', 14, 18, 15, 20], ['HARD', 22, 21, 16, 25]]);
  assert.match(x.notes.join(' '), /2 drivers' tyres aren't fully known.*Two years are/);
  const soft = await h.strategies({ circuit: 'Ring', compound: 'SOFT' });
  assert.deepEqual([soft.summary.drivers, soft.summary.stops, soft.years[0].winner.tla], [4, [{ stops: 2, n: 4, share: 1 }], 'D01']);
  assert.equal((await h.strategies({ circuit: 'Ring', code: 'S' })).years.length, 1);
  assert.deepEqual((await h.strategies({ circuit: 'Nowhere' })).years, []);
  await assert.rejects(h.strategies({ circuit: 'Ring', code: 'Q' }), status(400));
});

test('only what was done on one compound', async (t) => {
  const { make } = await archiveWith(t, [tyres(2025), R(1), R(1, 'Q')]), h = make();
  const find = async (o) => (await h.search({ limit: 50, offset: 0, ...o })).sessions.map((s) => s.id);
  const all = await h.search({ limit: 50, offset: 0 });
  assert.deepEqual(all.facets.compounds, ['SOFT', 'MEDIUM', 'HARD']);
  assert.deepEqual(await find({ compound: 'SOFT' }), ['2025/R03 - Ring/R']);
  assert.deepEqual(await find({ compound: 'SOFT', driver: 'd07' }), ['2025/R03 - Ring/R']);
  assert.deepEqual(await find({ compound: 'SOFT', driver: 'D01' }), []); // the softs were somebody else's
  assert.deepEqual(await find({ compound: 'SOFT', team: 'T3' }), ['2025/R03 - Ring/R']);
  assert.deepEqual(await find({ compound: 'WET' }), []);
  // 0.6 s a place, less 0.04 s for each of the 4 laps that D05's tyres are younger, on some 91 s. That the
  // stints are at different points of the race is taken out.
  const race = await h.trends({ metric: 'race', season: 2025, compound: 'HARD' }), at = (k) => race.series.find((s) => s.key === k).points.find((p) => p.round === 3).value;
  near(at('D05') - at('D01'), ((4 * 0.6 - 4 * 0.04) / 91) * 100, 0.1);
  assert.match(race.notes.join(), /Only clean laps on hards/);
  const soft = await h.trends({ metric: 'race', season: 2025, compound: 'SOFT' });
  assert.deepEqual(soft.series, []);
  assert.match(soft.source.missing.map((m) => m.why).join(), /too few clean laps on softs/);
  const wear = await h.trends({ metric: 'tyres', season: 2025, compound: 'HARD' });
  assert.ok(wear.series.length >= 5 && wear.series.every((s) => s.points.every((p) => Math.abs(p.value) < 0.08)));
  await assert.rejects(h.trends({ metric: 'pits', season: 2025, compound: 'HARD' }), status(400));
  // Best laps on it are the quickest of the laps on it, tyres and all.
  const laps = (await h.laps({ circuit: 'Ring', code: 'R', compound: 'SOFT' })).years[0].drivers;
  assert.deepEqual(laps.map((d) => d.tla), ['D07', 'D08']);
  assert.ok(laps.every((d) => d.lap <= 8 && d.compound === 'SOFT'));
  assert.equal((await h.laps({ circuit: 'Ring', code: 'R' })).compound, null);
});

test('statistics', () => {
  const p = (a) => a.map((value, i) => ({ round: i + 1, value }));
  assert.deepEqual(statsOf(p([1, 2, 3, 4]), 8), { n: 4, median: 2.5, mean: 2.5, stdev: 1.291, best: 1, trendPerRound: 1, trendP: null, coverage: 0.5 });
  assert.deepEqual(statsOf(p([1]), 1), { n: 1, median: 1, mean: 1, stdev: null, best: 1, trendPerRound: null, trendP: null, coverage: 1 });
  assert.equal(statsOf([], 0).median, null);
});

const row = (code, pos, over = {}) => ({ code, name: code, team: `T${code[0]}`, pos, posText: String(pos), grid: pos, points: 0, q1: '', q2: '', q3: '', ...over });
test('season: points with sprints, retirements, starts', () => {
  const s = seasonStats([
    { race: [row('AA', 1, { points: 25, grid: 2 }), row('AB', 2, { points: 18 }), row('BA', 3, { posText: 'R', grid: 0 }), row('BB', 4, { posText: 'W' })], quali: [row('AA', 2, { q1: '1:21.0', q3: '1:20.8' }), row('AB', 1, { q3: '1:20.0' })], sprint: [row('AA', 1, { points: 8 })] },
    { race: [row('AA', 2, { points: 18 })], quali: [], sprint: [] },
  ]);
  const a = s.drivers[0];
  assert.deepEqual([a.code, a.points, a.starts, a.wins, a.podiums, a.poles, a.dnfs, a.avgGrid, a.avgFinish, a.qualiGapMedianPct], ['AA', 51, 2, 1, 2, 0, 0, 2, 1.5, 1]);
  const of = (c) => s.drivers.find((d) => d.code === c);
  assert.deepEqual([of('BA').dnfs, of('BA').starts, of('BA').avgFinish, of('BA').avgGrid], [1, 1, null, null]);
  assert.equal(of('BB').starts, 0);
  assert.equal(of('AB').poles, 1);
  assert.deepEqual([s.teams[0].name, s.teams[0].points], ['TA', 69]);
});

test('season: rounds that can\'t be fetched are named; nothing at all is an error; asked once', async (t) => {
  let asked = 0;
  const jolpica = { season: async () => ({ races: [1, 2, 3].map((round) => ({ round, done: round < 3, hasSprint: false })) }), results: async (y, round, kind) => { asked++; if (round === 2) throw new Error('HTTP 503'); return { rows: [row('AA', 1, { points: 25 })] }; } };
  const { make } = await archiveWith(t, []), h = make({ jolpica });
  const [r] = await Promise.all([h.season(2025), h.season(2025)]);
  assert.equal(asked, 4);
  assert.deepEqual([r.rounds, r.finished, r.missing], [1, 2, [{ round: 2, why: 'no race and qualifying results' }]]);
  await assert.rejects(make({ jolpica: { season: async () => { throw new Error('down'); } } }).season(2025), status(502));
  await assert.rejects(make({ jolpica: { ...jolpica, results: async () => { throw new Error('x'); } } }).season(2025), status(502));
});

test('seasons: two at a time, and no more than Jolpica\'s limit leaves room for', async (t) => {
  const { Jolpica } = await import('../lib/jolpica.js');
  const { dir, make } = await archiveWith(t, []);
  let open = 0, most = 0;
  const races = (y) => Array.from({ length: 24 }, (_, i) => ({ season: y, round: String(i + 1), date: `${y}-05-01`, time: '10:00:00Z' }));
  const j = new Jolpica({ dataDir: dir });
  j.next = async function () { // the same queue, without the network and the pauses
    const job = this.queue.shift() || this.bulk.shift();
    if (!job) return;
    if (job.bulk) { this.bulkAt.push(Date.now()); if (job.bulk.left > 0) job.bulk.left--; }
    const y = job.p.slice(0, 4);
    await new Promise((r) => setImmediate(r));
    job.resolve({ RaceTable: { Races: /races$/.test(job.p) ? races(y) : [{ Results: [{ position: '1', positionText: '1', points: '25', Driver: { code: 'AA' } }], QualifyingResults: [{ position: '1', Driver: { code: 'AA' } }] }] } });
  };
  const h = make({ jolpica: j }), read = h.readSeason.bind(h);
  h.readSeason = async (...a) => { most = Math.max(most, ++open); try { return await read(...a); } finally { open--; } };
  const all = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => h.season(1970 + i)));
  const ok = all.filter((x) => x.status === 'fulfilled'), no = all.filter((x) => x.status === 'rejected');
  assert.deepEqual([ok.length, no.length, most], [4, 36, 2]);
  assert.ok(no.every((x) => status(503)(x.reason) && /500 requests an hour.*about \d+ minutes/.test(x.reason.message)), no[0].reason.message);
  assert.ok(j.bulkAt.length <= 300, `${j.bulkAt.length} requests`);
  assert.equal(j.booked.size, 0);
  // What is kept takes no room, also in another process.
  j.bulkAt = Array(300).fill(Date.now());
  assert.equal((await make({ jolpica: Object.assign(new Jolpica({ dataDir: dir }), { bulkAt: j.bulkAt }) }).season(1970)).rounds, 24);
  await assert.rejects(make({ jolpica: j }).season(1950), status(503));
  j.bulkAt = j.bulkAt.map((x) => x - 3601000);
  assert.equal((await make({ jolpica: j }).season(1950)).rounds, 24);
});
