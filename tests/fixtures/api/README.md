# API response fixtures

The files in `tests/fixtures/api/` are JSON response bodies from the TurLink HTTP tests. Read them directly in
website, Android and iPhone tests. The status is in the table so the JSON can go straight to the client's reader.
The accounts, walks and coordinates are made up. No share code or token is stored here.

| File | Request | Status | What to check |
| --- | --- | --- | --- |
| [heat-lines.json](heat-lines.json) | `GET /api/trips/heat?lines=1&bbox=…&z=12` | 200 | Two walks share a curved trail with a gap. Both walks and both parts survive at each zoom. |
| [shared-list-empty.json](shared-list-empty.json) | `GET /api/trips/shared` | 200 | A new trip stays in the list even when the hidden ends leave no visible start, end or bounds. |
| [shared-link-empty.json](shared-link-empty.json) | `GET /api/shared/{code}` | 200 | The same trip opens by link with no points and no GPX download. |
| [register-terms.json](register-terms.json) | `POST /api/auth/register` | 422 | Published terms require acceptance. The error belongs to `terms_version`. |
| [upload-conflict.json](upload-conflict.json) | `POST /api/trips/{uuid}/points` | 409 | A late batch gets the reason, the next sequence number and the current upload epoch. |
| [walker-map.json](walker-map.json) | `GET /api/routes/walkers` | 200 | The approved line and card facts match the search result without sending a map area. |
| [walker-search.json](walker-search.json) | `POST /api/routes/search` | 200 | A walker's route has its own `community_revision` and `walker_path`. |
| [walker-preview.json](walker-preview.json) | `GET /api/routes/{id}?revision=17` | 200 | The result covers the whole route, with the same ID and revision as in the search, and links to its reading page. |

The Rust tests check the status and compare the whole parsed JSON body, including which fields are absent.
The sharing test sets the application clock. It replaces the trip UUID after checking it in both responses.
The community test checks the generated route ID and revision before replacing them in the map, search and preview.
The catalogue revision and the walker's revision have separate meanings.

## Replay the checks

From the website checkout, use the [local test setup](../../../docs/testing.md) with a disposable test database.
The default Rust run reads the checked-in files and fails on any difference.

```sh
cargo test --test api_trips --test sharing --test community --test registration --test old_trips -- \
    heat_lines_keep_the_same_shape_and_counts_at_every_zoom \
    a_fenced_checkpoint_rejects_late_batches \
    a_trip_too_short_to_show_anything_after_the_cut_answers_an_empty_track \
    a_walkers_route_in_the_shared_api_answers \
    acceptance_belongs_to_the_published_terms_and_the_language_shown
npm run test:components -- tests/unit/api-answers.test.ts tests/unit/route-walkers.test.ts tests/components/Account.test.ts --maxWorkers=1
```

The website checks the heatmap, the shared list and link readers, the route map, search and preview readers and the upload test
server. The registration form takes the first message for each field, as Inertia does. The apps can read the
same files from a local checkout of the website. If an app keeps copies, compare them with these files in its
local checks and fail on a missing or changed file.

## Refresh after an intentional API change

Review the handler change with the client readers first. To write fresh files from the synthetic HTTP tests,
prefix only the `cargo test` command above with `TURLINK_WRITE_ANSWERS=1`. Inspect `git diff -- tests/fixtures/api`,
check that no credentials or personal data were added, then replay both commands with the variable unset.
Commit the changed files and their tests together. The shared comparison helper is
[`tests/support/answers.rs`](../../support/answers.rs).
