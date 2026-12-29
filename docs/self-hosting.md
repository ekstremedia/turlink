# Run your own copy

How to run the site on a Linux server without Docker, here `https://example.org` in `/srv/turlink`. To try it on your
own machine, read [Getting started](getting-started.md) instead.

The licence covers the code, not the name TurLink or its logo. Give your site its own.

On a server, `make deploy`, `make prod-*` and `make routes-*` work for turlink.no only. Use the commands below, and
`./target/release/turlink-web routes:<command>` for [the route catalogue](route-catalogue.md#operating).

## What must be in place

- Rust 1.99 or newer, with `rustup target add wasm32-unknown-unknown`
- Node 22.22.2 or later in the 22 series, 24.15.0 or later in the 24 series, or 26 and up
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

Only `local`, `development` and `testing` may show debug details, use HTTP session cookies or send password resets
to a log. In every other environment TurLink turns debug off and enforces `Secure` and `HttpOnly` on the session
cookie, even if settings copied from a development machine say otherwise. Use HTTPS and a real mail transport.

`CONTACT_EMAIL`, `LEGAL_OPERATOR` and `LEGAL_HOSTING_*` show on `/privacy` as soon as they are set. Without
`CONTACT_EMAIL`, `/.well-known/security.txt` answers `404`. Registration stays closed until the other legal settings are
filled in too, and `./target/release/turlink-web privacy:check` lists what is missing.

The website and apps use self-hosted ALTCHA for new accounts. Every instance needs the same generated `APP_KEY`
and a shared cache that supports atomic inserts (`CACHE_STORE=database` by default, or Redis). Keep entries for
at least five minutes so a proof can only be used once. A missing or short key stops challenge issuance.
No additional service, secret or third-party script is needed. Serve the form over HTTPS or on localhost.

If you distribute mobile apps, release versions that support [the signup check](app-api.md#register-app-only)
before upgrading the server. Older clients can still sign in. For a new account, update the app or use the website.

Some facts about turlink.no are in the code. Change them before you open the site: `SITE_URL` in
`src/support/locale.rs` and the addresses in `public/robots.txt`. Read the texts under `legal.` in `lang/` too. They say
how turlink.no treats data, and they name Norwegian authorities. If a search engine needs proof of ownership, verify
your domain independently through DNS. Keep verification files out of the repository.

The optional `/tech-stack` page shows build and release details. It reads dependency versions recorded at build time,
mobile app versions from the repository and any release record in `storage/app/deployed.json`. It does not probe the
host, database or cache for versions. Leave `TECH_STACK_PASSWORD` unset to keep it locked in production.

## Build and update

Run this in `/srv/turlink` the first time and after every `git pull`:

```shell
npm ci
cargo build --release --locked
./target/release/turlink-web key:generate      # the first time only
./target/release/turlink-web migrate --force
bin/keep-assets.sh aside && (trap 'bin/keep-assets.sh back || exit 1' EXIT; npm run build)
```

Then restart both processes. `GET /up` answers `200` when the server is ready. Take a backup before you update:
migrations cannot be undone.

The last command keeps the previous scripts and styles for a week so that open pages can load them later.
It uses hard links, so keep `public/build/assets` and `storage/app/earlier-assets` on the same filesystem.
The shell runs `back` even if the build fails. If any step fails, fix it before restarting.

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
- Disable request logging or keep only the time and final response status on **every** route. Map and trail tile
  addresses, byte ranges and response sizes can reveal an area. Weather queries contain positions. Paths and
  referrers can contain account details, share codes or password reset links. Omit URLs, headers, bodies and sizes.
- Check both HTTP and HTTPS hosts, any global access logs, error logs and monitoring services. Test with made-up
  requests to a tile, a forecast and a private link. Confirm that none of their details appear in the logs.

## The first account

In production, registration starts closed and only an administrator can open it. Create the first account before
serving the site publicly. Keep the public proxy disconnected throughout setup.

1. Start the server with `APP_ENV=local`, `APP_DEBUG=false`, `SERVER_HOST=127.0.0.1` and `APP_URL=http://localhost:8000`.
2. Reach it through an SSH tunnel, `ssh -L 8000:127.0.0.1:8000 example.org`, and register at
   `http://localhost:8000/register`.
3. Run `./target/release/turlink-web admin:grant <username>`.
4. While the tunnel is open, check registration and route submissions in [`/admin`](administration.md). The local
   defaults are open and the database remembers each switch. Turn off any you want closed.
5. Set `APP_ENV=production` and restore your public HTTPS `APP_URL`. Keep debug off and restart both processes.
   Reconnect the proxy only when the production settings are in effect.

## Backup

Back up the database and `.env`, which holds `APP_KEY`. The database includes readable accounts and tracks.
Encrypt the backups and keep the recovery key separately, outside the backup location and source tree.
Restrict access and test restores with the public proxy disconnected. Tiles and routes can be fetched again.
A restored backup brings back what people have deleted since it was made. Delete that again before reconnecting.
