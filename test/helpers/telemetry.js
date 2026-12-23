// TEST DATA, calculated. A made-up qualifying session with car telemetry whose every answer is known:
// all cars drive the same speed over the same 5000 m, each scaled so that its lap takes exactly as long
// as the test says. So a car that is x% slower over the lap is x% slower everywhere on it.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { applyItem } from '../../public/merge.js';
import { History } from '../../lib/history.js';
import { Archive } from '../../lib/archive.js';
import { DRIVERS, iso, lapTime, sessionState } from './fixtures.js';

export const LENGTH = 5000;      // metres
export const CORNERS = [0.2, 0.5, 0.8]; // where the slowest points are, as a part of the lap
export const LINE_LAG = 2600;    // ms from a car crossing the line to F1's message about it…
export const CAR_LAG = 2040;     // …and from a telemetry sample to its arrival, as in the real feed
const N = 5000;                  // steps of one metre
// km/h along the lap: 300 less a dip at every corner, and still accelerating over the line.
const shape = (p) => CORNERS.reduce((v, c) => v - 200 * Math.exp(-(((p - c) / 0.03) ** 2)), 300) - 60 * Math.exp(-(((((p + 0.5) % 1) - 0.5 + 0.06) / 0.05) ** 2));
const SPEED = Array.from({ length: N + 1 }, (_, i) => shape((i % N) / N));
const TIME = [0]; // seconds to get to each metre, unscaled
for (let i = 1; i <= N; i++) TIME.push(TIME[i - 1] + (LENGTH / N) / ((SPEED[i] + SPEED[i - 1]) / 2 / 3.6));
// Part of the lap done after the part `f` of its time.
export function progressAt(f) {
  const t = Math.min(1, Math.max(0, f)) * TIME[N];
  let lo = 0, hi = N;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (TIME[m] <= t) lo = m; else hi = m; }
  return (lo + (t - TIME[lo]) / (TIME[hi] - TIME[lo])) / N;
}
export const timeAt = (p) => { const x = p * N, i = Math.min(N - 1, Math.floor(x)); return (TIME[i] + (TIME[i + 1] - TIME[i]) * (x - i)) / TIME[N]; };
export const speedAt = (p, secs) => shape(p % 1) * (TIME[N] / secs);

// cars: [{ num, laps: [seconds, …], silent: no telemetry, hole: { lap, from, to } (parts of its time) }].
// Writes a finished session to dataDir and returns its id.
export async function writeSession(dataDir, { cars, start, circuit = 'Testville', number = 5, name = 'Qualifying', record = true }) {
  const items = [], begin = start + 10000;
  const put = (t, topic, data) => items.push({ t: Math.round(t), kind: 'u', topic, data });
  for (const c of cars) {
    let t = begin;
    c.starts = c.laps.map((s) => { const at = t; t += s * 1000; return at; });
    c.end = t;
    c.laps.forEach((secs, i) => {
      const s = [1 / 3, 2 / 3].map((f) => timeAt(f) * secs), s1 = Number(s[0].toFixed(3)), s2 = Number((s[1] - s[0]).toFixed(3));
      const at = c.starts[i] + LINE_LAG;
      put(at + s[0] * 1000, 'TimingData', { Lines: { [c.num]: { Sectors: { 0: { Value: s1.toFixed(3) }, 1: { Value: '' }, 2: { Value: '' } } } } });
      put(at + s[1] * 1000, 'TimingData', { Lines: { [c.num]: { Sectors: { 1: { Value: s2.toFixed(3) } } } } });
      const best = Math.min(...c.laps.slice(0, i + 1)) === secs;
      put(at + secs * 1000, 'TimingData', { Lines: { [c.num]: {
        NumberOfLaps: i + 1, Sectors: { 2: { Value: (secs - s1 - s2).toFixed(3) } }, LastLapTime: { Value: lapTime(secs) }, Speeds: { FL: { Value: String(Math.round(speedAt(1, secs))) } },
        ...(best ? { BestLapTime: { Value: lapTime(secs) }, BestLapTimes: { 0: { Value: lapTime(secs), Lap: i + 1 } } } : {}) } } });
      put(at + secs * 1000 + 50, 'TimingAppData', { Lines: { [c.num]: { Stints: { 0: { TotalLaps: i + 1, LapTime: lapTime(secs), LapNumber: i + 1 } } } } });
    });
  }
  const last = Math.max(...cars.map((c) => c.end));
  let batch = [];
  for (let t = begin - 5000; t < last + 5000; t += 240) {
    const Cars = {};
    for (const c of cars) {
      if (c.silent) continue;
      const i = c.starts.findLastIndex((x) => x <= t), f = i < 0 ? 0 : (t - c.starts[i]) / 1000 / c.laps[i];
      if (c.hole && i + 1 === c.hole.lap && f > c.hole.from && f < c.hole.to) continue;
      const p = f > 1 ? 1 : progressAt(f), v = i < 0 || f > 1 ? 0 : speedAt(p, c.laps[i]);
      const braking = v > 0 && shape((p + 0.004) % 1) < shape(p) - 6;
      Cars[c.num] = [Math.round(6000 + v * 20), Math.round(v), Math.min(8, 1 + Math.floor(v / 42)), braking ? 0 : 100, braking ? 104 : 0];
    }
    batch.push({ Utc: iso(t), Cars });
    if (batch.length === 5) { put(t + CAR_LAG, 'CarData', { Entries: batch }); batch = []; }
  }
  put(start + 1000, 'SessionStatus', { Status: 'Started' });
  put(last + 6000, 'SessionStatus', { Status: 'Finalised' });
  items.sort((a, b) => a.t - b.t);

  const first = { t: start - 120000, kind: 'snap', data: sessionState({ start, name, circuit, number }) };
  if (name === 'Qualifying') for (const l of Object.values(first.data.TimingData.Lines)) l.BestLapTimes = [{ Value: '' }, { Value: '' }, { Value: '' }];
  let state = {};
  const history = new History();
  for (const it of [first, ...items]) { state = applyItem(state, structuredClone(it)); history.observe(it, state); }
  const ranked = [...cars].sort((a, b) => Math.min(...a.laps) - Math.min(...b.laps)).map((c) => c.num);
  for (const [n] of DRIVERS) if (!ranked.includes(n)) ranked.push(n);
  ranked.forEach((n, i) => { state.TimingData.Lines[n].Position = String(i + 1); });
  const archive = new Archive({ dataDir, getRaces: () => [] });
  const dir = await archive.save(state, history.toJSON());
  if (record) fs.writeFileSync(path.join(archive.root, dir, 'feed.jsonl.gz'), zlib.gzipSync(`${[first, ...items].map((x) => JSON.stringify(x)).join('\n')}\n`));
  return dir.split(path.sep).join('/');
}
