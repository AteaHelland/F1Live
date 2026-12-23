import test from 'node:test';
import assert from 'node:assert/strict';
import { History } from '../lib/history.js';
import { applyItem } from '../public/merge.js';

const info = { Name: 'Qualifying', Type: 'Qualifying', Path: 'x/', StartDate: '2026-01-01T00:00:00' };
function play(items) {
  const h = new History(); let state = {}, t = 0;
  for (const i of [{ kind: 'snap', data: { SessionInfo: info, TimingData: { Lines: { 1: { NumberOfLaps: 6 } } } } }, ...items]) {
    const item = i.kind ? { t: ++t * 1000, ...i } : { t: ++t * 1000, kind: 'u', topic: 'TimingData', data: { Lines: { 1: i } } };
    state = applyItem(state, item);
    h.observe(item, state);
  }
  return h.entries.filter((e) => e.k === 'sec').map((e) => [e.lap, e.s3]);
}
const S = (o) => ({ Sectors: Object.fromEntries(Object.entries(o).map(([k, v]) => [k, { Value: v }])) });

test('sectors: an ordinary lap', () => {
  assert.deepEqual(play([S({ 0: '27.1', 1: '', 2: '' }), S({ 1: '17.2' }), { ...S({ 2: '33.3' }), NumberOfLaps: 7, LastLapTime: { Value: '1:17.600' } }]), [[7, [27.1, 17.2, 33.3]]]);
});

test('sectors: one that is emptied isn\'t joined to the next lap\'s', () => {
  // Sector 1 of an out lap, emptied as the car leaves again; the next lap has no sector 1 time.
  assert.deepEqual(play([S({ 0: '33.5' }), S({ 0: '' }), S({ 1: '20.4' }), S({ 2: '37.6' })]), []);
  assert.deepEqual(play([S({ 0: '33.5' }), S({ 1: '20.4' }), S({ 1: '' }), S({ 2: '37.6' })]), []);
});

test('sectors: only flags, without a value, leave the lap alone', () => {
  assert.deepEqual(play([S({ 0: '27.1' }), S({ 1: '17.2' }), { Sectors: { 0: { PersonalFastest: false } } }, S({ 2: '33.3' })]).length, 1);
});

test('sectors: not joined across a reconnect', () => {
  assert.deepEqual(play([S({ 0: '27.1' }), S({ 1: '17.2' }), { kind: 'snap', data: { SessionInfo: info, TimingData: { Lines: { 1: { NumberOfLaps: 9 } } } } }, S({ 2: '33.3' })]), []);
});

test('sectors: filed under their own lap when the count comes later', () => {
  assert.deepEqual(play([S({ 0: '27.1' }), S({ 1: '17.2' }), S({ 2: '33.3' }), { NumberOfLaps: 7 }, S({ 0: '28.1' }), S({ 1: '18.2' }), { ...S({ 2: '34.3' }), NumberOfLaps: 8 }]).map((x) => x[0]), [7, 8]);
});
