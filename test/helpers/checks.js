// TEST ONLY. What several test files check the same way.
import assert from 'node:assert/strict';

// Every number anywhere in `x` is a real one (JSON turns NaN and Infinity into null, so ask before that).
export function assertFinite(x, where = 'result') {
  if (typeof x === 'number') assert.ok(Number.isFinite(x), `${where} is ${x}`);
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) assertFinite(v, `${where}.${k}`);
}

export const secsOf = (v) => {
  const m = /^(?:(\d+):)?(\d+(?:\.\d+)?)$/.exec(String(v ?? '').trim());
  return m ? Number(m[1] || 0) * 60 + Number(m[2]) : null;
};
export const median = (a) => {
  const s = [...a].sort((x, y) => x - y), n = s.length;
  return n ? (s[(n - 1) >> 1] + s[n >> 1]) / 2 : null;
};

// The strategy result's own promises: the contract's fields, the three words, no loose numbers.
export function assertStrategy(r, { lap, total } = {}) {
  assertFinite(r);
  assert.equal(typeof r.ok, 'boolean');
  for (const k of ['stints', 'plans', 'undercut', 'overcut', 'inputs', 'assumptions', 'limitations']) assert.ok(Array.isArray(r[k]), k);
  if (!r.ok) { assert.ok(typeof r.reason === 'string' && r.reason.length > 5, 'a refusal says why'); return; }
  assert.ok(['low', 'medium', 'high'].includes(r.confidence.level));
  assert.ok(r.confidence.reasons.length > 0 && r.assumptions.length > 0 && r.limitations.length > 0);
  assert.ok(r.inputs.length > 0);
  for (const i of r.inputs) assert.ok(['measured', 'derived', 'estimate'].includes(i.kind), `${i.label}: ${i.kind}`);
  assert.ok(r.plans.length > 0);
  for (const p of r.plans) {
    assert.ok(p.delta >= 0 && p.stops.every((s) => s.compound && Number.isInteger(s.lap)), JSON.stringify(p));
    if (lap != null) for (const s of p.stops) assert.ok(s.lap >= lap && s.lap < total, `stop on lap ${s.lap}, now ${lap} of ${total}`);
    if (p.position) assert.ok(p.position.low <= p.position.est && p.position.est <= p.position.high, JSON.stringify(p.position));
  }
  assert.ok(r.plans.some((p) => p.delta === 0), 'the best plan is 0 behind itself');
  if (r.window) assert.ok(r.window.from <= r.window.best && r.window.best <= r.window.to, JSON.stringify(r.window));
  for (const c of Object.values(r.model.compounds)) assert.ok(['session', 'assumed'].includes(c.source));
}

// Does the server have this address yet? Its static files answer an unknown one with this 404.
export async function missing(server, target) {
  const r = await server.api(target);
  return r.status === 404 && r.body?.error === 'not found' ? `${target.split('?')[0]} isn't in this build yet` : false;
}
export async function optional(spec, name) {
  try { return await import(spec); }
  catch (e) { if (e.code === 'ERR_MODULE_NOT_FOUND' && e.message.includes(name)) return null; throw e; }
}
