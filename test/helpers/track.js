// A made-up car on a made-up 5 km lap, as F1 would send it: samples with their own clock, a few in
// every message, which arrives later; and the timing, later by another amount.
import { fmtLap } from './race.js';

export const LENGTH = 5000; // m
// The last corner leads onto the line, so cars cross it speeding up: that sets the clock.
const CORNERS = [[600, 90], [1500, 150], [2100, 110], [3200, 200], [4100, 80], [4750, 130]];
export const LINES = [1700, 3400]; // where the sectors end
export function speedAt(m, pace = 1) {
  let v = 310;
  for (const [c, low] of CORNERS) for (const x of [c - LENGTH, c, c + LENGTH]) { const d = (m - x) / (m < x ? 90 : 220); v = Math.min(v, low + (310 - low) * (1 - Math.exp(-d * d))); }
  return v * pace;
}

// cars: [{ num, laps: [pace, …], every: ms between samples, drop: (tMs, lap) => bool }]
export function drive({ cars, t0 = Date.UTC(2026, 2, 7, 5, 0, 0), late = 2050, timing = 2550, batch = 4, key = 'k', fl = true, jitter = 0 }) {
  const items = [], history = [], truth = {};
  for (const car of cars) {
    let t = 0, m = 0, lap = 0, start = 0, s = [], next = 0, pending = [];
    const step = 2; // ms
    const rows = (truth[car.num] = []);
    let path = [];
    while (lap < car.laps.length) {
      const v = speedAt(m, car.laps[lap]);
      if (t >= next) {
        next += car.every || 250;
        if (!car.drop?.(t - start, lap + 1)) pending.push({ Utc: new Date(t0 + t).toISOString().replace('Z', '1234Z'), Cars: { [car.num]: [10000 + Math.round(v * 5), Math.round(v), Math.min(8, 1 + Math.floor(v / 42)), v > 200 ? 100 : 40, v < 120 ? 100 : 0] } });
        if (pending.length >= batch) { items.push({ t: t0 + t + late, kind: 'u', topic: 'CarData', data: { Entries: pending } }); pending = []; }
      }
      path.push([t - start, m]);
      const before = m;
      m += (v / 3.6) * (step / 1000);
      t += step;
      for (const [i, x] of LINES.entries()) if (before < x && m >= x) s[i] = (t - start) / 1000;
      if (m >= LENGTH) {
        lap++;
        const secs = (t - start) / 1000, at = t0 + t + timing + (jitter ? ((lap * 37) % jitter) - jitter / 2 : 0);
        const s3 = [s[0], s[1] - s[0], secs - s[1]].map((x) => Math.round(x * 1000) / 1000);
        items.push({ t: at, kind: 'u', topic: 'TimingData', data: { Lines: { [car.num]: { NumberOfLaps: lap, LastLapTime: { Value: fmtLap(secs) }, Speeds: fl ? { FL: { Value: String(Math.round(speedAt(0, car.laps[lap - 1]))) } } : {} } } } });
        history.push({ t: at, s: key, k: 'lap', n: car.num, lap, time: fmtLap(secs), gap: null, pos: null }, { t: at, s: key, k: 'sec', n: car.num, lap, s3 });
        rows.push({ lap, t: at, secs, s3, path });
        m -= LENGTH; start = t; path = []; s = [];
      }
    }
    if (pending.length) items.push({ t: t0 + t + late, kind: 'u', topic: 'CarData', data: { Entries: pending } });
  }
  items.sort((a, b) => a.t - b.t); history.sort((a, b) => a.t - b.t);
  return { items, history, truth, key };
}

// When a car was at a place on a lap (ms since it began), from the truth.
export function timeAt(row, m) { return row.path.find((p) => p[1] >= m)?.[0]; }

export function stateFor(cars, { type = 'Qualifying', path = '2026/t/', circuit = 'Ring' } = {}) {
  return {
    SessionInfo: { Name: type, Type: type, Path: path, StartDate: '2026-03-07T05:00:00', GmtOffset: '00:00:00', Meeting: { Name: 'Test', Circuit: { ShortName: circuit } } },
    DriverList: Object.fromEntries(cars.map((c, i) => [c.num, { Tla: c.tla || `D${c.num}`, FullName: `Driver ${c.num}`, TeamName: 'Team', TeamColour: '00FF0' + i }])),
    TimingData: { Lines: Object.fromEntries(cars.map((c, i) => [c.num, { Position: String(i + 1), NumberOfLaps: c.laps.length }])) },
    TimingAppData: { Lines: Object.fromEntries(cars.map((c) => [c.num, { Stints: [{ Compound: 'SOFT', New: 'true', TotalLaps: c.laps.length, StartLaps: 0 }] }])) },
  };
}
