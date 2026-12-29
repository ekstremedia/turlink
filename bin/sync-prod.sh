#!/usr/bin/env bash
#
# Bring what one account has on production into the same-named account in the local Docker database, and everyone's
# published routes, so that local development has the real thing. Run through `make sync-prod`, by whoever holds that
# account and has a login to the server.
#
#   make sync-prod                     read production, say what would change here, ask, back up, then write
#   make sync-prod ARGS=--dry-run      print the plan and stop: no ssh, no docker, no database
#   make sync-prod ARGS=--yes          do not ask (-y)
#   make sync-prod ARGS=--restore      put back what the last sync changed, from its backup
#   make sync-prod ARGS=--verbose      also show what ssh and psql said (-v)
#
# Settings, from the environment or this checkout's .env:
#   PROD_SYNC_SSH    the login to production: user@host, or a Host alias from ~/.ssh/config
#   PROD_SYNC_PATH   the checkout on production, such as /srv/turlink-web
#   PROD_SYNC_USER   the username of the account to copy; it must exist on both sides
#
# How it works: a script goes to production over the ssh login you already have. It reads the account's rows of the
# tables that bin/sync-tables.txt lists as copied, and the view of the published routes, in one read-only transaction,
# and sends them back as COPY blocks. Nothing is added to production (an export endpoint would be a standing door to
# every account's data), and the database password never leaves the server. The answer is checked here before the local
# database is opened for writing, and bin/sql/account-apply.sql puts it in place in one transaction: all of it or nothing.
#
# Never read or copied: passwords, passkeys, tokens, sessions, shares, friends, blocks, live state, and whatever of
# another account is not public. The output has counts only, never a trip's name or position. The copy and the backup
# hold real personal tracks: never commit, print or share what is in them.
set -euo pipefail

cd "$(cd "$(dirname "$0")" && pwd)/.."

# shellcheck source=bin/lib/workspace.sh
. bin/lib/workspace.sh
# shellcheck source=bin/lib/account-copy.sh
. bin/lib/account-copy.sh

LIST=bin/sync-tables.txt
TABLES=$(copied_tables "$LIST")
LEFT_OUT=$(left_out_columns "$LIST")
BACKUP=storage/app/sync-prod-backup.sql.gz

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
	C_RESET=$'\033[0m' C_BOLD=$'\033[1m' C_DIM=$'\033[2m' C_GREEN=$'\033[32m' C_VIOLET=$'\033[35m' C_RED=$'\033[31m'
	SYM_OK='✔' SYM_FAIL='✖' SYM_DOT='●'
else
	C_RESET='' C_BOLD='' C_DIM='' C_GREEN='' C_VIOLET='' C_RED=''
	SYM_OK='[ok]' SYM_FAIL='[FAIL]' SYM_DOT='*'
fi

WORK_DIR='' LOG='' STEP='' STEP_START=0 VERBOSE=0

usage() {
	echo "Usage: bin/sync-prod.sh [--dry-run] [--yes|-y] [--restore] [--verbose|-v] [--help|-h]"
}

line() { printf '    %s%-11s%s %s\n' "$C_DIM" "$1" "$C_RESET" "$2"; }

# step TITLE opens a step, on a terminal with a line that its result replaces. It ends in step_done or fail.
step() {
	STEP="$1" STEP_START=$SECONDS
	: >"$LOG"
	if [ -n "$C_RESET" ]; then printf '  %s%s %s ...%s' "$C_DIM" "$SYM_DOT" "$STEP" "$C_RESET"; fi
}

step_result() {
	if [ -n "$C_RESET" ]; then printf '\r\033[K'; fi
	printf '  %s%s%s %s %s(%ss)%s%s\n' "$1" "$2" "$C_RESET" "$STEP" "$C_DIM" $((SECONDS - STEP_START)) "$C_RESET" "${3:+  $3}"
	STEP=''
}

step_done() {
	step_result "$C_GREEN" "$SYM_OK" "$1"
	if [ "$VERBOSE" = 1 ]; then sed 's/^/      /' "$LOG"; fi
}

# Stops the run. In a step, the last lines of what its tools said go with it: psql is told to be terse
# everywhere, so an error names a table or a column and never quotes a row.
fail() {
	if [ -n "$STEP" ]; then
		step_result "$C_RED" "$SYM_FAIL" failed
		tail -n 8 "$LOG" | sed 's/^/      /' >&2
	fi
	printf '\n  %sERROR:%s %s\n\n' "$C_RED$C_BOLD" "$C_RESET" "$*" >&2
	exit 1
}

# --- what to do ---------------------------------------------------------------------------------------------

DRY_RUN=0 ASSUME_YES=0 RESTORE=0
for arg in "$@"; do
	case "$arg" in
	--dry-run) DRY_RUN=1 ;;
	--yes | -y) ASSUME_YES=1 ;;
	--restore) RESTORE=1 ;;
	--verbose | -v) VERBOSE=1 ;;
	--help | -h)
		usage
		exit 0
		;;
	*)
		echo "unknown flag: $arg" >&2
		usage >&2
		exit 2
		;;
	esac
done

kind=$(workspace_kind)
[ "$kind" = DEV ] || fail "refusing: this is a $kind checkout. Only a local DEV checkout may hold a copy of production's data."

# setting NAME PATTERN MEANING prints a setting. The values go into a remote shell and into psql, so each one
# must match in full (a grep would accept a second line).
setting() {
	local value="${!1:-}"
	if [ -z "$value" ]; then value=$(read_env "$1"); fi
	[ -n "$value" ] || fail "$1 is not set. Put $3 in .env."
	[[ "$value" =~ $2 ]] || fail "$1 is malformed. It must be $3."
	printf '%s' "$value"
}
PROD_SYNC_SSH=$(setting PROD_SYNC_SSH '^[A-Za-z0-9_][A-Za-z0-9._@-]*$' 'user@host or a Host alias from ~/.ssh/config')
PROD_SYNC_PATH=$(setting PROD_SYNC_PATH '^/[A-Za-z0-9._/-]+$' 'the absolute path of the checkout on production')
PROD_SYNC_USER=$(setting PROD_SYNC_USER '^[a-z0-9_]{3,24}$' 'the username of the account to copy')
case "${PROD_SYNC_SSH##*@}" in
localhost | 127.* | 0.0.0.0) fail "PROD_SYNC_SSH points at this machine. It must be production." ;;
esac

# The compose service, and so never a database on this machine or behind a DATABASE_URL.
in_postgres() {
	docker compose exec -T postgres "$@"
}
local_psql() {
	in_postgres psql -U turlink -d turlink -XqAt -F ' ' -v ON_ERROR_STOP=1 -v account="$PROD_SYNC_USER" "$@"
}

# ask QUESTION goes on for a yes alone.
ask() {
	local answer=''
	if [ "$ASSUME_YES" = 1 ]; then return; fi
	read -r -p "  $1 [y/N] " answer || true
	case "$answer" in
	y | Y) printf '\n' ;;
	*) fail "cancelled. Nothing was changed." ;;
	esac
}

title() { printf '\n  %s%s%s %s%s%s\n\n' "$C_VIOLET" "$SYM_DOT" "$C_RESET" "$C_BOLD" "$1" "$C_RESET"; }

if [ "$DRY_RUN" = 0 ]; then
	docker compose ps --status running --services 2>/dev/null </dev/null | grep -qx postgres ||
		fail "the Docker stack of this checkout is not running. Start it with make up."
fi

# mktemp makes the folder readable by this user only. Ctrl-C and a closed terminal leave through EXIT too.
trap 'if [ -n "$WORK_DIR" ]; then rm -rf "$WORK_DIR" "$BACKUP.new"; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
work_folder() {
	WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/turlink-sync-prod.XXXXXX")
	LOG="$WORK_DIR/log"
}

# --- the backup ---------------------------------------------------------------------------------------------

# The rows of every table that a sync may write or that belongs to an account here. Not the marked routes, which make
# routes-sync brings, and nothing of the running site. The first line names the tables, for --restore.
back_up() {
	local table tables='' arguments=()
	for table in $(awk '($1 == "copied" && $3 != "public") || $1 == "kept" { print $2 }' "$LIST"); do
		tables="$tables${tables:+, }$table"
		arguments+=(-t "public.$table")
	done
	mkdir -p "$(dirname "$BACKUP")"
	(
		umask 077
		{
			echo "-- tables: $tables"
			in_postgres pg_dump -U turlink -d turlink --data-only --disable-triggers "${arguments[@]}" </dev/null
		} 2>>"$LOG" | gzip -1 >"$BACKUP.new"
	) && mv -f "$BACKUP.new" "$BACKUP"
}

# The tables are emptied by name and never with CASCADE, so that a newer table that refers to one of them stops this
# instead of losing its rows.
restore() {
	local tables
	[ -f "$BACKUP" ] || fail "there is no backup. A sync makes one: $BACKUP"
	title 'Put back the local database'
	line From "$BACKUP, made $(date -r "$BACKUP" '+%Y-%m-%d %H:%M')"
	line To "the local Docker database: every account with its trips, as they were then"
	line Keeps "the marked routes. What was made here since then goes away"
	printf '\n'
	if [ "$DRY_RUN" = 1 ]; then
		printf '  %s Dry run: nothing was read or written.\n\n' "$SYM_DOT"
		return
	fi
	ask 'Continue?'
	work_folder
	step 'Restoring'
	tables=$(gzip -dc "$BACKUP" 2>>"$LOG" | sed -n '1s/^-- tables: \([a-z_, ]*\)$/\1/p') || true
	[ -n "$tables" ] || fail "$BACKUP is no backup of make sync-prod. Nothing was changed."
	{
		printf '%s\n' '\set VERBOSITY terse' 'BEGIN;' "TRUNCATE $tables;" &&
			gzip -dc "$BACKUP" 2>>"$LOG" &&
			echo 'COMMIT;'
	} | local_psql >/dev/null 2>>"$LOG" || fail "the backup could not be put back. The local database is unchanged."
	step_done ''
	printf '\n'
}

if [ "$RESTORE" = 1 ]; then
	restore
	exit 0
fi

# --- the plan -----------------------------------------------------------------------------------------------

if [ "$DRY_RUN" = 0 ]; then
	# `account N`, then `TABLE COLUMN REQUIRED` for everything that may be copied.
	local_facts=$(
		{
			echo "SELECT 'account', count(*) FROM users WHERE username = :'account';"
			account_columns "$TABLES" "$LEFT_OUT"
		} | local_psql 2>/dev/null
	) || fail "the local database does not answer. See make logs and make migrate."
	case "$local_facts" in
	'account 1'*) ;;
	*) fail "there is no local account named $PROD_SYNC_USER. Register it on the local site first; it is never made here." ;;
	esac
	while read -r table _; do
		grep -q "^$table " <<<"$local_facts" || fail "the local database has no table $table. Run make migrate first."
	done <<<"$TABLES"
fi

title 'Copy an account from production'
line From "$PROD_SYNC_SSH:$PROD_SYNC_PATH (only read)"
line To "the local Docker database, account $PROD_SYNC_USER"
line Copies "the account's ended trips with places and edits, saved plans, favourites and suggested routes,"
line '' "and everyone's published routes"
line Removes "what this account has only here. The local database is backed up first"
line Keeps "the account's sign-in, settings and friends, every other account, and the marked routes"
printf '\n'

if [ "$DRY_RUN" = 1 ]; then
	printf '  %s Dry run: nothing was read or written.\n\n' "$SYM_DOT"
	exit 0
fi

# --- read production ----------------------------------------------------------------------------------------

work_folder

# What runs on the server: the values, each checked above or read from the list and the local catalogue, then a script
# that is sent as it stands (the quoted 'REMOTE'), so nothing in it is expanded here.
remote_script() {
	printf 'checkout=%q\naccount=%q\n' "$PROD_SYNC_PATH" "$PROD_SYNC_USER"
	printf 'tables=%q\nleft_out=%q\nours=%q\n' "$TABLES" "$LEFT_OUT" "$(sed 1d <<<"$local_facts")"
	declare -f read_env account_columns account_plan account_export
	cat <<'REMOTE'
set -euo pipefail
cd "$checkout"

# postgres://user:password@host:port/database becomes libpq's own variables: an argument would show the password
# in the process list. A URL has its special characters percent-encoded.
decode() {
	local text="${1//\\/\\\\}"
	printf '%b' "${text//%/\\x}"
}
url=$(read_env DATABASE_URL)
url="${url#*://}"
url="${url%%\?*}"
login="${url%@*}" place="${url##*@}"
server="${place%%/*}"
PGUSER=$(decode "${login%%:*}")
PGPASSWORD=$(decode "${login#*:}")
PGHOST="${server%%:*}"
PGPORT=5432
case "$server" in *:*) PGPORT="${server##*:}" ;; esac
PGDATABASE=$(decode "${place#*/}")
case "$url" in
*:*@*/*) ;;
*)
	echo "DATABASE_URL in production's .env is not postgres://user:password@host/database" >&2
	exit 1
	;;
esac
# The connection itself refuses a write, whatever the script below says.
PGOPTIONS='-c default_transaction_read_only=on'
PGCLIENTENCODING=UTF8
export PGUSER PGPASSWORD PGHOST PGPORT PGDATABASE PGOPTIONS PGCLIENTENCODING

on() { psql -XqAt -F ' ' -v ON_ERROR_STOP=1 -v account="$account"; }

# The columns that both databases have. What only production has stays there.
theirs=$(account_columns "$tables" "$left_out" | on)
script=$(account_export "$(account_plan "$tables" "$ours" "$theirs")")
on <<<"$script"
REMOTE
}

step "Reading production"
answer_file="$WORK_DIR/production.sql"
remote_script | ssh -C "$PROD_SYNC_SSH" 'bash -s' >"$answer_file" 2>>"$LOG" ||
	fail "production could not be read. Nothing local was changed."
if [ "$(head -c 100 "$answer_file")" = '-- no such account' ]; then
	fail "production has no account named $PROD_SYNC_USER. Nothing local was changed."
fi

# The answer is about to be fed to psql, so it must be exactly the blocks of the listed tables, in order, and the
# closing line, with the number of rows that the closing line says. A cut or a chatty login shell fails here. Answers
# `table NAME COLUMN, COLUMN…` for each block, then `count NAME NUMBER`. Only a table that production does not have yet
# may be missing, and never the trips.
received=$(
	awk -v tables="$(awk '{ printf "%s ", $1 }' <<<"$TABLES")" '
		BEGIN { n = split(tables, expected, " "); at = 0 }
		inside && $0 == "\\." { counts = counts " " expected[at] "=" rows; inside = 0; next }
		inside { rows++; next }
		!closing && /^COPY sync_[a-z_]+ \([a-z0-9_, ]+\) FROM stdin;$/ {
			for (at++; at <= n && $2 != "sync_" expected[at]; at++);
			if (at > n) { wrong = 1; exit }
			columns = $0
			sub(/^[^(]*\(/, "", columns)
			sub(/\) FROM stdin;$/, "", columns)
			print "table", expected[at], columns
			inside = 1; rows = 0
			next
		}
		!closing && /^-- account complete:( [a-z_]+=[0-9]+)+$/ { closing = $0; next }
		{ wrong = 1; exit }
		END {
			if (wrong || inside || index(closing, "-- account complete: trips=") != 1) exit 1
			if (index(closing, "-- account complete:" counts " recording=") != 1) exit 1
			n = split(substr(closing, 22), pairs, " ")
			for (i = 1; i <= n; i++) { split(pairs[i], pair, "="); print "count", pair[1], pair[2] }
		}' "$answer_file"
) || fail "production's answer is incomplete. Nothing local was changed."
count_of() { awk -v name="$1" '$1 == "count" && $2 == name { n = $3 } END { print n + 0 }' <<<"$received"; }
arrived=$(sed -n 's/^table //p' <<<"$received")

# The staging tables get the columns that arrived. A column this database cannot do without must be among them.
missing=$(
	awk '
		NR == FNR { table = $1; $1 = ""; names[table] = "," $0 ","; gsub(/ /, "", names[table]); next }
		$3 == "t" && $1 in names && $1 != "route_identities" && !index(names[$1], "," $2 ",") { print $1 "." $2; exit }
	' <(printf '%s\n' "$arrived") <(printf '%s\n' "$local_facts")
)
[ -z "$missing" ] || fail "production has no $missing, which this checkout requires. Deploy that migration first, or sync from an older branch. Nothing local was changed."
step_done "$(count_of trips) trips, $(count_of trip_points) points"

# --- write the local database -------------------------------------------------------------------------------

# apply END: one session and one transaction, which END closes. If the stream stops halfway the COMMIT never arrives
# and nothing is kept. While the rows load, an error is only its code: some messages quote the value they could not read.
apply() {
	{
		printf '%s\n' '\set VERBOSITY sqlstate' 'BEGIN;' && account_staging <<<"$arrived" &&
			cat "$answer_file" &&
			printf '%s\n' '\set VERBOSITY terse' &&
			cat bin/sql/account-apply.sql &&
			echo "$1;"
	} | local_psql 2>>"$LOG"
}

# outcome WHAT TABLE prints a number of the answer to it.
outcome() { awk -v what="$1" -v about="$2" '$1 == what && $2 == about { n = $3 } END { print n + 0 }' <<<"$result"; }

# amounts NUMBER ONE MANY … joins what there is any of: `1 trip, 2 saved plans`.
amounts() {
	local text=''
	while [ $# -gt 0 ]; do
		if [ "$1" = 1 ]; then text="$text${text:+, }1 $2"; elif [ "$1" != 0 ]; then text="$text${text:+, }$1 $3"; fi
		shift 3
	done
	printf '%s' "${text:-nothing}"
}

summary() {
	local recording
	line Trips "$(outcome new trips) new, $(outcome changed trips) changed, $(outcome same trips) the same"
	line Also "$(amounts "$(outcome total route_plans)" 'saved plan' 'saved plans' \
		"$(outcome total route_favourites)" favourite favourites \
		"$(outcome total contributed_routes)" 'suggested route' 'suggested routes' \
		"$(outcome total public_contributed_routes)" "published route of others" "published routes of others")"
	line "$1" "$(amounts "$(outcome gone trips)" trip trips \
		"$(outcome gone trip_shares)" 'local share' 'local shares' \
		"$(outcome gone route_plans)" 'saved plan' 'saved plans' \
		"$(outcome gone route_favourites)" favourite favourites \
		"$(outcome gone contributed_routes)" 'suggested route' 'suggested routes')"
	# It is not here as production has it, so it is said, with the reason.
	recording=$(count_of recording)
	if [ "$recording" != 0 ]; then line 'Left out' "$recording still recording on production"; fi
	printf '\n'
}

# The same transaction with a ROLLBACK, so that the question is about what really would happen.
if [ "$ASSUME_YES" = 0 ]; then
	step 'Trying it here'
	result=$(apply ROLLBACK) || fail "the copy could not be put in place. The local database is unchanged."
	step_done ''
	printf '\n'
	summary 'Goes away'
	ask 'Continue?'
fi

step 'Backing up the local database'
back_up || fail "the backup could not be made. The local database is unchanged."
step_done "$(du -h "$BACKUP" | awk '{ print $1 }')"

step 'Updating the local account'
result=$(apply COMMIT) || fail "the copy could not be put in place. The local database is unchanged."
step_done ''

printf '\n  %s%s%s %sDone in %ss.%s Local account %s:\n\n' "$C_GREEN" "$SYM_DOT" "$C_RESET" "$C_BOLD" "$SECONDS" "$C_RESET" "$PROD_SYNC_USER"
summary 'Went away'
line Undo "make sync-prod ARGS=--restore"
printf '\n'
