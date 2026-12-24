// Who may ask, who may change something, and how many may listen: lib/guard.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Budget, Secret, StreamLimit, hostCheck, sameSite, siteOf, visitorOf } from '../lib/guard.js';
import { complaints, number, onOff } from '../lib/settings.js';
import { bundle } from '../lib/api.js';
import { plain, seldom } from '../lib/errors.js';
import { sleep, startServer } from './helpers/run.js';

test('without ALLOWED_HOSTS every name is fine', () => {
  assert.equal(hostCheck('').on, false);
  assert.equal(hostCheck(undefined).ok('evil.example.com'), true);
});

test('with ALLOWED_HOSTS: the names on it, addresses and local names; nobody else', () => {
  const h = hostCheck('https://f1.example.com/, Second.Example.com:8443');
  assert.equal(h.on, true);
  for (const ok of ['f1.example.com', 'F1.EXAMPLE.COM:443', 'f1.example.com.', 'second.example.com', '192.0.2.10:3080', '[::1]:3000', 'localhost:3000', 'f1live', 'dash.home.arpa', 'nas.local', undefined]) assert.equal(h.ok(ok), true, ok);
  for (const no of ['evil.com', 'f1.example.com.evil.com', 'xf1.example.com', 'example.com', 'home.arpa.evil.com', 'evil-local.com', 'a b', '192.0.2.10.evil.com']) assert.equal(h.ok(no), false, no);
});

test('ALLOWED_HOSTS with nothing usable in it is told apart from one that is empty', () => {
  for (const s of ['https://', '%%%', ',;', '"" -', '[', '...']) { const h = hostCheck(s); assert.deepEqual([h.on, h.empty], [false, true], s); }
  for (const s of ['', '  ', undefined]) assert.equal(hostCheck(s).empty, false);
  const some = hostCheck('f1.example.com, %%');
  assert.deepEqual([some.on, some.empty, some.bad], [true, false, ['%%']]);
  assert.equal(hostCheck('HTTPS://F1.example.com').ok('f1.example.com'), true);
});

test('changes only from the page itself', () => {
  const ok = (origin, host, fwd) => sameSite({ headers: { ...(origin === undefined ? {} : { origin }), host, ...(fwd ? { 'x-forwarded-host': fwd } : {}) } });
  assert.equal(ok(undefined, 'f1.test'), true, 'curl sends none');
  assert.equal(ok('https://f1.test', 'f1.test'), true);
  assert.equal(ok('https://F1.test:443', 'f1.test'), true);
  assert.equal(ok('http://f1.test:3080', 'f1.test:3080'), true);
  assert.equal(ok('https://f1.test', '10.0.0.2:3080', 'f1.test'), true, 'behind a proxy that rewrites Host');
  for (const o of ['https://evil.com', 'null', '', 'https://f1.test.evil.com', 'http://f1.test:8080']) assert.equal(ok(o, 'f1.test'), false, o);
});

test('the address for links out of the page: http or https, and a name the page answers to', () => {
  const any = hostCheck(''), own = hostCheck('f1.example.com'), at = (h, hosts = any, trust = true) => siteOf({ headers: h }, hosts, trust);
  const proxied = { host: '10.0.0.2:3080', 'x-forwarded-host': 'f1.example.com', 'x-forwarded-proto': 'https' };
  assert.equal(at(proxied, own), 'https://f1.example.com/');
  assert.equal(at(proxied, own, false), 'http://10.0.0.2:3080/', 'no proxy: what it would have said counts for nothing');
  assert.equal(at({ ...proxied, 'x-forwarded-proto': 'HTTP, https' }), 'http://f1.example.com/');
  assert.equal(at({ ...proxied, 'x-forwarded-host': 'evil.com' }, own), 'https://10.0.0.2:3080/');
  for (const p of ['javascript', 'data', 'https://evil.com/?', '']) assert.equal(at({ ...proxied, 'x-forwarded-proto': p }), 'https://f1.example.com/', p);
  for (const h of ['evil.com/x', 'a b', 'x@evil.com', 'a\\,b', '"', 'a;b']) assert.equal(at({ host: 'f1.lan:3080', 'x-forwarded-host': h }), 'http://f1.lan:3080/', h);
  assert.equal(at({ host: '[::1]:3000' }), 'http://[::1]:3000/');
  assert.equal(at({ host: 'evil.com' }, own), '');
  assert.equal(at({}), '');
});

test('an answer carries our own sentences, and nothing of the system\'s', async () => {
  assert.equal(plain(new Error('F1\'s archive answered HTTP 500'), 'x'), 'F1\'s archive answered HTTP 500');
  assert.equal(plain(Object.assign(new Error('busy; try again'), { code: 'BUSY' }), 'x'), 'busy; try again');
  const read = await import('node:fs/promises').then((f) => f.readFile('/no/such/file')).catch((e) => e);
  let json; try { JSON.parse('{"token":"abc'); } catch (e) { json = e; }
  for (const e of [read, json, new TypeError('fetch failed'), new Error(read.message), new Error('at https://10.0.0.5/x'), null, undefined]) assert.equal(plain(e, 'x'), 'x');
});

test('the same trouble is logged once an hour', () => {
  let t = 0; const got = [], say = seldom((l) => got.push(l), { now: () => t });
  for (let i = 0; i < 100; i++) { say('a'); t += 60000; }
  say('b');
  assert.deepEqual(got, ['a', 'a', 'b']);
});

test('live streams: a limit each and in total, given back once', () => {
  const l = new StreamLimit({ total: 3, each: 2 });
  const who = (a, fwd) => ({ socket: { remoteAddress: a }, headers: fwd ? { 'x-forwarded-for': fwd } : {} });
  const a1 = l.take(who('a')), a2 = l.take(who('a'));
  assert.equal(l.take(who('a')), null);
  const b = l.take(who('proxy', '1.1.1.1, 2.2.2.2'));
  assert.ok(a1 && a2 && b);
  assert.equal(l.take(who('c')), null, 'full');
  a1(); a1(); a1();
  assert.equal(l.open, 2, 'leaving twice counts once');
  assert.ok(l.take(who('c')));
  assert.equal(l.take(who('d')), null);
  a2(); b();
  assert.equal(l.by.size, 1, 'nothing is kept of those who left');
});

const from = (a, fwd, more = {}) => ({ socket: { remoteAddress: a }, headers: { ...(fwd ? { 'x-forwarded-for': fwd } : {}), ...more } });

test('live streams: one socket address can\'t take every place, whoever it says it is', () => {
  const l = new StreamLimit();
  let n = 0;
  while (l.take(from('9.9.9.9', `10.0.${n >> 8}.${n & 255}`))) n++;
  assert.equal(n, 160);
  for (let i = 0; i < 40; i++) assert.ok(l.take(from('8.8.8.8')), `place ${i} for somebody else`);
  assert.equal(l.take(from('8.8.8.8')), null);
  // 32 households with five tabs each behind one proxy: nobody is turned away.
  const p = new StreamLimit();
  for (let i = 0; i < 160; i++) assert.ok(p.take(from('172.18.0.2', `81.0.0.${i % 32}`)));
});

test('TRUST_PROXY=0: what a visitor writes in X-Forwarded-For counts for nothing', () => {
  const l = new StreamLimit({ total: 10, each: 2, trustProxy: false });
  assert.ok(l.take(from('a', '1.1.1.1')) && l.take(from('a', '2.2.2.2')));
  assert.equal(l.take(from('a', '3.3.3.3')), null);
  assert.equal(visitorOf(from('a', '1.1.1.1, 2.2.2.2')), 'a 2.2.2.2');
  assert.equal(visitorOf(from('a', '1.1.1.1'), false), 'a');
});

test('a budget: so much at once, then so much a second, each, per socket address and in total', () => {
  let t = 1e6;
  const b = new Budget({ each: [3, 1], socket: [5, 2], total: [7, 4], now: () => t }), n = (r, k = 20) => { let i = 0; while (i < k && !b.take(r)) i++; return i; };
  assert.equal(n(from('p', '1')), 3);
  assert.equal(b.wait(from('p', '1')), 1);
  assert.equal(n(from('p', '2')), 2, 'the socket address has had its five');
  assert.equal(n(from('q')), 2, 'and everyone together seven');
  t += 1000;
  assert.equal(n(from('p', '1')), 1);
  t += 3600000;
  assert.equal(n(from('p', '1')), 3, 'never more than at the start');
  t -= 5000; // a clock set back takes nothing away and gives nothing
  assert.equal(n(from('p', '1')), 0);
});

test('a budget keeps no endless list of visitors, and stays quick', () => {
  let t = 1e6;
  const b = new Budget({ each: [60, 5], socket: [240, 32], total: [300, 40], most: 1000, now: () => t });
  for (let i = 0; i < 20000; i++) { t += 3; b.take(from(`s${i % 4000}`, `v${i}`)); assert.ok(b.by.size <= 1000); }
});

test('the secret: wrong ones are limited, right ones aren\'t, and guessing doesn\'t go on behind the refusals', () => {
  let t = 1e6;
  const lines = [], s = new Secret('hunter2 but longer', { now: () => t, log: (x) => lines.push(x) }), ask = (a, v) => s.ok(from(a, null, v === undefined ? {} : { 'x-f1live-secret': v }));
  const limited = (fn) => assert.throws(fn, (e) => e.status === 429 && e.extra.retryAfter > 0 && /Too many wrong secrets/.test(e.message));
  const right = 'hunter2 but longer';
  for (let i = 0; i < 500; i++) assert.equal(ask('login', right), true);
  for (let i = 0; i < 500; i++) assert.equal(ask('page'), false, 'no header: nothing was tried');
  for (let i = 0; i < 10; i++) assert.equal(ask('bad', `no${i}`), false);
  limited(() => ask('bad', 'no'));
  limited(() => ask('bad', right));
  assert.equal(ask('other', right), true);
  t += 6100;
  assert.equal(ask('bad', right), true, 'ten a minute');
  // Many addresses: a hundred or so in total, then nobody new; who has shown the right one still gets in.
  let wrong = 0;
  for (let i = 0; i < 500; i++) try { ask(`x${i}`, 'no'); wrong++; } catch {}
  assert.ok(wrong >= 90 && wrong <= 100, String(wrong));
  limited(() => ask('new', right));
  assert.equal(ask('login', right), true);
  assert.equal(lines.length, 1, 'a line a minute at most');
  assert.ok(!lines.join().match(/hunter|no\d|bad|x\d/));
  const once = from('r', null, { 'x-f1live-secret': 'no' }); t += 60000;
  s.ok(once); const left = s.own.by.get('v r ').left; s.ok(once);
  assert.equal(s.own.by.get('v r ').left, left, 'asked twice in one request counts once');
  assert.match(lines[1], /wrong secret given \d+ times since/);
  clearTimeout(s.timer);
  assert.equal(new Secret('').ok(from('a')), true);
});

test('settings that can\'t be used: the default, and a line in the log', () => {
  const n = (v, o) => number('X', 150, { max: 3600, ...o, env: { X: v } });
  complaints();
  assert.deepEqual([n(undefined), n(''), n(' '), n('90'), n('0'), n('1.5')], [150, 150, 150, 90, 0, 1.5]);
  assert.deepEqual(complaints(), []);
  assert.deepEqual(['abc', '-1', '1e999', 'NaN', '3601', '15O', '90s'].map((v) => n(v)), Array(7).fill(150));
  assert.equal(complaints().length, 7);
  n('x'.repeat(500)); assert.ok(complaints()[0].length < 120);
  const o = (v, d = true) => onOff('ALERTS', d, { env: { ALERTS: v } });
  for (const v of ['0', 'false', 'No', 'OFF', ' off ']) assert.equal(o(v), false, v);
  for (const v of ['1', 'true', 'Yes', 'on', '', undefined]) assert.equal(o(v), true, v);
  assert.deepEqual([o('maybe'), complaints().length], [true, 1]);
});

test('the news of a change goes out at once, then at most so often, the last one always', async () => {
  const got = [], say = bundle((v) => got.push(v), 60);
  for (let i = 1; i <= 50; i++) say(i);
  assert.deepEqual(got, [1]);
  await sleep(100);
  assert.deepEqual(got, [1, 50]);
  await sleep(100);
  say(51);
  assert.deepEqual(got, [1, 50, 51]);
});

test('the server: bad settings, too many wrong secrets, too many changes, too much work', async (t) => {
  const SECRET = 'the right one, long enough', s = await startServer({ env: { F1LIVE_SECRET: SECRET, BUFFER_SECONDS: 'abc', RECORD_WEEKENDS: 'three', ALERTS: 'off', ALLOWED_HOSTS: 'https://' } });
  t.after(() => s.close());
  assert.equal((await s.api('/api/status')).body.bufferSeconds, 150);
  assert.match(s.log, /setting: BUFFER_SECONDS="abc" isn't a number from 0 to 3600: 150 is used/);
  assert.match(s.log, /setting: RECORD_WEEKENDS="three"/);
  assert.match(s.log, /ALLOWED_HOSTS is set, but there is no usable name in it/);
  assert.equal((await s.api('/api/alerts/test', { body: { channel: 'push' } })).status, 503);

  const as = (who, secret) => ({ 'X-Forwarded-For': who, ...(secret ? { 'X-F1Live-Secret': secret } : {}) }), told = (r) => { assert.equal(r.status, 429, r.text); assert.ok(Number(r.headers['retry-after']) >= 1); assert.equal(r.body.retryAfter, Number(r.headers['retry-after'])); assert.match(r.body.error, /Try again in \d+ seconds?\./); };
  const post = (who, secret) => s.api('/api/token', { method: 'DELETE', headers: as(who, secret) });
  assert.equal((await post('1.1.1.1')).status, 401);
  for (let i = 0; i < 10; i++) assert.equal((await post('1.1.1.1', `wrong ${i}`)).status, 401);
  told(await post('1.1.1.1', 'wrong'));
  told(await post('1.1.1.1', SECRET));
  told(await s.api('/api/profiles', { body: { profile: { name: 'x' } }, headers: as('1.1.1.1', 'wrong') })); // no way round it
  for (let i = 0; i < 60; i++) assert.equal((await post('2.2.2.2', SECRET)).status, 200); // the sign-in container is never held up
  assert.equal((s.log.match(/wrong secret given/g) || []).length, 1);
  assert.ok(!/wrong \d/.test(s.log) && !s.log.includes(SECRET));

  const seen = (who) => s.api('/api/seen', { body: { ids: [] }, headers: as(who) }), codes = [];
  for (let i = 0; i < 45; i++) codes.push((await seen('3.3.3.3')).status);
  assert.ok(codes.slice(0, 40).every((c) => c === 200) && codes.includes(429));
  told(await s.api('/api/profiles', { body: { profile: { name: 'x' } }, headers: as('3.3.3.3') }));
  assert.equal((await seen('4.4.4.4')).status, 200);
  assert.equal((await s.api('/api/profiles', { headers: as('3.3.3.3') })).status, 200, 'reading is free');

  const work = (who) => s.api('/api/history/search', { headers: as(who) });
  const all = await Promise.all(Array.from({ length: 80 }, () => work('5.5.5.5')));
  assert.ok(all.filter((r) => r.status === 200).length >= 60);
  told(all.find((r) => r.status === 429));
  assert.equal((await work('6.6.6.6')).status, 200);
  assert.equal((await s.api('/api/status', { headers: as('5.5.5.5') })).status, 200);
});
