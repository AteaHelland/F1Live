// Race strategy worked out from the laps driven so far. Pure and without randomness: the same input
// always gives the same answer. The page runs it on what is on screen, so it follows the broadcast
// delay and replays; the server runs it for /api/strategy.
//
// Everything here is an estimate, never F1's own. One lap is modelled as
//   base (the driver's pace) + offset (the compound's) + deg × age of the tyres − fuel × lap
// with the numbers read from clean laps of the whole field in this session, starting from typical ones. What it can't know is in LIMITATIONS.
import { list, stintRanges } from './merge.js';
import { NEUTRAL, cleanLaps, fitTrend, median, neutralTimes, parseLap, weightedMedian } from './stints.js';
import { penaltiesOf } from './racecontrol.js';

// Rough time lost to a green-flag pit stop, by circuit.
export const PIT_LOSS = [
  ['sakhir', 23], ['bahrain', 23], ['jeddah', 20], ['melbourne', 19], ['albert park', 19], ['suzuka', 22],
  ['shanghai', 23], ['miami', 20], ['monte carlo', 20], ['monaco', 20], ['catalunya', 22], ['barcelona', 22],
  ['montreal', 19], ['spielberg', 20], ['silverstone', 21], ['spa', 21], ['hungaroring', 21], ['zandvoort', 20],
  ['monza', 24], ['madr', 22], ['baku', 21], ['singapore', 28], ['marina bay', 28], ['austin', 21],
  ['mexico', 22], ['interlagos', 21], ['sao paulo', 21], ['las vegas', 21], ['lusail', 25], ['yas', 22],
];
export function pitLossFor(state, manual = 0) {
  if (manual) return { secs: manual, source: 'set by you' };
  const c = state?.SessionInfo?.Meeting;
  const n = String(c?.Circuit?.ShortName || c?.Location || '').toLowerCase();
  const hit = n && PIT_LOSS.find(([k]) => n.includes(k));
  return hit ? { secs: hit[1], source: 'typical for this circuit' } : { secs: 22, source: 'default' };
}
// What a stop costs while the field is slowed, as a share of a green-flag stop.
export const NEUTRAL_LOSS = { sc: 0.55, vsc: 0.65 };

const DRY = ['SOFT', 'MEDIUM', 'HARD'], WET = ['INTERMEDIATE', 'WET'];
// Where the model starts from, and what counts for compounds nobody has run enough: seconds off the
// soft when new, and lost per lap.
const TYPICAL = { SOFT: { offset: 0, deg: 0.12 }, MEDIUM: { offset: 0.6, deg: 0.06 }, HARD: { offset: 1.1, deg: 0.04 } };
const KG = 0.03;            // s a lap for every kilo of fuel
// Fuel for a race: about 110 kg, and about 70 since the 2026 engines get half their power from the battery.
const fuelFor = (year) => (year >= 2026 ? 70 : 110);
const SPRINT_SHARE = 3.05;  // a race is about three sprints long
const MIN_STINT = 5;        // laps
const OUT_LAP = 0.6;        // s lost on cold tyres in the first lap after a stop
const WINDOW_S = 1.5;       // the window: stop laps this close to the best
const TOSS_UP = 3;         // s: plans this close can't be told apart
const UNDER_LAPS = 3;       // how long the other car may take to answer a stop
const NEAR_S = 25;          // cars further apart than this don't race each other for an undercut
const OVER = ['Finished', 'Finalised', 'Ends'];

export const LIMITATIONS = [
  'Traffic and track position aren\'t modelled: a car stuck behind another is slower than shown here, and a stop that puts it there costs more.',
  'Tyres are taken to lose the same time every lap; a sudden drop-off at the end of their life isn\'t.',
  'Which sets of tyres a team has left isn\'t known. New sets are assumed.',
  'Battery use, engine modes and lift-and-coast aren\'t in the data.',
  'Special tyre rules at single events (such as a compulsory second stop) aren\'t taken into account.',
  'Safety cars, rain, damage and retirements still to come can\'t be foreseen.',
];

const NO_MORE = 'No safety cars, VSCs or red flags from here on; each one makes the race longer';
const num = (v) => { const m = /^\+?(\d+(?:\.\d+)?)$/.exec(String(v ?? '').trim()); return m ? Number(m[1]) : null; };
const round = (v, d = 3) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
const cap = (c) => c.charAt(0) + c.slice(1).toLowerCase();

// ---------- the race as it stood ----------
// The state and the entries as they were when `driver` finished lap `atLap`. A saved session's state
// is the one at the end, so the later stints, laps and gaps are taken away again.
function rewind(state, entries, driver, atLap) {
  const own = entries.find((e) => e.k === 'lap' && e.n === driver && e.lap === atLap);
  if (!own) return null;
  const past = entries.filter((e) => e.t <= own.t);
  const last = {};
  for (const e of past) if (e.k === 'lap') last[e.n] = e;
  let track = '1';
  for (const e of past) if (e.k === 'ts') track = String(e.status);
  // Most laps first, then who got there first.
  const order = Object.values(last).sort((a, b) => b.lap - a.lap || a.t - b.t).map((e) => e.n);
  const Lines = {}, App = {};
  for (const [n, l] of Object.entries(state.TimingData?.Lines || {})) {
    if (!l || typeof l !== 'object') continue;
    const e = last[n], ended = Boolean(l.Retired || l.Stopped);
    Lines[n] = {
      Position: e ? String(order.indexOf(n) + 1) : '', GapToLeader: e?.gap != null ? `+${e.gap}` : '', NumberOfLaps: e?.lap || 0,
      Retired: ended && (!e || own.t - e.t > 240000), // no lap for minutes: out by then
    };
    const sets = list(state.TimingAppData?.Lines?.[n]?.Stints), kept = [];
    stintRanges(sets).forEach((r, i) => {
      const laps = (e?.lap || 0) - r.from;
      if (laps > 0 || (i === 0 && !kept.length)) kept.push({ ...sets[i], TotalLaps: (Number(sets[i].StartLaps) || 0) + Math.max(0, Math.min(laps, r.to - r.from)) });
    });
    App[n] = { Stints: kept };
  }
  const messages = list(state.RaceControlMessages?.Messages).filter((m) => {
    const t = Date.parse(/Z$/.test(m?.Utc) ? m.Utc : `${m?.Utc}Z`);
    return !(t > own.t);
  });
  return {
    entries: past,
    state: {
      ...state, SessionStatus: { Status: 'Started' }, TrackStatus: { Status: track }, RaceControlMessages: { Messages: messages },
      TimingData: { ...state.TimingData, Lines }, TimingAppData: { Lines: App },
    },
  };
}

// ---------- what the laps say ----------
// Every clean lap of the field is taken apart into
//   the driver + the lap of the race + the compound's offset + its degradation × the tyre's age
// and a bit for every stint (one car nursed its tyres, another sat in traffic), all at once. The lap of the race takes in whatever everyone felt alike: fuel burning off, a track
// getting quicker, wind. So tyres are only judged by cars on tyres of different ages in the same lap,
// and while nobody has stopped yet the laps say little about them. The typical values above are where
// it starts from; the laps pull it away from there as far as they are worth.
// Known by heart before the race: how far off the typical values may be (one standard deviation).
const PRIOR = { deg: 0.04, offset: 0.4, stint: 0.3 };
// A lap differs this much from what it should be, counted high because a car stuck in traffic is off
// for many laps in a row, not at random each time.
const LAP_NOISE = 0.8;
const ENOUGH = 1 / 3; // of what isn't known beforehand, for a compound to count as known from this session

function compoundModel(stints, fuel) {
  const obs = [], drivers = new Map(), laps = new Map(), n = {}, sets = {}, r2 = {};
  let own = 0;
  for (const c of DRY) { n[c] = 0; sets[c] = 0; r2[c] = []; }
  for (const s of stints) {
    if (!DRY.includes(s.compound)) continue;
    n[s.compound] += s.laps.length; sets[s.compound]++;
    if (!drivers.has(s.num)) drivers.set(s.num, drivers.size);
    if (s.laps.length >= 4) r2[s.compound].push([fitTrend(s.laps.map((p) => [p.age, p.t + fuel * p.lap]))?.r2, s.laps.length]);
    for (const p of s.laps) {
      if (!laps.has(p.lap)) laps.set(p.lap, laps.size);
      obs.push({ d: s.num, s: own, lap: p.lap, c: s.compound, age: p.age, y: p.t + fuel * p.lap });
    }
    own++;
  }
  const reference = [...DRY].sort((a, b) => n[b] - n[a])[0] || 'MEDIUM';
  const others = DRY.filter((c) => c !== reference);
  const D = drivers.size, L = laps.size, base = D + L + own, size = base + others.length + DRY.length;
  const prior = new Float64Array(size), weight = new Float64Array(size).fill(1e-4); // driver and lap: anything goes
  const atOffset = (c) => base + others.indexOf(c), atDeg = (c) => base + others.length + DRY.indexOf(c);
  weight.fill(1 / PRIOR.stint ** 2, D + L, base);
  for (const c of others) { prior[atOffset(c)] = TYPICAL[c].offset - TYPICAL[reference].offset; weight[atOffset(c)] = 1 / PRIOR.offset ** 2; }
  for (const c of DRY) { prior[atDeg(c)] = TYPICAL[c].deg; weight[atDeg(c)] = 1 / PRIOR.deg ** 2; }
  const mean = obs.length ? median(obs.map((o) => o.y)) : 0;
  const rows = obs.map((o) => {
    const row = [[drivers.get(o.d), 1], [D + laps.get(o.lap), 1], [D + L + o.s, 1], [atDeg(o.c), o.age]];
    if (o.c !== reference) row.push([atOffset(o.c), 1]);
    return row;
  });
  // Least squares, a few times over: laps far off the last answer count for less.
  let x = prior, chol = null;
  for (let round2 = 0; round2 < 5; round2++) {
    const A = Array.from({ length: size }, () => new Float64Array(size)), b = new Float64Array(size);
    for (let i = 0; i < size; i++) { A[i][i] = weight[i]; b[i] = weight[i] * prior[i]; }
    rows.forEach((row, k) => {
      const y = obs[k].y - mean;
      const off = round2 ? Math.abs(row.reduce((a, [i, v]) => a + v * x[i], 0) - y) : 0;
      const w = (off > 0.8 ? 0.8 / off : 1) / LAP_NOISE ** 2;
      for (const [i, v] of row) { b[i] += w * v * y; for (const [j, u] of row) A[i][j] += w * v * u; }
    });
    chol = factor(A);
    x = solve(chol, b);
  }
  // What is still unsure about a value, against what was before: 0 = nothing learnt, 1 = everything.
  const learnt = (i) => { const e = new Float64Array(size); e[i] = 1; return Math.max(0, 1 - solve(chol, e)[i] * weight[i]); };
  const out = {};
  for (const c of DRY) {
    const deg = learnt(atDeg(c)), offset = c === reference ? 1 : learnt(atOffset(c));
    out[c] = {
      offset: c === reference ? 0 : x[atOffset(c)], deg: Math.max(0, x[atDeg(c)]), rawDeg: x[atDeg(c)], n: n[c], stints: sets[c], learnt: Math.min(deg, offset),
      source: n[c] && Math.min(deg, offset) >= ENOUGH ? 'session' : 'assumed', r2: weightedMedian(r2[c]),
    };
  }
  // How hard this track is on tyres shows on one compound for the others too.
  const known = DRY.filter((c) => out[c].source === 'session');
  if (known.length) {
    const scale = Math.min(3, Math.max(0.33, known.reduce((a, c) => a + out[c].deg / TYPICAL[c].deg, 0) / known.length));
    for (const c of DRY) if (out[c].source === 'assumed') out[c].deg += (1 - out[c].learnt) * TYPICAL[c].deg * (scale - 1);
  }
  const effect = new Map([...laps].map(([lap, i]) => [lap, x[D + i]]));
  // How unsure a sum of tyre values is: `use` maps a compound to [laps on it, their ages added up].
  // Compounds that wear alike are unsure together, so the difference between two cars on much the
  // same tyres is surer than either of them.
  const idx = [...others.map(atOffset), ...DRY.map(atDeg)];
  const cov = idx.map((i) => { const e = new Float64Array(size); e[i] = 1; const c = solve(chol, e); return idx.map((j) => c[j]); });
  const variance = (use) => {
    const v = [...others.map((c) => use[c]?.[0] || 0), ...DRY.map((c) => use[c]?.[1] || 0)];
    return v.reduce((a, x1, i) => a + x1 * v.reduce((b, x2, j) => b + x2 * cov[i][j], 0), 0);
  };
  return { compounds: out, reference, effect, variance };
}

// A = G·Gᵀ, and the solution of A·x = b from it.
function factor(A) {
  const n = A.length, G = Array.from({ length: n }, () => new Float64Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= G[i][k] * G[j][k];
      G[i][j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / G[j][j];
    }
  }
  return G;
}
function solve(G, b) {
  const n = b.length, x = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = b[i]; for (let k = 0; k < i; k++) s -= G[i][k] * x[k]; x[i] = s / G[i][i]; }
  for (let i = n - 1; i >= 0; i--) { let s = x[i]; for (let k = i + 1; k < n; k++) s -= G[k][i] * x[k]; x[i] = s / G[i][i]; }
  return x;
}

// What stops have really cost here: the in and out lap against the driver's normal ones just before
// and just after. Only ordinary stops, not ones with a penalty, a repair or a queue.
function measuredLoss(stints, entries, slowed) {
  const pits = entries.filter((e) => e.k === 'pit' && e.dur > 0), times = {}, costs = [];
  const usual = median(pits.map((e) => e.dur));
  for (const e of entries) if (e.k === 'lap') (times[e.n] ||= {})[e.lap] = e;
  for (const { n, lap, dur } of pits) {
    const a = times[n]?.[lap], b = times[n]?.[lap + 1], ta = parseLap(a?.time), tb = parseLap(b?.time);
    if (!ta || !tb || lap < 2 || dur > usual + 2 || slowed(a.t - ta * 1000, b.t)) continue;
    const clean = stints.filter((s) => s.num === n).flatMap((s) => s.laps);
    const before = median(clean.filter((p) => p.lap < lap && p.lap >= lap - 6).map((p) => p.t));
    const after = median(clean.filter((p) => p.lap > lap + 1 && p.lap <= lap + 7).map((p) => p.t));
    if (before == null || after == null) continue;
    const cost = ta - before + (tb - after);
    if (cost > 10 && cost < 45) costs.push(cost);
  }
  return costs.length >= 3 ? { secs: Math.round(median(costs) * 10) / 10, source: `worked out from ${costs.length} stops in this race`, stops: costs.length } : null;
}

// ---------- plans ----------
// Seconds for `n` laps on a set that has done `age`, from lap `from` + 1 on, without the parts every
// plan shares (the driver's base pace and the fuel).
const stintCost = (c, age, n) => n * c.offset + c.deg * (n * age + (n * (n + 1)) / 2);

// Every way to the flag with up to two stops: the quickest for each order of compounds, and for each
// lap the next stop could be on, the least a race that stops there takes (by number of stops).
function search(car, { compounds: model, variance }, loss, maxStops = 2, shortest = MIN_STINT) {
  const { lap, total, compound, age, stintLaps, used, needTwo } = car;
  const left = total - lap, best = new Map(), firstAt = [null, new Map(), new Map()];
  const cur = model[compound];
  const keep = (stops, cost) => {
    const key = stops.map((s) => s.compound).join('>');
    if (!(best.get(key)?.cost <= cost)) best.set(key, { stops, cost });
    const at = firstAt[stops.length];
    if (at && !(at.get(stops[0].lap) <= cost)) at.set(stops[0].lap, cost);
  };
  const legal = (extra) => !needTwo || new Set([...used, ...extra].filter((c) => DRY.includes(c))).size > 1;
  if (legal([])) keep([], stintCost(cur, age, left));
  for (let a = Math.max(lap + 1, lap + shortest - stintLaps); a <= total - shortest; a++) {
    const until = stintCost(cur, age, a - lap) + loss + OUT_LAP;
    for (const x of DRY) {
      if (legal([x])) keep([{ lap: a, compound: x }], until + stintCost(model[x], 0, total - a));
      if (maxStops < 2) continue;
      for (let b = a + shortest; b <= total - shortest; b++) {
        const mid = until + stintCost(model[x], 0, b - a) + loss + OUT_LAP;
        for (const y of DRY) if (legal([x, y])) keep([{ lap: a, compound: x }, { lap: b, compound: y }], mid + stintCost(model[y], 0, total - b));
      }
    }
  }
  // So close to the end that a compulsory stop leaves a very short last stint.
  if (!best.size && shortest > 1) return search(car, { compounds: model, variance }, loss, 1, 1);
  const plans = [...best.values()].sort((a, b) => a.cost - b.cost || a.stops.length - b.stops.length);
  return { plans, pick: pickOf(car, plans, variance), firstAt };
}

// The plan to go for. A stop costs track position, and something can go wrong at it; neither is in the
// times. So when a plan with fewer stops is about as quick as the quickest, it's the better one: within
// a few seconds, or within what can be told about the tyres the two differ in.
function pickOf(car, plans, variance) {
  const quickest = plans[0], use = useOf(car, quickest.stops);
  const close = plans.filter((p) => {
    if (p.stops.length >= quickest.stops.length) return false;
    const mine = useOf(car, p.stops), diff = {};
    for (const c of DRY) diff[c] = [0, 1].map((i) => (mine[c]?.[i] || 0) - (use[c]?.[i] || 0));
    p.unsure = Math.sqrt(variance(diff));
    return p.cost - quickest.cost <= Math.max(TOSS_UP, p.unsure);
  });
  return close.reduce((a, b) => (b.stops.length < a.stops.length ? b : a), quickest);
}

// What a plan asks of the tyres from here on: compound → [laps on it, their ages added up].
function useOf(car, stops) {
  const use = {}, all = [...stops, { lap: car.total }];
  let c = car.compound, age = car.age, at = car.lap;
  for (const s of all) {
    const n = s.lap - at, u = (use[c] ||= [0, 0]);
    u[0] += n; u[1] += n * age + (n * (n + 1)) / 2;
    at = s.lap; c = s.compound; age = 0;
  }
  return use;
}

// One car now: laps done, tyres and pace.
const RECENT = 10; // clean laps that say how quick a car is now
const STOP_OFF = 1.5; // s a stop may be off the usual
const BAND = 1.28;    // standard deviations: nine times in ten a car isn't beyond this on one side
// How far another car's plan may be from the one it's taken to choose: any that isn't much slower is
// as good a guess.
function otherPlans(plans, pick) {
  const d = plans.map((p) => Math.abs(p.cost - pick.cost)).filter((x) => x <= 10);
  return d.length ? Math.sqrt(d.reduce((a, x) => a + x * x, 0) / d.length) : 0;
}
function carOf(n, l, state, stints, { compounds: model, effect, now }, fuel, sprint) {
  const sets = list(state.TimingAppData?.Lines?.[n]?.Stints), ranges = stintRanges(sets);
  const r = ranges[ranges.length - 1], set = sets[sets.length - 1];
  const lap = Number(l?.NumberOfLaps) || 0;
  const mine = stints.filter((s) => s.num === n && model[s.compound]);
  const residuals = [];
  let base = null;
  if (mine.length) {
    // Each lap against what the field did in it, then brought to how things are now.
    const from = mine.flatMap((s) => s.laps.map((p) => p.t + fuel * p.lap - model[s.compound].offset - model[s.compound].deg * p.age - (effect.get(p.lap) || 0) + now)).slice(-RECENT);
    base = median(from);
    for (const v of from) residuals.push(Math.abs(v - base));
  }
  const used = ranges.filter((x) => x.to > x.from || x === r).map((x) => x.compound);
  const stintLaps = r ? Math.max(0, lap - r.from) : 0;
  return {
    n, lap, base, residual: median(residuals), clean: mine.reduce((a, s) => a + s.laps.length, 0), ranges, sets,
    compound: r?.compound || null, fresh: r?.fresh ?? null, stintLaps, age: (Number(set?.StartLaps) || 0) + stintLaps, used,
    needTwo: !sprint && !used.some((c) => WET.includes(c)), // the two-compound rule falls away once it has been wet
  };
}

const empty = (driver, reason, extra) => ({
  ok: false, reason, driver, lap: null, totalLaps: null, tyre: null, stints: [], model: null, window: null, plans: [], undercut: [], overcut: [], threats: [],
  neutral: { sc: null, vsc: null }, elapsed: null, timeNote: null, confidence: { level: 'low', score: 0, reasons: [reason] }, inputs: [], assumptions: [], limitations: LIMITATIONS, ...extra,
});

export function analyse({ state, history, driver, atLap = null, pitLossManual = 0, race = null }) {
  driver = String(driver ?? '');
  let entries = Array.isArray(history) ? history : history?.entries || [];
  if (!(race ?? state?.SessionInfo?.Type === 'Race')) return empty(driver, 'Strategy is worked out for races and sprints only.');
  if (!state.TimingData?.Lines?.[driver] || !Object.hasOwn(state.TimingData.Lines, driver)) return empty(driver, 'This driver has no timing in this session.');
  const total = Number(state.LapCount?.TotalLaps) || 0;
  if (!total) return empty(driver, 'F1 hasn\'t sent the number of laps for this race.');
  if (atLap != null) {
    const back = rewind(state, entries, driver, atLap);
    if (!back) return empty(driver, `Lap ${atLap} of this driver isn't in the history.`, { totalLaps: total });
    ({ state, entries } = back);
  }
  const lines = state.TimingData.Lines, me = lines[driver];
  const lap = Number(me.NumberOfLaps) || 0;
  const at = { lap, totalLaps: total };
  if (OVER.includes(state.SessionStatus?.Status) || lap >= total) return empty(driver, 'The race is over.', at);
  if (me.Retired || me.Stopped) return empty(driver, 'This driver is out of the race.', at);
  const running = Object.entries(lines).filter(([, l]) => l && typeof l === 'object' && !l.Retired && !l.Stopped && (l.Position || l.NumberOfLaps));
  const tyreOf = (n) => { const r = stintRanges(state.TimingAppData?.Lines?.[n]?.Stints); return r[r.length - 1]?.compound; };
  if (running.some(([n]) => WET.includes(tyreOf(n)))) return empty(driver, 'Wet or intermediate tyres are in use. How long those last depends on the weather, not on laps.', at);

  const sprint = /sprint/i.test(state.SessionInfo?.Name || '');
  const kilos = fuelFor(Number(String(state.SessionInfo?.StartDate || '').slice(0, 4)) || 0);
  const fuel = (kilos * KG) / (total * (sprint ? SPRINT_SHARE : 1));
  // cleanLaps() goes by the leader's laps; for lapped cars the time says better what was slowed.
  const zones = neutralTimes(entries), slowed = (a, b) => zones.some(([x, y]) => x < b && y > a);
  const endOf = new Map(entries.filter((e) => e.k === 'lap').map((e) => [`${e.n}|${e.lap}`, e.t]));
  const stints = cleanLaps(state, entries, { race: true })
    .map((s) => ({ ...s, laps: s.laps.filter((p) => { const t = endOf.get(`${s.num}|${p.lap}`); return !slowed(t - p.t * 1000, t); }) }))
    .filter((s) => s.laps.length >= 3);
  const model = compoundModel(stints, fuel);
  const { compounds, reference } = model;
  // The laps of the race all cars drove lately: track and weather as they are now.
  model.now = median([...model.effect].sort((a, b) => a[0] - b[0]).slice(-8).map(([, v]) => v)) || 0;
  const own = carOf(driver, me, state, stints, model, fuel, sprint);
  if (own.clean < 3) return empty(driver, 'Needs three clean laps of this driver first.', at);
  if (!compounds[own.compound]) return empty(driver, 'F1 hasn\'t sent which tyres this driver is on.', { ...at, wait: true });

  // ---------- pit loss ----------
  const loss = pitLossManual ? pitLossFor(state, pitLossManual) : measuredLoss(stints, entries, slowed) || pitLossFor(state);
  const pitLoss = { secs: loss.secs, source: loss.source, sc: round(loss.secs * NEUTRAL_LOSS.sc, 1), vsc: round(loss.secs * NEUTRAL_LOSS.vsc, 1) };

  // ---------- plans ----------
  const left = total - lap;
  // Shared by every plan: the driver's own pace, less the fuel burnt off by then.
  const sharedOf = (car) => car.base * left - fuel * ((left * (lap + 1 + total)) / 2);
  own.total = total;
  const found = search(own, model, loss.secs);
  const shared = sharedOf(own);
  const top = found.pick;
  if (!top) return empty(driver, 'Too close to the end of the race.', at);

  // ---------- the others ----------
  const crossed = {}; // car → lap → when, for gaps F1 gives only as laps down
  for (const e of entries) if (e.k === 'lap') (crossed[e.n] ||= {})[e.lap] = e.t;
  const leader = running.find(([, l]) => String(l.Position) === '1')?.[0];
  const gapOf = (n, l) => {
    if (n === leader) return 0;
    const g = num(l.GapToLeader);
    if (g != null) return g;
    const t = crossed[n]?.[Number(l.NumberOfLaps)], t0 = crossed[leader]?.[Number(l.NumberOfLaps)];
    return t && t0 && t >= t0 ? (t - t0) / 1000 : null;
  };
  const pens = {};
  for (const p of penaltiesOf(list(state.RaceControlMessages?.Messages))) if (p.kind === 'time' && p.status === 'pending') pens[p.car] = (pens[p.car] || 0) + p.secs;
  const field = running.filter(([n]) => n !== driver).map(([n, l]) => {
    const car = carOf(n, l, state, stints, model, fuel, sprint), gap = gapOf(n, l);
    if (gap == null || car.base == null || !compounds[car.compound]) return { n, l, gap, car, rest: null };
    // Brought to the same lap as our driver: lapped cars and those just over the line differ by one.
    Object.assign(car, { lap: Math.min(car.lap, total), total });
    const { plans: all, pick: plan } = search(car, model, loss.secs);
    const mine = total - car.lap;
    const rest = plan ? car.base * mine - fuel * ((mine * (car.lap + 1 + total)) / 2) + plan.cost : null;
    // Time still to run is counted from when each car crossed the line, so the gap already covers a
    // difference in laps done: compare from the driver's lap on.
    const ahead = car.lap - lap;
    return { n, l, gap, car, plan, use: plan && useOf(car, plan.stops), other: otherPlans(all, plan), rest: rest == null ? null : rest + ahead * (car.base + compounds[car.compound].offset + compounds[car.compound].deg * car.age - fuel * car.lap), pen: pens[n] || 0 };
  });
  const usable = field.filter((c) => c.rest != null);
  const myGap = gapOf(driver, me);
  const enough = myGap != null && field.length > 0 && (usable.length + 1) / (field.length + 1) >= 0.8;
  // How unsure the gap between two cars at the flag is (one standard deviation): their pace, what the
  // tyres do over the laps left as far as the two use them differently, which plan the other takes, and
  // a couple of seconds for every stop.
  const paceOff = (car) => (Math.max(0.15, 1.5 * (car.residual ?? 0.4)) / Math.sqrt(Math.max(1, Math.min(car.clean, RECENT) / 3))) * left;
  const unsure = (use, stops, c) => {
    const diff = {};
    for (const x of DRY) diff[x] = [0, 1].map((i) => (use[x]?.[i] || 0) - (c.use[x]?.[i] || 0));
    return Math.sqrt(1 + paceOff(own) ** 2 + paceOff(c.car) ** 2 + model.variance(diff) + c.other ** 2 + (STOP_OFF ** 2) * (stops + c.plan.stops.length));
  };
  const positionOf = (cost, stops) => {
    if (!enough) return null;
    const end = myGap + shared + cost + (pens[driver] || 0), use = useOf(own, stops);
    const off = usable.map((c) => { const d = c.gap + c.rest + c.pen - end; return [d, d / unsure(use, stops.length, c)]; });
    return { est: 1 + off.filter(([d]) => d < 0).length, low: 1 + off.filter(([, z]) => z < -BAND).length, high: 1 + off.filter(([, z]) => z < BAND).length };
  };

  const behind = top.cost - found.plans[0].cost;
  const why = top === found.plans[0] ? null
    : behind <= TOSS_UP ? `Within ${TOSS_UP} s of the quickest: fewer stops, less risk`
      : `${behind.toFixed(0)} s slower on paper than the quickest, but the tyres can't be told that well yet (± ${top.unsure.toFixed(0)} s): fewer stops, less risk`;
  const assumed = (stops) => [own.compound, ...stops.map((s) => s.compound)].some((c) => compounds[c].source === 'assumed');
  const name = (stops) => `${stops.length ? `${stops.length} ${stops.length === 1 ? 'stop' : 'stops'}` : 'No more stops'} · ${[own.compound, ...stops.map((s) => s.compound)].map(cap).join(' → ')}`;
  // The best few, and the best with each number of stops even when it is far off.
  const shown = [];
  for (const [i, p] of found.plans.entries()) {
    const n = shown.filter((x) => x.stops.length === p.stops.length).length;
    if (n < (i < 6 ? 4 : 2)) shown.push(p);
    if (shown.length >= 8) break;
  }
  shown.splice(0, shown.length, top, ...shown.filter((p) => p !== top));
  for (const k of [0, 1, 2]) if (!shown.some((p) => p.stops.length === k)) { const p = found.plans.find((x) => x.stops.length === k); if (p) shown.push(p); }
  const plans = shown.map((p) => ({
    stops: p.stops, total: round(shared + p.cost), delta: round(p.cost - found.plans[0].cost), position: positionOf(p.cost, p.stops), label: name(p.stops), assumed: assumed(p.stops),
    why: p === top ? why : null,
  }));

  // ---------- window for the next stop ----------
  let window = null;
  // Races with as many stops as the plan to go for; with none, what stopping after all would take.
  const firstAt = new Map();
  for (let k = 1; k <= (top.stops.length || 2); k++) for (const [l, c] of found.firstAt[k]) if (!(firstAt.get(l) <= c)) firstAt.set(l, c);
  if (firstAt.size) {
    const laps = [...firstAt].sort((a, b) => a[0] - b[0]);
    const b = laps.reduce((x, y) => (y[1] < x[1] ? y : x));
    let i = laps.indexOf(b), j = i;
    while (i > 0 && laps[i - 1][1] - b[1] <= WINDOW_S) i--;
    while (j < laps.length - 1 && laps[j + 1][1] - b[1] <= WINDOW_S) j++;
    window = { from: laps[i][0], to: laps[j][0], best: b[0], needed: top.stops.length > 0, laps: laps.map(([l, c]) => ({ lap: l, total: round(shared + c) })) };
  }

  // ---------- undercut and overcut ----------
  // The car that stops first gains the difference between its new tyres and the other's old ones
  // until the other answers. Only between cars that both still have a stop to make.
  const paceAt = (car, c, age, l) => car.base + compounds[c].offset + compounds[c].deg * age - fuel * l;
  const nextOn = (plan) => plan?.stops[0]?.compound || null;
  // Seconds `a` gains on `b` by stopping `k` laps before it.
  const earlyGain = (a, ca, b, k) => {
    let g = -OUT_LAP;
    for (let i = 1; i <= k; i++) g += paceAt(b, b.compound, b.age + i, lap + i) - paceAt(a, ca, i, lap + i);
    return g;
  };
  const verdict = (gain, gap) => (gain - gap >= 0.5 ? 'likely' : gain - gap >= -0.5 ? 'possible' : 'unlikely');
  const early = (a, ca, b, gap) => {
    const all = Array.from({ length: UNDER_LAPS }, (_, i) => earlyGain(a, ca, b, i + 1));
    let k = all.findIndex((g) => g >= gap);
    if (k < 0) k = all.indexOf(Math.max(...all));
    return { gap: round(gap), gain: round(all[k]), laps: k + 1, verdict: verdict(all[k], gap) };
  };
  const undercut = [], overcut = [], threats = [];
  const myNext = nextOn(top), canStop = left > MIN_STINT + UNDER_LAPS && own.stintLaps + 1 >= MIN_STINT;
  if (myGap != null && myNext && canStop) {
    const near = usable.filter((c) => c.plan?.stops.length && Math.abs(c.gap - myGap) <= NEAR_S && Math.abs(c.car.lap - lap) <= 1 && !c.l.InPit).sort((a, b) => a.gap - b.gap);
    const ahead = near.filter((c) => c.gap < myGap).slice(-3).reverse(), behind = near.filter((c) => c.gap > myGap).slice(0, 2);
    for (const c of ahead) {
      const gap = myGap - c.gap;
      undercut.push({ target: c.n, ...early(own, myNext, c.car, gap) });
      // Staying out while the car ahead stops: worth it when its new tyres are slower than these.
      const gains = Array.from({ length: UNDER_LAPS }, (_, i) => -earlyGain(c.car, nextOn(c.plan), own, i + 1));
      const k = gains.indexOf(Math.max(...gains));
      overcut.push({ target: c.n, gap: round(gap), gain: round(gains[k]), laps: k + 1, verdict: verdict(gains[k], gap) });
    }
    for (const c of behind) threats.push({ target: c.n, ...early(c.car, nextOn(c.plan), own, c.gap - myGap) });
  }

  // ---------- a stop under a safety car ----------
  // Stopping at the end of this lap at the lower price, against the best plan without one.
  const neutral = { sc: null, vsc: null };
  if (left > MIN_STINT) {
    for (const k of ['sc', 'vsc']) {
      const cost = loss.secs * NEUTRAL_LOSS[k] + OUT_LAP;
      let bestNow = Infinity, on = null;
      for (const x of DRY) {
        const after = search({ lap: lap + 1, total, compound: x, age: 0, stintLaps: 0, used: [...own.used, x], needTwo: own.needTwo }, model, loss.secs, 1).pick;
        const c = after ? stintCost(compounds[own.compound], own.age, 1) + cost + after.cost : Infinity;
        if (c < bestNow) { bestNow = c; on = x; }
      }
      if (Number.isFinite(bestNow)) neutral[k] = { gain: round(top.cost - bestNow, 1), compound: on };
    }
  }

  // ---------- how far to trust it ----------
  const inPlan = [...new Set([own.compound, ...top.stops.map((s) => s.compound)])];
  const laps = inPlan.reduce((a, c) => a + compounds[c].n, 0), known = inPlan.reduce((a, c) => a + compounds[c].learnt, 0) / inPlan.length;
  const res = own.residual ?? 1;
  const reasons = [];
  let score = 20 * Math.min(1, own.clean / 15) + 30 * known + 20 * Math.min(1, Math.max(0, (0.8 - res) / 0.6))
    + (/^worked out|^set/.test(loss.source) ? 10 : /^typical/.test(loss.source) ? 6 : 0) + 20 * (lap / total);
  reasons.push(`${own.clean} clean laps by this driver, typically ${res.toFixed(2)} s off the model`);
  reasons.push(`${laps} clean laps by the field on the tyres in the best plan, which settle ${Math.round(known * 100)}% of what isn't known about them beforehand`);
  reasons.push(`Pit loss ${loss.secs} s: ${loss.source}`);
  const guess = inPlan.filter((c) => compounds[c].source === 'assumed');
  const track = String(state.TrackStatus?.Status ?? '1');
  if (own.clean < 8 && score > 74) { score = 74; reasons.push('Few laps by this driver so far'); }
  if (NEUTRAL.includes(track)) { score = Math.min(score, 60); reasons.push(track === '5' ? 'Red flag: tyres can be changed without a stop' : 'The race is neutralised right now, so a stop costs less than in these plans'); }
  if (own.used.some((c) => WET.includes(c))) { score = Math.min(score, 60); reasons.push('It has been wet: a drying track hides how the tyres wear'); }
  if (guess.length) { score = Math.min(score, 40); reasons.push(`Not enough to go on for ${guess.map((c) => c.toLowerCase()).join(' and ')} tyres yet: typical values used`); }
  if (behind > TOSS_UP) { score = Math.min(score, 74); reasons.push('Quicker plans on paper rest on tyres not known well enough'); }
  const near = found.plans.filter((p) => p.cost - found.plans[0].cost <= TOSS_UP).length;
  if (near > 1) { score = Math.min(score, 74); reasons.push(`${near} plans are within ${TOSS_UP} s of the quickest: too close to call`); }
  score = Math.round(score);
  const confidence = { level: score >= 75 ? 'high' : score >= 45 ? 'medium' : 'low', score, reasons };

  // ---------- where it all comes from ----------
  const c0 = compounds[own.compound];
  const elapsed = elapsedOf(state, entries, driver, lap, sprint);
  const inputs = [
    { label: 'Laps done', value: `${lap} of ${total}`, kind: 'measured' },
    { label: 'Tyres', value: `${cap(own.compound)}, ${own.age} laps old`, kind: 'measured' },
    { label: 'Clean laps by this driver', value: String(own.clean), kind: 'derived' },
    { label: `Degradation, ${own.compound.toLowerCase()}`, value: `${c0.deg.toFixed(3)} s per lap`, kind: 'estimate' },
    { label: 'Pit loss', value: `${loss.secs} s (${loss.source})`, kind: /^worked out/.test(loss.source) ? 'derived' : 'estimate' },
    { label: 'Fuel', value: `${fuel.toFixed(3)} s quicker per lap`, kind: 'estimate' },
    ...(myGap != null ? [{ label: 'Gap to the leader', value: `${myGap.toFixed(1)} s`, kind: num(me.GapToLeader) != null || driver === leader ? 'measured' : 'derived' }] : []),
  ];
  const assumptions = [
    NO_MORE,
    `About ${sprint ? Math.round(kilos / SPRINT_SHARE) : kilos} kg of fuel at the start, used evenly, each kilo worth ${KG} s a lap`,
    `${OUT_LAP} s lost on the first lap after a stop`,
    `Every stint at least ${MIN_STINT} laps, at most two more stops`,
    sprint ? 'No compulsory stop in a sprint' : own.needTwo ? 'Two different dry compounds must be used' : 'It has been wet, so two dry compounds aren\'t compulsory',
    `A stop costs ${Math.round(NEUTRAL_LOSS.sc * 100)}% of the usual time under a safety car and ${Math.round(NEUTRAL_LOSS.vsc * 100)}% under a VSC`,
    ...DRY.filter((c) => compounds[c].source === 'assumed').map((c) => `${cap(c)}: ${compounds[c].offset >= 0 ? '+' : '−'}${Math.abs(compounds[c].offset).toFixed(1)} s against the ${reference.toLowerCase()} and ${compounds[c].deg.toFixed(2)} s per lap, typical values`),
    ...DRY.filter((c) => compounds[c].rawDeg < 0).map((c) => `${cap(c)} shows no wear in these laps; counted as none`),
    ...(enough ? ['The other cars keep their pace and take their own best plan'] : []),
  ];
  const slim = Object.fromEntries(Object.entries(compounds).map(([c, m]) => [c, { offset: round(m.offset), deg: round(m.deg, 4), n: m.n, stints: m.stints, source: m.source, learnt: round(m.learnt, 2), r2: round(m.r2, 2) }]));
  return {
    ok: true, reason: null, driver, lap, totalLaps: total,
    tyre: { compound: own.compound, age: own.age, fresh: own.fresh, stint: own.ranges.length },
    stints: own.ranges.map((r, i) => {
      const s = stints.find((x) => x.num === driver && x.stint === i + 1);
      const f = s && s.laps.length >= 4 ? fitTrend(s.laps.map((p) => [p.age, p.t])) : null;
      return {
        stint: i + 1, compound: r.compound, fresh: r.fresh, from: r.from, to: i === own.ranges.length - 1 ? Math.max(r.to, lap) : r.to,
        startAge: Number(own.sets[i]?.StartLaps) || 0, clean: s?.laps.length || 0,
        median: s ? round(median(s.laps.map((p) => p.t))) : null, slope: f ? round(f.slope, 4) : null, deg: f ? round(f.slope + fuel, 4) : null,
        points: (s?.laps || []).map((p) => ({ lap: p.lap, age: p.age, t: p.t })),
      };
    }),
    model: { compounds: slim, reference, base: round(own.base), fuelPerLap: round(fuel, 4), outLap: OUT_LAP, pitLoss },
    window, plans, undercut, overcut, threats, neutral, elapsed, timeNote: `${NO_MORE}.`,
    field: { running: field.length + 1, usable: usable.length + (myGap != null ? 1 : 0) },
    confidence, inputs, assumptions, limitations: LIMITATIONS,
  };
}

// Race time so far, to within a second or two. F1 sends no time for the first lap, but its session
// clock counts down from the start: two hours for a race, one for a sprint. After a red flag that no
// longer adds up, so then there is none.
const FEED_LAG = 2.5; // s between a car crossing the line and the news of it
function elapsedOf(state, entries, driver, lap, sprint) {
  const clock = state.ExtrapolatedClock, m = /^(\d+):(\d\d):(\d\d)$/.exec(clock?.Remaining || ''), utc = Date.parse(clock?.Utc);
  const e = entries.find((x) => x.k === 'lap' && x.n === driver && x.lap === lap), first = entries.find((x) => x.k === 'lap' && x.lap === 1);
  if (!m || Number.isNaN(utc) || !e || !first || entries.some((x) => x.k === 'ts' && String(x.status) === '5')) return null;
  const gone = (sprint ? 3600 : 7200) - (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
  const start = utc - gone * 1000, opening = (first.t - start) / 1000 - FEED_LAG;
  if (gone < 0 || opening < 50 || opening > 200) return null; // that wasn't the start
  return round((e.t - start) / 1000 - FEED_LAG, 1);
}
