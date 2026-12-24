// F1's own archive of finished sessions (livetiming.formula1.com/static), and importing a
// session from it as if this dashboard had recorded it: the same feed.jsonl.gz, state.json,
// history.json and info.json, so replays, summaries and the picker need to know nothing new.
//
// For every topic the archive has a <Topic>.jsonStream: one line per update, "HH:MM:SS.mmm" since
// the stream began followed by the same data the live feed sent. The first line of a topic is
// everything known then, later ones are changes, so played in order they rebuild the session.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { applyItem, sessionKey } from '../public/merge.js';
import { BASE_TOPICS, EXTRA_TOPICS, AUTH_TOPICS, normalize } from './livetiming.js';
import { describe, startUtc } from './archive.js';
import { plain } from './errors.js';
import { EndWatch, FEED_FILE, LEAD_MIN, feedFiles } from './recorder.js';
import { History } from './history.js';

export const STATIC_URL = 'https://livetiming.formula1.com/static';
const UA = 'f1-home-dashboard/1.0';
const TOPICS = [...BASE_TOPICS, ...EXTRA_TOPICS, ...AUTH_TOPICS];
const NEEDED = ['SessionInfo', 'DriverList', 'TimingData'];
const MIN_FREE = 500 * 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const breathe = () => new Promise((r) => setImmediate(r));

export class ArchiveClient {
  constructor({ base = STATIC_URL, getToken = () => null } = {}) {
    this.base = base.replace(/\/$/, '');
    this.getToken = getToken;
    this.withToken = false; // what worked last
  }

  // Without the token first, with it when F1 asks for a sign-in; then whichever worked goes
  // first. Redirects aren't followed: they could lead anywhere, this network included.
  async fetch(p, timeoutMs) {
    const url = `${this.base}/${encodeURI(p)}`;
    const go = (token) => fetch(url, {
      signal: AbortSignal.timeout(timeoutMs), redirect: 'manual',
      headers: token ? { 'User-Agent': UA, Authorization: `Bearer ${token}` } : { 'User-Agent': UA },
    });
    let res;
    for (const auth of this.withToken ? [true, false] : [false, true]) {
      const token = auth ? this.getToken() : null;
      if (auth && !token) continue;
      await res?.body?.cancel();
      res = await go(token);
      if (res.status !== 401 && res.status !== 403 && !(res.status >= 300 && res.status < 400)) { this.withToken = auth; return res; }
    }
    return res;
  }

  // The body, or null when F1 doesn't have the file. Network trouble and server errors are
  // tried three times; a refusal isn't.
  async get(p, timeoutMs = 120000) {
    for (let attempt = 1; ; attempt++) {
      let err;
      try {
        const res = await this.fetch(p, timeoutMs);
        if (res.ok) return Buffer.from(await res.arrayBuffer());
        await res.body?.cancel();
        if (res.status === 404) return null;
        if (res.status === 401 || res.status === 403) {
          throw Object.assign(new Error('F1 wants a valid F1 TV token for its archive. Renew it or paste a new one in ⚙ settings.'), { code: 'TOKEN' });
        }
        err = new Error(`F1's archive answered HTTP ${res.status}`);
        if (res.status < 500 && res.status !== 429) throw Object.assign(err, { code: 'HTTP' });
      } catch (e) {
        if (e.code === 'TOKEN' || e.code === 'HTTP') throw e;
        err = e;
      }
      if (attempt === 3) throw new Error(`F1's archive: ${plain(err, 'can\'t be reached')}`);
      await sleep(attempt * 2000);
    }
  }

  async text(p) {
    const b = await this.get(p);
    return b == null ? null : b.toString('utf8').replace(/^\uFEFF/, '');
  }

  async json(p) {
    const t = await this.text(p);
    return t == null ? null : JSON.parse(t);
  }
}

// "00:12:03.456{...}" → [ms, '{...}']. In some sessions the time has a day in front ("0.00:12…").
const LINE = /^(?:\d+\.)?(\d+):(\d\d):(\d\d)\.(\d{1,3})\d*(.*)$/s;
export function splitLine(line) {
  const m = LINE.exec(line);
  if (!m) return null;
  return [(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4].padEnd(3, '0')), m[5]];
}

// The clock time the streams count from: every Heartbeat carries one, so the middle of what they
// say can't be thrown off by an odd one. The session clock's updates do if there are none.
export function streamStart(rows) {
  for (const topic of ['Heartbeat', 'ExtrapolatedClock']) {
    const at = [];
    for (const [o, raw] of rows[topic] || []) {
      let utc;
      try { utc = Date.parse(JSON.parse(raw).Utc); } catch { continue; }
      if (!Number.isNaN(utc) && utc > 1e12) at.push(utc - o);
    }
    if (at.length) return at.sort((a, b) => a - b)[at.length >> 1];
  }
  return null;
}

// Turn the downloaded streams into items as the live feed would have delivered them, and play
// them through the same state, history and recording rules. `write(line)` gets the recording.
export async function convert(rows, { identity, leadMs = LEAD_MIN * 60000, write }) {
  const t0 = streamStart(rows);
  if (t0 == null) throw new Error("F1's archive has no clock for this session");
  const all = [];
  Object.keys(rows).forEach((topic, k) => { for (const [o, raw] of rows[topic]) all.push({ o, k, topic, raw }); });
  all.sort((a, b) => a.o - b.o || a.k - b.k);

  let state = applyItem({}, { kind: 'snap', data: { SessionInfo: identity } });
  const history = new History();
  history.observe({ t: t0 + (all[0]?.o || 0), kind: 'snap', data: state }, state);
  const start = startUtc(identity);
  let watch = new EndWatch();
  const out = { lines: 0, bad: 0, positions: 0, telemetry: 0 };
  let recording = false, done = false, n = 0;
  for (const e of all) {
    if (++n % 300 === 0) await breathe();
    let norm;
    try { norm = normalize(e.topic, JSON.parse(e.raw)); } catch { out.bad++; continue; }
    if (!norm) continue;
    let [topic, data] = norm;
    // What names the session stays the same throughout, or it would look like several.
    if (topic === 'SessionInfo') data = { ...data, Path: identity.Path, Name: identity.Name, StartDate: identity.StartDate };
    const item = { t: t0 + e.o, kind: 'u', topic, data };
    state = applyItem(state, item);
    history.observe(item, state);
    if (done) {
      // Over, unless it goes green again: a part of qualifying can start later than the recording
      // waits. Then it picks up from the whole state, as the live recorder does.
      if (state.SessionStatus?.Status !== 'Started') continue;
      done = false;
      recording = false;
      watch = new EndWatch();
    }
    if (!recording) {
      if (start != null && item.t < start - leadMs) continue;
      recording = true;
      await write(JSON.stringify({ t: item.t, kind: 'snap', data: state }));
    } else {
      await write(JSON.stringify(item));
    }
    out.lines++;
    if (topic === 'Position') out.positions++;
    if (topic === 'CarData') out.telemetry++;
    watch.see(item.t, state.SessionStatus?.Status);
    if (watch.stopAt != null && item.t >= watch.stopAt) done = true;
  }
  history.last();
  return { state, history, ...out };
}

export class Importer {
  constructor({ archive, client, racesOf, leadMin = LEAD_MIN, busy = () => false, onSaved = () => {}, log = () => {} }) {
    this.archive = archive;
    this.client = client;
    this.racesOf = racesOf;   // year → that season's calendar
    this.leadMs = leadMin * 60000;
    this.busy = busy;         // true while a session is live: imports wait
    this.onSaved = onSaved;
    this.log = log;
    this.seasons = new Map(); // year → { at, list }
    this.scans = new Map();   // session id → { size, positions }
    this.queue = [];
    this.current = null;
    this.waiting = false;
    this.finished = [];
    this.running = false;
  }

  // What an import cut off by a restart left behind.
  async clean() {
    const root = this.archive.root;
    for (const f of await fsp.readdir(root, { recursive: true }).catch(() => [])) {
      if (path.basename(f) !== '.import.tmp') continue;
      await fsp.rm(path.join(root, f), { force: true });
      for (let d = path.dirname(f); d !== '.'; d = path.dirname(d)) { try { await fsp.rmdir(path.join(root, d)); } catch { break; } } // empty ones only
    }
  }

  // Finished sessions of a season, from F1's index: [{ path, info, meeting }], oldest first.
  async season(year) {
    const hit = this.seasons.get(year);
    if (hit && Date.now() - hit.at < 10 * 60000) return hit.list;
    const index = await this.client.json(`${year}/Index.json`);
    const races = await this.racesOf(year);
    const list = [];
    for (const m of index?.Meetings || []) {
      const { Sessions, ...meeting } = m;
      for (const s of Sessions || []) {
        if (!s?.Path || !s.Name) continue;
        const info = { ...s, Meeting: meeting };
        const start = startUtc(info), end = startUtc({ StartDate: s.EndDate, GmtOffset: s.GmtOffset }) ?? start + 2 * 3600000;
        if (start == null || end + 30 * 60000 > Date.now()) continue; // still to come, or only just over
        const d = describe({ SessionInfo: info }, races);
        list.push({ path: s.Path, info, start, code: d.code, name: d.name, round: d.round, testing: Boolean(d.testing), dir: d.dir, meeting: meeting.Name || '', place: d.circuit });
      }
    }
    list.sort((a, b) => a.start - b.start);
    if (list.length) this.seasons.set(year, { at: Date.now(), list });
    return list;
  }

  // The saved session that is this archived one: by F1's path, or the same folder and time.
  static match(saved, s) {
    const id = s.dir.split(path.sep).join('/');
    return saved.find((x) => String(x.key || '').startsWith(`${s.path}|`))
      || saved.find((x) => x.id === id && Math.abs(Date.parse(x.start) - s.start) < 3 * 3600000) || null;
  }

  // What the page shows: every finished session, and what is saved of it here.
  async view(year) {
    const list = await this.season(year);
    const saved = await this.archive.list();
    const out = [];
    for (const s of list) {
      const have = Importer.match(saved, s);
      let has = 'none';
      if (have?.imported) has = 'imported';
      else if (have?.recorded) has = await this.hasPositions(have) ? 'recorded' : 'nopos';
      else if (have) has = 'saved';
      out.push({ path: s.path, code: s.code, name: s.name, round: s.round, testing: s.testing, meeting: s.meeting, place: s.place, start: new Date(s.start).toISOString(), has });
    }
    return out;
  }

  // Did a recording get car positions? Reads until the first one turns up.
  async hasPositions(s) {
    const hit = this.scans.get(s.id);
    if (hit?.size === s.recordingBytes) return hit.positions;
    const { abs } = this.archive.resolve(s.id);
    let positions = false;
    for (const f of await feedFiles(abs)) {
      positions = await new Promise((resolve) => {
        const src = fs.createReadStream(f), gz = zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
        let tail = '';
        const end = (v) => { src.destroy(); gz.destroy(); resolve(v); };
        gz.on('data', (c) => {
          const text = tail + c.toString('latin1');
          if (text.includes('"topic":"Position"')) end(true); else tail = text.slice(-32);
        });
        gz.on('end', () => end(false));
        gz.on('error', () => end(false));
        src.on('error', () => end(false));
        src.pipe(gz);
      });
      if (positions) break;
    }
    this.scans.set(s.id, { size: s.recordingBytes, positions });
    return positions;
  }

  status() {
    return {
      active: this.running, waiting: this.waiting,
      current: this.current && { label: this.current.label, path: this.current.path, step: this.current.step, pct: this.current.pct },
      queued: this.queue.map((q) => ({ label: q.label, path: q.path })),
      finished: this.finished.slice(-30),
    };
  }

  // Queue sessions by their path in F1's index; anything not in the index is ignored.
  // `newOnly` ones are given up if the session turns out to be saved here after all.
  async add(year, paths, { newOnly = false } = {}) {
    const list = await this.season(year);
    if (!this.running) this.finished = [];
    let added = 0;
    for (const p of paths) {
      const s = list.find((x) => x.path === p);
      if (!s || this.current?.path === p || this.queue.some((q) => q.path === p)) continue;
      this.queue.push({ ...s, year, newOnly, label: `${s.testing ? 'Testing' : s.place} ${s.code}` });
      added++;
    }
    this.run();
    return added;
  }

  // Is any of these sessions saved here, recorded or not?
  async anySaved(year, paths) {
    const list = await this.season(year), saved = await this.archive.list();
    return list.some((s) => paths.includes(s.path) && Importer.match(saved, s));
  }

  // Drops what is waiting and stops the one under way (only the `newOnly` ones if asked); nothing
  // half-done is kept.
  cancel(newOnly = false) {
    this.queue = newOnly ? this.queue.filter((q) => !q.newOnly) : [];
    if (this.current && (!newOnly || this.current.newOnly)) this.current.cancelled = true;
  }

  async run() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        this.waiting = this.busy();
        if (this.waiting) { await sleep(5000); continue; }
        const job = this.current = Object.assign(this.queue.shift(), { step: 'Starting', pct: 0 });
        try {
          const r = await this.importOne(job);
          this.finished.push({ label: job.label, path: job.path, ok: true, ...r });
          this.log(`imported ${r.id} from F1's archive: ${r.lines} lines, ${r.positions} position updates${r.passes ? `, ${r.passes} overtakes on track` : ''}`);
          this.onSaved(r.id);
        } catch (e) {
          this.finished.push({ label: job.label, path: job.path, ok: false, error: e.code === 'TOKEN' || e.code === 'ENOSPC' && !e.syscall ? e.message : plain(e, 'something went wrong on the server; its log says what') });
          this.log(`import of ${job.label} failed: ${e.message}`);
          if (e.code === 'TOKEN' || e.code === 'ENOSPC') this.queue = []; // the rest would fail the same way
        }
        this.current = null;
        await sleep(1000);
      }
    } finally { this.running = false; this.waiting = false; this.current = null; }
  }

  check(job) { if (job.cancelled) throw new Error('stopped'); }

  async importOne(job) {
    const free = await fsp.statfs(this.archive.root).then((s) => s.bavail * s.bsize, () => Infinity);
    if (free < MIN_FREE) throw Object.assign(new Error('less than 500 MB free on the disk'), { code: 'ENOSPC' });

    const index = await this.client.json(`${job.path}Index.json`);
    if (!index?.Feeds) throw new Error("F1's archive has no files for this session yet");
    const info = await this.client.json(`${job.path}SessionInfo.json`);
    const state = info?.ArchiveStatus?.Status;
    if (state && state !== 'Complete') throw new Error(`F1 is still putting this session's archive together (${state}). Try again later.`);

    const saved = Importer.match(await this.archive.list(), job);
    if (saved && job.newOnly) throw new Error('saved here in the meantime; replacing it needs the secret');
    // Keep the name an already saved session goes by, so it stays one session.
    let identity = { ...job.info, ...info, Meeting: { ...job.info.Meeting, ...info?.Meeting }, Path: job.path };
    if (saved) {
      const old = await this.archive.load(saved.id).then((d) => d.state?.SessionInfo, () => null);
      if (old?.Name) identity = { ...identity, Path: old.Path, Name: old.Name, StartDate: old.StartDate, GmtOffset: old.GmtOffset };
    }

    const rows = {};
    const want = TOPICS.filter((t) => index.Feeds[t]?.StreamPath);
    for (const [i, t] of want.entries()) {
      this.check(job);
      job.step = `Downloading ${t.replace(/\.z$/, '')} (${i + 1} of ${want.length})`;
      job.pct = Math.round((i / want.length) * 60);
      const text = await this.client.text(`${job.path}${index.Feeds[t].StreamPath}`);
      const got = [], all = (text || '').split(/\r?\n/);
      // Every line ends with a line break: text after the last one is a download cut short.
      const tail = all.pop();
      if (tail) { try { JSON.parse(splitLine(tail)[1]); all.push(tail); } catch { throw new Error(`the download of ${t.replace(/\.z$/, '')} was cut short; try again`); } }
      for (const line of all) { const x = line && splitLine(line); if (x) got.push(x); }
      if (got.length) rows[t] = got;
    }
    const missing = NEEDED.filter((t) => !rows[t]);
    if (missing.length) throw new Error(`F1's archive has no ${missing.join(' or ')} for this session`);

    this.check(job);
    job.step = 'Putting the recording together';
    job.pct = 60;
    const races = await this.racesOf(job.year);
    const meta = describe({ SessionInfo: identity }, races);
    const dir = saved ? saved.id.split('/').join(path.sep) : await this.archive.folderFor(meta);
    const abs = path.join(this.archive.root, dir);
    await fsp.mkdir(abs, { recursive: true });
    const tmp = path.join(abs, '.import.tmp');
    const gz = zlib.createGzip({ level: 6 }), ws = fs.createWriteStream(tmp);
    const failed = new Promise((_, rej) => { gz.on('error', rej); ws.on('error', rej); });
    failed.catch(() => {});
    gz.pipe(ws);
    const total = Object.values(rows).reduce((n, r) => n + r.length, 0);
    let written = 0;
    try {
      const r = await convert(rows, {
        identity, leadMs: this.leadMs,
        write: async (line) => {
          if (++written % 500 === 0) { this.check(job); job.pct = 60 + Math.min(38, Math.round((written / total) * 38)); }
          if (!gz.write(`${line}\n`)) await Promise.race([once(gz, 'drain'), failed]);
        },
      });
      gz.end();
      await Promise.race([once(ws, 'close'), failed]);
      if (!r.lines) throw new Error("F1's archive has no timing for this session");
      if (r.bad > total * 0.05) throw new Error(`${r.bad} of ${total} lines in F1's archive couldn't be read`);
      // Never swap a recording with car positions for one without.
      if (!r.positions && saved?.recorded && await this.hasPositions(saved)) throw new Error("F1's copy has no car positions; kept your own recording");
      const id = await this.archive.putImported(dir, meta, r.state, r.history, tmp, { positions: r.positions > 0 });
      return {
        id, lines: r.lines, positions: r.positions,
        passes: r.history.entries.filter((e) => e.k === 'pass').length,
      };
    } catch (e) {
      gz.destroy(); ws.destroy();
      await fsp.rm(tmp, { force: true });
      if (!saved) await fsp.rmdir(abs).catch(() => {}); // only if nothing else is in it
      throw e;
    }
  }
}
