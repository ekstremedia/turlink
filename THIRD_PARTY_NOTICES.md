# Third-party notices

The [MIT licence](LICENSE) covers the project's own work. What is listed here was made by others and keeps its own
terms. Keep this file, and the licence files it names, in every copy.

The project supplies the pictures in `public/images/` under MIT. The TurLink name and logo are excluded, including the
logo in `public/images/share.jpg`. Replace the branding before running your own site.

The recorded walks in `gpx/` and `public/examples/` are the maintainer's own examples, shared under MIT with permission.
They include the original times and, in some files, sensor readings.

If you find borrowed material that is missing here, tell us in an issue before you reuse it.

## The starter kit

The app was started from the starter kit of [Laravel for Rust](https://github.com/laravel/rust). Left from it are the
skills in `.agents/skills/`, some of them changed, and files such as `build.rs`, `src/main.rs`, `src/lib.rs`,
`src/testing.rs` and the first migrations. Keep this notice with them:

```text
The MIT License (MIT)

Copyright (c) Laravel Holdings Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## ALTCHA

TurLink hosts the [ALTCHA](https://altcha.org/) registration check. The browser runs the worker and the Rust server
issues the challenge and verifies the answer. Both packages use the [MIT licence text above](#the-starter-kit).
Keep each copyright notice with that text when distributing a build.

- [ALTCHA widget](https://github.com/altcha-org/altcha) · Copyright (c) 2023-2026 Daniel Regeci, BAU Software s.r.o.
- [ALTCHA Rust library](https://github.com/altcha-org/altcha-lib-rs) · Copyright (c) 2024 Daniel Regeci

## Scalar

TurLink self-hosts [Scalar API Reference](https://github.com/scalar/scalar) (`@scalar/api-reference`) to render the
interactive OpenAPI 3.2.1 documentation on `api.turlink.no`. It uses the [MIT licence text above](#the-starter-kit).
Keep this copyright notice with that text when distributing a build.

- Scalar (`@scalar/api-reference`) · Copyright (c) 2023-present Scalar Products Inc.

## Route photos

The browser reads camera metadata with [exifr](https://github.com/MikeKovarik/exifr). The server resizes each
photo for its thumbnail with [Spatie Media Library for Rust](https://github.com/spatie/laravel-medialibrary-rust)
and passes pixels to the encoder with [rgb](https://github.com/kornelski/rust-rgb). Keep the
[MIT licence text above](#the-starter-kit) with these notices when distributing a build.

- exifr · Copyright (c) 2020 Mike Kovařík, Mutiny.cz
- Spatie Media Library · Copyright (c) Spatie bvba <info@spatie.be>
- rgb · Copyright (c) 2019 Kornel

[Laravel for Rust](https://github.com/laravel/rust-framework) stores the files. It uses the same MIT licence and
copyright notice as the starter kit. Its optional S3-compatible storage driver includes the
[AWS SDK for Rust](https://github.com/awslabs/aws-sdk-rust). Include a copy of the
[Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0) when distributing a build with the SDK.

- aws-sdk-s3 · Copyright 2018-2020 Amazon.com, Inc. or its affiliates. All Rights Reserved.

The server encodes both the photo and its thumbnail as AVIF with
[ravif](https://github.com/kornelski/cavif-rs/tree/760314e5100e259468324a777d2dda84961b87ce/ravif).
The mail worker extracts the coded pixels with [avif-parse](https://github.com/kornelski/avif-parse) under
[MPL-2.0](https://github.com/kornelski/avif-parse/blob/73f524130ff0664ab5ab3e0714acec25e6a07059/LICENSE).
The worker repackages those pixels without camera metadata using [avif-serialize](https://github.com/kornelski/avif-serialize).

```text
BSD 3-Clause License

Copyright (c) 2020, Cloudflare, Inc.
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

The following notice covers ravif.

```text
BSD 3-Clause License

Copyright (c) 2020, Kornel
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

The server preserves the camera’s GPS coordinates in both AVIF files with
[kamadak-exif](https://github.com/kamadak/exif-rs), under the BSD-2-Clause licence.

```text
Copyright (c) 2016-2023 KAMADA Ken'ichi.
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:
1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE AUTHOR AND CONTRIBUTORS ``AS IS'' AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED.  IN NO EVENT SHALL THE AUTHOR OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS
OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT
LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY
OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF
SUCH DAMAGE.
```

## Fonts

| Font | Where | Copyright | Licence text |
| --- | --- | --- | --- |
| [DM Sans](https://github.com/googlefonts/dm-fonts) | `public/fonts/dm-sans-*.woff2` | 2014 The DM Sans Project Authors | [DM-Sans-OFL.txt](public/fonts/DM-Sans-OFL.txt) |
| [Manrope](https://github.com/googlefonts/manrope) | `public/fonts/manrope-700.woff2` | 2018 The Manrope Project Authors | [Manrope-OFL.txt](public/fonts/Manrope-OFL.txt) |
| [Noto Sans](https://github.com/openmaptiles/fonts), as map glyphs | `public/map/glyphs/` | 2018 The Noto Project Authors | [LICENSE.txt](public/map/glyphs/LICENSE.txt) |

All three are under the [SIL Open Font License 1.1](https://scripts.sil.org/OFL), and hold only the characters the site
needs. Keep the licence text beside the fonts, do not sell them on their own, and keep changed versions under the same
licence.

## Icons

The icons in `resources/icons.json`, and in the files in `resources/js/` that name Lucide, come from
[Lucide](https://lucide.dev), under the ISC licence. Some of them come from Feather, under MIT. A few components repeat
one of the shapes, and the weather symbols are built on Lucide's cloud and moon. Keep
[icons.LICENSE.txt](resources/icons.LICENSE.txt), which has both licences.

The homepage footer and sources guide use Feather’s [GitHub icon](https://github.com/feathericons/feather/blob/main/icons/github.svg)
under the [MIT licence](https://github.com/feathericons/feather/blob/main/LICENSE).

The website draws its weather symbols from MET Norway's codes. API clients can also request the
[Yr weather icons](https://github.com/metno/weathericons) bundled by laravel-yr under the MIT licence.
Keep the [icon credits and terms](https://api.met.no/doc/License) with them. The map's icons in
`public/map/sprites/` are drawn by the project (`resources/map/sprite.mjs`).

## Map data in the tests

`tests/fixtures/tiles/` holds a small piece of the map. Its [NOTICE](tests/fixtures/tiles/NOTICE) has every source and
how the files were made. Keep it beside them.

| What | Made by | Licence | What you must do |
| --- | --- | --- | --- |
| The base map | [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) | [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) | Credit them with that link. Share a changed database under the same licence |
| Its layers and fields | [OpenMapTiles](https://www.openmaptiles.org/) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Show "© OpenMapTiles" with a link on every map that uses them |
| Coast and countries far out | [Natural Earth](https://www.naturalearthdata.com/about/terms-of-use/) | Public domain | Nothing |
| The terrain | © Kartverket, collected by [Mapterhorn](https://mapterhorn.com/attribution) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | Credit Kartverket, link to the licence and say what you changed |

The heights in `tests/fixtures/example-terrain.json` and `tests/fixtures/gpx/jotunheimen.gpx` are read from that
terrain, so they need the same credit. The path itself is invented. The picture in the README, `docs/images/`, shows the
same map, with an invented walk.

## Warnings and weather data

- **NVE's warnings:** `tests/fixtures/warnings/`, except `met-*.json`. Real answers from the
  [avalanche](https://api.nve.no/doc/snoeskredvarsel/), [flood](https://api.nve.no/doc/flomvarsling/) and
  [landslide](https://api.nve.no/doc/jordskredvarsling/) services, under [NLOD](https://data.norge.no/nlod/). We have
  shortened them and simplified the shapes. Credit the service and www.varsom.no, for example "Varsler fra
  Snøskredvarslingen i Norge og www.varsom.no".
- **MET Norway's warnings:** `tests/fixtures/warnings/met-*.json`, with changed dates and simplified shapes.
- **Where the radars see:** `resources/radar/seen.png`, made from MET Norway's Nowcast by `bin/radar-mask.mjs`.
  The places of the radars in `src/support/radar/mod.rs` are from OPERA's list of Europe's radars (EUMETNET).

MET's data is under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) and
[NLOD 2.0](https://data.norge.no/nlod/en/2.0) ([MET's terms](https://api.met.no/doc/License)). Credit "MET Norway", link
to the licence and say what you changed.

The warnings are old and changed. Never show them to anybody as real ones.

## What a running site fetches

This is not in the repository, but its terms bind whoever runs a site:

- [Map and terrain](docs/map-tiles.md#where-the-data-comes-from), and
  [satellite pictures](docs/map-tiles.md#the-satellite-layer)
- [Weather, radar and warnings](docs/weather.md#what-the-sources-ask-of-you)
- [Trails](docs/route-catalogue.md#where-the-routes-come-from) from Kartverket's Turrutebasen, under CC BY 4.0

## The animated map in the guide

The illustration on [Behind TurLink](docs/sources.md#gsap) is our own. Its animation uses [GSAP](https://gsap.com/)
and CustomEase under the [GSAP Standard licence](https://gsap.com/standard-license/). The site serves both locally.

## Packages

`Cargo.lock` and `package-lock.json` name every package the app is built with. Each has its own licence. A finished
build contains many of them, so pass their notices on if you give a build to others. To list them:

```shell
cargo deny list     # needs cargo-deny, see CONTRIBUTING.md
node -p "Object.entries(require('./package-lock.json').packages).slice(1).map(([name, p]) => name + ': ' + p.license).join('\n')"
```
