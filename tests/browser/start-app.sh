#!/usr/bin/env bash
# Starts the app for the browser tests (playwright.config.ts runs this unless TURLINK_URL names a
# server that already answers). It never builds: `make verify` builds the release binary just
# before the browser tests, and a missing binary is an error that says how to make one.
#
# The server is made independent of the developer's `.env`, which names whatever that machine has:
# sessions and the cache are in memory, the application key is a fresh one, and the database (the
# account pages need one) is a throwaway made by `database.sh`. A value the caller exports wins.
set -euo pipefail
cd "$(dirname "$0")/../.."

bin=target/release/turlink-web
if [ ! -x "$bin" ]; then
	echo "start-app: $bin is missing. Build it first: cargo build --release" >&2
	echo "start-app: (make verify does it; or point TURLINK_URL at a server that is already running.)" >&2
	exit 1
fi

# No browser test may reach MET Norway, whatever the developer's `.env` says: the weather is off in this server, and
# `weather.spec.ts` switches it on in the page alone and answers `/api/weather` itself.
export YR_ENABLED=false
# The same for the danger warnings, whose source is NVE.
export WARNINGS_ENABLED=false
# And for the precipitation radar, which is MET's too.
export RADAR_ENABLED=false
# Synthetic accounts must never contact the avatar provider.
export GRAVATAR_LOOKUPS=false
# Even on a host configured for S3 or R2 the suite's photos stay with its throwaway server.
export FILESYSTEM_DISK=local AWS_BUCKET= R2_BUCKET=
export FILESYSTEM_LOCAL_ROOT="target/browser-photos-${SERVER_PORT:-8149}"
# Only the isolated developer-site fixture chooses a synthetic account for one-click sign-in.
export DEV_LOGIN_USER= DEV_LOGIN_DOCKER=false
# Satellite tests intercept imagery on a fresh profile. No browser test asks the provider.
export SATELLITE_ENABLED=true
export LEGAL_PUBLISHED_VERSION=
# Nor may the developer's own name and address end up in a test or its screenshots.
export CONTACT_EMAIL= LEGAL_OPERATOR=
export LEGAL_HOSTING_NB= LEGAL_HOSTING_NN= LEGAL_HOSTING_EN= LEGAL_HOSTING_ES=
# Match the development session cookie name even on CI, where there is no .env.
export APP_NAME=TurLink
# Registration begins closed on anything but a development machine (`src/features.rs`), and the specs register.
export APP_ENV="${APP_ENV:-local}"
export SESSION_DRIVER="${SESSION_DRIVER:-memory}"
export CACHE_STORE="${CACHE_STORE:-memory}"
# Without a key every page of the `web` group answers 500, and a checkout with no `.env` has none.
export APP_KEY="${APP_KEY:-base64:$(head -c 32 /dev/urandom | base64)}"
# Synthetic word for `/tech-stack` browser tests so the POST unlock flow is tested end to end.
export TECH_STACK_PASSWORD="${TECH_STACK_PASSWORD:-tech-stack-browser-test}"

# The marker tells `account.spec.ts` there is a database to register accounts in, and the teardown which one to
# drop: its URL, and the process that will use it (this one, which becomes the server below), so that a marker
# left by a run that died can be told from a live one. A named database that cannot be made stops the script
# here (`database.sh` exits 1; `set -e` does the rest), loudly, instead of starting a server that cannot register anyone.
marker="target/browser-database-${SERVER_PORT:-8149}"
mkdir -p target
rm -f "$marker"
url="$(tests/browser/database.sh create)"
if [ -n "$url" ]; then
	export DATABASE_URL="$url"
	echo "$url $$" >"$marker"
else
	# No throwaway: the server must not run on the developer's own database (it is only the place the
	# throwaway is made beside).
	unset DATABASE_URL
fi

exec "$bin"
