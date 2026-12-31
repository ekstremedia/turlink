#!/usr/bin/env bash
# A site of its own for a Git worktree: its own .env, port, databases and processes, run outside Docker but
# against the main checkout's Docker stack. Its app container mounts the main checkout, not this worktree.
#
#   worktree.sh create --name=N [--with=weather,routes]  branch feat/N from origin/main in ../<main checkout>-N, then `site`
#   worktree.sh site [--name=N] [--with=weather,routes]  set up what is missing and start the site
#   worktree.sh dev [--name=N]    `site`, then Vite's dev server in the foreground
#   worktree.sh reset [--name=N]  ask, then empty that site's own database and fill it as a new one
#   worktree.sh routes [--name=N] copy the marked routes of the main checkout's site to that worktree's
#   worktree.sh stop [--name=N]   stop that worktree's processes
#   worktree.sh status [--name=N] the address, database, processes and served map switches
#   worktree.sh info [--name=N]   where everything is: that site or the main checkout's, its mail and the other sites
#   worktree.sh accounts [--name=N] that site's accounts, with the passwords it knows
#   worktree.sh remove [--name=N] list, ask, then drop its databases and remove the directory (the branch stays)
#   worktree.sh hint              the line `make context` shows in a worktree with no .env
#
# Without --name, the worktree is the checkout this script is in. With it, the script also serves a worktree
# whose branch does not have this file yet.
#
# This script drops databases and deletes a directory, so: it only drops a database named `turlink_w…` that the
# worktree's own .env or .env.testing holds (and its numbered test copies), never one that another checkout
# holds; it only reads the main checkout's database `turlink` (copy_from_main); the main checkout and a production
# machine are refused for every command; and no database URL, key or password is ever printed, except by `accounts`,
# which is there to show the local ones.
set -euo pipefail
# A caller's Git variables (a hook, an alias) would point every `git` here at another repository.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES \
	GIT_NAMESPACE GIT_PREFIX GIT_CEILING_DIRECTORIES

here="$(cd "$(dirname "$0")/.." && pwd -P)"
# For read_env (the first assignment wins, as in the app) and require_docker_host.
# shellcheck source=lib/workspace.sh
source "$here/bin/lib/workspace.sh"

# The Docker stack's local database role (docker-compose.yml).
db_user=turlink
db_password=secret
# 8140 is the Docker stack and 8149 the browser tests. Reverb listens 1000 above the site's port.
port_base="${TURLINK_SITE_PORT_BASE:-8150}"
reverb_offset=1000

# The only database names this script creates or drops. `turlink` itself can never match.
own_database='^turlink_w[a-z0-9]+(_[a-z0-9]+)*$'

die() {
	echo "worktree: $*" >&2
	exit 1
}

# --- Checkouts ---------------------------------------------------------------------------------------------

worktrees() {
	git -C "$here" worktree list --porcelain | sed -n 's/^worktree //p'
}

# Sets `main`, the first checkout Git lists: the one the Docker stack mounts.
find_main() {
	local list
	list="$(worktrees)" || die "not a Git checkout: $here"
	main="${list%%$'\n'*}"
}

# Follow the main checkout's published ports unless explicitly overridden. A port also goes into the
# pattern that decides which databases we may remove, so only accept a decimal port number.
stack_port() {
	local key="$1" value="$2"
	if [ -n "$value" ]; then
		key="TURLINK_$key"
	else
		value="$(read_env "$key" "$main/.env")"
	fi
	value="${value:-$3}"
	[[ "$value" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$value" -le 65535 ] ||
		die "set $key to a port between 1 and 65535"
	printf '%s' "$value"
}

is_worktree() {
	local list
	list="$(worktrees)"
	grep -Fxq -- "$1" <<<"$list" && [ -d "$1" ]
}

sibling() {
	printf '%s/%s-%s' "$(dirname "$main")" "$(basename "$main")" "$1"
}

# Sets `dir` to the worktree a command is about, and refuses the main checkout.
target() {
	if [ -n "$named" ]; then
		[[ "$name" =~ ^[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]] || die "'$name' is not the name of a worktree"
		dir="$(sibling "$name")"
	else
		dir="$here"
	fi
	[ "$dir" != "$main" ] || die "this is the main checkout, whose site is the Docker stack (make up)"
	is_worktree "$dir" || die "there is no worktree of this repository at $dir"
}

# --- Names and .env files ----------------------------------------------------------------------------------

# A new name: it becomes a directory, a branch and a database. It may not end in `-<number>` or `-test`,
# because the database would then pass for a test copy of a shorter name's.
valid_name() {
	[[ "$1" =~ ^[a-z0-9]+(-[a-z0-9]+)*$ ]] && [ "${#1}" -le 40 ] && ! [[ "$1" =~ -([0-9]+|test)$ ]]
}

name_rule="use a-z, 0-9 and hyphens, at most 40 characters, not ending in -<number> or -test"

# The database of a URL that points at the stack's Postgres (this machine, on its port), or nothing. Strict: it
# says what this worktree may use and drop.
database_of() {
	local url="^postgres(ql)?://([^@/]*@)?(127\.0\.0\.1|localhost):$db_port/([^/?#]+)\$"
	if [[ "$1" =~ $url ]]; then printf '%s' "${BASH_REMATCH[4]}"; fi
}

database_url() {
	printf 'postgres://%s:%s@127.0.0.1:%s/%s' "$db_user" "$db_password" "$db_port" "$1"
}

# The database a checkout's env file names, or nothing.
named_in() {
	[ -f "$1" ] || return 0
	database_of "$(read_env DATABASE_URL "$1")"
}

# What an env file gives any of the keys (a `|` list), however the line is written: `export`, spaces, quotes.
# For other checkouts' files, where a line too many does no harm and a missed one could cost a database.
assigned() {
	sed -nE "s/^[[:space:]]*(export[[:space:]]+)?($2)[[:space:]]*=[[:space:]]*[\"']?//p" "$1"
}

# What the other checkouts hold, one `<kind> <value>` a line: read to keep clear of them, never copied.
claims() {
	local checkout file list
	list="$(worktrees)"
	while IFS= read -r checkout; do
		[ "$checkout" != "$1" ] || continue
		if [ -f "$checkout/.env" ]; then
			assigned "$checkout/.env" 'SERVER_PORT|APP_PORT|REVERB_PORT|REVERB_SERVER_PORT' |
				sed -nE 's/^([0-9]+).*/port \1/p'
			assigned "$checkout/.env" 'REDIS_DB|REDIS_CACHE_DB' | sed -nE 's/^([0-9]+).*/redis \1/p'
		fi
		for file in .env .env.testing; do
			[ -f "$checkout/$file" ] || continue
			# Every name of this script's in the URL, whatever its host, port and query.
			assigned "$checkout/$file" DATABASE_URL | { grep -oE 'turlink_w[a-z0-9_]+' || true; } | sed 's/^/database /'
		done
	done <<<"$list"
}

claimed() {
	grep -Fxq -- "$1 $2" <<<"$held"
}

# Held from reading the other checkouts' claims until this one's are written, so that two setups at once cannot
# pick the same port or Redis numbers. A kernel lock on a file in the repository's common directory: it goes when
# the process does, however that happens, so it is never left behind.
lock_claims() {
	local common
	common="$(cd "$here" && cd "$(git rev-parse --git-common-dir)" && pwd -P)"
	exec 9>"$common/turlink-site.lock"
	perl -e 'use Fcntl ":flock"; open(my $lock, ">&=", 9) or die; flock($lock, LOCK_EX) or die'
}

unlock_claims() {
	exec 9>&-
}

# One setup, stop or removal of a worktree at a time: a second run beside the first would start the queues twice,
# or clear the clone from under it. A lock like the one above, held until this script ends, on a file in the
# worktree's own Git directory, which goes with it. Nothing that may outlive the run may inherit it, so whatever
# can leave a process behind gets `8>&-`: the site's own, the build (sccache), and Git reading the index
# (core.fsmonitor).
lock_worktree() {
	local own
	command -v perl >/dev/null 2>&1 || die "perl is not installed"
	own="$(git -C "$dir" rev-parse --absolute-git-dir)"
	exec 8>"$own/turlink-site.lock"
	perl -e 'use Fcntl ":flock"; open(my $lock, ">&=", 8) or die; exit !flock($lock, LOCK_EX | LOCK_NB)' ||
		die "another make site, site-stop or worktree-remove is working on $dir; wait for it to end"
}

# Writes `KEY=value` over the first assignment (the one that counts) and drops later ones, or appends it.
set_env() {
	KEY="$2" VALUE="$3" awk '
		index($0, ENVIRON["KEY"] "=") == 1 { if (!done) print ENVIRON["KEY"] "=" ENVIRON["VALUE"]; done = 1; next }
		{ print }
		END { if (!done) print ENVIRON["KEY"] "=" ENVIRON["VALUE"] }
	' "$1" >"$1.tmp"
	# Written back into the file, which keeps its private permissions.
	cat "$1.tmp" >"$1"
	rm "$1.tmp"
}

random_hex() {
	head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'
}

listening() {
	(exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null || (exec 3<>"/dev/tcp/::1/$1") 2>/dev/null
}

free_port() {
	! claimed port "$1" && ! listening "$1"
}

pick_port() {
	local port
	for ((port = port_base; port < port_base + 150; port++)); do
		if [ "$port" != 8149 ] && free_port "$port" && free_port $((port + reverb_offset)); then
			echo "$port"
			return
		fi
	done
	die "no free port between $port_base and $((port_base + 149))"
}

# Redis has 16 numbered databases; 0 and 1 are the main checkout's.
pick_redis() {
	local first
	for ((first = 2; first < 16; first += 2)); do
		if ! claimed redis "$first" && ! claimed redis $((first + 1)); then
			echo "$first"
			return
		fi
	done
	die "every pair of Redis database numbers is taken by another worktree; remove one you no longer use"
}

# --- Postgres and Redis ------------------------------------------------------------------------------------

find_psql() {
	local candidate
	psql_bin="$(command -v psql || true)"
	# Homebrew's libpq is keg-only: installed, and on nobody's PATH.
	for candidate in ${TURLINK_PSQL_DIRS-/opt/homebrew/opt/libpq/bin /usr/local/opt/libpq/bin}; do
		[ -z "$psql_bin" ] && [ -x "$candidate/psql" ] && psql_bin="$candidate/psql"
	done
	[ -n "$psql_bin" ] || die "psql is not installed (brew install libpq)"
}

# One statement on the server's `postgres` database. The password goes in the environment, never on a command
# line (not even `env`'s, which every process on the machine could read).
sql() {
	(
		# Either would send the statement to another server.
		unset PGHOSTADDR PGSERVICE PGSERVICEFILE
		export PGPASSWORD="$db_password" PGCONNECT_TIMEOUT=3
		exec "$psql_bin" -X -h 127.0.0.1 -p "$db_port" -U "$db_user" -d postgres -v ON_ERROR_STOP=1 -qtAc "$1"
	)
}

# Sets `databases`, the names on the server, and says what to do when the stack is down.
require_postgres() {
	find_psql
	databases="$(sql 'SELECT datname FROM pg_database' 2>/dev/null)" ||
		die "the Docker stack's Postgres (127.0.0.1:$db_port) does not answer; start it in the main checkout: make up"
}

require_services() {
	require_postgres
	listening "$redis_port" ||
		die "the Docker stack's Redis (127.0.0.1:$redis_port) does not answer; start it in the main checkout: make up"
}

require_tools() {
	local tool
	for tool in node npm cargo curl perl; do
		command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed"
	done
}

exists() {
	grep -Fxq -- "$1" <<<"$databases"
}

create_database() {
	[[ "$1" =~ $own_database ]] || die "refusing to create '$1': not a name this script makes"
	exists "$1" && return 0
	sql "CREATE DATABASE \"$1\"" >/dev/null
	databases="$databases"$'\n'"$1"
	echo "created database $1"
}

drop_database() {
	[[ "$1" =~ $own_database ]] || die "refusing to drop '$1': not a name this script makes"
	sql "DROP DATABASE IF EXISTS \"$1\" WITH (FORCE)" >/dev/null ||
		die "could not drop $1; the directory is still there, so run make worktree-remove again"
	echo "dropped database $1"
}

# --- Processes ---------------------------------------------------------------------------------------------

# The same four as the Docker stack's container (docker/supervisor/supervisord.conf).
role_arguments() {
	case "$1" in
	server) echo '' ;;
	queue) echo 'queue:work' ;;
	updates) echo 'queue:work database --queue=updates --sleep=1' ;;
	reverb) echo 'reverb:start' ;;
	esac
}

# `<pid> <role>` for each process that runs this worktree's own release binary with one of those arguments.
# The absolute path is what tells one worktree's processes from another's; no PID file that could go stale.
running() {
	local bin="$dir/target/release/turlink-web" role arguments table=''
	for role in server queue updates reverb; do
		arguments="$(role_arguments "$role")"
		table="$table$role=$bin${arguments:+ $arguments}"$'\n'
	done
	# One awk over the whole list: a loop in the shell takes seconds on a busy machine.
	ps axww -o pid=,command= | TABLE="$table" awk '
		BEGIN {
			rows = split(ENVIRON["TABLE"], row, "\n")
			for (i = 1; i < rows; i++) {
				at = index(row[i], "=")
				role[substr(row[i], at + 1)] = substr(row[i], 1, at - 1)
			}
		}
		{
			pid = $1
			sub(/^[ \t]*[0-9]+[ \t]+/, "")
			# A script (the stand-in the tests use) shows its interpreter first.
			sub(/^\/bin\/(ba)?sh /, "")
			if ($0 in role) print pid, role[$0]
		}'
}

runs() {
	grep -q " $1\$" <<<"$(running)"
}

# The app reads .env, but the process environment wins over it: a DATABASE_URL or APP_URL exported in the
# caller's shell must not reach it. So only these pass, and the database is the one that was checked.
bare_environment() {
	local variable
	for variable in $(compgen -e); do
		case "$variable" in
		HOME | PATH | TMPDIR | LANG | LC_ALL | USER) ;;
		# No longer passed on, but still set: the caller may export a name this script uses (`dir`, `database`).
		*) export -n "${variable?}" ;;
		esac
	done
	DATABASE_URL="$(database_url "$database")"
	export DATABASE_URL
}

start_process() {
	local role="$1" arguments
	arguments="$(role_arguments "$role")"
	(
		exec 8>&-
		cd "$dir"
		bare_environment
		# Keep the shortcut out of the worktree's .env, builds, queues and migration commands.
		if [ "$role" = server ]; then
			: >target/site/login
			if [ -n "${server_login:-}" ]; then
				export DEV_LOGIN_USER="$server_login"
				echo on >target/site/login
			fi
		fi
		# Agents can end the command's whole process group on return. A new session survives that too.
		# Unquoted on purpose: the arguments are words of our own.
		# shellcheck disable=SC2086
		exec perl -MPOSIX -e 'POSIX::setsid() >= 0 or die "setsid: $!"; exec { $ARGV[0] } @ARGV or die "exec: $!"' \
			"$dir/target/release/turlink-web" $arguments >>"target/site/$role.log" 2>&1 </dev/null
	) &
}

stop_processes() {
	local processes pid role attempt
	processes="$(running)"
	[ -n "$processes" ] || return 0
	while read -r pid role; do
		kill "$pid" 2>/dev/null || true
		echo "stopping $role ($pid)"
	done <<<"$processes"
	# 65 s: past the 60 s the container gives a worker to finish its job (stopwaitsecs).
	for ((attempt = 0; attempt < 130; attempt++)); do
		[ -n "$(running)" ] || return 0
		sleep 0.5
	done
	# Asked again, so that only what is still ours is killed.
	processes="$(running)"
	while read -r pid role; do
		[ -z "$pid" ] || kill -9 "$pid" 2>/dev/null || true
	done <<<"$processes"
}

# --- Setup -------------------------------------------------------------------------------------------------

# The name a worktree that is there already gets, from its directory.
name_from_directory() {
	local base prefix
	base="$(basename "$dir")"
	prefix="$(basename "$main")-"
	printf '%s' "${base#"$prefix"}" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9' '-'
}

write_env() {
	local slug database_name port redis_first new="$dir/.env.new" mask
	slug="$(name_from_directory)"
	valid_name "$slug" ||
		die "cannot name a database after $(basename "$dir"); $name_rule (make worktree name=…)"
	database_name="turlink_w${slug//-/_}"
	# A database that is there already is somebody's: adopting it here would let `remove` drop it.
	local candidate
	for candidate in "$database_name" "${database_name}_test"; do
		if claimed database "$candidate" || { exists "$candidate" && [ "$(named_in "$dir/.env.testing")" != "$candidate" ]; }; then
			die "the database $candidate is there already, and this worktree has no .env that names it"
		fi
	done
	[ -f "$dir/.env.example" ] || die "$dir has no .env.example"
	port="$(pick_port)"
	redis_first="$(pick_redis)"

	# The file, and set_env's temporary copies of it, hold the new secrets.
	mask="$(umask)"
	umask 077
	cp "$dir/.env.example" "$new"
	chmod 600 "$new"
	set_env "$new" APP_ENV local
	set_env "$new" APP_KEY "base64:$(head -c 32 /dev/urandom | base64)"
	set_env "$new" APP_URL "http://localhost:$port"
	set_env "$new" SERVER_HOST 127.0.0.1
	set_env "$new" SERVER_PORT "$port"
	set_env "$new" DATABASE_URL "$(database_url "$database_name")"
	set_env "$new" REDIS_URL "redis://127.0.0.1:$redis_port"
	set_env "$new" REDIS_DB "$redis_first"
	set_env "$new" REDIS_CACHE_DB $((redis_first + 1))
	# Live updates, as the container's entrypoint sets them up: Reverb on loopback behind the site's own port.
	set_env "$new" BROADCAST_CONNECTION reverb
	set_env "$new" REVERB_APP_ID "turlink-$slug"
	set_env "$new" REVERB_APP_KEY "turlink-$slug"
	set_env "$new" REVERB_APP_SECRET "$(random_hex 32)"
	set_env "$new" REVERB_HOST 127.0.0.1
	set_env "$new" REVERB_PORT $((port + reverb_offset))
	set_env "$new" REVERB_SCHEME http
	set_env "$new" REVERB_SERVER_HOST 127.0.0.1
	set_env "$new" REVERB_SERVER_PORT $((port + reverb_offset))
	set_env "$new" REVERB_APP_ALLOWED_ORIGINS localhost,127.0.0.1
	set_env "$new" REVERB_APP_ACCEPT_CLIENT_EVENTS_FROM none
	# One channel is the session's own and one the open route's.
	set_env "$new" REVERB_APP_MAX_CHANNELS_PER_CONNECTION 2
	# A mail catcher on this machine, such as Mailpit, which tags each message with the username.
	set_env "$new" MAIL_MAILER smtp
	set_env "$new" MAIL_HOST 127.0.0.1
	set_env "$new" MAIL_PORT 1025
	set_env "$new" MAIL_USERNAME turlink
	set_env "$new" MAIL_PASSWORD turlink
	set_env "$new" MAIL_ENCRYPTION none
	set_env "$new" FRIEND_MAIL_DEMO true
	set_env "$new" TILES_PATH "$main/storage/tiles"
	mv "$new" "$dir/.env"
	umask "$mask"
	echo "wrote .env: port $port, database $database_name, Redis $redis_first and $((redis_first + 1))"
}

# Sets `database` and `port` from the worktree's .env, new or kept, and refuses one that is not a site's own.
read_site() {
	local mode redis
	mode="$(read_env APP_ENV "$dir/.env")"
	database="$(named_in "$dir/.env")"
	port="$(read_env SERVER_PORT "$dir/.env")"
	[[ "$mode" == local || "$mode" == development ]] || die ".env is not a development one (APP_ENV)"
	[[ "$database" =~ $own_database ]] ||
		die "DATABASE_URL in .env must name a database of its own, turlink_w…, on 127.0.0.1:$db_port; change it, or move .env aside if this worktree has no database yet"
	# A site made before the stack moved must not keep using another checkout's Redis.
	redis="$(read_env REDIS_URL "$dir/.env")"
	if [[ "$redis" =~ ^redis://(127\.0\.0\.1|localhost):([0-9]+)$ ]] && [ "${BASH_REMATCH[2]}" != "$redis_port" ]; then
		die "REDIS_URL in .env points to another port; check the stack and set it to redis://127.0.0.1:$redis_port"
	fi
	[[ "$port" =~ ^[0-9]+$ ]] && [ "$port" != 8140 ] ||
		die ".env needs a SERVER_PORT of its own (8140 is the Docker stack's); set another SERVER_PORT in .env"
	! claimed database "$database" ||
		die ".env names $database, which another checkout's .env holds; change DATABASE_URL in .env"
	! claimed port "$port" ||
		die ".env names port $port, which another checkout's .env holds; set another SERVER_PORT (and APP_URL) in .env"
	note_shared
}

# Redis numbers and Reverb's port shared with another checkout lose nothing, so a kept .env is told and goes on.
note_shared() {
	local key value
	for key in REDIS_DB REDIS_CACHE_DB; do
		value="$(read_env "$key" "$dir/.env")"
		! claimed redis "$value" || echo "note: another checkout uses Redis database $value too ($key)"
	done
	[ "$(read_env BROADCAST_CONNECTION "$dir/.env")" = reverb ] || return 0
	value="$(read_env REVERB_SERVER_PORT "$dir/.env")"
	[ -n "$value" ] || value="$(read_env REVERB_PORT "$dir/.env")"
	! claimed port "$value" || echo "note: another checkout's .env names Reverb port $value too; only one can run"
}

write_env_testing() {
	[ ! -f "$dir/.env.testing" ] || return 0
	(
		umask 077
		printf '# Tests in this worktree, on a database of their own (read in place of .env).\nDATABASE_URL=%s\n' \
			"$(database_url "${database}_test")" >"$dir/.env.testing.new"
	)
	mv "$dir/.env.testing.new" "$dir/.env.testing"
}

# A copy-on-write clone of the main checkout's compiled dependencies: 4 s to clone and 62 s to build what is left,
# where a cold release build took 180 s (an Apple Silicon Mac). Where `cp -c` cannot, the build is cold.
# node_modules is not cloned: `npm ci` took 3 to 4 s there, and the clone 4 to 5 s.
clone_dependencies() {
	local partial=target/clone.partial tag='Signature: 8a477f597d28d172789f06886806bc55'
	# What a stopped run left is never used: only a finished copy is ever named target/release.
	rm -rf "$partial"
	[ ! -e target/release ] && [ -d "$main/target/release" ] || return 0
	mkdir -p "$partial"
	# Cargo cleans a directory only if it is tagged as a target directory.
	echo "$tag" >target/CACHEDIR.TAG
	echo "$tag" >"$partial/CACHEDIR.TAG"
	if cp -c -R -p "$main/target/release" "$partial/release" 2>/dev/null; then
		# Our own crates must not come along: the main checkout may be on another branch, and built after this one
		# was checked out, and cargo would then take them for fresh.
		cargo clean --locked --release --target-dir "$partial" -p turlink-web -p turlink-core -p turlink-wasm
		rm -f "$partial/release/turlink-web"
		mv "$partial/release" target/release
	fi
	rm -rf "$partial"
}

# Each step is skipped when its result is there.
build() {
	(
		exec 8>&-
		cd "$dir"
		# A shell set up for other work must not leave something that the next run takes for done: NODE_ENV=production
		# skips the build tools, and Cargo's target settings put the binary, or its parts, somewhere else.
		unset NODE_ENV CARGO_TARGET_DIR CARGO_BUILD_TARGET_DIR CARGO_BUILD_BUILD_DIR CARGO_BUILD_TARGET
		clone_dependencies
		if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
			# Each kind is named, so that no `omit`, exported or in an .npmrc, leaves one out.
			npm ci --no-audit --no-fund --include=dev --include=optional --include=peer
		fi
		if frontend_changed; then npm run build; fi
		# Cargo knows what changed, and says so in under a second when nothing did.
		cargo build --release --locked
	)
}

# Whether public/build is missing or older than what it is made of. While Vite's dev server runs, the site serves that
# (`make dev`), and a build would be for nobody.
frontend_changed() {
	local built=public/build/manifest.json
	[ -f "$built" ] && [ -f public/build/gpx-sw.js ] || return 0
	! dev_server >/dev/null || return 1
	local sources=(resources crates lang package-lock.json vite*.config.ts)
	# Vite takes the WebAssembly core as it was built last, and everything else from its source.
	[ "$command" != dev ] || sources=(crates)
	[ -n "$(find "${sources[@]}" -path resources/wasm -prune -o -type f -newer "$built" -print 2>/dev/null |
		head -n 1)" ]
}

# The address of this worktree's Vite, while it answers. A Vite that was killed can leave public/hot behind.
dev_server() {
	local address
	address="$(cat "$dir/public/hot" 2>/dev/null)" && [[ "$address" =~ :([0-9]+)/?$ ]] && listening "${BASH_REMATCH[1]}" &&
		echo "$address"
}

# A server that started before the last build still runs the old one.
outdated() {
	local started="$dir/target/site/login"
	[ "$dir/target/release/turlink-web" -nt "$started" ] || [ "$dir/public/build/manifest.json" -nt "$started" ]
}

# `copy_from_main <script> [argument…]`: what the main checkout's site has, into this worktree's. The worktree's own
# script knows its tables; the one of the checkout that make was run in can be older and leave some out without a word.
copy_from_main() {
	local script="$1"
	shift
	own_script "$script" turlink "$database" "$@"
}

# `own_script <script> [argument…]`: a script of the worktree's own that reads or writes the stack's databases.
own_script() (
	script="$dir/bin/$1"
	[ -x "$script" ] || script="$here/bin/$1"
	shift
	# As in `sql`: the password in the environment only, and no other server.
	unset PGHOSTADDR PGSERVICE PGSERVICEFILE
	export PGHOST=127.0.0.1 PGPORT="$db_port" PGUSER="$db_user" PGPASSWORD="$db_password" PGCONNECT_TIMEOUT=3
	PATH="$(dirname "$psql_bin"):$PATH"
	exec "$script" "$@"
)

# Only with=account can copy the local account and its trips. bin/copy-account.sh leaves an existing
# copy alone and never asks production. The site still works if the copy fails.
copy_account() {
	local account
	account="$(read_env PROD_SYNC_USER "$main/.env")"
	if [ -z "$account" ]; then
		echo "note: no account is copied to this site; name yours as PROD_SYNC_USER in the main checkout's .env"
		return
	fi
	if copy_from_main copy-account.sh "$account"; then
		login_user="$account"
	else
		echo "note: this site does not have your account; the reason is above, and make site with=account tries again"
	fi
}

# The marked routes cost 500 MB per database. Both setup and site-routes take the worktree lock before copying.
copy_routes() {
	[ -f "$dir/.env" ] || die "there is no site at $dir yet: make site"
	lock_worktree
	require_postgres
	held="$(claims "$dir")"
	read_site
	exists "$database" && [ -x "$dir/target/release/turlink-web" ] || die "the site at $dir was never finished: make site"
	install_routes
}

install_routes() {
	copy_from_main copy-routes.sh
	# This branch may draw the paths another way than the main checkout did (TILES_VERSION). Nothing is made when not.
	(
		cd "$dir"
		bare_environment
		target/release/turlink-web routes:tiles
	) || die "could not draw the paths; retry with make site-routes"
}

# The accounts every local site has (`dev:accounts`): what the main checkout's .env says of them goes into this site's
# own, each line as it is written there, quotes included. The running site does not read them, so it is left alone.
# A password that is not there is made by the command, for this site alone.
configure_accounts() (
	umask 077
	local file key
	file="$(mktemp "$dir/.env.site.XXXXXX")"
	trap 'rm -f "$file" "$file.tmp"' EXIT
	cat "$dir/.env" >"$file"
	for key in TEST_{USER,ADMIN}_{NAME,USERNAME,EMAIL,PASSWORD} TEST_FRIEND_PASSWORD; do
		[ -n "$(read_env "$key" "$main/.env")" ] || continue
		set_env "$file" "$key" "$(sed -n "/^$key=/{s/^$key=//;p;q;}" "$main/.env")"
	done
	cmp -s "$dir/.env" "$file" || mv "$file" "$dir/.env"
)

# After the account's copy, which leaves an account that is there alone. A branch from before the command has none,
# and its site works without.
make_accounts() {
	(
		cd "$dir" || exit
		bare_environment
		exec target/release/turlink-web dev:accounts
	) || echo "note: the accounts in .env are not all on this site; the reason is above, and make site tries again"
}

# Walks, and something for the administrator to answer, when both people in .env have an account. No mail is sent.
example_data() {
	local key
	for key in TEST_{USER,ADMIN}_{NAME,USERNAME,EMAIL}; do
		[ -n "$(read_env "$key" "$dir/.env")" ] || return 0
	done
	own_script example-data.mjs "$database" "$dir" ||
		echo "note: the example walks and requests are not all there; the reason is above, and make site tries again"
}

# Only an explicit selection on this run can bring in local settings or data.
wants() {
	[[ ",$features," == *",$1,"* ]]
}

# Weather and radar come along without being asked for where the main checkout has them on. Nothing else is turned on by
# itself, so a clone that never enabled a service asks nobody.
add_main_features() {
	[ -n "$(read_env YR_USER_AGENT "$main/.env")" ] || return 0
	if ! wants weather && [ "$(read_env YR_ENABLED "$main/.env")" = true ]; then features="${features:+$features,}weather"; fi
	if ! wants radar && [ "$(read_env RADAR_ENABLED "$main/.env")" = true ]; then features="${features:+$features,}radar"; fi
}

# Check before creating a branch or touching an existing site. Never turn on a disabled weather service by accident.
check_options() {
	local option='(weather|routes|warnings|radar|satellite|account)'
	[[ "$features" =~ ^$option(,$option)*$ ]] || die "use with=weather,routes,warnings,radar,satellite,account or a comma-separated subset"
	if wants weather; then
		[ "$(read_env YR_ENABLED "$main/.env")" = true ] || die "weather needs YR_ENABLED=true in the main checkout's .env"
	fi
	if wants weather || wants radar; then
		# Keep the exact first assignment, including spaces and quotes, through a possibly long build.
		weather_agent="$(sed -n '/^YR_USER_AGENT=/{s/^YR_USER_AGENT=//;p;q;}' "$main/.env")"
		[ -n "$(read_env YR_USER_AGENT /dev/stdin <<<"YR_USER_AGENT=$weather_agent")" ] ||
			die "weather and radar need YR_USER_AGENT in the main checkout's .env"
	fi
}

# Stage only the requested settings in a private file. A retry with the same choices leaves a running site alone.
configure_map() (
	if ! wants weather && ! wants warnings && ! wants radar && ! wants satellite; then return 0; fi
	umask 077
	local file
	file="$(mktemp "$dir/.env.site.XXXXXX")"
	trap 'rm -f "$file" "$file.tmp"' EXIT
	cat "$dir/.env" >"$file"
	if wants weather || wants radar; then
		set_env "$file" YR_USER_AGENT "$weather_agent"
	fi
	if wants weather; then set_env "$file" YR_ENABLED true; fi
	if wants warnings; then set_env "$file" WARNINGS_ENABLED true; fi
	if wants radar; then set_env "$file" RADAR_ENABLED true; fi
	if wants satellite; then set_env "$file" SATELLITE_ENABLED true; fi
	if ! cmp -s "$dir/.env" "$file"; then
		stop_processes
		mv "$file" "$dir/.env"
	fi
)

# A running server can still be using older settings. Probe only its local port, never a URL from APP_URL.
map_page() {
	[[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$1" -le 65535 ] && [ "$1" != 8140 ] || return 1
	curl -qfs --noproxy '*' --max-time 3 "http://localhost:$1/kart"
}

# The map's public Inertia switches. Missing fields and an unreachable map must not read as off.
map_switch() {
	local field="$1"
	if [ "$field" = satellite ]; then field=satelliteEnabled; fi
	case "$2" in
	*"\"$field\":true"*) echo on ;;
	*"\"$field\":false"*) echo off ;;
	*) echo unknown ;;
	esac
}

# Without coordinates both weather handlers reject the request before asking MET. A disabled handler returns 404.
verify_weather() {
	local endpoint code
	for endpoint in /api/weather /api/weather/rain; do
		code="$(curl -qs --noproxy '*' --max-time 5 -H 'Accept: application/json' -o /dev/null -w '%{http_code}' "$1$endpoint")" ||
			die "could not reach $endpoint"
		[ "$code" = 422 ] || die "$endpoint returned HTTP $code without coordinates, expected 422; check the site's build and settings"
	done
}

# Check the running site's features without requesting forecasts, positions or imagery.
verify_site() {
	local url="http://localhost:$port" page feature tiles
	[ "$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$url/")" = 200 ] ||
		die "the home page did not return HTTP 200; see $dir/target/site/server.log"
	# Only map options have a served switch to check.
	[ -n "$features" ] && [ "$features" != account ] || return 0
	page="$(map_page "$port")" || die "the site did not serve /kart"
	for feature in weather radar warnings satellite; do
		if wants "$feature" && [ "$(map_switch "$feature" "$page")" != on ]; then
			die "/kart does not have $feature enabled; check the site's build and settings"
		fi
	done
	if wants weather; then verify_weather "$url"; fi
	if wants routes; then
		tiles="$(curl -fsS --max-time 5 "$url/api/routes/map")" && [[ "$tiles" == *'"tiles":'* ]] ||
			die "no route tiles at /api/routes/map; retry with make site-routes"
	fi
	if ! wants account || [ -n "${login_user:-}" ]; then echo "verified: $features"; fi
}

start_site() {
	local role roles="server queue updates" attempt
	[ "$(read_env BROADCAST_CONNECTION "$dir/.env")" != reverb ] || roles="$roles reverb"
	mkdir -p "$dir/target/site"
	if ! runs server && listening "$port"; then
		die "something else listens on port $port; stop it, or give this .env another SERVER_PORT"
	fi
	for role in $roles; do
		runs "$role" || start_process "$role"
	done
	for ((attempt = 0; attempt < 60; attempt++)); do
		if curl -fsS --max-time 2 "http://127.0.0.1:$port/up" >/dev/null 2>&1 && runs server; then break; fi
		sleep 0.5
	done
	[ "$attempt" -lt 60 ] || die "the site did not answer on port $port; see $dir/target/site/server.log"
	sleep 1
	for role in $roles; do
		runs "$role" || die "$role stopped again; see $dir/target/site/$role.log"
	done
	[ "$roles" != "server queue updates" ] || echo "live updates are off in this .env (BROADCAST_CONNECTION)"
}

# `locked` or `locked <reason>` for a locked worktree, or nothing.
lock_of() {
	git -C "$here" worktree list --porcelain | WORKTREE="worktree $1" awk '
		/^worktree / { current = ($0 == ENVIRON["WORKTREE"]) }
		current && /^locked/'
}

# For a person who wants to log in. It prints passwords, so nothing else here calls it.
list_accounts() {
	[ -f "$dir/.env" ] || die "there is no site at $dir yet: make site"
	held="$(claims "$dir")"
	read_site
	(
		cd "$dir" || exit
		bare_environment
		exec target/release/turlink-web dev:accounts --list
	)
}

# An optional fixture shared by this clone's worktrees. read_site has checked the port and exclusive
# database claim. Refuse a changed binding even on resume, when the account might already exist.
local_admin() (
	local file slug result row
	file="$main/.git/turlink-worktree-admin"
	[ -f "$file" ] || return 0
	slug="$(name_from_directory)"
	[[ "$(read_env APP_ENV "$dir/.env")" == local &&
		"$(read_env SERVER_HOST "$dir/.env")" == 127.0.0.1 &&
		"$(read_env APP_URL "$dir/.env")" == "http://localhost:$port" &&
		"$database" == "turlink_w${slug//-/_}" &&
		"$(read_env DATABASE_URL "$dir/.env")" == "$(database_url "$database")" ]] ||
		die "local admin requires a loopback site and its own matching database"
	[[ ! -L "$file" && -O "$file" && -n "$(find "$file" -perm 600 -print)" ]] ||
		die "local admin needs a private file (mode 600)"
	# Validate before passing data to psql so no line can end COPY or introduce a command.
	row="$(cat "$file")"
	LC_ALL=C awk -F '\t' 'NR != 1 || NF != 3 || $1 !~ /^[a-z0-9_]{3,24}$/ ||
		$2 !~ /^[a-z0-9._+-]+@[a-z0-9.-]+$/ || $3 !~ /^\$2[by]\$12\$[.\/A-Za-z0-9]{53}$/ {exit 1}
		END {if (NR != 1) exit 1}' <<<"$row" || die "invalid local admin file"
	unset PGHOSTADDR PGSERVICE PGSERVICEFILE
	export PGPASSWORD="$db_password" PGCONNECT_TIMEOUT=3
	# Never promote an existing account or overwrite its password. A collision must be resolved explicitly.
	result="$("$psql_bin" -X -h 127.0.0.1 -p "$db_port" -U "$db_user" -d "$database" -v ON_ERROR_STOP=1 -qtA -f - <<SQL
BEGIN;
CREATE TEMP TABLE fixture (username text, email text, password text) ON COMMIT DROP;
COPY fixture FROM STDIN;
$row
\.
INSERT INTO users (name, username, email, password, is_admin, created_at, updated_at)
SELECT username, username, email, password, true, now(), now() FROM fixture
ON CONFLICT DO NOTHING;
SELECT 'ready' FROM users JOIN fixture USING (username, email) WHERE is_admin AND banned_at IS NULL;
COMMIT;
SQL
	)"
	[ "$result" = ready ] || die "local admin unavailable: account conflict or ban"
)

# The site, and Vite in front of it until Ctrl-C: a change in Vue, TypeScript or CSS shows at once, without a build.
# The site itself runs on afterwards, with the frontend that was built last.
dev() {
	local address
	setup_site
	if address="$(dev_server)"; then
		echo "Vite is running for this site already: $address"
		return
	fi
	echo "Vue, TypeScript and CSS now update by themselves. After a change in Rust: make site"
	exec 8>&-
	cd "$dir"
	exec npm run dev:vite
}

# Back to how a new site starts: an empty database of its own, filled again. Nothing of another checkout is touched.
reset_site() {
	local answer photos="$dir/storage/app/private/route-photos"
	[ -f "$dir/.env" ] || die "there is no site at $dir yet: make site"
	require_services
	held="$(claims "$dir")"
	read_site
	echo "This empties $database, the database of $dir: its accounts, walks, routes and everything you did there."
	printf 'Start again from a new site? [y/N] '
	read -r answer || answer=''
	[[ "$answer" == y || "$answer" == yes ]] || die "nothing was changed"
	lock_worktree
	# Read again: another checkout may have taken the database while the question waited.
	held="$(claims "$dir")"
	read_site
	stop_processes
	drop_database "$database"
	databases=''
	[ -L "$dir/storage" ] || rm -rf "$photos"
	setup_site
}

setup_site() {
	# Git holds this lock while it checks a new worktree out: it is there while another run makes the worktree, and
	# stays when that one is killed.
	[ "$(lock_of "$dir")" != "locked initializing" ] ||
		die "git is still making $dir, or was stopped while making it; wait, or if nothing is at work on it, remove it (git worktree remove --force --force $dir) and start again"
	lock_worktree
	require_services
	require_tools
	lock_claims
	held="$(claims "$dir")"
	[ -f "$dir/.env" ] || write_env
	read_site
	unlock_claims
	write_env_testing
	create_database "$database"
	local tests
	tests="$(named_in "$dir/.env.testing")"
	if [[ "$tests" =~ $own_database ]] && ! claimed database "$tests"; then
		create_database "$tests"
	else
		echo "note: .env.testing does not name a database of this worktree's own; tests may collide with another checkout"
	fi
	build
	(
		cd "$dir"
		bare_environment
		target/release/turlink-web migrate --force
	)
	if wants account; then copy_account; fi
	# The administrator in .env comes first: that one's password is in a place its owner can read.
	[ -n "$(read_env TEST_ADMIN_PASSWORD "$main/.env")" ] || local_admin
	configure_accounts
	make_accounts
	if wants routes; then install_routes; fi
	configure_map
	# The login shortcut lives in the server process only. A running site must pick it up too: a copied account always,
	# and otherwise the administrator, once.
	server_login="${login_user:-$(read_env TEST_ADMIN_USERNAME "$dir/.env")}"
	if [ -n "${login_user:-}" ] || { [ -n "$server_login" ] && [ ! -s "$dir/target/site/login" ]; } || outdated; then
		stop_processes
	fi
	start_site
	verify_site
	example_data
	[ -d "$(read_env TILES_PATH "$dir/.env")" ] || echo "note: no map tiles at TILES_PATH, so the map has no base map"
	echo "site: http://localhost:$port  (database $database, $dir)"
	echo "passwords: make accounts${name:+ name=$name}, every address: make info${name:+ name=$name}"
}

# --- Commands ----------------------------------------------------------------------------------------------

create() {
	local branch
	[ -n "$name" ] || die "name the worktree: make worktree name=gpx-preview"
	valid_name "$name" || die "'$name' is no name for a worktree; $name_rule"
	dir="$(sibling "$name")"
	branch="feat/$name"
	# Everything that can refuse does so before there is a worktree to clean up.
	require_services
	require_tools
	if is_worktree "$dir"; then
		# A sibling can have changed branches since it was made. Never migrate or restart it by accident.
		[ "$(git -C "$dir" branch --show-current)" = "$branch" ] ||
			die "$dir is not on $branch; choose another name, or use make site name=$name for that checkout"
	else
		[ ! -e "$dir" ] || die "$dir is there and is not a worktree of this repository"
		held="$(claims "$dir")"
		local database_name="turlink_w${name//-/_}" candidate
		for candidate in "$database_name" "${database_name}_test"; do
			! claimed database "$candidate" && ! exists "$candidate" ||
				die "the database $candidate is there already; choose another name, or drop it yourself"
		done
		pick_port >/dev/null
		pick_redis >/dev/null
		if git -C "$here" show-ref --verify --quiet "refs/heads/$branch"; then
			echo "the branch $branch is there already; using it as it is"
			git -C "$here" worktree add "$dir" "$branch"
		else
			git -C "$here" fetch --quiet origin main || die "could not fetch origin/main"
			git -C "$here" worktree add --no-track -b "$branch" "$dir" origin/main
		fi
		dir="$(cd "$dir" && pwd -P)"
	fi
	setup_site
}

status() {
	local processes pid role page feature switches=''
	if [ ! -f "$dir/.env" ]; then
		echo "No site here yet: make site"
		return
	fi
	echo "worktree  $dir"
	echo "address   $(read_env APP_URL "$dir/.env")"
	echo "database  $(named_in "$dir/.env") (tests: $(named_in "$dir/.env.testing"))"
	processes="$(running)"
	if [ -z "$processes" ]; then
		echo "running   nothing (make site)"
		return
	fi
	while read -r pid role; do
		echo "running   $role ($pid), log target/site/$role.log"
		if [ "$role" = server ]; then
			page="$(map_page "$(read_env SERVER_PORT "$dir/.env")")" || page=''
			for feature in weather radar warnings satellite; do
				switches="$switches $feature=$(map_switch "$feature" "$page")"
			done
			echo "map      $switches"
		fi
	done <<<"$processes"
}

# Sets `address` of a checkout's site, or nothing when it has none. The main checkout's is the Docker stack.
site_address() {
	address=''
	if [ "$1" = "$main" ]; then
		address="http://localhost:$(stack_port APP_PORT '' 8140)"
	elif [ -f "$1/.env" ]; then
		address="$(read_env APP_URL "$1/.env")"
	fi
}

# Whether something answers at a local address: only its port is tried, and nothing is asked of it.
answers() {
	[[ "$1" =~ ^http://(localhost|127\.0\.0\.1):([0-9]+)/?$ ]] && listening "${BASH_REMATCH[2]}"
}

# The local mail catcher's inbox, with the messages of these sites alone (it tags them with MAIL_USERNAME). It can be
# served under a path of its own.
mail_page() {
	local base
	for base in http://localhost:8025 http://localhost:8025/mailpit; do
		if [[ "$(curl -qfs --noproxy '*' --max-time 2 "$base/api/v1/info" 2>/dev/null)" == *Version* ]]; then
			echo "$base/search?q=tag%3Aturlink"
			return
		fi
	done
	return 1
}

# For a person who wants to find the way. Reads settings and tries local ports; starts and changes nothing.
info() {
	local address checkout list mail page feature database='' branch redis switches=''
	local reset='' bold='' dim='' link='' up='●' down='○'
	if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
		reset=$'\033[0m' bold=$'\033[1m' dim=$'\033[2m' link=$'\033[36m' up=$'\033[32m●\033[0m' down=$'\033[31m○\033[0m'
	fi
	fact() { printf '  %s%-10s%s %s\n' "$dim" "$1" "$reset" "$2"; }

	branch="$(git -C "$dir" branch --show-current)"
	printf '\n  %s%s%s\n  %s%s%s\n\n' "$bold" "${branch:-no branch}" "$reset" "$dim" "$dir" "$reset"
	site_address "$dir"
	if [ -z "$address" ]; then
		fact Site "none yet: make site"
	else
		if answers "$address"; then
			fact Site "$up $link$address$reset"
		elif [ "$dir" = "$main" ]; then
			fact Site "$down $address is not running: make up"
		else
			fact Site "$down $address is not running: make site"
		fi
		fact 'Log in' "  $link$address/logg-inn$reset"
		fact Admin "  $link$address/admin$reset"
		fact Reviews "  $link$address/admin/turforslag$reset"
		fact Passwords "  make accounts${named:+ name=$name}"
	fi
	if mail="$(mail_page)"; then
		fact Mail "$up $link$mail$reset"
	else
		fact Mail "$down no mail catcher on port 8025: docs/getting-started.md#mail"
	fi

	echo
	if [ "$dir" = "$main" ]; then
		fact Database "turlink on 127.0.0.1:$db_port, user $db_user, password $db_password"
		fact Redis "127.0.0.1:$redis_port"
		fact Logs "make logs"
	elif [ -n "$address" ]; then
		database="$(named_in "$dir/.env")"
		[ -z "$database" ] || fact Database "$database on 127.0.0.1:$db_port, user $db_user, password $db_password"
		redis="$(read_env REDIS_DB "$dir/.env")"
		fact Redis "127.0.0.1:$redis_port${redis:+, database $redis}"
		fact Logs "target/site/server.log"
		if answers "$address" && page="$(map_page "$(read_env SERVER_PORT "$dir/.env")")"; then
			for feature in weather radar warnings satellite; do
				switches="$switches${switches:+, }$feature $(map_switch "$feature" "$page")"
			done
			fact Map "$switches"
		fi
	fi

	printf '\n  %sOther sites%s\n' "$bold" "$reset"
	list="$(worktrees)"
	while IFS= read -r checkout; do
		[ "$checkout" != "$dir" ] || continue
		site_address "$checkout"
		[ -n "$address" ] || continue
		branch="$(git -C "$checkout" branch --show-current 2>/dev/null)" || continue
		if answers "$address"; then
			printf '  %s %s%-22s%s %s\n' "$up" "$link" "$address" "$reset" "${branch:-no branch}"
		else
			printf '  %s %-22s %s\n' "$down" "$address" "$dim${branch:-no branch}$reset"
		fi
	done <<<"$list"
	echo
}

# Uncommitted files and commits that are on no remote would be lost with the directory.
require_nothing_to_lose() {
	local changes unpushed list checkout
	changes="$(git -C "$dir" status --porcelain --untracked-files=all 8>&-)" || die "cannot read the status of $dir"
	[ -z "$changes" ] || die "uncommitted changes in $dir; commit or discard them first"
	unpushed="$(git -C "$dir" rev-list --count HEAD --not --remotes)" || die "cannot read the commits of $dir"
	[ "$unpushed" = 0 ] || die "$unpushed commit(s) in $dir are not pushed; push them first"
	list="$(worktrees)"
	while IFS= read -r checkout; do
		[[ "$checkout" != "$dir"/* ]] || die "another worktree is inside this one: $checkout"
	done <<<"$list"
}

# Sets `doomed`, the databases that go: what this worktree's own env files hold, is a name of this script's and
# is nobody else's, plus the numbered copies `cargo test` made of them. `spared` says what stays and why.
find_doomed() {
	local file url own candidate copies
	doomed=''
	spared=''
	for file in .env .env.testing; do
		[ -f "$dir/$file" ] || continue
		url="$(read_env DATABASE_URL "$dir/$file")"
		own="$(database_of "$url")"
		if [[ ! "$own" =~ $own_database ]]; then
			[ -z "$url" ] ||
				spared="$spared  kept       the database $file names: not a turlink_w… one on 127.0.0.1:$db_port"$'\n'
		elif claimed database "$own"; then
			spared="$spared  kept       $own: another checkout's .env holds it too"$'\n'
		else
			[ -n "${databases+set}" ] || require_postgres
			# A test thread's own (`…_test_7`), one of a numbered copy (`…_test_1_7`) and the unit tests' (`…_test_unit_2`,
			# `…_test_1_unit_2`): every form a run leaves behind.
			copies="$(grep -E "^${own}(_[0-9]+)?(_unit)?_[0-9]+\$" <<<"$databases" || true)"
			for candidate in $own $copies; do
				if exists "$candidate" && ! claimed database "$candidate" && ! grep -Fxq -- "$candidate" <<<"$doomed"; then
					doomed="$doomed$candidate"$'\n'
				fi
			done
		fi
	done
}

remove() {
	local answer processes pid role candidate port branch
	# Git would refuse a locked worktree only after its databases were gone.
	[ -z "$(lock_of "$dir")" ] || die "$dir is locked (git worktree unlock)"
	lock_worktree
	require_nothing_to_lose
	held="$(claims "$dir")"
	find_doomed
	processes="$(running)"
	branch="$(git -C "$dir" branch --show-current)"

	echo "This removes:"
	while read -r pid role; do
		[ -z "$pid" ] || echo "  process    $role ($pid)"
	done <<<"$processes"
	for candidate in $doomed; do
		echo "  database   $candidate"
	done
	echo "  directory  $dir, with its .env, builds and every other ignored file"
	printf '%s' "$spared"
	[ -z "$branch" ] || echo "The branch $branch stays."
	printf 'Remove all this? [y/N] '
	read -r answer || answer=''
	[[ "$answer" == y || "$answer" == yes ]] || die "nothing was removed"

	require_nothing_to_lose
	# Read again: another checkout may have taken a database or the port while the question waited.
	held="$(claims "$dir")"
	stop_processes
	port=''
	[ ! -f "$dir/.env" ] || port="$(read_env SERVER_PORT "$dir/.env")"
	if [[ "$port" =~ ^[0-9]+$ ]] && ! claimed port "$port" && listening "$port"; then
		die "something else still listens on port $port (npm run dev?); stop it, then run this again"
	fi
	for candidate in $doomed; do
		if claimed database "$candidate"; then
			echo "kept $candidate: another checkout's .env holds it now"
		else
			drop_database "$candidate"
		fi
	done
	cd "$main"
	if ! git -C "$main" worktree remove "$dir" 8>&-; then
		local so_far="its processes are stopped and its databases dropped"
		is_worktree "$dir" && die "git did not remove $dir ($so_far); fix what it says above and run this again"
		# Git forgets a worktree even when it could delete only part of it.
		die "git removed only part of $dir and no longer lists it ($so_far); delete what is left of it by hand"
	fi
	echo "removed $dir"
}

# Read-only, and quiet wherever there is nothing to say: `make context` runs everywhere.
hint() {
	local list
	# A machine that runs TurLink in production has no sites of this kind.
	[ ! -f "$native_config" ] || return 0
	list="$(git -C "$here" worktree list --porcelain 2>/dev/null)" || return 0
	list="${list%%$'\n'*}"
	if [ "${list#worktree }" != "$here" ] && [ ! -f "$here/.env" ]; then
		echo "No site here yet. If the task needs one: make site"
	fi
}

# The whole script is read before it runs, so that removing the checkout it is in cannot cut it short.
run() {
	local command="${1:-}" argument
	shift || true
	name=''
	named=''
	features=''
	# Never inherit these names or export the account or weather user agent to the build.
	unset databases weather_agent login_user server_login DEV_LOGIN_USER DEV_LOGIN_DOCKER
	for argument in "$@"; do
		case "$argument" in
		--name=*)
			name="${argument#--name=}"
			named=yes
			;;
		--with=*)
			[[ "$command" = create || "$command" = site ]] || die "with= is for make worktree or make site"
			features="${argument#--with=}"
			[ -n "$features" ] || die "with= is empty"
			;;
		*) die "unknown argument: $argument" ;;
		esac
	done

	if [ "$command" = hint ]; then
		hint
		return
	fi
	case "$command" in
	create | site | dev | reset | routes | stop | status | info | accounts | remove) ;;
	*) die "usage: worktree.sh create|site|dev|reset|routes|stop|status|info|accounts|remove [--name=NAME] | hint" ;;
	esac
	# On a production machine the checkout's binary is the live one: nothing here may stop, build or remove it.
	require_docker_host || exit 1
	find_main
	if [ "$command" != stop ]; then
		db_port="$(stack_port DB_PORT "${TURLINK_DB_PORT:-}" 5440)"
		redis_port="$(stack_port REDIS_PORT "${TURLINK_REDIS_PORT:-}" 6390)"
	fi
	if [ -n "$features" ]; then check_options; fi
	if [[ "$command" = create || "$command" = site || "$command" = dev || "$command" = reset ]]; then
		add_main_features
		# Reads the user agent for what was added.
		if [ -n "$features" ]; then check_options; fi
	fi
	[ -z "$named" ] || [ -n "$name" ] || die "name= is empty"
	if [ "$command" = create ]; then
		create
		return
	fi
	# The only one that also serves the main checkout.
	if [ "$command" = info ] && [ -z "$named" ] && [ "$here" = "$main" ]; then
		dir="$main"
		info
		return
	fi
	target
	case "$command" in
	site) setup_site ;;
	dev) dev ;;
	reset) reset_site ;;
	routes) copy_routes ;;
	stop)
		lock_worktree
		[ -n "$(running)" ] || echo "nothing is running in $dir"
		stop_processes
		;;
	status) status ;;
	info) info ;;
	accounts) list_accounts ;;
	remove) remove ;;
	esac
}

run "$@"; exit
