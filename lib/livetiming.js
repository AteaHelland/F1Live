// Minimal SignalR Core (JSON protocol) client for F1 live timing.
// No dependencies: uses Node's built-in fetch and WebSocket (Node 22+).
import { EventEmitter } from 'node:events';
import zlib from 'node:zlib';
import { causeOf, plain, seldom } from './errors.js';
import { number } from './settings.js';

const RS = '\x1e'; // SignalR record separator
const UA = 'f1-home-dashboard/1.0';
// SignalR hubs ping every 15 s by default when there's nothing else to send. After this long
// without a word the connection is dead even though it looks open (a dropped route never says
// goodbye).
const SILENT_MS = number('LIVETIMING_SILENT_SECONDS', 60, { min: 1, max: 3600 }) * 1000;

// How long a refused token is left out before it's tried again.
const REJECTED_MS = 10 * 60000;
const fatal = (message) => Object.assign(new Error(message), { fatal: true });

export const BASE_TOPICS = [
  'Heartbeat', 'SessionInfo', 'SessionStatus', 'TrackStatus', 'LapCount',
  'ExtrapolatedClock', 'DriverList', 'TimingData', 'TimingAppData',
  'TimingStats', 'RaceControlMessages', 'WeatherData', 'TeamRadio', 'PitLaneTimeCollection',
];
// Asked for on their own after the rest, so F1 refusing one can't cost us the others:
// stationary and pit lane time per stop.
export const EXTRA_TOPICS = ['PitStopSeries'];
// Only delivered with a valid F1 TV subscription token.
export const AUTH_TOPICS = ['Position.z', 'CarData.z'];

// CarData channels we keep, in this order: RPM, speed (km/h), gear, throttle (%), brake.
const CAR_CHANNELS = ['0', '2', '3', '4', '5'];

// F1's own are well under 100 kB unpacked.
const MAX_UNPACKED = 20 * 1024 * 1024;
export function decodeZ(str) {
  return JSON.parse(zlib.inflateRawSync(Buffer.from(str, 'base64'), { maxOutputLength: MAX_UNPACKED }).toString('utf8'));
}

// F1 goes about eight levels deep. Thousands would break every step that walks through the data.
const tooDeep = (v, left = 40) => v !== null && typeof v === 'object' && (left === 0 || Object.values(v).some((x) => tooDeep(x, left - 1)));

// Turn a raw hub topic into what we store; returns [topic, data] or null.
export function normalize(topic, data) {
  if (typeof topic !== 'string' || topic === '__proto__' || tooDeep(data)) return null;
  if (topic === 'Position.z') {
    const d = typeof data === 'string' ? decodeZ(data) : data;
    const samples = d && d.Position;
    if (!samples || !samples.length || tooDeep(d)) return null;
    return ['Position', samples[samples.length - 1]];
  }
  if (topic === 'CarData.z') {
    const d = typeof data === 'string' ? decodeZ(data) : data;
    const entries = d && d.Entries;
    if (!entries || !entries.length || tooDeep(d)) return null;
    // Slim it down: { Entries: [{ Utc, Cars: { "44": [rpm, speed, gear, throttle, brake] } }] }
    return ['CarData', {
      Entries: entries.map((e) => {
        const cars = {};
        for (const [num, c] of Object.entries(e.Cars || {})) {
          const ch = c.Channels || {};
          cars[num] = CAR_CHANNELS.map((k) => Number(ch[k] ?? 0));
        }
        return { Utc: e.Utc, Cars: cars };
      }),
    }];
  }
  if (topic.endsWith('.z')) return null;
  return [topic, data];
}

export class LiveTimingClient extends EventEmitter {
  constructor({ baseUrl = 'https://livetiming.formula1.com/signalrcore', getToken = () => null, log = () => {} } = {}) {
    super();
    this.rarely = seldom(log);
    this.baseUrl = baseUrl;
    this.getToken = getToken;
    this.wanted = false;
    this.ws = null;
    this.status = 'idle';
    this.lastError = null;
    this.lastMessageAt = null;
    this.positionEnabled = false;
    this.tokenRejected = false;
    this.attempt = 0;
    this.invId = 0;
  }

  setStatus(s, err) {
    this.status = s;
    if (err !== undefined) this.lastError = err;
    this.emit('status', this.info());
  }

  // What went wrong, for the page; what isn't ours to pass on goes to the log only.
  why(e, usual) {
    const said = plain(e, usual);
    if (said !== e.message) this.rarely(`live timing: ${usual}: ${causeOf(e)}`);
    return said;
  }

  info() {
    return {
      status: this.status,
      lastError: this.lastError,
      lastMessageAt: this.lastMessageAt,
      positionEnabled: this.positionEnabled,
      tokenRejected: this.tokenRejected,
    };
  }

  start() {
    this.wanted = true;
    this.tokenRejected = false; // a new session: the token gets another chance
    if (!this.ws && !this.connecting) this.connect();
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.teardown();
    this.setStatus('idle');
  }

  // Reconnect, e.g. after the token changed.
  restart() {
    this.tokenRejected = false;
    clearTimeout(this.retryTimer);
    this.teardown();
    if (this.connecting) this.again = true; // it began with the old token
    else if (this.wanted) this.connect();
  }

  teardown() {
    clearInterval(this.pingTimer);
    clearInterval(this.watchTimer);
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.onclose = ws.onmessage = ws.onerror = null;
      try { ws.close(); } catch {}
    }
  }

  scheduleRetry() {
    if (!this.wanted) return;
    clearTimeout(this.retryTimer);
    const delays = [2, 5, 10, 30, 60];
    const s = delays[Math.min(this.attempt, delays.length - 1)];
    this.attempt++;
    this.retryTimer = setTimeout(() => this.connect(), s * 1000);
  }

  async connect() {
    if (this.connecting) return;
    this.connecting = true;
    this.teardown();
    this.setStatus('connecting');
    try {
      // A refusal can be a passing one: after ten minutes a reconnect tries the token again.
      if (this.tokenRejected && Date.now() - this.rejectedAt > REJECTED_MS) this.tokenRejected = false;
      const token = this.tokenRejected ? null : this.getToken();
      const headers = { 'User-Agent': UA };
      if (token) headers.Authorization = `Bearer ${token}`;

      const neg = await fetch(`${this.baseUrl}/negotiate?negotiateVersion=1`, { method: 'POST', headers, signal: AbortSignal.timeout(15000) });
      if ((neg.status === 401 || neg.status === 403) && token) {
        this.tokenRejected = true;
        this.rejectedAt = Date.now();
        throw new Error('F1 TV token was rejected (expired?) — running without it');
      }
      if (!neg.ok) throw new Error(`negotiate failed: HTTP ${neg.status}`);
      const cookies = (neg.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
      const info = await neg.json();
      const id = info.connectionToken || info.connectionId;
      if (!id) throw new Error('negotiate returned no connection id');
      if (!this.wanted || this.again) return; // the session window closed, or the token changed, meanwhile

      const wsHeaders = { ...headers };
      if (cookies) wsHeaders.Cookie = cookies;
      const url = `${this.baseUrl.replace(/^http/, 'ws')}?id=${encodeURIComponent(id)}`;
      const ws = new WebSocket(url, { headers: wsHeaders });
      this.ws = ws;
      this.buf = '';
      this.handshaken = false;
      this.withAuth = Boolean(token);
      let heardAt = Date.now();
      this.watchTimer = setInterval(() => {
        if (Date.now() - heardAt < SILENT_MS) return;
        this.teardown();
        this.setStatus('disconnected', `no word from F1 for ${Math.round(SILENT_MS / 1000)} s; reconnecting`);
        this.scheduleRetry();
      }, Math.min(5000, SILENT_MS / 2));

      ws.onopen = () => ws.send(JSON.stringify({ protocol: 'json', version: 1 }) + RS);
      ws.onmessage = (ev) => {
        heardAt = Date.now();
        try { this.onData(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); }
        catch (e) {
          // One bad message is skipped; the connection itself is fine.
          if (e.fatal) this.setStatus('error', this.why(e, 'F1 refused the connection')); else this.setStatus(this.status, `skipped a bad message: ${this.why(e, 'it can\'t be read')}`);
          // Refused outright: the socket would stay open and silent for good, so start over.
          if (e.fatal) { this.teardown(); this.scheduleRetry(); }
        }
      };
      ws.onerror = () => {};
      ws.onclose = (ev) => {
        clearInterval(this.pingTimer);
        clearInterval(this.watchTimer);
        this.ws = null;
        this.setStatus('disconnected', this.lastError || `socket closed (${ev.code})`);
        this.scheduleRetry();
      };
    } catch (e) {
      this.setStatus('error', this.why(e, 'F1\'s live timing can\'t be reached'));
      if (this.tokenRejected && /rejected/.test(e.message)) {
        setTimeout(() => this.connect(), 500); // retry right away without the token
      } else {
        this.scheduleRetry();
      }
    } finally {
      this.connecting = false;
      if (this.again) {
        this.again = false;
        clearTimeout(this.retryTimer);
        if (this.wanted) this.connect();
      }
    }
  }

  send(obj) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj) + RS);
  }

  subscribe(withAuth) {
    const topics = withAuth ? [...BASE_TOPICS, ...AUTH_TOPICS] : BASE_TOPICS;
    this.subId = String(++this.invId);
    this.subWithAuth = withAuth;
    this.send({ type: 1, invocationId: this.subId, target: 'Subscribe', arguments: [topics] });
  }

  onData(text) {
    this.buf += text;
    let i;
    while ((i = this.buf.indexOf(RS)) >= 0) {
      const raw = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!raw) continue;
      const msg = JSON.parse(raw);
      if (!this.handshaken) {
        if (msg.error) throw fatal(`handshake: ${msg.error}`);
        this.handshaken = true;
        this.pingTimer = setInterval(() => this.send({ type: 6 }), 15000);
        this.subscribe(this.withAuth);
        continue;
      }
      this.lastMessageAt = Date.now();
      if (msg.type === 1 && String(msg.target).toLowerCase() === 'feed') {
        const [topic, data] = msg.arguments || [];
        const n = normalize(topic, data);
        if (n) this.emit('update', n[0], n[1]);
      } else if (msg.type === 3 && msg.invocationId === this.subId) {
        if (msg.error) {
          if (this.subWithAuth) { this.subscribe(false); continue; }
          throw fatal(`subscribe: ${msg.error}`);
        }
        this.attempt = 0;
        this.positionEnabled = this.subWithAuth;
        const snap = {};
        for (const [topic, data] of Object.entries(msg.result || {})) {
          const n = normalize(topic, data);
          if (n) snap[n[0]] = n[1];
        }
        this.lastError = this.tokenRejected ? this.lastError : null;
        this.setStatus('connected');
        this.emit('snapshot', snap);
        this.extraIds = new Set();
        for (const t of EXTRA_TOPICS) {
          const id = String(++this.invId);
          this.extraIds.add(id);
          this.send({ type: 1, invocationId: id, target: 'Subscribe', arguments: [[t]] });
        }
      } else if (msg.type === 3 && this.extraIds?.delete(msg.invocationId)) {
        for (const [topic, data] of Object.entries(msg.error ? {} : msg.result || {})) {
          if (EXTRA_TOPICS.includes(topic) && data && normalize(topic, data)) this.emit('update', topic, data);
        }
      } else if (msg.type === 7) {
        this.lastError = msg.error ? `server closed: ${plain(new Error(msg.error), 'no reason given')}` : null;
      }
    }
  }
}
