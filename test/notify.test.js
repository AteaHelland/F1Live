import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Alerts, Outbox, goodWebhook, subId } from '../lib/notify.js';
import { defaultRules } from '../public/notify-rules.js';

const HOOK = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz_ABCDEF-0123456789';
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await tick(5); assert.ok(fn(), 'it never came'); };
const quick = { wait: () => Promise.resolve() };

async function setup(t, opts = {}) {
  const dir = opts.dir || await fs.mkdtemp(path.join(os.tmpdir(), 'f1-al-'));
  if (!opts.dir) t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const calls = [], logs = [], sent = [];
  const answers = opts.answers || (() => new Response(null, { status: 204 }));
  const a = new Alerts({ dataDir: dir, outbox: quick, log: (...x) => logs.push(x.join(' ')), broadcast: (e, d) => sent.push([e, d]), fetch: async (url, o) => { calls.push({ url, o, body: o.headers['Content-Type'] === 'application/json' ? JSON.parse(o.body) : o.body }); return answers(calls.length, url); }, ...opts });
  await a.open();
  t.after(() => a.close());
  return { a, dir, calls, logs, sent };
}
const browser = (host = 'fcm.googleapis.com') => {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  return { endpoint: `https://${host}/fcm/send/${crypto.randomBytes(8).toString('hex')}`, keys: { p256dh: e.getPublicKey('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
};
let n = 0;
const ev = (over = {}) => ({ id: `e${++n}`, t: Date.now(), session: 'k', sessionName: 'Melbourne · Race', category: 'red', severity: 'critical', title: 'Red flag', body: 'Lap 6', drivers: [], tlas: [], data: {}, ...over });
const status = (code) => (e) => e.expose && e.status === code;

test('events: on the page, in the list, and there after a restart', async (t) => {
  const { a, dir, sent } = await setup(t);
  const one = ev({ t: 1000 }), two = ev({ t: 2000 });
  a.tell(one); a.tell(two);
  assert.deepEqual(sent.map((x) => [x[0], x[1].id]), [['alert', one.id], ['alert', two.id]]);
  assert.deepEqual(a.view().events.map((e) => e.id), [two.id, one.id]);
  assert.deepEqual(a.view(1000).events.map((e) => e.id), [two.id]);
  assert.equal(a.view(0, 1).events.length, 1);
  for (let i = 0; i < 600; i++) a.tell(ev());
  await a.close();
  const b = (await setup(t, { dir })).a;
  assert.equal(b.events.length, 500);
});

test('what was raised isn\'t raised again after a restart, and a damaged file is no trouble', async (t) => {
  const { a, dir } = await setup(t);
  const state = { SessionInfo: { Name: 'Race', Type: 'Race' }, SessionStatus: { Status: 'Started' }, TrackStatus: { Status: '1' }, RaceControlMessages: { Messages: [{ Utc: new Date().toISOString(), Message: 'PIT LANE ENTRY CLOSED', Category: 'Other' }] } };
  const item = { t: Date.now(), kind: 'snap', data: state };
  a.observe(item, state, 'k');
  assert.equal(a.events.length, 1);
  await a.close();
  const b = await setup(t, { dir });
  b.a.observe(item, state, 'k');
  assert.equal(b.a.events.length, 1);
  await b.a.close();
  await fs.writeFile(path.join(dir, 'alerts.json'), '{"events":[');
  assert.equal((await setup(t, { dir })).a.events.length, 0);
});

test('damaged files are kept aside, unreadable for others, and said to be lost', async (t) => {
  const { a, dir } = await setup(t);
  await a.close();
  for (const f of ['alerts.json', 'alerts-config.json', 'push-subscriptions.json']) await fs.writeFile(path.join(dir, f), f === 'alerts-config.json' ? `{"discord":{"url":"${HOOK}` : '[{', { mode: 0o644 });
  const b = await setup(t, { dir });
  for (const f of ['alerts.json', 'alerts-config.json', 'push-subscriptions.json']) {
    assert.ok(b.logs.some((l) => l.includes(`${f} is damaged; kept as ${f}.bad`)), f);
    assert.equal((await fs.stat(path.join(dir, `${f}.bad`))).mode & 0o777, 0o600);
  }
  assert.ok(!b.logs.join().includes('webhooks/'));
});

test('new push keys: the old subscriptions are dropped, and that is logged', async (t) => {
  const { a, dir } = await setup(t);
  await a.subscribe({ subscription: browser() });
  await a.close();
  await fs.writeFile(path.join(dir, 'vapid.json'), '');
  const b = await setup(t, { dir });
  assert.deepEqual([b.a.subs.size, b.a.push().available], [0, true]);
  assert.ok(b.logs.some((l) => /1 push subscription dropped/.test(l)) && !b.logs.join().includes('fcm.googleapis'));
  await b.a.close();
  assert.equal((await setup(t, { dir })).logs.length, 0);
});

test('Discord: configured from the environment, sent once, with nothing it could ping', async (t) => {
  const { a, calls } = await setup(t, { webhook: HOOK });
  assert.deepEqual(a.discordView(), { configured: true, source: 'env', enabled: true });
  a.tell(ev({ title: 'Hello @everyone [x](https://evil.example) *now*' })); a.tell(ev({ category: 'yellow' }));
  await until(() => calls.length === 1); await tick(20);
  assert.equal(calls.length, 1); // yellow is off to begin with
  assert.equal(calls[0].url, HOOK);
  assert.equal(calls[0].o.redirect, 'manual');
  assert.deepEqual(calls[0].body.allowed_mentions, { parse: [] });
  assert.ok(calls[0].body.embeds[0].title.includes('\\@everyone \\[x\\]\\('));
});

test('Discord: the address is never shown, logged or readable by others', async (t) => {
  const { a, dir, logs, calls } = await setup(t, { answers: () => { throw new Error(`connect failed ${HOOK}`); } });
  const c = await a.configure({ discord: { url: HOOK, rules: { categories: { pit: true }, delay: 5 } } }, true);
  assert.deepEqual([c.discord.source, c.needSecret, c.discord.rules.delay, c.discord.rules.categories.pit], ['saved', true, 5, true]);
  assert.equal((await fs.stat(path.join(dir, 'alerts-config.json'))).mode & 0o777, 0o600);
  await assert.rejects(a.test({ channel: 'discord' }), (e) => status(502)(e) && !e.message.includes('webhooks/'));
  assert.equal(calls.length, 1);
  const shown = JSON.stringify([a.view(), a.config(true), logs]);
  assert.ok(!shown.includes('abcdefghij') && !shown.includes('123456789012345678'), shown);
  await a.close();
  const b = (await setup(t, { dir, webhook: HOOK.replace('123', '999') })).a;
  assert.equal(b.webhook, HOOK); // the saved one goes before the environment's
  assert.equal((await b.configure({ discord: { url: null } })).discord.source, 'env');
});

test('Discord: only its own addresses, and only settings that make sense', async (t) => {
  for (const s of [HOOK, `${HOOK}/`, HOOK.replace('discord.com', 'discordapp.com'), HOOK.replace('discord.com', 'ptb.discord.com'), HOOK.replace('discord.com', 'canary.discord.com')]) assert.ok(goodWebhook(s), s);
  for (const s of [HOOK.replace('https', 'http'), HOOK.replace('discord.com', 'evil.example'), HOOK.replace('discord.com', 'discord.com.evil.example'), HOOK.replace('discord.com', 'discord.com:444'), HOOK.replace('https://', 'https://a:b@'), `${HOOK}?x=1`, `${HOOK}/../x`,
    HOOK.replace('/api/', '/x/'), 'http://127.0.0.1/api/webhooks/123456/abcdefghijklmnopqrstuvwxyz', '', null, {}]) assert.equal(goodWebhook(s), null, String(s));
  const { a } = await setup(t);
  for (const d of [null, [], 'x', { url: 'https://evil.example' }, { url: 5 }, { enabled: 'yes' }, { rules: { minPlaces: 99 } }, { rules: { delay: 500 } }]) await assert.rejects(a.configure({ discord: d }), status(400), JSON.stringify(d));
  assert.equal(a.webhook, null);
  await assert.rejects(a.test({ channel: 'discord' }), status(400));
});

test('Discord: waits as long as it says, tries three times, gives up on a webhook that is gone', async (t) => {
  const waits = [];
  const { a, calls } = await setup(t, { webhook: HOOK, outbox: { wait: (ms) => { waits.push(ms); return Promise.resolve(); } }, answers: (k) => (k === 1 ? Response.json({ retry_after: 3.2 }, { status: 429 }) : new Response(null, { status: k < 3 ? 500 : 204 })) });
  a.tell(ev());
  await until(() => calls.length === 3); await tick(10);
  assert.deepEqual(waits, [4000, 8000]);
  assert.equal(a.discordState, null);
  const b = await setup(t, { webhook: HOOK, answers: () => new Response(null, { status: 404 }) });
  b.a.tell(ev()); await until(() => b.calls.length === 1); await tick(20);
  assert.equal(b.calls.length, 1);
  assert.match(b.a.config().discord.problem, /no longer knows/);
});

test('push: subscribed, told by its own rules, changed and removed by its own endpoint only', async (t) => {
  const { a, dir, calls } = await setup(t, { answers: () => new Response(null, { status: 201 }) });
  assert.equal(a.push().available, true);
  const s = browser(), { id } = await a.subscribe({ subscription: s, rules: { categories: { pit: true }, drivers: { mode: 'selected', list: ['HAM'] } } });
  assert.equal(id, subId(s.endpoint));
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal((await fs.stat(path.join(dir, 'push-subscriptions.json'))).mode & 0o777, 0o600);
  a.tell(ev({ category: 'pit', tlas: ['VER'] })); a.tell(ev({ category: 'pit', tlas: ['HAM'] }));
  await until(() => calls.length === 1); await tick(10);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, s.endpoint);
  await assert.rejects(a.change({ id, endpoint: 'https://fcm.googleapis.com/other', rules: {} }), status(404));
  await assert.rejects(a.unsubscribe({ id }), status(404));
  await assert.rejects(a.unsubscribe({ id: '__proto__', endpoint: s.endpoint }), status(404));
  const c = await a.change({ id, endpoint: s.endpoint, rules: { categories: { pit: false } }, delay: 30 });
  assert.deepEqual([c.rules.categories.pit, c.rules.drivers.list, c.delay], [false, ['HAM'], 30]);
  await a.close();
  const b = (await setup(t, { dir })).a;
  assert.equal(b.subs.get(id).delay, 30);
  assert.equal(b.push().publicKey, a.push().publicKey);
  await b.unsubscribe({ id, endpoint: s.endpoint });
  assert.equal(b.subs.size, 0);
  assert.ok(!JSON.stringify([b.view(), b.config()]).includes('fcm.googleapis'));
});

test('push: a device that is gone is forgotten; other answers are tried again or left', async (t) => {
  for (const [code, times, left] of [[410, 1, 0], [404, 1, 0], [500, 3, 1], [429, 3, 1], [413, 1, 1]]) {
    const { a, calls } = await setup(t, { answers: () => new Response(null, { status: code }) });
    await a.subscribe({ subscription: browser() });
    a.tell(ev());
    await until(() => calls.length === times); await tick(20);
    assert.deepEqual([calls.length, a.subs.size], [times, left], `HTTP ${code}`);
  }
});

test('push: only what a browser would send is taken, and at most fifty', async (t) => {
  const { a } = await setup(t), good = browser();
  for (const b of [{}, { subscription: null }, { subscription: { ...good, endpoint: 'http://127.0.0.1:3000/api/token' } }, { subscription: { ...good, endpoint: 'https://evil.example/x' } }, { subscription: { ...good, keys: {} } }, { subscription: good, delay: 121 }, { subscription: good, delay: '3' }, { subscription: good, rules: [] }]) {
    await assert.rejects(a.subscribe(b), status(400), JSON.stringify(b).slice(0, 80));
  }
  for (let i = 0; i < 50; i++) await a.subscribe({ subscription: browser() });
  await assert.rejects(a.subscribe({ subscription: browser() }), status(409));
  const again = [...a.subs.values()][0];
  await a.subscribe({ subscription: { endpoint: again.endpoint, keys: again.keys } }); // the same device once more
  assert.equal(a.subs.size, 50);
});

test('limits: over twenty a minute becomes one "and N more"', async () => {
  let now = 0; const got = [];
  const o = new Outbox({ perMinute: 20, now: () => now, wait: () => Promise.resolve(), send: async (e) => { got.push(e.title); return 'ok'; } });
  for (let i = 0; i < 50; i++) o.add(ev({ title: `E${i}` }));
  await until(() => got.length === 19);
  now = 61000; o.release(); await until(() => got.length === 20);
  assert.equal(got[19], 'And 31 more');
  o.add(ev({ title: 'later' })); await until(() => got.length === 21);
  o.close(); o.add(ev()); await tick(10);
  assert.equal(got.length, 21);
});

test('delay: held back as long as the broadcast is behind', async (t) => {
  const { a, calls } = await setup(t);
  await a.subscribe({ subscription: browser(), delay: 0.15 });
  const t0 = Date.now();
  a.tell(ev());
  await tick(50); assert.equal(calls.length, 0);
  await until(() => calls.length === 1);
  assert.ok(Date.now() - t0 >= 145);
});

test('off, and in demo mode', async (t) => {
  const off = await setup(t, { off: true, webhook: HOOK });
  off.a.observe({ t: 1, kind: 'snap', data: {} }, {}, 'k');
  assert.deepEqual([off.a.view().events, off.a.push().available, off.a.view().off], [[], false, true]);
  await assert.rejects(off.a.subscribe({ subscription: browser() }), status(503));
  await assert.rejects(off.a.configure({ discord: { enabled: true } }), status(503));
  const demo = await setup(t, { demo: true, webhook: HOOK });
  demo.a.tell(ev()); await tick(20);
  assert.deepEqual([demo.a.events.length, demo.sent.length, demo.calls.length, demo.a.push().available], [1, 1, 0, false]);
  await assert.rejects(demo.a.test({ channel: 'discord' }), status(503));
  await assert.rejects(fs.stat(path.join(demo.dir, 'vapid.json')));
});

test('trying it out: a message now, at most every five seconds', async (t) => {
  const { a, calls } = await setup(t, { webhook: HOOK });
  assert.deepEqual(await a.test({ channel: 'discord' }), { ok: true });
  assert.equal(calls[0].body.embeds[0].title, 'Test alert');
  await assert.rejects(a.test({ channel: 'discord' }), status(429));
  await assert.rejects(a.test({ channel: 'push', id: 'x' }), status(404));
  for (const b of [{}, { channel: 'mail' }, { channel: 'push' }]) await assert.rejects(a.test(b), status(400));
});

test('defaults are what the page shows', () => { assert.deepEqual(defaultRules().drivers, { mode: 'all', list: [] }); });
