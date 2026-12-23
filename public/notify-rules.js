// Which happenings may alert whom. Pure, shared by the page (in-app alerts, whose rules stay on the
// device) and the server (web push and Discord).

// `driver`: about certain drivers, so the driver filter applies. `on`: on until someone chooses.
export const CATEGORIES = [
  { id: 'sc', label: 'Safety car', severity: 'warn', on: true },
  { id: 'vsc', label: 'Virtual safety car', severity: 'warn', on: true },
  { id: 'red', label: 'Red flag', severity: 'critical', on: true },
  { id: 'yellow', label: 'Yellow flag', severity: 'warn', on: false },
  { id: 'green', label: 'Track clear', severity: 'info', on: false },
  { id: 'session', label: 'Session start and end', severity: 'info', on: true },
  { id: 'pit', label: 'Pit stops', severity: 'info', on: false, driver: true },
  { id: 'position', label: 'Position changes', severity: 'info', on: false, driver: true },
  { id: 'penalty', label: 'Penalties', severity: 'warn', on: false, driver: true },
  { id: 'investigation', label: 'Investigations', severity: 'info', on: false, driver: true },
  { id: 'raceControl', label: 'Other race control messages', severity: 'info', on: false },
];
const IDS = CATEGORIES.map((c) => c.id);
export const MAX_DELAY = 120; // seconds
const MAX_DRIVERS = 30;

export function defaultRules() {
  return {
    enabled: true, categories: Object.fromEntries(CATEGORIES.map((c) => [c.id, c.on])),
    drivers: { mode: 'all', list: [] }, minPlaces: 1,
  };
}

const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const bad = (error) => ({ ok: false, error });

// Rules from outside → { ok: true, rules } with everything filled in, or { ok: false, error }.
// What is left out gets its default, or its value in `base`; what isn't known is ignored. `delay`
// (seconds) is only kept when given: in-app alerts follow the page's own delay.
export function validateRules(input, base = defaultRules()) {
  if (!plain(input)) return bad('The alert rules must be an object.');
  const has = (k) => Object.hasOwn(input, k) && input[k] !== undefined;
  const rules = { enabled: base.enabled, categories: { ...base.categories }, drivers: { mode: base.drivers.mode, list: [...base.drivers.list] }, minPlaces: base.minPlaces };
  if (base.delay !== undefined) rules.delay = base.delay;
  if (has('enabled')) {
    if (typeof input.enabled !== 'boolean') return bad('"enabled" must be true or false.');
    rules.enabled = input.enabled;
  }
  if (has('categories')) {
    if (!plain(input.categories)) return bad('"categories" must be an object.');
    for (const id of IDS) {
      if (!Object.hasOwn(input.categories, id)) continue;
      if (typeof input.categories[id] !== 'boolean') return bad(`The category "${id}" must be true or false.`);
      rules.categories[id] = input.categories[id];
    }
  }
  if (has('drivers')) {
    const d = input.drivers;
    if (!plain(d)) return bad('"drivers" must be an object.');
    if (d.mode !== undefined) {
      if (!['all', 'selected'].includes(d.mode)) return bad('The driver mode must be "all" or "selected".');
      rules.drivers.mode = d.mode;
    }
    if (d.list !== undefined) {
      if (!Array.isArray(d.list) || d.list.length > MAX_DRIVERS) return bad(`The driver list must be a list of at most ${MAX_DRIVERS}.`);
      if (d.list.some((x) => typeof x !== 'string' || !/^[A-Z0-9]{2,4}$/i.test(x))) return bad('Drivers are given by their three-letter code.');
      rules.drivers.list = [...new Set(d.list.map((x) => x.toUpperCase()))];
    }
  }
  if (has('minPlaces')) {
    if (!Number.isInteger(input.minPlaces) || input.minPlaces < 1 || input.minPlaces > 10) return bad('"minPlaces" must be a whole number from 1 to 10.');
    rules.minPlaces = input.minPlaces;
  }
  if (has('delay')) {
    if (!validDelay(input.delay)) return bad(`The delay must be from 0 to ${MAX_DELAY} seconds.`);
    rules.delay = input.delay;
  }
  return { ok: true, rules };
}
export const validDelay = (d) => typeof d === 'number' && Number.isFinite(d) && d >= 0 && d <= MAX_DELAY;

// Does this event pass these rules?
export function matches(rules, event) {
  if (!rules?.enabled || !event || rules.categories?.[event.category] !== true || !IDS.includes(event.category)) return false;
  if (event.category === 'position' && Math.abs(Number(event.data?.places) || 0) < (rules.minPlaces || 1)) return false;
  // The driver filter is for what is about drivers: a safety car is everyone's.
  if (rules.drivers?.mode === 'selected' && event.tlas?.length) return event.tlas.some((t) => rules.drivers.list.includes(t));
  return true;
}
