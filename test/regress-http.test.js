// The HTTP side of the real server, started once with a secret, a token, a list of names and a few
// saved sessions, with every outside address refusing.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startFake, startServer, tempDir, removeDir, until } from './helpers/run.js';
import { sessionInfo, sessionState } from './helpers/fixtures.js';

const SECRET = 'test-secret-0123456789', WRONG = 'test-secret-0123456780';
// A token that is only a token in shape, good until 2100.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (o) => `${b64({ alg: 'none' })}.${b64(o)}.${'c2lnbmF0dXJl'}`;
const F1_SESSION = jwt({ exp: 4102444800, hidden: 'TESTSESSION' });
const TOKEN = jwt({ exp: 4102444800, SessionId: F1_SESSION }), TOKEN2 = jwt({ exp: 4102448400, n: 2 });
const START = Date.parse('2025-05-04T13:00:00Z');
const ID = '2025/R05 - Testville/R';
const secret = { 'X-F1Live-Secret': SECRET };

let s, dataDir, jolpica, f1;
before(async () => {
  dataDir = tempDir();
  const put = (id, files) => { const d = path.join(dataDir, 'sessions', ...id.split('/')); fs.mkdirSync(d, { recursive: true }); for (const [f, b] of Object.entries(files)) fs.writeFileSync(path.join(d, f), typeof b === 'string' ? b : JSON.stringify(b)); };
  put(ID, {
    'info.json': { key: 'k', year: 2025, round: 5, circuit: 'Testville', code: 'R', name: 'Race', start: new Date(START).toISOString(), savedAt: '2025-05-04T16:00:00.000Z' },
    'state.json': sessionState({ start: START, status: 'Finalised' }), 'history.json': { key: 'k', entries: [{ t: START, k: 'ts', status: '4' }] },
  });
  // As the first versions saved it: hardly any info, no speed traps, no overtakes.
  put('2024/R01 - Oldtown/Q', { 'info.json': { name: 'Qualifying' }, 'state.json': { SessionInfo: { Name: 'Qualifying', Type: 'Qualifying' } }, 'history.json': {} });
  put('2024/R02 - Halftown/R', { 'info.json': '{"na', 'state.json': '' });
  fs.writeFileSync(path.join(dataDir, 'f1tv-token.txt'), TOKEN);
  // Kept from before this start, by a version that knew no history file.
  fs.writeFileSync(path.join(dataDir, 'last-session.json'), JSON.stringify({ ...sessionState({ start: START - 86400000, name: 'Qualifying', status: 'Finalised' }) }));
  jolpica = await startFake('jolpica');
  f1 = await startFake('archive', { FAKE_YEAR: '2025' });
  s = await startServer({ dataDir, env: { F1LIVE_SECRET: SECRET, ALLOWED_HOSTS: 'f1.example.com', JOLPICA_URL: jolpica.url, LIVETIMING_STATIC_URL: f1.url } });
});
after(async () => { await s?.close(); await jolpica?.close(); await f1?.close(); removeDir(dataDir); });

const noSecrets = (text, where) => { for (const x of [TOKEN, TOKEN2, F1_SESSION, SECRET, 'TESTSESSION', b64({ exp: 4102444800, hidden: 'TESTSESSION' })]) assert.ok(!text.includes(x), `${where} gives away ${x.slice(0, 20)}…`); };

test('the page: versioned files, compressed, checked with an ETag, with the security headers', async () => {
  const r = await s.request('/', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-encoding'], 'gzip');
  assert.equal(r.headers['cache-control'], 'no-cache');
  assert.match(r.headers['content-security-policy'], /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal((await s.request('/', { headers: { 'If-None-Match': r.headers.etag } })).status, 304);
  const html = (await s.request('/index.html')).text;
  const app = /src="(app\.js\?v=\w+)"/.exec(html)[1];
  const js = await s.request(`/${app}`);
  assert.match(js.headers['content-type'], /javascript/);
  assert.match(js.headers['cache-control'], /immutable/);
  assert.match(js.text, /from '\.\/merge\.js\?v=\w+'/);
  assert.ok(!js.text.includes('__F1LIVE_BUILD__'));
  assert.equal((await s.request('/app.js?v=old')).headers['cache-control'], 'no-cache');
});

test('files outside public/ can\'t be read, however the path is written', async () => {
  for (const p of ['/../server.js', '/..%2fserver.js', '/%2e%2e/server.js', '/%2e%2e%2f%2e%2e%2fetc/passwd', '/..%5cserver.js', '/public/../../server.js', '/app.js/../../server.js', '//etc/passwd', '/.%2e/package.json', '/app.js%00.html', '/../public-other/x']) {
    const r = await s.request(p);
    assert.ok([400, 403, 404].includes(r.status) || r.text.includes('<!doctype html>') || r.text.includes('<!DOCTYPE html>'), `${p}: ${r.status}`);
    assert.ok(!/node:http|root:x|f1-home-dashboard/.test(r.text), p);
  }
  for (const p of ['/%', '/%zz', '/%e0%a4%a']) assert.equal((await s.request(p)).status, 400, p);
  assert.equal((await s.request('/nothing-here.js')).status, 404);
  assert.equal((await s.request('/test/fake-hub.js')).status, 404);
  assert.ok(s.running);
});

test('only the names it is reached at; the security headers are on refusals too', async () => {
  for (const [host, status] of [['f1.example.com', 200], ['evil.example.org', 421], ['127.0.0.1', 200], ['dash.home.arpa', 200]]) {
    const r = await s.request('/api/status', { headers: { Host: host } });
    assert.equal(r.status, status, host);
    assert.ok(r.headers['content-security-policy']);
  }
});

test('changes from another website are refused, whatever the method and address', async () => {
  for (const [method, p] of [['POST', '/api/token'], ['DELETE', '/api/token'], ['POST', '/api/seen'], ['POST', '/api/import'], ['DELETE', '/api/import'], ['PUT', '/api/anything']]) {
    const r = await s.api(p, { method, body: {}, headers: { Origin: 'https://evil.example.org', ...secret } });
    assert.equal(r.status, 403, `${method} ${p}`);
  }
});

test('the token needs the secret to change, and the right one', async () => {
  const file = path.join(dataDir, 'f1tv-token.txt');
  for (const headers of [{}, { 'X-F1Live-Secret': WRONG }, { 'X-F1Live-Secret': '' }, { 'X-F1Live-Secret': `${SECRET}x` }]) {
    for (const [method, p, body] of [['POST', '/api/token', { token: TOKEN2 }], ['DELETE', '/api/token'], ['POST', '/api/token/renew', {}]]) {
      const r = await s.api(p, { method, body, headers });
      assert.equal(r.status, 401, `${method} ${p}`);
      assert.equal(r.body.needSecret, true);
    }
  }
  assert.equal(fs.readFileSync(file, 'utf8'), TOKEN, 'untouched');
  assert.equal((await s.api('/api/token', { body: { token: 'not a token' }, headers: secret })).status, 400);
  const ok = await s.api('/api/token', { body: { token: TOKEN2, source: 'auto' }, headers: secret });
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.token.present, ok.body.token.source, ok.body.secretConfigured], [true, 'auto', true]);
  assert.equal(fs.readFileSync(file, 'utf8'), TOKEN2);
  assert.equal((await s.api('/api/token', { method: 'DELETE', headers: secret })).body.token.present, false);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await s.api('/api/token/health')).status, 503);
  assert.equal((await s.request('/api/token', { method: 'POST', headers: secret, body: TOKEN })).status, 200, 'pasted as plain text');
  assert.equal(fs.statSync(file).mode & 0o077, 0, 'only for the owner');
  assert.equal((await s.api('/api/token/health')).status, 200);
});

test('the token, the F1 session in it and the secret are in no answer and not in the log', async () => {
  const st = await s.stream();
  await st.wait((e) => e.event === 'init');
  noSecrets(JSON.stringify(st.events), 'the stream');
  st.close();
  await s.api('/api/token/renew', { method: 'POST', body: {}, headers: secret }); // fails: F1 isn't there
  for (const p of ['/', '/healthz', '/api/status', '/api/state', '/api/token/health', '/api/token', '/api/sessions', `/api/session?id=${encodeURIComponent(ID)}`, '/api/schedule', '/api/seen', '/api/import/status', '/f1tv-token.txt', '/data/f1tv-token.txt']) {
    const r = await s.request(p);
    noSecrets(r.text + JSON.stringify(r.headers), p);
  }
  noSecrets(s.log, 'the log');
});

test('methods: what isn\'t offered is refused and changes nothing', async () => {
  assert.equal((await s.api('/api/import', { method: 'PUT', body: {} })).status, 405);
  assert.equal((await s.api('/api/token', { method: 'PUT', body: { token: TOKEN2 }, headers: secret })).status, 404);
  assert.equal((await s.api('/api/token')).status, 404, 'the token can\'t be read');
  const head = await s.request('/api/status', { method: 'HEAD' });
  assert.deepEqual([head.status, head.text], [200, '']);
});

test('bodies: wrong type, wrong shape and odd JSON are answered, not crashed on', async () => {
  assert.equal((await s.request('/api/seen', { method: 'POST', body: '{"ids":[]}' })).status, 415);
  assert.equal((await s.request('/api/seen', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"ids":[]}' })).status, 415);
  for (const body of ['[]', '{"ids":5}', '{"ids":{"length":3}}']) assert.equal((await s.api('/api/seen', { method: 'POST', body })).status, 400, body);
  const before = (await s.api('/api/seen')).body;
  for (const body of ['', 'null', '{', '['.repeat(20000)]) assert.ok((await s.api('/api/seen', { method: 'POST', body })).status < 500, body.slice(0, 20));
  assert.deepEqual((await s.api('/api/seen')).body, before);
  for (const body of ['', 'null', '{"year":"2025","paths":["x"]}', '{"year":1999,"paths":["x"]}', '{"year":2025,"paths":[]}', '{"year":2025,"paths":"x"}']) assert.equal((await s.api('/api/import', { method: 'POST', body })).status, 400, body);
  assert.ok(s.running);
});

test('a body over 64 kB is refused as too large', async () => {
    const r = await s.api('/api/token', { body: { token: 'x'.repeat(70000) }, headers: secret });
    assert.equal(r.status, 413);
  });

test('watched sessions: only ones that are saved here, kept over the years, sent to every device', async () => {
  const st = await s.stream();
  const r = await s.api('/api/seen', { body: { ids: [ID, 'made/up/session', 5, '__proto__', 'constructor', '../../x'] } });
  assert.deepEqual(r.body, { [ID]: 1 });
  assert.deepEqual((await st.wait((e) => e.event === 'seen')).data, { [ID]: 1 });
  st.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'seen.json'), 'utf8')), { [ID]: 1 });
});

test('saved sessions: listed newest first, also those from old versions; broken ones are left out', async () => {
  const { body } = await s.api('/api/sessions');
  assert.deepEqual(body.map((x) => x.id), [ID, '2025/R05 - Testville/Q', '2024/R01 - Oldtown/Q'], 'Q is the session kept from before this start');
  const one = await s.api(`/api/session?id=${encodeURIComponent(ID)}`);
  assert.equal(one.body.state.SessionInfo.Name, 'Race');
  assert.equal((await s.api(`/api/session?id=${encodeURIComponent('2024/R01 - Oldtown/Q')}`)).status, 200);
  assert.equal((await s.api(`/api/summary?id=${encodeURIComponent(ID)}`)).body.sc, 1);
  assert.deepEqual((await s.api(`/api/summary?id=${encodeURIComponent('2024/R01 - Oldtown/Q')}`)).body, {});
});

test('session ids that lead elsewhere, or nowhere, are 404 on every address that takes one', async () => {
  for (const id of ['', '../../../etc', '2025/../../f1tv-token.txt', '..%2f..%2fx', '2025/R05 - Testville/Nope', '2024/R02 - Halftown/R', 'a/b/c\0']) {
    for (const p of ['/api/session', '/api/summary', '/api/replay']) {
      const r = await s.api(`${p}?id=${encodeURIComponent(id)}`);
      assert.equal(r.status, 404, `${p} ${id}`);
      assert.equal(typeof r.body.error, 'string');
      assert.ok(!r.text.includes(dataDir), `${p} ${id} tells where the data is: ${r.text}`);
    }
  }
  assert.match((await s.api(`/api/replay?id=${encodeURIComponent(ID)}`)).body.error, /no recording/);
});

test('radio clips: only .mp3 files of the archive', async () => {
  for (const p of ['', '../x.mp3', '2025/../../x.mp3', '2025/a/b.txt', 'http://evil/x.mp3', '2025//x.mp3', '2025/x.mp3?y']) assert.equal((await s.request(`/api/radio?p=${encodeURIComponent(p)}`)).status, 404, p);
});

test('results and seasons: bad years and rounds are refused, the rest comes from Jolpica', async () => {
  const y = new Date().getUTCFullYear();
  for (const q of ['year=1949&round=1', `year=${y + 2}&round=1`, 'year=2025&round=0', 'year=2025&round=31', 'year=2025&round=1/../2', 'year=20x5&round=1', 'round=1']) assert.equal((await s.api(`/api/results?${q}`)).status, 400, q);
  assert.equal((await s.api('/api/season?year=abcd')).status, 400);
  const r = await s.api(`/api/results?year=${y}&round=1`);
  assert.equal(r.body.rows.length, 20);
  assert.deepEqual([r.body.rows[0].pos, r.body.rows[0].points, r.body.rows[19].posText], [1, 25, 'R']);
  assert.equal((await s.api('/api/season')).body.races.length, 22);
  assert.equal((await s.api('/api/standings')).body.drivers.length, 20);
});

test('the calendar feed over HTTP', async () => {
  const r = await s.request('/calendar.ics?main=1&alarm=9999', { headers: { Host: 'f1.example.com' } });
  assert.match(r.headers['content-type'], /text\/calendar/);
  assert.equal(r.text.match(/BEGIN:VEVENT/g).length, 22 + 6, 'races, and the sprints of every fourth round');
  assert.match(r.text, /TRIGGER:-PT240M/);
  assert.match(r.text, /URL:https:\/\/f1\.example\.com\//);
});

test('an alarm of half a minute doesn\'t break the calendar', async () => {
    const r = await s.request('/calendar.ics?alarm=0.5');
    for (const t of r.text.match(/TRIGGER:.*/g) || []) assert.match(t, /^TRIGGER:-PT\d+M\r?$/);
  });

test('import: anyone may add a session that isn\'t here; replacing one needs the secret', async () => {
  assert.equal((await s.api('/api/import?year=2018')).status, 400);
  assert.equal((await s.api('/api/import?year=2025')).status, 502, 'F1 wants a valid token');
  assert.equal((await s.api('/api/token', { body: { token: 'good.token.sig' }, headers: secret })).status, 200);
  const list = (await s.api('/api/import?year=2025')).body.sessions;
  const [here, not] = list.filter((x) => x.code === 'R');
  const d = path.join(dataDir, 'sessions', '2025', 'R01 - Melbourne', 'R');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'info.json'), JSON.stringify({ key: `${here.path}|Race|x`, code: 'R', name: 'Race', start: here.start }));
  const r = await s.api('/api/import', { body: { year: 2025, paths: [here.path] } });
  assert.deepEqual([r.status, r.body.needSecret], [401, true]);
  assert.deepEqual((await s.api('/api/import/status')).body.queued, []);
  const add = await s.api('/api/import', { body: { year: 2025, paths: [not.path] } });
  assert.equal(add.status, 202);
  assert.equal(add.body.active, true);
  await s.api('/api/import', { method: 'DELETE' });
  assert.deepEqual((await until(async () => { const j = (await s.api('/api/import/status')).body; return !j.active && j; }, { ms: 20000, what: 'the import to stop' })).finished.map((x) => x.error), ['stopped']);
  assert.ok(!fs.existsSync(path.join(dataDir, 'sessions', '2025', 'R03 - Las Vegas')), 'nothing half-done is kept');
});

test('a circuit that is no number never becomes a file or a request', async () => {
  for (const q of ['key=../../x&year=2025', 'key=63&year=../x', 'key=&year=2025', 'key=999999&year=2025']) assert.equal((await s.api(`/api/circuit?${q}`)).status, 404, q);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'circuits')), []);
});
