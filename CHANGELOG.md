# Changelog

## Unreleased: Beta

See [BETA.md](BETA.md) for what has and hasn't been verified.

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
