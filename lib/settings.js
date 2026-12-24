// Settings from the environment. One that can't be used doesn't stop the server and doesn't count as
// something else either: the default is taken, and the log says so.
const wrong = [];
const show = (v) => JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}…` : v);

export function number(name, usual, { min = 0, max = Infinity, env = process.env } = {}) {
  const v = String(env[name] ?? '').trim();
  if (!v) return usual;
  const n = Number(v);
  if (Number.isFinite(n) && n >= min && n <= max) return n;
  wrong.push(`${name}=${show(v)} isn't a number${max === Infinity ? ` of ${min} or more` : ` from ${min} to ${max}`}: ${usual} is used`);
  return usual;
}

// On or off, however it's written.
export function onOff(name, usual, { env = process.env } = {}) {
  const v = String(env[name] ?? '').trim().toLowerCase();
  if (!v) return usual;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  wrong.push(`${name}=${show(v)} is neither on (1) nor off (0): ${usual ? 'on' : 'off'} is used`);
  return usual;
}

// What was wrong since the last time somebody asked, for the log.
export const complaints = () => wrong.splice(0);
