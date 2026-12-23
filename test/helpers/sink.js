// TEST ONLY. Where netguard.mjs sends what the server under test wanted to send to the internet
// (Discord, push services): each request is kept, and answered as the test says.
import http from 'node:http';

export async function startSink(answer = () => 204) {
  const sink = { requests: [], answer };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c)).on('end', () => {
      const [, protocol, host, ...rest] = req.url.split('/');
      const r = { method: req.method, protocol, host, path: `/${rest.join('/')}`, headers: req.headers, body: Buffer.concat(chunks), at: Date.now() };
      sink.requests.push(r);
      const a = sink.answer(r, sink.requests.length);
      const { status = 204, headers = {}, body = '' } = typeof a === 'number' ? { status: a } : a;
      res.writeHead(status, headers);
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  sink.url = `http://127.0.0.1:${server.address().port}`;
  sink.to = (host) => sink.requests.filter((r) => r.host === host);
  sink.close = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
  return sink;
}
