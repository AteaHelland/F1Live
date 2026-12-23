// Car telemetry of single laps, made comparable.
//
// F1 sends speed, throttle, brake, gear and RPM about four times a second, each sample stamped with
// its own clock ("Utc"), and no distance. A lap is the time between two crossings of the line; the
// distance is the speed added up over it, and laps are compared at the same share of that distance.
// Where samples are more than MAX_GAP apart nothing is known, and nothing is made up.
//
// The two clocks: timing arrives stamped with when it arrived, the samples with when they were taken
// (or thereabouts). How far they are apart is found per session: the timing gives every car's speed
// as it crosses the line (Speeds.FL), so the right offset is the one where the samples show that same
// speed at that moment. On Melbourne 2026 that is 2.55 s (race) and 2.65 s (qualifying), to within
// 1 km/h; when the samples arrived would have said 2.05 s, which is 40 m further down the track.
import fsp from 'node:fs/promises';
import { feedFiles, readLines } from './recorder.js';

export const MAX_GAP = 1500; // ms
const CAR = '"topic":"CarData"', TIMING = '"topic":"TimingData"';
const breathe = () => new Promise((r) => setImmediate(r));

export const medianOf = (a) => {
  if (!a.length) return null;
  const s = Float64Array.from(a).sort(), h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};

// A Map that forgets what was used longest ago.
export class Lru {
  constructor(max) { this.max = max; this.map = new Map(); }
  get(k) {
    if (!this.map.has(k)) return undefined;
    const v = this.map.get(k);
    this.map.delete(k); this.map.set(k, v);
    return v;
  }
  set(k, v) {
    this.map.delete(k); this.map.set(k, v);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return v;
  }
  delete(k) { this.map.delete(k); }
  get size() { return this.map.size; }
}

// ---------- the samples of a session ----------
// Every car's samples in plain number arrays: about 10 MB for a race. No car keeps more than
// MAX_SAMPLES (four hours at four a second): then the older half goes.
const MAX_SAMPLES = 60000, MAX_CARS = 40, MAX_PAIRS = 1500;
const MIN_PAIRS = 15, MAX_ERROR = 3; // km/h
const F = 5; // rpm, speed, gear, throttle, brake

export class CarStore {
  constructor(max = MAX_SAMPLES) { this.max = max; this.reset(null); }

  reset(key) {
    this.key = key;
    this.cars = new Map();
    this.arrivals = []; this.seen = 0; // [arrival, newest Utc] of the last few hundred items
    this.line = []; this.lines = 0;    // [car, time, km/h] at the finish line
    this.ends = new Map();             // car → [[time, lap time], …] as the lap times came in
    this.fit = null;
  }

  // Call for every CarData item (`t`: when it arrived).
  samples(t, data) {
    if (!Array.isArray(data?.Entries)) return;
    let newest = -Infinity;
    for (const e of data.Entries) {
      const utc = Date.parse(e?.Utc);
      if (Number.isNaN(utc)) continue;
      if (utc > newest) newest = utc;
      const cars = e.Cars || {};
      for (const n in cars) this.keep(n, utc, cars[n]);
    }
    if (newest > -Infinity) this.arrivals[this.seen++ % 400] = [t, newest];
  }

  // Call for TimingData: the speeds at the finish line, which come with the lap time.
  timing(t, data) {
    for (const [n, l] of Object.entries(data?.Lines || {})) {
      const v = Number(l?.Speeds?.FL?.Value);
      if (v > 60 && v < 450) this.line[this.lines++ % MAX_PAIRS] = [n, t, v];
      const time = l?.LastLapTime?.Value;
      if (!time || typeof time !== 'string') continue;
      let e = this.ends.get(n);
      if (!e) { if (this.ends.size >= MAX_CARS) continue; this.ends.set(n, e = []); }
      e.push([t, time]);
      if (e.length > 300) e.shift();
    }
  }

  // When a car crossed the line at the end of a lap: as its lap time came in. The count of laps, which
  // the history goes by, can be seconds later (in 76 laps of qualifying in Melbourne 2026, all slow ones).
  endOf(n, time, t) {
    let best = null;
    for (const [at, v] of this.ends.get(n) || []) if (v === time && at > t - 60000 && at < t + 10000 && !(Math.abs(at - t) >= Math.abs(best - t) && best != null)) best = at;
    return best;
  }

  keep(n, t, c) {
    if (!Array.isArray(c)) return;
    const rpm = Number(c[0]), speed = Number(c[1]), gear = Number(c[2]), thr = Number(c[3]), brake = Number(c[4]);
    // A car that sends nothing arrives as all zeroes: that's missing data, not a car standing still.
    if (!(speed >= 0 && speed < 500) || (speed === 0 && !(rpm > 0))) return;
    let car = this.cars.get(n);
    if (!car) {
      if (this.cars.size >= MAX_CARS) return;
      this.cars.set(n, car = { n: 0, t: new Float64Array(1024), v: new Float32Array(F * 1024) });
    }
    if (car.n && t <= car.t[car.n - 1]) return; // sent twice, or out of order
    if (car.n === this.max) {
      const half = this.max >> 1;
      car.t.copyWithin(0, half, car.n); car.v.copyWithin(0, F * half, F * car.n);
      car.n -= half;
    } else if (car.n === car.t.length) {
      const tt = new Float64Array(Math.min(this.max, car.n * 2)), v = new Float32Array(F * tt.length);
      tt.set(car.t); v.set(car.v);
      car.t = tt; car.v = v;
    }
    const at = F * car.n;
    car.t[car.n++] = t;
    car.v[at] = rpm > 0 && rpm < 20000 ? rpm : NaN;
    car.v[at + 1] = speed;
    car.v[at + 2] = gear >= 0 && gear <= 9 ? gear : NaN;
    car.v[at + 3] = thr >= 0 && thr <= 100 ? thr : NaN; // 104 is what F1 sends when it doesn't know
    car.v[at + 4] = brake > 0 ? 1 : 0;
  }

  // First sample of a car at or after `t` (the samples' own clock).
  from(car, t) { let lo = 0, hi = car.n; while (lo < hi) { const m = (lo + hi) >> 1; if (car.t[m] < t) lo = m + 1; else hi = m; } return lo; }

  speedAt(n, t) {
    const car = this.cars.get(n);
    if (!car) return null;
    const i = this.from(car, t);
    if (!i || i >= car.n || car.t[i] - car.t[i - 1] > MAX_GAP) return null;
    const a = car.v[F * (i - 1) + 1], b = car.v[F * i + 1];
    return a + ((b - a) * (t - car.t[i - 1])) / (car.t[i] - car.t[i - 1]);
  }

  // How far the feed's clock is ahead of the samples': { offsetMs, source, pairs, errorKmh }, or null
  // without samples. Worked out again as a session goes on and more cars cross the line.
  clock() {
    if (!this.seen) return null;
    if (this.fit && this.lines - this.fit.lines < 20 && (this.fit.clock.source !== 'arrival' || this.seen - this.fit.seen < 50)) return this.fit.clock;
    const arrival = Math.round(medianOf(this.arrivals.map(([a, u]) => a - u)));
    let clock = { offsetMs: arrival, source: 'arrival', pairs: 0, errorKmh: null };
    const step = Math.max(1, Math.floor(this.line.length / 400)), pairs = this.line.filter((_, i) => i % step === 0);
    const at = (offset) => {
      const err = [];
      for (const [n, t, v] of pairs) { const s = this.speedAt(n, t - offset); if (s != null) err.push(Math.abs(s - v)); }
      return { offset, n: err.length, err: err.length < MIN_PAIRS ? Infinity : medianOf(err) };
    };
    if (pairs.length >= MIN_PAIRS) {
      const tried = [];
      for (let o = -1000; o <= 6000; o += 50) tried.push(at(o));
      let best = tried.reduce((a, b) => (b.err < a.err ? b : a));
      const usual = medianOf(tried.map((x) => x.err).filter(Number.isFinite));
      for (let o = best.offset - 40; o <= best.offset + 40; o += 10) { const x = at(o); if (x.err < best.err) best = x; }
      // Only a clear match counts, not the least bad of a lot of bad ones.
      if (best.err <= MAX_ERROR && best.err < usual * 0.35) clock = { offsetMs: best.offset, source: 'finish-line speeds', pairs: best.n, errorKmh: Math.round(best.err * 100) / 100 };
    }
    this.fit = { lines: this.lines, seen: this.seen, clock };
    return clock;
  }

  // Samples of one car between two moments on the feed's clock: [t, rpm, speed, gear, throttle, brake].
  between(n, from, to) {
    const car = this.cars.get(n), clock = car && this.clock();
    if (!clock) return [];
    const out = [];
    for (let i = this.from(car, from - clock.offsetMs), end = this.from(car, to - clock.offsetMs); i < end; i++) out.push([car.t[i] + clock.offsetMs, ...car.v.subarray(F * i, F * i + F)]);
    return out;
  }

  // The share of a lap there is data for (0 to 1).
  covered(n, from, to) {
    const car = this.cars.get(n), clock = car && this.clock();
    if (!clock || !(to > from)) return 0;
    from -= clock.offsetMs; to -= clock.offsetMs;
    let sum = 0;
    for (let i = Math.max(1, this.from(car, from)); i < car.n && car.t[i - 1] < to; i++) {
      if (car.t[i] - car.t[i - 1] <= MAX_GAP) sum += Math.max(0, Math.min(to, car.t[i]) - Math.max(from, car.t[i - 1]));
    }
    return Math.min(1, sum / (to - from));
  }
}

// ---------- the session that is on ----------
// Fed from the live feed, so comparing works without reading a growing recording over and over, with
// recording off, and in demo mode. It begins when the server does; what came before is in the recording.
export class LiveTelemetry extends CarStore {
  see(item, key) {
    if (key !== this.key) this.reset(key);
    if (!key || item.kind !== 'u') return;
    if (item.topic === 'CarData') this.samples(item.t, item.data);
    else if (item.topic === 'TimingData') this.timing(item.t, item.data);
  }
}

// ---------- recordings ----------
export class RecordedTelemetry {
  constructor({ archive, keep = 4 }) {
    this.archive = archive;
    this.stores = new Lru(keep); // id → { size, at, store }
    this.turn = Promise.resolve();
  }

  forget(id) { this.stores.delete(id); }

  // The samples of a recorded session, or null without a recording. Read once; one still growing is
  // read again at most every 20 seconds, and only when `enough(store)` says something is missing.
  async store(id, enough = () => false) {
    const { abs } = this.archive.resolve(id);
    const files = await feedFiles(abs);
    let size = 0;
    for (const f of files) size += (await fsp.stat(f).catch(() => ({ size: 0 }))).size;
    if (!size) return null;
    const good = () => { const c = this.stores.get(id); return c && (c.size === size || Date.now() - c.at < 20000 || enough(c.store)) ? c.store : null; };
    if (good()) return good();
    // One recording at a time; whoever asks for the same one meanwhile finds it done.
    const run = this.turn.then(async () => {
      if (good()) return good();
      const store = await readStore(files);
      this.stores.set(id, { size, at: Date.now(), store });
      return store;
    });
    this.turn = run.catch(() => {});
    return run;
  }
}

export async function readStore(files) {
  const store = new CarStore();
  let n = 0;
  for (const f of files) {
    for (const line of await readLines(f)) {
      if (++n % 1000 === 0) await breathe();
      const head = line.slice(0, 80);
      const car = head.includes(CAR);
      if (!car && !(head.includes(TIMING) && (line.includes('"FL":{"Value":"') || line.includes('"LastLapTime":{"Value":"')))) continue;
      let item;
      try { item = JSON.parse(line); } catch { continue; }
      if (typeof item?.t !== 'number') continue;
      if (car) store.samples(item.t, item.data); else store.timing(item.t, item.data);
    }
  }
  return store;
}

// ---------- one lap ----------
// Samples on the feed's clock, in order, plus the lap's end and official time → the lap as pieces
// between samples, with the distance driven at each. Samples just outside the lap give the values at
// its ends. `length` (m) is the lap's, when known from complete ones: what a hole in the data must
// have covered then follows from the rest.
export function shapeLap(samples, tEnd, secs, length = null) {
  const dur = secs * 1000, t0 = tEnd - dur;
  const near = samples.filter((s) => s[0] > t0 - MAX_GAP && s[0] < tEnd + MAX_GAP);
  const i0 = near.findIndex((s) => s[0] >= t0);
  let i1 = near.length - 1;
  while (i1 >= 0 && near[i1][0] > tEnd) i1--;
  if (i0 < 0 || i1 - i0 < 9) return null;
  // Points in time (ms since the lap began), cut to the lap. At its ends the values are read off
  // between the samples on either side, if they're close enough together.
  const edge = (a, b, at) => {
    const k = (at - a[0]) / (b[0] - a[0]), by = k < 0.5 ? a : b;
    return [at - t0, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k, by[3], a[4] + (b[4] - a[4]) * k, by[5]];
  };
  const pts = near.slice(i0, i1 + 1).map((s) => [s[0] - t0, ...s.slice(1)]);
  if (pts[0][0] > 0 && i0 > 0 && near[i0][0] - near[i0 - 1][0] <= MAX_GAP) pts.unshift(edge(near[i0 - 1], near[i0], t0));
  if (pts[pts.length - 1][0] < dur && i1 < near.length - 1 && near[i1 + 1][0] - near[i1][0] <= MAX_GAP) pts.push(edge(near[i1], near[i1 + 1], tEnd));

  // Pieces between points; the ones with nothing measured in them are holes.
  const segs = [], end = pts[pts.length - 1];
  if (pts[0][0] > 0) segs.push({ a: 0, b: pts[0][0], hole: true, v: pts[0][2] });
  for (let i = 1; i < pts.length; i++) segs.push({ a: pts[i - 1][0], b: pts[i][0], p: pts[i - 1], q: pts[i], hole: pts[i][0] - pts[i - 1][0] > MAX_GAP, v: (pts[i - 1][2] + pts[i][2]) / 2 });
  if (end[0] < dur) segs.push({ a: end[0], b: dur, hole: true, v: end[2] });
  let driven = 0, guess = 0, held = 0;
  for (const s of segs) {
    s.d = (s.v / 3.6) * ((s.b - s.a) / 1000);
    if (s.hole) { guess += s.d; held += s.b - s.a; } else driven += s.d;
  }
  if (guess > 0 && length > driven) {
    // Only if it comes out at a speed a car can do.
    const kmh = ((length - driven) / (held / 1000)) * 3.6;
    if (kmh > 20 && kmh < 380) for (const s of segs) if (s.hole) s.d *= (length - driven) / guess;
  }
  let at = 0;
  for (const s of segs) { s.from = at; at += s.d; s.to = at; }
  if (!(at > 0)) return null;
  const steps = [];
  for (let i = i0 + 1; i <= i1; i++) steps.push(near[i][0] - near[i - 1][0]);
  return { segs, total: at, secs, complete: held === 0, samples: i1 - i0 + 1, medianGapMs: Math.round(medianOf(steps)), coverage: Math.max(0, 1 - held / dur) };
}

const mix = (a, b, k) => { const v = a + (b - a) * k; return Number.isFinite(v) ? v : null; };
const to = (v, d) => (v == null ? null : Math.round(v * d) / d);

// How far into the lap a car is `t` seconds after the start of it (m), or null in a hole.
export function distanceAt(lap, t) {
  const s = lap.segs.find((x) => x.b >= t * 1000);
  if (!s || s.hole) return null;
  const T = (s.b - s.a) / 1000, x = Math.max(0, t - s.a / 1000), v0 = s.p[2] / 3.6, v1 = s.q[2] / 3.6;
  return s.from + (T > 0 ? v0 * x + ((v1 - v0) / T / 2) * x * x : 0);
}

// The sector lines are the same two places on the track for everyone, and F1 times them to the
// thousandth. So laps are lined up there as well as at the finish: the small errors of adding up
// speeds can't grow over the lap, and the delta at each line is F1's own. Laps: [{ lap, s }] →
// for each the [distance, share of the lap] pairs that do it, or null when that can't be done.
export function lineUp(laps) {
  const marks = laps.map(({ lap, s }) => {
    if (!lap || !s) return null;
    const a = distanceAt(lap, s[0]), b = distanceAt(lap, s[0] + s[1]);
    return a > 0 && b > a && b < lap.total ? [a, b] : null;
  });
  const shares = marks.map((m, i) => m && m.map((d) => d / laps[i].lap.total));
  const good = shares.filter(Boolean);
  if (good.length < 2) return laps.map(() => null);
  const at = [medianOf(good.map((x) => x[0])), medianOf(good.map((x) => x[1]))];
  // All or none: one lap lined up in another way than the rest would be off against each of them.
  if (shares.some((x, i) => laps[i].lap && (!x || Math.abs(x[0] - at[0]) > 0.02 || Math.abs(x[1] - at[1]) > 0.02))) return laps.map(() => null);
  return marks.map((m, i) => m && [[0, 0], [m[0], at[0]], [m[1], at[1]], [laps[i].lap.total, 1]]);
}

// The lap at `points` equal steps of it: arrays of values, and the time (s) at each. Steps are equal
// in distance, or as `marks` (from lineUp) say.
export function resample(lap, points, marks = null) {
  const out = { speed: [], throttle: [], brake: [], gear: [], rpm: [], time: [] };
  const line = marks || [[0, 0], [lap.total, 1]];
  let i = 0, m = 1;
  for (let n = 0; n < points; n++) {
    const p = n / (points - 1);
    while (m < line.length - 1 && line[m][1] < p) m++;
    const [d0, p0] = line[m - 1], [d1, p1] = line[m];
    const d = d0 + ((d1 - d0) * (p - p0)) / (p1 - p0);
    while (i < lap.segs.length - 1 && lap.segs[i].to < d) i++;
    const s = lap.segs[i];
    if (s.hole) { for (const k in out) out[k].push(null); continue; }
    // Speed goes evenly from one sample to the next, so the distance is a parabola of the time.
    const T = (s.b - s.a) / 1000, v0 = s.p[2] / 3.6, v1 = s.q[2] / 3.6, acc = T > 0 ? (v1 - v0) / T : 0;
    const x = Math.min(Math.max(0, d - s.from), s.d);
    const root = v0 + Math.sqrt(Math.max(0, v0 * v0 + 2 * acc * x));
    const tau = root > 0 ? Math.min(T, (2 * x) / root) : 0;
    const k = T > 0 ? tau / T : 0, by = k < 0.5 ? s.p : s.q;
    out.speed.push(to(mix(s.p[2], s.q[2], k), 10));
    out.throttle.push(to(mix(s.p[4], s.q[4], k), 1));
    out.rpm.push(to(mix(s.p[1], s.q[1], k), 1));
    out.brake.push(by[5]);
    out.gear.push(Number.isFinite(by[3]) ? by[3] : null);
    out.time.push(s.a / 1000 + tau);
  }
  return out;
}

// Seconds behind the reference at each step (+ = behind). Both start together, and the end is the
// difference in official lap time whatever the samples say.
export function deltaOf(time, secs, refTime, refSecs) {
  const d = time.map((t, i) => (t == null || refTime[i] == null ? null : to(t - refTime[i], 1000)));
  d[0] = 0;
  d[d.length - 1] = to(secs - refSecs, 1000);
  return d;
}
