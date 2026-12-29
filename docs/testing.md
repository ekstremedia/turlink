# Testing

Run the checks that cover your change and name them in the pull request. `make verify` runs everything and takes a
while.

## The kinds of tests

| Kind | One file | Needs |
| --- | --- | --- |
| Rust, the app (`tests/*.rs`) | `cargo test --test sharing` | PostgreSQL with PostGIS |
| Rust, the maths (`crates/`) | `cargo test -p turlink-core` | Nothing |
| Node (`tests/*.test.mjs`) | `node --test tests/i18n_keys.test.mjs` | Rust and `npm run build:wasm`, for some |
| Components and modules (`tests/components`, `tests/unit`) | `npm run test:components -- tests/unit/zones.test.ts` | `npm run build:wasm` |
| Size of the build (`tests/bundle`) | `npm run test:bundle` | `npm run build` |
| Browser (`tests/browser`) | `npm run test:browser -- --project=app tests/browser/record.spec.ts` | Both builds, Chromium, `psql` |

To run all of a kind: `bin/rust-tests.sh`, `npm test`, `npm run test:components` or `npm run test:browser`. The static
checks are:

```shell
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
npm run types:check
npm run check                      # npm run check:fix repairs what it can
```

In the Docker stack, `make test` runs the Rust tests, `make check` the static checks, and
`docker compose exec turlink make verify` everything.

## Which to run

| You changed | Run |
| --- | --- |
| Who may read a trip | `cargo test --test sharing` |
| The trip API | `cargo test --test api_trips --test trips` |
| A public page | `cargo test --test public_pages --test landing` |
| A text | `cargo test --test locales`, `npm test` |
| A table | `cargo test --test sync_tables --test mcp_role --test required_timestamps` |
| Track maths | `cargo test -p turlink-core`, `npm test` |
| The map screen or the recorder | `npm run test:components`, `record.spec.ts` |
| Layout | `tidy.spec.ts` and `accessibility.spec.ts` |

The comment at the top of each test file says what it holds. `TURLINK_WEBKIT=1 npm run test:browser -- --project=webkit`
tries some specs in WebKit. Safari and real phones are tried by hand: open a file, touch the graph, download, and work
offline.

## Databases

Every Rust test that starts the app borrows a database, even to read a page. The framework makes numbered copies of the
one in `DATABASE_URL` (`turlink_1`, `turlink_2`), and they stay between runs. Each test runs in a transaction that is
never committed. The role must be able to create databases and the PostGIS extension, as the one in the Docker stack is.
Two checkouts must not share a database name. An `.env.testing` file replaces `.env` for tests.

The browser tests start the release build at `http://localhost:8149` on a throwaway database, and drop it afterwards:

```shell
npx playwright install --only-shell chromium     # once, or webkit
npm run build && cargo build --release --locked
```

They read `DATABASE_URL` from the environment or `.env.testing`, not from `.env`. Without it or `psql`, the specs that
need an account skip and say why. **Never point `TURLINK_URL` at a public site:** the specs write accounts to whatever
they are pointed at.

## Made-up data and no outside services

Make up the tracks for a test (`npm run fixtures` writes ours). The only real walks here are the examples in `gpx/` and `public/examples/`,
shared on purpose. Forecasts, warnings, radar, imagery and mail are faked, and no test may ask the real service.

## Flaky or broken

Some browser tests measure time, and a busy machine fails them. When a spec fails, run it alone on a quiet machine. If
it fails again, it is a failure. If it passes, say so in the pull request.

`TURLINK_BUDGET=report` prints the speed numbers without judging them. "Out of shared memory" from PostgreSQL means too
many tests at once: set `RUST_TEST_THREADS=4`, or `max_locks_per_transaction=512` on a server of your own.

## Budgets

The size of the main pages, scripts and styles is pinned in tests, at what was measured plus about half a per cent. A
failure asks whether the bytes are worth it. If they are, raise the number and write the reason in the comment above it.
[Performance](performance.md#the-size-pins) says where each pin is.

## Automated checks

A pull request runs them (`.github/workflows/ci.yml`) once a maintainer adds the label `ci`, and again at each push
while it has the label.
