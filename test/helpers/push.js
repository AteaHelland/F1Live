// TEST ONLY. A browser's side of web push, written from the RFCs: a subscription with its keys, and
// opening what a server sends to it (RFC 8291 over RFC 8188, VAPID by RFC 8292).
import crypto from 'node:crypto';

const b64 = (b) => Buffer.from(b).toString('base64url');
const hkdf = (salt, ikm, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.isBuffer(info) ? info : Buffer.from(info), n));

export function subscription(endpoint) {
  const ua = crypto.createECDH('prime256v1'), auth = crypto.randomBytes(16);
  ua.generateKeys();
  return {
    subscription: { endpoint, expirationTime: null, keys: { p256dh: b64(ua.getPublicKey()), auth: b64(auth) } },
    // The message in a push request's body, or an exception when it isn't sealed as it should be.
    open(body) {
      const salt = body.subarray(0, 16), rs = body.readUInt32BE(16), len = body[20], as = body.subarray(21, 21 + len), sealed = body.subarray(21 + len);
      if (len !== 65 || sealed.length > rs) throw new Error(`key of ${len} bytes, record of ${sealed.length} in ${rs}`);
      const ikm = hkdf(auth, ua.computeSecret(as), Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), as]), 32);
      const d = crypto.createDecipheriv('aes-128-gcm', hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16), hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12));
      d.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
      const end = plain.findLastIndex((x) => x !== 0);
      if (plain[end] !== 2) throw new Error('the last record must end in 0x02');
      return plain.subarray(0, end).toString('utf8');
    },
  };
}

// The claims of a "vapid t=…, k=…" header, once its signature has been checked against the key.
export function vapid(header) {
  const m = /^vapid\s+t=([\w-]+)\.([\w-]+)\.([\w-]+)\s*,\s*k=([\w-]+)$/.exec(header || '');
  if (!m) throw new Error(`not a VAPID header: ${header}`);
  const k = Buffer.from(m[4], 'base64url');
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64(k.subarray(1, 33)), y: b64(k.subarray(33)) } });
  const ok = crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url'));
  if (!ok) throw new Error('the VAPID signature is wrong');
  return { ...JSON.parse(Buffer.from(m[2], 'base64url')), alg: JSON.parse(Buffer.from(m[1], 'base64url')).alg, key: m[4] };
}
