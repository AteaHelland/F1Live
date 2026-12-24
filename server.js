// F1 dashboard: next race weekend, live timing, replays, comparison and strategy. The server.
import http from 'node:http';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { LiveTimingClient } from './lib/livetiming.js';
import { Schedule, inLiveWindow, raceDay } from './lib/schedule.js';
import { testingOn } from './lib/f1calendar.js';
import { DemoClient, demoCircuit, demoSchedule, demoStandings, demoRadioWav } from './lib/demo.js';
import { applyItem, clone, sessionKey } from './public/merge.js';
import { extractToken } from './lib/token.js';
import { Renewer, RENEW_URL } from './lib/renew.js';
import { History } from './lib/history.js';
import { Jolpica, KINDS } from './lib/jolpica.js';
import { buildIcs } from './lib/ics.js';
import { Archive, startUtc } from './lib/archive.js';
import { Recorder, Player } from './lib/recorder.js';
import { ArchiveClient, Importer, STATIC_URL } from './lib/f1archive.js';
import { summarize } from './lib/summary.js';
import { teammates } from './lib/teammates.js';
import { causeOf, plain, seldom } from './lib/errors.js';
import { Budget, HEADERS, Secret, StreamLimit, hostCheck, sameSite, siteOf, tooMany } from './lib/guard.js';
import { complaints, number, onOff } from './lib/settings.js';
import { Beta, readBody } from './lib/api.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
// Version of the page files. Their URLs carry it (app.js?v=…), so a browser can't keep
// running an old copy after an update, and the page reloads itself when it changes.
const BUILD = (() => {
  const h = crypto.createHash('sha256');
  for (const f of fss.readdirSync(PUBLIC).sort()) if (/\.(html|js|css)$/.test(f)) h.update(fss.readFileSync(path.join(PUBLIC, f)));
  return h.digest('hex').slice(0, 10);
})();
const versioned = (text) => text
  .replace(/(src|href)="(app\.js|style\.css)"/g, `$1="$2?v=${BUILD}"`)
  .replace(/from '\.\/([\w-]+\.js)'/g, `from './$1?v=${BUILD}'`)
  .replaceAll('__F1LIVE_BUILD__', BUILD);
const PORT = number('PORT', 3000, { max: 65535 });
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
const DEMO = process.env.DEMO === '1';
const LIVE_ALWAYS = process.env.LIVE_ALWAYS === '1';
const BUFFER_MS = number('BUFFER_SECONDS', 150, { max: 3600 }) * 1000;
// Behind a reverse proxy (1) the address it forwards tells visitors apart; without one (0) that could be made up.
const TRUST_PROXY = onOff('TRUST_PROXY', true);
const LIVETIMING_URL = process.env.LIVETIMING_URL || 'https://livetiming.formula1.com/signalrcore';
const LIVETIMING_STATIC_URL = process.env.LIVETIMING_STATIC_URL || STATIC_URL;
const JOLPICA_URL = process.env.JOLPICA_URL || 'https://api.jolpi.ca/ergast/f1';

await fs.mkdir(path.join(DATA, 'circuits'), { recursive: true });
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- F1 TV token ----------
const TOKEN_FILE = path.join(DATA, 'f1tv-token.txt');
// Optional shared secret: when set, changing or removing the token needs the X-F1Live-Secret header.
const SECRET = (process.env.F1LIVE_SECRET || '').trim();
const secret = new Secret(SECRET, { trustProxy: TRUST_PROXY, log });
const authorized = (req) => secret.ok(req); // throws a 429 after too many wrong ones
let token = extractToken(process.env.F1TV_TOKEN);
try { token = extractToken(await fs.readFile(TOKEN_FILE, 'utf8')) || token; } catch {}
const META_FILE = path.join(DATA, 'f1tv-token-meta.json');
let tokenMeta = {};
try { tokenMeta = JSON.parse(await fs.readFile(META_FILE, 'utf8')); } catch {}

function tokenInfo() {
  const i = tokenInfoRaw();
  return i.present ? { ...i, source: tokenMeta.source || null, savedAt: tokenMeta.savedAt || null, renewal: renewer?.info() || null } : i;
}

// Store a new token, tell the live connection, and remember where it came from
// (manual = pasted, auto = the f1tv-login container, renewed = renewed from its F1 session).
async function saveToken(t, source) {
  token = t;
  await fs.writeFile(TOKEN_FILE, t, { mode: 0o600 });
  tokenMeta = { source, savedAt: new Date().toISOString() };
  await fs.writeFile(META_FILE, JSON.stringify(tokenMeta));
  live.restart();
  log(`F1 TV token updated (${{ auto: 'automatic sign-in', renewed: 'renewed from the F1 session', manual: 'pasted' }[source] || source})`);
}

// Renew the token from the F1 session inside it, a day before it runs out (see lib/renew.js).
// F1TV_RENEW=0 turns this off.
const renewer = DEMO || !onOff('F1TV_RENEW', true) ? null : new Renewer({
  getToken: () => token,
  saveToken: (t) => saveToken(t, 'renewed'),
  log,
  url: process.env.F1TV_RENEW_URL || RENEW_URL,
  userAgent: `f1live/${BUILD} (self-hosted dashboard)`,
});
if (renewer) {
  const renewTick = () => renewer.tick().catch((e) => log('F1 TV token renewal failed:', e.message));
  setTimeout(renewTick, 10e3);
  setInterval(renewTick, 10 * 60e3);
}

// For Uptime Kuma: 200 while the token is fine or can still renew itself in time, 503 when
// someone needs to paste a new one (so you hear about it before a race weekend, not after).
function tokenHealth() {
  const i = tokenInfoRaw();
  const left = i.expires ? (Date.parse(i.expires) - Date.now()) / 3.6e6 : null;
  const r = renewer?.info();
  let ok, reason;
  if (!i.present) [ok, reason] = [false, 'no F1 TV token saved'];
  else if (left == null) [ok, reason] = [true, 'token has no expiry'];
  else if (left <= 0) [ok, reason] = [false, `token ran out ${i.expires}`];
  else if (left > 24) [ok, reason] = [true, `token valid for ${Math.round(left)} h`];
  else if (r?.possible && left > 6) [ok, reason] = [true, `token valid for ${Math.round(left)} h; renewing from the F1 session`];
  else if (r?.possible) [ok, reason] = [false, `token runs out in ${Math.round(left)} h; still trying to renew it (${r.lastResult || 'not tried yet'})`];
  else [ok, reason] = [false, `token runs out in ${Math.round(left)} h and can't renew itself${r?.lastResult ? ` (${r.lastResult})` : ''}`];
  return { ok, reason, expires: i.expires || null, renewal: r || null };
}

function tokenInfoRaw() {
  if (!token) return { present: false };
  try {
    const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    return { present: true, expires: p.exp ? new Date(p.exp * 1000).toISOString() : null };
  } catch {
    return { present: true, expires: null };
  }
}

// ---------- state + replay buffer ----------
// `base` is the state at the start of the buffer; `items` are every change since.
// Browsers rebuild state from these, so they can show the data with a broadcast delay.
const LAST_FILE = path.join(DATA, 'last-session.json');
let base = {};
let latest = {};
let items = [];
let dirty = false;
try {
  base = JSON.parse(await fs.readFile(LAST_FILE, 'utf8'));
  latest = clone(base);
} catch {}

// Lap-by-lap gaps, weather and track status for the current session (race trace etc.).
const HISTORY_FILE = path.join(DATA, 'last-history.json');
let saved = null;
try { saved = JSON.parse(await fs.readFile(HISTORY_FILE, 'utf8')); } catch {}
const history = new History(saved);
// Written aside and swapped in, so a power cut can't leave half a file; one after the other, as the
// minute's save can meet the one at the end.
let keeping = Promise.resolve();
const keepLast = (st, hi) => (keeping = keeping.catch(() => {}).then(async () => {
  for (const [file, body] of [[LAST_FILE, st], [HISTORY_FILE, hi]]) {
    await fs.writeFile(`${file}.tmp`, body);
    await fs.rename(`${file}.tmp`, file);
  }
}));

const MAX_CLIENT_QUEUE = 8 * 1024 * 1024;
const clients = new Set();
function broadcast(event, data) {
  if (!clients.size) return;
  // As bytes, so everyone who is behind shares one copy.
  const msg = Buffer.from(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`);
  for (const res of clients) {
    // A device that stopped reading (asleep, out of range) would have everything queued in
    // memory for it. Let it go; the page reconnects by itself and gets a fresh start.
    if (res.writableLength > MAX_CLIENT_QUEUE) { clients.delete(res); res.destroy(); continue; }
    res.write(msg);
  }
}

// A new session starts with a clean slate: the one before is saved to its own folder and
// nothing of it (drivers, laps, messages) carries over.
let restartedFor = null;
let settled = null; // the session that is over and saved as it ended
let listedKey = null;
// When timing or car data last arrived: the page shows its front page once a session has
// been quiet for a while.
const ACTIVITY_TOPICS = new Set(['TimingData', 'Position', 'CarData', 'TimingAppData', 'RaceControlMessages']);
let lastActivityAt = 0;
function push(item) {
  const prevKey = sessionKey(latest);
  if (item.kind === 'u' && item.topic === 'SessionInfo' && prevKey) {
    const next = applyItem(clone(latest), item);
    const nextKey = sessionKey(next);
    if (nextKey && nextKey !== prevKey) {
      // F1 moved on to the next session over the same connection. Start from just the new
      // session's info, then reconnect to get a full snapshot of it.
      log(`new session: ${next.SessionInfo.Name}; previous one saved`);
      item = { t: item.t, kind: 'snap', data: { SessionInfo: next.SessionInfo } };
      if (restartedFor !== nextKey && !DEMO) { restartedFor = nextKey; setTimeout(() => live.restart(), 1000); }
    }
  }
  if (item.kind === 'snap' && prevKey && sessionKey(item.data) !== prevKey) {
    if (prevKey !== settled) archiveNow(JSON.stringify(latest), JSON.stringify(history));
    items = [];   // the delay buffer must not replay the old session on top of the new one
    base = {};
  }
  items.push(item);
  latest = applyItem(latest, item);
  if (recorder) recorder.record(item, latest);
  if (item.kind === 'u' && ACTIVITY_TOPICS.has(item.topic)) lastActivityAt = item.t;
  // A new session shows up in the picker within seconds, not at the next minute's save.
  const key = sessionKey(latest);
  if (key && key !== listedKey && !DEMO) {
    listedKey = key;
    setTimeout(() => { if (sessionKey(latest) === key) archiveNow(JSON.stringify(latest), JSON.stringify(history)); }, 5000);
  }
  dirty = true;
  broadcast(null, item);
  beta?.observe(item, latest, key);
  for (const e of history.observe(item, latest)) broadcast('hist', e);
}

// ---------- session folders (data/sessions/<year>/R<round> - <circuit>/<session>) ----------
const archive = new Archive({ dataDir: DATA, getRaces: () => schedule.races });
// Recording for replay: RECORD=0 turns it off; RECORD_WEEKENDS is how many weekends keep their
// recordings (0 = all). Older sessions keep their folder, just without the recording.
// RECORD_LEAD is how many minutes before the scheduled start recording (and a replay) begins.
const RECORD_LEAD = number('RECORD_LEAD', 3, { max: 240 });
const recorder = DEMO || !onOff('RECORD', true) ? null : new Recorder({
  archive, getRaces: () => schedule.races, log, leadMin: RECORD_LEAD,
  keepWeekends: number('RECORD_WEEKENDS', 3),
});
const player = new Player({ archive, leadMin: RECORD_LEAD });
// Comparison, strategy, history, alerts and profiles (lib/api.js).
let beta = null; // made below, once everything it needs is there
function archiveNow(stateJson, historyJson) {
  return archive.save(stateJson, historyJson)
    .then((dir) => { if (dir) broadcast('sessions', { saved: dir.split(path.sep).join('/') }); return dir; })
    .catch((e) => { log('session save failed', e.message); });
}

function prune() {
  const cutoff = Date.now() - BUFFER_MS;
  while (items.length && items[0].t < cutoff) {
    try { base = applyItem(base, items.shift()); } catch (e) { log('left out of the buffer:', e.message); }
  }
}
setInterval(prune, 5000);
setInterval(async () => {
  if (!dirty) return;
  dirty = false;
  try {
    const st = JSON.stringify(latest), hi = JSON.stringify(history);
    await keepLast(st, hi);
    if (DEMO) return;
    // Once a session is over and saved, "Inactive" is the next one coming in ahead of its name.
    const key = sessionKey(latest), status = latest.SessionStatus?.Status;
    if (key && key === settled && status === 'Inactive') return;
    if (await archiveNow(st, hi)) settled = ['Finished', 'Finalised', 'Ends'].includes(status) ? key : null;
  } catch (e) { log('save failed', e.message); }
}, 60000);

// ---------- live timing connection ----------
const live = DEMO ? new DemoClient() : new LiveTimingClient({ baseUrl: LIVETIMING_URL, getToken: () => token, log });
live.on('snapshot', (snap) => { push({ t: Date.now(), kind: 'snap', data: snap }); log('subscribed; topics:', Object.keys(snap).join(', ')); });
live.on('update', (topic, data) => push({ t: Date.now(), kind: 'u', topic, data }));
live.on('status', (s) => { broadcast('status', statusView()); if (s.lastError) log('live timing:', s.status, s.lastError); });

const schedule = new Schedule({ dataDir: DATA, log });
let windowOpen = false;

function statusView() {
  return { build: BUILD, lastActivityAt, demo: DEMO, liveWindow: windowOpen, live: live.info(), token: tokenInfo(), secretConfigured: Boolean(SECRET), bufferSeconds: BUFFER_MS / 1000 };
}

// A session that runs late keeps the window open past its slot: while it's under way, or still
// waiting to start, for up to eight hours from its scheduled start.
function runningLate(now = Date.now()) {
  if (!windowOpen) return false;
  const start = startUtc(latest.SessionInfo), status = latest.SessionStatus?.Status;
  if (start == null || now < start || now - start > 8 * 3600000) return false;
  if (status === 'Inactive' || status === 'Aborted') return live.info().status === 'connected'; // little is sent meanwhile
  return status === 'Started' && now - lastActivityAt < 30 * 60000;
}
const scheduledNow = () => inLiveWindow(schedule.races) || testingOn(schedule.testing) || runningLate();
async function tick() {
  if (!DEMO) await schedule.refresh();
  const open = DEMO || LIVE_ALWAYS || scheduledNow() || raceDay(schedule.races);
  if (open !== windowOpen) {
    windowOpen = open;
    log(open ? 'session window open — connecting to live timing' : 'session window closed — disconnecting');
    if (open) live.start(); else live.stop();
    broadcast('status', statusView());
  }
}
await schedule.load(); // demo mode still uses the real calendar for the .ics feed
// The session kept from before this start (or before this version) gets its folder too.
if (!DEMO && sessionKey(latest)) {
  if (!saved) { // unreadable or gone: carry on from what the session's folder has
    const s = (await archive.list()).find((x) => x.key === sessionKey(latest));
    const d = s && await archive.load(s.id).catch(() => null);
    if (d?.history?.entries) { history.restore(d.history); log(`history of ${s.id} taken from its folder`); }
  }
  const dir = await archiveNow(JSON.stringify(latest), JSON.stringify(history));
  if (dir) log(`last session kept in sessions/${dir.split(path.sep).join('/')}`);
}
const jolpica = new Jolpica({ dataDir: DATA, base: JOLPICA_URL, log });
await tick();
setInterval(() => tick().catch((e) => log('schedule check failed:', e.message)), 60000);

// ---------- F1's archive: importing past sessions, team radio clips ----------
const f1archive = new ArchiveClient({ base: LIVETIMING_STATIC_URL, getToken: () => token });
const calendars = new Map(); // year → { at, races }, for seasons the schedule doesn't hold
async function racesOf(year) {
  const now = schedule.races.filter((r) => r.season === year);
  if (now.length) return now;
  const hit = calendars.get(year);
  if (hit && Date.now() - hit.at < 6 * 3600000) return hit.races;
  // Round numbers name the folders, so no calendar means no import rather than a wrong name.
  const races = await schedule.fetchSeason(year).catch((e) => { throw new Error(`couldn't get the ${year} calendar from Jolpica (${plain(e, 'it can\'t be reached')}); try again in a while`); });
  calendars.set(year, { at: Date.now(), races });
  return races;
}
const importer = DEMO ? null : new Importer({
  archive, client: f1archive, racesOf, leadMin: RECORD_LEAD, log,
  busy: () => !LIVE_ALWAYS && scheduledNow(),
  onSaved: (id) => { player.cache.delete(id); beta?.saved(id); broadcast('sessions', { saved: id }); },
});
importer?.clean().catch(() => {});
const FIRST_ARCHIVE_YEAR = 2019; // the first season with the soft/medium/hard names
const importYear = (y) => Number.isInteger(y) && y >= FIRST_ARCHIVE_YEAR && y <= new Date().getUTCFullYear();
async function importView(year) {
  const top = new Date().getUTCFullYear();
  const years = [];
  for (let y = top; y >= FIRST_ARCHIVE_YEAR; y--) years.push(y);
  // Before the season's first test F1 may not have the new year at all, and may say so in any way.
  let sessions = await importer.view(year || top).catch((e) => { if (year) throw e; return []; });
  if (!year && !sessions.length) sessions = await importer.view(year = top - 1); // before the first test
  return { year: year || top, years, sessions, job: importer.status() };
}
// Team radio clips are in the same archive, which wants the token: the server fetches them, so the
// token never reaches the browser. The last ones are kept, for seeking and playing again.
const clips = new Map();
async function radioClip(p) {
  if (!/^\d{4}\/[^?#\\]+\.mp3$/.test(p) || p.split('/').some((x) => !x || x === '..' || x === '.')) return null;
  if (!clips.has(p)) {
    const body = await f1archive.get(p, 20000);
    if (!body) return null;
    clips.set(p, body);
    while (clips.size > 20) clips.delete(clips.keys().next().value);
  }
  return clips.get(p);
}
// Safari only plays audio from servers that answer range requests.
function sendAudio(req, res, body) {
  const headers = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (!m || (!m[1] && !m[2])) { res.writeHead(200, { ...headers, 'Content-Length': body.length }); return res.end(body); }
  const from = m[1] ? Number(m[1]) : Math.max(0, body.length - Number(m[2]));
  const to = Math.min(body.length - 1, m[1] && m[2] ? Number(m[2]) : body.length - 1);
  if (from > to) { res.writeHead(416, { 'Content-Range': `bytes */${body.length}` }); return res.end(); }
  res.writeHead(206, { ...headers, 'Content-Range': `bytes ${from}-${to}/${body.length}`, 'Content-Length': to - from + 1 });
  res.end(body.subarray(from, to + 1));
}

// ---------- circuit outline (MultiViewer API, cached on disk) ----------
async function circuit(key, year) {
  if (DEMO || key === '0') return demoCircuit();
  if (!/^\d{1,5}$/.test(key) || !goodYear(year)) throw new Error('bad circuit key/year');
  const file = path.join(DATA, 'circuits', `${key}-${year}-v2.json`);
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch {}
  for (const y of [Number(year), Number(year) - 1, Number(year) - 2]) {
    const res = await fetch(`https://api.multiviewer.app/api/v1/circuits/${key}/${y}`, {
      headers: { 'User-Agent': 'f1-home-dashboard/1.0' }, signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) continue;
    const j = await res.json();
    const slim = { x: j.x, y: j.y, rotation: j.rotation || 0, circuitName: j.circuitName,
      corners: (j.corners || []).map((c) => ({ number: c.number, letter: c.letter, angle: c.angle, trackPosition: c.trackPosition })),
      marshalSectors: (j.marshalSectors || []).map((m) => ({ number: m.number, trackPosition: m.trackPosition })) };
    await fs.writeFile(file, JSON.stringify(slim));
    return slim;
  }
  throw new Error('circuit not found');
}

// ---------- sessions watched (spoiler-free), shared by every device ----------
const SEEN_FILE = path.join(DATA, 'seen.json');
let seen = {};
try { seen = JSON.parse(await fs.readFile(SEEN_FILE, 'utf8')) || {}; } catch {}
let seenSaving = Promise.resolve(); // one write at a time, and never a half-written file
const saveSeen = () => (seenSaving = seenSaving.catch(() => {}).then(async () => {
  await fs.writeFile(`${SEEN_FILE}.tmp`, JSON.stringify(seen));
  await fs.rename(`${SEEN_FILE}.tmp`, SEEN_FILE);
}));

// ---------- session summaries for the front page ----------
const summaries = new Map(); // id → { savedAt, summary }
async function summaryOf(id) {
  const d = await archive.load(id);
  const hit = summaries.get(d.id);
  if (hit && hit.savedAt === d.info?.savedAt) return hit.summary;
  const summary = summarize(d.state, d.history) || {};
  summaries.set(d.id, { savedAt: d.info?.savedAt, summary });
  if (summaries.size > 300) summaries.delete(summaries.keys().next().value);
  return summary;
}

// ---------- teammates over the season ----------
// Built from every finished round's qualifying and race results (cached on disk by Jolpica),
// one round after the other, and kept for half an hour.
const mates = new Map(); // year → { at, promise }
function teammatesOf(year) {
  const hit = mates.get(year);
  if (hit && Date.now() - hit.at < 30 * 60000) return hit.promise;
  let missing = 0;
  const promise = (async () => {
    const season = await jolpica.season(year);
    const done = season.races.filter((r) => r.done);
    const rounds = [];
    for (const r of done) {
      // Older rounds are settled: a week-old copy is fine. The latest can still change.
      const ttl = r === done[done.length - 1] ? 30 * 60000 : 7 * 86400000;
      const get = (kind) => jolpica.results(year, r.round, kind, ttl).catch(() => null);
      const q = await get('qualifying'), race = await get('race');
      // A round that couldn't be fetched is left out and counted as missing, not as a round
      // where nothing happened.
      if (!q || !race) { missing++; continue; }
      rounds.push({ qualifying: q.rows, race: race.rows });
    }
    if (missing) entry.at = Date.now() - 28 * 60000; // try the missing rounds again in 2 minutes
    if (done.length && !rounds.length) throw new Error('no round could be fetched');
    return { season: Number(year), rounds: rounds.length, missing, pairs: teammates(rounds) };
  })();
  const entry = { at: Date.now(), promise };
  mates.set(year, entry);
  promise.catch(() => mates.delete(year));
  return promise;
}

// ---------- HTTP ----------
beta = new Beta({
  dataDir: DATA, demo: DEMO, log, broadcast, json, authorized, trustProxy: TRUST_PROXY, needSecret: Boolean(SECRET), isJson: (req) => isJson(req), archive, jolpica,
  getRaces: () => schedule.races, live: () => ({ state: latest, entries: history.entries, key: sessionKey(latest) }),
});
await beta.open();
const hosts = hostCheck(process.env.ALLOWED_HOSTS);
const streams = new StreamLimit({ trustProxy: TRUST_PROXY });
// Changes that need no secret: each is written to disk and told to every open page. Editing a layout or
// ticking off sessions is far below this.
const writes = new Budget({ each: [40, 1], socket: [160, 4], total: [200, 5], trustProxy: TRUST_PROXY });
// Formula 1 began in 1950, and next year's calendar is the furthest there is.
const goodYear = (y) => /^\d{4}$/.test(y) && y >= 1950 && y <= new Date().getUTCFullYear() + 1;
const isJson = (req) => /^application\/json\b/i.test(req.headers['content-type'] || '');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

function json(res, code, body) {
  return sendText(res, code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, JSON.stringify(body));
}
// Text, compressed when it's big enough to matter and the browser takes it.
const gzip = promisify(zlib.gzip);
const takesGzip = (req) => /\bgzip\b/.test(req?.headers['accept-encoding'] || '');
async function sendText(res, code, headers, text) {
  let body = Buffer.from(text);
  if (body.length > 2048 && takesGzip(res.req)) {
    body = await gzip(body, { level: 5 });
    headers = { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' };
  }
  res.writeHead(code, { ...headers, 'Content-Length': body.length });
  res.end(body);
}

// The page's own files, read and compressed once per start. A versioned address (?v=<build>)
// never changes, so the browser may keep it for good; the rest is checked with an ETag.
const pageFiles = new Map(); // file → { text, gz }
async function sendPageFile(req, res, file, isVersioned) {
  let f = pageFiles.get(file);
  if (!f) {
    const text = Buffer.from(versioned(await fs.readFile(file, 'utf8')));
    pageFiles.set(file, f = { text, gz: await gzip(text, { level: 9 }) });
  }
  const etag = `W/"${BUILD}"`;
  const headers = {
    'Content-Type': TYPES[path.extname(file)] || 'text/plain', ETag: etag, Vary: 'Accept-Encoding',
    'Cache-Control': isVersioned ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  const zip = takesGzip(req);
  const body = zip ? f.gz : f.text;
  res.writeHead(200, { ...headers, ...(zip ? { 'Content-Encoding': 'gzip' } : {}), 'Content-Length': body.length });
  res.end(body);
}

// What went wrong, for an answer. What isn't ours to pass on (paths, addresses) goes to the log only.
const rarely = seldom(log);
// `what` was asked for goes with it, so each session's own trouble is there, at most once an hour.
function sayOf(e, what, usual = 'That didn\'t work; the log says why.') {
  const said = plain(e, usual);
  if (said !== e.message) rarely(`${what}: ${causeOf(e)}`);
  return said;
}
const server = http.createServer((req, res) => {
  // Whatever goes wrong with one request stays with that request.
  handle(req, res).catch((e) => { log('request error', e); res.destroy(); });
});
async function handle(req, res) {
  let url;
  // A malformed address ("//", "/%") is the caller's mistake; it must not take the server down.
  try { url = new URL(req.url, 'http://x'); decodeURIComponent(url.pathname); }
  catch { return json(res, 400, { error: 'bad address' }); }
  for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
  if (!hosts.ok(req.headers.host)) return json(res, 421, { error: 'This name is not in ALLOWED_HOSTS.' });
  if (!['GET', 'HEAD'].includes(req.method) && !sameSite(req)) return json(res, 403, { error: 'Changes from another website are refused.' });
  try {
    if (!['GET', 'HEAD'].includes(req.method) && !(SECRET && authorized(req))) {
      const wait = writes.take(req);
      if (wait) throw tooMany(wait, 'Too many changes at once.');
    }
    if (url.pathname === '/healthz') return json(res, 200, { ok: true, live: live.info().status });
    if (url.pathname === '/api/status') return json(res, 200, statusView());
    if (url.pathname === '/api/token/health') { const h = tokenHealth(); return json(res, h.ok ? 200 : 503, h); }
    if (url.pathname === '/api/schedule') return json(res, 200, DEMO ? demoSchedule() : schedule.view());
    if (url.pathname === '/api/state') return json(res, 200, latest);
    if (url.pathname === '/api/sessions') return await json(res, 200, await archive.list());
    if (url.pathname === '/api/replay') {
      const t = Number(url.searchParams.get('t')) || 0;
      const span = Math.min(600000, Math.max(10000, Number(url.searchParams.get('span')) || 120000));
      let body;
      try { body = await player.window(url.searchParams.get('id'), t, span, url.searchParams.get('itemsOnly') === '1', url.searchParams.get('marks') === '1'); }
      catch (e) { return json(res, e.code === 'BUSY' ? 503 : 404, { error: e.code === 'ENOENT' ? 'no recording for this session' : sayOf(e, `replay of ${url.searchParams.get('id')}`, 'The recording can\'t be read; the log says why.') }); }
      return await sendText(res, 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body);
    }
    if (url.pathname === '/api/session') {
      try { return await json(res, 200, await archive.load(url.searchParams.get('id'))); }
      catch (e) { return json(res, 404, { error: e.code === 'ENOENT' ? 'session not found' : sayOf(e, `session ${url.searchParams.get('id')}`, 'This session\'s files can\'t be read; the log says why.') }); }
    }
    if (url.pathname === '/api/import/status') return json(res, 200, importer?.status() || { active: false, finished: [], queued: [] });
    if (url.pathname === '/api/import') {
      if (!importer) return json(res, 400, { error: 'Not in demo mode.' });
      if (req.method === 'GET') {
        const y = url.searchParams.get('year');
        if (y && !(/^\d{4}$/.test(y) && importYear(Number(y)))) return json(res, 400, { error: 'bad year' });
        try { return await json(res, 200, await importView(y ? Number(y) : null)); }
        catch (e) { return json(res, 502, { error: sayOf(e, `sessions to import${y ? ` of ${y}` : ''}`) }); }
      }
      // Fetching a session that isn't here yet adds something and changes nothing, so it's open to
      // everyone who can use the page. Replacing one, or stopping a replacement, needs the secret.
      const trusted = authorized(req);
      if (req.method === 'DELETE') { importer.cancel(!trusted); return json(res, 200, importer.status()); }
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      let b = {};
      const text = await readBody(req);
      try { b = JSON.parse(text); } catch {}
      if (!importYear(b?.year) || !Array.isArray(b.paths) || !b.paths.length || b.paths.length > 200) return json(res, 400, { error: 'year and paths expected' });
      // JSON only: another website can't send that from someone's browser without asking first.
      if (!isJson(req)) return json(res, 415, { error: 'JSON expected' });
      try {
        if (!trusted && await importer.anySaved(b.year, b.paths)) return json(res, 401, { error: 'Replacing a session that is saved here needs the secret.', needSecret: true });
        await importer.add(b.year, b.paths, { newOnly: !trusted });
      } catch (e) { return json(res, 502, { error: sayOf(e, `import from ${b.year}`) }); }
      return json(res, 202, importer.status());
    }
    if (url.pathname === '/api/radio') {
      let clip;
      try { clip = await radioClip(url.searchParams.get('p') || ''); } catch (e) { return json(res, 502, { error: e.message }); }
      return clip ? sendAudio(req, res, clip) : json(res, 404, { error: 'no such clip' });
    }
    if (url.pathname === '/api/summary') {
      try { return await json(res, 200, await summaryOf(url.searchParams.get('id'))); }
      catch (e) { return json(res, 404, { error: e.code === 'ENOENT' ? 'session not found' : sayOf(e, `session ${url.searchParams.get('id')}`, 'This session\'s files can\'t be read; the log says why.') }); }
    }
    if (url.pathname === '/api/seen' && req.method === 'POST') {
      if (!isJson(req)) return json(res, 415, { error: 'JSON expected' });
      let ids = [];
      const text = await readBody(req);
      try { ids = JSON.parse(text).ids; } catch {}
      if (!Array.isArray(ids)) return json(res, 400, { error: 'ids expected' });
      // Only sessions that are saved here: anything else would just fill the list.
      const fresh = ids.slice(0, 200).filter((id) => typeof id === 'string' && !Object.hasOwn(seen, id));
      const here = fresh.length ? new Set((await archive.list()).map((s) => s.id)) : null;
      let changed = false;
      for (const id of fresh) if (here.has(id)) { seen[id] = 1; changed = true; }
      if (changed) {
        await saveSeen();
        broadcast('seen', seen);
      }
      return json(res, 200, seen);
    }
    if (url.pathname === '/api/seen') return json(res, 200, seen);
    if (url.pathname === '/api/teammates') {
      const year = url.searchParams.get('year') || String(new Date().getUTCFullYear());
      if (!goodYear(year)) return json(res, 400, { error: 'bad year' });
      try { return await json(res, 200, await teammatesOf(year)); }
      catch (e) { return json(res, 502, { error: sayOf(e, `teammates of ${year}`) }); }
    }
    if (url.pathname === '/api/standings') {
      if (DEMO) return json(res, 200, demoStandings());
      try { return await json(res, 200, await jolpica.standings()); }
      catch (e) { return json(res, 502, { error: sayOf(e, 'standings') }); }
    }
    if (url.pathname === '/api/season') {
      const year = url.searchParams.get('year') || String(new Date().getUTCFullYear());
      if (!goodYear(year)) return json(res, 400, { error: 'bad year' });
      try { return await json(res, 200, await jolpica.season(year)); }
      catch (e) { return json(res, 502, { error: sayOf(e, `season ${year}`) }); }
    }
    if (url.pathname === '/api/results') {
      const year = url.searchParams.get('year') || '', round = url.searchParams.get('round') || '';
      if (!goodYear(year) || !/^([1-9]|[12]\d|30)$/.test(round)) return json(res, 400, { error: 'bad year/round' });
      const kind = url.searchParams.get('kind') || 'race';
      if (!Object.hasOwn(KINDS, kind)) return json(res, 400, { error: 'bad kind' });
      try { return await json(res, 200, await jolpica.results(year, round, kind)); }
      catch (e) { return json(res, 502, { error: sayOf(e, `results of ${year}, round ${round}`) }); }
    }
    if (await beta.handle(req, res, url)) return;
    if (url.pathname === '/calendar.ics') {
      await schedule.refresh();
      const body = buildIcs(schedule.races, {
        testing: schedule.testing,
        main: url.searchParams.get('main') === '1',
        alarm: Math.round(Math.min(240, Math.max(0, Number(url.searchParams.get('alarm')) || 0))), // whole minutes
        url: siteOf(req, hosts, TRUST_PROXY),
      });
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-cache', 'Content-Disposition': 'inline; filename="f1.ics"' });
      return res.end(body);
    }
    if (url.pathname === '/api/demo-radio.wav') {
      const wav = demoRadioWav();
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav.length, 'Cache-Control': 'max-age=3600' });
      return res.end(wav);
    }
    if (url.pathname === '/api/circuit') {
      try { return await json(res, 200, await circuit(url.searchParams.get('key') || '', url.searchParams.get('year') || '')); }
      catch (e) { return json(res, 404, { error: sayOf(e, `circuit ${String(url.searchParams.get('key')).slice(0, 20)}`) }); }
    }
    if (url.pathname === '/api/token' && (req.method === 'POST' || req.method === 'DELETE') && !authorized(req)) {
      return json(res, 401, { error: 'Wrong or missing secret.', needSecret: true });
    }
    if (url.pathname === '/api/token/renew' && req.method === 'POST') {
      if (!authorized(req)) return json(res, 401, { error: 'Wrong or missing secret.', needSecret: true });
      if (!renewer) return json(res, 400, { error: DEMO ? 'Not in demo mode.' : 'Renewal is off (F1TV_RENEW=0).' });
      const r = await renewer.renew({ force: true, reason: 'renew now' });
      return json(res, r.ok ? 200 : 502, { ...r, status: statusView() });
    }
    if (url.pathname === '/api/token' && req.method === 'POST') {
      const body = await readBody(req);
      let input = body, source = 'manual';
      try { const j = JSON.parse(body); input = j.token ?? body; if (j.source === 'auto') source = 'auto'; } catch {}
      const t = extractToken(input);
      if (!t) return json(res, 400, { error: "Couldn't find a token in that. Paste the login-session cookie value or the subscriptionToken." });
      await saveToken(t, source);
      renewer?.tokenChanged();
      return json(res, 200, statusView());
    }
    if (url.pathname === '/api/token' && req.method === 'DELETE') {
      token = null;
      renewer?.tokenChanged();
      await fs.rm(TOKEN_FILE, { force: true });
      tokenMeta = {};
      await fs.rm(META_FILE, { force: true });
      live.restart();
      return json(res, 200, statusView());
    }
    if (url.pathname === '/api/stream') {
      const leave = streams.take(req);
      if (!leave) return json(res, 503, { error: 'too many live connections' });
      res.on('close', leave);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`retry: 3000\nevent: init\ndata: ${JSON.stringify({ serverNow: Date.now(), base, items, history: history.entries, status: statusView() })}\n\n`);
      clients.add(res);
      const ka = setInterval(() => res.write(`: ka ${Date.now()}\n\n`), 15000);
      req.on('close', () => { clearInterval(ka); clients.delete(res); });
      return;
    }
    // static files
    let p = decodeURIComponent(url.pathname);
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(PUBLIC, p));
    if (!file.startsWith(PUBLIC + path.sep)) return json(res, 403, { error: 'forbidden' });
    if (!fss.existsSync(file) || fss.statSync(file).isDirectory()) return json(res, 404, { error: 'not found' });
    if (/\.(html|js|css)$/.test(file)) return await sendPageFile(req, res, file, url.searchParams.get('v') === BUILD && p !== '/sw.js'); // the browser looks for a new sw.js itself
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fss.createReadStream(file).pipe(res);
  } catch (e) {
    if (!e.expose) log('request error', e);
    if (e.extra?.retryAfter && !res.headersSent) res.setHeader('Retry-After', String(e.extra.retryAfter));
    if (!res.headersSent) await json(res, e.expose ? e.status : 500, { error: e.expose ? e.message : 'Something went wrong here; the log says what.', ...(e.expose ? e.extra : {}) });
  }
}

server.listen(PORT, () => {
  log(`f1 dashboard on :${PORT}${DEMO ? ' (demo mode)' : ''}; token ${token ? 'present' : 'not set'}; token changes ${SECRET ? 'need the secret' : 'are open (F1LIVE_SECRET not set)'}`);
  for (const c of complaints()) log(`setting: ${c}`);
  if (hosts.empty) log('ALLOWED_HOSTS is set, but there is no usable name in it, so the page answers to any name. It should look like f1.example.com, more than one separated by commas (see README, Security)');
  else if (hosts.bad.length) log(`ALLOWED_HOSTS: ${hosts.bad.length} of its entries ${hosts.bad.length === 1 ? 'isn\'t a name and is' : 'aren\'t names and are'} left out`);
  else if (!hosts.on) log('ALLOWED_HOSTS is not set: the page answers to any name (see README, Security)');
});
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    // Each on its own: one that fails must not cost the others.
    const st = JSON.stringify(latest), hi = JSON.stringify(history);
    for (const step of [() => keepLast(st, hi), () => !DEMO && archiveNow(st, hi), () => recorder?.close(), () => beta?.close()]) {
      try { await step(); } catch (e) { log('while stopping:', e.message); }
    }
    process.exit(0);
  });
}
