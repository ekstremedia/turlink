# Keeping TurLink fast

TurLink is used outdoors, on a phone, often with a slow connection, so speed comes first. Read this before you add a
page, a widget, a query or a fetch.

## Targets

For a release build on an emulated mid-range phone with a slow connection ([How to measure](#how-to-measure)). LCP is
the time until the largest thing on the screen is painted.

| What | Target | Last measured |
| --- | --- | --- |
| LCP, front page, first visit | under 1 s | 0.9 s |
| LCP, Log in, first visit | under 1 s | 1.4 s, missed |
| LCP, `/kart`, first visit | under 2 s | 3.7 s, missed |
| The base map is drawn, later visit | under 1 s | 0.9 s |
| From a press to something visible | under 100 ms | 23 to 79 ms for finder, menu and layers |
| Layout shift (CLS) and blocked main thread (TBT), `/kart` | 0.001 and 60 ms | 0 and 61 ms |
| The server's own time | page 5 ms, other reads 100 ms | met, except a heatmap of thousands of trips |

## Before something new ships

1. Can the server draw the page (`resources/views/`)? If it is the same for everybody, its route goes in
   `src/routes/pages.rs`: no session, no cookie, an ETag.
2. What does it add before the first paint? Load the rest on demand, and ahead only at a sign that it is wanted.
3. Does it ask another host for anything? Only the [Satellite layer](map-tiles.md) may.
4. Does a second visit fetch only what changed?
5. Does a press answer within 100 ms, also when the data is not there yet?
6. Does an index serve each query when the table has thousands of rows? Is it one query, not one per row?
7. Does the answer hold only the fields that are used?
8. Do the size pins hold, and is the gain or the cost measured before and after?

## The size pins

Tests catch growth without telemetry. A pin on what the server writes is usually the measured size plus 0.5 %.
Built files get 10 %, so that only a jump fails: their compressed size moves with the names of the files and with the
version of Node. The [bundle tests](../tests/bundle/gpx.test.mjs) set the limits for JavaScript before a file opens on
`/rediger-kart` and before the map itself loads on `/kart`. They measure raw, gzip and Brotli sizes.

| What is pinned | Where |
| --- | --- |
| The front page and its three inline scripts | `tests/landing.rs` |
| `/om`, `/teknologi` | `tests/public_pages.rs`, `tests/tech_stack.rs` |
| `/rediger-kart`, `/kart` and the trip pages | `tests/gpx.rs`, `tests/map.rs`, `tests/trip_pages.rs` |
| JSON answers | The route's own tests, like `tests/weather_rain.rs` |
| Scripts, stylesheets, workers, the WebAssembly core | `tests/bundle/gpx.test.mjs` |
| From a press on the example trip to a usable preview | `tests/browser/speed.spec.ts` |
| Edits of a trip of 100,000 points | `tests/browser/big.spec.ts` |

```shell
cargo test --test landing the_page_stays_small
npm run build && npm run test:bundle
TURLINK_BUDGET=strict npx playwright test tests/browser/speed.spec.ts --project=speed --no-deps
```

The speed test allows three times its pin, so that a busy machine does not fail it. `strict` holds the pin itself.
Without `--no-deps` the whole browser suite runs first.

When a pin fails:

1. Find what came in. Often it is a static import that should be dynamic, or a module that two chunks now share. Build
   the branch you started from and compare.
2. Load it on demand, or make it smaller.
3. If people need it at once, raise the pin to the new measure plus its room, and say in the comment above it what was
   added. The gzip size of one file differs by up to 0.8 % between Node versions: pin the larger.

## What we learned

### Loading a page

- **The wait is the network and the JavaScript, not the server.** Rust answers a page in 1 to 5 ms. A page drawn by Vue
  waits for about 100 kB of shared script, so a page that is mostly text is a server-rendered view.
- **A Vue page can have its first words in the HTML.** `/rediger-kart` does (`opening` in `resources/views/app.html`). Its first
  paint went from 2.3 to 0.9 s, for 0.6 kB.
- **Find out what the largest paint is.** On the front page it is the photograph. A narrower one for phones, and WOFF2
  fonts, took the page from 199 to 90 kB. On `/kart` it is the credits' text, so time the base map as well.
- **A text that changes later can become the largest paint.** Chrome counts an element when its text is first painted. A
  new element for each word in the front page's heading moved LCP from 0.4 to 4.1 s. Now two elements take turns. The
  waiting one has opacity .001, because at 0 it does not count as painted.
- **Fetch ahead at the sign of a press, not with the page.** Fetched when its menu opened, the share sheet answered a
  press in 32 ms instead of 580. Ask `mayFetchAhead` first (`resources/js/record/ahead.ts`): it respects data saver.
- **Collect version information at build time.** `/teknologi` uses recorded dependency and app versions plus a
  local release record. Opening the page never probes the host, database or cache for installed versions.
- **Every page pays for what the shared script imports.** Vue's `<Transition>` adds some 8 kB, `<Teleport>` 3 to 5 kB
  and `v-model` on a text field 0.8 kB. Use `resources/css/motion.css`, a `popover`, and `:value` with `@input`.

### Caching

- **Check that a cache is used, not only that its headers are right.** The tile archives could be kept for a year, but
  Chrome kept none of the byte ranges of one address that were asked for at once, and every visit fetched 600 kB again.
  Ranges now have addresses of their own (`LaneSource` in `resources/js/map/protocols.ts`). How long other files are
  kept is decided in `src/http/middleware/public_files.rs`. Compression is left to the proxy in front of the
  application.
- **A request can reveal a location.** Even with a private lane number, byte ranges and response sizes can
  identify a tile. Measure with synthetic data and [keep request details out of logs](self-hosting.md#the-proxy).

### The map

Follow [the rules for route lines](map-lines.md) when changing the heatmap, My tracks, published routes
or Turrutebasen. Browsing uses simplified lines. Only the selection needs a detailed line.

- **Ask first for what is wanted first.** The hillshade and the contours wait for the base map. On a first visit it is
  drawn after 6.3 s instead of 8.1.
- **Do not send the map what it already has.** Compare before `setData`. Playing a trip sent the unchanged line ten
  times a second, and cost 200 ms of main thread in 5 s instead of 85.
- **Rule out many at once before you compare one by one.** A route of 47,000 points against the warned areas took 618 ms
  on a slowed processor, and 44 with a box round every 32 segments (`resources/js/warnings/applies.ts`).
- **Move by `opacity`, `translate` and `scale`.** A size that changes is laid out at every frame.
- **When two things load side by side, try both orders.** People's own trips were missing when the map started last.

### The server and the database

- **Let PostgreSQL plan each query for its own values** (`plan_cache_mode` in `src/config/database.rs`). Each map view
  is another box, and the generic plan it changes to after five runs took 200 ms instead of 7.
- **Do not join a set-returning function to a large table.** The planner expects one row from it. The heatmap took 7 s
  until the keys were read first (`readable_keys` in `src/models/trip_cut.rs`).
- **Store what every opening would work out.** That took the preview of the largest marked route from 83 to 10 ms. The
  statistics add up stored hours (`trip_hours`), so an account with 5,000 walks gets five years in 34 ms.
- **Bound the work on long tracks.** After 32 nested splits, the [line simplifier](../crates/turlink-core/src/simplify.rs)
  halves each remaining stretch and still checks its maximum error. A point is examined at most
  `32 + ceil(log2(n))` times in a segment of `n` points. The regression test counts distance checks.
- **Keep heavy counting off a request's thread** with `task::spawn_blocking`. The cells of a heatmap take up to 28 ms,
  in which that thread answers nobody else.

### Heatmap with 2,500 walks

We compared the cell and line responses of `GET trips/heat` at zoom 13 in a half-degree box. For each
shape the table gives the median of seven alternating local HTTP reads through the end of the body, with
a release server, a synthetic account and a busy development machine. The sizes use gzip on the JSON.
These are comparisons on one host. They exclude map drawing and mobile network time.

| 2,500 walks, 81 points each | Cells | Lines | Cells, gzip | Lines, gzip |
| --- | ---: | ---: | ---: | ---: |
| Different winding paths | 774 ms | 623 ms | 7 KB | 1,110 KB |
| 100 paths, 25 walks on each | 638 ms | 227 ms | 2 KB | 139 KB |

Each path runs 0.036 degrees east with a sinusoidal bend, the next starting 0.00008 degrees farther
north. We filled all five cell levels from the paths. With the whole account in view, PostgreSQL chose a
hash join and read all 2,500 lines in 29 ms including the sort and GeoJSON conversion (`EXPLAIN ANALYZE`).
Grouping repeated geometry keeps all the walk summaries at the cost of one drawing per path. On the
distinct paths, averaging density over short stretches reduced 305,404 coloured parts to 80,233.

We repeated the same seven-read comparison on a quieter machine when rounding corners. The server
counts on the original geometry, then adds two points in place of a shallow bend or five for a sharp one.
It keeps straight stretches, small deviations and isolated vertices unchanged. A colour change can add a
shared midpoint. The number of coloured parts stayed at 80,233 for the different paths.

| 2,500 walks | Straight segments | Rounded bends | Before, gzip | After, gzip |
| --- | ---: | ---: | ---: | ---: |
| Different winding paths | 159 ms | 175 ms | 1,110 KB | 1,396 KB |
| 100 paths, 25 walks on each | 41 ms | 42 ms | 139 KB | 146 KB |

The corresponding cell reads took 239 ms and 229 ms in the run with rounded bends.
The lines carry much more data than the old counts. On a slow connection the first download can take
longer. Reuse the same response when zooming within the saved region and when toggling My tracks.
Pointing, choosing and paging through the list need no further heat requests.

## Tried and dropped

Neither of these gained more than the spread of the measurements: a preload of `/map/outdoor.json`, and Vue without the
Options API (1.5 kB less, but Inertia needs it).

## How to measure

Use a release build with made-up accounts and trips, never somebody's real walk.

### A page

Playwright's headless Chromium at 412 × 823 with a device scale of 2.625 and the processor slowed four times, through a
local HTTPS proxy with HTTP/2, Brotli 5, 150 ms for each request and 1.6 Mbit/s in all. The repository has no script for
this. Load the old and the new build in turn, at least five times cold and five times warm, and note the median, the
lowest and the highest. A change made only for speed stays only if it gains more than that spread. On a busy machine,
count instead of timing: requests, bytes, renders, `setData` calls.

None of this tells how a real phone, Safari or Firefox feels.

### A query

Fill the table with thousands of synthetic rows. In `psql`, run `SET plan_cache_mode = 'force_custom_plan'`, as the
application does, and then `EXPLAIN (ANALYZE, BUFFERS)`. Measure over HTTP too: a prepared statement is not planned the
way a typed one is. A test can hold a plan to its index, as `tests/favourites.rs` does.
