import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ProfileStore } from '../lib/profilestore.js';
import { MAX_PROFILES, builtinProfile } from '../public/profiles.js';

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'f1-prof-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'profiles.json'), revs = [];
  return { dir, file, revs, open: () => new ProfileStore({ file, onChange: (r) => revs.push(r) }).load() };
}
const mine = (name = 'Mine') => ({ ...builtinProfile('tv'), name });
const status = (code) => (e) => e.expose && e.status === code;

test('to begin with there are the five built-in ones', async (t) => {
  const s = await (await setup(t)).open();
  assert.deepEqual(s.list().profiles.map((p) => [p.id, p.builtin, p.changed]), ['tv', 'engineer', 'quali', 'mobile', 'custom'].map((id) => [id, true, false]));
});

test('own profiles: made, changed, removed, and there after a restart', async (t) => {
  const x = await setup(t), s = await x.open();
  const a = await s.create(mine());
  assert.match(a.profile.id, /^p-/);
  assert.equal(a.profile.builtin, false);
  const b = await s.update(a.profile.id, a.rev, { ...a.profile, name: 'Renamed' });
  assert.equal(b.profile.name, 'Renamed');
  assert.deepEqual((await x.open()).list(), s.list());
  await s.remove(a.profile.id, b.rev);
  assert.equal((await x.open()).get(a.profile.id), null);
  assert.deepEqual(x.revs, [a.rev, b.rev, b.rev + 1]);
});

test('built-in ones: changed, put back by hand, reset', async (t) => {
  const x = await setup(t), s = await x.open();
  const p = builtinProfile('tv'); p.options.density = 'compact'; p.base = 'custom';
  const a = await s.update('tv', s.rev, p);
  assert.ok(a.profile.changed && a.profile.builtin && a.profile.base === 'tv' && a.profile.options.density === 'compact');
  assert.equal((await x.open()).get('tv').options.density, 'compact');
  const b = await s.update('tv', a.rev, builtinProfile('tv'));
  assert.equal(b.profile.changed, false);
  const c = await s.update('tv', b.rev, p);
  assert.deepEqual((await s.remove('tv', c.rev)).profile, builtinProfile('tv'));
});

test('two devices at once: the second hears about the first', async (t) => {
  const s = await (await setup(t)).open(), rev = s.rev;
  const r = await Promise.allSettled([s.update('tv', rev, mine('A')), s.update('tv', rev, mine('B'))]);
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'rejected']);
  assert.ok(status(409)(r[1].reason));
  assert.equal(r[1].reason.extra.profile.name, 'A');
  assert.equal(r[1].reason.extra.rev, rev + 1);
});

test('wrong input is refused and changes nothing', async (t) => {
  const s = await (await setup(t)).open(), rev = s.rev;
  assert.throws(() => s.create({ name: '' }), status(400));
  assert.throws(() => s.update('tv', rev, null), status(400));
  await assert.rejects(s.update('p-000000000000', rev, mine()), status(404));
  for (const id of ['__proto__', 'constructor', undefined, {}]) await assert.rejects(s.remove(id, rev), status(404));
  await assert.rejects(s.remove('tv', '1'), status(400));
  assert.equal(s.rev, rev);
});

test('at most fifty', async (t) => {
  const s = await (await setup(t)).open();
  for (let i = 5; i < MAX_PROFILES; i++) await s.create(mine(`N${i}`));
  await assert.rejects(s.create(mine()), status(409));
  assert.equal(s.list().profiles.length, MAX_PROFILES);
});

test('a damaged file is put aside, damaged entries are left out', async (t) => {
  const x = await setup(t);
  await fs.writeFile(x.file, '{"rev":3,"profi');
  assert.equal((await x.open()).list().profiles.length, 5);
  assert.ok(await fs.stat(`${x.file}.bad`));
  await fs.writeFile(x.file, JSON.stringify({ rev: 9, profiles: [{ id: 'tv', name: 5 }, null, { ...mine(), id: '../x' }, { ...mine('Good'), id: 'p-0123456789ab' }] }));
  const s = await x.open();
  assert.equal(s.rev, 9);
  assert.deepEqual(s.list().profiles.slice(5).map((p) => p.name), ['Good']);
});

test('a full disk: refused, and as it was', async (t) => {
  const s = await (await setup(t)).open();
  s.file = '/nonexistent/dir/profiles.json';
  await assert.rejects(s.create(mine()), status(503));
  assert.equal(s.list().profiles.length, 5);
});

test('a file that can\'t be read is said, stays, and isn\'t written over', async (t) => {
  const x = await setup(t), lines = [];
  await fs.mkdir(x.file); // reading it fails, as with a wrong owner
  await fs.writeFile(path.join(x.file, 'old'), 'kept');
  const s = await new ProfileStore({ file: x.file, log: (...a) => lines.push(a.join(' ')) }).load();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /profiles\.json is there but can't be read \(EISDIR\)/);
  assert.equal(s.list().profiles.length, 5);
  assert.equal(await fs.readFile(path.join(x.file, 'old'), 'utf8'), 'kept');
  await s.create(mine());
  assert.equal(await fs.readFile(path.join(`${x.file}.bad`, 'old'), 'utf8'), 'kept');
  assert.equal((await x.open()).list().profiles.length, 6);
  const none = []; await new ProfileStore({ file: path.join(x.dir, 'none.json'), log: (l) => none.push(l) }).load();
  assert.deepEqual(none, [], 'nothing saved yet is no trouble');
});
