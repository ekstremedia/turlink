# Contributing

Thank you for wanting to help. This page says how to report something and how a change gets in.

## Keep real walks out

A GPS track shows where somebody lives and when they are away. Never put a real track, position, share link or
screenshot of a real walk in an issue, a pull request or a test. Make one up. `tests/fixtures/gpx/` has made-up files to
start from. The existing examples in `gpx/` and `public/examples/` were shared on purpose.

## Reporting a bug or an idea

Search [the issues](https://github.com/ekstremedia/turlink/issues) first, then
[choose a form](https://github.com/ekstremedia/turlink/issues/new/choose). File one issue here and name the
platforms affected, including Android or iOS. English is best and Norwegian is fine.
Report security and privacy problems in private as [SECURITY.md](SECURITY.md) explains.

For a small first contribution, see the
[good first issues](https://github.com/ekstremedia/turlink/contribute). The [code of conduct](CODE_OF_CONDUCT.md)
applies to reports, discussions and reviews.

## Changing something

Follow the [contribution workflow](docs/development-workflow.md) for fork setup, visual checks, review
and merge. The same checks apply to every contributor and coding agent. No personal plugins are required.

1. Open an issue first for anything bigger than a small fix, so that nobody builds something that cannot be merged.
2. Get the site running with [Getting started](docs/getting-started.md), and read [AGENTS.md](AGENTS.md). It has the
   rules for the code, for people as much as for coding agents.
3. Make a branch from `main`, with one thing in each pull request. `make worktree name=<name>` gives the branch a
   directory and a site of its own.
4. Write tests in the same change. A bug fix starts with a test that fails.
5. Run the checks that cover the change. [Testing](docs/testing.md) says which.
6. Open the pull request, and say what you ran, what you did not run, and what you looked at yourself.

The checks start by themselves, and a new push stops those of the one before it. An update from `main` alone gets
[a short run](docs/testing.md#the-full-run-and-the-short-run). For your first pull request a maintainer starts them.
Every pull request needs passing “All checks” and “Contribution” checks, a current branch and resolved conversations. The
repository owner approves every pull request but their own. TurLink has one maintainer so far, so nobody else can
approve those.

### Reviewing a pull request

Read the diff before you run anything. A Makefile, build script or agent registration can execute code from the
branch. Run untrusted changes in a disposable environment with made-up data, no credentials and no access to
your Docker socket or local databases. A [worktree](docs/getting-started.md#a-site-for-a-worktree) shares the
machine and its services. Keep `with=account` for trusted local branches only.

Extra maintainer commands are optional. Make loads an additional makefile only when you set
`TURLINK_MAINTAINER_MK`. Pass it the absolute path to a file you trust for that invocation, for example
`make TURLINK_MAINTAINER_MK="$HOME/.config/turlink/maintainer.mk" help`. Normal development needs no such file.

## What we look for

[AGENTS.md](AGENTS.md) has the full bar. These are what a review most often asks about:

- **Fast.** Speed is the first requirement. Measure a page or a query that could get slower, and give the numbers.
- **Private.** Nothing new leaves the device or reaches another person without the owner's choice. Read
  [Privacy](docs/privacy.md) before you change what is stored, sent or shared.
- **Clear.** Code, comments and commits are in English. A comment says why, not what.
- **In four languages.** Every visible text is a key in all four files in `lang/`. Bokmål is the source.

You do not have to know all four languages. Write what you can, and say in the pull request which texts need a
translator. Corrections to the Nynorsk and Spanish are very welcome, because no native speaker has proofread them yet.
Their labels inside the 3D map are in `resources/js/map/strings.ts`.

## Changes that need something extra

| You change | Do this too |
| --- | --- |
| A table | Add a migration, never edit an old one. Say in `bin/sync-tables.txt` whether the table goes along when an account is copied to another machine, and in `deployment/postgres/mcp-role.sql` whether coding agents may read it. Tests fail until both are there |
| An address under `/api` | Update [the API](docs/app-api.md) and check the [shared response fixtures](tests/fixtures/api/README.md). Installed apps still read the old fields, so keep their names and types |
| What the map or the recorder does | Update [the map's rules](docs/map-screen.md), which the apps follow too |
| Something people will notice | Write a short note for them. See [Release notes](docs/changelog.md) |
| A map layer, data source, service, asset or dependency | Follow [Sources and licences](AGENTS.md#sources-and-licences) and regenerate [Behind TurLink](docs/sources.md) with `npm run sources` |
| A new page | Decide whether it is public. See [Being found](docs/seo.md) |
| Anything, before you send it | Run `npm run test:guide`. If it names a file you changed, see [Agent tools](docs/agent-tools.md#keeping-the-guide-current) |

## Dependencies

Dependabot checks for routine updates monthly. Security fixes can arrive sooner. Review the exact pins below
individually. For a PostgreSQL major upgrade, check the extensions in `docker/postgres/Dockerfile` and the
client tools in CI together.

Explain the need for each new dependency in the pull request. A page may not load anything from another host, and what
`crates/turlink-core` depends on is downloaded by every browser that runs it.

Permissive licences and MPL-2.0 are accepted. GPL, AGPL and LGPL are not, unless the maintainer has agreed first.
`deny.toml` checks the Rust crates:

```shell
cargo install --locked cargo-deny@0.22.2
cargo deny check
```

These versions are held back on purpose:

- `vue` is an exact release candidate of 3.6, for Vapor.
- TypeScript stays on 5.9 until `vue-tsc` supports a newer one.
- [`kart3d`](https://github.com/ekstremedia/kart3d) is an exact version, because its interface may change between any
  two.
- [`laravel-yr`](docs/weather.md#tests-and-updates) stays on the reviewed commit of v0.5.0 for compatibility
  with Laravel for Rust. Keep `laravel-rust-cache` on the same release series as `laravel-rust`. The share-code
  limiter uses its reservation and refund operations.

## Licence of what you send

TurLink is under the [MIT licence](LICENSE), and what you send is shared under the same. If you borrow code, data or
pictures, say where they come from and which licence they have.
