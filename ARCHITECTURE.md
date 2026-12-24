# Architecture

How the application works. The HTTP API is in [docs/API.md](docs/API.md), the features as a user
meets them in [docs/FEATURES.md](docs/FEATURES.md), and the design the beta was built to in
[docs/beta/CONTRACTS.md](docs/beta/CONTRACTS.md).

## Overview

One Node.js process (`server.js`, Node 22 or newer) connects to F1's live timing, keeps the state in
memory, writes JSON and gzip files to a data folder, and serves a static page. The page is plain
ES modules in `public/`. There are no npm dependencies and no database. A second, optional container
in `login/` uses Playwright to sign in to formula1.com.

## Data flow

```mermaid
flowchart LR
  subgraph External
    HUB[F1 live timing hub]
    STATIC[F1 static archive]
    ACC[F1 account API]
    JOL[Jolpica]
    CAL[F1 calendar page]
    MV[MultiViewer circuit API]
    PS[Browser push services]
    DC[Discord]
  end

  subgraph Server
    LIVE[livetiming.js<br>or demo.js]
    PUSH[push in server.js<br>merge.js]
    BUF[base and items<br>delay buffer]
    HIST[history.js]
    REC[recorder.js]
    ARCH[archive.js]
    IMP[f1archive.js]
    REN[renew.js]
    SCH[schedule.js]
    JC[jolpica.js]
    API[HTTP routes]
    BETA[api.js<br>compare, history,<br>strategy, profiles]
    TEL[telemetry.js<br>analytics.js]
    NOT[events.js<br>notify.js]
  end

  DISK[(DATA_DIR)]
  PAGE[Browser page<br>delay and replay]

  HUB -->|SignalR over WebSocket| LIVE --> PUSH
  PUSH --> BUF
  PUSH --> HIST
  PUSH --> REC --> DISK
  PUSH -->|state and history| ARCH --> DISK
  STATIC --> IMP --> DISK
  STATIC -->|team radio| API
  ACC <--> REN
  JOL --> SCH
  JOL --> JC
  CAL --> SCH
  MV --> API
  SCH -->|when to connect| LIVE
  BUF -->|SSE init| API
  HIST --> API
  PUSH -->|SSE updates| API
  DISK --> API
  JC --> API
  API --> PAGE
  API --> BETA
  PUSH --> NOT
  PUSH --> TEL
  DISK --> TEL --> BETA
  JC --> BETA
  BETA <--> DISK
  NOT <--> DISK
  NOT -->|alert events over SSE| PAGE
  NOT --> PS
  NOT --> DC
```

## Live connection

`lib/livetiming.js` is a small SignalR Core client on Node's built-in `fetch` and `WebSocket`.

- It subscribes to the base topics. With an F1 TV token it also asks for `Position.z` and
  `CarData.z`; if that subscription is refused it subscribes again without them.
  `PitStopSeries` is asked for separately, so a refusal does not affect the rest.
- `normalize()` unpacks the compressed topics. From each `Position.z` batch only the last sample is
  kept. `CarData.z` is cut down to RPM, speed, gear, throttle and brake per car, for every sample.
- It reconnects after 2, 5, 10, 30, then 60 seconds. A connection with no message for 60 seconds
  (`LIVETIMING_SILENT_SECONDS`) is dropped and opened again.
- If F1 rejects the token at negotiation, it connects without it and tries the token again on a
  reconnect at least ten minutes later.

`server.js` decides when to be connected. `tick()` runs every minute. The connection is open from
45 minutes before a session until 90 minutes after its scheduled end, for eight hours before a race
start, from 04:00 to 18:00 UTC on testing days, while a late session is still running or waiting
(up to eight hours from its start), and always with `LIVE_ALWAYS=1` or `DEMO=1`.

## State, buffer and delay

Every update is an item: `{ t, kind: 'snap' | 'u', topic, data }`. `t` is the server's clock on
arrival. `push(item)` in `server.js`:

1. Starts a clean slate if the session changed, after saving the old one.
2. Appends the item to `items` and merges it into `latest` with `applyItem()` from `public/merge.js`.
3. Passes it to the recorder.
4. Sends it to every open stream.
5. Hands it to `beta.observe()`: car data for the comparison, and event detection for alerts. A
   failure there is logged and does not reach the feed.
6. Lets `history.observe()` derive entries, and sends each as a `hist` event.

`base` is the state at the start of the buffer. Every 5 seconds, items older than `BUFFER_SECONDS`
(default 150) are merged into `base` and dropped.

A browser that opens `/api/stream` gets `base`, `items` and the history entries, then live items. The
delay is applied in the browser: an item is merged only when `shownNow()` (server time minus the
delay, at most 120 seconds) reaches its `t`. History entries are filtered the same way by
`shownHist()`. Changing the delay rebuilds the page's state from its own copy of the buffer, without
reconnecting. The server does not delay anything.

`lib/history.js` keeps what the feed does not: lap gaps and positions (`lap`), sector times (`sec`),
pit lane times (`pit`), speed traps (`spd`), weather (`wx`), track status changes (`ts`) and, in
races, overtakes worked out by `lib/passes.js` (`pass`). It holds one session, at most 9000 entries.
An emptied sector clears what was collected, and so does a snapshot, so a lap's three sectors are
never put together from two laps.

## Sessions and recordings

Data folder (`DATA_DIR`):

| Path | Content |
| --- | --- |
| `last-session.json`, `last-history.json` | Current state and history, written every minute when changed, and on shutdown |
| `sessions/<year>/R<nn> - <circuit>/<session>/` | `info.json`, `state.json`, `history.json`, `feed.jsonl.gz`, `feed-2.jsonl.gz`… |

The other files, and which of them are secret, are listed in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md#files-in-data_dir).

- A session id is its path under `sessions/`, for example `2026/R20 - Interlagos/P1`. Testing days
  go in `<year>/Testing - <circuit>/P<day>`.
- `lib/archive.js` writes each file aside and renames it. It does not replace a saved session with
  fewer history entries, or with a state that lost the timing. Saves and imports are queued, one at
  a time; the same goes for `last-session.json`.
- `lib/recorder.js` records every item to `feed.jsonl.gz`. The first line is a full snapshot. It
  starts `RECORD_LEAD` minutes (default 3) before the scheduled start and stops 10 minutes after the
  chequered flag or 2 minutes after the results are final, whichever is first. Each server restart
  writes a new numbered file.
- After a file is closed, recordings older than the last `RECORD_WEEKENDS` weekends (default 3, `0`
  keeps all) are removed. Imported recordings are kept. The other session files stay.
- Nothing is saved or recorded in demo mode.

## Replay

The `Player` class in `lib/recorder.js` reads a session's recording files into memory: the raw lines,
their times, a full state about once a minute, timeline marks and overtakes. It reads one recording
at a time, keeps at most two, drops one after 15 minutes without use, and yields every 1000 lines. A
recording that is still growing is read again at most every 20 seconds.

`/api/replay` returns the state at a moment plus the items that follow. The page plays them through
the same `drain()` and `applyItem()` path as the live feed, with its own clock. History entries come
from the session's saved `history.json` through `/api/session`.

## Import

`lib/f1archive.js` reads F1's static archive for seasons from 2019. An import downloads each topic's
`.jsonStream`, puts the lines in time order, and runs them through the same merge, history and
end-of-session rules as a live session. The result is a normal session folder with a recording,
marked `imported`.

- Requests go without the token first, and with it if F1 answers 401 or 403. Redirects are not
  followed.
- One import runs at a time. Imports wait while a session window is open. The queue is in memory and
  is lost on restart.
- It refuses with less than 500 MB free, and never replaces a recording that has car positions with
  one that has none.
- Round numbers come from the calendar, so an import needs Jolpica for seasons not already loaded.

The same client fetches team radio clips, so the token stays on the server. The last 20 clips are
kept in memory.

## Calendar and Jolpica

- `lib/schedule.js` fetches this year's and next year's calendar at most every 6 hours, 5 minutes
  after a failed try, and keeps it in `schedule.json`. Before round 1, `lib/f1calendar.js` reads F1's
  calendar page for testing dates and the first round.
- `lib/jolpica.js` serves standings, season lists and results. Requests run one at a time, 350 ms
  apart, with `Retry-After` honoured on 429. At most 40 can wait. Answers are cached in memory and on
  disk; old data is served if a request fails.
- The calendar fetch in `schedule.js` does not go through that queue.
- `lib/teammates.js` builds season head-to-heads from qualifying and race results, kept for 30
  minutes. `lib/summary.js` builds the front-page summary of a saved session. `lib/ics.js` builds
  the calendar feed.

## F1 TV token and renewal

The token comes from `F1TV_TOKEN`, from the settings dialog, or from the `login/` container. A saved
token takes priority over the variable. `lib/token.js` accepts the raw token or the `login-session`
cookie value.

`lib/renew.js` uses the F1 account session inside the token to get a new one from F1's account API.
It is checked 10 seconds after start and every 10 minutes, and renews when less than 24 hours are
left. A temporary failure is retried after 15 minutes, doubling up to 6 hours. A refusal (401, 403 or
a fault) stops it until a new token is saved. `F1TV_RENEW=0` turns it off. The API is unpublished.

`/api/token/health` answers 503 with no token, an expired one, less than 24 hours left and no way to
renew, or less than 6 hours left.

The `login/` container signs in with an email and password, sends the token to `POST /api/token`, and
has its own `/status` and `/run` on port 3081. F1 has refused its sign-ins since November 2026.

## Spoiler-free

This is a feature of the page. The page works out which recent qualifying, sprint and race sessions
have not been watched, and covers results, standings, summaries, replay marks and, in Compare,
Strategy, History and in-page alerts, the same sessions. The watched list is shared through
`/api/seen`. The API itself returns everything to anyone who asks, and notifications and Discord
messages are sent regardless.

## Security model

- There is no sign-in. Anyone who can reach the page can read all of its data, mark sessions as
  watched, import sessions that are not saved yet, change profiles and subscribe a device to push
  alerts. A public address needs a sign-in proxy in front.
- With `F1LIVE_SECRET` set, the `X-F1Live-Secret` header is needed to save, remove or renew the
  token, to replace a saved session by import, to stop such an import, to change the Discord setup
  and to send a Discord test. It is compared in constant
  time. Without it those actions are open. The page keeps the secret in `localStorage`.
- `ALLOWED_HOSTS` guards against DNS rebinding: when set, a request for another name gets 421. IP
  addresses, single-label names and local suffixes always pass. When unset, every name passes.
- Requests other than GET and HEAD with an `Origin` from another site get 403. Requests without
  `Origin` pass.
- Every response has a Content Security Policy, `nosniff` and a referrer policy. The policy allows
  Google Fonts, so the browser contacts Google for the font.
- Work (compare, strategy, history), changes without the secret, wrong secrets and live streams are
  limited per visitor, per socket address and in total, see [docs/API.md](docs/API.md#limits). A
  visitor is told apart by the socket address and, with `TRUST_PROXY` on (the default), the last
  `X-Forwarded-For` address. A stream with more than 8 MB unsent is closed.
- What the limits do not do: they are not a sign-in; anyone can still use what is open, slowly.
  Whoever reaches the port directly while `TRUST_PROXY` is on can make up forwarded addresses, and
  is then held only by the socket and total limits. One busy client can use up a total limit for
  others. Reading pages, sessions, replays and team radio is not counted. They are no protection
  against a flood from many machines.
- Error answers carry only sentences the application wrote. System, network and parser messages,
  which can hold paths or addresses, go to the log. Links in the calendar feed use only a name the
  page answers to.
- Push endpoints are accepted only on the push services of Google, Mozilla, Apple and Microsoft, and
  webhooks only on Discord, over https; redirects are not followed. The webhook, the push
  subscriptions and the push key are kept in files of mode 0600 and are neither returned nor logged.
- Writes to the alert and profile routes must be JSON, which another website cannot send without
  asking first.
- Request bodies are limited to 64 kB. Session ids are checked so they stay inside `sessions/`.
- The token is never sent to the browser. Its file is created with mode 0600.
- The container has a read-only root, no capabilities, `no-new-privileges`, runs as the `node` user
  and has a 3 GB memory limit. Only the data folder is writable.

## Deployment

`docker-compose.yml` builds the image from `Dockerfile` (`node:22-alpine`), maps port 3080 to 3000,
mounts `./data` on `/data`, and reads `F1LIVE_SECRET`, `ALLOWED_HOSTS`, `TRUST_PROXY` and the alert
settings from `.env`. The image
holds `server.js`, `lib/`, `public/` and `tools/`. The health check calls `/healthz`. A reverse proxy
for HTTPS is needed for push notifications and must not buffer `/api/stream`; see
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

Page files are versioned by a hash of the `.html`, `.js` and `.css` files at the top of `public/`.
The server adds `?v=<hash>` to their addresses, and an open page reloads once when the hash changes.

## Comparison, strategy, history, alerts, profiles

`lib/api.js` (`Beta`) holds these routes. `server.js` calls `beta.handle()` for every request that
may be one, `beta.observe()` for every feed item, `beta.saved()` after an import and `beta.close()`
on shutdown. The page's views are separate modules that `app.js` gives a small context object.

**Comparison.** `lib/laps.js` lists every lap with tyres, pits, sectors and deletions.
`lib/telemetry.js` keeps car samples of the current session in memory (since the server started, at
most 60 000 per car) and reads saved ones from the recording, four recordings cached. It finds the
offset between car data time and the feed clock from the finish line speeds, else from arrival
times. Laps are resampled on equal progress, lined up at the sector lines; gaps over 1.5 s stay
empty; distance is speed integrated. `lib/compare.js` answers the requests.

**Strategy.** `public/strategy.js` is pure and runs in the page on the state being shown, so it
follows delay and replay, and on the server for `/api/strategy` and `/api/strategy/review`.
`analyse()` looks ahead. `review()` looks back at a finished race: it fits the same tyre model,
prices a stop on each lap as it was then, searches the stint plans, and gives each difference a
margin from the model's uncertainty. `public/stints.js` holds the clean lap filter and joins stints
on the same set of tyres. The server keeps strategy answers (100 at most).

**History.** `lib/analytics.js` makes one digest per saved session, one at a time, kept in
`analytics/` and made again when the session is saved again or the digest version changes. Search and
trends read the digests; season figures come from Jolpica through `jolpica.js`. A digest (version 3)
also holds the best lap and pace per tyre compound and the laps under a safety car, which the compound
filter and the strategies over the years are read from.

**Alerts.** `lib/events.js` reads what happens from the feed, without timers, using
`public/racecontrol.js` for the stewards' wording. Ids are made from the session and the happening, so
a reconnect or restart does not raise it again. `lib/notify.js` keeps the last 500, sends them to the
page over SSE, and by `lib/webpush.js` (VAPID and aes128gcm with `node:crypto`) and Discord, each
with rules, delay and a rate limit. `public/notify-rules.js` is shared with the page. `public/sw.js`
only shows notifications; it has no fetch handler and caches nothing.

**Profiles.** `public/profiles.js` defines and validates them, `lib/profilestore.js` stores them in
`profiles.json` with a revision number and announces changes over SSE.

**In the page.** `public/ask.js` is the `fetch` the page uses for the API: on `429` it waits as told,
asks once more and then gives up. `public/place.js` keeps the reader's place while Compare, Strategy
or History redraws, and holds the redraw while the page is being scrolled.

## Technical debt and where regressions could come from

- **`public/app.js` is about 4000 lines** and holds the live view, replay, layout, spoiler cover,
  delay and settings. The newer views are separate modules, but get their state from it.
- **F1's feed is undocumented.** It sends partial updates, leaves fields empty or late (tyres just
  after a stop, the lap of a pit stop) and can change without notice. The same goes for F1's archive,
  the token renewal API and, for track outlines, MultiViewer.
- **Tests run against stand-ins.** The simulator and fakes encode our reading of the feed, so a wrong
  assumption passes. The checks on real data need data that isn't in the repository and are skipped
  without it; only one real weekend has been looked at.
- **Some tests are run by hand.** The browser tests in `test/ui/` are not part of `npm test`, and the
  repository has no CI.
- **The same facts are read in more than one place.** Pit stops are read in `app.js`, `analytics.js`,
  `summary.js` and `history.js`; laps in `lib/laps.js` and, for the session on screen, in
  `compare-view.js`; the undercut watch in Live is separate from Strategy's model. A fix in one can
  miss the others.
- **Delay, replay and spoiler-free are kept by the browser, view by view.** Every new view has to
  apply them itself; the API never does.
- **Two ways of routing.** The older endpoints are a chain in `server.js` that mostly ignores the
  method; the newer ones go through the table in `lib/api.js`, which checks it.
- **Stored formats live on.** Data folders, profiles (card ids in `profiles.js` must match the cards
  in `index.html` and `app.js`), digests (raise `VERSION` when their meaning changes) and push
  subscriptions must stay readable, also by the version before when rolling back.
- **One queue to Jolpica** serves standings, results and History.
- **The race review rests on one real race.** Its margins and thresholds in `strategy.js` are
  judgement, tested on constructed races. A change to the tyre model changes both `analyse()` and
  `review()`.
- **The review blocks the server while it runs**, as all calculations do. Caching and the work limit
  bound it; there are no worker threads.
- **Limits are in memory and per process.** Their numbers are fixed in `server.js`, `lib/api.js` and
  `lib/guard.js`.

## Dependency map

Runtime imports between the project's own files. Node built-ins are left out.

| File | Imports |
| --- | --- |
| `server.js` | `lib/`: livetiming, schedule, f1calendar, demo, token, renew, history, jolpica, ics, archive, recorder, f1archive, summary, teammates, errors, guard, settings, api; `public/merge.js` |
| `lib/api.js` | `lib/`: analytics, archive, compare, errors, guard, telemetry, recorder, notify, profilestore, settings; `public/strategy.js` |
| `lib/analytics.js` | `lib/`: errors, jolpica, laps, telemetry; `public/merge.js`, `public/stints.js` |
| `lib/compare.js` | `lib/`: errors, laps, telemetry |
| `lib/laps.js` | `public/`: merge, stints, tracklimits |
| `lib/telemetry.js` | `lib/recorder.js` |
| `lib/notify.js` | `lib/`: errors, events, files, webpush; `public/notify-rules.js` |
| `lib/events.js` | `public/`: merge, racecontrol, tracklimits |
| `lib/profilestore.js` | `lib/errors.js`, `public/profiles.js` |
| `lib/archive.js` | `public/merge.js` |
| `lib/demo.js` | `lib/livetiming.js`, `lib/settings.js`, `public/merge.js` |
| `lib/livetiming.js` | `lib/settings.js` |
| `lib/guard.js`, `lib/jolpica.js` | `lib/errors.js` |
| `lib/webpush.js` | `lib/files.js` |
| `lib/f1archive.js` | `lib/errors.js`, `lib/livetiming.js`, `lib/archive.js`, `lib/recorder.js`, `lib/history.js`, `public/merge.js` |
| `lib/history.js` | `lib/passes.js`, `public/merge.js` |
| `lib/ics.js` | `lib/schedule.js` |
| `lib/recorder.js` | `lib/archive.js`, `lib/passes.js`, `public/merge.js` |
| `lib/schedule.js` | `lib/errors.js`, `lib/f1calendar.js` |
| `lib/errors.js`, `settings.js`, `files.js`, `renew.js`, `token.js`, `passes.js`, `summary.js`, `teammates.js`, `f1calendar.js` | none |
| `public/app.js` | `merge`, `tracklimits`, `title`, `charts`, `stints`, `strategy`, `racecontrol`, `nav`, `profiles`, `ask`, `place`, and the views `compare-view`, `strategy-view`, `history-view`, `alerts-view`, `profiles-view` |
| `public/compare-view.js` | `merge`, `tracklimits`, `stints`, `charts`, `ask` |
| `public/strategy-view.js` | `merge`, `strategy`, `stints`, `charts` |
| `public/ask.js`, `public/place.js` | none |
| `public/history-view.js` | `charts`, `ask` |
| `public/alerts-view.js` | `notify-rules`, `charts`, `ask` |
| `public/profiles-view.js` | `profiles`, `ask` |
| `public/strategy.js` | `merge`, `stints`, `racecontrol` |
| `public/stints.js` | `merge` |
| `tools/probe.js` | `lib/livetiming.js` |
| `test/fake-*.js` | `lib/demo.js` |

| External service | Used by | Without it |
| --- | --- | --- |
| F1 live timing hub | `livetiming.js` | No live data |
| F1 static archive | `f1archive.js`, `server.js` | No import or team radio |
| F1 account API | `renew.js` | The token is pasted by hand |
| Jolpica | `schedule.js`, `jolpica.js` | Cached data only |
| F1 calendar page | `f1calendar.js` | No testing dates or early first round |
| MultiViewer circuit API | `server.js` | No track outline unless cached |
| Push services | `notify.js` | No notifications |
| Discord | `notify.js` | No Discord messages |

`npm test` runs `test/*.test.js` with `node --test`. `test/` holds stand-ins for the hub, Jolpica and
the archive, and `test/ui/smoke.js` is a browser check that is run by hand.
