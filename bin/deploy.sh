#!/usr/bin/env bash
#
# One deploy command for every checkout: production (turlink.no), the Docker
# stack on a developer's machine, from inside the `turlink` container itself,
# or a plain local checkout. It works out which from THIS checkout's own .env,
# never from the caller's environment, so `make APP_ENV=production deploy`
# cannot steer it onto the wrong profile.
#
# Usage: bin/deploy.sh [--dry-run|-n] [--no-pull] [--force] [--plain] [--help]
#
# Ordering: validate sudo (production only) -> pull -> WebAssembly toolchain
# check -> npm ci -> cargo build --release -> migrate --force -> npm run build
# (which builds the WebAssembly core first; in production the files of earlier
# builds are kept for a week) -> restart server and queue worker
# -> health check
# [-> record the release on GitHub, production only]
# [-> list the App, Postgres and Redis addresses, docker profile only].
#
#   * The toolchain check (bin/build-wasm.sh --check) is the first thing that
#     runs after the pull, before anything is built: a machine without the
#     wasm32-unknown-unknown Rust target stops here with the one command that
#     fixes it, not four minutes into the release build. The module itself is
#     never committed; every machine builds it.
#   * The release build comes before the migration because the migrations
#     are compiled into the binary: `migrate` must run the NEW binary.
#   * Nothing restarts until the build, the migration and the assets have
#     all succeeded (`set -euo pipefail`), so a failed deploy leaves the
#     previous binary serving, not half a deploy.
#   * cargo replaces target/release/turlink-web by unlinking it first, so
#     the running server keeps its old inode until the restart.
#
# What it shows while it runs (tabs, one bar, logs, summary) lives in
# bin/lib/deploy-ui.sh, a vendored copy of the shared deploy-ui project; TurLink's
# tabs and summarisers are in bin/lib/deploy-ui.project.sh.

set -euo pipefail

cd "$(cd "$(dirname "$0")" && pwd)/.."

if [ -t 1 ]; then
	C_RESET=$'\033[0m'
	C_BOLD=$'\033[1m'
	C_GREEN=$'\033[32m'
else
	C_RESET='' C_BOLD='' C_GREEN=''
fi

for lib in deploy-ui deploy-ui.project services-banner; do
	if [ ! -f "bin/lib/$lib.sh" ]; then
		echo "refusing: bin/lib/$lib.sh is missing - it ships with this script, restore it from git." >&2
		exit 1
	fi
done
# shellcheck source=bin/lib/deploy-ui.sh
. bin/lib/deploy-ui.sh
# shellcheck source=bin/lib/deploy-ui.project.sh
. bin/lib/deploy-ui.project.sh
# shellcheck source=bin/lib/services-banner.sh
. bin/lib/services-banner.sh

finished() {
	printf "\n  %s●%s %s%s%s\n\n" "$C_GREEN" "$C_RESET" "$C_BOLD" "$1" "$C_RESET"
}

usage() {
	cat <<'EOF'
Usage: bin/deploy.sh [--dry-run|-n] [--no-pull] [--force] [--plain] [--help]

  --dry-run, -n   Resolve the profile and print every command that would
                  run. Executes nothing.
  --no-pull       Skip `git pull`. Everything else runs as normal.
  --force         Continue past a profile-refusal guard (an .env whose
                  production signals disagree) instead of aborting.
  --plain         Stream every tool's output instead of the live view.
                  Plain is also what you get when stdout is not a terminal.
  --help, -h      Show this message.

The profile is resolved from THIS checkout's .env (APP_ENV and the host of
APP_URL) and cannot be overridden from the environment or from make.

Production asks for sudo before the pull if needed. The pull and build
require setpriv from util-linux. The restart never prompts.
EOF
}

DRY_RUN=0
NO_PULL=0
FORCE=0
PLAIN=0

while [ $# -gt 0 ]; do
	case "$1" in
	--dry-run | -n) DRY_RUN=1 ;;
	--no-pull) NO_PULL=1 ;;
	--force) FORCE=1 ;;
	--plain) PLAIN=1 ;;
	--help | -h)
		usage
		exit 0
		;;
	*)
		echo "unknown flag: $1" >&2
		usage >&2
		exit 1
		;;
	esac
	shift
done

if [ ! -f .env ]; then
	echo "refusing: no .env in $(pwd) - copy .env.example to .env first." >&2
	exit 1
fi

# shellcheck source=bin/lib/workspace.sh
. bin/lib/workspace.sh

in_container() {
	[ -f /.dockerenv ] || grep -qsE '(docker|containerd|kubepods)' /proc/1/cgroup
}

host_in_list() {
	case " $2 " in
	*" $1 "*) return 0 ;;
	*) return 1 ;;
	esac
}

APP_ENV=$(read_env APP_ENV)
APP_HOST=$(app_host)
PROD_APP_HOSTS="turlink.no www.turlink.no"
BINARY=target/release/turlink-web
APP_SERVICE=turlink

if [ "$FORCE" = 1 ]; then
	printf "%s--force%s: local fallback enabled. The checks on a production machine still apply.\n" "$C_BOLD" "$C_RESET" >&2
fi

# resolve_profile - first match wins:
#   container   inside the turlink container: run everything natively.
#   host-prod   APP_ENV=production AND APP_URL's host is turlink.no.
#   docker      docker-compose.yml is here and `docker compose` works, and
#               this machine does not run turlink natively (see below).
#   host-local  anything else: build and migrate, restart nothing.
# An .env where APP_ENV and the APP_URL host disagree about production is
# refused rather than guessed at; --force turns that into a warning but
# never turns a mismatched .env into host-prod, and never lets a production
# URL fall through to docker or host-local.
resolve_profile() {
	if in_container; then
		echo container
		return 0
	fi

	local host_is_prod=0
	host_in_list "$APP_HOST" "$PROD_APP_HOSTS" && host_is_prod=1

	if [ "$APP_ENV" = production ] && [ "$host_is_prod" = 1 ]; then
		echo host-prod
		return 0
	fi

	if [ "$host_is_prod" = 1 ]; then
		echo "refusing: APP_URL host is '$APP_HOST', a production host, but APP_ENV is '$APP_ENV', not 'production'. Fix .env." >&2
		exit 1
	fi

	if [ "$APP_ENV" = production ]; then
		if [ "$FORCE" = 1 ]; then
			echo "--force: continuing despite APP_ENV=production with a non-production APP_URL host ('$APP_HOST')." >&2
		else
			echo "refusing: .env APP_ENV is 'production' but APP_URL host ('$APP_HOST') is not a production host ($PROD_APP_HOSTS)." >&2
			echo "This looks like a misconfigured .env. Re-run with --force if you are sure." >&2
			exit 1
		fi
	fi

	# Even without a Compose file, the host-local fallback runs migrations.
	if [ -f "$native_config" ]; then
		echo "refusing: this machine runs TurLink in production, and only its live checkout can deploy. For development see docs/getting-started.md." >&2
		exit 1
	fi

	if [ -f docker-compose.yml ]; then
		if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
			echo docker
			return 0
		fi
		if [ "$FORCE" = 1 ]; then
			echo "--force: docker-compose.yml is present but docker is not usable - continuing as host-local." >&2
		else
			echo "refusing: docker-compose.yml is present but 'docker compose' is not usable (not installed, or the daemon/Docker Desktop is not running)." >&2
			echo "Start Docker, or re-run with --force to build on this machine instead." >&2
			exit 1
		fi
	fi

	echo host-local
}

PROFILE=$(resolve_profile)
if [ "$PROFILE" = host-prod ] && [ "$DRY_RUN" != 1 ]; then
	require_production
fi

SERVER_PORT=$(read_env SERVER_PORT)
case "$PROFILE" in
host-prod) HEALTH_URL="http://127.0.0.1:${SERVER_PORT:-8000}/up" ;;
docker) HEALTH_URL="http://127.0.0.1:$(read_env APP_PORT | grep . || echo 8140)/up" ;;
container) HEALTH_URL="http://127.0.0.1:${SERVER_PORT:-8140}/up" ;;
*) HEALTH_URL='' ;;
esac

restart_description() {
	case "$PROFILE" in
	host-prod) echo "sudo supervisorctl" ;;
	docker) echo "in-container supervisorctl" ;;
	container) echo "local supervisorctl" ;;
	host-local) echo "skipped (nothing manages the server here)" ;;
	esac
}

printf "\n%sprofile%s=%s  app_env=%s  app_host=%s  restart=%s\n" \
	"$C_BOLD" "$C_RESET" "$PROFILE" "$APP_ENV" "$APP_HOST" "$(restart_description)"

if [ "$DRY_RUN" = 1 ]; then
	printf "%s--dry-run%s: nothing below this line will actually execute.\n" "$C_BOLD" "$C_RESET"
fi

# A release build can outlast the sudo ticket. Only the initial validation may
# prompt, before the live view takes the terminal or the checkout changes.
SUDO_REFRESH_PID=''
SUDO_TICKET_CREATED=0
finish_sudo() {
	if [ -n "$SUDO_REFRESH_PID" ]; then
		ui_kill_tree "$SUDO_REFRESH_PID"
		wait "$SUDO_REFRESH_PID" 2>/dev/null || true
		SUDO_REFRESH_PID=''
	fi
	# Leave a ticket the operator already had alone.
	if [ "$SUDO_TICKET_CREATED" = 1 ]; then
		sudo -k
		SUDO_TICKET_CREATED=0
	fi
}

if [ "$PROFILE" = host-prod ]; then
	if [ "$DRY_RUN" = 1 ]; then
		printf "  [dry-run] sudo -v (if needed, refreshed with sudo -n -v until restart)\n"
	else
		if ! command -v setpriv >/dev/null; then
			echo "refusing: production builds need setpriv from util-linux." >&2
			exit 1
		fi
		if ! sudo -n -v 2>/dev/null; then
			sudo -v
			SUDO_TICKET_CREATED=1
			trap finish_sudo EXIT
			if ! sudo -n -v; then
				echo "refusing: sudo cannot cache authorization for the restart." >&2
				exit 1
			fi
		fi
		# ui_init replaces the EXIT trap. Keep cleanup on failure and Ctrl-C.
		ui_on_exit_add finish_sudo
	fi
fi

# The plan: tab, label and a first-run time estimate per step. Later runs
# use the measured times (deploy-ui.sh keeps them).
if [ "$PROFILE" = docker ]; then
	ui_plan up Code "Containers" 10
fi
ui_plan pull Code "Pull" 2
ui_plan wasm Frontend "Wasm tools" 1
ui_plan npm Frontend "JS deps" 15
ui_plan cargo Backend "Release build" 240
ui_plan migrate Backend "Migrations" 2
ui_plan build Frontend "Assets" 10
if [ "$PROFILE" != host-local ]; then
	ui_plan workers "Go live" "Restart" 5
	ui_plan health "Go live" "Health" 2
fi
if [ "$PROFILE" = host-prod ]; then
	ui_plan release "Go live" "Release" 2
fi

short_head() {
	git rev-parse --short=8 HEAD 2>/dev/null || true
}

if [ "$DRY_RUN" != 1 ]; then
	if [ "$PLAIN" != 1 ] && [ -t 1 ] && [ "${TERM:-dumb}" != dumb ]; then
		ui_init 1 "$APP_HOST" "$PROFILE" "$(short_head)"
	else
		ui_init 0 "$APP_HOST" "$PROFILE" "$(short_head)"
	fi
	if [ "$PROFILE" = host-prod ]; then
		(
			while sleep 45 && kill -0 "$$" 2>/dev/null; do
				sudo -n -v || break
			done
		) </dev/null >/dev/null 2>&1 3>&- 4>&- &
		SUDO_REFRESH_PID=$!
	fi
fi

# run MODE CMD... - X runs where the app lives (inside the container on the
# docker profile, here otherwise); E always runs here.
run() {
	local mode="$1"
	shift
	# Pull hooks, dependencies and the newly built binary must not be able to
	# use the terminal's sudo ticket. Linux passes this restriction to children.
	if [ "$PROFILE" = host-prod ] && [ "$1" != sudo ]; then
		set -- setpriv --no-new-privs "$@"
	fi
	if [ "$mode" = X ] && [ "$PROFILE" = docker ]; then
		if [ "$DRY_RUN" = 1 ]; then
			printf "  [dry-run] docker compose exec -T %s %s\n" "$APP_SERVICE" "$*"
		else
			capture docker compose exec -T "$APP_SERVICE" "$@"
		fi
	elif [ "$DRY_RUN" = 1 ]; then
		printf "  [dry-run] %s\n" "$*"
	else
		capture "$@"
	fi
}

PULL_WARNING=''
pull_latest() {
	if [ "$DRY_RUN" = 1 ]; then
		run E git pull --ff-only "(if it cannot pull, it warns and deploys the code on disk)"
		return 0
	fi
	if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
		PULL_WARNING="not a git checkout - deployed the code on disk without pulling"
	elif [ -n "$(git diff --name-only --diff-filter=U 2>/dev/null)" ]; then
		echo "refusing: the working tree has unmerged paths; resolve or abort the merge/rebase first." >&2
		exit 1
	else
		local upstream
		if ! upstream="$(git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)"; then
			PULL_WARNING="this branch has no upstream - deployed the code on disk without pulling"
		elif ! run E git pull --ff-only; then
			PULL_WARNING="git pull --ff-only from $upstream failed (see the log) - deployed the code on disk"
		fi
	fi
	if [ -n "$PULL_WARNING" ]; then
		warn "$PULL_WARNING"
		ui_detail pull "not pulled"
	fi
}

# The container's entrypoint installs JS deps, builds the release binary and
# migrates before it execs supervisord; wait for that, it is the first-run
# path and can take several minutes.
app_container_ready() {
	local waited=0
	if [ "$(docker compose ps --format '{{.State}}' "$APP_SERVICE" 2>/dev/null | head -n 1)" != running ]; then
		echo "the $APP_SERVICE container is not running after docker compose up -d; see: docker compose logs $APP_SERVICE"
		return 1
	fi
	until docker compose exec -T "$APP_SERVICE" sh -c '[ "$(cat /proc/1/comm)" = supervisord ]' 2>/dev/null; do
		if [ "$waited" -ge 1800 ]; then
			echo "docker/entrypoint.sh has not reached supervisord after ${waited}s; see: docker compose logs $APP_SERVICE"
			return 1
		fi
		if [ "$waited" = 0 ]; then
			echo "waiting for docker/entrypoint.sh (first start: npm ci and a release build) ..."
		fi
		sleep 2
		waited=$((waited + 2))
	done
	echo "container ready (waited ${waited}s for its entrypoint)"
}

health_check() {
	local tries=0
	until curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; do
		tries=$((tries + 1))
		if [ "$tries" -ge 30 ]; then
			echo "no 200 from $HEALTH_URL after 30s"
			return 1
		fi
		sleep 1
	done
	echo "$HEALTH_URL answered 200"
}

if [ "$PROFILE" = docker ]; then
	ui_begin up "Starting containers"
	run E docker compose up -d --build
	if [ "$DRY_RUN" = 1 ]; then
		printf "  [dry-run] wait until the %s container's entrypoint has exec'd supervisord\n" "$APP_SERVICE"
	else
		capture app_container_ready
	fi
fi

if [ "$NO_PULL" = 1 ]; then
	ui_begin pull "Skipping git pull (--no-pull)"
	ui_detail pull "skipped (--no-pull)"
elif [ "$PROFILE" = container ]; then
	ui_begin pull "Skipping git pull (container profile)"
	ui_detail pull "skipped (pull on the host)"
else
	ui_begin pull "Pulling latest code"
	pull_latest
	if [ "$DRY_RUN" != 1 ]; then
		UI_HEAD_AFTER=$(short_head)
		if [ -n "$UI_HEAD_AFTER" ] && [ "$UI_HEAD_AFTER" != "$UI_HEAD_BEFORE" ]; then
			UI_COMMITS=$(git rev-list --count "$UI_HEAD_BEFORE..$UI_HEAD_AFTER" 2>/dev/null || echo '?')
			ui_plural "$UI_COMMITS" 'new commit'
			ui_detail pull "$REPLY"
		elif [ -z "$PULL_WARNING" ]; then
			ui_detail pull "already up to date"
		fi
	fi
fi

# Before anything is built: the page cannot open a file without the WebAssembly core, and the build
# of it needs a Rust target that rustup installs once per machine. Better to stop here, with the
# command, than after the release build. (Inside the container on the docker profile: its Rust.)
ui_begin wasm "Checking the WebAssembly toolchain"
run X bash bin/build-wasm.sh --check

ui_begin npm "Installing JS dependencies (npm ci)"
run X npm ci --no-audit --no-fund

ui_begin cargo "Building the release binary (cargo build --release)"
run X cargo build --release --locked

ui_begin migrate "Running database migrations"
run X "./$BINARY" migrate --force
# The accounts in .env that every local site has. The command refuses production by itself; here it is never asked.
case "$PROFILE" in
docker | container)
	run X "./$BINARY" dev:accounts || warn "the accounts in .env were not all made (see the log)"
	;;
esac

# Vite empties public/build, and pages that are open still ask for its files.
# They are put aside and put back beside the new ones, also when the build
# fails or is stopped: the server that goes on then needs them too. Only the
# live site has pages that other people keep open.
ASSETS_ASIDE=0
keep_assets() {
	run E bash bin/keep-assets.sh "$1" ||
		warn "the files of the earlier build were not kept (see the log); pages that are open now may need a reload"
}
put_back_assets() {
	if [ "$ASSETS_ASIDE" = 1 ]; then
		keep_assets back
		# Only now: stopped in the middle of it, the exit does it again.
		ASSETS_ASIDE=0
	fi
}

ui_begin build "Building frontend assets (npm run build)"
if [ "$PROFILE" = host-prod ]; then
	ui_on_exit_add put_back_assets
	ASSETS_ASIDE=1
	keep_assets aside
fi
run X npm run build
put_back_assets

# Drop any stale release note before restarting so an unrecorded or failed
# release leaves the "Latest release" line off `/teknologi` instead of
# showing an older tag. Failure here must never stop a deploy.
clear_deployed_note() {
	if [ "$DRY_RUN" = 1 ]; then
		printf "  [dry-run] rm -f storage/app/deployed.json\n"
		return 0
	fi
	if ! rm -f storage/app/deployed.json 2>/dev/null; then
		warn "could not remove storage/app/deployed.json; continuing deploy"
	fi
}

case "$PROFILE" in
host-prod)
	ui_begin workers "Restarting server and queue worker"
	clear_deployed_note
	run E sudo -n supervisorctl restart turlink-web turlink-queue
	finish_sudo
	;;
docker | container)
	ui_begin workers "Restarting server, workers and local Reverb"
	clear_deployed_note
	run X supervisorctl restart server queue updates reverb
	;;
esac

if [ -n "$HEALTH_URL" ]; then
	ui_begin health "Checking $HEALTH_URL"
	if [ "$DRY_RUN" = 1 ]; then
		printf "  [dry-run] curl %s until it answers 200 (30s)\n" "$HEALTH_URL"
	else
		capture health_check
		ui_detail health "/up answered 200"
	fi
fi

if [ "$PROFILE" = host-prod ]; then
	ui_begin release "Recording the release"
	if [ "$DRY_RUN" = 1 ]; then
		printf "  [dry-run] ./bin/release.sh (tags HEAD as vYYYY.MM.DD on GitHub, with generated notes)\n"
	elif ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
		ui_detail release "skipped (not a git checkout)"
	elif ! capture ./bin/release.sh; then
		warn "the release was not recorded (see its log). The deploy itself is fine; run ./bin/release.sh by hand"
		ui_detail release "not recorded"
	fi
fi

# The Docker stack ends by saying where its services are, as `make up` does.
# Never in production: nothing about its database is announced.
if [ "$PROFILE" = docker ]; then
	if [ "$DRY_RUN" = 1 ]; then
		printf "  [dry-run] print the services banner (App, Postgres and Redis addresses from .env) once the deploy succeeds\n"
	else
		UI_TRAILER=services_banner
	fi
fi

if [ "$DRY_RUN" = 1 ]; then
	finished "Dry run complete - nothing was executed"
else
	ui_finish
fi
