// F1 TV sign-in companion for the f1.home.arpa dashboard.
// Reads the subscription token from formula1.com's login-session cookie and hands it to the
// dashboard's /api/token endpoint.
//
// Two modes (SIGNIN_MODE):
//  - manual (default): you sign in yourself, in a real browser in this container that you see
//    and use through a web page (noVNC), e.g. from a tablet. The container keeps that browser
//    session and only reloads formula1.com to collect fresh tokens. When F1 wants a new sign-in,
//    /status goes red well before the token runs out.
//  - password: the container signs in with F1_EMAIL and F1_PASSWORD in a headless browser.
//    F1's bot protection may refuse this.
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const env = (k, d) => process.env[k] ?? d;
const EMAIL = env('F1_EMAIL');
const PASSWORD = env('F1_PASSWORD');
const SECRET = env('F1LIVE_SECRET', '').trim(); // must match the dashboard's F1LIVE_SECRET
const DASHBOARD_URL = env('DASHBOARD_URL', 'http://192.168.1.250:3080').replace(/\/+$/, '');
const LOGIN_URL = env('LOGIN_URL', 'https://account.formula1.com/#/en/login?redirect=https%3A%2F%2Fwww.formula1.com%2Fen&lead_source=web_f1core&ch=COWB');
const HOME_URL = env('HOME_URL', 'https://www.formula1.com/');
const CHECK_HOURS = Number(env('CHECK_HOURS', '6'));
const RENEW_HOURS = Number(env('RENEW_HOURS', '36'));   // sign in again when less than this is left
const MAX_FAILURES = Number(env('MAX_FAILURES', '3'));  // then stop trying until you press /run
const PORT = Number(env('PORT', '3081'));
const DATA = env('DATA_DIR', '/data');
const STATE_FILE = `${DATA}/login-state.json`;
const PROFILE_DIR = `${DATA}/browser-profile`;
const MODE = env('SIGNIN_MODE', 'manual') === 'password' ? 'password' : 'manual';
const DISPLAY = env('DISPLAY', ':99');
const SCREEN = env('SCREEN_SIZE', '1280x1000');           // the browser window you see
const VNC_PORT = Number(env('VNC_PORT', '3082'));         // noVNC page, only open while you sign in
const NOVNC_DIR = env('NOVNC_DIR', '/usr/share/novnc');
const SIGNIN_MINUTES = Number(env('SIGNIN_MINUTES', '15'));
const BROWSER_PATH = env('BROWSER_PATH', '');             // default: Playwright's Chromium
const CDP_PORT = Number(env('CDP_PORT', '9222'));         // container-internal only

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let state = { tokenExpires: null, sentHash: null, lastAttempt: null, lastResult: 'not run yet', failures: 0, paused: false, needsSignIn: false };
let running = false;
let lastManualRun = 0;

async function loadState() {
  try { state = { ...state, ...JSON.parse(await fs.readFile(STATE_FILE, 'utf8')) }; } catch {}
}
async function saveState() {
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

// ---- token helpers -------------------------------------------------------

function findToken(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.subscriptionToken === 'string') return obj.subscriptionToken;
  for (const v of Object.values(obj)) { const t = findToken(v); if (t) return t; }
  return null;
}
export function parseCookie(value) {
  let s = value;
  for (let i = 0; i < 3; i++) {
    try { return findToken(JSON.parse(s)); } catch {}
    try { s = decodeURIComponent(s); } catch { break; }
  }
  return null;
}
export function jwtExpiry(t) {
  try {
    const p = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());
    return p.exp ? p.exp * 1000 : null;
  } catch { return null; }
}
const hoursLeft = (exp) => (exp ? (exp - Date.now()) / 3.6e6 : -1);
// Renew RENEW_HOURS before expiry, or at half the token's life if F1 hands out short ones,
// so a short token doesn't mean a sign-in at every check.
const renewAt = () => Math.min(RENEW_HOURS, (state.tokenHours || Infinity) / 2);

async function tokenFromContext(ctx) {
  for (const c of await ctx.cookies()) {
    if (c.name !== 'login-session') continue;
    const t = parseCookie(c.value);
    if (t) return t;
  }
  return null;
}

// ---- browser steps -------------------------------------------------------

// Cookie banners live in iframes on F1's sites; click the accept button wherever it is.
async function acceptConsent(page) {
  const re = /^(accept all|accept|i accept|agree|allow all|godta alle|godta)$/i;
  for (const frame of page.frames()) {
    try {
      const btn = frame.getByRole('button', { name: re }).first();
      if (await btn.isVisible({ timeout: 500 })) {
        await btn.click();
        log('closed cookie banner');
        // accepting can reload the page; let that finish before navigating anywhere else
        await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
        await sleep(1500);
        return;
      }
    } catch {}
  }
}

// Navigate, but survive F1's redirects: account.formula1.com hands off to id.formula1.com while
// loading, which Chromium reports as ERR_ABORTED. In that case carry on from wherever we landed.
async function go(page, url) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) {
    if (!/ERR_ABORTED|interrupted by another navigation|frame was detached/i.test(e.message)) throw e;
    await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
    await sleep(2000);
    log(`navigation to ${new URL(url).host} was redirected; now on ${where(page)}`);
  }
}

// Page address without the query string (that holds one-time sign-in values).
const where = (page) => {
  try { const u = new URL(page.url()); return u.origin === 'null' ? 'a blank page' : u.origin + u.pathname; } catch { return page.url(); }
};

const USERNAME = 'input[type=email], input[name=username], input#username, input[name=Login], input[autocomplete=username], input[autocomplete=email], input[name*=email i], input[id*=email i]';

async function findVisible(page, selector, ms) {
  const loc = page.locator(selector).first();
  return (await loc.waitFor({ state: 'visible', timeout: ms }).then(() => true, () => false)) ? loc : null;
}

// Bot-protection pages and puzzles. If one shows up we stop and say so rather than retry.
async function challengeShown(page) {
  // Look at host and path only: F1's normal sign-in URL carries "code_challenge=" in its query.
  const bare = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return ''; } };
  if (page.frames().some((f) => /captcha|challenge|turnstile|arkoselabs|funcaptcha/i.test(bare(f.url())))) return true;
  const text = (await page.locator('body').innerText().catch(() => '')).slice(0, 4000);
  return /verify you are (a )?human|are you a robot|unusual activity|access denied|pardon our interruption/i.test(text);
}

async function loginError(page) {
  const text = (await page.locator('body').innerText().catch(() => '')).slice(0, 4000);
  const m = text.match(/(incorrect|invalid|wrong)[^\n]{0,80}(password|email|details|credentials)[^\n]*/i);
  return m ? m[0].trim() : null;
}

async function waitForToken(ctx, page, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const t = await tokenFromContext(ctx);
    if (t) return t;
    if (await challengeShown(page)) throw new Error('F1 showed a bot check (captcha) instead of signing in. Sign in by hand or with the browser extension this time; the container tries again at the next check.');
    const err = await loginError(page);
    if (err) throw new Error(`F1 rejected the sign-in: ${err}`);
    await sleep(1000);
  }
  return null;
}

async function signIn(ctx) {
  let page = ctx.pages()[0] || (await ctx.newPage());
  try {
    // 1. A saved browser session may still be signed in; visiting F1 can refresh the cookie
    //    without typing the password at all.
    await go(page, HOME_URL);
    await sleep(3000);
    await acceptConsent(page);
    let t = await tokenFromContext(ctx);
    if (t && hoursLeft(jwtExpiry(t)) > renewAt()) { log('saved session still valid'); return t; }

    // 2. Sign in with email and password, in a fresh tab so nothing from step 1 interferes.
    if (!EMAIL || !PASSWORD) throw new Error('F1_EMAIL and F1_PASSWORD are not set in .env');
    // A saved session that has run out still makes F1 treat the browser as signed in, and the
    // sign-in page then bounces straight back to formula1.com. Start from no cookies instead.
    await ctx.clearCookies();
    log('signing in with email and password (old F1 cookies cleared)');
    page = await ctx.newPage();
    const hops = [];
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) hops.push(where(page)); });
    await go(page, LOGIN_URL);
    await sleep(2000);
    await acceptConsent(page);
    if (await challengeShown(page)) throw new Error('F1 showed a bot check (captcha) on the sign-in page. Sign in by hand or with the browser extension this time.');

    let email = await findVisible(page, USERNAME, 30000);
    if (!email) {
      // Fallback: start from formula1.com and click its Sign in link.
      log(`no sign-in form on ${where(page)}; trying the Sign in link on formula1.com`);
      await go(page, HOME_URL);
      await acceptConsent(page);
      // Follow the header's sign-in link by its address (it can be an icon without text).
      const href = await page.locator('a[href*="account.formula1.com"][href*="login"]').first().getAttribute('href', { timeout: 15000 }).catch(() => null);
      if (href) await go(page, href);
      else await page.getByRole('link', { name: /sign in|log in/i }).or(page.getByRole('button', { name: /sign in|log in/i })).first().click({ timeout: 15000 }).catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 20000 }).catch(() => {});
      await acceptConsent(page);
      email = await findVisible(page, USERNAME, 30000);
    }
    if (!email) {
      await fs.writeFile(`${DATA}/last-error.html`, await page.content().catch(() => '')).catch(() => {});
      throw new Error(`couldn't find the sign-in form (went ${[...new Set(hops)].join(' → ') || where(page)})`);
    }
    log(`sign-in form on ${where(page)}`);
    await email.fill(EMAIL);

    let pw = await findVisible(page, 'input[type=password]', 1500);
    if (!pw) {
      // two-step sign-in: email first, then password
      const next = page.getByRole('button', { name: /^(next|continue|fortsett|neste|sign in|log in|sign on)$/i }).first();
      if (await next.isVisible().catch(() => false)) await next.click(); else await email.press('Enter');
      pw = await findVisible(page, 'input[type=password]', 30000);
      if (!pw) {
        if (await challengeShown(page)) throw new Error('F1 showed a bot check (captcha) after the email step. Sign in by hand or with the browser extension this time.');
        const err = await loginError(page);
        throw new Error(err ? `F1 rejected the sign-in: ${err}` : `no password field appeared after the email step (on ${where(page)})`);
      }
    }
    await pw.fill(PASSWORD);
    await acceptConsent(page);

    // Prefer the submit button in the password field's own form (not an earlier "Continue"),
    // then a visible sign-in button, then Enter.
    const formBtn = pw.locator('xpath=ancestor::form[1]').locator('button[type=submit], input[type=submit], button:not([type])').first();
    const namedBtn = page.getByRole('button', { name: /^(sign in|log in|login|sign on|logg inn|continue|submit)$/i }).last();
    if (await formBtn.isVisible().catch(() => false)) await formBtn.click();
    else if (await namedBtn.isVisible().catch(() => false)) await namedBtn.click();
    else await pw.press('Enter');

    t = await waitForToken(ctx, page, 60000);
    if (!t) {
      // Save the page we got stuck on before moving away from it, and name the step if we can.
      const stuckOn = where(page);
      await page.screenshot({ path: `${DATA}/after-submit.png`, fullPage: true }).catch(() => {});
      await fs.writeFile(`${DATA}/after-submit.html`, await page.content().catch(() => ''), { mode: 0o600 }).catch(() => {});
      // Read the form area only: the footer always has "Terms of use" and similar links.
      const text = (await page.locator('main, form, [role=main]').first().innerText({ timeout: 1000 }).catch(() => '')).slice(0, 6000);
      const heading = (await page.locator('h1, h2').first().innerText({ timeout: 1000 }).catch(() => '')).trim().slice(0, 80);
      log(`no token 60 s after submitting; stuck on ${stuckOn}${heading ? ` ("${heading}")` : ''} (saved after-submit.png/.html)`);
      if (/verification code|verify your (email|identity|account)|one[- ]time (code|pass)|enter (the )?code|check your (email|inbox)|two[- ]factor|2fa|security code/i.test(text)) {
        throw new Error(`F1 asked for a verification code after the password (on ${stuckOn}${heading ? `, "${heading}"` : ''}). Automatic sign-in can't answer that; see after-submit.png.`);
      }
      if (/something went wrong|try again later|unable to (sign|log) ?in/i.test(text)) {
        throw new Error(`F1 refused the sign-in with a generic "something went wrong" (on ${stuckOn}). If signing in by hand in a normal browser works, F1 is blocking the automated browser; see after-submit.png.`);
      }
      if (/accept (the|our) (updated )?(terms|privacy)|updated our (terms|privacy)|agree to (the|our) (updated )?terms/i.test(text)) {
        throw new Error(`F1 showed a terms or consent page after the password (on ${stuckOn}${heading ? `, "${heading}"` : ''}); see after-submit.png.`);
      }
      // Some flows only set the cookie once you land back on formula1.com.
      await go(page, HOME_URL);
      t = await waitForToken(ctx, page, 20000);
    }
    if (!t) {
      const names = [...new Set((await ctx.cookies()).filter((c) => /formula1/.test(c.domain)).map((c) => c.name))];
      throw new Error(`signed in, but no F1 TV token appeared (ended on ${where(page)}; F1 cookies: ${names.join(', ') || 'none'}). Is F1 TV active on this account?`);
    }
    return t;
  } catch (e) {
    await page.screenshot({ path: `${DATA}/last-error.png`, fullPage: true }).catch(() => {});
    throw e;
  }
}

async function sendToDashboard(token) {
  const res = await fetch(`${DASHBOARD_URL}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(SECRET ? { 'X-F1Live-Secret': SECRET } : {}) },
    body: JSON.stringify({ token, source: 'auto' }),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(`dashboard answered ${res.status}${j.error ? `: ${j.error}` : ''}`);
  }
}

// ---- manual mode: a real browser you sign in to through noVNC ---------------

// The browser is started as a plain Chromium (not launched by Playwright), so it behaves like a
// normal desktop browser; Playwright only connects to it to read cookies and reload pages.
let browserProc = null;
let cdp = null;

async function startDisplay() {
  // A container restart keeps /tmp, and Xvfb won't start over its own old lock file.
  const n = DISPLAY.replace(/^:/, '');
  await fs.rm(`/tmp/.X${n}-lock`, { force: true }).catch(() => {});
  await fs.rm(`/tmp/.X11-unix/X${n}`, { force: true }).catch(() => {});
  const x = spawn('Xvfb', [DISPLAY, '-screen', '0', `${SCREEN}x24`, '-nolisten', 'tcp'], { stdio: 'ignore' });
  x.on('error', (e) => log(`couldn't start the virtual screen (Xvfb): ${e.message}`));
  x.on('exit', (code) => log(`virtual screen stopped (${code})`));
  await sleep(800);
}

async function openBrowser(url) {
  if (cdp) return cdp;
  // A browser that was killed leaves lock files behind; Chromium then refuses the profile.
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) await fs.rm(`${PROFILE_DIR}/${f}`, { force: true });
  await fs.mkdir(PROFILE_DIR, { recursive: true });
  const [w, h] = SCREEN.split('x');
  browserProc = spawn(BROWSER_PATH || chromium.executablePath(), [
    `--user-data-dir=${PROFILE_DIR}`,
    `--remote-debugging-port=${CDP_PORT}`, '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage',
    '--no-sandbox', '--test-type', // no Chromium sandbox inside the container (as with Playwright)
    '--window-position=0,0', `--window-size=${w},${h}`, '--lang=en-GB',
    url,
  ], { stdio: 'ignore', env: { ...process.env, DISPLAY } });
  browserProc.on('exit', () => { browserProc = null; cdp = null; });
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (r.ok) { cdp = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`); return cdp; }
    } catch {}
    await sleep(500);
  }
  await closeBrowser();
  throw new Error('the browser did not start');
}

async function closeBrowser() {
  const proc = browserProc;
  const b = cdp;
  cdp = null;
  if (!proc) { try { await b?.close(); } catch {} return; }
  const gone = new Promise((r) => (proc.exitCode !== null ? r() : proc.once('exit', r)));
  // Quit the way a user would, so Chromium saves its cookies (the F1 session) to the profile.
  // A signal makes it exit without saving them.
  try { const s = await b.newBrowserCDPSession(); await s.send('Browser.close'); } catch {}
  if (await Promise.race([gone.then(() => true), sleep(10000)])) { browserProc = null; return; }
  proc.kill('SIGTERM');
  await Promise.race([gone, sleep(5000)]);
  if (proc.exitCode === null) proc.kill('SIGKILL');
  browserProc = null;
}

const ctxOf = (b) => b.contexts()[0];

// Reload formula1.com in the saved session and return whatever token the cookie holds now.
async function tokenFromSession() {
  const b = await openBrowser('about:blank');
  try {
    const ctx = ctxOf(b);
    const page = ctx.pages()[0] || (await ctx.newPage());
    await go(page, HOME_URL);
    await sleep(8000); // F1 refreshes the cookie from scripts after the page has loaded
    return await tokenFromContext(ctx);
  } finally {
    await closeBrowser();
  }
}

// One sign-in window at a time: noVNC + the browser, closed again when a token arrives or
// after SIGNIN_MINUTES.
let signin = null; // { until, password, procs }

async function startSignIn() {
  if (signin) return signin;
  if (running) throw Object.assign(new Error('a check is running, try again in a minute'), { code: 409 });
  running = true;
  const procs = [];
  try {
    // A fresh VNC password for every sign-in window.
    const password = crypto.randomBytes(9).toString('base64url').slice(0, 8);
    const passFile = `${DATA}/.vncpass`;
    const sp = spawnSync('x11vnc', ['-storepasswd', password, passFile], { stdio: 'ignore' });
    if (sp.error || sp.status !== 0) throw new Error(`couldn't set up the remote screen (x11vnc): ${sp.error?.message || `exit ${sp.status}`}`);
    const vnc = spawn('x11vnc', ['-display', DISPLAY, '-rfbport', '5900', '-localhost', '-rfbauth', passFile, '-forever', '-shared', '-noxdamage', '-quiet'], { stdio: 'ignore' });
    const web = spawn('websockify', ['--web', NOVNC_DIR, String(VNC_PORT), 'localhost:5900'], { stdio: 'ignore' });
    for (const p of [vnc, web]) { p.on('error', (e) => log(`sign-in window: ${e.message}`)); procs.push(p); }
    await openBrowser(LOGIN_URL);
    signin = { until: Date.now() + SIGNIN_MINUTES * 60e3, password, procs };
    log(`sign-in window open for ${SIGNIN_MINUTES} min on port ${VNC_PORT}`);
    watchSignIn(signin);
    return signin;
  } catch (e) {
    for (const p of procs) p.kill();
    await closeBrowser();
    running = false;
    throw e;
  }
}

async function watchSignIn(s) {
  let result = 'sign-in window closed without a token';
  try {
    while (signin === s && Date.now() < s.until && cdp) {
      await sleep(2000);
      const t = await tokenFromContext(ctxOf(cdp)).catch(() => null);
      // Only a token with plenty of life left counts; the old one may still be in the cookie.
      if (t && hoursLeft(jwtExpiry(t)) > renewAt()) {
        await sleep(3000); // let F1 finish its redirects before the browser closes
        await useToken(t);
        state.needsSignIn = false;
        result = state.lastResult;
        break;
      }
    }
    if (!cdp && signin === s) result = 'the sign-in browser closed';
  } catch (e) {
    result = `failed: ${e.message}`;
  } finally {
    await stopSignIn();
    state.lastAttempt = Date.now();
    state.lastResult = result;
    log(`sign-in: ${result}`);
    await saveState().catch(() => {});
  }
}

async function stopSignIn() {
  const s = signin;
  signin = null;
  for (const p of s?.procs || []) p.kill();
  await fs.rm(`${DATA}/.vncpass`, { force: true });
  await closeBrowser();
  running = false;
}

// Send a token if it's new, and remember it.
async function useToken(token) {
  const exp = jwtExpiry(token);
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  if (hash !== state.sentHash) {
    await sendToDashboard(token);
    state.sentHash = hash;
    log('new token sent to dashboard');
  }
  state.tokenExpires = exp;
  state.tokenHours = exp ? hoursLeft(exp) : null;
  state.lastResult = `ok, token valid until ${exp ? new Date(exp).toISOString() : 'unknown'}`;
}

// ---- the check -----------------------------------------------------------

async function check(reason) {
  if (running) return;
  running = true;
  state.lastAttempt = Date.now();
  let ctx;
  try {
    if (state.tokenExpires && hoursLeft(state.tokenExpires) > renewAt() && state.sentHash && !state.needsSignIn) {
      state.lastResult = 'token still valid, nothing to do';
      log(`${reason}: ${state.lastResult} (${hoursLeft(state.tokenExpires).toFixed(0)} h left)`);
      return;
    }
    if (MODE === 'manual') {
      const t = await tokenFromSession();
      const left = t ? hoursLeft(jwtExpiry(t)) : -1;
      // Never swap the dashboard's token for one that runs out sooner.
      if (t && left > 0 && !(state.tokenExpires && jwtExpiry(t) < state.tokenExpires)) await useToken(t);
      if (left > renewAt()) {
        state.needsSignIn = false;
      } else {
        state.needsSignIn = true;
        state.lastResult = left > 0
          ? `sign in needed: F1 didn't hand out a newer token, and this one runs out ${new Date(jwtExpiry(t)).toISOString()}`
          : 'sign in needed: no valid F1 TV token in the saved session';
      }
      log(`${reason}: ${state.lastResult}`);
      return;
    }
    ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: true,
      locale: 'en-GB',
      viewport: { width: 1280, height: 900 },
    });
    await useToken(await signIn(ctx));
    state.failures = 0;
    state.paused = false;
    await fs.rm(`${DATA}/last-error.png`, { force: true });
    await fs.rm(`${DATA}/last-error.html`, { force: true });
    await fs.rm(`${DATA}/after-submit.png`, { force: true });
    await fs.rm(`${DATA}/after-submit.html`, { force: true });
    log(`${reason}: ${state.lastResult}`);
  } catch (e) {
    state.lastResult = `failed: ${e.message}`;
    if (MODE === 'password') state.failures += 1; // manual mode never types the password, so never pauses
    if (state.failures >= MAX_FAILURES) {
      state.paused = true;
      state.lastResult += ` (stopped after ${state.failures} failures so F1 doesn't lock the account; fix it, then press run)`;
    }
    log(`${reason}: ${state.lastResult}`);
  } finally {
    await ctx?.close().catch(() => {});
    await saveState().catch(() => {});
    running = false;
  }
}

// ---- the sign-in page (GET /), made for a phone or tablet ----------------------
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>F1 TV sign-in</title>
<style>
  :root { color-scheme: dark; --bg:#0b0d10; --panel:#15181d; --line:#2a3038; --text:#e8eaed; --muted:#8b939e; --red:#e10600; --green:#2ecc71; --amber:#f5a623; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:16px/1.45 system-ui,-apple-system,Segoe UI,sans-serif; padding:max(16px,env(safe-area-inset-top)) 16px 24px; }
  main { max-width:520px; margin:0 auto; }
  h1 { font-size:13px; letter-spacing:1.6px; text-transform:uppercase; color:var(--muted); margin:8px 0 16px; }
  .card { background:var(--panel); border:1px solid var(--line); border-radius:14px; padding:18px; margin-bottom:14px; }
  .state { display:flex; align-items:center; gap:10px; font-size:20px; font-weight:700; }
  .dot { width:12px; height:12px; border-radius:50%; background:var(--muted); flex:none; }
  .ok .dot { background:var(--green); } .warn .dot { background:var(--amber); } .bad .dot { background:var(--red); }
  .sub { color:var(--muted); font-size:14px; margin-top:6px; word-break:break-word; }
  button, a.btn { display:block; width:100%; border:0; border-radius:12px; padding:15px; font:inherit; font-weight:700; text-align:center; text-decoration:none; cursor:pointer; margin-top:10px; }
  .primary { background:var(--red); color:#fff; } .plain { background:#232830; color:var(--text); }
  button:disabled { opacity:.5; }
  ol { margin:8px 0 0; padding-left:20px; color:var(--muted); font-size:14px; } li { margin:4px 0; }
  [hidden] { display:none !important; }
</style></head><body><main>
<h1>F1 TV sign-in</h1>
<div class="card"><div class="state" id="state"><span class="dot"></span><span id="stateText">Checking…</span></div><div class="sub" id="detail"></div></div>
<div class="card" id="startBox">
  <button class="primary" id="start">Sign in to F1</button>
  <ol><li>Opens the server's browser in a new tab.</li><li>Sign in to your F1 account there (tap the keyboard button on the left edge to type).</li><li>It closes by itself when the token is saved.</li></ol>
</div>
<div class="card" id="openBox" hidden>
  <div class="sub" id="until"></div>
  <a class="btn primary" id="open" target="_blank" rel="noopener">Open the sign-in window</a>
  <button class="plain" id="stop">Cancel</button>
</div>
</main><script>
const $ = (id) => document.getElementById(id);
const fmt = (iso) => iso ? new Date(iso).toLocaleString([], { weekday:'short', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' }) : '';
let secret = localStorage.getItem('f1live-secret') || '';
async function post(path) {
  for (let i = 0; i < 2; i++) {
    const r = await fetch(path, { method:'POST', headers: secret ? { 'X-F1Live-Secret': secret } : {} });
    if (r.status !== 401) return r;
    const s = prompt('F1LIVE_SECRET (the same one as the dashboard)'); if (!s) return r;
    secret = s.trim(); localStorage.setItem('f1live-secret', secret);
  }
}
let wasOpen = false;
async function refresh() {
  let s; try { s = await (await fetch('/status', { cache:'no-store' })).json(); } catch { return; }
  const open = Boolean(s.signInOpenUntil);
  const st = $('state');
  st.className = 'state ' + (open ? 'warn' : s.ok ? 'ok' : s.hoursLeft > 0 ? 'warn' : 'bad');
  $('stateText').textContent = open ? 'Waiting for you to sign in' : s.ok ? 'Token is fine' : s.hoursLeft > 0 ? 'Sign in soon' : 'Sign in needed';
  $('detail').textContent = (s.tokenExpires ? (s.hoursLeft > 0 ? 'Token valid until ' : 'Token ran out ') + fmt(s.tokenExpires) + '. ' : '') + (s.lastResult ? s.lastResult[0].toUpperCase() + s.lastResult.slice(1) : '');
  $('startBox').hidden = open; $('openBox').hidden = !open;
  if (open) $('until').textContent = 'The window closes at ' + fmt(s.signInOpenUntil) + ' if you don’t sign in.';
  if (wasOpen && !open && s.ok) $('stateText').textContent = 'Signed in, token saved';
  wasOpen = open;
}
function vncUrl(j) {
  return location.protocol + '//' + location.hostname + ':' + j.port + '/vnc.html?autoconnect=1&resize=scale&reconnect=1&show_dot=1&password=' + encodeURIComponent(j.password);
}
$('start').onclick = async () => {
  const win = window.open('about:blank', '_blank'); // opened while handling the tap, so it isn't blocked
  $('start').disabled = true; $('stateText').textContent = 'Starting the browser…';
  try {
    const r = await post('/signin'); const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.status);
    $('open').href = vncUrl(j);
    if (win) win.location = vncUrl(j);
  } catch (e) { if (win) win.close(); alert('Could not open the sign-in window: ' + e.message); }
  $('start').disabled = false; refresh();
};
$('stop').onclick = async () => { await post('/signin/stop'); setTimeout(refresh, 2500); };
refresh(); setInterval(refresh, 3000);
</script></body></html>`;

// ---- small status server (for Uptime Kuma and a manual "run now") --------

function statusView() {
  const valid = state.tokenExpires && state.tokenExpires > Date.now();
  return {
    ok: Boolean(valid) && !state.paused && !state.needsSignIn,
    mode: MODE,
    needsSignIn: MODE === 'manual' ? Boolean(state.needsSignIn) : undefined,
    signInOpenUntil: signin ? new Date(signin.until).toISOString() : null,
    tokenExpires: state.tokenExpires ? new Date(state.tokenExpires).toISOString() : null,
    hoursLeft: state.tokenExpires ? Math.round(hoursLeft(state.tokenExpires)) : null,
    lastAttempt: state.lastAttempt ? new Date(state.lastAttempt).toISOString() : null,
    lastResult: state.lastResult,
    failures: state.failures,
    paused: state.paused,
    running,
  };
}

function secretOk(given) {
  const h = (v) => crypto.createHash('sha256').update(String(v || '')).digest();
  return crypto.timingSafeEqual(h(given), h(SECRET));
}

http.createServer(async (req, res) => {
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.url === '/status') { const s = statusView(); return send(s.ok ? 200 : 503, s); }
  if (req.url === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(PAGE);
  }
  if (req.url === '/signin' && req.method === 'POST') {
    if (MODE !== 'manual') return send(400, { error: 'SIGNIN_MODE is password' });
    if (SECRET && !secretOk(req.headers['x-f1live-secret'])) return send(401, { error: 'wrong or missing secret' });
    try {
      const s = await startSignIn();
      return send(200, { port: VNC_PORT, password: s.password, until: new Date(s.until).toISOString() });
    } catch (e) {
      log(`sign-in window: ${e.message}`);
      return send(e.code || 500, { error: e.message });
    }
  }
  if (req.url === '/signin/stop' && req.method === 'POST') {
    if (SECRET && !secretOk(req.headers['x-f1live-secret'])) return send(401, { error: 'wrong or missing secret' });
    if (signin) signin.until = 0; // the watcher closes it within a couple of seconds
    return send(202, { stopping: Boolean(signin) });
  }
  if (req.url === '/run' && req.method === 'POST') {
    if (SECRET && !secretOk(req.headers['x-f1live-secret'])) return send(401, { error: 'wrong or missing secret' });
    if (running) return send(409, { error: 'already running' });
    if (Date.now() - lastManualRun < 5 * 60 * 1000) return send(429, { error: 'wait a few minutes between manual runs' });
    lastManualRun = Date.now();
    state.paused = false;
    state.failures = 0;
    state.sentHash = null; // force a fresh look and a re-send
    state.tokenExpires = null;
    check('manual run');
    return send(202, { started: true });
  }
  send(404, { error: 'try GET /, GET /status, POST /signin or POST /run' });
}).listen(PORT, () => log(`f1tv-login status on :${PORT}`));

await fs.mkdir(DATA, { recursive: true });
await loadState();
log(`mode: ${MODE}`);
if (MODE === 'manual') {
  state.paused = false; // pauses only guard the password; manual mode doesn't type it
  state.failures = 0;
  await startDisplay();
}
if (state.paused) log(`paused after repeated failures: ${state.lastResult}. POST /run to try again.`);
else check('startup');
setInterval(() => { if (!state.paused) check('scheduled'); }, CHECK_HOURS * 3.6e6);
