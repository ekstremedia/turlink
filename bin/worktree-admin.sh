#!/usr/bin/env bash
# Configure an optional local fixture for this clone. Never send a password in arguments or to Git.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib/workspace.sh
source bin/lib/workspace.sh
require_docker_host
file="$(git rev-parse --git-common-dir)/turlink-worktree-admin"
umask 077
read -rp 'Local username (without @): ' username
read -rp 'Local email: ' email
[[ "$username" =~ ^[a-z0-9_]{3,24}$ && "$email" =~ ^[a-z0-9._+-]+@[a-z0-9.-]+$ ]] || exit 1
read -rsp 'Local password: ' password
echo
[[ -n "$password" && ${#password} -le 72 ]] || exit 1
hash="$(printf '%s\n' "$password" | htpasswd -niBC 12 local)"
unset password
# A single tab-separated COPY row, never sourced as shell code.
set -C
printf '%s\t%s\t%s\n' "$username" "$email" "${hash#local:}" >"$file"
echo 'Local admin configured for make worktree and make site.'
