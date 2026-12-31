#!/usr/bin/env bash
# Every Rust test of the workspace, for `make verify` and CI: with cargo-nextest, which shares the cores among all the
# test programs, or with plain `cargo test` where it is not installed. Extra arguments go to nextest or cargo test.
# RUST_TEST_THREADS says how many tests run at once, in both.
set -euo pipefail
cd "$(dirname "$0")/.."

# Both runners include every package if --workspace accompanies -p, in either order.
scope=default
focused=false
website=false
case "${1:--}" in -*) ;; *) focused=true ;; esac
for arg in "$@"; do
    case "$arg" in
        --) break ;;
        --workspace|--all) scope=workspace ;;
        -p*|--package|--package=*) [ "$scope" = workspace ] || scope=package ;;
        --test|--test=*|-E*|--filterset|--filterset=*) focused=true ;;
    esac
    # This package holds every test of tests/, so naming it alone is no selection.
    case "$arg" in turlink-web|-pturlink-web|--package=turlink-web) website=true ;; esac
done
case "$scope" in
    package) "$website" || focused=true ;;
    default) set -- --workspace "$@" ;;
esac
if ! "$focused"; then
    bin/agent/whole-suite.sh bin/rust-tests.sh
fi

if cargo nextest --version >/dev/null 2>&1; then
    # nextest reads a variable of its own.
    if [ -n "${RUST_TEST_THREADS:-}" ]; then
        export NEXTEST_TEST_THREADS="${NEXTEST_TEST_THREADS:-$RUST_TEST_THREADS}"
    fi
    status=0
    cargo nextest run "$@" || status=$?
    # Nextest leaves out doctests. Include them after a full run, even when a test failed.
    if ! "$focused" && [ "$scope" != package ]; then
        cargo test --workspace --doc || status=$?
    fi
    exit "$status"
else
    echo 'rust-tests: cargo-nextest is not installed, so the test programs run one after another.' >&2
    echo '            Several times as fast: cargo install cargo-nextest --locked' >&2
    cargo test "$@"
fi
