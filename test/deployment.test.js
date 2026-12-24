// What the image is made of, without Docker: the Dockerfile's own COPY and chmod steps are carried out
// on files as a strict umask leaves them, and the server is started from the result as another user.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DEAD, ROOT, removeDir, request, tempDir, until } from './helpers/run.js';

const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => { const p = path.join(d, e.name); return e.isDirectory() ? [p, ...walk(p)] : [p]; });
const NOBODY = 65534;

// COPY and `RUN chmod` for /app, in order.
function build(app) {
  const work = path.dirname(app), src = path.join(work, 'src');
  fs.mkdirSync(app);
  for (const line of read('Dockerfile').split('\n')) {
    const copy = /^COPY (.+)$/.exec(line), run = /^RUN (chmod .+)$/.exec(line);
    if (copy) {
      const parts = copy[1].trim().split(/\s+/), to = path.join(app, parts.pop());
      for (const from of parts) {
        const dir = fs.statSync(path.join(ROOT, from)).isDirectory();
        fs.cpSync(path.join(ROOT, from), path.join(src, from), { recursive: true });
        for (const p of [path.join(src, from), ...(dir ? walk(path.join(src, from)) : [])]) fs.chmodSync(p, fs.statSync(p).isDirectory() ? 0o700 : 0o600);
        execFileSync('cp', ['-a', path.join(src, from), dir ? to : app]); // keeps the modes, as COPY does
      }
    }
    if (run) execFileSync('sh', ['-c', run[1].replaceAll('/app', app)]);
  }
}

test('files checked out with a strict umask can be read in the image by the user it runs as', async (t) => {
  const work = tempDir(), app = path.join(work, 'app');
  t.after(() => removeDir(work));
  fs.chmodSync(work, 0o755);
  build(app);
  const closed = [app, ...walk(app)].filter((p) => { const st = fs.statSync(p), need = st.isDirectory() ? 0o005 : 0o004; return (st.mode & need) !== need; });
  assert.deepEqual(closed.map((p) => path.relative(app, p)), []);
  for (const f of ['server.js', 'public/index.html', 'public/app.js', 'lib/guard.js']) assert.ok(fs.existsSync(path.join(app, f)), `${f} isn't in the image`);
  for (const f of ['test', 'data', '.env', '.git', 'login']) assert.ok(!fs.existsSync(path.join(app, f)), `${f} is in the image`);

  if (process.getuid?.() !== 0) return t.diagnostic('not root: the server isn\'t started as another user');
  const data = path.join(work, 'data'), guard = path.join(work, 'netguard.mjs');
  fs.mkdirSync(data);
  fs.chownSync(data, NOBODY, NOBODY);
  fs.copyFileSync(path.join(ROOT, 'test/helpers/netguard.mjs'), guard);
  fs.chmodSync(guard, 0o644);
  let log = '', exit = null, child = null;
  const port = await until(async () => {
    const at = 4300 + Math.floor(Math.random() * 100);
    log = ''; exit = null;
    child = spawn(process.execPath, ['server.js'], { cwd: app, uid: NOBODY, gid: NOBODY, env: { PATH: process.env.PATH, NODE_OPTIONS: `--import=file://${guard}`, NODE_ENV: 'production', PORT: String(at), DATA_DIR: data, LIVETIMING_URL: `${DEAD}/signalrcore`, LIVETIMING_STATIC_URL: `${DEAD}/static`, JOLPICA_URL: DEAD, F1_CALENDAR_URL: DEAD, F1TV_RENEW_URL: DEAD } });
    const mine = child;
    for (const s of [mine.stdout, mine.stderr]) s.on('data', (d) => { log += d; });
    mine.once('exit', (code, signal) => { if (mine === child) exit = { code, signal }; });
    await until(() => exit || log.includes(`f1 dashboard on :${at}`), { ms: 15000, what: 'the server to start' });
    if (exit && !log.includes('EADDRINUSE')) assert.fail(`it doesn't start:\n${log}`);
    return exit ? 0 : at;
  }, { ms: 30000 });
  t.after(() => { if (!exit) child.kill('SIGKILL'); });
  for (const p of ['/healthz', '/', '/app.js', '/icon-192.png', '/manifest.webmanifest']) assert.equal((await request(port, p)).status, 200, p);
  assert.ok(fs.existsSync(path.join(data, 'vapid.json')), 'nothing was written to /data');
  child.kill('SIGTERM');
  await until(() => exit, { ms: 9000, what: 'it to stop' });
  assert.equal(exit.code, 0, log);
});

test('the compose file and the image keep what they protect, and the data stays outside', () => {
  const compose = read('docker-compose.yml').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'), docker = read('Dockerfile');
  for (const re of [/read_only: true/, /cap_drop: \[ALL\]/, /no-new-privileges:true/, /- \.\/data:\/data/, /mem_limit:/, /F1LIVE_SECRET=\$\{F1LIVE_SECRET:-\}/]) assert.match(compose, re);
  assert.doesNotMatch(compose, /privileged: true|docker\.sock|network_mode: host/);
  assert.match(docker, /^USER node$/m);
  assert.ok(docker.indexOf('RUN chmod') < docker.indexOf('USER node'));
  const ignored = read('.dockerignore').split('\n').map((l) => l.trim());
  for (const f of ['.git', '.env', '.env.*', 'data', 'test', 'login']) assert.ok(ignored.includes(f), `${f} isn't in .dockerignore`);
});
