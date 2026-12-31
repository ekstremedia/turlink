#!/usr/bin/env bash
# Every Rust test of the workspace, for `make verify` and CI: with cargo-nextest, which shares the cores among all the
# test programs, or with plain `cargo test` where it is not installed. Extra arguments go to nextest or cargo test.
# RUST_TEST_THREADS says how many tests run at once, in both.
set -euo pipefail
cd "$(dirname "$0")/.."

# A run that names a test program, a package, a filter or a test is no whole suite.
case " $* " in
    *' --test'[\ =]* | *' -p '* | *' --package'[\ =]* | *' -E '* | *' --filterset'[\ =]*) ;;
    *) case "${1:--}" in -*) bin/agent/whole-suite.sh bin/rust-tests.sh ;; esac ;;
esac

if cargo nextest --version >/dev/null 2>&1; then
    # nextest reads a variable of its own.
    if [ -n "${RUST_TEST_THREADS:-}" ]; then
        export NEXTEST_TEST_THREADS="${NEXTEST_TEST_THREADS:-$RUST_TEST_THREADS}"
    fi
    status=0
    cargo nextest run --workspace "$@" || status=$?
    # The examples in the documentation, which nextest leaves out. Also after a failure, so that one run tells all.
    cargo test --workspace --doc || status=$?
    exit "$status"
else
    echo 'rust-tests: cargo-nextest is not installed, so the test programs run one after another.' >&2
    echo '            Several times as fast: cargo install cargo-nextest --locked' >&2
    cargo test --workspace "$@"
fi
