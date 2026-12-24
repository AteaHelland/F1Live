// Looking back at a race, "too many requests", the tyre filter and refused profile changes, in a real
// browser. Not part of `npm test`:
//
//   node --test test/ui/round2.test.js        (PLAYWRIGHT and CHROME as for smoke.js)
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { startServer } from '../helpers/run.js';
import { makeRace, noiseOf } from '../helpers/race.js';

const require = createRequire(import.meta.url);
let pw = null;
for (const p of [process.env.PLAYWRIGHT, 'playwright', '/opt/npm-tools/node_modules/playwright']) { try { if (p) pw ||= require(p); } catch {} }
const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
const skip = pw && chrome ? false : 'no Playwright or Chrome here';
const browser = skip ? null : await pw.chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const server = skip ? null : await startServer({});
after(async () => { await browser?.close(); await server?.close(); });

async function open(hash = '', { size = { width: 1200, height: 800 }, prepare } = {}) {
  const context = await browser.newContext({ viewport: size, serviceWorkers: 'block' });
  await context.route((u) => u.hostname !== '127.0.0.1', (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  const page = await context.newPage();
  await prepare?.(page);
  await page.goto(`http://127.0.0.1:${server.port}/${hash}`);
  return page;
}
const json = (r, body, status = 200, headers = {}) => r.fulfill({ status, contentType: 'application/json', headers, body: JSON.stringify(body) });

test('Strategy goes over from live to looking back without moving the page, and waits for a car still on its way', { skip }, async () => {
  const model = { SOFT: [-0.6, 0.12], MEDIUM: [0, 0.07], HARD: [0.5, 0.04] };
  const cars = Array.from({ length: 12 }, (_, i) => ({ num: String(i + 1), base: 80 + i * 0.1, stints: i % 2 ? [{ c: 'MEDIUM', laps: 15 + i }, { c: 'HARD' }] : [{ c: 'SOFT', laps: 12 + i }, { c: 'MEDIUM' }] }));
  const at = (done, status) => makeRace({ model, cars, done, total: 50, status, noise: noiseOf(0.2) });
  const before = at(46, 'Started'), late = at(50, 'Finished'), end = at(50, 'Finalised');
  // The leader is home, car 5 is still on its last lap.
  const isLast = (e) => e.n === '5' && e.k === 'lap' && e.lap === 50;
  late.history = late.history.filter((e) => !isLast(e));
  late.state.TimingData.Lines['5'].NumberOfLaps = 49;
  const page = await open('', { size: { width: 390, height: 844 }, prepare: (p) => p.route('**/app.js*', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: '' })) });
  await page.evaluate(() => { document.body.innerHTML = '<section id="page-strategy" class="page"></section>'; });
  const r = await page.evaluate(async ({ before, late, end }) => {
    const { createStrategy } = await import('./strategy-view.js');
    const { keepPlace } = await import('./place.js');
    const root = document.querySelector('.page'), out = {}, wait = (ms) => new Promise((x) => setTimeout(x, ms));
    let now = before;
    const ctx = {
      get state() { return now.state; }, epoch: 0, viewing: null, replay: null, delay: 0, fav: '', chartReg: {}, esc: String, touch() {},
      store: { get: (k, d) => (k === 'stratDriver' ? 'D5' : d), set() {} }, numOfTla: (t) => t.slice(1), favNum: () => null, sessionKey: () => 'x', pitLossManual: () => 0,
      runningOrder: () => Object.entries(now.state.TimingData.Lines).sort((a, b) => a[1].Position - b[1].Position),
      sessionOver: () => ['Finished', 'Finalised'].includes(now.state.SessionStatus.Status), shownHist: () => now.history, isRace: () => true, tyreChip: (c) => c, fmtDelay: String,
      tlaOf: (n) => `D${n}`, colorOf: () => '#f00', drivers: () => now.state.DriverList, lapTick: String, fmtLap: String, spoilerHold: () => false, hasSession: () => true,
    };
    for (const name of ['sv-from', 'sv-plans']) {
      root.innerHTML = '';
      now = before;
      const view = createStrategy(ctx, root), draw = () => keepPlace(root, view.render), frame = () => root.firstElementChild.className.split(' ').pop();
      draw();
      const el = root.querySelector(`.${name}`).closest('section'), top = () => Math.round(el.getBoundingClientRect().top);
      el.scrollIntoView(); scrollBy(0, -250);
      const a = top();
      now = late; await wait(20); draw();
      const mid = [Math.abs(top() - a) <= 1, frame(), /once this car is at the flag/.test(root.querySelector('.sv-who').textContent)];
      now = end; await wait(4200); draw();
      out[name] = { mid, end: [Math.abs(top() - a) <= 1, frame()], verdict: root.querySelector('.sv-verdict').textContent.length > 40, driven: root.querySelectorAll('.pl.driven').length, says: /hindsight/i.test(root.textContent) };
    }
    return out;
  }, { before, late, end });
  const good = { mid: [true, 'sv', true], end: [true, 'is-back'], verdict: true, driven: 1, says: true };
  assert.deepEqual(r, { 'sv-from': good, 'sv-plans': good });
  await page.context().close();
});

test('too many requests: asked once more, then a plain message, and again only on a tap', { skip }, async () => {
  const at = [];
  let busy = true;
  const page = await open('#/history?t=trends&m=race&y=2026&c=R', { prepare: async (p) => {
    await p.route('**/api/history/search*', (r) => json(r, { total: 1, pending: 0, sessions: [], facets: { seasons: [2026], events: [], drivers: [], teams: [], codes: ['R'], compounds: ['SOFT', 'HARD'] } }));
    await p.route('**/api/history/trends*', (r) => { at.push(Date.now()); return busy ? json(r, { error: 'Too many requests at once. Try again in 2 seconds.' }, 429, { 'Retry-After': '2' }) : json(r, { series: [], source: {}, summary: [], notes: [] }); });
  } });
  await page.getByText('Too many requests at once').waitFor({ timeout: 15000 });
  assert.equal(at.length, 2);
  assert.ok(at[1] - at[0] >= 1900, `waited ${at[1] - at[0]} ms`);
  await page.waitForTimeout(23000); // longer than any other error is left alone for
  assert.equal(at.length, 2);
  busy = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('Nothing to show for 2026').waitFor();
  assert.equal(at.length, 3);
  await page.context().close();
});

test('the tyre filter is in the address, in the question, and off for pit stops with the reason', { skip }, async () => {
  const urls = [];
  const page = await open('#/history?t=trends&m=race&y=2026&c=R&compound=HARD', { prepare: async (p) => {
    await p.route('**/api/history/search*', (r) => json(r, { total: 1, pending: 0, sessions: [], facets: { seasons: [2026], events: [], drivers: [], teams: [], codes: ['R'], compounds: ['SOFT', 'HARD'] } }));
    await p.route('**/api/history/trends*', (r) => { urls.push(new URL(r.request().url()).searchParams); return json(r, { series: [], source: {}, summary: [], notes: [] }); });
  } });
  const pick = page.locator('[data-hv="trTyre"]');
  await page.getByText('on hard tyres').waitFor();
  assert.equal(await pick.inputValue(), 'HARD');
  assert.deepEqual(await pick.locator('option').allInnerTexts(), ['All', 'Soft', 'Hard']);
  assert.equal(urls.at(-1).get('compound'), 'HARD');
  await page.locator('[data-hv-metric="pits"]').click();
  await page.locator('[data-hv="trTyre"][disabled]').waitFor();
  assert.equal(await pick.innerText(), 'Not for pit stops');
  await page.waitForTimeout(300);
  assert.equal(urls.at(-1).get('metric'), 'pits');
  assert.equal(urls.at(-1).get('compound'), null);
  assert.doesNotMatch(await page.evaluate(() => location.hash), /compound/);
  await page.context().close();
});

test('a profile change the server refuses stays, also after a reload, until it is saved', { skip }, async () => {
  let refuse = true;
  const page = await open('', { prepare: (p) => p.route('**/api/profiles/*', (r) => (refuse && r.request().method() === 'PUT' ? json(r, { error: 'x' }, 429, { 'Retry-After': '1' }) : r.continue())) });
  const menu = async () => { if (!await page.locator('#profileMenu').isVisible()) await page.locator('#profileBtn').click(); };
  await menu();
  await page.locator('[data-pm^="use:"]').first().click();
  const what = await page.locator('[data-pm^="opt:header:"][aria-pressed="false"]').first().getAttribute('data-pm'), big = page.locator(`[data-pm="${what}"]`);
  assert.equal(await big.getAttribute('aria-pressed'), 'false');
  await big.click();
  await page.getByText('isn\'t saved yet').waitFor({ timeout: 10000 });
  assert.equal(await big.getAttribute('aria-pressed'), 'true');
  await page.reload();
  await menu();
  await page.waitForTimeout(800); // the server's list has come in
  assert.equal(await big.getAttribute('aria-pressed'), 'true');
  refuse = false;
  await page.locator('[data-pm="act:save"]').click();
  await page.locator('.pm-un').waitFor({ state: 'detached' });
  const saved = await page.evaluate(async () => (await (await fetch('api/profiles')).json()).profiles[0].options.header);
  assert.equal(saved, what.split(':')[2]);
  await page.context().close();
});
