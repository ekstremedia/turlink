# How TurLink is built

One Rust program serves the website and the API that the mobile apps use. The Android and iPhone apps are separate,
and are not part of this repository.

| Part | Made with |
| --- | --- |
| Server and API | Rust, with Laravel for Rust |
| Pages that are the same for everyone | HTML from the server, without script or style files |
| Interactive pages | Inertia, Vue and TypeScript, with Tailwind |
| Map | MapLibre, with map tiles from the site itself |
| Data | PostgreSQL with PostGIS. Redis holds what can be rebuilt |
| GPX and statistics | One Rust library, on the server and, as WebAssembly, in the browser |

## Where things are

| Folder | What is in it |
| --- | --- |
| `src/` | The server: routes, handlers, models and background jobs |
| `resources/` | Vue pages, server-rendered views, styles and map styles |
| `crates/turlink-core/` | Reads GPX and works out every number TurLink shows |
| `crates/turlink-wasm/` | The same library for the browser |
| `database/` | Migrations |
| `lang/` | Every visible text, in four languages |
| `tests/` | Tests for the server, the pages and the browser |

## What guides the choices

- **Speed first.** Pages that are the same for everyone need no session and no cookie. Every query in a request has an
  index, and page sizes are held in place by tests.
- **Private from the start.** A trip is private until its owner shares it. Hidden places are cut out on the device, before
  anything is sent.
- **Little from others.** Fonts, scripts and map tiles come from the site itself. Satellite pictures are the one exception,
  and they are off until both the site and the person turn them on.
