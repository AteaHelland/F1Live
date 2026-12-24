// The reader's place on a page that keeps redrawing. Not part of `npm test`:
//
//   node --test test/ui/place.test.js        (PLAYWRIGHT and CHROME as for smoke.js)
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

async function blank(size = { width: 390, height: 844 }) {
  const context = await browser.newContext({ viewport: size, serviceWorkers: 'block' });
  await context.route((u) => u.hostname !== '127.0.0.1', (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  const page = await context.newPage();
  // The page's own files and styles, without the page itself running.
  await page.route('**/app.js*', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: '' }));
  await page.goto(`http://127.0.0.1:${server.port}/`);
  await page.evaluate(() => { document.body.innerHTML = '<section id="page-strategy" class="page"></section>'; });
  return page;
}

test('panels above and below that change size leave the one being read where it is', { skip }, async () => {
  const page = await blank();
  const r = await page.evaluate(async () => {
    const { keepPlace } = await import('./place.js');
    const root = document.querySelector('.page');
    root.innerHTML = `<div>${[600, 500, 700, 500].map((h) => `<section style="height:${h}px"></section>`).join('')}</div>`;
    const s = [...root.querySelectorAll('section')], top = (el) => Math.round(el.getBoundingClientRect().top), out = {};
    const draw = (i, h) => keepPlace(root, () => { s[i].style.height = `${h}px`; });
    scrollTo(0, s[2].offsetTop - 200);
    const a = top(s[2]);
    draw(0, 300); out.shorterAbove = top(s[2]) - a;
    draw(1, 900); out.tallerAbove = top(s[2]) - a;
    // At the very end, and the last panel gets shorter.
    scrollTo(0, 1e6);
    const b = top(s[3]), y = scrollY;
    draw(3, 200); out.endShorter = top(s[3]) - b;
    await new Promise(requestAnimationFrame); out.endScroll = scrollY - y;
    scrollTo(0, 0); draw(3, 200); out.roomLeft = root.style.minHeight;
    return out;
  });
  assert.deepEqual(r, { shorterAbove: 0, tallerAbove: 0, endShorter: 0, endScroll: 0, roomLeft: '' });
  await page.context().close();
});

test('Strategy stays on screen, and in place, while F1 hasn\'t said which tyres went on', { skip }, async () => {
  const { state, history } = makeRace({ model: { SOFT: [-0.6, 0.12], MEDIUM: [0, 0.07], HARD: [0.5, 0.04] }, noise: noiseOf(0.2),
    cars: Array.from({ length: 10 }, (_, i) => ({ num: String(i + 1), base: 80 + i * 0.1, stints: i % 2 ? [{ c: 'MEDIUM', laps: 15 }, { c: 'HARD' }] : [{ c: 'SOFT', laps: 12 }, { c: 'MEDIUM' }] })) });
  const page = await blank();
  const r = await page.evaluate(async ({ state, history }) => {
    const { createStrategy } = await import('./strategy-view.js');
    const { keepPlace } = await import('./place.js');
    const root = document.querySelector('.page'), lines = state.TimingData.Lines;
    const order = () => Object.entries(lines).sort((a, b) => a[1].Position - b[1].Position);
    const ctx = {
      state, epoch: 0, viewing: null, replay: null, delay: 0, fav: '', chartReg: {}, esc: String, touch() {},
      store: { get: (k, d) => d, set() {} }, numOfTla: () => null, favNum: () => null, runningOrder: order, sessionKey: () => 'x', pitLossManual: () => 0,
      sessionOver: () => false, shownHist: () => history, isRace: () => true, tyreChip: (c) => c, fmtDelay: String, tlaOf: (n) => `D${n}`, colorOf: () => '#f00',
      drivers: () => state.DriverList, lapTick: String, fmtLap: String, spoilerHold: () => false, hasSession: () => true,
    };
    const view = createStrategy(ctx, root), draw = () => keepPlace(root, view.render);
    draw();
    const leader = order()[0][0], from = root.querySelector('.sv-from'), top = () => Math.round(from.getBoundingClientRect().top);
    from.closest('section').scrollIntoView(); scrollBy(0, -200);
    const a = top(), wait = () => new Promise((x) => setTimeout(x, 4200)), out = {};
    const stints = state.TimingAppData.Lines[leader].Stints;
    stints.push({ Compound: 'UNKNOWN', New: 'false', TotalLaps: 0, StartLaps: 0 });
    await wait(); draw();
    out.waiting = { moved: Math.abs(top() - a) > 1, plans: root.querySelectorAll('.pl.best').length, says: /hasn't said yet/.test(root.querySelector('.sv-who').textContent) };
    stints[stints.length - 1].Compound = 'HARD';
    await wait(); draw();
    out.known = { moved: Math.abs(top() - a) > 1, says: /hasn't said yet/.test(root.querySelector('.sv-who').textContent) };
    // Another car takes the lead: the page stays with the driver it showed.
    const second = order()[1][0], who = root.querySelector('.sv-pick').value;
    [lines[leader].Position, lines[second].Position] = [lines[second].Position, lines[leader].Position];
    await wait(); draw();
    out.sameDriver = root.querySelector('.sv-pick').value === who;
    return out;
  }, { state, history });
  // A pixel is rounding.
  assert.deepEqual(r, { waiting: { moved: false, plans: 1, says: true }, known: { moved: false, says: false }, sameDriver: true });
  await page.context().close();
});

// ---------- the second review ----------
// Safari doesn't correct the scroll position by itself, so neither does Chrome here.
const awkward = async () => {
  const page = await blank();
  await page.evaluate(async () => {
    window.place = await import('./place.js');
    place.watchPlace();
    document.body.innerHTML = '<style>* { overflow-anchor: none !important }</style><section class="page"></section><dialog style="width:100vw;max-width:100vw;height:90vh"></dialog>';
    window.root = document.querySelector('.page');
    root.innerHTML = `<div>${[600, 500, 1400, 500].map((h) => `<section style="height:${h}px"><div style="overflow-x:auto;width:200px"><p style="width:900px">wide</p></div></section>`).join('')}</div>`;
    window.panels = root.querySelectorAll('section');
  });
  return page;
};

test('a table that scrolls by itself holds a redraw back for five seconds at most', { skip }, async () => {
  const page = await awkward();
  const ms = await page.evaluate(async () => {
    const box = panels[0].firstElementChild, t = Date.now();
    for (;;) {
      box.scrollLeft = (Date.now() - t) % 300;
      await new Promise(requestAnimationFrame);
      await new Promise((r) => setTimeout(r, 0));
      if (Date.now() - t > 100 && !place.scrolling()) return Date.now() - t;
      if (Date.now() - t > 9000) return Infinity;
    }
  });
  assert.ok(ms > 4000 && ms < 7000, `${ms} ms`);
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => place.scrolling()), false);
  await page.context().close();
});

test('room kept at the end of the page is given back: on a bigger window, and at the top', { skip }, async () => {
  const page = await awkward();
  await page.evaluate(() => { scrollTo(0, 1e6); place.keepPlace(root, () => { panels[3].style.height = '100px'; }); });
  assert.notEqual(await page.evaluate(() => root.style.minHeight), '');
  await page.keyboard.press('Home');
  await page.waitForFunction(() => scrollY === 0);
  assert.equal(await page.evaluate(() => { place.keepPlace(root, () => {}); return root.style.minHeight; }), '');
  await page.context().close();
});

test('with a dialog open over it the page behind stays in place too', { skip }, async () => {
  const page = await awkward();
  const moved = await page.evaluate(() => {
    scrollTo(0, 900);
    const at = panels[2].getBoundingClientRect().top, d = document.querySelector('dialog');
    d.showModal();
    place.keepPlace(root, () => { panels[0].style.height = '900px'; });
    d.close();
    return Math.round(panels[2].getBoundingClientRect().top - at);
  });
  assert.equal(moved, 0);
  await page.context().close();
});

test('a finger lifted from something that was redrawn under it is known to be gone', { skip }, async () => {
  const page = await awkward();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 300 }] });
  await page.waitForFunction(() => place.scrolling());
  await page.evaluate(() => { const el = document.elementFromPoint(100, 300).closest('section'); el.replaceWith(el.cloneNode(true)); });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForTimeout(500);
  const held = await page.evaluate(() => place.scrolling());
  await page.context().close();
  assert.equal(held, false);
});
