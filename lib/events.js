// What happens in a session, read from the live feed as it comes in: flags, safety cars, starts and
// ends, stops, places, penalties. Goes by the feed's own times and holds no timers, so a recording
// played through it gives the same events.
//
// A snapshot (the state after connecting) never raises anything by itself: it says what is already
// known. Only race control messages in it that are new and fresh do, as nothing else tells of what
// happened while the connection was down.
import crypto from 'node:crypto';
import { list } from '../public/merge.js';
import { carsIn, parseInvestigation, parsePenalty } from '../public/racecontrol.js';
import { parseDeleted } from '../public/tracklimits.js';

const FRESH = 2 * 60000;      // a message older than this is no news
const FLAP = 10000;           // back to a status it only just left: one event
const TOLD = 90000;           // race control and the track status say the same thing about this close together
const CLEAR = 3000;           // the track is clear once it has been for this long
const SETTLE = 10000;         // a place counts when it has been held this long
const PIT_AFTER = 45000;      // places change through a stop until this long after it
const DROP = 3, DROP_MS = 20000; // this many places lost this quickly: a car in trouble, not passed by each in turn
const CAR = /^\d{1,3}$/;
const OVER = ['Finished', 'Finalised', 'Ends'];
const KIND = { 2: 'yellow', 4: 'sc', 5: 'red', 6: 'vsc', 7: 'vscEnd' };
const TRACK = {
  sc: ['sc', 'warn', 'Safety car'], vsc: ['vsc', 'warn', 'Virtual safety car'], vscEnd: ['vsc', 'info', 'Virtual safety car ending'],
  red: ['red', 'critical', 'Red flag'], yellow: ['yellow', 'warn', 'Yellow flag'], green: ['green', 'info', 'Track clear'],
};
const utcOf = (s) => (s ? Date.parse(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`) : NaN);
const say = (s) => { const t = String(s || '').trim(); return t.charAt(0) + t.slice(1).toLowerCase(); };
// Race control's capitals as a sentence, with codes and Q1 left as they are.
const sentence = (s) => say(s).replace(/\((\w{3})\)/g, (x) => x.toUpperCase()).replace(/\b(?:s?q[123]|drs|vsc|fia|gmt)\b/g, (x) => x.toUpperCase());
const and = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 10);

export class EventWatch {
  // `known(id)`: raised before (perhaps before a restart); `note(id)`: remember this one.
  constructor({ known = () => false, note = () => {} } = {}) { Object.assign(this, { known, note }); this.reset(null); }

  reset(key) {
    this.key = key;
    this.tag = key ? hash(key).slice(0, 6) : '';
    this.track = null;          // status code
    this.left = {};             // kind → when it last ended
    this.told = {};             // kind → when it was last raised
    this.early = {};            // kind → when a message raised it before its track status came
    this.green = null;          // since when it's clear, until that is raised
    this.status = null; this.started = false; this.part = 0;
    this.inPit = {}; this.pitAt = {}; this.gone = {};
    this.pos = {}; this.since = {}; this.ahead = {}; // car → place, since when, who was in front when it last settled
    this.path = {}; this.drops = {}; // car → its places lately; when it was last seen dropping back
    this.looked = 0;
  }

  // Call after `item` has been applied to `state`. Returns the events it brings, in order.
  see(item, state, key) {
    const out = [];
    if (!key) return out;
    if (item.kind === 'snap') { this.baseline(item.t, state, key, out); return out; }
    if (key !== this.key) this.baseline(item.t, state, key, null);
    const { topic, data, t } = item;
    if (this.green != null && t - this.green >= CLEAR) { this.green = null; this.raise(out, t, state, 'green', 'track'); }
    if (topic === 'TrackStatus') this.onTrack(t, data?.Status, state, out);
    else if (topic === 'SessionStatus') this.onSession(t, data?.Status, state, out);
    else if (topic === 'RaceControlMessages') for (const m of list(data?.Messages)) this.onMessage(t, m, state, out);
    else if (topic === 'TimingData') this.onTiming(t, data?.Lines, state, out);
    return out;
  }

  baseline(t, state, key, out) {
    const back = key === this.key; // the same session again, after a reconnect
    if (!back) this.reset(key);
    const code = String(state.TrackStatus?.Status ?? '1');
    this.green = null;
    this.status = state.SessionStatus?.Status || null;
    this.started ||= this.status != null && this.status !== 'Inactive';
    this.part = Number(state.TimingData?.SessionPart) || 0;
    this.inPit = {}; this.pos = {}; this.since = {}; this.ahead = {};
    for (const [n, l] of Object.entries(state.TimingData?.Lines || {})) {
      if (!l || typeof l !== 'object' || !CAR.test(n)) continue;
      this.inPit[n] = l.InPit === true;
      if (l.InPit === true) this.pitAt[n] = t;
      this.gone[n] = Boolean(l.Retired || l.Stopped);
      if (Number(l.Position) > 0) this.pos[n] = Number(l.Position);
    }
    for (const n of Object.keys(this.pos)) this.ahead[n] = this.inFront(n);
    // After a reconnect the messages are read against the status from before it: a red flag that came
    // meanwhile is news. The first time, the status now is simply how things are.
    if (!back) this.track = code;
    for (const m of list(state.RaceControlMessages?.Messages)) this.onMessage(t, m, state, out, back);
    if (this.track !== code && KIND[this.track]) this.left[KIND[this.track]] = t;
    this.track = code;
    delete this.early[KIND[code]]; // its status is here already
  }

  // `out` is null while there is nobody to tell.
  event(out, t, state, category, severity, id, title, body = '', nums = [], data = {}) {
    id = `${this.tag}-${id}`;
    if (!out || this.known(id)) return;
    this.note(id);
    const dl = state.DriverList || {}, si = state.SessionInfo || {};
    out.push({
      id, t, session: this.key, sessionName: [si.Meeting?.Circuit?.ShortName || si.Meeting?.Name, si.Name].filter(Boolean).join(' · '), category, severity, title, body,
      drivers: nums, tlas: nums.map((n) => (Object.hasOwn(dl, n) && dl[n]?.Tla) || n), data,
    });
  }

  // ---------- track ----------
  raise(out, t, state, kind, via) {
    const [category, severity, title] = TRACK[kind];
    this.told[kind] = t;
    if (via === 'message') this.early[kind] = t;
    this.event(out, t, state, category, severity, `${kind}-${Math.round(t / 1000)}`, title, this.lapText(state), [], { kind, via });
  }
  onTrack(t, status, state, out) {
    if (status == null) return;
    const code = String(status), was = this.track;
    if (code === was) return;
    this.track = code;
    if (KIND[was]) this.left[KIND[was]] = t;
    this.green = null;
    if (code === '1') { if (KIND[was]) this.green = t; return; }
    const kind = KIND[code];
    if (!kind) return;
    const early = t - (this.early[kind] ?? -Infinity) < TOLD; // race control said so first
    delete this.early[kind];
    if (early || t - (this.left[kind] ?? -Infinity) < FLAP) return;
    this.raise(out, t, state, kind, 'track');
  }

  // ---------- session ----------
  // What is running, in words: "Race", "Q2".
  running(state) {
    const si = state.SessionInfo || {}, part = Number(state.TimingData?.SessionPart) || 0;
    if (si.Type !== 'Qualifying' || !part) return { name: si.Name || 'Session', part: 0, last: true };
    const parts = list(state.TimingData?.NoEntries).length || 3;
    return { name: `${/sprint/i.test(si.Name || '') ? 'SQ' : 'Q'}${part}`, part, last: part >= parts };
  }
  onSession(t, status, state, out) {
    if (!status || status === this.status) return;
    const was = this.status;
    this.status = status;
    const run = this.running(state);
    if (status === 'Started') {
      // Green again after a stop is not a new start; the next part of qualifying is.
      const again = this.started && !OVER.includes(was) && this.part === run.part;
      if (again) this.event(out, t, state, 'session', 'info', `resumed-${Math.round(t / 1000)}`, `${run.name} resumed`, '', [], { kind: 'resumed', part: run.part || null });
      else this.event(out, t, state, 'session', 'info', `started-${run.part}`, `${run.name} started`, '', [], { kind: 'started', part: run.part || null });
      this.started = true;
      this.part = run.part;
    } else if (OVER.includes(status) && this.started && !OVER.includes(was)) {
      // Qualifying shows "Finished" after every part: only the last one ends the session.
      const name = run.last ? state.SessionInfo?.Name || run.name : run.name;
      this.event(out, t, state, 'session', 'info', `finished-${run.part}`, `${name} finished`, '', [], { kind: run.last ? 'finished' : 'partFinished', part: run.part || null });
    }
  }

  // ---------- race control ----------
  // `flags`: may it tell of a flag or a safety car? Not from the first snapshot of a session.
  onMessage(t, m, state, out, flags = true) {
    if (!m?.Message) return;
    const text = String(m.Message).trim(), up = text.toUpperCase(), id = `rc-${hash(`${m.Utc}|${up}`)}`;
    if (this.known(`${this.tag}-${id}`)) return; // sent again, or known from before a reconnect
    const utc = utcOf(m.Utc);
    if (!out || !(t - utc < FRESH)) { this.note(`${this.tag}-${id}`); return; }
    // Said by the track status as well, usually; this is for when that was missed.
    const kind = m.Flag === 'RED' || /^RED FLAG/.test(up) ? 'red' : /^(?:VSC|VIRTUAL SAFETY CAR) DEPLOYED/.test(up) ? 'vsc' : /^(?:VSC|VIRTUAL SAFETY CAR) ENDING/.test(up) ? 'vscEnd' : /^SAFETY CAR DEPLOYED/.test(up) ? 'sc' : null;
    if (kind) {
      this.note(`${this.tag}-${id}`);
      if (flags && KIND[this.track] !== kind && t - Math.max(this.told[kind] ?? -Infinity, this.left[kind] ?? -Infinity) > TOLD) this.raise(out, t, state, kind, 'message');
      return;
    }
    const ev = (category, severity, title, body, nums, data) => this.event(out, t, state, category, severity, id, title, body, nums, { ...data, message: text });
    if (/^SAFETY CAR IN THIS LAP/.test(up)) return ev('sc', 'info', 'Safety car in this lap', '', [], { kind: 'scEnd' });
    // Flags for a stretch of track or for one car being lapped come by the dozen; the track status
    // has what matters of them.
    if (m.Category === 'Flag' && !/BLACK/.test(`${m.Flag} ${up}`)) return this.note(`${this.tag}-${id}`);
    const who = (nums) => and(nums.map((n) => state.DriverList?.[n]?.Tla || `car ${n}`));

    const p = parsePenalty(text);
    if (p) {
      const what = { time: `${p.secs}-second penalty`, dt: 'Drive-through penalty', sg: p.secs ? `${p.secs}-second stop-and-go penalty` : 'Stop-and-go penalty', grid: `${p.secs}-place grid penalty` }[p.kind];
      const lower = what.charAt(0).toLowerCase() + what.slice(1), data = { kind: p.kind, secs: p.secs, status: p.served ? 'served' : p.withdrawn ? 'withdrawn' : 'given' };
      if (p.served) return ev('penalty', 'info', `${who([p.car])}: ${lower} served`, say(p.reason), [p.car], data);
      if (p.withdrawn) return ev('penalty', 'info', `${who([p.car])}: ${lower} withdrawn`, say(p.reason), [p.car], data);
      return ev('penalty', 'warn', `${what} for ${who([p.car])}`, say(p.reason), [p.car], data);
    }
    const inv = parseInvestigation(text);
    if (inv) {
      const reason = say(/ - (.+)$/.exec(up)?.[1]), turn = /\bTURN (\d+)/.exec(up)?.[1], names = who(inv.cars);
      const after = /AFTER THE (RACE|SESSION|SPRINT|QUALIFYING)/.exec(up)?.[1]?.toLowerCase() || 'session';
      const title = { noted: 'Incident noted', open: 'Under investigation', later: `To be investigated after the ${after}`, closed: 'No further action' }[inv.stage];
      return ev('investigation', inv.stage === 'open' ? 'warn' : 'info', names ? `${title}: ${names}` : title, [turn && `Turn ${turn}`, reason].filter(Boolean).join(' · '), inv.cars, { stage: inv.stage });
    }
    const del = parseDeleted(text), nums = carsIn(text).filter((n) => Object.hasOwn(state.DriverList || {}, n));
    if (del?.kind === 'deleted') return ev('raceControl', 'info', `${who([del.car])}: lap time deleted`, [del.time, del.limits ? 'track limits' : say(del.reason), del.turn && `turn ${del.turn}`].filter(Boolean).join(' · '), [del.car], { kind: 'deleted' });
    ev('raceControl', 'info', sentence(text), '', nums, { kind: 'message' });
  }

  // ---------- cars ----------
  racing(state) { return state.SessionInfo?.Type === 'Race' && this.status === 'Started' && this.track !== '5'; }
  lapText(state) {
    const c = state.SessionInfo?.Type === 'Race' && state.LapCount;
    return c?.CurrentLap ? `Lap ${c.CurrentLap}${c.TotalLaps ? ` of ${c.TotalLaps}` : ''}` : '';
  }
  inFront(n) { return new Set(Object.keys(this.pos).filter((m) => this.pos[m] < this.pos[n])); }

  onTiming(t, lines, state, out) {
    const part = Number(state.TimingData?.SessionPart) || 0;
    // The count of the parts can come after the part has begun, so `part` is only taken over there.
    if (!this.started) this.part = part;
    for (const [n, l] of Object.entries(lines || {})) {
      if (!l || typeof l !== 'object' || !CAR.test(n)) continue;
      if (l.Retired !== undefined || l.Stopped !== undefined) { const x = state.TimingData.Lines[n]; this.gone[n] = Boolean(x?.Retired || x?.Stopped); }
      if (typeof l.InPit === 'boolean' && l.InPit !== this.inPit[n]) {
        this.inPit[n] = l.InPit;
        this.pitAt[n] = t;
        if (l.InPit) this.onPit(t, n, state, out);
      }
      const p = Number(l.Position);
      if (p > 0 && p !== this.pos[n]) {
        const path = (this.path[n] ||= []);
        path.push([t, this.pos[n] || p]);
        while (path.length && t - path[0][0] > DROP_MS) path.shift();
        this.pos[n] = p; this.since[n] = t;
        if (p - path[0][1] >= DROP) this.onDrop(t, n, path[0][1], state, out);
      }
    }
    if (t - this.looked < 1000) return;
    this.looked = t;
    for (const n of Object.keys(this.since)) if (t - this.since[n] >= SETTLE) { delete this.since[n]; this.onPlace(t, n, state, out); }
  }

  onPit(t, n, state, out) {
    const line = state.TimingData.Lines[n], laps = Number(line?.NumberOfLaps) || 0;
    if (!this.racing(state) || !laps || this.gone[n]) return;
    const sets = list(state.TimingAppData?.Lines?.[n]?.Stints), set = sets[sets.length - 1];
    const tyre = set?.Compound && set.Compound !== 'UNKNOWN' ? `${say(set.Compound)}, ${Number(set.TotalLaps) || 0} laps old` : '';
    const lap = laps + 1;
    this.event(out, t, state, 'pit', 'info', `pit-${n}-${lap}`, `${state.DriverList?.[n]?.Tla || n} is in the pits`, [`Lap ${lap}`, this.pos[n] && `P${this.pos[n]}`, tyre].filter(Boolean).join(' · '), [n], { lap, position: this.pos[n] || null, compound: set?.Compound || null, tyreAge: Number(set?.TotalLaps) || null });
  }

  // F1 says that a car has stopped a minute or more later; its places tell sooner.
  onDrop(t, n, from, state, out) {
    if (this.gone[n] || this.inPit[n] || t - (this.pitAt[n] ?? -Infinity) < PIT_AFTER || !(Number(state.TimingData?.Lines?.[n]?.NumberOfLaps) >= 1)) return;
    const news = !(t - (this.drops[n] ?? -Infinity) < 60000);
    this.drops[n] = t;
    if (!news || !this.racing(state) || !['1', '2'].includes(this.track)) return;
    this.event(out, t, state, 'position', 'warn', `drop-${n}-${Math.round(t / 1000)}`, `${state.DriverList?.[n]?.Tla || n} is dropping back`, `From P${from} to P${this.pos[n]} within ${DROP_MS / 1000} seconds`, [n], { places: from - this.pos[n], position: this.pos[n] });
  }

  // A car has held its place for a while. The ones it got past on track count; the ones that stopped,
  // broke down or were passed on the first lap or behind a safety car don't.
  onPlace(t, n, state, out) {
    const before = this.ahead[n], now = (this.ahead[n] = this.inFront(n));
    if (!before || !this.racing(state) || !['1', '2'].includes(this.track)) return;
    if (!(Number(state.TimingData?.Lines?.[n]?.NumberOfLaps) >= 1) || this.stopped(n, t)) return;
    const passed = [...before].filter((m) => !now.has(m) && this.pos[m] && !this.stopped(m, t));
    const lost = [...now].filter((m) => !before.has(m) && !this.stopped(m, t));
    if (passed.length <= lost.length) return; // the other car's event tells of it
    const tla = (m) => state.DriverList?.[m]?.Tla || m;
    const place = this.pos[n], places = passed.length - lost.length;
    this.event(out, t, state, 'position', 'info', `pos-${n}-${place}-${Math.round(t / 1000)}`, `${tla(n)} up to P${place}`, `Passed ${and(passed.map(tla))}`, [n, ...passed], { places, position: place, passed });
  }
  stopped(n, t) { return this.gone[n] || this.inPit[n] || t - (this.pitAt[n] ?? -Infinity) < PIT_AFTER || t - (this.drops[n] ?? -Infinity) < 60000; }
}
