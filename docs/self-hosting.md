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

`CONTACT_EMAIL`, `LEGAL_OPERATOR` and `LEGAL_HOSTING_*` show on `/personvern` as soon as they are set. Without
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

The optional `/teknologi` page shows build and release details. It reads dependency versions recorded at build time,
mobile app versions from the repository and any release record in `storage/app/deployed.json`. It does not probe the
host, database or cache for versions. Leave `TECH_STACK_PASSWORD` unset to keep it locked in production.

## Route photo storage

Set `FILESYSTEM_DISK` in `.env` for new uploads. The default is `local`. Restart the web server and the
default queue worker after changing settings. Both need the same disks and permissions. TurLink serves photos
through its own URLs, including published photos. Keep all buckets private and leave public bucket access off.

| Disk | Settings |
| --- | --- |
| `local` | `FILESYSTEM_LOCAL_ROOT` defaults to `storage/app/private`. Use a persistent directory outside the web root, shared by all web and queue processes. |
| `s3` | Set `AWS_BUCKET` and `AWS_DEFAULT_REGION`. Use an IAM role or set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. For temporary credentials also set `AWS_SESSION_TOKEN`. |
| `r2` | Set `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. Copy the HTTPS S3 API endpoint from Cloudflare, without the bucket name. TurLink sets region `auto` and uses path-style addressing. |

Use a separate bucket or prefix per installation (`AWS_PREFIX` or `R2_PREFIX`). The app reads, writes and
deletes objects under `route-photos/` within that prefix. For Amazon S3 allow
[`GetObject`, `PutObject` and `DeleteObject`](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html).
For R2 use [Object Read & Write credentials](https://developers.cloudflare.com/r2/api/s3/tokens/) scoped to the bucket.
Other S3-compatible hosts can use `AWS_ENDPOINT` and `AWS_USE_PATH_STYLE_ENDPOINT` on the `s3` disk.

Changing the default leaves existing files where they are. Keep previous roots, buckets, prefixes and access
configured for reads and deletions. Earlier JPEGs in the database continue to work. Back up the database
and each disk together. The server stores a full-size AVIF and a thumbnail. Both can contain the original
camera position. The worker checks every minute for pairs with no remaining reference. It reclaims interrupted
uploads after an hour and retries failed deletions. Account for any version retention on the bucket itself.

After migrating and restarting both processes, test with a synthetic picture on a test route. Submit it from a
place marker and check that a signed-out visitor cannot see either size while it awaits review. Approve it from
the map, then check the thumbnail and full picture as a guest. Verify that the approval email shows the right
place. Delete the picture and check that both URLs stop serving it. Check the worker logs for storage errors
and confirm that the backup includes the configured disk.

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
| `target/release/turlink-web queue:work` | Sends mail, removes unused photo files and deletes expired data |

Start both in `/srv/turlink`, as an ordinary user, and keep them running with Supervisor or systemd. There are examples
in `deployment/supervisor/`, with paths to change. Stop them with `SIGTERM`, and give the server 30 seconds and the worker 60.

## The proxy

- It must run on the same machine. The app believes forwarded headers from `127.0.0.1` and `::1` only.
- It must set `X-Forwarded-For` and `X-Forwarded-Proto`, and drop those a visitor sends.
- `/tiles/` needs byte ranges and no compression. [Host the tiles](map-tiles.md#host-the-tiles) has an example.
- Disable request logging or keep only the time and final response status on **every** route. Map and trail tile
  addresses, byte ranges and response sizes can reveal an area. Weather queries contain positions, and public API
  queries (`api.turlink.no/v1/routes`) carry bounding boxes and search text in the query string. Paths and
  referrers can contain account details, share codes or password reset links. Omit URLs, headers, bodies and sizes.
- To serve the public REST API and developer docs on `api.turlink.no` (or your own `PUBLIC_API_URL`), proxy that
  virtual host with TLS to the same local `turlink-web` listener, preserving `Host` (or `X-Forwarded-Host`),
  `X-Forwarded-For` and `X-Forwarded-Proto`. TurLink isolates the API host so website and account routes answer `404`
  there.
- Check both HTTP and HTTPS hosts, any global access logs, error logs and monitoring services. Test with made-up
  requests to a tile, a forecast and a private link. Confirm that none of their details appear in the logs.

## The first account

In production, registration starts closed and only an administrator can open it. Create the first account before
serving the site publicly. Keep the public proxy disconnected throughout setup.

1. Start the server with `APP_ENV=local`, `APP_DEBUG=false`, `SERVER_HOST=127.0.0.1` and `APP_URL=http://localhost:8000`.
2. Reach it through an SSH tunnel, `ssh -L 8000:127.0.0.1:8000 example.org`, and register at
   `http://localhost:8000/opprett-konto`.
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
