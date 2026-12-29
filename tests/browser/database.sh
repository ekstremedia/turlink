#!/usr/bin/env bash
# The database the browser tests' server runs on. The account pages need one, and the tests register
# and delete accounts through the real forms, so they get a throwaway database of their own and never
# touch the developer's data:
#
#   database.sh create        makes `turlink_browser_<port>_<random>` on the server DATABASE_URL names (or,
#                             failing that, `.env.testing` does), migrates it with the release binary and
#                             prints its URL. The name is new at every start, so that a marker left by a run
#                             that died can never name the database of another run.
#                             Prints nothing, after saying why on stderr, when no database is named or there
#                             is no `psql` to make one with: the account tests then skip.
#                             FAILS (exit 1, no server started) when a database is named, `psql` is there and
#                             the database cannot be made: a configuration that is wrong must not look like
#                             a suite that passed.
#   database.sh drop <name>   drops it, connections and all. Only a name this script makes is accepted.
#
# start-app.sh calls `create` before it starts the server, and global-teardown.ts calls `drop`.
#
# With TURLINK_URL (a server that is already running) none of this runs, and the account specs write
# synthetic accounts (made-up names on example.com, deleted again by the tests that make them) into WHATEVER
# DATABASE THAT SERVER USES. Point it at a development or test server, never at production.
set -euo pipefail
cd "$(dirname "$0")/../.."

action="${1:-}"
port="${SERVER_PORT:-8149}"

# The only names this script creates or drops: the port, and a random number that is new each time.
# (The port is checked too: it is spliced into a name that is spliced into SQL.)
valid='^turlink_browser_[0-9]+_[0-9]+$'
check() {
	if [[ ! "$1" =~ $valid ]]; then
		echo "database.sh: refusing '$1': not a name this script makes (turlink_browser_<port>_<number>)" >&2
		exit 2
	fi
}

# The URL of the development database, from the environment first (the Docker stack, CI) and then from
# the first assignment in `.env.testing`, just as in the verification guard and the Rust tests.
url="${DATABASE_URL:-}"
if [ -z "$url" ] && [ -f .env.testing ]; then
	url="$(sed -n '/^DATABASE_URL=/{s/^DATABASE_URL=//p;q;}' .env.testing | tr -d "\"'")"
fi

if [ -z "$url" ]; then
	echo "database.sh: no DATABASE_URL (and none in .env.testing): the server runs without a database, the account tests skip" >&2
	exit 0
fi
if ! command -v psql >/dev/null 2>&1; then
	echo "database.sh: psql is not installed: the server runs without a database, the account tests skip" >&2
	exit 0
fi

# postgres://user:password@host:port/database?options: the same server, another database.
root="${url%%\?*}"
root="${root%/*}"
admin="$root/postgres"

# The password goes on no command line, which every process on the machine can read: psql takes it from a private file
# that goes away with the script. A URL has its special characters percent-encoded, and the file has `\` and `:` escaped.
with_password='^([^:]+://[^:@/]*):([^/]*)@(.*)$'
if [[ "$admin" =~ $with_password ]]; then
	admin="${BASH_REMATCH[1]}@${BASH_REMATCH[3]}"
	encoded="${BASH_REMATCH[2]//\\/\\\\}"
	password="$(printf '%b' "${encoded//%/\\x}")"
	password="${password//\\/\\\\}"
	password="${password//:/\\:}"
	passfile="$(mktemp "${TMPDIR:-/tmp}/turlink-pgpass.XXXXXX")"
	trap 'rm -f "$passfile"' EXIT
	printf '*:*:postgres:*:%s\n' "$password" >"$passfile"
	export PGPASSFILE="$passfile"
	unset PGPASSWORD
fi

# A statement for the admin connection; a failure names the step, and stops the script.
admin_sql() {
	if ! psql "$admin" -v ON_ERROR_STOP=1 -q "$@" >&2; then
		echo "database.sh: the database server named by DATABASE_URL did not accept the statement (is it up, and may that user create databases?)" >&2
		exit 1
	fi
}

case "$action" in
create)
	name="turlink_browser_${port}_${RANDOM}${RANDOM}"
	check "$name"
	admin_sql -c "CREATE DATABASE \"$name\""
	if ! DATABASE_URL="$root/$name" target/release/turlink-web migrate --force >&2; then
		echo "database.sh: the migrations failed on $name" >&2
		admin_sql -c "DROP DATABASE IF EXISTS \"$name\" WITH (FORCE)"
		exit 1
	fi
	echo "$root/$name"
	;;
drop)
	name="${2:-}"
	check "$name"
	admin_sql -c "DROP DATABASE IF EXISTS \"$name\" WITH (FORCE)"
	;;
*)
	echo "usage: database.sh create | drop <name>" >&2
	exit 2
	;;
esac
