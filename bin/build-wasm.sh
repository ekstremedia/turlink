#!/usr/bin/env bash
#
# Builds the WebAssembly module of the GPX tool, `resources/wasm/turlink_core.wasm`: turlink-core
# behind a handful of plain C functions (crates/turlink-wasm). Run by `npm run build:wasm`, which
# `npm run build` and `make verify` run first, so a fresh checkout gets it with no extra step. The
# file is built on each machine and never committed (.gitignore): it is a build product, like
# target/ and public/build/.
#
# Usage: bin/build-wasm.sh [--check]
#
#   --check   Only check that the machine can build it (the Rust target is installed) and stop.
#             The deploy script does this before it builds anything.
#
# The only tool needed is the Rust target:  rustup target add wasm32-unknown-unknown

set -euo pipefail

cd "$(cd "$(dirname "$0")" && pwd)/.."

# shellcheck source=bin/lib/wasm.sh
. bin/lib/wasm.sh

case "${1:-}" in
'' | --check) ;;
*)
	echo "usage: bin/build-wasm.sh [--check]" >&2
	exit 1
	;;
esac

require_wasm_target
if [ "${1:-}" = --check ]; then
	exit 0
fi

# The `wasm` profile (Cargo.toml) is small before it is fast. --locked: the build never changes Cargo.lock.
cargo build --profile wasm --target "$WASM_TARGET" -p turlink-wasm --locked

built="${CARGO_TARGET_DIR:-target}/$WASM_TARGET/wasm/turlink_wasm.wasm"
if [ ! -f "$built" ]; then
	echo "build-wasm: cargo succeeded but $built is not there (is build.target-dir set in a cargo config? Use CARGO_TARGET_DIR)." >&2
	exit 1
fi

# Leave the copy alone when it is already the same file: Vite's dev server reloads on a changed one.
mkdir -p resources/wasm
if ! cmp -s "$built" resources/wasm/turlink_core.wasm; then
	cp "$built" resources/wasm/turlink_core.wasm
fi
echo "build-wasm: resources/wasm/turlink_core.wasm ($(wc -c <resources/wasm/turlink_core.wasm | tr -d ' ') bytes)"
