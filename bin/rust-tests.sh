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
next=argument
for arg in "$@"; do
    value_for="$next"
    next=argument
    if [ "$value_for" = package ]; then
        package="$arg"
    else
        case "$arg" in
            --) break ;;
            --workspace|--all) scope=workspace; continue ;;
            -p|--package) next=package; continue ;;
            -p=*|--package=*) package="${arg#*=}" ;;
            -p?*) package="${arg#-p}" ;;
            --test|--test=*|-E*|--filterset|--filterset=*) focused=true; continue ;;
            --lib|--release|--locked|--no-fail-fast|--*=*) continue ;;
            # An option value such as the 4 in --jobs 4 is not a test name.
            -*) next=option; continue ;;
            *)
                if [ "$value_for" = argument ] && [ -n "$arg" ]; then focused=true; fi
                continue
                ;;
        esac
    fi
    [ "$scope" = workspace ] || scope=package
    # The web package holds all of tests/. Match Cargo's package glob without a version suffix.
    if [[ turlink-web == ${package%%[@:]*} ]]; then website=true; fi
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
