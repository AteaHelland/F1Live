// The first round of a season from F1's own calendar page (formula1.com/en/racing/<year>), for
// the gap between seasons: F1 publishes the dates months before the calendar source (Jolpica)
// carries them. Dates only, as F1 prints them: no session times.
const BASE = (process.env.F1_CALENDAR_URL || 'https://www.formula1.com/en/racing').replace(/\/$/, '');
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// The page as plain text: scripts, styles and tags out, entities decoded, spaces collapsed.
export function pageText(html) {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&#x27;|&#39;|&rsquo;/g, "'")
    .replace(/\s+/g, ' ');
}

// { round: 1, place, name, startDate, endDate } from the page, or null if it can't be read.
export function parseFirstRound(html, year) {
  const text = pageText(html);
  // "ROUND 1 Bahrain FORMULA 1 GULF AIR BAHRAIN GRAND PRIX 2027 12 - 14 Mar" (also "30 Apr - 02 May").
  const m = /\bROUND\s*1\b\s*(.{1,160}?)\s(\d{1,2})(?:\s*([A-Za-z]{3}))?\s*[-–]\s*(\d{1,2})\s*([A-Za-z]{3})\b/i.exec(text);
  if (!m) return null;
  const [, between, d1, mon1, d2, mon2] = m;
  const m2 = MONTHS.indexOf(mon2.toLowerCase());
  const m1 = mon1 ? MONTHS.indexOf(mon1.toLowerCase()) : m2;
  if (m1 < 0 || m2 < 0) return null;
  const iso = (mon, day) => `${year}-${String(mon + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const startDate = iso(m1, Number(d1)), endDate = iso(m2, Number(d2));
  if (Number.isNaN(Date.parse(startDate)) || startDate > endDate) return null;
  // The place comes before F1's sponsor-heavy event name ("Bahrain FORMULA 1 GULF AIR ...").
  const place = between.replace(/^Flag of .*?(?=\s[A-Z])/, '').split(/\s+FORMULA\s*1\b/i)[0].trim().slice(0, 40);
  const full = /FORMULA\s*1\s+(.*?GRAND\s+PRIX|.*?GRANDE?\s+PR[EÉ]MIO.*?|.*?GRAN\s+PREMIO.*?)\s+\d{4}/i.exec(between);
  return { round: 1, place: place || null, name: full ? `Formula 1 ${full[1]}` : null, startDate, endDate };
}

export async function fetchFirstRound(year) {
  const res = await fetch(`${BASE}/${year}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; f1-home-dashboard/1.0)', Accept: 'text/html' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`formula1.com HTTP ${res.status}`);
  const first = parseFirstRound(await res.text(), year);
  if (!first) throw new Error('formula1.com: round 1 not found on the calendar page');
  return { season: year, ...first };
}
