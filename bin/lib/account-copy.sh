# What a copy of an account reads, and how it is written down. Shared by bin/sync-prod.sh, which sends these functions to
# production over ssh (`declare -f`), and bin/copy-account.sh, which copies between two local databases.
#
# What comes along is bin/sync-tables.txt, one list for both. The rows cross as `COPY sync_… FROM stdin` blocks for
# temporary tables, and bin/sql/account-apply.sql puts those in place.
#
# No here-documents in the functions: bash 3.2 (macOS) loses their ends when it prints a function.

# copied_tables FILE prints `TABLE KEY` for each copied table, in the order they are written. The marked routes among
# the account's favourites are read along, because each database gave them ids of its own.
copied_tables() {
	awk '$1 == "copied" { print $2, $3 } END { print "route_identities favourite" }' "$1"
}

# left_out_columns FILE prints `TABLE.COLUMN` for each column that stays behind.
left_out_columns() {
	awk '$1 == "left-out" { print $2 }' "$1"
}

# account_columns TABLES LEFT_OUT prints the query that answers `TABLE COLUMN REQUIRED` for what a database has of them.
# A generated column is worked out anew where the row arrives.
account_columns() {
	local tables left_out
	tables=$(awk -v q="'" '{ printf "%s%s%s%s", comma, q, $1, q; comma = ", " }' <<<"$1")
	left_out=$(awk -v q="'" '{ printf "%s%s%s%s", comma, q, $1, q; comma = ", " }' <<<"$2")
	printf '%s\n' \
		"SELECT c.relname, a.attname, a.attnotnull AND NOT a.atthasdef AND a.attidentity = ''" \
		"  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid" \
		" WHERE c.relnamespace = 'public'::regnamespace AND c.relname IN ($tables)" \
		"   AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''" \
		"   AND c.relname || '.' || a.attname NOT IN ($left_out)" \
		" ORDER BY c.relname, a.attnum;"
}

# account_plan TABLES OURS THEIRS prints `TABLE KEY COLUMN, COLUMN…` for each table that both databases have, with the
# columns that both have: the two may be at different migrations, and what only one has is left alone.
account_plan() {
	{
		sed 's/^/table /' <<<"$1"
		sed 's/^/theirs /' <<<"$3"
		sed 's/^/ours /' <<<"$2"
	} | awk '
		$1 == "table" { order[++n] = $2; key[$2] = $3 }
		$1 == "theirs" { has[$2 "." $3] = 1 }
		$1 == "ours" && has[$2 "." $3] { names[$2] = names[$2] (names[$2] == "" ? "" : ", ") $3 }
		END {
			if (names["route_favourites"] == "") names["route_identities"] = ""
			# The source may already hold private edits even when the destination lacks these columns.
			if (has["contributed_route_versions.base_revision"]) {
				key["contributed_route_versions"] = "versions"
				key["public_contributed_routes"] = "public_versions"
			}
			for (i = 1; i <= n; i++) if (names[order[i]] != "") print order[i], key[order[i]], names[order[i]]
		}'
}

# account_staging reads `TABLE COLUMN, COLUMN…` lines and prints the temporary tables that their rows go into.
account_staging() {
	local table names
	while read -r table names; do
		echo "CREATE TEMP TABLE sync_$table ON COMMIT DROP AS SELECT $names FROM $table WITH NO DATA;"
	done
}

# account_export PLAN prints the psql script that reads the account named by the variable `account`: one read-only
# snapshot, a COPY block for each table, and a last line that counts the rows apart, so that a cut answer shows.
account_export() {
	local table key names rows order fields source counted=''
	local trips="SELECT id FROM trips WHERE user_id = :owner AND ended_at IS NOT NULL"
	local routes="SELECT id FROM contributed_routes WHERE owner_id = :owner"
	printf '%s\n' '\set VERBOSITY terse' \
		'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;' \
		"SET LOCAL datestyle = 'ISO';" \
		'SET LOCAL extra_float_digits = 1;' \
		"SELECT coalesce((SELECT id FROM users WHERE username = :'account'), 0) AS owner \\gset" \
		'SELECT :owner = 0 AS unknown \gset' \
		'\if :unknown' "\\echo '-- no such account'" '\quit' '\endif'
	while read -r table key names; do
		order=''
		fields="$names"
		source="$table"
		case "$key" in
		account) rows="id = :owner" ;;
		user_id | owner_id) rows="$key = :owner" ;;
		trip_id) rows="trip_id IN ($trips)" ;;
		route_id) rows="route_id IN ($routes)" ;;
		public) rows="route_id NOT IN ($routes)" ;;
		versions | public_versions)
			if [ "$key" = versions ]; then
				rows="route_id IN ($routes) AND (base_revision IS NULL OR submitted_by = :owner OR status = 'accepted')"
			else
				rows="route_id NOT IN ($routes)"
			fi
			# The destination cannot check a ban once the editor's account number is left behind.
			source="$table LEFT JOIN (SELECT v.id AS banned_edit FROM contributed_route_versions v
				JOIN users u ON u.id = v.submitted_by WHERE u.banned_at IS NOT NULL) b ON b.banned_edit = $table.id"
			fields=$(awk -F ', ' 'BEGIN { OFS = ", " }
				{ for (i = 1; i <= NF; i++) if ($i == "snapshot" || $i == "metadata")
					$i = "CASE WHEN banned_edit IS NULL THEN " $i " ELSE " $i " - \047editor\047 END"
				  print }' <<<"$names")
			;;
		favourite) rows="public_id IN (SELECT public_id FROM route_favourites WHERE user_id = :owner)" ;;
		*)
			echo "account-copy: whose are the rows of $table by $key?" >&2
			return 1
			;;
		esac
		case "$table" in
		trips) rows="$rows AND ended_at IS NOT NULL" ;;
		trip_points) order=' ORDER BY trip_id, seq' ;; # a walk's points lie together on the disk
		esac
		printf '%s\n' "\\echo 'COPY sync_$table ($names) FROM stdin;'" \
			"COPY (SELECT $fields FROM $source WHERE $rows$order) TO STDOUT;" \
			"\\echo '\\\\.'"
		counted="$counted || ' $table=' || (SELECT count(*) FROM $table WHERE $rows)"
	done <<<"$1"
	printf '%s\n' "SELECT '-- account complete:'$counted" \
		"    || ' recording=' || (SELECT count(*) FROM trips WHERE user_id = :owner AND ended_at IS NULL);" 'COMMIT;'
}
