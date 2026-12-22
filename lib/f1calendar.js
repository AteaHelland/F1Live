// Pre-season testing and the first round of a season, from F1's own calendar page
// (formula1.com/en/racing/<year>). Testing isn't in the calendar source (Jolpica) at all, and F1
// publishes the first race's dates months before Jolpica carries them. Dates only, as F1 prints
// them: no session times.
const BASE = (process.env.F1_CALENDAR_URL || 'https://www.formula1.com/en/racing').replace(/\/$/, '');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// The page as plain text: scripts, styles and tags out, entities decoded, spaces collapsed.
// Links to the testing page leave the word behind: the big "Next" card at the top calls testing
// "Round 1" and only its link says what it is.
export function pageText(html) {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?(?:<\/\1>|$)/gi, ' ')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<a\b[^>]*href="[^"]*testing[^"]*"[^>]*>/gi, ' TESTING ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;|&#39;|&rsquo;/g, "'")
    .replace(/\s+/g, ' ');
}

// "12 - 14 Mar" or "30 Apr - 02 May". The title before it can run straight into the first day
// ("... TESTING 202724 - 27 Feb"), so the year is allowed for.
const DATES = (year) => new RegExp(`(?:\\b|${year})(\\d{1,2})(?:\\s*([A-Za-z]{3}))?\\s*[-–]\\s*(\\d{1,2})\\s*(${MONTHS.join('|')})\\b`, 'gi');

// Every date range on the page with the text that leads up to it.
function entries(text, year) {
  const out = [];
  let from = 0;
  for (const m of text.matchAll(DATES(year))) {
    const m2 = MONTHS.indexOf(m[4].toLowerCase());
    const m1 = m[2] ? MONTHS.indexOf(m[2].toLowerCase()) : m2;
    const iso = (mon, day) => `${year}-${String(mon + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const startDate = iso(m1, m[1]), endDate = iso(m2, m[3]);
    if (m1 >= 0 && !Number.isNaN(Date.parse(startDate)) && !Number.isNaN(Date.parse(endDate)) && startDate <= endDate) {
      out.push({ lead: text.slice(from, m.index).slice(-240), startDate, endDate });
    }
    from = m.index + m[0].length;
  }
  return out;
}

// The place stands between the label and F1's sponsor-heavy title ("Bahrain FORMULA 1 GULF ...").
function placeOf(lead, label) {
  const s = lead.slice(lead.search(label)).replace(label, '').split(/\s*FORMULA\s*1\b/i)[0]
    .replace(/\b(NEXT RACE|NEXT|TESTING|UPCOMING)\b/gi, ' ').trim()
    .replace(/^Flag of (.+?) \1\b/, '$1').replace(/^Flag of /, '');
  return s && s.length <= 40 && !/\d/.test(s) ? s : null;
}

// { testing, first } from the page; either can be null.
export function parseSeasonStart(html, year, now = Date.now()) {
  const all = entries(pageText(html), year);
  const same = (a, b) => Boolean(a && b) && a.startDate === b.startDate && a.endDate === b.endDate;
  const strict = all.filter((e) => /PRE-?\s?SEASON TESTING\s*(\d{4})?\s*$/i.test(e.lead));
  const tests = (strict.length ? strict : all.filter((e) => /\bTESTING\b/i.test(e.lead) && !/GRAND PRIX|PR[EÉ]MIO|PREMIO/i.test(e.lead)))
    .filter((e, i, a) => a.findIndex((x) => same(x, e)) === i).sort((a, b) => a.startDate.localeCompare(b.startDate));
  const race = all.find((e) => [...e.lead.matchAll(/\bROUND\s*(\d+)/gi)].pop()?.[1] === '1' && !tests.some((t) => same(e, t)));
  const pick = (e, label) => ({ place: placeOf(e.lead, label), startDate: e.startDate, endDate: e.endDate });
  // Some years there are two tests: the one that is on or comes next counts.
  const before = tests.filter((t) => !race || t.endDate < race.startDate);
  const test = before.find((t) => !testingOver(t, now)) || before[before.length - 1];
  const testing = test ? pick(test, /\bTESTING\b/i) : null;
  const first = race ? { round: 1, ...pick(race, /\bROUND\s*1\b(?!.*\bROUND\s*1\b)/i) } : null;
  if (testing && !testing.place) testing.place = null;
  return { testing, first };
}

export async function fetchSeasonStart(year) {
  const res = await fetch(`${BASE}/${year}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; f1-home-dashboard/1.0)', Accept: 'text/html' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`formula1.com HTTP ${res.status}`);
  const { testing, first } = parseSeasonStart(await res.text(), year);
  if (!testing && !first) throw new Error('formula1.com: neither testing nor round 1 found on the calendar page');
  return { testing: testing && { season: year, ...testing }, first: first && { season: year, ...first } };
}

// ---------- live timing on testing days ----------
// F1's page gives no hours. Bahrain tests have run 07:00-16:00 UTC, so the dashboard connects
// from 04:00 to 18:00 UTC on each day: room for other hours, and a fresh connection every morning.
const OPEN_H = 4, CLOSE_H = 18;
export function testingOn(t, now = Date.now()) {
  if (!t) return false;
  const day = new Date(now).toISOString().slice(0, 10);
  const h = new Date(now).getUTCHours();
  return day >= t.startDate && day <= t.endDate && h >= OPEN_H && h < CLOSE_H;
}
export const testingOver = (t, now = Date.now()) => !t || now > Date.parse(`${t.endDate}T${CLOSE_H}:00:00Z`);
