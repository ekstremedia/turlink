# Shared by the Makefile, deploy and release. Run from the checkout root.
# Supervisor's working directory identifies the live checkout even if
# someone copied a production .env or is editing on the same machine.
native_config=/etc/supervisor/conf.d/turlink-web.conf

# Read the first assignment like Laravel for Rust. Never source a checkout's
# .env as code or fall back to the caller's exported production settings.
# Only what bash does itself: Mark's tools ask before every request, and
# starting five programs for a line took them longer than the request.
read_env() {
	local line value unwanted=$'"\' \t\r'
	[ -r "${2:-.env}" ] || return 0
	while IFS= read -r line || [ -n "$line" ]; do
		case "$line" in "$1="*) ;; *) continue ;; esac
		value=${line#*=}
		value=${value%%[[:space:]]#*}
		printf '%s\n' "${value//[$unwanted]/}"
		return
	done 2>/dev/null <"${2:-.env}"
	return 0
}

app_host() {
	local url
	url=$(read_env APP_URL)
	url=${url##*://}
	printf '%s\n' "${url%%[:/]*}"
}

# DEV, PROD, or SERVER-DEV for a development checkout on the machine that also runs the live site. A mismatch is
# BLOCKED: neither a development workspace nor a production target.
workspace_kind() {
	local live='' mode host
	mode=$(read_env APP_ENV)
	host=$(app_host)
	if [ -f "$native_config" ]; then
		live=$(sed -n 's/^directory=//p' "$native_config")
		if [ ! -d "$live" ]; then
			echo BLOCKED
			return
		fi
		if [ . -ef "$live" ]; then
			case "$mode:$host" in
			production:turlink.no | production:www.turlink.no) echo PROD ;;
			*) echo BLOCKED ;;
			esac
			return
		fi
	fi

	case "$mode:$host" in
	local:localhost | local:127.0.0.1 | development:localhost | development:127.0.0.1)
		if [ -n "$live" ]; then echo SERVER-DEV; else echo DEV; fi
		;;
	*) echo BLOCKED ;;
	esac
}

# The Docker stack would compete with the native server for the same port.
require_docker_host() {
	if [ -f "$native_config" ]; then
		echo "refusing: Docker is for development. This host runs TurLink natively." >&2
		return 1
	fi
}

# `make up` in a linked worktree would start a second stack on the ports of the main checkout's. A clone has a .git
# directory of its own, and may have a stack of its own.
require_own_stack() {
	if [ -f .git ]; then
		echo "refusing: a worktree's site runs outside Docker, on the main checkout's stack." >&2
		echo "Start it with make site. make info shows its address." >&2
		return 1
	fi
}

# All production shortcuts, including direct release creation, share this check.
require_production() {
	if [ "$(workspace_kind)" != PROD ]; then
		echo "refusing: production requires the live Supervisor checkout and production .env." >&2
		return 1
	fi
}

# Only a development checkout beside the live one needs the dedicated test role. Docker
# already supplies an isolated database, and each test creates its own DB.
require_development() {
	case "$(workspace_kind)" in
	DEV) ;;
	SERVER-DEV)
		local test_url
		test_url=$(read_env DATABASE_URL .env.testing)
		if [ -n "${DATABASE_URL:-}" ] || [[ ! "$test_url" =~ ^postgres(ql)?://turlink_test(:[^@/]*)?@127\.0\.0\.1(:[0-9]+)?/turlink_test$ ]]; then
			echo "refusing: unset DATABASE_URL and use the test role and database turlink_test in .env.testing (see docs/testing.md)." >&2
			return 1
		fi
		;;
	*)
		echo "refusing: verify needs a development checkout with a local .env (see docs/getting-started.md)." >&2
		return 1
		;;
	esac
}

# The full suite writes made-up accounts. Its server and databases must be disposable.
# Focused browser and sync runs may skip database tests, but a successful make verify must include them.
require_test_databases() {
	local tool
	if [ -n "${TURLINK_URL+x}" ]; then
		echo "verify: unset TURLINK_URL so the browser tests start their own server." >&2
		return 1
	fi
	# An exported empty URL shadows the file for some clients but falls back to it for others.
	if [ -n "${DATABASE_URL+x}" ] && [ -z "$DATABASE_URL" ]; then
		echo "verify: unset DATABASE_URL to use .env.testing or supply a test database URL." >&2
		return 1
	fi
	if [ -z "${DATABASE_URL:-}" ] && [ -z "$(read_env DATABASE_URL .env.testing)" ]; then
		echo "verify: set DATABASE_URL in .env.testing or run docker compose exec turlink make verify (see docs/testing.md)." >&2
		return 1
	fi
	for tool in psql pg_dump; do
		if ! command -v "$tool" >/dev/null; then
			echo "verify: $tool is missing. Install PostgreSQL client tools or run docker compose exec turlink make verify (see docs/testing.md)." >&2
			return 1
		fi
	done
}
