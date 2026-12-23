// What the server keeps per session: laps, sectors, pit stops, track status, traps and overtakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyItem, clone } from '../public/merge.js';
import { History, parseGap } from '../lib/history.js';
import { PassWatch } from '../lib/passes.js';
import { lapDone, sessionState } from './helpers/fixtures.js';

const START = Date.parse('2026-05-03T13:00:00Z');

// A session played through a History the way the server does it.
function play(saved, state = sessionState({ start: START, status: 'Started' })) {
  const h = new History(saved), out = [];
  let s = {}, t = START;
  const go = (item) => { s = applyItem(s, item); out.push(...h.observe(item, s)); };
  const p = {
    h, out,
    get state() { return s; },
    at(ms) { t = START + ms; return p; },
    feed(topic, data) { go({ t: t += 100, kind: 'u', topic, data }); return p; },
    snap(data) { go({ t: t += 100, kind: 'snap', data: clone(data) }); return p; },
    of: (k) => out.filter((e) => e.k === k),
  };
  return state ? p.snap(state) : p;
}
const sectors = (num, o) => ({ Lines: { [num]: { Sectors: Object.fromEntries(Object.entries(o).map(([i, Value]) => [i, { Value }])) } } });

test('gaps: the leader is 0, lapped or unknown is null rather than a number', () => {
  assert.equal(parseGap({ Position: '1', GapToLeader: 'LAP 12' }), 0);
  assert.equal(parseGap({ Position: '2', GapToLeader: '+1.234' }), 1.234);
  assert.equal(parseGap({ Position: '3', GapToLeader: '12.5' }), 12.5);
  for (const g of ['1L', '+1 LAP', '', undefined]) assert.equal(parseGap({ Position: '9', GapToLeader: g }), null);
  assert.equal(parseGap(null), null);
});

test('a completed lap is logged once, with its time, gap and position', () => {
  const p = play();
  p.feed('TimingData', lapDone('4', 1, 81.5, { gap: '+0.900', pos: 2 }));
  p.feed('TimingData', { Lines: { 4: { NumberOfLaps: 1 } } }); // F1 repeats itself
  const [e, ...more] = p.of('lap');
  assert.equal(more.length, 0);
  assert.deepEqual({ ...e, t: 0, s: 0 }, { t: 0, s: 0, k: 'lap', n: '4', lap: 1, gap: 0.9, pos: 2, time: '1:21.500' });
});

test('sectors are put together per lap; clearing them and flag-only updates are not times', () => {
  const p = play();
  p.feed('TimingData', sectors('1', { 0: '28.100' }));
  p.feed('TimingData', { Lines: { 1: { Sectors: { 0: { PersonalFastest: true } } } } });
  p.feed('TimingData', sectors('1', { 1: '30.200', 2: '' }));
  assert.equal(p.of('sec').length, 0);
  p.feed('TimingData', lapDone('1', 1, 85.3, { s3: '27.000' }));
  p.feed('TimingData', sectors('1', { 2: '27.000' })); // alone it isn't another lap
  assert.deepEqual(p.of('sec').map((e) => [e.n, e.lap, e.s3]), [['1', 1, [28.1, 30.2, 27]]]);
});

test('sectors as a whole list work too', () => {
  const p = play();
  p.feed('TimingData', { Lines: { 1: { NumberOfLaps: 1, Sectors: [{ Value: '28.1' }, { Value: '30.2' }, { Value: '27.0' }] } } });
  assert.deepEqual(p.of('sec').map((e) => e.s3), [[28.1, 30.2, 27]]);
});

test('a pit stop repeated by the feed is one stop; the same car stopping again is another', () => {
  const p = play();
  const stop = (Lap, Duration) => ({ PitTimes: { 44: { RacingNumber: '44', Duration, Lap } } });
  p.feed('PitLaneTimeCollection', stop('12', '22.6')).feed('PitLaneTimeCollection', stop('12', '22.6'));
  p.feed('PitLaneTimeCollection', { PitTimes: { _deleted: ['44'] } });
  p.feed('PitLaneTimeCollection', stop('30', '23.1'));
  assert.deepEqual(p.of('pit').map((e) => [e.n, e.lap, e.dur]), [['44', 12, 22.6], ['44', 30, 23.1]]);
});

test('a reconnect: laps in the snapshot are not logged as new, the next one is', () => {
  const p = play();
  p.feed('TimingData', lapDone('1', 1, 80));
  const snap = clone(p.state);
  snap.TimingData.Lines['1'].NumberOfLaps = 5; // four more while the connection was gone
  p.snap(snap).snap(snap);
  assert.deepEqual(p.of('lap').map((e) => e.lap), [1]);
  p.feed('TimingData', lapDone('1', 5, 80)).feed('TimingData', lapDone('1', 6, 80));
  assert.deepEqual(p.of('lap').map((e) => e.lap), [1, 6]);
});

test('a restart: saved history carries on without logging anything twice', () => {
  const p = play();
  p.feed('TimingData', lapDone('1', 1, 80)).feed('PitLaneTimeCollection', { PitTimes: { 1: { Duration: '22.6', Lap: '1' } } });
  p.feed('TimingData', { Lines: { 1: { Speeds: { ST: { Value: '312' } } } } });
  const q = play(JSON.parse(JSON.stringify(p.h)), null).snap(p.state);
  q.feed('TimingData', lapDone('1', 1, 80)).feed('PitLaneTimeCollection', { PitTimes: { 1: { Duration: '22.6', Lap: '1' } } });
  q.feed('TimingData', { Lines: { 1: { Speeds: { ST: { Value: '305' } } } } });
  for (const k of ['lap', 'pit', 'spd']) assert.equal(q.h.entries.filter((e) => e.k === k).length, 1, k);
});

test('another session starts with an empty history', () => {
  const p = play();
  p.feed('TimingData', lapDone('1', 1, 80));
  p.snap(sessionState({ start: START + 7 * 86400000, name: 'Practice 1' }));
  assert.equal(p.h.entries.filter((e) => e.k !== 'wx').length, 0);
  assert.notEqual(p.h.key, null);
});

test('sectors from before a dropped connection are not joined to a later lap', () => {
    const p = play();
    p.feed('TimingData', sectors('1', { 0: '28.100', 1: '30.200' })); // lap 10, then the line drops
    const snap = clone(p.state);
    Object.assign(snap.TimingData.Lines['1'], { NumberOfLaps: 10 });
    snap.TimingData.Lines['1'].Sectors = [{ Value: '35.000' }, { Value: '36.000' }, { Value: '' }]; // lap 11 under way
    p.snap(snap);
    p.feed('TimingData', lapDone('1', 11, 98, { s3: '27.000' }));
    for (const e of p.of('sec')) assert.deepEqual(e.s3, [35, 36, 27]);
  });

// Both seen in a real qualifying session.
test('a sector 1 that F1 emptied is not used for the next lap', () => {
    const p = play();
    p.feed('TimingData', sectors('1', { 0: '28.100' })); // into the pits; no more times on this lap
    p.feed('TimingData', { Lines: { 1: { NumberOfLaps: 7, Sectors: { 0: { Value: '' } } } } });
    p.feed('TimingData', sectors('1', { 1: '30.200' })).feed('TimingData', lapDone('1', 8, 300, { s3: '27.000' }));
    assert.deepEqual(p.of('sec'), []);
  });

test('sector 3 that arrives before the lap count is filed under the lap it ends', () => {
    const p = play();
    p.feed('TimingData', lapDone('1', 3, 80));
    p.feed('TimingData', sectors('1', { 0: '50.000', 1: '40.000' }));
    p.feed('TimingData', { Lines: { 1: { LastLapTime: { Value: '2:00.000' }, Sectors: { 2: { Value: '30.000' } } } } });
    p.feed('TimingData', { Lines: { 1: { NumberOfLaps: 4 } } });
    assert.deepEqual(p.of('sec').map((e) => e.lap), [4]);
  });

test('track status changes carry the lap the leader is on', () => {
  const p = play();
  p.feed('TimingData', lapDone('1', 7, 80)).feed('TrackStatus', { Status: '4', Message: 'SCDeployed' });
  assert.deepEqual(p.of('ts').map((e) => [e.status, e.lap]), [['4', 7]]);
});

test('speed traps: only a better speed is logged', () => {
  const p = play();
  for (const Value of ['301', '299', '305', '']) p.feed('TimingData', { Lines: { 1: { Speeds: { ST: { Value } } } } });
  assert.deepEqual(p.of('spd').map((e) => e.v), [301, 305]);
});

test('entries that make no sense do not stop the ones after them', () => {
  const p = play();
  p.feed('TimingData', { Lines: { 1: null, 4: 'x', _deleted: ['63'] } }).feed('TimingData', null);
  p.feed('TimingData', lapDone('16', 1, 80));
  assert.equal(p.of('lap').length, 1);
});

// ---------- overtakes ----------
// A race on lap 2 with cars 1, 4, 16 in that order. Times in seconds.
function race() {
  const w = new PassWatch(), found = [];
  let s = sessionState({ start: START, status: 'Started' });
  for (const l of Object.values(s.TimingData.Lines)) l.NumberOfLaps = 2;
  w.see({ t: 0, kind: 'snap', data: s }, s);
  const r = {
    feed(sec, topic, data) { const item = { t: sec * 1000, kind: 'u', topic, data }; s = applyItem(s, item); found.push(...w.see(item, s)); return r; },
    lines: (sec, Lines) => r.feed(sec, 'TimingData', { Lines }),
    swap: (sec, a, b, pos) => r.lines(sec, { [a]: { Position: String(pos) }, [b]: { Position: String(pos + 1) } }),
    end: () => [...found, ...w.settle()].map((p) => `${p.n}>${p.o}`),
  };
  return r;
}

test('a place gained on track is an overtake, judged after half a minute', () => {
  const r = race().swap(10, '4', '1', 1);
  assert.deepEqual(r.lines(20, { 1: { GapToLeader: '+0.4' } }).end(), ['4>1']);
});
test('timing that flickers for a few seconds is not two overtakes', () => {
  assert.deepEqual(race().swap(10, '4', '1', 1).swap(13, '1', '4', 1).end(), []);
  assert.deepEqual(race().swap(10, '4', '1', 1).swap(40, '1', '4', 1).end(), ['4>1', '1>4']);
});
test('places won through a stop, a breakdown or a neutralised race are not overtakes', () => {
  assert.deepEqual(race().lines(10, { 1: { InPit: true } }).swap(12, '4', '1', 1).lines(30, { 1: { InPit: false } }).end(), [], 'car 1 was in the pits');
  assert.deepEqual(race().swap(12, '4', '1', 1).lines(20, { 1: { InPit: true } }).end(), [], 'car 1 was on its way in');
  assert.deepEqual(race().swap(12, '4', '1', 1).lines(25, { 1: { Stopped: true } }).end(), [], 'car 1 was breaking down');
  assert.deepEqual(race().feed(5, 'TrackStatus', { Status: '4' }).swap(12, '4', '1', 1).end(), [], 'behind the safety car');
});
test('the order changing on the opening lap or while we were away is not an overtake', () => {
  const w = new PassWatch();
  const s = sessionState({ start: START, status: 'Started' });
  w.see({ t: 0, kind: 'snap', data: s }, s);
  const swapped = applyItem(clone(s), { kind: 'u', topic: 'TimingData', data: { Lines: { 4: { Position: '1' }, 1: { Position: '2' } } } });
  w.see({ t: 1000, kind: 'u', topic: 'TimingData', data: { Lines: { 4: { Position: '1' }, 1: { Position: '2' } } } }, swapped);
  assert.deepEqual(w.settle(), []);
  const v = new PassWatch();
  const lap9 = clone(s), after = clone(swapped);
  for (const x of [lap9, after]) for (const l of Object.values(x.TimingData.Lines)) l.NumberOfLaps = 9;
  v.see({ t: 0, kind: 'snap', data: lap9 }, lap9);
  v.see({ t: 60000, kind: 'snap', data: after }, after);
  assert.deepEqual(v.settle(), []);
});
