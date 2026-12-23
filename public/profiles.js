// Dashboard profiles: named arrangements of the page's cards. Pure, shared by the page and the
// server, which keeps them for every device.

// Every card a profile can place. A card that isn't here can't be saved in one.
export const CARD_IDS = [
  'towerCard', 'insCard', 'mapCard', 'teleCard', 'rcCard', 'radioCard', 'weekendCard', 'strategyCard',
  'ins-strategy', 'ins-trace', 'ins-positions', 'ins-pits', 'ins-overtakes', 'ins-battles',
  'ins-pace', 'ins-speeds', 'ins-h2h', 'ins-standings', 'ins-results',
];
export const SIZES = ['auto', 's', 'm', 'l', 'xl'];
const OPTIONS = { density: ['normal', 'compact', 'large'], header: ['full', 'slim'], insights: ['cards', 'tabs'] };
export const MAX_COLS = 5;
export const MAX_NAME = 40;
export const MAX_PROFILES = 50;
export const MAX_FILE = 64 * 1024; // bytes of an export file
const known = new Set(CARD_IDS);
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const copy = (x) => JSON.parse(JSON.stringify(x));

// Only what a layout shows is listed here; the other cards are added to it, hidden, because a card
// without a place can't be brought back.
function grid(cols, widths, size = {}) {
  return complete({ cols, hidden: [], widths, size });
}
function complete(g) {
  const missing = CARD_IDS.filter((id) => !g.cols.flat().includes(id));
  const cols = g.cols.map((c) => [...c]);
  cols[cols.length - 1].push(...missing);
  return { ...g, cols, hidden: [...g.hidden, ...missing] };
}

const BUILTIN = {
  // From across the room: the order, the track and what race control says.
  tv: {
    name: 'TV', options: { density: 'large', header: 'slim', insights: 'cards' },
    wide: grid([['towerCard'], ['mapCard', 'rcCard']], [3, 2], { mapCard: 'm', rcCard: 'm' }),
    narrow: grid([['towerCard', 'mapCard', 'rcCard']], [1]),
  },
  // Everything a pit wall looks at during a race, close together.
  engineer: {
    name: 'Race Engineer', options: { density: 'compact', header: 'full', insights: 'cards' },
    wide: grid([['towerCard', 'ins-battles'], ['ins-strategy', 'ins-trace', 'ins-pace', 'ins-pits'], ['mapCard', 'teleCard', 'rcCard', 'radioCard']], [3, 3, 2]),
    narrow: grid([['towerCard', 'ins-strategy', 'ins-battles', 'ins-trace', 'ins-pace', 'ins-pits', 'teleCard', 'rcCard', 'radioCard', 'mapCard']], [1]),
  },
  quali: {
    name: 'Qualifying', options: { density: 'normal', header: 'full', insights: 'cards' },
    wide: grid([['towerCard', 'ins-h2h'], ['mapCard', 'teleCard', 'ins-speeds', 'rcCard']], [3, 2]),
    narrow: grid([['towerCard', 'ins-h2h', 'mapCard', 'teleCard', 'ins-speeds', 'rcCard']], [1]),
  },
  // One hand, small screen: the insights share one card.
  mobile: {
    name: 'Mobile', options: { density: 'compact', header: 'slim', insights: 'tabs' },
    wide: grid([['towerCard', 'insCard'], ['mapCard', 'rcCard', 'radioCard', 'weekendCard']], [3, 2]),
    narrow: grid([['towerCard', 'insCard', 'mapCard', 'rcCard', 'radioCard', 'weekendCard']], [1], { mapCard: 's' }),
  },
  // Everything there is, as a place to start arranging from.
  custom: {
    name: 'Custom', options: { density: 'normal', header: 'full', insights: 'cards' },
    wide: grid([['towerCard', 'ins-strategy', 'ins-trace', 'ins-positions', 'ins-battles', 'ins-h2h', 'ins-pace'],
      ['mapCard', 'teleCard', 'rcCard', 'radioCard', 'ins-pits', 'ins-overtakes', 'ins-speeds', 'ins-standings', 'ins-results', 'weekendCard']], [3, 2]),
    narrow: grid([['towerCard', 'mapCard', 'teleCard', 'rcCard', 'radioCard', 'ins-strategy', 'ins-battles', 'ins-trace', 'ins-positions', 'ins-pits',
      'ins-overtakes', 'ins-pace', 'ins-h2h', 'ins-speeds', 'ins-standings', 'ins-results', 'weekendCard']], [1]),
  },
};
export const BASES = Object.keys(BUILTIN);
export const isBuiltin = (id) => BASES.includes(id);

export function builtinProfile(id) {
  if (!isBuiltin(id)) return null;
  const { name, options, wide, narrow } = BUILTIN[id];
  return copy({ id, name, builtin: true, base: id, changed: false, layout: { wide, narrow }, options });
}
export const builtinProfiles = () => BASES.map(builtinProfile);

export function cleanName(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim() : '';
}

const bad = (error) => ({ ok: false, error });
function checkGrid(g, where, notes) {
  if (!plain(g)) return bad(`The ${where} layout is missing or isn't an object.`);
  if (!Array.isArray(g.cols) || !g.cols.length || g.cols.length > MAX_COLS || g.cols.some((c) => !Array.isArray(c))) return bad(`The ${where} layout needs 1 to ${MAX_COLS} columns, each a list of cards.`);
  const all = [...g.cols.flat(), ...(g.hidden === undefined ? [] : Array.isArray(g.hidden) ? g.hidden : [null])];
  if (all.length > 500 || all.some((id) => typeof id !== 'string')) return bad(`The cards in the ${where} layout must be given by name.`);
  const unknown = [...new Set(all.filter((id) => !known.has(id)))];
  if (unknown.length) notes.push(`${unknown.length === 1 ? 'A card' : `${unknown.length} cards`} this version doesn't have ${unknown.length === 1 ? 'was' : 'were'} left out of the ${where} layout: ${unknown.slice(0, 5).map((x) => cleanName(x)).join(', ')}.`);
  const seen = new Set();
  const cols = g.cols.map((c) => c.filter((id) => known.has(id) && !seen.has(id) && seen.add(id)));
  const hidden = [...new Set((g.hidden || []).filter((id) => seen.has(id)))];
  let widths = cols.map(() => 1);
  if (g.widths !== undefined) {
    if (!Array.isArray(g.widths) || g.widths.some((w) => !Number.isInteger(w) || w < 1 || w > 4)) return bad(`Column widths in the ${where} layout must be whole numbers from 1 to 4.`);
    widths = cols.map((_, i) => g.widths[i] ?? 1);
  }
  const size = {};
  if (g.size !== undefined) {
    if (!plain(g.size)) return bad(`Card sizes in the ${where} layout must be an object.`);
    for (const id of CARD_IDS) {
      if (!Object.hasOwn(g.size, id)) continue;
      if (!SIZES.includes(g.size[id])) return bad(`Card sizes must be one of ${SIZES.join(', ')}.`);
      if (g.size[id] !== 'auto') size[id] = g.size[id];
    }
  }
  return { ok: true, grid: complete({ cols, hidden, widths, size }) };
}

// A profile from outside → { ok: true, profile, notes } holding only what belongs in one, or
// { ok: false, error }. The id is whoever keeps it to decide. Cards the layout doesn't mention
// (added in a later version, say) are placed at the end, hidden.
export function validateProfile(input) {
  if (!plain(input)) return bad('The profile must be an object.');
  const name = cleanName(input.name);
  if (!name) return bad('The profile needs a name.');
  const base = input.base === undefined ? 'custom' : input.base;
  if (typeof base !== 'string' || !isBuiltin(base)) return bad(`"base" must be one of ${BASES.join(', ')}.`);
  if (!plain(input.layout)) return bad('The profile has no layout.');
  const notes = [];
  const wide = checkGrid(input.layout.wide, 'wide', notes);
  if (!wide.ok) return wide;
  const narrow = checkGrid(input.layout.narrow, 'narrow', notes);
  if (!narrow.ok) return narrow;
  const options = { ...BUILTIN[base].options };
  if (input.options !== undefined) {
    if (!plain(input.options)) return bad('"options" must be an object.');
    for (const [k, allowed] of Object.entries(OPTIONS)) {
      if (!Object.hasOwn(input.options, k)) continue;
      if (!allowed.includes(input.options[k])) return bad(`"${k}" must be one of ${allowed.join(', ')}.`);
      options[k] = input.options[k];
    }
  }
  return { ok: true, notes, profile: { name, base, layout: { wide: wide.grid, narrow: narrow.grid }, options } };
}

// The same arrangement (whatever it's called)?
export const sameSetup = (a, b) => JSON.stringify([a.layout, a.options]) === JSON.stringify([b.layout, b.options]);

// ---------- files ----------
export function exportProfile(p) {
  return { f1live: 'profile', version: 1, profile: copy({ name: p.name, base: p.base, layout: p.layout, options: p.options }) };
}
// The text or the parsed contents of an export file → as validateProfile.
export function importProfile(file) {
  if (typeof file === 'string') {
    if (new TextEncoder().encode(file).length > MAX_FILE) return bad('This file is too big to be a profile.');
    try { file = JSON.parse(file); } catch { return bad('This file isn\'t a profile: it can\'t be read as JSON.'); }
  }
  if (!plain(file) || file.f1live !== 'profile') return bad('This file isn\'t an F1Live profile.');
  if (file.version !== 1) return bad('This profile was made by a newer version of F1Live.');
  return validateProfile(file.profile);
}
