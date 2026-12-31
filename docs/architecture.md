# Architecture

One Rust program serves the website and the JSON API that the Android and iPhone apps use. The apps are separate
projects and not public. This page shows the parts, follows two requests and one recorded walk, and says why it is built
so.

## The parts

| Part | Made with |
| --- | --- |
| Server, API and background jobs | Rust, with [Laravel for Rust](https://laravel.com/rust), which has routes, models, queues and tests like Laravel for PHP |
| Pages that hardly move | HTML from the server, with style and icons inline |
| Interactive pages | Inertia, Vue, TypeScript and Tailwind |
| Map | MapLibre, reading map files the site serves itself |
| Data | PostgreSQL with PostGIS |
| Track maths | One Rust library, on the server and, as WebAssembly, in the browser |

The same program also runs as the queue workers that send mail and tidy up.

| Folder | What is in it |
| --- | --- |
| `src/routes/` | Every address, with its limits and cache rules |
| `src/http/handlers/` | What answers a request |
| `src/models/` | Tables, and the rules about who may read them |
| `src/support/` | Work behind the handlers: radar, warnings, trails, mail |
| `resources/js/` | Vue pages and components, and the logic in `record/`, `map/`, `trips/` and `gpx/` |
| `resources/views/` | Pages and mail written as HTML |
| `crates/` | `turlink-core`, the maths, and `turlink-wasm`, the same for the browser |
| `lang/` | The texts, in four languages |

## Email

Account mail in `src/mail.rs` and review mail in `src/community_mail.rs` share
[`mail.base`](../resources/views/mail/base.html). The views are ordinary HTML. Keep the layout in presentation
tables and the essential styles inline so the card works when a client removes the stylesheet. Use the dark and
narrow screen rules for adjustments. The heading, button, verification code and review decision are text.

`Header::render` embeds the TurLink icon and one of the two [illustrations](../resources/mail) from
[the mail designs](https://github.com/ekstremedia/turlink/issues/40). The walker reaches the summit for a published
route or edit. Every image, including a route preview, uses a content ID in the message. Opening mail needs no
request to TurLink. The framework renders the same view with `mail_text` set for the plain text part. Keep a single
link there and leave out the images.

Run `cargo test --test account_mail --test email_verification --test password_resets --test admin_reviews` with
the [test database](testing.md#databases). Inspect synthetic messages from the fake mailer in light and dark mode,
at phone and desktop widths, with pictures on and off, and as plain text. Check long names, a reset link and the
editor's changes. Browser previews do not cover the changes that mail clients make to HTML.

## A page request

The front page is a route in `src/routes/pages.rs`, where nothing has a session or a cookie.
`src/http/handlers/landing.rs` fills in `resources/views/landing.html` and answers with an ETag. A returning browser
gets an empty `304`.

`/kart` and `/rediger-kart` are Vue pages, and they too are the same document for everybody. The browser finds out who is looking:
`resources/js/record/account.ts` asks `/account/me`, and only when a hint on the device says somebody is signed in.
[The map in the browser](web-map.md) goes on from there.

Pages that need a person or a form are in `src/routes/web.rs`, with a session.

## An API request

An app sends points to `POST /api/trips/{uuid}/points`:

1. `src/routes/api.rs` finds the account from the bearer token and limits how often it may ask. Only a hash of the token
   is stored (`src/http/guards.rs`).
2. `src/http/handlers/api/trip_points.rs` checks the 1 to 500 points and locks the trip.
3. `TripPolicy` in `src/models/trip.rs` decides whether this account may write. Somebody else's trip is a `404`, as if
   it did not exist.
4. The trip knows which point number comes next. Points it already has are ignored, and a gap is refused with that
   number, so a phone can safely send a batch twice.

The website uses the same handlers under `/account`, with a session in place of the token. [The API](app-api.md) has
every address.

## A recorded walk

### On the device

`resources/js/record/recorder.ts` takes each position and writes it to IndexedDB (`store.ts`) before it takes the next,
so a closed tab does not lose the walk. A person can draw hidden zones, for example around their home. Zones exist only
on the device (`zones.ts`), and a position inside one is never queued.

### Sending

`sync.ts` sends the queue about every 15 seconds. It reads the zones again before each batch, and sends nothing if it
cannot read them. Without a network the walk goes on and the queue waits. A guest's walk stays on the device.

### Storing

The server keeps the points and adds each batch to the trip's totals. When the walk ends, `turlink-core` works out all
the numbers from the stored points. A trip without a typed name is named after its date and a place it passed, from the
map files (`src/support/place_names.rs`).

### Sharing

A trip is private until its owner shares it. `TripPolicy` alone decides who reads a trip and how much. Friends and
people with a link get a cut copy, without the first and last metres that the owner chose to hide. The server cuts it
(`src/models/trip_cut.rs`) from the line, the numbers, the graphs and the GPX file. The uncut lines in `trip_lines` and
`trip_cells` are read for the owner alone.

Showing a walk while it is recorded is a consent of its own, given for that walk (`src/models/live_walk.rs`). Friends
then see both ends too, but not what a hidden zone took out. [Privacy](privacy.md) says who sees what.

## Why it is built like this

- Speed comes first, because people open the map on a hillside with a weak signal. Public pages can be cached, queries
  have an index and tests hold the size of the main pages. See [Performance](performance.md).
- Privacy starts on the device, because what is never sent cannot leak. So the browser and the apps apply the zones, and
  the server never gets them.
- There is one maths library, because a distance must be the same number everywhere. `crates/turlink-core` reads no
  files and asks no network, so it runs anywhere. The apps are held to its test cases in
  `crates/turlink-core/tests/cases`.
- PostgreSQL is the truth. As `.env.example` has it, it also holds sessions, cache and queue. Redis can take over the
  cache, and may only hold what can be rebuilt.
- Fonts, scripts and map files come from the site itself. The server asks the weather and warning services, so they
  never see the visitor. Satellite pictures are the one exception, off until both the site and the person allow them.
