// The routes of comparison, strategy, history, alerts and profiles. server.js hands every request
// to handle() and every item of the live feed to observe().
import fs from 'node:fs/promises';
import path from 'node:path';
import { COMPOUNDS, History, METRICS } from './analytics.js';
import { describe } from './archive.js';
import { Compare } from './compare.js';
import { fail } from './errors.js';
import { Budget, tooMany } from './guard.js';
import { LiveTelemetry, Lru, RecordedTelemetry } from './telemetry.js';
import { feedFiles } from './recorder.js';
import { Alerts } from './notify.js';
import { ProfileStore } from './profilestore.js';
import { onOff } from './settings.js';
import { analyse, review } from '../public/strategy.js';

// The body as text. Too much of it is refused with 413; what is still on its way is left unread.
export function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const over = () => { req.res?.setHeader?.('Connection', 'close'); reject(fail(413, `That's too much at once: at most ${Math.round(limit / 1024)} kB.`)); };
    if (Number(req.headers['content-length']) > limit) return over();
    const chunks = [];
    let size = 0;
    const data = (c) => {
      size += c.length;
      if (size > limit) { req.off('data', data); req.pause(); return over(); }
      chunks.push(c);
    };
    req.on('data', data);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
    req.on('close', () => reject(fail(400, 'The request was cut off.')));
  });
}

// Calls `fn` at once and then at most every `ms`, always with the last value in the end.
export function bundle(fn, ms) {
  let timer = null, next = null;
  const tick = () => { timer = null; if (next) { const v = next; next = null; run(v); } };
  const run = (v) => { timer = setTimeout(tick, ms); timer.unref?.(); fn(...v); };
  return (...v) => { if (timer) next = v; else run(v); };
}

// What is worked out per request. The page asks for one or two at a time and at most some ten when a view
// opens; a loop that asks for more would keep the live feed waiting.
const WORK = /^\/api\/(?:compare|strategy|history)(?:\/|$)/;

const whole = (v, min, max) => (/^\d{1,15}$/.test(v ?? '') && Number(v) >= min && Number(v) <= max ? Number(v) : null);

export class Beta {
  constructor(deps) {
    Object.assign(this, { env: process.env, needSecret: false, trustProxy: true }, deps);
    this.tele = new LiveTelemetry();
    this.recorded = new RecordedTelemetry({ archive: this.archive });
    this.loaded = new Lru(4);
    this.loading = new Map(); // id → being read, shared by everyone who asks meanwhile
    this.plans = new Lru(100); // strategy answers
    this.compare = new Compare({ sessions: { get: (id) => this.session(id) }, live: this.tele, recorded: this.recorded, demo: this.demo });
    this.routes = new Map([
      ['/api/compare/laps', { GET: (q) => this.compare.laps(q.get('id') || 'live') }],
      ['/api/compare/telemetry', { GET: (q) => this.telemetry(q) }],
      ['/api/strategy', { GET: (q) => this.strategy(q) }],
      ['/api/strategy/review', { GET: (q) => this.strategy(q, true) }],
      ['/api/history/search', { GET: (q) => this.search(q) }],
      ['/api/history/session', { GET: (q) => this.history.session(q.get('id')) }],
      ['/api/history/trends', { GET: (q) => this.trends(q) }],
      ['/api/history/season', { GET: (q) => this.history.season(this.year(q, 'year') ?? new Date().getUTCFullYear()) }],
      ['/api/history/laps', { GET: (q) => this.history.laps({ circuit: this.text(q, 'circuit'), code: this.text(q, 'code') || 'Q', compound: this.compound(q) }) }],
      ['/api/history/strategies', { GET: (q) => this.history.strategies({ circuit: this.text(q, 'circuit'), code: this.text(q, 'code') || 'R', compound: this.compound(q) }) }],
      ['/api/alerts', { GET: (q) => this.alertList(q) }],
      ['/api/alerts/config', { GET: () => this.alerts.config(this.needSecret), PUT: (q, b, id, req) => { this.trusted(req); return this.alerts.configure(b, this.needSecret); } }],
      ['/api/alerts/test', { POST: (q, b, id, req) => { if (b.channel === 'discord') this.trusted(req); return this.alerts.test(b); } }],
      ['/api/alerts/push', { POST: (q, b) => this.alerts.subscribe(b), PUT: (q, b) => this.alerts.change(b), DELETE: (q, b) => this.alerts.unsubscribe(b) }],
      ['/api/profiles', { GET: () => this.profiles.list(), POST: async (q, b) => ({ status: 201, body: await this.profiles.create(b.profile) }) }],
      ['/api/profiles/', { PUT: (q, b, id) => this.profiles.update(id, b.rev, b.profile), DELETE: (q, b, id) => this.profiles.remove(id, b.rev) }],
    ]);
    const { DISCORD_WEBHOOK_URL, PUSH_CONTACT } = this.env;
    this.work = new Budget({ each: [60, 5], socket: [240, 32], total: [300, 40], trustProxy: this.trustProxy });
    this.alerts = new Alerts({ dataDir: this.dataDir, demo: this.demo, off: !onOff('ALERTS', true, { env: this.env }), webhook: DISCORD_WEBHOOK_URL || '', contact: PUSH_CONTACT || '', broadcast: this.broadcast, log: this.log });
    this.history = new History({ archive: this.archive, dir: path.join(this.dataDir, 'analytics'), log: this.log, getRaces: this.getRaces, jolpica: this.jolpica });
    this.profiles = new ProfileStore({ file: path.join(this.dataDir, 'profiles.json'), log: this.log, onChange: bundle((rev) => this.broadcast('profiles', { rev }), 1000) }); // every open page fetches the list for one
  }

  // Reads what is kept on disk; call once before the first request.
  async open() { await this.profiles.load(); await this.alerts.open(); }

  // Every item of the live feed, after it went into `state`. Whatever goes wrong here must not
  // reach the feed.
  observe(item, state, key) {
    try { this.tele.see(item, key); } catch (e) { this.oops('telemetry', e); }
    try { this.alerts.observe(item, state, key); } catch (e) { this.oops('alerts', e); }
  }
  oops(what, e) {
    if (Date.now() - (this.oopsAt || 0) < 60000) return; // once a minute will do
    this.oopsAt = Date.now();
    this.log(`${what}: ${e.message}`);
  }

  // A session was saved or imported again: forget what was worked out from it.
  saved(id) { this.loaded.delete(id); this.plans = new Lru(100); this.recorded.forget(id); }

  async close() { await this.alerts.close(); await this.profiles.flush(); }

  // Answers a request if it is one of these, and says whether it was.
  async handle(req, res, url) {
    let route = this.routes.get(url.pathname), id = null;
    if (!route) { // /api/profiles/<id>
      const cut = url.pathname.lastIndexOf('/') + 1;
      route = cut > 5 && cut < url.pathname.length && this.routes.get(url.pathname.slice(0, cut));
      id = decodeURIComponent(url.pathname.slice(cut));
    }
    if (!route || url.pathname.endsWith('/')) return false;
    try {
      const method = req.method === 'HEAD' ? 'GET' : req.method, fn = Object.hasOwn(route, method) && route[method];
      if (!fn) throw fail(405, 'This address can\'t be used that way.');
      const wait = WORK.test(url.pathname) && this.work.take(req);
      if (wait) throw tooMany(wait);
      const out = await fn(url.searchParams, method === 'GET' ? null : await this.body(req), id, req);
      await this.json(res, out?.status || 200, out?.status ? out.body : out);
    } catch (e) {
      if (!e.expose) this.log('request error', e);
      if (e.extra?.retryAfter && !res.headersSent) res.setHeader('Retry-After', String(e.extra.retryAfter));
      if (!res.headersSent) await this.json(res, e.expose ? e.status : 500, { error: e.expose ? e.message : 'Something went wrong here; the log says what.', ...(e.expose ? e.extra : {}) });
    }
    return true;
  }

  trusted(req) { if (!this.authorized(req)) throw fail(401, 'Wrong or missing secret.', { needSecret: true }); }

  // What a change was sent with: always a JSON object. Another website can't send that from
  // someone's browser without asking first.
  async body(req) {
    if (!this.isJson(req)) throw fail(415, 'JSON expected.');
    let b;
    const text = await readBody(req);
    try { b = JSON.parse(text); } catch { throw fail(400, 'That isn\'t valid JSON.'); }
    if (b === null || typeof b !== 'object' || Array.isArray(b)) throw fail(400, 'A JSON object expected.');
    return b;
  }

  // ---------- sessions ----------
  // "live" or a saved session's id → { id, key, session, state, entries, recorded, folder }.
  async session(id) {
    if (id === 'live') {
      const { state, entries, key } = this.live();
      if (!key) throw fail(404, 'There is no session yet.');
      const d = describe(state, this.getRaces());
      const dir = this.archive.dirs.get(key), folder = dir ? dir.split(path.sep).join('/') : null;
      const recorded = Boolean(folder) && (await feedFiles(this.archive.resolve(folder).abs)).length > 0;
      return { id: 'live', key, state, entries, recorded, folder, session: about(d) };
    }
    let abs;
    try { ({ id, abs } = this.archive.resolve(id)); } catch { throw fail(400, 'That isn\'t a session.'); }
    const st = await fs.stat(path.join(abs, 'info.json')).catch(() => null);
    if (!st) throw fail(404, 'This session isn\'t saved here.');
    const hit = this.loaded.get(id);
    if (hit && hit.at === st.mtimeMs) return hit.s;
    if (!this.loading.has(id)) this.loading.set(id, this.read(id, abs, st.mtimeMs).finally(() => this.loading.delete(id)));
    return this.loading.get(id);
  }
  async read(id, abs, at) {
    let d;
    try { d = await this.archive.load(id); } catch { throw fail(404, 'This session\'s files can\'t be read.'); }
    const s = {
      id, key: d.info.key, state: d.state || {}, entries: Array.isArray(d.history?.entries) ? d.history.entries.filter((e) => e && typeof e === 'object') : [],
      recorded: (await feedFiles(abs)).length > 0, folder: id, session: about(d.info),
    };
    this.loaded.set(id, { at, s });
    return s;
  }

  alertList(q) {
    const since = q.has('since') ? whole(q.get('since')?.slice(0, 15), 0, Number.MAX_SAFE_INTEGER) : 0, limit = q.has('limit') ? whole(q.get('limit'), 1, 200) : 100;
    if (since == null) throw fail(400, '"since" must be a time in milliseconds.');
    if (limit == null) throw fail(400, '"limit" must be a whole number from 1 to 200.');
    return this.alerts.view(since, limit);
  }

  // ---------- history ----------
  text(q, k) {
    const v = (q.get(k) || '').trim();
    if (v.length > 100) throw fail(400, `"${k}" is too long.`);
    return v;
  }
  year(q, k) {
    if (!q.get(k)) return null;
    const y = whole(q.get(k), 1950, new Date().getUTCFullYear() + 1);
    if (y == null) throw fail(400, `"${k}" must be a year.`);
    return y;
  }
  compound(q) {
    const c = q.get('compound') || null;
    if (c && !COMPOUNDS.includes(c)) throw fail(400, `"compound" must be one of ${COMPOUNDS.join(', ')}.`);
    return c;
  }
  names(q, k) { // "VER,NOR" → ['VER', 'NOR']; left out → null
    if (!q.has(k)) return null;
    const v = q.get(k).split(',').map((x) => x.trim()).filter(Boolean);
    if (v.length > 30 || v.some((x) => x.length > 60)) throw fail(400, `"${k}" is too long.`);
    return v;
  }
  search(q) {
    const limit = q.has('limit') ? whole(q.get('limit'), 1, 200) : 50, offset = q.has('offset') ? whole(q.get('offset'), 0, 1e6) : 0;
    if (limit == null || offset == null) throw fail(400, '"limit" must be from 1 to 200, and "offset" a whole number.');
    return this.history.search({ season: this.year(q, 'season'), compound: this.compound(q), limit, offset, ...Object.fromEntries(['event', 'driver', 'team', 'code', 'q'].map((k) => [k, this.text(q, k)])) });
  }
  trends(q) {
    const metric = q.get('metric') || '';
    if (!Object.hasOwn(METRICS, metric)) throw fail(400, `"metric" must be one of ${Object.keys(METRICS).join(', ')}.`);
    return this.history.trends({ metric, season: this.year(q, 'season'), drivers: this.names(q, 'drivers'), teams: this.names(q, 'teams'), code: this.text(q, 'code'), compound: this.compound(q) });
  }

  // ---------- comparison and strategy ----------
  telemetry(q) {
    const points = q.has('points') ? whole(q.get('points'), 100, 1000) : 400;
    if (points == null) throw fail(400, '"points" must be a whole number from 100 to 1000.');
    if (!q.get('ref')) throw fail(400, 'Which lap is the reference? ("ref")');
    return this.compare.telemetry(q.get('ref'), q.getAll('with').slice(0, 10), points);
  }

  // The plans from here on, or (`back`) a look back at a race that is over.
  async strategy(q, back = false) {
    const driver = q.get('driver') || '', lap = q.get('lap');
    if (!/^\d{1,3}$/.test(driver)) throw fail(400, '"driver" must be a car number.');
    if (!back && lap != null && whole(lap, 1, 200) == null) throw fail(400, '"lap" must be a whole number from 1.');
    const s = await this.session(q.get('id') || 'live');
    // One takes up to 0.2 s, and nothing else runs meanwhile. The same question gets the same answer:
    // for a saved session as long as it's in memory, for the one that is on for two seconds.
    const key = `${s.id}|${Number(driver)}|${back ? 'review' : lap == null ? '' : Number(lap)}`, hit = this.plans.get(key);
    if (hit && hit.key === s.key && (s.id === 'live' ? Date.now() - hit.at < 2000 : hit.of === s.entries)) return hit.plan;
    const plan = back ? review({ state: s.state, history: s.entries, driver: String(Number(driver)) }) : analyse({ state: s.state, history: s.entries, driver: String(Number(driver)), atLap: lap == null ? null : Number(lap) });
    this.plans.set(key, { key: s.key, at: Date.now(), of: s.id === 'live' ? null : s.entries, plan });
    return plan;
  }
}

const about = (d) => ({ name: d?.name || '', circuit: d?.circuit || '', year: d?.year ?? null, round: d?.round ?? null, code: d?.code || '', start: d?.start || null, meeting: d?.meeting || '' });
