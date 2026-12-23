// Alerts: keeps the last events (lib/events.js finds them), tells every open page over the live
// stream, and sends them on by web push and to a Discord channel, each by its own rules.
//
// What is secret here (the webhook, the push subscriptions and the server's push key) stays in
// files only the server can read. None of it is logged or sent to a page, also not inside errors.
import crypto from 'node:crypto';
import path from 'node:path';
import { CATEGORIES, defaultRules, matches, validDelay, validateRules } from '../public/notify-rules.js';
import { fail } from './errors.js';
import { EventWatch } from './events.js';
import { loadJson, saveJson } from './files.js';
import { Vapid, goodEndpoint, readKeys, sendPush } from './webpush.js';

const KEEP = 500, MAX_SEEN = 4000, MAX_SUBS = 50;
const PUSH_A_MINUTE = 20, DISCORD_A_MINUTE = 25;
const TRIES = 3, MAX_WAIT = 60; // s
const CONTACT = 'https://github.com/AteaHelland/F1Live';
const COLOUR = { info: 0x3b82f6, warn: 0xf59e0b, critical: 0xef4444 };

const later = (fn, ms) => setTimeout(fn, ms).unref();
export const subId = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 32);

// A Discord webhook address, without anything else in it, or null.
export function goodWebhook(s) {
  if (typeof s !== 'string' || s.length > 300) return null;
  const m = /^https:\/\/((?:(?:ptb|canary)\.)?discord(?:app)?\.com)\/api\/webhooks\/(\d{5,25})\/([\w-]{20,120})\/?$/.exec(s.trim());
  return m ? `https://${m[1]}/api/webhooks/${m[2]}/${m[3]}` : null;
}

// Sends one thing at a time, at most so many a minute. What is over the limit waits, and goes out as
// one "and N more" once there is room again. `send(event)` → 'ok', 'gone', 'failed' or
// { wait: seconds }, and is tried a few times.
export class Outbox {
  constructor({ perMinute, send, now = Date.now, wait = (ms) => new Promise((r) => later(r, ms)) }) {
    Object.assign(this, { perMinute, send, now, wait });
    this.sent = []; this.queue = []; this.held = []; this.busy = false; this.closed = false; this.timer = null;
  }
  add(event) {
    if (this.closed) return;
    // The last place in every minute is kept for the "and N more".
    this.sent = this.sent.filter((t) => this.now() - t < 60000);
    if (this.held.length || this.sent.length + this.queue.length >= this.perMinute - 1) {
      if (this.held.length < 500) this.held.push(event);
      this.timer ??= later(() => this.release(), Math.max(1000, 60000 - (this.now() - (this.sent[0] ?? this.now()))));
      return;
    }
    this.queue.push(event);
    this.run();
  }
  release() {
    this.timer = null;
    const n = this.held.length;
    if (!n || this.closed) return;
    const last = this.held[n - 1];
    this.queue.push(n === 1 ? last : { ...last, id: `${last.id}-more`, category: 'raceControl', severity: this.held.some((e) => e.severity === 'critical') ? 'critical' : 'info', title: `And ${n} more`, body: this.held.slice(-4).map((e) => e.title).join(' · ') });
    this.held = [];
    this.run();
  }
  async run() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length && !this.closed) {
        const event = this.queue.shift();
        this.sent.push(this.now());
        for (let n = 1; n <= TRIES && !this.closed; n++) {
          let r;
          try { r = await this.send(event); } catch { r = 'failed'; }
          if (r === 'ok') break;
          if (r === 'gone') { this.close(); break; }
          if (n < TRIES) await this.wait(Math.min(MAX_WAIT, r.wait || 2 * 4 ** (n - 1)) * 1000);
        }
      }
    } finally { this.busy = false; }
  }
  close() { this.closed = true; clearTimeout(this.timer); this.queue = []; this.held = []; }
}

export class Alerts {
  // `off`: ALERTS=0. In demo mode alerts show on the page but aren't sent anywhere.
  constructor({ dataDir, demo = false, off = false, webhook = '', contact = '', broadcast = () => {}, log = () => {}, fetch = (...a) => globalThis.fetch(...a), outbox = {} }) {
    Object.assign(this, { demo, off, broadcast, log, fetch, outbox });
    this.files = { events: path.join(dataDir, 'alerts.json'), config: path.join(dataDir, 'alerts-config.json'), subs: path.join(dataDir, 'push-subscriptions.json'), vapid: path.join(dataDir, 'vapid.json') };
    this.events = [];
    this.seen = new Set(); this.key = null;
    this.watch = new EventWatch({ known: (id) => this.seen.has(id), note: (id) => this.note(id) });
    this.subs = new Map(); // id → { endpoint, keys, rules, delay, created, box }
    this.vapid = null; this.pushReason = null;
    this.env = goodWebhook(webhook);
    if (webhook && !this.env) this.log('DISCORD_WEBHOOK_URL is not a Discord webhook address; ignored');
    this.contact = /^(?:mailto:[^\s@<>]+@[^\s@<>]+|https:\/\/[^\s<>]+)$/.test(contact) ? contact : CONTACT;
    if (contact && this.contact !== contact) this.log('PUSH_CONTACT must begin with mailto: or https:; ignored');
    this.discord = { url: null, enabled: true, rules: { ...defaultRules(), delay: 0 } };
    this.discordState = null; // what went wrong last
    this.writing = Promise.resolve();
    this.timers = new Set();
    this.testAt = new Map();
    this.closed = false;
  }

  async open() {
    if (this.off) return this;
    const load = (file, ok, lost) => loadJson(file, { ok, lost, log: this.log }).catch((e) => { this.log(`${path.basename(file)} can't be read:`, e.code || 'error'); return null; });
    const object = (d) => d !== null && typeof d === 'object' && !Array.isArray(d);
    const e = await load(this.files.events, object, 'The list of alerts starts again');
    if (Array.isArray(e?.events)) this.events = e.events.filter((x) => x && typeof x.id === 'string' && typeof x.t === 'number').slice(-KEEP);
    if (typeof e?.key === 'string' && Array.isArray(e.seen)) { this.key = e.key; this.seen = new Set(e.seen.filter((x) => typeof x === 'string').slice(-MAX_SEEN)); }
    const c = await load(this.files.config, object, 'The Discord settings are lost: set the webhook again');
    if (c?.discord) {
      this.discord.url = goodWebhook(c.discord.url);
      if (typeof c.discord.enabled === 'boolean') this.discord.enabled = c.discord.enabled;
      const v = validateRules(c.discord.rules, this.discord.rules);
      if (v.ok) this.discord.rules = v.rules;
    }
    this.discordBox();
    if (this.demo) { this.pushReason = 'Not in demo mode.'; return this; }
    try { this.vapid = await Vapid.open(this.files.vapid, this.contact, this.log); }
    catch (err) { this.pushReason = 'The server\'s push key can\'t be read or made.'; this.log('web push is off:', err.code || err.message); }
    const s = await load(this.files.subs, Array.isArray, 'Devices have to switch push alerts on again');
    if (this.vapid?.made && s?.length) { // made for the old key: no push service takes them any more
      this.log(`${s.length} push ${s.length === 1 ? 'subscription' : 'subscriptions'} dropped, as the push keys are new: those devices have to switch push alerts on again`);
      await this.saveSubs().catch(() => {});
      return this;
    }
    for (const x of s || []) {
      const v = validateRules(x?.rules);
      if (goodEndpoint(x?.endpoint) && readKeys(x.keys) && v.ok && this.subs.size < MAX_SUBS) this.subscribeTo(x.endpoint, x.keys, v.rules, validDelay(x.delay) ? x.delay : 0, x.created);
    }
    return this;
  }

  // ---------- events ----------
  // Every item of the live feed. Nothing that goes wrong here may reach the feed.
  observe(item, state, key) {
    if (this.off || !key) return;
    if (item.topic === 'CarData' || item.topic === 'Position' || item.topic === 'Heartbeat') return;
    if (key !== this.key) { this.key = key; this.seen.clear(); this.dirty(); }
    for (const e of this.watch.see(item, state, key)) this.tell(e);
  }
  note(id) {
    this.seen.add(id);
    if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value);
    this.dirty();
  }
  tell(event) {
    this.events.push(event);
    if (this.events.length > KEEP) this.events.splice(0, this.events.length - KEEP);
    this.dirty();
    this.broadcast('alert', event);
    if (this.demo) return;
    for (const s of this.subs.values()) if (matches(s.rules, event)) this.after(event, s.delay, () => s.box.add(event));
    if (this.webhook && this.discord.enabled && matches(this.discord.rules, event)) this.after(event, this.discord.rules.delay || 0, () => this.box.add(event));
  }
  // As long after it happened as the broadcast is behind.
  after(event, delay, fn) {
    const ms = Math.min(delay * 1000, event.t + delay * 1000 - Date.now());
    if (ms <= 0) return fn();
    if (this.timers.size > 2000) return;
    const t = later(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
  }

  // Written a moment later, so a burst is one write.
  dirty() {
    if (this.pending || this.closed) return;
    this.pending = later(() => { this.pending = null; this.write(); }, 2000);
  }
  write() {
    return this.keep(this.files.events, () => ({ key: this.key, seen: [...this.seen], events: this.events }), false);
  }
  // One write at a time. Rejects when it didn't work; the ones nobody waits for are only logged.
  keep(file, data, secret) {
    const run = this.writing.then(() => saveJson(file, data(), secret));
    this.writing = run.catch((e) => { this.log(`${path.basename(file)} not saved:`, e.code || 'error'); });
    return secret ? run.catch(() => { throw fail(503, 'That couldn\'t be saved on the server.'); }) : this.writing;
  }
  async close() {
    this.closed = true;
    clearTimeout(this.pending);
    for (const t of this.timers) clearTimeout(t);
    this.box?.close();
    for (const s of this.subs.values()) s.box.close();
    if (!this.off) await this.write();
  }

  view(since = 0, limit = 100) {
    return {
      events: this.events.filter((e) => e.t > since).slice(-limit).reverse(), categories: CATEGORIES, off: this.off,
      push: this.push(), discord: this.discordView(),
    };
  }
  push() {
    if (this.off) return { available: false, publicKey: null, reason: 'Alerts are switched off on the server (ALERTS=0).' };
    return { available: Boolean(this.vapid), publicKey: this.vapid?.publicKey || null, reason: this.pushReason };
  }

  // ---------- web push ----------
  subscribeTo(endpoint, keys, rules, delay, created = Date.now()) {
    const id = subId(endpoint);
    this.subs.get(id)?.box.close();
    const sub = { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, rules, delay, created, failed: 0 };
    sub.box = new Outbox({ ...this.outbox, perMinute: PUSH_A_MINUTE, send: (e) => this.sendTo(id, sub, e) });
    this.subs.set(id, sub);
    return id;
  }
  saveSubs() { return this.keep(this.files.subs, () => [...this.subs.values()].map(({ endpoint, keys, rules, delay, created }) => ({ endpoint, keys, rules, delay, created })), true); }

  async sendTo(id, sub, e) {
    const text = JSON.stringify({ f1live: 1, id: e.id, t: e.t, category: e.category, severity: e.severity, title: e.title.slice(0, 200), body: e.body.slice(0, 600), session: e.sessionName || '', url: './' });
    const r = await sendPush(sub, text, this.vapid, { fetch: this.fetch, urgency: e.severity === 'info' ? 'normal' : 'high' }).catch(() => null);
    if (r && r.status >= 200 && r.status < 300) { sub.failed = 0; return 'ok'; }
    if (r?.status === 404 || r?.status === 410) {
      if (this.subs.get(id) === sub) { this.subs.delete(id); this.saveSubs().catch(() => {}); this.log('a push subscription has ended; removed'); }
      return 'gone';
    }
    if (++sub.failed % 10 === 1) this.log(`web push: ${r ? `the push service answered HTTP ${r.status}` : 'the push service could not be reached'}`);
    // Anything else in the 400s won't get better by trying again.
    return r?.status === 429 || !r || r.status >= 500 ? { wait: r?.retryAfter } : 'ok';
  }

  needPush() { const p = this.push(); if (!p.available) throw fail(503, p.reason); }
  async subscribe(b) {
    this.needPush();
    const s = b.subscription;
    if (!goodEndpoint(s?.endpoint)) throw fail(400, 'That isn\'t a push subscription from a browser this server knows.');
    if (!readKeys(s.keys)) throw fail(400, 'The subscription has no valid keys.');
    const v = this.checked(b.rules ?? {}), delay = this.delayOf(b.delay ?? 0), id = subId(s.endpoint);
    if (!this.subs.has(id) && this.subs.size >= MAX_SUBS) throw fail(409, `There are ${MAX_SUBS} devices with push alerts already.`);
    this.subscribeTo(s.endpoint, s.keys, v, delay, this.subs.get(id)?.created);
    await this.saveSubs();
    return { id };
  }
  checked(rules, base) {
    const v = validateRules(rules, base);
    if (!v.ok) throw fail(400, v.error);
    delete v.rules.delay;
    return v.rules;
  }
  delayOf(d) { if (!validDelay(d)) throw fail(400, 'The delay must be from 0 to 120 seconds.'); return d; }
  // Whoever knows the endpoint is the device itself.
  own(b) {
    const s = typeof b.id === 'string' ? this.subs.get(b.id) : null;
    if (!s || s.endpoint !== b.endpoint) throw fail(404, 'This device has no push alerts here (any more).');
    return s;
  }
  async change(b) {
    const s = this.own(b);
    const rules = b.rules === undefined ? s.rules : this.checked(b.rules, s.rules), delay = b.delay === undefined ? s.delay : this.delayOf(b.delay);
    Object.assign(s, { rules, delay });
    await this.saveSubs();
    return { id: b.id, rules, delay };
  }
  async unsubscribe(b) {
    this.own(b).box.close();
    this.subs.delete(b.id);
    await this.saveSubs();
    return { id: b.id };
  }

  // ---------- Discord ----------
  get webhook() { return this.discord.url || this.env; }
  discordBox() {
    this.box?.close();
    this.box = new Outbox({ ...this.outbox, perMinute: DISCORD_A_MINUTE, send: (e) => this.toDiscord(e) });
  }
  discordView() {
    return { configured: Boolean(this.webhook), source: this.discord.url ? 'saved' : this.env ? 'env' : null, enabled: Boolean(this.webhook) && this.discord.enabled };
  }
  config(needSecret) {
    return { discord: { ...this.discordView(), enabled: this.discord.enabled, rules: this.discord.rules, problem: this.discordState, available: !this.demo && !this.off }, needSecret };
  }
  async configure(b, needSecret) {
    if (this.off) throw fail(503, 'Alerts are switched off on the server (ALERTS=0).');
    const d = b.discord;
    if (d === null || typeof d !== 'object' || Array.isArray(d)) throw fail(400, '"discord" must be an object.');
    const next = { ...this.discord };
    if (d.url !== undefined && d.url !== null) {
      next.url = goodWebhook(d.url);
      if (!next.url) throw fail(400, 'That isn\'t a Discord webhook address (https://discord.com/api/webhooks/…).');
    } else if (d.url === null) next.url = null;
    if (d.enabled !== undefined) {
      if (typeof d.enabled !== 'boolean') throw fail(400, '"enabled" must be true or false.');
      next.enabled = d.enabled;
    }
    if (d.rules !== undefined) {
      const v = validateRules(d.rules, this.discord.rules);
      if (!v.ok) throw fail(400, v.error);
      next.rules = v.rules;
    }
    await this.keep(this.files.config, () => ({ discord: next }), true);
    const moved = next.url !== this.discord.url;
    this.discord = next;
    if (moved) { this.discordState = null; this.discordBox(); }
    return this.config(needSecret);
  }
  async toDiscord(e, url = this.webhook) {
    if (!url) return 'ok';
    let res;
    try {
      res = await this.fetch(url, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'F1Live', allowed_mentions: { parse: [] },
          embeds: [{ title: plain(e.title).slice(0, 250), description: plain(e.body).slice(0, 1000) || undefined, color: COLOUR[e.severity] ?? COLOUR.info, timestamp: new Date(e.t).toISOString(), footer: { text: String(e.sessionName || 'F1Live').slice(0, 200) } }],
        }),
      });
    } catch { this.trouble('Discord could not be reached.'); return { wait: 0 }; } // without the reason: it can hold the address
    if (res.ok) { await res.body?.cancel?.(); this.discordState = null; return 'ok'; }
    if (res.status === 429) {
      const b = await res.json().catch(() => null);
      return { wait: Math.ceil(Number(b?.retry_after) || Number(res.headers.get('retry-after')) || 5) };
    }
    await res.body?.cancel?.();
    if (res.status === 404 || res.status === 401) { this.trouble('Discord no longer knows this webhook. Make a new one and save it here.'); return 'ok'; }
    this.trouble(`Discord answered HTTP ${res.status}.`);
    return res.status >= 500 ? { wait: 0 } : 'ok';
  }
  trouble(text) { if (this.discordState !== text) this.log(`alerts: ${text}`); this.discordState = text; }

  // ---------- trying it out ----------
  async test(b) {
    const event = { id: `test-${Date.now()}`, t: Date.now(), session: null, sessionName: 'F1Live', category: 'session', severity: 'info', title: 'Test alert', body: 'Alerts from F1Live arrive here.', drivers: [], tlas: [], data: {} };
    if (this.off || this.demo) throw fail(503, this.off ? 'Alerts are switched off on the server (ALERTS=0).' : 'Nothing is sent in demo mode.');
    const who = b.channel === 'discord' ? 'discord' : b.channel === 'push' && typeof b.id === 'string' ? b.id : null;
    if (!who) throw fail(400, '"channel" must be "discord", or "push" with the id of a device.');
    const sub = b.channel === 'push' ? this.subs.get(who) : null;
    if (b.channel === 'push' && !sub) throw fail(404, 'This device has no push alerts here (any more).');
    if (b.channel === 'discord' && !this.webhook) throw fail(400, 'There is no webhook yet.');
    if (Date.now() - (this.testAt.get(who) || 0) < 5000) throw fail(429, 'One test every five seconds.');
    this.testAt.set(who, Date.now());
    if (this.testAt.size > 100) this.testAt.delete(this.testAt.keys().next().value);
    if (sub) {
      const r = await this.sendTo(who, sub, event);
      if (r === 'gone') throw fail(502, 'The push service says this device is no longer subscribed. Switch push alerts on again.');
      if (r !== 'ok' || sub.failed) throw fail(502, 'The push service didn\'t take the message.');
    } else {
      this.discordState = null;
      const r = await this.toDiscord(event);
      if (r !== 'ok' || this.discordState) throw fail(502, this.discordState || 'Discord is busy; try again in a moment.');
    }
    return { ok: true };
  }
}

// Text from the feed as text: no formatting, links or mentions of its own.
const plain = (s) => String(s || '').replace(/([\\*_~`|>[\]()#@<])/g, '\\$1');
