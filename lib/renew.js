// Renews the F1 TV token from the session inside it, without a password or a browser.
//
// A token from formula1.com carries a SessionId: a long-lived F1 account session (180 days
// seen in Nov 2026), either at the top of the token or inside its nested `subscriptionToken`.
// Posting that session to F1's account API returns a fresh token (about 4 days), the way
// formula1.com refreshes it while you browse. The same approach is used by the F1 Sensor
// Home Assistant integration (v5.6, Nicxe/f1_sensor #697).
//
// It's an unpublished API, so it can change or stop. It doesn't get around anything: it only
// refreshes a session from your own sign-in, and identifies itself honestly. If F1 refuses
// it, renewal stops until a new token is pasted.

export const RENEW_URL = 'https://api.formula1.com/v1/account/Subscriber/RetrieveSubscriber';
// formula1.com's own public web key and system id, as sent by its pages.
const F1_WEB_API_KEY = 'fCUCjWrKPu9ylJwRAv8BpGLEgiAuThx7';
const F1_SYSTEM_ID = '60a9ad84-e93d-480f-80d6-af37494f2e22';

const H = 3.6e6;
export const RENEW_BEFORE_MS = 24 * H; // renew when less than this is left
const RETRY_FIRST_MS = 15 * 60e3;
const RETRY_MAX_MS = 6 * H;

export function jwtPayload(t) {
  try {
    const p = String(t).split('.');
    if (p.length !== 3) return null;
    return JSON.parse(Buffer.from(p[1], 'base64url').toString());
  } catch {
    return null;
  }
}

const expiryOf = (t) => {
  const e = jwtPayload(t)?.exp;
  return typeof e === 'number' ? e * 1000 : null;
};

// The F1 account session inside a token: { id, expires } or null.
export function sessionOf(t) {
  const p = jwtPayload(t);
  if (!p) return null;
  let id = typeof p.SessionId === 'string' && p.SessionId.trim() ? p.SessionId.trim() : null;
  if (!id && typeof p.subscriptionToken === 'string') {
    const q = jwtPayload(p.subscriptionToken);
    if (typeof q?.SessionId === 'string' && q.SessionId.trim()) id = q.SessionId.trim();
  }
  if (!id) return null;
  const sp = jwtPayload(id);
  return { id, expires: typeof sp?.exp === 'number' ? sp.exp * 1000 : null };
}

// Keeps the token fresh. getToken() returns the token in use; saveToken(t) stores a new one.
export class Renewer {
  constructor({ getToken, saveToken, log, url = RENEW_URL, userAgent = 'f1live (self-hosted dashboard)', now = () => Date.now() }) {
    Object.assign(this, { getToken, saveToken, log, url, userAgent, now });
    this.state = 'idle'; // idle | renewing | ok | retrying | stopped
    this.lastAttempt = null;
    this.lastResult = null;
    this.blockedFor = null; // the token F1 refused to renew; cleared when a new one is saved
    this.nextTry = 0;
    this.retryMs = RETRY_FIRST_MS;
    this.running = null;
  }

  // What ⚙ settings and the health check show. Never includes the session itself.
  info() {
    const t = this.getToken();
    const s = t ? sessionOf(t) : null;
    return {
      possible: Boolean(s) && !(s.expires && s.expires <= this.now()) && this.blockedFor !== t,
      sessionExpires: s?.expires ? new Date(s.expires).toISOString() : null,
      state: this.state,
      lastAttempt: this.lastAttempt ? new Date(this.lastAttempt).toISOString() : null,
      lastResult: this.lastResult,
      nextTry: this.state === 'retrying' && this.nextTry ? new Date(this.nextTry).toISOString() : null,
    };
  }

  // A new token was saved by hand: forget earlier refusals and back-off.
  tokenChanged() {
    this.blockedFor = null;
    this.nextTry = 0;
    this.retryMs = RETRY_FIRST_MS;
    if (this.state !== 'renewing') this.state = 'idle';
  }

  due() {
    const t = this.getToken();
    if (!t || this.blockedFor === t || this.running) return false;
    const s = sessionOf(t);
    if (!s || (s.expires && s.expires <= this.now())) return false;
    const exp = expiryOf(t);
    return (!exp || exp - this.now() < RENEW_BEFORE_MS) && this.now() >= this.nextTry;
  }

  // Called on a timer; renews only when due.
  async tick() {
    if (this.due()) await this.renew({ reason: 'scheduled' });
  }

  // force: try even with plenty of time left (the "Renew now" button / endpoint).
  renew({ force = false, reason = 'manual' } = {}) {
    if (this.running) return this.running;
    this.running = this._renew(force, reason).finally(() => { this.running = null; });
    return this.running;
  }

  async _renew(force, reason) {
    const current = this.getToken();
    const s = current ? sessionOf(current) : null;
    const done = (state, result, ok = false) => {
      this.state = state;
      this.lastResult = result;
      this.log(`F1 TV token renewal (${reason}): ${result}`);
      return { ok, state, result };
    };
    if (!current) return done('idle', 'no token saved');
    if (!s) return done('stopped', 'this token has no F1 session to renew from; paste a new one');
    if (s.expires && s.expires <= this.now()) return done('stopped', `the F1 session ended ${new Date(s.expires).toISOString()}; sign in and paste a new token`);
    if (!force && this.blockedFor === current) return done('stopped', this.lastResult || 'F1 refused to renew this token');

    this.state = 'renewing';
    this.lastAttempt = this.now();
    let res, body;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': this.userAgent,
          apikey: F1_WEB_API_KEY,
          'CD-SystemId': F1_SYSTEM_ID,
          'cd-sessionid': s.id,
          orderSubmitted: 'true',
        },
        body: '{}',
        redirect: 'manual', // never send the session on to another host
        signal: AbortSignal.timeout(15000),
      });
      body = res.status === 200 ? await res.json().catch(() => null) : null;
    } catch (e) {
      return this._retryLater(`couldn't reach F1 (${e.name === 'TimeoutError' ? 'timed out' : e.message})`, reason);
    }
    if (this.getToken() !== current) return done('idle', 'a new token was saved meanwhile');

    // F1 says no: the session ended or this kind of renewal isn't allowed. Don't keep asking.
    const fault = body?.Fault || body?.fault;
    if (res.status === 401 || res.status === 403 || fault) {
      this.blockedFor = current;
      const why = fault ? `F1 answered with fault ${fault.Code ?? fault.code ?? '?'}${fault.Message || fault.message ? ` (${fault.Message || fault.message})` : ''}` : `F1 refused (HTTP ${res.status})`;
      return done('stopped', `${why}; sign in and paste a new token`);
    }
    if (res.status !== 200) return this._retryLater(`F1 answered HTTP ${res.status}`, reason);

    const fresh = body?.data?.subscriptionToken;
    const exp = typeof fresh === 'string' && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(fresh) ? expiryOf(fresh) : null;
    if (!exp) return this._retryLater('F1 sent no usable token', reason);
    if (exp <= this.now() + 60e3) return this._retryLater('F1 sent a token that has already run out', reason);
    const oldExp = expiryOf(current);
    if (fresh === current || (oldExp && exp <= oldExp)) {
      if (force) return done('ok', `F1 handed back a token that runs out no later than this one (${new Date(exp).toISOString()}); nothing changed`, true);
      return this._retryLater('F1 sent no newer token', reason);
    }

    await this.saveToken(fresh);
    this.blockedFor = null;
    this.retryMs = RETRY_FIRST_MS;
    this.nextTry = 0;
    return done('ok', `renewed, valid until ${new Date(exp).toISOString()}`, true);
  }

  _retryLater(why, reason) {
    this.nextTry = this.now() + this.retryMs;
    const mins = Math.round(this.retryMs / 60e3);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    this.state = 'retrying';
    this.lastResult = `${why}; trying again in ${mins >= 60 ? `${Math.round(mins / 60)} h` : `${mins} min`}`;
    this.log(`F1 TV token renewal (${reason}): ${this.lastResult}`);
    return { ok: false, state: this.state, result: this.lastResult };
  }
}
