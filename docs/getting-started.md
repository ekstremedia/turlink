# Getting started

From a clone to a running site on your machine, and then a faster way to edit it.

## Start with Docker

You need Git, Make and Docker with Compose. Use Docker Engine 28 or newer for
[loopback port bindings](https://docs.docker.com/engine/network/port-publishing/). The rest runs in containers.

Use a checkout you trust. Build scripts run code from it, and the containers mount the checkout, including its
`.env`. Review unfamiliar pull requests in a separate environment with made-up data and no access to credentials,
your Docker socket or other local databases.

```shell
git clone https://github.com/ekstremedia/turlink.git && cd turlink
cp .env.example .env
```

Before the first `make up`, check these two things.

- On Linux, set `UID` and `GID` in `.env` to the results of `id -u` and `id -g` if either differs from 1000.
- If you already have a TurLink checkout, [give this one its own name and ports](#a-second-clone).

```shell
make up
make status
```

The first build takes several minutes. Follow it with `make logs` (Ctrl+C stops following the log). Run
`make status` again until the `turlink` service is healthy. Open <http://localhost:8140> in your browser.
Passkeys are tied to the name `localhost`. To check the API, open <http://localhost:8140/api/auth/terms>.
The JSON response includes the terms version (`null` on a fresh local site), whether signup requires ALTCHA
and whether the server offers username suggestions.

| Command | What it does |
| --- | --- |
| `make update-web` | Fast-forwards the current branch, builds Rust in the running app container and restarts only the web server. Use `NO_PULL=1` for local edits. |
| `make deploy NO_PULL=1` | Builds your changes, migrates and restarts |
| `make restart` | Restarts the containers to read app settings again. For Compose settings such as ports or `DOCKER_MAIL_HOST`, run `make up` |
| `make cmd c='route:list'` | Runs a command of the app |
| `make down` | Stops the containers. `make clean` also **deletes the database** |

Use `make update-web` for server code, translations and styles embedded in public pages. A failed pull or build stops
the update before the restart. Use `make deploy` when you also need migrations, frontend assets or updated workers.

Once the local server has this feature, visits during `make update-web` and `make deploy` show a campsite while
the build runs. The browser waits through the restart and opens the address you asked for, including its query and
fragment. Pages already open stay put. Production keeps serving the current site during the build.

`make help` lists the rest.

## A second clone

Compose uses the directory name by default. Two directories called `turlink`, even under different parents, can
share a database and replace each other's containers. Before starting a second clone, add a unique project name
and edit the existing settings in its `.env`. Use free ports on your machine. Here is one possible setup.

```shell
COMPOSE_PROJECT_NAME=turlink_demo
APP_URL=http://localhost:18140
APP_PORT=18140
DB_PORT=15440
REDIS_PORT=16390
```

Use the new port in the links below. Worktrees made from this clone use its database and Redis ports.
Keep the project name for the life of this checkout so that `make down` reaches the right containers.

## Make an account

Open `/en/opprett-konto` or follow **Create account** below the login heading. Use made-up details for a local test.
Leave the username blank and move out of the name field to try a suggestion. For example, `Åse Nord` gives
`aasenord`, with four random digits added if it is taken. You can replace it before signing up. Other people
can find you by username.

The browser runs the signup check in the background. Use `localhost` or HTTPS. In your profile you can change
your name, username and email. Changing your email requires your current password.

To become [an administrator](administration.md), run `make cmd c='admin:grant <username>'` with the username
you chose and open `/en/admin`.

### Accounts that are always there

To skip all that, use the accounts your own sites start with. `testtestesen` is an ordinary test user and
`vennvennesen` a second one. For an administrator, fill in the name, username and email of `TEST_ADMIN_…` in `.env`.

Each site makes up a password for each account and keeps it in `.env.accounts`, which Git ignores. To have the same
password on every site, set `TEST_USER_PASSWORD`, `TEST_FRIEND_PASSWORD` or `TEST_ADMIN_PASSWORD` in `.env` before the
account is made. Use passwords you have nowhere else.

The accounts are made when the containers start, by `make deploy` and `make fresh`, and on every
[worktree site](#a-site-for-a-worktree), which takes these lines from the main checkout's `.env`. For a site you run
with Cargo, use `cargo run -- dev:accounts`. An account that is there already keeps its password. `dev:accounts` only
works with a local `APP_ENV`, `APP_URL` and database, and never on the machine that runs the live site.

The login page of these sites has a button that signs you in as the administrator, on your own machine only.
`make accounts` lists the site's accounts and their passwords. One that was changed on the site, or that belongs to an
account you made yourself, is `unknown`. Do not paste the list anywhere.

With an administrator filled in too, every worktree site also starts with something to try things on, the same for
everybody:

- **Walks.** The administrator and the test user have some each, all made from `gpx/Trollstien.gpx`.
- **A friend.** The second test user, `vennvennesen`, is the administrator's friend and shares a walk with them.
- **Requests to answer.** The test user has sent the administrator a friend request, suggested a route, and added four
  photos to a route of the administrator's: two along it, and one each on a parking and a water marker. The friend has
  suggested a change to that route and reported a fallen tree on it. All but the friend request wait at
  `/admin/turforslag`.

None of this sends mail when the site is set up. What you do with it afterwards does. An account that has walks of its
own gets none of these. The routes and photos are in `tests/fixtures/review-requests`, shared on purpose. To have it all
back as it was, run [`make site-reset`](#a-site-for-a-worktree).

## Mail

The site can run without a mail catcher. To read test mail, first run `make up` as above. Set
`DOCKER_MAIL_HOST=mailpit` in `.env` and start [Mailpit](https://mailpit.axllent.org/docs/configuration/runtime-options/)
on the app's [Compose network](https://docs.docker.com/compose/how-tos/networking/). For a checkout called `turlink`
the default network is `turlink_default`. For the second clone above, use `turlink_demo_default` instead and
choose a unique container name and free host ports. Keep the network alias `mailpit` and container ports as shown.

```shell
docker run --rm -d --name turlink-mailpit --network turlink_default --network-alias mailpit \
  -p 127.0.0.1:8025:8025 -p 127.0.0.1:1025:1025 \
  -e MP_SMTP_AUTH_ACCEPT_ANY=1 -e MP_SMTP_AUTH_ALLOW_INSECURE=1 axllent/mailpit
make up
```

The app container reaches `mailpit:1025` directly. A worktree on the host uses `127.0.0.1:1025` by default.
If you published SMTP on a different host port, change `MAIL_PORT` in the worktree’s `.env`, then run
`make site-stop` and `make site` there. Read the mail at
<http://127.0.0.1:8025>. Keep both host ports on loopback. The inbox may contain password reset links.
Run `docker stop turlink-mailpit` (use the name you chose) before `make down` to free the network and discard the test mail.

The Compose setup above catches welcome and password reset emails. The friend mail demo is stricter.
It only sends to a catcher at port 1025 on your own machine: `host.docker.internal` for the local Docker site and
`127.0.0.1` for a worktree's, with `turlink` as username and password. Its recipients are made up. With
`DOCKER_MAIL_HOST=mailpit`, the invitation preview returns `404` and friend requests send no email.

## The map

The map files are over 5 GB and are not in Git. Without them you can record walks and open GPX files, but the lines lie
on an empty background and a note says so.

The quick way is the small map the tests use, about ten kilometres of Jotunheimen. Set this in `.env`, run
`make restart` and open <http://localhost:8140/en/kart#12/61.51/8.73>.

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
| [Gravatar profile pictures](sources.md#gravatar) | `GRAVATAR_LOOKUPS=true`. Only the account owner can request an import, after verifying their email |
| Trails | An import, see [the route catalogue](route-catalogue.md) |

## The fast edit loop

Run the app on your machine and keep only the databases in Docker. You need the Rust and Node versions in `Cargo.toml`
and `package.json`, and once `rustup target add wasm32-unknown-unknown`. Change these lines in `.env`. Do not add them
at the end. If a name is there twice, the first one counts. If you changed ports, use your own app, database and
Redis ports here too.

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

This creates `feat/gpx-preview` from `origin/main` or uses the existing branch. It builds and starts a site in a
sibling directory with its own databases, port and `.env`. You need the local build tools above, `psql`, `curl`
and Perl. By default the map reads the main checkout's `storage/tiles`. To use the small map instead, set
`TILES_PATH=tests/fixtures/tiles` in the new `.env`, then run `make site-stop` and `make site` there.

To opt into an admin on this clone's local sites when `.env` has no `TEST_ADMIN_PASSWORD`, run `bin/worktree-admin.sh` once. It prompts for a username,
email and local-only password and needs `htpasswd`. It keeps the username, email and bcrypt hash in a private
`turlink-worktree-admin` file in Git's common directory. Only use trusted branches and keep the site off tunnels.
`make worktree` and `make site` create the account on loopback after migrations. An existing admin with the
same username and email keeps its password. Other collisions stop setup. Remove the file to stop future
seeding. Existing admins retain their role until you run `target/release/turlink-web admin:revoke USERNAME`
in the relevant worktree.

New sites start with [the accounts in `.env`](#accounts-that-are-always-there), no copied account or marked routes, and
satellite imagery off. You can add options to
`make worktree` or use them later in the worktree, for example `make site with=weather,routes`.

| Option | What it adds |
| --- | --- |
| `routes` | The main site's marked trails, about 500 MB. `make site-routes` also copies them. |
| `weather`, `radar`, `warnings` | The selected services. Weather and radar come along by themselves when the main checkout's `.env` has them on. Weather and radar use the main checkout's `YR_USER_AGENT`. Weather also needs `YR_ENABLED=true` there. |
| `satellite` | The [satellite layer](map-tiles.md#the-satellite-layer), subject to its licence and each visitor's choice. |
| `account` | The main site's local account named by `PROD_SYNC_USER` in the main checkout's `.env`, including its password hash, passkey records, map settings and finished trips. An existing copy is left alone, but one that has nothing yet becomes the copy, password included. |

Use `with=account` only on a trusted branch with a test account. The copy reads the local database.
`PROD_SYNC_USER` also selects the Docker site's local login shortcut when `.env` names no administrator. A successful `make site with=account` restarts
a running worktree site to enable that shortcut there. Changed map options also restart the site. Omitting an
option later leaves copied data and saved settings in place.

Run these in the worktree while you work on it:

| Command | What it does |
| --- | --- |
| `make dev` | Starts the site, and Vite beside it until you press Ctrl-C. Changes in Vue, TypeScript and CSS show at once, without a build |
| `make site` | Builds what changed, runs new migrations and restarts the site if it has to. Use it after a change in Rust or `lang/`, also while `make dev` runs in another terminal. When nothing changed it takes a few seconds |
| `make site-reset` | Asks first, then empties this worktree's own database and fills it as on a new site. Settings and builds stay |
| `make info` | Shows the site’s addresses, mail, database and logs, and the other sites. Works in the main checkout too |
| `make site-status` | Shows what is running |

After a change in `crates/`, start `make dev` again. Once it has ended, the site shows the frontend that was built last,
and `make site` builds it again.

Each worktree site reserves two Redis databases, even while stopped. The default stack has room for seven
such sites. When you are done, `make worktree-remove` asks before removing the directory and dropping the
worktree’s PostgreSQL databases. It releases the Redis database numbers without clearing their contents.
The Git branch stays.

## When something goes wrong

| You see | Do this |
| --- | --- |
| A port is taken | Set `APP_PORT` (and the port in `APP_URL`), `DB_PORT` or `REDIS_PORT` in `.env`, then `make up` |
| The build is killed | Memory ran out. Set `CARGO_BUILD_JOBS=2` in `.env`, then `make up` |
| The containers may not write, on Linux | Set `UID` and `GID` as above, then `make build` and `make up`. Check ownership of existing volumes before deleting any data |
| `npm ci` or `cargo` may not write, on Linux | Docker made the folders: `sudo chown -R "$USER" node_modules target` |
