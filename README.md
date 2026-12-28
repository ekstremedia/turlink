# TurLink

A hiking companion for before, during and after the walk. Find a trail, record where you go, open and
fix GPX files, and share a walk with friends while you are on it.

**[turlink.no](https://turlink.no)** · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Licence](LICENSE)

> This repository is being prepared for its first public release. The code and the guide to running it
> are added here first.

## What it does

- **Map.** Find and follow marked trails in Norway, with weather, rain, radar and danger warnings.
- **Recording.** Record a walk in the browser. Places you mark as hidden are cut out on your own device,
  before anything is sent.
- **GPX tool.** Open a file, see it on a map with graphs and in 3D, fix GPS errors, draw a route and
  export it. It works offline, and a file you open for yourself stays on your device.
- **Sharing.** Show friends where you are while you walk, or share a trip with a link. You choose who
  sees what, and you can stop at any time.
- **Languages.** Norwegian Bokmål and Nynorsk, English and Spanish.

## How it is built

| Part | Made with |
| --- | --- |
| Server and API | Rust, with Laravel for Rust |
| Pages | Server-rendered HTML where a page is the same for everyone, and Inertia with Vue and TypeScript where it is not |
| Map | MapLibre, with map tiles served by the site itself |
| Data | PostgreSQL with PostGIS, and Redis |
| GPX and statistics | One Rust library, used on the server and in the browser as WebAssembly |

Speed and privacy come first: public pages set no cookies, fonts and scripts come from the site itself,
and a trip is private until its owner shares it.

The Android and iPhone apps are separate, and are not part of this repository.

## Taking part

Bug reports, ideas and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md). If you have
found a security problem, please report it privately as [SECURITY.md](SECURITY.md) describes.

Never put a real track, position or share link in an issue or a pull request.

## Licence

The code is under the [MIT licence](LICENSE). Map data, photographs and other borrowed material have their own
terms. The licence does not cover the TurLink name and logo, so please give your own copy another name.
