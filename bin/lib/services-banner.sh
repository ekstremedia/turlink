# shellcheck shell=bash
#
# bin/lib/services-banner.sh - the "where is everything" announcement for the
# Docker stack on a developer's machine: the app URL and the Postgres and Redis
# ports published on 127.0.0.1. `make up` and `make rebuild` print it through
# the Makefile, and `make deploy` (bin/deploy.sh) ends with it on the docker
# profile, from this one function so the two can never say different things.
#
# Sourced after bin/lib/workspace.sh (it needs read_env), from the checkout
# root. Bash 3.2 safe (macOS's /bin/bash): nothing newer than plain functions.
#
# The ports come from the same .env keys docker-compose.yml publishes with, and
# have the same defaults. The Postgres password is the throwaway one the Compose
# file sets for the local container. Production (host-prod) never calls this, so
# nothing about its database is ever printed.

# services_banner [NOTE] - print the header, the three lines and a blank line to
# stdout. NOTE, if given, follows the header in dim text. Colours only when
# stdout is a terminal, so a pipe, a log file and `--plain` output stay free of
# escape codes. The caller prints any blank line that should come before it.
services_banner() {
	local note=${1:-} app db redis blue='' bold='' dim='' green='' reset=''
	if [ -t 1 ]; then
		reset=$'\033[0m' bold=$'\033[1m' dim=$'\033[2m' blue=$'\033[34;4m' green=$'\033[32m'
	fi
	app=$(read_env APP_PORT)
	db=$(read_env DB_PORT)
	redis=$(read_env REDIS_PORT)

	if [ -n "$note" ]; then
		note=" ${dim}(${note})${reset}"
	fi
	printf '  %s●%s %sServices%s%s\n\n' "$green" "$reset" "$bold" "$reset" "$note"
	printf '    App       %shttp://localhost:%s%s\n' "$blue" "${app:-8140}" "$reset"
	printf '    Postgres  %s127.0.0.1:%s · db=turlink · user=turlink · password=secret%s\n' "$dim" "${db:-5440}" "$reset"
	printf '    Redis     %s127.0.0.1:%s%s\n\n' "$dim" "${redis:-6390}" "$reset"
}
