// TEST ONLY. A SignalR Core hub that says exactly what a test tells it to (test/fake-hub.js plays a
// simulated race instead). It keeps the state like F1's does, so a client that reconnects gets a
// snapshot with everything that happened meanwhile.
import http from 'node:http';
import crypto from 'node:crypto';
import { applyItem, clone } from '../../public/merge.js';
import { until } from './run.js';

const RS = '\x1e';
function frame(text) {
  const p = Buffer.from(text);
  let head;
  if (p.length < 126) head = Buffer.from([0x81, p.length]);
  else if (p.length < 65536) { head = Buffer.from([0x81, 126, 0, 0]); head.writeUInt16BE(p.length, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(p.length), 2); }
  return Buffer.concat([head, p]);
}
function* frames(conn, chunk) { // client frames: always masked, short enough for these two sizes
  conn.buf = Buffer.concat([conn.buf, chunk]);
  while (conn.buf.length >= 6) {
    let len = conn.buf[1] & 0x7f, off = 2;
    if (len === 126) { len = conn.buf.readUInt16BE(2); off = 4; }
    if (conn.buf.length < off + 4 + len) return;
    const mask = conn.buf.subarray(off, off + 4);
    yield { op: conn.buf[0] & 15, text: Buffer.from(conn.buf.subarray(off + 4, off + 4 + len).map((x, i) => x ^ mask[i % 4])).toString() };
    conn.buf = conn.buf.subarray(off + 4 + len);
  }
}

// `state`: topic → data. A `reject(token)` that returns true makes the hub refuse that token.
export async function startHub(state, { reject = () => false } = {}) {
  const hub = { state: clone(state), snapshots: 0, tokens: [] };
  const conns = new Set();
  const server = http.createServer((req, res) => {
    const token = (req.headers.authorization || '').replace('Bearer ', '') || null;
    hub.tokens.push(token);
    if (token && reject(token)) { res.writeHead(401); return res.end(); }
    res.end(JSON.stringify({ negotiateVersion: 1, connectionId: 'c', connectionToken: 'tok', availableTransports: [] }));
  });
  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = { buf: Buffer.alloc(0), topics: null, send: (o) => socket.write(frame((typeof o === 'string' ? o : JSON.stringify(o)) + RS)), kill: () => socket.destroy() };
    conns.add(conn);
    socket.on('close', () => conns.delete(conn)).on('error', () => conns.delete(conn));
    socket.on('data', (chunk) => {
      for (const f of frames(conn, chunk)) {
        if (f.op === 8) { socket.end(); return; }
        for (const raw of f.text.split(RS).filter(Boolean)) {
          const m = JSON.parse(raw);
          if (m.protocol) conn.send('{}');
          if (m.target !== 'Subscribe') continue;
          const first = !conn.topics;
          for (const t of m.arguments[0]) (conn.topics ||= new Set()).add(t);
          conn.send({ type: 3, invocationId: m.invocationId, result: Object.fromEntries(m.arguments[0].filter((t) => hub.state[t] !== undefined).map((t) => [t, hub.state[t]])) });
          if (first) hub.snapshots++;
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  Object.assign(hub, {
    url: `http://127.0.0.1:${server.address().port}/signalrcore`,
    get connected() { return [...conns].some((c) => c.topics); },
    // An update, sent to whoever is connected and kept for later snapshots.
    feed(topic, data) {
      if (!topic.endsWith('.z')) hub.state = applyItem(hub.state, { kind: 'u', topic, data });
      for (const c of conns) if (c.topics?.has(topic)) c.send({ type: 1, target: 'feed', arguments: [topic, data, new Date().toISOString()] });
    },
    raw(text) { for (const c of conns) if (c.topics) c.send(text); },
    drop() { for (const c of conns) c.kill(); conns.clear(); },
    snapshot: (n, ms = 15000) => until(() => hub.snapshots >= n, { ms, what: `snapshot ${n} from the hub` }),
    close: () => new Promise((r) => { hub.drop(); server.close(r); server.closeAllConnections(); }),
  });
  return hub;
}
