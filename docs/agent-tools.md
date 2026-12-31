# Tools for agents

The repository has its own [MCP](https://modelcontextprotocol.io) server. It tells a coding agent where things are,
which tests a change needs, and how to sign a browser in to a local site. It also moves Mark, a simulated walker for
testing friends and live positions. Everything runs on your machine and needs no key.

## Whole test suites

An agent that starts a whole suite makes a person wait for what the pipeline does anyway. `bin/agent/whole-suite.sh` stops
`make verify`, `make test`, `npm test` and unfiltered runs of `bin/rust-tests.sh`, component tests and browser tests.
It knows an agent by the variable its tool sets for commands it runs (`CLAUDECODE`, `CODEX_THREAD_ID` or `ANTIGRAVITY_AGENT`).
People and GitHub are never stopped, and `TURLINK_FULL_SUITE=1` lets an agent through when it was asked for everything.

Run the tests you wrote and the checks that cover the change. Use `check_plan` to find them. For browser tests,
name the spec even with `--last-failed`, or [limit the project](testing.md#flaky-or-broken) when filtering by title.
The WebKit layout check runs on its own. The `big` and `speed` projects need `--no-deps`.

The script cannot stop a plain `cargo test`, which reads nothing of ours before it starts. [The rules](../AGENTS.md#checks) cover
that. To add another agent, put its variable in the script and in `tests/whole_suite.test.mjs`.

## TurLink MCP

After `npm ci`, the server starts with:

```shell
node bin/agent/server.mjs
```

The repository registers this command as `turlink` for Claude Code (`.mcp.json`), Codex (`.codex/config.toml`) and
Antigravity (`.agents/mcp_config.json`). Review the registrations and the checkout before letting an agent start
them. A pull request can change the commands or the scripts they run. Examine untrusted changes in isolation
with synthetic data, without access to credentials, Docker or your local databases. The TurLink server refuses
calls after its code changes until it is restarted.

| Tool | What it does |
| --- | --- |
| `project_guide` | Lists the areas of the project, or the code, tests and documents of one `area` |
| `find_existing` | Finds a name, phrase, route or test ID in the checkout, declarations first |
| `project_commands` | Looks up Make targets and npm scripts. It runs nothing. |
| `check_plan` | Names the tests, builds and preparations a change needs. It runs nothing. |
| `project_context` | Shows the branch, pending changes, whether the served build matches, and whether the local site answers |
| `translations` | Finds the site's texts by the start of their key, in all four languages |
| `gpx_fixtures` | Lists the made-up GPX files for tests, with what each should give |
| `browser_login` | Signs a browser in as a made-up account: `primary`, `secondary` or `mark` |
| `mark_walk` | Moves Mark along a route |
| `dev_friend` | Sets Mark up, and answers, asks and shares as him |

Use the first two before you design something, and `check_plan` before you test.

By default, `project_commands` reads the repository's Makefile and npm scripts. To list local maintainer commands
as well, set `TURLINK_MAINTAINER_MK` to the absolute path of a trusted makefile in the server's environment.
Make also includes that file when the variable is set. Keep it unset when reviewing other people's code.
A makefile can execute commands as soon as Make reads it.

`browser_login` and Mark need a development checkout with a local site running: `APP_URL` is `http://localhost:PORT` or
`http://127.0.0.1:PORT`, with a port from 1024. The login answers with a link that works once, within 60 seconds. Open
it in a browser context of its own, one for each account. The link is a credential, so never share it.

The accounts' passwords come from a seed in `.env.agent-mcp`, which git ignores.

## Postgres MCP

The same files register `postgres`, a [separate server](https://github.com/crystaldba/postgres-mcp) for the schema,
query plans and timings. It needs [uv](https://docs.astral.sh/uv/) and reads the Docker stack's database on port 5440 as
`turlink_mcp`. Use a local database with synthetic data. The read-only role sees migrations and selected user
metadata, including IDs and account status. See `deployment/postgres/mcp-role.sql` for the exact grants. A new
table must be granted there or named as kept out, or `cargo test --test mcp_role` fails.

For [a second clone](getting-started.md#a-second-clone), replace `5440` in **both** commands below with its
`DB_PORT`. Point the agent at the same port before starting it. For example, with port `15440`, set
`TURLINK_MCP_DATABASE_URI=postgresql://turlink_mcp@127.0.0.1:15440/turlink` in the environment of Claude Code or
Antigravity. For Codex, change `DATABASE_URI` locally in `.codex/config.toml`. Keep that edit out of Git.
The default port may reach another checkout’s database.

After migrations, make the role with a password of its own. The first command stores a 48-digit hexadecimal
password in `~/.pgpass`. Skip it if you already made this entry. To refresh grants, repeat the second command.

```shell
(umask 077 && touch ~/.pgpass && chmod 600 ~/.pgpass && \
  pw=$(openssl rand -hex 24) && printf '127.0.0.1:5440:turlink:turlink_mcp:%s\n' "$pw" >> ~/.pgpass)
{
  awk -F: '/^127[.]0[.]0[.]1:5440:turlink:turlink_mcp:/ && $5 ~ /^[0-9a-f]+$/ && length($5) == 48 {
    print "\\set pw", $5
    exit
  }' ~/.pgpass
  cat deployment/postgres/mcp-role.sql
} | docker compose exec -T postgres psql -X -U turlink -d turlink -v ON_ERROR_STOP=1
```

## Mark, the simulated walker

Friendship, sharing and live positions take two people. Mark is the other one. He is an ordinary account on your local
site, `mark_skog`, and does everything through the same API as the apps. His tools refuse any site that is not
local.

He has three finished private walks to share, and one walk at a time that moves. A moving walk gets a new position every
five seconds, at walking pace.

Set him up once with `make mark`, the panel's button, or `dev_friend` with the action `ensure`. It is safe to repeat.
The server must run from this checkout, with a built frontend (`npm run build`) or Vite's dev server.

His state is in `.env.mark-state`, which only works together with `.env.agent-mcp`. Keep both.

### From the administrators' panel

Sign in as [an administrator](administration.md#the-first-administrator) and open `/admin/mark`. The page exists only on
a local site. It needs `node` on the server's `PATH`.

1. Press **Set up Mark**.
2. Under **New walk**, choose a route and how far along it he starts, and press **Start the walk**.
3. Ask `mark_skog` to be your friend, on the Friends page.
4. Leave the map open. While the panel moves him, Mark accepts requests and shares his walk live with all his friends.

**Stop sharing** ends the live sharing for the rest of this walk. When the server restarts, Mark pauses. To test the
other direction, let Mark ask you under **New request from Mark**.

**Open as Mark** opens a tab signed in as him. It needs `SESSION_DRIVER=database` and the panel opened on `localhost`.
His tab opens on `127.0.0.1`, so the two sign-ins do not mix.

### Drive Mark along a route

An agent does the same with its tools. Here he answers no requests and shares nothing by himself.

| Call | Result |
| --- | --- |
| `mark_walk {"action":"routes"}` | The routes he knows |
| `mark_walk {"action":"start","route":"trollstien","atPercent":50}` | A new walk that is already halfway |
| `mark_walk {"action":"advance","toPercent":75}` | The positions that are due by now, up to 75 percent |
| `dev_friend {"action":"request-live","peer":"your_username","liveTripId":"..."}` | A friend request that offers the walk live |
| `mark_walk {"action":"stop-sharing","tripId":"..."}` | The offer or the live sharing ends |
| `mark_walk {"action":"finish"}` | The walk ends |

`mark_walk` with the action `status` gives the trip's ID, the progress and what to do next. Ask it after a lost reply or
an error, before you try again.

An offer needs two accounts with no friendship or waiting request between them. It is renewed only while Mark moves, and
lapses within a minute after.

In a terminal, `make mark-walk` keeps him moving until Ctrl-C, which pauses him. A starting point goes on the same line:

```shell
make mark-walk action=start route=trollstien at_percent=40
make mark-walk
make mark-demo peer=your_username    # asks to be friends, and shares two finished walks once you are
make mark-status
```

The panel and a terminal cannot move him at the same time. `project_commands` with the filter `mark` lists the other
targets, such as blocking, repairing a missing walk and making a route of your own. Such a route stays in
`.env.mark-route`, which git ignores.

## Keeping the guide current

`bin/agent/guide.mjs` is what `project_guide` and `check_plan` answer from. For each area it names the code, the tests,
the document sections and what to reuse. `bin/agent/reviewed.json` holds a fingerprint of each at the last review.

```shell
npm run test:guide
```

This fails when a named file or section has changed since then, or is gone. It cannot tell whether the advice is still
right, so somebody has to look:

1. Read the change and the area's entry in the guide. Correct the paths, headings, tests and advice.
2. Record the areas you read, and only those: `npm run mcp:review -- sharing trips`
3. Commit `reviewed.json` with your change.

A new feature is not found by itself. Add its files and tests to an area, or make a new area.
