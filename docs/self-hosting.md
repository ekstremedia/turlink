# Run your own copy

How to run the site on a Linux server without Docker, here `https://example.org` in `/srv/turlink`. To try it on your
own machine, read [Getting started](getting-started.md) instead.

The licence covers the code, not the name TurLink or its logo. Give your site its own.

On a server, `make deploy`, `make prod-*` and `make routes-*` work for turlink.no only. Use the commands below, and
`./target/release/turlink-web routes:<command>` for [the route catalogue](route-catalogue.md#operating).

## What must be in place

- Rust 1.99 or newer, with `rustup target add wasm32-unknown-unknown`
- Node 22.18+, 24.11+ or 26+
- PostgreSQL 19 with PostGIS 3. A superuser runs `CREATE EXTENSION postgis` in the site's database first.
- [Map tiles](map-tiles.md), built on another machine and copied to `TILES_PATH`
- A web server with a certificate in front, on the same machine

Redis is not needed, unless you choose it for the cache.

## Settings

Copy `.env.example` to `.env`. In production these matter most:

| Setting | Value |
| --- | --- |
| `APP_ENV`, `APP_DEBUG` | `production` and `false` |
| `APP_URL` | `https://example.org`. Passkeys belong to this host and stop working if it changes. |
| `DATABASE_URL` | The only database setting that is read |
| `MAIL_MAILER` | `smtp`, with the other `MAIL_*` settings. Without it, no password can be reset by email. |
| `CONTACT_EMAIL`, `LEGAL_*` | Who runs the site and where, and how it handles personal data. Write these yourself. |

`CONTACT_EMAIL`, `LEGAL_OPERATOR` and `LEGAL_HOSTING_*` show on `/privacy` as soon as they are set. Without
`CONTACT_EMAIL`, `/.well-known/security.txt` answers `404`. Registration stays closed until the other legal settings are
filled in too, and `./target/release/turlink-web privacy:check` lists what is missing.

Some facts about turlink.no are in the code. Change them before you open the site: `SITE_URL` in
`src/support/locale.rs` and the addresses in `public/robots.txt`. Read the texts under `legal.` in `lang/` too. They say
how turlink.no treats data, and they name Norwegian authorities. Delete `public/BingSiteAuth.xml`, which proves to Bing
who owns turlink.no.

## Build and update

Run this in `/srv/turlink` the first time and after every `git pull`:

```shell
npm ci
cargo build --release --locked
./target/release/turlink-web key:generate      # the first time only
./target/release/turlink-web migrate --force
npm run build
```

Then restart both processes. `GET /up` answers `200` when the server is ready. Take a backup before you update:
migrations cannot be undone.

## The two processes

| Command | Work |
| --- | --- |
| `target/release/turlink-web` | The web server, on `127.0.0.1:8000` unless `SERVER_HOST` and `SERVER_PORT` say otherwise |
| `target/release/turlink-web queue:work` | Sends mail, and deletes expired data every hour |

Start both in `/srv/turlink`, as an ordinary user, and keep them running with Supervisor or systemd. There are examples
in `deployment/supervisor/`, with paths to change. Stop them with `SIGTERM`, and give the server 30 seconds and the worker 60.

## The proxy

- It must run on the same machine. The app believes forwarded headers from `127.0.0.1` and `::1` only.
- It must set `X-Forwarded-For` and `X-Forwarded-Proto`, and drop those a visitor sends.
- `/tiles/` needs byte ranges and no compression. [Host the tiles](map-tiles.md#host-the-tiles) has an example.
- Keep out of the access log what shows where people look, or opens something: `/tiles/`, the query strings under
  `/api/` and `/account/`, and the codes in `/t/`, `/api/shared/` and `/reset-password/`.

## The first account

In production, registration starts closed and only an administrator can open it. So make the first account before the
site has run in production:

1. Start the server with `APP_ENV=local` and `APP_URL=http://localhost:8000`.
2. Reach it through an SSH tunnel, `ssh -L 8000:127.0.0.1:8000 example.org`, and register at
   `http://localhost:8000/register`.
3. Run `./target/release/turlink-web admin:grant <username>`.
4. Set both settings back and restart.

This also turns the registration switch on. Turn it off in [`/admin`](administration.md) if you want no new accounts.

## Backup

Back up the database and `.env`, which holds `APP_KEY`. Tiles and routes can be fetched again. A restored backup brings
back what people have deleted since it was made. Delete that again.
