# F1 TV sign-in

A companion container that keeps the dashboard's F1 TV token fresh. It reads the subscription
token from formula1.com and sends it to the dashboard. The dashboard's settings then show
"Gathered automatically from formula1.com".

## How it works (manual mode, the default)

F1's bot protection refuses sign-ins typed by a script, so you sign in yourself, from any
phone, tablet or computer on your network:

1. Open `http://<server-ip>:3081` and tap **Sign in to F1**.
2. A new tab shows the server's browser (a real Chromium, through noVNC). Sign in to your F1
   account there. On a phone or tablet, tap the handle on the left edge for the keyboard.
3. The container sees the new token, sends it to the dashboard and closes the window. The
   window also closes by itself after 15 minutes.

After that the container keeps the browser session in `data/` and doesn't type anything:
every 6 hours it reloads formula1.com in that session and picks up a newer token when F1
hands one out. When F1 stops doing that and the token has less than 36 hours left, `/status`
turns red, so Uptime Kuma tells you to sign in again before a race weekend.

The sign-in window (port 3082) only answers while a sign-in is open, and every window gets a
new random password, which the page passes on for you. Changing the token and opening a window
need the dashboard's `F1LIVE_SECRET`; the page asks for it once and remembers it. Keep 3081
and 3082 on your home network (or behind your VPN); don't forward them to the internet.

### Password mode

With `SIGNIN_MODE=password` the container signs in with `F1_EMAIL` and `F1_PASSWORD` in a
headless browser, like earlier versions did. F1 may refuse it ("Sorry something went wrong").
It stops after 3 failed tries so the account doesn't get locked, and saves what the browser saw
to `data/last-error.png` and `data/after-submit.png`.

## Install

From the dashboard folder:

    cd login
    cp .env.example .env
    nano .env                          # F1LIVE_SECRET (and email/password for password mode)
    chmod 600 .env
    mkdir -p data && sudo chown 1000:1000 data

In `docker-compose.yml`, set `DASHBOARD_URL` to the address the container can reach the
dashboard on, usually `http://<server-ip>:3080`. Then:

    sudo docker compose up -d --build
    sudo docker logs -f f1tv-login

Then open `http://<server-ip>:3081` and sign in. When it's working, the log shows
`new token sent to dashboard`. The first build takes a few minutes, because it downloads
Chromium.

## Check and renew

    curl -s localhost:3081/status           # 200 when the token is valid, 503 when not
    curl -s -X POST localhost:3081/run      # check now (manual mode: reload the saved session)
    curl -s -X POST -H "X-F1Live-Secret: $SECRET" localhost:3081/run   # when F1LIVE_SECRET is set

Manual runs are limited to one every few minutes. A monitor on `http://<server-ip>:3081/status`
(Uptime Kuma or similar) goes red when you need to sign in again, the token has expired or
renewal keeps failing, so you find out before a race weekend.

## Settings

Set these in `docker-compose.yml`:

| Variable | Default | What it does |
| --- | --- | --- |
| `DASHBOARD_URL` | `http://192.168.1.250:3080` | Where to send the token. Change this |
| `CHECK_HOURS` | `6` | How often to check the token |
| `RENEW_HOURS` | `36` | Renew when less than this many hours are left |
| `MAX_FAILURES` | `3` | Failed sign-ins in a row before it stops trying |
| `SIGNIN_MODE` | `manual` | `manual`: you sign in on the page; `password`: the container types it |
| `SIGNIN_MINUTES` | `15` | How long a sign-in window stays open |
| `PORT` | `3081` | Sign-in page, `/status` and `/run` |
| `VNC_PORT` | `3082` | The sign-in window (noVNC) |

`F1_EMAIL`, `F1_PASSWORD` and `F1LIVE_SECRET` go in `.env`, which is kept out of git.
`F1LIVE_SECRET` must match the dashboard's; it's sent with each new token and required for
`POST /run`.

## Troubleshooting

- **"F1 showed a bot check (captcha)"**: F1 wants proof you're human. Paste a token by hand
  this time, then `curl -X POST localhost:3081/run` later.
- **"F1 rejected the sign-in"**: check the email and password in `.env`, then run
  `sudo docker compose up -d` and `/run` again.
- **"couldn't find the sign-in form"**: F1 has probably changed its sign-in page. Look at
  `data/last-error.png` and the log, which shows the page it ended up on.

## Updating

    sudo docker compose build --pull
    sudo docker compose up -d
