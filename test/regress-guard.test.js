// Who may ask, who may change something, and how many may listen: lib/guard.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { StreamLimit, hostCheck, sameSite } from '../lib/guard.js';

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

test('changes only from the page itself', () => {
  const ok = (origin, host, fwd) => sameSite({ headers: { ...(origin === undefined ? {} : { origin }), host, ...(fwd ? { 'x-forwarded-host': fwd } : {}) } });
  assert.equal(ok(undefined, 'f1.test'), true, 'curl sends none');
  assert.equal(ok('https://f1.test', 'f1.test'), true);
  assert.equal(ok('https://F1.test:443', 'f1.test'), true);
  assert.equal(ok('http://f1.test:3080', 'f1.test:3080'), true);
  assert.equal(ok('https://f1.test', '10.0.0.2:3080', 'f1.test'), true, 'behind a proxy that rewrites Host');
  for (const o of ['https://evil.com', 'null', '', 'https://f1.test.evil.com', 'http://f1.test:8080']) assert.equal(ok(o, 'f1.test'), false, o);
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
