#!/usr/bin/env bash
#
# Keeps the scripts and styles of earlier builds for the pages that are still open.
#
# Usage: bin/keep-assets.sh aside   before the front end is built
#        bin/keep-assets.sh back    after it, also when the build failed
#
# A page fetches parts of itself long after it was opened, such as the recorder's core when Record is pressed, by names that
# carry a hash of their content. Vite empties public/build first, so a tab from before the build would ask in vain.
#
# `aside` gives every file of the build that is there a second name in storage/app/earlier-assets. `back` puts those that
# the new build does not have beside it, and deletes the ones that left the build a week ago or more.
#
# A hard link is there at once or not at all, and takes no room. Either step can be stopped anywhere: what was put aside
# stays, and the next run goes on with it.

set -euo pipefail

cd "$(cd "$(dirname "$0")" && pwd)/.."

built=public/build/assets
kept=storage/app/earlier-assets
# The build that is about to be replaced. Only `back` knows which of its files the new one lacks, and dates those then.
leaving=$kept/leaving

case "${1:-}" in
aside)
	mkdir -p "$built" "$leaving"
	for file in "$built"/*; do
		# One that is kept already was put back by an earlier run, and has the date it left the build.
		if [ -f "$file" ] && [ ! "$file" -ef "$kept/${file##*/}" ]; then
			ln -f "$file" "$leaving/"
		fi
	done
	;;
back)
	mkdir -p "$built" "$leaving"
	for file in "$leaving"/*; do
		[ -f "$file" ] || continue
		if [ -e "$built/${file##*/}" ]; then
			rm -f "$file"
		else
			touch "$file"
			mv -f "$file" "$kept/"
		fi
	done
	for file in "$kept"/*; do
		[ -f "$file" ] || continue
		if [ ! -e "$built/${file##*/}" ]; then
			ln "$file" "$built/"
		elif [ ! "$file" -ef "$built/${file##*/}" ]; then
			# The new build has it again.
			rm -f "$file"
		fi
	done
	# What is left here is in no build. A week in minutes: `-mtime` counts whole days, up on a Mac and down on Linux.
	find "$kept" -maxdepth 1 -type f -mmin +10080 | while IFS= read -r file; do
		rm -f "$built/${file##*/}" "$file"
	done
	;;
*)
	echo "usage: bin/keep-assets.sh aside|back" >&2
	exit 1
	;;
esac
