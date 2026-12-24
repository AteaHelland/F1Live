# Beta

What is there, what was verified and what is still open: [docs/beta/STATUS.md](docs/beta/STATUS.md).
This page has the detail behind it. Take a backup of `data/` before installing:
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

## Checks against real data

One real race weekend: 2026 Melbourne qualifying and race, imported from F1's archive.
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

## Race review

Tested on constructed races whose answer is known, and run on **one real race** (2026 Melbourne).
There no finisher was told that another strategy was quicker: 16 came out "Too close to call" and one
"Can't be told", as 18 minutes in the pits decided his race. The quickest plan's margin was 20 to 81 s,
33 s for the driver in the middle. That is the model saying it can't tell, not that all strategies
were equal.

In constructed races where tyres wear differently on every car, 21 of 493 "quicker" verdicts were
outside their margin at first, 10 of them the wrong way round. The driver's own stints are now held
against the field's, and none of the 171 that are left was. It says "quicker" less often for it. More
real races are needed to see whether the margins are right.

## Known limitations

- Background notifications in a tab hidden for longer than a few minutes have not been tried;
  browsers slow timers down there.

- Strategy does not model traffic, tyre cliffs, which tyre sets are left or what is still to come.
  Its confidence is not a probability.
- Car data needs an F1 TV token and a recording, which is removed after `RECORD_WEEKENDS`. Distance
  is derived from speed.
- Demo sessions are not saved, so History is empty in demo mode, and nothing is sent.
- Notifications and Discord do not follow spoiler-free.
- There is no sign-in: anyone who reaches the page can change profiles and subscribe a device.
- The race review judges neither traffic, how a stop went, which tyre sets were left nor what others
  would have done. It gives nothing for wet tyres, red flags or a driver who didn't finish.
- Tyre strategies over the years are only as long as what is imported.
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

## Limits (round 2)

Requests that calculate, changes without the secret, wrong secrets and live streams are limited per
visitor, per socket address and in total; the numbers are in [docs/API.md](docs/API.md#limits).
They keep a loop or password guessing from taking the server over. They do not:

- replace a sign-in: everything that is open stays open, only slower;
- tell visitors apart reliably when the port is reached directly with `TRUST_PROXY=1`, as the
  forwarded address can be made up (the socket and total limits still hold);
- keep one client from using up a shared limit, so that others get `429` for a while;
- count reading pages, saved sessions, replays or team radio;
- survive a restart, or help against a flood from many machines.

### Round 2

A second review by the same independent reviewer, of what round 2 changed and of what the first one
covered only in part. No critical or high defect. Found and fixed: nothing slowed down guessing the
secret; shared data could be changed without any limit; one visitor making up forwarded addresses could
take every live stream; error answers could name folders on the server; a calendar link could be
given another address or scheme.

- **Limits:** 200 wrong guesses from made-up addresses don't lock out anyone who has given the right
  secret since the server started. A device that hasn't is refused until the attack lets up. Six
  browsers at one address opening every view never reached a limit.
- **Git history:** no tokens, webhooks, keys or passwords in any version of any file.
- **CORS:** the server sends no such headers, and refuses changes that come from another website.
- **Exposure:** the compose file publishes port 3080 on every interface. Without a proxy in front, set
  `TRUST_PROXY=0`.
- **Team radio:** the same answers, clicks and failures as before the beta, apart from the wording when
  F1's archive can't be reached.


## Performance

Round 1; round 2 has not been measured again.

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

Round 2 against round 1, on the real race: 40,000 updates with 10 pages open took 1.8 s of processor
time (1.5 to 1.8 before), Strategy kept the page busy 4.4% of the time at 10x replay (5.6% before), and
History over 200 sessions took 4.3 s the first time and 0.1 s after.
