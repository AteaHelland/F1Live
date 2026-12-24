# F1Live Beta: audit, architecture and contracts

Agreed before implementation. If code and this file disagree, change both in the same commit.
"Beta" here means the release. The existing **Beta view** (the β button in the header) is a layout
and stays as it is.

## 1. What is already there (reuse it, don't rebuild it)

| Area | Where | Reuse for |
| --- | --- | --- |
| State merge, stint ranges, session key | `public/merge.js` (server + browser) | everything |
| Live feed → `push(item)` → `latest`, `history`, SSE | `server.js` | alerts hook in at `push` |
| Laps, sectors, pits, track status, traps, passes | `lib/history.js` entries `lap sec pit ts spd wx pass` | comparison, strategy, history |
| Saved sessions `state.json`, `history.json`, `info.json` | `lib/archive.js` | history |
| Full recordings with all car telemetry | `lib/recorder.js` (`Player.get(id)` → lines, times) | lap telemetry |
| Import of past sessions from F1's archive | `lib/f1archive.js` | history back to 2019 |
| Season results, qualifying, standings | `lib/jolpica.js` (cached, rate limited) | seasons without recordings |
| Clean-lap filter and stint pace | `cleanStints()` in `app.js` | strategy, history (move to `public/stints.js`) |
| Pit loss per circuit, pit window, undercut watch | `PIT_LOSS`, `pitWindow()` in `app.js` | strategy (move the table to `public/strategy.js`) |
| Head-to-head, two drivers | `renderH2H()` | stays; Compare goes further |
| Column layouts, hide, drag, fold | `app.js` "your own layout" | profiles |
| Secret check, same-site check, host check, stream limit | `server.js`, `lib/guard.js` | every new write endpoint |

## 2. Data availability

| Data | Live | Saved session | Recording (●) | Jolpica |
| --- | --- | --- | --- | --- |
| Lap times, positions, gaps | yes | yes | yes | finishing order only |
| Sector times per lap | yes | yes | yes | no |
| Speed, throttle, brake, gear, RPM (~4 a second) | F1 TV token | no | if a valid token was in use | no |
| Car positions | F1 TV token, last sample of each batch | no | same | no |
| Tyres and stints | yes | yes | yes | no |
| Stationary and pit lane time | yes | yes | yes | no |
| Qualifying result, grid, race result | yes | yes | yes | yes (2003/1950 on) |
| Fuel load, tyre temperature, wear, steering, distance | never | never | never | never |

Consequences:
- Distance is not measured. It is speed integrated over the lap. Say so wherever it is shown.
- Brake is on/off (0 or 100, sometimes 104) in F1's data, not pressure.
- A gap in the samples longer than 1.5 s is missing data. Never draw or interpolate across it.
- Recordings are pruned after `RECORD_WEEKENDS`; the session itself stays. "No recording" is normal.

## 3. Rules that hold everywhere

1. **Spoiler-free and broadcast delay are product promises.** Nothing new may show a result the page
   is hiding. In the browser, anything about the session on screen is computed from `state` and
   `shownHist()` (which already follow the delay and the replay), never from a server answer about
   "now". Saved sessions that `unseen()` covers stay covered in every new view.
2. **Measured, estimated, predicted.** Every number that isn't F1's own is labelled. Three words only:
   *measured* (F1 sent it), *derived* (arithmetic on measurements), *estimate* (a model with
   assumptions).
3. No npm dependencies. No database. Server data is JSON in `DATA_DIR`, written aside and renamed.
   The container root is read-only; only `DATA_DIR` is writable.
4. Every cache has a size limit. Every loop over a recording yields (`setImmediate`) every 1000 lines.
5. Errors are `{ "error": "sentence" }` with 400 (bad input), 401 (`needSecret: true`), 403 (a change from
   another website), 404, 405 (wrong method), 409, 413, 415, 429, 500 (unexpected: the log says what),
   502 or 503. Writes need `Content-Type: application/json` and pass `sameSite`.
6. Never log or return: the F1 TV token, the secret, the webhook URL, push endpoints or keys.
7. `public/` stays flat: `versioned()` in `server.js` only rewrites `from './name.js'`, and `BUILD`
   only hashes top-level files.
8. Match the existing style: plain ES modules, terse comments that say why, British-leaning plain
   English in the UI, `esc()` on everything that came from a feed or a person.

## 4. Modules and owners

| File | Owner | What |
| --- | --- | --- |
| `public/stints.js` | backend | `cleanLaps`, `lapStints(stints, laps, pits, race)`, `cleanStints(state, entries, { race })`, `fitTrend`, `median`, `parseLap`, pure |
| `public/racecontrol.js` | backend | `parsePenalty`, `penaltiesOf(messages)`, `parseInvestigation`, `carsIn`: the stewards' wording, pure. Same rules as `parsePenalty`/`penalties` in `app.js`, which can use it |
| `public/strategy.js` | backend | strategy engine, pure, runs in browser and server |
| `public/notify-rules.js` | backend | `CATEGORIES`, `defaultRules()`, `validateRules(input, base?)` → `{ ok, rules }` or `{ ok: false, error }`, `matches(rules, event)`, pure |
| `public/profiles.js` | backend | `CARD_IDS`, `builtinProfiles()`, `validateProfile` → `{ ok, profile, notes }` or `{ ok: false, error }`, `exportProfile`, `importProfile`, `sameSetup`, pure. Default layouts are the frontend's call: propose changes to the backend owner, or edit after integration |
| `lib/telemetry.js` | backend | car samples (live and recorded), clock, resampling, alignment, delta |
| `lib/laps.js` | backend | every lap with its tyres, pits, sectors and deletions, for comparison and history |
| `lib/errors.js` | backend | `fail(status, message, extra)`: an error meant for whoever asked |
| `lib/compare.js` | backend | comparison endpoint logic |
| `lib/analytics.js` | backend | session digests, trends, search |
| `lib/events.js` | backend | what happens in a session, read from the feed; no timers, so recordings give the same events |
| `lib/notify.js` | backend | alert history, what was raised before, web push and Discord, limits |
| `lib/webpush.js` | backend | VAPID (RFC 8292) and aes128gcm (RFC 8291) with `node:crypto` |
| `lib/profilestore.js` | backend | persistence, revisions |
| `lib/api.js` | backend | the new routes; `server.js` only calls `await beta.handle(req, res, url)` |
| `public/app.js`, `index.html`, `style.css`, `charts.js` | frontend | shell, navigation, hooks |
| `public/nav.js`, `compare-view.js`, `strategy-view.js`, `history-view.js`, `alerts-view.js`, `profiles-view.js` | frontend | one per feature |
| `public/sw.js`, `manifest.webmanifest`, icons | frontend | push display only, **no fetch handler, no caching** |
| `test/*.test.js`, `test/helpers/` | each author for their own units; QA owns the rest | `node --test` |
| `*.md`, `docs/` | coordinator | |

Shared files with one owner only: `server.js` (backend), `app.js` (frontend), `package.json` (backend).
The frontend swaps `cleanStints` and `PIT_LOSS` in `app.js` for the shared modules without changing
what the existing cards show.

## 5. HTTP API

Session ids are the existing ones (`2026/R20 - Interlagos/R`). `live` means the current session.
Drivers are car numbers as strings.

### Comparison

`GET /api/compare/laps?id=<id>` →

```
{ id, session: { name, circuit, meeting, year, round, code, start }, telemetry: "yes"|"no"|"partial",
  telemetryNote: string|null,
  drivers: [{ num, tla, name, team, color }],
  laps: { "<num>": [{ lap, t, end, time, secs, derived: bool, s: [s1,s2,s3]|null, compound, tyreAge, stint, fresh,
                      pit: "in"|"out"|null, neutralised: bool, deleted: bool, best: bool, off, telemetry: bool }] } }
```

- `t` is when the lap was counted, on the feed's clock: a page with a broadcast delay leaves out live laps
  with `t` after `shownNow()`. `end` is when it ended (the count can come seconds later).
- `time`/`secs` are `null` where F1 sent no time, which includes repeating the one before. `derived`:
  the three sectors added up. `s` only when the sectors add up to the lap time.
- `off`: seconds the feed's clock and the lap time disagree by, `null` when it can't be told. Over a
  second, outside the pits, the comparison warns that the trace may be shifted.
- `telemetry` (the summary) goes by laps outside the pits. For the session that is on, samples come from
  memory (since the server started; also in demo mode and with `RECORD=0`), else from the recording.

`GET /api/compare/telemetry?ref=<sel>&with=<sel>&with=<sel>…&points=<100..1000, default 400>`
`<sel>` = `<id>~<num>~<lap|best>`, URL-encoded; 2 to 6 selections in total; at most 2 different sessions.

```
{ basis: "progress", points, lengthM: number|null, lengthSource: "speed integrated over the lap",
  clock: { offsetMs, source: "finish-line speeds"|"arrival", pairs, errorKmh }|null,   // the reference's; each trace has its own
  linedUpAt: "sectors"|"finish", compatible: bool, notes: [{ level: "info"|"warn", text }],
  corners: [],
  traces: [{ key, id, num, tla, color, lap, secs, time, s, compound, tyreAge, pit, neutralised, deleted, clock,
             samples, medianGapMs, coverage: 0..1, lengthM,
             speed: [..|null], throttle: [..|null], brake: [0|1|null], gear: [..|null], rpm: [..|null],
             delta: [seconds vs ref|null]   // + = behind the reference
          }] }
```

- Arrays have `points` entries at equal lap progress 0…1. `null` = missing, and stays missing.
- Different circuits, or no telemetry for a selection: `compatible: false`, notes say why, sector and
  lap times are still returned, trace arrays are `null`. Laps that do have telemetry still get their
  arrays, unless the circuits differ.
- Speed, throttle and RPM are linearly interpolated between real samples ≤ 1.5 s apart; brake and
  gear take the nearest sample.
- Lap window: `[end − lap time, end]` on the feed clock, where `end` is when the lap time came in. Car
  data is placed by its own `Utc` plus the offset between the two clocks. That offset is found per
  session by matching the cars' speed to F1's own at the finish line (`Speeds.FL`, sent with the lap
  time): −1 to +6 s, at least 15 pairs, typically within 3 km/h and clearly better than elsewhere.
  Otherwise it is the median of (item arrival − newest `Utc`), with a warning in `notes`: on Melbourne
  2026 that is 0.5–0.6 s out, some 40 m. Measured there: 2.57 s (race), 2.67 s (qualifying).
- Progress is lined up at the start, both sector lines and the finish when every lap has its sectors
  (`linedUpAt: "sectors"`): the lines are the same two places for everyone, and the delta there is the
  difference in F1's sector times. Delta at progress 1 is exactly the difference in lap time.

### Strategy

`GET /api/strategy?id=<id|live>&driver=<num>[&lap=<n>]` → the engine's result (§6). For tools and tests;
the page runs the engine itself so that it follows the delay and the replay.

### History

```
GET /api/history/search?season=&event=&driver=&team=&code=&q=&limit=&offset=
  → { total, pending, sessions: [{ id, year, round, circuit, meeting, code, name, start, recorded, drivers, teams, complete, missing: [] }],
      facets: { seasons, events, drivers: [{ tla, name }], teams, codes, compounds } }
GET /api/history/session?id=        → digest (below)
GET /api/history/trends?metric=quali|race|pits|tyres&season=&drivers=VER,NOR&teams=&code=
  → { metric, label, unit, lowerIsBetter, season, code, by: "driver"|"team", series: [{ key, label, color, points: [{ x: "R05", id, round, value, n, note }] }],
      summary: [{ key, n, median, mean, stdev, best, trendPerRound, trendP: null, coverage }],
      source: { sessions: n, rounds: n, missing: [{ round, why }] }, notes: [] }
GET /api/history/season?year=       → { season, rounds, finished, planned, drivers: [{ code, name, team, starts, wins, podiums, poles, points, dnfs,
                                        avgGrid, avgFinish, bestFinish, qualiGapMedianPct }], teams: [...], source, missing: [] }   // Jolpica
GET /api/history/laps?circuit=&code=Q → { circuit, code, circuits: [..], years: [{ year, round, id, rain, drivers: [{ tla, name, team,
                                        color, secs, time, lap, s, compound }] }], missing: [{ id, why }] }   // from saved sessions
```

Digest:

```
{ version, id, savedAt, session: { name, code, type: "race"|"qualifying"|"practice", year, round, circuit, meeting, start, laps }, over, complete, missing: [string],
  results: [{ num, tla, name, team, color, pos, laps, best, q?: [secs|null], grid?, gap?, out?, stops? }],
  stints: [{ num, stint, compound, fresh, from, to, startAge, clean, median, slope, drift }],
  stops: [{ num, lap, lane, still, from, to, neutralised }],   // seconds in the pit lane and standing still
  neutralised: { sc, vsc, red }, neutral: [{ kind, from, to }], best: [{ num, lap, secs, time, s, compound, tyreAge }], bestBy: { SOFT: [{ num, lap, secs, time, s, tyreAge }] },
  pace: [{ num, n, median, gapPct }], paceBy: { SOFT: [{ num, n, gapPct }] }, fieldMedian, weather: { air, track: { min, max, median }, rain }|null }
```

- Built once per saved session, one at a time, cached in `DATA_DIR/analytics/`, rebuilt when `savedAt` or
  `version` changes; some 20 kB and 10–40 ms each. A search waits at most 1.5 s for digests still to be
  made: `pending` counts the rest, whose drivers and teams aren't known yet. Ask again then.
- Trend values, lower is better in all of them:
  - `quali` (%): gap to the session's fastest lap, from the last part each driver ran in.
  - `race` (%): median clean lap against the field's median clean lap.
  - `pits` (s): median time standing still, stops over a minute left out.
  - `tyres` (s/lap): how much more than the field a driver's laps slowed over a stint (`drift`, from stints
    of 8 clean laps or more). Taking out what everyone did in the same lap takes out fuel and track.
- `trendPerRound` is `null` under four rounds: two or three points always make a line.
- `teams=` (empty) gives every team, `teams=A,B` those; by team, `quali` is the quicker car and the rest is
  the mean of both. Without `teams` it is by driver. `summary` is in order, best first.
- `season` takes some 20 s the first time (55 requests to Jolpica, one after the other), then it is cached.
  Two seasons at a time, after everything else that asks Jolpica, and at most 300 of the 500 requests an
  hour: a season that doesn't fit is `503` with the minutes to wait. Seasons kept here always work.
  Points include sprints. Starts leave out cars that didn't take part.

### Alerts

```
GET    /api/alerts?since=<ms>&limit=<1..200>  → { events: [Event], categories: [{ id, label, severity, on, driver? }], off: bool, push: { available, publicKey, reason }, discord: { configured, source: "env"|"saved"|null, enabled } }   // newest first, t > since
GET    /api/alerts/config                      → { discord: { configured, source, enabled, rules, problem: string|null, available }, needSecret }
PUT    /api/alerts/config   (secret)           { discord: { url?: string|null, enabled?, rules? } }
POST   /api/alerts/test     (secret)           { channel: "discord" } | (open) { channel: "push", id }
POST   /api/alerts/push                        { subscription, rules, delay } → { id }   // id = sha256(endpoint), 32 hex
PUT    /api/alerts/push                        { id, endpoint, rules?, delay? }
DELETE /api/alerts/push                        { id, endpoint }
SSE    event: alert                            Event
```

`Event = { id, t, session, sessionName, category, severity: "info"|"warn"|"critical", title, body, drivers: [num], tlas: [..], data }`

`session` is the session's key (`sessionKey()` in merge.js), `sessionName` its name in words. `data.kind`
tells more where there is more: `started resumed partFinished finished` (session), `scEnd vscEnd`, `given
served withdrawn` in `data.status` (penalty), `data.stage` `noted open later closed` (investigation).

What a push message holds, for `sw.js`: `{ f1live: 1, id, t, category, severity, title, body, session, url }`.

Categories: `sc vsc red yellow green session pit position penalty investigation raceControl`.
`Rules = { enabled, categories: { <cat>: bool }, drivers: { mode: "all"|"selected", list: ["VER"] }, minPlaces: 1..10 }`.
`drivers` only filters events that are about drivers. Default: sc, vsc, red, session on; the rest off.

- `id` is made from the session and what happened (race control message index and time, lap of the stop,
  …), so the same happening always has the same id, over reconnects and restarts. The ids of the
  current session are kept on disk with the last 500 events.
- A snapshot never raises an event by itself: it fills in what has been seen. Race control messages in
  it that are new **and** under 2 minutes old do. That includes a flag, safety car or VSC that began while
  the connection was down, but not in the first snapshot of a session.
- Track status flapping: the same status within 10 s of leaving it is one event; "clear" counts after
  3 s. Safety car, VSC and red come from the track status, or from race control's message when that is
  first or the status was missed.
- Position changes settle for 10 s and exclude lap 1, stops, neutralised laps and cars that are out. The
  car that gained is told about, with the ones it passed in `drivers`/`tlas` too, so following either
  shows it. A car that loses three places within 20 s is told about once ("is dropping back").
- Flags for one sector or one car being lapped raise nothing: they come by the dozen (Melbourne 2026: 93
  blue flags). Qualifying's "Finished" between parts is `partFinished`, not the end.
- In-app rules live on the device. The page holds an event until `shownNow()` reaches `event.t`. Push
  waits `delay` seconds (0–120) on the server. Discord has its own delay in its rules (`delay`, 0–120).
- Limits: 20 a minute per push subscription, 25 a minute for Discord; what is over is folded into one
  "and N more". Discord 429 `retry_after` is honoured. A 404/410 from a push service removes the
  subscription. At most 50 subscriptions.
- A damaged `alerts.json`, `alerts-config.json`, `push-subscriptions.json` or `vapid.json` is kept as `.bad`
  (0600) and logged. New push keys end the old subscriptions, which are dropped with a log line.
- SSRF: push endpoints only on `fcm.googleapis.com`, `*.push.services.mozilla.com`,
  `*.push.apple.com`, `*.notify.windows.com`, https, default port. Webhooks only
  `https://discord.com/api/webhooks/<digits>/<token>` (also `discordapp.com`, `ptb.`, `canary.`). Redirects are
  not followed. Discord messages send `allowed_mentions: { parse: [] }`.
- Off in demo mode: push and Discord. In-app stays on.
- A webhook saved on the page goes before `DISCORD_WEBHOOK_URL`; `url: null` removes the saved one.
- Config: `DISCORD_WEBHOOK_URL`, `PUSH_CONTACT` (mailto: or https:), `ALERTS=0` turns it all off.

### Profiles

```
GET    /api/profiles          → { rev, profiles: [Profile] }     // the 5 built-in ones always first
POST   /api/profiles          { profile } → 201 { rev, profile }          // create, duplicate, import
PUT    /api/profiles/<id>     { rev, profile } → { rev, profile }   (409 + { error, rev, profile } as they are now when rev is old)
DELETE /api/profiles/<id>     { rev } → built-in: back to default; own: removed
SSE    event: profiles        { rev }
```

`Profile = { id, name, builtin, base: "tv"|"engineer"|"quali"|"mobile"|"custom", changed: bool,
layout: { wide: Grid, narrow: Grid }, options: { density: "normal"|"compact"|"large", header: "full"|"slim", insights: "cards"|"tabs" } }`
`Grid = { cols: [[cardId]], hidden: [cardId], widths: [1..4], size: { cardId: "auto"|"s"|"m"|"l"|"xl" } }`

- Answers to POST and PUT also carry `notes: [string]`: cards that were left out. `rev` counts every change to
  any profile. A damaged `profiles.json` is put aside as `profiles.json.bad`.
- Profiles are shared by every device. Which one is active is per device (`localStorage`), and "none" is
  the default: Standard and Beta view work exactly as before until someone picks a profile.
- Export file: `{ "f1live": "profile", "version": 1, "profile": {…} }`, at most 64 kB. Unknown card ids are
  dropped with a note, never an error; wrong types are an error. At most 50 profiles.
- "Full screen" uses the Fullscreen API where it exists; on iPhone it hides the page's own chrome.

## 6. Strategy engine (`public/strategy.js`)

`analyse({ state, history, driver, atLap = null, pitLossManual = 0 })` → 

```
{ ok, reason, driver, lap, totalLaps, tyre: { compound, age, fresh, stint }, stints: [...],
  model: { compounds: { MEDIUM: { offset, deg, n, stints, source: "session"|"assumed", learnt: 0..1, r2 } }, reference, base, fuelPerLap, outLap, pitLoss: { secs, source, sc, vsc } },
  window: { from, to, best, needed, laps: [{ lap, total }] }|null,
  plans: [{ stops: [{ lap, compound }], total, delta, position: { est, low, high }|null, label, assumed: bool, why: string|null }],
  undercut: [{ target, gap, gain, laps, verdict: "likely"|"possible"|"unlikely" }], overcut: [...], threats: [...],
  neutral: { sc: { gain, compound }|null, vsc: { gain, compound }|null },
  elapsed: seconds|null, timeNote: string|null, field: { running, usable },
  confidence: { level: "low"|"medium"|"high", score, reasons: [] },
  inputs: [{ label, value, kind: "measured"|"derived"|"estimate" }], assumptions: [string], limitations: [string] }
```

- With `ok: false` every field is still there, empty (`[]`) or `null`.
- `total` is the time from now to the flag; race time is `elapsed + total` (from F1's session clock, to within
  a second or two; `null` after a red flag). Always show `timeNote` with it: no further safety cars are
  assumed. `delta` is against the quickest plan.
- `plans[0]` is the one to go for: the quickest, or one with fewer stops when that is within 3 s, or
  within what can be told about the tyres the two differ in. `why` then says so. A stop costs track
  position, which isn't modelled. Confidence is never high when plans are that close.
- `window.laps`: the best race for every lap the next stop could be on, with as many stops as `plans[0]`. `from`–`to` are the laps within
  1.5 s of the best. `needed: false` when `plans[0]` has no more stops.
- `undercut`: cars ahead this driver could pass by stopping first; `threats`: cars behind that could do it
  to this driver; `gain` is after `laps` laps. Only between cars that both still have a stop to make.
- `neutral.*.gain`: seconds won by stopping at the end of this lap under a safety car or VSC, against
  the best plan without one.
- `stints[]`: `{ stint, compound, fresh, from, to, startAge, clean, median, slope, deg, points: [{ lap, age, t }] }`,
  for the degradation graph. `slope` is as driven, `deg` with the fuel taken out.
- Pit loss: set by hand, else measured (in and out lap against the driver's normal laps around them,
  three ordinary green stops or more), else the table.
- Lap model: `base + offset[c] + deg[c]·age − fuelPerLap·lap`. All clean laps of the field are fitted
  together as driver + lap of the race + stint + compound offset + degradation × age (least squares,
  laps far off count for less), starting from typical values. The lap of the race takes in fuel, a track
  getting quicker and wind, so tyres are only judged by cars on tyres of different ages in the same lap.
  A fit per stint (the first version) took a track that got two seconds quicker in ten laps (Melbourne
  2026) for tyres that don't wear.
- `reference` is the compound with the most laps, whose offset is 0; `base` the driver's lap time on it, new
  and without the fuel effect; `outLap` the seconds a stop costs on cold tyres.
- `learnt`: how much the laps settled of what isn't known beforehand. Under a third, or nobody on the
  compound, is `source: "assumed"`, which caps confidence at low for plans that use it.
- `fuelPerLap`: 0.03 s/kg of 110 kg (70 kg from 2026 on), spread evenly; a race is taken as 3.05 sprints.
  An assumption.
- Plans with no, one or two more stops are searched exhaustively (minimum stint 5 laps; a race plan must
  end with two dry compounds used, unless it has been wet; not in a sprint).
- `ok: false` with a reason for: not a race or sprint, fewer than 3 clean laps, no lap count, wet or
  intermediate tyres in use, race over.
- `wait: true` beside such a reason: it will pass by itself (F1 hasn't said yet which tyres went on). The
  page keeps its last answer for up to three laps, marked with its lap.
- Traffic, tyre warm-up beyond a fixed out-lap cost, energy management and special tyre rules at
  single events are not modelled. Say so in `limitations`.
- Confidence comes from counts and residuals only. It is not a probability; never show it as one.
- `position` only when at least 80% of running cars have a usable gap and pace. `low`–`high` carries what
  isn't sure: both cars' pace, the tyres over the laps left as far as the two use them differently, which
  plan the other takes, and 1.5 s for every stop. Melbourne 2026: 85 of 91 finishes inside (13 cars, laps 5 to 52).
- Nothing the model works out is called measured: degradation, offsets and pit loss are estimates.
- No randomness: same input, same output.

## 7. Navigation

One header row of views: **Live · Compare · Strategy · History**, alerts as a bell with an unread count,
profiles in a menu next to the layout button. Hash routes `#/compare?…`, `#/strategy`, `#/history?…`; the
existing `#s=<id>` keeps working and is what "open session" uses. Phone: the same four as a bottom bar.
The front page, replay bar, flag strip and header stay for all views. Strategy follows the session on
screen, including replays.

## 8. Integration

Worktrees: `beta-backend`, `beta-frontend`, `beta-qa`, `beta-docs`, all from `beta`. Merge order:
backend → frontend → QA → docs, `npm test` after each. Agents commit to their own branch only; nobody
pushes. QA reports defects to the owner and does not rewrite their code.

## 9. Risks

| Risk | Handling |
| --- | --- |
| No access to F1 or Jolpica from the build machine | simulator and fakes; real-data checks listed as open in BETA.md |
| Reading a race recording takes seconds and hundreds of MB | telemetry is read by itself (0.3 s, 10 MB kept for a race), one recording at a time, four kept; the session that is on is kept in memory as it comes in |
| Alert spam after reconnects | stable ids kept on disk, snapshots never raise |
| `app.js` is one 4000-line module | new views are separate modules given a small context object |
| Strategy numbers read as F1's own | "estimate" label, inputs, assumptions, confidence and limits always in view |
| iPhone push needs the page on the Home Screen and https | detect and explain in the alerts view |

## 10. Round 2

The second brief was checked against the code. What it asks for beyond round 1:

| Asked for | State before round 2 | Owner |
| --- | --- | --- |
| Compare the driven strategy with the alternatives | missing: the engine stopped at "The race is over." | backend: `review()`; frontend: view |
| History filter on tyre compound | missing; season, event, session, driver and team are there | backend + frontend |
| Rate limit on the endpoints that calculate | only the live streams and outgoing messages were limited | backend |
| Every number tells live, recorded, historical and estimate apart | in the new views; checked again on all | frontend |
| Frontend tests: choosing drivers, profiles, editing a layout, alert settings, loading/empty/error states, sizes | partly | QA, `test/ui/` |
| Proxy trust, CORS, git history, build files | reviewed in part | QA; `TRUST_PROXY`, limits, settings: backend |
| Eight milestones, an owner in each issue | seven, no owner | coordinator |

Team radio stays exactly as it is: nobody edits it.

### Race review: `review({ state, history, driver, pitLossManual = 0, race = null })` in `public/strategy.js`

Looks back at a race that is over for this driver (finished, or the session is over), with everything
that is known by then. Pure and deterministic, like `analyse()`, and built from the same parts.

```
{ ok, reason, driver, totalLaps, laps,            // laps: the ones this driver did
  driven: { start: "MEDIUM", stops: [{ lap, compound, under: null|"sc"|"vsc" }], label, modelled, measured: secs|null, position },
  plans: [{ start, stops: [{ lap, compound, under }], modelled, delta, margin, hindsight, assumed, thin: null|string, label }],   // quickest first; delta = modelled − driven.modelled, − = quicker
  verdict: { level: "close"|"quicker"|"best", text },
  fit: { laps, medianErrorS, totalErrorS, attributed: [{ lap, secs, what }], leftErrorS, wear: [{ compound, laps, diff, clear }] },   // how well the model repeats the race that was driven
  model, confidence, inputs, assumptions, limitations }
```

- **Like with like:** a plan is compared with the *modelled* time of the driven strategy, never with the
  measured one. The measured time is shown next to it, and `fit` says how far the model is off.
- Stops keep the price they'd have had on that lap: cheaper under the safety cars that really came out.
  That is hindsight nobody had during the race; it is said in `assumptions`, and each plan shows `under`.
  Next to the best plan with hindsight there is always the best one that doesn't stop under a safety car.
- One- and two-stop plans (and the driven number of stops, if more), stint and compound rules as in
  `analyse()`. Compounds nobody ran are left out here: there's nothing to look back on.
- `margin` (s) is what a difference must be beyond to count: the tyres as far as the two races use them
  differently, how much a stint is off by itself, the stops they don't share, and luck: the quickest of
  many plans that are really as good comes out ahead by √(2·ln m) deviations (m plans). Without that last
  part Melbourne 2026 had 14 of 17 finishers beaten by a plan of their own, the winner included.
- **The driver's own error counts in `margin`**, so no difference smaller than `|fit.leftErrorS|` is ever
  called. `totalErrorS` is modelled − measured. `attributed` is the part of it that can be put a number on
  from the times in the pit lane: a stop over 2 s longer than usual, or a visit without new tyres (a
  penalty, a repair), which is no stop of the strategy. Any other plan would have had that too. `leftErrorS`
  is what remains, and what the page should show as how far the model is off; each part is in `inputs`.
- **Tyres are taken to wear alike on every car**, which is said in `assumptions` and `limitations`, and checked.
  The driver's own stints of 8 clean laps or more are held against the model: `fit.wear: [{ compound, laps,
  diff, clear }]`, `diff` in s a lap more than the field lost (− = less), `clear` when that is beyond doubt.
  `margin` grows by what it does over the laps that a plan and the driven race differ in, and by how far cars
  differ in this race at all. A clear difference caps the confidence at 64. A `quicker` verdict is `medium` at
  most unless the driver had such a stint on every compound of the plan. The reasons say which.
- `thin` says that a plan drives a tyre to an age that fewer than three cars had clean laps at, and what
  was seen of it. Such a plan is listed, but never `quicker`, and lowers the confidence.
- `hindsight`: a stop under a safety car or VSC. What such a stop cost is worked out from the cars that made
  one, against those that drove on (three or more), else the usual share. No stops while race control had
  the pit entry closed. No plan runs a compound for longer than somebody did.
- `close` is also the answer when the model can't judge: a real safety car (it closes the gaps up), part of
  the field on wet-weather tyres, or a long repair. `text` says which. `quicker` names the surest plan, not
  the one with the biggest number, and never one with tyres that count as assumed.
- A difference smaller than `margin` is `close`. No finishing position for a plan.
- `ok: false` with a reason: not a race or sprint, retired, wet or intermediate tyres used by the
  driver, red flag (free tyre change), under 3 clean laps, race not over for this driver.

`GET /api/strategy/review?id=<saved id|live>&driver=<num>` → the same. In the page the Strategy view
shows it by itself once the session on screen is over, from `state` and `shownHist()`. An unwatched race
stays covered as everywhere else.

### History: `compound=SOFT|MEDIUM|HARD|INTERMEDIATE|WET`

On `/api/history/search` (sessions in which anyone, or the `driver`/`team` asked for, ran it; facet
`compounds`), `/api/history/trends` (`race` and `tyres`: only stints on it; `quali`: only laps set on it;
`pits`: 400) and `/api/history/laps` (best lap on it). Anything else is 400. The answers of the last two
carry `compound` (`null` without it).

- `race` holds each clean lap against what the field did in that lap before comparing, as a compound is
  only used in a part of the race. How old the tyres were still counts.
- `quali` is each driver's best lap on the compound, in whichever part, against the best lap on it.
- `tyres` is against the usual stint on that compound, not against the field.
- Digests got new fields for this (now version 3, as qualifying laps are filed under the right set): `over`, `neutral: [{ kind, from, to }]` (the leader's laps), `bestBy` and
  `paceBy` (per compound) are new. They are made again by themselves, once.

### History: tyre strategies over the years

```
GET /api/history/strategies?circuit=&code=R|S[&compound=]      // code: R by default
  → { circuit, code, compound, circuits: [..],
      years: [{ year, round, id, meeting, raceLaps, rain, complete, missing: [string],
                neutralised: { sc, vsc, red }, neutral: [{ kind: "sc"|"vsc"|"red", from, to }],     // laps
                winner: { tla, name, team, color }|null,
                drivers: [{ pos, tla, name, team, color, laps, stops, strategy: "MEDIUM-HARD",
                            stints: [{ compound, from, to, laps, startAge, fresh }] }] }],          // newest first
      summary: { years, drivers, unknown,
                 byYear: [{ year, id, strategies: ["MEDIUM-HARD"], n, of }],
                 stops: [{ stops, n, share }], stints: [{ compound, n, median, min, max }] },
      missing: [{ id, year, why }], notes: [string] }
```

- Without `circuit` only `circuits` is filled in; one that isn't saved gives no years. Both are 200.
- `drivers` are the first ten, classified (nine tenths of the winner's laps). `from` and `to` are the first
  and last lap of a stint, both included, unlike in a digest.
- `stops` is the number of tyre changes, those under a red flag included. `strategy` and `stops` are `null`
  when F1 left out a compound or laps: such a driver is listed, counted in `summary.unknown` and nowhere else.
- `byYear.strategies` are the most used ones, several when level, none when no two did the same.
- With `compound` only drivers who ran it are listed and counted.
- Sessions that weren't over when last saved, are damaged or have no tyres are in `missing`.

### Rate limit

Three tiers each: per visitor, per socket address (as whoever reaches the server directly can make up the
forwarded one) and for everyone together. "At once" is what is there at the start; it refills by the rate.

| What | Visitor | Socket address | Everyone |
| --- | --- | --- | --- |
| Work: `/api/compare/*`, `/api/strategy*`, `/api/history/*` | 60 at once, 5/s | 240, 32/s | 300, 40/s |
| Changes without the secret: every POST, PUT and DELETE | 40 at once, 1/s | 160, 4/s | 200, 5/s |
| Wrong secrets (`X-F1Live-Secret`) | 10, 10 a minute | 80, 80 a minute | 100, 100 a minute |
| Live streams open | 40 | 160 | 200 (503 beyond, as before) |

- Over it: 429, `Retry-After` in seconds and `{ error, retryAfter }`; the page waits and tries once more.
  What is refused costs nothing. Normal use must never get near it: the page asks for telemetry at most
  every 250 ms, and a view needs up to three answers.
- A request without the secret's header isn't a wrong one, and a right one is never counted, here or as a
  change. After too many wrong ones a visitor isn't even compared any more, right or not. A visitor who gave
  the right one since the start isn't held up when others have used up the total. One log line a minute at
  most, with the number only.
- `TRUST_PROXY` (1 by default): visitors are told apart by the socket's address and the last forwarded one.
  0: by the socket's address alone, for a server without a reverse proxy. One place for all limits:
  `visitorOf()` in `lib/guard.js`. The lists are bounded (5000 visitors).
- `profiles` events are bundled: the first at once, then one a second at most, always ending with the last `rev`.

### What an answer says when something fails

Only sentences written here go into an answer. What the system, the network or a parser says can hold a
path, an address or a piece of a file: that goes to the log, and the answer gets a fixed sentence
(`plain()` in `lib/errors.js`). The log line names the session or what else was asked for, the cause and
the file (`causeOf()`), never what is in it. `live.lastError` in `/api/status` keeps to this too. Trouble that comes back with every request or every minute is logged once an hour.

### Settings that can't be used

`lib/settings.js`: a number that isn't one, or is out of bounds, gives the default and a line in the log
(`PORT`, `BUFFER_SECONDS` 0–3600, `RECORD_LEAD` 0–240, `RECORD_WEEKENDS`, `LIVETIMING_SILENT_SECONDS`, `DEMO_FFWD`,
`DEMO_SPEED`). `ALERTS`, `RECORD`, `F1TV_RENEW` and `TRUST_PROXY` take 0/false/no/off and 1/true/yes/on. `ALLOWED_HOSTS`
with text but no usable name is said in the log; the page then still answers to any name.

### Labels

One set, used in every view: **live**, **replay** or **recorded**, **historical** (Jolpica or a saved
session) for where data is from; *measured*, *derived*, *estimate* for what a number is.
