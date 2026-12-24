# Changelog

## Unreleased: Beta

See [docs/beta/STATUS.md](docs/beta/STATUS.md) for what has and hasn't been verified.

### Round 2

**If you use the sign-in container (`login/`):** put `DASHBOARD_URL` in `login/.env` before you start
this version. It has no default any more, and without it the container doesn't sign in.

Added:

- Race review: Strategy looks back on a finished race and holds what was driven against other tyres
  and stops, with a margin on every difference (`GET /api/strategy/review`).
- History: tyre strategies at a circuit over the years (`GET /api/history/strategies`), and a tyre
  compound filter for sessions, trends and circuit laps (`compound=`).
- Limits per visitor, per address and in total on calculating requests, changes and wrong secrets;
  `429` with `Retry-After`. The page waits and tries once more.
- Setting `TRUST_PROXY`.
- Labels everywhere for where data is from and what a number is.
- More browser tests.

Changed:

- Live streams are limited per visitor, per socket address and in total.
- Error answers carry only the application's own sentences; details go to the log.
- Settings that can't be used are logged, and on/off settings take the usual words.
- History's digests are version 3 and are made again by themselves.
- Profile changes are announced at most once a second.

Fixed:

- The sign-in container came with somebody's own address as the place to send the F1 TV token to.
- The sign-in container's files were unreadable to it when checked out with a strict umask.
- A qualifying lap could be filed under the tyres before it, in Compare and in History's tyre filter.
- "The log says why" is true now: it names the session and the cause.
- Calendar events could link to an address that the request made up.
- A profile change the server didn't take was lost; it is kept on the device to be saved again.
- A `profiles.json` that couldn't be read is kept instead of being written over.
- A calendar that couldn't be written to disk counted as not fetched.
- A request body that was too large for `/api/seen` or an import is answered with 413.
- A failed replay window was asked for again at once, over and over.
- The page no longer loses your place under a dialog or after a redraw during a touch.
- Views say when a recording fails to load or an answer makes no sense, and offer to try again.

### Added

- Compare: 2 to 6 laps side by side, with sectors, car data traces and time difference.
- Strategy: an estimate of stops, tyre wear, plans to the flag and undercuts for a race or sprint.
- History: search saved sessions, a digest of each, trends over a season, season figures and best
  laps per circuit.
- Alerts in the page, as Web Push notifications and to Discord, with rules and delays.
- Dashboard profiles, shared by every device, with import, export and full screen.
- Install to the Home Screen (manifest, icons, service worker without caching).
- New endpoints under `/api/compare`, `/api/strategy`, `/api/history`, `/api/alerts` and
  `/api/profiles`.
- Compare and Strategy numbers are marked as measured, derived or estimate.
- Settings `DISCORD_WEBHOOK_URL`, `PUSH_CONTACT` and `ALERTS`.
- `npm test`.

### Changed

- Navigation: Live, Compare, Strategy and History in the header, at the bottom on phones.
- The data folder has new files: alerts, Discord setup, push subscriptions and key, profiles and
  History's digests.
- `/api/results` with an unknown `kind` answers 400 (was 502).
- The calendar feed's `alarm` is rounded to whole minutes.

### Fixed

- Sector times could be put together from two different laps.
- Pit stops that F1 sends without a lap number were left out of the pit stop log (20 of 28 stops in
  one real race).
- Stop-and-go penalties written with a hyphen were not recognised.
- The title fight failed when drivers were level on points with no race left.
- Two saves of a session at the same time could get in each other's way.
- A request body that was too large answered 500; it is 413 now.
- Strategy jumped to the top of the page after a pit stop, while F1 hadn't said yet which tyres went on.
  It keeps the last answer now, marked with its lap. Compare, Strategy and History keep your place on
  the page when new data comes in, and Strategy no longer changes driver by itself.
- The container didn't start (`EACCES … /app/server.js`) when the code had been checked out with a
  strict umask.
- A fractional `alarm` gave an invalid alarm in the calendar feed.
