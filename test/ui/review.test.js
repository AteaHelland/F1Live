// What the review of the beta found that only shows in a browser, and what came with it. Not part of
// `npm test`:
//
//   node --test test/ui/review.test.js        (PLAYWRIGHT and CHROME as for smoke.js)
//
// Skipped where there is no Playwright or Chrome.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from '../helpers/run.js';
import { startHub } from '../helpers/hub.js';
import { sessionState } from '../helpers/fixtures.js';
import { writeSession } from '../helpers/telemetry.js';

const require = createRequire(import.meta.url);
let pw = null;
for (const p of [process.env.PLAYWRIGHT, 'playwright', '/opt/npm-tools/node_modules/playwright']) { try { if (p) pw ||= require(p); } catch {} }
const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
const skip = pw && chrome ? false : 'no Playwright or Chrome here';
const browser = skip ? null : await pw.chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const closing = [];
after(async () => { await browser?.close(); for (const f of closing.reverse()) await f(); });

const HOUR = 3600000, DAY = 24 * HOUR;
const cars = () => [{ num: '1', laps: [82, 80, 81.234, 85] }, { num: '4', laps: [83, 81, 80.5, 82] }, { num: '16', laps: [84, 82, 83, 81.5] }];
async function open(s, hash, { init, store = {}, slow } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
  closing.push(() => context.close().catch(() => {}));
  await context.route((u) => u.hostname !== '127.0.0.1', (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await context.addInitScript((o) => { for (const [k, v] of Object.entries(o)) localStorage.setItem(k, JSON.stringify(v)); }, store);
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  if (slow) await page.route(`**${slow}`, async (r) => { await new Promise((x) => setTimeout(x, 1500)); await r.continue().catch(() => {}); });
  await page.goto(`http://127.0.0.1:${s.port}/${hash}`);
  return page;
}
const server = async (o) => { const s = await startServer(o); closing.push(s.close); return s; };

// Everything the page ever showed, however briefly.
const remember = () => {
  window.shown = '';
  new MutationObserver(() => { const t = document.body?.innerText || ''; if (!window.shown.includes(t)) window.shown += `\n${t}`; }).observe(document, { subtree: true, childList: true, characterData: true });
};

test('Compare keeps an unwatched session covered while the list of sessions is still coming',
  { skip }, async () => {
    const s = await server();
    const id = await writeSession(s.dataDir, { start: Date.now() - 2 * DAY, name: 'Race', cars: cars() });
    const page = await open(s, `#/compare?s=${encodeURIComponent(id)}&d=1:best,4:best`, { init: remember, slow: '/api/sessions' });
    await page.waitForTimeout(3000);
    assert.match(await page.locator('#cvDrivers').innerText(), /Not watched yet/);
    assert.doesNotMatch(await page.evaluate(() => window.shown), /1:20\.\d{3}/);
  });

test('notifications "while the page is in the background" come while it is',
  { skip }, async () => {
    const hub = await startHub(sessionState({ start: Date.now() - HOUR / 4, status: 'Started' }));
    closing.push(hub.close);
    const s = await server({ env: { LIVE_ALWAYS: '1', LIVETIMING_URL: hub.url } });
    await hub.snapshot(1);
    const page = await open(s, '', { store: { alertsNotify: true }, init: () => {
      window.told = [];
      window.Notification = class { constructor(title) { window.told.push(title); } static permission = 'granted'; };
      // What a browser does to a page nobody sees: it says so, and stops drawing it.
      window.hide = () => {
        Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
        window.requestAnimationFrame = () => 0;
        document.dispatchEvent(new Event('visibilitychange'));
      };
    } });
    await page.waitForTimeout(1200);
    await page.evaluate(() => window.hide());
    await page.waitForTimeout(1000);
    hub.feed('TrackStatus', { Status: '5', Message: 'RedFlag' });
    await page.waitForTimeout(3000);
    assert.deepEqual(await page.evaluate(() => window.told), ['Red flag']);
  });

test('a session in History shows what the feed says as text',
  { skip }, async () => {
    const s = await server();
    const id = await writeSession(s.dataDir, { start: Date.now() - 20 * DAY, name: 'Race', cars: cars() });
    const file = path.join(s.dataDir, 'sessions', ...id.split('/'), 'state.json');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('"Compound":"MEDIUM"', '"Compound":"<b class=\'injected\'>M</b>"'));
    const page = await open(s, `#/history?id=${encodeURIComponent(id)}`);
    await page.waitForSelector('.hv-facts');
    assert.equal(await page.locator('.injected').count(), 0);
  });

test('Strategy doesn\'t show another moment\'s answer after a jump in a replay',
  { skip }, async () => {
    const s = await server();
    const id = await writeSession(s.dataDir, { start: Date.now() - 20 * DAY, name: 'Race', cars: cars().map((c) => ({ ...c, laps: [...c.laps, ...c.laps, ...c.laps] })) });
    const page = await open(s, `#/strategy?s=${encodeURIComponent(id)}`);
    const jump = (f) => page.evaluate((x) => { const e = document.querySelector('#rpSeek'); e.value = String(Math.round(Number(e.min) + x * (e.max - e.min))); for (const n of ['input', 'change']) e.dispatchEvent(new Event(n, { bubbles: true })); }, f);
    const strip = () => page.locator('#page-strategy .sv-strip').innerText();
    await page.waitForFunction(() => /[1-9]/.test(document.querySelector('#rpEnd')?.textContent || ''));
    await jump(0.9);
    await page.waitForFunction(() => /laps/.test(document.querySelector('#page-strategy .sv-strip')?.innerText || ''), null, { timeout: 8000 });
    const late = /(\d+) laps/.exec(await strip())?.[1];
    await jump(0.6);
    await page.waitForTimeout(2500);
    assert.ok(late);
    assert.notEqual(/(\d+) laps/.exec(await strip())?.[1], late);
  });

test('without the list of sessions nothing unwatched is even fetched, and "Show anyway" still works', { skip }, async () => {
  const s = await server();
  const id = await writeSession(s.dataDir, { start: Date.now() - 2 * DAY, name: 'Race', cars: cars() });
  const page = await open(s, '');
  const fetched = [];
  await page.route('**/api/sessions', (r) => r.fulfill({ status: 500, json: { error: 'no' } }));
  page.on('request', (r) => { if (/api\/(compare|history\/(session|trends|season|laps)|session\?)/.test(r.url())) fetched.push(r.url()); });
  for (const [hash, where] of [[`#/compare?s=${encodeURIComponent(id)}&d=1:best,4:2`, '#cvDrivers'], [`#/history?id=${encodeURIComponent(id)}`, '#hvBody'], ['#/history?t=trends', '#hvBody'], ['#/history?t=season', '#hvBody']]) {
    await page.goto('about:blank');
    await page.goto(`http://127.0.0.1:${s.port}/${hash}`);
    await page.waitForFunction((x) => /list of sessions couldn't be loaded/.test(document.querySelector(x)?.innerText || ''), where);
    assert.deepEqual(fetched, [], hash);
  }
  await page.goto('about:blank');
  await page.goto(`http://127.0.0.1:${s.port}/#/compare?s=${encodeURIComponent(id)}&d=1:best,4:2`);
  await page.click('#cvDrivers [data-reveal]');
  await page.waitForSelector('.tbl.cmp tbody tr:nth-child(2)');
  assert.match(await page.locator('.tbl.cmp').innerText(), /1:20\.000/);
});

test('practice shows before the list is here, a session that isn\'t saved is said not to be', { skip }, async () => {
  const s = await server();
  const id = await writeSession(s.dataDir, { start: Date.now() - 2 * DAY, name: 'Practice 1', cars: cars() });
  assert.match(id, /P1$/);
  const page = await open(s, `#/compare?s=${encodeURIComponent(id)}&d=1:best,4:best`, { slow: '/api/sessions' });
  await page.waitForSelector('.tbl.cmp tbody tr:nth-child(2)', { timeout: 1400 });
  const other = await open(s, '#/history?id=2026%2FR05%20-%20Nowhere%2FR');
  await other.waitForFunction(() => /isn't saved here/.test(document.querySelector('#hvBody')?.innerText || ''));
});

test('a hidden page tells once, after the broadcast delay, and what it missed while cut off', { skip }, async () => {
  const hub = await startHub(sessionState({ start: Date.now() - HOUR / 4, status: 'Started' }));
  closing.push(hub.close);
  const s = await server({ env: { LIVE_ALWAYS: '1', LIVETIMING_URL: hub.url } });
  await hub.snapshot(1);
  const page = await open(s, '', { store: { alertsNotify: true, delay: 3 }, init: () => {
    window.told = [];
    window.Notification = class { constructor(title) { window.told.push([title, Date.now()]); } static permission = 'granted'; };
    const Real = window.EventSource;
    window.EventSource = class extends Real { constructor(...a) { super(...a); (window.streams ||= []).push(this); } };
    window.see = (v) => {
      window.raf ||= window.requestAnimationFrame;
      Object.defineProperty(document, 'visibilityState', { get: () => v, configurable: true });
      window.requestAnimationFrame = v === 'hidden' ? (() => 0) : window.raf;
      document.dispatchEvent(new Event('visibilitychange'));
    };
  } });
  await page.waitForTimeout(1200);
  await page.evaluate(() => window.see('hidden'));
  await page.waitForTimeout(300);
  const t = Date.now();
  hub.feed('TrackStatus', { Status: '4', Message: 'SCDeployed' });
  await page.waitForTimeout(6000);
  let told = await page.evaluate(() => window.told);
  assert.deepEqual(told.map((x) => x[0]), ['Safety car']);
  assert.ok(told[0][1] - t >= 2800, `${told[0][1] - t} ms after`);
  // Cut off while it happens: the browser comes back, and the server's history has it.
  await page.route('**/api/stream', (r) => r.abort());
  await page.evaluate(() => { const e = window.streams.at(-1); e.close(); });
  hub.feed('TrackStatus', { Status: '5', Message: 'RedFlag' });
  await page.waitForTimeout(3500);
  await page.unroute('**/api/stream');
  await page.evaluate(() => window.streams.at(-1).onerror());
  await page.waitForTimeout(9000);
  told = await page.evaluate(() => window.told);
  assert.deepEqual(told.map((x) => x[0]), ['Safety car', 'Red flag']);
});
