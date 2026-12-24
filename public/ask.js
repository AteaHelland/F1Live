// fetch() for the dashboard's own server. When that (or a proxy in front of it) says there were too
// many requests, it waits as long as it's told to, asks once more, and then leaves it at that: the
// caller gets a plain message to show. Nothing here ever keeps asking.
export const TOO_MANY = 'Too many requests at once. Wait a moment, then try again.';
const LONGEST = 30; // seconds; told to wait longer than this, it doesn't ask again by itself

// Retry-After is in seconds or a date.
export function waitOf(header, now = Date.now()) {
  const s = String(header ?? '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, (t - now) / 1000) : 2;
}

export async function ask(url, opts, { get = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let res = await get(url, opts);
  if (res.status !== 429) return res;
  const secs = waitOf(res.headers.get('Retry-After'));
  if (secs <= LONGEST) {
    // Not everything that was told to wait at the very same moment again.
    await sleep(Math.max(1, secs) * 1000 + Math.random() * 700);
    res = await get(url, opts);
    if (res.status !== 429) return res;
  }
  // The server's own sentence when it sent one (too many wrong secrets is something else).
  const own = await res.json().catch(() => null);
  const error = typeof own?.error === 'string' && own.error && own.error.length < 300 ? own.error : TOO_MANY;
  return new Response(JSON.stringify({ error }), { status: 429, headers: { 'Content-Type': 'application/json' } });
}

// An answer that isn't what was asked for (null, a list left out) is an error like any other: it's said,
// and asked again, instead of a page that waits for ever. `lists`: what has to be a list in it.
export function shaped(d, ...lists) {
  if (d && typeof d === 'object' && !Array.isArray(d) && lists.every((k) => Array.isArray(d[k]))) return d;
  throw new Error('the server\'s answer made no sense');
}
