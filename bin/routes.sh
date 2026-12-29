#!/usr/bin/env bash
# A `routes:*` command of the program, run by hand (`make routes-*`, docs/route-catalogue.md "Runbook"):
#
#   bin/routes.sh routes:status
#
# It says first which machine and database the command is about to reach. The answers that are no crash (unchanged,
# held, pinned, closed, off, busy) are told in words. For routes:sync alone they are not failures either; for every
# other command, which was asked to change something and did not, the program's status is its own, as all others are.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bin/lib/workspace.sh
. bin/lib/workspace.sh

[ "$#" -gt 0 ] || {
    echo "usage: bin/routes.sh routes:<command> [arguments]" >&2
    exit 2
}

kind=$(workspace_kind)
case $kind in
PROD)
    program=(./target/release/turlink-web)
    [ -x "${program[0]}" ] || {
        echo "refusing: there is no built program at ${program[0]}; make deploy builds it." >&2
        exit 1
    }
    ;;
*)
    require_development
    program=(cargo run --release --locked --)
    ;;
esac

# The database as the program will find it, without the account and the password.
database=${DATABASE_URL:-$(read_env DATABASE_URL)}
database=${database#*://}
database=${database##*@}
database=${database%%\?*}
echo "routes: $kind checkout on $(hostname -s), APP_ENV $(read_env APP_ENV), database ${database:-as .env names it}"

status=0
"${program[@]}" "$@" || status=$?
case $status in
3) echo "routes: nothing new: what is shown stays as it is." ;;
4) echo "routes: held: a candidate waits for a person, and nothing public has changed. Runbook: \"9. A held file\"." ;;
5) echo "routes: pinned: a rollback holds what is shown, and nothing was published. routes:resume lets it go." ;;
6) echo "routes: closed: the catalogue is closed, and nothing was done. routes:reopen shows it again." ;;
7) echo "routes: off: imports are switched off, and nothing was fetched. routes:imports on takes it back." ;;
75) echo "routes: busy: another run has the lock, and nothing was done. Try again when it has ended." ;;
*) exit "$status" ;;
esac
# A run of the sync that found nothing to do has done its work. Anything else was asked to change something and did
# not, and says so to whoever ran it.
[ "$1" = routes:sync ] || exit "$status"
