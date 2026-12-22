// Championship standings and session results from the Jolpica API (Ergast-compatible),
// cached in memory and on disk so a slow or offline API doesn't break the page.
import fs from 'node:fs/promises';
import path from 'node:path';

const SPACING_MS = 350;
const RETRY_MS = 60000;
const MAX_WAITING = 40; // about 15 seconds' worth

const name = (d) => [d?.givenName, d?.familyName].filter(Boolean).join(' ');

export class Jolpica {
  constructor({ dataDir, base = 'https://api.jolpi.ca/ergast/f1' }) {
    this.dir = path.join(dataDir, 'jolpica');
    this.base = base.replace(/\/$/, '');
    this.mem = new Map();
    this.running = new Map(); // path → request under way, shared by everyone who asks meanwhile
    this.failed = new Map();  // path → { at, message }: left alone for a while after a failure
    this.gate = Promise.resolve();
    this.waiting = 0;
  }

  // One request at a time, SPACING_MS apart: Jolpica allows 4 a second and 500 an hour. When it
  // says "too many" (429), everything waits as long as it asks for (at most a minute).
  async fetchJson(p) {
    if (this.waiting >= MAX_WAITING) throw new Error('too many requests at once');
    this.waiting++;
    const turn = this.gate;
    let release;
    this.gate = new Promise((r) => { release = r; });
    await turn;
    let wait = SPACING_MS;
    try {
      const res = await fetch(`${this.base}/${p}/?format=json&limit=100`, {
        headers: { 'User-Agent': 'f1-home-dashboard/1.0' }, signal: AbortSignal.timeout(15000),
      });
      if (res.status === 429) wait = Math.min(60, Math.max(2, Number(res.headers.get('retry-after')) || 5)) * 1000;
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return (await res.json()).MRData;
    } finally { this.waiting--; setTimeout(release, wait); }
  }

  // GET <base>/<p>?format=json with a time-to-live; serves stale data if the API fails.
  async get(p, ttlMs) {
    const file = path.join(this.dir, `${p.replace(/[^\w-]+/g, '_')}.json`);
    let hit = this.mem.get(p);
    if (!hit) {
      try { hit = JSON.parse(await fs.readFile(file, 'utf8')); this.mem.set(p, hit); } catch {}
    }
    if (hit && Date.now() - hit.at < ttlMs) return hit.data;
    const bad = this.failed.get(p);
    if (bad && Date.now() - bad.at < RETRY_MS) {
      if (hit) return hit.data;
      throw new Error(`Jolpica: ${bad.message}`);
    }
    if (!this.running.has(p)) this.running.set(p, this.load(p, file).finally(() => this.running.delete(p)));
    try { return await this.running.get(p); }
    catch (e) {
      if (hit) return hit.data;
      throw new Error(`Jolpica: ${e.message}`);
    }
  }

  async load(p, file) {
    let data;
    try {
      data = await this.fetchJson(p).catch((e) => { if (e.status === 429) return this.fetchJson(p); throw e; });
    } catch (e) {
      this.failed.set(p, { at: Date.now(), message: e.message });
      throw e;
    }
    this.failed.delete(p);
    const hit = { at: Date.now(), data };
    this.mem.set(p, hit);
    // Not being able to write the cache is no reason to withhold the data.
    try {
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(file, JSON.stringify(hit));
    } catch {}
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

  async season(year) {
    const d = await this.get(`${year}/races`, 6 * 3600000);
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

  async results(year, round, kind, ttlMs = 30 * 60000) {
    const p = { race: 'results', sprint: 'sprint', qualifying: 'qualifying' }[kind];
    if (!p) throw new Error('bad kind');
    // Fresh results can still change (penalties), older ones are settled.
    let d = await this.get(`${year}/${round}/${p}`, ttlMs);
    // Not published yet: look again after five minutes, not after the usual time.
    if (!d?.RaceTable?.Races?.[0]) d = await this.get(`${year}/${round}/${p}`, 5 * 60000);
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
