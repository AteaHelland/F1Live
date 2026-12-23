import test from 'node:test';
import assert from 'node:assert/strict';
import { CATEGORIES, defaultRules, matches, validateRules } from '../public/notify-rules.js';

const ev = (category, tlas = [], data = {}) => ({ id: 'x', category, tlas, data });

test('to begin with: safety car, VSC, red flag and session only', () => {
  const r = defaultRules();
  assert.deepEqual(CATEGORIES.filter((c) => matches(r, ev(c.id, [], { places: 1 }))).map((c) => c.id), ['sc', 'vsc', 'red', 'session']);
  assert.equal(matches({ ...r, enabled: false }, ev('red')), false);
});

test('drivers: the filter holds for driver events, not for the safety car', () => {
  const { rules } = validateRules({ categories: { pit: true, position: true, raceControl: true }, drivers: { mode: 'selected', list: ['ver'] }, minPlaces: 2 });
  assert.equal(matches(rules, ev('pit', ['VER'])), true);
  assert.equal(matches(rules, ev('pit', ['NOR'])), false);
  assert.equal(matches(rules, ev('pit', ['NOR', 'VER'])), true);
  assert.equal(matches(rules, ev('sc')), true);
  assert.equal(matches(rules, ev('raceControl')), true);
  assert.equal(matches(rules, ev('position', ['VER'], { places: 1 })), false);
  assert.equal(matches(rules, ev('position', ['VER'], { places: -2 })), true);
});

test('rules from outside: what is missing is filled in, what is unknown ignored, what is wrong refused', () => {
  const v = validateRules({ categories: { yellow: true, nonsense: true }, extra: 1 });
  assert.equal(v.ok, true);
  assert.equal(v.rules.categories.yellow, true);
  assert.ok(!('nonsense' in v.rules.categories) && !('extra' in v.rules) && !('delay' in v.rules));
  assert.deepEqual(validateRules({ delay: 30 }).rules.delay, 30);
  assert.equal(validateRules({ minPlaces: 3 }, v.rules).rules.categories.yellow, true); // on top of the ones there
  for (const x of [null, [], 'x', 1, { enabled: 'yes' }, { categories: [] }, { categories: { sc: 1 } }, { drivers: 'VER' }, { drivers: { mode: 'some' } }, { drivers: { list: 'VER' } },
    { drivers: { list: [1] } }, { drivers: { list: ['<script>'] } }, { drivers: { list: Array(31).fill('VER') } }, { minPlaces: 0 }, { minPlaces: 11 }, { minPlaces: 1.5 },
    { delay: -1 }, { delay: 121 }, { delay: NaN }, { delay: '5' }]) {
    const r = validateRules(x);
    assert.equal(r.ok, false, JSON.stringify(x));
    assert.equal(typeof r.error, 'string');
  }
});

test('names that belong to every object do no harm', () => {
  const v = validateRules(JSON.parse('{"__proto__":{"enabled":false},"constructor":1,"categories":{"__proto__":{"sc":false},"constructor":true}}'));
  assert.equal(v.ok, true);
  assert.deepEqual(v.rules, defaultRules());
  assert.equal(matches(defaultRules(), ev('constructor')), false);
  assert.equal(matches(defaultRules(), ev('__proto__')), false);
  assert.equal(matches(null, ev('sc')), false);
  assert.equal(matches({}, null), false);
});
