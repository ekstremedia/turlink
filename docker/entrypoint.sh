#!/usr/bin/env bash
# First-start work for the turlink container, then supervisord as PID 1.
# Every step is skipped when its result is already there, so a restart is
# quick; `make deploy` is what rebuilds after a code change.
set -euo pipefail
cd /app

if [ ! -f .env ]; then
	echo "entrypoint: no .env - run: cp .env.example .env" >&2
	exit 1
fi

if [ ! -x node_modules/.bin/vp ]; then
	echo "entrypoint: npm ci"
	npm ci --no-audit --no-fund
fi

if [ ! -x target/release/turlink-web ]; then
	echo "entrypoint: cargo build --release (first build takes several minutes)"
	cargo build --release --locked
fi

if grep -qE '^APP_KEY=\s*$' .env || ! grep -q '^APP_KEY=' .env; then
	echo "entrypoint: generating APP_KEY in .env"
	./target/release/turlink-web key:generate
fi

if [ ! -f public/build/manifest.json ] && [ ! -f public/build/.vite/manifest.json ]; then
	echo "entrypoint: npm run build"
	npm run build
fi

until pg_isready -q -d "$DATABASE_URL"; do
	echo "entrypoint: waiting for postgres"
	sleep 1
done
./target/release/turlink-web migrate --force
# The accounts in .env, if any (TEST_USER_… and TEST_ADMIN_…). The binary can be older than this file and lack the command.
./target/release/turlink-web dev:accounts || echo "entrypoint: the accounts in .env are not all there; see above"

# Reverb is local to this container. The processes in it share one signing key, made anew at each start.
export BROADCAST_CONNECTION=reverb
export REVERB_APP_ID=turlink-dev REVERB_APP_KEY=turlink-dev
export REVERB_APP_SECRET
REVERB_APP_SECRET="$(head -c 32 /dev/urandom | base64)"
export REVERB_SERVER_HOST=127.0.0.1 REVERB_HOST=127.0.0.1
export REVERB_SERVER_PORT=8080 REVERB_PORT=8080 REVERB_SCHEME=http
export REVERB_APP_ALLOWED_ORIGINS=localhost,127.0.0.1 REVERB_APP_ACCEPT_CLIENT_EVENTS_FROM=none
export REVERB_APP_MAX_CHANNELS_PER_CONNECTION=2

exec supervisord -c /etc/supervisor/supervisord.conf
