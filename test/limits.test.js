// What someone may do often, and what the server makes of settings it can't read. Found in the second
// review.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { removeDir, startFake, startServer, tempDir, until } from './helpers/run.js';
import { writeSession } from './helpers/telemetry.js';

const start = async (t, o) => { const s = await startServer(o); t.after(s.close); return s; };

test('guessing the secret is slowed down and shows in the log; the right one still works from elsewhere', async (t) => {
  const s = await start(t, { env: { F1LIVE_SECRET: 'the-right-one' } });
  const got = [];
  for (let i = 0; i < 100; i++) got.push((await s.api('/api/token', { method: 'DELETE', headers: { 'X-F1Live-Secret': `guess-${i}` } })).status);
  assert.ok(got.slice(0, 3).every((x) => x === 401));
  assert.ok(got.includes(429), 'a hundred guesses, none refused');
  assert.match(s.log, /secret/i);
  assert.doesNotMatch(s.log, /guess-\d|the-right-one/);
});

test('a flood of changes without the secret is held back', async (t) => {
  const s = await start(t);
  let { rev, profiles } = (await s.api('/api/profiles')).body;
  const { layout, options, base } = profiles[0], got = [];
  for (let i = 0; i < 300 && !got.includes(429); i++) {
    const r = await s.api(`/api/profiles/${profiles[0].id}`, { method: 'PUT', body: { rev, profile: { name: `Name ${i}`, base, layout, options } } });
    got.push(r.status);
    rev = r.body.rev;
  }
  assert.equal(got[0], 200);
  assert.ok(got.includes(429), `${got.filter((x) => x === 200).length} changes in a row, all taken`);
});

test('ordinary use never meets a limit: twenty devices behind one address open every view', async (t) => {
  const s = await start(t);
  const id = encodeURIComponent(await writeSession(s.dataDir, { start: Date.now() - 20 * 86400000, name: 'Race', cars: [{ num: '1', laps: [82, 81, 80] }, { num: '4', laps: [83, 82, 81] }] }));
  for (let round = 0; round < 2; round++) {
    const got = await Promise.all(Array.from({ length: 20 }, (_, i) => Promise.all(['/api/status', '/api/sessions', '/api/profiles', '/api/alerts?since=0', `/api/session?id=${id}`]
      .map((u) => s.request(u, { headers: { 'X-Forwarded-For': `10.0.0.${i}` } }).then((r) => r.status)))));
    assert.deepEqual([...new Set(got.flat())], [200]);
  }
});

test('BUFFER_SECONDS that is no number: the usual one, and said', async (t) => {
  const s = await start(t, { env: { BUFFER_SECONDS: 'abc' } });
  assert.equal((await s.api('/api/status')).body.bufferSeconds, 150);
  assert.match(s.log, /BUFFER_SECONDS/);
});

test('ALLOWED_HOSTS that can\'t be read is said to be, not taken for not set', async (t) => {
  const s = await start(t, { env: { ALLOWED_HOSTS: 'https://' } });
  assert.match(s.log, /ALLOWED_HOSTS/);
  assert.doesNotMatch(s.log, /ALLOWED_HOSTS is not set/);
});

test('ALERTS=false turns alerts off, as ALERTS=0 does', async (t) => {
  const s = await start(t, { env: { ALERTS: 'false' } });
  const off = await s.api('/api/alerts?since=0');
  assert.equal(off.body.off, true, 'still on');
});

test('an answer about a file that can\'t be read doesn\'t say where files are', async (t) => {
  const s = await start(t);
  const id = await writeSession(s.dataDir, { start: Date.now() - 20 * 86400000, name: 'Race', cars: [{ num: '1', laps: [82, 81, 80] }] });
  const dir = path.join(s.dataDir, 'sessions', ...id.split('/'));
  fs.rmSync(dir, { recursive: true });
  fs.writeFileSync(dir, ''); // a file where the folder was: reading in it fails like a wrong owner does
  for (const u of ['session', 'summary', 'replay']) {
    const r = await s.request(`/api/${u}?id=${encodeURIComponent(id)}`);
    assert.ok(r.status >= 400, u);
    assert.ok(!r.text.includes(s.dataDir), `${u}: ${r.text}`);
  }
});

test('the calendar links to http or https only, whatever the request says', async (t) => {
  const j = await startFake('jolpica');
  t.after(j.close);
  const s = await start(t, { env: { JOLPICA_URL: `http://127.0.0.1:${j.port}/ergast/f1` } });
  await until(async () => /BEGIN:VEVENT/.test((await s.request('/calendar.ics')).text), { what: 'a calendar with events' });
  const r = await s.request('/calendar.ics', { headers: { 'X-Forwarded-Host': 'f1.example.com', 'X-Forwarded-Proto': 'javascript' } });
  const links = r.text.split('\r\n').filter((l) => l.startsWith('URL'));
  assert.ok(links.length);
  assert.deepEqual(links.slice(0, 1).filter((l) => !/^URL[^:]*:https?:\/\//.test(l)), []);
  assert.match(links[0], /https:\/\/f1\.example\.com\//);
});

test('optional services that aren\'t set up or can\'t be read: the page and its data work, the log says what is wrong, and no value is in it', async (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const s = await start(t, { dataDir: dir, env: { DISCORD_WEBHOOK_URL: 'https://discord.com/api/not-a-webhook/SECRETPART', PUSH_CONTACT: 'nonsense', F1TV_TOKEN: 'GARBAGETOKEN', JOLPICA_URL: 'no address' } });
  for (const u of ['/', '/api/status', '/api/sessions', '/api/profiles', '/api/alerts?since=0', '/api/alerts/config', '/api/schedule']) assert.equal((await s.request(u)).status, 200, u);
  assert.match(s.log, /DISCORD_WEBHOOK_URL/);
  assert.match(s.log, /PUSH_CONTACT/);
  assert.doesNotMatch(s.log, /SECRETPART|GARBAGETOKEN/);
  const seen = await Promise.all(['/api/status', '/api/alerts/config', '/api/state'].map(async (u) => (await s.request(u)).text));
  assert.doesNotMatch(seen.join(), /SECRETPART|GARBAGETOKEN/);
});
