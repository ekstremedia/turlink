#!/usr/bin/env bash
#
# bin/release.sh - record the commit now live on turlink.no as a GitHub release.
#
# Called by bin/deploy.sh as the last step of a host-prod deploy, and safe to
# run by hand from the production checkout. It creates a release tagged
# vYYYY.MM.DD (vYYYY.MM.DD.2, .3 ... for further deploys the same day) that
# points at HEAD, with notes GitHub generates from the pull requests merged
# since the previous release. That gives a changelog per deploy and a named
# commit to go back to.
#
# Everything happens through the GitHub API (`gh release create --target`):
# no local tag is written and nothing is pushed, so the production checkout
# stays as it was pulled.
#
# It is a record, not part of the deploy: every failure exits non-zero with a
# one-line reason and the caller turns that into a warning.
#
#   bin/release.sh            create the release for HEAD
#   bin/release.sh --dry-run  say what it would create
set -euo pipefail

cd "$(dirname "$0")/.."

DRY_RUN=0
case "${1:-}" in
--dry-run | -n) DRY_RUN=1 ;;
'') ;;
*)
	echo "usage: bin/release.sh [--dry-run]" >&2
	exit 2
	;;
esac

if [ "$DRY_RUN" != 1 ]; then
	# shellcheck source=bin/lib/workspace.sh
	. bin/lib/workspace.sh
	require_production
fi

if ! command -v gh >/dev/null 2>&1; then
	echo "release: gh is not installed, no release recorded" >&2
	exit 1
fi

sha="$(git rev-parse HEAD)"

json_escape() {
	printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

release_date_for_tag() {
	local tag="$1"
	local derived
	derived="$(printf '%s' "$tag" | sed -nE 's/^v([0-9]{4})\.([0-9]{2})\.([0-9]{2})(\.[0-9]+)?$/\1-\2-\3/p')"
	if [ -n "$derived" ]; then
		printf '%s' "$derived"
	else
		date -u +%Y-%m-%d
	fi
}

nginx_version() {
	command -v nginx >/dev/null 2>&1 || return 0
	local out
	out="$(nginx -v 2>&1)" || return 0
	printf '%s\n' "$out" | sed -nE 's/.*nginx\/([0-9][0-9A-Za-z._-]*).*/\1/p' | head -n 1
}

apache_version() {
	command -v apache2 >/dev/null 2>&1 || return 0
	local out
	out="$(apache2 -v 2>&1)" || return 0
	printf '%s\n' "$out" | sed -nE 's/.*Apache\/([0-9][0-9A-Za-z._-]*).*/\1/p' | head -n 1
}

# Atomically record the release tag, date and reverse-proxy versions for
# `/tech-stack` (`src/support/tech_stack.rs`). Never stops a deploy or release.
write_deployed_note() {
	local tag="$1"
	local rel_date nginx apache dir tmp
	rel_date="$(release_date_for_tag "$tag")"
	nginx="$(nginx_version)"
	apache="$(apache_version)"
	dir="storage/app"
	tmp="$dir/deployed.json.tmp.$$"

	if ! (
		mkdir -p "$dir"
		{
			printf '{\n'
			printf '  "tag": "%s",\n' "$(json_escape "$tag")"
			printf '  "date": "%s"' "$(json_escape "$rel_date")"
			if [ -n "$nginx" ]; then
				printf ',\n  "nginx": "%s"' "$(json_escape "$nginx")"
			fi
			if [ -n "$apache" ]; then
				printf ',\n  "apache": "%s"' "$(json_escape "$apache")"
			fi
			printf '\n}\n'
		} >"$tmp"
		mv -f "$tmp" "$dir/deployed.json"
	) 2>/dev/null; then
		rm -f "$tmp" 2>/dev/null || true
		echo "  release: warning: could not write $dir/deployed.json (continuing)" >&2
	fi
	# Never consume drafts on a failed or simulated release. Retrying the same tag repairs a missed publication.
	if ! node bin/publish-changelog.mjs "$tag"; then
		echo "  release: warning: changelog was not published. Check storage and rerun bin/release.sh" >&2
	fi
}

# Already recorded? A re-run of `make deploy` with nothing new to pull must
# not stack up empty releases, but still refreshes `storage/app/deployed.json`
# after `bin/deploy.sh` removed it before the restart.
latest_target="$(gh api 'repos/{owner}/{repo}/releases/latest' --jq .target_commitish 2>/dev/null || true)"
if [ "$latest_target" = "$sha" ]; then
	existing_tag="$(gh api 'repos/{owner}/{repo}/releases/latest' --jq .tag_name 2>/dev/null || true)"
	echo "  release: ${sha:0:8} is already the latest release, nothing to record"
	if [ "$DRY_RUN" = 1 ]; then
		echo "  [dry-run] write storage/app/deployed.json (${existing_tag:-latest})"
	elif [ -n "$existing_tag" ]; then
		write_deployed_note "$existing_tag"
	fi
	exit 0
fi

base="v$(date +%Y.%m.%d)"
tag="$base"
n=1
while gh release view "$tag" >/dev/null 2>&1; do
	n=$((n + 1))
	tag="$base.$n"
done

if [ "$DRY_RUN" = 1 ]; then
	echo "  [dry-run] gh release create $tag --target $sha --generate-notes"
	echo "  [dry-run] write storage/app/deployed.json ($tag)"
	exit 0
fi

gh release create "$tag" --target "$sha" --title "$tag" --generate-notes
write_deployed_note "$tag"
