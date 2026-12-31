# Map tiles

TurLink draws its map from files it serves itself: a base map and a terrain model, each one large
[PMTiles](https://github.com/protomaps/PMTiles) archive, and a style with its fonts and icons. No page asks another
host for map data, except for the optional [satellite layer](#the-satellite-layer).

The two archives are too big for git, so a new clone has no map. Use the small test tiles, or build the real ones.

| File | What it holds | Size |
| --- | --- | --- |
| `basemap-<YYYY-MM>.pmtiles` | Vector tiles: the world at zoom 0 to 6, Norway at 7 to 14 | 1.8 GB |
| `terrain-<YYYY-MM>.pmtiles` | Heights: the world at zoom 0 to 6, Norway at 7 to 12 | 3.4 GB |
| `tests/fixtures/tiles/` | Real tiles for a box of about 10 km, in git | 2.5 MB |
| `public/map/` | Two styles, label fonts and icons, in git | 1.5 MB |

## See a map without building one

Set `TILES_PATH=tests/fixtures/tiles`, as in [Getting started](getting-started.md#the-map). The test tiles cover 8.64 to
8.82° E and 61.47 to 61.56° N, by the lake Gjende in Jotunheimen. Elsewhere the map is empty close up, also around the
example trip at `/rediger-kart`. Open `tests/fixtures/gpx/jotunheimen.gpx` there instead, an invented walk inside the box.

The real files have the same names, and browsers keep them for a year. Clear the site's data when you switch.

## Build the real tiles

```shell
make tiles TILES_ARGS='--version 2026-12 --dry-run'   # show the plan
make tiles TILES_ARGS='--version 2026-12'             # build into storage/tiles
```

Use the version in `TILES_VERSION` in `resources/map/style.mjs`, because the style names its files. Without
`--version` the script uses the current month.

You need Java 21 or newer with 8 GB of memory, curl, unzip, and about 10 GB of scratch space beside the 5 GB result.
The scratch files are in `.cache` in the tiles directory and can be deleted afterwards. On a laptop with 12 cores the
build takes about five minutes once the sources are downloaded. `bin/build-tiles.sh --help` lists the options.

- The build writes to `TILES_PATH`, or `storage/tiles` without it. If `.env` has it set to the test tiles, take that
  line out first.
- Never replace a published file: browsers would mix old and new bytes. The script stops if the file exists, and
  `--replace` is for a file nobody has downloaded.
- Each build takes the newest data. `build-<version>.log` beside the archives has the dates.
- `--terrain-maxzoom 11` gives a quarter of the size, but the heights for drawn routes and weather forecasts are read
  at zoom 12 and would be missing.

## Where the data comes from

| Source | Gives | Licence |
| --- | --- | --- |
| OpenStreetMap, through Geofabrik | Roads, tracks, huts, peaks, water, places | ODbL 1.0 |
| OpenMapTiles schema | The layers and fields in the tiles | CC BY 4.0 (design), BSD-3-Clause (code) |
| Natural Earth | Coast, countries and big cities at low zoom | Public domain |
| Mapterhorn | Terrain, collected from national sources and Copernicus | Each source's own, CC BY 4.0 for Norway |
| Noto Sans, through OpenMapTiles | Label fonts | SIL OFL 1.1 |

Our base map is offered under the ODbL too. The icons are our own. The map must always show the credits in
`ATTRIBUTION` in `resources/map/style.mjs`. The full notices are in
[`tests/fixtures/tiles/NOTICE`](../tests/fixtures/tiles/NOTICE). Tests check both.

## What is in the style

`npm run map` writes `outdoor.json`, `satellite.json` and the icons from `resources/map/`. Change the generator, never
the JSON: a test compares them. The mobile apps load the same two styles from the site.

The browser fetches the style without cookies, redirects or a referrer. Before creating the map it checks the
archives, glyphs, sprite and credits and refuses extra sources. Archive range requests also omit cookies. Keep the
tile host on this site and serve the files directly, without redirects.

- OpenStreetMap's footpaths are in the tiles but not drawn, because they look like a planned route on top of the map.
  Marked trails come from the [route catalogue](route-catalogue.md).
- Contour lines are not in the tiles, where they would take hundreds of gigabytes. The browser draws them from the
  terrain, from zoom 10 (`resources/js/map/contours.ts`).
- Labels show the local name. The tiles also hold names in Bokmål, Nynorsk, English and Spanish, and the map in the GPX
  tool uses the page's language.
- The fonts cover Latin, Cyrillic (for Svalbard) and punctuation. For other characters, add their range to
  `GLYPH_RANGES` in `bin/build-tiles.sh` and run its `glyphs` step.

How the page uses the style is in [The map in the browser](web-map.md).

## The satellite layer

Esri World Imagery with our tracks, huts, peaks and names on top. It needs two permissions:

1. **The operator's.** `SATELLITE_ENABLED` is off by default. Read Esri's terms before you switch it on: licence,
   credit, caching and what happens to visitors' data. This project has not cleared them for you.
2. **Each visitor's.** The layer chooser explains that Esri receives the IP address and sees which areas are viewed.
   Opening the chooser makes no request to Esri. Pressing Satellite grants permission and switches the map in one
   step. The browser remembers permission in `turlink-esri-v1` in `localStorage`. A layer saved on the account or
   a shared link cannot grant it. Choosing Outdoor withdraws it across tabs.

The GPX editor starts each file on Outdoor, even in a browser with permission. The Layers button changes the
background of the existing map so the camera, selected point and unsaved changes stay in place.

The pictures go straight from Esri to the browser, only while the layer is shown. The service worker never keeps them.

Esri's host may only be written in `resources/map/style.mjs` and the file it makes. A test fails if it turns up
elsewhere in the code, and browser tests answer it with a stub. To change provider, change the address, the highest zoom
and the credit there, and the texts in `lang/` that name Esri. Review the new template on all three clients.
`verifySatellite` in `resources/js/map/live-style.ts` checks the SHA-256 digest of the exact template using Web Crypto.
Satellite needs a secure context. Outdoor works without this check. The site sends no content security policy.
One would need this host in `connect-src`.

## How the app serves the tiles

`GET /tiles/{name}` sends files from `TILES_PATH`, and nothing but plain `.pmtiles` names inside it. The browser reads a
few kilobytes at a time with `Range` requests.

| Setting | Default | Meaning |
| --- | --- | --- |
| `TILES_PATH` | `storage/tiles` | The directory. The server also reads place names and ground heights from it. |
| `TILES_URL` | `/tiles` | Where browsers fetch the files. Keep it on the site's own address. |

Another host in `TILES_URL` would see what every visitor looks at, and the [offline map](offline.md) would not work.
A versioned name is cached for a year. Fonts and icons are cached for 30 days, so a changed one needs a new name.

Each range is asked for as `?lane=<n>`, since Chrome does not cache parallel ranges of one address. The number is mixed
with a secret that never leaves the device. The requested range and the size of the answer can still identify a
tile. A route tile can give away the area in its path alone. Keep all these details out of logs.

## Host the tiles

A web server does this faster than the app. It must answer ranges with `206`, must not compress, and must not let an
error be cached for a year. This example belongs in an Apache HTTPS virtual host with only the archives in the tile
directory. Replace other access logs for this site. This [Apache log format](https://httpd.apache.org/docs/2.4/mod/mod_log_config.html)
keeps just the time and final status for every request, including weather, account, reset and share links. Check
[the rest of the proxy](self-hosting.md#the-proxy) for other logs too.

```apache
CustomLog /var/log/apache2/turlink-status.log "%t %>s"

RequestHeader unset X-Forwarded-For
RequestHeader set X-Forwarded-Proto "https"
ProxyAddHeaders On
ProxyPass /tiles/ !
ProxyPass / http://127.0.0.1:8000/
ProxyPassReverse / http://127.0.0.1:8000/

Alias /tiles/ /srv/map-tiles/
RedirectMatch 404 "^/tiles/(.+/|\.)"
<Directory /srv/map-tiles/>
    Require all granted
    Options -Indexes
    SetEnv no-gzip 1
    SetEnv no-brotli 1
    Header set Cache-Control "public, max-age=31536000, immutable"
</Directory>
```

Check it with `curl -r 0-6 https://example.com/tiles/basemap-2026-12.pmtiles`, which prints `PMTiles`.

## Publish a new edition

1. Build with a new `--version`.
2. Run `make tiles-fixtures`, set `TILES_VERSION` in `resources/map/style.mjs`, and run `npm run map`.
3. Run `npm run fixtures:terrain` and `npm run fixtures`: the invented walk takes its heights from the test tiles.
4. Replace the old version where tests name it, and update `NOTICE` if a source changed. Run
   `node --test tests/tiles.test.mjs tests/addresses.test.mjs tests/fixtures.test.mjs tests/terrain_heights.test.mjs`
   and `cargo test --test tiles`.
5. Copy the two archives to the server, check them, then deploy the new style.
6. Keep the old archives for some months. A page or an app reads the style once and holds on to it, so one that has stayed
   open goes on asking for the edition it began with, and gets an empty map without a word when the file is gone. Each
   edition takes about 5.2 GB. Delete it when the server's log shows that nobody asks for it any more.

Never let the old name lead to the new file, with a link or a redirect. Whoever still uses the old name holds that file's
index and has kept parts of it for a year, and would read the wrong bytes of the new one.
