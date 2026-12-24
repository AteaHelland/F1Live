// Season calendar from the Jolpica (Ergast-compatible) API, cached in memory and on disk.
import fs from 'node:fs/promises';
import path from 'node:path';
import { causeOf, plain, seldom } from './errors.js';
import { fetchSeasonStart, testingOver } from './f1calendar.js';

const API = (process.env.JOLPICA_URL || 'https://api.jolpi.ca/ergast/f1').replace(/\/$/, '');
const TTL = 6 * 3600 * 1000;
const RETRY = 5 * 60000; // after a failed try

// Rough session lengths (minutes), used to tell when a session is on.
const SESSION_DEFS = [
  ['FirstPractice', 'Practice 1', 60],
  ['SecondPractice', 'Practice 2', 60],
  ['ThirdPractice', 'Practice 3', 60],
  ['SprintQualifying', 'Sprint Qualifying', 45],
  ['SprintShootout', 'Sprint Qualifying', 45],
  ['Sprint', 'Sprint', 60],
  ['Qualifying', 'Qualifying', 60],
];

function iso(date, time) {
  if (!date) return null;
  return new Date(`${date}T${time || '12:00:00Z'}`).toISOString();
}

export function normalizeRaces(races) {
  return races.map((r) => {
    const sessions = [];
    for (const [key, name, mins] of SESSION_DEFS) {
      if (r[key]) sessions.push({ key, name, start: iso(r[key].date, r[key].time), minutes: mins, ...(r[key].time ? {} : { approx: true }) });
    }
    sessions.push({ key: 'Race', name: 'Race', start: iso(r.date, r.time), minutes: 120 });
    sessions.sort((a, b) => a.start.localeCompare(b.start));
    return {
      season: Number(r.season),
      round: Number(r.round),
      name: r.raceName,
      circuit: r.Circuit?.circuitName,
      locality: r.Circuit?.Location?.locality,
      country: r.Circuit?.Location?.country,
      sessions,
    };
  });
}

export function sessionEnd(s) {
  return new Date(s.start).getTime() + s.minutes * 60000;
}

// The weekend that is on now or comes next.
export function nextWeekend(races, now = Date.now()) {
  return races.find((r) => sessionEnd(r.sessions[r.sessions.length - 1]) + 3600000 > now) || null;
}

// True from `before` minutes before any session until `after` minutes after its scheduled end.
export function inLiveWindow(races, now = Date.now(), before = 45, after = 90) {
  for (const r of races) {
    for (const s of r.sessions) {
      const start = new Date(s.start).getTime();
      if (now >= start - before * 60000 && now <= sessionEnd(s) + after * 60000) return true;
    }
  }
  return false;
}

// Race day, from eight hours before the scheduled start: qualifying or the race itself can be moved
// up when the weather turns, and the calendar only hears of it later.
export function raceDay(races, now = Date.now()) {
  return races.some((r) => {
    const race = r.sessions.find((s) => s.key === 'Race');
    const start = race ? new Date(race.start).getTime() : NaN;
    return now >= start - 8 * 3600000 && now <= start;
  });
}

export class Schedule {
  constructor({ dataDir, log = () => {} }) {
    this.rarely = seldom(log);
    this.file = path.join(dataDir, 'schedule.json');
    this.races = [];
    this.teaser = null;   // the first round, while Jolpica has nothing ahead
    this.testing = null;  // pre-season testing, until it's over
    this.teaserError = null;
    this.fetchedAt = 0;
    this.triedAt = 0;
    this.running = null;
    this.error = null;
    this.nextError = null;
  }

  async load() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.races = saved.races || [];
      this.teaser = saved.teaser || null;
      this.testing = saved.testing || null;
      // Saved by a version that didn't know about testing: fetch again now.
      this.fetchedAt = 'testing' in saved ? saved.fetchedAt || 0 : 0;
    } catch {}
    await this.refresh();
  }

  async fetchSeason(year) {
    const res = await fetch(`${API}/${year}/races/?format=json&limit=100`, {
      headers: { 'User-Agent': 'f1-home-dashboard/1.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`calendar HTTP ${res.status}`);
    const j = await res.json();
    return normalizeRaces(j.MRData?.RaceTable?.Races || []);
  }

  // An empty answer counts as an answer: from New Year until Jolpica has the new season there
  // are no races at all, and asking every minute doesn't make them come sooner.
  refresh(force = false) {
    if (this.running) return this.running;
    const now = Date.now();
    if (!force && (now - this.fetchedAt < TTL || now - this.triedAt < RETRY)) return Promise.resolve();
    this.triedAt = now;
    this.running = this.fetchAll().finally(() => { this.running = null; });
    return this.running;
  }

  async fetchAll() {
    try {
      const year = new Date().getUTCFullYear();
      // Next year's calendar too, as soon as the data source has it: the front page needs it once
      // this season is over, and the calendar feed gets next year's dates early. It's often
      // published months before the data source carries it, so an empty answer is normal; if it
      // fails, keep what we had.
      let next = [];
      try { next = await this.fetchSeason(year + 1); this.nextError = null; }
      catch (e) {
        next = this.races.filter((r) => r.season === year + 1);
        this.nextError = this.why(e);
      }
      const races = (await this.fetchSeason(year)).concat(next);
      this.races = races;
      this.fetchedAt = Date.now();
      this.error = null;
      await this.refreshTeaser(year);
      // Fetched is fetched, whether it can be kept or not.
      await fs.writeFile(this.file, JSON.stringify({ fetchedAt: this.fetchedAt, races, teaser: this.teaser, testing: this.testing }))
        .catch((e) => this.rarely(`calendar: can't be kept in ${this.file} (${e.code || e.message}); it is fetched again after a restart`));
    } catch (e) {
      this.error = this.why(e);
    }
  }
  why(e) {
    const said = plain(e, 'can\'t be reached');
    if (said !== e.message) this.rarely(`calendar: ${causeOf(e)}`);
    return said;
  }

  // Before the first round, F1's own calendar page fills two gaps: pre-season testing, which the
  // calendar source never has, and the first round's dates while it has nothing ahead yet.
  async refreshTeaser(year) {
    const next = nextWeekend(this.races);
    if (next && next.round !== 1) { this.teaser = this.testing = null; return; }
    const season = next ? next.season : this.races.some((r) => r.season === year) ? year + 1 : year;
    try {
      const { testing, first } = await fetchSeasonStart(season);
      // Gone from the page while it's still to come or running: believe what it said before.
      if (testing || testingOver(this.testing) || this.testing.season !== season) this.testing = testing;
      this.teaser = next ? null : first;
      this.teaserError = null;
    } catch (e) {
      this.teaserError = this.why(e);
      if (next || this.teaser?.season !== season) this.teaser = null;
      if (this.testing?.season !== season) this.testing = null;
    }
  }

  view(now = Date.now()) {
    const next = nextWeekend(this.races, now);
    const t = this.teaser;
    return {
      fetchedAt: this.fetchedAt,
      error: this.error,
      next,
      teaser: !next && t && Date.parse(`${t.endDate}T23:59:59Z`) > now ? t : null,
      testing: testingOver(this.testing, now) ? null : this.testing,
      teaserError: this.teaserError || null,
      // When there's nothing ahead: which seasons we have, to say why.
      seasons: [...new Set(this.races.map((r) => r.season))],
    };
  }
}
