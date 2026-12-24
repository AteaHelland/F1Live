# HTTP API

The endpoints as handled by `server.js` and, for comparison, strategy, history, alerts and profiles,
by `lib/api.js`. The agreed design of the latter is in [beta/CONTRACTS.md](beta/CONTRACTS.md). The
default container port is published as 3080.

## Rules for every request

**Auth.** There is no sign-in. "Secret" below means the `X-F1Live-Secret` header, needed only when
`F1LIVE_SECRET` is set.

**Methods.** Unless a method restriction is stated, the handler does not check the method. Use GET.
The [comparison, strategy, history, alert and profile](#beta-endpoints) endpoints do check it.

**Format.** Responses are JSON with `Cache-Control: no-store` unless stated. JSON and other text over
2048 bytes sent through the same helper is gzipped when the client accepts it.

**Errors.** `{ "error": "sentence" }`, some with more fields. The sentence is one the application
wrote. What the system, the network or a parser says of an error (which can hold a path or an
address) goes to the log only, and the answer gets a fixed sentence such as
`That didn't work; the log says why.` or `Jolpica: can't be reached`. These apply to all endpoints:

| Status | When |
| --- | --- |
| 400 | The address cannot be parsed |
| 403 | A method other than GET or HEAD with an `Origin` from another site |
| 413 | A request body over 64 kB |
| 421 | `ALLOWED_HOSTS` is set and the `Host` is not allowed |
| 429 | Over a [limit](#limits) |
| 500 | Unexpected error: `Something went wrong here; the log says what.` |

A session `id` is `<year>/<weekend>/<session>`, URL-encoded.

## Limits

Each limit allows a burst and then refills, and is counted three ways: per visitor, per socket
address and for everyone together. The first one that is used up refuses.

| What is counted | Per visitor | Per socket address | Everyone |
| --- | --- | --- | --- |
| Work: `/api/compare/…`, `/api/strategy…`, `/api/history/…` | 60, then 5 a second | 240, then 32 a second | 300, then 40 a second |
| Changes without the secret: every POST, PUT and DELETE | 40, then 1 a second | 160, then 4 a second | 200, then 5 a second |
| Wrong secrets (`X-F1Live-Secret`) | 10, then 10 a minute | 80, then 80 a minute | 100, then 100 a minute |
| Live streams open at once | 40 | 160 | 200 |

- Over a limit the answer is `429` with a `Retry-After` header (seconds) and
  `{ "error": "Too many requests at once. Try again in 1 second.", "retryAfter": 1 }`. The other
  sentences begin `Too many changes at once.` and `Too many wrong secrets.` A refused request costs
  nothing. Streams are the exception: `503` `too many live connections`.
- A visitor is the socket address plus the last `X-Forwarded-For` address. With `TRUST_PROXY=0` it
  is the socket address alone, see [CONFIGURATION.md](CONFIGURATION.md#environment-variables).
- A request without the secret header is not a wrong secret. A right one is never counted, neither
  as wrong nor as a change. After too many wrong ones a visitor is not compared at all for a while,
  right or not. A visitor who has given the right one since the server started is not held up when
  others use up the shared totals.
- Counts are kept in memory and start over with the server. Wrong secrets are logged at most once a
  minute, as a number.
- The page waits as told (up to 30 seconds), asks once more and then shows the message.

Two older limits remain: `429` `One test every five seconds.` for alert tests, and `503` when too
many seasons or recordings are asked for.

## Server

### GET /healthz

`200 { ok: true, live: <connection status> }`.

### GET /api/status

```
{ build, lastActivityAt, demo, liveWindow, secretConfigured, bufferSeconds,
  live:  { status, lastError, lastMessageAt, positionEnabled, tokenRejected },
  token: { present, expires, source, savedAt, renewal } }
```

`live.lastError` is a sentence of the dashboard's own; the cause is in the log.

`live.status` is `idle`, `connecting`, `connected`, `disconnected` or `error`. Demo mode adds
`live.demo`. Without a token, `token` is only `{ present: false }`. `renewal` is `null` or
`{ possible, sessionExpires, state, lastAttempt, lastResult, nextTry }`. The token is never included.

### GET /api/stream

Server-sent events. Errors: `503` `too many live connections`, see [Limits](#limits).

| Event | Data |
| --- | --- |
| `init` | `{ serverNow, base, items, history, status }`, sent first |
| (unnamed) | One item: `{ t, kind: "snap" \| "u", topic, data }` |
| `hist` | One history entry `{ t, s, k, … }` |
| `status` | As `/api/status` |
| `sessions` | `{ saved: <id> }` |
| `alert` | One [alert event](#alerts) |
| `profiles` | `{ rev }`: the profiles changed. Sent at once, then at most one a second, ending with the latest |
| `seen` | The watched map, as `/api/seen` |

The stream sets `retry: 3000` and sends a comment every 15 seconds.

### GET /api/state

The current merged state, keyed by F1 topic. Not delayed.

## Calendar and championship

| Endpoint | Parameters | Response | Errors |
| --- | --- | --- | --- |
| GET `/api/schedule` | | `{ fetchedAt, error, next, teaser, testing, teaserError, seasons }`. Demo mode returns a made-up weekend | |
| GET `/api/standings` | | `{ season, round, drivers: [{ pos, points, wins, code, number, name, team }], teams: [{ pos, points, wins, name }] }`. Demo data in demo mode | 502 |
| GET `/api/season` | `year`, default this year, 1950 to next year | `{ season, races: [{ round, name, date, hasSprint, done }] }` | 400 bad year, 502 |
| GET `/api/results` | `year` (required), `round` 1 to 30 (required), `kind` = `race` (default), `sprint`, `qualifying` | `{ season, round, kind, name, date, rows }`. `rows` is empty, without `name` and `date`, when not published. Row: `{ pos, posText, code, number, name, team, grid, laps, status, time, points, fastest, fastestTime, q1, q2, q3 }` | 400 bad year/round or `bad kind`, 502 |
| GET `/api/teammates` | `year`, as for season | `{ season, rounds, missing, pairs: [{ team, a, b, quali, race, dnf, rounds, gap, gapRounds }] }` | 400, 502 |
| GET `/calendar.ics` | `main=1`: race, qualifying and sprint only. `alarm`: minutes, 0 to 240 | `text/calendar`, `Cache-Control: no-cache`. `alarm` is rounded to whole minutes. Events link to the page only if it was asked for under a name it answers to | |

## Sessions and replay

### GET /api/sessions

Array of saved sessions, newest first: `{ id, key, year, round, circuit, code, name, meeting, start,
savedAt, recorded, recordingBytes }`. Testing days add `testing`; imported ones add `imported` and
`positions`.

### GET /api/session

Parameter `id`. Returns `{ id, info, state, history: { key, entries } }`.
Errors: `404` for an unknown or malformed id.

### GET /api/summary

Parameter `id`. Returns `{ kind, name, top, fastest }`; races add `gainer`, `retired`, `stop`,
`laps`, `sc`, `vsc`, `red`. A session without timing gives `{}`. Errors: `404`.

### GET /api/replay

| Parameter | Meaning |
| --- | --- |
| `id` | Session |
| `t` | Time in ms since 1970, clamped to the recording. `0` gives the start |
| `span` | Ms of items to return, 10000 to 600000, default 120000 |
| `itemsOnly=1` | Return `state: null` |
| `marks=1` | Add `marks` `[{ t, k, n? }]` and `passes` `[{ t, n, o }]` |

Returns `{ start, end, t, until, marks?, passes?, state, items }`.
Errors: `404` no recording, empty recording or bad id; `503` when six recordings are already being
read or waiting.

### GET /api/circuit

Parameters `key` (digits) and `year`. Returns the track outline
`{ x, y, rotation, circuitName, corners, marshalSectors }`. In demo mode, or with `key=0`, a made-up
circuit. Errors: `404` bad parameters, not found, or the outline service failed.

### GET /api/radio

Parameter `p`: the clip's path in F1's archive, `<year>/….mp3`. Returns `audio/mpeg`, with range
requests (`206`, `416`). Errors: `404` no such clip or bad path, `502` F1 refused or failed.

### GET /api/demo-radio.wav

A generated `audio/wav` clip for demo mode.

### /api/seen

- **GET** returns `{ "<session id>": 1, … }`.
- **POST** with `Content-Type: application/json` and `{ ids: [..] }`. Marks up to 200 ids that are
  saved here, returns the whole map and sends a `seen` event. No secret.
  Errors: `415` not JSON, `400` `ids expected`, `413`.

## Import

### GET /api/import/status

`{ active, waiting, current: { label, path, step, pct } | null, queued: [{ label, path }],
finished: [{ label, path, ok, id?, lines?, positions?, passes?, error? }] }`. In demo mode only
`{ active: false, finished: [], queued: [] }`.

### /api/import

All methods answer `400` in demo mode.

- **GET**, parameter `year` (2019 to this year, optional). Returns
  `{ year, years, sessions: [{ path, code, name, round, testing, meeting, place, start, has }], job }`.
  `has` is `none`, `saved`, `recorded`, `nopos` or `imported`. `job` is as `/api/import/status`.
  Errors: `400` bad year, `502`.
- **POST** `{ year, paths: [..] }` (1 to 200 paths) as JSON. Returns `202` with the job status. No
  secret for sessions not saved here; replacing a saved one needs the secret.
  Errors: `400` `year and paths expected`, `413`, `415` not JSON,
  `401 { error, needSecret: true }`, `502`.
- **DELETE** empties the queue and stops the current import. Without the secret, only imports of
  sessions that were not saved are stopped. Returns the job status.
- Other methods: `405`.

## F1 TV token

### GET /api/token/health

`200` or `503` with `{ ok, reason, expires, renewal }`.

### POST /api/token

Secret. Body: `{ token, source }` or the raw text. `token` is a token or a `login-session` cookie
value. `source: "auto"` marks it as from the sign-in container. Saves it, reconnects and returns the
status. Errors: `401`, `400` no token found.

### DELETE /api/token

Secret. Removes the saved token, reconnects and returns the status. Errors: `401`.
A token set with `F1TV_TOKEN` comes back after a restart.

### POST /api/token/renew

Secret. Returns `{ ok, state, result, status }`.
Errors: `401`, `400` demo mode or renewal off, `502` renewal failed.

## Page files

Any other path is served from `public/`; `/` is `index.html`. `.html`, `.js` and `.css` files have an
ETag, and are cached for a year when the address has `?v=<build>` (never `sw.js`). Errors: `403` outside `public/`,
`404`.

## Beta endpoints

The examples are real answers from a server run with made-up data: live ones from demo mode
(`DEMO=1`), saved sessions imported from the test stand-in for F1's archive (`test/fake-archive.js`,
`test/fake-jolpica.js`), because demo sessions are never saved. They are shortened; `…` marks what
was left out.

**Common to all of them.**

- `HEAD` is answered like `GET`. Another method than the ones listed gets `405`
  `This address can't be used that way.`
- A write needs `Content-Type: application/json` (`415` `JSON expected.`) and a JSON object as body
  (`400` `That isn't valid JSON.` or `A JSON object expected.`), at most 64 kB (`413`), and no
  `Origin` from another site (`403`).
- Errors are as under [Rules for every request](#rules-for-every-request). Calculating endpoints
  and writes are [limited](#limits).
- Auth: none, except where "secret" is said (`401 { "error": "Wrong or missing secret.", "needSecret": true }`).
- A session `id` is as above, or `live` for the session that is on. `400` `That isn't a session.`,
  `404` `This session isn't saved here.`, `This session's files can't be read.` or
  `There is no session yet.`

Nothing here follows the broadcast delay or spoiler-free. Those are the page's business.

## Comparison

### GET /api/compare/laps

`id`, default `live`. Every lap of every driver.

```json
{ "id": "2026/R01 - Melbourne/R",
  "session": { "name": "Race", "circuit": "Melbourne", "year": 2026, "round": 1, "code": "R",
               "start": "2026-03-08T04:00:00.000Z", "meeting": "Australian Grand Prix" },
  "telemetry": "yes", "telemetryNote": null,
  "drivers": [{ "num": "3", "tla": "ARE", "name": "Max Arendt", "team": "Aurora Racing", "color": "#E8002D" }, "…"],
  "laps": { "3": [{ "lap": 1, "t": 1772942462500, "end": 1772942462500, "time": "1:02.052", "secs": 62.052,
    "derived": false, "s": [20.825, 20.399, 20.829], "compound": "SOFT", "tyreAge": 1, "stint": 1, "fresh": true,
    "pit": null, "neutralised": false, "deleted": false, "best": false, "off": null, "telemetry": true }, "…"] } }
```

`telemetry` is `yes`, `no` or `partial`. `time` and `secs` are `null` where F1 sent no time.
`derived`: the time is the three sectors added up. `t` is when the lap was counted, `end` when it
ended. `pit` is `"in"`, `"out"` or `null`.

### GET /api/compare/telemetry

| Parameter | Meaning |
| --- | --- |
| `ref` | The reference lap, `<id>~<car number>~<lap number or best>`, URL-encoded |
| `with` | Repeated: 1 to 5 more laps, from at most two sessions in all |
| `points` | 100 to 1000, default 400 |

```json
{ "basis": "progress", "points": 100, "lengthM": 4250, "lengthSource": "speed integrated over the lap",
  "clock": { "offsetMs": 0, "source": "arrival", "pairs": 0, "errorKmh": null },
  "compatible": true, "linedUpAt": "finish",
  "notes": [{ "level": "warn", "text": "ARE lap 5 was driven under a safety car, VSC or red flag." }, "…"],
  "corners": [],
  "traces": [{ "key": "2026/R01 - Melbourne/R~3~5", "id": "2026/R01 - Melbourne/R", "num": "3", "tla": "ARE",
    "color": "#E8002D", "lap": 5, "secs": 71.06, "time": "1:11.060", "s": [29.466, 21.282, 20.312],
    "compound": "SOFT", "tyreAge": 5, "pit": null, "neutralised": true, "deleted": false, "clock": { "…": "…" },
    "samples": 143, "medianGapMs": 500, "coverage": 1, "lengthM": 4250,
    "speed": [320.5, 315.7, 304, "…"], "throttle": [96, 96, 15, "…"], "brake": [0, 0, 1, "…"],
    "gear": [8, 8, 8, "…"], "rpm": [11298, 11038, 10378, "…"], "delta": [0, 0, 0, "…"] }, "…"] }
```

Arrays have `points` values at equal steps of lap progress. `null` is missing data and is not filled
in. `delta` is seconds behind (+) the reference. Laps from different circuits, or without telemetry,
give `compatible: false` with a note; times and sectors are still there.

Errors: `400` `Pick 2 to 6 laps to compare.`, `Which lap is the reference? ("ref")`,
`The same lap is picked twice.`, `A lap is given as <session>~<car number>~<lap number or best>.`,
more than two sessions, `"points" must be a whole number from 100 to 1000.`; `404`
`Lap 5 of 10 isn't in this session.`

## Strategy

### GET /api/strategy

| Parameter | Meaning |
| --- | --- |
| `id` | Default `live` |
| `driver` | Car number, required |
| `lap` | Use laps up to this one only, 1 to 200 |

The page does not call this: it runs the same code on what it is showing. The model is described in
[FEATURES.md](FEATURES.md#strategy).

```json
{ "ok": true, "reason": null, "driver": "3", "lap": 15, "totalLaps": 40,
  "tyre": { "compound": "SOFT", "age": 15, "fresh": true, "stint": 1 },
  "stints": [{ "stint": 1, "compound": "SOFT", "from": 0, "to": 15, "clean": 5, "median": 63.074,
               "slope": 0.1254, "deg": 0.1779, "points": [{ "lap": 6, "age": 6, "t": 63.074 }, "…"], "…": "…" }],
  "model": { "compounds": { "SOFT": { "offset": 0, "deg": 0.0969, "n": 48, "stints": 10, "source": "assumed",
                                      "learnt": 0.27, "r2": 0.74 }, "…": "…" },
             "reference": "SOFT", "base": 62.507, "fuelPerLap": 0.0525, "outLap": 0.6,
             "pitLoss": { "secs": 19, "source": "typical for this circuit", "sc": 10.5, "vsc": 12.4 } },
  "window": { "from": 18, "to": 25, "best": 22, "needed": true, "laps": [{ "lap": 16, "total": 1585.486 }, "…"] },
  "plans": [{ "stops": [{ "lap": 22, "compound": "MEDIUM" }], "total": 1583.432, "delta": 0,
              "position": { "est": 2, "low": 1, "high": 4 }, "label": "1 stop · Soft → Medium",
              "assumed": true, "why": null }, "…"],
  "undercut": [], "overcut": [],
  "threats": [{ "target": "7", "gap": 5.945, "gain": 4.243, "laps": 3, "verdict": "unlikely" }, "…"],
  "neutral": { "sc": { "gain": 6.5, "compound": "HARD" }, "vsc": { "gain": 4.6, "compound": "HARD" } },
  "elapsed": 1018,
  "timeNote": "No safety cars, VSCs or red flags from here on; each one makes the race longer.",
  "field": { "running": 20, "usable": 20 },
  "confidence": { "level": "low", "score": 40, "reasons": ["5 clean laps by this driver, typically 0.19 s off the model", "…"] },
  "inputs": [{ "label": "Laps done", "value": "15 of 40", "kind": "measured" }, "…"],
  "assumptions": ["…"], "limitations": ["…"] }
```

The same question about the session that is on gets the same answer for two seconds.

When it cannot say anything it still answers `200`, with `ok: false`, a `reason` (for example
`The race is over.`, `Strategy is worked out for races and sprints only.`) and the other fields empty
or `null`. Errors: `400` `"driver" must be a car number.`, `"lap" must be a whole number from 1.`,
and the session errors.

### GET /api/strategy/review

A race that is over, looked back on: what was driven against other tyres and stops, all worked out
by the same model. What it means and where it stops is in [FEATURES.md](FEATURES.md#race-review).
Parameters `id` (default `live`) and `driver` (car number, required); `lap` is ignored. The pit loss
is worked out or typical: the one set on the page is not known here.

A real answer from the made-up race, shortened:

```json
{ "ok": true, "reason": null, "driver": "7", "totalLaps": 40, "laps": 40,
  "driven": { "start": "MEDIUM", "stops": [{ "lap": 18, "compound": "SOFT", "under": null },
                { "lap": 28, "compound": "MEDIUM", "under": "sc" }],
              "label": "2 stops · Medium → Soft → Medium", "modelled": 2754.3, "measured": 2637.5, "position": 2 },
  "plans": [{ "start": "SOFT", "stops": [{ "lap": 15, "compound": "SOFT", "under": "sc" }, "…"],
              "modelled": 2741.3, "delta": -12.9, "margin": 117.2, "hindsight": true, "assumed": false,
              "thin": null, "label": "2 stops · Soft → Soft → Medium" }, "…"],
  "verdict": { "level": "close", "text": "Can't be told: there was a safety car, …" },
  "fit": { "laps": 13, "medianErrorS": 0.206, "totalErrorS": 116.8, "attributed": [], "leftErrorS": 116.8, "wear": [] },
  "model": { "…": "…" }, "confidence": { "level": "low", "score": 44, "reasons": ["…"] },
  "inputs": ["…"], "assumptions": ["…"], "limitations": ["…"] }
```

| Field | Meaning |
| --- | --- |
| `driven.modelled`, `driven.measured` | The model's time for what was driven, and the real one (`null` if unknown), in seconds. `position` is as classified |
| `under` | `sc` or `vsc` when the stop was priced as one under it |
| `plans` | Quickest first. `delta` is `modelled` minus `driven.modelled`, negative is quicker. A difference inside `margin` says nothing. `hindsight`: counts on a stop under a safety car or VSC. `assumed`: uses a typical tyre value. `thin`: why it is less sure, or `null` |
| `verdict.level` | `quicker`, `best` or `close` (too close to call, or cannot be judged; `text` says which) |
| `fit` | How far the model is off for this driver. `attributed`: `[{ lap, secs, what }]`, time in the pit lane that is taken out; `leftErrorS`: the rest; `wear`: `[{ compound, laps, diff, clear }]`, how this driver's tyres wore against the field's, in s a lap |

With `ok: false` (still `200`) there is a `reason`, `plans` is empty and `driven`, `verdict`, `fit`
and `model` are `null`. For example: only races and sprints, the driver did not finish, the race is
not over for this driver, wet or intermediate tyres were used, there was a red flag, too few clean
laps. Errors: `400` `"driver" must be a car number.` and the session errors.

## History

Read from the sessions saved on this server. In demo mode nothing is saved, so these are empty,
except `season`, which asks Jolpica.

### GET /api/history/search

Parameters, all optional: `season`, `event` (meeting or circuit), `driver`, `team`, `code`, `q` (each
at most 100 characters), `limit` (1 to 200, default 50), `offset`, `compound`.

**`compound`** is `SOFT`, `MEDIUM`, `HARD`, `INTERMEDIATE` or `WET` here and in `trends`, `laps` and
`strategies`; anything else is `400` `"compound" must be one of SOFT, MEDIUM, HARD, INTERMEDIATE, WET.`
In a search it keeps the sessions in which anyone used that tyre; with `driver` or `team`, those in
which they did. `facets.compounds` lists the tyres there are saved stints on.

```json
{ "total": 3,
  "sessions": [{ "id": "2026/R03 - Las Vegas/R", "year": 2026, "round": 3, "circuit": "Las Vegas",
    "meeting": "Las Vegas Grand Prix", "code": "R", "name": "Race", "start": "2026-11-22T04:00:00.000Z",
    "recorded": true, "drivers": ["OKA", "VAR", "ARE", "…"], "teams": ["Aurora Racing", "…"],
    "complete": true, "missing": [] }, "…"],
  "pending": 0,
  "facets": { "seasons": [2026], "events": ["Australian Grand Prix", "…"], "codes": ["Q", "…"],
              "drivers": [{ "tla": "ARE", "name": "Max Arendt" }, "…"], "teams": ["Aurora Racing", "…"],
              "compounds": ["SOFT", "MEDIUM", "HARD"] } }
```

`pending` counts sessions not read yet (a search waits at most 1.5 s for them); ask again. Errors:
`400` `"season" must be a year.`, `"limit" must be from 1 to 200, and "offset" a whole number.`

### GET /api/history/session

`id`. The digest of one saved session.

```json
{ "version": 2, "id": "2026/R01 - Melbourne/R", "savedAt": "…",
  "session": { "name": "Race", "code": "R", "type": "race", "year": 2026, "round": 1, "circuit": "Melbourne",
               "meeting": "Australian Grand Prix", "start": "2026-03-08T04:00:00.000Z", "laps": 40 },
  "complete": true, "missing": [],
  "results": [{ "num": "3", "tla": "ARE", "pos": 1, "laps": 40, "best": 61.789, "grid": 1, "gap": "",
                "out": false, "stops": 2, "…": "…" }],
  "stints": [{ "num": "3", "stint": 1, "compound": "SOFT", "fresh": true, "from": 0, "to": 18, "startAge": 0,
               "clean": 5, "median": 63.074, "slope": 0.125, "drift": null }, "…"],
  "stops": [{ "num": "3", "lap": 18, "lane": 22.187, "still": 3.2, "from": "SOFT", "to": "MEDIUM", "neutralised": false }, "…"],
  "neutralised": { "sc": 7, "vsc": 6, "red": 0 },
  "neutral": [{ "kind": "sc", "from": 2, "to": 3 }, "…"], "over": true,
  "bestBy": { "SOFT": ["…"] }, "paceBy": { "SOFT": [{ "num": "3", "n": 9, "gapPct": -2.339 }, "…"] },
  "best": [{ "num": "3", "lap": 20, "secs": 61.789, "time": "1:01.789", "s": [20.334, 21.13, 20.324],
             "compound": "MEDIUM", "tyreAge": 2 }, "…"],
  "pace": [{ "num": "3", "n": 9, "median": 62.941, "gapPct": -2.657 }, "…"],
  "fieldMedian": 64.659,
  "weather": { "air": { "min": 21.4, "max": 22, "median": 21.85 },
               "track": { "min": 31.1, "max": 36.7, "median": 35.3 }, "rain": false } }
```

Errors: the session errors, or `400`/`404` `Nothing can be read from this session: …`.

### GET /api/history/trends

| Parameter | Meaning |
| --- | --- |
| `metric` | `quali` (%), `race` (%), `pits` (s) or `tyres` (s/lap), required. Lower is better in all |
| `season` | Year |
| `drivers`, `teams` | Comma separated. With `teams` present (also empty) the series are teams |
| `code` | Which sessions: Q or SQ for `quali`, races or sprints for the others |
| `compound` | `quali`: only laps on that tyre, against the best on it. `race`: only clean laps on it, each against the field in the same lap. `tyres`: only stints on it, against the usual stint on it. With `pits` it is `400` |

The answer carries `compound` (`null` without).

```json
{ "metric": "quali", "label": "Gap to the fastest lap of the session", "unit": "%", "lowerIsBetter": true,
  "season": 2026, "code": "Q", "by": "driver",
  "series": [{ "key": "LIN", "label": "Theo Lindqvist", "color": "#00A3E0",
    "points": [{ "x": "R01", "id": "2026/R01 - Melbourne/Q", "round": 1, "value": 0.731, "n": 1, "note": "Q3" }] }, "…"],
  "summary": [{ "key": "LIN", "n": 1, "median": 0.731, "mean": 0.731, "stdev": null, "best": 0.731,
                "trendPerRound": null, "trendP": null, "coverage": 1 }, "…"],
  "source": { "sessions": 1, "rounds": 1, "missing": [{ "round": 2, "why": "not saved here" }, "…"] },
  "notes": ["21 of 22 rounds are missing here, so this isn't the whole season.", "A trend needs four rounds or more.", "…"] }
```

`trendPerRound` is `null` under four rounds. `trendP` is always `null`. Errors: `400`
`"metric" must be one of quali, race, pits, tyres.`, `"quali" is read from Q or SQ sessions.`

### GET /api/history/season

`year`. A season added up from Jolpica's results. The first call for a season fetches every round and
takes a while; the answer is kept for 30 minutes (2 if rounds are missing).

```json
{ "season": 2026, "rounds": 22, "finished": 22, "planned": 22,
  "drivers": [{ "code": "NDI", "name": "Felix Ndiaye", "team": "Kraken Team", "starts": 22, "wins": 3,
    "podiums": 5, "poles": 1, "points": 200, "dnfs": 2, "avgGrid": 9.45, "avgFinish": 7.05,
    "bestFinish": 1, "qualiGapMedianPct": 1.35 }, "…"],
  "teams": [{ "name": "Nordlys F1", "starts": 44, "wins": 4, "points": 329, "…": "…" }],
  "source": "Jolpica", "missing": [] }
```

Errors: `400` `"year" must be a year.`, `502`, and `503` with the minutes to wait when about four
seasons that weren't cached have been asked for within an hour (Jolpica allows 500 requests an hour).

### GET /api/history/laps

Best lap per driver and year at one circuit, from saved sessions. `circuit`, `code` (default
`Q`) and `compound` (best lap on that tyre; a year without one has no drivers). Without `circuit`
only the list of circuits is filled in. The answer carries `compound`.

```json
{ "circuit": "Melbourne", "code": "Q", "circuits": ["Melbourne"],
  "years": [{ "year": 2026, "round": 1, "id": "2026/R01 - Melbourne/Q", "rain": false,
    "drivers": [{ "tla": "BRE", "name": "Jonas Brekke", "team": "Polar Motorsport", "color": "#FF8000",
      "secs": 75.877, "time": "1:15.877", "lap": 2, "s": [25.675, 25.032, 25.169], "compound": "SOFT" }, "…"] }],
  "missing": [] }
```

### GET /api/history/strategies

How the races at one circuit were driven, in every saved year. `circuit`, `code` = `R` (default) or
`S`, and `compound` (only drivers who used that tyre).

```json
{ "circuit": "Melbourne", "code": "R", "compound": null, "circuits": ["Las Vegas", "Melbourne"],
  "years": [{ "year": 2026, "round": 1, "id": "2026/R01 - Melbourne/R", "meeting": "Australian Grand Prix",
    "raceLaps": 40, "rain": false, "complete": true, "missing": [],
    "neutralised": { "sc": 7, "vsc": 6, "red": 0 }, "neutral": [{ "kind": "sc", "from": 2, "to": 3 }, "…"],
    "winner": { "tla": "ARE", "name": "Max Arendt", "team": "Aurora Racing", "color": "#E8002D" },
    "drivers": [{ "pos": 1, "tla": "ARE", "name": "Max Arendt", "team": "Aurora Racing", "color": "#E8002D",
      "laps": 39, "stops": 1, "strategy": "SOFT-HARD",
      "stints": [{ "compound": "SOFT", "from": 1, "to": 17, "laps": 17, "startAge": 0, "fresh": true }, "…"] }, "…"] }],
  "summary": { "years": 1, "drivers": 10, "unknown": 0,
    "byYear": [{ "year": 2026, "id": "…", "strategies": ["SOFT-HARD"], "n": 3, "of": 10 }],
    "stops": [{ "stops": 1, "n": 4, "share": 0.4 }, "…"],
    "stints": [{ "compound": "SOFT", "n": 12, "median": 17, "min": 8, "max": 21 }, "…"] },
  "missing": [], "notes": ["…"] }
```

The figures in `summary` are illustrative. `years` is newest first. `drivers` are the first ten as
classified by live timing who did nine tenths of the winner's laps. `from` and `to` are both
included (unlike in a digest). `stops` counts changes of tyres, also under a red flag. Where F1 left
out a compound or laps, `strategy` and `stops` are `null`; the driver is listed and counted in
`summary.unknown` only. `byYear` holds the most used strategies, several when they are level and
none when no two are the same. Sessions that are not over, cannot be read or have no tyres are in
`missing` as `{ id, year, why }`. Without `circuit`, or for an unknown one, `years` is empty.
Errors: `400` `"code" must be R (races) or S (sprints).` and a bad `compound`.

## Alerts

An event, as in `GET /api/alerts` and the stream's `alert`:

```json
{ "id": "be03a3-pit-81-37", "t": 1798066680218, "session": "demo/|Race|2026-12-23T22:56:49.052Z",
  "sessionName": "Demo Ring · Race", "category": "pit", "severity": "info", "title": "BEC is in the pits",
  "body": "Lap 37 · P19 · Medium, 14 laps old", "drivers": ["81"], "tlas": ["BEC"],
  "data": { "lap": 37, "position": 19, "compound": "MEDIUM", "tyreAge": 14 } }
```

Categories: `sc vsc red yellow green session pit position penalty investigation raceControl`.
Severity: `info`, `warn`, `critical`.

Rules: `{ enabled, categories: { <category>: true|false }, drivers: { mode: "all"|"selected",
list: ["ABC"] }, minPlaces: 1..10 }`. On by default: `sc`, `vsc`, `red`, `session`.

### GET /api/alerts

`since` (ms, default 0), `limit` (1 to 200, default 100). Newest first. From demo mode:

```json
{ "events": [ "…" ],
  "categories": [{ "id": "sc", "label": "Safety car", "severity": "warn", "on": true }, "…"],
  "off": false,
  "push": { "available": false, "publicKey": null, "reason": "Not in demo mode." },
  "discord": { "configured": false, "source": null, "enabled": false } }
```

`off` is true with `ALERTS=0`. Errors: `400` `"limit" must be a whole number from 1 to 200.`

### /api/alerts/config

- **GET**, no secret:

```json
{ "discord": { "configured": false, "source": null, "enabled": true,
    "rules": { "enabled": true, "categories": { "sc": true, "…": false }, "drivers": { "mode": "all", "list": [] },
               "minPlaces": 1, "delay": 0 },
    "problem": null, "available": true },
  "needSecret": true }
```

  `source` is `saved`, `env` or `null`. `problem` says what last went wrong. The webhook address is
  never returned.
- **PUT**, secret: `{ "discord": { "url"?, "enabled"?, "rules"? } }`. `url: null` removes the saved
  webhook. `rules.delay` is 0 to 120 seconds. Returns as GET. Errors: `400` `"discord" must be an object.`,
  `That isn't a Discord webhook address (https://discord.com/api/webhooks/…).`, bad `enabled` or
  `rules`; `503` with `ALERTS=0`, or `That couldn't be saved on the server.`

### POST /api/alerts/test

`{ "channel": "discord" }` (secret) or `{ "channel": "push", "id": "<device id>" }` (no secret).
Returns `{ "ok": true }`. Errors: `503` `Nothing is sent in demo mode.` or alerts off; `400`
`There is no webhook yet.` or a bad `channel`; `404` unknown device; `429`
`One test every five seconds.`; `502` the service did not take it, for example
`Discord could not be reached.`

### /api/alerts/push

A device's Web Push subscription. No secret; changing or removing one needs both its id and its
endpoint. There is no GET.

| Method | Body | Answer |
| --- | --- | --- |
| POST | `{ subscription, rules?, delay? }` | `{ "id": "32413a2e7882c98fe2219c592b75a2e1" }` |
| PUT | `{ id, endpoint, rules?, delay? }` | `{ "id": "…", "rules": { … }, "delay": 30 }` |
| DELETE | `{ id, endpoint }` | `{ "id": "…" }` |

`subscription` is the browser's `PushSubscription` as JSON. Endpoints are accepted only at the push
services of Google, Mozilla, Apple and Microsoft, over https. `delay` is 0 to 120 seconds.
Errors: `400` `That isn't a push subscription from a browser this server knows.`,
`The subscription has no valid keys.`, bad rules or delay; `404`
`This device has no push alerts here (any more).`; `409` with 50 devices already; `503` push not
available (demo mode, `ALERTS=0`, no key) or not saved.

## Profiles

Shared by every device on the server. No secret.

A profile: `{ id, name, builtin, changed, base, layout: { wide, narrow }, options }` with `base` one of
`tv engineer quali mobile custom`, a layout `{ cols: [[cardId]], hidden: [cardId], widths: [1..4],
size: { cardId: "auto"|"s"|"m"|"l"|"xl" } }` and options `{ density: "normal"|"compact"|"large",
header: "full"|"slim", insights: "cards"|"tabs" }`.

| Method and path | Body | Answer |
| --- | --- | --- |
| GET `/api/profiles` | | `{ rev, profiles }`, the five built-in ones first |
| POST `/api/profiles` | `{ profile }` | `201 { rev, profile, notes }` |
| PUT `/api/profiles/<id>` | `{ rev, profile }` | `{ rev, profile, notes }` |
| DELETE `/api/profiles/<id>` | `{ rev }` | `{ rev, profile }`: a built-in one as it came, `null` for one of your own |

```json
{ "rev": 2,
  "profile": { "id": "p-24a3bda37d2b", "builtin": false, "changed": false, "name": "Couch", "base": "tv",
    "layout": { "wide": { "cols": [["towerCard"], ["mapCard", "rcCard", "…"]], "hidden": ["insCard", "…"],
                          "widths": [3, 2], "size": { "mapCard": "m", "rcCard": "m" } },
                "narrow": { "…": "…" } },
    "options": { "density": "large", "header": "slim", "insights": "cards" } },
  "notes": [] }
```

`rev` counts every change to any profile. An old one gets `409`, with the current state:

```json
{ "error": "The profiles were changed on another device meanwhile.", "rev": 2, "profile": { "…": "…" } }
```

Other errors: `400` for what is wrong with the profile (`The profile needs a name.`,
`The profile has no layout.`, …) or `"rev" must be the number the profiles came with.`; `404`
`This profile isn't here (any more).`; `409` with 50 profiles already (the built-in ones count).
`notes` lists card ids that were left out.

## Sign-in container (port 3081)

Served by `login/login.mjs`, not by `server.js`.

| Endpoint | Auth | Response |
| --- | --- | --- |
| GET `/status` | none | `200` or `503` with `{ ok, tokenExpires, hoursLeft, lastAttempt, lastResult, failures, paused, running }` |
| POST `/run` | secret, must be configured | `202 { started: true }`. Errors: `403` no secret configured, `401`, `409` running, `429` under 5 minutes since the last one |
