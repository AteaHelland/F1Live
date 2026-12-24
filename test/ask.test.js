// "Too many requests" is waited out once, and never more than once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ask, waitOf, TOO_MANY } from '../public/ask.js';

function server(...answers) {
  const calls = [], slept = [];
  const get = async (url, opts) => { calls.push([url, opts]); const [status, after, body = '{}'] = answers[Math.min(calls.length, answers.length) - 1]; return new Response(body, { status, headers: after == null ? {} : { 'Retry-After': after } }); };
  return { calls, slept, how: { get, sleep: async (ms) => { slept.push(ms); } } };
}

test('an ordinary answer, or another error, is passed on as it is', async () => {
  for (const status of [200, 404, 503]) {
    const s = server([status, null, '{"a":1}']);
    const res = await ask('api/x', { method: 'POST' }, s.how);
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), { a: 1 });
    assert.deepEqual([s.calls.length, s.slept.length], [1, 0]);
  }
});
test('a 429 waits for Retry-After and asks the same once more', async () => {
  const s = server([429, '4'], [200, null, '{"ok":true}']);
  const res = await ask('api/x', { method: 'POST', body: 'b' }, s.how);
  assert.deepEqual(await res.json(), { ok: true });
  assert.deepEqual(s.calls[1], s.calls[0]);
  assert.ok(s.slept.length === 1 && s.slept[0] >= 4000 && s.slept[0] < 5000, String(s.slept));
});
test('still a 429: a plain message, whatever the body was, and no third time', async () => {
  const s = server([429, '1', '<html>busy</html>']);
  const res = await ask('api/x', undefined, s.how);
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { error: TOO_MANY });
  assert.equal(s.calls.length, 2);
});
test('told to wait for minutes, it doesn\'t', async () => {
  const s = server([429, '600']);
  assert.equal((await ask('api/x', undefined, s.how)).status, 429);
  assert.deepEqual([s.calls.length, s.slept.length], [1, 0]);
});
test('Retry-After as seconds, as a date, or missing', () => {
  const now = Date.UTC(2026, 5, 1, 12);
  assert.equal(waitOf('7', now), 7);
  assert.equal(waitOf(new Date(now + 9000).toUTCString(), now), 9);
  assert.equal(waitOf(new Date(now - 9000).toUTCString(), now), 0);
  assert.equal(waitOf(null, now), 2);
});

test('the server\'s own sentence is passed on, and ours when it sent none', async () => {
  const busy = (body) => async () => new Response(body, { status: 429, headers: { 'Retry-After': '1' } });
  const said = async (body) => (await (await ask('/x', {}, { get: busy(body), sleep: async () => {} })).json()).error;
  assert.equal(await said('{"error":"Too many wrong secrets. Try again in 40 seconds."}'), 'Too many wrong secrets. Try again in 40 seconds.');
  for (const body of ['', '<html>', '{}', '{"error":""}', '{"error":7}', 'null']) assert.equal(await said(body), TOO_MANY);
});
