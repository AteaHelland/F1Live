import { applyItem, clone, deepMerge, list, sessionKey, stintRanges } from './merge.js';
import { deletedLaps } from './tracklimits.js';
import { titleFight, RACE_PTS, SPRINT_PTS } from './title.js';
import { cleanStints as stintPace, parseLap } from './stints.js';
import { pitLossFor } from './strategy.js';
import { penaltiesOf } from './racecontrol.js';
import { ask } from './ask.js';
import { createNav } from './nav.js';
import { createCompare } from './compare-view.js';
import { createStrategy } from './strategy-view.js';
import { keepPlace, scrolling, watchPlace } from './place.js';
import { createProfiles } from './profiles-view.js';
import { createAlerts } from './alerts-view.js';
import { createHistory } from './history-view.js';
import { builtinProfile } from './profiles.js';
import { strategyChart, raceTrace, positionChart, sparkline, teleTrace, lapChart, COMPOUND_LETTER, kind as kindTag, source as sourceTag } from './charts.js';

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const parseUtc = (s) => new Date(/Z$|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const fmtTime = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const fmtTimeSec = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const fmtDay = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

let state = {};
let queue = [];
let offset = 0; // server clock minus browser clock
let delay = store.get('delay', 0); // seconds, to a tenth
// A copy of the server's delay buffer (state at its start plus every change since), so a new
// delay applies at once without reconnecting.
let buf = { base: {}, items: [] };
let gapMode = store.get('gapMode', 'int');
let status = null;
// The page's own version (filled in by the server). When the server reports another one,
// the dashboard was updated: reload once so the new page runs.
const BUILD = '__F1LIVE_BUILD__';
function checkBuild() {
  const b = status?.build;
  if (!b || b === BUILD || BUILD.startsWith('__')) return;
  let tried = null;
  try { tried = sessionStorage.getItem('f1live-reloaded-for'); } catch {}
  if (tried === b) return; // reloaded already and still old: don't loop
  try { sessionStorage.setItem('f1live-reloaded-for', b); } catch {}
  location.reload();
}
let schedule = null;
let es = null;
let dirty = true;
let hist = [];               // per-session history from the server (laps, weather, track status)
const teleBuf = new Map();   // num -> [{ t, rpm, v, gear, thr, brk }] for the last ~40 s
let fav = store.get('fav', ''); // favourite driver's three-letter code
let teleTla = store.get('teleTla', '');
let insTab = store.get('insTab', '');
let insStyle = store.get('insStyle', 'tabs'); // tabs | menu | rail | groups | cards
// Standard or Beta view. Beta is opt-in for this browser tab: it's remembered while the tab is
// open (reloads included), and a new tab starts on Standard.
let viewMode = (() => { try { return sessionStorage.getItem('f1live-view') === 'beta' ? 'beta' : 'standard'; } catch { return 'standard'; } })();
// A profile (profiles-view.js) brings its own layout, on top of the Beta cards. null: none, the usual.
let profiles = null;
const profile = () => profiles?.active() || null;
const beta = () => Boolean(profile()) || viewMode === 'beta';
// Beta always shows each insight as its own card; a profile says which it wants.
const insStyleNow = () => (!beta() || profile()?.options.insights === 'tabs' ? (beta() && insStyle === 'cards' ? 'tabs' : insStyle) : 'cards');
let helpOpen = new Set(store.get('insHelpOpen', []));      // Beta: cards with "how this works" open
let folded = new Set(store.get('foldedCards', []));        // Beta: cards folded to their title bar
let layoutHidden = new Set();                              // hidden cards in the layout on screen
let insGroupLast = store.get('insGroupLast', {}); // last view picked in each group
let insKey = '';             // what the insights body shows now; '' = redraw
const insKeys = {};          // the same per card, when every view is its own card
let insEl = null;            // { body, tools } the view being drawn goes into
let radioMine = store.get('radioMine', false);
let pitLossManual = store.get('pitLoss', 0); // 0 = automatic
let showPit = store.get('showPit', true);   // the "If pit" ghost car on the track map (the column and the driver bar always show)
let mapHidden = new Set(store.get('mapHidden', [])); // driver codes hidden on the track map
let showKO = store.get('showKO', false);
let wakeMode = store.get('wake', 'live'); // off | live | always // qualifying: show drivers knocked out in earlier parts
let units = { temp: 'C', speed: 'kmh', ...store.get('units', {}) };
let traceFilter = store.get('traceFilter', 10);
let traceFocus = null;       // driver number highlighted from the legend
let standings = null, standingsErr = null, standingsAt = 0;
let standTab = store.get('standTab', 'drivers');
let season = null, seasonErr = null;
let resSel = store.get('resSel', null); // { year, round, kind }
let h2h = store.get('h2h', { a: '', b: '' }); // driver codes
const resCache = new Map();
let viewing = null;          // a saved session being looked at instead of the live feed
let sessionList = null;      // saved sessions, for the picker
let listFresh = false;       // fetched since this page last connected
let listFailed = false;      // the last try to fetch it went wrong
let listWaived = false;      // "Show anyway" while the list can't be had: until it comes

// The moment the page is "showing": server time minus the broadcast delay, or the replay clock.
let replay = null; // { id, start, end, pos, until, playing, speed, wall, loading, gen }
const shownNow = () => replay ? replay.pos : Date.now() + offset - delay * 1000;

// ---------- data stream ----------
let reconnectTimer = null, reconnects = 0;
function connect() {
  clearTimeout(reconnectTimer);
  if (es) es.close();
  const src = es = new EventSource('api/stream');
  es.addEventListener('seen', (e) => mergeSeen(JSON.parse(e.data)));
  es.addEventListener('sessions', () => loadSessionList());
  es.addEventListener('alert', (e) => { alerts.event(JSON.parse(e.data)); whileHidden(); });
  es.addEventListener('profiles', (e) => profiles.changed(JSON.parse(e.data).rev));
  es.addEventListener('init', (e) => {
    const d = JSON.parse(e.data);
    offset = d.serverNow - Date.now();
    reconnects = 0;
    // This page may have been asleep for days: what it knew about sessions and the calendar is old.
    listFresh = false;
    loadSessionList();
    loadSchedule();
    profiles.load();
    alerts.connected();
    epoch++;
    state = clone(d.base) || {};
    queue = d.items || [];
    buf = { base: clone(d.base) || {}, items: queue.slice() };
    hist = d.history || [];
    teleBuf.clear();
    status = d.status;
    checkBuild();
    drain();
    dirty = true;
  });
  es.onmessage = (e) => { const item = JSON.parse(e.data); queue.push(item); buf.items.push(item); whileHidden(); };
  es.addEventListener('hist', (e) => { hist.push(JSON.parse(e.data)); if (hist.length > 8000) hist.splice(0, hist.length - 8000); });
  es.addEventListener('status', (e) => { status = JSON.parse(e.data); checkBuild(); dirty = true; });
  es.onerror = () => {
    if (status) status = { ...status, live: { ...status.live, status: 'reconnecting' } };
    dirty = true;
    // The browser retries a dropped connection by itself, but gives up for good on an error answer
    // (the proxy's 502 while the dashboard restarts).
    if (src === es && src.readyState === EventSource.CLOSED) {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => { if (!viewing) connect(); }, Math.min(30, 3 * 2 ** reconnects++) * 1000);
    }
  };
}

// Goes up whenever the page moves to another moment or session, rather than on from where it was.
let epoch = 0;

function drain() {
  const cutoff = shownNow();
  let n = 0;
  while (queue.length && queue[0].t <= cutoff) {
    const item = queue.shift();
    if (item.topic === 'CarData') addTelemetry(item.data);
    if (item.kind === 'u' && ACTIVITY_TOPICS.has(item.topic) && item.t > lastActivity) lastActivity = item.t;
    state = applyItem(state, item);
    n++;
  }
  if (n) dirty = true;
  if (!viewing) {
    const cut = Date.now() + offset - (status?.bufferSeconds || 150) * 1000;
    while (buf.items.length && buf.items[0].t < cut) buf.base = applyItem(buf.base, buf.items.shift());
  }
}
// Show the live feed at the current delay: rebuilt from the buffer, no reconnect.
function applyDelay() {
  if (viewing) return; // a saved session; the live feed picks the delay up on the way back
  epoch++;
  state = clone(buf.base) || {};
  queue = buf.items.slice();
  teleBuf.clear();
  drain();
  dirty = true;
}

// ---------- front page ----------
// Between sessions the page shows the next session and the saved sessions to replay instead
// of an empty timing screen: from 15 minutes after the data stops until 30 minutes before
// the next session starts (a session running over its slot keeps the dashboard up).
const ACTIVITY_TOPICS = new Set(['TimingData', 'Position', 'CarData', 'TimingAppData', 'RaceControlMessages']);
const QUIET_AFTER = 15 * 60000, OPEN_BEFORE = 30 * 60000;
let lastActivity = 0;        // server time of the last timing or car data
let homeDismissed = false;   // "Open the full dashboard" until the next session comes round
let homeHtml = '';
let homeAllWeekends = false;

function sessionActive() {
  if (status?.demo) return true;
  const now = Date.now();
  const last = Math.max(lastActivity, status?.lastActivityAt || 0);
  if (last && now + offset - last < QUIET_AFTER) return true;
  for (const s of schedule?.next?.sessions || []) {
    const start = Date.parse(s.start), end = start + s.minutes * 60000;
    if (now >= start - OPEN_BEFORE && now < end) return true;
  }
  return false;
}
const homeMode = () => !viewing && !document.body.classList.contains('editing') && (spoilerHold() || (!homeDismissed && !sessionActive()));

// ---------- spoiler-free ----------
// With the setting on, a qualifying, sprint or race from the last week counts as "not watched"
// until this browser saw it finish live or played its replay to the end (or you tap "Show
// anyway"). While one is not watched, results and standings are covered, replay markers only
// appear once passed, and the final timing screen of that session stays behind the front page.
let spoilerFree = store.get('spoilerFree', true); // on unless switched off on this device
let seen = store.get('seen', {}); // session id → 1
// The watched list is kept on the server too, so a session watched on one device counts on all.
function mergeSeen(map) {
  let changed = false;
  for (const id of Object.keys(map || {})) if (!seen[id]) { seen[id] = 1; changed = true; }
  if (!changed) return;
  store.set('seen', seen);
  insReset(); rpMarksKey = ''; homeHtml = '';
  dirty = true;
}
function pushSeen(ids) {
  if (!ids.length || status?.demo) return;
  ask('api/seen', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) })
    .then((r) => (r.ok ? r.json() : null)).then((m) => m && mergeSeen(m)).catch(() => {});
}
// On load: take the server's list, and hand over what only this browser knows.
ask('api/seen', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((m) => {
  if (!m) return;
  pushSeen(Object.keys(seen).filter((id) => !m[id]));
  mergeSeen(m);
}).catch(() => {});
const SPOIL_MS = 7 * 86400000;
const OVER = ['Finished', 'Finalised', 'Ends'];
let liveWatch = { key: null, at: 0 }; // the session seen running on this page, and when last
const watchingLive = (key) => liveWatch.key === key && Date.now() - liveWatch.at < 5 * 60000;

// Practice never spoils anything: only qualifying, sprints and races are held back.
const isPractice = (s) => /^P\d/.test(s?.code || '');
function unseen() {
  if (!spoilerFree || status?.demo || !sessionList) return [];
  const now = Date.now();
  return sessionList.filter((s) => s.recorded && !isPractice(s) && s.start && !seen[s.id]
    && Date.parse(s.start) < now && now - Date.parse(s.start) < SPOIL_MS && !watchingLive(s.key));
}
// Right after connecting, the finished session on screen may not be in the list yet. Until the list
// is here, it counts as not watched.
function listUnknown() {
  if (!spoilerFree || status?.demo || listWaived) return false;
  if (!sessionList) return true;
  const key = sessionKey(state);
  return !listFresh && !viewing && Boolean(key) && OVER.includes(sessionStatus()) && !watchingLive(key) && !sessionList.some((s) => s.key === key);
}
// Mark a session watched (unless `self` is false), and every session that started before it.
function markSeen(id, self = true) {
  const me = sessionList?.find((s) => s.id === id);
  const added = [];
  const set = (x) => { if (!seen[x]) { seen[x] = 1; added.push(x); } };
  if (self) set(id);
  for (const s of sessionList || []) if (me?.start && s.start && s.start < me.start) set(s.id);
  if (!added.length) return;
  store.set('seen', seen);
  pushSeen(added);
  insReset(); rpMarksKey = '';
  dirty = true;
}
// Is this session (by its id or its key) one that spoiler-free is hiding?
const hiddenSession = (x) => Boolean(x) && unseen().some((s) => s.id === x || s.key === x);
// The same for a view that is asked for one session by its id, which can be before the list is here:
// what isn't known to be watched is covered too. null: it may show. Else the session, with `unknown`
// while the list is on its way (or `failed`), or `gone` when it isn't in the list.
const asked = new Set();
function secretSession(id) {
  if (!id || !spoilerFree || status?.demo || seen[id]) return null;
  const hit = unseen().find((s) => s.id === id);
  if (hit) return hit;
  if (sessionList?.some((s) => s.id === id)) return null;
  const code = String(id).split('/').pop();
  if (listWaived || isPractice({ code })) return null;
  // Not in the list: saved a moment ago, perhaps. Look once more before saying so.
  if (sessionList && listFresh && !asked.has(id)) { asked.add(id); listFresh = false; }
  wantSessionList();
  return { id, unknown: true, failed: listFailed, gone: Boolean(sessionList && listFresh) };
}
// The finished session on the live screen hasn't been watched: keep it behind the front page.
function spoilerHold() {
  if (!spoilerFree || viewing || !hasSession()) return false;
  const st = sessionStatus();
  if (!(st === 'Finalised' || st === 'Ends' || (st === 'Finished' && !sessionActive()))) return false;
  const key = sessionKey(state);
  if (listUnknown()) return sessionType() !== 'Practice' && !watchingLive(key);
  return unseen().some((s) => s.key === key);
}
function spoilerTick() {
  if (!spoilerFree) return;
  wantSessionList();
  // Watching live: a session seen running here, with the page in view, counts as watched once it
  // finishes, and the sessions before it count as watched from then on.
  // Only where its result shows: with Compare or History open, it isn't being watched.
  if (!viewing && hasSession() && document.visibilityState === 'visible' && (page === 'live' || page === 'strategy')) {
    const key = sessionKey(state), st = sessionStatus();
    const id = sessionList?.find((s) => s.key === key)?.id;
    if (st === 'Started' && feedUp()) {
      if (liveWatch.key !== key && id) markSeen(id, false);
      liveWatch = { key, at: Date.now() };
    } else if (OVER.includes(st) && watchingLive(key) && id) markSeen(id);
  }
  // Watching a replay: watched once it has played past the chequered flag (or to the end).
  const rp = replay;
  // Not while it's still being recorded: qualifying has a flag after every part.
  if (rp?.start != null && rp.pos != null && !seen[rp.id] && !replayGrowing(rp) && rp.marksEnd >= rp.end) {
    const flag = (rp.marks || []).filter((m) => m.k === 'flag').pop();
    if (rp.pos >= rp.end - 5000 || (flag && rp.pos >= flag.t + 20000)) markSeen(rp.id);
  }
}
const sesLabel = (s) => `${s.name} (${s.circuit})`;

// ---------- session summaries (front page) ----------
// A line per saved session: who was on top, fastest lap, biggest gainer, safety cars.
// Behind a tap only while spoiler-free hides that session (never practice); with spoiler-free off,
// everything shows.
let revealed = store.get('revealed', {}); // session id → 1: summaries shown on request
const sumCache = new Map(); // id → summary | { loading } | { error }
function summaryHidden(s) {
  if (revealed[s.id]) return null;
  if (unseen().some((u) => u.id === s.id)) return 'Hidden until you\'ve watched it';
  return null;
}
function loadSummary(s) {
  const key = `${s.id}|${s.savedAt || ''}`;
  if (sumCache.has(key)) return sumCache.get(key);
  sumCache.set(key, { loading: true });
  getJson(`api/summary?id=${encodeURIComponent(s.id)}`)
    .then((d) => sumCache.set(key, d), (e) => sumCache.set(key, { error: e.message }))
    .finally(() => { dirty = true; });
  return sumCache.get(key);
}
const sumDrv = (d) => `<span class="sm-drv"><span class="bar" style="background:#${esc(d.color || '666')}"></span>${esc(d.tla)}</span>`;
function summaryHtml(s) {
  const why = summaryHidden(s);
  if (why) return `<span class="sm-hidden">🙈 ${why}</span><button type="button" class="btn sm" data-sum-show="${esc(s.id)}">Show</button>`;
  const d = loadSummary(s);
  if (d.loading) return '<span class="muted">Loading…</span>';
  if (d.error || !d.top?.length) return '<span class="muted">No summary for this session.</span>';
  const parts = [];
  if (d.kind === 'race') {
    parts.push(`<span class="sm-item">🏆 ${d.top.map((x, i) => `${i ? `<span class="muted">${i + 1}</span> ` : ''}${sumDrv(x)}`).join(' ')}</span>`);
    if (d.fastest) parts.push(`<span class="sm-item"><span class="muted">Fastest lap</span> ${sumDrv(d.fastest)} ${esc(d.fastest.time)}</span>`);
    if (d.stop) parts.push(`<span class="sm-item"><span class="muted">Fastest stop</span> ${sumDrv(d.stop)} ${esc(d.stop.time)} s</span>`);
    if (d.gainer) parts.push(`<span class="sm-item"><span class="muted">Biggest gainer</span> ${sumDrv(d.gainer)} <span class="gain-up">▲${d.gainer.places}</span> <span class="muted">P${d.gainer.grid} → P${d.gainer.pos}</span></span>`);
    const n = (k, one, many) => (d[k] ? `${d[k]} ${d[k] === 1 ? one : many}` : '');
    const ev = [n('sc', 'safety car', 'safety cars'), n('vsc', 'VSC', 'VSCs'), n('red', 'red flag', 'red flags'), n('retired', 'retirement', 'retirements')].filter(Boolean);
    parts.push(`<span class="sm-item muted">${ev.length ? ev.join(' · ') : 'No safety car, no retirements'}</span>`);
  } else {
    parts.push(`<span class="sm-item"><span class="muted">${d.kind === 'qualifying' ? 'Pole' : 'Fastest'}</span> ${sumDrv(d.top[0])} ${esc(d.top[0].time || '')}</span>`);
    if (d.top.length > 1) parts.push(`<span class="sm-item">${d.top.slice(1).map((x, i) => `<span class="muted">${i + 2}</span> ${sumDrv(x)}`).join(' ')}</span>`);
  }
  return parts.join('');
}
// One hidden session, for the views that show a single one. "Show anyway" counts it (and those
// before it) as watched.
const oneCover = (s) => (s.gone ? '<div class="empty">This session isn\'t saved here.</div>' : s.unknown ? unknownCover(s.id) : `<div class="empty spoiler"><span>🙈 Hidden while spoiler-free is on. Not watched yet: <b>${esc(sesLabel(s))}</b></span><button type="button" class="btn sm" data-reveal="${esc(s.id)}">Show anyway</button></div>`);
// Before the list of sessions is here, and when it can't be had. `what`: the id to show, or '?' for all.
const unknownCover = (what) => (listFailed ? `<div class="empty spoiler"><span>🙈 The list of sessions couldn't be loaded, so it isn't known whether you've watched this. Trying again every few seconds.</span><button type="button" class="btn sm" data-reveal="${esc(what)}">Show anyway</button></div>`
  : '<div class="empty spoiler"><span>Checking which sessions you\'ve watched…</span></div>');
// What covers a results or standings view, or null. `racesOnly`: qualifying doesn't spoil it.
function spoilerCover(racesOnly) { return coverFor((s) => !racesOnly || ['R', 'S'].includes(s.code)); }
// The same for any choice of sessions that would show.
function coverFor(which) {
  if (listUnknown()) return { key: `sp|?${listFailed}`, html: unknownCover('?') };
  const u = unseen().filter(which);
  if (!u.length) return null;
  return {
    key: `sp|${u.map((s) => s.id).join()}`,
    html: `<div class="empty spoiler"><span>🙈 Hidden while spoiler-free is on. Not watched yet: <b>${u.map((s) => esc(sesLabel(s))).join(', ')}</b></span><button type="button" class="btn sm" data-reveal>Show anyway</button></div>`,
  };
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-reveal]');
  if (!b) return;
  if (b.dataset.reveal === '?') { listWaived = true; insReset(); dirty = true; } else if (b.dataset.reveal) markSeen(b.dataset.reveal);
  else for (const s of unseen()) markSeen(s.id);
  homeHtml = '';
});

function renderHome() {
  if (sessionActive()) homeDismissed = false; // next idle spell starts on the front page again
  const on = homeMode();
  document.body.classList.toggle('home-mode', on);
  $('home').hidden = !on || page !== 'live';
  if (!on || page !== 'live') return;
  wantSessionList();

  const now = Date.now();
  const wk = schedule?.next;
  const rows = (wk?.sessions || []).map((s) => {
    const start = Date.parse(s.start);
    return { ...s, startMs: start, done: now > start + s.minutes * 60000 };
  });
  const next = rows.find((r) => !r.done && r.startMs > now);
  const hero = schedule?.testing ? testingHtml(schedule.testing) : !wk ? (schedule?.teaser ? teaserHtml(schedule.teaser) : `<div class="empty">${esc(noWeekendText())}</div>`)
    : `<div class="hm-label">${next ? 'Next session' : 'Race weekend'}</div>
      <div class="hm-session">${esc(next?.name || wk.name)}</div>
      <div class="hm-gp">${esc(wk.name)}${wk.circuit ? ` · ${esc(wk.circuit)}` : ''}</div>
      ${next ? `<div class="hm-when">${esc(fmtDay.format(new Date(next.startMs)))} · ${esc(fmtTime.format(new Date(next.startMs)))}</div>
      <div class="hm-count">in <b>${esc(dur(next.startMs - now))}</b></div>` : ''}
      <ul class="wk-sessions hm-week">${rows.map((r) => `
        <li class="${r.done ? 'done' : r === next ? 'next' : 'todo'}${r.key === 'Race' ? ' race' : ''}">
          <span class="wk-day">${fmtDay.format(new Date(r.startMs))}</span>
          <span class="wk-sname">${esc(r.name)}</span>
          <span class="wk-time">${fmtTime.format(new Date(r.startMs))}</span>
        </li>`).join('')}</ul>
      <p class="hint">Live timing opens here 30 minutes before the start.</p>`;

  // Saved sessions by weekend, newest weekend first, sessions in running order.
  const weekends = [];
  for (const s of sessionList || []) {
    const k = weekendKey(s);
    let w = weekends.find((x) => x.k === k);
    if (!w) weekends.push(w = { k, s, list: [] });
    w.list.push(s);
  }
  const shown = homeAllWeekends ? weekends : weekends.slice(0, 4);
  const replays = !sessionList ? `<div class="empty small">${listFailed ? 'Couldn\'t load the saved sessions. Trying again.' : 'Loading…'}</div>`
    : !weekends.length ? '<div class="empty small">Nothing saved yet. Every session is saved here as it runs.</div>'
    : shown.map((w) => `<div class="hm-wk">
        <div class="hm-wk-head"><b>${esc(w.s.year)} · ${esc(weekendLabel(w.s))}</b><span>${esc(w.s.meeting || '')}</span></div>
        <div class="hm-tiles">${w.list.slice().reverse().map((s) => `
          <button type="button" class="hm-tile${s.recorded ? ' rec' : ''}" data-ses="${esc(s.id)}">
            <span class="hm-code">${esc(s.code)}</span>
            <span class="hm-name">${esc(s.name)}</span>
            <span class="hm-meta">${s.start ? esc(fmtDay.format(new Date(s.start))) : ''}</span>
            <span class="hm-act${s.recorded ? ' can-play' : ''}">${s.recorded ? '▶ Replay' : 'Final results'}</span>
          </button>`).join('')}</div>
        <ul class="hm-sum">${w.list.slice().reverse().map((s) => `<li><b>${esc(s.name)}</b><span class="sm-body">${summaryHtml(s)}</span></li>`).join('')}</ul>
      </div>`).join('') + (weekends.length > shown.length ? `<button type="button" class="btn sm hm-more" data-home-more>Show ${weekends.length - shown.length} older weekend${weekends.length - shown.length === 1 ? '' : 's'}</button>` : '');

  const hidden = unseen();
  const hold = spoilerHold();
  const spoil = hold && listUnknown() ? unknownCover('?') : hidden.length ? `<p class="hint hm-spoil">🙈 Spoiler-free: results are hidden until you've watched <b>${hidden.map((s) => esc(sesLabel(s))).join(', ')}</b>. <button type="button" class="btn sm" data-reveal>Show anyway</button></p>` : '';
  const html = `<section class="card hm-hero">${hero}</section>
    <section class="card hm-replays"><div class="card-head"><h2>Saved sessions</h2><button type="button" class="btn sm" data-home-dash${hold ? ' disabled title="Hidden until you\'ve watched the last session"' : ''}>Open the full dashboard</button></div>
      <div class="hm-replay-body">${spoil}${replays}</div></section>`;
  if (html !== homeHtml) { homeHtml = html; $('home').innerHTML = html; }
}

// The list on hand stays until the new one is here, so nothing that depends on it blinks.
let sessionsLoading = null, sessionsRetryAt = 0;
function loadSessionList() {
  if (sessionsLoading) { sessionsLoading.again = true; return sessionsLoading.promise; }
  const job = sessionsLoading = { again: false };
  job.promise = (async () => {
    try {
      do {
        job.again = false;
        sessionList = await getJson('api/sessions');
      } while (job.again); // something was saved meanwhile
      listFresh = true;
      listFailed = listWaived = false;
    } catch { listFailed = true; sessionsRetryAt = Date.now() + 10000; }
    sessionsLoading = null;
    dirty = true;
    if ($('sessions').open && $('importBox').hidden) renderSessions();
  })();
  return job.promise;
}
const wantSessionList = () => { if (!listFresh && !sessionsLoading && Date.now() > sessionsRetryAt) loadSessionList(); };

$('home').addEventListener('click', (e) => {
  const show = e.target.closest('[data-sum-show]');
  if (show) { revealed[show.dataset.sumShow] = 1; store.set('revealed', revealed); dirty = true; return; }
  const ses = e.target.closest('[data-ses]');
  if (ses) { openArchive(ses.dataset.ses); return; }
  if (e.target.closest('[data-home-dash]')) { homeDismissed = true; dirty = true; return; }
  if (e.target.closest('[data-home-more]')) { homeAllWeekends = true; dirty = true; }
});
document.querySelector('.brand')?.addEventListener('click', () => { if (viewing) backToLive(); if (page !== 'live') nav.go('live'); homeDismissed = false; dirty = true; });

// ---------- saved sessions ----------
// Opening one swaps the page over to that session's data; the live feed is let go until
// "Back to live" so nothing from it mixes in.
function resetView() {
  epoch++;
  queue = [];
  teleBuf.clear();
  posMem.clear();
  insReset(); teleOptsKey = ''; ghostKey = ''; rcKey = null; radioKey = ''; penKey = ''; delKey = ''; flagKey = '';
  penCache = { key: '', list: [] };
  delCache = { key: '', laps: [], flagged: new Map() };
  dirty = true;
}
// `end`: straight to the end of a recording, for looking back. Only when that gives nothing away.
let fetching = 0; // saved sessions being fetched
async function openArchive(id, end = false) {
  let d;
  fetching++; dirty = true;
  try {
    const res = await ask(`api/session?id=${encodeURIComponent(id)}`);
    d = await res.json();
    if (!res.ok) throw new Error(d.error || res.statusText);
  } catch (e) {
    alert(`Couldn't open that session: ${e.message}`);
    nav.sync();
    if (!viewing && !es) connect();
    return;
  } finally { fetching--; dirty = true; }
  if (es) { es.close(); es = null; }
  viewing = { id: d.id, ...d.info };
  replay = null;
  // A recorded session opens at its start, paused, so the result isn't given away.
  state = d.info.recorded ? {} : d.state || {};
  hist = d.history?.entries || [];
  resetView();
  // Picked while looking at Compare or History: over to the live screen, which shows it.
  if (page === 'compare' || page === 'history') nav.go('live'); else nav.sync(end ? '' : undefined);
  if (end && d.info.recorded && spoilerFree && !status?.demo) {
    if (!sessionList || !listFresh) await loadSessionList();
    if (viewing?.id !== d.id) return;
    end = !secretSession(d.id);
  }
  if (d.info.recorded) {
    // The bar shows straight away; the page waits at the start until play is pressed.
    replay = { id: d.id, start: null, end: null, pos: null, until: null, playing: false, speed: store.get('rpSpeed', 1), wall: 0, loading: false, gen: 0, atEnd: true, error: null, endState: d.state || {}, marks: [], maxPos: 0, toEnd: end };
    dirty = true;
    replayInit(end);
  }
}

// Fetch with the reason spelled out when it fails, so the bar can say what went wrong.
async function getJson(url) {
  let res;
  try { res = await ask(url, { cache: 'no-store', credentials: 'same-origin' }); }
  catch (e) { throw new Error(`no answer from the dashboard (${e.message})`); }
  const text = await res.text();
  if (res.redirected && !res.url.startsWith(location.origin)) throw new Error('the sign-in (authentik) redirected the request; reload the page');
  let data;
  try { data = JSON.parse(text); }
  catch { throw new Error(`HTTP ${res.status}, not JSON: ${text.slice(0, 80).replace(/\s+/g, ' ')}`); }
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

// How long the recording is.
async function replayInit(end = false) {
  const rp = replay;
  if (!rp) return;
  rp.error = null;
  rp.loading = true;
  dirty = true;
  try {
    const r = await getJson(`api/replay?id=${encodeURIComponent(rp.id)}&t=0&span=10000&itemsOnly=1&marks=1`);
    if (replay !== rp) return;
    if (!r.start) throw new Error('the recording is empty');
    Object.assign(rp, { start: r.start, end: r.end, pos: r.start, until: r.start, loading: false, marks: r.marks || [], passes: r.passes || [], marksEnd: r.end, marksAt: Date.now() });
    await replaySeek(end ? r.end : r.start); // load the start, paused
  } catch (e) {
    if (replay !== rp) return;
    rp.loading = false;
    rp.error = e.message;
  }
  // Show what was saved rather than nothing, unless that gives the result away.
  if (rp.error && !Object.keys(state).length && !listUnknown() && !unseen().some((s) => s.id === rp.id)) state = rp.endState;
  dirty = true;
}

// ---------- replay ----------
// Plays a recorded session through the same path as the live feed: the server sends the
// state at a moment plus the items after it, and drain() applies them as the clock passes.
async function replaySeek(t) {
  if (!replay) return;
  const rp = replay, gen = ++rp.gen;
  rp.loading = true;
  let d;
  try { d = await getJson(`api/replay?id=${encodeURIComponent(rp.id)}&t=${Math.round(t)}&span=120000`); }
  catch (e) { if (replay === rp && gen === rp.gen) { rp.loading = false; rp.playing = false; rp.error = e.message; dirty = true; } return; }
  if (replay !== rp || gen !== rp.gen) return;
  resetView();
  state = d.state || {};
  queue = d.items || [];
  rp.pos = d.t;
  rp.until = d.until;
  rp.end = d.end;
  rp.atEnd = false;
  rp.loading = false;
  rp.wall = performance.now();
  dirty = true;
}
async function replayMore() {
  const rp = replay, gen = rp.gen;
  rp.loading = true;
  try {
    const span = Math.max(120000, 60000 * rp.speed);
    const d = await getJson(`api/replay?id=${encodeURIComponent(rp.id)}&t=${Math.round(rp.until)}&span=${span}&itemsOnly=1`);
    if (replay !== rp || gen !== rp.gen) return;
    queue.push(...(d.items || []));
    rp.until = d.until;
    rp.end = d.end; // a session still being recorded grows
  } catch { rp.againAt = Date.now() + 5000; } // the clock would ask again at once
  if (replay === rp && gen === rp.gen) rp.loading = false;
}
// Is this session still being recorded? Then the recording's end is close to now, and moving.
const replayGrowing = (rp) => Date.now() + offset - rp.end < 180000;
// Markers and overtakes for what was recorded since they were last asked for.
async function replayMarksMore(rp) {
  rp.marksAt = Date.now();
  try {
    const r = await getJson(`api/replay?id=${encodeURIComponent(rp.id)}&t=${Math.round(rp.end)}&span=10000&itemsOnly=1&marks=1`);
    if (replay !== rp) return;
    Object.assign(rp, { marks: r.marks || [], passes: r.passes || [], end: r.end, marksEnd: r.end });
    dirty = true;
  } catch {}
}
function replayTick() {
  const rp = replay;
  if (!rp || rp.start == null) return;
  const now = performance.now();
  if (rp.playing && !rp.loading) {
    rp.pos = Math.min(rp.end, rp.pos + (now - rp.wall) * rp.speed);
    if (rp.until < rp.end) rp.pos = Math.min(rp.pos, rp.until); // wait for the next part
    if (rp.pos >= rp.end && !replayGrowing(rp)) rp.playing = false; // else wait for more
    dirty = true;
  }
  rp.wall = now;
  if (rp.pos > rp.maxPos) rp.maxPos = rp.pos;
  const low = !rp.loading && !(Date.now() < rp.againAt) && !rp.atEnd && rp.until - rp.pos < 45000 * rp.speed;
  if (low && rp.until < rp.end) replayMore();
  else if (low && replayGrowing(rp) && now - (rp.askedAt || 0) > 10000) { rp.askedAt = now; replayMore(); }
  if (rp.end > rp.marksEnd && Date.now() - rp.marksAt > 30000) replayMarksMore(rp);
}
setInterval(replayTick, 200);
function replayPlay() {
  const rp = replay;
  if (!rp) return;
  if (rp.start == null) { if (!rp.loading) replayInit(); return; } // retry after an error
  rp.error = null;
  if (rp.playing) { rp.playing = false; dirty = true; return; }
  rp.playing = true;
  rp.wall = performance.now();
  if (rp.atEnd || rp.pos >= rp.end) replaySeek(rp.start);
  dirty = true;
}
const clockText = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
let rpDragging = false;
// Events on the timeline: session start, safety cars, red flags, the chequered flag and, in
// races, your driver's pit stops. Spoiler-free (not in practice): only the first start and what
// has been passed.
const MARK_LEAD = 5000; // a jump lands this long before the event
let rpMarksKey = '';
function replayMarks(rp) {
  const fn = favNum(), race = sessionType() === 'Race';
  const first = (rp.marks || []).find((m) => m.k === 'start');
  const hide = spoilerFree && !seen[rp.id] && sessionType() !== 'Practice'
    && !isPractice(sessionList?.find((s) => s.id === rp.id));
  let starts = 0;
  return (rp.marks || []).filter((m) => m.k !== 'pit' || (race && m.n === fn)).map((m) => ({
    ...m,
    label: m.k === 'start' ? (starts++ ? (race ? 'Restart' : 'Back to green') : race ? 'Race start' : 'Session start')
      : m.k === 'sc' ? 'Safety car' : m.k === 'vsc' ? 'Virtual safety car' : m.k === 'red' ? 'Red flag'
        : m.k === 'flag' ? 'Chequered flag' : `${tlaOf(m.n)} pits`,
  })).filter((m) => !hide || m.t === first?.t || m.t <= rp.maxPos + 1000);
}
function replayJump(dir) {
  const rp = replay;
  if (!rp || rp.start == null) return;
  const ms = replayMarks(rp).map((m) => Math.max(rp.start, m.t - MARK_LEAD));
  const t = dir > 0 ? ms.find((x) => x > rp.pos + 1000) : ms.filter((x) => x < rp.pos - 4000).pop();
  if (t != null) replaySeek(t);
}
function renderReplay() {
  const bar = $('replayBar');
  bar.hidden = !replay;
  if (!replay) return;
  const rp = replay;
  bar.classList.toggle('rp-failed', Boolean(rp.error));
  if (rp.start == null) {
    $('rpPlay').textContent = rp.error ? '↻' : '…';
    $('rpPlay').setAttribute('aria-label', 'Try again');
    $('rpTime').textContent = rp.error ? `Couldn't load the recording: ${rp.error}` : 'Loading the recording…';
    $('rpEnd').textContent = '';
    return;
  }
  if (rp.error) { $('rpTime').textContent = `Replay stopped: ${rp.error}`; return; }
  $('rpPlay').textContent = rp.playing ? '❚❚' : '▶';
  $('rpPlay').setAttribute('aria-label', rp.playing ? 'Pause' : 'Play');
  const total = Math.max(1, Math.round((rp.end - rp.start) / 1000));
  const seek = $('rpSeek');
  seek.max = String(total);
  if (!rpDragging) seek.value = String(Math.round((rp.pos - rp.start) / 1000));
  const at = rpDragging ? rp.start + Number(seek.value) * 1000 : rp.pos;
  $('rpTime').textContent = `${clockText(at - rp.start)} · ${fmtTimeSec.format(new Date(at))}`;
  $('rpEnd').textContent = clockText(rp.end - rp.start);
  for (const b of document.querySelectorAll('[data-rp-speed]')) b.classList.toggle('on', Number(b.dataset.rpSpeed) === rp.speed);
  const marks = replayMarks(rp);
  const span = Math.max(1, rp.end - rp.start);
  const key = `${rp.id}|${Math.round(span / 10000)}|${marks.map((m) => `${m.t}${m.k}`).join()}`;
  if (key !== rpMarksKey) {
    rpMarksKey = key;
    $('rpMarks').innerHTML = marks.map((m) => `<button type="button" class="rp-mark m-${m.k}" style="left:${(((m.t - rp.start) / span) * 100).toFixed(2)}%" data-mark-t="${m.t}" title="${esc(m.label)} · ${clockText(m.t - rp.start)}" aria-label="Jump to ${esc(m.label)} at ${clockText(m.t - rp.start)}"></button>`).join('');
  }
  const jumps = marks.map((m) => Math.max(rp.start, m.t - MARK_LEAD));
  $('rpNext').disabled = !jumps.some((x) => x > rp.pos + 1000);
  $('rpPrev').disabled = !jumps.some((x) => x < rp.pos - 4000);
}
$('rpPrev').addEventListener('click', () => replayJump(-1));
$('rpNext').addEventListener('click', () => replayJump(1));
$('rpMarks').addEventListener('click', (e) => {
  const b = e.target.closest('[data-mark-t]');
  if (b && replay?.start != null) replaySeek(Math.max(replay.start, Number(b.dataset.markT) - MARK_LEAD));
});
$('rpPlay').addEventListener('click', replayPlay);
$('rpSeek').addEventListener('input', () => { rpDragging = true; dirty = true; });
$('rpSeek').addEventListener('change', (e) => {
  rpDragging = false;
  if (replay?.start != null) replaySeek(replay.start + Number(e.target.value) * 1000);
});
$('replayBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rp-speed]');
  if (!b || !replay) return;
  replay.speed = Number(b.dataset.rpSpeed);
  store.set('rpSpeed', replay.speed);
  dirty = true;
});

function backToLive() {
  replay = null;
  viewing = null;
  state = {};
  hist = [];
  resetView();
  nav.sync();
  connect();
}
const weekendLabel = (s) => `${s.testing ? 'Testing · ' : s.round ? `R${s.round} · ` : ''}${s.circuit}`;
// Sessions of one weekend. A year can have several tests at one circuit: those go by week.
const weekendKey = (s) => `${s.year}|${s.round}|${s.circuit}${s.testing ? `|${Math.floor((Date.parse(s.start) / 86400000 + 3) / 7)}` : ''}`;
async function openSessions() {
  showImport(false);
  loadSessionList();
  renderSessions();
  if (!$('sessions').open) $('sessions').showModal();
}
function renderSessions() {
  const box = $('sessionsList');
  $('sessionsLive').classList.toggle('on', !viewing);
  if (!sessionList) {
    box.innerHTML = `<div class="empty small">${sessionsLoading ? 'Loading…' : "Couldn't load the saved sessions."}</div>`;
    return;
  }
  const weekends = new Map(); // "year|round|circuit" → { label, meeting, year, sessions }
  for (const s of sessionList) {
    const k = weekendKey(s);
    if (!weekends.has(k)) weekends.set(k, { year: s.year, label: weekendLabel(s), meeting: s.meeting, sessions: [] });
    weekends.get(k).sessions.push(s);
  }
  let year = null, html = '';
  for (const w of weekends.values()) {
    if (w.year !== year) { year = w.year; html += `<div class="ses-year">${esc(year)}</div>`; }
    const chips = w.sessions.slice().reverse().map((s) => `<button type="button" class="chip-btn${viewing?.id === s.id ? ' on' : ''}${s.recorded ? ' rec' : ''}" data-ses="${esc(s.id)}" title="${esc(s.name)}${s.recorded ? ' · can be replayed' : ''}${s.start ? ` · ${esc(fmtDay.format(new Date(s.start)))}` : ''}">${esc(s.code)}</button>`).join('');
    html += `<div class="ses-wk"><div class="ses-wk-name"><b>${esc(w.label)}</b><span>${esc(w.meeting || '')}</span></div><div class="ses-chips">${chips}</div></div>`;
  }
  box.innerHTML = html || '<div class="empty small">Nothing saved yet. Each session is saved here as it runs.</div>';
}

// ---------- importing past sessions from F1's archive ----------
let imp = { year: null, years: [], sessions: null, job: null, error: null, picked: new Set(), loading: false };
let impTimer = null;
function showImport(on) {
  $('importBox').hidden = !on;
  $('sessionsList').hidden = on;
  $('sessionsHint').hidden = on;
  $('importBtn').classList.toggle('on', on);
  if (!on) { clearTimeout(impTimer); impTimer = null; }
}
async function openImport(year = imp.year) {
  if (!$('sessions').open) await openSessions();
  showImport(true);
  if (year !== imp.year) { imp.sessions = null; imp.picked.clear(); }
  imp.year = year;
  imp.loading = true;
  imp.error = null;
  renderImport();
  try {
    const d = await getJson(`api/import${year ? `?year=${year}` : ''}`);
    if (imp.year !== year) return; // another year was picked meanwhile
    Object.assign(imp, { year: d.year, years: d.years, sessions: d.sessions, job: d.job });
    for (const p of imp.picked) if (!d.sessions.some((s) => s.path === p)) imp.picked.delete(p);
  } catch (e) { if (imp.year === year) imp.error = e.message; }
  imp.loading = false;
  renderImport();
  if (imp.job?.active) watchImport();
}
// Follow a running import while the window is open.
function watchImport() {
  clearTimeout(impTimer);
  impTimer = setTimeout(async () => {
    if (!$('sessions').open || $('importBox').hidden) return;
    const done = imp.job?.finished?.length || 0;
    try { imp.job = await getJson('api/import/status'); } catch {}
    if ((imp.job?.finished?.length || 0) !== done || !imp.job?.active) loadSessionList();
    // Not under an open season picker: it would close.
    if (imp.job?.active) { if (document.activeElement?.id !== 'impYear') renderImport(); watchImport(); } else openImport();
  }, 1500);
}
const IMP_HAS = {
  recorded: ['rec', 'recorded here'], nopos: ['nopos', 'recorded here without car positions'],
  imported: ['have', 'imported'], saved: ['', 'only the final results are saved here'], none: ['', 'not saved here'],
};
function renderImport() {
  const box = $('importBox');
  const { sessions, job, picked } = imp;
  const busy = new Set([job?.current?.path, ...(job?.queued || []).map((q) => q.path)].filter(Boolean));
  const wk = new Map();
  for (const s of sessions || []) {
    const k = `${s.meeting}|${s.testing ? Math.floor((Date.parse(s.start) / 86400000 + 3) / 7) : s.round}`;
    if (!wk.has(k)) wk.set(k, { s, list: [] });
    wk.get(k).list.push(s);
  }
  const nopos = (sessions || []).filter((s) => s.has === 'nopos');
  const races = (sessions || []).filter((s) => ['R', 'S'].includes(s.code) && ['none', 'saved', 'nopos'].includes(s.has));
  const chip = (s) => {
    const [cls, what] = IMP_HAS[s.has];
    const on = picked.has(s.path);
    return `<button type="button" class="chip-btn ${cls}${on ? ' picked' : ''}${busy.has(s.path) ? ' busy' : ''}" data-imp="${esc(s.path)}" aria-pressed="${on}"${busy.has(s.path) ? ' disabled' : ''} title="${esc(`${s.name} · ${fmtDay.format(new Date(s.start))} · ${what}`)}">${esc(s.code)}</button>`;
  };
  const list = imp.error ? `<div class="empty small">Couldn't read F1's archive: ${esc(imp.error)}</div>`
    : !sessions ? '<div class="empty small">Reading F1\'s archive…</div>'
    : !sessions.length ? `<div class="empty small">F1 has no finished sessions for ${esc(imp.year)} yet.</div>`
    : [...wk.values()].reverse().map((w) => `<div class="ses-wk"><div class="ses-wk-name"><b>${esc(w.s.testing ? `Testing · ${w.s.place}` : `${w.s.round ? `R${w.s.round} · ` : ''}${w.s.place}`)}</b><span>${esc(w.s.meeting)}</span></div><div class="ses-chips">${w.list.map(chip).join('')}</div></div>`).join('');
  const quick = [
    races.length ? `<button type="button" class="btn sm" data-imp-pick="races">Pick all races (${races.length})</button>` : '',
    nopos.length ? `<button type="button" class="btn sm" data-imp-pick="nopos">Pick those without car positions (${nopos.length})</button>` : '',
  ].join('');
  const replace = (sessions || []).filter((s) => picked.has(s.path) && ['recorded', 'nopos'].includes(s.has)).length;
  let foot = '';
  if (job?.active) {
    const left = job.queued.length;
    foot += `<div class="imp-now"><b>${job.waiting ? 'Waiting until the live session is over' : esc(job.current ? `${job.current.label}: ${job.current.step}` : 'Next one…')}</b>${left ? `<span class="muted">${left} more after this</span>` : ''}</div>
      <div class="imp-bar"><span style="width:${job.current?.pct || 0}%"></span></div>`;
  }
  const failed = (job?.finished || []).filter((f) => !f.ok && f.error !== 'stopped'), fine = (job?.finished || []).filter((f) => f.ok);
  if (fine.length) foot += `<p class="hint">Imported: ${fine.map((f) => `${esc(f.label)}${f.positions ? '' : ' (F1 has no car positions for it)'}`).join(', ')}.</p>`;
  if (failed.length) foot += `<p class="hint imp-err">${failed.map((f) => `${esc(f.label)}: ${esc(f.error)}`).join('<br>')}</p>`;
  if (imp.msg) foot += `<p class="hint imp-err">${esc(imp.msg)}</p>`;
  if (replace) foot += `<p class="hint">${replace === 1 ? 'One of these has' : `${replace} of these have`} a recording here already. F1's copy takes its place.</p>`;
  foot += `<div class="row"><button type="button" class="btn primary" data-imp-go${picked.size ? '' : ' disabled'}>${picked.size ? `Import ${picked.size} session${picked.size === 1 ? '' : 's'}` : 'Pick sessions to import'}</button>${job?.active ? '<button type="button" class="btn" data-imp-stop>Stop</button>' : picked.size ? '<button type="button" class="btn" data-imp-clear>Clear</button>' : ''}</div>`;
  const top = `<div class="imp-top"><select class="sel" id="impYear" aria-label="Season">${(imp.years.length ? imp.years : [imp.year || new Date().getFullYear()]).map((y) => `<option value="${y}"${y === imp.year ? ' selected' : ''}>${y}</option>`).join('')}</select>
      <span class="hint">From F1's archive. An imported session replays like your own recordings and stays until you delete its folder.</span></div>
    ${quick ? `<div class="imp-quick">${quick}</div>` : ''}
    <div class="imp-key"><span><i class="k-rec">●</i> recorded here</span><span><i class="k-nopos">!</i> no car positions</span><span><i class="k-have">✓</i> imported</span></div>`;
  // The list keeps its scroll position while progress ticks along underneath.
  const at = box.querySelector('.imp-list')?.scrollTop || 0;
  box.innerHTML = `${top}<div class="imp-list${imp.loading && sessions ? ' dim' : ''}">${list}</div><div class="imp-foot">${foot}</div>`;
  box.querySelector('.imp-list').scrollTop = at;
}
$('importBtn').addEventListener('click', () => { if ($('importBox').hidden) openImport(); else openSessions(); });
$('importBox').addEventListener('change', (e) => { if (e.target.id === 'impYear') openImport(Number(e.target.value)); });
$('importBox').addEventListener('click', async (e) => {
  imp.msg = null;
  const c = e.target.closest('[data-imp]');
  if (c) { const p = c.dataset.imp; if (!imp.picked.delete(p)) imp.picked.add(p); return renderImport(); }
  const pick = e.target.closest('[data-imp-pick]');
  if (pick) {
    for (const s of imp.sessions) if (pick.dataset.impPick === 'nopos' ? s.has === 'nopos' : ['R', 'S'].includes(s.code) && ['none', 'saved', 'nopos'].includes(s.has)) imp.picked.add(s.path);
    return renderImport();
  }
  if (e.target.closest('[data-imp-clear]')) { imp.picked.clear(); return renderImport(); }
  const go = e.target.closest('[data-imp-go]'), stop = e.target.closest('[data-imp-stop]');
  if (!go && !stop) return;
  (go || stop).disabled = true;
  try {
    const res = await tokenFetch(go ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ year: imp.year, paths: [...imp.picked] }) } : { method: 'DELETE' }, 'api/import');
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    imp.job = d;
    if (go) imp.picked.clear();
    if (d.active) watchImport();
  } catch (err) { imp.msg = err.message; }
  renderImport();
});
document.addEventListener('click', (e) => { if (e.target.closest('[data-open-import]')) openImport(); });

async function loadSchedule() {
  try {
    const res = await ask('api/schedule');
    if (!res.ok) return;
    schedule = await res.json();
    dirty = true;
  } catch {}
}

// ---------- helpers ----------
const TRACK = {
  '1': 'Track clear', '2': 'Yellow flag', '3': 'Flag', '4': 'Safety car',
  '5': 'Red flag', '6': 'Virtual safety car', '7': 'VSC ending',
};
const sessionStatus = () => state.SessionStatus?.Status || null;
const hasSession = () => Boolean(state.SessionInfo?.Name);
// Cars out on track: not in the pit lane, not knocked out, retired or stopped.
const carsOnTrack = () => Object.values(state.TimingData?.Lines || {})
  .filter((l) => l && l.InPit === false && !l.KnockedOut && !l.Retired && !l.Stopped).length;
// Qualifying after the clock has run out: the part isn't over until every car is back in the
// pit lane, because the laps started before the flag still count.
const qualiRunDown = () => sessionType() === 'Qualifying' && clockSecs() === 0 && carsOnTrack() > 0;
const feedUp = () => (viewing ? Boolean(replay) && !replay.atEnd : status?.live?.status === 'connected');
const isLive = () => hasSession() && feedUp() &&
  (['Started', 'Aborted'].includes(sessionStatus()) || qualiRunDown());

// ---------- what kind of session this is ----------
// F1's feed has been seen labelling a practice session as the race (with race-style laps and
// gaps). When the calendar says practice or qualifying is on, the calendar wins, so race-only
// features stay off. The calendar never overrides in the other direction.
const CAL_TYPE = {
  FirstPractice: 'Practice', SecondPractice: 'Practice', ThirdPractice: 'Practice',
  Qualifying: 'Qualifying', SprintQualifying: 'Qualifying', SprintShootout: 'Qualifying', Sprint: 'Race', Race: 'Race',
};
// The latest calendar session that has started (or is about to) and isn't long over.
function calendarSession(now = Date.now()) {
  if (status?.demo || viewing) return null;
  let found = null;
  for (const s of schedule?.next?.sessions || []) {
    const start = new Date(s.start).getTime();
    if (now >= start - 20 * 60000 && now <= start + s.minutes * 60000 + 90 * 60000) found = s;
  }
  return found;
}
function feedMislabelled() {
  const cal = calendarSession();
  return cal && state.SessionInfo?.Type === 'Race' && CAL_TYPE[cal.key] && CAL_TYPE[cal.key] !== 'Race' ? cal : null;
}
const sessionType = () => { const m = feedMislabelled(); return m ? CAL_TYPE[m.key] : state.SessionInfo?.Type; };
const sessionName = () => feedMislabelled()?.name || state.SessionInfo?.Name;

// ---------- drivers, favourites, history ----------
const DL = () => state.DriverList || {};
const colorOf = (num) => { const c = DL()[num]?.TeamColour; return /^[0-9a-f]{3,8}$/i.test(c || '') ? `#${c}` : '#666'; };
const tlaOf = (num) => DL()[num]?.Tla || String(num);
const numOfTla = (tla) => Object.keys(DL()).find((n) => DL()[n]?.Tla === tla) || null;
const favNum = () => (fav ? numOfTla(fav) : null);

// The second driver of each team (by car number) gets dashed lines, so teammates differ by more than colour.
function dashedSet() {
  const byTeam = {};
  for (const [num, d] of Object.entries(DL())) (byTeam[d?.TeamName || num] ||= []).push(num);
  const out = new Set();
  for (const nums of Object.values(byTeam)) nums.sort((a, b) => Number(a) - Number(b)).slice(1).forEach((n) => out.add(n));
  return out;
}

// History entries for the session on screen, up to the moment being shown (broadcast delay).
function shownHist() {
  const key = sessionKey(state);
  if (!key) return [];
  const cut = shownNow();
  return hist.filter((e) => e.s === key && e.t <= cut);
}

// Drivers in running order. In practice that's by best lap, worked out here so it's right
// even when the feed sends race-style positions.
const bestOf = (l) => parseLap(l?.BestLapTime?.Value || lastWith(l?.BestLapTimes, 'Value'));
const isPracticeView = () => sessionType() !== 'Race' && !qInfo();
function runningOrder() {
  const lines = state.TimingData?.Lines || {};
  const feedPos = (l) => Number(l.Position) || l.Line || 99;
  const rows = Object.entries(lines).filter(([num, l]) => l && (DL()[num] || l.Position));
  if (isPracticeView()) {
    return rows.sort(([, a], [, b]) => {
      const ba = bestOf(a), bb = bestOf(b);
      if (ba != null && bb != null) return ba - bb;
      if (ba != null) return -1;
      if (bb != null) return 1;
      return feedPos(a) - feedPos(b);
    });
  }
  return rows.sort(([, a], [, b]) => feedPos(a) - feedPos(b));
}

// The position to show: rank by best lap in practice, the feed's position otherwise.
function posOf(num) {
  const order = runningOrder();
  if (isPracticeView()) { const i = order.findIndex(([n]) => n === num); return i >= 0 ? i + 1 : ''; }
  return state.TimingData?.Lines?.[num]?.Position || '';
}

// Practice: position and gaps from best laps.
function practiceGaps(rows) {
  const out = {};
  let fastest = null, prev = null;
  rows.forEach(([num, l], i) => {
    const b = bestOf(l);
    if (b != null && fastest == null) fastest = b;
    out[num] = {
      pos: i + 1,
      gap: b != null && i > 0 ? `+${(b - fastest).toFixed(3)}` : '',
      int: b != null && prev != null && i > 0 ? `+${(b - prev).toFixed(3)}` : '',
    };
    if (b != null) prev = b;
  });
  return out;
}

function addTelemetry(data) {
  for (const e of list(data?.Entries)) {
    const t = e.Utc ? parseUtc(e.Utc).getTime() : Date.now();
    for (const [num, c] of Object.entries(e.Cars || {})) {
      let buf = teleBuf.get(num);
      if (!buf) teleBuf.set(num, (buf = []));
      if (buf.length && t <= buf[buf.length - 1].t) continue;
      // With the engine off (garage) the throttle and brake channels carry junk; zero them.
      const off = c[0] < 500 && c[1] < 1;
      buf.push({ t, rpm: c[0], v: c[1], gear: c[2], thr: off ? 0 : Math.min(100, c[3]), brk: off ? 0 : c[4], off });
      while (buf.length && t - buf[0].t > 40000) buf.shift();
    }
  }
}

function dur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${String(sec).padStart(2, '0')}s`;
}

function clockSecs() {
  const c = state.ExtrapolatedClock;
  if (!c?.Remaining) return null;
  const [h, m, s] = c.Remaining.split(':').map(Number);
  let secs = h * 3600 + m * 60 + s;
  if (c.Extrapolating && c.Utc) secs -= (shownNow() - parseUtc(c.Utc).getTime()) / 1000;
  return Math.max(0, Math.floor(secs));
}

function clockRemaining() {
  const secs = clockSecs();
  if (secs == null) return null;
  return `${Math.floor(secs / 3600)}:${String(Math.floor((secs % 3600) / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
}

// ---------- header ----------
function renderHeader() {
  const si = state.SessionInfo;
  const live = isLive();
  document.body.classList.toggle('is-live', live);
  $('sessionTitle').textContent = si?.Name
    ? `${si.Meeting?.Name || ''} · ${sessionName()}`
    : (schedule?.next?.name || 'Formula 1');

  const code = state.TrackStatus?.Status;
  const pill = $('trackPill');
  const finished = ['Finished', 'Finalised', 'Ends'].includes(sessionStatus());
  if (live && code) {
    pill.dataset.status = code;
    pill.textContent = TRACK[code] || state.TrackStatus.Message || 'Track';
  } else {
    pill.dataset.status = 'none';
    pill.textContent = !hasSession() ? 'No session' : finished ? 'Session finished' : 'Not running';
  }
  $('flagbar').dataset.status = live && qualiRunDown() ? 'chq' : live && code ? code : 'none';

  const lc = state.LapCount;
  $('lapInfo').innerHTML = hasSession() && lc?.CurrentLap && sessionType() === 'Race'
    ? `Lap <b>${esc(lc.CurrentLap)}</b>${lc.TotalLaps ? `/${esc(lc.TotalLaps)}` : ''}` : '';
  $('clockInfo').innerHTML = ''; // time left is shown in the centre of the header

  const chip = $('liveChip');
  const ls = status?.live?.status;
  chip.className = viewing ? 'chip saved' : 'chip';
  if (viewing) chip.textContent = !replay || replay.atEnd ? 'Saved session' : replay.playing ? `Replay ${replay.speed}×` : 'Replay paused';
  else if (live) {
    chip.classList.add('live');
    chip.textContent = status?.demo ? 'Demo' : delay ? `Live −${fmtDelay(delay).replace(' ', '')}` : 'Live';
  } else if (ls === 'connected') chip.textContent = 'Connected';
  else if (ls === 'connecting' || ls === 'reconnecting' || ls === 'disconnected') chip.textContent = 'Connecting';
  else chip.textContent = 'Standby';
}

// ---------- header: live now / next session ----------
let nextHtml = null;
const shortGp = (n) => String(n || '').replace(/ Grand Prix$/, ' GP');
function renderNext() {
  const el = $('nextInfo');
  const wk = schedule?.next;
  const now = Date.now();
  const sessions = (wk?.sessions || []).map((s) => {
    const start = new Date(s.start).getTime();
    return { ...s, startMs: start, endMs: start + s.minutes * 60000 };
  });
  const onNow = sessions.find((s) => now >= s.startMs && now < s.endMs);
  const next = sessions.find((s) => s.startMs > now);
  let html = '';
  if (viewing) {
    const d = viewing.start ? fmtDay.format(new Date(viewing.start)) : '';
    html = `<span class="nx-label">Saved · ${esc(viewing.year)} ${esc(weekendLabel(viewing))}</span>
      <span class="nx-main"><b>${esc(viewing.name)}</b><span class="nx-gp">${d ? ` · ${esc(d)}` : ''}</span></span>
      <button type="button" class="btn sm back-live${onNow ? ' primary' : ''}" data-back-live>${onNow ? `● ${esc(onNow.name)} is live` : 'Back to live'}</button>`;
  } else if (isLive() || onNow) {
    // Prefer what the feed says is running (sessions can overrun their slot).
    const si = state.SessionInfo;
    const q = isLive() ? qInfo() : null;
    const name = isLive() && si?.Name ? `${sessionName()}${q ? ` · ${q.label}` : ''}` : onNow?.name;
    const gp = isLive() && si?.Meeting?.Name ? si.Meeting.Name : wk?.name;
    const rem = isLive() ? clockRemaining() : null;
    const n = carsOnTrack();
    const count = isLive() && qualiRunDown()
      ? `🏁 ${n} car${n === 1 ? '' : 's'} on track`
      : rem ? `${rem} left` : onNow ? `until ${fmtTime.format(new Date(onNow.endMs))}` : '';
    html = `<span class="nx-label live">Live now</span>
      <span class="nx-main"><b>${esc(name || 'Session')}</b><span class="nx-gp"> · ${esc(shortGp(gp))}</span></span>
      ${count ? `<span class="nx-count">${esc(count)}</span>` : ''}`;
  } else if (schedule?.testing) {
    const t = schedule.testing, on = testingDay(t), days = daysTo(t.startDate);
    html = `<span class="nx-label">${on ? 'Today' : `Next · ${esc(dayText(t.startDate))}`}</span>
      <span class="nx-main"><b>Pre-season testing</b>${t.place ? `<span class="nx-gp"> · ${esc(t.place)}</span>` : ''}</span>
      <span class="nx-count">${on ? `day ${on.n} of ${on.of}` : `in ${days} day${days === 1 ? '' : 's'}`}</span>`;
  } else if (next) {
    const soon = next.startMs - now < 3600000;
    html = `<span class="nx-label">Next · ${esc(fmtDay.format(new Date(next.startMs)))} ${esc(fmtTime.format(new Date(next.startMs)))}</span>
      <span class="nx-main"><b>${esc(next.name)}</b><span class="nx-gp"> · ${esc(shortGp(wk.name))}</span></span>
      <span class="nx-count${soon ? ' soon' : ''}">in ${esc(dur(next.startMs - now))}</span>`;
  }
  if (html !== nextHtml) { nextHtml = html; el.innerHTML = html; } // unchanged: keep the button under the finger
  el.hidden = !html;
}

// ---------- next weekend ----------
// Pre-season testing, from F1's calendar page: its days, a countdown, and the first race after it.
const fmtDayUtc = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const dayText = (iso) => fmtDayUtc.format(new Date(`${iso}T12:00:00Z`));
function testingDay(t) { // { n, of } while it's on, else null
  const today = new Date().toISOString().slice(0, 10);
  if (today < t.startDate || today > t.endDate) return null;
  const d = (iso) => Date.parse(`${iso}T00:00:00Z`) / 86400000;
  return { n: d(today) - d(t.startDate) + 1, of: d(t.endDate) - d(t.startDate) + 1 };
}
const daysTo = (iso) => Math.ceil((Date.parse(`${iso}T00:00:00Z`) - Date.now()) / 86400000);
function testingHtml(t) {
  const on = testingDay(t), days = daysTo(t.startDate);
  const wk = schedule?.next, f = schedule?.teaser;
  const race = wk ? `${wk.name}, ${fmtDay.format(new Date(wk.sessions[0].start))} – ${fmtDay.format(new Date(wk.sessions[wk.sessions.length - 1].start))}`
    : f ? `${f.place ? `${f.place} Grand Prix` : 'Round 1'}, ${dayText(f.startDate)} – ${dayText(f.endDate)}` : '';
  return `<div class="hm-label">${on ? 'On now' : `${t.season} season`}</div>
    <div class="hm-session">Pre-season testing</div>
    <div class="hm-when">${t.place ? `${esc(t.place)} · ` : ''}${esc(dayText(t.startDate))} – ${esc(dayText(t.endDate))}</div>
    <div class="hm-count">${on ? `day <b>${on.n}</b> of ${on.of}` : `in <b>${days} day${days === 1 ? '' : 's'}</b>`}</div>
    ${race ? `<div class="hm-gp">First race: ${esc(race)}</div>` : ''}
    <p class="hint">${on ? 'Live timing opens here by itself once cars are running.' : 'Live timing connects by itself on each test day. Dates from F1\'s calendar, which gives no hours.'}</p>`;
}
// Between seasons: the first round's dates from F1's calendar page, until the full calendar
// (with session times) is in.
function teaserHtml(t) {
  const day = (iso) => new Date(`${iso}T12:00:00Z`);
  const fmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const days = Math.ceil((Date.parse(`${t.startDate}T00:00:00Z`) - Date.now()) / 86400000);
  return `<div class="hm-label">${t.season} season starts</div>
    <div class="hm-session">${esc(t.place ? `${t.place} Grand Prix` : `Round 1`)}</div>
    <div class="hm-when">${esc(fmt.format(day(t.startDate)))} – ${esc(fmt.format(day(t.endDate)))} ${t.season}</div>
    ${days > 0 ? `<div class="hm-count">in <b>${days} day${days === 1 ? '' : 's'}</b></div>` : ''}
    <p class="hint">Dates from F1's calendar. Session times show here once the calendar source (Jolpica) has the ${t.season} season.</p>`;
}
// Why there's no next weekend to show.
function noWeekendText() {
  if (schedule?.error) return `Couldn't load the calendar (${schedule.error}).`;
  if (!schedule) return 'Loading the calendar…';
  const y = new Date().getFullYear();
  if (schedule.seasons?.length && !schedule.seasons.some((s) => s > y)) {
    return `The ${y} season is over. The ${y + 1} calendar shows here as soon as the calendar source (Jolpica) has it; the page checks every 6 hours.`;
  }
  return 'No upcoming race weekend found yet.';
}
function renderWeekend() {
  $('tzLabel').textContent = `Times in ${tz.replace(/_/g, ' ')}`;
  const el = $('weekend');
  const wk = schedule?.next;
  if (schedule?.testing) { el.innerHTML = testingHtml(schedule.testing); return; }
  if (!wk) {
    el.innerHTML = schedule?.teaser ? teaserHtml(schedule.teaser) : `<div class="empty">${esc(noWeekendText())}</div>`;
    return;
  }
  const now = Date.now();
  const rows = wk.sessions.map((s) => {
    const start = new Date(s.start).getTime();
    const end = start + s.minutes * 60000;
    return { ...s, startMs: start, state: now > end ? 'done' : now >= start ? 'now' : 'todo' };
  });
  const nowS = rows.find((r) => r.state === 'now');
  const nextS = rows.find((r) => r.state === 'todo');
  if (nextS && !nowS) nextS.state = 'next';
  const first = new Date(rows[0].startMs), last = new Date(rows[rows.length - 1].startMs);
  const range = `${fmtDay.format(first)} – ${fmtDay.format(last)}`;
  const countdown = nowS
    ? `<b>${esc(nowS.name)}</b> is on now`
    : nextS ? `<b>${esc(nextS.name)}</b> in <b>${dur(nextS.startMs - now)}</b>` : 'Weekend finished';
  el.innerHTML = `
    <div class="wk-name">${esc(wk.name)}</div>
    <div class="wk-place">${esc(wk.circuit || '')}${wk.locality ? ` · ${esc(wk.locality)}, ${esc(wk.country)}` : ''}</div>
    <div class="wk-place">Round ${wk.round} · ${range}</div>
    <div class="wk-countdown">${countdown}</div>
    <ul class="wk-sessions">${rows.map((r) => `
      <li class="${r.state}${r.key === 'Race' ? ' race' : ''}">
        <span class="wk-day">${fmtDay.format(new Date(r.startMs))}</span>
        <span class="wk-sname">${esc(r.name)}</span>
        <span class="wk-time">${fmtTime.format(new Date(r.startMs))}</span>
      </li>`).join('')}
    </ul>`;
}

// ---------- qualifying ----------
const isQuali = () => sessionType() === 'Qualifying';
const at = (arr, i) => (arr ? arr[i] ?? arr[String(i)] : undefined); // arrays become index-keyed objects after merges

// Which part is running and how many cars go through to the next one.
function qInfo() {
  if (!isQuali()) return null;
  const td = state.TimingData || {};
  const part = Number(td.SessionPart) || 0;
  if (!part) return null;
  const entries = list(td.NoEntries).map(Number);
  const prefix = /sprint/i.test(sessionName() || '') ? 'SQ' : 'Q';
  const advance = part < entries.length ? entries[part] : null;
  return { part, prefix, label: `${prefix}${part}`, advance, entries };
}
const partBest = (l, part) => at(l?.BestLapTimes, part - 1)?.Value || '';
const partStat = (l, part, key) => at(l?.Stats, part - 1)?.[key] || '';

// The part a knocked-out driver went out in, from where they finished.
function koPart(l, q) {
  const p = Number(l.Position);
  for (let i = 1; i < q.entries.length; i++) if (p > q.entries[i]) return `${q.prefix}${i}`;
  return 'OUT';
}

// Best time in this part of the last car that goes through.
function cutoff(rows, q) {
  if (!q?.advance) return null;
  const row = rows.find(([, l]) => Number(l.Position) === q.advance);
  const t = row ? partBest(row[1], q.part) : '';
  return t ? { time: t, secs: parseLap(t) } : null;
}

// ---------- pit window ----------
// Rough time lost to a green-flag pit stop, by circuit (adjustable in settings).
const pitLoss = () => pitLossFor(state, pitLossManual);

const gapSec = (l) => {
  if (String(l?.Position) === '1') return 0;
  const m = /^\+?(\d+(?:\.\d+)?)$/.exec(String(l?.GapToLeader ?? '').trim());
  return m ? Number(m[1]) : null;
};

// Where each driver would rejoin if they pitted now: their gap to the leader plus the pit loss
// (less under a safety car or VSC), placed among the cars on the lead lap.
function pitWindow() {
  if (!isRaceSession() || !hasSession()) return null;
  const cars = runningOrder().map(([n, l]) => ({ n, l, g: gapSec(l) }))
    .filter((c) => c.g != null && !c.l.Retired && !c.l.Stopped)
    .sort((a, b) => a.g - b.g);
  if (cars.length < 2) return null;
  const code = state.TrackStatus?.Status;
  const factor = code === '4' ? 0.55 : code === '6' || code === '7' ? 0.65 : 1;
  const base = pitLoss();
  const loss = base.secs * factor;
  const map = {};
  for (const c of cars) {
    if (c.l.InPit) continue;
    const G = c.g + loss + penTime(c.n); // an open time penalty is served at the stop
    const others = cars.filter((o) => o.n !== c.n);
    const before = others.filter((o) => o.g <= G);
    const ahead = before[before.length - 1];
    const behind = others.find((o) => o.g > G);
    map[c.n] = { pos: before.length + 1, G, ahead: ahead && { n: ahead.n, d: G - ahead.g }, behind: behind && { n: behind.n, d: behind.g - G } };
  }
  return { map, loss, factor, ...base };
}
const pitText = (w) => `Pit now → P${w.pos}${w.ahead ? `, ${w.ahead.d.toFixed(1)}s behind ${tlaOf(w.ahead.n)}` : ''}${w.behind ? `, ${w.behind.d.toFixed(1)}s ahead of ${tlaOf(w.behind.n)}` : ''}`;

const EYE_ON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.3 4.2M6.6 6.6C3.8 8.4 2 12 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';

// ---------- penalties ----------
// Read from what race control says (racecontrol.js).
let penCache = { key: '', list: [] };
function penalties() {
  const msgs = list(state.RaceControlMessages?.Messages);
  const key = `${sessionKey(state)}|${msgs.length}|${msgs[msgs.length - 1]?.Utc || ''}`;
  if (penCache.key === key) return penCache.list;
  const out = penaltiesOf(msgs);
  penCache = { key, list: out };
  return out;
}

const sessionOver = () => ['Finished', 'Finalised', 'Ends'].includes(sessionStatus());
// Status as shown: a time penalty still open when the race ends is added to the race time.
function penStatus(p) {
  if (p.status !== 'pending') return p.status;
  if (p.kind === 'grid') return 'grid';
  return sessionOver() && isRaceSession() ? 'added' : 'pending';
}
const PEN_STATUS = { pending: 'To serve', served: 'Served', added: 'Added to race time', withdrawn: 'Withdrawn', grid: 'For the grid' };
const penName = (p) => ({ time: `${p.secs}-second time penalty`, dt: 'Drive-through penalty', sg: p.secs ? `${p.secs}-second stop-and-go` : 'Stop-and-go penalty', grid: `${p.secs}-place grid drop` }[p.kind]);
const penShort = (p) => ({ time: `+${p.secs}s`, dt: 'DT', sg: p.secs ? `S&G ${p.secs}s` : 'S&G', grid: `Grid +${p.secs}` }[p.kind]);
const sentence = (t) => (t ? t.charAt(0) + t.slice(1).toLowerCase() : '');
// Seconds a pending time penalty adds to this car's next pit stop.
const penTime = (num) => penalties().filter((p) => p.car === num && p.kind === 'time' && p.status === 'pending').reduce((a, p) => a + p.secs, 0);

// Badge next to the driver in the timing tower.
function penBadge(num) {
  const ps = penalties().filter((p) => p.car === num && p.status !== 'withdrawn');
  if (!ps.length) return '';
  const title = ps.map((p) => `${penName(p)} · ${PEN_STATUS[penStatus(p)]}${p.reason ? ` · ${sentence(p.reason)}` : ''}`).join('\n');
  const open = ps.filter((p) => ['pending', 'added'].includes(penStatus(p)));
  if (open.length) {
    const t = open.filter((p) => p.kind === 'time').reduce((a, p) => a + p.secs, 0);
    const label = [t ? `+${t}s` : '', ...open.filter((p) => p.kind !== 'time').map(penShort)].filter(Boolean).join(' ');
    return `<span class="pen ${open.some((p) => penStatus(p) === 'added') ? 'added' : 'pending'}" title="${esc(title)}">${esc(label)}</span>`;
  }
  const grid = ps.filter((p) => p.kind === 'grid');
  if (grid.length) return `<span class="pen grid" title="${esc(title)}">${esc(penShort(grid[grid.length - 1]))}</span>`;
  return `<span class="pen served" title="${esc(title)}">✓ ${esc(ps.length === 1 ? penShort(ps[0]).replace('+', '') : 'served')}</span>`;
}

// Summary at the top of the race control card. Served and withdrawn penalties stay for a
// minute after F1 confirms them, then drop off the list.
const PEN_LINGER = 60000;
const penGone = (p) => ['served', 'withdrawn'].includes(p.status) && p.doneAt && shownNow() - parseUtc(p.doneAt).getTime() > PEN_LINGER;
// ---------- deleted laps ----------
let delCache = { key: '', laps: [], flagged: new Map() };
function deleted() {
  const msgs = list(state.RaceControlMessages?.Messages);
  const key = `${sessionKey(state)}|${msgs.length}|${msgs[msgs.length - 1]?.Utc || ''}`;
  if (delCache.key !== key) delCache = { key, ...deletedLaps(msgs) };
  return delCache;
}
// Is this time one the driver had taken away? (F1 leaves it under Last.)
const isDeleted = (num, time) => Boolean(time) && deleted().laps.some((l) => l.car === num && l.time === time);
// A small black-and-white flag next to a driver who has been shown one, whatever it was for.
function warnBadge(num) {
  const why = deleted().flagged.get(num);
  if (!why) return '';
  const text = `Black-and-white flag${why.some(Boolean) ? `: ${why.filter(Boolean).map((r) => r.toLowerCase()).join('; ')}` : ''}`;
  return `<span class="bw" role="img" title="${esc(text)}" aria-label="${esc(text)}"></span>`;
}
let delKey = '';
function renderDeleted() {
  const el = $('delList');
  const { laps, flagged } = deleted();
  const key = `${delCache.key}|${laps.length}|${flagged.size}|${DL()[laps[0]?.car]?.Tla}`;
  if (key === delKey) return;
  delKey = key;
  el.hidden = !laps.length;
  if (!laps.length) { el.innerHTML = ''; return; }
  const by = new Map();
  for (const l of laps) by.set(l.car, (by.get(l.car) || 0) + 1);
  const who = [...by].sort((a, b) => b[1] - a[1]);
  const warned = (n) => (flagged.get(n) || []).some((r) => /TRACK LIMITS/.test(r)); // for this, not something else
  el.innerHTML = `<div class="pen-h"><span>Deleted laps</span><span class="muted">${laps.length} in total${who.some(([n]) => warned(n)) ? ' · <span class="bw"></span> warned for it' : ''}</span></div>
    <div class="del-who">${who.map(([n, c]) => `<span class="del-chip"><span class="bar" style="background:${colorOf(n)}"></span><b>${esc(tlaOf(n))}</b> ${c}${warned(n) ? ' <span class="bw"></span>' : ''}</span>`).join('')}</div>
    ${laps.slice(-3).reverse().map((l) => `<div class="pen-row del-row">
      <span class="when">${l.at ? fmtTime.format(parseUtc(l.at)) : ''}</span>
      <span class="pen-who"><span class="bar" style="background:${colorOf(l.car)}"></span><b>${esc(tlaOf(l.car))}</b></span>
      <span class="pen-what">${l.time ? `<s>${esc(l.time)}</s>` : 'Lap'}<span class="muted">${l.limits ? '' : ` · ${esc(sentence(l.reason))}`}${l.turns.length ? ` · turn ${esc(l.turns.join(' and '))}` : ''}${l.lap ? ` · lap ${l.lap}` : ''}</span></span>
    </div>`).join('')}`;
}

let penKey = '';
function renderPenalties() {
  const el = $('penList');
  const ps = penalties().filter((p) => !penGone(p));
  const key = ps.map((p) => `${p.at}${p.status}${penStatus(p)}`).join('|') + DL()[ps[0]?.car]?.Tla;
  if (key === penKey) return;
  penKey = key;
  if (!ps.length) { el.hidden = true; el.innerHTML = ''; return; }
  const open = ps.filter((p) => penStatus(p) === 'pending').length;
  el.innerHTML = `<div class="pen-h"><span>Penalties</span><span class="muted">${open ? `${open} still to serve` : 'all dealt with'}</span></div>
    ${ps.slice().reverse().map((p) => {
      const st = penStatus(p);
      return `<div class="pen-row${st === 'withdrawn' ? ' gone' : ''}">
        <span class="when">${p.at ? fmtTime.format(parseUtc(p.at)) : ''}</span>
        <span class="pen-who"><span class="bar" style="background:${colorOf(p.car)}"></span><b>${esc(tlaOf(p.car))}</b></span>
        <span class="pen-what">${esc(penName(p))}${p.reason ? `<span class="muted"> · ${esc(sentence(p.reason))}</span>` : ''}</span>
        <span class="pen-st st-${st}">${st === 'served' ? '✓ ' : ''}${esc(PEN_STATUS[st])}</span>
      </div>`;
    }).join('')}`;
  el.hidden = false;
}

// ---------- timing tower ----------
const LETTER = { SOFT: 'S', MEDIUM: 'M', HARD: 'H', INTERMEDIATE: 'I', WET: 'W' };

function lastWith(arr, key) {
  const l = list(arr);
  for (let i = l.length - 1; i >= 0; i--) if (l[i]?.[key]) return l[i][key];
  return '';
}

function secCell(s) {
  if (!s) return '<span class="sec"></span>';
  if (!s.Value) {
    return s.PreviousValue ? `<span class="sec old">${esc(s.PreviousValue)}</span>` : '<span class="sec">&nbsp;</span>';
  }
  const cls = s.OverallFastest ? 'p' : s.PersonalFastest ? 'g' : 'y';
  return `<span class="sec ${cls}">${esc(s.Value)}</span>`;
}

// Race only: drivers who moved up (green box) or down (orange box) the order in the last
// few seconds. Changes are only noticed while live, so opening the page or a saved session
// doesn't light everyone up.
const MOVE_MS = 8000;
const posMem = new Map(); // num -> { pos, dir, at }
let posKey = '';
function movesFor(rows) {
  const key = `${sessionKey(state)}|${viewing?.id || ''}`;
  if (key !== posKey) { posKey = key; posMem.clear(); }
  const now = Date.now(), live = isLive();
  for (const [num, l] of rows) {
    const pos = Number(l.Position) || 0;
    const m = posMem.get(num);
    if (!m) { posMem.set(num, { pos, dir: 0, at: 0 }); continue; }
    if (live && pos && m.pos && pos !== m.pos && !(l.Retired || l.Stopped)) { m.dir = pos < m.pos ? 1 : -1; m.at = now; }
    if (pos) m.pos = pos;
  }
  return (num) => { const m = posMem.get(num); return m && now - m.at < MOVE_MS ? m.dir : 0; };
}

// Places gained or lost since the start, from the grid position F1 sends with the tyre data.
// Pit-lane starters have no grid slot in that data, so they show nothing.
function gridOf(num) {
  const g = Number(state.TimingAppData?.Lines?.[num]?.GridPos);
  return Number.isInteger(g) && g > 0 ? g : null;
}
function gainOf(num, l) {
  const grid = gridOf(num), pos = Number(l?.Position);
  if (!grid || !pos || l.Retired || l.Stopped) return null;
  return { grid, d: grid - pos };
}
function gainHtml(g) {
  if (!g) return '';
  if (!g.d) return '<span class="gain-0">–</span>';
  return g.d > 0 ? `<span class="gain-up">▲${g.d}</span>` : `<span class="gain-down">▼${-g.d}</span>`;
}

// The best lap shown for a driver: this part's best in qualifying, else the session best.
const shownBest = (l, q) => q
  ? (l.KnockedOut ? lastWith(l.BestLapTimes, 'Value') : partBest(l, q.part))
  : l.BestLapTime?.Value || lastWith(l.BestLapTimes, 'Value');

function renderTower() {
  const lines = state.TimingData?.Lines || {};
  const drivers = state.DriverList || {};
  const app = state.TimingAppData?.Lines || {};
  const kind = sessionType() === 'Race' ? 'race' : 'other';
  const table = $('tower');
  table.dataset.kind = kind;
  table.dataset.gapmode = gapMode;
  $('gapToggle').textContent = gapMode === 'int' ? 'Interval' : 'Gap';
  $('gapToggle').style.visibility = kind === 'race' ? 'visible' : 'hidden';
  const q = qInfo();
  const rows = runningOrder();
  const cut = cutoff(rows, q);
  $('towerTitle').textContent = state.SessionInfo?.Name
    ? `${sessionName()}${q ? ` · ${q.label}` : ''}${isLive() ? '' : ' · last data'}` : 'Timing';
  const qbar = $('qBar');
  if (q && hasSession()) {
    qbar.innerHTML = `<span class="q-part">${esc(q.label)}</span>${q.advance
      ? `<span>Top <b>${q.advance}</b> go through to ${esc(q.prefix)}${q.part + 1}</span><span class="q-cut">Cut-off ${cut ? `<b>${esc(cut.time)}</b> (P${q.advance})` : '<b>–</b>'}</span>`
      : '<span>Final part: fight for pole</span>'}${qualiRunDown() ? `<span class="q-chq">🏁 Chequered flag · ${carsOnTrack()} still on a lap</span>` : ''}`;
    qbar.hidden = false;
  } else qbar.hidden = true;

  $('towerEmpty').hidden = rows.length > 0;
  const fnum = favNum();
  const tnum = teleNum();
  const pw = kind === 'race' ? pitWindow() : null;
  const pg = kind !== 'race' && !q ? practiceGaps(rows) : null;
  const moved = kind === 'race' ? movesFor(rows) : () => 0;
  // Fastest lap of the session (of this part in qualifying), shown in purple under Best.
  let fastest = null;
  for (const [, l] of rows) {
    if (q && l.KnockedOut) continue;
    const t = parseLap(shownBest(l, q));
    if (t && (fastest == null || t < fastest)) fastest = t;
  }
  $('ghostHead').title = pw ? `Estimate: where each driver would rejoin if they pitted now (pit loss ${pw.loss.toFixed(1)} s, ${pw.source}${pw.factor < 1 ? ', reduced under safety car' : ''})` : '';

  // Qualifying: drivers knocked out in earlier parts fold into one line at the bottom.
  const ko = q && q.part > 1 ? rows.filter(([, l]) => l.KnockedOut) : [];
  const shownRows = ko.length && !showKO ? rows.filter(([, l]) => !l.KnockedOut) : rows;
  const koByPart = {};
  for (const [num, l] of ko) (koByPart[koPart(l, q)] ||= []).push(tlaOf(num));
  const koLine = ko.length
    ? `<tr class="ko-row"><td colspan="14"><button type="button" class="ko-btn" data-ko>${Object.entries(koByPart).sort().map(([part, tlas]) => `<span><b>Out in ${esc(part)}:</b> ${tlas.map(esc).join(', ')}</span>`).join('')}<span class="ko-act">${showKO ? 'Hide ▴' : 'Show ▾'}</span></button></td></tr>`
    : '';
  table.tBodies[0].innerHTML = shownRows.map(([num, l]) => {
    const d = drivers[num] || {};
    const out = l.Retired || l.Stopped || l.KnockedOut;
    let gap, int;
    if (kind === 'race') {
      gap = l.GapToLeader ?? '';
      int = l.IntervalToPositionAhead?.Value ?? '';
    } else if (q) {
      gap = partStat(l, q.part, 'TimeDiffToFastest');
      int = partStat(l, q.part, 'TimeDiffToPositionAhead');
    } else {
      gap = pg[num].gap;
      int = pg[num].int;
    }
    const leadCls = (v) => (/^LAP/i.test(v) ? ' lead' : '');
    const last = l.LastLapTime || {};
    const lastCls = last.OverallFastest ? 't-ob' : last.PersonalFastest ? 't-pb' : '';
    const best = shownBest(l, q);
    const bestCls = fastest != null && parseLap(best) === fastest && !(q && l.KnockedOut) ? ' t-ob' : '';
    const mv = out ? 0 : moved(num);
    const pos = Number(l.Position);
    const dz = q?.advance && !l.KnockedOut && pos > q.advance;
    const cutRow = q?.advance && pos === q.advance;
    const w = pw?.map[num];
    const gain = kind === 'race' ? gainOf(num, l) : null;
    const secs = list(l.Sectors);
    const stints = list(app[num]?.Stints);
    const st = stints[stints.length - 1];
    const comp = (st?.Compound || '').toUpperCase();
    const tyre = st
      ? `<span class="tyre"><span class="t ${esc(comp)}"><span>${LETTER[comp] || '?'}</span></span><span class="age">${esc(st.TotalLaps ?? '')}</span>${st.New === 'false' ? '<span class="used" title="Used set">u</span>' : ''}</span>`
      : '';
    return `<tr data-num="${esc(num)}" class="${out ? 'out' : ''}${l.InPit ? ' inpit' : ''}${num === fnum ? ' fav' : ''}${num === tnum && isLive() ? ' sel' : ''}${dz ? ' dz' : ''}${cutRow ? ' cut' : ''}${mv > 0 ? ' up' : mv < 0 ? ' down' : ''}">
      <td class="c-vis"><button type="button" class="vis${mapHidden.has(d.Tla || num) ? ' off' : ''}" data-vis="${esc(d.Tla || num)}" aria-pressed="${!mapHidden.has(d.Tla || num)}" aria-label="${mapHidden.has(d.Tla || num) ? 'Show' : 'Hide'} ${esc(d.Tla || num)} on the map">${mapHidden.has(d.Tla || num) ? EYE_OFF : EYE_ON}</button></td>
      <td class="c-pos">${esc(pg ? pg[num].pos : l.Position || '')}</td>
      <td class="c-gain"${gain ? ` title="Started P${gain.grid}"` : ''}>${gainHtml(gain)}</td>
      <td class="c-drv"><span class="drv"><span class="bar" style="background:${colorOf(num)}"></span><span class="num">${esc(num)}</span><span class="tla">${esc(d.Tla || num)}</span>${penBadge(num)}${warnBadge(num)}<span class="team">${esc(d.TeamName || '')}</span></span></td>
      <td class="c-gap${leadCls(gap)}">${out ? `<span class="badge out">${l.KnockedOut && q ? esc(koPart(l, q)) : 'OUT'}</span>` : esc(gap)}</td>
      <td class="c-int${leadCls(int)}">${out ? '' : esc(int)}</td>
      <td class="c-last ${isDeleted(num, last.Value) ? 't-del" title="Lap deleted' : lastCls}">${esc(last.Value || '')}</td>
      <td class="c-best${bestCls}"${bestCls ? ' title="Fastest lap"' : ''}>${esc(best || '')}</td>
      <td class="c-sec">${secCell(secs[0])}</td>
      <td class="c-sec">${secCell(secs[1])}</td>
      <td class="c-sec">${secCell(secs[2])}</td>
      <td class="c-tyre">${l.InPit ? '<span class="badge">PIT</span>' : tyre}</td>
      <td class="c-ghost${w && w.pos > pos ? ' drop' : ''}"${w ? ` title="${esc(pitText(w))}"` : ''}>${w ? `P${w.pos}` : ''}</td>
      <td class="c-pit">${esc(l.NumberOfPitStops || '')}</td>
    </tr>`;
  }).join('') + koLine;
  renderFavBar(rows, kind);
}

// "Your driver": position plus the gaps to the cars ahead and behind.
function renderFavBar(rows, kind) {
  const bar = $('favBar');
  const fnum = favNum();
  const i = rows.findIndex(([num]) => num === fnum);
  if (!fnum || i < 0 || !hasSession()) { bar.hidden = true; return; }
  const [, l] = rows[i];
  const qi = qInfo();
  const pgs = kind !== 'race' && !qi ? practiceGaps(rows) : null;
  const numOfLine = (line) => rows.find(([, x]) => x === line)?.[0];
  const gapOf = (line) => (pgs ? pgs[numOfLine(line)]?.int : kind === 'race'
    ? line?.IntervalToPositionAhead?.Value
    : qi ? partStat(line, qi.part, 'TimeDiffToPositionAhead')
      : lastWith(line?.Stats, 'TimeDiffToPositionAhead') || line?.TimeDiffToPositionAhead) || '';
  const ahead = rows[i - 1], behind = rows[i + 1];
  const st = list(state.TimingAppData?.Lines?.[fnum]?.Stints).pop();
  const comp = (st?.Compound || '').toUpperCase();
  const parts = [
    `<span class="fb-me"><span class="bar" style="background:${colorOf(fnum)}"></span><b>${esc(tlaOf(fnum))}</b> <span class="fb-pos">P${esc(posOf(fnum) || '–')}</span></span>`,
  ];
  if (l.Retired || l.Stopped) parts.push('<span class="muted">Out</span>');
  else {
    if (ahead) parts.push(`<span class="fb-gap"><span class="muted">Ahead</span> <b>${esc(tlaOf(ahead[0]))}</b> ${esc(gapOf(l) || '–')}</span>`);
    if (behind && !(behind[1].Retired || behind[1].Stopped)) parts.push(`<span class="fb-gap"><span class="muted">Behind</span> <b>${esc(tlaOf(behind[0]))}</b> ${esc(gapOf(behind[1]) || '–')}</span>`);
    const gain = kind === 'race' ? gainOf(fnum, l) : null;
    if (gain) parts.push(`<span class="fb-gap"><span class="muted">Started</span> P${gain.grid}${gain.d ? ` ${gainHtml(gain)}` : ''}</span>`);
    if (st) parts.push(`<span class="fb-gap"><span class="muted">Tyre</span> <b>${LETTER[comp] || '?'}</b> ${esc(st.TotalLaps ?? '')} laps</span>`);
    if (l.LastLapTime?.Value) parts.push(`<span class="fb-gap"><span class="muted">Last</span> ${esc(l.LastLapTime.Value)}</span>`);
    const open = penalties().filter((p) => p.car === fnum && ['pending', 'added'].includes(penStatus(p)));
    if (open.length) parts.push(`<span class="fb-gap fb-pen"><span class="muted">Penalty</span> <b>${open.map((p) => esc(penShort(p))).join(' ')}</b> ${penStatus(open[0]) === 'added' ? 'added to race time' : 'to serve'}</span>`);
    const q = qInfo();
    if (q?.advance && !l.KnockedOut) {
      const cut = cutoff(rows, q);
      const mine = parseLap(partBest(l, q.part));
      const pos = Number(l.Position);
      if (mine == null) parts.push('<span class="fb-gap"><span class="muted">No time yet in</span> <b>' + esc(q.label) + '</b></span>');
      else if (pos > q.advance && cut) parts.push(`<span class="fb-gap q-risk"><span class="muted">Needs</span> <b>−${(mine - cut.secs).toFixed(3)}</b> to get through</span>`);
      else {
        const first = rows.find(([, x]) => Number(x.Position) === q.advance + 1);
        const fdz = first ? parseLap(partBest(first[1], q.part)) : null;
        if (fdz != null) parts.push(`<span class="fb-gap q-safe"><span class="muted">Clear of the drop zone by</span> <b>${(fdz - mine).toFixed(3)}</b></span>`);
      }
    }
    const w = kind === 'race' ? pitWindow()?.map[fnum] : null;
    if (w) parts.push(`<span class="fb-gap"><span class="muted">${esc(pitText(w).split(',')[0])}</span>${w.ahead ? ` ${w.ahead.d.toFixed(1)}s behind <b>${esc(tlaOf(w.ahead.n))}</b>` : ''}</span>`);
  }
  bar.innerHTML = parts.join('');
  bar.hidden = false;
}

// ---------- track map ----------
const SVGNS = 'http://www.w3.org/2000/svg';
let circuitKey = null;
let circuitRetryAt = Infinity;
let circuit = null;
let geom = null; // { rot, viewBox, scale }
const carEls = new Map();
let trackLayer, flagLayer, ghostLayer, carLayer;
let flagKey = '';

function project(x, y) {
  const a = (geom.rot * Math.PI) / 180;
  return [x * Math.cos(a) - y * Math.sin(a), -(x * Math.sin(a) + y * Math.cos(a))];
}

async function loadCircuit(key, year) {
  circuitKey = key;
  circuitRetryAt = Infinity;
  circuit = null;
  geom = null;
  try {
    const res = await ask(`api/circuit?key=${encodeURIComponent(key)}&year=${encodeURIComponent(year)}`);
    if (res.ok) circuit = await res.json();
  } catch {}
  if (!circuit) circuitRetryAt = Date.now() + 60000;
  buildTrack();
  dirty = true;
}

function buildTrack() {
  const svg = $('map');
  svg.innerHTML = '';
  carEls.clear();
  trackLayer = document.createElementNS(SVGNS, 'g');
  flagLayer = document.createElementNS(SVGNS, 'g');
  ghostLayer = document.createElementNS(SVGNS, 'g');
  carLayer = document.createElementNS(SVGNS, 'g');
  svg.append(trackLayer, flagLayer, ghostLayer, carLayer);
  flagKey = '';
  if (!circuit?.x?.length) { geom = null; return; }
  geom = { rot: circuit.rotation || 0 };
  const pts = circuit.x.map((x, i) => project(x, circuit.y[i]));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const w = maxX - minX, h = maxY - minY;
  const pad = Math.max(w, h) * 0.07;
  geom.scale = Math.max(w, h);
  svg.setAttribute('viewBox', `${minX - pad} ${minY - pad} ${w + 2 * pad} ${h + 2 * pad}`);
  svg.style.aspectRatio = String(Math.min(2.2, Math.max(1.05, (w + 2 * pad) / (h + 2 * pad))));
  const d = `M${pts.map((p) => `${p[0].toFixed(0)},${p[1].toFixed(0)}`).join('L')}`;
  const sw = geom.scale * 0.022;
  geom.pts = pts;
  geom.sw = sw;
  trackLayer.innerHTML = `
    <path class="track-bg" d="${d}" stroke-width="${sw * 2.2}"/>
    <path class="track" d="${d}" stroke-width="${sw * 0.55}"/>
    <circle cx="${pts[0][0]}" cy="${pts[0][1]}" r="${sw * 0.7}" fill="#fff"/>
    ${(circuit.corners || []).map((c) => {
      const tp = c.trackPosition || {};
      const a = ((c.angle || 0) * Math.PI) / 180;
      const off = geom.scale * 0.045;
      const [x, y] = project(tp.x + off * Math.cos(a), tp.y + off * Math.sin(a));
      return `<text class="corner" x="${x}" y="${y}" font-size="${geom.scale * 0.024}">${esc(c.number)}${esc(c.letter || '')}</text>`;
    }).join('')}`;
}

// Sectors currently under a yellow, from race control: { sectorNumber: 'YELLOW' | 'DOUBLE YELLOW' }.
function activeYellows() {
  const code = state.TrackStatus?.Status;
  if (!isLive() || code === '1' || code === '5') return {}; // all clear or red flag
  const out = {};
  for (const m of list(state.RaceControlMessages?.Messages)) {
    if (m.Category !== 'Flag') continue;
    const flag = String(m.Flag || '').toUpperCase();
    if (m.Scope === 'Sector' && m.Sector != null) {
      if (flag === 'YELLOW' || flag === 'DOUBLE YELLOW') out[m.Sector] = flag;
      else if (flag === 'CLEAR' || flag === 'GREEN') delete out[m.Sector];
    } else if (m.Scope === 'Track' && (flag === 'GREEN' || flag === 'CLEAR')) {
      for (const k of Object.keys(out)) delete out[k];
    } else if (flag === 'CHEQUERED' || flag === 'RED') {
      for (const k of Object.keys(out)) delete out[k];
    }
  }
  return out;
}

// Index of the outline point closest to a position in raw track coordinates.
function nearestIndex(tp) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < circuit.x.length; i++) {
    const d = (circuit.x[i] - tp.x) ** 2 + (circuit.y[i] - tp.y) ** 2;
    if (d < bd) { bd = d; best = i; }
  }
  return best;
}

function renderFlags() {
  const ms = circuit?.marshalSectors || [];
  const ys = geom && ms.length ? activeYellows() : {};
  const key = JSON.stringify(ys);
  if (key === flagKey) return;
  flagKey = key;
  if (!flagLayer) return;
  const n = geom?.pts?.length || 0;
  flagLayer.innerHTML = Object.entries(ys).map(([num, flag]) => {
    const i = ms.findIndex((m) => String(m.number) === String(num));
    if (i < 0 || !ms[i].trackPosition) return '';
    const next = ms[(i + 1) % ms.length];
    const a = nearestIndex(ms[i].trackPosition);
    const b = next?.trackPosition ? nearestIndex(next.trackPosition) : (a + 8) % n;
    const idx = [];
    for (let k = a; k !== b && idx.length < n; k = (k + 1) % n) idx.push(k);
    idx.push(b);
    const d = `M${idx.map((k) => `${geom.pts[k][0].toFixed(0)},${geom.pts[k][1].toFixed(0)}`).join('L')}`;
    const dbl = flag === 'DOUBLE YELLOW';
    return `<path class="yellow-glow" d="${d}" stroke-width="${geom.sw * (dbl ? 3.6 : 3.0)}"/>
      <path class="yellow${dbl ? ' dbl' : ''}" d="${d}" stroke-width="${geom.sw * (dbl ? 1.3 : 1.0)}"/>`;
  }).join('');
}

function renderMap() {
  const si = state.SessionInfo;
  const key = si?.Meeting?.Circuit?.Key;
  const year = (si?.StartDate || si?.Path || '').slice(0, 4) || new Date().getFullYear();
  $('mapTitle').textContent = si?.Meeting?.Circuit?.ShortName || 'Track';
  const nHidden = Object.values(state.DriverList || {}).filter((d) => d?.Tla && mapHidden.has(d.Tla)).length;
  $('mapShowAll').hidden = !nHidden;
  $('mapShowAll').textContent = `${nHidden} hidden · Show all`;
  if (key != null && (String(key) !== circuitKey || Date.now() > circuitRetryAt)) loadCircuit(String(key), year);

  renderWx();

  renderFlags();
  const note = $('mapNote');
  const entries = state.Position?.Entries;
  if (!geom) {
    note.innerHTML = key == null ? 'The track map appears when a session starts.' : 'Loading track…';
    return;
  }
  // A car that isn't in this session (a reserve from practice, the session before) goes.
  for (const [num, g] of carEls) if (!entries?.[num]) { g.remove(); carEls.delete(num); }
  if (!entries) note.innerHTML = authNote('Car positions', 'Waiting for car positions…', '');
  else note.textContent = '';
  if (!entries) return;

  const drivers = state.DriverList || {};
  const r = geom.scale * 0.016;
  const fs = geom.scale * 0.024;
  for (const [num, e] of Object.entries(entries)) {
    let g = carEls.get(num);
    const d = drivers[num] || {};
    if (!g) {
      g = document.createElementNS(SVGNS, 'g');
      g.classList.add('car');
      g.innerHTML = `<circle r="${r}" stroke-width="${r * 0.3}"/><text x="${r * 1.4}" y="${r * 0.45}" font-size="${fs}" stroke-width="${fs * 0.18}"></text>`;
      carLayer.append(g);
      carEls.set(num, g);
    }
    g.querySelector('circle').setAttribute('fill', `#${d.TeamColour || '888'}`);
    g.querySelector('text').textContent = d.Tla || num;
    const koHidden = !showKO && state.TimingData?.Lines?.[num]?.KnockedOut && qInfo()?.part > 1;
    g.style.display = mapHidden.has(d.Tla || num) || koHidden ? 'none' : '';
    const [x, y] = project(e.X, e.Y);
    g.style.transform = `translate(${x}px, ${y}px)`;
    const line = state.TimingData?.Lines?.[num];
    g.classList.toggle('off', e.Status !== 'OnTrack' || Boolean(line?.Retired || line?.Stopped));
    const isFav = num === favNum();
    if (isFav !== g.classList.contains('fav')) {
      g.classList.toggle('fav', isFav);
      g.querySelector('circle').setAttribute('r', isFav ? r * 1.45 : r);
      if (isFav) carLayer.append(g); // draw on top
    }
  }
  renderGhost(entries);
}

// ---------- units ----------
// The feed is metric (°C, km/h, wind in m/s); these convert for display only.
const imperialSpeed = () => units.speed === 'mph';
const tempVal = (c) => (units.temp === 'F' ? Number(c) * 1.8 + 32 : Number(c));
const tempDelta = (d) => (units.temp === 'F' ? d * 1.8 : d);
const tempStr = (c) => `${tempVal(c).toFixed(1)}°${units.temp === 'F' ? 'F' : ''}`;
const speedVal = (kmh) => (imperialSpeed() ? Math.round(Number(kmh) * 0.621371) : Math.round(Number(kmh)));
const speedUnit = () => (imperialSpeed() ? 'mph' : 'km/h');
const windStr = (ms) => (imperialSpeed() ? [(Number(ms) * 2.23694).toFixed(1), 'mph'] : [Number(ms).toFixed(1), 'm/s']);

// ---------- weather ----------
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function renderWx() {
  const el = $('wx');
  const w = state.WeatherData;
  if (!w || !hasSession()) { el.hidden = true; return; }
  const wx = shownHist().filter((e) => e.k === 'wx');
  const track = wx.map((e) => e.track);
  // Trend over the last 20 minutes of samples.
  const cut = shownNow() - 20 * 60000;
  const old = wx.find((e) => e.t >= cut);
  const dT = old && wx.length > 1 ? Number(w.TrackTemp) - old.track : 0;
  const trend = Math.abs(dT) >= 0.5 ? `<span class="wx-trend">${dT > 0 ? '▲' : '▼'} ${Math.abs(tempDelta(dT)).toFixed(1)}°</span>` : '';
  const [windV, windU] = windStr(w.WindSpeed);
  const dir = Number(w.WindDirection);
  const hasDir = Number.isFinite(dir) && w.WindDirection != null;
  const rain = w.Rainfall === '1' || w.Rainfall === 1;
  el.innerHTML = `
    <div class="wx-item"><span class="wx-k">Air</span><span class="wx-v">${tempStr(w.AirTemp)}</span></div>
    <div class="wx-item"><span class="wx-k">Track</span><span class="wx-v">${tempStr(w.TrackTemp)}${trend}</span>${sparkline(track)}</div>
    <div class="wx-item"><span class="wx-k">Humidity</span><span class="wx-v">${Math.round(w.Humidity)}<span class="wx-u">%</span></span></div>
    <div class="wx-item"><span class="wx-k">Wind</span><span class="wx-v">${hasDir ? `<span class="wx-arrow" style="transform:rotate(${dir + 180}deg)" title="From ${COMPASS[Math.round(dir / 45) % 8]}">↑</span>` : ''}${windV}<span class="wx-u">${windU}${hasDir ? ` ${COMPASS[Math.round(dir / 45) % 8]}` : ''}</span></span></div>
    <div class="wx-item"><span class="wx-k">Weather</span><span class="wx-v ${rain ? 'wx-rain' : ''}">${rain ? '🌧 Raining' : 'Dry'}</span></div>`;
  el.hidden = false;
}

// ---------- telemetry ----------
function teleNum() {
  const want = teleTla || fav;
  const n = want ? numOfTla(want) : null;
  if (n) return n;
  return runningOrder()[0]?.[0] || null;
}

let teleOptsKey = '';
function renderTele() {
  document.body.classList.toggle('has-tele', isLive());
  if (!isLive()) return;
  const sel = $('teleDriver');
  const order = runningOrder();
  const key = order.map(([n]) => n).join(',') + fav + isPracticeView();
  const num = teleNum();
  if (key !== teleOptsKey) {
    teleOptsKey = key;
    sel.innerHTML = order.map(([n], i) => `<option value="${esc(tlaOf(n))}">P${esc(isPracticeView() ? i + 1 : state.TimingData.Lines[n].Position || '')} ${esc(tlaOf(n))}${tlaOf(n) === fav ? ' ★' : ''}</option>`).join('');
  }
  if (num) sel.value = tlaOf(num);
  const el = $('tele');
  const buf = num ? teleBuf.get(num) : null;
  const s = buf?.[buf.length - 1];
  if (!s) {
    el.innerHTML = `<div class="empty small">${authNote('Telemetry', 'Waiting for car data…', 'link')}</div>`;
    return;
  }
  const rpmPct = Math.max(0, Math.min(100, ((s.rpm - 4000) / 9000) * 100));
  const line = state.TimingData?.Lines?.[num] || {};
  const parked = s.off || (line.InPit && s.v < 1);
  const where = line.InPit || s.off ? 'In the garage' : 'Stopped';
  el.innerHTML = `
    <div class="tele-top">
      <div class="tele-big"><span class="tele-speed">${speedVal(s.v)}</span><span class="tele-unit">${speedUnit()}</span></div>
      <div class="tele-gear"><span class="tele-k">Gear</span><b>${Number(s.gear) || 'N'}</b></div>
      ${parked ? `<div class="tele-parked">${where}<span class="muted">${s.off ? ' · engine off' : ''}</span></div>` : ''}
      <div class="tele-bars"${parked ? ' hidden' : ''}>
        <div class="tb"><span class="tele-k">RPM</span><span class="tb-track"><span class="tb-fill rpm" style="width:${rpmPct}%"></span></span><span class="tb-v">${s.rpm.toLocaleString('en-GB')}</span></div>
        <div class="tb"><span class="tele-k">Throttle</span><span class="tb-track"><span class="tb-fill thr" style="width:${Math.min(100, s.thr)}%"></span></span><span class="tb-v">${s.thr}%</span></div>
        <div class="tb"><span class="tele-k">Brake</span><span class="tb-track"><span class="tb-fill brk" style="width:${s.brk > 0 ? 100 : 0}%"></span></span><span class="tb-v">${s.brk > 0 ? 'On' : 'Off'}</span></div>
      </div>
    </div>
    ${teleTrace(imperialSpeed() ? buf.map((x) => ({ ...x, v: x.v * 0.621371 })) : buf,
    imperialSpeed() ? { width: el.clientWidth - 24, max: 225, ticks: [50, 100, 150, 200] } : { width: el.clientWidth - 24 })}`;
}

// Pit window ghost on the map: where the favourite (or the telemetry driver) would rejoin
// if they pitted now, between the two cars around that spot.
let ghostKey = '';
function renderGhost(entries) {
  if (!ghostLayer || !geom || !circuit?.x?.length) return;
  const target = (isLive() && favNum()) || (isLive() ? teleNum() : null);
  const w = showPit && target && !mapHidden.has(tlaOf(target)) ? pitWindow()?.map[target] : null;
  if (!w || !entries) { if (ghostKey) { ghostLayer.innerHTML = ''; ghostKey = ''; } return; }
  const N = circuit.x.length;
  const idxOf = (num) => (entries[num] ? nearestIndex({ x: entries[num].X, y: entries[num].Y }) : null);
  const A = w.ahead ? idxOf(w.ahead.n) : null;
  const B = w.behind ? idxOf(w.behind.n) : null;
  let k = null;
  if (A != null && B != null) {
    const span = (A - B + N) % N; // forward along the track from the car behind to the car ahead
    const tot = w.ahead.d + w.behind.d;
    k = Math.round(B + span * (tot > 0 ? w.behind.d / tot : 0.5)) % N;
  } else if (A != null) {
    const lapSec = parseLap(state.TimingData?.Lines?.[target]?.LastLapTime?.Value) || 90;
    k = Math.round(A - (w.ahead.d / lapSec) * N + N * 10) % N;
  }
  if (k == null) { ghostLayer.innerHTML = ''; ghostKey = ''; return; }
  const key = `${target}|${k}`;
  if (key === ghostKey) return;
  ghostKey = key;
  const [x, y] = geom.pts[k];
  const r = geom.scale * 0.016;
  const fs = geom.scale * 0.022;
  ghostLayer.innerHTML = `<g class="ghost" style="transform:translate(${x}px,${y}px)">
    <circle r="${r * 1.5}" stroke="${colorOf(target)}" stroke-width="${r * 0.4}" stroke-dasharray="${r * 0.6} ${r * 0.45}"/>
    <text x="${r * 2}" y="${-r * 1.2}" font-size="${fs}" stroke-width="${fs * 0.18}">${esc(tlaOf(target))} pit → P${w.pos}</text>
  </g>`;
}

// Why car positions or telemetry aren't showing. They need the F1 TV token, but the server only
// finds out whether F1 accepts it once it's connected during a session, so "not confirmed yet"
// between sessions isn't the same as "no sign-in".
function authNote(what, waiting, btnClass) {
  const btn = (attr, label) => `<button type="button"${btnClass ? ` class="${btnClass}"` : ''} ${attr}>${label}</button>`;
  const add = (label) => btn('data-open-settings', label);
  const live = status?.live || {};
  const tok = status?.token || {};
  // A saved session or replay only has what F1 sent while it was recorded, whatever the
  // token is now. F1 sends no positions or telemetry without a valid F1 TV token.
  if (viewing) {
    if (replay && replay.loading) return 'Loading the recording…';
    // Telemetry is drawn from what has just played, so there is none right after a jump.
    if (what === 'Telemetry' && replay && !replay.playing && state.Position?.Entries) return 'Telemetry shows while the replay plays.';
    if (viewing.imported) return `F1's archive has no ${what.toLowerCase()} here.`;
    return `This recording has no ${what.toLowerCase()} here. F1 only sends ${what === 'Telemetry' ? 'it' : 'them'} with a valid F1 TV token, so the token had most likely run out when this session was recorded. · ${btn('data-open-import', 'Import F1\'s copy')}`;
  }
  if (live.positionEnabled || status?.demo) return waiting;
  if (!tok.present) return `${what} need${what.endsWith('s') ? '' : 's'} your F1 TV sign-in · ${add('Add it')}`;
  if (tok.expires && Date.parse(tok.expires) < Date.now()) return `Your F1 TV token has expired · ${add('Paste a new one')}`;
  if (live.tokenRejected) return `F1 didn't accept your F1 TV token · ${add('Paste a fresh one')}`;
  if (live.status === 'connected') return `F1 didn't unlock ${what.toLowerCase()} with this token · ${add('Paste a fresh one')}`;
  return `${what} appear${what.endsWith('s') ? '' : 's'} when a session is live. Your F1 TV token is saved.`;
}

// ---------- race control, team radio ----------
function renderRC() {
  const msgs = list(state.RaceControlMessages?.Messages).slice(-30).reverse();
  const key = msgs.map((m) => `${m.Utc}${m.Message}`).join('|');
  if (key === rcKey) return;
  rcKey = key;
  $('rc').innerHTML = msgs.length
    ? msgs.map((m) => {
      const flag = m.Category === 'SafetyCar' ? 'SC' : (m.Flag || '').replace(/\s+/g, '-');
      const t = m.Utc ? fmtTimeSec.format(parseUtc(m.Utc)) : '';
      return `<li><span class="when">${t}</span><span class="msg">${flag ? `<span class="flag ${esc(flag)}"></span>` : ''}${esc(m.Message)}</span></li>`;
    }).join('')
    : '<li class="muted"><span></span><span>No messages yet.</span></li>';
}
let rcKey = null;

function renderRadio() {
  const caps = list(state.TeamRadio?.Captures);
  $('radioCount').textContent = caps.length ? String(caps.length) : '';
  const rf = $('radioFilter');
  rf.hidden = !favNum();
  rf.textContent = radioMine ? `★ ${fav} only` : 'All drivers';
  rf.className = radioMine ? 'seg-on on' : 'seg-on';
  const fnum = favNum();
  const shown = caps.map((c, i) => ({ ...c, i })).filter((c) => !radioMine || !fnum || c.RacingNumber === fnum).slice(-30).reverse();
  const key = shown.map((c) => c.i).join(',') + playing + radioMine;
  if (key === radioKey) return;
  radioKey = key;
  $('radio').innerHTML = shown.length
    ? shown.map((c) => {
      const url = radioUrl(c);
      const d = DL()[c.RacingNumber] || {};
      return `<li><span class="when">${c.Utc ? fmtTimeSec.format(parseUtc(c.Utc)) : ''}</span>
        <span class="msg radio-row"><button type="button" class="play${playing === url ? ' on' : ''}" data-radio="${esc(url)}" aria-label="${playing === url ? 'Stop' : 'Play'} radio from ${esc(d.Tla || c.RacingNumber)}">${playing === url ? '■' : '▶'}</button>
        <span class="bar" style="background:${colorOf(c.RacingNumber)}"></span><b>${esc(d.Tla || c.RacingNumber)}</b> <span class="muted">${esc(d.FullName || d.BroadcastName || '')}</span></span></li>`;
    }).join('')
    : `<li class="muted"><span></span><span>${caps.length ? 'No radio from your driver yet.' : 'No team radio yet.'}</span></li>`;
}
let radioKey = '';
let playing = null;

function radioUrl(c) {
  const p = state.SessionInfo?.Path || '';
  if (p.startsWith('demo')) return `api/demo-radio.wav?clip=${encodeURIComponent(c.Path)}`;
  return `api/radio?p=${encodeURIComponent(`${p}${c.Path}`)}`;
}

const audio = $('radioAudio');
audio.addEventListener('ended', () => { playing = null; radioKey = ''; dirty = true; });
audio.addEventListener('error', () => { playing = null; radioKey = ''; dirty = true; });

// ---------- insights: strategy, race trace, standings, results ----------
const isRaceSession = () => sessionType() === 'Race';
const INS_GROUPS = [['race', 'Race'], ['drivers', 'Drivers'], ['season', 'Season']];
// What each insight shows and how to read it (the ? on each card in the Beta view).
const INS_HELP = {
  strategy: `<p>Every driver's tyre stints as bars, in running order. Each bar is one set of tyres; its colour is the compound and the number is how many laps that set has done.</p>
<ul><li><b>Colours:</b> red soft, yellow medium, white hard, green intermediate, blue wet. A <b>faded</b> bar is a used set (it already had laps on it when it was fitted).</li>
<li><b>The axis</b> runs to the full race distance in races, so the empty space to the right is what's still to come. The thin line marks the current lap.</li>
<li><b>Look for</b> who still has to stop, who is on much older tyres than the cars around them, and who has split strategy onto a different compound.</li>
<li><b>In practice</b> each bar is a run. Long runs on one set usually mean race simulations, short ones are qualifying runs.</li></ul>
<p class="muted">Tap or hover a bar for the exact laps. Comes straight from F1's tyre data, so it fills in for the whole session, even before the page was opened.</p>`,
  trace: `<p>The gap from each driver to the leader at the end of every lap, one line per driver. The leader is the flat line along the top; the lower a line, the further behind.</p>
<ul><li><b>A line that suddenly drops</b> by about 20 seconds is a pit stop. When it levels out again, compare it with the cars around it to see whether the stop gained or lost places.</li>
<li><b>Lines getting closer</b> means a car is catching the one ahead; <b>lines crossing</b> is a change of position.</li>
<li><b>Shaded bands</b> are a safety car, virtual safety car or red flag. Gaps shrink there because the field bunches up, which is why a stop under a safety car is "cheap".</li>
<li>Lapped cars drop off the chart.</li></ul>
<p class="muted">Built lap by lap while the dashboard runs on the server, so it starts at the first lap it saw. Use Top 5 / Top 10 / All to cut the clutter and tap a name to highlight one driver.</p>`,
  positions: `<p>Every driver's position at the end of each lap, starting from the grid (lap 0). P1 is at the top.</p>
<ul><li><b>Lines crossing</b> are position changes: overtakes, pit stops or incidents.</li>
<li><b>A dip and climb back</b> over a few laps is usually a pit-stop cycle: a driver drops places when they stop and gets them back when the others stop.</li>
<li><b>A dot</b> marks where a driver retired.</li>
<li><b>Shaded bands</b> are a safety car, virtual safety car or red flag.</li></ul>
<p class="muted">Hover or tap a lap to see the order then, with places gained ▲ or lost ▼ since the start. Builds up while the dashboard runs on the server.</p>`,
  pits: `<p>Every pit stop in this race, newest first: the lap, which stop it was for that driver, the tyres before → after, the time standing still and the time in the pit lane.</p>
<ul><li><b>Stopped</b> is how long the car stood still in the box: 2 to 3 seconds is a good stop. A time penalty served at the stop is part of it.</li>
<li><b>Pit lane time</b> runs from pit entry to pit exit. It includes driving the pit lane at the speed limit, so 20–25 seconds is normal and it depends on the track. Compare drivers in the same race, not between races.</li>
<li><b>Purple</b> is the quickest stop so far. One that's a few seconds slower than the rest usually means a slow wheel change or being held for traffic.</li>
<li><b>"used"</b> means the new set had laps on it already (often from qualifying).</li></ul>
<p class="muted">Only races and sprints have pit stops worth tracking, so this card is hidden in practice and qualifying.</p>`,
  overtakes: `<p>How often each driver passed another car on track, how often they were passed, and when.</p>
<ul><li><b>The line</b> runs from the end of the opening lap to now, with a tick for every overtake. A cluster is usually a driver on fresh tyres coming through, or two cars swapping places.</li>
<li><b>Many overtakes, few places gained</b> (compare ▲▼) means passing the same cars again after stops, or trading places back and forth.</li>
<li><b>Not counted:</b> the opening lap, places gained while a car pits or breaks down, and anything under a safety car or red flag. Published totals often include some of those, so they can be a good deal higher.</li></ul>
<p class="muted">Worked out from the order in the timing. An overtake shows about half a minute after it happened, once it's clear neither car was on its way to the pits.</p>`,
  battles: `<p>Every car within one second of the car ahead, which in F1 means close enough to attack.</p>
<ul><li><b>Left</b> is the chaser, <b>right</b> the car ahead, each with their tyre and its age in laps. Fresher tyres on the chaser usually mean an overtake is coming.</li>
<li><b>The trend</b> (closing / holding / dropping back) is how the gap changed per lap over the last few laps.</li>
<li><b>"laps"</b> is how long they've been within a second of each other. A long fight without a pass usually means the car ahead is defending well, or the chaser can't follow closely through the corners.</li>
<li><b>Undercut watch</b> appears when a car behind could pass by pitting first: it's close behind, both are on tyres old enough to stop, and it would rejoin in clear air ("Undercut on") or into traffic ("Possible"). It's a guide, not a prediction.</li></ul>`,
  pace: `<p>How quick each driver really was on each set of tyres: the average of their clean laps, and how much slower the laps got as the tyres wore.</p>
<ul><li><b>Clean laps</b> leave out lap 1, out-laps and in-laps around stops, laps behind a safety car, and laps more than 7% off the driver's usual pace (traffic, cool-down laps).</li>
<li><b>Purple average</b> is the quickest on that compound, which is the fairest comparison: compare softs with softs.</li>
<li><b>s/lap</b> is the tyre drop-off. +0.10 means each lap was a tenth slower than the one before. Fuel burning off makes laps quicker, so real tyre wear is a little worse than shown.</li>
<li><b>In practice</b> this is the best way to read long runs: a driver who is quick on one lap but has a high s/lap may struggle in the race.</li></ul>
<p class="muted">Needs three clean laps on a set. Hidden in qualifying, where nobody does long runs.</p>`,
  speeds: `<p>Each driver's top speed this session at four points around the lap.</p>
<ul><li><b>I1 and I2</b> are the two intermediate timing points, <b>Finish</b> is the finish line, and <b>Trap</b> is the speed trap, usually at the end of the longest straight.</li>
<li><b>Purple</b> is the fastest at that point. Tap a column header to sort by it.</li>
<li><b>High trap speed but a slow lap</b> usually means a low-downforce setup: quick on the straights, slower in the corners. The reverse means more wing.</li>
<li>A tow (slipstream) from a car ahead can add several km/h, so one very high number can be a lucky tow rather than raw speed.</li></ul>`,
  h2h: `<p>Two drivers side by side. Pick them with the drop-downs; it starts with your favourite and the car next to them.</p>
<ul><li><b>The table</b> compares position, best and last lap, the average of their last five laps, current tyre and number of stops.</li>
<li><b>Sectors</b> show where on the lap one driver is quicker: a driver strong in one sector but losing in another often has a different setup.</li>
<li><b>Gap between them</b> (races and sprints) shows whether one is catching the other, lap by lap.</li></ul>
<p class="muted">Teammates are the fairest comparison: same car, so the difference is mostly the driver (and strategy). The gap chart fills in while the dashboard runs on the server.</p>`,
  standings: `<p>The championship tables: drivers, teams, and teammate head-to-heads.</p>
<ul><li><b>Live column</b> (during a race or sprint) shows the points each driver would get if the race finished in the current order, and how that would move the table.</li>
<li><b>Title fight</b> works out who can still mathematically win, given the points left this season.</li>
<li><b>Teammates</b> compares drivers in the same car: points and finishing ahead of each other.</li></ul>
<p class="muted">Official standings update a while after each race. Hidden behind the spoiler cover if you've turned that on and haven't watched yet.</p>`,
  results: `<p>Results of every round this season: race, sprint and qualifying.</p>
<ul><li><b>Pick a round</b> and a session to see the finishing order, gaps and points.</li>
<li><b>FL</b> marks the fastest lap, <b>PL</b> a pit-lane start.</li></ul>
<p class="muted">Hidden behind the spoiler cover if you've turned that on and haven't watched the latest round yet.</p>`,
};
// when: 'race' = races and sprints only; 'noQuali' = not in qualifying; 'any' = always.
const INS = [
  { id: 'strategy', label: 'Strategy', group: 'race', when: 'any', help: INS_HELP.strategy, render: () => renderStrategy() },
  { id: 'trace', label: 'Race trace', group: 'race', when: 'race', help: INS_HELP.trace, render: () => renderTrace() },
  { id: 'positions', label: 'Lap chart', group: 'race', when: 'race', help: INS_HELP.positions, render: () => renderPositions() },
  { id: 'pits', label: 'Pit stops', group: 'race', when: 'race', help: INS_HELP.pits, render: () => renderPits() },
  { id: 'overtakes', label: 'Overtakes', group: 'race', when: 'race', help: INS_HELP.overtakes, render: () => renderOvertakes() },
  { id: 'battles', label: 'Battles', group: 'drivers', when: 'race', help: INS_HELP.battles, render: () => renderBattles() },
  { id: 'pace', label: 'Stint pace', group: 'drivers', when: 'noQuali', help: INS_HELP.pace, render: () => renderPace() },
  { id: 'speeds', label: 'Speeds', group: 'drivers', when: 'any', help: INS_HELP.speeds, render: () => renderSpeeds() },
  { id: 'h2h', label: 'Head-to-head', group: 'drivers', when: 'any', help: INS_HELP.h2h, render: () => renderH2H() },
  { id: 'standings', label: 'Standings', group: 'season', when: 'any', help: INS_HELP.standings, render: () => renderStandings() },
  { id: 'results', label: 'Results', group: 'season', when: 'any', help: INS_HELP.results, render: () => renderResults() },
];
// Beta: does this insight apply to the session on screen?
function insRelevant(v) {
  if (v.when === 'race') return hasSession() && isRaceSession();
  if (v.when === 'noQuali') return !(hasSession() && qInfo());
  return true;
}
const WHEN_NOTE = { race: 'races and sprints only', noQuali: 'not in qualifying' };
// A line under the header saying which cards stepped aside for this session, and why.
let sessionNoteKey = null;
function renderSessionNote() {
  const off = beta() && !editing ? INS.filter((v) => !insRelevant(v) && !layoutHidden.has(`ins-${v.id}`)) : [];
  const key = off.map((v) => v.id).join();
  if (key === sessionNoteKey) return;
  sessionNoteKey = key;
  const el = $('sessionNote');
  el.hidden = !off.length;
  if (!off.length) return;
  const kind = qInfo() ? 'qualifying' : isRaceSession() ? 'this session' : hasSession() ? 'practice' : 'between sessions';
  el.innerHTML = `<span class="sn-i">i</span><span>Hidden in ${esc(kind)}: ${esc(off.map((v) => v.label).join(', '))}. They come back by themselves when they apply.</span>`;
}
const insView = (id) => INS.find((v) => v.id === id) || INS[INS.length - 1];
const groupLabel = (g) => INS_GROUPS.find(([k]) => k === g)?.[1] || '';
function insReset() { insKey = ''; for (const k of Object.keys(insKeys)) insKeys[k] = ''; }

// "Cards" style: one card per view, arranged like the other cards.
for (const v of INS) {
  const el = document.createElement('section');
  el.className = 'card ins-card insx-card';
  el.id = `ins-${v.id}`;
  const open = helpOpen.has(v.id);
  el.innerHTML = `<div class="card-head"><h2>${esc(v.label)}</h2><button type="button" class="help-btn${open ? ' on' : ''}" data-help="${v.id}" aria-expanded="${open}" aria-label="How ${esc(v.label)} works" title="How this works">?</button></div>
    <div class="ins-help"${open ? '' : ' hidden'}>${v.help}</div><div class="ins-tools" hidden></div><div class="ins-body"></div>`;
  document.querySelector('#grid .col').append(el);
}

function currentInsTab() {
  if (insTab) return insTab;
  return hasSession() && isLive() ? 'strategy' : 'standings';
}

function renderInsights() {
  document.body.dataset.ins = insStyleNow();
  renderSessionNote();
  if (insStyleNow() !== 'cards') {
    const tab = currentInsTab();
    renderInsNav(tab);
    insEl = { body: $('insBody'), tools: $('insTools') };
    insView(tab).render();
    return;
  }
  // One card per view: each keeps its own key so only the cards whose data changed redraw.
  for (const v of INS) {
    const card = $(`ins-${v.id}`);
    // Beta: cards that don't apply to this session step aside (they show while arranging).
    const off = beta() && !insRelevant(v);
    card.classList.toggle('session-off', off);
    if (editing || off || card.classList.contains('user-hidden') || card.classList.contains('folded')) continue;
    insEl = { body: card.querySelector('.ins-body'), tools: card.querySelector('.ins-tools') };
    insKey = insKeys[v.id] || '';
    try { v.render(); } finally { insKeys[v.id] = insKey; }
  }
  insKey = '';
}

function setBody(key, tools, html) {
  if (key === insKey) return;
  insKey = key;
  // The tools are only redrawn when they change, and never under an open drop-down.
  const t = insEl.tools, view = key.split('|')[0], at = document.activeElement;
  const picking = t.dataset.view === view && at?.tagName === 'SELECT' && t.contains(at);
  if (!picking && (t.dataset.view !== view || t.drawn !== tools)) { t.innerHTML = t.drawn = tools; t.dataset.view = view; }
  t.hidden = !tools;
  insEl.body.innerHTML = html;
}

// Navigation for the single insights card, drawn for the chosen style.
let insNavKey = '';
function renderInsNav(tab) {
  const v = insView(tab);
  const key = `${insStyleNow()}|${tab}`;
  if (key === insNavKey) return;
  insNavKey = key;
  const item = (x, cls = '') => `<button type="button" role="tab" class="${cls}" data-tab="${x.id}" aria-selected="${x.id === tab}">${esc(x.label)}</button>`;
  $('insTabs').innerHTML = INS.map((x) => item(x)).join('');
  $('insSeg').innerHTML = INS_GROUPS.map(([g, label]) =>
    `<button type="button" role="tab" data-ins-group="${g}" aria-selected="${g === v.group}">${esc(label)}</button>`).join('');
  $('insSub').innerHTML = INS.filter((x) => x.group === v.group).map((x) => item(x, 'chip-btn' + (x.id === tab ? ' on' : ''))).join('');
  $('insMenuBtn').innerHTML = `<span class="imb-group">${esc(groupLabel(v.group))}</span><span class="imb-label">${esc(v.label)}</span><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m6 9 6 6 6-6"/></svg>`;
  $('insTitle').textContent = v.label;
  const grouped = (cls) => INS_GROUPS.map(([g, label]) => `<div class="${cls}-group"><div class="${cls}-head">${esc(label)}</div>${
    INS.filter((x) => x.group === g).map((x) => `<button type="button" role="${cls === 'ip' ? 'menuitemradio' : 'tab'}" data-tab="${x.id}" aria-${cls === 'ip' ? 'checked' : 'selected'}="${x.id === tab}">${esc(x.label)}</button>`).join('')}</div>`).join('');
  $('insRail').innerHTML = grouped('ir');
  $('insPop').innerHTML = grouped('ip');
}
function setInsMenu(open) {
  $('insPop').hidden = !open;
  $('insMenuBtn').setAttribute('aria-expanded', String(open));
}
function pickInsTab(id) {
  insTab = id; store.set('insTab', insTab);
  const g = insView(id).group;
  insGroupLast = { ...insGroupLast, [g]: id }; store.set('insGroupLast', insGroupLast);
  setInsMenu(false); insReset(); hideTip(); dirty = true;
}

function renderStrategy() {
  const order = runningOrder();
  const app = state.TimingAppData?.Lines || {};
  const fnum = favNum();
  const rows = order.map(([num, l]) => ({
    num, pos: isPracticeView() ? order.findIndex(([n]) => n === num) + 1 : l.Position, tla: tlaOf(num), color: colorOf(num), fav: num === fnum,
    out: Boolean(l.Retired || l.Stopped), ranges: withStops(num, stintRanges(app[num]?.Stints)),
  })).filter((r) => r.ranges.length);
  const lc = state.LapCount || {};
  const key = `st|${JSON.stringify(rows)}|${lc.CurrentLap}|${lc.TotalLaps}`;
  if (!rows.length) return setBody(key, '', `<div class="empty">Tyre stints appear once a session is running.</div>`);
  setBody(key, '', `${strategyChart(rows, { totalLaps: Number(lc.TotalLaps) || 0, currentLap: Number(lc.CurrentLap) || 0 })}<p class="hint chart-note">${kindTag('measured')} The tyres and laps F1 sent.</p>`);
}

function traceBands(h) {
  const bands = [];
  let open = null;
  const kindOf = (st) => ({ '4': ['sc', 'SC'], '5': ['red', 'RED'], '6': ['vsc', 'VSC'], '7': ['vsc', 'VSC'] }[st] || null);
  for (const e of h) {
    if (e.k !== 'ts') continue;
    const k = kindOf(e.status);
    const lap = Math.max(1, e.lap + 1);
    if (open && (!k || k[0] !== open.kind)) { open.to = lap; bands.push(open); open = null; }
    if (k && !open) open = { kind: k[0], label: k[1], from: lap, to: lap };
  }
  if (open) { open.to = Math.max(open.from, Number(state.LapCount?.CurrentLap) || open.from); bands.push(open); }
  return bands;
}

// In a profile a card can have a set height: the chart then fills what the rest of the card leaves.
function sizedHeight(usual, other) {
  const card = insEl.body.closest('.card');
  return card.dataset.size ? Math.max(150, insEl.body.clientHeight - other) : usual;
}

// Lap-based charts on screen, for hover: id -> { scale, tip(lap) -> html }
const chartReg = {};

function renderTrace() {
  const tools = `<div class="chips">${[[5, 'Top 5'], [10, 'Top 10'], [0, 'All']].map(([v, l]) =>
    `<button type="button" class="chip-btn${traceFilter === v ? ' on' : ''}" data-trace-filter="${v}">${l}</button>`).join('')}</div>`;
  if (!isRaceSession()) {
    return setBody('tr|none', '', `<div class="empty">The race trace is drawn during races and sprints.</div>`);
  }
  const h = shownHist();
  const laps = h.filter((e) => e.k === 'lap');
  const order = runningOrder();
  const fnum = favNum();
  const dashed = dashedSet();
  const pick = traceFilter ? order.slice(0, traceFilter) : order;
  const nums = new Set(pick.map(([n]) => n));
  if (fnum && order.some(([n]) => n === fnum)) nums.add(fnum);
  const width = insEl.body.clientWidth - 8;
  const height = sizedHeight(width < 520 ? 230 : 300, 110);
  const byNum = {};
  for (const e of laps) (byNum[e.n] ||= []).push([e.lap, e.gap]);
  const maxLap = Math.max(Number(state.LapCount?.TotalLaps) || 0, ...laps.map((e) => e.lap), 2);
  const series = order.filter(([n]) => nums.has(n)).map(([n]) => ({
    num: n, tla: tlaOf(n), color: colorOf(n), dashed: dashed.has(n),
    emphasis: traceFocus ? (n === traceFocus ? 1 : -1) : n === fnum ? 1 : 0,
    points: (byNum[n] || []).sort((a, b) => a[0] - b[0]),
  }));
  const key = `tr|${laps.length}|${traceFilter}|${traceFocus}|${fnum}|${width}|${h.length}`;
  if (key === insKey) return;
  if (!laps.length) {
    return setBody(key, tools, `<div class="empty">The race trace builds up lap by lap while the page is open on the server. It starts from the first completed lap it sees.</div>`);
  }
  const { svg, scale } = raceTrace(series, { width, height, maxLap, bands: traceBands(h), endLabels: series.length <= 12 });
  chartReg.trace = {
    scale,
    tip: (lap) => {
      const rows = series.map((x) => ({ s: x, g: x.points.find((pt) => pt[0] === lap)?.[1] })).filter((r) => r.g != null).sort((a, b) => a.g - b.g);
      return `<b>Lap ${lap}</b>${rows.length ? rows.slice(0, 12).map((r) => `<div class="tip-row"><span class="tip-sw${r.s.dashed ? ' dashed' : ''}" style="border-color:${esc(r.s.color)}"></span>${esc(r.s.tla)}<span>${r.g === 0 ? 'Leader' : `+${r.g.toFixed(1)}s`}</span></div>`).join('') : '<div class="muted">No data</div>'}`;
    },
  };
  const legend = `<div class="legend">${series.map((s) => `<button type="button" class="lg lg-btn${traceFocus === s.num ? ' on' : ''}" data-trace-focus="${esc(s.num)}"><span class="lg-line${s.dashed ? ' dashed' : ''}" style="border-color:${esc(s.color)}"></span>${esc(s.tla)}</button>`).join('')}</div>`;
  setBody(key, tools, `${legend}<div class="trace-wrap">${svg}</div><p class="hint chart-note">${kindTag('measured')} Gap to the leader at the end of each lap. Lapped cars drop off the chart. Shaded: safety car, VSC or red flag.</p>`);
}

// Lap chart: positions lap by lap, from the grid (lap 0) on.
function renderPositions() {
  const tools = `<div class="chips">${[[5, 'Top 5'], [10, 'Top 10'], [0, 'All']].map(([v, l]) =>
    `<button type="button" class="chip-btn${traceFilter === v ? ' on' : ''}" data-trace-filter="${v}">${l}</button>`).join('')}</div>`;
  if (!isRaceSession()) return setBody('pc|none', '', '<div class="empty">The lap chart is drawn during races and sprints.</div>');
  const h = shownHist();
  const laps = h.filter((e) => e.k === 'lap' && e.pos);
  const order = runningOrder();
  const fnum = favNum();
  const dashed = dashedSet();
  const nums = new Set((traceFilter ? order.slice(0, traceFilter) : order).map(([n]) => n));
  if (fnum && order.some(([n]) => n === fnum)) nums.add(fnum);
  const width = insEl.body.clientWidth - 8;
  const height = sizedHeight(width < 520 ? 300 : 380, 120);
  const byNum = {};
  for (const e of laps) (byNum[e.n] ||= []).push([e.lap, e.pos]);
  const grids = Object.fromEntries(order.map(([n]) => [n, gridOf(n)]));
  const maxLap = Math.max(Number(state.LapCount?.TotalLaps) || 0, ...laps.map((e) => e.lap), 2);
  const series = order.filter(([n]) => nums.has(n)).map(([n, l]) => ({
    num: n, tla: tlaOf(n), color: colorOf(n), dashed: dashed.has(n), out: Boolean(l.Retired || l.Stopped),
    emphasis: traceFocus ? (n === traceFocus ? 1 : -1) : n === fnum ? 1 : 0,
    points: [...(grids[n] ? [[0, grids[n]]] : []), ...(byNum[n] || []).sort((a, b) => a[0] - b[0])],
  }));
  const key = `pc|${laps.length}|${traceFilter}|${traceFocus}|${fnum}|${width}|${h.length}|${Object.values(grids).join()}`;
  if (key === insKey) return;
  if (!laps.length && !Object.values(grids).some(Boolean)) {
    return setBody(key, tools, '<div class="empty">The lap chart builds up lap by lap while the page is open on the server.</div>');
  }
  const { svg, scale } = positionChart(series, { width, height, maxLap, rows: Math.max(order.length, 2), bands: traceBands(h) });
  chartReg.positions = {
    scale,
    tip: (lap) => {
      const rows = series.map((x) => ({ s: x, p: x.points.find((pt) => pt[0] === lap)?.[1] })).filter((r) => r.p).sort((a, b) => a.p - b.p);
      return `<b>${lap ? `Lap ${lap}` : 'Grid'}</b>${rows.length ? rows.map((r) => {
        const g = grids[r.s.num], d = g && lap ? g - r.p : 0;
        return `<div class="tip-row"><span class="tip-sw${r.s.dashed ? ' dashed' : ''}" style="border-color:${esc(r.s.color)}"></span>P${r.p} ${esc(r.s.tla)}<span>${d > 0 ? `<span class="gain-up">▲${d}</span>` : d < 0 ? `<span class="gain-down">▼${-d}</span>` : ''}</span></div>`;
      }).join('') : '<div class="muted">No data</div>'}`;
    },
  };
  const legend = `<div class="legend">${series.map((s) => `<button type="button" class="lg lg-btn${traceFocus === s.num ? ' on' : ''}" data-trace-focus="${esc(s.num)}"><span class="lg-line${s.dashed ? ' dashed' : ''}" style="border-color:${esc(s.color)}"></span>${esc(s.tla)}</button>`).join('')}</div>`;
  setBody(key, tools, `${legend}<div class="trace-wrap">${svg}</div><p class="hint chart-note">${kindTag('measured')} Position at the end of each lap, starting from the grid. A dot marks where a driver retired. Shaded: safety car, VSC or red flag. Tap a driver to highlight.</p>`);
}

function chartHover(ev) {
  const svg = ev.target.closest('svg[data-chart]');
  const reg = svg && chartReg[svg.dataset.chart];
  if (!reg) return hideTip();
  const rect = svg.getBoundingClientRect();
  const { padL, padR, W, lapMax, lapMin = 1, x } = reg.scale;
  const px = ((ev.clientX - rect.left) / rect.width) * W;
  const lap = Math.round(lapMin + ((px - padL) / (W - padL - padR)) * (lapMax - lapMin));
  if (lap < lapMin || lap > lapMax) return hideTip();
  hideCross();
  const cross = svg.querySelector('.rt-cross');
  cross.setAttribute('x1', x(lap)); cross.setAttribute('x2', x(lap)); cross.setAttribute('visibility', 'visible');
  showTip(ev, reg.tip(lap));
}

// Points for the running order, if this session counts.
function projection() {
  if (!standings || !isRaceSession() || viewing) return null;
  if (!['Started', 'Aborted', 'Finished', 'Finalised', 'Ends'].includes(sessionStatus())) return null;
  const sprint = /sprint/i.test(sessionName() || '');
  const wk = schedule?.next;
  const round = wk?.round || 0;
  if (!isLive()) {
    // After the flag: only while that session on the calendar ended in the last few hours,
    // so stale data from an old weekend never shows up as points.
    const s = wk?.sessions?.find((x) => x.key === (sprint ? 'Sprint' : 'Race'));
    const end = s ? new Date(s.start).getTime() + s.minutes * 60000 : 0;
    if (standings.demo || !end || Date.now() < end - 3600000 || Date.now() > end + 6 * 3600000) return null;
  }
  if (!standings.demo) {
    if (!round || standings.round > round) return null;
    if (standings.round === round) {
      // Sprint weekends: the sprint may already be in the standings, the race not yet.
      const race = wk.sessions?.find((x) => x.key === 'Race');
      const hasSprint = wk.sessions?.some((x) => x.key === 'Sprint');
      const raceEnd = race ? new Date(race.start).getTime() + race.minutes * 60000 : 0;
      if (sprint || !hasSprint || (!isLive() && Date.now() > raceEnd + 3 * 3600000)) return null;
    }
  }
  const pts = sprint ? SPRINT_PTS : RACE_PTS;
  const byTla = {};
  runningOrder().forEach(([num, l]) => {
    const p = Number(l.Position);
    byTla[tlaOf(num)] = l.Retired || l.Stopped || !p ? 0 : pts[p - 1] || 0;
  });
  return { byTla, label: `${sprint ? 'Sprint' : 'Race'} ${isLive() ? 'as it runs' : '(provisional)'}` };
}

// Sessions that can still change the championship after the points on screen, or the name of
// a session that has been run but isn't in the standings yet.
function titleRemaining(proj) {
  if (!standings || standings.demo || !season || season.season !== standings.season) return null;
  const wk = schedule?.next;
  const now = Date.now();
  const ended = (key) => { const x = wk?.sessions?.find((y) => y.key === key); return x ? now > Date.parse(x.start) + x.minutes * 60000 : false; };
  const liveRound = proj ? wk?.round : null;
  const liveSprint = Boolean(proj) && /sprint/i.test(sessionName() || '');
  const list = [];
  let pending = null;
  for (const r of season.races) {
    if (r.round < standings.round) continue;
    const race = { round: r.round, name: r.name, kind: 'race' };
    if (r.round === standings.round) {
      // In the standings already, unless it's a sprint weekend with the race still to come.
      if (r.hasSprint && wk?.round === r.round && !ended('Race') && liveRound !== r.round) list.push(race);
      continue;
    }
    if (r.round === liveRound) { if (liveSprint) list.push(race); continue; } // the live session counts through the Live column
    if (r.done) { pending = r.name; continue; }
    if (r.hasSprint) {
      if (wk?.round === r.round && ended('Sprint')) pending = `${r.name} sprint`;
      else list.push({ ...race, kind: 'sprint' });
    }
    list.push(race);
  }
  return { list, pending };
}
const ordinal = (p) => (p >= 11 ? 'outside the points' : p === 1 ? '1st' : p === 2 ? '2nd' : p === 3 ? '3rd' : `${p}th`);
// The box above the standings. rows: [{ label, pts }] in order, with live points added.
function titleBox(rows, who, proj) {
  const rem = titleRemaining(proj);
  if (!rem || rows.length < 2) return '';
  const what = who === 'driver' ? "drivers' title" : "constructors' title";
  if (rem.pending) return `<div class="title-box"><div class="tb-head">Title fight</div><p class="hint">Waiting for the results of the ${esc(rem.pending)} to reach the standings before the maths can be shown.</p></div>`;
  const t = titleFight(rows, rem.list, who);
  if (!t) return '';
  const pts = (n) => `${+n.toFixed(1)} point${n === 1 ? '' : 's'}`;
  const L = `<b>${esc(t.leader.label)}</b>`;
  const lines = [];
  if (t.decided) {
    lines.push(`<p class="tb-main">🏆 ${proj ? 'As it stands, ' : ''}${L} ${proj ? 'wins' : 'has won'} the ${standings.season} ${what}${t.left ? `: ${pts(t.lead)} clear with ${pts(t.left)} left to win` : ''}.</p>`);
    return `<div class="title-box won"><div class="tb-head">Title fight</div>${lines.join('')}</div>`;
  }
  if (t.level) {
    const all = [t.leader, ...t.vs.map((v) => v.rival)].map((r) => `<b>${esc(r.label)}</b>`);
    lines.push(`<p class="tb-main">${proj ? 'As it stands: ' : ''}${all.slice(0, -1).join(', ')} and ${all[all.length - 1]} are level on ${pts(t.leader.pts)}, with nothing left to win. Whoever has more wins takes the ${standings.season} ${what}; level there too, second places decide, and so on.</p>`);
    return `<div class="title-box"><div class="tb-head">Title fight</div>${lines.join('')}</div>`;
  }
  const races = rem.list.filter((x) => x.kind === 'race').length, sprints = rem.list.length - races;
  const closest = t.vs[0];
  lines.push(`<p class="tb-main">${proj ? 'As it stands: ' : ''}${L} leads <b>${esc(closest.rival.label)}</b> by ${pts(closest.lead)}, with ${pts(t.left)} left to win (${races} race${races === 1 ? '' : 's'}${sprints ? `, ${sprints} sprint${sprints === 1 ? '' : 's'}` : ''}).</p>`);
  if (t.vs.length > 1) lines.push(`<p class="hint">Still in it: ${t.vs.map((v) => `${esc(v.rival.label)} (−${+v.lead.toFixed(1)})`).join(', ')}.</p>`);
  const where = `the ${esc(t.next.name)}${t.weekend.length > 1 ? ' weekend (sprint and race)' : ''}`;
  if (!t.canClinch) {
    lines.push(`<p>It can't be settled at ${where}: ${L} would need to outscore ${esc(closest.rival.label)} by ${closest.need}, and only ${t.weekendMax} are on offer.</p>`);
  } else {
    lines.push(`<p>${L} is champion at ${where} ${t.vs.slice(0, 3).map((v) => (v.need > 0
      ? `by outscoring <b>${esc(v.rival.label)}</b> by ${pts(v.need)} or more`
      : `unless <b>${esc(v.rival.label)}</b> outscores ${who === 'driver' ? 'them' : 'it'} by ${pts(1 - v.need)} or more`)).join(', and ')}.</p>`);
    if (t.table) {
      const shown = t.vs.slice(0, 3);
      lines.push(`<div class="table-wrap"><table class="tbl tb-tbl"><thead><tr><th>If ${esc(t.leader.label)} finishes</th>${shown.map((v) => `<th>${esc(v.rival.label)} must finish</th>`).join('')}</tr></thead>
        <tbody>${t.table.map((r) => `<tr><td class="b">${ordinal(r.pos)}</td>${r.cells.slice(0, 3).map((c) => `<td>${c === 0 ? '<span class="muted">anywhere</span>' : c >= 11 ? 'outside the points' : `${ordinal(c)} or lower`}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    }
  }
  lines.push('<p class="hint">Level on points is decided on wins, which this leaves out: the leader has to end up clear.</p>');
  return `<div class="title-box"><div class="tb-head">Title fight</div>${lines.join('')}</div>`;
}

// ---------- teammates over the season ----------
let mates = null, matesErr = null, matesAt = 0;
async function loadMates() {
  if ((mates || matesErr) && Date.now() - matesAt < (mates?.missing || matesErr ? 3 : 10) * 60000) return;
  if (!standings?.season || matesAt === -1) return;
  matesAt = -1; // loading
  try { mates = await getJson(`api/teammates?year=${standings.season}`); matesErr = null; }
  catch (e) { matesErr = e.message; }
  matesAt = Date.now();
  insReset();
  dirty = true;
}
function renderMates(tools, colorFor) {
  if (standings.demo) return setBody('tm|demo', tools, '<div class="empty">Teammate comparisons need real results; this is demo data.</div>');
  loadMates();
  if (!mates) return setBody(`tm|${matesErr}`, tools, `<div class="empty">${matesErr ? `Couldn't load the results (${esc(matesErr)}).` : 'Adding up every round of the season… the first time takes a little while.'}</div>`);
  // Teams in championship order; within a pair, the driver ahead in qualifying on the left.
  const rank = Object.fromEntries(standings.teams.map((t, i) => [t.name, i]));
  const pairs = mates.pairs.map((p) => (p.quali.b > p.quali.a
    ? { ...p, a: p.b, b: p.a, quali: { a: p.quali.b, b: p.quali.a }, race: { a: p.race.b, b: p.race.a }, dnf: { a: p.dnf.b, b: p.dnf.a }, gap: p.gap == null ? null : -p.gap }
    : p)).sort((x, y) => (rank[x.team] ?? 99) - (rank[y.team] ?? 99) || y.rounds - x.rounds);
  const key = `tm|${JSON.stringify(pairs)}|${fav}`;
  const score = (s) => {
    const n = s.a + s.b;
    return `<span class="tm-score"><b class="${s.a > s.b ? 'lead' : ''}">${s.a}</b><span class="tm-bar"><i style="width:${n ? (s.a / n) * 100 : 50}%"></i></span><b class="${s.b > s.a ? 'lead' : ''}">${s.b}</b></span>`;
  };
  const html = `<div class="table-wrap"><table class="tbl tm-tbl">
    <thead><tr><th>Team</th><th class="num-c">Driver</th><th class="tm-c">Qualifying</th><th class="tm-c">Race</th><th>Driver</th><th class="num-c hide-sm">Quali gap</th><th class="num-c hide-sm">Rounds</th></tr></thead>
    <tbody>${pairs.map((p) => `<tr class="${fav && (p.a.code === fav || p.b.code === fav) ? 'fav' : ''}">
      <td><span class="drv"><span class="bar" style="background:${esc(colorFor(p.a.code, p.team))}"></span><span class="team">${esc(p.team)}</span></span></td>
      <td class="num-c b" title="${esc(p.a.name)}">${esc(p.a.code)}</td>
      <td class="tm-c">${score(p.quali)}</td>
      <td class="tm-c">${score(p.race)}</td>
      <td class="b" title="${esc(p.b.name)}">${esc(p.b.code)}</td>
      <td class="num-c hide-sm muted">${p.gap == null ? '' : `${esc(p.gap >= 0 ? p.a.code : p.b.code)} ${Math.abs(p.gap).toFixed(3)} s`}</td>
      <td class="num-c hide-sm muted">${p.rounds}</td>
    </tr>`).join('')}</tbody></table></div>
    <p class="hint chart-note">${sourceTag('historical')} ${kindTag('derived')} After ${mates.rounds} rounds of ${mates.season}${mates.missing ? ` (${mates.missing} couldn't be fetched just now and ${mates.missing === 1 ? 'is' : 'are'} left out)` : ''}. Qualifying: who qualified ahead. Race: who finished ahead, counting only races both were classified in. Quali gap: the typical (median) gap, measured in the last part both drivers took part in, and who it favours.</p>`;
  setBody(key, tools, html);
}

// Asked for on every redraw, so: one request at a time, and a minute's pause after a failure.
let standingsLoading = false;
async function loadStandings() {
  if (standingsLoading || Date.now() - standingsAt < (standingsErr ? 60000 : 10 * 60000)) return;
  standingsLoading = true;
  try {
    const res = await ask('api/standings');
    const j = await res.json();
    if (!res.ok) throw new Error(j.error);
    standings = j; standingsErr = null;
  } catch (e) { standingsErr = e.message; }
  standingsAt = Date.now();
  standingsLoading = false;
  insReset();
  dirty = true;
}

function renderStandings() {
  const cover = spoilerCover(true);
  if (cover) return setBody(cover.key, '', cover.html);
  loadStandings();
  const tools = `<div class="chips">${[['drivers', 'Drivers'], ['teams', 'Teams'], ['mates', 'Teammates']].map(([v, l]) =>
    `<button type="button" class="chip-btn${standTab === v ? ' on' : ''}" data-stand="${v}">${l}</button>`).join('')}</div>`;
  if (!standings) {
    return setBody(`sd|${standingsErr}`, tools, `<div class="empty">${standingsErr ? `Couldn't load the standings (${esc(standingsErr)}).` : 'Loading standings…'}</div>`);
  }
  const proj = projection();
  const teamColor = {};
  for (const [n, d] of Object.entries(DL())) if (d?.TeamName) teamColor[d.TeamName] = colorOf(n);
  const colorFor = (code, team) => { const n = numOfTla(code); return n ? colorOf(n) : teamColor[team] || 'var(--line)'; };
  if (standTab === 'mates') {
    const c2 = spoilerCover(false); // qualifying results are in it too
    return c2 ? setBody(c2.key, tools, c2.html) : renderMates(tools, colorFor);
  }
  ensureSeason();
  let rows;
  if (standTab === 'drivers') {
    rows = standings.drivers.map((d) => ({ ...d, add: proj ? proj.byTla[d.code] || 0 : 0, color: colorFor(d.code, d.team), label: d.code || d.name, sub: d.team }));
  } else {
    const add = {};
    if (proj) for (const d of standings.drivers) add[d.team] = (add[d.team] || 0) + (proj.byTla[d.code] || 0);
    const tc = {};
    for (const d of standings.drivers) tc[d.team] ||= colorFor(d.code, d.team);
    rows = standings.teams.map((t) => ({ ...t, add: add[t.name] || 0, color: tc[t.name] || teamColor[t.name] || 'var(--line)', label: t.name, sub: '' }));
  }
  if (proj) {
    rows = rows.map((r) => ({ ...r, total: r.points + r.add }))
      .sort((a, b) => b.total - a.total || a.pos - b.pos)
      .map((r, i) => ({ ...r, newPos: i + 1 }));
  }
  const box = titleBox(rows.map((r) => ({ label: r.label, pts: proj ? r.total : r.points })), standTab === 'drivers' ? 'driver' : 'team', proj);
  const key = `sd|${standTab}|${JSON.stringify(rows)}|${fav}|${proj?.label}|${box}`;
  const leader = rows[0] ? (proj ? rows[0].total : rows[0].points) : 0;
  const html = `${box}<div class="table-wrap"><table class="tbl">
    <thead><tr><th class="num-c">P</th><th>${standTab === 'drivers' ? 'Driver' : 'Team'}</th>${proj ? `<th class="num-c" title="${esc(proj.label)}">Live</th>` : ''}<th class="num-c">Pts</th><th class="num-c hide-sm">Gap</th><th class="num-c hide-sm">Wins</th></tr></thead>
    <tbody>${rows.map((r) => {
      const pos = proj ? r.newPos : r.pos;
      const moved = proj ? r.pos - r.newPos : 0;
      const pts = proj ? r.total : r.points;
      const isFav = standTab === 'drivers' && fav && r.code === fav;
      return `<tr class="${isFav ? 'fav' : ''}">
        <td class="num-c b">${pos}${moved ? `<span class="mv ${moved > 0 ? 'up' : 'down'}">${moved > 0 ? '▲' : '▼'}${Math.abs(moved)}</span>` : ''}</td>
        <td><span class="drv"><span class="bar" style="background:${esc(r.color)}"></span><span class="tla">${esc(r.label)}</span>${r.sub ? `<span class="team">${esc(r.sub)}</span>` : ''}</span></td>
        ${proj ? `<td class="num-c">${r.add ? `+${r.add}` : ''}</td>` : ''}
        <td class="num-c b">${+pts.toFixed(1)}</td>
        <td class="num-c hide-sm muted">${pts === leader ? '' : `−${+(leader - pts).toFixed(1)}`}</td>
        <td class="num-c hide-sm muted">${r.wins || ''}</td>
      </tr>`;
    }).join('')}</tbody></table></div>
    <p class="hint chart-note">${sourceTag(standings.demo ? 'demo' : 'historical')} After round ${standings.round} of ${standings.season}.${proj ? ` ${kindTag('derived')} Live column: points for the current running order (${esc(proj.label)}), as if it ended now; positions move to match.` : ''}</p>`;
  setBody(key, tools, html);
}

async function loadSeason(year) {
  try {
    const res = await ask(`api/season?year=${year}`);
    const j = await res.json();
    if (!res.ok) throw new Error(j.error);
    return j;
  } catch (e) { seasonErr = e.message; return null; }
}

// Read again every half hour: a page left open over a weekend should list the new race.
let seasonLoading = false, seasonAt = 0;
async function ensureSeason() {
  if (seasonLoading || Date.now() - seasonAt < (season ? 30 * 60000 : 60000)) return;
  seasonLoading = true;
  const y = new Date().getFullYear();
  let s = await loadSeason(y);
  if (s && !s.races.some((r) => r.done)) s = (await loadSeason(y - 1)) || s;
  if (s) { season = s; seasonErr = null; } // a failed re-read keeps what's there
  seasonLoading = false;
  seasonAt = Date.now();
  if (season && (!resSel || !season.races.some((r) => r.round === resSel.round && season.season === resSel.year))) {
    const last = [...season.races].reverse().find((r) => r.done);
    if (last) resSel = { year: season.season, round: last.round, kind: resSel?.kind || 'race' };
  }
  insReset();
  dirty = true;
}

async function loadResults(sel) {
  const k = `${sel.year}/${sel.round}/${sel.kind}`;
  // Errors are tried again after a minute and results not published yet after five; published
  // ones are read again after half an hour (penalties can still change them).
  const had = resCache.get(k);
  if (had && (had.loading || Date.now() - had.at < (had.error ? 60000 : had.rows?.length ? 30 * 60000 : 5 * 60000))) return;
  if (had?.rows?.length) had.at = Date.now(); // keep showing these meanwhile
  else resCache.set(k, { loading: true });
  try {
    const res = await ask(`api/results?year=${sel.year}&round=${sel.round}&kind=${sel.kind}`);
    const j = await res.json();
    if (!res.ok) throw new Error(j.error);
    resCache.set(k, { ...j, at: Date.now() });
  } catch (e) { if (!had?.rows?.length) resCache.set(k, { error: e.message, at: Date.now() }); }
  insReset();
  dirty = true;
}

function renderResults() {
  const cover = spoilerCover(false);
  if (cover) return setBody(cover.key, '', cover.html);
  ensureSeason();
  if (!season) {
    return setBody(`rs|${seasonErr}|${seasonLoading}`, '', `<div class="empty">${seasonErr && !seasonLoading ? `Couldn't load results (${esc(seasonErr)}).` : 'Loading results…'}</div>`);
  }
  const done = season.races.filter((r) => r.done);
  if (!resSel || !done.length) return setBody('rs|none', '', '<div class="empty">No results yet this season.</div>');
  const race = season.races.find((r) => r.round === resSel.round) || done[done.length - 1];
  const kinds = [['race', 'Race'], ...(race.hasSprint ? [['sprint', 'Sprint']] : []), ['qualifying', 'Qualifying']];
  if (!kinds.some(([k]) => k === resSel.kind)) resSel.kind = 'race';
  loadResults(resSel);
  const data = resCache.get(`${resSel.year}/${resSel.round}/${resSel.kind}`);
  const tools = `<select id="resRound" class="sel" aria-label="Race">${done.slice().reverse().map((r) =>
    `<option value="${r.round}"${r.round === race.round ? ' selected' : ''}>R${r.round} · ${esc(r.name.replace(' Grand Prix', ' GP'))}</option>`).join('')}</select>
    <div class="chips">${kinds.map(([k, l]) => `<button type="button" class="chip-btn${resSel.kind === k ? ' on' : ''}" data-res-kind="${k}">${l}</button>`).join('')}</div>`;
  const key = `rs|${resSel.year}|${resSel.round}|${resSel.kind}|${data?.rows?.length}|${data?.error}|${fav}|${Object.keys(DL()).length}`;
  if (!data || data.loading) return setBody(key, tools, '<div class="empty">Loading…</div>');
  if (data.error) return setBody(key, tools, `<div class="empty">Couldn't load these results (${esc(data.error)}).</div>`);
  if (!data.rows.length) return setBody(key, tools, '<div class="empty">No results published for this yet.</div>');
  const teamColor = {};
  for (const [n, d] of Object.entries(DL())) if (d?.TeamName) teamColor[d.TeamName] = colorOf(n);
  const colorFor = (r) => { const n = numOfTla(r.code); return n ? colorOf(n) : teamColor[r.team] || 'var(--line)'; };
  const q = resSel.kind === 'qualifying';
  const html = `<div class="table-wrap"><table class="tbl">
    <thead><tr><th class="num-c">P</th><th>Driver</th>${q
      ? '<th class="num-c">Q1</th><th class="num-c">Q2</th><th class="num-c">Q3</th>'
      : '<th class="num-c hide-sm">Grid</th><th class="num-c">Time / status</th><th class="num-c">Pts</th>'}</tr></thead>
    <tbody>${data.rows.map((r) => {
      const finished = /^\d+$/.test(r.posText);
      const timeCell = r.time || (/^\+\d+ Laps?$/i.test(r.status) || r.status === 'Lapped' ? r.status : r.status || '');
      return `<tr class="${fav && r.code === fav ? 'fav' : ''}${finished ? '' : ' out'}">
        <td class="num-c b">${esc(finished ? r.posText : r.posText === 'R' ? 'DNF' : r.posText === 'D' ? 'DSQ' : r.posText)}</td>
        <td><span class="drv"><span class="bar" style="background:${esc(colorFor(r))}"></span><span class="tla">${esc(r.code || r.name)}</span><span class="team">${esc(r.team)}</span>${r.fastest ? `<span class="fl" title="Fastest lap ${esc(r.fastestTime)}">FL</span>` : ''}</span></td>
        ${q
          ? `<td class="num-c">${esc(r.q1)}</td><td class="num-c">${esc(r.q2)}</td><td class="num-c b">${esc(r.q3)}</td>`
          : `<td class="num-c hide-sm muted">${r.grid === 0 ? 'PL' : esc(r.grid ?? '')}</td><td class="num-c">${esc(timeCell)}</td><td class="num-c b">${r.points ? +r.points : ''}</td>`}
      </tr>`;
    }).join('')}</tbody></table></div>
    <p class="hint chart-note">${sourceTag('historical')} ${esc(data.name || '')} ${data.date ? `· ${fmtDay.format(new Date(data.date))}` : ''}${q ? '' : ' · FL = fastest lap · PL = pit lane start'}</p>`;
  setBody(key, tools, html);
}

// ---------- pit stops ----------
const tyreChip = (c) => (c ? `<span class="tyre"><span class="t ${esc(c)}"><span>${COMPOUND_LETTER[c] || '?'}</span></span></span>` : '');

// F1's own list of stops: standing-still and pit lane time per stop, oldest first.
// F1 leaves the lap empty more often than not (20 of 28 stops in a real race): then it's the stop in
// the history at that time that took as long in the pit lane.
let pitLog = { key: '', by: {} };
function pitEntries(num) {
  const key = `${sessionKey(state)}|${hist.length}|${hist[hist.length - 1]?.t}`;
  if (pitLog.key !== key) {
    pitLog = { key, by: {} };
    for (const e of hist) if (e.k === 'pit' && e.s === sessionKey(state)) (pitLog.by[e.n] ||= []).push(e);
  }
  const cut = shownNow();
  return (pitLog.by[num] || []).filter((e) => e.t <= cut);
}
function stopsOf(num) {
  return list(state.PitStopSeries?.PitTimes?.[num]).map((x) => {
    const s = {
      n: num, t: x.Timestamp ? parseUtc(x.Timestamp).getTime() : 0, lap: Number(x.PitStop?.Lap) || 0,
      box: Number(x.PitStop?.PitStopTime) || 0, dur: Number(x.PitStop?.PitLaneTime) || 0,
    };
    if (!s.lap) s.lap = pitEntries(num).find((e) => Math.abs(e.t - s.t) < 120000 && Math.abs(e.dur - s.dur) < 0.15)?.lap || 0;
    return s;
  }).filter((s) => s.lap && (s.box || s.dur));
}
// Under a red flag the cars wait in the pit lane, so a "stop" can last many minutes.
const stopText = (v) => (!v ? '' : v < 60 ? `${v.toFixed(1)} s` : `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, '0')} min`);
const stopCell = (v) => stopText(v).replace(' min', '<span class="hide-sm"> min</span>');
// The stint a stop on this lap ended (its index), if one ended within two laps of it.
function stintBefore(ranges, lap) {
  let i = -1, best = 2.5;
  ranges.slice(0, -1).forEach((r, k) => { const d = Math.abs(r.to - lap); if (d < best) { best = d; i = k; } });
  return i;
}
function withStops(num, ranges) {
  if (isRaceSession()) for (const s of stopsOf(num)) { const i = stintBefore(ranges, s.lap); if (i >= 0 && s.box) ranges[i].stop = stopText(s.box); }
  return ranges;
}

function renderPits() {
  const race = isRaceSession();
  // The history has the pit lane time of every stop; F1's list adds the time standing still.
  const pits = shownHist().filter((e) => e.k === 'pit').map((p) => ({ ...p }));
  for (const n of race ? Object.keys(state.PitStopSeries?.PitTimes || {}) : []) {
    for (const s of stopsOf(n)) {
      const same = pits.find((p) => p.n === n && Math.abs(p.lap - s.lap) <= 1 && !p.box);
      if (same) Object.assign(same, { box: s.box, dur: s.dur || same.dur }); else pits.push(s);
    }
  }
  pits.sort((a, b) => a.t - b.t);
  const app = state.TimingAppData?.Lines || {};
  const fnum = favNum();
  const boxes = pits.some((p) => p.box);
  const key = `pits|${pits.length}|${pits.filter((p) => p.box).length}|${fnum}|${JSON.stringify(Object.keys(app).map((n) => list(app[n]?.Stints).map((x) => `${x.Compound}${x.New}`)))}`;
  if (!pits.length) {
    return setBody(key, '', `<div class="empty">${isRaceSession() ? 'No pit stops yet.' : 'Pit stops are logged during races and sprints.'}</div>`);
  }
  const count = {};
  const rows = pits.map((p) => {
    count[p.n] = (count[p.n] || 0) + 1;
    // The stint that ended nearest this lap, and the one after it.
    const ranges = stintRanges(app[p.n]?.Stints);
    let i = -1, best = Infinity;
    ranges.slice(0, -1).forEach((r, k) => { const d = Math.abs(r.to - p.lap); if (d < best) { best = d; i = k; } });
    return { ...p, stop: count[p.n], from: ranges[i]?.compound, to: ranges[i + 1]?.compound, fresh: ranges[i + 1]?.fresh };
  });
  const fastest = Math.min(...rows.map((r) => r.dur).filter((d) => d > 0));
  const fastBox = Math.min(...rows.map((r) => r.box).filter((d) => d > 0));
  const html = `<div class="table-wrap"><table class="tbl pits">
    <thead><tr><th class="num-c">Lap</th><th>Driver</th><th class="num-c stop-n" title="Which stop it was for this driver"><span class="hide-sm">Stop</span><span class="only-sm">#</span></th><th>Tyres</th>${boxes ? '<th class="num-c">Stopped</th>' : ''}<th class="num-c">Pit lane</th></tr></thead>
    <tbody>${rows.slice().reverse().map((r) => `<tr class="${r.n === fnum ? 'fav' : ''}">
      <td class="num-c b">${r.lap}</td>
      <td><span class="drv"><span class="bar" style="background:${colorOf(r.n)}"></span><span class="tla">${esc(tlaOf(r.n))}</span></span></td>
      <td class="num-c muted stop-n">${r.stop}</td>
      <td><span class="tyre-change">${tyreChip(r.from)}${r.to ? `<span class="arrow">→</span>${tyreChip(r.to)}${r.fresh === false ? '<span class="used" title="Used set">u<span class="hide-sm">sed</span></span>' : ''}` : ''}</span></td>
      ${boxes ? `<td class="num-c b${r.box === fastBox ? ' t-ob' : ''}">${stopCell(r.box)}</td>` : ''}
      <td class="num-c${boxes ? '' : ' b'}${r.dur === fastest ? ' t-ob' : ''}">${stopCell(r.dur)}</td>
    </tr>`).join('')}</tbody></table></div>
    <p class="hint chart-note">${kindTag('measured')} ${boxes ? 'Stopped: time standing still in the box, penalties included. ' : ''}Pit lane: time from pit entry to pit exit; the quickest is purple. Newest first.<span class="only-sm"> #: which stop. u: used set.</span></p>`;
  setBody(key, '', html);
}

// ---------- overtakes ----------
// Passes on track, worked out by the server from the timing (lib/passes.js): from the recording in
// a replay, so any recording has them, else from the session's history.
function renderOvertakes() {
  if (!isRaceSession()) return setBody('ot|none', '', '<div class="empty">Overtakes are counted in races and sprints.</div>');
  const h = shownHist(), now = shownNow();
  const ot = replay ? (replay.passes || []).filter((e) => e.t <= now) : h.filter((e) => e.k === 'pass');
  const order = runningOrder();
  const fnum = favNum();
  const key = `ot|${ot.length}|${Boolean(replay)}|${sessionOver()}|${fnum}|${order.map(([n, l]) => `${n}${l.Position}`).join()}|${Math.round(now / 60000)}`;
  if (key === insKey) return;
  if (!ot.length) {
    return setBody(key, '', !replay && (viewing || sessionOver())
      ? `<div class="empty">No overtakes were saved for this race.${viewing?.imported ? '' : ' F1\'s copy has them. · <button type="button" class="link" data-open-import>Import it</button>'}</div>`
      : '<div class="empty">No overtakes on track yet. Counting starts after the opening lap.</div>');
  }
  const by = {}, lost = {};
  for (const e of ot) { (by[e.n] ||= []).push(e); lost[e.o] = (lost[e.o] || 0) + 1; }
  const rows = order.map(([n, l]) => ({ n, l, list: by[n] || [], lost: lost[n] || 0 })).sort((a, b) => b.list.length - a.list.length || Number(a.l.Position) - Number(b.l.Position));
  const laps = h.filter((e) => e.k === 'lap');
  const start = Math.min(laps.length ? laps[0].t : Infinity, ot[0].t), end = Math.max(ot[ot.length - 1].t, laps.length ? laps[laps.length - 1].t : 0);
  const x = (t) => (((t - start) / Math.max(1, end - start)) * 100).toFixed(1);
  const html = `<div class="table-wrap"><table class="tbl ot">
    <thead><tr><th>Driver</th><th class="num-c" title="Overtakes made">Made</th><th class="num-c" title="Times overtaken">Lost</th><th class="ot-line-h">Lap 1 → now</th><th class="num-c">Places</th></tr></thead>
    <tbody>${rows.map((r) => `<tr class="${r.n === fnum ? 'fav' : ''}">
      <td><span class="drv"><span class="bar" style="background:${colorOf(r.n)}"></span><span class="tla">${esc(tlaOf(r.n))}</span></span></td>
      <td class="num-c b">${r.list.length || '<span class="muted">0</span>'}</td>
      <td class="num-c muted">${r.lost}</td>
      <td class="ot-line"><span>${r.list.map((e) => `<i style="left:${x(e.t)}%;background:${colorOf(r.n)}" title="${esc(tlaOf(e.o))}"></i>`).join('')}</span></td>
      <td class="num-c">${gainHtml(gainOf(r.n, r.l)) || '<span class="muted">out</span>'}</td>
    </tr>`).join('')}</tbody></table></div>
    <p class="hint chart-note">${kindTag('derived')} ${ot.length} overtake${ot.length === 1 ? '' : 's'} on track. Left out: the opening lap, pit stops, safety cars and red flags. F1's official totals count more than this. Places: won or lost since the start.</p>`;
  setBody(key, '', html);
}

// ---------- battles ----------
// Race: every car within a second of the car ahead, and whether the gap is shrinking.
// The trend comes from the gaps to the leader logged at the end of each lap.
const BATTLE_S = 1.0;
// Undercut watch: gap to the car ahead (s), minimum tyre ages (laps), laps that must be left,
// and the gap to the next car after the stop that counts as clear air (s).
const UNDERCUT = { gap: 2.5, ownAge: 8, theirAge: 5, lapsLeft: 6, clearAir: 1.5 };
const parseIntv = (v) => { const m = /^\+?(\d+(?:\.\d+)?)$/.exec(String(v ?? '').trim()); return m ? Number(m[1]) : null; };

function renderBattles() {
  if (!isRaceSession()) return setBody('bt|none', '', '<div class="empty">Battles are tracked in races and sprints.</div>');
  const order = runningOrder().filter(([, l]) => !(l.Retired || l.Stopped));
  const app = state.TimingAppData?.Lines || {};
  const h = shownHist().filter((e) => e.k === 'lap');
  const gapAt = {}; // num -> lap -> gap to leader
  for (const e of h) if (e.gap != null) (gapAt[e.n] ||= {})[e.lap] = e.gap;
  const fnum = favNum();
  const battles = [];
  for (let i = 1; i < order.length; i++) {
    const [num, l] = order[i], [ahead, la] = order[i - 1];
    const iv = parseIntv(l.IntervalToPositionAhead?.Value);
    if (iv == null || iv > BATTLE_S || l.InPit || la.InPit) continue;
    // Interval at each lap end both cars have, newest last.
    const laps = Object.keys(gapAt[num] || {}).map(Number).filter((k) => gapAt[ahead]?.[k] != null).sort((a, b) => a - b);
    const series = laps.map((k) => gapAt[num][k] - gapAt[ahead][k]);
    const last = series.slice(-4);
    const rate = last.length >= 2 ? (last[last.length - 1] - last[0]) / (last.length - 1) : null;
    let together = 0;
    for (let k = series.length - 1; k >= 0 && series[k] <= BATTLE_S; k--) together++;
    const stint = (n) => { const st = list(app[n]?.Stints); const x = st[st.length - 1]; return x ? { c: String(x.Compound || '').toUpperCase(), age: x.TotalLaps } : null; };
    battles.push({ num, ahead, pos: Number(l.Position), iv, rate, together, me: stint(num), them: stint(ahead) });
  }
  // Undercut watch: a car close enough behind that stopping first could get it ahead. Both on
  // tyres old enough for a stop to be likely, under green, with laps left to make it pay.
  const under = [];
  const lc = state.LapCount || {};
  const lapsLeft = (Number(lc.TotalLaps) || 0) - (Number(lc.CurrentLap) || 0);
  const green = ['1', '2', undefined].includes(state.TrackStatus?.Status);
  const pw = green && lapsLeft >= UNDERCUT.lapsLeft ? pitWindow() : null;
  const stintOf = (n) => { const st = list(app[n]?.Stints); const x = st[st.length - 1]; return x ? { c: String(x.Compound || '').toUpperCase(), age: Number(x.TotalLaps) || 0 } : null; };
  for (let i = 1; pw && i < order.length; i++) {
    const [num, l] = order[i], [ahead, la] = order[i - 1];
    const iv = parseIntv(l.IntervalToPositionAhead?.Value);
    const me = stintOf(num), them = stintOf(ahead), w = pw.map[num];
    if (iv == null || iv > UNDERCUT.gap || l.InPit || la.InPit || !me || !them || !w) continue;
    if (me.age < UNDERCUT.ownAge || them.age < UNDERCUT.theirAge) continue;
    const clear = !w.ahead || w.ahead.d >= UNDERCUT.clearAir;
    under.push({ num, ahead, iv, me, them, pos: w.pos, clear, traffic: w.ahead ? { n: w.ahead.n, d: w.ahead.d } : null });
  }
  const key = `bt|${JSON.stringify(battles)}|${JSON.stringify(under)}|${fnum}`;
  const drvU = (n) => `<span class="drv"><span class="bar" style="background:${colorOf(n)}"></span><span class="tla">${esc(tlaOf(n))}</span></span>`;
  const underHtml = under.length ? `<h3 class="sub-h">Undercut watch</h3><div class="uc-list">${under.map((u) => `<div class="uc${u.num === fnum || u.ahead === fnum ? ' fav' : ''}">
      <span class="uc-who">${drvU(u.num)}<span class="muted">on</span>${drvU(u.ahead)}</span>
      <span class="uc-badge${u.clear ? ' strong' : ''}">${u.clear ? 'Undercut on' : 'Possible'}</span>
      <span class="uc-text">${u.iv.toFixed(1)} s behind · tyres ${u.me.age} laps old against ${u.them.age} · pitting now rejoins P${u.pos} ${u.clear ? 'in clear air' : `in traffic, ${u.traffic.d.toFixed(1)} s behind ${esc(tlaOf(u.traffic.n))}`}</span>
    </div>`).join('')}</div>
    <p class="hint chart-note">${kindTag('estimate')} A guide, not a prediction: the car behind is within ${UNDERCUT.gap} s, both are on tyres old enough to stop, and it would rejoin ${UNDERCUT.clearAir} s or more clear of the next car ("Undercut on") or into traffic ("Possible").</p>` : '';
  if (!battles.length) return setBody(key, '', `<div class="empty">No cars within ${BATTLE_S.toFixed(0)} second of each other right now.</div>${underHtml}`);
  const trend = (r) => r == null ? '<span class="bt-trend">–</span>'
    : r < -0.05 ? `<span class="bt-trend closing">closing ${Math.abs(r).toFixed(2)} s/lap</span>`
    : r > 0.05 ? `<span class="bt-trend opening">dropping back ${r.toFixed(2)} s/lap</span>`
    : '<span class="bt-trend holding">holding</span>';
  const tyre = (t) => t ? `${tyreChip(t.c)}<span class="muted bt-age">${esc(t.age ?? '')}</span>` : '';
  const drv = (n) => `<span class="drv"><span class="bar" style="background:${colorOf(n)}"></span><span class="tla">${esc(tlaOf(n))}</span></span>`;
  const html = `<div class="bt-list">${battles.map((b) => `<div class="bt${b.num === fnum || b.ahead === fnum ? ' fav' : ''}">
      <span class="bt-pos">P${b.pos}</span>
      <span class="bt-side">${drv(b.num)}${tyre(b.me)}</span>
      <span class="bt-gap"><b>${b.iv.toFixed(3)}</b>${trend(b.rate)}</span>
      <span class="bt-side right">${tyre(b.them)}${drv(b.ahead)}</span>
      <span class="bt-laps muted">${b.together > 1 ? `${b.together} laps` : ''}</span>
    </div>`).join('')}</div>
    <p class="hint chart-note">${kindTag('measured')} Chaser on the left, car ahead on the right, with tyre and tyre age. ${kindTag('derived')} The trend is how the gap changed per lap over the last few laps; "laps" is how long they've been within a second.</p>${underHtml}`;
  setBody(key, '', html);
}

// ---------- stint pace ----------
// Average of clean laps per tyre stint, and how lap times drift as the stint goes on.
// Left out: lap 1, out and in laps around pit stops, laps under SC, VSC or red flag,
// and laps more than 7% slower than the driver's median in that stint (traffic, cool-down).
const cleanStints = () => stintPace(state, shownHist(), { race: isRaceSession() });

const fmtLap = (t) => (t >= 60 ? `${Math.floor(t / 60)}:${(t % 60).toFixed(3).padStart(6, '0')}` : t.toFixed(3));
function renderPace() {
  if (qInfo()) return setBody('pace|q', '', '<div class="empty">Stint pace is shown for practice, sprints and races.</div>');
  const rows = cleanStints();
  const order = runningOrder().map(([n]) => n);
  const fnum = favNum();
  const sortBy = store.get('paceSort', 'order');
  const key = `pace|${JSON.stringify(rows)}|${fnum}|${sortBy}|${order.join(',')}`;
  const tools = `<div class="seg-row"><button type="button" class="chip-btn${sortBy === 'order' ? ' on' : ''}" data-pace-sort="order">Running order</button><button type="button" class="chip-btn${sortBy === 'pace' ? ' on' : ''}" data-pace-sort="pace">Quickest first</button></div>`;
  if (!rows.length) return setBody(key, tools, '<div class="empty">Stint pace appears after a driver has done three clean laps on a set of tyres.</div>');
  const bestBy = {};
  for (const r of rows) if (!(r.avg >= bestBy[r.compound])) bestBy[r.compound] = r.avg;
  const pos = (n) => { const i = order.indexOf(n); return i < 0 ? 99 : i; };
  rows.sort(sortBy === 'pace' ? (a, b) => a.avg - b.avg : (a, b) => pos(a.num) - pos(b.num) || a.stint - b.stint);
  const trend = (s) => s == null ? '<span class="muted">–</span>'
    : `<span class="${s > 0.06 ? 'pace-deg' : s < -0.02 ? 'pace-gain' : 'muted'}">${s >= 0 ? '+' : '−'}${Math.abs(s).toFixed(2)}</span>`;
  const html = `<div class="table-wrap"><table class="tbl pace">
    <thead><tr><th>Driver</th><th>Tyre</th><th class="num-c">Laps</th><th class="num-c">Average</th><th class="num-c hide-sm">Best</th><th class="num-c">s/lap</th></tr></thead>
    <tbody>${rows.map((r) => `<tr class="${r.num === fnum ? 'fav' : ''}">
      <td><span class="drv"><span class="bar" style="background:${colorOf(r.num)}"></span><span class="tla">${esc(tlaOf(r.num))}</span>${r.stint > 1 ? `<span class="muted pace-st">stint ${r.stint}</span>` : ''}</span></td>
      <td>${tyreChip(r.compound)}${r.fresh ? '' : '<span class="used">used</span>'}</td>
      <td class="num-c muted">${r.laps}<span class="pace-of">/${r.of}</span></td>
      <td class="num-c b${r.avg === bestBy[r.compound] ? ' t-ob' : ''}">${fmtLap(r.avg)}</td>
      <td class="num-c hide-sm">${fmtLap(r.best)}</td>
      <td class="num-c">${trend(r.slope)}</td>
    </tr>`).join('')}</tbody></table></div>
    <p class="hint chart-note">${kindTag('derived')} Average of clean laps on each set (no lap 1, out or in laps, safety car laps, or laps 7% off the driver's usual pace). Purple: quickest average on that compound. s/lap: how much slower each lap got as the stint went on; fuel burning off makes laps quicker, so real tyre wear is a bit more than shown.</p>`;
  setBody(key, tools, html);
}

// ---------- speed traps ----------
const TRAPS = [['I1', 'I1'], ['I2', 'I2'], ['FL', 'Finish'], ['ST', 'Trap']];
let speedSort = store.get('speedSort', 'ST');

function renderSpeeds() {
  const best = {};
  for (const e of shownHist()) if (e.k === 'spd') { const b = (best[e.n] ||= {}); b[e.trap] = Math.max(b[e.trap] || 0, speedVal(e.v)); }
  const nums = Object.keys(best).filter((n) => DL()[n]);
  const fnum = favNum();
  const key = `spd|${JSON.stringify(best)}|${speedSort}|${fnum}|${units.speed}`;
  if (!nums.length) return setBody(key, '', '<div class="empty">Speed-trap readings appear once cars are running.</div>');
  const top = {};
  for (const [t] of TRAPS) top[t] = Math.max(0, ...nums.map((n) => best[n][t] || 0));
  nums.sort((a, b) => (best[b][speedSort] || 0) - (best[a][speedSort] || 0));
  const html = `<div class="table-wrap"><table class="tbl">
    <thead><tr><th class="num-c">#</th><th>Driver</th>${TRAPS.map(([t, l]) => `<th class="num-c"><button type="button" class="th-sort${speedSort === t ? ' on' : ''}" data-speed-sort="${t}">${l}${speedSort === t ? ' ▾' : ''}</button></th>`).join('')}</tr></thead>
    <tbody>${nums.map((n, i) => `<tr class="${n === fnum ? 'fav' : ''}">
      <td class="num-c muted">${i + 1}</td>
      <td><span class="drv"><span class="bar" style="background:${colorOf(n)}"></span><span class="tla">${esc(tlaOf(n))}</span></span></td>
      ${TRAPS.map(([t]) => { const v = best[n][t]; return `<td class="num-c${v && v === top[t] ? ' t-ob b' : ''}${t === speedSort ? ' b' : ''}">${v || ''}</td>`; }).join('')}
    </tr>`).join('')}</tbody></table></div>
    <p class="hint chart-note">${kindTag('measured')} Best speed this session in ${speedUnit()}. I1 and I2 are the intermediate timing points, Finish is the finish line and Trap is the speed trap. Fastest at each point in purple. Tap a column to sort.</p>`;
  setBody(key, '', html);
}

// ---------- head-to-head ----------
function h2hPair() {
  const order = runningOrder();
  const has = (tla) => tla && numOfTla(tla) && order.some(([n]) => n === numOfTla(tla));
  let a = has(h2h.a) ? numOfTla(h2h.a) : favNum() && has(fav) ? favNum() : order[0]?.[0];
  let b = has(h2h.b) ? numOfTla(h2h.b) : null;
  if (!b || b === a) {
    const i = order.findIndex(([n]) => n === a);
    b = (order[i - 1] || order[i + 1])?.[0] || null;
  }
  return [a, b];
}

function renderH2H() {
  const order = runningOrder();
  if (order.length < 2) return setBody('h2h|none', '', '<div class="empty">Head-to-head works once a session has data.</div>');
  const [a, b] = h2hPair();
  const q = qInfo();
  const race = isRaceSession();
  const laps = shownHist().filter((e) => e.k === 'lap' && (e.n === a || e.n === b));
  const secLaps = shownHist().filter((e) => e.k === 'sec' && (e.n === a || e.n === b));
  const width = insEl.body.clientWidth - 8;
  const lines = state.TimingData?.Lines || {};
  const la = lines[a] || {}, lb = lines[b] || {};
  const key = `h2h|${a}|${b}|${laps.length}|${secLaps.length}|${width}|${JSON.stringify([la.Position, lb.Position, la.GapToLeader, lb.GapToLeader, la.LastLapTime?.Value, lb.LastLapTime?.Value, q?.part])}`;
  if (key === insKey) return;
  const opts = (sel) => order.map(([n, l], i) => `<option value="${esc(tlaOf(n))}"${n === sel ? ' selected' : ''}>P${esc(isPracticeView() ? i + 1 : l.Position || '')} ${esc(tlaOf(n))}</option>`).join('');
  const tools = `<div class="h2h-pick"><select class="sel" data-h2h="a" aria-label="First driver">${opts(a)}</select><span class="muted">vs</span><select class="sel" data-h2h="b" aria-label="Second driver">${opts(b)}</select></div>`;

  const byLap = (n) => {
    const m = {};
    for (const e of laps) if (e.n === n) m[e.lap] = e;
    return m;
  };
  const LA = byLap(a), LB = byLap(b);
  // Lap times per lap; a repeat of the previous lap's time means no new time was set (out/in laps).
  const times = (m) => Object.values(m).sort((x, y) => x.lap - y.lap)
    .filter((e, i, arr) => e.time && (i === 0 || e.time !== arr[i - 1].time))
    .map((e) => [e.lap, parseLap(e.time)]).filter(([, t]) => t != null);
  const ta = times(LA), tb = times(LB);
  // Representative laps: within 7% of the median, so pit, safety-car and odd timing laps
  // (one bad value can't distort the scale) are left out.
  // Push laps: within 7% of the fastest real lap. "Real" skips timing glitches far below
  // the typical lap. In practice most laps are out-laps and in-laps, so the fastest lap,
  // not the typical one, sets what counts as a push lap.
  const PUSH = 1.07;
  const fastest = (arr) => {
    if (!arr.length) return null;
    const sorted = arr.map(([, t]) => t).sort((x, y) => x - y);
    const floor = sorted[Math.floor(sorted.length / 2)] * 0.6;
    return sorted.find((t) => t >= floor) ?? null;
  };
  const pushLaps = (arr, ref = fastest(arr)) => (ref == null ? [] : arr.filter(([, t]) => t >= ref * 0.995 && t <= ref * PUSH));
  const avg5 = (arr) => { const c = pushLaps(arr).slice(-5); return c.length ? c.reduce((s2, [, t]) => s2 + t, 0) / c.length : null; };
  const fmt = (t) => (t == null ? '–' : `${Math.floor(t / 60)}:${(t % 60).toFixed(3).padStart(6, '0')}`);
  const stint = (n) => list(state.TimingAppData?.Lines?.[n]?.Stints).pop();
  const tyre = (n) => { const st = stint(n); const c = (st?.Compound || '').toUpperCase(); return st ? `${tyreChip(c)} <span class="muted">${esc(st.TotalLaps ?? '')} laps</span>` : '–'; };

  // Gap between them now: positive = A ahead.
  let gapNow = null, gapLabel = '';
  if (race) {
    const ga = gapSec(la), gb = gapSec(lb);
    if (ga != null && gb != null) gapNow = gb - ga;
    gapLabel = 'Gap on track';
  } else {
    const pa = parseLap(q ? partBest(la, q.part) : la.BestLapTime?.Value), pb = parseLap(q ? partBest(lb, q.part) : lb.BestLapTime?.Value);
    if (pa != null && pb != null) gapNow = pb - pa;
    gapLabel = q ? `Best in ${q.label}` : 'Best lap';
  }
  const ahead = gapNow == null ? '' : gapNow >= 0 ? tlaOf(a) : tlaOf(b);
  const headline = gapNow == null
    ? `<span class="muted">${gapLabel}: no comparison yet</span>`
    : `<b>${esc(ahead)}</b> ${race ? 'ahead by' : 'faster by'} <b>${Math.abs(gapNow).toFixed(race ? 1 : 3)} s</b> <span class="muted">· ${esc(gapLabel)}</span>`;

  const rowsH = [
    ['Position', `P${esc(posOf(a) || '–')}`, `P${esc(posOf(b) || '–')}`],
    q ? [`Best in ${q.label}`, fmt(parseLap(partBest(la, q.part))), fmt(parseLap(partBest(lb, q.part)))]
      : ['Best lap', fmt(parseLap(la.BestLapTime?.Value || lastWith(la.BestLapTimes, 'Value'))), fmt(parseLap(lb.BestLapTime?.Value || lastWith(lb.BestLapTimes, 'Value')))],
    ['Last lap', esc(la.LastLapTime?.Value || '–'), esc(lb.LastLapTime?.Value || '–')],
    ['Avg last 5', fmt(avg5(ta)), fmt(avg5(tb))],
    ['Tyre', tyre(a), tyre(b)],
    ...(race ? [['Pit stops', esc(la.NumberOfPitStops ?? 0), esc(lb.NumberOfPitStops ?? 0)]] : []),
    ...(race && (stopsOf(a).length || stopsOf(b).length) ? [['Time stopped', ...[a, b].map((n) => esc(stopsOf(n).map((s) => stopText(s.box)).filter(Boolean).join(', ') || '–'))]] : []),
  ];
  const head = (n) => `<span class="drv"><span class="bar" style="background:${colorOf(n)}"></span><span class="tla">${esc(tlaOf(n))}</span><span class="team">${esc(DL()[n]?.TeamName || '')}</span></span>`;
  const statTable = `<table class="tbl h2h-tbl"><thead><tr><th></th><th>${head(a)}</th><th>${head(b)}</th></tr></thead>
    <tbody>${rowsH.map(([k, x, y]) => `<tr><td class="muted">${k}</td><td>${x}</td><td>${y}</td></tr>`).join('')}</tbody></table>`;

  // Gap between the two, lap by lap (races and sprints).
  let charts = '';
  if (race) {
    const all = [...ta, ...tb];
    const maxLap = Math.max(...all.map(([l]) => l), Number(state.LapCount?.TotalLaps) || 0, 2);
    const gaps = Object.keys(LA).map(Number).filter((l) => LB[l] && LA[l].gap != null && LB[l].gap != null)
      .sort((x, y) => x - y).map((l) => [l, LB[l].gap - LA[l].gap]);
    if (gaps.length) {
      const vals = gaps.map(([, g]) => g);
      const m = Math.max(1, ...vals.map(Math.abs));
      const gc = lapChart([{ label: 'Gap', color: 'var(--text)', points: gaps }], { id: 'h2hGap', width, height: width < 520 ? 160 : 190, maxLap, yMin: Math.min(0, ...vals) - 0.3, yMax: Math.max(0, ...vals) + 0.3, yFmt: (v, digits) => (Math.abs(v) < 1e-9 ? '0' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)}`), zero: true, label: 'Gap between the two drivers' });
      chartReg.h2hGap = { scale: gc.scale, tip: (lap) => { const g = gaps.find((p) => p[0] === lap)?.[1]; return `<b>Lap ${lap}</b><div>${g == null ? '<span class="muted">No data</span>' : `${esc(g >= 0 ? tlaOf(a) : tlaOf(b))} ahead by ${Math.abs(g).toFixed(1)} s`}</div>`; } };
      charts = `<h3 class="sub-h">Gap between them <span class="muted">· above 0: ${esc(tlaOf(a))} ahead, below: ${esc(tlaOf(b))} ahead</span></h3><div class="trace-wrap">${gc.svg}</div>`;
    } else {
      charts = '<p class="hint chart-note">The gap chart fills in lap by lap while the page is open on the server.</p>';
    }
  }
  setBody(key, tools, `<div class="h2h-head">${headline}</div>${statTable}${sectorCompare(a, b, secLaps, q, race)}${charts}`);
}

// Sector by sector: each driver's last lap in races, their fastest lap otherwise
// (in qualifying, their fastest in the part that's running).
function sectorsOf(n, secLaps, q, race) {
  const mine = secLaps.filter((e) => e.n === n);
  const l = state.TimingData?.Lines?.[n] || {};
  if (race) {
    const e = mine[mine.length - 1];
    return e ? { s: e.s3, lap: e.lap } : null;
  }
  // In qualifying: fastest in this part; until they've set one, fastest so far.
  const inPart = q ? parseLap(partBest(l, q.part)) : null;
  const target = inPart ?? bestOf(l);
  const earlier = Boolean(q) && inPart == null;
  if (target != null) {
    // Sector times add up to the lap time (to within rounding).
    const off = (x) => Math.abs(x.s3[0] + x.s3[1] + x.s3[2] - target);
    const e = mine.filter((x) => off(x) < 0.06).sort((x, y) => off(x) - off(y))[0];
    if (e) return { s: e.s3, lap: e.lap, earlier };
  }
  // Not seen that lap (page opened later): personal best sectors, which can be from different laps.
  const bs = list(state.TimingStats?.Lines?.[n]?.BestSectors).map((x) => Number(x?.Value));
  return bs.length === 3 && bs.every((v) => v > 0) ? { s: bs, mixed: true, earlier } : null;
}

function sectorCompare(a, b, secLaps, q, race) {
  const A = sectorsOf(a, secLaps, q, race), B = sectorsOf(b, secLaps, q, race);
  const what = race ? 'last lap' : q && !A?.earlier && !B?.earlier ? `fastest lap in ${q.label}` : q ? 'fastest lap so far' : 'fastest lap';
  if (!A || !B) {
    return `<h3 class="sub-h">Sectors · ${what}</h3><p class="hint chart-note">Appears once both drivers have completed a ${race ? 'lap' : 'timed lap'} while the page is open on the server.</p>`;
  }
  const rows = [0, 1, 2].map((i) => ({ label: `S${i + 1}`, a: A.s[i], b: B.s[i] }));
  rows.push({ label: 'Lap', a: A.s[0] + A.s[1] + A.s[2], b: B.s[0] + B.s[1] + B.s[2], total: true });
  const scale = Math.max(0.05, ...rows.map((r) => Math.abs(r.b - r.a)));
  const ca = colorOf(a), cb = colorOf(b);
  const fmtS = (v, total) => (total ? `${Math.floor(v / 60)}:${(v % 60).toFixed(3).padStart(6, '0')}` : v.toFixed(3));
  const body = rows.map((r) => {
    const d = r.b - r.a; // positive: A faster
    const w = Math.min(48, (Math.abs(d) / scale) * 48);
    const fasterA = d > 0.0005, fasterB = d < -0.0005;
    const bar = fasterA
      ? `<span class="sc-bar" style="right:50%;width:${w.toFixed(1)}%;background:${esc(ca)}"></span><span class="sc-d" style="left:calc(50% + 6px)">−${Math.abs(d).toFixed(3)}</span>`
      : fasterB
        ? `<span class="sc-bar" style="left:50%;width:${w.toFixed(1)}%;background:${esc(cb)}"></span><span class="sc-d" style="right:calc(50% + 6px)">−${Math.abs(d).toFixed(3)}</span>`
        : '<span class="sc-d" style="left:50%;transform:translateX(-50%)">equal</span>';
    return `<div class="sc-row${r.total ? ' total' : ''}">
      <span class="sc-k">${r.label}</span>
      <span class="sc-t r${fasterA ? ' win' : ''}">${fmtS(r.a, r.total)}</span>
      <span class="sc-mid">${bar}</span>
      <span class="sc-t${fasterB ? ' win' : ''}">${fmtS(r.b, r.total)}</span>
    </div>`;
  }).join('');
  const lapNote = (x, n) => (x.mixed ? `${esc(tlaOf(n))}: best sectors (from different laps)` : x.lap ? `${esc(tlaOf(n))}: lap ${x.lap}` : '');
  return `<h3 class="sub-h">Sectors · ${what}</h3>
    <div class="sec-cmp">
      <div class="sc-row sc-head"><span></span><span class="r">${esc(tlaOf(a))}</span><span class="sc-mid-h"><span>◂ ${esc(tlaOf(a))} faster</span><span>${esc(tlaOf(b))} faster ▸</span></span><span>${esc(tlaOf(b))}</span></div>
      ${body}
    </div>
    <p class="hint chart-note">${kindTag('derived')} Bars show who was quicker in each sector and by how much. ${[lapNote(A, a), lapNote(B, b)].filter(Boolean).join(' · ')}</p>`;
}

// ---------- tooltip ----------
const tip = $('tip');
function showTip(ev, html) {
  tip.innerHTML = html;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = ev.clientX + 14, y = ev.clientY + 14;
  if (x + r.width > window.innerWidth - 8) x = ev.clientX - r.width - 14;
  if (y + r.height > window.innerHeight - 8) y = Math.max(8, ev.clientY - r.height - 14);
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${y}px`;
}
function hideCross() {
  for (const c of document.querySelectorAll('.rt-cross')) c.setAttribute('visibility', 'hidden');
}
function hideTip() {
  tip.hidden = true;
  hideCross();
}
function tipsIn(body) {
  body.addEventListener('pointermove', (ev) => {
    const st = ev.target.closest('[data-tip]');
    if (st) return showTip(ev, esc(st.dataset.tip));
    if (ev.target.closest('svg[data-chart]')) return chartHover(ev);
    hideTip();
  });
  body.addEventListener('pointerleave', (ev) => { if (ev.pointerType === 'mouse') hideTip(); });
  // By touch a tip stays after the finger lifts, until the next tap or a scroll.
  body.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse') return;
    const st = ev.target.closest('[data-tip]');
    if (st) showTip(ev, esc(st.dataset.tip)); else if (ev.target.closest('svg[data-chart]')) chartHover(ev);
  });
}
for (const body of document.querySelectorAll('.ins-body')) tipsIn(body);
document.addEventListener('pointerdown', (ev) => { if (ev.pointerType !== 'mouse' && !ev.target.closest?.('[data-tip], svg[data-chart]')) hideTip(); });
window.addEventListener('scroll', () => { if (!tip.hidden) hideTip(); }, { passive: true, capture: true });

// ---------- broadcast delay and sync with TV ----------
function fmtDelay(d) { return `${Number.isInteger(d) ? d : d.toFixed(1)} s`; }
function setDelay(v) {
  delay = Math.min(120, Math.max(0, Math.round(v * 10) / 10));
  store.set('delay', delay);
  renderDelay();
  applyDelay();
}
function renderDelay() {
  $('delay').value = delay;
  $('delayVal').textContent = fmtDelay(delay);
  $('syncDelayVal').textContent = fmtDelay(delay);
}

// Sync: tap the moment something changes on TV, then say what it showed. The feed knows when
// that happened, so the delay is the time since. Practice and qualifying use the session clock
// (the tap catches the tick, so a whole-second clock still gives a tenth-of-a-second answer);
// races use the lap counter going up as the leader crosses the line.
let syncTap = null; // { w: server time of the tap, mode, value?, laps?, done?, error? }
const toSecs = (hms) => String(hms || '').split(':').map(Number).reduce((a, x) => a * 60 + x, 0);
function fmtClock(secs) {
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function parseClock(text) {
  const t = String(text).trim();
  if (!/^\d{1,2}(:\d{1,2}){0,2}$/.test(t)) return null;
  if (t.split(':').slice(1).some((x) => Number(x) > 59)) return null;
  return toSecs(t);
}
function syncMode() {
  if (viewing || !hasSession() || (status?.live?.status !== 'connected' && !status?.demo)) return null;
  if (sessionType() === 'Race') return 'lap';
  return state.ExtrapolatedClock?.Extrapolating ? 'clock' : 'stopped';
}
// The session clock as F1 sent it over the buffer: [{ t (arrival), secs, utc, running }].
function clockRecords() {
  const out = [];
  let c = clone(buf.base.ExtrapolatedClock) || null;
  const add = (t) => { if (c?.Remaining && c.Utc) out.push({ t, secs: toSecs(c.Remaining), utc: parseUtc(c.Utc).getTime(), running: Boolean(c.Extrapolating) }); };
  add(-Infinity);
  for (const it of buf.items) {
    if (it.kind === 'snap') { c = clone(it.data?.ExtrapolatedClock) || null; add(it.t); }
    else if (it.topic === 'ExtrapolatedClock') { c = deepMerge(clone(c) || {}, it.data); add(it.t); }
  }
  return out;
}
// Delay at which this page's clock (whole seconds, rounded down) ticks to `value` at server
// time `w`: the clock shows `value` from the moment the time left drops below value + 1.
function clockDelay(value, w) {
  const recs = clockRecords();
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i];
    if (!r.running) continue;
    const at = r.utc + (r.secs - value - 1) * 1000;
    if (at >= r.t - 2000) return (w - at) / 1000;
  }
  return null;
}
// When the lap counter went up, over the buffer: [{ t, lap }].
function lapChanges() {
  let prev = Number(buf.base.LapCount?.CurrentLap) || 0;
  const out = [];
  for (const it of buf.items) {
    if (it.kind === 'snap') { prev = Number(it.data?.LapCount?.CurrentLap) || 0; continue; }
    if (it.topic !== 'LapCount') continue;
    const lap = Number(it.data?.CurrentLap);
    if (lap > prev) out.push({ t: it.t, lap });
    if (lap) prev = lap;
  }
  return out;
}
const MAX_SYNC = 125; // seconds; the slider stops at 120
function syncApply(d) {
  if (d == null || d < -1 || d > MAX_SYNC) return false;
  setDelay(Math.max(0, d));
  syncTap = { ...syncTap, done: true };
  return true;
}
function syncTapNow() {
  const w = Date.now() + offset;
  const mode = syncMode();
  syncTap = { w, mode };
  if (mode === 'clock') {
    const secs = clockSecs();
    syncTap.value = secs == null ? '' : fmtClock(secs);
  } else if (mode === 'lap') {
    const laps = lapChanges().map((c) => ({ ...c, d: (w - c.t) / 1000 })).filter((c) => c.d >= -1 && c.d <= MAX_SYNC);
    if (laps.length === 1) syncApply(laps[0].d);
    else if (!laps.length) syncTap.error = 'The lap counter hasn\'t gone up in the last two minutes of data. Tap again the next time it changes on TV.';
    else syncTap.laps = laps;
  }
  renderSync();
}
function renderSync() {
  const mode = syncMode();
  const hints = {
    clock: 'Watch the session clock on TV. Tap the moment it ticks over, then check the time it showed.',
    lap: 'Watch the lap counter on TV. Tap the moment it goes up, as the leader crosses the line.',
    stopped: 'The session clock is stopped. Tap sync works while it runs; until then, nudge with − and +.',
  };
  $('syncHint').textContent = hints[mode] || 'Tap sync works while a session is live: the session clock in practice and qualifying, the lap counter in races. Until then, nudge with − and +.';
  $('syncTap').disabled = mode !== 'clock' && mode !== 'lap';
  const st = syncTap;
  let html = '';
  if (st?.done) html = `<p class="sync-ok">Delay set to ${esc(fmtDelay(delay))}. The page should now change together with the TV. If it's still a little off, nudge with − and +.</p>`;
  else if (st?.error) html = `<p class="sync-err">${esc(st.error)}</p>`;
  else if (st?.mode === 'clock') {
    html = `<div class="sync-ask"><span class="field-label">The TV clock showed</span>
      <div class="stepper"><button type="button" class="btn step" data-sync-adj="-1" aria-label="One second less">−</button>
      <input id="syncClock" class="sel sync-clock" inputmode="numeric" autocomplete="off" value="${esc(st.value)}" aria-label="Time on the TV clock">
      <button type="button" class="btn step" data-sync-adj="1" aria-label="One second more">+</button></div>
      <button type="button" class="btn primary" data-sync-set>Set delay</button>
      <span class="hint">Filled in with what this page showed at your tap; fix it if the TV said something else.</span>${st.clockErr ? `<p class="sync-err">${esc(st.clockErr)}</p>` : ''}</div>`;
  } else if (st?.laps) {
    // The one nearest the delay set now is probably it.
    const likely = st.laps.reduce((bi, c, i) => (Math.abs(c.d - delay) < Math.abs(st.laps[bi].d - delay) ? i : bi), 0);
    html = `<div class="sync-ask"><span class="field-label">Which lap did the TV just show?</span>
      <div class="sync-laps">${st.laps.map((c, i) => `<button type="button" class="btn${i === likely ? ' primary' : ''}" data-sync-lap="${i}">Lap ${c.lap}</button>`).join('')}</div></div>`;
  }
  $('syncAsk').innerHTML = html;
  renderSyncNow();
}
// What the page shows right now, to compare with the TV.
function renderSyncNow() {
  if (!$('syncDlg').open) return;
  const parts = [];
  const secs = clockSecs();
  if (secs != null && sessionType() !== 'Race') parts.push(`clock ${fmtClock(secs)}`);
  const lap = Number(state.LapCount?.CurrentLap);
  if (lap && sessionType() === 'Race') parts.push(`lap ${lap}${state.LapCount.TotalLaps ? `/${state.LapCount.TotalLaps}` : ''}`);
  $('syncNow').textContent = parts.length ? `This page now: ${parts.join(' · ')}` : '';
}
function openSync() {
  syncTap = null;
  renderDelay();
  renderSync();
  $('syncDlg').showModal();
}
$('syncTap').addEventListener('click', syncTapNow);
$('liveChip').addEventListener('click', openSync);
$('syncDlg').addEventListener('click', (e) => {
  if (e.target.closest('[data-open-sync]')) return;
  const adj = e.target.closest('[data-sync-adj]');
  if (adj) {
    const v = parseClock($('syncClock').value);
    if (v != null) { syncTap.value = fmtClock(Math.max(0, v + Number(adj.dataset.syncAdj))); $('syncClock').value = syncTap.value; }
    return;
  }
  if (e.target.closest('[data-sync-set]')) {
    syncTap.value = $('syncClock').value;
    const v = parseClock(syncTap.value);
    const d = v == null ? null : clockDelay(v, syncTap.w);
    if (v == null) syncTap.clockErr = 'Write the time as minutes:seconds, like 12:34.';
    else if (!syncApply(d)) syncTap.clockErr = d != null && d < 0 ? 'The TV can\'t be ahead of the data. Check the time.' : 'That time isn\'t within the last two minutes of data. Check the time, or tap again.';
    renderSync();
    return;
  }
  const lb = e.target.closest('[data-sync-lap]');
  if (lb) { syncApply(syncTap.laps[Number(lb.dataset.syncLap)].d); renderSync(); }
});
$('syncDlg').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'syncClock') { e.preventDefault(); $('syncDlg').querySelector('[data-sync-set]')?.click(); } });
document.addEventListener('click', (e) => { if (e.target.closest('[data-open-sync]')) { $('settings').close(); openSync(); } });
setInterval(renderSyncNow, 100);

// ---------- settings ----------
function openSettings() {
  renderDelay();
  // Favourite: drivers in the session, else the championship list.
  const opts = new Map();
  for (const d of Object.values(DL())) if (d?.Tla) opts.set(d.Tla, `${d.Tla} · ${d.FullName || d.BroadcastName || ''}`);
  for (const d of standings?.drivers || []) if (d.code && !opts.has(d.code)) opts.set(d.code, `${d.code} · ${d.name}`);
  if (fav && !opts.has(fav)) opts.set(fav, fav);
  $('favSelect').innerHTML = `<option value="">None</option>${[...opts].sort((a, b) => a[0].localeCompare(b[0])).map(([k, l]) => `<option value="${esc(k)}">${esc(l)}</option>`).join('')}`;
  $('favSelect').value = fav;
  const base = `${location.host}${location.pathname.replace(/[^/]*$/, '')}calendar.ics`;
  const links = [['All sessions', ''], ['Race, qualifying and sprint only', '?main=1'], ['All sessions, alert 15 min before', '?alarm=15']];
  $('calLinks').innerHTML = links.map(([l, q]) => `<div class="cal-row"><a href="webcal://${esc(base + q)}">${esc(l)}</a><button type="button" class="btn sm" data-copy="${esc(`${location.protocol}//${base}${q}`)}">Copy link</button></div>`).join('');
  $('pitLoss').value = pitLossManual || 9.5;
  renderUnits();
  renderWakeState();
  renderInsStyle();
  renderSpoilState();
  renderPitShow();
  showPitLoss();
  renderSettings();
  $('settings').showModal();
}
function renderUnits() {
  for (const b of document.querySelectorAll('[data-unit]')) {
    const [k, v] = b.dataset.unit.split(':');
    b.classList.toggle('on', units[k] === v);
    b.setAttribute('aria-pressed', String(units[k] === v));
  }
}
function showPitLoss() {
  const p = pitLoss();
  $('pitLossVal').textContent = pitLossManual ? `${p.secs} s` : `Auto · ${p.secs} s`;
}

function renderSettings() {
  // From the server's own configuration, not from whatever secret this browser remembers.
  $('secretWarn').hidden = !status || status.secretConfigured !== false;
  const t = status?.token;
  const el = $('tokenState');
  if (status?.live?.tokenRejected) { el.textContent = 'Rejected — paste a fresh one'; el.className = 'bad'; }
  else if (!t?.present) { el.textContent = 'Not set'; el.className = 'warn'; }
  else if (t.expires && new Date(t.expires) < new Date()) { el.textContent = `Expired ${fmtDay.format(new Date(t.expires))}`; el.className = 'bad'; }
  else {
    const parts = [{ auto: 'Gathered automatically from formula1.com', renewed: 'Renewed automatically' }[t.source] || 'Pasted manually'];
    if ((t.source === 'auto' || t.source === 'renewed') && t.savedAt) parts.push(`renewed ${fmtDay.format(new Date(t.savedAt))}`);
    if (t.expires) parts.push(`valid until ${fmtDay.format(new Date(t.expires))}`);
    el.textContent = parts.join(' · ');
    el.className = 'ok';
  }
  // Renewal from the F1 session inside the token (server: lib/renew.js).
  const r = t?.present ? t.renewal : null;
  const rn = $('tokenRenew');
  $('tokenRenewBtn').hidden = !r?.possible;
  rn.hidden = !r;
  if (r) {
    const until = r.sessionExpires ? fmtDay.format(new Date(r.sessionExpires)) : null;
    const lines = [];
    if (r.possible) lines.push(`Renews itself a day before it runs out${until ? `, until your F1 sign-in ends ${until}` : ''}.`);
    else if (r.state === 'stopped') lines.push('Automatic renewal stopped: paste a new token.');
    else if (!r.sessionExpires && r.state === 'idle') lines.push("This token can't renew itself (no F1 session in it).");
    if (r.lastResult) lines.push(`Last try${r.lastAttempt ? ` ${fmtDay.format(new Date(r.lastAttempt))}` : ''}: ${r.lastResult}.`);
    rn.textContent = lines.join(' ');
    rn.className = `hint${r.state === 'stopped' ? ' bad' : ''}`;
  }
  const l = status?.live || {};
  const ago = l.lastMessageAt ? `${Math.round((Date.now() + offset - l.lastMessageAt) / 1000)}s ago` : 'never';
  $('connInfo').textContent = [
    status?.demo ? 'Demo mode' : status?.liveWindow ? 'Session window open' : 'Standby until 45 min before the next session',
    `F1 feed: ${l.status || '—'}`,
    `last data ${ago}`,
    `car positions ${l.positionEnabled ? 'on' : 'off'}`,
    l.lastError ? `note: ${l.lastError}` : '',
  ].filter(Boolean).join(' · ');
}

$('settingsBtn').addEventListener('click', openSettings);
$('sessionsBtn').addEventListener('click', openSessions);
$('sessions').addEventListener('click', (e) => {
  const b = e.target.closest('[data-ses]');
  if (b) { $('sessions').close(); openArchive(b.dataset.ses); return; }
  if (e.target.closest('#sessionsLive')) { $('sessions').close(); homeDismissed = true; dirty = true; if (viewing) backToLive(); }
});
$('nextInfo').addEventListener('click', (e) => { if (e.target.closest('[data-back-live]')) backToLive(); });
$('settings').addEventListener('click', (e) => {
  const pb = e.target.closest('[data-pitshow]');
  if (pb) {
    showPit = pb.dataset.pitshow === '1';
    store.set('showPit', showPit);
    renderPitShow();
    dirty = true;
    return;
  }
  const sb = e.target.closest('[data-spoil]');
  if (sb) {
    spoilerFree = sb.dataset.spoil === '1';
    store.set('spoilerFree', spoilerFree);
    insReset(); homeHtml = ''; rpMarksKey = '';
    renderSpoilState();
    dirty = true;
    return;
  }
  const ib = e.target.closest('[data-ins-style]');
  if (ib) {
    insStyle = ib.dataset.insStyle;
    store.set('insStyle', insStyle);
    insNavKey = ''; insReset(); renderInsStyle(); applyLayout();
    return;
  }
  const wb = e.target.closest('[data-wake]');
  if (wb) {
    wakeMode = wb.dataset.wake;
    store.set('wake', wakeMode);
    updateWake(); // inside the tap, which some browsers require
    return;
  }
  const b = e.target.closest('[data-unit]');
  if (!b) return;
  const [k, v] = b.dataset.unit.split(':');
  units = { ...units, [k]: v };
  store.set('units', units);
  renderUnits();
  insReset();
  dirty = true;
});
$('pitLoss').addEventListener('input', (e) => {
  pitLossManual = Number(e.target.value) < 10 ? 0 : Number(e.target.value); // below 10 s means automatic
  store.set('pitLoss', pitLossManual);
  showPitLoss();
  ghostKey = '';
  dirty = true;
});
$('favSelect').addEventListener('change', (e) => {
  fav = e.target.value;
  store.set('fav', fav);
  teleTla = '';
  store.set('teleTla', '');
  insReset(); radioKey = ''; teleOptsKey = '';
  dirty = true;
});
$('calLinks').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied'; }
  catch { prompt('Copy this link:', b.dataset.copy); }
});
// Tap a row in the timing tower to show that driver's telemetry.
$('tower').addEventListener('click', (e) => {
  if (e.target.closest('[data-ko]')) {
    showKO = !showKO;
    store.set('showKO', showKO);
    dirty = true;
    return;
  }
  const vis = e.target.closest('[data-vis]');
  if (vis) {
    const k = vis.dataset.vis;
    if (mapHidden.has(k)) mapHidden.delete(k); else mapHidden.add(k);
    store.set('mapHidden', [...mapHidden]);
    ghostKey = '';
    dirty = true;
    return;
  }
  const tr = e.target.closest('tr[data-num]');
  if (!tr || !isLive()) return;
  teleTla = tlaOf(tr.dataset.num);
  store.set('teleTla', teleTla);
  dirty = true;
});
$('mapShowAll').addEventListener('click', () => {
  mapHidden.clear();
  store.set('mapHidden', []);
  ghostKey = '';
  dirty = true;
});
$('teleDriver').addEventListener('change', (e) => { teleTla = e.target.value; store.set('teleTla', teleTla); dirty = true; });
$('radioFilter').addEventListener('click', () => { radioMine = !radioMine; store.set('radioMine', radioMine); dirty = true; });
$('radio').addEventListener('click', (e) => {
  const b = e.target.closest('[data-radio]');
  if (!b) return;
  const url = b.dataset.radio;
  if (playing === url) { audio.pause(); playing = null; }
  else { audio.src = url; audio.play().catch(() => { playing = null; radioKey = ''; dirty = true; }); playing = url; }
  radioKey = '';
  dirty = true;
});
$('insCard').addEventListener('click', (e) => {
  const tb = e.target.closest('[data-tab]');
  if (tb) return pickInsTab(tb.dataset.tab);
  const gb = e.target.closest('[data-ins-group]');
  if (gb) return pickInsTab(insGroupLast[gb.dataset.insGroup] || INS.find((v) => v.group === gb.dataset.insGroup).id);
  if (e.target.closest('#insMenuBtn')) return setInsMenu($('insPop').hidden);
});
document.addEventListener('click', (e) => { if (!e.target.closest('#insPop, #insMenuBtn')) setInsMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setInsMenu(false); });
$('grid').addEventListener('click', (e) => {
  if (!e.target.closest('.ins-card')) return;
  const ps = e.target.closest('[data-pace-sort]');
  if (ps) { store.set('paceSort', ps.dataset.paceSort); insReset(); dirty = true; return; }
  const t = e.target.closest('[data-trace-filter],[data-trace-focus],[data-stand],[data-res-kind],[data-speed-sort]');
  if (!t) return;
  if (t.dataset.speedSort) { speedSort = t.dataset.speedSort; store.set('speedSort', speedSort); }
  if (t.dataset.traceFilter != null) { traceFilter = Number(t.dataset.traceFilter); store.set('traceFilter', traceFilter); }
  if (t.dataset.traceFocus != null) traceFocus = traceFocus === t.dataset.traceFocus ? null : t.dataset.traceFocus;
  if (t.dataset.stand) { standTab = t.dataset.stand; store.set('standTab', standTab); }
  if (t.dataset.resKind) { resSel = { ...resSel, kind: t.dataset.resKind }; store.set('resSel', resSel); }
  insReset();
  dirty = true;
});
$('grid').addEventListener('change', (e) => {
  if (!e.target.closest('.ins-card')) return;
  if (e.target.dataset.h2h) {
    e.target.blur(); // picked: the drop-downs may be redrawn again
    h2h = { ...h2h, [e.target.dataset.h2h]: e.target.value };
    if (e.target.dataset.h2h === 'a' && h2h.b === h2h.a) h2h.b = '';
    store.set('h2h', h2h);
    insReset(); dirty = true;
    return;
  }
  if (e.target.id !== 'resRound') return;
  resSel = { ...resSel, round: Number(e.target.value) };
  store.set('resSel', resSel);
  insReset();
  dirty = true;
});
let lastW = window.innerWidth;
window.addEventListener('resize', () => { if (window.innerWidth !== lastW) { lastW = window.innerWidth; insReset(); dirty = true; } });
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-open-settings]')) openSettings();
});
$('delay').addEventListener('input', (e) => { $('delayVal').textContent = fmtDelay(Number(e.target.value)); });
$('delay').addEventListener('change', (e) => setDelay(Number(e.target.value)));
// − and + (half a second a tap), in settings and in the sync window: applied at once.
document.addEventListener('click', (e) => {
  const ds = e.target.closest('[data-delay-step]');
  if (ds) setDelay(delay + Number(ds.dataset.delayStep));
});
function renderPitShow() {
  for (const b of document.querySelectorAll('[data-pitshow]')) b.classList.toggle('on', (b.dataset.pitshow === '1') === showPit);
  $('pitShowState').textContent = showPit ? 'Shown' : 'Hidden';
}
$('gapToggle').addEventListener('click', () => {
  gapMode = gapMode === 'int' ? 'gap' : 'int';
  store.set('gapMode', gapMode);
  dirty = true;
});
// Token changes may need the server's shared secret (F1LIVE_SECRET). Asked for once, then kept in this browser.
function savedSecret() { try { return localStorage.getItem('f1live-secret') || ''; } catch { return ''; } }
async function tokenFetch(opts, url = 'api/token') {
  for (let attempt = 0; attempt < 2; attempt++) {
    const secret = savedSecret();
    const res = await ask(url, { ...opts, headers: { ...(opts.headers || {}), ...(secret ? { 'X-F1Live-Secret': secret } : {}) } });
    if (res.status !== 401 || attempt) return res;
    const open = location.protocol === 'http:' && !/^(localhost|127\.)/.test(location.hostname);
    const typed = prompt(`This dashboard needs its secret for this:${open ? '\n\nThis address is not encrypted, so others on the network could read it. Use the https address if you have one.' : ''}`);
    if (!typed) return res;
    try { localStorage.setItem('f1live-secret', typed.trim()); } catch {}
  }
}
$('tokenSave').addEventListener('click', async () => {
  const msg = $('tokenMsg');
  msg.textContent = 'Saving…';
  try {
    const res = await tokenFetch({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: $('tokenInput').value }) });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error);
    status = j;
    $('tokenInput').value = '';
    msg.textContent = 'Saved — reconnecting to the feed.';
    renderSettings();
  } catch (e) { msg.textContent = e.message; }
});
$('tokenRenewBtn').addEventListener('click', async () => {
  const msg = $('tokenMsg');
  msg.textContent = 'Asking F1 for a new token…';
  try {
    const res = await tokenFetch({ method: 'POST' }, 'api/token/renew');
    const j = await res.json();
    if (j.status) status = j.status;
    msg.textContent = j.result || j.error || `HTTP ${res.status}`;
    renderSettings();
  } catch (e) { msg.textContent = e.message; }
});
$('tokenClear').addEventListener('click', async () => {
  const res = await tokenFetch({ method: 'DELETE' });
  const j = await res.json();
  if (!res.ok) { $('tokenMsg').textContent = j.error; return; }
  status = j;
  $('tokenMsg').textContent = 'Removed.';
  renderSettings();
});

// ---------- keep the screen awake ----------
// Screen Wake Lock API: works over HTTPS in current Safari (iOS 16.4+) and Chrome. The browser
// drops the lock when the page is hidden, so it's taken again when the page comes back.
let wakeLock = null, wakeBusy = false, wakeErr = '';
const wakeSupported = () => 'wakeLock' in navigator;
async function updateWake() {
  if (!wakeSupported() || wakeBusy) return;
  const want = document.visibilityState === 'visible' && (wakeMode === 'always' || (wakeMode === 'live' && isLive()));
  wakeBusy = true;
  try {
    if (want && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeErr = '';
      wakeLock.addEventListener('release', () => { wakeLock = null; renderWakeState(); });
    } else if (!want && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch (e) {
    wakeErr = e.message || 'refused';
  } finally {
    wakeBusy = false;
    renderWakeState();
  }
}
function renderSpoilState() {
  for (const b of document.querySelectorAll('[data-spoil]')) b.classList.toggle('on', (b.dataset.spoil === '1') === spoilerFree);
  const n = unseen().length;
  $('spoilState').textContent = !spoilerFree ? 'Off' : `Hiding ${n} session${n === 1 ? '' : 's'}`;
}
const INS_STYLE_NAMES = { tabs: 'Tabs', menu: 'Menu', rail: 'Sidebar', groups: 'Groups', cards: 'Cards' };
function renderInsStyle() {
  document.body.dataset.ins = insStyleNow();
  for (const b of document.querySelectorAll('[data-ins-style]')) b.classList.toggle('on', b.dataset.insStyle === insStyle);
  $('insStyleState').textContent = (INS_STYLE_NAMES[insStyle] || '') + (beta() ? ' · Standard view only (Beta uses cards)' : '');
}
function renderWakeState() {
  for (const b of document.querySelectorAll('[data-wake]')) b.classList.toggle('on', b.dataset.wake === wakeMode);
  const el = $('wakeState');
  if (!el) return;
  if (!wakeSupported()) { el.textContent = window.isSecureContext ? 'Not supported by this browser' : 'Needs the https:// address'; el.className = 'warn'; }
  else if (wakeErr) { el.textContent = `Not allowed (${wakeErr})`; el.className = 'warn'; }
  else if (wakeLock) { el.textContent = 'On now'; el.className = 'ok'; }
  else { el.textContent = wakeMode === 'off' ? 'Off' : wakeMode === 'live' ? 'Waiting for a session' : 'Off'; el.className = ''; }
}
document.addEventListener('visibilitychange', updateWake);
document.addEventListener('pointerdown', () => { if (!wakeLock) updateWake(); }, { passive: true }); // some browsers need a tap first
setInterval(updateWake, 5000); // follows sessions starting and ending

// ---------- your own layout ----------
// Cards sit in 1–5 columns that stack independently. They can be moved up and down, to the
// next column and hidden. Wide and narrow screens keep separate layouts, saved in this browser.
const CARDS = {
  towerCard: 'Timing', insCard: 'Insights', mapCard: 'Track map', teleCard: 'Telemetry',
  rcCard: 'Race control', radioCard: 'Team radio', weekendCard: 'Next race weekend', strategyCard: 'Race strategy',
  ...Object.fromEntries(INS.map((v) => [`ins-${v.id}`, v.label])),
};
// Cards only a profile can show; the usual layouts don't know them.
const PROFILE_ONLY = ['strategyCard'];
const cardIds = () => Object.keys(CARDS).filter((id) => profile() || !PROFILE_ONLY.includes(id));
const MAX_COLS = 5;
const INS_IDS = INS.map((v) => `ins-${v.id}`);
// With the "Cards" insights style, these start out shown; the others are one tap away.
const INS_HIDDEN = ['positions', 'pits', 'pace', 'speeds', 'h2h', 'results'].map((id) => `ins-${id}`);
const DEFAULT_WIDE = { cols: [['towerCard', 'insCard', ...INS_IDS], ['mapCard', 'teleCard', 'rcCard', 'radioCard', 'weekendCard']], hidden: INS_HIDDEN };
const DEFAULT_NARROW = { cols: [['towerCard', 'mapCard', 'teleCard', 'rcCard', 'radioCard', 'insCard', ...INS_IDS, 'weekendCard']], hidden: INS_HIDDEN };
// Beta has its own layouts, so arranging there leaves the Standard view as it was. Cards that
// don't apply to the session hide by themselves, so nothing starts out hidden.
const DEFAULT_WIDE_BETA = { cols: [['towerCard', 'ins-strategy', 'ins-trace', 'ins-positions', 'ins-battles', 'ins-h2h', 'ins-pace', 'insCard'],
  ['mapCard', 'teleCard', 'rcCard', 'radioCard', 'ins-pits', 'ins-overtakes', 'ins-speeds', 'ins-standings', 'ins-results', 'weekendCard']], hidden: [] };
const DEFAULT_NARROW_BETA = { cols: [['towerCard', 'mapCard', 'teleCard', 'rcCard', 'radioCard', 'ins-strategy', 'ins-battles', 'ins-trace', 'ins-positions',
  'ins-pits', 'ins-overtakes', 'ins-pace', 'ins-h2h', 'ins-speeds', 'ins-standings', 'ins-results', 'weekendCard', 'insCard']], hidden: [] };
// A card missing from a layout has no place on the page and stops arranging halfway.
for (const d of [DEFAULT_WIDE_BETA, DEFAULT_NARROW_BETA]) d.cols[d.cols.length - 1].push(...Object.keys(CARDS).filter((id) => !PROFILE_ONLY.includes(id) && !d.cols.flat().includes(id)));
const narrowMQ = window.matchMedia('(max-width: 980px)');
let editing = false;
let cardHeights = {}; // measured before arranging, when the cards are collapsed to title bars
const layoutKey = () => (narrowMQ.matches ? 'layoutNarrow' : 'layoutWide') + (beta() ? 'Beta' : '');
// Only one of the insights card and the per-view cards is in use at a time.
const cardInUse = (id) => (id === 'insCard' ? insStyleNow() !== 'cards' : id.startsWith('ins-') ? insStyleNow() === 'cards' : true);

// Saved per screen size as { n, byCols: { 2: layout, 3: layout, … } }: every column count keeps
// its own arrangement, so going 2 → 3 → 2 brings the 2-column layout back as it was.
function getSaved() {
  const saved = store.get(layoutKey(), null);
  if (!saved) return { n: 0, byCols: {} };
  if (saved.byCols) return saved;
  // Saved before each column count had its own layout: { cols, hidden } or { main, side }.
  const n = Array.isArray(saved.cols) ? saved.cols.length : narrowMQ.matches ? 1 : 2;
  return { n, byCols: { [n]: saved } };
}
const defaultLayout = () => clone(beta() ? (narrowMQ.matches ? DEFAULT_NARROW_BETA : DEFAULT_WIDE_BETA) : (narrowMQ.matches ? DEFAULT_NARROW : DEFAULT_WIDE));

function getLayout(n) {
  if (profile()) return profileLayout(n);
  const all = getSaved();
  const want = n || all.n;
  const saved = all.byCols[want];
  if (!saved) {
    const def = defaultLayout();
    return !want || want === def.cols.length ? def : spread(def, want);
  }
  return normalize(saved);
}

// The profile's layout for this screen, with any card it doesn't mention at the end, hidden.
function profileLayout(n) {
  const g = profiles.grid(narrowMQ.matches), ids = cardIds(), had = new Set();
  const cols = g.cols.map((c) => c.filter((id) => ids.includes(id) && !had.has(id) && had.add(id)));
  const rest = ids.filter((id) => !had.has(id));
  cols[cols.length - 1].push(...rest);
  const L = { cols, hidden: [...g.hidden, ...rest], widths: cols.map((_, i) => g.widths?.[i] || 1), size: { ...g.size } };
  return n && n !== cols.length ? { ...L, ...spread(L, n), widths: Array.from({ length: n }, (_, i) => L.widths[i] || 1) } : L;
}

function normalize(saved) {
  const def = defaultLayout();
  const ids = cardIds();
  const seen = new Set();
  const keep = (arr) => (arr || []).filter((id) => ids.includes(id) && !seen.has(id) && seen.add(id));
  // Layouts saved before columns could be chosen have { main, side }.
  const raw = Array.isArray(saved.cols) ? saved.cols : [saved.main, ...(narrowMQ.matches ? [] : [saved.side])];
  let cols = raw.slice(0, MAX_COLS).map(keep);
  if (!Array.isArray(saved.cols) && narrowMQ.matches) cols[0].push(...keep(saved.side));
  if (!cols.length) cols = [[]];
  const L = { cols, hidden: (saved.hidden || []).filter((id) => ids.includes(id)) };
  // Cards added in a later version go where the default puts them: the per-view insights
  // cards right after the insights card, the rest in the same column as by default.
  const fresh = ids.filter((id) => !seen.has(id));
  const freshIns = fresh.filter((id) => INS_IDS.includes(id));
  if (freshIns.length) {
    const c = L.cols.find((col) => col.includes('insCard')) || L.cols[0];
    c.splice(c.includes('insCard') ? c.indexOf('insCard') + 1 : c.length, 0, ...freshIns);
  }
  for (const id of fresh) {
    if (def.hidden.includes(id) && !L.hidden.includes(id)) L.hidden.push(id);
    if (INS_IDS.includes(id)) continue;
    const ci = def.cols.findIndex((col) => col.includes(id));
    L.cols[Math.min(Math.max(ci, 0), L.cols.length - 1)].push(id);
  }
  return L;
}

function gridColumns(n, widths) {
  if (widths) return widths.map((w) => `minmax(0, ${w}fr)`).join(' ');
  // The first column holds the timing tower by default, so it gets a bit more room.
  if (n === 1) return 'minmax(0, 1fr)';
  if (n === 2) return 'minmax(0, 1.45fr) minmax(320px, 1fr)';
  return `minmax(0, 1.25fr) repeat(${n - 1}, minmax(0, 1fr))`;
}

function applyLayout() {
  const L = getLayout();
  const grid = $('grid');
  const n = L.cols.length;
  if (!profile()) for (const id of PROFILE_ONLY) $(id).classList.add('user-hidden');
  applyDensity();
  let colEls = [...grid.querySelectorAll(':scope > .col')];
  while (colEls.length < n) { const c = document.createElement('div'); c.className = 'col'; grid.append(c); colEls.push(c); }
  colEls.forEach((c, i) => { c.hidden = i >= n; });
  grid.style.setProperty('--grid-cols', gridColumns(n, L.widths));
  grid.style.setProperty('--grid-max', L.widths ? 'none' : n <= 2 ? '1600px' : `${Math.max(1600, n * 520)}px`);
  grid.dataset.cols = String(n);
  L.cols.forEach((ids, ci) => ids.forEach((id, i) => {
    const el = $(id);
    if (el.parentElement !== colEls[ci]) colEls[ci].append(el);
    el.style.order = String(ci * 100 + i); // keeps column order when a phone flattens the grid
    const hidden = L.hidden.includes(id), size = L.size?.[id];
    if (size && size !== 'auto') el.dataset.size = size; else delete el.dataset.size;
    el.classList.toggle('user-hidden', hidden && !editing);
    el.classList.toggle('edit-hidden', hidden && editing);
    el.classList.toggle('folded', beta() && folded.has(id) && !editing);
    const fb = el.querySelector(':scope > .card-head > .fold-btn');
    if (fb) fb.setAttribute('aria-expanded', String(!folded.has(id)));
  }));
  layoutHidden = new Set(L.hidden);
  sessionNoteKey = null;
  for (const b of document.querySelectorAll('#layoutCols [data-cols]')) {
    b.classList.toggle('on', Number(b.dataset.cols) === n);
    b.classList.toggle('saved', !profile() && Boolean(getSaved().byCols[b.dataset.cols]));
  }
  if (editing) renderLayoutHint();
  if (editing) renderLayoutControls(L);
  insReset(); // chart widths may have changed
  dirty = true;
}

// Text and row size of a profile. "Large" is for reading from a sofa: the whole grid is scaled to the
// screen, and the timing rows share its height, so the full order fits without scrolling.
function applyDensity() {
  const p = profile(), d = p?.options.density || 'normal', slim = p?.options.header === 'slim';
  document.body.dataset.density = d;
  document.body.dataset.header = slim ? 'slim' : 'full';
  document.body.dataset.profile = p ? p.base : '';
  const zoom = d === 'large' ? Math.min(3, Math.max(1.15, Math.min(window.innerWidth / 1280, window.innerHeight / 620))) : 1;
  const grid = $('grid');
  grid.style.setProperty('--zoom', zoom.toFixed(3));
  // From the top of the grid down: the replay bar takes its share when it's there.
  const above = grid.getBoundingClientRect().top + window.scrollY || document.querySelector('.top').offsetHeight;
  const cars = sizedFor.cars = carCount(), room = window.innerHeight - above;
  sizedFor.above = Boolean(replay);
  grid.style.setProperty('--row', `${Math.max(24, Math.min(38, Math.floor((room / zoom - 32 - 72) / cars)))}px`);
  grid.style.setProperty('--half', `${Math.floor((room - 48 * zoom) / 2)}px`);
}
const sizedFor = { cars: 0, above: false };
const carCount = () => Math.max(20, Object.keys(state.TimingData?.Lines || {}).length);
const fitDensity = () => { if (profile()?.options.density === 'large' && (sizedFor.cars !== carCount() || sizedFor.above !== Boolean(replay))) applyDensity(); };

function saveLayout(L) {
  if (profile()) { profiles.setGrid(narrowMQ.matches, { cols: L.cols, hidden: L.hidden, widths: L.widths, size: L.size }); applyLayout(); return; }
  const all = getSaved();
  const n = L.cols.length;
  store.set(layoutKey(), { n, byCols: { ...all.byCols, [n]: L } });
  applyLayout();
}

// Switch column count: use the layout saved for that count, or make one from the current
// layout the first time.
function setColumns(n) {
  const L = getLayout();
  if (L.cols.length === n) return;
  if (profile()) return saveLayout(getLayout(n));
  const all = getSaved();
  if (all.byCols[n]) {
    store.set(layoutKey(), { ...all, n });
    applyLayout();
  } else saveLayout(spread(L, n));
}

// Spread a layout over n columns: keep the reading order, and fill columns so they end up
// about the same height (each card goes to the shortest column so far).
function spread(L, n) {
  const order = L.cols.flat();
  const cols = Array.from({ length: n }, () => []);
  const h = new Array(n).fill(0);
  let last = 0;
  for (const id of order) {
    // Hidden cards and cards not in use stay next to the card they followed.
    const used = cardInUse(id) && !L.hidden.includes(id);
    const ci = used ? h.indexOf(Math.min(...h)) : last;
    cols[ci].push(id);
    if (used) { h[ci] += (cardHeights[id] || 200) + 16; last = ci; }
  }
  return { cols, hidden: [...L.hidden] };
}

function renderLayoutControls(L) {
  const n = L.cols.length;
  renderWidths(L);
  for (const id of cardIds()) {
    const el = $(id);
    let ctl = el.querySelector(':scope > .lay-ctl');
    if (!ctl) {
      ctl = document.createElement('div');
      ctl.className = 'lay-ctl';
      el.prepend(ctl);
    }
    const ci = L.cols.findIndex((c) => c.includes(id));
    const col = L.cols[ci].filter(cardInUse);
    const i = col.indexOf(id);
    const hidden = L.hidden.includes(id);
    const b = (act, label, text, disabled) => `<button type="button" class="lay-btn" data-lay="${act}" data-card="${id}" aria-label="${esc(label)}" title="${esc(label)}"${disabled ? ' disabled' : ''}>${text}</button>`;
    const name = `<span class="lay-name">${INS_IDS.includes(id) ? '<span class="muted">Insights · </span>' : ''}${esc(CARDS[id])}${hidden ? ' <span class="lay-tag">Hidden</span>' : ''}${id === 'teleCard' ? ' <span class="muted">· live only</span>' : ''}${beta() && WHEN_NOTE[INS.find((v) => `ins-${v.id}` === id)?.when] ? ` <span class="muted">· ${WHEN_NOTE[INS.find((v) => `ins-${v.id}` === id).when]}</span>` : ''}</span>`;
    if (beta()) {
      // Beta: drag the grip (or the bar, with a mouse) to move a card; the eye hides or shows it.
      ctl.innerHTML = `<button type="button" class="lay-grip" data-grip="${id}" aria-label="Move ${esc(CARDS[id])}: drag, or use the arrow keys" title="Drag to move">${GRIP_SVG}</button>
        ${name}
        ${L.size ? `<select class="sel lay-size" data-size-of="${id}" aria-label="Height of ${esc(CARDS[id])}" title="Height">${SIZES.map(([v, l]) => `<option value="${v}"${(L.size[id] || 'auto') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>` : ''}
        <button type="button" class="lay-eye${hidden ? ' off' : ''}" data-lay="hide" data-card="${id}" aria-pressed="${hidden}" aria-label="${hidden ? 'Show' : 'Hide'} ${esc(CARDS[id])}" title="${hidden ? 'Hidden · tap to show' : 'Shown · tap to hide'}">${hidden ? EYE_OFF_SVG : EYE_SVG}</button>`;
      continue;
    }
    ctl.innerHTML = `<span class="lay-name">${INS_IDS.includes(id) ? '<span class="muted">Insights · </span>' : ''}${esc(CARDS[id])}${hidden ? ' <span class="lay-tag">Hidden</span>' : ''}${id === 'teleCard' ? ' <span class="muted">· live only</span>' : ''}${beta() && WHEN_NOTE[INS.find((v) => `ins-${v.id}` === id)?.when] ? ` <span class="muted">· ${WHEN_NOTE[INS.find((v) => `ins-${v.id}` === id).when]}</span>` : ''}</span>
      <span class="lay-btns">
        ${b('up', `Move ${CARDS[id]} up`, '↑', i === 0)}
        ${b('down', `Move ${CARDS[id]} down`, '↓', i === col.length - 1)}
        ${n > 1 ? b('left', `Move ${CARDS[id]} one column left`, '←', ci === 0) : ''}
        ${n > 1 ? b('right', `Move ${CARDS[id]} one column right`, '→', ci === n - 1) : ''}
        ${b('hide', hidden ? `Show ${CARDS[id]}` : `Hide ${CARDS[id]}`, hidden ? 'Show' : 'Hide')}
      </span>`;
  }
}

const SIZES = [['auto', 'Auto'], ['s', 'S'], ['m', 'M'], ['l', 'L'], ['xl', 'XL']];
// Column widths against each other, 1 to 4 (profiles, two columns or more).
function renderWidths(L) {
  const el = $('layoutWidths'), on = Boolean(L.widths) && L.cols.length > 1;
  el.hidden = !on;
  if (!on) return;
  el.innerHTML = `<span class="muted">Widths</span>${L.widths.map((w, i) => `<span class="lw" role="group" aria-label="Width of column ${i + 1}"><button type="button" data-width="${i},-1" aria-label="Column ${i + 1} narrower"${w <= 1 ? ' disabled' : ''}>−</button><b>${w}</b><button type="button" data-width="${i},1" aria-label="Column ${i + 1} wider"${w >= 4 ? ' disabled' : ''}>+</button></span>`).join('')}`;
}
$('layoutWidths').addEventListener('click', (e) => {
  const b = e.target.closest('[data-width]');
  if (!b) return;
  const [i, by] = b.dataset.width.split(',').map(Number), L = getLayout();
  L.widths[i] = Math.min(4, Math.max(1, L.widths[i] + by));
  saveLayout(L);
  $('layoutWidths').querySelector(`[data-width="${i},${by}"]`)?.focus();
});
$('grid').addEventListener('change', (e) => {
  const id = e.target.dataset?.sizeOf;
  if (!id) return;
  const L = getLayout();
  L.size[id] = e.target.value;
  saveLayout(L);
});

function layoutAction(act, id) {
  const L = getLayout();
  const ci = L.cols.findIndex((c) => c.includes(id));
  const arr = L.cols[ci];
  const i = arr.indexOf(id);
  // Up and down skip cards that aren't in use with the current insights style.
  const step = (dir) => { let j = i + dir; while (j >= 0 && j < arr.length && !cardInUse(arr[j])) j += dir; return j; };
  if (act === 'up' || act === 'down') {
    const j = step(act === 'up' ? -1 : 1);
    if (j >= 0 && j < arr.length) { arr.splice(i, 1); arr.splice(j, 0, id); }
  } else if (act === 'left' || act === 'right') {
    const to = L.cols[ci + (act === 'left' ? -1 : 1)];
    if (to) { const pos = arr.filter(cardInUse).indexOf(id); arr.splice(i, 1); insertAtVisible(to, id, pos); }
  } else if (act === 'hide') L.hidden = L.hidden.includes(id) ? L.hidden.filter((x) => x !== id) : [...L.hidden, id];
  saveLayout(L);
  // Keep the moved card in view.
  $(id).scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
// Put a card at the same height in another column, counting only the cards in use there.
function insertAtVisible(arr, id, pos) {
  let seenUsed = 0;
  for (let k = 0; k < arr.length; k++) {
    if (!cardInUse(arr[k])) continue;
    if (seenUsed === pos) { arr.splice(k, 0, id); return; }
    seenUsed++;
  }
  arr.push(id);
}

function renderLayoutHint() {
  const n = getLayout().cols.length;
  $('layoutHint').textContent = `· ${profile() ? `${profile().name} · ` : ''}${narrowMQ.matches ? 'this screen size' : 'wide screens'} · ${n} column${n > 1 ? 's' : ''}`;
  $('layoutReset').title = `Reset the ${n}-column layout`;
}
const GRIP_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><circle cx="9" cy="6" r="1.7"/><circle cx="15" cy="6" r="1.7"/><circle cx="9" cy="12" r="1.7"/><circle cx="15" cy="12" r="1.7"/><circle cx="9" cy="18" r="1.7"/><circle cx="15" cy="18" r="1.7"/></svg>';
const EYE_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.9 3.8M6.6 6.6C3.7 8.5 2 12 2 12s3.6 7 10 7c1.9 0 3.6-.6 5-1.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m3 3 18 18"/></svg>';

// ---- Beta: drag and drop while arranging ----
// Pointer events rather than the browser's drag and drop, so a finger on an iPad works as
// well as a mouse. Where the card will land is worked out from the cards on screen: the
// nearest one decides the column, and above or below its middle decides the place.
let drag = null;
function dropTarget(x, y) {
  const L = getLayout();
  let best = null;
  L.cols.forEach((col, ci) => col.filter((id) => cardInUse(id) && id !== drag.id).forEach((id, pos) => {
    const r = $(id).getBoundingClientRect();
    if (!r.width) return;
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const d = dx * 4 + dy; // being in the right column matters most
    if (!best || d < best.d) best = { d, ci, pos: y > r.top + r.height / 2 ? pos + 1 : pos, r, after: y > r.top + r.height / 2 };
  }));
  // An empty column under the pointer takes the card at the top.
  const colEls = [...$('grid').querySelectorAll(':scope > .col:not([hidden])')];
  colEls.forEach((c, ci) => {
    const r = c.getBoundingClientRect();
    if (r.width && x >= r.left && x <= r.right && !L.cols[ci]?.some((id) => cardInUse(id) && id !== drag.id)) {
      best = { d: 0, ci, pos: 0, r: { left: r.left, width: r.width, top: r.top + 8, bottom: r.top + 8, height: 0 }, after: false, empty: true };
    }
  });
  return best;
}
function dragMove(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  if (!drag.active) {
    if (Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 5) return;
    drag.active = true;
    drag.card.classList.add('dragging');
    drag.ghost = Object.assign(document.createElement('div'), { className: 'drag-ghost', textContent: CARDS[drag.id] });
    drag.line = Object.assign(document.createElement('div'), { className: 'drop-line' });
    document.body.append(drag.ghost, drag.line);
    document.body.classList.add('drag-on');
  }
  e.preventDefault();
  drag.ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY - 18}px)`;
  const t = dropTarget(e.clientX, e.clientY);
  drag.target = t;
  if (t) {
    const yLine = t.empty ? t.r.top : t.after ? t.r.bottom + 8 : t.r.top - 8;
    Object.assign(drag.line.style, { left: `${t.r.left}px`, width: `${t.r.width}px`, top: `${yLine - 2}px`, display: 'block' });
  } else drag.line.style.display = 'none';
  // Scroll when dragging near the top or bottom of the screen.
  const edge = 70;
  if (e.clientY < edge) window.scrollBy(0, -Math.ceil((edge - e.clientY) / 4));
  else if (e.clientY > innerHeight - edge) window.scrollBy(0, Math.ceil((e.clientY - innerHeight + edge) / 4));
}
function dragEnd(e, cancel) {
  if (!drag || (e && e.pointerId !== drag.pointerId)) return;
  const d = drag;
  drag = null;
  d.card.classList.remove('dragging');
  d.ghost?.remove();
  d.line?.remove();
  document.body.classList.remove('drag-on');
  if (cancel || !d.active || !d.target) return;
  const L = getLayout();
  const from = L.cols.find((c) => c.includes(d.id));
  from.splice(from.indexOf(d.id), 1);
  insertAtVisible(L.cols[d.target.ci], d.id, d.target.pos);
  saveLayout(L);
}
$('grid').addEventListener('pointerdown', (e) => {
  if (!editing || !beta() || drag || e.button > 0) return;
  const grip = e.target.closest('.lay-grip');
  // With a mouse the whole bar can be dragged; on touch only the grip, so the page still scrolls.
  const bar = e.pointerType === 'mouse' && !e.target.closest('button') && e.target.closest('.lay-ctl');
  if (!grip && !bar) return;
  const card = (grip || bar).closest('.card');
  drag = { id: card.id, card, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, active: false };
  e.preventDefault();
  try { (grip || bar).setPointerCapture(e.pointerId); } catch {}
});
document.addEventListener('pointermove', dragMove, { passive: false });
document.addEventListener('pointerup', (e) => dragEnd(e, false));
document.addEventListener('pointercancel', (e) => dragEnd(e, true));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && drag) dragEnd(null, true); });
// Arrow keys on a focused grip move the card too.
$('grid').addEventListener('keydown', (e) => {
  const grip = e.target.closest('.lay-grip');
  const act = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
  if (!grip || !act) return;
  e.preventDefault();
  const id = grip.dataset.grip;
  layoutAction(act, id);
  $(id).querySelector('.lay-grip')?.focus();
});

function setEditing(on, save = true) {
  if (on) cardHeights = Object.fromEntries(cardIds().map((id) => [id, $(id).offsetHeight]));
  if (profile() && on !== editing) { if (on) profiles.begin(); else profiles.end(save); }
  editing = on;
  document.body.classList.toggle('editing', on);
  $('layoutCancel').hidden = !on || !profile();
  $('layoutBar').hidden = !on;
  $('layoutBtn').classList.toggle('on', on);
  renderLayoutHint();
  if (!on) for (const c of document.querySelectorAll('.lay-ctl')) c.remove();
  applyLayout();
}

$('layoutCols').innerHTML = Array.from({ length: MAX_COLS }, (_, i) =>
  `<button type="button" class="chip-btn" data-cols="${i + 1}" aria-label="${i + 1} column${i ? 's' : ''}">${i + 1}</button>`).join('');
$('layoutCols').addEventListener('click', (e) => { const b = e.target.closest('[data-cols]'); if (b) setColumns(Number(b.dataset.cols)); });
// Beta: a fold button on every card (folds it to its title bar), and the "how this works" panels.
const FOLD_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><path d="m6 9 6 6 6-6"/></svg>';
for (const id of Object.keys(CARDS)) {
  const head = $(id).querySelector(':scope > .card-head');
  if (!head) continue;
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'fold-btn';
  b.dataset.fold = id;
  b.title = 'Fold or unfold this card';
  b.setAttribute('aria-label', `Fold ${CARDS[id]}`);
  b.innerHTML = FOLD_SVG;
  head.append(b);
}
$('grid').addEventListener('click', (e) => {
  const fb = e.target.closest('[data-fold]');
  if (fb) {
    const id = fb.dataset.fold;
    folded.has(id) ? folded.delete(id) : folded.add(id);
    store.set('foldedCards', [...folded]);
    applyLayout();
    return;
  }
  const hb = e.target.closest('[data-help]');
  if (hb) {
    const id = hb.dataset.help;
    const open = !helpOpen.has(id);
    open ? helpOpen.add(id) : helpOpen.delete(id);
    store.set('insHelpOpen', [...helpOpen]);
    hb.classList.toggle('on', open);
    hb.setAttribute('aria-expanded', String(open));
    $(`ins-${id}`).querySelector('.ins-help').hidden = !open;
  }
});

// Standard / Beta switch in the header.
function renderViewBtn() {
  const b = $('viewBtn');
  b.hidden = Boolean(profile()); // the profile says how it looks; the view menu has the way back
  b.setAttribute('aria-pressed', String(beta()));
  b.classList.toggle('on', beta());
  b.title = beta() ? 'You are on the Beta view. Tap to go back to Standard.' : 'Try the Beta view (remembered in this browser tab)';
}
$('viewBtn').addEventListener('click', () => setViewMode(viewMode === 'beta' ? 'standard' : 'beta'));
function setViewMode(mode) {
  if (editing) setEditing(false);
  viewMode = mode;
  try { sessionStorage.setItem('f1live-view', viewMode); } catch {}
  viewChanged();
  window.scrollTo({ top: 0 });
}
// Another view or profile: everything about how the cards look follows.
function viewChanged() {
  document.body.dataset.view = beta() ? 'beta' : 'standard';
  renderViewBtn();
  insNavKey = '';
  renderInsStyle();
  if (editing) for (const c of document.querySelectorAll('.lay-ctl')) c.remove();
  applyLayout();
}

$('layoutBtn').addEventListener('click', () => setEditing(!editing));
$('layoutDone').addEventListener('click', () => setEditing(false));
$('layoutCancel').addEventListener('click', () => setEditing(false, false));
$('layoutReset').addEventListener('click', () => {
  if (profile()) { profiles.setGrid(narrowMQ.matches, clone(profiles.fresh(narrowMQ.matches))); applyLayout(); return; }
  const all = getSaved();
  const n = getLayout().cols.length;
  const byCols = { ...all.byCols };
  delete byCols[n];
  store.set(layoutKey(), { n, byCols });
  applyLayout();
});
$('grid').addEventListener('click', (e) => {
  const b = e.target.closest('[data-lay]');
  if (b) { e.stopPropagation(); layoutAction(b.dataset.lay, b.dataset.card); }
}, true);
narrowMQ.addEventListener('change', () => { if (editing) for (const c of document.querySelectorAll('.lay-ctl')) c.remove(); applyLayout(); });
profiles = createProfiles({ esc, store, clone, toast: (t) => alerts.toast(t) }, {
  menu: $('profileMenu'), btn: $('profileBtn'), dialog: $('profileDlg'), onChange: viewChanged, arrange: () => { if (page !== 'live') nav.go('live'); setEditing(true); },
  viewMode: () => viewMode, setViewMode,
  // A new profile starts as the page looks now, on both kinds of screen.
  currentLayout: () => {
    const L = getLayout(), key = narrowMQ.matches ? 'narrow' : 'wide', other = key === 'wide' ? 'narrow' : 'wide';
    const def = builtinProfile('custom').layout;
    const cards = insStyleNow() === 'cards', off = cards ? ['insCard'] : INS_IDS;
    return { layout: { [key]: { cols: L.cols, hidden: [...new Set([...L.hidden, ...off])], widths: L.cols.length === 2 ? [3, 2] : L.cols.map(() => 1) }, [other]: def[other] }, options: { density: 'normal', header: 'full', insights: cards ? 'cards' : 'tabs' } };
  },
});
viewChanged();
window.addEventListener('resize', () => { if (profile()) applyDensity(); });

// ---------- views: Live, Compare, Strategy, History ----------
// The other views are modules of their own. They get this object instead of reaching into the page:
// what's on screen (state and history, already behind the delay or the replay), the spoiler rules,
// and the few helpers that keep them looking and reading the same.
const ctx = {
  $, esc, store, getJson, send: tokenFetch, touch: () => { dirty = true; }, clone,
  get state() { return state; }, get viewing() { return viewing; }, get replay() { return replay; }, get status() { return status; },
  get sessions() { return sessionList; }, get epoch() { return epoch; }, get listFailed() { return listFailed; }, get standings() { return standings; }, get fav() { return fav; }, get page() { return page; }, get delay() { return delay; },
  wantSessions: () => wantSessionList(), openSession: (id) => { if (viewing?.id === id) nav.go('live'); else openArchive(id); }, openSessions,
  opening: () => (fetching ? {} : !viewing || !replay ? null : replay.error ? { error: replay.error } : replay.loading || replay.start == null || replay.atEnd ? {} : null),
  openAgain: () => { if (replay && !replay.loading) replayInit(replay.toEnd); },
  openReview: (id) => nav.go('strategy', { session: id, params: { at: 'end' } }),
  shownNow, shownHist, liveNow: () => Date.now() + offset - delay * 1000, toast: (t) => alerts.toast(t), hasSession, isLive, isRace: isRaceSession, sessionType, sessionName, sessionOver, runningOrder, qInfo,
  sessionKey: () => sessionKey(state), pitLossManual: () => pitLossManual,
  // A colour from the server, for a style attribute: six digits or nothing.
  hex: (c, other = 'var(--line)') => (/^#?[0-9a-f]{6}$/i.test(c || '') ? `#${c.replace('#', '')}` : other),
  tlaOf, colorOf, numOfTla, favNum, dashedSet, drivers: DL,
  unseen, hiddenSession, secretSession, spoilerHold,
  // Might something that isn't in the list be a session that just ended?
  listStale: () => spoilerFree && !status?.demo && !listWaived && !listFresh, spoilerCover, coverFor,
  // The session that is on, as far as this screen has got: a server answer about it would run ahead.
  // Where what's on screen comes from: the label the views put on it.
  source: () => (status?.demo && !viewing ? 'demo' : viewing ? (replay && !replay.atEnd ? 'replay' : 'recorded') : sessionOver() ? 'recorded' : 'live'),
  runningKey: () => (!viewing && hasSession() && !sessionOver() ? sessionKey(state) : null), listUnknown, oneCover, sesLabel, weekendLabel,
  fmtDay, fmtTime, fmtTimeSec, fmtLap,
  // A lap time on a scale: a tenth at least, and as many digits as its steps need.
  lapTick: (v, digits) => { const t = fmtLap(v); return t.slice(0, t.length - 3 + Math.min(3, Math.max(1, digits))); }, parseLap, fmtDelay, speedVal, speedUnit, tempStr, tyreChip, stopText, traceBands,
  showTip, hideTip, chartReg, reduced: () => window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  sync: (p) => nav.sync(p), go: (v, o) => nav.go(v, o),
};
let page = 'live';
const stratCard = createStrategy(ctx, $('strategyBody'), { card: true });
tipsIn($('strategyBody'));
const renderStratCard = () => { const c = $('strategyCard').classList; if (!editing && !c.contains('user-hidden') && !c.contains('folded')) stratCard.render(); };
const pages = { compare: createCompare(ctx, $('page-compare')), strategy: createStrategy(ctx, $('page-strategy')), history: createHistory(ctx, $('page-history')) };
function applyRoute(r, why) {
  const from = page;
  if (editing && r.view !== 'live') setEditing(false);
  page = r.view;
  document.body.dataset.page = page;
  for (const [v, x] of Object.entries(pages)) {
    $(`page-${v}`).hidden = v !== page;
    if (v === from && v !== page) x.hide?.();
  }
  hideTip();
  if (page === 'live' || page === 'strategy') {
    // Looking back (from History): to the end of the recording. Once: the address doesn't keep it.
    const end = r.params.get('at') === 'end';
    if (r.session && r.session !== viewing?.id) openArchive(r.session, end);
    else if (end) { nav.sync(''); if (replay?.end && !secretSession(replay.id)) replaySeek(replay.end); }
    else if (!r.session && why === 'back' && viewing) backToLive();
  }
  if (page === 'live') insReset(); // drawn for the width the cards had
  else pages[page].show(r.params, why);
  dirty = true;
}
const alerts = createAlerts(ctx, { btn: $('alertsBtn'), count: $('alertsCount'), dialog: $('alertsDlg'), toasts: $('toasts') });
const nav = createNav({ el: $('views'), session: () => viewing?.id || null, apply: applyRoute });
// Hover and touch for the charts in these views, as in the cards.
for (const v of Object.keys(pages)) tipsIn($(`page-${v}`));

// ---------- loop ----------
// Each part renders on its own: an error in one card is reported and the rest keep updating.
// The live cards only draw while the live screen shows; another view draws itself instead.
const onLive = (fn) => () => { if (page === 'live') fn(); };
const PARTS = [
  ['front page', renderHome], ['header', renderHeader], ['header', renderNext],
  ...[['next race weekend', renderWeekend], ['timing', renderTower],
    ['track map', renderMap], ['telemetry', renderTele], ['race control', renderRC], ['penalties', renderPenalties], ['deleted laps', renderDeleted], ['team radio', renderRadio],
    ['insights', renderInsights], ['race strategy', renderStratCard]].map(([n, fn]) => [n, onLive(fn)]),
  ...Object.entries(pages).map(([v, x]) => [v, () => { if (page === v) x.render(); }]),
  ['replay', renderReplay], ['profile', fitDensity], ['settings', () => { if ($('settings').open) { renderSettings(); renderSpoilState(); } }],
  ['spoiler-free', spoilerTick], ['alerts', alerts.tick],
];
const failing = new Map(); // part -> message
function render() {
  for (const [name, fn] of PARTS) {
    try {
      fn();
      if (failing.delete(name)) showErrors();
    } catch (e) {
      if (failing.get(name) !== e.message) {
        console.error(`f1live: ${name} failed`, e);
        failing.set(name, e.message);
        showErrors();
      }
    }
  }
}
function showErrors() {
  let el = document.getElementById('errBox');
  if (!failing.size) { el?.remove(); return; }
  if (!el) { el = document.createElement('div'); el.id = 'errBox'; el.className = 'err-box'; document.body.append(el); }
  el.textContent = `Display problem in ${[...failing].map(([n, m]) => `${n} (${m})`).join(', ')}. The rest of the page keeps updating.`;
}

// A page nobody sees gets no frames to draw in, and its timers run once a second, later once a
// minute. Alerts have to go on all the same: a timer sees to them, and so does everything the live
// feed sends, which comes without such limits.
let hiddenAt = 0;
function whileHidden() {
  if (!document.hidden && document.visibilityState !== 'hidden') return;
  if (Date.now() - hiddenAt < 900) return;
  hiddenAt = Date.now();
  drain();
  try { alerts.tick(); } catch (e) { console.error('f1live: alerts failed', e); }
}
setInterval(whileHidden, 1000);
setInterval(drain, 200);
setInterval(() => { dirty = true; }, 1000); // clocks and countdowns
setInterval(loadSchedule, 10 * 60000);
setInterval(() => loadStandings(), 60000);
// A press and its release have to land on the same button, or the tap is lost: hold the redraw
// for that moment (the timing tower is redrawn several times a second).
let pressedAt = 0;
document.addEventListener('pointerdown', () => { pressedAt = Date.now(); }, true);
for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, () => setTimeout(() => { pressedAt = 0; }, 0), true);
watchPlace();
(function frame() {
  requestAnimationFrame(frame); // scheduled first, so the loop can never stop
  if (!dirty || Date.now() - pressedAt <= 700) return;
  if (page === 'live') { dirty = false; render(); return; }
  if (scrolling()) return; // it stays due
  dirty = false;
  keepPlace($(`page-${page}`), render);
})();

loadSchedule();
nav.start(); // opens a saved session when the address names one
if (!nav.session()) connect();
