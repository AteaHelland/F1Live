// Clean laps and stint pace, shared by the page, the strategy engine and the history. Pure: works on
// a state and a list of history entries ({ k: 'lap' | 'pit' | 'ts' … }, see lib/history.js).
import { list, stintRanges } from './merge.js';

export const NEUTRAL = ['4', '5', '6', '7']; // safety car, red flag, VSC, VSC ending
const SLOW = 1.07; // a lap this much over the stint's median is traffic, a mistake or a cool-down lap

// "1:23.456" → 83.456; anything else → null.
export function parseLap(v) {
  const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(String(v || '').trim());
  return m ? Number(m[1] || 0) * 60 + Number(m[2]) : null;
}

export function median(values) {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!s.length) return null;
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
}

// The middle value when each counts for its weight: [[value, weight], …].
export function weightedMedian(pairs) {
  const s = pairs.filter(([v, w]) => Number.isFinite(v) && w > 0).sort((a, b) => a[0] - b[0]);
  const half = s.reduce((n, [, w]) => n + w, 0) / 2;
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    sum += s[i][1];
    if (sum > half) return s[i][0];
    if (sum === half) return i + 1 < s.length ? (s[i][0] + s[i + 1][0]) / 2 : s[i][0];
  }
  return null;
}

// A straight line through [[x, y], …] that a few odd points can't pull away (Theil–Sen: the median
// of the slopes between all pairs). r2 is how much of the variation the line explains (0 to 1),
// mad the typical distance from it.
export function fitTrend(points) {
  const p = points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  const slopes = [];
  for (let i = 0; i < p.length; i++) {
    for (let j = i + 1; j < p.length; j++) if (p[j][0] !== p[i][0]) slopes.push((p[j][1] - p[i][1]) / (p[j][0] - p[i][0]));
  }
  if (!slopes.length) return null;
  const slope = median(slopes);
  const intercept = median(p.map(([x, y]) => y - slope * x));
  const mean = p.reduce((a, [, y]) => a + y, 0) / p.length;
  let res = 0, tot = 0;
  for (const [x, y] of p) { res += (y - intercept - slope * x) ** 2; tot += (y - mean) ** 2; }
  return { slope, intercept, n: p.length, r2: tot > 0 ? Math.max(0, 1 - res / tot) : 0, mad: median(p.map(([x, y]) => Math.abs(y - intercept - slope * x))) };
}

// Laps (by the leader's count) touched by a safety car, VSC or red flag, and the one after each.
export function neutralLaps(entries) {
  const out = new Set();
  const mark = (a, b) => { for (let k = a; k <= b + 1; k++) out.add(k); };
  let cur = '1', from = 0;
  for (const e of entries) {
    if (e.k !== 'ts') continue;
    if (NEUTRAL.includes(cur)) mark(from, e.lap || from);
    cur = e.status; from = e.lap || 0;
  }
  if (NEUTRAL.includes(cur)) mark(from, 999);
  return out;
}

// When the race or session was neutralised: [[from, to], …] in feed time.
export function neutralTimes(entries) {
  const out = [];
  let from = null;
  for (const e of entries) {
    if (e.k !== 'ts') continue;
    const on = NEUTRAL.includes(String(e.status));
    if (on && from == null) from = e.t;
    if (!on && from != null) { out.push([from, e.t]); from = null; }
  }
  if (from != null) out.push([from, Infinity]);
  return out;
}

// The laps each stint covers; a lap's tyre age is lap + startAge. `laps` is the car's last lap, `pits`
// the laps it came in on. In a race the counts add up; elsewhere F1 leaves out the lap that begins as
// the car first leaves its garage, and sometimes another, so the ends are set to where it came in.
export function lapStints(stints, laps, pits, race) {
  const ranges = stintRanges(stints), sets = list(stints);
  const start = (i) => Number(sets[i]?.StartLaps) || 0;
  if (race) return ranges.map((r, i) => ({ ...r, startAge: start(i) - r.from }));
  const sum = ranges.length ? ranges[ranges.length - 1].to : 0;
  let at = laps > sum ? 1 : 0;
  return ranges.map((r, i) => {
    let end = at + (r.to - r.from);
    if (i === ranges.length - 1) end = Math.max(end, laps);
    else if (end === at || !pits?.has(end)) end = [1, 2].map((k) => end + k).find((l) => pits?.has(l)) ?? end;
    const out = { ...r, from: i ? at : 0, to: end, startAge: start(i) - at };
    at = end;
    return out;
  });
}

// Laps each driver came in at the end of: car → Set of laps.
export function pitLapsOf(entries) {
  const out = {};
  for (const e of entries) if (e.k === 'pit') (out[e.n] ||= new Set()).add(e.lap);
  return out;
}

const entriesOf = (history) => (Array.isArray(history) ? history : history?.entries || []);
const raceOf = (state, race) => race ?? state?.SessionInfo?.Type === 'Race';

// The clean laps of every stint with at least three of them:
//   [{ num, stint, compound, fresh, from, to, startAge, raw, laps: [{ lap, t, age }] }]
// Left out: lap 1, out and in laps around pit stops, laps under SC, VSC or red flag, and laps more
// than 7% slower than the driver's median in that stint. `age` is the laps the set has done at the
// end of that lap, the ones before this session included. `raw` holds every time before the 7% cut.
export function cleanLaps(state, history, { race } = {}) {
  const h = entriesOf(history);
  const app = state?.TimingAppData?.Lines || {};
  race = raceOf(state, race);
  const dirty = neutralLaps(h), pits = pitLapsOf(h);
  const laps = {};
  for (const e of h) if (e.k === 'lap' && e.time) (laps[e.n] ||= []).push(e);
  const out = [];
  for (const [num, ls] of Object.entries(laps)) {
    const ranges = stintRanges(app[num]?.Stints), sets = list(app[num]?.Stints);
    ranges.forEach((r, si) => {
      const pts = ls.filter((e) => {
        if (!(e.lap > r.from && e.lap <= r.to)) return false;
        if (race && e.lap <= 1) return false;
        if (e.lap === r.from + 1) return false; // out lap
        if (si < ranges.length - 1 && e.lap === r.to) return false; // in lap
        if (pits[num]?.has(e.lap) || pits[num]?.has(e.lap - 1)) return false;
        return !(race && dirty.has(e.lap));
      }).map((e) => ({ lap: e.lap, t: parseLap(e.time) })).filter((p) => p.t > 0);
      if (pts.length < 3) return;
      const raw = pts.map((p) => p.t).sort((a, b) => a - b);
      const limit = raw[Math.floor(raw.length / 2)] * SLOW;
      const startAge = Number(sets[si]?.StartLaps) || 0;
      const good = pts.filter((p) => p.t <= limit).map((p) => ({ ...p, age: p.lap - r.from + startAge }));
      if (good.length < 3) return;
      out.push({ num, stint: si + 1, compound: r.compound, fresh: r.fresh, from: r.from, to: r.to, startAge, raw, laps: good });
    });
  }
  return out;
}

// Average, best and drift (s per lap) of every stint, as the stint pace card shows them.
export function cleanStints(state, history, opts) {
  return cleanLaps(state, history, opts).map((s) => {
    const pts = s.laps, n = pts.length;
    const avg = pts.reduce((a, p) => a + p.t, 0) / n;
    let slope = null;
    if (n >= 4) {
      const mx = pts.reduce((a, p) => a + p.lap, 0) / n;
      let num = 0, den = 0;
      for (const p of pts) { num += (p.lap - mx) * (p.t - avg); den += (p.lap - mx) ** 2; }
      slope = den ? num / den : null;
    }
    return { num: s.num, stint: s.stint, compound: s.compound, fresh: s.fresh, laps: n, of: s.to - s.from, avg, best: s.raw[0], slope };
  });
}
