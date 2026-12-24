// TEST ONLY. A real browser for test/ui: Playwright and Chrome are looked for and never installed.
// Without them `skip` says so. The browser reaches nothing but 127.0.0.1.
import { after } from 'node:test';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { startServer } from './run.js';

const require = createRequire(import.meta.url);
let pw = null;
for (const p of [process.env.PLAYWRIGHT, 'playwright', '/opt/npm-tools/node_modules/playwright']) { try { if (p) pw ||= require(p); } catch {} }
const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
export const skip = pw && chrome ? false : 'no Playwright or Chrome here';
const browser = skip ? null : await pw.chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const closing = [];
after(async () => { await browser?.close(); for (const f of closing.reverse()) await f(); });
export const later = (f) => closing.push(f);
export const server = async (o) => { const s = await startServer(o); later(s.close); return s; };

// One device: its own storage, kept over reloads. `errors` collects what the page itself got wrong.
export async function device({ width = 1280, height = 800, store = {}, init, ...o } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block', timezoneId: 'UTC', ...o });
  later(() => context.close().catch(() => {}));
  await context.route((u) => u.hostname !== '127.0.0.1', (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await context.addInitScript((s) => { for (const [k, v] of Object.entries(s)) if (localStorage.getItem(k) === null) localStorage.setItem(k, JSON.stringify(v)); }, store);
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  return page;
}
export const go = (page, s, hash = '') => page.goto(`http://127.0.0.1:${s.port}/${hash}`);
export const text = (page, sel) => page.locator(sel).innerText();
// Wait until the text of `sel` fits.
export const says = (page, sel, re, timeout = 10000) => page.waitForFunction(([q, src]) => new RegExp(src, 'i').test(document.querySelector(q)?.innerText || ''), [sel, re.source], { timeout });
