// A made-up race with known pace, tyres and stops, in the shape of the live feed's state and
// lib/history.js entries, so tests can check that the numbers come back out.
export const START = Date.UTC(2026, 10, 8, 17, 0, 0);
export const KEY = '2026/test/|Race|2026-11-08T17:00:00';
export const fmtLap = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(3).padStart(6, '0')}`;

// cars: [{ num, tla, base, stints: [{ c, laps, start, used }], out }]; model: { c: [offset, deg] }.
export function makeRace({ cars, model, total = 50, done = 25, fuel = 2.1 / total, loss = 21, noise = () => 0, name = 'Race', circuit = 'Nowhere', neutral = [], messages = [], status = 'Started' }) {
  const raw = [], App = {}, Lines = {}, DriverList = {}, ends = {};
  for (const car of cars) {
    const last = Math.min(car.out ?? done, done);
    let t = START, lap = 0;
    const Stints = [];
    ends[car.num] = {};
    for (const [i, s] of car.stints.entries()) {
      if (lap >= last && i) break;
      const laps = Math.min(s.laps ?? 999, last - lap), start = s.start || 0;
      Stints.push({ Compound: s.c, New: start ? 'false' : 'true', StartLaps: start, TotalLaps: start + laps });
      const [offset, deg] = model[s.c];
      for (let k = 1; k <= laps; k++) {
        lap++;
        let secs = car.base + offset + deg * (start + k) - fuel * lap + noise(car.num, lap);
        if (i > 0 && k === 1) secs += (typeof loss === 'function' ? loss(car.num, lap - 1) : loss) + 0.6;
        t += Math.round(secs * 1000);
        ends[car.num][lap] = t;
        raw.push({ t, s: KEY, k: 'lap', n: car.num, lap, time: fmtLap(Math.round(secs * 1000) / 1000) });
        if (k === laps && i < car.stints.length - 1 && lap < last) raw.push({ t: t + 1000, s: KEY, k: 'pit', n: car.num, lap, dur: typeof loss === 'function' ? 22 : loss + 1 });
      }
    }
    App[car.num] = { GridPos: String(Object.keys(App).length + 1), Stints };
    Lines[car.num] = { NumberOfLaps: lap, Retired: car.out != null && car.out < done, Stopped: false };
    DriverList[car.num] = { RacingNumber: car.num, Tla: car.tla || `D${car.num}`, FullName: `Driver ${car.num}`, TeamName: car.team || 'Team', TeamColour: 'FF0000' };
  }
  const leaderAt = {};
  for (const e of raw) if (e.k === 'lap') leaderAt[e.lap] = Math.min(leaderAt[e.lap] ?? Infinity, e.t);
  for (const e of raw) {
    if (e.k !== 'lap') continue;
    e.gap = Math.round(e.t - leaderAt[e.lap]) / 1000;
    e.pos = 1 + cars.filter((c) => ends[c.num][e.lap] < e.t).length;
  }
  for (const [status2, t, lap] of neutral) raw.push({ t, s: KEY, k: 'ts', status: status2, lap });
  raw.sort((a, b) => a.t - b.t);
  const order = Object.keys(Lines).sort((a, b) => Lines[b].NumberOfLaps - Lines[a].NumberOfLaps || ends[a][Lines[a].NumberOfLaps] - ends[b][Lines[b].NumberOfLaps]);
  order.forEach((n, i) => {
    const lap = Lines[n].NumberOfLaps, mine = raw.filter((e) => e.k === 'lap' && e.n === n);
    Object.assign(Lines[n], {
      Position: String(i + 1), GapToLeader: i ? `+${((ends[n][lap] - (ends[order[0]][lap] ?? 0)) / 1000).toFixed(3)}` : `LAP ${done}`,
      LastLapTime: { Value: mine[mine.length - 1]?.time || '' }, BestLapTime: { Value: fmtLap(Math.min(...mine.map((e) => { const [m, s] = e.time.split(':'); return m * 60 + Number(s); }))) },
    });
  });
  return {
    state: {
      SessionInfo: { Name: name, Type: 'Race', Path: '2026/test/', StartDate: '2026-11-08T17:00:00', GmtOffset: '00:00:00', Meeting: { Name: 'Test Grand Prix', Location: circuit, Circuit: { ShortName: circuit } } },
      SessionStatus: { Status: status }, TrackStatus: { Status: '1' }, LapCount: { CurrentLap: done, TotalLaps: total },
      ExtrapolatedClock: { Utc: new Date(START - 1500).toISOString(), Remaining: '01:59:59', Extrapolating: true }, // the news comes 2.5 s later
      DriverList, TimingData: { Lines }, TimingAppData: { Lines: App }, RaceControlMessages: { Messages: messages },
    },
    history: raw,
  };
}

// Repeatable noise, about ±size/2.
export function noiseOf(size, seed = 1) {
  return (n, lap) => { let x = (Number(n) * 7919 + lap * 104729 + seed * 1299709) % 2147483647; x = (x * 48271) % 2147483647; return (x / 2147483647 - 0.5) * size; };
}
