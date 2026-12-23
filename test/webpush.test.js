import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Vapid, encrypt, goodEndpoint, readKeys, sendPush } from '../lib/webpush.js';

const raw = (s) => Buffer.from(s, 'base64url');
// RFC 8291, appendix A.
const V = {
  text: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg', salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

test('encryption: the example of RFC 8291', () => {
  assert.equal(encrypt(V.text, readKeys(V), { key: raw(V.asPrivate), salt: raw(V.salt) }).toString('base64url'), V.body);
});

// What a browser does with it.
export function decrypt(body, ecdh, auth) {
  const salt = body.subarray(0, 16), n = body[20], theirs = body.subarray(21, 21 + n), data = body.subarray(21 + n);
  const h = (s, k, i, l) => Buffer.from(crypto.hkdfSync('sha256', s, k, i, l));
  const ikm = h(ecdh.computeSecret(theirs), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), theirs]), 32);
  const d = crypto.createDecipheriv('aes-128-gcm', h(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), h(ikm, salt, 'Content-Encoding: nonce\0', 12));
  d.setAuthTag(data.subarray(-16));
  const text = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  assert.equal(text[text.length - 1], 2);
  return text.subarray(0, -1).toString();
}

test('a message: encrypted for the browser, signed, not following redirects', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'f1-push-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'vapid.json'), vapid = await Vapid.open(file, 'mailto:a@example.org');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await Vapid.open(file, 'x')).publicKey, vapid.publicKey);
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const auth = crypto.randomBytes(16), sub = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: ua.getPublicKey('base64url'), auth: auth.toString('base64url') } };
  let got;
  const r = await sendPush(sub, '{"title":"Søndag"}', vapid, { urgency: 'high', fetch: async (url, o) => { got = { url, o }; return new Response(null, { status: 429, headers: { 'Retry-After': '7' } }); } });
  assert.deepEqual(r, { status: 429, retryAfter: 7 });
  assert.equal(got.url, sub.endpoint);
  assert.equal(got.o.redirect, 'manual');
  assert.equal(got.o.headers.Urgency, 'high');
  assert.equal(decrypt(got.o.body, ua, auth), '{"title":"Søndag"}');
  const [, h, c, s, k] = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(got.o.headers.Authorization);
  assert.equal(k, vapid.publicKey);
  assert.deepEqual(JSON.parse(raw(h)), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(raw(c));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'mailto:a@example.org');
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 86400);
  const p = raw(k), key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: p.subarray(1, 33).toString('base64url'), y: p.subarray(33).toString('base64url') } });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, raw(s)));
  // Every message is encrypted anew.
  const one = got.o.body;
  await sendPush(sub, '{"title":"Søndag"}', vapid, { fetch: async (url, o) => { got = { url, o }; return new Response(null, { status: 201 }); } });
  assert.notDeepEqual(one, got.o.body);
});

test('a damaged key file is put aside and new keys are made', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'f1-push-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'v.json');
  for (const bad of ['', '{"kty":', '{}', 'null', JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'a', y: 'b' })]) {
    const logs = [];
    await fs.writeFile(file, bad);
    const v = await Vapid.open(file, 'x', (...a) => logs.push(a.join(' ')));
    assert.equal(v.made, true);
    assert.match(logs.join(), /v\.json is damaged; kept as v\.json\.bad/);
    assert.equal(await fs.readFile(`${file}.bad`, 'utf8'), bad);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    const again = await Vapid.open(file, 'x');
    assert.deepEqual([again.made, again.publicKey], [false, v.publicKey]);
  }
});

test('only real push services', () => {
  for (const s of ['https://fcm.googleapis.com/fcm/send/x', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) assert.ok(goodEndpoint(s), s);
  for (const s of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evilfcm.googleapis.com/x', 'https://push.apple.com.evil.example/x',
    'https://xpush.apple.com/x', 'https://user:pw@web.push.apple.com/x', 'https://127.0.0.1/x', 'https://localhost/x', 'file:///etc/passwd', 'https://web.push.apple.com/', 'nonsense', '', null, 7, `https://web.push.apple.com/${'x'.repeat(1000)}`,
    'https://evil.example/@web.push.apple.com/x', 'https://evil.example#web.push.apple.com/x']) assert.ok(!goodEndpoint(s), String(s));
});

test('keys: a point on the curve and a 16-byte secret, nothing else', () => {
  assert.ok(readKeys(V));
  for (const k of [null, {}, { p256dh: V.p256dh }, { ...V, auth: 'abc' }, { ...V, p256dh: V.p256dh.replace('BCV', 'BCW') }, { ...V, p256dh: 5 }, { ...V, p256dh: 'A'.repeat(87) }]) assert.equal(readKeys(k), null);
});
