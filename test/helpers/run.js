// TEST ONLY. Starts the real server.js (and the stand-ins in test/) as child processes, talks to them,
// and leaves nothing behind: every child is stopped, every temporary folder removed, every wait ends.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const GUARD = new URL('./netguard.mjs', import.meta.url).href;
export const DEAD = 'http://127.0.0.1:1'; // nothing listens there: an address that always refuses
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const children = new Set(), dirs = new Set();
process.on('exit', () => {
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

export function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'f1live-test-'));
  dirs.add(d);
  return d;
}
export function removeDir(d) { fs.rmSync(d, { recursive: true, force: true }); dirs.delete(d); }

// Poll until `fn` gives something truthy.
export async function until(fn, { ms = 10000, every = 40, what = 'the condition' } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(every);
  }
}

// A free port in 4300-4399. Another test may grab it in between; launch() then tries the next.
let nextPort = process.pid % 100;
async function freePort() {
  for (let i = 0; i < 100; i++) {
    const port = 4300 + (nextPort++ % 100);
    const free = await new Promise((resolve) => {
      const s = net.createServer().once('error', () => resolve(false));
      s.listen(port, () => s.close(() => resolve(true)));
    });
    if (free) return port;
  }
  throw new Error('no free port in 4300-4399');
}

// The environment is written out rather than inherited, so nothing on this machine (a token, a
// webhook, a proxy) can leak into a test.
const baseEnv = () => ({ PATH: process.env.PATH, HOME: os.tmpdir(), NODE_OPTIONS: `--import=${GUARD}` });

async function launch(args, env, ready, ms = 15000) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    const child = spawn(process.execPath, args(port), { cwd: ROOT, env: { ...baseEnv(), ...env(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    // A failed test may forget one: it mustn't keep the test file going, and `exit` above ends it.
    child.unref(); child.stdout.unref(); child.stderr.unref();
    const p = { child, port, log: '' };
    child.stdout.on('data', (d) => { p.log += d; });
    child.stderr.on('data', (d) => { p.log += d; });
    p.exited = new Promise((resolve) => child.once('exit', (code, signal) => { children.delete(child); p.exit = { code, signal }; resolve(p.exit); }));
    // Its own "listening" line, so an answer from someone else's server on this port isn't taken for it.
    await until(() => p.exit || p.log.includes(ready(port)), { ms, what: `"${ready(port)}"; log so far:\n${p.log}` })
      .catch((e) => { child.kill('SIGKILL'); throw e; });
    if (!p.exit) return p;
    if (!p.log.includes('EADDRINUSE')) throw new Error(`${args(port).join(' ')} stopped while starting (${JSON.stringify(p.exit)}):\n${p.log}`);
  }
  throw new Error('no port could be kept');
}

async function kill(p) {
  p.child.kill('SIGKILL');
  await until(() => p.exit, { ms: 5000, what: 'the process to go' });
}
async function stop(p, signal = 'SIGTERM', ms = 9000) {
  if (p.exit) return p.exit;
  p.child.kill(signal);
  let timer;
  const r = await Promise.race([p.exited, new Promise((resolve) => { timer = setTimeout(resolve, ms, null); })]);
  clearTimeout(timer);
  if (r) return r;
  await kill(p);
  throw new Error(`the server didn't stop within ${ms} ms of ${signal}:\n${p.log}`);
}

// One request, exactly as written: the path isn't tidied up, any header (Host too) can be set.
export function request(port, target, { method = 'GET', headers = {}, body, ms = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    // Said outright: node sends a DELETE's body without a length, which the other side can't see.
    const length = body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) };
    const req = http.request({ host: '127.0.0.1', port, path: target, method, headers: { ...length, ...headers }, agent: false }, (res) => {
      const chunks = [];
      const done = () => {
        const raw = Buffer.concat(chunks), text = raw.toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, raw, text, json: () => JSON.parse(text) });
      };
      res.on('data', (c) => chunks.push(c));
      res.on('end', done);
      res.on('error', done);
    });
    req.setTimeout(ms, () => req.destroy(new Error(`no answer to ${method} ${target} within ${ms} ms`)));
    req.on('error', reject);
    req.end(body);
  });
}

// `visitors`: every api() call comes from somebody else, for tests that send more than one visitor may.
export async function startServer({ env = {}, dataDir, sink, visitors = false } = {}) {
  const own = !dataDir;
  let calls = 0;
  dataDir ||= tempDir();
  const p = await launch(() => ['server.js'], (port) => ({
    PORT: String(port), DATA_DIR: dataDir,
    LIVETIMING_URL: `${DEAD}/signalrcore`, LIVETIMING_STATIC_URL: `${DEAD}/static`, JOLPICA_URL: `${DEAD}/ergast/f1`,
    F1_CALENDAR_URL: `${DEAD}/racing`, F1TV_RENEW_URL: `${DEAD}/renew`,
    ...(sink ? { NETGUARD_SINK: sink.url } : {}), ...env,
  }), (port) => `f1 dashboard on :${port}`);
  const s = {
    port: p.port, pid: p.child.pid, dataDir,
    get log() { return p.log; },
    get running() { return !p.exit; },
    request: (target, o) => request(p.port, target, o),
    // JSON in, JSON out: { status, body }.
    async api(target, { method, body, headers = {}, ...o } = {}) {
      const r = await request(p.port, target, {
        ...o, method: method || (body === undefined ? 'GET' : 'POST'),
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(visitors ? { 'X-Forwarded-For': `10.9.${++calls >> 8}.${calls & 255}` } : {}), ...headers },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      let j;
      try { j = JSON.parse(r.text); } catch {}
      return { status: r.status, headers: r.headers, text: r.text, body: j };
    },
    stream: () => openStream(p.port),
    stop: (signal) => stop(p, signal),
    // Stops it if it's still there and removes the data folder it made itself.
    async close() { if (!p.exit) await kill(p); if (own) removeDir(dataDir); },
  };
  await until(async () => (await s.request('/healthz')).status === 200, { what: '/healthz' }).catch(async (e) => { await s.close(); throw e; });
  return s;
}

// test/fake-hub.js, fake-jolpica.js and fake-archive.js, on a port of their own.
export async function startFake(which, env = {}) {
  const ready = { hub: 'fake hub on :', jolpica: 'fake Jolpica on :', archive: 'fake archive on :' }[which];
  const p = await launch((port) => [`test/fake-${which}.js`, String(port)], (port) => ({ PORT: String(port), ...env }), (port) => ready + port);
  const url = { hub: '/signalrcore', jolpica: '/ergast/f1', archive: '/static' }[which];
  return { port: p.port, url: `http://127.0.0.1:${p.port}${url}`, get log() { return p.log; }, close: () => p.exit || kill(p) };
}

// A browser's EventSource, minus the reconnecting: every event is kept as { event, data, at }.
export function openStream(port, target = '/api/stream') {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: target, agent: false }, (res) => {
      const s = {
        status: res.statusCode, headers: res.headers, events: [], closed: false,
        of: (name) => s.events.filter((e) => e.event === name).map((e) => e.data),
        // The first event (from `from` on) that `test` accepts, now or within `ms`.
        wait: (test, { ms = 10000, from = 0, what = 'an event' } = {}) => until(() => s.events.slice(from).find(test), { ms, what }),
        close: () => req.destroy(),
      };
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        buf += c;
        for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
          let event = 'message';
          const data = [];
          for (const l of buf.slice(0, i).split('\n')) {
            if (l.startsWith('event: ')) event = l.slice(7);
            else if (l.startsWith('data: ')) data.push(l.slice(6));
          }
          if (data.length) s.events.push({ event, data: JSON.parse(data.join('\n')), at: Date.now() });
        }
      });
      res.on('error', () => {});
      res.on('close', () => { s.closed = true; });
      resolve(s);
    });
    req.setTimeout(20000, () => req.destroy(new Error('the stream went quiet')));
    req.on('error', reject);
  });
}

// lib/recorder.js waits up to five seconds for a file to close, on a timer that would keep a finished
// test file waiting. Call before using it.
export function unrefLongTimers() {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => { const t = real(fn, ms, ...a); if (ms >= 5000) t.unref(); return t; };
}
