# Vendored from terje-web-tools/deploy-ui 1.4.0. Do not edit this copy: change deploy-ui and run deploy-ui/bin/vendor <checkout>.
# deploy-ui-sha256: 9fb4a7659d2379dfffb4bc693a162a38e6419bc7e84a8b8d2a075755ca7ff122
# ---
# shellcheck shell=bash
#
# deploy-ui.sh - what a project's bin/deploy.sh shows while it runs, and the
# summary it ends with. Sourced by deploy.sh; never run on its own.
#
# This is the shared core from terje-web-tools/deploy-ui. Each project carries
# a vendored copy at bin/lib/deploy-ui.sh (made by deploy-ui/bin/vendor) and
# keeps its own part - UI_NAME, tabs, summarisers, links per profile - in
# bin/lib/deploy-ui.project.sh. Do not edit a vendored copy: change deploy-ui
# in terje-web-tools and run `deploy-ui/bin/vendor <checkout>` again. The
# copy's header holds a sha256 of its body, and each project's test fails on a
# hand edit.
#
# Two modes, chosen by deploy.sh (`ui_init 1 ...` live, `ui_init 0 ...` plain):
#
#   live   stdout is a terminal. Every tool's output goes to a log file under
#          ${XDG_STATE_HOME:-~/.local/state}/<UI_NAME>-deploy/<checkout>/<run>/,
#          and the terminal shows one redrawn block instead: the phase tabs,
#          one bar for the whole run, the running step and its latest line.
#          The script's own stdout/stderr go to deploy.log in that directory
#          too, so the ONLY bytes that reach the terminal are written by this
#          file, on fd 3 (fd 4 keeps the original stderr for ui_suspend).
#   plain  the streaming output (`PLAIN=1`, stdout not a terminal, TERM=dumb),
#          with each step's output also teed into the same log files so the
#          summary can read them.
#   dry    ui_init not called: ui_begin prints the banner, capture just runs
#          the command, nothing is logged, ui_finish does nothing.
#
# Why live mode routes everything away from the terminal: a terminal pinged
# "done" partway through a deploy (Ghostty inside Herdr) while the deploy kept
# going. Whatever the trigger was, a tool's BEL or OSC sequence or a quiet
# pause that read as a finished command, none of it can reach the terminal
# now, the spinner redraws every 100 ms so the pane is never quiet, and
# ui_close() writes exactly ONE BEL as the very last byte of the run, on
# success, failure and Ctrl-C. Every OSC this file sends is terminated with ST
# (ESC \), never BEL, for the same reason. The OSC 777 desktop notification is
# off unless UI_NOTIFY=1. deploy-ui/tests/run.sh checks all of this under a
# real pty.
#
# Rules for everything in this file:
#
#   - Safe under the caller's `set -euo pipefail`: no `[ ] && cmd` as a
#     function's last statement, `${x:-}` for every lookup that may be unset.
#   - bash 3.2, which is macOS's /bin/bash: no associative arrays, no
#     `declare -g`/`-n`, no `mapfile`, no `${x,,}`/`${x^^}`, no `&>>`/`|&`, no
#     `"${a[@]}"` of an array that can be empty (3.2 calls that unbound under
#     `set -u`: write ${a[@]+"${a[@]}"}), no nested `${v:-/..}` inside a
#     substitution pattern, no `\~` in a replacement (3.2 keeps the backslash).
#   - BSD userland: no GNU `sed \|`, no `date +%N`/`%3N`, no `sed -i`, no
#     `readlink -f`, no `grep -P`.

UI_VERSION="1.4.0"

# What a project sets (all optional except UI_NAME, which ui_init needs):
UI_NAME=${UI_NAME:-}                # state directory and window title: nesthus, turlink, ...
UI_LABEL=${UI_LABEL:-Deployed}      # the verb of the summary title: "Deployed", "Workers restarted"
UI_FAIL_LABEL=${UI_FAIL_LABEL:-Deploy}  # "Deploy failed at ..."
UI_COUNTER=${UI_COUNTER:-0}         # 1: [n/N] on the step line
UI_NOTIFY=${UI_NOTIFY:-0}           # 1: also send the OSC 777 desktop notification
UI_ASCII=${UI_ASCII:-0}             # 1: ASCII glyphs even in a UTF-8 terminal
UI_TRAILER=${UI_TRAILER:-}          # name of a function whose output follows the links
UI_HEAD_AFTER=${UI_HEAD_AFTER:-}    # commit after the pull, set by deploy.sh
UI_COMMITS=${UI_COMMITS:-0}         # number of new commits, set by deploy.sh
UI_SHOW_COMMITS=${UI_SHOW_COMMITS:-1}   # 0: a deploy that never pulls hides the "<sha>, no new commits" line

UI_LIVE=0       # the redrawn block owns the terminal right now
UI_VIEW=0       # live mode was chosen at ui_init (UI_LIVE is 0 while suspended)
UI_PAUSED=0     # ui_suspend is in effect
UI_ACTIVE=0     # ui_init ran: logs, timings and the summary are in use
UI_FINISHED=0   # ui_finish ran, so the EXIT trap has nothing left to report
UI_FINAL=0      # the bar may show 100%
UI_PROBLEMS=0   # steps marked with ui_step_failed
UI_ABORTED=0    # Ctrl-C / SIGTERM
UI_BELLED=0
UI_RUN_DIR=''
UI_STATE_DIR=''
UI_STEP=''
UI_STEP_LOG=''
UI_CHILD=''
UI_NOW=0
UI_T0=0
UI_STARTED='' # when the run began, local date and time
UI_STEP_T0=0
UI_DRAWN=0
UI_TICK=0
UI_PCT=0
UI_SHOWN_PCT=0
UI_OSC_PCT=-1
UI_TOTAL_MS=0
UI_DONE_MS=0
UI_TAIL=''
UI_LABEL_NOW=''
UI_TS=''
UI_COLS=80
UI_HOST=''
UI_PROFILE=''
UI_HEAD_BEFORE=''
UI_IDS=()
if [ -z "${UI_TABS[*]:-}" ]; then
	UI_TABS=(Code Backend Frontend Caches "Go live")
fi
UI_SPINNER=('|' '/' '-' '\')
WARNINGS=()
UI_V=''
UI_LINK_LABELS=()
UI_LINK_URLS=()
UI_LINK_NOTES=()
UI_LINKS_RESOLVED=0
UI_XKEYS=()
UI_XVALS=()
UI_EXIT_FNS=()

# ---------------------------------------------------------------------------
# Colours and symbols. The core owns them, so a project defines no C_*
# variables. Colour needs a terminal on stdout, no NO_COLOR and a TERM that is
# not dumb; the Unicode glyphs need a UTF-8 locale and no NO_COLOR (that is
# the "plain, boring output" request, so ASCII goes with it) and no UI_ASCII=1.
# ---------------------------------------------------------------------------
ui_theme() {
	local loc=${LC_ALL:-${LC_CTYPE:-${LANG:-}}} utf8=0
	case "$loc" in
	*[Uu][Tt][Ff]-8* | *[Uu][Tt][Ff]8*) utf8=1 ;;
	esac
	if [ "${UI_ASCII:-0}" = 1 ] || [ -n "${NO_COLOR:-}" ]; then
		utf8=0
	fi
	if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then
		U_RESET=$'\033[0m'
		U_BOLD=$'\033[1m'
		U_DIM=$'\033[2m'
		U_RED=$'\033[31m'
		U_GREEN=$'\033[32m'
		U_YELLOW=$'\033[33m'
		U_VIOLET=$'\033[35m'
		U_LINK=$'\033[34;4m'
	else
		U_RESET='' U_BOLD='' U_DIM='' U_RED='' U_GREEN='' U_YELLOW='' U_VIOLET='' U_LINK=''
	fi
	if [ "$utf8" = 1 ]; then
		UI_S_OK='✓' UI_S_WARN='⚠' UI_S_FAIL='✗' UI_S_SKIP='↷' UI_S_ACTIVE='◉' UI_S_PENDING='○'
		UI_S_BULLET='●' UI_S_STEP='▸' UI_S_ARROW='→' UI_S_SEP='·' UI_S_ELL='…' UI_S_MORE='…'
		UI_S_BAR_ON='━' UI_S_BAR_OFF='━' UI_S_RULE='──'
		UI_SPINNER=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
	else
		UI_S_OK='v' UI_S_WARN='!' UI_S_FAIL='x' UI_S_SKIP='-' UI_S_ACTIVE='@' UI_S_PENDING='.'
		UI_S_BULLET='*' UI_S_STEP='>' UI_S_ARROW='->' UI_S_SEP='|' UI_S_ELL='~' UI_S_MORE='...'
		UI_S_BAR_ON='=' UI_S_BAR_OFF='-' UI_S_RULE='--'
		UI_SPINNER=('|' '/' '-' '\')
	fi
}
ui_theme

# ui_want_live - the usual choice between the live view and plain output: a
# person is watching (stdout is a terminal, TERM is not dumb) and PLAIN is not
# 1. deploy.sh may use its own rule; this is the one every project shares.
ui_want_live() {
	[ "${PLAIN:-0}" != 1 ] && [ -t 1 ] && [ "${TERM:-dumb}" != dumb ]
}

# Per-step fields (TAB LABEL STATE EST MS DETAIL LOG WARNED, and SAVED in
# ui_save_timings) live in plain variables named UI_<FIELD>__<id>, because
# bash 3.2 has no associative arrays. ui_set writes one; ui_get reads one
# into UI_V (not REPLY, which the formatting helpers below own). Step ids are
# checked in ui_plan, so a name built from one is always a valid variable.
ui_set() {
	printf -v "UI_${1}__$2" '%s' "$3"
}

ui_get() {
	local n="UI_${1}__$2"
	UI_V=${!n:-}
}

ui_valid_id() {
	[[ "$1" =~ ^[a-z][a-z0-9_]*$ ]]
}

# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

# ui_clock - UI_NOW in milliseconds, only ever used as a difference. bash 5
# has EPOCHREALTIME, which needs no fork; its decimal separator follows the
# locale (`,` under nb_NO), hence stripping both. Without it: GNU date's
# nanoseconds, or perl's clock (macOS has bash 3.2 and a BSD `date` that
# cannot do sub-second), or whole seconds. Which one is decided once, here,
# not every frame.
UI_CLOCK=seconds
if [ -n "${EPOCHREALTIME:-}" ]; then
	UI_CLOCK=epoch
elif [[ "$(date +%s%N 2>/dev/null)" =~ ^[0-9]{19}$ ]]; then
	UI_CLOCK=date
elif perl -MTime::HiRes=time -e 1 >/dev/null 2>&1; then
	UI_CLOCK=perl
fi

ui_clock() {
	local t
	case "$UI_CLOCK" in
	epoch)
		t=${EPOCHREALTIME//[.,]/}
		UI_NOW=$((10#$t / 1000))
		;;
	date)
		t=$(date +%s%N)
		UI_NOW=$((10#$t / 1000000))
		;;
	perl) UI_NOW=$(perl -MTime::HiRes=time -e 'printf "%d", time * 1000') ;;
	*) UI_NOW=$((SECONDS * 1000)) ;;
	esac
}

# The formatting helpers below set REPLY rather than print, so the draw loop
# (ten frames a second) does not fork a subshell for every piece of a line.

# ui_clock_text MS - 0:41 style.
ui_clock_text() {
	local s=$(($1 / 1000))
	printf -v REPLY '%d:%02d' $((s / 60)) $((s % 60))
}

# ui_secs_text MS - 4.0s under a minute, 1:12 above.
ui_secs_text() {
	if [ "$1" -lt 60000 ]; then
		printf -v REPLY '%d.%ds' $(($1 / 1000)) $((($1 % 1000) / 100))
	else
		ui_clock_text "$1"
	fi
}

# ui_repeat N CHAR - CHAR N times. printf -v plus a substitution rather than
# a substring of a long bar, which would cut multibyte characters in half
# under a C locale.
ui_repeat() {
	REPLY=''
	if [ "$1" -gt 0 ]; then
		printf -v REPLY '%*s' "$1" ''
		REPLY=${REPLY// /$2}
	fi
}

# ui_fit TEXT WIDTH - cut plain TEXT to WIDTH characters, with an ellipsis.
ui_fit() {
	REPLY=$1
	if [ "$2" -lt 2 ]; then
		REPLY=''
	elif [ "${#REPLY}" -gt "$2" ]; then
		REPLY="${REPLY:0:$(($2 - 1))}${UI_S_ELL}"
	fi
}

# ui_plural N WORD - "1 commit", "3 commits", into REPLY.
ui_plural() {
	if [ "$1" = 1 ]; then
		REPLY="$1 $2"
	else
		REPLY="$1 ${2}s"
	fi
}

# ui_sanitize - stdin to plain text: OSC and CSI sequences removed, CR and
# TAB turned into newline and space, every other control byte (BEL and ESC
# included) deleted. Anything this file prints from a tool's log goes
# through it, so a tool's bell can never reach the terminal second-hand.
# Portable sed (BSD sed has no `\|`), and bytewise (LC_ALL=C), because BSD
# sed refuses a line holding half a UTF-8 character, which `tail -c` makes.
ui_sanitize() {
	LC_ALL=C sed -e $'s/\033][^\a\033]*\a//g' -e $'s/\033][^\a\033]*\033\\\\//g' \
		-e $'s#\033\\[[0-9;?]*[ -/]*[@-~]##g' |
		LC_ALL=C tr '\r\t' '\n ' | LC_ALL=C tr -d '\000-\010\013-\037\177'
}

# ui_osc BODY - an OSC sequence on the terminal, ST-terminated. Live mode
# only: in plain mode the tools' own output shares the screen.
ui_osc() {
	if [ "$UI_VIEW" = 1 ]; then
		printf '\033]%s\033\\' "$1" >&3
	fi
}

ui_cols() {
	local size
	if size=$(stty size <&3 2>/dev/null) && [ -n "$size" ]; then
		UI_COLS=${size#* }
	fi
	if ! [[ "$UI_COLS" =~ ^[0-9]+$ ]] || [ "$UI_COLS" -lt 20 ]; then
		UI_COLS=80
	fi
}

# ui_kill_tree PID - TERM a process and its descendants. Needed because a
# background job in a non-interactive shell ignores SIGINT, so Ctrl-C alone
# would leave composer or vite running after the script has gone.
ui_kill_tree() {
	local child
	for child in $(pgrep -P "$1" 2>/dev/null || true); do
		ui_kill_tree "$child"
	done
	kill -TERM "$1" 2>/dev/null || true
}

# ui_on_exit_add FN - run FN (no arguments) when the script exits, however it
# exits: the replacement for hard-coded cleanup such as killing a sudo
# keep-alive. Runs from the exit trap ui_init installs, before the failure
# report, with `set +e`; a failing FN is ignored.
ui_on_exit_add() {
	UI_EXIT_FNS+=("$1")
}

# ---------------------------------------------------------------------------
# Steps
# ---------------------------------------------------------------------------

# ui_plan ID TAB LABEL DEFAULT_SECONDS - declare a step this run will take,
# in order. The bar's total is the sum of the planned steps' estimates.
ui_plan() {
	if ! ui_valid_id "$1"; then
		printf 'deploy-ui: step id "%s" must be lower-case letters, digits and _\n' "$1" >&2
		return 1
	fi
	UI_IDS+=("$1")
	ui_set TAB "$1" "$2"
	ui_set LABEL "$1" "$3"
	ui_set STATE "$1" pending
	ui_set EST "$1" $(($4 * 1000))
}

# ui_step_pos ID - REPLY: "n/N", the step's place in the plan.
ui_step_pos() {
	local id i=0
	REPLY="?/${#UI_IDS[@]}"
	for id in ${UI_IDS[@]+"${UI_IDS[@]}"}; do
		i=$((i + 1))
		if [ "$id" = "$1" ]; then
			REPLY="$i/${#UI_IDS[@]}"
			return 0
		fi
	done
}

# ui_banner TEXT - the plain-mode step banner.
ui_banner() {
	local text=$1
	if [ "${UI_COUNTER:-0}" = 1 ] && [ -n "$UI_STEP" ]; then
		ui_step_pos "$UI_STEP"
		text="[$REPLY] $text"
	fi
	printf '\n%s%s%s %s%s%s\n' "$U_VIOLET" "$UI_S_STEP" "$U_RESET" "$U_BOLD" "$text" "$U_RESET"
}

# ui_begin ID BANNER - close the running step and start ID.
ui_begin() {
	local id=$1
	ui_end_step
	ui_get STATE "$id"
	if [ -z "$UI_V" ]; then
		ui_plan "$id" "${UI_TABS[0]}" "$2" 1
	fi
	UI_STEP=$id
	ui_set STATE "$id" active
	UI_LABEL_NOW=$2
	UI_TAIL=''
	ui_clock
	UI_STEP_T0=$UI_NOW
	if [ "$UI_ACTIVE" = 1 ]; then
		UI_STEP_LOG="$UI_RUN_DIR/$id.log"
		ui_set LOG "$id" "$UI_STEP_LOG"
		: >"$UI_STEP_LOG"
	fi
	if [ "$UI_LIVE" = 1 ]; then
		ui_draw
	elif [ "$UI_VIEW" != 1 ]; then
		ui_banner "$2"
	fi
}

# ui_skip ID WHY - ID is not run this time. It stays in the summary with WHY
# and a `-` for its time, and takes no time from the bar. Call it where ui_begin
# would have been, or right after `ui_begin ID` when the step finds out it has
# nothing to do: then ID is the running step and it ends here, as skipped. For
# any other step it does not begin or end anything.
ui_skip() {
	local id=$1
	ui_get STATE "$id"
	if [ -z "$UI_V" ]; then
		ui_plan "$id" "${UI_TABS[0]}" "$id" 1
	fi
	if [ "$UI_STEP" = "$id" ]; then
		UI_STEP=''
		UI_STEP_LOG=''
	fi
	ui_set STATE "$id" skip
	ui_set DETAIL "$id" "$2"
	ui_set MS "$id" 0
	if [ "$UI_VIEW" != 1 ]; then
		ui_get LABEL "$id"
		printf '\n%s%s%s %s%s (skipped: %s)%s\n' "$U_DIM" "$UI_S_SKIP" "$U_RESET" "$U_DIM" "$UI_V" "$2" "$U_RESET"
	fi
	ui_rl_step "$id"
}

# ui_step_failed ID WHY - ID did not work, but the run goes on (a worker restart
# or a health check that fails after the code is already live). Its summary row
# is a red `x` with WHY as the detail, its tab shows `x`, and ui_finish then
# prints the whole summary with the problem in the title, still prints the links
# and the trailer, rings the one bell, and exits 1. If ID is the running step it
# ends here; otherwise nothing begins or ends. A failure that should stop the
# run is just a failing `capture` (or `exit`), as before.
ui_step_failed() {
	local id=$1
	ui_get STATE "$id"
	if [ -z "$UI_V" ]; then
		ui_plan "$id" "${UI_TABS[0]}" "$id" 1
	fi
	if [ "$UI_STEP" = "$id" ]; then
		ui_clock
		ui_set MS "$id" $((UI_NOW - UI_STEP_T0))
		UI_STEP=''
		UI_STEP_LOG=''
	fi
	ui_get STATE "$id"
	if [ "$UI_V" != bad ]; then
		UI_PROBLEMS=$((UI_PROBLEMS + 1))
	fi
	ui_set STATE "$id" bad
	ui_set DETAIL "$id" "$2"
	ui_get LABEL "$id"
	UI_PROBLEM_LIST+=("$UI_V: $2")
	printf '  %sproblem:%s %s\n' "$U_BOLD" "$U_RESET" "$2" >&2
	ui_rl_step "$id"
}

# ui_end_step - end the running step (done, or warn if it warned) and fill in its
# summary line from its summariser. ui_begin and ui_finish call it; call it
# yourself to close a step before work that belongs to no step.
ui_end_step() {
	local id=$UI_STEP detail log
	if [ -z "$id" ]; then
		return 0
	fi
	ui_clock
	ui_set MS "$id" $((UI_NOW - UI_STEP_T0))
	ui_get WARNED "$id"
	if [ -n "$UI_V" ]; then
		ui_set STATE "$id" warn
	else
		ui_set STATE "$id" done
	fi
	ui_get DETAIL "$id"
	detail=$UI_V
	ui_get LOG "$id"
	log=${UI_V:-/nonexistent}
	if [ -z "$detail" ] && [ -s "$log" ] && declare -F "summarise_$id" >/dev/null; then
		ui_set DETAIL "$id" "$("summarise_$id" <"$log" 2>/dev/null || true)"
	fi
	UI_STEP=''
	UI_STEP_LOG=''
	ui_rl_step "$id"
}

# ui_detail ID TEXT - what the summary says about ID, when deploy.sh knows
# better than the log does.
ui_detail() {
	ui_set DETAIL "$1" "$2"
}

# warn TEXT - a warning that must not scroll away: printed (to the log in
# live mode), counted against the running step's tab, and repeated in the
# summary.
warn() {
	WARNINGS+=("$1")
	if [ -n "$UI_STEP" ]; then
		ui_set WARNED "$UI_STEP" 1
	fi
	printf '  %swarning:%s %s\n' "$U_BOLD" "$U_RESET" "$1" >&2
}

# ui_summary_line KEY VALUE - an extra line under the summary's head ("Build
# 4f2a91", "Nuxt id ..."), in the order added.
ui_summary_line() {
	UI_XKEYS+=("$1")
	UI_XVALS+=("$2")
}

# capture CMD... - run one external command as part of the current step.
# Live: in the background, output to the step's log, redrawing until it
# exits; returns its exit status. Plain: in the foreground, output teed into
# the step's log (pipefail makes `|| rc=$?` the command's status, not tee's).
capture() {
	local rc=0 log
	if [ "$UI_LIVE" = 1 ]; then
		log=${UI_STEP_LOG:-$UI_RUN_DIR/deploy.log}
		printf '$ %s\n' "$*" >>"$log"
		"$@" </dev/null >>"$log" 2>&1 3>&- 4>&- &
		UI_CHILD=$!
		while kill -0 "$UI_CHILD" 2>/dev/null; do
			ui_draw
			sleep 0.1
		done
		wait "$UI_CHILD" || rc=$?
		UI_CHILD=''
		ui_draw
		return "$rc"
	fi
	if [ "$UI_ACTIVE" = 1 ] && [ -n "$UI_STEP_LOG" ]; then
		"$@" 2>&1 | tee -a "$UI_STEP_LOG" || rc=$?
		return "$rc"
	fi
	"$@"
}

# ui_wait CMD... - run a command whose STDOUT the caller wants (a health
# probe, `x=$(ui_wait curl ...)`) while the live view keeps moving. The
# command's stdout goes to a temp file and is printed on ui_wait's stdout
# afterwards; its stderr goes to the log like everything else. CMD may be a
# shell function; it runs in a subshell, so it cannot set the caller's
# variables, and inside it ui_wait/ui_pause/capture do not draw. Returns CMD's
# exit status. Plain and dry runs just run CMD.
ui_wait() {
	if [ "$UI_LIVE" != 1 ]; then
		"$@"
		return
	fi
	local out rc=0
	out=$(mktemp)
	(UI_LIVE=0; UI_VIEW=0; "$@") </dev/null >"$out" 3>&- 4>&- &
	UI_CHILD=$!
	while kill -0 "$UI_CHILD" 2>/dev/null; do
		ui_draw
		sleep 0.1
	done
	wait "$UI_CHILD" || rc=$?
	UI_CHILD=''
	ui_draw
	cat "$out"
	rm -f "$out"
	return "$rc"
}

# ui_pause SECONDS - `sleep` for a wait loop that keeps the view moving.
# Whole seconds draw ten frames each; anything else just sleeps.
ui_pause() {
	local i
	if [ "$UI_LIVE" != 1 ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
		sleep "$1"
		return 0
	fi
	for ((i = 0; i < $1 * 10; i++)); do
		ui_draw
		sleep 0.1
	done
}

# ui_suspend - hand the terminal back for an interactive prompt (a question,
# a password): the block is cleared, the cursor and line wrap return, and
# stdout/stderr point at the terminal again (saved in fd 4 at ui_init). No-op
# outside live mode. ui_resume takes the screen again.
ui_suspend() {
	if [ "$UI_LIVE" != 1 ]; then
		return 0
	fi
	ui_clear_block
	printf '\033[?7h\033[?25h' >&3
	exec 1>&3 2>&4
	UI_LIVE=0
	UI_PAUSED=1
}

ui_resume() {
	if [ "$UI_PAUSED" != 1 ]; then
		return 0
	fi
	UI_PAUSED=0
	exec >>"$UI_RUN_DIR/deploy.log" 2>&1
	UI_LIVE=1
	printf '\n\033[?25l\033[?7l' >&3
	ui_draw
}

# ---------------------------------------------------------------------------
# Links: where everything is, printed as the last block of a successful run
# ---------------------------------------------------------------------------

# ui_link LABEL URL [NOTE] - add a line to the Links block. An empty URL is
# ignored, so `ui_link App "$(read_env APP_URL)"` needs no guard. Call it from
# deploy.sh, or from a function named ui_links, which ui_finish calls first
# (UI_PROFILE is set) so one project file can choose the links per profile.
ui_link() {
	if [ -z "${2:-}" ]; then
		return 0
	fi
	UI_LINK_LABELS+=("$1")
	UI_LINK_URLS+=("$2")
	UI_LINK_NOTES+=("${3:-}")
}

# Runs the project's ui_links once (its stdout is discarded: it only calls
# ui_link). A failing ui_links never fails a deploy that has succeeded.
ui_resolve_links() {
	if [ "$UI_LINKS_RESOLVED" = 1 ]; then
		return 0
	fi
	UI_LINKS_RESOLVED=1
	if declare -F ui_links >/dev/null; then
		ui_links >/dev/null || true
	fi
}

# ui_links_preview [--bare] [PROFILE] - the collected links as plain text on
# stdout, for --dry-run (which never calls ui_init, hence the optional PROFILE)
# and for `make urls`-style commands. --bare leaves out the "Links:" heading.
ui_links_preview() {
	local i n w=0 bare=0
	while [ $# -gt 0 ]; do
		case "$1" in
		--bare) bare=1 ;;
		*) UI_PROFILE=$1 ;;
		esac
		shift
	done
	ui_resolve_links
	n=${#UI_LINK_URLS[@]}
	if [ "$n" = 0 ]; then
		return 0
	fi
	for ((i = 0; i < n; i++)); do
		if [ "${#UI_LINK_LABELS[$i]}" -gt "$w" ]; then
			w=${#UI_LINK_LABELS[$i]}
		fi
	done
	if [ "$bare" = 0 ]; then
		printf 'Links:\n'
	fi
	for ((i = 0; i < n; i++)); do
		printf '  %-*s  %s' "$w" "${UI_LINK_LABELS[$i]}" "${UI_LINK_URLS[$i]}"
		if [ -n "${UI_LINK_NOTES[$i]}" ]; then
			printf '  %s'"${UI_LINK_NOTES[$i]}"
		fi
		printf '\n'
	done
}

# The block itself, on fd 3: same visual language as the summary.
ui_print_links() {
	local i n w=9 style
	n=${#UI_LINK_URLS[@]}
	if [ "$n" = 0 ]; then
		return 0
	fi
	for ((i = 0; i < n; i++)); do
		if [ "${#UI_LINK_LABELS[$i]}" -gt "$w" ]; then
			w=${#UI_LINK_LABELS[$i]}
		fi
	done
	printf '  %s%s%s %sLinks%s\n\n' "$U_GREEN" "$UI_S_BULLET" "$U_RESET" "$U_BOLD" "$U_RESET" >&3
	for ((i = 0; i < n; i++)); do
		case "${UI_LINK_URLS[$i]}" in
		http://* | https://*) style=$U_LINK ;;
		*) style='' ;;
		esac
		printf '    %s%-*s%s  %s%s%s' "$U_DIM" "$w" "${UI_LINK_LABELS[$i]}" "$U_RESET" \
			"$style" "${UI_LINK_URLS[$i]}" "$U_RESET" >&3
		if [ -n "${UI_LINK_NOTES[$i]}" ]; then
			printf '  %s%s%s' "$U_DIM" "${UI_LINK_NOTES[$i]}" "$U_RESET" >&3
		fi
		printf '\n' >&3
	done
	printf '\n' >&3
}

# ---------------------------------------------------------------------------
# Start
# ---------------------------------------------------------------------------

# ---------------------------------------------------------------------------
# The root log: UI_ROOT_LOG (default deploy.log, in the directory ui_init runs
# from, so the checkout root) holds the LAST run as plain text, so that when a
# deploy fails the log is right there. ui_init truncates it and writes a header;
# every step that ends appends its section (so a killed run still leaves
# everything up to its last finished step); every exit path appends the running
# step, the script's own output, warnings, problems, the links and a RESULT line.
# Older runs stay in the state directory. It must never break a deploy: every
# write is guarded, and the first one that fails turns the file off (UI_RL='').
# Nothing is written in a dry run (ui_init is not called).
# ---------------------------------------------------------------------------
UI_ROOT_LOG=${UI_ROOT_LOG-deploy.log}   # empty: no root log
UI_RL=''             # absolute path while the file is being written, else ''
UI_RL_SHOW=''        # the path as the footer names it
UI_RL_DONE=0         # the final section is written
UI_PROBLEM_LIST=()

# ui_sanitize_log - stdin to plain text for a file: a CR progress line keeps only
# its last state, OSC and CSI sequences and every control byte but tab and
# newline are deleted. Portable sed (BSD has no `\r` or `\|`), bytewise.
ui_sanitize_log() {
	LC_ALL=C sed -e $'s/\r$//' -e $'s/.*\r//' -e $'s/\033][^\a\033]*\a//g' -e $'s/\033][^\a\033]*\033\\\\//g' \
		-e $'s#\033\\[[0-9;?]*[ -/]*[@-~]##g' | LC_ALL=C tr -d '\000-\010\013-\037\177'
}

# ui_rl_stamp - REPLY: now, with date and zone.
ui_rl_stamp() {
	REPLY=$(date '+%Y-%m-%d %H:%M:%S %z' 2>/dev/null || true)
}

# ui_rl_init LIVE - create (truncate) the file and write the header.
ui_rl_init() {
	local path=$UI_ROOT_LOG mode=plain
	UI_RL=''
	if [ -z "$path" ]; then
		return 0
	fi
	UI_RL_SHOW=$path
	case "$path" in
	/* | ./* | ../*) ;;
	*) UI_RL_SHOW="./$path" ;;
	esac
	case "$path" in
	/*) ;;
	*) path="$(pwd)/$path" ;;
	esac
	if ! { (umask 077 && : >"$path"); } 2>/dev/null; then
		return 0
	fi
	chmod 600 "$path" 2>/dev/null || true
	UI_RL=$path
	if [ "$1" = 1 ]; then
		mode=live
	fi
	ui_rl_stamp
	{
		printf 'deploy-ui %s log of the last run (older runs: %s)\n' "$UI_VERSION" "$UI_STATE_DIR"
		printf 'name:        %s\n' "$UI_NAME"
		printf 'host:        %s\n' "$UI_HOST"
		printf 'profile:     %s\n' "$UI_PROFILE"
		printf 'started:     %s\n' "$REPLY"
		printf 'head before: %s\n' "${UI_HEAD_BEFORE:-?}"
		printf 'checkout:    %s\n' "$(pwd)"
		printf 'run dir:     %s\n' "$UI_RUN_DIR"
		printf 'mode:        %s\n\n' "$mode"
	} >>"$UI_RL" 2>/dev/null || UI_RL=''
	return 0
}

# ui_rl_step ID [STATE] - append a finished step's section: a heading with its
# position, label, id, tab, state and seconds, then the reason or summary and the
# step's log.
ui_rl_step() {
	local id=$1 st label tab ms detail log pos
	if [ -z "$UI_RL" ]; then
		return 0
	fi
	ui_get STATE "$id"
	st=${2:-$UI_V}
	ui_get LABEL "$id"
	label=$UI_V
	ui_get TAB "$id"
	tab=$UI_V
	ui_get MS "$id"
	ms=${UI_V:-0}
	ui_get DETAIL "$id"
	detail=$UI_V
	ui_get LOG "$id"
	log=$UI_V
	ui_step_pos "$id"
	pos=$REPLY
	{
		printf -- '--- [%s] %s (%s) | %s | %s | %d.%ds\n' "$pos" "$label" "$id" "$tab" "$st" $((ms / 1000)) $(((ms % 1000) / 100))
		if [ -n "$detail" ]; then
			case "$st" in
			skip) printf 'skipped: %s\n' "$detail" ;;
			bad) printf 'problem: %s\n' "$detail" ;;
			*) printf 'summary: %s\n' "$detail" ;;
			esac
		fi
		if [ "$st" != skip ] && [ -n "$log" ] && [ -s "$log" ]; then
			ui_sanitize_log <"$log"
		fi
		printf '\n'
	} >>"$UI_RL" 2>/dev/null || UI_RL=''
	return 0
}

# ui_rl_final RESULT RC TOTAL_MS LINKS - the end of the file: the script's own
# output, warnings and problems, the links (LINKS=1) and the RESULT line.
ui_rl_final() {
	local i ended
	if [ -z "$UI_RL" ] || [ "$UI_RL_DONE" = 1 ]; then
		return 0
	fi
	UI_RL_DONE=1
	ui_rl_stamp
	ended=$REPLY
	{
		if [ -s "$UI_RUN_DIR/deploy.log" ]; then
			printf -- '--- script output (deploy.log of this run)\n'
			ui_sanitize_log <"$UI_RUN_DIR/deploy.log"
			printf '\n'
		fi
		if [ "${#WARNINGS[@]}" -gt 0 ]; then
			printf -- '--- warnings\n'
			for ((i = 0; i < ${#WARNINGS[@]}; i++)); do
				printf '%s\n' "${WARNINGS[$i]}"
			done
			printf '\n'
		fi
		if [ "${#UI_PROBLEM_LIST[@]}" -gt 0 ]; then
			printf -- '--- problems\n'
			for ((i = 0; i < ${#UI_PROBLEM_LIST[@]}; i++)); do
				printf '%s\n' "${UI_PROBLEM_LIST[$i]}"
			done
			printf '\n'
		fi
		if [ "$4" = 1 ] && [ "${#UI_LINK_URLS[@]}" -gt 0 ]; then
			ui_links_preview
			printf '\n'
		fi
		if [ -n "$UI_ERR_TEXT" ]; then
			ui_error_cap
			if [ "$REPLY" -gt 0 ]; then
				printf 'errors: (lines of %s that look like errors)\n' "${UI_ERR_FILE##*/}"
				printf '%s\n' "$UI_ERR_TEXT" | head -n "$REPLY" | sed 's/^/  /'
				if [ "$UI_ERR_N" -gt "$REPLY" ]; then
					printf '  ... and %d more in the log\n' $((UI_ERR_N - REPLY))
				fi
				printf '\n'
			fi
		fi
		printf 'RESULT: %s | exit %s | took %ss | ended %s\n' "$1" "$2" $(($3 / 1000)) "$ended"
	} >>"$UI_RL" 2>/dev/null || UI_RL=''
	return 0
}

# ui_init LIVE HOST PROFILE HEAD - after the profile is resolved and the
# sudo prompt is out of the way, before the first step. LIVE is 1 or 0.
ui_init() {
	if [ -z "${UI_NAME:-}" ]; then
		printf 'deploy-ui: set UI_NAME (e.g. UI_NAME=nesthus) before ui_init: it names the state directory.\n' >&2
		exit 1
	fi
	ui_theme
	UI_ACTIVE=1
	UI_HOST=$2
	UI_PROFILE=$3
	UI_HEAD_BEFORE=$4
	UI_STATE_DIR="${XDG_STATE_HOME:-${HOME:-/tmp}/.local/state}/${UI_NAME}-deploy/$(basename "$(pwd)")"
	UI_RUN_DIR="$UI_STATE_DIR/$(date +%Y-%m-%dT%H-%M-%S)"
	if ! mkdir -p "$UI_RUN_DIR" 2>/dev/null; then
		UI_STATE_DIR=$(mktemp -d)
		UI_RUN_DIR=$UI_STATE_DIR
	fi
	ui_prune
	ui_load_timings
	ui_clock
	UI_T0=$UI_NOW
	UI_STARTED=$(date '+%Y-%m-%d %H:%M:%S')
	ui_rl_init "$1"
	exec 3>&1 4>&2
	trap ui_on_exit EXIT
	trap ui_on_signal INT TERM
	if [ "$1" = 1 ]; then
		UI_LIVE=1
		UI_VIEW=1
		ui_cols
		trap ui_cols WINCH
		exec >>"$UI_RUN_DIR/deploy.log" 2>&1
		# Hide the cursor and turn autowrap off, so a line wider than the
		# pane is clipped instead of wrapping and throwing the redraw off.
		printf '\033[?25l\033[?7l\n' >&3
		ui_draw
	fi
}

# Keeps the newest 15 runs. Directory names are timestamps, so glob order is
# age order.
ui_prune() {
	local dirs=() d i
	for d in "$UI_STATE_DIR"/20*/; do
		if [ -d "$d" ]; then
			dirs+=("$d")
		fi
	done
	for ((i = 0; i < ${#dirs[@]} - 15; i++)); do
		rm -rf -- "${dirs[$i]}"
	done
}

# timings: one `id milliseconds` line per step, a running average of past
# successful runs, so the bar learns how long this host's build takes.
ui_load_timings() {
	local f="$UI_STATE_DIR/timings" id ms
	if [ ! -f "$f" ]; then
		return 0
	fi
	while read -r id ms; do
		if ui_valid_id "$id" && [[ "$ms" =~ ^[0-9]+$ ]]; then
			ui_get EST "$id"
			if [ -n "$UI_V" ]; then
				ui_set EST "$id" "$ms"
			fi
		fi
	done <"$f"
}

# Keeps the lines of steps this run did not take, so a profile that skips a
# step does not forget its average.
ui_save_timings() {
	local f="$UI_STATE_DIR/timings" id ms old keys=()
	if [ -f "$f" ]; then
		while read -r id ms; do
			if ui_valid_id "$id" && [[ "$ms" =~ ^[0-9]+$ ]]; then
				ui_get SAVED "$id"
				if [ -z "$UI_V" ]; then
					keys+=("$id")
				fi
				ui_set SAVED "$id" "$ms"
			fi
		done <"$f"
	fi
	for id in ${UI_IDS[@]+"${UI_IDS[@]}"}; do
		ui_get STATE "$id"
		case "$UI_V" in
		done | warn)
			ui_get MS "$id"
			ms=${UI_V:-0}
			ui_get SAVED "$id"
			old=$UI_V
			if [ -n "$old" ]; then
				ms=$(((old * 2 + ms) / 3))
			else
				keys+=("$id")
			fi
			if [ "$ms" -lt 200 ]; then
				ms=200
			fi
			ui_set SAVED "$id" "$ms"
			;;
		esac
	done
	{
		for id in ${keys[@]+"${keys[@]}"}; do
			ui_get SAVED "$id"
			printf '%s %s\n' "$id" "$UI_V"
		done
	} >"$f.tmp" 2>/dev/null && mv -f "$f.tmp" "$f" 2>/dev/null || true
}

# ---------------------------------------------------------------------------
# Drawing (live mode, fd 3 only)
# ---------------------------------------------------------------------------

# Sets UI_PCT (never going backwards, and at most 99 until ui_finish sets
# UI_FINAL) and UI_DONE_MS / UI_TOTAL_MS, in estimate units: finished steps
# count their full estimate, the running one its elapsed time capped at 95%
# of its estimate, skipped steps nothing at all.
ui_progress() {
	local id est elapsed cap st total=0 done_ms=0
	for id in ${UI_IDS[@]+"${UI_IDS[@]}"}; do
		ui_get STATE "$id"
		st=$UI_V
		if [ "$st" = skip ]; then
			continue
		fi
		ui_get EST "$id"
		est=${UI_V:-1000}
		total=$((total + est))
		case "$st" in
		done | warn | bad) done_ms=$((done_ms + est)) ;;
		active | fail)
			elapsed=$((UI_NOW - UI_STEP_T0))
			cap=$((est * 95 / 100))
			if [ "$elapsed" -gt "$cap" ]; then
				elapsed=$cap
			fi
			done_ms=$((done_ms + elapsed))
			;;
		esac
	done
	UI_TOTAL_MS=$total
	UI_DONE_MS=$done_ms
	UI_PCT=0
	if [ "$total" -gt 0 ]; then
		UI_PCT=$((done_ms * 100 / total))
	fi
	if [ "$UI_FINAL" != 1 ] && [ "$UI_PCT" -gt 99 ]; then
		UI_PCT=99
	fi
	if [ "$UI_PCT" -lt "$UI_SHOWN_PCT" ]; then
		UI_PCT=$UI_SHOWN_PCT
	fi
	UI_SHOWN_PCT=$UI_PCT
}

# ui_tab_state TAB - sets UI_TS to none, pending, active, done, warn, skip or
# fail, from the tab's steps.
ui_tab_state() {
	local id st any=0 n_done=0 n=0 warned=0 skipped=0
	for id in ${UI_IDS[@]+"${UI_IDS[@]}"}; do
		ui_get TAB "$id"
		if [ "$UI_V" != "$1" ]; then
			continue
		fi
		n=$((n + 1))
		ui_get STATE "$id"
		st=${UI_V:-pending}
		case "$st" in
		fail | bad)
			UI_TS=fail
			return 0
			;;
		active) any=1 ;;
		done) n_done=$((n_done + 1)) ;;
		skip)
			n_done=$((n_done + 1))
			skipped=$((skipped + 1))
			;;
		warn)
			n_done=$((n_done + 1))
			warned=1
			;;
		esac
	done
	if [ "$n" = 0 ]; then
		UI_TS=none
	elif [ "$any" = 1 ]; then
		UI_TS=active
	elif [ "$n_done" = "$n" ] && [ "$skipped" = "$n" ]; then
		UI_TS=skip
	elif [ "$n_done" = "$n" ] && [ "$warned" = 1 ]; then
		UI_TS=warn
	elif [ "$n_done" = "$n" ]; then
		UI_TS=done
	elif [ "$n_done" -gt 0 ]; then
		UI_TS=active
	else
		UI_TS=pending
	fi
}

# ui_tabs_line - sets REPLY to the tab row.
ui_tabs_line() {
	local tab line='  '
	for tab in "${UI_TABS[@]}"; do
		ui_tab_state "$tab"
		case "$UI_TS" in
		none) continue ;;
		done) line+="${U_GREEN}${UI_S_OK}${U_RESET} ${tab}   " ;;
		warn) line+="${U_YELLOW}${UI_S_WARN} ${tab}${U_RESET}   " ;;
		fail) line+="${U_RED}${U_BOLD}${UI_S_FAIL} ${tab}${U_RESET}   " ;;
		skip) line+="${U_DIM}${UI_S_SKIP} ${tab}${U_RESET}   " ;;
		active) line+="${U_VIOLET}${U_BOLD}${UI_S_ACTIVE} ${tab}${U_RESET}   " ;;
		*) line+="${U_DIM}${UI_S_PENDING} ${tab}${U_RESET}   " ;;
		esac
	done
	REPLY=$line
}

ui_draw() {
	if [ "$UI_LIVE" != 1 ]; then
		return 0
	fi
	ui_clock
	ui_progress
	UI_TICK=$((UI_TICK + 1))

	# The log's last line, every third frame (it costs a few forks).
	if [ -n "$UI_STEP_LOG" ] && [ $((UI_TICK % 3)) = 1 ]; then
		UI_TAIL=$(tail -c 4096 "$UI_STEP_LOG" 2>/dev/null | ui_sanitize | grep -v '^[[:space:]]*$' | tail -n 1 || true)
	fi

	local width=$((UI_COLS - 26)) filled elapsed remaining head tabs bar step_line tail_line label
	if [ "$width" -gt 48 ]; then width=48; fi
	if [ "$width" -lt 10 ]; then width=10; fi
	filled=$((UI_PCT * width / 100))
	elapsed=$((UI_NOW - UI_T0))
	remaining=$((UI_TOTAL_MS - UI_DONE_MS))

	head="  ${U_BOLD}${UI_HOST}${U_RESET} ${U_DIM}${UI_S_SEP}${U_RESET} ${UI_PROFILE}"
	if [ "$UI_SHOW_COMMITS" != 0 ] || [ -n "$UI_HEAD_BEFORE" ]; then
		head+=" ${U_DIM}${UI_S_SEP}${U_RESET} ${UI_HEAD_BEFORE:-?}"
	fi
	if [ -n "$UI_HEAD_AFTER" ] && [ "$UI_HEAD_AFTER" != "$UI_HEAD_BEFORE" ]; then
		ui_plural "$UI_COMMITS" commit
		head+=" ${UI_S_ARROW} ${UI_HEAD_AFTER} ${U_DIM}(${REPLY})${U_RESET}"
	fi

	ui_tabs_line
	tabs=$REPLY

	ui_repeat "$filled" "$UI_S_BAR_ON"
	bar="  ${U_VIOLET}${REPLY}${U_RESET}"
	ui_repeat $((width - filled)) "$UI_S_BAR_OFF"
	bar+="${U_DIM}${REPLY}${U_RESET}  ${U_BOLD}"
	printf -v REPLY '%3d' "$UI_PCT"
	bar+="${REPLY}%${U_RESET}   "
	ui_clock_text "$elapsed"
	bar+="$REPLY ${U_DIM}/ ~"
	ui_clock_text $((elapsed + remaining))
	bar+="${REPLY}${U_RESET}"

	if [ -n "$UI_STEP" ]; then
		label=$UI_LABEL_NOW
		if [ "${UI_COUNTER:-0}" = 1 ]; then
			ui_step_pos "$UI_STEP"
			label="[$REPLY] $label"
		fi
		ui_fit "$label" $((UI_COLS - 14))
		step_line="  ${U_VIOLET}${UI_SPINNER[$((UI_TICK % ${#UI_SPINNER[@]}))]}${U_RESET} ${REPLY}  ${U_DIM}"
		ui_clock_text $((UI_NOW - UI_STEP_T0))
		step_line+="${REPLY}${U_RESET}"
	else
		step_line="  ${U_DIM}starting${UI_S_ELL}${U_RESET}"
	fi
	ui_fit "$UI_TAIL" $((UI_COLS - 6))
	tail_line="    ${U_DIM}${REPLY}${U_RESET}"

	local lines=("$head" "" "$tabs" "$bar" "$step_line" "$tail_line")
	# One write per frame, inside a synchronized-output bracket (mode 2026,
	# which Ghostty honours and others ignore), so the block never flickers.
	local out=$'\033[?2026h' l
	if [ "$UI_DRAWN" -gt 0 ]; then
		out+=$'\033['"$UI_DRAWN"'A'
	fi
	for l in "${lines[@]}"; do
		out+=$'\r\033[2K'"$l"$'\n'
	done
	out+=$'\033[?2026l'
	printf '%s' "$out" >&3
	UI_DRAWN=${#lines[@]}

	if [ "$UI_PCT" != "$UI_OSC_PCT" ]; then
		UI_OSC_PCT=$UI_PCT
		ui_osc "9;4;1;$UI_PCT"
		ui_osc "2;${UI_NAME} deploy ${UI_PCT}% ${UI_S_SEP} ${UI_HOST}"
	fi
}

ui_clear_block() {
	if [ "$UI_LIVE" = 1 ] && [ "$UI_DRAWN" -gt 0 ]; then
		printf '\033[%dA\r\033[J' "$UI_DRAWN" >&3
		UI_DRAWN=0
	fi
}

# ui_close - put the terminal back, then the bell: always the last byte, and
# only ever one.
ui_close() {
	if [ "$UI_VIEW" = 1 ]; then
		printf '\033[?7h\033[?25h' >&3
	fi
	if [ "$UI_BELLED" != 1 ] && [ -t 3 ]; then
		UI_BELLED=1
		printf '\a' >&3
	fi
}

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------

ui_rows() {
	local id st last_tab='' tab detail colour glyph secs label
	for id in ${UI_IDS[@]+"${UI_IDS[@]}"}; do
		ui_get STATE "$id"
		st=${UI_V:-pending}
		if [ "$st" = pending ]; then
			continue
		fi
		ui_get TAB "$id"
		tab=$UI_V
		if [ "$tab" = "$last_tab" ]; then
			tab=''
		else
			last_tab=$tab
		fi
		ui_get LABEL "$id"
		label=$UI_V
		ui_get DETAIL "$id"
		detail=$UI_V
		if [ -z "$detail" ]; then
			case "$st" in
			fail | bad) detail=failed ;;
			*) detail=done ;;
			esac
		fi
		case "$st" in
		done) colour='' glyph="${U_GREEN}${UI_S_OK}${U_RESET}" ;;
		warn) colour=$U_YELLOW glyph="${U_YELLOW}${UI_S_WARN}${U_RESET}" ;;
		skip) colour=$U_DIM glyph="${U_DIM}${UI_S_SKIP}${U_RESET}" ;;
		*) colour=$U_RED glyph="${U_RED}${UI_S_FAIL}${U_RESET}" ;;
		esac
		if [ "$st" = skip ]; then
			secs='-'
		else
			ui_get MS "$id"
			ui_secs_text "${UI_V:-0}"
			secs=$REPLY
		fi
		ui_fit "$detail" 40
		printf '  %s%-9s%s %s %-13s %s%-40s%s %6s\n' "$U_DIM" "$tab" "$U_RESET" "$glyph" \
			"$label" "$colour" "$REPLY" "$U_RESET" "$secs" >&3
	done
}

ui_shipped() {
	if [ -z "$UI_HEAD_AFTER" ] || [ "$UI_HEAD_AFTER" = "$UI_HEAD_BEFORE" ] || [ "$UI_COMMITS" = 0 ]; then
		return 0
	fi
	local lines label="Shipped" n=0 l more
	lines=$(git -c safe.directory="$PWD" log --no-merges --format='%h %s' -n 5 "$UI_HEAD_BEFORE..$UI_HEAD_AFTER" 2>/dev/null || true)
	printf '\n' >&3
	while IFS= read -r l; do
		if [ -z "$l" ]; then
			continue
		fi
		n=$((n + 1))
		ui_fit "${l#* }" $((UI_COLS - 24))
		printf '  %s%-9s%s %s%s%s %s\n' "$U_DIM" "$label" "$U_RESET" "$U_VIOLET" "${l%% *}" "$U_RESET" "$REPLY" >&3
		label=''
	done <<<"$lines"
	more=$(git -c safe.directory="$PWD" rev-list --no-merges --count "$UI_HEAD_BEFORE..$UI_HEAD_AFTER" 2>/dev/null || echo 0)
	if [ "$more" -gt "$n" ]; then
		printf '  %-9s %s+%d more%s\n' '' "$U_DIM" $((more - n)) "$U_RESET" >&3
	fi
}

ui_footer() {
	local w
	if [ "${#WARNINGS[@]}" -gt 0 ]; then
		printf '\n' >&3
		for w in "${WARNINGS[@]}"; do
			printf '  %s%s %s%s\n' "$U_YELLOW" "$UI_S_WARN" "$w" "$U_RESET" >&3
		done
	fi
	# Both parts of the substitution come from variables, for macOS's bash
	# 3.2: it keeps the backslash of a literal `\~` replacement (printing
	# `\~/.local/...`), and it cannot parse a nested `${HOME:-/...}` with an
	# unescaped `/` in the pattern ("bad substitution"). bash 5 does both.
	local t='~' h="${HOME:-/nonexistent}"
	# When the run took place, so an old one in the scrollback can be dated.
	printf '\n  %sran  %s to %s%s\n' "$U_DIM" "$UI_STARTED" "$(date '+%H:%M:%S %Z')" "$U_RESET" >&3
	printf '  %slog  %s%s\n' "$U_DIM" "${UI_RUN_DIR/#$h/$t}/" "$U_RESET" >&3
	if [ -n "$UI_RL" ]; then
		printf '       %s%s%s\n' "$U_DIM" "$UI_RL_SHOW" "$U_RESET" >&3
	fi
	printf '\n' >&3
}

# ui_finish - the end of a successful run: summary, links, the project's
# trailer, then the bell.
ui_finish() {
	if [ "$UI_ACTIVE" != 1 ]; then
		return 0
	fi
	ui_end_step
	ui_clock
	UI_FINAL=1
	local total=$((UI_NOW - UI_T0)) n=${#WARNINGS[@]} head glyph colour title i
	ui_save_timings
	ui_clear_block
	ui_resolve_links
	if [ "$UI_PROBLEMS" -gt 0 ]; then
		ui_plural "$UI_PROBLEMS" problem
		ui_rl_final "${UI_LABEL} with ${REPLY}" 1 "$total" 1
	else
		ui_rl_final "${UI_LABEL}" 0 "$total" 1
	fi
	ui_clock_text "$total"
	title="${UI_LABEL} ${UI_HOST} in ${REPLY}"
	if [ "$UI_PROBLEMS" -gt 0 ]; then
		glyph=$UI_S_FAIL colour=$U_RED
		ui_plural "$UI_PROBLEMS" problem
		title+=", ${REPLY}"
	elif [ "$n" -gt 0 ]; then
		glyph=$UI_S_WARN colour=$U_YELLOW
	else
		glyph=$UI_S_OK colour=$U_GREEN
	fi
	if [ "$n" -gt 0 ]; then
		ui_plural "$n" warning
		title+=", ${REPLY}"
	fi
	head=''
	if [ -n "$UI_HEAD_AFTER" ] && [ "$UI_HEAD_AFTER" != "$UI_HEAD_BEFORE" ]; then
		ui_plural "$UI_COMMITS" 'new commit'
		head="${UI_HEAD_BEFORE:-?} ${UI_S_ARROW} ${UI_HEAD_AFTER}, ${REPLY}"
	elif [ "$UI_SHOW_COMMITS" != 0 ]; then
		head="${UI_HEAD_BEFORE:-?}, no new commits"
	fi
	printf '\n  %s%s%s %s%s%s   %s%s%s\n' "$colour" "$glyph" "$U_RESET" "$U_BOLD" "$title" "$U_RESET" "$U_DIM" "$UI_PROFILE" "$U_RESET" >&3
	if [ -n "$head" ]; then
		printf '    %s%s%s\n' "$U_DIM" "$head" "$U_RESET" >&3
	fi
	for ((i = 0; i < ${#UI_XKEYS[@]}; i++)); do
		printf '    %s%-9s%s %s\n' "$U_DIM" "${UI_XKEYS[$i]}" "$U_RESET" "${UI_XVALS[$i]}" >&3
	done
	printf '\n' >&3
	ui_rows
	ui_shipped
	ui_footer
	ui_resolve_links
	ui_print_links
	# Whatever the caller wants said after the links (a health table). It
	# writes to fd 3 like everything else here, so it reaches the terminal in
	# live mode too, and it comes before the closing bell.
	if [ -n "$UI_TRAILER" ]; then
		"$UI_TRAILER" >&3 || true
	fi
	if [ "$UI_PROBLEMS" -gt 0 ]; then
		ui_osc '9;4;2;100'
	else
		ui_osc '9;4;0'
	fi
	ui_osc "2;${glyph} ${UI_NAME}: ${UI_LABEL} ${UI_S_SEP} ${UI_HOST}"
	if [ "${UI_NOTIFY:-0}" = 1 ]; then
		ui_osc "777;notify;${UI_NAME};${title}"
	fi
	UI_FINISHED=1
	ui_close
	# A step marked with ui_step_failed makes the deploy fail, after everything
	# above has been said: the exit status is 1, the bell is already the last byte.
	if [ "$UI_PROBLEMS" -gt 0 ]; then
		exit 1
	fi
}

# ---------------------------------------------------------------------------
# The error lines of a failure. The failure view shows the last 25 lines of the
# failing step's log, and a tool that prints its error early (docker build,
# npm ci) has long scrolled the line that names the cause out of them. So the
# view also picks the lines of the step's log that look like errors: those
# matching UI_ERROR_PATTERN (an ERE for `grep -iE`; a project may extend or
# replace it, and an invalid one just means no block), the first ones in log
# order, consecutive duplicates collapsed, at most UI_ERROR_LINES of them. If
# the step's log has none, the script's own output (the run dir's deploy.log,
# where a deploy.sh `die` message lands) is searched the same way.
# ---------------------------------------------------------------------------
UI_ERROR_PATTERN_DEFAULT="^E: |error|fatal|failed|failure|exception|cannot |can't |could not|couldn't|unable to|denied|not found|no such|timed out|timeout|refused|unreachable|invalid|ERR!|traceback|panic"
UI_ERROR_PATTERN=${UI_ERROR_PATTERN-$UI_ERROR_PATTERN_DEFAULT}
UI_ERROR_LINES=${UI_ERROR_LINES-8}
UI_ERR_TEXT=''   # the matching lines of the failing step (or script output), one per line
UI_ERR_FILE=''   # the file they came from, or ''
UI_ERR_N=0       # how many lines UI_ERR_TEXT holds

# ui_errors_from FILE - the error-looking lines of FILE, sanitised like the tail,
# in log order, consecutive duplicates collapsed. The core's own `command failed
# (exit N): ...` line is left out (the title says it already). Prints nothing for
# no match or an invalid pattern.
ui_errors_from() {
	ui_sanitize <"$1" | LC_ALL=C grep -aiE -e "$UI_ERROR_PATTERN" 2>/dev/null |
		LC_ALL=C grep -av -e '^command failed (exit ' | awk '$0 != p { print } { p = $0 }'
}

# ui_errors_collect STEP_LOG - fill UI_ERR_TEXT, UI_ERR_FILE and UI_ERR_N.
ui_errors_collect() {
	local f t
	UI_ERR_TEXT='' UI_ERR_FILE='' UI_ERR_N=0
	if [ -z "$UI_ERROR_PATTERN" ]; then
		return 0
	fi
	for f in "$1" "$UI_RUN_DIR/deploy.log"; do
		if [ -n "$f" ] && [ -s "$f" ]; then
			t=$(ui_errors_from "$f" 2>/dev/null || true)
			if [ -n "$t" ]; then
				UI_ERR_TEXT=$t
				UI_ERR_FILE=$f
				UI_ERR_N=$(printf '%s\n' "$t" | wc -l | tr -d ' ')
				return 0
			fi
		fi
	done
	return 0
}

# ui_error_cap - REPLY: UI_ERROR_LINES as a number (8 when it is not one).
ui_error_cap() {
	case "${UI_ERROR_LINES:-8}" in
	*[!0-9]*) REPLY=8 ;;
	*) REPLY=${UI_ERROR_LINES:-8} ;;
	esac
}

# ui_errors_screen TAILFILE - print the "the error" block on fd 3: the matched
# lines that are not in the tail shown below (TAILFILE holds that tail, empty
# when no tail is shown), red, whole lines, the first UI_ERROR_LINES of them and
# a dim count of the rest. Prints nothing when every match is in the tail (the
# tail then shows them red) or there is nothing to show.
ui_errors_screen() {
	local outside n_out cap shown l src
	if [ -z "$UI_ERR_TEXT" ]; then
		return 0
	fi
	ui_error_cap
	cap=$REPLY
	if [ "$cap" = 0 ]; then
		return 0
	fi
	outside=$(printf '%s\n' "$UI_ERR_TEXT" | awk 'FILENAME == ARGV[1] { t[$0] = 1; next } !($0 in t)' "$1" - 2>/dev/null || true)
	if [ -z "$outside" ]; then
		return 0
	fi
	n_out=$(printf '%s\n' "$outside" | wc -l | tr -d ' ')
	shown=$(printf '%s\n' "$outside" | head -n "$cap")
	if [ "$UI_VIEW" = 1 ]; then
		# Autowrap was turned off for the redrawn block: turn it on, so a long
		# line is shown whole instead of clipped at the edge.
		printf '\033[?7h' >&3
	fi
	src=''
	if [ "$UI_ERR_FILE" = "$UI_RUN_DIR/deploy.log" ]; then
		src=' (script output)'
	fi
	printf '\n  %s%s the error%s %s%s\n' "$U_DIM" "$UI_S_RULE" "$src" "$UI_S_RULE" "$U_RESET" >&3
	while IFS= read -r l; do
		printf '    %s%s%s\n' "$U_RED" "$l" "$U_RESET" >&3
	done <<<"$shown"
	if [ "$n_out" -gt "$cap" ]; then
		printf '    %s%s and %d more in the log%s\n' "$U_DIM" "$UI_S_MORE" $((n_out - cap)) "$U_RESET" >&3
	fi
}

# ui_errors_tail FILE - the last 25 lines of FILE as the tail view prints them
# (sanitised, indented, cut to the terminal width), lines that are in UI_ERR_TEXT
# red when colour is on.
ui_errors_tail() {
	local l line
	if [ "$UI_VIEW" = 1 ]; then
		printf '\033[?7h' >&3
	fi
	while IFS= read -r l; do
		line="    $l"
		if [ -n "$l" ] && LC_ALL=C grep -aqxF -e "$l" <<<"$UI_ERR_TEXT"; then
			# An error line is shown whole (autowrap is on), the others are cut.
			printf '%s%s%s\n' "$U_RED" "$line" "$U_RESET" >&3
		else
			printf '%s\n' "${line:0:$UI_COLS}" >&3
		fi
	done < <(tail -n 25 "$1" | ui_sanitize)
}

# ui_fail RC - the end of a run that did not finish. No links: they would
# point at something that did not come up.
ui_fail() {
	local rc=$1 id=$UI_STEP what=failed label f step_log='' took
	ui_clock
	ui_clock_text $((UI_NOW - UI_T0))
	took=$REPLY
	if [ -n "$id" ]; then
		ui_set STATE "$id" fail
		ui_set MS "$id" $((UI_NOW - UI_STEP_T0))
		label=${UI_LABEL_NOW:-$id}
		ui_get LOG "$id"
		step_log=$UI_V
	else
		label='start-up'
	fi
	if [ "$UI_ABORTED" = 1 ]; then
		what=aborted
	fi
	if [ -n "$id" ]; then
		ui_rl_step "$id" "$what"
	fi
	ui_errors_collect "$step_log" || true
	ui_rl_final "${UI_FAIL_LABEL} ${what} at ${label}" "$rc" $((UI_NOW - UI_T0)) 0
	# The tail the view shows of the file the error lines came from, so the block
	# does not repeat a line that is in it (plain mode shows no tail).
	local tf=/dev/null
	if [ -n "$UI_ERR_FILE" ] && [ "$UI_VIEW" = 1 ]; then
		tf="$UI_RUN_DIR/.err-tail"
		if ! { tail -n 25 "$UI_ERR_FILE" | ui_sanitize >"$tf"; } 2>/dev/null; then
			tf=/dev/null
		fi
	fi
	if [ "$UI_VIEW" = 1 ]; then
		ui_clear_block
		printf '\n  %s%s%s %s at %s%s%s after %s %s(exit %s)%s\n\n' "$U_RED" "$U_BOLD" "$UI_S_FAIL" \
			"${UI_FAIL_LABEL} ${what}${U_RESET}" "$U_BOLD" "$label" "$U_RESET" "$took" "$U_DIM" "$rc" "$U_RESET" >&3
		ui_tabs_line
		printf '%s\n' "$REPLY" >&3
		ui_errors_screen "$tf" || true
		for f in "$step_log" "$UI_RUN_DIR/deploy.log"; do
			if [ -n "$f" ] && [ -s "$f" ]; then
				printf '\n  %s%s %s %s%s\n' "$U_DIM" "$UI_S_RULE" "$(basename "$f")" "$UI_S_RULE" "$U_RESET" >&3
				if [ "$f" = "$UI_ERR_FILE" ]; then
					ui_errors_tail "$f" || true
				else
					tail -n 25 "$f" | ui_sanitize | sed 's/^/    /' | cut -c1-"$UI_COLS" >&3
				fi
			fi
		done
		ui_osc '9;4;2;100'
	else
		printf '\n  %s%s%s %s at %s after %s %s(exit %s)%s\n' "$U_RED" "$U_BOLD" "$UI_S_FAIL" \
			"${UI_FAIL_LABEL} ${what}${U_RESET}" "$label" "$took" "$U_DIM" "$rc" "$U_RESET" >&3
		ui_errors_screen "$tf" || true
	fi
	rm -f "$UI_RUN_DIR/.err-tail" 2>/dev/null || true
	ui_footer
	ui_osc "2;${UI_S_FAIL} ${UI_NAME}: ${UI_FAIL_LABEL} ${what} ${UI_S_SEP} ${UI_HOST}"
	if [ "${UI_NOTIFY:-0}" = 1 ]; then
		ui_osc "777;notify;${UI_NAME};${UI_FAIL_LABEL} ${what}: ${label}"
	fi
	ui_close
}

ui_on_signal() {
	UI_ABORTED=1
	if [ -n "$UI_CHILD" ]; then
		ui_kill_tree "$UI_CHILD"
	fi
	exit 130
}

ui_on_exit() {
	local rc=$? fn
	trap - EXIT INT TERM WINCH
	set +e
	if [ -n "$UI_CHILD" ]; then
		ui_kill_tree "$UI_CHILD"
	fi
	for fn in ${UI_EXIT_FNS[@]+"${UI_EXIT_FNS[@]}"}; do
		"$fn" || true
	done
	if [ "$UI_FINISHED" != 1 ]; then
		if [ "$rc" = 0 ]; then
			rc=1
		fi
		ui_fail "$rc"
	fi
	exit "$rc"
}

# ---------------------------------------------------------------------------
# Summarisers. A step's log on stdin, one short line on stdout; pure, so a
# project's tests can feed them real logs. Best-effort: a line they do not
# recognise gives a plain "done", never an error. A project wires one to a step
# by defining summarise_<step id>:
#
#     summarise_composer() { ui_summarise_composer; }
# ---------------------------------------------------------------------------

ui_summarise_composer() {
	local s ops
	s=$(tr -d '\r')
	if grep -q 'Nothing to install, update or remove' <<<"$s"; then
		echo 'nothing to install'
		return 0
	fi
	ops=$(grep -o 'Package operations: [^.]*' <<<"$s" | head -n 1 | sed 's/^Package operations: //' || true)
	echo "${ops:-done}"
}

ui_summarise_yarn() {
	if grep -q 'Already up-to-date'; then
		echo 'up to date'
	else
		echo 'packages installed'
	fi
}

ui_summarise_npm() {
	local s n
	s=$(tr -d '\r')
	n=$(grep -o 'added [0-9][0-9]* packages' <<<"$s" | head -n 1 | cut -d' ' -f2 || true)
	if [ -n "$n" ]; then
		echo "$n packages"
	elif grep -q 'up to date' <<<"$s"; then
		echo 'up to date'
	else
		echo done
	fi
}

# Laravel ("Nothing to migrate", lines ending in DONE) and sqlx-style
# ("No pending migrations", "3 migrations ran").
ui_summarise_migrate() {
	local s n
	s=$(tr -d '\r')
	if grep -q -e 'Nothing to migrate' -e 'No pending migrations' <<<"$s"; then
		echo 'none pending'
		return 0
	fi
	n=$(grep -c ' DONE[[:space:]]*$' <<<"$s" || true)
	if [ "${n:-0}" = 0 ]; then
		n=$(grep -o '[0-9][0-9]* migrations\{0,1\} ran' <<<"$s" | head -n 1 | cut -d' ' -f1 || true)
	fi
	if [ "${n:-0}" -gt 0 ]; then
		echo "$n ran"
	else
		echo done
	fi
}

ui_summarise_cargo() {
	local s n t
	s=$(tr -d '\r')
	n=$(grep -c '^[[:space:]]*Compiling ' <<<"$s" || true)
	t=$(grep 'target(s) in ' <<<"$s" | tail -n 1 | sed 's/.*target(s) in //' || true)
	if [ "${n:-0}" = 0 ]; then
		echo 'up to date'
	elif [ "$n" = 1 ]; then
		echo "1 crate compiled${t:+ in $t}"
	else
		echo "$n crates compiled${t:+ in $t}"
	fi
}

# Vite builds: "client, 4566 modules" or "client + SSR, 4566 modules".
ui_summarise_vite() {
	local s modules what=client
	s=$(tr -d '\r')
	if grep -q 'building ssr environment' <<<"$s"; then
		what='client + SSR'
	fi
	modules=$(grep -o '[0-9][0-9]* modules transformed' <<<"$s" | head -n 1 | cut -d' ' -f1 || true)
	if [ -n "$modules" ]; then
		echo "$what, $modules modules"
	else
		echo "$what"
	fi
}

# `supervisorctl restart` output ("name: stopped" / "name: started" lines) and
# `supervisorctl update` output ("name: added process group", "name: updated
# process group"): started, added and updated programs all count as restarted.
ui_summarise_supervisor() {
	local s started added signalled out
	s=$(tr -d '\r')
	started=$(grep -c ': started$' <<<"$s" || true)
	added=$(grep -c -e ': added process group$' -e ': updated process group$' <<<"$s" || true)
	started=$((${started:-0} + ${added:-0}))
	signalled=$(grep -c ': signalled$' <<<"$s" || true)
	if [ "${started:-0}" = 0 ] && [ "${signalled:-0}" = 0 ]; then
		echo 'nothing restarted'
		return 0
	fi
	out="${started:-0} restarted"
	if [ "${signalled:-0}" -gt 0 ]; then
		out+=", $signalled signalled"
	fi
	echo "$out"
}
