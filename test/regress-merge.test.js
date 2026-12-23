// How F1's partial updates become a state: public/merge.js, used by the server and the page alike.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyItem, deepMerge, list, sessionKey, stintRanges } from '../public/merge.js';

const u = (topic, data) => ({ t: 0, kind: 'u', topic, data });

test('an object keyed by index patches a list in place and leaves the rest of it alone', () => {
  let s = { TimingData: { Lines: { 1: { Position: '1', Sectors: [{ Value: '28.1', Status: 0 }, { Value: '30.2', Status: 0 }, { Value: '', Status: 0 }] } } } };
  s = applyItem(s, u('TimingData', { Lines: { 1: { Sectors: { 2: { Value: '27.3' } } } } }));
  assert.deepEqual(s.TimingData.Lines[1], { Position: '1', Sectors: [{ Value: '28.1', Status: 0 }, { Value: '30.2', Status: 0 }, { Value: '27.3', Status: 0 }] });
});

test('a list may grow by index, and a list in an update replaces the one there', () => {
  let s = { TimingAppData: { Lines: { 1: { Stints: [{ Compound: 'MEDIUM', TotalLaps: 12 }] } } } };
  s = applyItem(s, u('TimingAppData', { Lines: { 1: { Stints: { 1: { Compound: 'HARD', New: 'true', TotalLaps: 0 } } } } }));
  assert.deepEqual(list(s.TimingAppData.Lines[1].Stints).map((x) => x.Compound), ['MEDIUM', 'HARD']);
  s = applyItem(s, u('TimingAppData', { Lines: { 1: { Stints: [{ Compound: 'SOFT' }] } } }));
  assert.deepEqual(s.TimingAppData.Lines[1].Stints, [{ Compound: 'SOFT' }]);
});

test('_deleted removes keys from an object and entries from a list, without shifting the others', () => {
  let s = applyItem({ PitLaneTimeCollection: { PitTimes: { 1: { Duration: '22.1' }, 4: { Duration: '23.0' } } } }, u('PitLaneTimeCollection', { PitTimes: { _deleted: ['1'] } }));
  assert.deepEqual(s, { PitLaneTimeCollection: { PitTimes: { 4: { Duration: '23.0' } } } });
  s = applyItem({ X: { L: ['a', 'b', 'c'] } }, u('X', { L: { _deleted: ['1'] } }));
  assert.equal(s.X.L[2], 'c');
  assert.deepEqual(list(s.X.L), ['a', 'c']);
  assert.deepEqual(deepMerge(undefined, { _deleted: ['4'] }), {}, 'before anything is there');
});

test('list() reads lists that became objects in number order, not text order', () => {
  assert.deepEqual(list({ 10: 'k', 2: 'c', 1: 'b', 3: null }), ['b', 'c', 'k']);
  assert.deepEqual(list(null), []);
});

test('positions and telemetry are the latest sample only; the rest is merged', () => {
  let s = applyItem({}, u('CarData', { Entries: [{ Utc: 'a', Cars: { 1: [1], 4: [2] } }] }));
  s = applyItem(s, u('CarData', { Entries: [{ Utc: 'b', Cars: { 1: [3] } }] }));
  assert.deepEqual(s.CarData, { Entries: [{ Utc: 'b', Cars: { 1: [3] } }] });
});

test('a snapshot replaces everything, and what is applied is a copy', () => {
  const data = { SessionInfo: { Name: 'Race' } };
  const s = applyItem({ TimingData: {} }, { kind: 'snap', data });
  assert.deepEqual(s, data);
  s.SessionInfo.Name = 'changed';
  assert.equal(data.SessionInfo.Name, 'Race');
});

test('__proto__ from the feed changes nothing for other objects', () => {
  const evil = JSON.parse('{"__proto__":{"polluted":1},"Lines":{"__proto__":{"polluted":1},"1":{"constructor":{"prototype":{"polluted":1}}}}}');
  const s = applyItem({}, u('TimingData', evil));
  applyItem(s, u('__proto__', { polluted: 1 }));
  assert.equal({}.polluted, undefined);
  assert.equal(s.TimingData.polluted, undefined);
});

test('the session key tells sessions apart, and is null without a name', () => {
  const k = (o) => sessionKey({ SessionInfo: { Name: 'Practice 1', Path: '2026/a/', StartDate: '2026-05-01T12:00:00', ...o } });
  assert.equal(new Set([k({}), k({ Name: 'Practice 2' }), k({ Path: '2026/b/' }), k({ StartDate: '2026-05-01T16:00:00' })]).size, 4);
  assert.equal(sessionKey({ SessionInfo: { Path: '2026/a/' } }), null);
  assert.equal(sessionKey({}), null);
});

test('stint ranges: used tyres count only the laps run in the race', () => {
  // 15 laps on a new medium, then a soft that had 3 laps on it and ran 10 more, then a hard just fitted.
  assert.deepEqual(stintRanges({ 0: { Compound: 'MEDIUM', New: 'true', TotalLaps: 15, StartLaps: 0 }, 1: { Compound: 'SOFT', New: 'false', TotalLaps: 13, StartLaps: 3 }, 2: { New: 'true' } }), [
    { compound: 'MEDIUM', fresh: true, from: 0, to: 15 },
    { compound: 'SOFT', fresh: false, from: 15, to: 25 },
    { compound: 'UNKNOWN', fresh: true, from: 25, to: 25 },
  ]);
});
