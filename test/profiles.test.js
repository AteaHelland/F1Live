import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { BASES, CARD_IDS, MAX_FILE, builtinProfile, builtinProfiles, exportProfile, importProfile, sameSetup, validateProfile } from '../public/profiles.js';

test('built-in profiles: every card has a place exactly once, on both screens', () => {
  assert.deepEqual(BASES, ['tv', 'engineer', 'quali', 'mobile', 'custom']);
  for (const p of builtinProfiles()) {
    for (const g of [p.layout.wide, p.layout.narrow]) {
      assert.deepEqual([...g.cols.flat()].sort(), [...CARD_IDS].sort(), p.id);
      assert.equal(g.widths.length, g.cols.length);
      assert.ok(!g.hidden.includes('towerCard'));
    }
    assert.equal(p.layout.narrow.cols.length, 1);
    // One of the two kinds of insights, as the options say.
    const shown = p.layout.wide.cols.flat().filter((id) => !p.layout.wide.hidden.includes(id));
    if (p.options.insights === 'tabs') assert.ok(shown.includes('insCard') && !shown.some((id) => id.startsWith('ins-')));
    else assert.ok(!shown.includes('insCard'));
    const v = validateProfile(p);
    assert.ok(v.ok && v.notes.length === 0 && sameSetup(v.profile, p), p.id);
  }
  builtinProfile('tv').layout.wide.cols[0].length = 0;
  assert.ok(builtinProfile('tv').layout.wide.cols[0].length); // a copy each time
  assert.equal(builtinProfile('constructor'), null);
});

test('the cards are the ones the page has', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  for (const id of CARD_IDS.filter((x) => !x.startsWith('ins-'))) assert.ok(html.includes(`id="${id}"`), id);
});

test('export and import give the same profile back', () => {
  const p = builtinProfile('engineer');
  p.name = 'Sunday';
  const r = importProfile(JSON.stringify(exportProfile(p)));
  assert.ok(r.ok && r.profile.name === 'Sunday' && sameSetup(r.profile, p));
  assert.ok(!('id' in exportProfile(p).profile));
});

test('import: unknown cards are left out with a note, missing ones added hidden', () => {
  const p = exportProfile(builtinProfile('tv'));
  p.profile.layout.wide = { cols: [['towerCard', 'futureCard', 'towerCard']], hidden: ['futureCard'] };
  const r = importProfile(p);
  assert.ok(r.ok);
  assert.equal(r.notes.length, 1);
  assert.match(r.notes[0], /futureCard/);
  const g = r.profile.layout.wide;
  assert.deepEqual([...g.cols.flat()].sort(), [...CARD_IDS].sort());
  assert.deepEqual(g.cols.flat().filter((id) => !g.hidden.includes(id)), ['towerCard']);
  assert.deepEqual(g.widths, [1]);
});

test('import: wrong files and wrong types are refused with a reason', () => {
  const ok = exportProfile(builtinProfile('tv'));
  const bend = (fn) => { const x = JSON.parse(JSON.stringify(ok)); fn(x); return x; };
  const cases = [
    '{', '[]', 'null', '"x"', '{"f1live":"other"}', ' '.repeat(MAX_FILE + 1),
    bend((x) => { x.version = 2; }), bend((x) => { delete x.profile; }), bend((x) => { x.profile.name = '  \u0000 '; }), bend((x) => { x.profile.name = 5; }),
    bend((x) => { x.profile.base = 'nope'; }), bend((x) => { x.profile.base = '__proto__'; }), bend((x) => { x.profile.layout = []; }),
    bend((x) => { delete x.profile.layout.narrow; }), bend((x) => { x.profile.layout.wide.cols = []; }), bend((x) => { x.profile.layout.wide.cols = 'x'; }),
    bend((x) => { x.profile.layout.wide.cols = [[1]]; }), bend((x) => { x.profile.layout.wide.cols = Array(6).fill([]); }), bend((x) => { x.profile.layout.wide.hidden = {}; }),
    bend((x) => { x.profile.layout.wide.widths = [9, 1]; }), bend((x) => { x.profile.layout.wide.size = { towerCard: 'huge' }; }), bend((x) => { x.profile.layout.wide.size = 3; }),
    bend((x) => { x.profile.options.density = 'tiny'; }), bend((x) => { x.profile.options = 'x'; }), bend((x) => { x.profile.layout.wide.cols = [Array(501).fill('towerCard')]; }),
  ];
  for (const c of cases) {
    const r = importProfile(c);
    assert.equal(r.ok, false, JSON.stringify(c).slice(0, 80));
    assert.ok(r.error.length > 10);
  }
});

test('names that belong to every object do no harm', () => {
  const x = JSON.parse(JSON.stringify(exportProfile(builtinProfile('tv'))).replace('"size":{', '"size":{"__proto__":{"towerCard":"xl"},"constructor":"l",'));
  const r = importProfile(x);
  assert.ok(r.ok);
  assert.equal(r.profile.layout.wide.size.towerCard, undefined);
  assert.equal({}.towerCard, undefined);
  const y = JSON.parse('{"name":"x","layout":{"wide":{"cols":[["__proto__","constructor","towerCard"]]},"narrow":{"cols":[[]]}}}');
  assert.ok(validateProfile(y).ok);
});
