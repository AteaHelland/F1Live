# Configuration

## Environment variables

Set these under `environment:` in `docker-compose.yml`, then run `sudo docker compose up -d`
(a plain `docker restart` doesn't pick up changes). Put secrets in `.env` next to it
(`.env.example` lists them); the compose file passes on the ones it names.

On and off settings (`ALERTS`, `RECORD`, `F1TV_RENEW`, `TRUST_PROXY`) take `1`, `true`, `yes`, `on`
or `0`, `false`, `no`, `off`. `DEMO` and `LIVE_ALWAYS` take only `1`. A number or on/off setting that
can't be used doesn't stop the server: the default is used and the log says so, in a line starting
`setting:`. The log also says when `ALLOWED_HOSTS` has entries that are not names; with none that
is one, the page answers to any name.

| Variable | Default | What it does |
| --- | --- | --- |
| `DEMO` | `0` | `1` plays a simulated race instead of connecting to F1 |
| `LIVE_ALWAYS` | `0` | `1` stays connected to F1 all the time, not just around sessions |
| `BUFFER_SECONDS` | `150` | How much recent data the server keeps, which caps the broadcast delay |
| `F1LIVE_SECRET` | – | Required to change, remove or renew the token, to replace saved sessions with F1's copy, to set up Discord and to send a Discord test; set it in `.env` |
| `ALLOWED_HOSTS` | – | Public names the page is reached at (see [Security](../README.md#security)); set it in `.env` |
| `TRUST_PROXY` | `1` | `1` behind a reverse proxy, `0` when browsers reach the port directly. Decides how visitors are told apart for the [limits](API.md#limits); see [DEPLOYMENT.md](DEPLOYMENT.md#proxy-trust) |
| `F1TV_TOKEN` | – | A token to start with (one saved through settings takes priority) |
| `F1TV_RENEW` | `1` | `0` turns off renewing the token from the F1 session inside it |
| `RECORD_WEEKENDS` | `3` | Race weekends whose sessions keep their replay recording (`0` = all) |
| `RECORD` | `1` | `0` turns recording for replay off |
| `RECORD_LEAD` | `3` | Minutes before a session's scheduled start that recording and replays begin |
| `DATA_DIR` | `./data` (`/data` in the image) | Where everything the server keeps is written |
| `DEMO_SPEED` | `1` | In demo mode, runs the simulated session faster (e.g. `8`) to fill the charts quickly; lap times look odd at high speeds |
| `DEMO_SESSION` | `race` | In demo mode, `quali` plays a qualifying session instead of a race |
| `JOLPICA_URL` | `https://api.jolpi.ca/ergast/f1` | Calendar, standings and results API (change only for testing) |
| `DISCORD_WEBHOOK_URL` | – | Discord channel to post alerts in. A secret: whoever has it can post there |
| `PUSH_CONTACT` | the project's address | How a push service can reach whoever runs this server: `mailto:…` or an `https://` address |
| `ALERTS` | `1` | `0` turns alerts off: none are collected or sent |

Only for testing: `PORT`, `LIVETIMING_URL`, `LIVETIMING_STATIC_URL`, `LIVETIMING_SILENT_SECONDS`,
`F1_CALENDAR_URL`, `F1TV_RENEW_URL` and `DEMO_FFWD` (half-second steps the demo skips at the start).

The sign-in container has its own settings, in [login/README.md](../login/README.md).

## Files in DATA_DIR

Files marked secret are written readable by the server's user only. Treat a copy of the whole
folder (a backup) as secret.

| Path | Content | Secret |
| --- | --- | --- |
| `f1tv-token.txt` | F1 TV token | yes |
| `f1tv-token-meta.json` | Where the token came from and when | |
| `alerts-config.json` | Discord webhook and its rules, saved from the page | yes |
| `push-subscriptions.json` | Devices with push alerts: address, keys, rules, delay | yes |
| `vapid.json` | The server's Web Push key | yes |
| `alerts.json` | The last 500 alerts and what has been raised this session | |
| `profiles.json` | Dashboard profiles (`profiles.json.bad`: one that could not be read) | |
| `analytics/` | What History has worked out per session; made again when deleted | |
| `sessions/` | Saved sessions and recordings | |
| `last-session.json`, `last-history.json` | The current session | |
| `seen.json` | Sessions marked as watched | |
| `schedule.json`, `jolpica/`, `circuits/` | Caches | |
| `probe/` | Reports from `tools/probe.js` | |

A damaged alerts, Discord, push or key file is kept next to the new one as `.bad`, and the log says so.
Deleting `vapid.json` makes a new key at the next start, and every device has to switch push
alerts on again. The key is made at start unless in demo mode or with `ALERTS=0`.

## Alerts on phones and computers

Alerts in the page need nothing. **Notifications** (Web Push) need:

- The page on **https** with a certificate the device trusts. Browsers allow push on secure pages
  only. See [DEPLOYMENT.md](DEPLOYMENT.md#reverse-proxy-and-https).
- The server able to reach the push service of the device's browser (Google, Mozilla, Apple or
  Microsoft) over https.
- On **iPhone and iPad**: first add the page to the Home Screen (Share, Add to Home Screen), open
  it from there, then switch notifications on. This has not been tried on a real
  iPhone yet, see [beta/STATUS.md](beta/STATUS.md).

Then: the bell, Settings, "Notifications on this device", and **Send a test**. At most 50 devices.

## Discord

1. In Discord: channel settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.
2. Either put it in `.env` as `DISCORD_WEBHOOK_URL`, or paste it on the page under the bell,
   Settings, Discord (this asks for `F1LIVE_SECRET` if one is set).
3. Choose what is sent and how long to wait (0 to 120 seconds, to match the broadcast), and press
   **Send a test**.

A webhook saved on the page takes priority over the variable. Removing the saved one falls back to
the variable. The address is never shown again or logged. At most 25 messages a minute; what is
over is folded into one "and N more". Nothing is sent in demo mode.
