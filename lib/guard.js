// What stands between a request and the rest of the server: which names the page answers to, which
// websites may change anything, how many live streams there can be and how much anybody can ask for.
import crypto from 'node:crypto';
import net from 'node:net';
import { fail } from './errors.js';

// Names nobody can register on the internet, so no website can point one at this server.
const LOCAL = /(^|\.)(localhost|home\.arpa|local|lan|home|internal|localdomain)$/;
const hostOf = (s) => {
  try { return new URL(`http://${s}`).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, ''); } catch { return ''; }
};

// `allowed` is ALLOWED_HOSTS: the public names the page is reached at. A website can point its own
// name at a server on your network (DNS rebinding) and then read and use it like its own; it can't
// do that with an IP address, a local name or a name on the list.
export function hostCheck(allowed) {
  const given = String(allowed || '').split(/[\s,]+/).filter(Boolean), names = new Set(), bad = [];
  for (const s of given) { const h = hostOf(s.replace(/^https?:\/\//i, '').replace(/\/.*$/, '')); if (/^[a-z0-9_.:-]+$/.test(h) && /[a-z0-9]/.test(h)) names.add(h); else bad.push(s); }
  return {
    on: names.size > 0,
    bad, // what was in the list and isn't a name
    empty: names.size === 0 && Boolean(String(allowed || '').trim()), // something is set, but no name
    ok(host) {
      if (!names.size || !host) return true; // no list, or not a browser
      const h = hostOf(host);
      return Boolean(h) && (net.isIP(h) !== 0 || !h.includes('.') || LOCAL.test(h) || names.has(h));
    },
  };
}

// Browsers say which site a change comes from. Tools like curl send no Origin, and carry nobody's
// browser along. X-Forwarded-Host is there for proxies that rewrite Host; another site can't set it.
export function sameSite(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  let host;
  try { host = new URL(origin).host; } catch { return false; }
  const plain = (h) => String(h || '').trim().toLowerCase().replace(/:(80|443)$/, '');
  return [req.headers.host, ...String(req.headers['x-forwarded-host'] || '').split(',')].some((h) => h && plain(h) === plain(host));
}

// Who is asking. Behind a reverse proxy everyone comes from the proxy's address, and the last forwarded
// address (the one the proxy itself added) tells them apart. Whoever reaches the server directly can
// write anything there, so everything below also has a limit per socket address and one for all.
// TRUST_PROXY=0: no proxy, only the socket's address counts.
const socketOf = (req) => String(req.socket?.remoteAddress || '');
export const visitorOf = (req, trustProxy = true) => (trustProxy ? `${socketOf(req)} ${String(req.headers['x-forwarded-for'] || '').split(',').pop().trim().slice(0, 60)}` : socketOf(req));

// The address the page was asked for at, for links that leave it: "https://f1.example.com/", or '' when it
// can't be told. Whoever asks can write anything in these headers: only http and https, only a name the
// page answers to, and what a proxy would have added only if there is one.
export function siteOf(req, hosts, trustProxy = true) {
  const one = (k) => String(req.headers[k] || '').split(',')[0].trim(), fine = (h) => /^(?:[\w.-]+|\[[\da-f:.]+\])(?::\d{1,5})?$/i.test(h) && hosts.ok(h);
  const host = [trustProxy ? one('x-forwarded-host') : '', one('host')].find(fine);
  if (!host) return '';
  const said = trustProxy ? one('x-forwarded-proto').toLowerCase() : '';
  return `${['http', 'https'].includes(said) ? said : /:\d+$/.test(host) ? 'http' : 'https'}://${host}/`;
}

// Every live stream holds its own copy of the delay buffer until it's read. One socket address can't
// have them all: some are kept for the others.
export class StreamLimit {
  constructor({ total = 200, each = 40, socket = Math.ceil(total * 0.8), trustProxy = true } = {}) { Object.assign(this, { total, each, socket, trustProxy, open: 0, by: new Map(), bySocket: new Map() }); }
  take(req) {
    const who = visitorOf(req, this.trustProxy), from = socketOf(req);
    if (this.open >= this.total || (this.by.get(who) || 0) >= this.each || (this.bySocket.get(from) || 0) >= this.socket) return null;
    const add = (m, k, n) => { const v = (m.get(k) || 0) + n; if (v > 0) m.set(k, v); else m.delete(k); };
    this.open++;
    add(this.by, who, 1); add(this.bySocket, from, 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.open--;
      add(this.by, who, -1); add(this.bySocket, from, -1);
    };
  }
}

// So much at once, and then so much a second: { each, socket, total } are [at once, a second]. The list
// is bounded: those who are back at full are dropped first (they lose nothing), then who was here
// longest ago.
export class Budget {
  constructor({ each, socket, total, trustProxy = true, most = 5000, now = Date.now }) { Object.assign(this, { each, socket, total, trustProxy, most, now, by: new Map(), all: { left: total[0], at: now() } }); }
  fill(b, [most, rate], t) { b.left = Math.min(most, b.left + Math.max(0, t - b.at) / 1000 * rate); b.at = t; return b; }
  at(key, size, t) {
    const b = this.fill(this.by.get(key) || { left: size[0], at: t }, size, t);
    b.size = size;
    this.by.delete(key); this.by.set(key, b); // the last one asked for is last
    return b;
  }
  parts(req, t) {
    const v = [this.at(`v ${visitorOf(req, this.trustProxy)}`, this.each, t), this.at(`s ${socketOf(req)}`, this.socket, t), this.fill(this.all, this.total, t)];
    if (this.by.size > this.most) {
      for (const [k, b] of this.by) if (b !== v[0] && b !== v[1] && this.fill(b, b.size, t).left >= b.size[0]) this.by.delete(k);
      for (const [k, b] of this.by) { if (this.by.size <= this.most) break; if (b !== v[0] && b !== v[1]) this.by.delete(k); }
    }
    return v;
  }
  // Seconds to wait until there is one again; 0: go ahead. Asking changes nothing; pay() takes one.
  wait(req) {
    const [v, s, all] = this.parts(req, this.now()), of = (b, [, rate]) => (b.left >= 1 ? 0 : (1 - b.left) / rate);
    return Math.ceil(Math.max(of(v, this.each), of(s, this.socket), of(all, this.total)));
  }
  // The same for this visitor alone, whatever the others did.
  waitOwn(req) { const [v] = this.parts(req, this.now()); return v.left >= 1 ? 0 : Math.ceil((1 - v.left) / this.each[1]); }
  pay(req) { for (const b of this.parts(req, this.now())) b.left = Math.max(0, b.left - 1); }
  // One request: takes one if there is one, and refuses it otherwise, which costs nothing.
  take(req) { const w = this.wait(req); if (!w) this.pay(req); return w; }
}

export const tooMany = (secs, what = 'Too many requests at once.') => fail(429, `${what} Try again in ${secs} ${secs === 1 ? 'second' : 'seconds'}.`, { retryAfter: secs });

// The shared secret: wrong ones are counted per visitor and in total, and whoever gave too many isn't
// even compared any more, or guessing could go on behind the refusals. A right one costs nothing, and
// its visitor isn't held up when others use up the total. Without the header nothing was tried.
export class Secret {
  constructor(secret, { trustProxy = true, log = () => {}, now = Date.now } = {}) {
    Object.assign(this, { secret, log, now, trustProxy, good: new Set(), wrong: 0, said: -Infinity, timer: null, seen: new WeakMap() });
    this.own = new Budget({ each: [10, 10 / 60], socket: [80, 80 / 60], total: [100, 100 / 60], trustProxy, now });
  }
  // True or false; too many wrong ones are an error of their own (429). Once per request.
  ok(req) {
    if (!this.secret) return true;
    if (this.seen.has(req)) return this.seen.get(req);
    const given = req.headers['x-f1live-secret'];
    if (given === undefined || given === '') return false;
    const who = visitorOf(req, this.trustProxy), known = this.good.has(who);
    const wait = known ? this.own.waitOwn(req) : this.own.wait(req);
    if (wait) throw tooMany(wait, 'Too many wrong secrets.');
    const hash = (s) => crypto.createHash('sha256').update(String(s)).digest(), right = crypto.timingSafeEqual(hash(given), hash(this.secret));
    if (right) { this.good.delete(who); this.good.add(who); if (this.good.size > 100) this.good.delete(this.good.values().next().value); } else { this.own.pay(req); this.tell(); }
    this.seen.set(req, right);
    return right;
  }
  // At most a line a minute, however many there are; never what was given, or by whom.
  tell() {
    this.wrong++;
    const left = this.said + 60000 - this.now(), say = () => { this.timer = null; if (!this.wrong) return; this.log(`wrong secret given ${this.wrong} ${this.wrong === 1 ? 'time' : 'times'}${this.said > 0 ? ' since the last line about it' : ''}`); this.wrong = 0; this.said = this.now(); };
    if (left <= 0) say(); else if (!this.timer) { this.timer = setTimeout(say, left); this.timer.unref?.(); }
  }
}

// What the page may load and who may frame it. Inline styles stay: team colours are set that way.
export const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; media-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};
