# TurLink Makefile:
#   - context and local verification for development checkouts,
#   - helpers for the Docker stack (development machines only),
#   - prod-* shortcuts for the native install (production only),
#   - `deploy`, a wrapper around bin/deploy.sh.
# Each kind refuses to run where it does not belong: production has the native
# install (supervisor runs the binary) and never runs the Docker stack.
# Usage: make <command>

# GNU Make 4.4 exports command-line variables to parse-time shell calls too.
unexport peer walk hide_ends_m gpx cross invites action route at_percent to_percent trip_id live_trip_id after file check reference generation reasons outing state words area dir name

read_env = $(shell grep -s '^$1=' .env | head -n1 | cut -d= -f2 | tr -d '[:space:]')

SERVER_PORT := $(or $(call read_env,SERVER_PORT),8140)
APP        := turlink
BIN        := ./target/release/turlink-web

C_RESET := \033[0m
C_GREEN := \033[32m

# The text (URL and ports from .env) lives in bin/lib/services-banner.sh, which
# `make deploy` prints on the docker profile too, so the two cannot drift.
define services_banner
	@bash -eu -c '. bin/lib/workspace.sh; . bin/lib/services-banner.sh; echo; services_banner "the first start builds the release binary; follow it with make logs"'
endef

# Waits up to 30 s for the native server's health route after a restart.
define wait_for_up
	@for i in $$(seq 1 30); do \
		curl -fsS --max-time 2 http://127.0.0.1:$(SERVER_PORT)/up >/dev/null 2>&1 && { printf "  $(C_GREEN)●$(C_RESET) /up answers 200\n"; exit 0; }; \
		sleep 1; \
	done; \
	echo "no 200 from http://127.0.0.1:$(SERVER_PORT)/up after 30s; see make prod-logs" >&2; exit 1
endef

.PHONY: help help-mark help-maintainer context info worktree site site-reset dev site-routes site-stop site-status accounts worktree-remove verify routes-check routes-sync routes-practice routes-status routes-find routes-publish routes-rollback routes-resume routes-close routes-reopen routes-suspend routes-lift routes-imports routes-follow mark mark-map mark-walk mark-status mark-route mark-repair mark-reset mark-reset-apply mark-request mark-accept mark-decline mark-cancel mark-remove mark-demo mark-share mark-withdraw mark-inbox mark-seen mark-block mark-unblock mark-invites tiles tiles-fixtures up down restart update-web build rebuild logs status shell psql redis cmd test check migrate fresh ps clean deploy sync-prod \
	prod-restart prod-rust prod-assets prod-migrate prod-status prod-logs docker-only native-only

# The MCP server reads each command's description from the three lists (bin/agent/discovery.mjs).
help:
	@echo "TurLink commands"
	@echo ""
	@echo "Usage: make <command>"
	@echo ""
	@echo "This checkout:"
	@echo "  context      Show the workspace, branch, changes and other worktrees"
	@echo "  info         Show this site's addresses, its mail, database and logs, and the other sites (or name=)"
	@echo "  worktree     Make a branch, a worktree beside the main checkout and a running site of its own"
	@echo "               (name=gpx-preview). Needs the main checkout's Docker stack up."
	@echo "               Optional with=weather,routes (also warnings,radar,satellite,account)"
	@echo "  site         Set up or resume this worktree's site (or name=)."
	@echo "               Optional with=weather,routes (also warnings,radar,satellite,account)."
	@echo "               Use with=account only in a trusted branch to copy your local account and trips"
	@echo "               Changed settings or a successful account copy restart the site"
	@echo "  dev          The site, and Vite beside it: Vue, TypeScript and CSS update without a build (or name=)"
	@echo "  site-reset   Ask, then empty that worktree's database and fill it as a new site (or name=)"
	@echo "  site-routes  Copy the marked routes of the main checkout's site to that worktree's (or name=);"
	@echo "               a new site has none, and no search finds any"
	@echo "  site-stop    Stop that worktree's site processes and no others (name= for another worktree)"
	@echo "  site-status  Print the worktree's address, database, running processes and served map switches"
	@echo "  accounts     List this site's local accounts and their passwords (name= for a worktree's)"
	@echo "  worktree-remove  List, ask, then remove the worktree (or name=), its processes and its"
	@echo "               turlink_w databases; the branch stays"
	@echo "  verify       Run the full local suite with a test database, psql and pg_dump"
	@echo "               (docs/testing.md). Run cargo deny check separately"
	@echo "  mark         Set up Mark, a simulated walker for friends and live walks: docs/agent-tools.md"
	@echo ""
	@echo "Containers:"
	@echo "  up           Start all containers"
	@echo "  down         Stop all containers"
	@echo "  restart      Restart all containers; the app reads .env again (a changed port needs make up)"
	@echo "  update-web   Fast-forward the current branch, build Rust and restart only the Docker web server"
	@echo "               NO_PULL=1  build local changes without pulling"
	@echo "  build        Build the images"
	@echo "  rebuild      Remove containers AND volumes (database too), rebuild, start"
	@echo "  logs         Follow the app container's output (server, queue workers and Reverb)"
	@echo "  status       Show container status"
	@echo "  ps           Show supervisor process status in the app container"
	@echo "  clean        Stop containers and remove volumes (database, build cache)"
	@echo "  deploy       Pull, build, migrate and restart what this checkout runs: the Docker stack, or"
	@echo "               the native install in production. Its .env says which (bin/deploy.sh)"
	@echo "                 NO_PULL=1  build the code on disk, with your changes"
	@echo "                 DRY=1      print the plan, run nothing"
	@echo "                 FORCE=1    go on past a refusal about .env or Docker; production's checks still apply"
	@echo "                 PLAIN=1    stream every tool's output instead of the live view"
	@echo ""
	@echo "Development:"
	@echo "  shell        Open bash in the app container"
	@echo "  psql         Open psql on the turlink database"
	@echo "  redis        Open redis-cli"
	@echo "  cmd          Run an app command (e.g. make cmd c='route:list')"
	@echo "  test         Run the Rust tests in the app container"
	@echo "  check        fmt, clippy, types and lint in the app container"
	@echo "  migrate      Run database migrations"
	@echo "  fresh        Drop all tables, migrate again and make the accounts in .env"
	@echo ""
	@echo "The map's files (docs/map-tiles.md):"
	@echo "  tiles           Build the map tiles into TILES_PATH (default storage/tiles); needs Java 21+,"
	@echo "                  ~10 GB of scratch space. TILES_ARGS='--dry-run' shows the plan"
	@echo "  tiles-fixtures  Cut tests/fixtures/tiles from the built tiles (rewrites tracked files)"
	@echo ""
	@echo "Marked trails (docs/route-catalogue.md; with Docker alone, make cmd c='routes:status'):"
	@echo "  routes-check     Dry run of the national trail import (file=<zip> reads a local one)"
	@echo "  routes-sync      Fetch the national trails and publish them, or hold them (file=, reference=)"
	@echo "  routes-practice  Write the made-up archives for practising the catalogue into a directory (dir=)"
	@echo "  routes-status    What of the trail catalogue needs somebody, what is shown and what ran last (check=1)"
	@echo "  routes-find      The ids of the routes and outings with a name (words=\"…\", area=w,s,e,n)"
	@echo "  routes-publish   Publish a held candidate (generation=, reference=, reasons=\"a b\")"
	@echo "  routes-rollback  Show the previous good generation and hold it (reference=); routes-resume lets go"
	@echo "  routes-resume    Let syncs publish again after a rollback (reference=)"
	@echo "  routes-close     Hide the trail catalogue from everyone (reference=); routes-reopen shows it again"
	@echo "  routes-reopen    Show a closed trail catalogue again (reference=)"
	@echo "  routes-suspend   Stop one outing or marked route being followed (outing=|route=, reference=); routes-lift lifts"
	@echo "  routes-lift      Let a suspended outing or marked route be followed again (outing=|route=, reference=)"
	@echo "  routes-imports   Stop or start fetching the national file (state=off|on, reference=)"
	@echo "  routes-follow    Stop or start new starts of Follow (state=off|on, reference=)"
	@echo ""
	@echo "More commands:"
	@echo "  help-mark        List what Mark, the simulated walker, can do"
	@echo "  help-maintainer  List what the maintainer of turlink.no uses"

help-mark:
	@echo "Mark, the simulated walker (docs/agent-tools.md)"
	@echo ""
	@echo "  mark              Set up Mark and his private simulated walks in the serving DEV checkout"
	@echo "  mark-map          Build the local map with simulated friend replay"
	@echo "  mark-walk         Drive Mark on a named GPX route (action=routes|status|start|advance|pause|resume|finish|recover|abandon|stop-sharing|run)"
	@echo "  mark-status       Check Mark’s account and simulated walks"
	@echo "  mark-route        Preview and save a private route for simulated walks"
	@echo "  mark-repair       Replace missing simulated walks with fresh fixture UUIDs"
	@echo "  mark-reset        Preview and approve eligible simulated walk replacements"
	@echo "  mark-reset-apply  Replace the approved simulated walks from make mark-reset"
	@echo "  mark-request      Send a simulated friend request (peer=USERNAME, optional cross=1 to ask back)"
	@echo "  Pass live offers directly to Node to avoid inherited Make selections"
	@echo "  node bin/agent/dev-friend.mjs request-live --peer=USERNAME --live-trip-id=UUID"
	@echo "  node bin/agent/dev-friend.mjs reoffer-live --peer=USERNAME --live-trip-id=UUID --after=DECISION_UUID"
	@echo "  mark-accept       Accept an incoming request as the simulated account (peer=USERNAME)"
	@echo "  mark-decline      Decline an incoming request as the simulated account (peer=USERNAME)"
	@echo "  mark-cancel       Cancel an outgoing simulated request (peer=USERNAME)"
	@echo "  mark-remove       Remove a friend from the simulated account (peer=USERNAME)"
	@echo "  mark-demo         Prepare the simulated friendship and two direct shares (peer=USERNAME)"
	@echo "  mark-share        Set a simulated direct share (peer=USERNAME walk=loop hide_ends_m=200 gpx=off)"
	@echo "  mark-withdraw     Withdraw a simulated direct share (peer=USERNAME walk=loop)"
	@echo "  mark-inbox        Inspect shares to the simulated account from one friend (peer=USERNAME)"
	@echo "  mark-seen         Clear the simulated account's shared trip badge (peer=USERNAME)"
	@echo "  mark-block        Block one peer as the simulated account (peer=USERNAME)"
	@echo "  mark-unblock      Unblock one peer as the simulated account (peer=USERNAME)"
	@echo "  mark-invites      Set the simulated account's incoming request preference (invites=on|off)"

help-maintainer:
	@echo "What the maintainer of turlink.no uses. make help lists the rest."
	@echo ""
	@echo "Data:"
	@echo "  sync-prod     Bring what your account has on production here, after a backup"
	@echo "                ARGS=--dry-run  print the plan, run nothing"
	@echo "                ARGS=--yes      do not ask"
	@echo "                ARGS=--restore  put the database back as it was before the last one"
	@echo "                ARGS=--verbose  also show what ssh and psql said"
	@echo ""
	@echo "Production shortcuts (only on that server; make deploy does all of them):"
	@echo "  prod-restart  Restart server and queue worker, wait for /up"
	@echo "                (after editing resources/views/ or .env; lang/*.json is compiled in: prod-rust)"
	@echo "  prod-rust     Release build, migrate, restart, wait for /up"
	@echo "                (after changing src/, lang/, migrations or Cargo.toml)"
	@echo "  prod-assets   Rebuild scripts and styles, keeping earlier files for a week"
	@echo "  prod-migrate  Run pending migrations with the current binary"
	@echo "  prod-status   The running processes (and uptime) and the /up health check"
	@echo "  prod-logs     Follow the server and queue worker logs"

# Keep this read-only. In particular, never print the contents of .env.
context:
	@bash -eu -c '. bin/lib/workspace.sh; printf "Workspace: %s (%s)\n" "$$(workspace_kind)" "$$(pwd -P)"'
	@./bin/worktree.sh hint
	@git status --short --branch
	@git worktree list

# Works in the main checkout too, for its Docker stack.
info:
	@./bin/worktree.sh info $(call mark-option,name,name)

# A site of its own for a worktree. name= picks the worktree beside the main checkout; it is taken from the command
# line only, never from the environment.
worktree:
	@./bin/worktree.sh create $(call mark-option,name,name) $(call mark-option,with,with)

site:
	@./bin/worktree.sh site $(call mark-option,name,name) $(call mark-option,with,with)

dev:
	@./bin/worktree.sh dev $(call mark-option,name,name)

site-reset:
	@./bin/worktree.sh reset $(call mark-option,name,name)

site-routes:
	@./bin/worktree.sh routes $(call mark-option,name,name)

site-stop:
	@./bin/worktree.sh stop $(call mark-option,name,name)

site-status:
	@./bin/worktree.sh status $(call mark-option,name,name)

# A worktree's site runs outside Docker. The main checkout's is the stack.
accounts:
	@if [ -d .git ] && [ -z '$(if $(name),yes)' ]; then \
		bash -eu -c '. bin/lib/workspace.sh; require_docker_host' && docker compose exec $(APP) $(BIN) dev:accounts --list; \
	else ./bin/worktree.sh accounts $(call mark-option,name,name); fi

worktree-remove:
	@./bin/worktree.sh remove $(call mark-option,name,name)

mark:
	@node bin/agent/dev-friend.mjs ensure

# Accept explicit assignments only. Pass their literal text as one shell argument for the CLI to validate.
mark-option = $(if $(filter command,$(origin $(1))),--$(2)='$(subst ','"'"',$(value $(1)))')
# The same without an option's name, and each word of `reasons` as an override of its own.
word-option = $(if $(filter command,$(origin $(1))),'$(subst ','"'"',$(value $(1)))')
override-options = $(if $(filter command,$(origin reasons)),$(foreach reason,$(value reasons),--override='$(subst ','"'"',$(reason))'))
mark-walk:
	@node bin/agent/mark-walk-cli.mjs $(if $(filter command,$(origin action)),'$(subst ','"'"',$(value action))') $(call mark-option,route,route) $(call mark-option,at_percent,at-percent) $(call mark-option,to_percent,to-percent) $(call mark-option,trip_id,trip-id)

# One line each, because bin/agent/discovery.mjs lists the targets that stand alone on a line.
mark-status:
mark-request:
mark-accept:
mark-decline:
mark-cancel:
mark-remove:
mark-demo:
mark-share:
mark-withdraw:
mark-inbox:
mark-seen:
mark-block:
mark-unblock:
mark-invites:

mark-status mark-request mark-accept mark-decline mark-cancel mark-remove mark-demo mark-share mark-withdraw mark-inbox mark-seen mark-block mark-unblock mark-invites:
	@node bin/agent/dev-friend.mjs $(@:mark-%=%) $(call mark-option,peer,peer) $(call mark-option,walk,walk) $(call mark-option,hide_ends_m,hide-ends-m) $(call mark-option,gpx,gpx) $(call mark-option,cross,cross) $(call mark-option,invites,invites)

mark-map:
	@bash -eu -c '. bin/lib/workspace.sh; test "$$(workspace_kind)" = DEV || { echo "mark-map requires a local DEV checkout" >&2; exit 1; }'
	npm run build:wasm
	node_modules/.bin/vp build --mode mark-map
	npm run build:sw

mark-route:
	@node bin/agent/dev-friend.mjs route

mark-repair:
	@node bin/agent/dev-friend.mjs repair

mark-reset:
	@node bin/agent/dev-friend.mjs reset

mark-reset-apply:
	@node bin/agent/dev-friend.mjs reset --apply

# Use the same Homebrew fallback as make worktree. Keep explicitly installed clients first on PATH.
TURLINK_PSQL_DIRS ?= /opt/homebrew/opt/libpq/bin /usr/local/opt/libpq/bin
libpq_bin := $(dir $(firstword $(wildcard $(addsuffix /psql,$(TURLINK_PSQL_DIRS)))))
verify: export PATH := $(PATH)$(addprefix :,$(libpq_bin))

# Run on the host or inside the development container. Stop on first failure.
# A check should never rewrite another contributor's work. The browser tests drive the
# built app, so both builds come right before them (and never a stale server: the suite
# starts its own from the binary built here).
verify:
	@bin/agent/whole-suite.sh 'make verify'
	@bash -eu -c '. bin/lib/workspace.sh; require_development; require_test_databases'
	npm run test:guide
	cargo fmt --all --check
	cargo clippy --workspace --all-targets -- -D warnings
	RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked
	bin/rust-tests.sh
	npm run build:wasm
	npm run types:check
	npm run check
	npm test
	npm run test:components
	npm run build
	npm run test:bundle
	cargo build --release --locked
	npm run test:browser

# The trail catalogue, by hand (docs/route-catalogue.md, "Runbook"). bin/routes.sh says which machine and database
# the command is about to reach, runs the built program on the production server and `cargo run` in a development
# checkout, and takes unchanged, held, pinned, closed, off and busy for answers of routes:sync, not failures; a command
# that was to change something and did not fails. The other commands (routes:review, routes:outings, routes:report and
# so on) are run through it directly.
#
# A dry run reads and reports, publishes nothing and needs no database. It fetches Kartverket's publication, or reads
# `file=<zip>`.
routes-check:
	bin/routes.sh routes:sync --dry-run $(call mark-option,file,file)

routes-sync:
	bin/routes.sh routes:sync $(call mark-option,file,file) $(call mark-option,reference,reference)

# The ids of what the public search finds by `words`, to act on a report of a mistake; `area=west,south,east,north`
# puts what is in the area first. It does not narrow: the rest still follow, but for a short or very common word.
routes-find:
	bin/routes.sh routes:find $(call word-option,words) $(call mark-option,area,area)

# Made-up archives for practising the runbook, written into `dir=` (docs/route-catalogue-practice.md says what each
# answers).
routes-practice:
	bin/routes-practice.sh $(call word-option,dir)

# `check=1` fails when something needs somebody.
routes-status:
	bin/routes.sh routes:status $(if $(filter command,$(origin check)),--check)

# `reasons="a b"` overrides each reason the candidate is held for.
routes-publish:
	bin/routes.sh routes:publish $(call word-option,generation) $(call mark-option,reference,reference) $(override-options)

routes-rollback:
	bin/routes.sh routes:rollback $(call mark-option,reference,reference)

routes-resume:
	bin/routes.sh routes:resume $(call mark-option,reference,reference)

routes-close:
	bin/routes.sh routes:close $(call mark-option,reference,reference)

routes-reopen:
	bin/routes.sh routes:reopen $(call mark-option,reference,reference)

# One reviewed outing (outing=) or one marked route (route=), by its public id.
routes-suspend:
	bin/routes.sh routes:suspend $(call word-option,outing) $(call mark-option,route,route) $(call mark-option,reference,reference)

routes-lift:
	bin/routes.sh routes:lift $(call word-option,outing) $(call mark-option,route,route) $(call mark-option,reference,reference)

# `state=off` or `state=on`.
routes-imports:
	bin/routes.sh routes:imports $(call word-option,state) $(call mark-option,reference,reference)

routes-follow:
	bin/routes.sh routes:follow $(call word-option,state) $(call mark-option,reference,reference)

# The map's own tiles (basemap and terrain), built from open data; see docs/map-tiles.md. Not part of
# verify or a deploy: the files are far too big for git and are copied to the server once per build.
tiles:
	bin/build-tiles.sh $(TILES_ARGS)

tiles-fixtures:
	bin/build-tiles.sh $(TILES_ARGS) fixtures

up: docker-only
	@$(own_stack)
	docker compose up -d
	$(services_banner)

down: docker-only
	docker compose down

restart: docker-only
	docker compose restart

# Keep one shell through the restart so the EXIT trap also runs after a failed pull or build.
update-web: docker-only
	@bash -eu -c '. bin/lib/workspace.sh; . bin/lib/rebuilding.sh; \
		begin_rebuild; trap finish_rebuild EXIT; trap "exit 1" HUP INT TERM; \
		$(if $(skip_pull),,git pull --ff-only;) \
		docker compose exec -T $(APP) cargo build --release --locked; \
		docker compose exec -T $(APP) supervisorctl restart server; \
		HEALTH_URL=$$(docker_health_url); health_check'

build: docker-only
	docker compose build

rebuild: docker-only
	@$(own_stack)
	docker compose down -v
	docker compose build --no-cache
	docker compose up -d
	$(services_banner)

logs: docker-only
	docker compose logs -f $(APP)

status: docker-only
	docker compose ps

ps: docker-only
	docker compose exec $(APP) supervisorctl status

shell: docker-only
	docker compose exec $(APP) bash

psql: docker-only
	docker compose exec postgres psql -U turlink turlink

redis: docker-only
	docker compose exec redis redis-cli

cmd: docker-only
	docker compose exec $(APP) $(BIN) $(c)

# Debug builds go to the same target volume as the release build; tests
# create their own databases from DATABASE_URL. --no-fail-fast runs every
# test file even when an earlier one fails.
test: docker-only
	@bin/agent/whole-suite.sh 'make test'
	docker compose exec $(APP) bin/rust-tests.sh --no-fail-fast

check: docker-only
	docker compose exec $(APP) cargo fmt --all --check
	docker compose exec $(APP) cargo clippy --workspace --all-targets -- -D warnings
	docker compose exec $(APP) npm run types:check
	docker compose exec $(APP) npm run check

migrate: docker-only
	docker compose exec $(APP) $(BIN) migrate --force

fresh: docker-only
	docker compose exec $(APP) $(BIN) migrate:fresh --force
	docker compose exec $(APP) $(BIN) dev:accounts

clean: docker-only
	docker compose down -v
	@echo "Containers stopped and volumes removed"

sync-prod: docker-only
	@./bin/sync-prod.sh $(ARGS)

# Production shortcuts. Each is one step of bin/deploy.sh, for when only one
# kind of file changed; templates are read at runtime and cached until a
# restart, so they need no build (the lang/ texts are compiled in: prod-rust). The restart is sudo, as in a deploy.
prod-restart: native-only
	sudo -k supervisorctl restart turlink-web turlink-queue
	$(wait_for_up)

prod-rust: native-only
	cargo build --release --locked
	$(BIN) migrate --force
	sudo -k supervisorctl restart turlink-web turlink-queue
	$(wait_for_up)

prod-assets: native-only
	bash bin/keep-assets.sh aside
	bash -eu -c 'trap "bash bin/keep-assets.sh back || exit 1" EXIT; npm run build'

prod-migrate: native-only
	$(BIN) migrate --force

# No sudo: reads the processes instead of asking supervisor.
prod-status: native-only
	@ps -o pid=,etime=,args= -C turlink-web | sed 's/^/  /' | grep . || { echo "  turlink-web is not running" >&2; exit 1; }
	$(wait_for_up)

prod-logs: native-only
	tail -n 50 -f /var/log/supervisor/turlink-web.log /var/log/supervisor/turlink-queue.log

own_stack = bash -eu -c '. bin/lib/workspace.sh; require_own_stack'

docker-only:
	@bash -eu -c '. bin/lib/workspace.sh; require_docker_host'

native-only:
	@bash -eu -c '. bin/lib/workspace.sh; require_production'

# FORCE=0 (or NO_PULL=0, DRY=0) must NOT enable the flag: each passes only
# when set to something other than 0, no, false or empty, in any case.
lc = $(shell printf '%s' '$1' | tr '[:upper:]' '[:lower:]')
skip_pull = $(filter-out 0 no false,$(call lc,$(NO_PULL)))
deploy:
	@./bin/deploy.sh $(if $(filter-out 0 no false,$(call lc,$(FORCE))),--force) $(if $(skip_pull),--no-pull) $(if $(filter-out 0 no false,$(call lc,$(DRY))),--dry-run) $(if $(filter-out 0 no false,$(call lc,$(PLAIN))),--plain)

# Local commands are opt-in. A neighbouring checkout must never add recipes on its own.
ifdef TURLINK_MAINTAINER_MK
include $(TURLINK_MAINTAINER_MK)
endif
