import test from 'node:test';
import assert from 'node:assert/strict';
import { EventWatch } from '../lib/events.js';
import { applyItem, sessionKey } from '../public/merge.js';

const T0 = Date.UTC(2026, 2, 8, 4, 0, 0);
const iso = (t) => new Date(t).toISOString().slice(0, 19);
const DL = Object.fromEntries([['1', 'NOR'], ['3', 'VER'], ['16', 'LEC'], ['44', 'HAM'], ['63', 'RUS'], ['81', 'PIA']].map(([n, Tla]) => [n, { Tla }]));
const lines = (over = {}) => Object.fromEntries(Object.keys(DL).map((n, i) => [n, { Position: String(i + 1), NumberOfLaps: 5, InPit: false, Retired: false, Stopped: false, ...over[n] }]));
function base(type = 'Race', over = {}) {
  return {
    SessionInfo: { Name: type, Type: type === 'Sprint Qualifying' ? 'Qualifying' : type, Path: `x/${type}/`, StartDate: '2026-03-08T15:00:00', Meeting: { Circuit: { ShortName: 'Melbourne' } } },
    SessionStatus: { Status: 'Started' }, TrackStatus: { Status: '1' }, DriverList: DL, LapCount: { CurrentLap: 6, TotalLaps: 58 },
    TimingData: { Lines: lines() }, TimingAppData: { Lines: { 44: { Stints: [{ Compound: 'MEDIUM', TotalLaps: 5 }] } } }, RaceControlMessages: { Messages: [] }, ...over,
  };
}
class Play {
  constructor(state = base(), seen = new Set()) {
    this.seen = seen; this.t = T0; this.state = {}; this.all = []; this.n = 100;
    this.watch = new EventWatch({ known: (i) => seen.has(i), note: (i) => seen.add(i) });
    this.snap(state);
  }
  put(item) { this.state = applyItem(this.state, item); const e = this.watch.see(item, this.state, sessionKey(this.state)); this.all.push(...e); return e; }
  snap(data) { return this.put({ t: this.t, kind: 'snap', data }); }
  u(topic, data, after = 1000) { this.t += after; return this.put({ t: this.t, kind: 'u', topic, data }); }
  rc(Message, extra = {}, utc = this.t) { return this.u('RaceControlMessages', { Messages: { [this.n++]: { Utc: iso(utc), Category: 'Other', Message, ...extra } } }); }
  track(s, after) { return this.u('TrackStatus', { Status: s }, after); }
  tick(ms = 1000) { return this.u('TimingData', { Lines: {} }, ms); }
  get titles() { return this.all.map((e) => e.title); }
}

test('a snapshot raises nothing by itself, whatever it says', () => {
  const p = new Play(base('Race', { TrackStatus: { Status: '5' }, SessionStatus: { Status: 'Finished' }, TimingData: { Lines: lines({ 44: { InPit: true } }) }, RaceControlMessages: { Messages: [{ Utc: iso(T0 - 600000), Message: 'RED FLAG', Flag: 'RED', Category: 'Flag' }] } }));
  assert.deepEqual(p.all, []);
});

test('after a reconnect only new and fresh race control messages count', () => {
  const p = new Play();
  p.rc('INCIDENT INVOLVING CARS 44 (HAM) AND 63 (RUS) NOTED');
  assert.equal(p.all.length, 1);
  p.t += 30000;
  const again = JSON.parse(JSON.stringify(p.state));
  again.RaceControlMessages.Messages = [...Object.values(again.RaceControlMessages.Messages),
    { Utc: iso(p.t - 20000), Message: 'FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 63 (RUS) - CAUSING A COLLISION' }, { Utc: iso(p.t - 300000), Message: 'CAR 1 (NOR) IS OLD NEWS' }];
  assert.deepEqual(p.snap(again).map((e) => e.title), ['5-second penalty for RUS']);
  assert.deepEqual(p.snap(again), []);
  // Another process, with what was known kept on disk.
  assert.deepEqual(new Play(again, p.seen).all, []);
});

test('a red flag missed while the connection was down is told by its message', () => {
  const p = new Play(), s = JSON.parse(JSON.stringify(p.state));
  p.t += 60000;
  s.RaceControlMessages.Messages = [{ Utc: iso(p.t - 15000), Message: 'RED FLAG', Flag: 'RED', Category: 'Flag' }];
  assert.deepEqual(p.snap(s).map((e) => [e.category, e.data.via]), [['red', 'message']]);
});

test('a flag or safety car that began while the connection was down: told once, and not on first start', () => {
  const gap = (code, message, extra) => {
    const p = new Play(), s = JSON.parse(JSON.stringify(p.state));
    p.t += 30000; s.TrackStatus.Status = code;
    s.RaceControlMessages.Messages = [{ Utc: iso(p.t - 10000), Message: message, ...extra }];
    return [p, s];
  };
  for (const [code, message, title] of [['5', 'RED FLAG', 'Red flag'], ['4', 'SAFETY CAR DEPLOYED', 'Safety car'], ['6', 'VSC DEPLOYED', 'Virtual safety car']]) {
    const [p, s] = gap(code, message, { Category: 'SafetyCar' });
    p.snap(s); p.snap(s); p.track(code);
    assert.deepEqual(p.titles, [title]);
    p.track('1', 5000); p.track(code, 15000); // a new one is told again
    assert.deepEqual(p.titles.filter((x) => x === title).length, 2);
    assert.deepEqual(new Play(s).titles, [], 'first start');
  }
  // The status comes a moment after the snapshot that already has the message.
  const [q, t] = gap('1', 'RED FLAG', { Flag: 'RED' });
  q.snap(t); q.track('5');
  assert.deepEqual(q.titles, ['Red flag']);
  // Told by its status before the connection went; only the message is new.
  const r = new Play(); r.track('5');
  const u = JSON.parse(JSON.stringify(r.state)); u.RaceControlMessages.Messages = [{ Utc: iso(r.t), Message: 'RED FLAG', Flag: 'RED' }];
  r.t += 5000; r.snap(u);
  assert.deepEqual(r.titles, ['Red flag']);
  // Older than two minutes.
  const [v, w] = gap('5', 'RED FLAG', { Flag: 'RED' }); w.RaceControlMessages.Messages[0].Utc = iso(v.t - 125000); v.snap(w);
  assert.deepEqual(v.titles, []);
});

test('safety car, VSC, red: once each, from the status or from race control, whichever comes first', () => {
  const p = new Play();
  p.track('6'); p.rc('VSC DEPLOYED', { Category: 'SafetyCar' }); p.track('7', 60000); p.rc('VSC ENDING', { Category: 'SafetyCar' }); p.track('1');
  p.rc('SAFETY CAR DEPLOYED', { Category: 'SafetyCar' }); // before its status
  assert.equal(p.titles.at(-1), 'Safety car');
  p.track('4');
  p.rc('SAFETY CAR IN THIS LAP', { Category: 'SafetyCar' });
  p.track('1', 60000); p.tick(4000);
  p.track('5', 60000); p.rc('RED FLAG', { Category: 'Flag', Flag: 'RED' });
  assert.deepEqual(p.titles, ['Virtual safety car', 'Virtual safety car ending', 'Safety car', 'Safety car in this lap', 'Track clear', 'Red flag']);
  assert.equal(p.all.find((e) => e.category === 'red').severity, 'critical');
  assert.equal(p.all[0].body, 'Lap 6 of 58');
});

test('flapping: back within ten seconds is one event, and clear only counts when it lasts', () => {
  const p = new Play();
  p.track('2'); p.track('1', 2000); p.track('2', 1000); p.track('1', 2000); p.track('2', 9000);
  assert.deepEqual(p.titles, ['Yellow flag', 'Track clear']);
  p.track('1', 1000); p.tick(4000); p.track('2', 30000);
  assert.deepEqual(p.titles, ['Yellow flag', 'Track clear', 'Track clear', 'Yellow flag']); // 30 s later it's a new one
});

test('a second safety car soon after the first is another one', () => {
  const p = new Play();
  p.track('4'); p.track('1', 4000); p.track('4', 11000);
  assert.deepEqual(p.titles.filter((x) => x === 'Safety car').length, 2);
  // Also when race control was first to say it.
  const q = new Play();
  q.rc('SAFETY CAR DEPLOYED', { Category: 'SafetyCar' }); q.track('4'); q.track('1', 5000); q.track('4', 12000);
  assert.deepEqual(q.titles.filter((x) => x === 'Safety car').length, 2);
});

test('qualifying: parts begin and end, a red flag stops one, and only the last flag ends the session', () => {
  const q = base('Qualifying', { SessionStatus: { Status: 'Inactive' }, LapCount: undefined });
  q.TimingData = { Lines: lines(), SessionPart: 1, NoEntries: [22, 16, 10] };
  const p = new Play(q), st = (Status, after) => p.u('SessionStatus', { Status }, after), part = (SessionPart) => p.u('TimingData', { SessionPart });
  // As in Melbourne 2026.
  st('Started'); st('Aborted'); st('Inactive'); st('Started'); st('Finished'); part(2); st('Inactive'); st('Started'); st('Finished'); part(3); st('Inactive'); st('Started'); st('Aborted'); st('Inactive'); st('Started');
  st('Finished'); st('Finalised'); st('Ends');
  assert.deepEqual(p.titles, ['Q1 started', 'Q1 resumed', 'Q1 finished', 'Q2 started', 'Q2 finished', 'Q3 started', 'Q3 resumed', 'Qualifying finished']);
  assert.deepEqual(p.all.filter((e) => e.data.kind === 'finished').length, 1);
  const s = new Play({ ...q, SessionInfo: { ...q.SessionInfo, Name: 'Sprint Qualifying' } });
  s.u('SessionStatus', { Status: 'Started' });
  assert.deepEqual(s.titles, ['SQ1 started']);
});

test('race: start and finish, not when it was over before we looked', () => {
  const p = new Play(base('Race', { SessionStatus: { Status: 'Inactive' } }));
  p.u('SessionStatus', { Status: 'Started' }); p.u('SessionStatus', { Status: 'Started' }); p.u('SessionStatus', { Status: 'Finished' }); p.u('SessionStatus', { Status: 'Finalised' });
  assert.deepEqual(p.titles, ['Race started', 'Race finished']);
  const l = new Play(base('Race', { SessionStatus: { Status: 'Finished' } }));
  l.u('SessionStatus', { Status: 'Finalised' });
  assert.deepEqual(l.titles, []);
});

test('stops: during the race only, once a lap', () => {
  const p = new Play(), pit = (n, v, after) => p.u('TimingData', { Lines: { [n]: { InPit: v } } }, after);
  pit('44', true); pit('44', false); pit('44', true); pit('44', false, 25000);
  assert.deepEqual(p.titles, ['HAM is in the pits']);
  assert.deepEqual([p.all[0].tlas, p.all[0].data.lap, p.all[0].body], [['HAM'], 6, 'Lap 6 · P4 · Medium, 5 laps old']);
  p.track('5'); pit('63', true); // everyone comes in under a red flag
  p.track('1'); p.u('SessionStatus', { Status: 'Finished' }); pit('1', true);
  assert.equal(p.all.filter((e) => e.category === 'pit').length, 1);
});

const move = (p, places, after = 1000) => p.u('TimingData', { Lines: Object.fromEntries(Object.entries(places).map(([n, x]) => [n, typeof x === 'object' ? x : { Position: String(x) }])) }, after);
const places = (p) => p.all.filter((e) => e.category === 'position');

test('places: told once they have held for ten seconds, by the car that gained', () => {
  const p = new Play();
  move(p, { 44: 3, 16: 4 }); p.tick(5000);
  assert.equal(places(p).length, 0);
  p.tick(6000);
  assert.deepEqual(places(p).map((e) => [e.title, e.body, e.tlas, e.data.places]), [['HAM up to P3', 'Passed LEC', ['HAM', 'LEC'], 1]]);
  move(p, { 44: 4, 16: 3 }, 60000); move(p, { 44: 3, 16: 4 }, 3000); p.tick(12000); // swapped back at once
  assert.equal(places(p).length, 1);
});

test('places: not on lap 1, not through stops, not behind a safety car, not from a car that stopped', () => {
  const p = new Play(base('Race', { TimingData: { Lines: lines(Object.fromEntries(Object.keys(DL).map((n) => [n, { NumberOfLaps: 0 }]))) } }));
  move(p, { 44: 3, 16: 4 }); p.tick(12000);
  assert.equal(places(p).length, 0, 'lap 1');
  const q = new Play();
  move(q, { 16: { InPit: true } }); move(q, { 44: 3, 16: 4 }); q.tick(12000);
  assert.equal(places(q).length, 0, 'the other stopped');
  q.track('4'); move(q, { 63: 3, 44: 5 }); q.tick(12000); q.track('1'); q.tick(20000);
  assert.equal(places(q).length, 0, 'safety car');
  const r = new Play();
  move(r, { 16: { Retired: true } }); move(r, { 44: 3, 16: 6 }); r.tick(12000);
  assert.equal(places(r).length, 0, 'out of the race');
});

test('places: a car in trouble is told about once, not by each one that goes by', () => {
  const p = new Play();
  move(p, { 3: 1, 1: 2 }, 3000); move(p, { 16: 2, 1: 3 }, 3000); move(p, { 44: 3, 1: 4 }, 3000); move(p, { 63: 4, 1: 5 }, 3000); p.tick(8000); p.tick(8000);
  assert.deepEqual(places(p).map((e) => e.title), ['NOR is dropping back']);
});

test('stewards: the real wording', () => {
  const p = new Play(), one = (text, extra) => { const e = p.rc(text, extra, p.t); assert.ok(e.length <= 1); return e[0] ? [e[0].category, e[0].title, e[0].tlas.join()] : null; };
  assert.deepEqual(one('FIA STEWARDS: STOP-AND-GO PENALTY FOR CAR 44 (HAM) - STARTING PROCEDURE INFRINGEMENT'), ['penalty', 'Stop-and-go penalty for HAM', 'HAM']);
  assert.deepEqual(one('FIA STEWARDS: PENALTY SERVED - STOP-AND-GO PENALTY FOR CAR 44 (HAM) - STARTING PROCEDURE INFRINGEMENT'), ['penalty', 'HAM: stop-and-go penalty served', 'HAM']);
  assert.deepEqual(one('TURN 11 INCIDENT INVOLVING CARS 1 (NOR) AND 81 (PIA) NOTED - FORCING ANOTHER DRIVER OFF THE TRACK'), ['investigation', 'Incident noted: NOR and PIA', 'NOR,PIA']);
  assert.deepEqual(one('FIA STEWARDS: INCIDENT INVOLVING CAR 1 (NOR) WILL BE INVESTIGATED AFTER THE SESSION - UNSAFE CONDITION'), ['investigation', 'To be investigated after the session: NOR', 'NOR']);
  assert.deepEqual(one('FIA STEWARDS: TURN 11 INCIDENT INVOLVING CARS 1 (NOR) AND 81 (PIA) REVIEWED NO FURTHER INVESTIGATION'), ['investigation', 'No further action: NOR and PIA', 'NOR,PIA']);
  assert.equal(one('WAVED BLUE FLAG FOR CAR 44 (HAM) TIMED AT 15:23:22', { Category: 'Flag', Flag: 'BLUE', Scope: 'Driver' }), null);
  assert.equal(one('DOUBLE YELLOW IN TRACK SECTOR 9', { Category: 'Flag', Flag: 'DOUBLE YELLOW', Scope: 'Sector' }), null);
  assert.deepEqual(one('BLACK AND WHITE FLAG FOR CAR 44 (HAM) - TRACK LIMITS', { Category: 'Flag', Flag: 'BLACK AND WHITE' }), ['raceControl', 'Black and white flag for car 44 (HAM) - track limits', 'HAM']);
  assert.deepEqual(one('CAR 44 (HAM) TIME 1:27.040 DELETED - TRACK LIMITS AT TURN 10 LAP 5 15:10:17'), ['raceControl', 'HAM: lap time deleted', 'HAM']);
  assert.deepEqual(one('Q2 WILL START AT 16:34'), ['raceControl', 'Q2 will start at 16:34', '']);
});

test('the same message sent again is one event', () => {
  const p = new Play(), utc = p.t;
  p.rc('PIT LANE ENTRY CLOSED', {}, utc); p.rc('PIT LANE ENTRY CLOSED', {}, utc);
  assert.equal(p.all.length, 1);
  p.rc('PIT LANE ENTRY CLOSED', {}, utc + 60000);
  assert.equal(p.all.length, 2);
});

test('another session begins from nothing; odd data does no harm', () => {
  const p = new Play();
  p.track('4');
  assert.deepEqual(p.snap(base('Practice')), []);
  p.track('2');
  assert.deepEqual(p.titles, ['Safety car', 'Yellow flag']);
  for (const [topic, d] of [['TrackStatus', null], ['TrackStatus', { Status: '99' }], ['SessionStatus', {}], ['RaceControlMessages', { Messages: { 1: null, 2: {}, 3: { Message: 5 }, 4: { Message: 'NO TIME' } } }], ['RaceControlMessages', null],
    ['TimingData', null], ['TimingData', { Lines: { _deleted: ['1'], 44: null, 7: 'x', constructor: { Position: '3' } } }]]) assert.doesNotThrow(() => p.u(topic, d));
});

const REAL = process.env.F1LIVE_REAL_DATA;
test('real recordings: sane counts, nothing twice', { skip: !REAL && 'F1LIVE_REAL_DATA is not set' }, async () => {
  const { Archive } = await import('../lib/archive.js'), { feedFiles, readLines } = await import('../lib/recorder.js');
  const archive = new Archive({ dataDir: REAL, getRaces: () => [] });
  for (const s of (await archive.list()).filter((x) => x.recorded)) {
    const seen = new Set(), w = new EventWatch({ known: (i) => seen.has(i), note: (i) => seen.add(i) }), all = [];
    let st = {};
    for (const f of await feedFiles(archive.resolve(s.id).abs)) for (const l of await readLines(f)) { const i = JSON.parse(l); st = applyItem(st, i); all.push(...w.see(i, st, sessionKey(st))); }
    assert.equal(new Set(all.map((e) => e.id)).size, all.length);
    assert.equal(all.filter((e) => e.data.kind === 'finished').length, 1, s.id);
    assert.ok(all.length > 10 && all.length < 300, `${s.id}: ${all.length}`);
    assert.ok(all.every((e) => !/blue flag for/i.test(e.title)));
  }
});
