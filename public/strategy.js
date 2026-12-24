// Race strategy worked out from the laps driven so far. Pure and without randomness: the same input
// always gives the same answer. The page runs it on what is on screen, so it follows the broadcast
// delay and replays; the server runs it for /api/strategy.
//
// Everything here is an estimate, never F1's own. One lap is modelled as
//   base (the driver's pace) + offset (the compound's) + deg × age of the tyres − fuel × lap
// with the numbers read from clean laps of the whole field in this session, starting from typical ones. What it can't know is in LIMITATIONS.
import { list, stintRanges } from './merge.js';
import { NEUTRAL, cleanLaps, fitTrend, median, neutralTimes, parseLap, setsOf, weightedMedian } from './stints.js';
import { penaltiesOf, pitClosures } from './racecontrol.js';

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

// What everything else rests on: the fuel, the clean laps of the field, and the tyres read from them.
function groundOf(state, entries, total) {
  const sprint = /sprint/i.test(state.SessionInfo?.Name || '');
  const kilos = fuelFor(Number(String(state.SessionInfo?.StartDate || '').slice(0, 4)) || 0);
  const fuel = (kilos * KG) / (total * (sprint ? SPRINT_SHARE : 1));
  // cleanLaps() goes by the leader's laps; for lapped cars the time says better what was slowed.
  const zones = neutralTimes(entries), slowed = (a, b) => zones.some(([x, y]) => x < b && y > a);
  const endOf = new Map(entries.filter((e) => e.k === 'lap').map((e) => [`${e.n}|${e.lap}`, e.t]));
  const stints = cleanLaps(state, entries, { race: true })
    .map((s) => ({ ...s, laps: s.laps.filter((p) => { const t = endOf.get(`${s.num}|${p.lap}`); return !slowed(t - p.t * 1000, t); }) }))
    .filter((s) => s.laps.length >= 3);
  return { sprint, kilos, fuel, slowed, stints, model: compoundModel(stints, fuel) };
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

  const { sprint, kilos, fuel, slowed, stints, model } = groundOf(state, entries, total);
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
    model: { compounds: slimOf(compounds), reference, base: round(own.base), fuelPerLap: round(fuel, 4), outLap: OUT_LAP, pitLoss },
    window, plans, undercut, overcut, threats, neutral, elapsed, timeNote: `${NO_MORE}.`,
    field: { running: field.length + 1, usable: usable.length + (myGap != null ? 1 : 0) },
    confidence, inputs, assumptions, limitations: LIMITATIONS,
  };
}

const slimOf = (compounds) => Object.fromEntries(Object.entries(compounds).map(([c, m]) => [c, { offset: round(m.offset), deg: round(m.deg, 4), n: m.n, stints: m.stints, source: m.source, learnt: round(m.learnt, 2), r2: round(m.r2, 2) }]));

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

// ---------- looking back ----------
// The race a driver drove, against the races they could have driven with other tyres and stops. Both
// are worked out by the same model, so what it gets wrong about the driver or the day is wrong in both.
// Laps under a safety car count as they went for the cars around, and a stop costs what one cost at
// that moment: with hindsight, in other words.
const LANE = [-10000, 15000];  // ms around the line at the end of a lap in which a stop there takes place
const NEUTRAL_KIND = { 4: 'sc', 5: 'red', 6: 'vsc', 7: 'vsc' };
const MAX_REVIEW_STOPS = 5;
const REPAIR = 60;             // s in the pit lane more than usual: a repair, not a stop
const SLOW_STOP = 2;           // s more than usual: that much differs from stop to stop anyway
const LONG = 8;                // clean laps of a stint that say something of how the tyres wore
const SEEN_BY = 3;             // cars that have to have driven a tyre to an age for it to count as seen
const REVIEW_LIMITS = [
  'Traffic and track position aren\'t modelled, and they decide many races: a plan that is quicker alone on the track can be slower behind other cars.',
  'How a stop went isn\'t judged: every stop costs the usual time, whatever went wrong or was served at it.',
  'Tyres are taken to wear alike on every car. Where this driver\'s own long stints clearly say otherwise the margin is wider for it, but on a tyre this driver hardly used nobody can tell.',
  'Tyres are taken to lose the same time every lap. No plan runs a compound for longer than somebody did.',
  'Which sets of tyres a team had left isn\'t known. New sets are assumed for the plans, and any compound that somebody ran.',
  'What the others would have done in answer isn\'t known.',
];

// [{ kind, from, to }] in feed time.
function slowZones(entries) {
  const out = [];
  let on = null;
  for (const e of entries) {
    if (e.k !== 'ts') continue;
    const kind = NEUTRAL_KIND[e.status] || null;
    if (on && kind === on.kind) continue;
    if (on) { on.to = e.t; out.push(on); }
    on = kind ? { kind, from: e.t, to: Infinity } : null;
  }
  if (on) out.push(on);
  return out;
}
const shareOf = (zones, a, b, kind) => zones.reduce((s, z) => (!kind || z.kind === kind ? s + Math.max(0, Math.min(b, z.to) - Math.max(a, z.from)) : s), 0) / (b - a);
const wordOf = { sc: 'the safety car', vsc: 'the VSC' };

export function review({ state, history, driver, pitLossManual = 0, race = null }) {
  driver = String(driver ?? '');
  const entries = Array.isArray(history) ? history : history?.entries || [];
  const no = (reason, extra) => ({
    ok: false, reason, driver, totalLaps: null, driven: null, plans: [], verdict: null, fit: null, model: null,
    confidence: { level: 'low', score: 0, reasons: [reason] }, inputs: [], assumptions: [], limitations: REVIEW_LIMITS, laps: null, ...extra,
  });
  if (!(race ?? state?.SessionInfo?.Type === 'Race')) return no('Only races and sprints can be looked back on.');
  if (!state.TimingData?.Lines || !Object.hasOwn(state.TimingData.Lines, driver) || !state.TimingData.Lines[driver]) return no('This driver has no timing in this session.');
  const total = Number(state.LapCount?.TotalLaps) || 0, me = state.TimingData.Lines[driver];
  if (!total) return no('F1 hasn\'t sent the number of laps for this race.');
  const ends = {}; // car → lap → its entry
  for (const e of entries) if (e.k === 'lap' && e.lap > 0) (ends[e.n] ||= {})[e.lap] = e;
  const N = Math.max(0, ...Object.keys(ends[driver] || {}).map(Number)), at = { totalLaps: total };
  // The flag falls for the first car to do all the laps; everyone else is done at the line after it.
  const flag = Math.min(...Object.values(ends).map((l) => l[total]?.t ?? Infinity)), over = OVER.includes(state.SessionStatus?.Status);
  const home = N >= total || (N > 0 && ends[driver][N].t >= flag) || (over && flag === Infinity && !me.Retired && !me.Stopped);
  if (!home && (me.Retired || me.Stopped)) return no('This driver didn\'t finish.', at);
  if (!home) return no(over ? 'This driver\'s last laps aren\'t in the history.' : 'The race isn\'t over for this driver.', at);

  const app = state.TimingAppData?.Lines || {}, zones = slowZones(entries);
  const tyresOf = (n) => { const sets = list(app[n]?.Stints); return setsOf(stintRanges(sets).map((r, i) => ({ ...r, startAge: Number(sets[i].StartLaps) || 0 })).filter((r) => r.to > r.from)); };
  const mine = tyresOf(driver);
  if (!mine.length) return no('F1 sent no tyres for this driver.', at);
  mine[mine.length - 1].to = N;
  if (mine.some((r) => WET.includes(r.compound))) return no('This driver used intermediate or wet tyres. What those were worth depended on the weather, not on laps.', at);
  if (mine.some((r) => !DRY.includes(r.compound))) return no('F1 didn\'t say which tyres this driver was on throughout.', at);
  const from1 = ends[driver][1]?.t ?? ends[driver][Math.min(...Object.keys(ends[driver]).map(Number))].t, to1 = ends[driver][N].t;
  if (zones.some((z) => z.kind === 'red' && z.to > from1 - 90000 && z.from < to1)) return no('There was a red flag: everyone could change tyres for nothing, so the stops can\'t be weighed up.', at);
  const { sprint, kilos, fuel, slowed, stints, model } = groundOf(state, entries, total), { compounds } = model;

  // ---------- every car's laps, taken apart ----------
  const cars = new Map();
  const carAt = (n) => {
    if (cars.has(n)) return cars.get(n);
    const sets = n === driver ? mine : tyresOf(n), laps = stints.filter((s) => s.num === n && compounds[s.compound]);
    const left = laps.map((s) => s.laps.map((p) => p.t + fuel * p.lap - compounds[s.compound].offset - compounds[s.compound].deg * p.age - (model.effect.get(p.lap) || 0)));
    const base = median(left.flat());
    const c = { n, sets, base, off: left.map((v) => v.map((x) => x - base)), long: laps.map((s, i) => ({ compound: s.compound, pts: s.laps.map((p, j) => [p.age, left[i][j]]) })).filter((s) => s.pts.length >= LONG), pits: new Set(entries.filter((e) => e.k === 'pit' && e.n === n).map((e) => e.lap)) };
    cars.set(n, c);
    return c;
  };
  // How much of a lap was driven at racing speed (0 to 1): the rest tells nothing of the tyres.
  const paceIn = (n, l) => { const b = ends[n]?.[l]?.t, a = ends[n]?.[l - 1]?.t; return b && a && b > a ? 1 - Math.min(1, shareOf(zones, a, b)) : 1; };
  const tyreAt = (c, l) => { const r = c.sets.find((x) => l > x.from && l <= x.to); return r && compounds[r.compound] ? compounds[r.compound].offset + compounds[r.compound].deg * (l - r.from + r.startAge) : null; };
  const pitLap = (c, l) => c.pits.has(l) || c.pits.has(l - 1) || c.sets.some((r, i) => (i && l === r.from + 1) || (i < c.sets.length - 1 && l === r.to));
  // What a lap took besides the driver and the tyres: fuel and track, or, where it was slowed, what it
  // took the cars that were near on the road then and didn't stop.
  const common = (n, l) => {
    const fx = model.effect.get(l);
    if (fx !== undefined && paceIn(n, l) === 1) return fx - fuel * l;
    const t = ends[n]?.[l]?.t, near = [];
    for (const m of Object.keys(ends)) {
      const e = ends[m][l], secs = parseLap(e?.time), c = m !== n && secs && carAt(m), tyre = c && c.base != null && !pitLap(c, l) ? tyreAt(c, l) : null;
      if (tyre != null) near.push([Math.abs(e.t - t), secs - c.base - paceIn(m, l) * tyre]);
    }
    near.sort((a, b) => a[0] - b[0]);
    return median(near.slice(0, 5).map((x) => x[1]));
  };
  const own = carAt(driver), clean = own.off.flat();
  if (clean.length < 3) return no('Too few clean laps of this driver to go by.', at);

  // ---------- what a stop cost, and when ----------
  const green = pitLossManual ? pitLossFor(state, pitLossManual) : measuredLoss(stints, entries, slowed) || pitLossFor(state);
  const lanes = entries.filter((e) => e.k === 'pit' && e.dur > 0), usual = median(lanes.map((e) => e.dur));
  const stopShare = (n, l, kind) => { const t = ends[n]?.[l]?.t; return t ? shareOf(zones, t + LANE[0], t + LANE[1], kind) : 0; };
  // Under a VSC or safety car: from the cars that stopped under it, against the ones that drove on.
  const slowLoss = {};
  for (const kind of ['sc', 'vsc']) {
    const costs = [];
    for (const e of lanes) {
      const a = parseLap(ends[e.n]?.[e.lap]?.time), b = parseLap(ends[e.n]?.[e.lap + 1]?.time), c = carAt(e.n);
      if (!a || !b || e.lap < 2 || e.dur > usual + 2 || c.base == null || stopShare(e.n, e.lap, kind) < 0.8) continue;
      const should = [e.lap, e.lap + 1].map((l) => { const x = common(e.n, l), y = tyreAt(c, l); return x == null || y == null ? null : c.base + x + paceIn(e.n, l) * y; });
      if (should.every((v) => v != null)) costs.push(a + b - should[0] - should[1]);
    }
    const m = median(costs);
    slowLoss[kind] = costs.length >= 3 && m > 3 && m < green.secs + 5 && !pitLossManual ? { secs: round(m, 1), source: `worked out from ${costs.length} stops under it` } : { secs: round(green.secs * NEUTRAL_LOSS[kind], 1), source: `${Math.round(NEUTRAL_LOSS[kind] * 100)}% of a normal stop` };
  }
  const closed = pitClosures(list(state.RaceControlMessages?.Messages));
  const stopAt = Array.from({ length: N + 1 }, (_, l) => {
    const t = ends[driver][l]?.t;
    if (!t || l < 1 || l >= N) return null;
    const sc = stopShare(driver, l, 'sc'), vsc = stopShare(driver, l, 'vsc');
    return { cost: green.secs * (1 - sc - vsc) + slowLoss.sc.secs * sc + slowLoss.vsc.secs * vsc + OUT_LAP, under: sc >= 0.5 ? 'sc' : vsc >= 0.5 ? 'vsc' : null, slow: sc + vsc > 0, open: !closed.some(([a, b]) => t > a && t < b) };
  });

  // ---------- the time of a race with other tyres ----------
  // Laps and the ages of the tyres in them, added up from the start and counted for as much of a lap as
  // was at racing speed: a stint is then a difference of two sums.
  const W = [0], WL = [0];
  for (let l = 1; l <= N; l++) { const w = l === 1 ? 1 : paceIn(driver, l); W.push(W[l - 1] + w); WL.push(WL[l - 1] + w * l); }
  const useIn = (a, b, age) => [W[b] - W[a], WL[b] - WL[a] + (age - a) * (W[b] - W[a])];
  const stintOf = (c, a, b, age) => { const [n, ages] = useIn(a, b, age); return n * compounds[c].offset + ages * compounds[c].deg; };
  const costOf = (sets) => sets.reduce((s, r, i) => s + stintOf(r.compound, r.from, r.to, r.startAge) + (i ? stopAt[r.from]?.cost ?? green.secs + OUT_LAP : 0), 0);

  // The rest is the same whatever the tyres: the driver, the day and the first lap as it was.
  const lap1 = elapsedOf(state, entries, driver, 1, sprint), measured = elapsedOf(state, entries, driver, N, sprint);
  let shared = 0, unknown = 0;
  for (let l = 1; l <= N; l++) {
    const x = l === 1 ? (lap1 != null ? lap1 - own.base - tyreAt(own, 1) : -fuel + (model.effect.get(2) || 0)) : common(driver, l);
    if (x == null) unknown++;
    shared += own.base + (x ?? -fuel * l);
  }
  const drivenCost = costOf(mine), modelled = shared + drivenCost;
  const timed = measured ?? (ends[driver][1] ? (to1 - ends[driver][1].t) / 1000 : null);
  const totalError = timed == null ? null : modelled - timed - (measured == null ? own.base + tyreAt(own, 1) - fuel + (model.effect.get(2) || 0) : 0);

  // What the model leaves out on purpose and can be put a number on: time in the pits without new tyres
  // (a penalty, a repair) and stops that took long. Any other plan would have had to serve or suffer it
  // as well. What is left is how far the model is off for this driver.
  const extra = [];
  for (const e of lanes.filter((x) => x.n === driver && x.lap <= N)) {
    const more = e.dur - usual, changed = mine.some((r, i) => i && Math.abs(r.from - e.lap) <= 1);
    if (!changed) extra.push({ lap: e.lap, secs: round((stopAt[e.lap]?.cost ?? green.secs + OUT_LAP) - OUT_LAP + more, 1), what: 'in the pits without new tyres' });
    else if (more > SLOW_STOP) extra.push({ lap: e.lap, secs: round(more, 1), what: 'longer at a stop than usual' });
  }
  const left = totalError == null ? null : totalError + extra.reduce((s, x) => s + x.secs, 0);

  // ---------- the plans ----------
  const longest = {}, stopped = mine.slice(1).map((r) => ({ lap: r.from, compound: r.compound, under: stopAt[r.from]?.under || null }));
  for (const n of Object.keys(ends)) for (const r of carAt(n).sets) longest[r.compound] = Math.max(longest[r.compound] || 0, Math.min(r.to, Math.max(...Object.keys(ends[n]).map(Number))) - r.from + r.startAge);
  const ran = DRY.filter((c) => longest[c] > 0 && compounds[c].n > 0);
  const best = (seq, quiet) => {
    // Stint by stint: the least up to a stop on each lap, given the best way to the stop before.
    const ageOf = (i) => (i === 0 && seq[0] === mine[0].compound ? mine[0].startAge : 0);
    let row = [{ at: 0, cost: 0, stops: [] }];
    for (let i = 0; i < seq.length; i++) {
      const last = i === seq.length - 1, next = new Map();
      for (const p of row) {
        const most = Math.min(N, p.at + longest[seq[i]] - ageOf(i));
        for (let l = last ? N : p.at + MIN_STINT; l <= (last ? N : most); l++) {
          if (l - p.at < MIN_STINT || l > most) continue;
          const stop = last ? null : stopAt[l];
          if (!last && (!stop || !stop.open || (quiet && stop.slow))) continue;
          const cost = p.cost + stintOf(seq[i], p.at, l, ageOf(i)) + (stop?.cost || 0);
          if (!(next.get(l)?.cost <= cost)) next.set(l, { at: l, cost, stops: last ? p.stops : [...p.stops, { lap: l, compound: seq[i + 1], under: stop.under }] });
        }
      }
      row = [...next.values()];
    }
    return row[0] || null;
  };
  const needTwo = !sprint, plans = [];
  const isDriven = (seq, stops) => seq.join() === mine.map((r) => r.compound).join() && stops.every((x, i) => x.lap === stopped[i].lap);
  const seqs = (k) => (k ? seqs(k - 1).flatMap((q) => ran.map((c) => [...q, c])) : ran.map((c) => [c]));
  const counts = new Set([...(sprint ? [0] : []), 1, 2, ...(stopped.length > 2 && stopped.length <= MAX_REVIEW_STOPS ? [stopped.length] : [])]);
  for (const k of counts) {
    for (const seq of seqs(k)) {
      if (needTwo && new Set(seq).size < 2) continue;
      const a = best(seq, false), b = a && a.stops.some((x) => x.under) ? best(seq, true) : null;
      for (const p of [a, b]) if (p && !isDriven(seq, p.stops)) plans.push({ start: seq[0], seq, stops: p.stops, delta: p.cost - drivenCost, sets: seq.map((c, i) => ({ compound: c, from: i ? p.stops[i - 1].lap : 0, to: p.stops[i]?.lap ?? N, startAge: i === 0 && c === mine[0].compound ? mine[0].startAge : 0 })) });
    }
  }
  plans.sort((a, b) => a.delta - b.delta || a.stops.length - b.stops.length);

  // ---------- how sure a difference is ----------
  // Three things: the tyres, as far as the two races use them differently; how much a stint is off by
  // itself, which shows in every stint that was driven; and the price of the stops they don't share.
  const offs = [...cars.values()].flatMap((c) => c.off.filter((v) => v.length >= 5).map((v) => median(v)));
  const stintOff = Math.max(0.05, 1.48 * (median(offs.map(Math.abs)) ?? 0.2));
  // The quickest of many plans that are really as good as each other comes out well ahead by luck
  // alone: about √(2·ln m) deviations for m of them. Only what is beyond that counts.
  // Not every car wears its tyres alike, and the model knows one slope per compound. What is left in a
  // long stint once the model is taken out shows how far this car is from it (s more a lap), and all the
  // cars together how far a car usually is, beyond what the scatter of the laps makes of it.
  const ownWear = wearOf(cars, driver, compounds);
  const luck = Math.max(BAND, Math.sqrt(2 * Math.log(Math.max(2, new Set(plans.map((p) => p.seq.join())).size))));
  const stopOff = /^worked out|^set/.test(green.source) ? STOP_OFF : 2 * STOP_OFF;
  const marginOf = (sets) => {
    const diff = Object.fromEntries(DRY.map((c) => [c, [0, 0]])), same = (l) => { const f = (x) => x.find((r) => l > r.from && l <= r.to), a = f(sets), b = f(mine); return a.compound === b.compound && a.startAge - a.from === b.startAge - b.from; };
    for (const [x, sign] of [[sets, 1], [mine, -1]]) for (const r of x) { const u = useIn(r.from, r.to, r.startAge); diff[r.compound][0] += sign * u[0]; diff[r.compound][1] += sign * u[1]; }
    let v = Math.max(0, model.variance(diff));
    for (const x of [sets, mine]) for (const r of x) { let n = 0; for (let l = r.from + 1; l <= r.to; l++) if (!same(l)) n += W[l] - W[l - 1]; v += (stintOff * n) ** 2; }
    const laps = (x) => new Set(x.slice(1).map((r) => r.from)), a = laps(sets), b = laps(mine);
    v += stopOff ** 2 * ([...a].filter((l) => !b.has(l)).length + [...b].filter((l) => !a.has(l)).length);
    // And whatever the model gets wrong about this driver's race as it was driven.
    const aged = Object.fromEntries(DRY.map((c) => [c, diff[c][1]])), wear = ownWear.of(aged);
    return Math.hypot(Math.max(TOSS_UP, luck * Math.sqrt(v + wear.variance)) + wear.bias, left || 0);
  };
  // A tyre counts as known up to an age that three cars drove it to. Beyond that a straight line through
  // younger laps is all there is.
  const seen = Object.fromEntries(ran.map((c) => {
    const on = stints.filter((s) => s.compound === c), oldest = {};
    for (const s of on) for (const p of s.laps) oldest[s.num] = Math.max(oldest[s.num] || 0, p.age);
    const ages = Object.values(oldest).sort((a, b) => b - a);
    return [c, { laps: on.reduce((n, s) => n + s.laps.length, 0), cars: ages.length, ages, to: ages[SEEN_BY - 1] || 0 }];
  }));
  const thinOf = (sets) => {
    const out = [];
    for (const c of new Set(sets.map((r) => r.compound))) {
      const to = Math.max(...sets.filter((r) => r.compound === c).map((r) => r.startAge + r.to - r.from)) - 1, n = seen[c].ages.filter((a) => a >= to - 1).length; // the lap in is never a clean one
      if (n < SEEN_BY) out.push(`${n ? `only ${n} ${n === 1 ? 'car' : 'cars'}` : 'no car'} had clean laps on ${c.toLowerCase()} tyres as old as this plan drives them (${to + 1} laps); there are ${seen[c].laps} clean laps on them by ${seen[c].cars} ${seen[c].cars === 1 ? 'car' : 'cars'}${seen[c].to ? `, ${SEEN_BY} of which got to ${seen[c].to}` : ''}`);
    }
    return out.length ? `${out.join('; ')}.`.replace(/^./, (x) => x.toUpperCase()) : null;
  };
  const title = (start, stops) => `${stops.length ? `${stops.length} ${stops.length === 1 ? 'stop' : 'stops'}` : 'No stops'} · ${[start, ...stops.map((x) => x.compound)].map(cap).join(' → ')}`;
  const pick = [], add = (p) => { if (p && !pick.includes(p)) pick.push(p); };
  const quiet = plans.find((p) => !p.stops.some((x) => x.under));
  const same = plans.filter((p) => p.seq.join() === mine.map((x) => x.compound).join());
  add(plans[0]); add(quiet); add(same[0]); add(same.find((p) => !p.stops.some((x) => x.under)));
  for (const k of counts) add(plans.find((p) => p.stops.length === k));
  for (const c of ran) add(plans.find((p) => p.start === c));
  for (const p of plans) if (pick.length < 7) add(p);
  pick.sort((a, b) => a.delta - b.delta);
  for (const p of pick) { p.margin = marginOf(p.sets); p.thin = thinOf(p.sets); }

  // ---------- the verdict ----------
  const s0 = (v) => `${Math.abs(v).toFixed(0)} s`, sameTyres = (p) => [...p.seq].sort().join() === mine.map((r) => r.compound).sort().join(); // in any order: the model sees no difference
  const say = (p) => `${title(p.start, p.stops)}${p.stops.length ? ` (lap ${p.stops.map((x) => x.lap).join(' and ')})` : ''}`;
  const lucky = (p) => [...new Set(p.stops.filter((x) => x.under).map((x) => wordOf[x.under]))].join(' and ');
  const sc = zones.some((z) => z.kind === 'sc' && z.from < to1 && z.to > from1), mix = Object.keys(ends).some((n) => carAt(n).sets.some((r) => WET.includes(r.compound)));
  const repair = lanes.filter((e) => e.n === driver && e.lap <= N && e.dur > usual + REPAIR).sort((a, b) => b.dur - a.dur)[0];
  // What keeps the model from judging at all, whatever the numbers say.
  const cant = repair ? `${repair.dur >= 120 ? `${Math.round(repair.dur / 60)} minutes` : `${Math.round(repair.dur)} s`} in the pits on lap ${repair.lap} decided this race, not the tyres`
    : left == null ? 'the time this driver took isn\'t known, so the model can\'t be checked against it' : sc ? 'there was a safety car, which closes the gaps up: time gained before it was lost again' : mix ? 'part of the field was on wet-weather tyres, so the laps say little about these' : null;
  const ahead = (p) => !cant && p.delta <= -p.margin, sure = (p) => ahead(p) && !p.thin && !p.seq.some((c) => compounds[c].source === 'assumed');
  // The surest of the quicker ones, not the one with the biggest number.
  const win = pick.filter(sure).sort((a, b) => a.delta / a.margin - b.delta / b.margin)[0], first = pick[0];
  let verdict;
  if (!first) verdict = { level: 'close', text: 'There is no other plan to hold it against.' };
  else if (cant) verdict = { level: 'close', text: `Can't be told: ${cant}.` };
  else if (win) {
    verdict = { level: 'quicker', text: `${say(win)} comes out about ${s0(win.delta)} quicker (give or take ${s0(win.margin)}), in clear air.${lucky(win) ? ` It counts on a cheap stop under ${lucky(win)}, which nobody could know beforehand.${quiet && quiet !== win ? ` Without one the best is ${say(quiet)}, ${quiet.delta < 0 ? `${s0(quiet.delta)} quicker` : `${s0(quiet.delta)} slower`}${Math.abs(quiet.delta) < quiet.margin ? ': too close to call' : ''}.` : ''}` : ''}` };
  } else {
    const rest = plans.filter((p) => !sameTyres(p)).slice(0, 1).map((p) => ((p.margin ??= marginOf(p.sets)), p))[0];
    if (rest && rest.delta >= rest.margin && first.delta > -TOSS_UP) verdict = { level: 'best', text: `Nothing else that was possible comes out quicker. The next best with other tyres, ${say(rest)}, is about ${s0(rest.delta)} slower (give or take ${s0(rest.margin)}).` };
    else {
      const why = first.seq.some((c) => compounds[c].source === 'assumed') ? `too little was seen of the ${first.seq.filter((c) => compounds[c].source === 'assumed').map((c) => c.toLowerCase())[0]} tyre` : ahead(first) && first.thin ? 'it drives tyres to an age that too few cars did' : `the model can be off by ${s0(first.margin)}`;
      verdict = { level: 'close', text: `Too close to call. The quickest plan, ${say(first)}, comes out ${first.delta < -0.5 ? `${s0(first.delta)} quicker` : first.delta > 0.5 ? `${s0(first.delta)} slower` : 'level'}${lucky(first) ? ` with a cheap stop under ${lucky(first)}` : ''}, but ${why}.${ahead(first) && first.thin ? ` ${first.thin}` : ''}` };
    }
  }

  // ---------- how far to trust it ----------
  const errors = clean.map(Math.abs), typical = median(errors), inIt = [...new Set([...mine.map((r) => r.compound), ...(first?.seq || [])])];
  const known = inIt.reduce((a, c) => a + compounds[c].learnt, 0) / inIt.length, perLap = totalError == null ? null : Math.abs(left) / N;
  let score = 20 * Math.min(1, clean.length / 25) + 35 * known + 25 * Math.min(1, Math.max(0, (0.8 - typical) / 0.6)) + (/^worked out|^set/.test(green.source) ? 10 : 5) + (perLap == null ? 0 : 10 * Math.max(0, 1 - perLap / 0.5));
  const reasons = [`${clean.length} clean laps, typically ${typical.toFixed(2)} s off the model`, `The laps of the field settle ${Math.round(known * 100)}% of what isn't known about these tyres beforehand`, `A stop: ${green.secs} s, ${green.source}`];
  if (totalError != null) reasons.push(`The model makes the race that was driven ${s0(totalError)} ${totalError < 0 ? 'quicker' : 'slower'} than it was`);
  if (unknown) reasons.push(`${unknown} ${unknown === 1 ? 'lap has' : 'laps have'} nothing to go by`);
  if (repair) { score = Math.min(score, 44); reasons.push('A long repair isn\'t in the model'); }
  if (sc) { score = Math.min(score, 44); reasons.push('A safety car closed the gaps up, so time gained before it says little'); }
  if (mix) { score = Math.min(score, 44); reasons.push('Part of the field was on wet-weather tyres'); }
  if (extra.length && left != null) reasons.push(`Without what can be put a number on (${extra.map((x) => `lap ${x.lap}: ${s0(x.secs)} ${x.what}`).join(', ')}) it is ${s0(left)} off`);
  const inWin = new Set((win || first)?.seq || []), signed = (v) => `${Math.abs(v).toFixed(3)} s a lap ${v > 0 ? 'more' : 'less'}`;
  for (const w of ownWear.list) if (w.clear) { score = Math.min(score, 64); reasons.push(`On ${w.compound.toLowerCase()} tyres this driver lost ${signed(w.diff)} than the field did, over ${w.laps} clean laps; the margins are wider for it`); }
  const unbacked = [...inWin].filter((c) => !ownWear.list.some((w) => w.compound === c));
  if (win && unbacked.length) { score = Math.min(score, 74); reasons.push(`This driver had no long stint on ${unbacked.map((c) => c.toLowerCase()).join(' or ')} tyres, so how they wear is taken from other cars`); }
  if ((win || first)?.thin) { score = Math.min(score, 64); reasons.push((win || first).thin.slice(0, -1)); }
  if (verdict.level === 'close') score = Math.min(score, 74);
  score = Math.round(score);

  return {
    ok: true, reason: null, driver, totalLaps: total, laps: N,
    driven: { start: mine[0].compound, stops: stopped, label: title(mine[0].compound, stopped), modelled: round(modelled, 1), measured, position: Number(me.Position) || null },
    plans: pick.map((p) => ({ start: p.start, stops: p.stops, modelled: round(modelled + p.delta, 1), delta: round(p.delta, 1), margin: round(p.margin, 1), hindsight: p.stops.some((x) => x.under), assumed: p.seq.some((c) => compounds[c].source === 'assumed'), thin: p.thin, label: title(p.start, p.stops) })),
    verdict, fit: { laps: clean.length, medianErrorS: round(typical), totalErrorS: round(totalError, 1), attributed: extra, leftErrorS: round(left, 1), wear: ownWear.list.map((w) => ({ ...w, diff: round(w.diff, 3) })) },
    model: { compounds: Object.fromEntries(Object.entries(slimOf(compounds)).filter(([c]) => ran.includes(c))), reference: model.reference, base: round(own.base), fuelPerLap: round(fuel, 4), outLap: OUT_LAP, pitLoss: { secs: green.secs, source: green.source, sc: slowLoss.sc.secs, vsc: slowLoss.vsc.secs }, longest },
    confidence: { level: score >= 75 ? 'high' : score >= 45 ? 'medium' : 'low', score, reasons },
    inputs: [
      { label: 'Race time', value: measured == null ? 'not known' : clockOf(measured), kind: 'derived' },
      ...extra.map((x) => ({ label: `Lap ${x.lap}: ${x.what}`, value: `${x.secs} s, taken out of the race time`, kind: 'estimate' })),
      { label: 'The same race in the model', value: clockOf(modelled), kind: 'estimate' },
      { label: 'Clean laps by this driver', value: String(clean.length), kind: 'derived' },
      { label: 'A stop at racing speed', value: `${green.secs} s (${green.source})`, kind: 'estimate' },
      ...['sc', 'vsc'].filter((k) => zones.some((z) => z.kind === k)).map((k) => ({ label: `A stop under ${wordOf[k]}`, value: `${slowLoss[k].secs} s (${slowLoss[k].source})`, kind: 'estimate' })),
      ...ran.map((c) => ({ label: cap(c), value: `${compounds[c].offset >= 0 ? '+' : '−'}${Math.abs(compounds[c].offset).toFixed(2)} s against the ${model.reference.toLowerCase()}, ${compounds[c].deg.toFixed(3)} s more per lap`, kind: 'estimate' })),
    ],
    assumptions: [
      'With hindsight: stops cost what they cost at that moment, safety cars included. Nobody knew that during the race',
      'Every plan is compared with the model\'s time for the race that was driven, not with the real one',
      `Every stint at least ${MIN_STINT} laps, and none longer than somebody ran that compound: ${ran.map((c) => `${c.toLowerCase()} ${longest[c]}`).join(', ')}`,
      sprint ? 'No compulsory stop in a sprint' : 'Two different dry compounds in every plan',
      'Tyres wear alike on every car, but for what this driver\'s own long stints say',
      `A tyre counts as known up to the age that ${SEEN_BY} cars drove it to: ${ran.map((c) => `${c.toLowerCase()} ${seen[c].to || 'none'} (${seen[c].laps} clean laps, ${seen[c].cars} ${seen[c].cars === 1 ? 'car' : 'cars'})`).join(', ')}. Beyond that a plan goes by a straight line`,
      'The first lap and the laps behind a safety car as they were',
      `About ${sprint ? Math.round(kilos / SPRINT_SHARE) : kilos} kg of fuel at the start, each kilo worth ${KG} s a lap`,
    ],
    limitations: REVIEW_LIMITS,
  };
}
// How a car's tyres wore against the model's one slope per compound, from its stints of LONG laps or more:
// `list` for what it drove, `of(aged)` for what that can do to a plan (compound → ages added up, plan − driven).
function wearOf(cars, driver, compounds) {
  const slopes = []; // { n, compound, laps, b: s a lap, v: variance }
  for (const c of cars.values()) for (const s of c.long || []) {
    const k = s.pts.length, mx = s.pts.reduce((a, p) => a + p[0], 0) / k, my = s.pts.reduce((a, p) => a + p[1], 0) / k;
    const xx = s.pts.reduce((a, p) => a + (p[0] - mx) ** 2, 0), b = s.pts.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0) / xx;
    // Laps in a row aren't independent (traffic, an engine turned down): twice the plain variance.
    slopes.push({ n: c.n, compound: s.compound, laps: k, b, v: 2 * s.pts.reduce((a, p) => a + (p[1] - my - b * (p[0] - mx)) ** 2, 0) / (k - 2) / xx });
  }
  // How far a car's wear usually is from the model's (squared): so far that, with the scatter of its laps,
  // half of the stints are within what half of them should be. Short stints scatter most, and count so.
  const rest = slopes.filter((s) => s.n !== driver && s.v > 0);
  let spread = 0.02 ** 2;
  if (rest.length >= 5) {
    let lo = 0, hi = 0.3 ** 2;
    const wide = (x) => median(rest.map((s) => s.b ** 2 / (s.v + x))) > 0.455; // the median of a squared normal deviate
    if (!wide(0)) hi = 0;
    for (let i = 0; i < 30 && hi; i++) { const x = (lo + hi) / 2; if (wide(x)) lo = x; else hi = x; }
    spread = hi;
  }
  const pool = (xs) => { if (!xs.length) return null; const w = xs.reduce((a, s) => a + 1 / s.v, 0), diff = xs.reduce((a, s) => a + s.b / s.v, 0) / w, v = 1 / w; return { diff, v, laps: xs.reduce((a, s) => a + s.laps, 0), clear: Math.abs(diff) > 2 * Math.sqrt(v) && Math.abs(diff) > 0.01 }; };
  const mine = slopes.filter((s) => s.n === driver && s.v > 0), all = pool(mine), by = Object.fromEntries(DRY.map((c) => [c, pool(mine.filter((s) => s.compound === c))]));
  // What is expected of a tyre: what was seen, less so the less it says; on one not driven, what the others showed.
  const expect = (c) => { const p = by[c] || all; if (!p) return [0, spread]; const w = spread / (spread + p.v); return [p.clear ? p.diff : p.diff * w, by[c] ? spread * (1 - w) : spread]; };
  return {
    list: DRY.filter((c) => by[c]).map((c) => ({ compound: c, laps: by[c].laps, diff: by[c].diff, clear: by[c].clear })),
    of(aged) {
      const e = DRY.map((c) => [aged[c] || 0, ...expect(c)]);
      // Whether a tyre that wasn't driven wore in the same way isn't known: whichever of the two is worse.
      const off = (which) => Math.abs(DRY.reduce((s, c, i) => (which(c) ? s + e[i][0] * e[i][1] : s), 0));
      return { bias: Math.max(off(() => true), off((c) => by[c])), variance: Math.max(e.reduce((s, [a, , v]) => s + a * a * v, 0), e.reduce((s, [a, , v]) => s + a * Math.sqrt(v), 0) ** 2) };
    },
  };
}
const clockOf = (secs) => { const v = Math.round(secs); return `${Math.floor(v / 3600)}:${String(Math.floor(v / 60) % 60).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`; };
