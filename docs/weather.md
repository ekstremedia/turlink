# Weather, warnings and radar

The map can show a forecast, danger warnings and a radar picture of where it has rained, all for Norway. Read this
before you switch a source on, or change what is asked of one.

| On the map | From |
| --- | --- |
| Weather by the hour and day, rain in the next two hours | MET Norway |
| Avalanche, flood and landslide warnings for three days | NVE |
| Weather warnings, in words only | MET Norway |
| Rain and snow in the last hour, mainland only | MET Norway |

What the map must do with each is in [its contract](map-screen.md): R46 (forecast), R52 (warnings) and R54 (radar). The
routes are in [the API](app-api.md).

## Switch a source on

Every source is off until you switch it on in `.env` and restart. While it is off, its routes answer `404` and the map
neither shows nor asks for anything.

| Setting | Meaning |
| --- | --- |
| `YR_ENABLED` | Forecast and rain. MET's weather warnings need it too. |
| `WARNINGS_ENABLED` | Danger warnings |
| `RADAR_ENABLED` | Radar |
| `YR_USER_AGENT` | Your site's name and a real contact address, for everything from MET |

With `YR_ENABLED=true` and no real contact in `YR_USER_AGENT`, the server does not start. While it is empty, the radar
stays off.

`CACHE_STORE` must be one that every process shares, such as `database`. The limits below hold only then.

## What the sources ask of you

| Source | Licence | Terms in short |
| --- | --- | --- |
| [MET's API](https://api.met.no/doc/TermsOfService) | CC BY 4.0, NLOD 2.0 | Say who you are. Credit MET Norway. Do not ask again before an answer expires. Do not use Yr's name or logo as your own. |
| MET's radar files, `thredds.met.no` | CC BY 4.0, NLOD | One download at a time |
| NVE: [avalanche](https://api.nve.no/doc/snoeskredvarsel/), [flood](https://api.nve.no/doc/flomvarsling/), [landslide](https://api.nve.no/doc/jordskredvarsling/) | NLOD | Credit the warning service. Show the whole warning, with nothing left out. |

The code keeps to this. It asks only while somebody looks, stays under half of MET's limit of 20 requests a second, and
pauses when MET answers `429` or `403`. The radar fetches about 20 MB an hour while somebody watches.

## What is sent

Only our server asks the sources, so MET and NVE never see a visitor. The routes need no account and set no cookie.

For the forecast and the rain, the browser sends the middle of the map, rounded to two decimals (about 1 km). When the
map follows somebody, that is roughly where they are, also during a walk. The server rounds it again and answers only
inside boxes round the mainland, Svalbard and Jan Mayen. Requests for warnings and radar name no place: the answer is
the whole country.

No request carries a recorded point or a hidden zone. What else the browser holds back, near a zone and during a walk,
is in [R46](map-screen.md#r46-the-weather-where-the-map-looks). Every change in `resources/js/weather/` must keep that.

The query string of `/api/weather` and `/api/weather/rain` says where somebody looked. Keep it out of your proxy's logs.

## How long an answer is kept

| Answer | Current for | Used after that if the source fails |
| --- | --- | --- |
| Forecast | Until it expires, at least 30 minutes | 6 hours |
| Rain in the next two hours | Until it expires, at least 1 minute | 10 minutes |
| Weather warnings | 10 minutes to 3 hours | 3 hours |
| Avalanche warnings | 15 minutes | Until 72 hours old |
| Flood and landslide warnings | 10 minutes | Until 72 hours old |
| Radar pictures | 20 minutes | Until 40 minutes old, marked as old |

The browser also keeps the warnings while a walk is recorded or a route followed.

## When a source fails

- Without a forecast the server answers `503`.
- Each source of warnings has its own state: `ok`, `old` or `unavailable`. An unavailable one leaves its list out,
  because an empty list would read as "no warnings". The other sources still show.
- A place no radar can see is marked as not seen. It must never look dry.

## The precipitation radar

MET's grid says zero both where it is dry and where no radar reaches. `resources/radar/seen.png` tells the two apart.
Make it again when the log says "MET's set of radars has changed":

1. Run `node --env-file=.env bin/radar-mask.mjs --fresh`. It asks MET some thousand times, five a second. If it stops,
   run it again without `--fresh` to go on where it was.
2. Update `RADARS` in `src/support/radar/mod.rs`.
3. Raise `DRAWN` in `src/support/radar/kept.rs` by one, so that old pictures are not used.

## Tests and updates

No test asks MET or NVE. The Rust tests fake the client and refuse stray requests. The browser tests answer the routes
themselves (`tests/browser/weather-support.ts`).

The MET client [laravel-yr](https://github.com/ekstremedia/laravel-yr-rust) is pinned in `Cargo.toml` to the full
commit of v0.5.0. An automated update once chose an older tag that required a different Laravel version. To upgrade,
check the release against our Laravel version and set `rev` to the reviewed commit. Then run the commands below
and check that `Cargo.lock` records the same commit.

```shell
cargo update -p laravel-yr
cargo test --test weather --test weather_rain --test warnings --test map
cargo deny check
```
