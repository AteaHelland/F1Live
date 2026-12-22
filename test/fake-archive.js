// A stand-in for F1's archive of finished sessions (livetiming.formula1.com/static), filled from
// the simulator, to test importing. Usage: node test/fake-archive.js [port]
//
// Serves <year>/Index.json and, per session, Index.json, SessionInfo.json and a <Topic>.jsonStream
// per feed in F1's format. Like the real one it wants the token (FAKE_TOKEN, default
// good.token.sig); FAKE_OPEN=1 serves without. FAKE_NO_POSITIONS=<text> leaves car positions out
// of sessions whose path contains it, FAKE_GENERATING=<text> marks them as not ready.
import http from 'node:http';
import { RaceSimulator, QualiSimulator } from '../lib/demo.js';

const PORT = Number(process.argv[2] || 9200);
const TOKEN = process.env.FAKE_TOKEN || 'good.token.sig';

// The simulator stamps everything with the time it is; here that's the session's own time.
const RealDate = Date;
let clock = null;
globalThis.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [clock ?? RealDate.now()])); }
  static now() { return clock ?? RealDate.now(); }
};

// [meeting, circuit, place, sessions: [name, type, start (UTC), hours ahead of UTC]]
const YEAR = Number(process.env.FAKE_YEAR || 2026);
const MEETINGS = [
  ['Pre-Season Testing', 'Sakhir', 'Sakhir', [['Practice 1', 'Practice', `${YEAR}-02-11T07:00:00Z`, 3]]],
  ['Australian Grand Prix', 'Melbourne', 'Melbourne', [['Qualifying', 'Qualifying', `${YEAR}-03-07T05:00:00Z`, 11], ['Race', 'Race', `${YEAR}-03-08T04:00:00Z`, 11]]],
  ['Las Vegas Grand Prix', 'Las Vegas', 'Las Vegas', [['Race', 'Race', `${YEAR}-11-22T04:00:00Z`, -8]]],
];
const pad = (n, w = 2) => String(n).padStart(w, '0');
const stamp = (ms) => `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(Math.floor(ms) % 1000, 3)}`;

const files = new Map();
const index = { Year: YEAR, Meetings: [] };
MEETINGS.forEach(([name, circuit, place, sessions], i) => {
  const meeting = { Key: 1200 + i, Code: `F1${i}`, Number: i + 1, Location: place, OfficialName: `FORMULA 1 ${name.toUpperCase()}`, Name: name, Country: { Key: 1, Code: 'XXX', Name: place }, Circuit: { Key: 0, ShortName: circuit } };
  index.Meetings.push({ ...meeting, Sessions: sessions.map(([sn, type, utc, off], j) => {
    const start = RealDate.parse(utc), local = (ms) => new RealDate(ms + off * 3600000).toISOString().slice(0, 19);
    const dir = `${YEAR}/${local(start).slice(0, 10)}_${name.replaceAll(' ', '_')}/${local(start).slice(0, 10)}_${sn.replaceAll(' ', '_')}/`;
    const s = { Key: 9000 + i * 10 + j, Type: type, Number: 1, Name: sn, StartDate: local(start), EndDate: local(start + 2 * 3600000), GmtOffset: `${off < 0 ? '-' : ''}${pad(Math.abs(off))}:00:00`, Path: dir };
    files.set(dir, { meeting, s, start, type });
    return s;
  }) });
});

const built = new Map();
function build(dir) {
  if (built.has(dir)) return built.get(dir);
  const { meeting, s, start, type } = files.get(dir);
  const from = start - 15 * 60000; // the streams begin a quarter of an hour ahead
  const lines = {};
  const put = (topic, data) => (lines[topic] ||= []).push(`${stamp(clock - from)}${JSON.stringify(data)}`);
  clock = from;
  process.env.DEMO_FFWD = '-1';
  const sim = type === 'Qualifying' ? new QualiSimulator() : new RaceSimulator();
  const info = { ...s, Meeting: meeting, ArchiveStatus: { Status: 'Generating' } };
  for (const [t, d] of Object.entries(sim.rawSnapshot())) {
    put(t, t === 'SessionInfo' ? info : t === 'SessionStatus' ? { Status: 'Inactive' } : d);
  }
  for (; clock < start; clock += 15000) put('Heartbeat', { Utc: `${new Date().toISOString().slice(0, 23)}1234Z`, _kf: true });
  clock = start;
  put('SessionStatus', { Status: 'Started' });
  sim.on('raw', put);
  for (let k = 0, n = type === 'Qualifying' ? 1000 : 5400; k < n; k++) {
    clock += 500;
    if (k % 30 === 0) put('Heartbeat', { Utc: `${new Date().toISOString().slice(0, 23)}1234Z`, _kf: true });
    sim.tick(0.5);
  }
  if (type !== 'Qualifying') put('SessionStatus', { Status: 'Finished' });
  clock += 180000;
  put('SessionStatus', { Status: 'Finalised' });
  for (let k = 0; k < 240; k++) { clock += 15000; put('Heartbeat', { Utc: `${new Date().toISOString().slice(0, 23)}1234Z`, _kf: true }); }
  put('SessionStatus', { Status: 'Ends' });
  clock = null;
  if (process.env.FAKE_NO_POSITIONS && dir.includes(process.env.FAKE_NO_POSITIONS)) { delete lines['Position.z']; delete lines['CarData.z']; }
  const ready = !(process.env.FAKE_GENERATING && dir.includes(process.env.FAKE_GENERATING));
  const out = new Map([
    ['Index.json', JSON.stringify({ Feeds: Object.fromEntries(Object.keys(lines).map((t) => [t, { KeyFramePath: `${t}.json`, StreamPath: `${t}.jsonStream` }])) })],
    ['SessionInfo.json', JSON.stringify({ ...info, ArchiveStatus: { Status: ready ? 'Complete' : 'Generating' } })],
    ...Object.entries(lines).map(([t, l]) => [`${t}.jsonStream`, l.join('\r\n') + '\r\n']),
  ]);
  built.set(dir, out);
  return out;
}

http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/static\//, '');
  const ok = process.env.FAKE_OPEN === '1' || req.headers.authorization === `Bearer ${TOKEN}`;
  console.log(req.method, p, ok ? 200 : 401);
  if (!ok) { res.writeHead(401); return res.end(); }
  if (p === `${YEAR}/Index.json`) return res.end(`\uFEFF${JSON.stringify(index)}`);
  if (/\/TeamRadio\/.+\.mp3$/.test(p)) return res.end(Buffer.alloc(5000, 7));
  const dir = p.slice(0, p.lastIndexOf('/') + 1);
  const body = files.has(dir) ? build(dir).get(p.slice(dir.length)) : null;
  if (body == null) { res.writeHead(404); return res.end(); }
  res.end(`\uFEFF${body}`);
}).listen(PORT, () => console.log(`fake archive on :${PORT}`));
