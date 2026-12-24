// Layout profiles, as promised in docs/beta/CONTRACTS.md §5.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers/run.js';
import { missing } from './helpers/checks.js';

const s = await startServer({ env: { F1LIVE_SECRET: 'x' }, visitors: true }); // not needed for profiles
after(() => s.close());
const skip = await missing(s, '/api/profiles');
const list = async () => (await s.api('/api/profiles')).body;
const post = (profile) => s.api('/api/profiles', { body: { profile } });
const put = (id, rev, profile) => s.api(`/api/profiles/${id}`, { method: 'PUT', body: { rev, profile } });
const del = (id, rev) => s.api(`/api/profiles/${id}`, { method: 'DELETE', body: { rev } });
// A profile to start from: a copy of the first built-in one.
const sample = async (o = {}) => { const { id, builtin, changed, ...p } = structuredClone((await list()).profiles[0]); return { ...p, name: 'TEST profile', ...o }; };

test('the five built-in ones come first, complete', { skip }, async () => {
  const { rev, profiles } = await list();
  assert.ok(rev != null);
  assert.equal(profiles.length, 5);
  assert.deepEqual(new Set(profiles.map((p) => p.base)), new Set(['tv', 'engineer', 'quali', 'mobile', 'custom']));
  for (const p of profiles) {
    assert.deepEqual([p.builtin, p.changed], [true, false], p.name);
    for (const g of [p.layout.wide, p.layout.narrow]) {
      assert.ok(Array.isArray(g.cols) && g.cols.every(Array.isArray) && Array.isArray(g.hidden) && Array.isArray(g.widths) && typeof g.size === 'object');
      for (const cards of [g.cols.flat(), g.hidden]) assert.equal(new Set(cards).size, cards.length, 'no card is there twice');
    }
    assert.ok(['normal', 'compact', 'large'].includes(p.options.density) && ['full', 'slim'].includes(p.options.header) && ['cards', 'tabs'].includes(p.options.insights));
  }
});

test('create, change, delete; every device hears of it', { skip }, async () => {
  const st = await s.stream();
  await st.wait((e) => e.event === 'init');
  const { rev } = await list();
  const made = await post(await sample());
  assert.equal(made.status, 201, made.text);
  const { id } = made.body.profile;
  assert.deepEqual([made.body.profile.builtin, made.body.profile.name], [false, 'TEST profile']);
  assert.notEqual(made.body.rev, rev);
  assert.equal((await st.wait((e) => e.event === 'profiles')).data.rev, made.body.rev);
  assert.equal((await list()).profiles.at(-1).id, id, 'after the built-in ones');
  const changed = await put(id, made.body.rev, { ...made.body.profile, name: 'TEST renamed' });
  assert.equal(changed.status, 200, changed.text);
  assert.equal(changed.body.profile.name, 'TEST renamed');
  const gone = await del(id, changed.body.rev);
  assert.equal(gone.status, 200, gone.text);
  assert.equal((await list()).profiles.length, 5);
  assert.equal((await put(id, (await list()).rev, made.body.profile)).status, 404);
  st.close();
});

test('two devices changing the same profile: the second is told, and nothing is lost', { skip }, async () => {
  const { body } = await post(await sample({ name: 'TEST shared' }));
  const { id } = body.profile, old = body.rev;
  const [a, b] = await Promise.all([put(id, old, { ...body.profile, name: 'TEST from the phone' }), put(id, old, { ...body.profile, name: 'TEST from the tv' })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const [won, lost] = a.status === 200 ? [a, b] : [b, a];
  assert.ok(JSON.stringify(lost.body).includes(won.body.profile.name), 'the answer has the current one');
  assert.equal(typeof lost.body.error, 'string');
  assert.equal((await list()).profiles.find((p) => p.id === id).name, won.body.profile.name);
  for (const rev of [old, undefined, null, 'x', -1]) assert.ok([400, 409].includes((await put(id, rev, body.profile)).status), `rev ${rev}`);
  assert.equal((await del(id, old)).status, 409);
  assert.equal((await del(id, (await list()).rev)).status, 200);
});

test('a built-in one can be changed, and deleting it brings the original back', { skip }, async () => {
  const { rev, profiles: [first] } = await list();
  const next = structuredClone(first);
  next.options.density = first.options.density === 'large' ? 'compact' : 'large';
  const r = await put(first.id, rev, next);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.body.profile.changed, r.body.profile.builtin], [true, true]);
  assert.equal((await del(first.id, r.body.rev)).status, 200);
  assert.deepEqual((await list()).profiles[0], first);
});

test('kept over a restart', { skip }, async () => {
  const a = await startServer();
  await a.api('/api/profiles', { body: { profile: await sample({ name: 'TEST kept' }) } });
  const before = (await a.api('/api/profiles')).body;
  await a.stop();
  const b = await startServer({ dataDir: a.dataDir });
  assert.deepEqual((await b.api('/api/profiles')).body, before);
  await b.close();
  await a.close();
});

test('import: unknown cards are left out with a note, wrong types are refused', { skip }, async () => {
  const p = await sample({ name: 'TEST imported', id: '../../x', builtin: true });
  p.layout.wide.cols[0].push('card-from-the-future', '<img src=x>');
  p.layout.wide.size['card-from-the-future'] = 'xl';
  const r = await post(p);
  assert.equal(r.status, 201, r.text);
  assert.ok(!JSON.stringify(r.body.profile).includes('future') && !JSON.stringify(r.body.profile).includes('<img'));
  assert.equal(r.body.profile.builtin, false);
  assert.match(r.body.profile.id, /^[\w-]+$/);
  assert.equal((await del(r.body.profile.id, r.body.rev)).status, 200);
  const wrong = [null, 5, 'x', [], {}, await sample({ name: '' }), await sample({ name: 5 }), await sample({ base: 'nope' }), await sample({ layout: null }), await sample({ layout: [] }), await sample({ options: { density: 'huge' } }), await sample({ options: 5 })];
  for (const [k, v] of [['cols', 'x'], ['cols', [5]], ['cols', [[5]]], ['hidden', {}], ['widths', [9]], ['widths', ['1']], ['size', { towerCard: 'huge' }], ['size', []]]) { const w = await sample(); w.layout.wide[k] = v; wrong.push(w); }
  for (const w of wrong) {
    const x = await post(w);
    assert.equal(x.status, 400, `${JSON.stringify(w)?.slice(0, 400)} → ${x.status}`);
    assert.equal(typeof x.body.error, 'string');
  }
  assert.equal((await list()).profiles.length, 5);
  const long = await post(await sample({ name: 'x'.repeat(5000) }));
  assert.ok(long.status === 400 || long.body.profile.name.length <= 100, 'a name of any length');
  if (long.status === 201) await del(long.body.profile.id, long.body.rev);
});

test('odd bodies: too large, not JSON, thousands deep, __proto__, from another website', { skip }, async () => {
  const send = (body, headers = {}, method = 'POST', p = '/api/profiles') => s.api(p, { method, body, headers });
  assert.equal((await send({ profile: await sample({ pad: 'x'.repeat(100 * 1024) }) })).status, 413);
  for (const b of ['', '{', 'null', '[]', '5']) assert.equal((await send(b)).status, 400, b);
  assert.ok((await send(`{"profile":{"name":"x","layout":${'{"a":'.repeat(10000)}1${'}'.repeat(10000)}}}`)).status < 500);
  const p = JSON.stringify(await sample({ name: 'TEST proto' }));
  const r = await send(`{"__proto__":{"polluted":1},"profile":{"__proto__":{"polluted":1},${p.slice(1)}}`);
  assert.ok(r.status < 500, r.text);
  assert.ok(!(await s.api('/api/profiles')).text.includes('polluted') && !(await s.api('/api/status')).text.includes('polluted'));
  if (r.status === 201) await del(r.body.profile.id, r.body.rev);
  assert.equal((await s.request('/api/profiles', { method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await send({ profile: await sample() }, { Origin: 'https://evil.example.org' })).status, 403);
  for (const id of ['nope', '__proto__', 'constructor', '..%2f..%2fx', '%00']) assert.ok([400, 404].includes((await del(id, (await list()).rev)).status), id);
  assert.ok(s.running);
});

test('at most 50', { skip }, async () => {
  const a = await startServer({ visitors: true });
  const p = await sample();
  const codes = [];
  for (let i = 0; i < 60; i++) codes.push((await a.api('/api/profiles', { body: { profile: { ...p, name: `TEST ${i}` } } })).status);
  const made = codes.filter((c) => c === 201).length;
  assert.ok(made === 45 || made === 50, `${made} could be made`); // 50 with or without the built-in ones
  assert.ok(codes.slice(made).every((c) => c >= 400 && c < 500));
  await a.close();
});
