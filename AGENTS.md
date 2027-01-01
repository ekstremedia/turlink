# Working on TurLink

The rules for every change, for people and for coding agents. TurLink finds trails, records walks, shares them live and
opens GPX files. One Rust program serves the website and the JSON API that the mobile apps use.

New here? [Getting started](docs/getting-started.md) gives you a running site and [Architecture](docs/architecture.md)
shows how the parts fit.

Follow the [contribution workflow](docs/development-workflow.md) from setup through review and merge.
Read the applicable directory rules before editing. No contributor needs personal agent tools.

## Starting a task

1. Run `make context`. It shows the branch, the changes and the other worktrees, and says so if this checkout is not one
   to develop in.
2. Give each task its own branch and worktree. `make worktree name=gpx-preview` makes both, with a site and databases of
   its own. Leave other people's branches, sites and changes alone.
3. Working on an issue? Mark it `in-progress` before you write code, and `pr-ready` when the pull request is ready. If it
   already has either label, stop and ask. [Show who has an issue](docs/development-workflow.md#show-who-has-an-issue)
   has the commands.
4. See your changes on that site without needless builds. `make dev` shows Vue, TypeScript and CSS at once: leave it
   running in the background while you work, and stop it when you are done. After a change in Rust or `lang/`, run
   `make site`, which builds only what changed and restarts the site. After one in `crates/`, start `make dev` again.
   Finish with `make site`, so that the site shows what you built. `make site-reset` empties the site's database and
   fills it again, only on a site you made.
5. Look for what exists before you write something new. The project's [MCP server](docs/agent-tools.md) finds code by
   subject, names the tests for a change and lists the commands.
6. Never put a real track, position, share link, token or `.env` in a commit, an issue, a screenshot or a test. Make up
   the data. The approved example walks in `gpx/`, `public/examples/` and `tests/fixtures/review-requests/` may stay.
   Use synthetic tracks for tests.

## The bar for every change

- **Reusable components.** When screens share an interaction, reuse the existing component. Extract common behaviour
  when a second use appears, and pass the differences through props, slots or events.

- **Fast.** Choose the design that does the least work per request, and measure it.
- **Clean.** Follow the framework and the files beside yours. Clear names, short functions, no abstraction before its
  second use.
- **Usable by everybody.** The website meets the 48 Norwegian requirements for accessibility (WCAG 2.1 A and AA) and the
  new ones in WCAG 2.2. Plan every new feature for a keyboard, a screen reader, large text and a narrow window from the
  start, and try it that way before you call it done. [Accessibility](docs/accessibility.md) has the checklist, and the
  table to correct in the same change.
- **Explained.** Every module and public item has a doc comment that says what it is for. Comments inside the code say
  why.
- **Tested.** Behaviour comes with tests in the same change: success, refusal and the edges. A bug fix starts with a
  test that fails.

## Rules that always hold

- **Only `TripPolicy` decides who may read a trip** (`src/models/trip.rs`), never a handler. A trip that nobody shared
  with you is a `404`, for an administrator too.
- **`trip_lines` and `trip_cells` are the owner's uncut data** and are read for the owner alone. Everybody else gets
  `trip_cuts` and `trip_cut_cells`.
- **Hidden zones never leave the device.** Points inside one are cut before they are queued, and once more before they
  are sent.
- **A browser is signed in through `Browser::sign_in`**, never `Auth::login` alone. It refuses a banned account. Public
  reads and everything we send leave banned accounts out. Only friends keep the finished trips shared with them.
- **Pages load nothing from other hosts:** no CDN, no font service, no analytics. The satellite layer is the one
  exception, and only after both the site and the person have switched it on.
- **No test and no browser run asks an outside service.** Weather, warnings, radar, imagery and mail are faked.

## Framework

The server uses [Laravel for Rust](https://laravel.com/rust) 0.7. Its API is neither Laravel's in PHP nor that of
another Rust framework, so look it up: the skills in `.agents/skills/` find the documentation of the installed version.

- Handlers use the standard actions: `index`, `show`, `create`, `store`, `edit`, `update` and `destroy`. Something that
  fits none of them is a small resource of its own. Live sharing and route reviews are the exception: their steps have
  names of their own, such as `renew`, `withdraw` and `decide`.
- Settings are read from `.env` in `src/config/`. A new one goes in `.env.example`.
- Migrations only go forward. A new table has `NOT NULL` timestamps and a line in `bin/sync-tables.txt`. Tests check
  both.
- Maths about tracks belongs in `crates/turlink-core`, once. It depends on nothing in this repository and also runs in
  the browser as WebAssembly.
- Some packages are held back on purpose. [Dependencies](CONTRIBUTING.md#dependencies) says which and why.

## Texts and languages

Every visible text is a key in `lang/nb.json`, `nn.json`, `en.json` and `es.json`. Bokmål is the source, and all four
change together. The server reads them with `Locale::t`, a component with `useI18n()`, and a page sends only the
prefixes it uses. The language is part of the address. The files are compiled into the program, so a new text needs a
build.

## Pages

- **The same for everyone:** a route in `src/routes/pages.rs`, without session or cookie, with an ETag. A page that
  hardly moves is a server-rendered view in `resources/views/` with its style inline.
- **Needs a person or a form:** a route in `src/routes/web.rs`, as an Inertia page.
- **Public or not is a decision.** A public page is listed in `PublicPage` (`src/support/public_pages.rs`), which gives
  it title, description, languages and a place in the sitemap. Any other page is listed in `tests/public_pages.rs` with
  the reason. See [Being found](docs/seo.md).

## Sources and licences

When adding, replacing or removing a map layer, dataset, service, tool, library or borrowed asset, update
[Behind TurLink](docs/sources.md) in the same change. Edit [the shared list](resources/sources.json) and all four
language files. List only what TurLink actually uses. Check the code or deployment records and leave out supported
alternatives. Say what each item is, where TurLink uses it and link to the original source, credit and terms. Keep
fragment IDs stable across languages and releases. A link from the app uses the localised path, such as `/en/kilder#yr`.
Keep [the notices](THIRD_PARTY_NOTICES.md), on-map credits and the README summary accurate too.

Run `npm run sources` to regenerate the English guide and `node --test tests/sources.test.mjs tests/i18n_keys.test.mjs`
to check it. Small supporting packages belong in the generated dependency list. Give each user-facing technology its
own explanation on the public page.

## Performance

Read [Performance](docs/performance.md) before you add a page, a widget, a query or a fetch.

- A query in a request has an index that serves it. Check with `EXPLAIN ANALYZE`, and measure over HTTP as well.
- Send only the fields the page uses. No query in a loop.
- The size of the main pages is pinned in tests. A larger number is a decision, with its reason beside it.
- The map, the trip view and the WebAssembly core load when they are needed, never with the page.

## Checks

**The pipeline runs the full suites, not you.** They run once for what a pull request changes, and nothing merges until
they pass. Nobody should sit and wait for the same tests on their own machine. [Testing](docs/testing.md) says what each
check needs.

- **Run locally:** the tests you wrote, the test files that cover your changes, and the relevant static checks. Start
  with `check_plan` from [the project tools](docs/agent-tools.md) when available, or use [Testing](docs/testing.md#which-to-run).
- **Also locally, when you change what they cover:** the tests the pipeline skips or loosens because it has no graphics
  card. For the 3D map: `npx playwright test --project=app --grep @slow-3d`. For the speed of the map or of very large
  tracks: `npx playwright test tests/browser/big.spec.ts --project=big --no-deps`, and `speed` likewise. Without `--no-deps`
  the whole browser suite runs first.
- **Leave to the pipeline:** everything else. Do not repeat a full suite after each step or before a push. Say in the pull
  request what you left to it. When it fails, run only the failing test locally.

The commands that start a whole suite stop Claude Code, Codex and Antigravity, and say what to run instead. Do not look
for a way around it, such as a plain `cargo test` without a name. Use `TURLINK_FULL_SUITE=1 make verify` only when the
person you work for explicitly asks for the full suite on this machine. A CI outage does not change that.

```shell
cargo fmt --all && cargo clippy --workspace --all-targets -- -D warnings
cargo test --test api_trips        # one file of Rust tests
npx vp test run tests/unit/zones.test.ts    # one file of component or unit tests
npm run types:check && npm run check
```

Before pushing, review the whole diff. Never weaken a check to make it pass.
For visible changes, inspect the actual desktop and phone layouts in both themes. Record results, skipped checks and
risks in the [pull request template](.github/pull_request_template.md). The owner approves every pull request but
their own.

Never turn on auto-merge when you open a pull request. Only when the owner says that this one may merge, turn it
on, let the pipeline finish the checks and confirm the merge. Keep deployment separate.

## Release notes

A change gets a line in [`CHANGELOG.md`](CHANGELOG.md). If people will notice it, it also gets a short note in the four
languages, which they can read once it is released. See [Release notes](docs/changelog.md).

## Where the rest is

Read the file before you change what it is about.

| Subject | File |
| --- | --- |
| Accounts, signing in, trips, shares, friends | [`src/AGENTS.md`](src/AGENTS.md) |
| Styles, components, motion | [`resources/AGENTS.md`](resources/AGENTS.md) |
| The administrators' pages | [`src/http/handlers/admin/AGENTS.md`](src/http/handlers/admin/AGENTS.md) |
| How a screen should look and behave | [`docs/design.md`](docs/design.md) |
| What makes a screen usable by everybody, and how to test it | [`docs/accessibility.md`](docs/accessibility.md) |
| What the map and the recorder must do | [`docs/map-screen.md`](docs/map-screen.md) |
| How to keep routes, tracks and the heatmap light | [`docs/map-lines.md`](docs/map-lines.md) |
| How the map in the browser is built | [`docs/web-map.md`](docs/web-map.md) |
| The API | [`docs/app-api.md`](docs/app-api.md) |
| Privacy | [`docs/privacy.md`](docs/privacy.md) |
| Everything else | [`docs/README.md`](docs/README.md) |
