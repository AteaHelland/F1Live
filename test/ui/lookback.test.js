// Looking back at a race never gives away one that hasn't been watched. Not part of `npm test`:
//   node --test test/ui/lookback.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { device, go, says, server, skip } from '../helpers/browser.js';
import { sleep } from '../helpers/run.js';
import { writeSession } from '../helpers/telemetry.js';

const DAY = 86400000, TELLS = /looked back on|SESSION FINISHED|race is over|What else there was|out on lap/i;
const cars = [['16', 82], ['4', 82.3], ['1', 82.5]].map(([num, b]) => ({ num, laps: Array.from({ length: 12 }, (_, i) => b + 0.05 * i) }));
// Everything there ever was on the page, titles and choices too.
const remember = () => {
  window.shown = new Set();
  const look = () => { for (const l of (document.body?.innerText || '').split('\n')) window.shown.add(l); for (const e of document.querySelectorAll('option, optgroup, [title]')) window.shown.add(`${e.label || ''} ${e.title || ''}`); };
  new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true });
};
const told = async (p) => (await p.evaluate(() => [...window.shown])).filter((x) => TELLS.test(x));

test('the link to the end of an unwatched race opens it at its start; also without the list of sessions, slow or failed', { skip }, async () => {
  const s = await server();
  const id = encodeURIComponent(await writeSession(s.dataDir, { start: Date.now() - 2 * DAY, name: 'Race', cars }));
  for (const list of [null, async (r) => { await sleep(1500); await r.continue().catch(() => {}); }, (r) => r.fulfill({ status: 500, json: { error: 'x' } })]) {
    const p = await device({ init: remember });
    if (list) await p.route('**/api/sessions', list);
    await go(p, s, `#/strategy?s=${id}&at=end`);
    await sleep(4500);
    assert.deepEqual(await told(p), []);
    await p.context().close();
  }
  const p = await device({ init: remember });
  await go(p, s, `#/history?id=${id}`);
  await says(p, '#hvBody', /not watched yet/);
  assert.equal(await p.getByRole('button', { name: 'Race review' }).count(), 0);
  assert.deepEqual(await told(p), []);
});

test('a race from long ago: History\'s button goes straight to looking back', { skip }, async () => {
  const s = await server();
  const id = encodeURIComponent(await writeSession(s.dataDir, { start: Date.now() - 20 * DAY, name: 'Race', cars }));
  const p = await device();
  await go(p, s, `#/history?id=${id}`);
  await p.getByRole('button', { name: 'Race review' }).click();
  await says(p, '#page-strategy .sv-who', /looked back on/);
  assert.doesNotMatch(p.url(), /at=end/);
  assert.deepEqual(p.errors, []);
});
