// Every lap of every driver in a session, with what is known about it: time, sectors, tyres, pits,
// neutralisations and deletions. Read from the state and the history entries alone.
import { list } from '../public/merge.js';
import { lapStints, neutralTimes, parseLap, pitLapsOf } from '../public/stints.js';
import { deletedLaps } from '../public/tracklimits.js';

const ms3 = (v) => (v == null ? null : Math.round(v * 1000) / 1000);
export const fmtLap = (t) => { const v = Math.round(t * 1000); return `${Math.floor(v / 60000)}:${((v % 60000) / 1000).toFixed(3).padStart(6, '0')}`; };
export const colourOf = (d) => (/^[0-9a-f]{6}$/i.test(d?.TeamColour || '') ? `#${d.TeamColour}` : null);

// car → [{ lap, t, time, secs, derived, s, compound, tyreAge, stint, fresh, pit, neutralised, deleted, best, off }]
//   t: when the lap was counted, on the feed's clock; end: when it ended, as well as can be told. derived: the time is the three sectors added up,
//   as F1 sent none for this lap. off: the clock doesn't agree with the lap time, in seconds.
export function lapsOf(state, entries) {
  const race = state?.SessionInfo?.Type === 'Race';
  const app = state?.TimingAppData?.Lines || {};
  const pits = pitLapsOf(entries), neutral = neutralTimes(entries);
  const del = deletedLaps(list(state?.RaceControlMessages?.Messages)).laps;
  const by = new Map(), secs = new Map();
  for (const e of entries) {
    const m = e.k === 'lap' ? by : e.k === 'sec' ? secs : null;
    if (m) { if (!m.has(e.n)) m.set(e.n, []); m.get(e.n).push(e); }
  }
  const out = {};
  for (const [num, laps] of by) {
    laps.sort((a, b) => a.lap - b.lap);
    const pit = pits[num], last = laps[laps.length - 1].lap;
    const ranges = lapStints(app[num]?.Stints, last, pit, race);
    const mine = secs.get(num) || [];
    let best = null, before = null;
    const rows = laps.map((e, i) => {
      const prev = laps[i - 1]?.lap === e.lap - 1 ? laps[i - 1] : null;
      let t = parseLap(e.time), derived = false, s = null;
      // The same time as the lap before means no new one came (a lap through the garage).
      if (t != null && prev && prev.time === e.time) t = null;
      const near = mine.filter((x) => Math.abs(x.t - e.t) < 5000);
      const sum = (x) => ms3(x.s3[0] + x.s3[1] + x.s3[2]);
      if (t != null) s = near.find((x) => Math.abs(sum(x) - t) < 0.06)?.s3 || null;
      else if (near.length && prev && Math.abs(sum(near[0]) - (e.t - prev.t) / 1000) < 0.5) { s = near[0].s3; t = sum(near[0]); derived = true; }
      const k = ranges.findIndex((r) => e.lap > r.from && e.lap <= r.to), r = ranges[k];
      const from = t != null ? e.t - t * 1000 : prev?.t ?? e.t;
      // Sector 3 ends with the lap; the count of laps this entry goes by can come seconds later.
      const s3 = s && near.find((x) => x.s3 === s);
      const end = s3 && e.t - s3.t > 1000 ? s3.t : e.t;
      const row = {
        lap: e.lap, t: e.t, end, time: t == null ? null : derived ? fmtLap(t) : e.time, secs: ms3(t), derived, s: s && [...s],
        compound: r ? r.compound : null, tyreAge: r ? Math.max(0, e.lap + r.startAge) : null, stint: r ? k + 1 : null, fresh: r ? r.fresh : null,
        pit: pit?.has(e.lap) || (race && r && k < ranges.length - 1 && e.lap === r.to) ? 'in'
          : pit?.has(e.lap - 1) || (r && e.lap === r.from + 1 && (k > 0 || !race)) ? 'out' : null,
        neutralised: neutral.some(([a, b]) => a < e.t && b > from),
        deleted: del.some((d) => d.car === num && (d.time ? d.time === e.time && t != null : d.lap === e.lap)),
        best: false, off: t != null && prev && before ? ms3((end - before) / 1000 - t) : null,
      };
      before = end;
      if (row.secs != null && !row.deleted && !(best && best.secs <= row.secs)) best = row;
      return row;
    });
    if (best) best.best = true;
    out[num] = rows;
  }
  return out;
}

// The cars of a session, in the order it stands or ended.
export function driversOf(state) {
  const dl = state?.DriverList || {}, lines = state?.TimingData?.Lines || {};
  return [...new Set([...Object.keys(lines), ...Object.keys(dl)])].filter((n) => /^\d{1,3}$/.test(n) && (dl[n]?.Tla || lines[n]?.Position))
    .sort((a, b) => (Number(lines[a]?.Position) || 99) - (Number(lines[b]?.Position) || 99) || a - b)
    .map((n) => ({ num: n, tla: dl[n]?.Tla || n, name: dl[n]?.FullName || dl[n]?.BroadcastName || '', team: dl[n]?.TeamName || '', color: colourOf(dl[n]) }));
}
