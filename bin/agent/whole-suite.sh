#!/bin/sh
# Stops a coding agent that starts a whole test suite, which the pipeline runs for every pull request (AGENTS.md, "Checks").
# Everything that starts one asks here first, with the command as the argument. A person is never stopped, nor GitHub.
#
# Claude Code, Codex and Antigravity (agy) each set a variable for the commands they run. Another agent's goes here too.
[ -n "${CLAUDECODE:-}${CODEX_THREAD_ID:-}${ANTIGRAVITY_AGENT:-}" ] || exit 0
[ "${GITHUB_ACTIONS:-}" != true ] || exit 0
[ "${TURLINK_FULL_SUITE:-}" != 1 ] || exit 0

cat >&2 <<EOF
Stopped: $1 would run a whole test suite. The pipeline does that for every pull request.

Run the tests you wrote and those of the files you changed, by name:
  cargo test --test api_trips
  node --test tests/i18n_keys.test.mjs
  npx vp test run tests/unit/zones.test.ts
  npx playwright test tests/browser/record.spec.ts
  npx playwright test tests/browser/big.spec.ts --project=big --no-deps    (speed.spec.ts likewise)
  npx playwright test --project=app --grep @slow-3d                        (after a change to the 3D map)

Name a spec even with --last-failed. For a title alone, use --project=app --grep 'title' or --no-deps --grep 'title'.
Leave the rest to the pipeline and say so in the pull request. Only when the person you work for has asked for the whole
suite on this machine, put TURLINK_FULL_SUITE=1 before the command.
EOF
exit 1
