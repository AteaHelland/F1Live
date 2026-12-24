// Dashboard profiles and arranging the cards, in a browser. Not part of `npm test`:
//   node --test test/ui/profiles.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { device, go, later, server, skip } from '../helpers/browser.js';
import { startHub } from '../helpers/hub.js';
import { sessionState } from '../helpers/fixtures.js';
import { tempDir, until } from '../helpers/run.js';

const hub = skip ? null : await startHub(sessionState({ start: Date.now() - 900000, status: 'Started' }));
if (hub) later(hub.close);
const s = skip ? null : await server({ env: { LIVE_ALWAYS: '1', LIVETIMING_URL: hub.url } });
await hub?.snapshot(1);
hub?.feed('TimingData', { Lines: { 1: { GapToLeader: '' } } }); // the front page makes way once timing comes in

const menu = async (p) => { if (await p.locator('#profileMenu').isHidden()) await p.click('#profileBtn'); };
const act = async (p, k) => { await menu(p); await p.click(`[data-pm="act:${k}"]`); };
const pick = async (p, name) => { await menu(p); await p.locator('.pm-i', { hasText: name }).first().click(); await p.waitForFunction((n) => document.querySelector('.profile-name').textContent === n, name); await p.keyboard.press('Escape'); };
const inUse = (p) => p.locator('.profile-name').textContent();
const named = async (p, name) => { await p.fill('#profileDlg .pd-in', name); await p.keyboard.press('Enter'); await p.waitForFunction((n) => document.querySelector('.profile-name').textContent === n, name); await p.keyboard.press('Escape'); };
// What is on screen, column by column.
const cards = (p) => p.evaluate(() => [...document.querySelectorAll('#grid > .col:not([hidden])')].map((c) => [...c.querySelectorAll(':scope > .card')].filter((x) => x.offsetHeight).map((x) => x.id)));
const kept = async (name) => (await s.api('/api/profiles')).body.profiles.find((x) => x.name === name);
const open = async (o) => { const p = await device(o); await go(p, s); await p.waitForSelector('#towerCard tbody tr'); return p; };
const file = (name, body) => { const f = path.join(tempDir(), name); fs.writeFileSync(f, body); return f; };
const upload = async (p, f) => { await menu(p); const [c] = await Promise.all([p.waitForEvent('filechooser'), p.click('[data-pm="act:import"]')]); await c.setFiles(f); };

test('nobody is given a profile; the one a device picks is there after a reload', { skip }, async () => {
  const p = await open();
  assert.equal(await inUse(p), '');
  const own = await cards(p);
  await pick(p, 'TV');
  const tv = await cards(p);
  assert.deepEqual(tv, [['towerCard'], ['mapCard', 'rcCard']]);
  await p.reload();
  await p.waitForSelector('#towerCard tbody tr');
  assert.equal(await inUse(p), 'TV');
  assert.deepEqual(await cards(p), tv);
  // And back to how it was without one.
  await menu(p);
  await p.click('[data-pm="view:standard"]');
  await p.waitForFunction(() => !document.querySelector('.profile-name').textContent);
  assert.deepEqual(await cards(p), own);
  assert.deepEqual(p.errors, []);
});

test('arranging: move, size, width, hide and show; Cancel leaves it, Done keeps it, Reset brings the first arrangement back', { skip }, async () => {
  const p = await open();
  await pick(p, 'Race Engineer');
  await act(p, 'duplicate');
  await named(p, 'Mine');
  const first = await cards(p);
  await act(p, 'arrange');
  await p.waitForSelector('.lay-grip');
  await p.click('[data-lay="hide"][data-card="ins-trace"]');
  await p.click('#layoutCancel');
  await p.waitForSelector('.lay-grip', { state: 'detached' });
  assert.deepEqual(await cards(p), first, 'Cancel');

  await act(p, 'arrange');
  await p.focus('[data-grip="ins-battles"]');
  await p.keyboard.press('ArrowRight');
  await p.click('[data-lay="hide"][data-card="ins-trace"]');
  await p.click('[data-lay="hide"][data-card="weekendCard"]');
  await p.selectOption('[data-size-of="mapCard"]', 's');
  await p.click('[data-width="0,-1"]');
  await p.click('#layoutDone');
  await p.waitForSelector('.lay-grip', { state: 'detached' });
  const mine = await until(async () => { const x = await kept('Mine'); return x?.layout.wide.size.mapCard === 's' && x; }, { what: 'the saved profile' });
  assert.deepEqual([mine.layout.wide.widths[0], mine.layout.wide.hidden.includes('ins-trace'), mine.layout.wide.hidden.includes('weekendCard'), mine.layout.wide.cols[1].includes('ins-battles')], [2, true, false, true]);
  await p.reload();
  await p.waitForSelector('#towerCard tbody tr');
  const now = (await cards(p)).flat();
  assert.ok(!now.includes('ins-trace') && now.includes('weekendCard'));

  await act(p, 'arrange');
  await p.click('#layoutReset');
  await p.click('#layoutDone');
  await until(async () => (await kept('Mine')).layout.wide.widths[0] === 3, { what: 'the first arrangement' });
  assert.deepEqual(await cards(p), first);
});

test('moving a card with the mouse', { skip }, async () => {
  const p = await open({ height: 1000 });
  await pick(p, 'TV');
  await act(p, 'duplicate');
  await named(p, 'Dragged');
  await act(p, 'arrange');
  const g = await p.locator('[data-grip="rcCard"]').boundingBox(), t = await p.locator('#mapCard').boundingBox();
  await p.mouse.move(g.x + 5, g.y + 5);
  await p.mouse.down();
  await p.mouse.move(t.x + 60, t.y + 30, { steps: 8 });
  await p.mouse.move(t.x + 60, t.y + 10, { steps: 3 });
  await p.mouse.up();
  await p.click('#layoutDone');
  await until(async () => { const c = (await kept('Dragged')).layout.wide.cols[1]; return c.indexOf('rcCard') < c.indexOf('mapCard'); }, { what: 'race control above the map' });
});

test('names: rename, duplicate, no name; a name with markup in it is text', { skip }, async () => {
  const p = await open();
  await pick(p, 'TV');
  await act(p, 'duplicate');
  await p.fill('#profileDlg .pd-in', '   ');
  await p.keyboard.press('Enter');
  assert.match(await p.locator('#profileDlg .pd-err').textContent(), /name/i);
  await named(p, '<img src=x onerror=alert(1)>');
  assert.equal(await p.locator('#profileMenu img, header img[src="x"]').count(), 0);
  await act(p, 'rename');
  await named(p, 'Sofa');
  assert.ok(await kept('Sofa'));
  await act(p, 'delete');
  await p.click('#profileDlg [value="ok"]');
  await until(async () => !(await kept('Sofa')), { what: 'the profile to go' });
  await p.waitForFunction(() => !document.querySelector('.profile-name').textContent);
});

test('two devices: a change shows on the other one; saving over it asks first and loses neither', { skip }, async () => {
  const a = await open(), b = await open();
  await pick(a, 'Qualifying');
  await act(a, 'duplicate');
  await named(a, 'Shared');
  await menu(b);
  await b.locator('.pm-i', { hasText: 'Shared' }).waitFor();
  await b.keyboard.press('Escape');
  await pick(b, 'Shared');
  // Each arranges at the same time.
  await act(a, 'arrange'); await act(b, 'arrange');
  await a.click('[data-lay="hide"][data-card="ins-speeds"]');
  await b.click('[data-lay="hide"][data-card="ins-h2h"]');
  await a.click('#layoutDone');
  await until(async () => (await kept('Shared')).layout.wide.hidden.includes('ins-speeds'), { what: 'the change by a' });
  await b.waitForTimeout(700);
  await b.click('#layoutDone');
  await b.locator('#profileDlg[open]').waitFor();
  assert.match(await b.locator('#profileDlg').innerText(), /another device/);
  await b.click('#profileDlg [value="copy"]');
  await until(() => kept('Shared copy'), { what: 'the copy' });
  assert.ok((await kept('Shared')).layout.wide.hidden.includes('ins-speeds'));
  assert.ok((await kept('Shared copy')).layout.wide.hidden.includes('ins-h2h'));
  // Deleted on one, in use on the other: told, and back to no profile.
  await pick(b, 'Shared');
  await act(a, 'delete');
  await a.click('#profileDlg [value="ok"]');
  await b.waitForFunction(() => !document.querySelector('.profile-name').textContent);
  assert.deepEqual([...a.errors, ...b.errors], []);
});

test('files: out and in again gives the same; bad ones are refused with a reason and change nothing', { skip }, async () => {
  const p = await open();
  await pick(p, 'Mobile');
  const [d] = await Promise.all([p.waitForEvent('download'), act(p, 'export')]);
  const f = path.join(tempDir(), d.suggestedFilename());
  await d.saveAs(f);
  await upload(p, f);
  await p.waitForFunction(() => /^Mobile 2$/.test(document.querySelector('.profile-name').textContent));
  const [one, two] = [await kept('Mobile'), await kept('Mobile 2')];
  assert.deepEqual([two.layout, two.options], [one.layout, one.options]);
  const count = (await s.api('/api/profiles')).body.profiles.length, before = await cards(p);
  const good = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const [name, body, re] of [
    ['a.json', 'not json', /can't be read as JSON/], ['b.json', '[]', /isn't an F1Live profile/], ['c.json', JSON.stringify({ ...good, version: 2 }), /newer version/],
    ['d.json', JSON.stringify({ ...good, profile: { ...good.profile, layout: { wide: { cols: 'x' } } } }), /columns/], ['e.json', ' '.repeat(70000), /too big/], ['f.json', '', /can't be read/],
    ['g.json', JSON.stringify({ ...good, profile: { ...good.profile, options: { density: 'huge' } } }), /density/]]) {
    await upload(p, file(name, body));
    await p.waitForFunction((src) => new RegExp(src).test(document.querySelector('.pm-msg')?.textContent || ''), re.source, { timeout: 5000 }).catch(() => assert.fail(`${name}: no reason shown`));
  }
  assert.equal((await s.api('/api/profiles')).body.profiles.length, count);
  assert.deepEqual(await cards(p), before);
  // A card this version doesn't have: taken in without it, and said.
  await upload(p, file('h.json', JSON.stringify({ ...good, profile: { ...good.profile, name: 'Later', layout: { ...good.profile.layout, wide: { cols: [['towerCard', 'hologramCard']] } } } })));
  await p.waitForFunction(() => /hologramCard/.test(document.querySelector('.pm-msg')?.textContent || ''));
  assert.equal(await inUse(p), 'Later');
});

test('the server can\'t be reached or refuses: said, the arrangement stays on screen, and it works again after', { skip }, async () => {
  const p = await open();
  await pick(p, 'TV');
  await act(p, 'duplicate');
  await named(p, 'Offline');
  await p.route('**/api/profiles/**', (r) => r.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' }));
  await act(p, 'arrange');
  await p.click('[data-lay="hide"][data-card="rcCard"]');
  await p.click('#layoutDone');
  await p.waitForFunction(() => /Couldn't save the profile/.test(document.body.innerText));
  assert.deepEqual((await cards(p)).flat(), ['towerCard', 'mapCard']);
  await p.unroute('**/api/profiles/**');
  await menu(p);
  await p.locator('[data-pm^="opt:density:compact"]').click();
  await until(async () => { const x = await kept('Offline'); return x.options.density === 'compact' && x.layout.wide.hidden.includes('rcCard'); }, { what: 'both changes on the server' });
  assert.deepEqual(p.errors, []);
});

test('without a profile an arrangement is this device\'s own, and stays over a reload', { skip }, async () => {
  const p = await open(), other = await open();
  await p.click('#layoutBtn');
  await p.click('[data-lay="hide"][data-card="rcCard"]');
  await p.click('#layoutDone');
  await p.reload();
  await p.waitForSelector('#towerCard tbody tr');
  assert.ok(!(await cards(p)).flat().includes('rcCard'));
  await other.reload();
  await other.waitForSelector('#towerCard tbody tr');
  assert.ok((await cards(other)).flat().includes('rcCard'));
});
