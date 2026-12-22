# F1 Live

A self-hosted Formula 1 dashboard for your home network. It shows the next race weekend in
your own time zone and, while a session is running, live timing with a track map: like a
second screen next to the broadcast.

> Unofficial and not affiliated with Formula 1. It reads F1's public live-timing feed, which
> can change without notice. Car positions need your own F1 TV subscription.

![Live race: timing tower, track map, telemetry](docs/screenshots/02-race-live.png)

## Screenshots

These show the built-in demo (`DEMO=1`), which uses made-up teams and drivers.

| ![Front page between sessions](docs/screenshots/01-front-page.png) | ![Replaying a saved session](docs/screenshots/08-replay.png) |
|---|---|
| Front page between sessions: next session, saved sessions and a summary of each | Replay: opens at the start, with markers for the start, safety cars and the flag |
| ![Qualifying](docs/screenshots/07-qualifying.png) | ![Settings](docs/screenshots/10-settings.png) |
| Qualifying: knock-out line and purple/green sectors | Settings |
| ![Title fight](docs/screenshots/15-title-fight.png) | ![Teammates](docs/screenshots/16-teammates.png) |
| Title fight above the standings | Teammates over the season |
| ![Lap chart](docs/screenshots/13-lap-chart.png) | ![Race trace](docs/screenshots/04-race-trace.png) |
| Lap chart: positions lap by lap from the grid | Race trace |
| ![Strategy](docs/screenshots/03-strategy.png) | ![Battles](docs/screenshots/05-battles.png) |
| Tyre strategy | Battles and undercut watch |
| ![Stint pace](docs/screenshots/06-stint-pace.png) | ![Saved sessions](docs/screenshots/09-saved-sessions.png) |
| Stint pace per set of tyres | Saved sessions by weekend (● = can be replayed) |
| ![Pit stops](docs/screenshots/27-pit-stops.png) | ![Overtakes](docs/screenshots/28-overtakes.png) |
| Pit stops: time standing still and time in the pit lane | Overtakes on track, per driver and lap |
| ![Importing past sessions](docs/screenshots/30-import.png) | ![Pre-season testing](docs/screenshots/31-testing.png) |
| Importing past sessions from F1's archive | Front page before pre-season testing |
| ![Phone: front page](docs/screenshots/11-phone-front-page.png) | ![Phone: live race](docs/screenshots/12-phone-live.png) |
| On a phone: front page | On a phone: live race |

The replay bar on its own: ![Replay markers](docs/screenshots/14-replay-markers.png)

### Layouts and the Beta view

| ![Insights as a menu](docs/screenshots/17-insights-menu.png) | ![Insights with a sidebar](docs/screenshots/18-insights-sidebar.png) |
|---|---|
| Insights layout: Menu | Insights layout: Sidebar |
| ![Insights in groups](docs/screenshots/19-insights-groups.png) | ![Arranging cards in 3 columns](docs/screenshots/20-arrange-columns.png) |
| Insights layout: Groups | Arranging cards, with 1–5 columns |
| ![Beta view during a race](docs/screenshots/21-beta-race.png) | ![Beta view in qualifying](docs/screenshots/22-beta-qualifying.png) |
| Beta: every insight its own card | Beta in qualifying: race-only cards step aside (Strategy folded) |
| ![How this works](docs/screenshots/23-beta-help.png) | ![Dragging a card in Beta](docs/screenshots/24-beta-arrange.png) |
| Beta: "how this works" on each insight card | Beta arranging: drag and drop, eye to hide |
| ![Phone: Beta view](docs/screenshots/25-phone-beta.png) | ![Sync with TV](docs/screenshots/26-sync.png) |
| On a phone: Beta in qualifying | Sync with TV: measuring the broadcast delay |
| ![Phone: pit stops](docs/screenshots/29-phone-pit-stops.png) | |
| On a phone: pit stops | |

## What it shows

**Between race weekends**
- The next race weekend with every session in your local time, plus a countdown
- Championship standings for drivers and teams
- Title fight: above the standings, who can still win each title and what the leader needs to
  settle it at the next round, with a finishing-position table for a last-race decider. During
  a race it follows the live points ("as it stands"). Level on points (decided on wins) is left out
- Teammates: a season head-to-head for every pair of teammates (qualifying, races both finished,
  and the typical qualifying gap), under Standings
- A summary of each saved session on the front page: top three, fastest lap, biggest gainer,
  safety cars and retirements. It stays behind a "Show" button while spoiler-free is hiding that
  session
- Results of every race, sprint and qualifying this season
- A calendar feed (`/calendar.ics`) to subscribe to from your phone or computer

**During a session**
- Track status (green, yellow, safety car, VSC, red), shown as a colour bar across the top
- Lap count and a timing tower: positions, gap or interval (tap to switch), last lap
- Sector times, coloured for personal and overall bests
- The session's fastest lap in purple under Best (in qualifying, the fastest of the current part)
- In races and sprints, a green box around a driver who just moved up the order and an orange
  one around a driver who dropped back; each lasts 8 seconds
- In races and sprints, places gained (▲ green) or lost (▼ red) since the start, next to the
  position; hover for the grid slot. Pit-lane starters show nothing, as F1 gives them no grid slot
- Tyre compound, tyre age and pit stops
- Battles (races and sprints): every car within a second of the car ahead, whether the gap is
  closing or growing per lap, both cars' tyres, and how many laps they've been together
- Undercut watch, under Battles: a car within 2.5 s of the one ahead, both on tyres old enough
  to stop, and where it would rejoin if it pitted now (clear air or traffic). A guide, not a prediction
- Stint pace: average of clean laps on each set of tyres, best lap, and how lap times drift
  through the stint (lap 1, out/in laps, safety car laps and slow outliers left out)
- Penalties from the stewards (time, drive-through, stop-and-go, grid drops): a badge next to the
  driver and a list at the top of race control, marked served when F1 confirms it
- Race control messages
- A track map with live car positions in team colours, with yellow-flagged sectors highlighted
- Weather: air and track temperature (with trend), humidity, wind and rain
- Tyre strategy chart: every driver's stints by compound and length
- Race trace: each driver's gap to the leader lap by lap, with safety car periods shaded
- Lap chart: every driver's position lap by lap, starting from the grid, with safety car periods
  shaded; hover a lap for the order and places gained or lost
- Team radio clips you can play on the page
- Telemetry for one driver: speed, gear, RPM, throttle and brake (F1 TV only); tap a driver in
  the timing tower to switch
- Live championship standings during races and sprints, with points for the current order
- A favourite driver, highlighted everywhere, with the gaps ahead and behind (⚙ settings)
- Qualifying mode: which part is running (Q1/Q2/Q3, or SQ for sprint qualifying), the
  elimination line and drop zone in the timing tower, the cut-off time, and how much your
  favourite needs to find (or has in hand)
- Pit window: where each driver would rejoin if they pitted now ("If pit" column), with a
  ghost marker on the map for your favourite. The pit loss is a typical value per circuit,
  reduced under a safety car or VSC, and can be set by hand in ⚙ settings
- The pit ghost on the track map can be hidden in ⚙ settings (the "If pit" column always shows)
- Pit stop log: every stop with lap, tyre change, time standing still and time in the pit lane
- Overtakes on track per driver in races, worked out from the order in the timing. The opening lap,
  pit stops, breakdowns, safety cars and red flags are left out. F1's own overtake feed isn't used:
  it logs every place gained, whatever the reason
- Deleted laps: a time taken away for track limits is struck through in the timing tower, and race
  control lists them all
- A small black-and-white flag next to a driver who has been shown one (the reason is in race control)
- Speed traps: each driver's best speed at the intermediate points, finish line and speed trap
- Head-to-head: any two drivers side by side, with sectors and the gap between them lap by lap
- Your own layout: tap the layout button next to ⚙ to move cards, hide them and pick 1–5 columns.
  Each column count keeps its own layout; phones and wide screens keep separate layouts, saved in
  each browser. ⚙ → Insights layout shows the insight views as tabs, a menu, a sidebar, groups or
  separate cards
- Beta view (the Beta button in the header, remembered for the browser tab): every insight its own
  card, cards that don't apply to the session hide themselves, a "how this works" explanation on
  each, folding cards to their title bar, and drag and drop while arranging
- The eye icon in the timing tower hides or shows a driver on the track map
- Units: °C or °F, and km/h or mph (wind in m/s or mph), set in ⚙ settings per browser
- Keep screen awake on phones and tablets: off, during sessions or always (⚙ settings). Needs
  the https:// address, since browsers only allow it on secure pages
- A broadcast delay so the page matches your stream (TV and streaming usually run 20–45 seconds
  behind the live data). **Sync with TV** measures it: tap the moment the session clock ticks
  (practice and qualifying) or the lap counter goes up (races) on TV, and the page works out the
  delay to within a few tenths of a second. Or nudge it with − and + (half a second a tap). Tap
  the Live label at the top to sync again mid-session; changes apply at once, per device

The dashboard only connects to F1's feed from 45 minutes before a session until about 90
minutes after it, longer when the session runs late. On race day it connects 8 hours ahead, in case
the race or qualifying is moved up.

On pre-season testing days (dates from F1's calendar page) it connects from 04:00 to 18:00 UTC. The
page doesn't give testing's hours, so the front page shows the days, and live timing opens once cars
are running. Test days are saved as `<year>/Testing - <circuit>/P1`, `P2` and so on.

Every session is saved in its own folder as it runs, under `data/sessions`:

    data/sessions/2026/R20 - Interlagos/P1/
                                       P2/
                                       Q/
                                       R/

Each folder holds that session's timing state and history (`state.json`, `history.json`) and a
short `info.json`. The ⟲ button in the header lists them by season and weekend; pick one to look
back at it, and "Back to live" returns to the feed. The address keeps the session
(`#s=2026/R20 - Interlagos/P1`), so it can be bookmarked.

**Front page.** Between sessions (from 15 minutes after timing data stops until 30 minutes
before the next session starts) the page shows the next session with a countdown and the
weekend's schedule, plus the saved sessions by weekend, each a tap away from its replay.
"Open the full dashboard" shows the last data instead; the F1 logo goes back to the front page.

**Replay.** Everything F1 sends during a session is also recorded to `feed.jsonl.gz` (plus `feed-2…` after a restart) in its
folder. Sessions marked ● in the picker can be rewatched: play/pause, a timeline to drag, and
1×, 2×, 5× or 10× speed. The whole page plays along (tower, map, telemetry, race control, radio,
charts). A replay opens paused at the start, 3 minutes before the scheduled start
(`RECORD_LEAD`), so the result isn't shown until you get there; recording also only begins then,
even though the live page connects 45 minutes ahead. Recording stops 2 minutes after the
results are final, or 10 minutes after the chequered flag at the latest, even though the live
page stays connected for 90 minutes; older recordings are cut at the same point when replayed. A session still running can be replayed
from its start too. Ticks above the timeline mark the start, safety cars, virtual safety cars,
red flags, the chequered flag and, in races, your favourite driver's pit stops; tap one, or use
⏮ ⏭, to jump to 5 seconds before it.

**Spoiler-free** (⚙ settings, per device, on by default). A qualifying, sprint or race from the last 7 days
counts as not watched until this browser saw it finish live or played its replay past the
chequered flag. Until then the Results and Standings tabs are covered, its summary on the front
page and the final timing screen of that session stay hidden, and replay markers only appear once
you've passed them. Practice is never hidden. "Show anyway" lifts it. With spoiler-free off,
everything is shown. The list of watched sessions is kept on the server
(`data/seen.json`) and shared by every device, so a race watched on the TV counts on your phone;
the setting itself stays per device. Recordings are kept for
the last `RECORD_WEEKENDS` weekends (default 3, `0` keeps all); older sessions keep their folder
for looking back, just without the replay. `RECORD=0` turns recording off.

**Importing past sessions.** F1 keeps finished sessions in an archive. ⟲ → **Import past sessions**
lists a season; pick sessions and they're downloaded and turned into the same recording as if the
dashboard had run at the time, car positions and telemetry included. That also repairs a recording
made while the F1 TV token had run out (marked `!`): F1's copy takes its place, but never one
without car positions over one that has them. It needs a valid F1 TV token.
Sessions that aren't here yet can be imported by anyone who can use the page; replacing one that is
saved asks for `F1LIVE_SECRET` if one is set. Around sessions (from 45 minutes before to 90 after, and during test days) the next
import waits, and a restart of the dashboard empties the queue. Imported sessions aren't touched by
`RECORD_WEEKENDS`; to remove one, delete its folder under `data/sessions`. A race takes in the
region of 10 MB.

A new session always starts from a clean slate: when F1 moves on to the next session, the one
before is saved to its folder, the page is cleared, and the dashboard reconnects for a full
snapshot of the new one. Drivers who only ran in practice don't carry over into the next session.
Round numbers come from the calendar; session folders are named P1, P2, P3, SQ, S, Q and R.

The race trace is built by the server as laps are completed, so it starts from the first lap
the server sees. If the container restarts mid-race, the laps it missed stay empty.

## Requirements

- A machine running Docker with the Compose plugin
- Optional: an F1 TV subscription, for car positions on the track map and telemetry (F1 only
  sends those to subscribers; everything else works without it)
- Optional: a local DNS name and a reverse proxy for HTTPS

## Install

    git clone <this-repo-url> f1live
    cd f1live
    mkdir -p data && sudo chown 1000:1000 data
    sudo docker compose up -d --build

Open `http://<server-ip>:3080`. To check that it's running:

    curl -s localhost:3080/healthz      # → {"ok":true,...}

### Try it without a race

Set `DEMO=1` in `docker-compose.yml` and run `sudo docker compose up -d`. The page then plays
a simulated race with pit stops and yellow flags. Set it back to `0` afterwards, and delete
`data/last-session.json` so the fake race doesn't linger as the last session.

### A nicer address and HTTPS (optional)

Point a local DNS name at the server (in Pi-hole, your router or a hosts file), then put a
reverse proxy in front. With Caddy:

    f1.example.home.arpa {
        tls internal
        reverse_proxy <server-ip>:3080
    }

Any reverse proxy works. Make sure it doesn't buffer `/api/stream`, which is a live
server-sent events stream.

## Calendar feed

Every session of the season is available as an iCalendar feed:

| Link | What you get |
| --- | --- |
| `/calendar.ics` | All sessions |
| `/calendar.ics?main=1` | Race, qualifying and sprint only |
| `/calendar.ics?alarm=15` | All sessions, with an alert 15 minutes before (any number up to 240) |

⚙ settings has ready-made subscribe links. Add the subscription on each device ("On My
iPhone" or "On My Mac") rather than to iCloud: subscriptions in iCloud are fetched by Apple's
servers, which can't reach a server on your home network. With HTTPS from a local CA, the
device has to trust that CA first.

## F1 TV token (car positions and telemetry)

Sign in at formula1.com in a desktop browser, open developer tools → Application/Storage →
Cookies → formula1.com, and copy the value of the `login-session` cookie. Paste it in the
dashboard under ⚙ settings and click Save. The dashboard then renews the token by itself for as
long as that F1 sign-in lasts (see [Keeping the F1 TV token fresh](#keeping-the-f1-tv-token-fresh)).

The `login/` folder holds a companion container that signs in to formula1.com with your account
instead. F1 has refused its sign-ins since November 2026, so it's kept only in case that changes.
See [login/README.md](login/README.md).

Settings shows where the current token came from and when it expires. The token is stored
only in `data/` on your server. If F1 rejects it, the dashboard keeps running without car
positions.

### Protect token changes (recommended)

Without a secret, anyone who can reach the page can replace or remove the saved token (they
can't read it). To lock that down, create `.env` next to `docker-compose.yml`:

    cp .env.example .env
    openssl rand -hex 32        # paste the result after F1LIVE_SECRET=

Put the same value in `login/.env`, then run `sudo docker compose up -d` in both folders. The
page asks for the secret the first time you save or remove a token in a browser, and
remembers it there. Then `chmod 600 .env`, so other users on the server can't read it. Paste the
token and the secret on the https address: plain http sends them readable across your network.

### Security

- If the page has a public name, put it in `.env` as `ALLOWED_HOSTS=f1.example.com` (more than one:
  separate them with commas). It then refuses names that aren't on the list, so a website can't point
  its own name at your server and use the page from your browser. IP addresses, single names and
  local ones (`.home.arpa`, `.local`, `.lan`, `.home`, `.internal`) always work.
- The page has no sign-in of its own. Don't put it on the internet without one in front, such as
  authentik or Authelia.
- Other websites can't change anything, load scripts into the page or show it in a frame.
- The container can only write to `data/` and gets at most 3 GB of memory.

## Configuration

Set these under `environment:` in `docker-compose.yml`, then run `sudo docker compose up -d`
(a plain `docker restart` doesn't pick up changes).

| Variable | Default | What it does |
| --- | --- | --- |
| `DEMO` | `0` | `1` plays a simulated race instead of connecting to F1 |
| `LIVE_ALWAYS` | `0` | `1` stays connected to F1 all the time, not just around sessions |
| `BUFFER_SECONDS` | `150` | How much recent data the server keeps, which caps the broadcast delay |
| `F1LIVE_SECRET` | – | Required to change, remove or renew the token and to replace saved sessions with F1's copy; set it in `.env` (see above) |
| `ALLOWED_HOSTS` | – | Public names the page is reached at (see [Security](#security)); set it in `.env` |
| `F1TV_TOKEN` | – | A token to start with (one saved through settings takes priority) |
| `F1TV_RENEW` | `1` | `0` turns off renewing the token from the F1 session inside it |
| `RECORD_WEEKENDS` | `3` | Race weekends whose sessions keep their replay recording (`0` = all) |
| `RECORD` | `1` | `0` turns recording for replay off |
| `RECORD_LEAD` | `3` | Minutes before a session's scheduled start that recording and replays begin |
| `DATA_DIR` | `./data` | Where the calendar, track outlines, saved sessions and token are kept |
| `DEMO_SPEED` | `1` | In demo mode, runs the simulated session faster (e.g. `8`) to fill the charts quickly; lap times look odd at high speeds |
| `DEMO_SESSION` | `race` | In demo mode, `quali` plays a qualifying session instead of a race |
| `JOLPICA_URL` | `https://api.jolpi.ca/ergast/f1` | Calendar, standings and results API (change only for testing) |

Only for testing: `PORT`, `LIVETIMING_URL`, `LIVETIMING_STATIC_URL`, `LIVETIMING_SILENT_SECONDS`,
`F1_CALENDAR_URL`, `F1TV_RENEW_URL` and `DEMO_FFWD` (half-second steps the demo skips at the start).

## Updating

    git pull
    sudo docker compose build --pull
    sudo docker compose up -d

The image is built locally, so `docker compose pull` alone won't update it. After an update,
reload the page in your browser.

## Monitoring (optional)

- Health check: `http://<server-ip>:3080/healthz`, for Uptime Kuma, Homepage or similar
- Token check: `http://<server-ip>:3080/api/token/health` answers 503 when the F1 TV token needs
  you (none saved, expired, or under a day left and it can't renew itself), so an Uptime Kuma
  monitor on it reminds you before a race weekend
- The auto sign-in container has its own status check, described in `login/README.md`

### Keeping the F1 TV token fresh

A token from formula1.com lasts about 4 days, but it carries the F1 account session it came from
(180 days in Nov 2026). A day before the token runs out, the dashboard asks F1's account API for a
new one from that session, the way formula1.com does while you browse; no password or browser
needed. So after pasting a token once, it keeps itself fresh until that F1 sign-in ends, and
⚙ settings shows when that is. **Renew now** in ⚙ tries it straight away.

This uses an unpublished F1 API (the same one the F1 Sensor Home Assistant integration uses), so
it may stop working. If F1 refuses it, renewal stops until you paste a new token, and the token
check above turns red.

## Probe: what else does F1 send?

`tools/probe.js` connects to F1's live timing on its own connection (the dashboard isn't touched),
asks for every topic name it knows one by one, listens for a few minutes, and reads F1's archive
index for the session, which lists every feed F1 published. It writes `data/probe/<time>/report.md`
(which topics answered, which need the F1 TV token, how big and how often, and what the data looks
like) plus a sample of each topic.

```
sudo docker compose exec f1live node tools/probe.js              # listens for 2 minutes
sudo docker compose exec f1live node tools/probe.js --minutes 10
```

Run it during a session; between sessions the hub has little to say, though the archive part
works at any time. `--path "<SessionInfo.Path>"` picks the archived session, `--topics A,B` adds
names to try, `--no-live` and `--no-archive` skip a half. The token is used if one is saved and is
never written to the report.

## Data sources

- Live timing: livetiming.formula1.com (unofficial)
- Race calendar, standings and results: api.jolpi.ca (Ergast-compatible)
- Pre-season testing, and the first race's dates until Jolpica has the new season: F1's calendar page (formula1.com/en/racing/<year>)
- Past sessions and team radio clips: F1's archive on livetiming.formula1.com/static (wants the F1 TV token, so the server fetches them)
- Track outlines: MultiViewer's public circuit API

## Keep secrets out of git

`data/` (your token), `.env` (your secret) and `login/.env` (your F1 password) are listed in
`.gitignore`. Check
`git status` before committing, and don't put a real token in `docker-compose.yml`.
