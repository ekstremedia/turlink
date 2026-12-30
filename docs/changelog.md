# Release notes

TurLink keeps two lists of what has changed:

- [`CHANGELOG.md`](../CHANGELOG.md) is for developers: what changed and why.
- **What's new** is for the people who use TurLink. The website shows it at `/oppdateringer`, and the apps read the same
  list from [`GET /api/changelog/{locale}`](app-api.md#whats-new). It holds only what has been released to everybody,
  never a merge, a test build or a feature that is switched off.

## Add a note

1. Write a line under "Unreleased" in `CHANGELOG.md`.
2. If a person will notice the change, add a text `changelog.note.<name>` to all four files in `lang/`. One short
   sentence on what they can do now, or what works again. No issue numbers, names, links or technical terms.
3. Add the key to `web` in `resources/changelog.json`.

The note stays hidden until a release publishes it. Several small fixes can share one note, and a change that nobody
sees needs none.

```shell
node --test tests/changelog.test.mjs tests/i18n_keys.test.mjs
cargo test --test public_pages --test locales
```

## How a note is published

`resources/changelog.json` has two lists:

| List | What it holds |
| --- | --- |
| `web` | Keys that wait for a release of the website, or were published by a recent one |
| `published` | Whole releases: `channel` (`web`, `google-play` or `app-store`), `date`, `version` and `notes` |

After a release, `bin/release.sh` runs `bin/publish-changelog.mjs`. It gives each new key in `web` the tag of that
release, and writes key and tag to `storage/app/changelog.json` on the server. A key keeps its first tag, so the step
can be repeated. Keep that file between releases. If the step fails, the release still stands: run `bin/release.sh`
again on the same commit.

A later change moves the published keys from `web` to an entry in `published` with the tag and date they got. A release
of an app is added there by hand, once the store offers it to everybody.
