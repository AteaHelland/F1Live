// What stands between a request and the rest of the server: which names the page answers to, which
// websites may change anything, and how many live streams there can be.
import net from 'node:net';

// Names nobody can register on the internet, so no website can point one at this server.
const LOCAL = /(^|\.)(localhost|home\.arpa|local|lan|home|internal|localdomain)$/;
const hostOf = (s) => {
  try { return new URL(`http://${s}`).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, ''); } catch { return ''; }
};

// `allowed` is ALLOWED_HOSTS: the public names the page is reached at. A website can point its own
// name at a server on your network (DNS rebinding) and then read and use it like its own; it can't
// do that with an IP address, a local name or a name on the list.
export function hostCheck(allowed) {
  const names = new Set(String(allowed || '').split(/[\s,]+/).filter(Boolean)
    .map((s) => hostOf(s.replace(/^https?:\/\//, '').replace(/\/.*$/, ''))).filter(Boolean));
  return {
    on: names.size > 0,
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

// Every live stream holds its own copy of the delay buffer until it's read. Behind a reverse proxy
// the last forwarded address tells the visitors apart.
export class StreamLimit {
  constructor({ total = 200, each = 40 } = {}) { Object.assign(this, { total, each, open: 0, by: new Map() }); }
  take(req) {
    const who = `${req.socket.remoteAddress} ${String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()}`;
    const n = this.by.get(who) || 0;
    if (this.open >= this.total || n >= this.each) return null;
    this.open++;
    this.by.set(who, n + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.open--;
      const m = this.by.get(who) - 1;
      if (m > 0) this.by.set(who, m); else this.by.delete(who);
    };
  }
}

// What the page may load and who may frame it. Inline styles stay: team colours are set that way.
export const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; media-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
};
