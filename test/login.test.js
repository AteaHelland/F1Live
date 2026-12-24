// The sign-in container's program (login/login.mjs), with a stand-in for Playwright: does it start a
// browser at all, and what does it say when it doesn't know where the token should go?
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const LOGIN = new URL('../login/', import.meta.url);
const freePort = () => new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function start(t, env) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'f1live-login-')), port = await freePort(), browser = path.join(dir, 'browser-started');
  await fs.copyFile(new URL('login.mjs', LOGIN), path.join(dir, 'login.mjs'));
  await fs.mkdir(path.join(dir, 'node_modules/playwright'), { recursive: true });
  await fs.writeFile(path.join(dir, 'node_modules/playwright/package.json'), '{"name":"playwright","type":"module","exports":"./index.js"}');
  await fs.writeFile(path.join(dir, 'node_modules/playwright/index.js'),
    `import fs from 'node:fs'; export const chromium = { async launchPersistentContext() { fs.writeFileSync(${JSON.stringify(browser)}, ''); throw new Error('stand-in'); } };`);
  const child = spawn(process.execPath, ['login.mjs'], { cwd: dir, env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: path.join(dir, 'data'), F1_EMAIL: 'test@example.com', F1_PASSWORD: 'x', F1LIVE_SECRET: 's', ...env } });
  let log = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { log += d; });
  t.after(async () => { child.kill('SIGKILL'); await fs.rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  let res;
  for (let i = 0; i < 100 && !res; i++) { await new Promise((r) => setTimeout(r, 50)); if (/startup/.test(log)) res = await fetch(`${base}/status`).catch(() => null); }
  assert.ok(res, `didn't start: ${log}`);
  return { base, log: () => log, code: res.status, status: await res.json(), started: () => fs.access(browser).then(() => true, () => false) };
}

for (const [what, DASHBOARD_URL] of [['missing', undefined], ['empty', ''], ['no address', '<server-ip>:3080'], ['not http', 'ftp://192.0.2.1']]) {
  test(`sign-in container: DASHBOARD_URL ${what}: no sign-in, and it says why`, async (t) => {
    const s = await start(t, DASHBOARD_URL === undefined ? {} : { DASHBOARD_URL });
    assert.equal(s.code, 503);
    assert.equal(s.status.ok, false);
    assert.match(s.status.lastResult, /DASHBOARD_URL is not set/);
    assert.match(s.log(), /DASHBOARD_URL is not set/);
    const run = await fetch(`${s.base}/run`, { method: 'POST', headers: { 'X-F1Live-Secret': 's' } });
    assert.equal(run.status, 503);
    assert.equal(await s.started(), false);
  });
}

test('sign-in container: with an address it goes to work', async (t) => {
  const s = await start(t, { DASHBOARD_URL: 'http://192.0.2.1:3080/' });
  assert.equal(await s.started(), true);
  assert.doesNotMatch(s.log(), /DASHBOARD_URL/);
});

test('sign-in container: no address of anybody\'s own in its files', async () => {
  for (const f of ['login.mjs', 'docker-compose.yml', 'README.md', '.env.example', 'package.json', 'Dockerfile']) {
    assert.doesNotMatch(await fs.readFile(new URL(f, LOGIN), 'utf8'), /\b(192\.168|10\.\d+|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+|home\.arpa/, f);
  }
});
