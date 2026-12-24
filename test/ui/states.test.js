// Every view while its data is slow, missing, refused, cut short or cut off, at five sizes, and over a
// dropped connection. Not part of `npm test`:   node --test test/ui/states.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { device, go, later, says, server, skip, text } from '../helpers/browser.js';
import { startHub } from '../helpers/hub.js';
import { sessionState } from '../helpers/fixtures.js';
import { sleep } from '../helpers/run.js';
import { writeSession } from '../helpers/telemetry.js';

const DAY = 86400000;
const s = skip ? null : await server(), none = skip ? null : await server();
const start = Date.now() - 20 * DAY, laps = (b) => Array.from({ length: 12 }, (_, i) => b + 0.05 * i + (i % 3) * 0.02);
const cars = [['1', 82], ['4', 82.3], ['16', 82.5], ['44', 82.8], ['63', 83], ['81', 83.2]].map(([num, b]) => ({ num, laps: laps(b) }));
const race = skip ? '' : await writeSession(s.dataDir, { start, name: 'Race', cars });
if (!skip) await writeSession(s.dataDir, { start: start - DAY, cars });
const R = encodeURIComponent(race), json = (status, body, headers) => (r) => r.fulfill({ status, headers, json: body });

const VIEWS = {
  'Compare, the laps': [`#/compare?s=${R}&d=1:best,4:best`, '**/api/compare/laps**', '#cvDrivers', /loading the laps/, /couldn't load this session/],
  'Compare, the telemetry': [`#/compare?s=${R}&d=1:best,4:best`, '**/api/compare/telemetry**', '#cvStack', /reading the telemetry/, /no telemetry to show/],
  'History, sessions': ['#/history', '**/api/history/search**', '#hvBody', /loading/, /couldn't load the saved sessions/],
  'History, one session': [`#/history?id=${R}`, '**/api/history/session**', '#hvBody', /loading/, /couldn't load the session/],
  'History, trends': ['#/history?t=trends', '**/api/history/trends**', '#hvBody', /loading/, /couldn't load the trend/],
  'History, season': ['#/history?t=season', '**/api/history/season**', '#hvBody', /adding up/, /couldn't load the \d+ season/],
  'History, circuits': ['#/history?t=circuit', '**/api/history/laps**', '#hvBody', /loading/, /couldn't load/],
  Alerts: ['', '**/api/alerts?**', '#alList', /loading/, /couldn't load the alerts/],
};
const show = async (page, on, hash) => { await go(page, on, hash); if (!hash) await page.click('#alertsBtn'); };
const settled = (page) => page.evaluate(() => /undefined|NaN|\[object/.test(document.body.innerText));

for (const [name, [hash, glob, sel, loading, failed]] of Object.entries(VIEWS)) {
  test(`${name}: says it is loading, says what went wrong, and shows it once it can`, { skip }, async () => {
    const page = await device();
    await page.route(glob, async (r) => { await sleep(2500); await r.continue().catch(() => {}); });
    await show(page, s, hash);
    await says(page, sel, loading, 2300);
    await page.context().close();
    await Promise.all([
      ['404', json(404, { error: 'not here' }), /not here/], ['429', json(429, { error: 'Too many requests.' }, { 'Retry-After': '1' }), /too many/],
      ['502 from a proxy', (r) => r.fulfill({ status: 502, contentType: 'text/html', body: '<h1 class="injected">Bad gateway</h1>' }), /502/],
      ['offline', (r) => r.abort(), /no answer/], ['cut short', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"a":[1,' }), /not json/],
    ].map(async ([what, answer, why]) => {
      const p = await device();
      await p.route(glob, answer);
      await show(p, s, hash);
      await says(p, sel, failed, 15000).catch(async () => assert.fail(`${what}: ${await text(p, sel)}`));
      assert.match(await text(p, sel), new RegExp(why.source, 'i'), what);
      assert.equal(await p.locator('.injected, #errBox').count(), 0, what);
      assert.equal(await settled(p), false, what);
      assert.deepEqual(p.errors, [], what);
      await p.unroute(glob);
      await p.reload();
      if (!hash) await p.click('#alertsBtn');
      await p.waitForFunction(([q, a, b]) => { const t = document.querySelector(q)?.innerText || ''; return t && !new RegExp(a, 'i').test(t) && !new RegExp(b, 'i').test(t); }, [sel, loading.source, name === 'History, season' ? 'zzz' : failed.source]);
      await p.context().close();
    }));
  });
}

for (const [name, body] of [['null', 'null'], ['{}', '{}']]) {
  test(`an answer that makes no sense (${name}) is an error that can be tried again, not "loading" for ever`, { skip }, async () => {
    await Promise.all(Object.entries(VIEWS).filter(([v]) => v !== 'Alerts').map(async ([v, [hash, glob, sel, , failed]]) => {
      const page = await device();
      await page.route(glob, (r) => r.fulfill({ status: 200, contentType: 'application/json', body }));
      await go(page, s, hash);
      await says(page, sel, failed).catch(async () => assert.fail(`${v}: ${await text(page, sel)}`));
      assert.equal(await page.locator('#errBox').count(), 0, v);
      await page.unroute(glob);
      await page.locator(sel).getByRole('button', { name: 'Try again' }).click();
      if (v !== 'History, season') await page.waitForFunction(([q, b]) => !new RegExp(b, 'i').test(document.querySelector(q)?.innerText || ''), [sel, failed.source]); // no Jolpica here
      assert.deepEqual(page.errors, [], v);
      await page.context().close();
    }));
  });
}

test('Strategy says that a saved race is on its way, or that it couldn\'t be loaded, and tries again', { skip }, async () => {
  // Not watched yet, so what was saved of its end can't stand in for the recording.
  const own = await server(), id = await writeSession(own.dataDir, { start: Date.now() - 2 * DAY, name: 'Race', cars });
  const page = await device(), glob = '**/api/replay**';
  await page.route(glob, async (r) => { await sleep(1500); await r.fulfill({ status: 500, json: { error: 'the file is damaged' } }); });
  await go(page, own, `#/strategy?s=${encodeURIComponent(id)}`);
  await says(page, '#page-strategy .sv-none', /loading the recording/);
  await says(page, '#page-strategy .sv-none', /couldn't load the recording: the file is damaged/);
  await page.unroute(glob);
  await page.locator('#page-strategy').getByRole('button', { name: 'Try again' }).click();
  await page.waitForFunction(() => !/recording/.test(document.querySelector('#page-strategy .sv-none').innerText));
  assert.deepEqual(page.errors, []);
});

test('with nothing saved and nothing on, every view says so and says what to do', { skip }, async () => {
  const page = await device();
  for (const [hash, sel, re] of [['#/compare', '#page-compare', /nothing|pick a session|no session/], ['#/strategy', '#page-strategy', /no session on screen/], ['#/history', '#hvBody', /nothing saved yet/],
    ['#/history?t=trends', '#hvBody', /nothing|no saved|needs/], ['#/history?t=circuit', '#hvBody', /nothing|no saved|needs/], ['#/history?id=2026%2FR05%20-%20Nowhere%2FR', '#hvBody', /isn't saved here/]]) {
    await go(page, none, hash);
    await says(page, sel, re).catch(async () => assert.fail(`${hash}: ${await text(page, sel)}`));
    assert.equal(await page.locator('#errBox').count(), 0, hash);
  }
  assert.deepEqual(page.errors, []);
});

// ---------- sizes ----------
// What sticks out to the right and isn't inside something that scrolls or cuts it off by itself.
const tooWide = () => {
  const out = [];
  if (document.documentElement.scrollWidth > innerWidth + 1) out.push(`the page is ${document.documentElement.scrollWidth} px`);
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.right <= innerWidth + 1 || el.closest('svg svg, .sr')) continue;
    let p = el.parentElement, held = false;
    for (; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowX !== 'visible' || getComputedStyle(p).position === 'fixed') { held = true; break; }
    if (!held && getComputedStyle(el).position !== 'fixed') out.push(`${el.tagName}.${String(el.className?.baseVal ?? el.className).slice(0, 40)} to ${Math.round(r.right)}`);
  }
  return out.slice(0, 4);
};
for (const [width, height] of [[360, 740], [390, 844], [820, 1180], [1024, 768], [1440, 900]]) {
  test(`at ${width} px nothing sticks out sideways`, { skip, timeout: 90000 }, async () => {
    const page = await device({ width, height, hasTouch: width < 1000 });
    const check = async (what) => assert.deepEqual(await page.evaluate(tooWide), [], what);
    for (const [hash, ready] of [[`#/compare?s=${R}&d=1:best,4:3,16:best,44:5,63:best,81:2`, '#cvStack svg.lapstack'], ['#/history', '.hv-list'], [`#/history?id=${R}`, '.hv-facts'], ['#/history?t=trends', '#hvBody'], ['#/history?t=season', '#hvBody'], ['#/history?t=circuit', '#hvBody']]) {
      await go(page, s, hash);
      await page.waitForSelector(ready);
      await sleep(500);
      await check(hash.slice(0, 22));
    }
    await go(page, s, `#/strategy?s=${R}`);
    await page.waitForFunction(() => /[1-9]/.test(document.querySelector('#rpEnd')?.textContent || ''));
    await page.evaluate(() => { const e = document.querySelector('#rpSeek'); e.value = String(Math.round(Number(e.min) + 0.8 * (e.max - e.min))); for (const n of ['input', 'change']) e.dispatchEvent(new Event(n, { bubbles: true })); });
    await page.waitForFunction(() => /lap/i.test(document.querySelector('#page-strategy .sv-strip')?.innerText || ''));
    await sleep(700);
    await check('strategy');
    await page.click('#views [data-view="live"]');
    await page.waitForSelector('#towerCard tbody tr');
    await check('live');
    for (const name of ['TV', 'Race Engineer', 'Qualifying', 'Mobile', 'Custom']) {
      if (await page.locator('#profileMenu').isHidden()) await page.click('#profileBtn');
      await check(`the menu before ${name}`);
      await page.locator('.pm-i', { hasText: name }).first().click();
      await page.click('[data-pm="act:arrange"]');
      await sleep(250);
      await check(`arranging ${name}`);
      await page.click('#layoutCancel');
      await sleep(250);
      await check(name);
    }
    await page.click('#alertsBtn');
    await check('alerts');
    await page.click('[data-al-tab="settings"]');
    await check('alert settings');
    assert.deepEqual(page.errors, []);
  });
}

test('TV with a saved session, at 1024 px', { skip }, async () => {
  const page = await device({ width: 1024, height: 768, store: { profile: 'tv' } });
  await go(page, s, `#/strategy?s=${R}`);
  await page.waitForFunction(() => /[1-9]/.test(document.querySelector('#rpEnd')?.textContent || ''));
  await page.click('#views [data-view="live"]');
  await page.waitForSelector('#towerCard tbody tr');
  await sleep(300);
  assert.deepEqual(await page.evaluate(tooWide), []);
});

test('TV with a saved session: tabs, session, way back and buttons next to each other, not over each other', { skip }, async () => {
  const page = await device({ width: 1280, height: 720, store: { profile: 'tv' } });
  await go(page, s, `#/strategy?s=${R}`);
  await page.waitForFunction(() => /[1-9]/.test(document.querySelector('#rpEnd')?.textContent || ''));
  await page.click('#views [data-view="live"]');
  await page.waitForSelector('#towerCard tbody tr');
  for (const width of [1024, 1181, 1260, 1261, 1280, 1440, 1599, 1600, 1920]) {
    await page.setViewportSize({ width, height: 720 });
    await sleep(200);
    const over = await page.evaluate(() => {
      const all = [...document.querySelectorAll('.session > *, #views a, [data-back-live], .top-right > *')].filter((e) => e.offsetWidth).map((e) => [e.textContent.trim().slice(0, 20) || e.id, e.getBoundingClientRect()]);
      return all.flatMap(([a, x], i) => all.slice(i + 1).filter(([, y]) => Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1).map(([b]) => `${a} / ${b}`));
    });
    assert.deepEqual(over, [], `${width} px`);
  }
});

// ---------- alerts: what this device wants ----------
test('alert choices are this device\'s own and are there after a reload; odd saved ones are put right', { skip }, async () => {
  const page = await device(), other = await device();
  const settings = async (p) => { await p.click('#alertsBtn'); await p.click('[data-al-tab="settings"]'); await p.waitForSelector('#alMine .al-cat'); };
  const state = (p) => p.evaluate(() => Object.fromEntries([...document.querySelectorAll('#alMine [data-al]')].map((e) => [e.dataset.al, e.getAttribute('aria-checked') ?? e.getAttribute('aria-pressed')])));
  await go(page, s, `#/strategy?s=${R}`); await go(other, s, `#/strategy?s=${R}`); // a session on screen gives the drivers to choose from
  for (const p of [page, other]) await p.waitForFunction(() => /[1-9]/.test(document.querySelector('#rpEnd')?.textContent || ''));
  await settings(page);
  const first = await state(page);
  assert.equal(first['mine:cat:safetycar'] ?? first['mine:cat:sc'], 'true');
  await page.click('[data-al="mine:cat:position"]');
  await page.click('[data-al="mine:places:1"]');
  await page.click('[data-al="mine:who:selected"]');
  await page.locator('#alMine .al-drv').waitFor();
  const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('alertRules')));
  const want = await state(page);
  await page.reload();
  await settings(page);
  assert.deepEqual(await state(page), want);
  assert.equal(kept.categories.position, !JSON.parse(JSON.stringify(first['mine:cat:position'] === 'true')));
  await settings(other);
  assert.equal((await state(other))['mine:who:selected'], 'false');
  // Switched off altogether, and back: the choices are still the same.
  await page.click('[data-al="mine:on"]');
  await page.locator('#alMine .al-cat').first().waitFor({ state: 'detached' });
  await page.reload();
  await page.click('#alertsBtn'); await page.click('[data-al-tab="settings"]');
  assert.equal(await page.getAttribute('[data-al="mine:on"]', 'aria-checked'), 'false');
  await page.click('[data-al="mine:on"]');
  assert.deepEqual(await state(page), want);
  for (const odd of ['{"categories":5}', 'null', '[]', '"x"', '{"minPlaces":"many","drivers":{"list":{"a":1}}}', '{oops']) {
    const p = await device({ init: `localStorage.setItem('alertRules', ${JSON.stringify(odd)})` });
    await go(p, s);
    await settings(p);
    assert.equal(await p.locator('#alMine .al-cat').count() > 5, true, odd);
    assert.deepEqual(p.errors, [], odd);
    await p.context().close();
  }
});

// ---------- the connection ----------
test('the server goes away and comes back: the page says so, keeps what it has, and is up to date again by itself', { skip, timeout: 60000 }, async () => {
  const hub = await startHub(sessionState({ start: Date.now() - 900000, status: 'Started' }));
  later(hub.close);
  const live = await server({ env: { LIVE_ALWAYS: '1', LIVETIMING_URL: hub.url } });
  await hub.snapshot(1);
  hub.feed('TimingData', { Lines: { 1: { GapToLeader: '' } } });
  // The connection to the page is cut from outside, as a phone does that leaves the wifi.
  const page = await device({ init: () => { const Real = window.EventSource; window.streams = []; window.EventSource = class extends Real { constructor(...a) { super(...a); window.streams.push(this); } }; } });
  await go(page, live);
  await page.waitForSelector('#towerCard tbody tr');
  const rows = await page.locator('#towerCard tbody tr').count();
  await page.route('**/api/stream', (r) => r.abort());
  await page.evaluate(() => { const e = window.streams.at(-1); e.close(); e.onerror?.(new Event('error')); });
  hub.feed('LapCount', { CurrentLap: 17 });
  hub.feed('RaceControlMessages', { Messages: { 90: { Utc: new Date().toISOString().slice(0, 19), Lap: 17, Category: 'Other', Message: 'TOLD WHILE AWAY' } } });
  await sleep(1500);
  assert.equal(await page.locator('#towerCard tbody tr').count(), rows, 'the table stays');
  assert.doesNotMatch(await page.evaluate(() => document.body.innerText), /TOLD WHILE AWAY/);
  await page.unroute('**/api/stream');
  await page.waitForFunction(() => /TOLD WHILE AWAY/.test(document.querySelector('#rcCard')?.textContent || ''), null, { timeout: 25000 });
  assert.equal(await page.locator('#rcCard').evaluate((e) => e.textContent.split('TOLD WHILE AWAY').length - 1), 1, 'once');
  assert.equal(await page.locator('#towerCard tbody tr').count(), rows);
  assert.deepEqual(page.errors, []);
});
