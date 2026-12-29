# Getting started

From a clone to a running site on your machine, and then a faster way to edit it.

## Start with Docker

You need Git, Make and Docker with Compose. The rest runs in containers.

```shell
git clone https://github.com/ekstremedia/turlink.git && cd turlink
cp .env.example .env
make up
make logs
```

On Linux, first set `UID` and `GID` in `.env` if `id -u` prints another number than 1000.

The first start compiles everything, which takes several minutes. Then open <http://localhost:8140>. Use `localhost`,
not `127.0.0.1`, because passkeys are tied to the name.

| Command | What it does |
| --- | --- |
| `make deploy NO_PULL=1` | Builds your changes, migrates and restarts |
| `make restart` | Reads `.env` again |
| `make cmd c='route:list'` | Runs a command of the app |
| `make down` | Stops the containers. `make clean` also **deletes the database** |

`make help` lists the rest.

## Make an account

Register at `/en/register`. To become [an administrator](administration.md), run `make cmd c='admin:grant <username>'`
and open `/en/admin`.

## Mail

The containers send mail to port 1025 on your machine. The site works with nothing there. To read the mail at
<http://localhost:8025>, start a catcher:

```shell
docker run -d --name mailpit -p 127.0.0.1:8025:8025 -p 1025:1025 \
  -e MP_SMTP_AUTH_ACCEPT_ANY=1 -e MP_SMTP_AUTH_ALLOW_INSECURE=1 axllent/mailpit
```

## The map

The map files are over 5 GB and are not in Git. Without them you can record walks and open GPX files, but the lines lie
on an empty background and a note says so.

The quick way is the small map the tests use, about ten kilometres of Jotunheimen. Set this in `.env`, run
`make restart` and open <http://localhost:8140/en/map#12/61.51/8.73>.

```shell
TILES_PATH=tests/fixtures/tiles
```

For the whole of Norway, take that line out again, because the build writes to that folder. Then
[build the real tiles](map-tiles.md#build-the-real-tiles), which takes Java and about 15 GB of space.

## What is switched off

These use other people's services or data. Read the terms, set them in `.env` and run `make restart`.

| Feature | Setting |
| --- | --- |
| [Forecast and rain](weather.md) | `YR_ENABLED=true`, and `YR_USER_AGENT` with your site's name and a way to reach you. Without it the site does not start |
| Rain radar | `RADAR_ENABLED=true`, and `YR_USER_AGENT` |
| Danger warnings | `WARNINGS_ENABLED=true`, and the forecast for those from MET Norway |
| Satellite pictures | `SATELLITE_ENABLED=true`, if you have the right to use them |
| Trails | An import, see [the route catalogue](route-catalogue.md) |

## The fast edit loop

Run the app on your machine and keep only the databases in Docker. You need the Rust and Node versions in `Cargo.toml`
and `package.json`, and once `rustup target add wasm32-unknown-unknown`. Change these lines in `.env`. Do not add them
at the end: if a name is there twice, the first one counts.

```shell
SERVER_PORT=8140
DATABASE_URL=postgres://turlink:secret@127.0.0.1:5440/turlink
REDIS_URL=redis://127.0.0.1:6390
```

```shell
docker compose stop turlink
npm ci
cargo run -- migrate
npm run dev
```

The server restarts when Rust changes, and the page updates when Vue or CSS does. After a change in `crates/`, start
`npm run dev` again. Mail is written to the log.

## A site for a worktree

The containers always run the main checkout. To work on a branch beside it, leave them up and run:

```shell
make worktree name=gpx-preview
```

This makes the branch `feat/gpx-preview`, a directory beside this one, databases and a port, and prints the address. It
needs the tools above and `psql`. The new site has no accounts, and an `.env` of its own where the small map must be set
again. `make site` and `make site-stop` start and stop it. `make worktree-remove` deletes the directory and its
databases, not the branch.

## When something goes wrong

| You see | Do this |
| --- | --- |
| A port is taken | Set `APP_PORT` (and the port in `APP_URL`), `DB_PORT` or `REDIS_PORT` in `.env`, then `make up` |
| The build is killed | Memory ran out. Set `CARGO_BUILD_JOBS=2` in `.env`, then `make up` |
| The containers may not write, on Linux | Set `UID` and `GID` as above, then `make clean`, `make build` and `make up` |
| `npm ci` or `cargo` may not write, on Linux | Docker made the folders: `sudo chown -R "$USER" node_modules target` |
