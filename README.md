# TurLink

A hiking companion for before, during and after the walk. **[turlink.no](https://turlink.no)**

- **Find** trails in Norway, on a map with weather, rain radar and danger warnings.
- **Record** a walk. Places you mark as hidden are cut out on your own device.
- **Share** it with friends while you walk, or with a link you can take back.
- **Open and fix GPX files** in the browser, with graphs and 3D, also offline.

In Norwegian (Bokmål and Nynorsk), English and Spanish.

![A made-up walk over Besseggen, with map, numbers and height profile](docs/images/gpx-tool.webp)

## How it is built

One Rust program serves the pages and a JSON API. The interactive parts are Vue and MapLibre, and the data is in
PostgreSQL with PostGIS. The maths about tracks is one Rust library that also runs in the browser as WebAssembly.
Registration uses [ALTCHA](https://altcha.org/) to slow automated sign-ups. TurLink serves the browser code and checks
the answer itself.

[Architecture](docs/architecture.md) follows a walk from the phone to a friend's map. This repository covers the
website and API. The Android and iPhone apps are maintained separately in private repositories.

## Run it

If you already run TurLink here, [choose a different name and ports](docs/getting-started.md#a-second-clone)
before `make up`. For a first Docker installation, run these commands.

```shell
git clone https://github.com/ekstremedia/turlink.git && cd turlink
cp .env.example .env
make up
make status
```

The first build takes several minutes. Run `make status` again until `turlink` is healthy, then open
<http://localhost:8140>. Follow the build with `make logs`.
[Getting started](docs/getting-started.md) covers a second clone, a first account and a small map.

## Read more

[All documents](docs/README.md) · [Getting help](SUPPORT.md) · [Contributing](CONTRIBUTING.md) ·
[Reporting a security problem](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

## Licence

[MIT](LICENSE). Fonts, icons, map data and other borrowed material have [their own terms](THIRD_PARTY_NOTICES.md). The
TurLink name and logo are excluded, including the logo in `public/images/share.jpg`. Give your copy its own branding.
