// A walk through the page in a real browser. Not part of `npm test`: it needs Playwright and Chrome,
// and says so when they aren't there.
//
//   node test/ui/smoke.js [--shots <folder>]
//
// PLAYWRIGHT=<module folder> and CHROME=<program> say where they are, if not in the usual places. It
// plays the demo race and demo qualifying at a phone's and a desktop's width, opens every card, tab and
// dialog, and fails on errors in the console, on the page's own error box and on sideways scrolling.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { sleep, startFake, startServer } from '../helpers/run.js';

const require = createRequire(import.meta.url);
const arg = process.argv.indexOf('--shots'), shots = arg > 0 ? process.argv[arg + 1] : null;
function find() {
  for (const p of [process.env.PLAYWRIGHT, 'playwright', 'playwright-core', '/opt/npm-tools/node_modules/playwright']) { try { if (p) return require(p); } catch {} }
  return null;
}
const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && fs.existsSync(p));
const pw = find();
if (!pw || !chrome) { console.log(`skipped: no ${pw ? 'Chrome' : 'Playwright'} here`); process.exit(0); }

const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 } };
const failures = [];
let checks = 0, where = '';
const fail = (what) => { const f = `${where}: ${what}`; if (!failures.includes(f)) { failures.push(f); console.log(`  not ok  ${f}`); } };
if (shots) fs.mkdirSync(shots, { recursive: true });

// On a phone the Beta switch and arranging are in the view menu.
async function press(page, id) {
  if (await page.isVisible(id)) return page.click(id);
  await page.click('#profileBtn');
  await page.click(id === '#layoutBtn' ? '[data-pm="act:arrange"]' : `[data-pm="view:${await page.evaluate(() => (document.body.dataset.view === 'beta' ? 'standard' : 'beta'))}"]`);
  if (await page.isVisible('#profileMenu')) await page.keyboard.press('Escape');
}
async function look(page, name) {
  where = `${where.split(' › ')[0]} › ${name}`;
  await sleep(250); // a redraw or two
  checks++;
  const r = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    // The widest things that stick out, unless something around them scrolls or cuts them off.
    const out = document.documentElement.scrollWidth <= w ? [] : [...document.body.querySelectorAll('*')].filter((e) => {
      const b = e.getBoundingClientRect();
      if (!b.width || b.right <= w + 1) return false;
      for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible') return false;
      return true;
    }).slice(0, 3).map((e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}${typeof e.className === 'string' && e.className ? `.${e.className.split(' ')[0]}` : ''}`);
    return { box: document.getElementById('errBox')?.textContent, over: document.documentElement.scrollWidth - w, out };
  });
  if (r.box) fail(`error box: ${r.box}`);
  if (r.over > 1) fail(`${r.over} px wider than the screen (${r.out.join(', ')})`);
  if (shots) await page.screenshot({ path: path.join(shots, `${where.replace(/[^\w]+/g, '-')}.png`) });
}

const browser = await pw.chromium.launch({ executablePath: chrome,
  // Chrome itself mustn't call home either: no name but this machine's exists for it.
  args: ['--no-sandbox', '--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const jolpica = await startFake('jolpica');
const servers = [];
try {
  for (const session of ['race', 'quali']) {
    const s = await startServer({ env: { DEMO: '1', DEMO_SESSION: session, DEMO_SPEED: '4', JOLPICA_URL: jolpica.url } });
    servers.push(s);
    for (const [size, viewport] of Object.entries(SIZES)) {
      where = `${session}, ${size}`;
      const context = await browser.newContext({ viewport, hasTouch: size === 'phone', isMobile: size === 'phone', serviceWorkers: 'block' });
      // Fonts come from Google; everything outside this machine is left out.
      await context.route((u) => u.hostname !== '127.0.0.1', (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on('console', (m) => { if (m.type() === 'error') fail(`console: ${m.text()}`); });
      page.on('pageerror', (e) => fail(`error: ${e.message}`));
      page.on('response', (r) => { if (r.status() >= 500) fail(`${r.status()} from ${new URL(r.url()).pathname}`); });
      await page.goto(`http://127.0.0.1:${s.port}/`);
      await page.waitForFunction(() => document.querySelectorAll('#tower tbody tr').length > 10);
      await look(page, 'start');

      for (const view of ['standard', 'beta']) {
        if (view === 'beta') { await press(page, '#viewBtn'); await look(page, 'beta view'); }
        const cards = await page.$$eval('#grid section.card', (l) => l.filter((e) => e.offsetParent).map((e) => e.id));
        if (cards.length < (view === 'beta' ? 8 : 5)) fail(`only ${cards.length} cards in the ${view} view`);
        for (const id of cards) {
          await page.evaluate((x) => document.getElementById(x).scrollIntoView({ block: 'center' }), id);
          const h = await page.evaluate((x) => { const e = document.getElementById(x); return e.getBoundingClientRect().height * (e.innerText.trim() ? 1 : 0); }, id);
          if (h < 20) fail(`${id} is empty`);
          await look(page, `${view} ${id}`);
        }
      }
      await press(page, '#viewBtn'); // back to standard
      const tabs = await page.$$eval('#insTabs button', (l) => l.map((b) => b.textContent.trim()));
      if (tabs.length < 5) fail(`only ${tabs.length} insight tabs`);
      for (let i = 0; i < tabs.length; i++) {
        await page.evaluate((k) => document.querySelectorAll('#insTabs button')[k].click(), i);
        await look(page, `insight ${tabs[i]}`);
        if (!(await page.$eval('#insBody', (e) => e.innerHTML.trim()))) fail('nothing in it');
      }
      for (const [button, dialog] of [['#settingsBtn', '#settings'], ['#sessionsBtn', '#sessions'], ['#liveChip', '#syncDlg']]) {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.click(button);
        if (!(await page.$eval(dialog, (d) => d.open))) fail(`${button} opens nothing`);
        await look(page, dialog.slice(1));
        await page.$eval(dialog, (d) => d.close());
      }
      await press(page, '#layoutBtn');
      await look(page, 'arranging');
      await page.click('#layoutDone');

      // The new views, once they are there.
      for (const route of ['#/compare', '#/strategy', '#/history']) {
        const known = await page.$(`a[href^="${route}"], [data-route="${route}"], [data-view="${route.slice(2)}"]`);
        if (!known) { console.log(`  skipped ${where.split(' › ')[0]} › ${route}: not in this build yet`); continue; }
        await page.goto(`http://127.0.0.1:${s.port}/${route}`);
        await sleep(1500);
        if (!(await page.evaluate(() => document.body.innerText.trim().length > 100))) fail(`${route} is empty`);
        await look(page, route);
        await page.goBack();
        await look(page, `back from ${route}`);
      }
      if (!s.running) fail('the server has stopped');
      await context.close();
    }
    await s.close();
  }
} catch (e) { fail(`stopped: ${e.message.split('\n')[0]}`); } finally {
  await browser.close();
  for (const s of servers) await s.close();
  await jolpica.close();
}
console.log(failures.length ? `${failures.length} problems in ${checks} views` : `ok: ${checks} views, no problems`);
process.exit(failures.length ? 1 : 0);
