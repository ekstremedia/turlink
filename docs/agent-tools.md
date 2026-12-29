# Tools for agents

The repository has its own [MCP](https://modelcontextprotocol.io) server. It tells a coding agent where things are,
which tests a change needs, and how to sign a browser in to a local site. It also moves Mark, a simulated walker for
testing friends and live positions. Everything runs on your machine and needs no key.

## TurLink MCP

After `npm ci`, the server starts with:

```shell
node bin/agent/server.mjs
```

Your agent does this by itself. The repository registers the server as `turlink` for Claude Code (`.mcp.json`), Codex
(`.codex/config.toml`) and Antigravity (`.agents/mcp_config.json`). Approve it when the agent asks. When its code
changes, it refuses calls until it is restarted.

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

`browser_login` and Mark need a development checkout with a local site running: `APP_URL` is `http://localhost:PORT` or
`http://127.0.0.1:PORT`, with a port from 1024. The login answers with a link that works once, within 60 seconds. Open
it in a browser context of its own, one for each account. The link is a credential, so never share it.

The accounts' passwords come from a seed in `.env.agent-mcp`, which git ignores.

## Postgres MCP

The same files register `postgres`, a [separate server](https://github.com/crystaldba/postgres-mcp) for the schema,
query plans and timings. It needs [uv](https://docs.astral.sh/uv/) and reads the Docker stack's database on port 5440 as
`turlink_mcp`. That role cannot write, and sees only what `deployment/postgres/mcp-role.sql` grants. Secrets and
personal data are kept out. A new table must be granted there or named as kept out, or `cargo test --test mcp_role`
fails.

Make the role once, with a password of its own, and run the last command again when a grant changes:

```shell
echo "127.0.0.1:5440:turlink:turlink_mcp:$(openssl rand -hex 24)" >> ~/.pgpass && chmod 600 ~/.pgpass
{ printf "\\set pw '%s'\n" "$(awk -F: '$4=="turlink_mcp" {print $5}' ~/.pgpass)"; cat deployment/postgres/mcp-role.sql; } \
    | docker compose exec -T postgres psql -U turlink -d turlink -v ON_ERROR_STOP=1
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
