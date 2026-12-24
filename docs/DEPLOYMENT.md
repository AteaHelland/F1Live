# Deployment

## Install

A machine with Docker and the Compose plugin:

    git clone <this-repo-url> f1live
    cd f1live
    mkdir -p data && sudo chown 1000:1000 data
    cp .env.example .env        # fill in, then: chmod 600 .env
    sudo docker compose up -d --build

Open `http://<server-ip>:3080`. To check that it's running:

    curl -s localhost:3080/healthz      # → {"ok":true,...}

Settings are in [CONFIGURATION.md](CONFIGURATION.md). The container may use up to 3 GB of memory
(`mem_limit`); comparing laps reads recordings into memory.

## Update

    git pull
    sudo docker compose build --pull
    sudo docker compose up -d

The image is built locally, so `docker compose pull` alone won't update it. Don't update during a
session. After an update, reload the page in your browser.

## Reverse proxy and https

Needed for notifications and "keep screen awake", and wise when you paste the token. With Caddy:

    f1.example.com {
        reverse_proxy <server-ip>:3080
    }

For a name only you use at home, add `tls internal`; every device then has to trust Caddy's local
certificate authority.

With nginx:

    location / {
        proxy_pass http://<server-ip>:3080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_read_timeout 1h;
    }

- `/api/stream` is a server-sent events stream: the proxy must not buffer it or cut it off after a
  short time. The server sends a comment every 15 seconds.
- Keep the `Host` (or set `X-Forwarded-Host`), or changes from the page are refused with 403.
- With a public name, set `ALLOWED_HOSTS` and put a sign-in in front: the page has none.

## Proxy trust

`TRUST_PROXY` (in `.env`, default `1`) says who to believe about who is asking, for the
[limits](API.md#limits). Leave it at `1` when everyone comes through a reverse proxy that adds
`X-Forwarded-For`, as both examples above do: visitors are then told apart by that address. Set `0`
when browsers reach port 3080 directly, because anyone can write that header. The compose file
publishes 3080 on all interfaces, so with a proxy and `1` the port can still be reached past it;
close it with a firewall, or publish it only on an address that the proxy uses (`ports` in
`docker-compose.yml`). With `0` behind a proxy, everyone counts as one visitor.

## Backup

Everything is in `data/`. Stop the container for a clean copy:

    sudo docker compose stop
    sudo tar czf f1live-backup.tar.gz data .env
    sudo docker compose start

The archive holds secrets (token, webhook, push key and subscriptions, `.env`): keep it private.
To restore, stop, put `data/` back, `sudo chown -R 1000:1000 data`, start. Recordings are most of
the size.

## Rollback to the version before the beta

The last commit without the beta is `5e1f2af`. Take a backup first.

    git checkout 5e1f2af
    sudo docker compose up -d --build

To return: `git checkout <branch>` and build again.

The beta adds these to `data/`: `alerts.json`, `alerts-config.json`, `push-subscriptions.json`,
`vapid.json`, `profiles.json` and `analytics/`. Notifications and Discord stop with the old version,
and profiles are not shown there.

The version before the beta ignores these files. This was tested with one data folder: old version, beta,
old version, beta, with nothing lost.