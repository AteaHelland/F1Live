// Per-session history the live feed doesn't keep for us: each driver's gap to the leader
// at the end of every lap (race trace), the three sector times of every completed lap,
// weather samples, track-status changes, pit stops, each driver's best speed at every speed
// trap, and overtakes on track.
// Only the current session is kept; it starts over when a new session begins.
import { sessionKey } from '../public/merge.js';
import { PassWatch } from './passes.js';

const MAX_ENTRIES = 9000;

// "+1.234" → 1.234; leader → 0; lapped ("1L") or unknown → null.
export function parseGap(line) {
  if (!line) return null;
  if (String(line.Position) === '1') return 0;
  const m = /^\+?(\d+(?:\.\d+)?)$/.exec(String(line.GapToLeader ?? '').trim());
  return m ? Number(m[1]) : null;
}

export class History {
  constructor(saved) { this.restore(saved); }

  restore(saved) {
    this.key = saved?.key || null;
    this.entries = Array.isArray(saved?.entries) ? saved.entries : [];
    this.laps = {};
    this.pits = {};
    this.speeds = {};
    this.cur = {}; // sectors of each driver's lap in progress
    this.passes = new PassWatch();
    for (const e of this.entries) this.track(e);
  }

  // Keep the lookup tables in step with the entries.
  track(e) {
    if (e.k === 'lap') this.laps[e.n] = Math.max(this.laps[e.n] || 0, e.lap);
    else if (e.k === 'pit') this.pits[`${e.n}|${e.lap}`] = true;
    else if (e.k === 'spd') {
      const b = (this.speeds[e.n] ||= {});
      b[e.trap] = Math.max(b[e.trap] || 0, e.v);
    }
  }

  toJSON() { return { key: this.key, entries: this.entries }; }

  reset(key) {
    this.key = key;
    this.entries = [];
    this.laps = {};
    this.pits = {};
    this.speeds = {};
    this.cur = {};
    this.passes.reset();
  }

  // Overtakes on track (races and sprints); `last` settles the ones still being judged.
  addPasses(list, out = []) { for (const p of list) this.add({ t: p.t, s: this.key, k: 'pass', n: p.n, o: p.o }, out); }
  last() { this.addPasses(this.passes.settle()); }

  add(entry, out) {
    this.entries.push(entry);
    this.track(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    out.push(entry);
  }

  leaderLap(state) {
    let lap = 0;
    for (const l of Object.values(state.TimingData?.Lines || {})) lap = Math.max(lap, Number(l?.NumberOfLaps) || 0);
    return lap;
  }

  weather(t, state, out) {
    const w = state.WeatherData;
    if (!w) return;
    const last = [...this.entries].reverse().find((e) => e.k === 'wx');
    const e = {
      t, s: this.key, k: 'wx',
      air: Number(w.AirTemp), track: Number(w.TrackTemp), hum: Number(w.Humidity),
      wind: Number(w.WindSpeed), dir: Number(w.WindDirection), rain: w.Rainfall === '1' || w.Rainfall === 1,
    };
    if (last && last.air === e.air && last.track === e.track && last.wind === e.wind && last.rain === e.rain && t - last.t < 50000) return;
    this.add(e, out);
  }

  // Collect sector times as they come in; when sector 3 is set, the lap is complete.
  // Updates without a Value (only best-time flags) are skipped; an empty one clears the sector, or
  // sector 1 of one lap would be put together with 2 and 3 of the next.
  sectors(t, num, upd, state, out) {
    const secs = upd?.Sectors;
    if (!secs || typeof secs !== 'object') return;
    const cur = (this.cur[num] ||= []);
    const entries = Array.isArray(secs) ? secs.map((v, i) => [String(i), v]) : Object.entries(secs);
    for (const [k, v] of entries.sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const i = Number(k), val = Number(v?.Value);
      if (v?.Value === '') { if (i === 0) cur.length = 0; else delete cur[i]; }
      if (!v?.Value || !(val > 0)) continue;
      const laps = Number(state.TimingData?.Lines?.[num]?.NumberOfLaps) || 0;
      if (i === 0) { cur.length = 0; cur.lap = laps + 1; } // a new lap started
      cur[i] = val;
      if (i === 2 && cur[0] > 0 && cur[1] > 0) {
        // The count of laps can come after sector 3: then it's still the lap before's.
        const lap = Math.max(laps, cur.lap) || null;
        this.add({ t, s: this.key, k: 'sec', n: num, lap, s3: [cur[0], cur[1], cur[2]] }, out);
        cur.length = 0;
      }
    }
  }

  // Call after `item` has been applied to `state`. Returns the entries it added.
  observe(item, state) {
    const out = [];
    const key = sessionKey(state);
    if (item.kind === 'snap') {
      if (key !== this.key) this.reset(key);
      this.cur = {}; // sectors may have been missed: don't join what came before to what comes next
      // Baseline the lap counts so a reconnect mid-session doesn't log stale laps.
      for (const [num, l] of Object.entries(state.TimingData?.Lines || {})) {
        const n = Number(l?.NumberOfLaps) || 0;
        if (n > (this.laps[num] || 0)) this.laps[num] = n;
      }
      this.passes.see(item, state);
      for (const [num, l] of Object.entries(state.TimingData?.Lines || {})) {
        for (const [trap, sp] of Object.entries(l?.Speeds || {})) {
          const v = Number(sp?.Value);
          if (v > 0 && v > (this.speeds[num]?.[trap] || 0)) this.add({ t: item.t, s: this.key, k: 'spd', n: num, trap, v }, out);
        }
      }
      this.weather(item.t, state, out);
      return out;
    }
    if (item.topic === 'SessionInfo' && key !== this.key) this.reset(key);
    if (!this.key) return out;
    if (state.SessionInfo?.Type === 'Race') this.addPasses(this.passes.see(item, state), out);

    if (item.topic === 'TimingData') {
      for (const [num, upd] of Object.entries(item.data?.Lines || {})) {
        for (const [trap, sp] of Object.entries(upd?.Speeds || {})) {
          const v = Number(sp?.Value);
          if (v > 0 && v > (this.speeds[num]?.[trap] || 0)) this.add({ t: item.t, s: this.key, k: 'spd', n: num, trap, v }, out);
        }
        this.sectors(item.t, num, upd, state, out);
        if (upd?.NumberOfLaps == null) continue;
        const n = Number(upd.NumberOfLaps);
        if (!(n > (this.laps[num] || 0))) continue;
        this.laps[num] = n;
        const line = state.TimingData?.Lines?.[num];
        this.add({
          t: item.t, s: this.key, k: 'lap', n: num, lap: n,
          gap: parseGap(line), pos: Number(line?.Position) || null,
          time: line?.LastLapTime?.Value || null,
        }, out);
      }
    } else if (item.topic === 'PitLaneTimeCollection') {
      // { PitTimes: { "44": { RacingNumber, Duration: "22.6", Lap: "21" } } }: time in the pit lane.
      for (const [num, p] of Object.entries(item.data?.PitTimes || {})) {
        if (num === '_deleted' || !p?.Duration || !p?.Lap) continue;
        if (this.pits[`${num}|${Number(p.Lap)}`]) continue;
        this.add({ t: item.t, s: this.key, k: 'pit', n: num, lap: Number(p.Lap), dur: Number(p.Duration) }, out);
      }
    } else if (item.topic === 'WeatherData') {
      this.weather(item.t, state, out);
    } else if (item.topic === 'TrackStatus' && item.data?.Status) {
      this.add({ t: item.t, s: this.key, k: 'ts', status: String(item.data.Status), lap: this.leaderLap(state) }, out);
    }
    return out;
  }
}
