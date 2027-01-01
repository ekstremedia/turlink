# Testing

Run the tests of what you changed and name them in the pull request. The pipeline runs the full suites, so you need not
wait for them on your own machine. What it cannot run well is under [Flaky or broken](#flaky-or-broken).

To run the full local suite all the same, follow the
[Docker setup](getting-started.md#start-with-docker), wait until the app is healthy and run this command.

```shell
docker compose exec turlink make verify
```

This can take a while. The [dependency check](#automated-checks) runs separately. To check a branch outside
Docker, use the [host setup](#running-the-suite-on-the-host).

## The kinds of tests

The website and both apps can test their readers against the same
[API response fixtures](../tests/fixtures/api/README.md). The Rust HTTP tests compare the full response bodies.

| Kind | One file | Needs |
| --- | --- | --- |
| Rust, the app (`tests/*.rs`) | `cargo test --test sharing` | PostgreSQL with PostGIS |
| Rust, the maths (`crates/`) | `cargo test -p turlink-core` | Nothing |
| Node (`tests/*.test.mjs`) | `node --test tests/i18n_keys.test.mjs` | Rust and `npm run build:wasm`, for some |
| Components and modules (`tests/components`, `tests/unit`) | `npm run test:components -- tests/unit/zones.test.ts` | `npm run build:wasm` |
| Build size, lazy loading and public manifest (`tests/bundle`) | `npm run test:bundle` | `npm run build` |
| Browser (`tests/browser`) | `npm run test:browser -- --project=app tests/browser/record.spec.ts` | Both builds, Chromium, `psql` |

To run all of a kind: `bin/rust-tests.sh`, `npm test`, `npm run test:components` or `npm run test:browser`. The static
checks are:

```shell
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps --locked
npm run types:check
npm run check                      # npm run check:fix repairs what it can
```

The documentation build checks links as readers see them. Use public items as link targets. A link to a private
function can work in the editor and still be missing from the published reference.

In the Docker stack, `make test` runs the Rust tests. `make check` runs formatting, lint and type checks.
`make verify` and the Rust job in CI also build the documentation.

## Running the suite on the host

A [worktree site](getting-started.md#a-site-for-a-worktree) sets up the test database, `.env.testing` and
dependencies for you. Inside that worktree, use the following commands.

```shell
npx playwright install --only-shell chromium    # once, unless CHROME names a headless shell
make verify
```

The “All checks” test in `tests/ci.test.mjs` runs the workflow’s `jq` command. The app image includes `jq`.
On the host, install it if it is missing (`brew install jq` on macOS).

The full suite needs both `psql` and `pg_dump`. Use PostgreSQL 19 clients with the Docker stack. On macOS,
`brew install libpq` supplies both. `make verify` checks the usual Homebrew locations after your PATH.
For individual checks on a Mac, add the tools to the current shell with
`export PATH="$(brew --prefix libpq)/bin:$PATH"`.

For a manually configured checkout, keep the local `.env` from [Getting started](getting-started.md), run
`npm ci` and give `.env.testing` one `DATABASE_URL` for a [dedicated local test database](#databases).
Run `unset DATABASE_URL TURLINK_URL` in that shell to use the file and the suite’s own browser server.
If its port is taken, choose another one with `TURLINK_TEST_PORT=18149 make verify`.

## Which to run

| You changed | Run |
| --- | --- |
| Who may read a trip | `cargo test --test sharing` |
| The trip API | `cargo test --test api_trips --test trips` |
| A public page | `cargo test --test public_pages --test landing` |
| Signup, username suggestions or the switch to login | `cargo test --test registration`, `npm run test:components -- tests/unit/registration.test.ts tests/components/Account.test.ts`, `account.spec.ts` |
| A text | `cargo test --test locales`, `node --test tests/i18n_keys.test.mjs` |
| A table | `cargo test --test sync_tables --test mcp_role --test required_timestamps` |
| Track maths | `cargo test -p turlink-core`, `node --test tests/core_vs_kart3d.test.mjs` |
| The map screen or the recorder | `npm run test:components -- tests/components/MapScreen.test.ts tests/unit/recorder.test.ts`, `record.spec.ts` |
| Layout | `tidy.spec.ts` and `accessibility.spec.ts` |
| A page, a panel or a dialog | `accessibility-pages.spec.ts` and the spec of that screen, which calls `judge`. [Accessibility](accessibility.md#test-a-screen) says what to try by hand |

To run the layout and motion checks in WebKit, install it alongside Chromium. The browser suite checks
Chromium and WebGL 2 at startup even when you select only WebKit.

```shell
npx playwright install webkit
TURLINK_WEBKIT=1 npm run test:browser -- --project=webkit
```

Try Safari and real phones by hand. Open a file, touch the graph, download and work offline.

## Databases

Every Rust test that starts the app borrows a database, even to read a page. The framework makes numbered copies of the
one in `DATABASE_URL` (`turlink_1`, `turlink_2`), and they stay between runs. Each test runs in a transaction that is
never committed. The role must be able to create databases and the PostGIS extension, as the one in the Docker stack is.
Two checkouts must not share a database name. An `.env.testing` file replaces `.env` for tests.

The browser tests start the release build at `http://localhost:8149` with a throwaway database and drop it afterwards.
To run just the browser suite, build both parts first.

```shell
npx playwright install --only-shell chromium     # once, unless CHROME names a headless shell
npm run build && cargo build --release --locked
npm run test:browser
```

The tests read `DATABASE_URL` from the environment or `.env.testing`. A standalone browser or sync test run can skip
database checks if the URL or `psql` is missing. `make verify` checks for these before starting a build.
**Never point `TURLINK_URL` at a public site.** The specs create accounts on the server at that address.

## Made-up data and no outside services

Make up the tracks for a test (`npm run fixtures` writes ours). The only real walks here are the examples in `gpx/`,
`public/examples/` and `tests/fixtures/review-requests/`, shared on purpose. Forecasts, warnings, radar, imagery and mail are faked, and no test may ask the real service.

## Flaky or broken

When retrying a browser test, name the spec even with `--last-failed`. Without a previous run Playwright ignores that
flag. For a title alone, use `--project=app --grep 'title'` or `--no-deps --grep 'title'` to avoid running dependencies.

Some browser tests measure time, and a busy machine fails them. When a spec fails, run it alone on a quiet machine. If
it fails again, it is a failure. If it passes, say so in the pull request. CI gives a failed browser test one more try
by itself, and keeps the traces of what failed for a week with the run, under Artifacts. It also waits longer than your
machine does before it fails one: its runners draw the maps without a graphics card (`playwright.config.ts`).

CI skips the five heaviest 3D tests, tagged `@slow-3d`, which failed there on time alone. `make verify` runs them. After a
change to the 3D map, run them yourself: `npm run test:browser -- --project=app --grep @slow-3d`. After one that can
slow down the map or the editing of very large tracks, run one of these too. CI has looser limits for some of it, and
without `--no-deps` the whole browser suite runs first.

```shell
npx playwright test tests/browser/big.spec.ts --project=big --no-deps
npx playwright test tests/browser/speed.spec.ts --project=speed --no-deps
```

`TURLINK_BUDGET=report` prints the timings in `speed.spec.ts` and still checks the usual limit.
`TURLINK_BUDGET=strict` checks the tighter [performance budget](performance.md).

If PostgreSQL reports "out of shared memory", try fewer tests at once with `RUST_TEST_THREADS=4` or set
`max_locks_per_transaction=512` on a server of your own.

## Budgets

The size of the main pages, scripts and styles is pinned in tests: a document at what was measured plus about half a per
cent, a script or stylesheet plus ten. A failure asks whether the bytes are worth it. If they are, raise the number and
write the reason in the comment above it.
[Performance](performance.md#the-size-pins) says where each pin is.

## Coverage

The tests must run at least 90 per cent of the lines, in Rust and in the browser code each. CI fails below that, and
[Codecov](https://codecov.io/gh/ekstremedia/turlink) flags pull requests with less than 80 per cent coverage of changed
lines. This is advisory and does not block a merge. Test what can go wrong, and leave a line
uncovered before you write a test that checks nothing.

```shell
npm run test:components -- --coverage       # target/coverage/web/lcov-report/index.html
```

For Rust, install the tools once with `rustup component add llvm-tools-preview` and
`cargo install --locked cargo-llvm-cov`. It builds the tests a second time, which takes about 20 GB in `target/`.

```shell
(   # The brackets keep the settings out of your shell.
    eval "$(cargo llvm-cov show-env --sh)"
    cargo llvm-cov clean --workspace        # or the runs before this one count too
    bin/rust-tests.sh
    cargo llvm-cov report --html            # target/llvm-cov/html/index.html
)
```

## Automated checks

The separate [Contribution check](development-workflow.md#review-and-merge) runs on pull requests and reviews.
Run `node --test tests/ci.test.mjs tests/ci_plan.test.mjs tests/pull_request.test.mjs` when changing either workflow.

Every pull request and every push to `main` starts the pipeline (`.github/workflows/ci.yml`). A new push to a pull
request stops the run of the one before it. On `main` a run finishes, and the newest commit waits for it. It covers any
merges in between. “All checks” passes when every job that the run planned has, except the upload to Codecov. The
dependency job checks advisories, licences, duplicates and sources in `Cargo.lock`. To run it locally, install
`cargo-deny` once with `cargo install --locked cargo-deny@0.22.2` and run `cargo deny check`. This command fetches the
advisory database.

### The full run and the short run

What a pull request changes goes through the full suites once. When a later push only brings the branch up to date with
`main`, the short run is enough. The first job, **Plan**, decides (`bin/ci-plan.mjs`) and gives the reason in the summary
of the run.

| The push | Run |
| --- | --- |
| The first one of a pull request, and any before a run of it has passed | Full |
| Merges `main` without a conflict | Short |
| Merges `main` and keeps the lines of both sides, in any file | Short |
| Changes only `CHANGELOG.md` or `bin/agent/reviewed.json` | Short |
| Anything else, also one line in one file | Full |
| A rebase or another force push that removes the commit that passed | Full |
| Any push to `main` | Full |

**Plan** compares the lines that the branch adds and removes with those of its earlier commits that passed in the same
pull request. Any difference, any new commit with an edit and any error gives the full run. So update a branch by
merging `main`, not by rebasing it.

The short run checks formatting, lint, Rust documentation, dependencies, types, the guide, the four languages and the
release notes, on the branch merged with `main`. It skips the Rust, Node, component, bundle and browser tests. CodeQL is
separate and always scans.

To run everything all the same, first add the label `full-ci`. It starts nothing by itself: then push, or choose
**Re-run all jobs** on the last run. Without the label a rerun of a short run is short again. Use the label when a
resolved conflict changed the order of code, which **Plan** cannot see.

Two pull requests can pass one by one and still fail together. The short run finds that when a type or the build of the
Rust code breaks. When only a test does, the full run on `main` finds it after the merge. So look at `main` after merging.
While it is red, merge only the fix, and deploy nothing.

### Pinned tools

Both CI jobs that use PostGIS pin the same image digest. Update them together after checking the published image.
When changing nextest, verify both Linux archive digests against the release and update the Dockerfile and CI together.
