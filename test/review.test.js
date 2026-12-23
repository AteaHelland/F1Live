// Defects found in the review of the beta, since fixed. The ones that only show in a browser are in test/ui/review.test.js.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { applyItem, sessionKey } from '../public/merge.js';
import { EventWatch } from '../lib/events.js';
import { startServer, sleep } from './helpers/run.js';
import { f1Utc, sessionState } from './helpers/fixtures.js';

const closing = [];
after(async () => { for (const f of closing.reverse()) await f(); });
const start = async (o) => { const s = await startServer(o); closing.push(s.close); return s; };

test('a red flag that comes while the connection is down is told about after it', () => {
    const T = Date.parse('2025-05-04T13:00:00Z'), w = new EventWatch(), got = [];
    let state = {};
    const go = (item) => { state = applyItem(state, item); got.push(...w.see(item, state, sessionKey(state))); };
    const before = sessionState({ start: T, status: 'Started' });
    go({ t: T + 600000, kind: 'snap', data: before });
    const later = structuredClone(before); // half a minute without a connection
    later.TrackStatus = { Status: '5', Message: 'RedFlag' };
    later.RaceControlMessages.Messages.push({ Utc: f1Utc(T + 620000), Lap: 5, Category: 'Flag', Flag: 'RED', Scope: 'Track', Message: 'RED FLAG' });
    go({ t: T + 630000, kind: 'snap', data: later });
    assert.deepEqual(got.map((e) => e.category), ['red']);
  });

test('a push key file cut short by a power cut doesn\'t end web push for good', async () => {
    const s = await start();
    await s.stop();
    fs.writeFileSync(path.join(s.dataDir, 'vapid.json'), '');
    const again = await start({ dataDir: s.dataDir });
    assert.equal((await again.api('/api/alerts')).body.push.available, true);
  });

test('Discord settings that can\'t be read are said to be lost, not dropped quietly', async () => {
    const s = await start();
    await s.stop();
    fs.writeFileSync(path.join(s.dataDir, 'alerts-config.json'), '{"discord":{"ur');
    const again = await start({ dataDir: s.dataDir });
    assert.match(again.log, /alerts-config/);
  });

test('looking through many seasons doesn\'t take the standings away from everyone else', async () => {
    const jolpica = http.createServer((req, res) => {
      const year = /f1\/(\d{4})/.exec(req.url)?.[1];
      res.end(JSON.stringify({ MRData: /standings/.test(req.url) ? { StandingsTable: { StandingsLists: [{ season: '2026', round: '1', DriverStandings: [], ConstructorStandings: [] }] } }
        : { RaceTable: { Races: Array.from({ length: 24 }, (_, i) => ({ season: year, round: String(i + 1), raceName: 'Test', date: `${year}-05-01`, time: '10:00:00Z' })) } } }));
    });
    await new Promise((r) => jolpica.listen(0, '127.0.0.1', r));
    closing.push(() => new Promise((r) => { jolpica.close(r); jolpica.closeAllConnections(); }));
    const s = await start({ env: { JOLPICA_URL: `http://127.0.0.1:${jolpica.address().port}/f1` } });
    for (let y = 1960; y < 2005; y++) s.api(`/api/history/season?year=${y}`, { ms: 60000 }).catch(() => {});
    await sleep(500);
    assert.notEqual((await s.api('/api/standings', { ms: 60000 })).status, 502);
  });
