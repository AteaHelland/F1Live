// Compare in a browser: choosing drivers and laps, and what the graphs do with the data. Not part of
// `npm test`:   node --test test/ui/compare.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { device, go, says, server, skip, text } from '../helpers/browser.js';
import { writeSession } from '../helpers/telemetry.js';

const DAY = 86400000;
const s = skip ? null : await server();
const cars = [
  { num: '1', laps: [82, 80, 81.234, 85] }, { num: '4', laps: [83, 81, 80.5, 82] }, { num: '16', laps: [84, 82, 83, 81.5] },
  { num: '44', laps: [84, 83.5, 82.5, 83] }, { num: '63', laps: [85, 84.5, 84, 83.8], hole: { lap: 4, from: 0.4, to: 0.6 } }, { num: '81', laps: [86, 85, 84.7, 84.9], silent: true }];
const id = skip ? '' : await writeSession(s.dataDir, { start: Date.now() - 20 * DAY, cars });
const older = skip ? '' : await writeSession(s.dataDir, { start: Date.now() - 385 * DAY, cars: cars.slice(0, 2).map((c) => ({ ...c, laps: c.laps.map((l) => l + 1) })) });
const url = (d, more = '') => `#/compare?s=${encodeURIComponent(id)}${more}${d ? `&d=${d}` : ''}`;
const rows = (p) => p.$$eval('.tbl.cmp tbody tr', (trs) => trs.map((r) => [r.querySelector('.tla').textContent, r.querySelector('.cmp-t').textContent.trim(), r.querySelector('.cmp-f').textContent.trim()]));
const drawn = (p, sel = '#cvStack svg.lapstack') => p.waitForSelector(sel);
const count = (p, n) => p.waitForFunction((x) => document.querySelectorAll('.tbl.cmp tbody tr').length === x, n);

test('drivers: put in and taken out by hand, six at most, and the address keeps them over a reload', { skip }, async () => {
  const page = await device();
  await go(page, s, url('1:best,4:best'));
  await count(page, 2);
  assert.deepEqual(await rows(page), [['ALF', '1:20.000', 'reference'], ['BRA', '1:20.500', '+0.500']]);
  for (const [n, k] of [['16', 3], ['44', 4], ['63', 5], ['81', 6]]) { await page.click(`[data-cv-drv="${n}"]`); await count(page, k); }
  assert.equal(await page.getAttribute('[data-cv-drv="16"]', 'aria-pressed'), 'true');
  // Six is all: nobody can be added, and a driver's second lap can't either.
  assert.equal(await page.locator('[data-cv-more]:not([disabled])').count(), 0);
  await page.click('[data-cv-drv="44"]');
  await count(page, 5);
  const before = await rows(page);
  await page.reload();
  await count(page, 5);
  assert.deepEqual(await rows(page), before);
  assert.deepEqual(page.errors, []);
});

test('laps: another one from the list, a second one by the same driver, and who is the reference', { skip }, async () => {
  const page = await device();
  await go(page, s, url('1:best,4:best'));
  await count(page, 2);
  await page.selectOption('[data-cv-lap="1"]', '4');
  await page.waitForFunction(() => document.querySelectorAll('.cmp-t')[1].textContent.includes('1:22.000'));
  assert.deepEqual((await rows(page))[1], ['BRA', '1:22.000', '+2.000']);
  await page.click('[data-cv-more="0"]');
  await count(page, 3);
  const three = await rows(page);
  assert.equal(three.filter((r) => r[0] === 'ALF').length, 2);
  assert.equal(new Set(three.map((r) => r[1])).size, 3, 'a second lap is another lap');
  // The slower car as reference: every difference turns round.
  const i = three.findIndex((r) => r[0] === 'BRA');
  await page.click(`[data-cv-ref="${i}"]`);
  await page.waitForFunction(() => document.querySelector('.tbl.cmp tbody tr .tla').textContent === 'BRA');
  assert.deepEqual((await rows(page)).find((r) => r[1] === '1:20.000'), ['ALF', '1:20.000', '−2.000']);
});

test('sectors in the table add up to the lap', { skip }, async () => {
  const page = await device();
  await go(page, s, url('1:best,16:2,4:3'));
  await count(page, 3);
  const sums = await page.$$eval('.tbl.cmp tbody tr', (trs) => trs.map((r) => [...r.querySelectorAll('.cmp-s b')].reduce((a, b) => a + Number(b.textContent), 0)));
  [80, 82, 80.5].forEach((t, i) => assert.ok(Math.abs(sums[i] - t) < 0.002, `${sums[i]} for ${t}`));
});

test('graphs: speed, throttle, brake, gear and gap; the reading line says what was sent, and the gap at the end is the time between the laps', { skip }, async () => {
  const page = await device();
  await go(page, s, url('1:best,4:best'));
  await drawn(page);
  const label = await page.locator('#cvStack').innerText();
  for (const w of [/speed/i, /throttle/i, /brake/i, /gear/i]) assert.match(label, w);
  assert.equal(await page.evaluate(() => /NaN|undefined|Infinity/.test(document.querySelector('#cvStack').innerHTML)), false);
  await page.focus('#cvStack');
  for (let i = 0; i < 25; i++) await page.keyboard.press('Shift+ArrowRight');
  const end = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#cvRead [data-rd]')].map((e) => [e.dataset.rd, e.textContent])));
  assert.match(end.at, /100% of the lap/);
  assert.equal(end.d0, 'ref');
  assert.equal(end.d1, '+0.500');
  // 80 s against 80.5 s over the same road: the same speed but for the 0.6% between them.
  assert.ok(Number(end.v0) > 200 && Math.abs(Number(end.v0) - Number(end.v1)) <= 3, JSON.stringify(end));
});

test('graphs: a sector on its own and back; dragging over a part shows that part', { skip }, async () => {
  const page = await device();
  await go(page, s, url('1:best,4:best'));
  await drawn(page);
  const at = async () => { await page.focus('#cvStack'); await page.keyboard.press('ArrowRight'); return Number(/(\d+)% of the lap/.exec(await text(page, '#cvRead [data-rd="at"]'))[1]); };
  await page.locator('#cvZoom button', { hasText: 'S2' }).click();
  await page.waitForFunction(() => document.querySelector('#cvZoom [aria-pressed="true"]')?.textContent === 'S2');
  const a = await at();
  assert.ok(a > 20 && a < 50, `S2 begins at ${a}%`);
  await page.locator('#cvZoom button', { hasText: 'Full lap' }).click();
  await page.waitForFunction(() => document.querySelector('#cvZoom [aria-pressed="true"]')?.textContent === 'Full lap');
  const b = await page.locator('#cvStack svg.lapstack').boundingBox();
  await page.mouse.move(b.x + b.width * 0.5, b.y + 60);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * 0.8, b.y + 60, { steps: 5 });
  await page.mouse.up();
  await page.waitForFunction(() => !document.querySelector('#cvZoom [aria-pressed="true"]'));
});

test('missing car data: a hole in the lap stays a hole, a car that sent none is said to, and its times are there', { skip }, async () => {
  const page = await device();
  await go(page, s, url('1:best,63:best,81:best'));
  await drawn(page);
  assert.match(await text(page, '#cvNotes'), /ECH[^\n]*(missing|% of the lap)/i);
  assert.match(await text(page, '#cvNotes'), /FOX/);
  assert.equal((await rows(page))[2][1], '1:24.700');
  await page.focus('#cvStack');
  const seen = new Set();
  for (let i = 0; i < 25; i++) { await page.keyboard.press('Shift+ArrowRight'); seen.add(await page.locator('#cvRead [data-rd="v1"]').textContent()); }
  assert.ok(seen.has('no data'), [...seen].join());
});

test('two sessions: the same driver in both, told apart', { skip }, async () => {
  const page = await device();
  await go(page, s, url('1:best,b.1:best', `&b=${encodeURIComponent(older)}`));
  await count(page, 2);
  assert.deepEqual((await rows(page)).map((r) => r.slice(1)), [['1:20.000', 'reference'], ['1:21.000', '+1.000']]);
  await drawn(page);
  const legend = await page.$$eval('#cvLaps .lg', (x) => x.map((e) => e.textContent.trim()));
  assert.equal(new Set(legend).size, 2, legend.join());
});

test('an address with nonsense in it shows a page that works, not an error', { skip }, async () => {
  const page = await device();
  for (const h of [url('999:best,1:77'), url('1:q9,<b>:best'), '#/compare?s=..%2F..&d=1:best', '#/compare?s=&b=&d=,,,', '#/compare?s=%00']) {
    await go(page, s, h);
    await page.waitForTimeout(700);
    assert.equal(await page.locator('#errBox').count(), 0, h);
    assert.ok((await text(page, '#page-compare')).length > 40, h);
  }
  assert.deepEqual(page.errors, []);
});
