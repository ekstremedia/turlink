#!/usr/bin/env bash
#
# Copy the marked routes that one local database shows into another. `make site-routes` runs it (bin/worktree.sh) for
# a worktree's site that needs them: a new site has none, and an import of its own would fetch Kartverket's file again
# for what the main checkout's site already has. Nothing here asks Kartverket or production.
#
#   copy-routes.sh FROM TO
#
# FROM and TO are databases as `psql -d` takes them. The server and the login are libpq's own variables, as for
# copy-account.sh.
#
# Copied: the published generation with all that is derived from it, its map tiles, the public ids, and the outings,
# reviews and switches that say what of it is shown. Not copied: older generations, the logs of imports and changes,
# the questions of identity with their answers, and favourites, which are an account's (copy-account.sh).
#
# A database that shows routes already is left as it is. FROM is read in one read-only transaction, and TO gets
# everything or nothing.
set -euo pipefail

fail() {
	echo "copy-routes: $*" >&2
	exit 1
}

[ $# = 2 ] || fail "usage: copy-routes.sh FROM TO"
from="$1" to="$2"
[ "$from" != "$to" ] || fail "FROM and TO are the same database"

# psql on one of the two, reading its commands from standard input.
on() {
	psql -d "$1" -XqAt -F ' ' -v ON_ERROR_STOP=1
}

# The generation a database shows, or nothing: nothing was published, or the catalogue is closed.
shown() {
	on "$1" <<-'SQL'
		SELECT p.generation_id FROM route_publication_pointer a JOIN route_publications p ON p.id = a.publication_id
		 WHERE p.generation_id IS NOT NULL;
	SQL
}

if [ -n "$(shown "$to")" ]; then
	echo "this site has its routes already"
	exit 0
fi
[ "$(on "$to" <<<'SELECT (SELECT count(*) FROM route_generations) + (SELECT count(*) FROM route_publications);')" = 0 ] ||
	fail "this site has an import of its own that is not shown; make routes-status there says what it waits for"
generation="$(shown "$from")"
[[ "$generation" =~ ^[0-9]+$ ]] || fail "the main checkout's site shows no routes to copy"

# --- What is copied ----------------------------------------------------------------------------------------

# In the order they are written: a row comes after what it refers to, and the ground of a review or a suspension
# before what was worked out from it, which a trigger forgets when ground is added.
tables="route_generations route_identities route_published_identities route_publications route_publication_pointer
	route_source_state route_switch_events route_features route_parts route_points route_groups route_memberships
	route_edges route_tombstones route_candidates route_derivations route_evidence route_summaries route_names
	route_previews route_traversals route_tile_sets route_tile_labels route_tiles route_outings route_reviews route_outing_events
	route_review_ground route_suspension_events route_suspension_ground route_outing_outcomes route_review_closures
	route_suspension_closures"

rows_of() {
	case "$1" in
	route_generations) echo "id = $generation" ;;
	route_publications) echo "id IN (SELECT publication_id FROM route_publication_pointer)" ;;
	# These outlive a generation, and name one only to say when.
	route_identities | route_published_identities | route_publication_pointer | route_source_state | route_switch_events | \
		route_outings | route_reviews | route_outing_events | route_review_ground | route_suspension_events | \
		route_suspension_ground) echo true ;;
	*) echo "generation_id = $generation" ;;
	esac
}

# `table column` for what a database has. Left out: the generation this one was compared with, which stays behind.
columns() {
	on "$1" <<-'SQL' | LC_ALL=C sort
		SELECT table_name, column_name FROM information_schema.columns
		 WHERE table_schema = 'public' AND table_name LIKE 'route\_%'
		   AND (table_name, column_name) <> ('route_generations', 'baseline_id');
	SQL
}

# The two may be at different migrations: what both have is copied, and the rest keeps its default.
from_columns="$(columns "$from")"
to_columns="$(columns "$to")"
both="$(LC_ALL=C comm -12 <(echo "$from_columns") <(echo "$to_columns"))"
shared() {
	awk -v table="$1" '$1 == table { printf "%s%s", comma, $2; comma = ", " }' <<<"$both"
}

# --- The copy ----------------------------------------------------------------------------------------------

# Prints the rows from one snapshot of FROM, as the COPY commands that write them. The numbers of the rows are kept,
# since they refer to each other and TO has none.
rows() {
	local table names
	{
		echo 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;'
		for table in $tables; do
			names="$(shared "$table")"
			[ -n "$names" ] || continue
			cat <<-SQL
				\echo 'COPY $table ($names) FROM stdin;'
				COPY (SELECT $names FROM $table WHERE $(rows_of "$table")) TO STDOUT;
				\echo '\\\\.'
			SQL
		done
		echo 'COMMIT;'
	} | on "$from"
}

# An import made on the site later numbers its rows from where these end, and the search's plans need the statistics.
settled() {
	local table
	for table in $tables; do
		[ -n "$(shared "$table")" ] || continue
		if grep -Fxq "$table id" <<<"$both"; then
			echo "SELECT setval(sequence, (SELECT max(id) FROM $table)) FROM pg_get_serial_sequence('$table', 'id') AS sequence WHERE sequence IS NOT NULL \\g /dev/null"
		fi
		echo "ANALYZE $table;"
	done
}

# The COMMIT is sent only when all of it was: a stream that stops halfway leaves nothing behind.
{
	printf '%s\n' '\set VERBOSITY terse' 'BEGIN;' && rows && settled && echo 'COMMIT;'
} | on "$to" || fail "the routes could not be copied, and nothing was written"

echo "copied $(on "$to" <<<"SELECT count(*) FROM route_groups;") marked routes from the main checkout's site"
