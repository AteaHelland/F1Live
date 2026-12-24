// Alerts, as promised in docs/beta/CONTRACTS.md §5. Discord and the push services are a sink on this
// machine (helpers/netguard.mjs); nothing leaves it.
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { removeDir, sleep, startServer, tempDir, until } from './helpers/run.js';
import { startHub } from './helpers/hub.js';
import { startSink } from './helpers/sink.js';
import { subscription, vapid } from './helpers/push.js';
import { missing } from './helpers/checks.js';
import { f1Utc, lapDone, sessionState } from './helpers/fixtures.js';

const closing = [];
after(async () => { for (const f of closing.reverse()) await f(); });
const start = async (o) => { const s = await startServer(o); closing.push(s.close); return s; };
const probe = await start();
const skip = await missing(probe, '/api/alerts');

const SECRET = 'test-secret-alerts', secret = { 'X-F1Live-Secret': SECRET };
const HOOK = 'https://discord.com/api/webhooks/123456789012345678/TESTwebhookTOKENtestWEBHOOKtoken_-0';
const CATEGORIES = ['sc', 'vsc', 'red', 'yellow', 'green', 'session', 'pit', 'position', 'penalty', 'investigation', 'raceControl'];
const ALL = { enabled: true, categories: Object.fromEntries(CATEGORIES.map((c) => [c, true])), drivers: { mode: 'all', list: [] }, minPlaces: 1, delay: 0 };
const NOW = Date.now();

// A race that began five minutes ago, with a hub, and a sink for what goes out. The time zone is far
// from UTC on purpose: race control's times carry no "Z".
async function live({ env = {}, dataDir, state, answer } = {}) {
  const sink = await startSink(answer);
  closing.push(sink.close);
  const hub = await startHub(state || raceState());
  closing.push(hub.close);
  const s = await start({ dataDir, sink, env: { LIVE_ALWAYS: '1', LIVETIMING_URL: hub.url, F1LIVE_SECRET: SECRET, PUSH_CONTACT: 'mailto:test@example.org', TZ: 'America/New_York', ...env } });
  await until(async () => (await s.api('/api/state')).body.SessionInfo, { what: 'the first snapshot' });
  let n = Object.keys(hub.state.RaceControlMessages.Messages).length;
  return { s, hub, sink, rc: (Message, o = {}) => hub.feed('RaceControlMessages', { Messages: { [n++]: { Utc: f1Utc(Date.now()), Lap: 5, Category: 'Other', Message, ...o } } }) };
}
function raceState(o = {}) {
  const st = sessionState({ start: Math.floor(NOW / 1000) * 1000 - 300000, status: 'Started', ...o });
  for (const l of Object.values(st.TimingData.Lines)) l.NumberOfLaps = 4;
  st.LapCount.CurrentLap = 5;
  return st;
}
const events = async (s, q = '') => (await s.api(`/api/alerts${q}`)).body.events;
const seen = (s, test, ms = 4000) => until(async () => (await events(s)).find(test), { ms, what: 'the alert' });
// Its end is told in the same category, as data.kind scEnd or vscEnd.
const began = (c) => (e) => e.category === c && !/End$/.test(e.data?.kind || '');
const safetyCar = ({ hub, rc }) => { hub.feed('TrackStatus', { Status: '4', Message: 'SCDeployed' }); rc('SAFETY CAR DEPLOYED', { Category: 'SafetyCar', Status: 'DEPLOYED', Mode: 'SAFETY CAR' }); };
const clear = ({ hub, rc }) => { hub.feed('TrackStatus', { Status: '1', Message: 'AllClear' }); rc('TRACK CLEAR', { Category: 'Flag', Flag: 'CLEAR', Scope: 'Track' }); };

describe('alerts', { concurrency: 4 }, () => {
  test('what the page asks for first: events, categories, push and Discord', { skip }, async () => {
    const s = await start({ env: { PUSH_CONTACT: 'mailto:test@example.org' } });
    const { status, body } = await s.api('/api/alerts');
    assert.equal(status, 200);
    assert.deepEqual(body.events, []);
    assert.deepEqual(body.categories.map((c) => c.id ?? c).sort(), [...CATEGORIES].sort());
    assert.equal(body.push.available, true, body.push.reason);
    const key = Buffer.from(body.push.publicKey, 'base64url');
    assert.deepEqual([key.length, key[0]], [65, 4], 'an uncompressed P-256 point');
    assert.deepEqual(body.discord, { configured: false, source: null, enabled: body.discord.enabled });
    const c = (await s.api('/api/alerts/config')).body;
    assert.equal(c.needSecret, false);
    assert.equal(c.discord.configured, false);
    const on = Object.entries(c.discord.rules.categories).filter(([, v]) => v).map(([k]) => k).sort();
    assert.deepEqual(on, ['red', 'sc', 'session', 'vsc']);
    // The key is this server's own, and the same after a restart.
    await s.stop();
    const again = await start({ dataDir: s.dataDir, env: { PUSH_CONTACT: 'mailto:test@example.org' } });
    assert.equal((await again.api('/api/alerts')).body.push.publicKey, body.push.publicKey);
  });

  test('the webhook: only with the secret, only to Discord, and never told to anyone', { skip }, async () => {
    const s = await start({ env: { F1LIVE_SECRET: SECRET } });
    const put = (discord, headers = secret) => s.api('/api/alerts/config', { method: 'PUT', body: { discord }, headers });
    for (const headers of [{}, { 'X-F1Live-Secret': 'wrong' }]) {
      for (const [method, p, body] of [['PUT', '/api/alerts/config', { discord: { url: HOOK } }], ['POST', '/api/alerts/test', { channel: 'discord' }]]) {
        const r = await s.api(p, { method, body, headers });
        assert.deepEqual([r.status, r.body.needSecret], [401, true], p);
      }
    }
    assert.equal((await s.api('/api/alerts/config')).body.needSecret, true);
    const bad = ['http://discord.com/api/webhooks/1/abc', 'https://discord.com.evil.com/api/webhooks/1/abc', 'https://evil.com/api/webhooks/1/abc', 'https://discord.com@evil.com/api/webhooks/1/abc',
      'https://user:pass@discord.com/api/webhooks/1/abc', 'https://discord.com:8443/api/webhooks/1/abc', 'https://discord.com/api/webhooks/1/abc/../../../users/@me', 'https://discord.com/api/webhooks/abc/abc', 'https://discord.com/api/webhooks/1',
      'https://discord.com/api/users/1/abc', 'https://xdiscord.com/api/webhooks/1/abc', 'https://127.0.0.1/api/webhooks/1/abc', 'https://localhost/api/webhooks/1/abc', 'https://discord.com\\@127.0.0.1/api/webhooks/1/abc', 'file:///etc/passwd', 'javascript:1',
      'https://cdn.discord.com/api/webhooks/1/abc', 'discord.com/api/webhooks/1/abc', '', 5, {}, ['https://discord.com/api/webhooks/1/abc'], `https://discord.com/api/webhooks/1/${'a'.repeat(5000)}`];
    for (const url of bad) {
      const r = await put({ url });
      assert.equal(r.status, 400, JSON.stringify(url).slice(0, 100));
      assert.equal(typeof r.body.error, 'string');
    }
    assert.equal((await s.api('/api/alerts/config')).body.discord.configured, false);
    for (const host of ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']) assert.equal((await put({ url: HOOK.replace('discord.com', host), enabled: false })).status, 200, host);
    const answers = [await put({ url: HOOK, enabled: false }), await s.api('/api/alerts/config'), await s.api('/api/alerts'), await s.api('/api/status'), await put({ url: 'https://evil.com/hook-TESTsecretpath' })];
    const st = await s.stream();
    await st.wait((e) => e.event === 'init');
    st.close();
    for (const x of [...answers.map((r) => r.text), JSON.stringify(st.events), s.log]) assert.ok(!/TESTwebhookTOKEN|123456789012345678|TESTsecretpath/.test(x), x.slice(0, 200));
    assert.deepEqual([answers[1].body.discord.configured, answers[1].body.discord.source, answers[1].body.discord.enabled], [true, 'saved', false]);
    await s.stop();
    const again = await start({ dataDir: s.dataDir, env: { F1LIVE_SECRET: SECRET } });
    assert.equal((await again.api('/api/alerts/config')).body.discord.configured, true, 'kept over a restart');
    assert.equal((await again.api('/api/alerts/config', { method: 'PUT', body: { discord: { url: null } }, headers: secret })).status, 200);
    assert.equal((await again.api('/api/alerts/config')).body.discord.configured, false, 'and gone when asked');
    for (const f of fs.readdirSync(s.dataDir, { recursive: true, withFileTypes: true })) if (f.isFile()) assert.ok(!fs.readFileSync(path.join(f.parentPath, f.name), 'utf8').includes('TESTwebhookTOKEN'), `${f.name} still has it`);
  });

  test('odd configuration is refused and changes nothing', { skip }, async () => {
    const s = await start();
    const put = (body, o) => s.api('/api/alerts/config', { method: 'PUT', body, ...o });
    const before = (await s.api('/api/alerts/config')).body;
    const rules = [{ minPlaces: 0 }, { minPlaces: 11 }, { minPlaces: 'x' }, { minPlaces: 1.5 }, { delay: -1 }, { delay: 121 }, { delay: '5' }, { categories: { sc: 'yes' } }, { categories: [] }, { drivers: { mode: 'some' } }, { drivers: { mode: 'selected', list: 'VER' } }, { drivers: { mode: 'selected', list: [{}] } }, { enabled: 1 }, [], 5, 'x'];
    for (const r of rules) assert.equal((await put({ discord: { rules: r } })).status, 400, JSON.stringify(r));
    for (const b of [{ discord: 5 }, { discord: [] }, [], 'null', '5', '{', '', { discord: { enabled: 'yes' } }]) assert.equal((await put(b)).status, 400, JSON.stringify(b));
    assert.equal((await put(`{"discord":{"rules":{"categories":${'{"a":'.repeat(9000)}1${'}'.repeat(9000)}}}}`)).status < 500, true, 'nested thousands deep');
    const proto = await put('{"__proto__":{"polluted":1},"discord":{"__proto__":{"polluted":1},"rules":{"__proto__":{"polluted":1},"categories":{"__proto__":{"polluted":true},"constructor":true}}}}');
    assert.ok(proto.status < 500);
    assert.ok(!(await s.api('/api/alerts/config')).text.includes('polluted') && !(await s.api('/api/status')).text.includes('polluted'));
    assert.equal((await put({ pad: 'x'.repeat(200000) })).status, 413);
    assert.equal((await s.request('/api/alerts/config', { method: 'PUT', body: '{}', headers: { 'Content-Type': 'text/plain' } })).status, 415);
    assert.equal((await put({ discord: {} }, { headers: { Origin: 'https://evil.example.org' } })).status, 403);
    assert.deepEqual((await s.api('/api/alerts/config')).body, before);
    for (const q of ['?limit=0', '?limit=201', '?limit=abc', '?since=abc', '?since=-1', '?limit=1e9']) assert.ok((await s.api(`/api/alerts${q}`)).status < 500, q);
  });

  test('push subscriptions: real push services only, known by the endpoint, at most 50', { skip }, async () => {
    const s = await start({ visitors: true, env: { PUSH_CONTACT: 'mailto:test@example.org' } });
    const post = (body) => s.api('/api/alerts/push', { body });
    const ok = subscription('https://fcm.googleapis.com/fcm/send/TESTendpoint-0');
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com.evil.com/x', 'https://evil.com/fcm.googleapis.com', 'https://push.apple.com.evil.com/x', 'https://evilpush.apple.com/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://169.254.169.254/x', 'https://user@fcm.googleapis.com/x', 'https://notify.windows.com.evil.com/x', 'file:///x', '', 5, null, `https://fcm.googleapis.com/${'x'.repeat(10000)}`]) {
      const r = await post({ subscription: { ...ok.subscription, endpoint }, rules: ALL, delay: 0 });
      assert.equal(r.status, 400, String(endpoint).slice(0, 80));
    }
    for (const keys of [undefined, {}, { p256dh: 'x', auth: 'y' }, { ...ok.subscription.keys, auth: 'AAAA' }, { ...ok.subscription.keys, p256dh: Buffer.alloc(65, 4).toString('base64url') }]) assert.equal((await post({ subscription: { ...ok.subscription, keys }, rules: ALL, delay: 0 })).status, 400, JSON.stringify(keys));
    for (const delay of [-1, 121, 'x']) assert.equal((await post({ ...ok, rules: ALL, delay })).status, 400, `delay ${delay}`);
    for (const b of ['null', '[]', '{', {}, { subscription: 5 }]) assert.equal((await post(b)).status, 400, JSON.stringify(b));

    const mine = await post({ subscription: ok.subscription, rules: ALL, delay: 0 });
    assert.equal(mine.status, 200, mine.text);
    const { endpoint } = ok.subscription, id = crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 32);
    assert.equal(mine.body.id, id);
    assert.equal((await post({ subscription: ok.subscription, rules: ALL, delay: 0 })).body.id, id, 'the same device again is the same subscription');
    // Whoever knows only the id can't change or remove it.
    for (const method of ['PUT', 'DELETE']) for (const e of ['https://fcm.googleapis.com/fcm/send/other', undefined]) assert.ok([400, 403, 404].includes((await s.api('/api/alerts/push', { method, body: { id, endpoint: e, delay: 5 } })).status), `${method} ${e}`);
    assert.equal((await s.api('/api/alerts/push', { method: 'PUT', body: { id, endpoint, delay: 5 } })).status, 200);
    assert.equal((await s.api('/api/alerts/push', { method: 'PUT', body: { id, endpoint, delay: 500 } })).status, 400);
    for (const host of ['updates.push.services.mozilla.com', 'web.push.apple.com', 'wns2-am3p.notify.windows.com']) assert.equal((await post({ subscription: subscription(`https://${host}/TESTendpoint`).subscription, rules: ALL, delay: 0 })).status, 200, host);
    const codes = [];
    for (let i = 4; i < 53; i++) codes.push((await post({ subscription: subscription(`https://fcm.googleapis.com/fcm/send/TESTendpoint-${i}`).subscription, rules: ALL, delay: 0 })).status);
    assert.deepEqual(codes.slice(0, 46).filter((c) => c !== 200), [], 'fifty fit');
    assert.ok(codes.slice(46).every((c) => c >= 400 && c < 500), `the 51st: ${codes.slice(46)}`);
    for (const p of ['/api/alerts', '/api/alerts/config', '/api/status']) assert.ok(!/TESTendpoint|p256dh/.test((await s.api(p)).text), p);
    assert.ok(!s.log.includes('TESTendpoint') && !s.log.includes(ok.subscription.keys.auth));
    assert.equal((await s.api('/api/alerts/push', { method: 'DELETE', body: { id, endpoint } })).status, 200);
    assert.equal((await post({ subscription: ok.subscription, rules: ALL, delay: 0 })).status, 200, 'its place is free again');
  });

  test('a safety car is one alert, over a dropped connection and a restart too', { skip }, async () => {
    const dataDir = tempDir();
    closing.push(() => removeDir(dataDir));
    const x = await live({ dataDir });
    const st = await x.s.stream();
    await st.wait((e) => e.event === 'init');
    safetyCar(x);
    const e = (await st.wait((v) => v.event === 'alert' && v.data.category === 'sc')).data;
    for (const k of ['body', 'category', 'data', 'drivers', 'id', 'session', 'severity', 't', 'title', 'tlas']) assert.ok(k in e, k);
    assert.ok(['info', 'warn', 'critical'].includes(e.severity) && Array.isArray(e.drivers) && Array.isArray(e.tlas));
    assert.ok(e.title.length > 3 && Math.abs(e.t - Date.now()) < 10000);
    x.rc('FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 4 (BRA) - CAUSING A COLLISION');
    x.rc('TURN 1 INCIDENT INVOLVING CARS 16 (CHA) AND 44 (DEL) NOTED - FORCING ANOTHER DRIVER OFF THE TRACK');
    x.hub.feed('PitLaneTimeCollection', { PitTimes: { 63: { RacingNumber: '63', Duration: '22.6', Lap: '5' } } });
    const pen = await seen(x.s, (v) => v.category === 'penalty'), inv = await seen(x.s, (v) => v.category === 'investigation');
    assert.deepEqual([pen.drivers, pen.tlas], [['4'], ['BRA']]);
    assert.deepEqual([[...inv.drivers].sort(), [...inv.tlas].sort()], [['16', '44'], ['CHA', 'DEL']]);
    await sleep(500);
    const before = await events(x.s), ids = (l) => l.map((v) => v.id).sort();
    assert.equal(before.filter(began('sc')).length, 1, 'track status and race control say the same thing once');
    assert.equal(new Set(ids(before)).size, before.length);

    x.hub.drop();
    await x.hub.snapshot(2);
    x.rc('FIA STEWARDS: 10 SECOND TIME PENALTY FOR CAR 81 (FOX) - SPEEDING IN THE PIT LANE');
    await seen(x.s, (v) => v.category === 'penalty' && v.drivers.includes('81'));
    await sleep(300);
    const mid = await events(x.s);
    assert.equal(mid.length, before.length + 1, `new after a reconnect: ${mid.filter((v) => !ids(before).includes(v.id)).map((v) => v.title)}`);

    await x.s.stop();
    const y = await live({ dataDir, state: x.hub.state });
    await sleep(700);
    assert.deepEqual(ids(await events(y.s)), ids(mid), 'the same after a restart');
    st.close();
  });

  test('a snapshot raises nothing, except what race control said in the last two minutes', { skip }, async () => {
    const state = raceState(), said = (ago, Message) => ({ Utc: f1Utc(Date.now() - ago * 1000), Lap: 4, Category: 'Other', Message });
    state.TrackStatus = { Status: '4', Message: 'SCDeployed' };
    state.PitLaneTimeCollection = { PitTimes: { 1: { RacingNumber: '1', Duration: '22.6', Lap: '3' } } };
    state.RaceControlMessages.Messages.push(said(240, 'FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 1 (ALF) - TRACK LIMITS'), said(30, 'FIA STEWARDS: 10 SECOND TIME PENALTY FOR CAR 4 (BRA) - TRACK LIMITS'));
    const { s } = await live({ state });
    await seen(s, (e) => e.category === 'penalty');
    await sleep(300);
    assert.deepEqual((await events(s)).map((e) => [e.category, ...e.drivers]), [['penalty', '4']]);
  });

  test('a status that flickers is one alert; a second safety car later is another', { skip }, async () => {
    const x = await live();
    const vsc = (Status) => x.hub.feed('TrackStatus', { Status, Message: 'x' });
    for (const c of ['6', '7', '6', '1', '6', '7', '1']) { vsc(c); await sleep(60); }
    await seen(x.s, (e) => e.category === 'vsc');
    await sleep(300);
    assert.equal((await events(x.s)).filter(began('vsc')).length, 1);
    safetyCar(x);
    await sleep(200);
    clear(x);
    await sleep(10500);
    safetyCar(x);
    await until(async () => (await events(x.s)).filter(began('sc')).length === 2, { ms: 4000, what: 'the second safety car' });
  });

  test('positions settle for ten seconds before they count, and stops don\'t', { skip }, async () => {
    const { s, hub } = await live();
    hub.feed('TimingData', { Lines: { 4: { Position: '1' }, 1: { Position: '2' } } });
    hub.feed('TimingData', { Lines: { 81: { InPit: true } } });
    hub.feed('TimingData', { Lines: { 63: { Position: '6' }, 81: { Position: '5' } } });
    await sleep(3000);
    assert.deepEqual((await events(s)).filter((e) => e.category === 'position'), [], 'not yet');
    for (let i = 0; i < 24; i++) { await sleep(500); hub.feed('TimingData', { Lines: { 4: { GapToLeader: `LAP ${5}` } } }); }
    const pos = (await events(s)).filter((e) => e.category === 'position');
    assert.ok(pos.some((e) => e.drivers.includes('4')), JSON.stringify(pos.map((e) => e.title)));
    assert.ok(!pos.some((e) => e.drivers.includes('81') && !e.drivers.includes('4')), 'car 81 is in the pits');
  });

  test('Discord: the message, no mentions, no redirects, "slow down" obeyed, and a flood folded', { skip }, async () => {
    const x = await live({ env: { DISCORD_WEBHOOK_URL: HOOK }, answer: (r, n) => (n === 1 ? { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '2' }, body: { message: 'slow down', retry_after: 2 } } : n === 2 ? { status: 302, headers: { Location: `${x.sink.url}/https/internal.example/admin` } } : 204) });
    const c = (await x.s.api('/api/alerts/config')).body.discord;
    assert.deepEqual([c.configured, c.source], [true, 'env']);
    assert.equal((await x.s.api('/api/alerts/config', { method: 'PUT', headers: secret, body: { discord: { enabled: true, rules: ALL } } })).status, 200);
    safetyCar(x);
    const [first, second] = await until(() => x.sink.to('discord.com').length >= 2 && x.sink.to('discord.com'), { ms: 8000, what: 'the second try' });
    assert.ok(second.at - first.at >= 1900, `tried again after ${second.at - first.at} ms`);
    assert.deepEqual([first.method, first.protocol, first.path.split('?')[0]], ['POST', 'https', new URL(HOOK).pathname]);
    for (const r of [first, second]) assert.deepEqual(JSON.parse(r.body).allowed_mentions, { parse: [] });
    x.rc('CAR 1 (ALF) @everyone https://evil.example ` ** <@1234>');
    for (let i = 0; i < 45; i++) x.rc(`TEST MESSAGE NUMBER ${i} FROM RACE CONTROL`);
    await seen(x.s, (e) => /45|NUMBER 44/.test(`${e.title} ${e.body}`), 5000).catch(() => {});
    await sleep(3000);
    const sent = x.sink.to('discord.com');
    assert.ok(sent.length <= 26, `${sent.length} messages in a minute`);
    assert.equal(x.sink.to('internal.example').length, 0, 'a redirect was followed');
    assert.ok(!/TESTwebhookTOKEN/.test(x.s.log), 'the log has the webhook');
    assert.ok(sent.every((r) => JSON.parse(r.body).allowed_mentions.parse.length === 0));
  });

  test('push: sealed for that browser, signed, filtered by its rules, and forgotten when gone', { skip }, async () => {
    const dead = subscription('https://web.push.apple.com/TESTgone'), all = subscription('https://fcm.googleapis.com/fcm/send/TESTall'), one = subscription('https://updates.push.services.mozilla.com/TESTone');
    const x = await live({ answer: (r) => (r.path.includes('TESTgone') ? 410 : 201) });
    const add = async (who, rules) => assert.equal((await x.s.api('/api/alerts/push', { body: { subscription: who.subscription, rules, delay: 0 } })).status, 200);
    await add(dead, ALL);
    await add(all, ALL);
    await add(one, { ...ALL, drivers: { mode: 'selected', list: ['CHA'] } });
    x.rc('FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 4 (BRA) - TRACK LIMITS');
    const [r] = await until(() => x.sink.to('fcm.googleapis.com').length && x.sink.to('fcm.googleapis.com'), { ms: 5000, what: 'the push' });
    assert.deepEqual([r.method, r.protocol, r.path, r.headers['content-encoding']], ['POST', 'https', '/fcm/send/TESTall', 'aes128gcm']);
    assert.ok(Number(r.headers.ttl) >= 0 && r.headers.ttl !== undefined);
    const ev = (await events(x.s)).find((e) => e.category === 'penalty');
    const text = all.open(r.body);
    assert.ok(text.includes(ev.title), text);
    const v = vapid(r.headers.authorization);
    assert.deepEqual([v.aud, v.sub, v.alg], ['https://fcm.googleapis.com', 'mailto:test@example.org', 'ES256']);
    assert.ok(v.exp * 1000 > Date.now() && v.exp * 1000 <= Date.now() + 24 * 3600000);
    assert.equal(v.key, (await x.s.api('/api/alerts')).body.push.publicKey);
    assert.throws(() => one.open(r.body), 'nobody else can read it');
    await sleep(300);
    assert.equal(x.sink.to('updates.push.services.mozilla.com').length, 0, 'not about the driver it asked for');
    assert.equal(x.sink.to('web.push.apple.com').length, 1);
    x.rc('FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR 16 (CHA) - TRACK LIMITS');
    await until(() => x.sink.to('updates.push.services.mozilla.com').length, { ms: 5000, what: 'the push about its driver' });
    await sleep(300);
    assert.equal(x.sink.to('web.push.apple.com').length, 1, 'the one that was gone isn\'t asked again');
    assert.ok(!/TESTall|TESTone|TESTgone/.test(x.s.log));
    const id = crypto.createHash('sha256').update(all.subscription.endpoint).digest('hex').slice(0, 32), had = x.sink.to('fcm.googleapis.com').length;
    assert.equal((await x.s.api('/api/alerts/test', { body: { channel: 'push', id } })).status, 200);
    await until(() => x.sink.to('fcm.googleapis.com').length > had, { ms: 5000, what: 'the test message' });
    for (let i = 0; i < 40; i++) x.rc(`TEST MESSAGE NUMBER ${i} FROM RACE CONTROL`);
    await sleep(3000);
    assert.ok(x.sink.to('fcm.googleapis.com').length <= 21, `${x.sink.to('fcm.googleapis.com').length} in a minute`);
  });

  test('in demo mode nothing goes out; with ALERTS=0 there is nothing at all', { skip }, async () => {
    const sink = await startSink();
    closing.push(sink.close);
    const demo = await start({ sink, env: { DEMO: '1', DEMO_SPEED: '20', DISCORD_WEBHOOK_URL: HOOK } });
    const a = (await demo.api('/api/alerts')).body;
    assert.equal(a.push.available, false);
    assert.ok(a.push.reason);
    await until(async () => (await events(demo)).length > 0, { ms: 15000, what: 'an alert in the demo' });
    await sleep(500);
    assert.deepEqual(sink.requests, []);
    const off = await live({ env: { ALERTS: '0', DISCORD_WEBHOOK_URL: HOOK } });
    safetyCar(off);
    await sleep(1000);
    const r = await off.s.api('/api/alerts');
    assert.ok(r.status < 500 || r.status === 503);
    assert.deepEqual(r.body.events || [], []);
    assert.deepEqual(off.sink.requests, []);
  });

  test('since and limit', { skip }, async () => {
    const x = await live();
    for (let i = 0; i < 5; i++) { x.rc(`FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR ${[1, 4, 16, 44, 63][i]} (${['ALF', 'BRA', 'CHA', 'DEL', 'ECH'][i]}) - TRACK LIMITS`); await sleep(30); }
    const all = await until(async () => { const l = await events(x.s); return l.length === 5 && l; }, { ms: 5000, what: 'five alerts' });
    assert.equal((await events(x.s, '?limit=2')).length, 2);
    const last = Math.max(...all.map((e) => e.t));
    assert.deepEqual(await events(x.s, `?since=${last + 60000}`), []);
    assert.equal((await events(x.s, `?since=${last - 60000}`)).length, 5);
  });
});
