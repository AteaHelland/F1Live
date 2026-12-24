// Championship standings and session results from the Jolpica API (Ergast-compatible),
// cached in memory and on disk so a slow or offline API doesn't break the page.
import fs from 'node:fs/promises';
import path from 'node:path';
import { causeOf, plain, seldom } from './errors.js';

const SPACING_MS = 350;
const RETRY_MS = 60000;
const MAX_WAITING = 40; // about 15 seconds' worth
// Of the 500 requests an hour Jolpica allows, what may go to season statistics: the rest is for the
// calendar, standings and results.
const BULK_AN_HOUR = 300;
const SEASON = 75; // requests for one season at most
export const SETTLED = 7 * 86400000; // how long the results of a round that isn't the latest are kept

export const KINDS = { race: 'results', sprint: 'sprint', qualifying: 'qualifying' };
const name = (d) => [d?.givenName, d?.familyName].filter(Boolean).join(' ');

export class Jolpica {
  constructor({ dataDir, base = 'https://api.jolpi.ca/ergast/f1', log = () => {} }) {
    this.rarely = seldom(log);
    this.dir = path.join(dataDir, 'jolpica');
    this.base = base.replace(/\/$/, '');
    this.mem = new Map();
    this.running = new Map(); // path → request under way, shared by everyone who asks meanwhile
    this.failed = new Map();  // path → { at, message }: left alone for a while after a failure
    this.queue = [];        // requests waiting for their turn
    this.bulk = [];         // and those of season statistics: only when nothing else waits
    this.busy = false;
    this.bulkAt = [];       // when the latter were made, over the last hour
    this.booked = new Set(); // { left }: what the statistics being fetched still need
  }

  // One request at a time, SPACING_MS apart: Jolpica allows 4 a second and 500 an hour. When it
  // says "too many" (429), everything waits as long as it asks for (at most a minute).
  fetchJson(p, bulk) {
    if (!bulk && this.queue.length >= MAX_WAITING) return Promise.reject(new Error('too many requests at once'));
    return new Promise((resolve, reject) => {
      (bulk ? this.bulk : this.queue).push({ p, bulk, resolve, reject });
      this.next();
    });
  }
  async next() {
    if (this.busy) return;
    const job = this.queue.shift() || this.bulk.shift();
    if (!job) return;
    this.busy = true;
    if (job.bulk) { this.bulkAt.push(Date.now()); if (job.bulk.left > 0) job.bulk.left--; }
    let wait = SPACING_MS;
    try {
      const res = await fetch(`${this.base}/${job.p}/?format=json&limit=100`, {
        headers: { 'User-Agent': 'f1-home-dashboard/1.0' }, signal: AbortSignal.timeout(15000),
      });
      if (res.status === 429) wait = Math.min(60, Math.max(2, Number(res.headers.get('retry-after')) || 5)) * 1000;
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      job.resolve((await res.json()).MRData);
    } catch (e) { job.reject(e); }
    setTimeout(() => { this.busy = false; this.next(); }, wait);
  }

  // Room in this hour for a season's statistics: { left }, to hand to season() and results() and give
  // back with release(). Without room it throws { minutes } until there may be some.
  async book(year) {
    const need = await this.costOf(year);
    const now = Date.now();
    this.bulkAt = this.bulkAt.filter((t) => now - t < 3600000);
    const taken = this.bulkAt.length + [...this.booked].reduce((a, b) => a + b.left, 0);
    if (need && taken + need > BULK_AN_HOUR) {
      const over = taken + need - BULK_AN_HOUR, free = this.bulkAt[Math.min(over, this.bulkAt.length) - 1];
      throw Object.assign(new Error('no room this hour'), { minutes: free ? Math.max(1, Math.ceil((free + 3600000 - now) / 60000)) : 60 });
    }
    const b = { left: need };
    this.booked.add(b);
    return b;
  }
  release(b) { this.booked.delete(b); }
  // How many requests a season's statistics would take now: none for what is kept.
  async costOf(year) {
    if (!await this.kept(`${year}/races`, 6 * 3600000)) return SEASON;
    const done = (await this.season(year)).races.filter((r) => r.done);
    let n = 0;
    for (const r of done) for (const kind of ['results', 'qualifying', ...(r.hasSprint ? ['sprint'] : [])]) if (!await this.kept(`${year}/${r.round}/${kind}`, SETTLED)) n++;
    return n;
  }
  async kept(p, ttlMs) { const hit = await this.hitOf(p); return Boolean(hit && Date.now() - hit.at < ttlMs); }

  fileOf(p) { return path.join(this.dir, `${p.replace(/[^\w-]+/g, '_')}.json`); }
  async hitOf(p) {
    if (!this.mem.has(p)) { try { this.mem.set(p, JSON.parse(await fs.readFile(this.fileOf(p), 'utf8'))); } catch (e) { if (e.code !== 'ENOENT') this.rarely(`Jolpica: a kept answer can't be read (${e.code || 'damaged'}); it is fetched again`); } }
    return this.mem.get(p);
  }

  // GET <base>/<p>?format=json with a time-to-live; serves stale data if the API fails.
  async get(p, ttlMs, bulk) {
    const hit = await this.hitOf(p);
    if (hit && Date.now() - hit.at < ttlMs) return hit.data;
    const bad = this.failed.get(p);
    if (bad && Date.now() - bad.at < RETRY_MS) {
      if (hit) return hit.data;
      throw new Error(`Jolpica: ${bad.message}`);
    }
    if (!this.running.has(p)) this.running.set(p, this.load(p, bulk).finally(() => this.running.delete(p)));
    try { return await this.running.get(p); }
    catch (e) {
      if (hit) return hit.data;
      throw new Error(`Jolpica: ${e.message}`);
    }
  }

  async load(p, bulk) {
    let data;
    try {
      data = await this.fetchJson(p, bulk).catch((e) => { if (e.status === 429) return this.fetchJson(p, bulk); throw e; });
    } catch (e) {
      const message = plain(e, 'can\'t be reached');
      if (message !== e.message) this.rarely(`Jolpica: ${p}: ${causeOf(e)}`);
      this.failed.set(p, { at: Date.now(), message });
      throw Object.assign(new Error(message), { status: e.status });
    }
    this.failed.delete(p);
    const hit = { at: Date.now(), data };
    this.mem.set(p, hit);
    // Not being able to write the cache is no reason to withhold the data.
    try {
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(this.fileOf(p), JSON.stringify(hit));
    } catch (e) { this.rarely(`Jolpica: answers can't be kept in ${this.dir} (${e.code || e.message}); they are fetched again after a restart`); }
    return data;
  }

  async standings() {
    const fetchFor = async (which, ttl) => (await Promise.all([
      this.get(`${which}/driverstandings`, ttl), this.get(`${which}/constructorstandings`, ttl),
    ])).map((x) => x?.StandingsTable?.StandingsLists?.[0]);
    let [dl, cl] = await fetchFor('current', 20 * 60000);
    // From New Year until the first race the new season has no standings: show last season's.
    if (!dl && !cl) [dl, cl] = await fetchFor(new Date().getUTCFullYear() - 1, 86400000);
    return {
      season: Number(dl?.season || cl?.season) || null,
      round: Number(dl?.round || cl?.round) || 0,
      drivers: (dl?.DriverStandings || []).map((s) => ({
        pos: Number(s.position) || null, points: Number(s.points) || 0, wins: Number(s.wins) || 0,
        code: s.Driver?.code || '', number: s.Driver?.permanentNumber || '', name: name(s.Driver),
        team: s.Constructors?.[s.Constructors.length - 1]?.name || '',
      })),
      teams: (cl?.ConstructorStandings || []).map((s) => ({
        pos: Number(s.position) || null, points: Number(s.points) || 0, wins: Number(s.wins) || 0,
        name: s.Constructor?.name || '',
      })),
    };
  }

  async season(year, bulk) {
    const d = await this.get(`${year}/races`, 6 * 3600000, bulk);
    const now = Date.now();
    return {
      season: Number(year),
      races: (d?.RaceTable?.Races || []).map((r) => {
        const start = new Date(`${r.date}T${r.time || '12:00:00Z'}`).getTime();
        return {
          round: Number(r.round), name: r.raceName, date: r.date,
          hasSprint: Boolean(r.Sprint), done: start + 2 * 3600000 < now,
        };
      }),
    };
  }

  async results(year, round, kind, ttlMs = 30 * 60000, bulk) {
    const p = Object.hasOwn(KINDS, kind) && KINDS[kind];
    if (!p) throw new Error('bad kind');
    // Fresh results can still change (penalties), older ones are settled.
    let d = await this.get(`${year}/${round}/${p}`, ttlMs, bulk);
    // Not published yet: look again after five minutes, not after the usual time.
    if (!d?.RaceTable?.Races?.[0]) d = await this.get(`${year}/${round}/${p}`, 5 * 60000, bulk);
    const race = d?.RaceTable?.Races?.[0];
    if (!race) return { season: Number(year), round: Number(round), kind, rows: [] };
    const rows = (race.Results || race.SprintResults || race.QualifyingResults || []).map((r) => ({
      pos: r.position ? Number(r.position) : null, posText: r.positionText || r.position || '',
      code: r.Driver?.code || '', number: r.number || '', name: name(r.Driver),
      team: r.Constructor?.name || '', grid: r.grid != null ? Number(r.grid) : null,
      laps: r.laps != null ? Number(r.laps) : null, status: r.status || '',
      time: r.Time?.time || '', points: r.points != null ? Number(r.points) : null,
      fastest: r.FastestLap?.rank === '1', fastestTime: r.FastestLap?.Time?.time || '',
      q1: r.Q1 || '', q2: r.Q2 || '', q3: r.Q3 || '',
    }));
    return { season: Number(year), round: Number(round), kind, name: race.raceName, date: race.date, rows };
  }
}
