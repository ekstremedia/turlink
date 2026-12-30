#!/usr/bin/env bash
#
# Copy one account with what it has from one local database into another. `make worktree` and `make site` only do this
# with `with=account` (bin/worktree.sh). The data includes authentication records and trips. Use only on trusted
# code with a synthetic local account. This script never talks to production.
#
#   copy-account.sh FROM TO USERNAME
#
# FROM and TO are databases as `psql -d` takes them. The server and the login are libpq's own variables (PGHOST,
# PGPORT, PGUSER, PGPASSWORD): an argument would show the password in the process list.
#
# Copied: the account with its password, settings and map choices, its passkeys (they belong to `localhost`, which
# every port shares), and what bin/sync-tables.txt lists as copied: its ended trips with all that belongs to them, its
# saved plans, favourites and suggested routes, and everyone's published routes.
# Not copied: sign-ins, tokens, friends, shares, a trip that is still being recorded, and every other account.
#
# An account that is in TO already is left as it is, so that a second run never undoes what was tried there. Only one
# that has nothing yet, as `dev:accounts` makes it, becomes the copy. FROM is read in one read-only transaction, and TO
# gets everything or nothing. The output names neither the account
# nor a walk, and nothing is written to a file.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd -P)"
# shellcheck source=bin/lib/account-copy.sh
. "$root/bin/lib/account-copy.sh"

fail() {
	echo "copy-account: $*" >&2
	exit 1
}

[ $# = 3 ] || fail "usage: copy-account.sh FROM TO USERNAME"
from="$1" to="$2" account="$3"
[ "$from" != "$to" ] || fail "FROM and TO are the same database"
[[ "$account" =~ ^[a-z0-9_]{3,24}$ ]] || fail "that is not a username"

# psql on one of the two, reading its commands from standard input (`-c` would not fill in :'account').
on() {
	psql -d "$1" -XqAt -F ' ' -v ON_ERROR_STOP=1 -v account="$account"
}

has_account() {
	[ "$(on "$1" <<<"SELECT count(*) FROM users WHERE username = :'account';")" = 1 ]
}

# --- What is copied ----------------------------------------------------------------------------------------

# The account and its passkeys stay behind on production, and come along between two databases of one machine. Left out
# of the account: its number, which TO gives out itself, the sign-in, and the transaction snapshot that means nothing
# in another database.
tables="users account
passkeys user_id
$(copied_tables "$root/bin/sync-tables.txt")"

# Whether the account in TO has no row in any of these, nor a trip that it deleted. A route that was put there
# (bin/example-data.mjs) and not sent in has no terms, and does not count. Nor do the example walks, by their made-up ids.
is_empty() {
	local table key query="SELECT true"
	while read -r table key; do
		[ "$table" != contributed_routes ] ||
			table="contributed_routes r JOIN contributed_route_versions v ON v.route_id = r.id AND v.terms <> ''"
		[ "$table" != trips ] ||
			table="(SELECT * FROM trips WHERE uuid::text NOT LIKE '00000000-0000-4000-8000-%') trips"
		case "$key" in user_id | owner_id) query="$query AND NOT EXISTS (SELECT FROM $table WHERE $key = u.id)" ;; esac
	done <<<"$tables"$'\n'"deleted_trips user_id"
	[ "$(on "$to" <<<"$query FROM users u WHERE username = :'account';")" = t ]
}

if has_account "$to"; then
	is_empty || exit 0
	there=yes
fi
has_account "$from" || fail "the main checkout's site has no account matching PROD_SYNC_USER"

left_out="users.id
users.remember_token
users.shared_seen_at
users.shared_seen_snapshot
$(left_out_columns "$root/bin/sync-tables.txt")"

ours="$(account_columns "$tables" "$left_out" | on "$to")"
theirs="$(account_columns "$tables" "$left_out" | on "$from")"
plan="$(account_plan "$tables" "$ours" "$theirs")"
profile="$(sed -n 's/^users account //p' <<<"$plan")"
if [ -n "${there:-}" ]; then
	put="UPDATE users SET ($profile) = (SELECT $profile FROM sync_users) WHERE username = :'account';"
else
	put="INSERT INTO users ($profile) SELECT $profile FROM sync_users;"
fi

# --- The copy ----------------------------------------------------------------------------------------------

# The COMMIT is sent only when all of it was: a stream that stops halfway leaves nothing behind. While the rows
# load, an error is only its code, because some messages quote the value they could not read.
{
	printf '%s\n' '\set VERBOSITY sqlstate' 'BEGIN;' &&
		awk '{ $2 = ""; print }' <<<"$plan" | account_staging &&
		account_export "$plan" | on "$from" &&
		printf '%s\n' '\set VERBOSITY terse' "$put" &&
		cat "$root/bin/sql/account-apply.sql" &&
		echo 'COMMIT;'
} | on "$to" >/dev/null || fail "the account could not be copied, and nothing was written"

echo "copied the account and what it has from the main checkout's site"
