# TurLink

[![CI](https://github.com/ekstremedia/turlink/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ekstremedia/turlink/actions/workflows/ci.yml?query=branch%3Amain)
[![Coverage](https://codecov.io/gh/ekstremedia/turlink/graph/badge.svg)](https://codecov.io/gh/ekstremedia/turlink)
[![Release](https://img.shields.io/github/v/release/ekstremedia/turlink)](https://github.com/ekstremedia/turlink/releases)
[![Licence](https://img.shields.io/badge/licence-MIT-blue)](LICENSE)

A hiking companion for before, during and after the walk. **[turlink.no](https://turlink.no)**

- **Find** trails in Norway, on a map with weather, rain radar and danger warnings.
- **Browse and suggest photos** on a route or at a specific place. Open a marker to see its photos, or select a route
  to browse grouped thumbnails. [Reviewers](docs/administration.md) can approve a photo directly on the map.
- **Record** a walk. Places you mark as hidden are cut out on your own device.
- **Share** it with friends while you walk, or with a link you can take back.
- **Open and fix GPX files** in the browser, with graphs and 3D, also offline.
- **Read routes via the public REST API** at **[api.turlink.no](https://api.turlink.no/en)**, with OpenAPI 3.2.1
  documentation, GeoJSON and GPX downloads.

In Norwegian (Bokmål and Nynorsk), English and Spanish.

![A made-up walk over Besseggen, with map, numbers and height profile](docs/images/gpx-tool.webp)

## How it is built

One Rust program serves the pages and a JSON API. The interactive parts are Vue and MapLibre, and the data is in
PostgreSQL with PostGIS. The maths about tracks is one Rust library that also runs in the browser as WebAssembly.
Registration uses [ALTCHA](https://altcha.org/) to slow automated sign-ups. TurLink serves the browser code and checks
the answer itself.
For route photos, [exifr](docs/sources.md#exifr) reads camera metadata on your device. On the server,
[Spatie Media Library](docs/sources.md#spatie-media-library) resizes the photo for the thumbnail.
[ravif](docs/sources.md#ravif) encodes both sizes as AVIF and [kamadak-exif](docs/sources.md#kamadak-exif)
preserves the camera’s GPS position in both files when available.
Laravel stores both files locally by default. Site operators can choose S3-compatible storage instead.

[Architecture](docs/architecture.md) follows a walk from the phone to a friend's map. This repository covers the
website and API. The [Android app](https://github.com/ekstremedia/turlink-android) has a public repository of its own.
The iPhone app is maintained in a private one.

## Behind TurLink

[Explore the sources and tools](docs/sources.md) or [search the guide on the website](https://turlink.no/en/kilder).
[OpenStreetMap](docs/sources.md#openstreetmap) supplies roads and place names,
[Mapterhorn](docs/sources.md#mapterhorn) the heights behind the contours and
[Kartverket](docs/sources.md#turrutebasen) the national trail register.
[MET Norway](docs/sources.md#met-norway) supplies forecasts and radar. [Yr](docs/sources.md#yr) has more detail, and
[Varsom](docs/sources.md#varsom) carries NVE’s warnings. The guide explains the licences and the technology, from
[Laravel for Rust](docs/sources.md#laravel-rust) and [MapLibre](docs/sources.md#maplibre) to
[Scalar](docs/sources.md#scalar) for the public API reference.

## Run it

You need Git, Make and Docker Engine 28 or newer with Compose. On Linux,
[check your user and group IDs](docs/getting-started.md#start-with-docker) before `make up`. If you already
run TurLink here, [choose a different name and ports](docs/getting-started.md#a-second-clone).

```shell
git clone https://github.com/ekstremedia/turlink.git && cd turlink
cp .env.example .env
make up
make status
```

The first build takes several minutes. Run `make status` again until `turlink` is healthy, then open
<http://localhost:8140>. Follow the build with `make logs`.
The map starts with an empty background. [Load the sample map](docs/getting-started.md#the-map) to try it
without building tiles for all of Norway. [Testing](docs/testing.md) explains how to run the full suite.

## Read more

[All documents](docs/README.md) · [Getting help](SUPPORT.md) · [Contributing](CONTRIBUTING.md) ·
[Reporting a security problem](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

## Licence

[MIT](LICENSE). Fonts, icons, map data and other borrowed material have [their own terms](THIRD_PARTY_NOTICES.md). The
TurLink name and logo are excluded, including the logo in `public/images/share.jpg`. Give your copy its own branding.
