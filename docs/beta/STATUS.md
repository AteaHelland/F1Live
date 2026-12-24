# Beta status

The single source of truth for where the beta stands. Detail: [BETA.md](../../BETA.md) (measurements,
limitations, reviews), [CONTRACTS.md](CONTRACTS.md) (design, file owners),
[roadmap.json](roadmap.json) (issues).

**Overall:** not released. Rounds 1 and 2 (contract section 10) are on the `beta` branch. Round 1's
image builds and runs on the owner's server; round 2 has not been installed there.

**Independent review:** done for both rounds, no known critical or high defect. The defects it found are
fixed, each with a test. What it looked at is in [BETA.md](../../BETA.md#security-review).

## Features on `beta`

"Tests" means `npm test` and the browser checks in `test/ui/`, against stand-in data.

| Feature | There | Verified by | Open |
| --- | --- | --- | --- |
| Compare | Laps, sectors, car data traces, two sessions | Tests; one real weekend (imported) | Real live session; sprint, wet and red-flagged sessions |
| Strategy | Plans, pit window, tyre wear, undercut, safety car | Tests; backtest on one real race | Real live session; more races |
| Race review | A finished race against other tyres and stops | Tests on constructed races; one real race | More real races; its margins are wide ([BETA.md](../../BETA.md#race-review)) |
| Alerts | In page, Web Push, Discord | Tests against stubs | Live session; real push services, iPhone, Discord |
| History | Search, digests, trends, season, circuits, tyre filter, strategies over the years | Tests; one real weekend (imported) | Real Jolpica; several years of real races |
| Profiles | Five built in, own, import and export, full screen | Tests | Two real devices by hand; Safari and iPhone |
| Existing dashboard | Live, replay, import, team radio | Tests; cards compared on real data; team radio against the version before the beta | Real live session |
| Deployment | Docker, data folder back and forth between versions | Round 1's image runs on the owner's server; data folder tried both ways | Round 2's image |

Also in round 2: limits on work, changes and wrong secrets, `TRUST_PROXY`, one set of data labels in
every view, error answers without system details, and more browser tests.

## Who owns what

| Owner | Files and duties |
| --- | --- |
| Backend | `server.js`, `lib/`, the shared pure modules in `public/`, `package.json` |
| Frontend | `app.js`, views, `index.html`, `style.css`, `charts.js`, service worker |
| QA | Tests not tied to one module, independent review, security and performance |
| Coordinator | Documentation, roadmap, this page, integration |
| Owner | What needs him: a live session with his token, iPhone, Discord, real Jolpica, the release |

## Integration checkpoints

| # | Checkpoint | State |
| --- | --- | --- |
| 1 | Contracts and file owners agreed (rounds 1 and 2) | done |
| 2 | Round 1 merged to `beta`, reviewed, image runs | done |
| 3 | Round 2 merged: backend, frontend, QA, docs, `npm test` after each | done |
| 4 | Documentation describes what was merged | done |
| 5 | The owner's real-world checks | open |
| 6 | Release decision and merge to `main` | open |

## Dependencies

- The release waits for checkpoints 4 and 5 and no open critical or high defect.
