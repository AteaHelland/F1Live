# Beta

## Status

Not released. The code is on the `beta` branch and its automated tests pass (`npm test`; the checks
that need real session data are skipped without it). It adds Compare, Strategy, History, alerts and
profiles; see [docs/FEATURES.md](docs/FEATURES.md). The state of each planned item is in
[docs/beta/roadmap.json](docs/beta/roadmap.json): `done` means built, checked by tests against
stand-in data and with no known open defect; anything that needs a real feed, service or device, or
a check by hand that hasn't been recorded, is `open`. Take a backup of `data/` before installing:
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#backup).

## What to test

- A live session with a real feed: no duplicate or missing alerts, also over a reconnect; Strategy
  follows the delay; Compare fills in lap by lap.
- Spoiler-free and broadcast delay in every view, and in a replay with seeking back.
- Notifications on a phone and a computer, with the page closed. On iPhone from the Home Screen.
- Discord with a real channel.
- A season under History, from an empty data folder (it asks Jolpica for every round).
- Imported sessions from several weekends, including a sprint, a wet race and a red-flagged one.
- Profiles changed on two devices at once.

## What has been verified

With made-up data: the automated tests, and a walk through the page in headless Chrome against the
demo (`test/ui/smoke.js`, phone and desktop widths, no errors).

With real data, one real race weekend: 2026 Melbourne qualifying and race, imported from F1's archive.
The time difference at the finish matches the official lap times within 5 ms, the speed at the line
matches F1's own within about 1 km/h, and slow corners of different cars line up within 0.5% of a lap.
Pace, stints, stops, qualifying gaps and trends were worked out again independently, without differences.
Every existing card shows the same as before the beta, apart from the fixes in the changelog.

A data folder went from the version before the beta to the beta, back, and to the beta again without
losing sessions, laps, the token or the watched list.

Strategy, run afterwards on that race for 13 cars as of each lap, against what happened:

| From lap | Median time error (s) | Mean position error | Finish inside the stated range |
| --- | --- | --- | --- |
| 5 | -30 | 1.77 | 11 of 13 |
| 10 | -82 | 1.31 | 12 of 13 |
| 15 | -35 | 0.92 | 13 of 13 |
| 25 | -19 | 0.23 | 13 of 13 |
| 35 | +5 | 0.38 | 13 of 13 |
| 45 | +0.8 | 0.69 | 12 of 13 |
| 52 | +0.6 | 0.38 | 11 of 13 |

Two virtual safety cars early in that race explain much of the early error. One race is not proof.

## Not verified

- A live session with a real feed.
- Season figures and calendar matching against the real Jolpica.
- Real push services and a real Discord channel.
- iPhone and Safari.
- A sprint, a wet race and a red-flagged race.
- Building the container image (Docker Hub was not reachable from the build machine).
- Background notifications in a tab hidden for longer than a few minutes, where browsers slow timers down.

## Known limitations

- Strategy does not model traffic, tyre cliffs, which tyre sets are left or what is still to come.
  Its confidence is not a probability.
- Car data needs an F1 TV token and a recording, which is removed after `RECORD_WEEKENDS`. Distance
  is derived from speed.
- Demo sessions are not saved, so History is empty in demo mode, and nothing is sent.
- Notifications and Discord do not follow spoiler-free.
- There is no sign-in: anyone who reaches the page can change profiles and subscribe a device.
- History's season figures depend on Jolpica.
- About four seasons an hour can be added up in History, to stay under Jolpica's limit of 500 requests
  an hour. Seasons already fetched always work.
- A safety car or flag that begins while the server itself is restarting is not told; one that begins
  while only the connection to F1 is down is.
- Early strategy projections run short when safety cars follow, as the model can't foresee them.

## Security review

Done on the integrated beta by a reviewer who wrote none of the code. No critical defect and no
working attack was found. Eight defects were confirmed, two of them high: Compare could show an
unwatched session before the list of sessions had arrived, and background notifications did not come
while the page was hidden. All eight are fixed and each has a test.

Held up: hostile text in the feed, names, imported profiles and addresses; changes from other
websites; the allow lists for push services and Discord webhooks; path and `__proto__` tricks;
oversized bodies. The token, the webhook, push subscriptions and keys never appeared in an answer or
the log, and their files are readable by the server only.

What is open to anyone who can reach the page, even with `F1LIVE_SECRET` set: reading everything
except those secrets, marking sessions as watched, importing sessions that aren't saved yet, changing
or deleting the shared profiles, and adding a push device (50 in all). The secret is needed for the
token, the Discord settings and replacing a saved session. Without a secret all of that is open too,
so set one, and keep a sign-in in front of a public address.

## Performance

Measured with the real race played through the server in 60 seconds, with 5 pages connected, on a
machine with 2 cores. Taken before the last fixes, which don't touch these paths.

| | Before the beta | Beta | Beta plus 784 requests |
| --- | --- | --- | --- |
| Memory | 204 MB | 221 MB | 307 MB (peak 332) |
| Longest wait in the event loop | 27 ms | 18 ms | 104 ms |

- Lap list of a race: about 0.4 s the first time, 15 ms after. Three laps with car data: 0.24 s, then 14 ms.
- 200 saved sessions: first build of History 2.6 s, search 36 ms, 4 MB on disk. 1000 sessions: 8.6 s,
  about 300 ms, 20 MB.
- In the browser at 10x replay: Live 111 ms of work a second (98 before the beta), Strategy 34 ms.
  Page memory stayed at 9 to 12 MB over 5 minutes and 480 changes of view.
- A view that isn't showing makes no requests.
