// Per-session history the live feed doesn't keep for us: each driver's gap to the leader
// at the end of every lap (race trace), the three sector times of every completed lap,
// weather samples, track-status changes, pit stops, each driver's best speed at every speed
// trap, and F1's overtake log with whether the timing shows the driver gaining a place then.
// Only the current session is kept; it starts over when a new session begins.
import { sessionKey } from '../public/merge.js';

const MAX_ENTRIES = 9000;
// An overtake F1 logs should show up as a gained place within this long on either side.
const OT_MS = 15000;

// "+1.234" → 1.234; leader → 0; lapped ("1L") or unknown → null.
export function parseGap(line) {
  if (!line) return null;
  if (String(line.Position) === '1') return 0;
  const m = /^\+?(\d+(?:\.\d+)?)$/.exec(String(line.GapToLeader ?? '').trim());
  return m ? Number(m[1]) : null;
}

export class History {
  constructor(saved) {
    this.key = saved?.key || null;
    this.entries = Array.isArray(saved?.entries) ? saved.entries : [];
    this.laps = {};
    this.pits = {};
    this.speeds = {};
    this.cur = {}; // sectors of each driver's lap in progress
    this.resetOvertakes();
    for (const e of this.entries) this.track(e);
  }

  // Keep the lookup tables in step with the entries.
  track(e) {
    if (e.k === 'lap') this.laps[e.n] = Math.max(this.laps[e.n] || 0, e.lap);
    else if (e.k === 'pit') this.pits[`${e.n}|${e.lap}`] = true;
    else if (e.k === 'ot') this.otSeen.add(`${e.n}|${e.t}`);
    else if (e.k === 'spd') {
      const b = (this.speeds[e.n] ||= {});
      b[e.trap] = Math.max(b[e.trap] || 0, e.v);
    }
  }

  resetOvertakes() {
    this.pos = {};        // position last seen
    this.gains = {};      // when each driver gained places lately
    this.watchedFrom = null;
    this.otSeen = new Set();
    this.otPending = [];
  }

  toJSON() { return { key: this.key, entries: this.entries }; }

  reset(key) {
    this.key = key;
    this.entries = [];
    this.laps = {};
    this.pits = {};
    this.speeds = {};
    this.cur = {};
    this.resetOvertakes();
  }

  // What F1's OvertakeSeries counts isn't documented, so each entry is held against the timing:
  // did that driver gain a place around then? ok = yes/no, null when we weren't watching.
  overtakes(item, out) {
    if (item.topic === 'TimingData') {
      this.watchedFrom ??= item.t;
      for (const [num, l] of Object.entries(item.data?.Lines || {})) {
        const p = Number(l?.Position);
        if (!(p > 0)) continue;
        if (this.pos[num] && p < this.pos[num]) (this.gains[num] ||= []).push(item.t);
        this.pos[num] = p;
      }
    } else if (item.topic === 'OvertakeSeries') {
      for (const [num, list] of Object.entries(item.data?.Overtakes || {})) {
        if (!list || typeof list !== 'object' || num === '_deleted') continue;
        for (const o of Object.values(list)) {
          const t = Date.parse(o?.Timestamp);
          if (Number.isNaN(t) || this.otSeen.has(`${num}|${t}`)) continue;
          this.otSeen.add(`${num}|${t}`);
          this.otPending.push({ t, n: num, c: Number(o.count) || 1 });
        }
      }
    }
    if (this.otPending.length && item.t - this.otPending[0].t > OT_MS) this.settle(item.t, out);
  }

  // Judge the overtakes whose time is up (all of them without `now`).
  settle(now = Infinity, out = []) {
    const wait = [];
    for (const p of this.otPending) {
      if (now - p.t <= OT_MS) { wait.push(p); continue; }
      const ok = this.watchedFrom == null || p.t - OT_MS < this.watchedFrom ? null
        : (this.gains[p.n] || []).some((g) => Math.abs(g - p.t) <= OT_MS);
      this.add({ t: p.t, s: this.key, k: 'ot', n: p.n, c: p.c, ok }, out);
    }
    this.otPending = wait;
    return out;
  }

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
  // Updates without a Value (only best-time flags) or with an empty one (clearing) are skipped.
  sectors(t, num, upd, state, out) {
    const secs = upd?.Sectors;
    if (!secs || typeof secs !== 'object') return;
    const cur = (this.cur[num] ||= []);
    const entries = Array.isArray(secs) ? secs.map((v, i) => [String(i), v]) : Object.entries(secs);
    for (const [k, v] of entries.sort((a, b) => Number(a[0]) - Number(b[0]))) {
      const val = Number(v?.Value);
      if (!v?.Value || !(val > 0)) continue;
      const i = Number(k);
      if (i === 0) { cur.length = 0; } // a new lap started
      cur[i] = val;
      if (i === 2 && cur[0] > 0 && cur[1] > 0) {
        const lap = Number(state.TimingData?.Lines?.[num]?.NumberOfLaps) || null;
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
      // Baseline the lap counts so a reconnect mid-session doesn't log stale laps.
      this.watchedFrom = state.TimingData ? item.t : null;
      this.pos = {};
      for (const [num, l] of Object.entries(state.TimingData?.Lines || {})) {
        const n = Number(l?.NumberOfLaps) || 0;
        if (n > (this.laps[num] || 0)) this.laps[num] = n;
        if (Number(l?.Position) > 0) this.pos[num] = Number(l.Position);
      }
      if (state.OvertakeSeries) this.overtakes({ t: item.t, topic: 'OvertakeSeries', data: state.OvertakeSeries }, out);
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
    this.overtakes(item, out);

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
