# shellcheck shell=bash
#
# bin/lib/deploy-ui.project.sh - TurLink's part of the deploy view: its name,
# its tabs and what each step's log is summed up as. bin/deploy.sh sources it
# right after the core, bin/lib/deploy-ui.sh, which is a vendored copy of the
# shared deploy-ui project: never edit that one here, change it there and run
# its bin/vendor.
#
# Bash 3.2 safe (macOS's /bin/bash), as the core is.

# Read by the core. The name is also the state directory's:
# ~/.local/state/turlink-deploy/.
# shellcheck disable=SC2034
UI_NAME=turlink
# shellcheck disable=SC2034
UI_TABS=(Code Backend Frontend "Go live")

# summarise_<step>: the step's log on stdin, one short line on stdout. A log
# they do not recognise gives a plain "done", never an error.
summarise_npm() { ui_summarise_npm; }
summarise_cargo() { ui_summarise_cargo; }
summarise_migrate() { ui_summarise_migrate; }
summarise_workers() { ui_summarise_supervisor; }

summarise_build() {
	local s modules
	s=$(tr -d '\r')
	modules=$(grep -o '[0-9][0-9]* modules transformed' <<<"$s" | head -n 1 | cut -d' ' -f1 || true)
	if [ -n "$modules" ]; then
		echo "$modules modules"
	else
		echo done
	fi
}

summarise_release() {
	local s tag
	s=$(tr -d '\r')
	if grep -q 'changelog was not published' <<<"$s"; then
		echo 'release recorded, retry changelog'
		return 0
	fi
	if grep -q 'already the latest release' <<<"$s"; then
		echo 'already recorded'
		return 0
	fi
	tag=$(grep -o 'releases/tag/[^[:space:]]*' <<<"$s" | head -n 1 | sed 's|releases/tag/||' || true)
	if [ -n "$tag" ]; then
		echo "$tag recorded"
	else
		echo done
	fi
}
