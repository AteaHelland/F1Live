// Web Push with nothing but node:crypto: the message encrypted for one browser (RFC 8291, with the
// aes128gcm coding of RFC 8188), and the sender's signature that push services ask for (VAPID, RFC 8292).
import crypto from 'node:crypto';
import { loadJson, saveJson } from './files.js';

const b64 = (b) => Buffer.from(b).toString('base64url');
const raw = (s) => Buffer.from(s, 'base64url');
const CURVE = 'prime256v1';

// The browser's part of a subscription: { p256dh, auth } → buffers, or null when it isn't one.
export function readKeys(keys) {
  if (typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string' || !/^[\w-]{80,90}={0,2}$/.test(keys.p256dh) || !/^[\w-]{20,24}={0,2}$/.test(keys.auth)) return null;
  const pub = raw(keys.p256dh), auth = raw(keys.auth);
  if (pub.length !== 65 || pub[0] !== 4 || auth.length !== 16) return null;
  try { crypto.ECDH.convertKey(pub, CURVE); } catch { return null; } // not a point on the curve
  return { pub, auth };
}

// `fixed` ({ key, salt }) is for the test vector only; every message gets its own.
export function encrypt(text, { pub, auth }, fixed) {
  const ecdh = crypto.createECDH(CURVE);
  if (fixed) ecdh.setPrivateKey(fixed.key); else ecdh.generateKeys();
  const mine = ecdh.getPublicKey(), salt = fixed?.salt || crypto.randomBytes(16);
  const hkdf = (secret, s, info, n) => Buffer.from(crypto.hkdfSync('sha256', secret, s, info, n));
  const ikm = hkdf(ecdh.computeSecret(pub), auth, Buffer.concat([Buffer.from('WebPush: info\0'), pub, mine]), 32);
  const key = hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), nonce = hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12);
  const c = crypto.createCipheriv('aes-128-gcm', key, nonce);
  const head = Buffer.alloc(21);
  salt.copy(head); head.writeUInt32BE(4096, 16); head[20] = mine.length;
  return Buffer.concat([head, mine, c.update(Buffer.concat([Buffer.from(text), Buffer.from([2])])), c.final(), c.getAuthTag()]);
}

export class Vapid {
  constructor({ key, contact }) {
    this.key = key; // private, as a KeyObject
    this.contact = contact;
    const { x, y } = key.export({ format: 'jwk' });
    this.publicKey = b64(Buffer.concat([Buffer.from([4]), raw(x), raw(y)]));
    this.tokens = new Map(); // push service → { until, header }
  }

  // The server's own keys, made the first time and kept. Another pair ends every subscription made
  // with the old one: `made` says that these are new.
  static async open(file, contact, log) {
    const ok = (jwk) => jwk?.crv === 'P-256' && Boolean(crypto.createPrivateKey({ key: jwk, format: 'jwk' }));
    const jwk = await loadJson(file, { ok, log, lost: 'New push keys are made' });
    const key = jwk ? crypto.createPrivateKey({ key: jwk, format: 'jwk' }) : crypto.generateKeyPairSync('ec', { namedCurve: CURVE }).privateKey;
    if (!jwk) await saveJson(file, key.export({ format: 'jwk' }), true);
    return Object.assign(new Vapid({ key, contact }), { made: !jwk });
  }

  header(endpoint, now = Date.now()) {
    const aud = new URL(endpoint).origin, hit = this.tokens.get(aud);
    if (hit && hit.until > now) return hit.header;
    const part = (o) => b64(JSON.stringify(o));
    const body = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: this.contact })}`;
    const header = `vapid t=${body}.${b64(crypto.sign('sha256', Buffer.from(body), { key: this.key, dsaEncoding: 'ieee-p1363' }))}, k=${this.publicKey}`;
    this.tokens.set(aud, { until: now + 6 * 3600000, header });
    if (this.tokens.size > 20) this.tokens.delete(this.tokens.keys().next().value);
    return header;
  }
}

// Only the push services browsers use: the server must not be made to call any address someone names.
const HOSTS = /^(?:fcm\.googleapis\.com|[\w-]+(?:\.[\w-]+)*\.push\.services\.mozilla\.com|(?:[\w-]+\.)+push\.apple\.com|(?:[\w-]+\.)+notify\.windows\.com)$/;
export function goodEndpoint(s) {
  if (typeof s !== 'string' || s.length > 1000) return false;
  let u;
  try { u = new URL(s); } catch { return false; }
  return u.protocol === 'https:' && !u.port && !u.username && !u.password && !u.hash && HOSTS.test(u.hostname) && u.pathname.length > 1;
}

// One message to one browser → the push service's answer: { status, retryAfter (s) }.
export async function sendPush({ endpoint, keys }, text, vapid, { fetch = globalThis.fetch, ttl = 600, urgency = 'normal', timeout = 10000 } = {}) {
  const k = readKeys(keys);
  if (!goodEndpoint(endpoint) || !k) return { status: 410, retryAfter: 0 };
  const res = await fetch(endpoint, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeout), body: encrypt(text, k),
    headers: { Authorization: vapid.header(endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(ttl), Urgency: urgency },
  });
  await res.body?.cancel?.();
  return { status: res.status, retryAfter: Number(res.headers.get('retry-after')) || 0 };
}
