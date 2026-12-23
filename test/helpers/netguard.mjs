// TEST ONLY. Loaded into the server under test with NODE_OPTIONS=--import, never by the server itself.
//
// Nothing a test starts may reach the internet: requests to this machine pass, everything else goes to
// the test's own "sink" (NETGUARD_SINK, see sink.js) as /<protocol>/<host>/<path>, or fails like an
// unreachable network when there is none.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';

const SINK = process.env.NETGUARD_SINK || '';
const local = (h) => /^(localhost|127(\.\d+){3}|\[?::1\]?)$/i.test(h || '');
const unreachable = (host) => Object.assign(new Error(`netguard: ${host} is not reachable from a test`), { code: 'ENETUNREACH' });

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const u = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (local(u.hostname)) return realFetch(input, init);
  if (!SINK) throw new TypeError('fetch failed', { cause: unreachable(u.hostname) });
  return realFetch(`${SINK}/${u.protocol.slice(0, -1)}/${u.host}${u.pathname}${u.search}`, init);
};

for (const [mod, proto] of [[http, 'http:'], [https, 'https:']]) {
  const real = mod.request, plain = http.request;
  mod.request = function request(a, b, c) {
    let opts = {}, cb = c;
    if (typeof a === 'string' || a instanceof URL) {
      const u = new URL(a);
      opts = { protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname + u.search };
      if (typeof b === 'function') cb = b; else Object.assign(opts, b);
    } else { opts = { ...a }; cb = b; }
    const host = opts.hostname || opts.host || 'localhost';
    if (local(host)) return real.call(mod, opts, cb);
    if (!SINK) {
      const req = new http.ClientRequest({ host: '127.0.0.1', port: 1, method: 'GET', createConnection: () => { const s = new net.Socket(); setImmediate(() => s.destroy(unreachable(host))); return s; } }, cb);
      return req;
    }
    const s = new URL(SINK);
    return plain.call(http, { method: opts.method, headers: opts.headers, timeout: opts.timeout, signal: opts.signal, hostname: s.hostname, port: s.port,
      path: `/${(opts.protocol || proto).slice(0, -1)}/${host}${opts.port ? `:${opts.port}` : ''}${opts.path || '/'}` }, cb);
  };
  mod.get = (...a) => { const r = mod.request(...a); r.end(); return r; };
}
const realTls = tls.connect;
tls.connect = (...a) => {
  const host = a.find((x) => x && typeof x === 'object')?.host || a.find((x) => typeof x === 'string');
  if (local(host)) return realTls(...a);
  throw unreachable(host);
};
syncBuiltinESMExports();
