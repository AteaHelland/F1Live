// Overtakes on track, worked out from the order in the timing: car A was behind car B and is now
// ahead of it, and neither the pits nor a neutralised race explains it.
//
// F1 has a feed of its own (OvertakeSeries), but it logs every place gained: through pit stops, on
// the opening lap and behind the safety car as well (checked on Las Vegas 2026: the same 323 gains
// and 363 places as in the timing, plus an extra entry for each time a car took the lead).
const FLICKER_MS = 5000;   // swapped back this soon: the timing wavering, not two overtakes
const SETTLE_MS = 30000;   // judged after this long, when a stop or a retirement has shown
const PIT_BEFORE = 10000;  // a car this close to pitting is already slowing down for it
const PIT_AFTER = 10000;   // and its place isn't settled until the next timing points after the exit

export class PassWatch {
  constructor() { this.reset(); }

  reset() {
    this.pos = {};       // car → position
    this.ahead = {};     // "a|b" → the one ahead
    this.pits = {};      // car → [[in, out], …]
    this.gone = {};      // car → when it retired or stopped
    this.pending = [];
  }

  // Call after `item` has been applied to `state`. Returns the overtakes settled by now:
  // [{ t, n: who passed, o: whom }].
  see(item, state) {
    if (item.kind === 'snap') {
      const pits = this.pits, gone = this.gone;
      this.reset(); // the order may have changed while we weren't looking
      Object.assign(this, { pits, gone });
      this.lines(item.t, state.TimingData?.Lines, null);
      return [];
    }
    if (item.topic === 'TimingData') this.lines(item.t, item.data?.Lines, state);
    return this.pending.length && item.t - this.pending[0].t > SETTLE_MS ? this.settle(item.t) : [];
  }

  lines(t, lines, state) {
    const moved = [];
    for (const [n, l] of Object.entries(lines || {})) {
      if (!l || typeof l !== 'object') continue;
      const stops = (this.pits[n] ||= []), last = stops[stops.length - 1];
      if (l.InPit === true && !(last && last[1] === Infinity)) stops.push([t, Infinity]);
      if (l.InPit === false && last && last[1] === Infinity) last[1] = t;
      if (l.Retired === true || l.Stopped === true) this.gone[n] ??= t;
      else if (l.Retired === false || l.Stopped === false) delete this.gone[n];
      const p = Number(l.Position);
      if (p > 0 && p !== this.pos[n]) { this.pos[n] = p; moved.push(n); }
    }
    // Racing, and past the opening lap?
    const on = state && state.SessionStatus?.Status === 'Started' && ['1', '2'].includes(String(state.TrackStatus?.Status ?? '1'));
    for (const n of moved) {
      for (const m of Object.keys(this.pos)) {
        if (m === n || this.pos[m] === this.pos[n]) continue; // equal: the other's update is still to come
        const key = Number(n) < Number(m) ? `${n}|${m}` : `${m}|${n}`;
        const front = this.pos[n] < this.pos[m] ? n : m, back = front === n ? m : n;
        const was = this.ahead[key];
        this.ahead[key] = front;
        if (was === undefined || was === front) continue;
        const undone = this.pending.findIndex((p) => p.n === back && p.o === front && t - p.t < FLICKER_MS);
        if (undone >= 0) { this.pending.splice(undone, 1); continue; }
        if (on && Number(state.TimingData?.Lines?.[front]?.NumberOfLaps) >= 1) this.pending.push({ t, n: front, o: back });
      }
    }
  }

  // Judge the ones whose time is up (all of them without `now`).
  settle(now = Infinity) {
    const out = [], wait = [];
    const pitting = (n, t) => (this.pits[n] || []).some(([a, b]) => a < t + PIT_BEFORE && b > t - PIT_AFTER);
    for (const p of this.pending) {
      if (now - p.t <= SETTLE_MS) { wait.push(p); continue; }
      if (pitting(p.n, p.t) || pitting(p.o, p.t)) continue;
      if (this.gone[p.o] != null && this.gone[p.o] - p.t < SETTLE_MS) continue; // it was breaking down
      out.push(p);
    }
    this.pending = wait;
    return out;
  }
}
