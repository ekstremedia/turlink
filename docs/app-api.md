# The app API

TurLink's internal JSON API for its own mobile apps and web map: accounts, recorded walks, sharing, friends, live
walks, weather and the catalogue of marked trails. Read it to work on TurLink's clients, or before you change a route
that one uses.

> **Building a third-party integration?** Use the stable, public, read-only REST API at
> **[api.turlink.no](https://api.turlink.no/en)** (`/v1/routes`, `/v1/routes/{id}`, `/v1/routes/{id}/geometry`,
> `/v1/routes/{id}/gpx`, and `/v1/openapi.json`). It supports CORS for browser callers, RFC 9457 Problem Details,
> `ETag`/`304`, cursor pagination and per-route licence attribution. The `/api` endpoints below are for TurLink's own
> apps only and allow no cross-origin requests.

| You want to | Read |
| --- | --- |
| Sign in and make a first request | [Two mounts](#two-mounts-one-set-of-handlers), [Conventions](#conventions), [Register](#register-app-only) |
| Upload a walk | [Create a trip](#create-a-trip), [Send points](#send-points-the-numbering), [Rename and end](#rename-and-end) |
| Show trips on a map | [Old trips on the map](#old-trips-on-the-map) |
| Add and show route photos | [Route photos](#route-photos) |
| Let others see a trip | [Sharing](#sharing), [Friends and blocks](#friends-and-blocks), [Live consent](#live-consent-for-one-walk) |
| Use data that needs no account | [Weather](#weather), [Warnings](#warnings), [The radar](#the-radar), [The route catalogue](#the-route-catalogue), [What's new](#whats-new) |

What the map shows and when it asks is in [map-screen.md](map-screen.md). What the server stores is in
[privacy.md](privacy.md). Administrators' pages are not part of this API.

## Two mounts, one set of handlers

| | `/api` | `/account` |
| --- | --- | --- |
| For | apps | TurLink's own pages |
| Signs in with | `Authorization: Bearer <token>` | the site's session cookie |
| On every write | nothing more | the `X-XSRF-TOKEN` header, or `Sec-Fetch-Site: same-origin` from the browser. Else `403` with `X-CSRF-Error: token-mismatch` |
| Limit | 120 requests a minute for each account | 120 more, counted apart |

For development, [start a local site](getting-started.md) and try `curl -fsS http://localhost:8140/api/auth/terms`.
Without signing in you can read the terms version and the [signup options](#register-app-only). The version
can be `null` on a local site. Use the port printed by `make up` if you changed it.

The live site is `https://turlink.no`, so an app calls `https://turlink.no/api/me`. Paths below are on both mounts
unless they begin with `/api` or `/account`. Everything that needs no account is under `/api` only.

- **`/account` answers JSON, never a redirect.** A guest gets `401`.
- A page may send `X-Expected-Account: <user id>`. If another tab has signed in as somebody else, the answer is `412`
  with `X-Account-Mismatch: 1`, and the page must clear what it shows.
- `/api` sets no cookie and sends no CORS headers: its clients are apps, not other websites.
- A token is `tl_` and 43 characters. Treat it as opaque. It is shown once, because the server keeps only its hash.

The routes are in `src/routes/`: `api.rs`, `trips.rs`, `live.rs`, `community.rs`, `community_public.rs`,
`favourites.rs`, and `channels.rs` for the website's updates.

## Conventions

- Bodies are UTF-8 JSON of at most 2 MB, unless a route says otherwise.
- **In an answer, a key without a value is absent.** Where a key is `null` instead, this document says so.
- Unknown keys in a body are ignored. The bodies of searches, route plans, submissions and reports are strict and refuse
  them. A client ignores keys it does not know.
- Send the types given here. Do not rely on the server reading `"60.1"` as a number.

| Written as | Means |
| --- | --- |
| `created_at`, `server_time` and other text times | ISO 8601 in UTC with milliseconds: `2026-03-10T12:00:00.000Z` |
| `…_ms`, and `t` of a point | whole milliseconds, UTC |
| `…_m`, `…_s`, `…_mps` | metres, seconds, metres a second |
| `lat`, `lon` | degrees, WGS 84. Pairs and GeoJSON have **longitude first** |
| `bbox` | `west,south,east,north` |

**Paging.** Lists take `limit` (1 to 100, 50 if absent) and `cursor`. Send back `next_cursor` as it is. It is absent on
the last page.

**Sending again.** The device makes the UUID of a trip and numbers its points, so a request whose answer was lost can be
repeated. Deletes that can be repeated say so.

**Caching.** Everything about an account is `private, no-store`, and so is every refusal. Weather, warnings, radar and
map tiles may be cached and say for how long. The JSON of the first three has an `ETag`, and `If-None-Match` gives an
empty `304`.

### Refusals

`message` is a text key, not a sentence. The client shows its own translation (`lang/*.json`). A `422` names each field:

```json
{ "message": "api.error.out_of_range", "errors": { "points.2.lat": ["api.error.out_of_range"] } }
```

| Status | Key | What the client does |
| --- | --- | --- |
| `400` | none | The body is not JSON. A strict body gives `422 api.error.invalid` on `body` instead |
| `401` | `api.error.unauthenticated` | Asks for a sign-in and **keeps everything it holds**. An ended session is no reason to lose a walk |
| `401` | `api.error.account_deleted` | Erases what it holds for that account. Sent for 90 days after a deletion |
| `403` | `api.error.share_no_gpx` | The share does not allow the GPX file |
| `404` | none | Not there, or not yours. The two are never told apart |
| `409` | `api.error.trip_seq_gap`, `api.error.search_stale`, `api.error.search_too_broad`, `catalogue.follow.*`, or none | See the route |
| `412` | none | What you based the request on has changed. Read it again and let the person decide |
| `413` | `api.error.too_large` under `/api/routes/`, else none | |
| `422` | `api.error.required`, `invalid`, `out_of_range` and others | Corrects the field |
| `429` | `account.error.throttled` | Waits the seconds in `Retry-After` |
| `503` | `api.error.weather_unavailable`, `api.error.catalogue_unavailable` | Says so and offers to try again |

A body is checked before the trip is looked up, so a bad request for a trip that does not exist is a `422`. A few `422`s
carry no key. Show a general sentence for them.

**Limits** are counted for each account, and for each address where there is no account. An IPv6 address counts as its
/64 network, except for radar pictures and route tiles. The tables give the limit of a route, which comes on top of the
120 a minute.

## The account

| Route | Limit | |
| --- | --- | --- |
| `GET /api/auth/terms` | | The terms version, ALTCHA requirement and username suggestion support |
| `GET /api/auth/altcha` | 10 a minute | A fresh, signed registration challenge |
| `POST /api/auth/username`, `POST /api/auth/register` | 20 an hour combined with the web form | Suggest a username, or create an account and issue its first token |
| `POST /api/auth/login` | 30 a minute | `{ email, password, device }` gives `{ token, user }` |
| `POST /api/auth/passkey/options`, `POST /api/auth/passkey` | 60, 10 a minute | Sign in with a passkey: [passkeys.md](passkeys.md) |
| `DELETE /api/auth/token` | | Signs this app out |
| `GET me` | | The user, settings and badges |
| `PATCH me` | | Edits them |
| `DELETE /api/me` | 10 a minute | Deletes the account |
| `GET /api/sign-ins`, `DELETE /api/sign-ins`, `DELETE /api/sign-ins/{id}` | none, 10, 30 a minute | Where the account is signed in |
| `GET`, `POST /api/passkeys`, `POST /api/passkeys/options`, `PATCH`, `DELETE /api/passkeys/{id}` | 10 a minute for `POST`, 20 for `options` | [passkeys.md](passkeys.md) |

Five wrong passwords for one email from one network give `422 account.error.throttled` on `email`, even for the right
password. One more try comes every twelve seconds. A wrong password and an unknown email get the same answer.

### The user, settings and badges

A client calls `GET me` at every start:

```json
{
  "user": { "id": 42, "name": "Kari", "username": "kari", "email": "kari@example.com" },
  "settings": { "share_hide_ends_m": 200, "share_gpx": false, "share_link_days": 30, "accept_friend_requests": true },
  "badges": { "friend_requests": 1, "shared_trips": 2 },
  "server_time": "2026-03-10T12:00:00.000Z"
}
```

| Setting | Values | Default | |
| --- | --- | --- | --- |
| `share_hide_ends_m` | 0 to 2000 | 200 | Metres a new share hides at each end |
| `share_gpx` | true, false | false | Whether a new share allows the GPX file |
| `share_link_days` | 1 to 365, `null` for never | 30 | How long a new link lives. Absent in an answer means never |
| `accept_friend_requests` | true, false | true | |
| `weight_kg` | 10 to 500, at most one decimal | absent | For the estimate of active calories |
| `height_cm` | 50 to 280 | absent | Not used in any number yet |

`friend_requests` counts requests waiting for an answer. `shared_trips` counts trips shared since
`POST trips/shared/seen`. `/account/me` adds `admin: true` and `badges.pending_reviews` for an administrator. The count covers pending routes, reports and direct photo uploads.

### The map's choices

`settings.map` holds what the person pressed in the layers panel, so that the next device shows the same map: `layer`
(`outdoor` or `satellite`), and true or false for `routes`, `tracks`, `heat`, `heat_friends`, `paths`, `contours`, `huts`,
`peaks`, `avalanche`, `flood` and `landslide`. A key that was never chosen is absent. Send only what a person pressed,
never a default or what the client changed by itself, or one device decides for the others.

`routes` shows [routes on the map](#the-routes-on-the-map), on by default. A person who turns them off sends
`PATCH me` with `{"settings":{"map":{"routes":false}}}`. Hiding the layer while recording or following leaves that
choice alone. The apps' `paths` switch controls paths on the base map independently.

### Register (app only)

```
POST /api/auth/register
{ "name": "Kari", "username": "kari", "email": "kari@example.com", "password": "…", "device": "My phone",
  "terms_version": "…", "terms_locale": "nb", "altcha": "…" }
201 { "token": "tl_…", "user": { … } }
```

- `name` is at most 95 characters, `username` 3 to 24 of `a-z`, `0-9` and `_`, `email` at most 255 characters, and
  `password` at least 8 characters and at most 72 bytes. `device` names the sign-in and is optional.
- Read `GET /api/auth/terms` afresh when opening registration. It gives
  `{ "version": …, "altcha_required": true, "username_suggestions": true }`.
  Offer `/personvern` and `/vilkar` in the language shown (`nb` has no prefix, otherwise `/nn`, `/en` or `/es`). Ask for
  agreement to the terms and send the accepted version and language. On `422 account.error.terms`, reload and ask
  again. When `version` is `null` on a development site, omit both fields.
- When `altcha_required` is true, request `GET /api/auth/altcha` before each suggestion and again on submission. These reads need no credentials
  and must never be cached. Older servers omit the flag and need no proof.
- Solve the signed [ALTCHA v2](https://altcha.org/) challenge on the device with the official client library.
  It uses PBKDF2/SHA-256, cost 2,000 and a 32-byte key. It expires in five minutes. Send `altcha` as standard
  padded Base64 of the UTF-8 JSON `{ "challenge": …, "solution": { "counter": …, "derivedKey": … } }` (at most
  4,096 encoded bytes). Keep the challenge unchanged. Device timing and interaction data are unnecessary.
- A proof is spent before checking account fields, even on a validation error. Fetch a new one for every retry.
  A missing, invalid, expired or spent proof returns `422` with `errors.altcha[0] = "account.error.altcha"`.
- When registration is closed, the challenge returns `404` and signup returns `422 account.error.registration_closed`
  on `email`. The website and apps share the limit of 20 suggestions and signup attempts an hour per address.

#### Username suggestions

When the person leaves the name field, suggest a username only if the username field is empty and untouched. Use the full
name in lowercase, convert `å` to `aa`, `æ` to `ae`, `ø` to `o` and `ß` to `ss`, then remove accents and keep only
ASCII letters and digits. Take the first 24 characters. Leave fewer than three characters for the person to fill in.
For example, `Åse Nord` becomes `aasenord`. A person may still type a username with underscores.

When both flags are true, send only `{ "username": "aasenord", "altcha": "…" }` as JSON to
`POST /api/auth/username`. No credentials are needed. The body limit is 8,192 bytes. This endpoint accepts
only 3 to 24 lowercase ASCII letters or digits. Skip this check for a username the person typed.

The server checks the proposal and up to eight alternatives in one query. Each alternative takes up to the
first 20 characters and adds four random digits. The response gives the first available name, for example
`200 { "username": "aasenord" }`, without reserving it. If all are taken, the response is `422 account.error.username_taken`.

Never replace a manual edit, a cleared field or a newer form with a late answer. On older servers or if the check
fails, the local suggestion stays editable. The final registration always rechecks uniqueness.

### Welcome and friend request emails

With mail configured, the server sends a welcome email after registration and notifies the recipient of a
friend request. Neither email names another person or contains a sign-in link. Delivery problems do not undo
a successful request.

The [local friend mail demo](getting-started.md#mail) replaces ordinary friend request emails. When it is
enabled and the local mail catcher passes the checks, `GET /account/friend-invitation/{language}` previews
an invitation. To queue it, send `POST` with `X-Expected-Account` and no query string or body. A missing header
returns `412`, a query or body returns `422` and success returns `202`. With the demo off, both routes return
`404` to a signed-in user.

### Edit the profile and the settings

`PATCH me` takes any of `name`, `username`, `email` and `settings`, and changes only what is sent. The rules are those
of a new account. `weight_kg` and `height_cm` are seen by their owner only, and `null` clears them. A new `email` also
needs `current_password`, so that a stolen token cannot move the account to another mailbox. The answer is that of
`GET me`.

An account may try 20 new usernames or emails an hour, because `account.error.username_taken` and `email_taken` tell
that a name exists.

### Delete the account (app only)

`DELETE /api/me` with `{ "password": "…", "remove_routes": true }` is `204`. Trips, shares and friendships go at once.
Routes the person has published stay without a name unless `remove_routes` is true, so ask. The account's other devices
get `401 api.error.account_deleted` for 90 days and erase what they hold.

### Where the account is signed in

`GET /api/sign-ins` lists apps and browsers, the one asking first:

```json
{ "sign_ins": [{ "id": "app-12", "kind": "app", "name": "My phone", "created_at": "…", "last_used_at": "…", "current": true }] }
```

`DELETE /api/sign-ins/{id}` ends one, `DELETE /api/sign-ins` ends all but the one asking. A device that was signed out
gets the plain `401`. So do the others after a new password, and any device that has not been used for 400 days.

### Banned accounts

A banned account gets `422 account.error.banned` on `email` (`credential` with a passkey), but only after the right
password or passkey. `contact_email` stands beside it when the site has an address to write to. Tokens it already has
answer the plain `401`, so the device keeps its walks.

## Trips

A trip is one recorded walk. The device makes its UUID, creates it, sends points in numbered batches and ends it.

| Route | Limit a minute | |
| --- | --- | --- |
| `GET trips` | | My trips |
| `PUT trips/{uuid}` | 60 | Create |
| `GET trips/{uuid}` | | One trip and its track, mine or a friend's |
| `PATCH trips/{uuid}` | | Name, description, end |
| `DELETE trips/{uuid}` | | Delete |
| `POST trips/{uuid}/points` | 60 | Send points |
| `DELETE trips/{uuid}/points` | 30 | Delete a stretch |
| `POST trips/{uuid}/trim` | 30 | Cut the ends off |
| `GET`, `POST trips/{uuid}/corrections` | 60, 90 | Correct a saved walk |
| `PUT`, `DELETE trips/{uuid}/places/{place}` | 90 for `PUT` | Places along the walk |
| `GET trips/{uuid}/gpx` | 30 | The GPX file |
| `POST trips/{uuid}/view` | 30 | A ten-minute code for the trip page |
| `GET`, `PATCH`, `DELETE trips/{uuid}/unshared`, `POST trips/{uuid}/unshared/points` | `points` as above | Guarded changes |

### The trip

```json
{
  "uuid": "7b1c9d8a-2f3e-4f57-8d4b-6a1e2c3d4e5f", "name": "Evening walk", "activity": "walking",
  "started_at_ms": 1766052000000, "ended_at_ms": 1766059200000, "utc_offset_s": 3600,
  "totals": { "point_count": 1440, "distance_m": 6210.4, "duration_s": 7200, "ascent_m": 180.2, "moving_time_s": 6400 },
  "bbox": [10.1, 60.0, 10.2, 60.1], "next_seq": 1440, "access": "owner", "updated_at": "2026-03-10T12:00:00.000Z"
}
```

- `ended_at_ms` is absent while the walk is recorded. Until then `totals` holds only `point_count`, `distance_m` and
  `duration_s`. Afterwards it can also hold `descent_m`, `highest_m`, `lowest_m`, `pause_time_s` and
  `average_moving_speed_mps`. The server computes them all.
- `pause_time_s` is time standing still, as the server finds it, not presses of pause.
- `access` is `owner`, `friend` or `link`. A reader who is not the owner gets no `next_seq`, and every number, time and
  `bbox` describes the cut trip.
- `edit_version` is there when the track has been corrected.

### One point

`seq`, `t`, `lat` and `lon` are required. Leave out what the device cannot measure, and never send `0` for it.

| Key | Range | |
| --- | --- | --- |
| `seq` | 0 to 2,000,000 | The point's number in the upload |
| `t` | from 2020 to a day from now | When the position was measured |
| `lat`, `lon` | | |
| `ele` | -500 to 9000 | Metres above **mean sea level**. Convert a height above the ellipsoid, or leave it out |
| `h_acc`, `v_acc` | 0 to 10,000 | Accuracy in metres |
| `speed` | 0 to 350 | Metres a second |
| `bearing`, `compass` | 0 to below 360 | Direction of travel, and where the phone points |
| `pressure` | 300 to 1100 | hPa |
| `steps` | 0 to 10,000,000 | Since the start, **not counting steps in a hidden zone**: they would tell how long somebody was there |
| `battery`, `battery_temp`, `charging` | 0 to 100, -50 to 100 | Percent, °C |
| `net_transport` | `wifi`, `cellular`, `ethernet`, `other`, `none` | |
| `net_type`, `net_signal_dbm` | `2g` to `5g`, -150 to 0 | |
| `net_metered`, `net_roaming`, `net_validated` | true, false | |
| `detected_activity` | `still`, `walking`, `running`, `cycling`, `vehicle`, `unknown` | |
| `satellites` | 0 to 100 | |
| `new_segment` | true, false | No line is drawn from the point before |

Set `new_segment` on the first point after a pause, a restart, a deleted stretch or a hidden zone. The name of a
network, an operator or a cell is never a field.

### Create a trip

`PUT trips/{uuid}` with `{ "started_at_ms": …, "activity": "walking", "utc_offset_s": 3600 }` and a version 4 UUID.
`201` is new. A normal repeat is `200` with the trip as it is. A UUID that belongs to somebody else or was
deleted is `404`. `walking` is the only activity.

If the recording starts or ends inside a hidden zone, send the time of the first or last **uploaded** point. The time
somebody left home gives the place away too. So wait for the first such point before you create the trip.

Only a walk that is [shared live](#live-walks) before it has a position is created empty, with the time of the request.
Then send `"start_at_first_point": true` beside `points` in the first batch, and the trip starts at the `t` of `seq` 0.
A privacy cut on a fenced, running upload moves the start to its first remaining point, or the next visible one if empty. If no point remains to upload, delete the empty
reservation and keep the original on the device. Never send the time the person stopped inside a hidden zone.

**When a batch may still arrive.** Before renumbering points after a lost reply, repeat the PUT with
`"fence_upload": true`. This one repeat advances an upload counter under the same lock as a batch. Save the positive
integer `upload_epoch` returned beside `trip` together with `trip.next_seq`. Include it beside `points` in subsequent
batches. An omitted counter in a points request means zero. A stale batch writes nothing and gets `409` with `next_seq` and `upload_epoch`.
This counter is independent of live sharing. A regular PUT never advances it.

If the reply is missing either number, wait and try again without cutting or renumbering the uncertain batch.
For newly confirmed points inside the zone, delete their original numbers before continuing. Only renumber the unsent
suffix. If the person stops at the last movement while a batch is uncertain, take the same checkpoint before
deleting the discarded tail. Keep the full range to delete even if the local queue is already shorter.
A device that has never requested a fence can still upload without sending this field.

### Send points: the numbering

```
POST trips/{uuid}/points
{ "points": [ { "seq": 0, "t": 1766052000000, "lat": 60.1, "lon": 10.2, "ele": 803.5 },
              { "seq": 1, "t": 1766052005000, "lat": 60.10004, "lon": 10.20003 } ] }
200 { "accepted": 2, "next_seq": 2 }
```

A batch holds 1 to 500 points, numbered without a gap. A point that a hidden zone took gets no number. The server keeps
`next_seq`, the number it expects next, which never goes down.

| The batch begins | What happens |
| --- | --- |
| at `next_seq` | It is stored |
| below it | Points already received are ignored, also those deleted since. The rest is stored |
| above it | `409 api.error.trip_seq_gap` with `next_seq`. Send again from there |

So a repeat and two uploads at once are safe. A `422` stores nothing:

- On a field of one point, such as `points.2.lat`: drop that point, renumber those after it, and send the rest.
- On `points` or a `seq`: the numbering is wrong. Drop nothing, read `next_seq` again and renumber.

Send everything before you end the trip. Points that come later are stored, but the server then computes the whole trip
again. Points after an end that was cut off are acknowledged and not stored.

### Delete a stretch

`DELETE trips/{uuid}/points?ranges=10-42,60-61` deletes those `seq` numbers, both ends included, at most 100 pairs. The
answer is `{ deleted, next_seq }`. A device uses it to remove a hidden zone from old trips, without sending the zone. A
deleted stretch cannot come back.

### Cut the ends off a trip

`POST trips/{uuid}/trim` with `from_seq` (the first point to keep), `to_seq` (the last) or both deletes the rest for
good. The trip must have ended and at least two points must remain (`api.error.trip_trim_too_short`).

### Rename and end

`PATCH trips/{uuid}` takes `name` (1 to 120 characters), `description` (at most 4,000, blank clears it), `ended_at_ms`
and `lang` (`nb`, `nn`, `en`, `es`). An end can be sent again and not removed. When a trip without a name ends, the
server names it after places on the map, and `lang` chooses the language. `in_stats: false` leaves the trip out of
[the statistics](#walking-statistics). It leaves out the `share_hide_ends_m` of the account at each end, so that the
name does not tell where somebody lives. **At 0 it looks at the whole track.** It never replaces a name a person typed.

### My trips

`GET trips?limit=&cursor=&since=` answers `{ trips, deleted, full, server_time, next_cursor }`, newest first.

To keep a copy up to date, send the `server_time` from the first page of the last complete read as `since`, with every
page. `trips` then holds what has changed, renamed and corrected trips too, and `deleted`, on the first page, what is
gone, as `{ uuid, deleted_at }`. With `full: true` you get the whole list, because `since` was missing or older than the
90 days that deletions are remembered. Read every page, then drop what was not in it.

### One trip and its track

`GET trips/{uuid}` answers `{ trip, track, description, places }`, with a few more keys for a trip that is shared with
you.

- `track` is lists of equal length: `t`, `lat`, `lon` and `ele`, with `null` for a height that is unknown, and their
  `count`. `starts` holds the positions in the lists where a new segment begins.
- `max_points` (2 to 20,000, which is the default) thins a longer line and keeps its shape.
- `fields=seq,speed,h_acc` adds columns from [One point](#one-point), for the owner only. With `seq` nothing is thinned.
- `preview_m=200` shows the owner what a share that hides 200 m would show.

### The GPX file

`GET trips/{uuid}/gpx` has the track, times and heights, and the trip's name, description and places. It never has the
sensor values. `plan=1` leaves out the places a new share would not show. Somebody else's trip comes cut, and needs a
share that allows the file, else `403 api.error.share_no_gpx`.

### Trip notes and places

`PUT trips/{uuid}/places/{place}` saves a place under a UUID the device makes: `kind`, `lat`, `lon`, `name` (at most 120
characters), `note` (500), `only_for_me` and `show_near_ends`. A trip has at most 50, and must have ended. `kind` is one
of `parking`, `bus`, `toilet`, `water`, `shop`, `hut`, `shelter`, `campfire`, `bench`, `fishing`, `swimming`, `view`,
`caution`, `danger` and `other`.

A place in the hidden part of a trip is left out for others, unless `show_near_ends` is true. Moving a place resets that
choice.

### Correct a saved walk

`GET trips/{uuid}/corrections` gives the track at full detail with its `revision`, whether there is something to `undo`,
and `spikes`, the points that look like GPS errors. `original=1` gives the track before corrections, `cleanup=1` the
`seq`, `lat` and `lon` of every position that is still stored.

The trip must have ended. `POST` takes that `revision` and an `action`:

| `action` | With | |
| --- | --- | --- |
| `remove`, `trim`, `spike` | `first`, `last` | Take out a stretch, keep only it, or remove one error |
| `spikes` | | Remove every error the server finds |
| `selection` | `ranges`, `moves` or both | Take out up to 100 stretches (`10-42,60-61`), move up to 100 points (`{ index, lat, lon }`) |
| `details` | `name`, `description`, `places` | Change these. `places` is the whole list: **one that is missing is deleted**. `selection` takes them too |
| `undo` | | Take back the last correction |

The numbers are positions in the track of that `revision`, not `seq`. `preview: true` measures the result without
saving, but not with details or `undo`. A `412` means the track has changed: read it again. Corrections can be undone,
so the removed points stay on the server. To hide a place for good, delete the stretch.

### Delete a trip

`DELETE trips/{uuid}` is `204`. Everything about the trip goes, its shares too. A `404` means it was already gone, so
count it as done. The UUID is remembered for 90 days for the owner's other devices. A device that is still recording a
trip that was deleted elsewhere keeps the walk and uploads it as a new trip.

### Conditionally delete an unshared trip

`GET trips/{uuid}/unshared` answers `{ trip, revision, has_shares }`. `DELETE` with that `revision` deletes the trip
only if nothing has changed and nobody can see it. Otherwise the answer is `412`.

### Guarded upload and finish

`PUT trips/{uuid}?revision=1` adds `revision`, `generation` and `pristine_upload` to its answer.
`POST trips/{uuid}/unshared/points?revision=…` and `PATCH trips/{uuid}/unshared?revision=…&next_seq=…` store points and
end the trip only while it is exactly as this device left it and is not shared. This `PATCH` needs both `name` and
`ended_at_ms`. Use them where two tabs or devices may hold the same walk.

### The trip page for the app: a ten-minute code

For a trip that has ended, `POST trips/{uuid}/view` answers `201 { code, url, expires_at }`. The page at `url` shows the
owner's whole trip, ends included, without signing in. An app opens it in its own web view. Never offer it as a link to
share.

The ten minutes are for opening the page. After them the code is a `404` everywhere, also when the page is loaded again,
but a page that is open keeps the trip and does not ask about the code.

## Walking statistics

For the owner alone. No share, link or preview shows any of it.

| Route | |
| --- | --- |
| `GET stats` | Every day with a walk, the typical hours of each month, records and unfinished recordings |
| `GET stats/months/{YYYY-MM}` | The hours and walks of each day in a month. A month without walks is an empty answer |

- **What counts:** a finished walk of at least 200 m outside drives, unless its owner has set `in_stats` to false. Each
  stretch counts in the local hour it began, with the time offset of the recording. Pauses are not moving time.
- **Values** come as `[metres, moving seconds, steps, metres climbed]`, with active kilocalories as a fifth number only
  when `weight_kg` is set. `null` means not measured, and 0 is a measurement.
- **A day** is `[date, values, walks started, coverage]`. `coverage` counts the walks behind the numbers, those with
  steps and those with climb. The object `coverage` has the same for each month, each year and `all`, so that a walk
  past midnight is not counted twice.
- **`records`** has the longest distance and the highest point as `[metres, trip]`, the most climb and steps as `[value,
  date]`, and `streak` as `[weeks, first Monday, last Sunday]`.
- **Calories** are an estimate from speed and today's weight, also for earlier walks. They do not know about terrain,
  climb or a heavy bag.

The answer that ends a walk, and `GET trips/{uuid}` for its owner, also have `walk` with `distance_m`, `moving_s`,
`steps`, `ascent_m` and, with a weight, `active_kcal`. It is absent for a trip that is still recorded or has no walking
in it.

## Old trips on the map

| Route | |
| --- | --- |
| `GET trips/lines?bbox=&friends=&limit=` | Lines of finished trips |
| `GET trips/heat?bbox=&z=&friends=&lines=` | The heatmap |
| `GET trips/shared?limit=&cursor=` | Trips friends have shared |
| `POST trips/shared/seen` | Sets the badge to zero |

A box tells where somebody looks. Round it, and do not send a small box near a hidden zone: rules R19 to R21 of
[map-screen.md](map-screen.md).

### Ghost lines

The answer is a GeoJSON `FeatureCollection` of simplified lines, newest first: 100, or up to 200 with `limit`.
`truncated` says that there are more. Each has `uuid`, `name`, `started_at_ms` and `distance_m`. `friends=1` adds
friends' trips as they are shared, with `owner_name` and `owner_username`.

### The heatmap

Ask with `lines=1` for the walks. Round the request to the region in R30, even without hidden zones.
The same 64-tile validation applies. Lower `z` to fit the region. It has no effect on the geometry or colour.
The private response has `server_time` and `trails`. Each trail groups identical geometry once.

- `walks` is a nonempty list of the trips following this geometry, newest first. Each has `uuid`, optional
  `name`, `started_at_ms` and `distance_m`. With `friends=1`, a shared walk has `owner_name` and
  `owner_username`. Its line, distance and time all come from the cut.
- `parts` is a nonempty list of `{ "n": 2, "line": [[10.0, 60.0], [10.01, 60.01]] }`.
  Draw each part separately. A single pair is a dot. Never link parts. In fixed 20 m squares of the map
  plane, each walk counts once, up to 12. `n` is that count averaged and rounded along a short stretch
  (up to 100 m of the plane between vertices). Squares never determine the path.
  After counting, the server rounds local bends for display, keeping within 10 m of each corner. Segment
  ends, including cuts, stay fixed. A colour change on a curve shares one point between the two parts.
  Use these display lines for hit testing. Read the walk itself for its recorded positions.
- The server refuses an incomplete picture with `422 api.error.out_of_range` on `bbox` above 10,000 walks
  or 3 million line samples. A smaller region can be requested. Do all hit testing locally.

Without `lines` or with `lines=0`, the older apps receive cells as before.

`{ "cell_m": 50, "cells": { "lon": […], "lat": […], "n": […] } }`: three lists of equal length, with the middle of each
square and the number of trips that pass through it. `z` is the map's zoom, 0 to 22. The squares are 50 m of the map's
plane at zoom 13 and closer, which is about 25 m on the ground in Norway, and double for each step out. They double
further if the answer would hold more than 20,000. A box of more than 64 map tiles across or down is
`422 api.error.out_of_range` on `bbox`, because no screen shows one.

### Trips shared with me

A list of [trips](#the-trip), each with `owner`, `shared_at`, `new`, `gpx` and `cut`. A trip shared in two ways is there
once.

## Sharing

Only the owner shares a trip, and only after it has ended.

| Route | Limit a minute | |
| --- | --- | --- |
| `GET trips/{uuid}/shares` | | Its shares |
| `POST trips/{uuid}/shares` | 30 | Share |
| `PATCH`, `DELETE trips/{uuid}/shares/{id}` | | Change, withdraw |
| `GET`, `PUT`, `DELETE trips/{uuid}/friend-share/{id}` | 30 for `PUT` | One friend, conditionally |
| `GET /api/shared/{code}` | 60 | The trip behind a link |
| `GET /api/shared/{code}/status` | 300 | Whether the link still works |
| `GET /api/shared/{code}/gpx` | 60 | Its GPX file |

### A share

```json
{ "id": "…", "kind": "link", "code": "…", "url": "https://turlink.no/t/…", "hide_ends_m": 200, "gpx": false,
  "created_at": "…", "expires_at": "…" }
```

`kind` is `link` (anybody with the address), `friend` (one friendship, named in `friend`) or `all_friends` (all of them,
future ones too). A link's code is 22 letters and digits. A share without `expires_at` lasts until it is withdrawn.

### Make, list, change and withdraw

`POST` takes `kind`, and `friends` (up to 50 friendship ids) for `friend`. `hide_ends_m`, `gpx` and, for a link,
`expires_in_days` (1 to 365, `null` for never) come from the account's settings when left out. The answer is
`201 { "shares": […] }`. Sharing again with the same friend changes the share there is. Somebody who is not a friend is
`api.error.not_friends`, a walk under way is `api.error.trip_running`.

#### Conditional direct grants

`friend-share/{id}`, where `id` is the friendship, changes one friend's share only if it is as you saw it.
`GET ?username=` gives `share`, with a `version`, or `null`. `PUT` takes `username`, `expected` (that share, or `null`),
`hide_ends_m`, `gpx` and, for a new share or one that shows more than before, the trip's `revision`. `DELETE` takes
`username` and `expected`. A mismatch is `412`.

On `/account`, `POST` and `PATCH shares` also take `expected_grants`, or `expected_hide_ends_m` with `expected_gpx`.

### Reading a trip that someone else owns

The server cuts `hide_ends_m` off each end of the track before it computes anything, so no number tells where a walk
began. The reader gets `t`, `lat`, `lon`, `ele` and `starts`, never the sensors, and asking for `fields` is `422`.

The answer adds `owner` (`name`, and `username` for a friend only), `cut` (`start_m`, `end_m`, `empty`) and `gpx`.
`empty` means the walk was too short to show anything. `X-Share-Remaining-Ms` tells how long a share that expires has
left. Remove the trip from the screen then. If two shares reach the same friend, the one made for that friend decides.

### By link or view code (no account)

`GET /api/shared/{code}` answers as above, without the owner's username. A code that never existed, was withdrawn, has
expired or belongs to a banned account is the same `404`. One IPv4 address or IPv6 /64 gets 60 failed lookups a
minute across trip, status, GPX and live links. Each request reserves a place until the answer comes back. Once the
allowance is used, even a working code gets `429` until it resets.

#### Whether a code still reads

`GET /api/shared/{code}/status` is `204` or `404`. An open page asks once a minute while it is visible, and removes the
trip on `404`. The page of an owner's view code does not ask.

## Friends and blocks

| Route | |
| --- | --- |
| `GET friends`, `POST friends` | List, ask |
| `POST friends/{id}/accept`, `DELETE friends/{id}` | Accept. Decline, cancel or remove |
| `GET blocks`, `POST blocks`, `DELETE blocks/{id}` | |
| `POST friends/conditional`, `POST friends/{id}/conditional/accept`, `DELETE friends/{id}/conditional` | Only if nothing has changed |
| `POST blocks/conditional`, `DELETE blocks/{id}/conditional` | |
| `GET activity`, `POST activity/{id}/read` | What has happened between friends |

Asking for somebody by username is limited to 20 an hour for each account, over both mounts and whatever the answer.
Blocks and live offers count too.

### A friendship

```json
{ "id": 12, "state": "pending", "direction": "incoming", "user": { "name": "Ola", "username": "ola" }, "created_at": "…" }
```

`POST friends` takes `{ "username": "ola" }`. `201` is a new request, or a friendship at once if the other person had
already asked. `200` returns what was there. **There is one refusal**, `api.error.friend_unavailable`: for a name that
does not exist, your own, a banned account, a block in either direction, and somebody who takes no requests. It never
says which.

`POST friends/{id}/accept` answers `200` with `friendship`. Send it again if the answer was lost: it is `200` again, with
the same friendship. For anybody but the person who was asked, and for a request or a friendship that has ended, it is
`404`.

A new friend can read trips already shared with all friends. Ending a friendship tells nobody. It ends the shares made
for that friend, and live sharing between the two.

### Blocks

`POST blocks` with a username ends the friendship and any request, and stops new ones. The other person is not told. A
link they already have keeps working after a block or an ended friendship. Tell the person, who can withdraw it.

### Conditional friendship and block changes

These take the `username` you saw and answer `412` if the relationship is another by now. `POST friends/conditional`
takes `incoming_id` to answer a request that is waiting. The `DELETE` of a friendship takes `action`: `decline`,
`cancel` or `remove`. `POST blocks/conditional` takes `expected`: `{ id, state, direction }`, or `null` for no
relationship.

To ask from a route, send `POST friends/conditional` with `username` and `byline` (the public route UUID).
This can only create a new request. The route must still credit that account under that name. A missing
publication, a mismatched or malformed byline, or sending both `byline` and `incoming_id` gives the same
`422 api.error.friend_unavailable`. Never retry a failed byline request with the username alone.

## Live walks

### Live consent for one walk

Live sharing is a choice of its own for one walk. It lasts at most eight hours, and the device that records must renew
it.

| Route | |
| --- | --- |
| `GET live` | Friends' walks now, at most 100 |
| `GET live/{uuid}`, `GET live/{uuid}/changes?source=&epoch=&since=` | One walk with its trail, or what is new |
| `GET trips/{uuid}/live` | The state of my own sharing |
| `PUT trips/{uuid}/live` | Start, or replace who can see it. 30 a minute, with the public link |
| `POST trips/{uuid}/live/lease` | Renew |
| `POST trips/{uuid}/live/requests` | Offer it to somebody who is not a friend yet, with a friend request |
| `PUT trips/{uuid}/live/public`, `PUT trips/{uuid}/live/public/protected` | [A public link](#public-live-walks), optionally with a password |
| `DELETE trips/{uuid}/live`, `DELETE trips/{uuid}/live/{friendship}` | Stop for all, or for one |

**The secret.** Before the walk's first `PUT trips/{uuid}?revision=1`, the device makes 32 random bytes and sends them
as `live_secret`, 43 characters of base64url. Only that first request can bind it, so a walk created without it can
never be shared live. It proves that the request comes from the recorder. Never log it.

**The state** has `generation`, `epoch`, `consent_epoch`, `version`, `pulse`, `active`, `audience` (`{ id, state }` of
each friendship), `server_ms`, `source_until_ms` for the lease, `grant_until_ms` for the eight hours and `public_mask`.
The two deadlines are `null` until something is shared. With a public link, `GET trips/{uuid}/live` also returns
`public_viewers` when the count is available.

**The proof.** Starting, renewing and offering all send `live_secret`, `generation`, `revision`, `next_seq`, `epoch`,
`version` and `share_from_start: true`. They come from the last answers of the upload and of `GET trips/{uuid}/live`. If
one is out of date, the answer is `412`. Read the state again. Go on only if it is `active` and shows the walk to the
people the person chose. Otherwise ask the person again.

| Sent as well | What it is |
| --- | --- |
| `mode` (`selected`, `all`, `online`), `friends` | For `PUT`: the exact friendship ids. `all` and `online` must name every friend there is, so a future friend is never included |
| `eligible` | The points that may be shown, `0-3,8-9`, or `-` for none |
| `confirmation` | A new UUID for each decision, required for a public link. If the answer is lost, a `DELETE` with it stops that decision and no later one |
| `pulse` | For the lease: the number in the last state |
| `username`, `operation` | For an offer: whom, and a new UUID |

For `online`, the server first verifies the complete list of accepted friendships, then keeps only those whose
account fetched `GET live` in the preceding 30 seconds. This is a snapshot. Someone joining later gets no grant,
and closing the map leaves an existing grant in place. The answer names the chosen subset in `audience`.
A stale list returns `412`. Nobody online returns `409` and leaves any previous grant unchanged.

`DELETE` needs only `generation` and `epoch`, and for one friend `version`, so any signed-in device can stop it. Repeat
it until the answer is `204`, and read the state again after a `412`. Without a network, stop renewing, and the walk is
hidden within 60 seconds, or 30 minutes for a link that waits.

### Live recorder and display projection

- Every batch sends `live_secret` and `live_revision`, the last `revision` received, and gets a new one. While the walk
  is shared it also sends `live_epoch`, the state's `consent_epoch`.
- If an answer is lost, send exactly the same batch again. A batch from another writer or under an old revision hides
  the walk, and it can then not be shared again.
- A lost batch that is too large for the connection can go in smaller ones. First repeat the `PUT` with `revision=1` and
  `fence_upload`. Its `next_seq` says whether the batch was stored, and its `revision` is the one to go on from.
- A rename changes the revision. Read it with `PUT trips/{uuid}?revision=1` before the next batch.
- Renew every 20 seconds, also in a pause. The lease lasts 60. Send uploads and renewals one at a time, and let a long
  upload stand back for a renewal or a stop. A walk that is being recorded grows while it is sent, so end its turn with
  what was queued when it began.
- A lost answer or a `5xx` does not end the sharing. Try again until the lease has run out by a clock that nobody can set,
  and send no position before a renewal is confirmed. Tell the person when the sharing ended without their Stop.

What friends see is a copy made for display: the trail simplified to 5 m and the last position, never heights, speed or
sensors. `src/models/live_projection.rs` makes it.

### Live sharing and activity from the app

A walk in `GET live` has `friendship_id`, `uuid`, `source`, `name`, `username`, `epoch`, `projection_version`,
`position` (`{ lat, lon, t }` or `null`), `server_ms` and `valid_until_ms`. A single walk adds `chunks`, `reset` and
`replace_last`. Ask for `changes` with `source`, `epoch` and, as `since`, the `projection_version` you have.

- Show it for at most `valid_until_ms - server_ms`, 30 seconds or less, counted from when the request was sent. Then
  remove it, and at once on a `404` or `401`.
- With `reset: true`, replace the trail. Otherwise remove the last chunk if `replace_last` is true, and add the new
  ones. `join` says that a chunk continues the one before. Draw no line across anything else.
- Ask every 10 seconds while the map is visible. Keep positions in memory only.
- After no answer or a `5xx`, try again after 1 and 2 seconds. Leave the friends on the map meanwhile, within that time,
  and take them away when both tries have failed.

**Hidden zones never leave the device**, so the device alone keeps them out of a live walk. Friends see everything else,
both ends too: the setting that hides the ends does not apply, and the client must say so first. An app ends live
sharing for good if the person changes a zone during the walk, because it can no longer be sure of points already sent.
It stops the sharing, and later batches carry none of the three `live_` keys.

`GET activity?before=` lists 20 items, newest first, with `next` or `null`: `{ id, kind, name, username, read }`, where
`kind` is `request`, `accepted` or `share`. Skip a kind you do not know.

### What ends a live share

| When | |
| --- | --- |
| It is stopped, the walk ends or is deleted, the account is banned or deleted | At once |
| A friend is removed, blocked or withdrawn | At once, for that friend |
| The app's sign-in that started or last renewed it ends | At once |
| The device goes silent, or its browser is signed out | Within 60 seconds, or 30 minutes for a link with `wait_for_contact` |
| Eight hours have passed | Until the person confirms again |

### What the server keeps, and for how long

It keeps the secret's hash until the walk ends, and a hash of each offer as long as the account, so that a repeat is
recognised. The display copy goes when sharing stops. If it runs out, or the last friend is removed, nobody can read the
copy, and it goes within about an hour. The trip and its points are not touched.

### Private friend updates

A page on a developer's site can be told when to read again. `GET /account/updates` gives its session a private channel
on the WebSocket `/updates`, or `204` where this is off, as it always is in production. `POST /account/updates/auth`
signs in to it. The only message is `changed`, and the page then reads again. Apps ask instead.

A page that shows a public route also joins `private-routes.{uuid}`, which any account may. It says `changed` when a
reviewer has decided something about the route, never what or by whom. Without the socket, somebody with a photo in
review on the open route asks once a minute.

On `/account`, `GET trips/shared` also gives `seen_through`. Sent as `X-Seen-Through` with `POST trips/shared/seen`, it
marks only what the person has seen. It is valid for ten minutes.

## Public live walks

`PUT trips/{uuid}/live/public` sends the proof, `eligible`, `confirmation` and `public_mask`, a sum of what the link
shows:

| 1 | 2 | 4 | 8 | 16 | 32 | 64 |
| --- | --- | --- | --- | --- | --- | --- |
| trail | position | summary | graphs | name | username | picture for link previews, needs 1 |

A link needs one of the first four. `0` removes it while friends keep seeing the walk. Without friends, use
`DELETE trips/{uuid}/live`. While there is a link, send the mask also when you renew, change the friends or make an
offer, or the answer is `412`. `public_route` can add a planned route the person has chosen to show: a JSON string of
lines, at most 8,000 points and 256,000 bytes, without parts that touch a hidden zone.

`wait_for_contact: true` keeps the link when the device loses contact. Each renewal then lasts 30 minutes and not 60
seconds, and the owner state has `public_waits: true`. The viewers' answer has `silent_since_ms` once the device has been
silent for a minute, and the same link goes on when it is back. After 30 minutes the sharing ends. A `DELETE` that never
arrives leaves the last picture up for as long, so say that to the person. Such a link cannot stand together with friends
(`412`). Send the wish with every change of the link. An older server ignores it.

The answer has `public_short_code` (22 characters). Link to `/w#CODE`. The part after `#` never reaches a server log.
With 64 there is also `public_preview`, for `/w/{public_preview}#CODE`. Tell the person that other services may keep
that picture.

`GET /api/public-walk?since=version` with `Authorization: Bearer CODE` reads the walk (300 a minute). Ask every five
seconds. The answer is valid for at most 15 seconds. `reset` and `replace_last` work as for friends. Each chunk
contains the fields the mask allows from `{ path, stats, graphs }`. The `path` field has the same format as a friend’s chunk.
On `reset: true`, replace the planned route with `public_route` or clear it if absent. Keep it between resets.
`404` means the walk is no longer available.

Send a random UUID per tab in `X-Live-Viewer`. The owner and viewers using the link can see `public_viewers`,
the number of tabs that checked the link in the last 15 seconds, up to 1,000. If the cache is busy or unavailable,
the field can be absent. Do not show zero in its place.

### Password-protected live walks

Use `PUT trips/{uuid}/live/public/protected` with the same proof and a separate `password` in the JSON body.
Use at least eight Unicode characters, at most 72 UTF-8 bytes, without control characters or leading or trailing whitespace. This
separate route ensures an older server cannot ignore the password and publish a link. Preview pictures are
forbidden. Stop an existing link before switching protection or replacing the password. A protected link starts
without friend grants. The owner sees `public_protected` in the state. A renewal still sends just the mask and
ordinary proof. Android sends the password separately from the link.

A valid protected code gives `401` until unlocked. Send `POST /api/public-walk/unlock` with the same bearer code
and JSON `password`. A match gives `200 { "access_token": "…" }`. Keep this only in memory and send it in
`X-Live-Access` alongside the original bearer code with each poll. The server checks both for this publication
on every read. Discard the display on `401` or `404`. Incorrect passwords give `401`, invalid input `422`,
expired or unknown links `404` and too many attempts `429`. Send no secrets in addresses, previews or logs.

## Weather

`GET /api/weather?lat=59.91&lon=10.75` (60 a minute) is MET Norway's forecast. The weather, the warnings and the radar
are the same for everyone, so ask without a token or cookies. The forecast and the rain are `404` unless `YR_ENABLED` is
on. How the server asks and keeps answers is in [weather.md](weather.md).

The server rounds the place to two decimals, about a kilometre. Send no more than that. Only Norway is answered, and the
rest is `422 api.error.out_of_range`. What to send near a hidden zone is rule R46 of [map-screen.md](map-screen.md).
`503 api.error.weather_unavailable` means there is no forecast to give.

| Key | |
| --- | --- |
| `place`, `height` | `{ name, name_en }` of something named within 5 km, and metres above the sea |
| `updated`, `fetched`, `expires` | When MET made it, when we got it, until when it is current |
| `stale` | It has expired and there is no newer one. Show `fetched` |
| `now`, `hours` | `time`, `sym` (MET's symbol), `t` and `feels` in °C, `rain` in mm, `chance` in percent, `wind` and `gust` in m/s, `dir` (degrees, where the wind comes **from**) |
| `span` of an hour | `sym`, `rain` and `chance` cover this many hours, when it is not one |
| `days` | Up to nine: `date`, `partial`, `sym`, `tmin`, `tmax`, `rain`, `chance`, `wind`, `gust` |
| `sun` | `state` is `rises_and_sets` (with `rise`, `set`), `midnight_sun` or `polar_night` |
| `icons` | The path of a picture for each symbol |

What MET left out is absent, never `0`. Days follow Norwegian time. An answer can be hours old, so find the current hour
by the clock. Show "Data from MET Norway" wherever the forecast is shown.

### Rain in the next two hours

`GET /api/weather/rain?lat=&lon=` has its own 60 a minute. `radar` is `ok`, `down` (no measurements now) or `none` (no
radar sees the place). With `ok`, `rates` holds pairs of minutes after `from` and mm an hour, about five minutes apart.
`kind` is `rain`, `sleet` or `snow`. **`down`, `none` and a missing step never mean dry.**

## Warnings

Avalanche, flood and landslide warnings from NVE and weather warnings from MET, for the whole country. No request names
a place: the device works out what applies where. All three routes share 60 a minute and are `404` unless
`WARNINGS_ENABLED` is on. MET's need `YR_ENABLED` too: without it `sources` has no `weather`, and its texts are `404`.

| Route | |
| --- | --- |
| `GET /api/warnings` | Each source's state, and the warnings in brief |
| `GET /api/warnings/shapes/{hash}` | Their areas as GeoJSON. The hash is in the list. On `404`, read the list again once |
| `GET /api/warnings/texts/{source}/{lang}` | The full texts of `avalanche`, `flood`, `landslide` or `weather`, in `nb` or `en` |

`sources.{source}` has `state`, `fetched` and `shapes`:

| `state` | |
| --- | --- |
| `ok` | Current. An empty list means that nothing is warned |
| `old` | An older copy. Say when it is from |
| `unavailable` | The list is absent. **Never show this as "no warnings"** |

- `avalanche` is a list of periods with `date`, `from`, `to` and `levels` by region number. Levels are 1 to 5. `0` is
  not assessed, and a region that is missing is unknown. Neither is low.
- `flood`, `landslide` and `weather` list warnings with `id`, `level` (2 yellow, 3 orange, 4 red), `from`, `to` and
  `area`. Weather adds `event` and `area_en`, its level is `0` for a colour we do not know, and warnings at sea are left
  out.
- A warning without a shape applies everywhere.
- NVE is asked for today and the two days after it. Say that nothing is warned only for those days, and only while the
  source is `ok`.

Credit the source with every warning, and link to it.

## The radar

`GET /api/radar` (60 a minute) lists pictures of the last hour's rain and snow over mainland Norway: `state` (`ok`,
`old`, `unavailable`), `pictures` (`time`, `url`, oldest first, at most 13), `bounds`, `next` (when to ask again) and
`out` (radars that are down). `GET /api/radar/{time}.png` (300 a minute) is one picture in Web Mercator. It stays an
indexed PNG with 4 bits a pixel and no interlacing, because the apps read its rows themselves. Both are `404` unless
`RADAR_ENABLED` is on and `YR_USER_AGENT` is set.

A pixel that is fully clear is dry. A faint grey one is a place in Norway that no radar sees, and a white one with
opacity 1 of 255 is outside Norway, where nothing is known. The rest is rain. **Never call a place dry when the state is
`unavailable`, the pixel is one of those two, or it is within 240 km of a radar in `out`.** A radar there without `at`
can be anywhere.

## What's new

`GET /api/changelog/{locale}`, where the language is `nb`, `nn`, `en` or `es`. Another one is a `404`. It needs no
account, and has an `ETag`. How the list is made is in [changelog.md](changelog.md).

```json
{ "releases": [{ "date": "2026-12-29", "platform": "Web", "version": "v2026.12.29", "notes": ["Tap Layers …"] }] }
```

The newest release is first. `platform` is a name to show, in the language asked for. `version` is the tag of the
website or the version in the store.

## Adopting a guest's trips

Rule R10a of [map-screen.md](map-screen.md) says when the client asks whether to move a guest's trips to the account.
Yes uploads each with the ordinary routes: `PUT`, batches, `PATCH`.

## Route plans, submissions and reports

| Route | Limit | |
| --- | --- | --- |
| `GET`, `POST route-plans`, `GET`, `PUT`, `DELETE route-plans/{id}` | 30 `POST` and `PUT` a minute | A private library of routes |
| `GET`, `POST contributed-routes`, `GET`, `PUT`, `DELETE contributed-routes/{id}`, `POST contributed-routes/{id}/withdraw` | 20 `POST` and `PUT` an hour | Routes suggested for everybody |
| `GET routes-in-review`, `GET routes-in-review/{id}` | | Your own new routes that wait for a reviewer |
| `GET contributed-routes/{id}/edit` | | Read the published version to edit |
| `POST contributed-routes/{id}/revisions` | Shares the 20 submissions an hour above | Suggest changes to an existing public route |
| `GET /api/routes/{id}/history?before=` | 120 a minute | Approved versions, newest first |
| `POST route-reports/photos` | 60 an hour with route photos | Reserve one private attachment |
| `GET /api/routes/report-photos/{id}/{size}` | 240 a minute with route photos | A currently published report photo |
| `POST route-reports` | 20 an hour | Something is wrong with a route |
| `GET /api/routes/{id}/reports?revision=` | 120 a minute | Approved observations |

A route is `{ title, description, source, segments, places }`: `source` is `gpx`, `drawing` or `walk` (the server sets
`copy`), and `segments` are lists of `[lon, lat, height or null]` with at most 100,000 points in all. The body of a plan
or a suggestion may be 8 MB, that of a report 16 KiB. An account has at most 500 plans.

`title` has 1 to 120 characters on one line and `description` at most 4,000. A route has at most 50 places, each with a
`name` of at most 120 characters on one line and a `note` of at most 500. A `422` names the part to correct: `title`,
`description`, `places`, or `route` for the line.

Send the `revision` a change started from. A `412` means the version has changed. If you lose the reply to a
plan save, new suggestion or owner update, repeat the same request. The server recognises the latest saved
version, except for suggestions that have been withdrawn, removed or declined.

Both `DELETE` requests take `{ revision }`. A plan returns `204`. A suggestion returns `200` with the requested
`{ id, revision }`. If the route is already absent from your account, including when the ID belongs to someone else,
the answer is the same. A different revision of a route still in your account gives `412`. Withdrawing a missing
suggestion gives `404`.

`POST route-plans` takes `{ route }`, or `{ copy_id, copy_revision }` to copy a published route at full detail (`409` if
it has changed). `{ plan_id, plan_revision, title }` copies one of your own. `{ plan_id, plan_revision, route }` saves
the open work as another plan, also when the plan it came from has been deleted elsewhere. A `copy` is then a `404`,
because only its plan knew whom to credit.

### Route photos

For a saved walk, `GET trips/{uuid}/corrections?editor=1` returns the current `trip`, full `track`, `revision`
and `undo`, plus `description` and `places` when present. This view omits the spike list and sequence numbers.
Use it for placing photos and choosing the section to submit. A place's `along_m` follows the recorded metres,
excluding gaps. Keep places outside the section, private places and places hidden by the owner's end setting
out of the submission. The `show_near_ends` exception applies only to the end setting.

To attach a photo to a place on your own finished trip, send `place_id` (the place UUID), the current nonempty
trip `revision`, `method: "manual"` and the place's exact `lon` and `lat`. A stale revision returns `412`. A
missing or mismatched place returns `422`. The receipt and private album include `place_id` and `place_kind`.
The pin follows the place. Removing the place leaves the private photo unplaced. While attached, a direct pin
edit returns `422`. Plans and public uploads never accept `place_id`.

A public community route photo upload may include `place_kind` with `method=manual` and the exact
published place coordinates. The server checks the route revision and place. The gallery returns
`place_kind` for these photos. Renaming a place preserves its photos. Removing or relocating it hides
them from the public gallery. The uploader and reviewer both receive 422 if they try to reposition a place photo.

`kind` is `plan`, `trip` or `route` (a public route or outing). `id` is its UUID. The signed-in routes below
give access only to the caller's own photos, including on public routes. All photo responses use `no-store`.

| Route | Answer |
| --- | --- |
| `GET route-photos/for/{kind}/{id}` | Your photos, oldest first |
| `POST route-photos/for/{kind}/{id}` | `201` and the new photo. 60 uploads an hour |
| `GET route-photos/{photo}/{size}` | Your photo, `image` or `thumbnail` |
| `PUT route-photos/{photo}` | Send `{ lon, lat, method }`, `{ description }` or both (5 KiB). Returns the updated photo |
| `DELETE route-photos/{photo}` | `204`, both sizes deleted |
| `GET /api/routes/{id}/photos?revision=` | Public, up to 100 photos, newest first |
| `GET /api/routes/photos/{photo}/{size}` | Public photo. The two public reads share 240 requests a minute |

Both lists return `{ photos }`. A photo has `{ id, lon, lat, method }` and optional `taken_at_ms`, `photographer` and
`description`. `photographer` is the current credited username. Link it to `/ruter/{id}/forfatter?photo={photo}` with the route and
photo UUIDs. Anonymous submissions and older uncredited photos have no byline. The pin's `method` is `gps`, `time` or
`manual`. All three pin fields are `null` for an unplaced photo. The private list also includes `gps: { lat, lon }`
on plans and trips when known. Check it and the pin against [hidden zones](privacy.md#route-photos) before
submitting selected photos, including on retries.

`description` says what the photo shows, in the walker's own words, for those who cannot see it. Use it as the image's
text alternative, and fall back on a text such as “Photo 2 of 4” when it is missing.

- It is optional on upload and on `PUT`, one line of at most 300 characters. Spaces around it are removed, and an
  empty text or `null` means none. A longer text or a control character, such as a line break, gives `422` on
  `description`.
- On `PUT` a missing key changes nothing. `{ "description": "…" }` leaves the pin alone, also for a photo of a place,
  and `{ lon, lat, method }` leaves the text alone. An empty object removes a private pin, as before.
- On a public route a new text waits for a reviewer, and the photo waits with it: the answer has `review: "pending"` and
  the photo leaves the public gallery until it is approved. Say so before sending. This includes photos that came with
  the route. Taking the text away needs no approval, and a declined photo stays declined.
- `photo_ids` selects the photos to copy. Show the proposed public captions before sending a suggestion.
  Optional `photo_descriptions` maps selected photo UUIDs to the words the reviewer will read with the route.
  An omitted object, a missing entry and `null` all mean no caption on the public copy. The album keeps its own text.

On a public route your own list also has `places` while a change you sent in is in review: what it adds, or puts
somewhere new, each with `{ kind, name, note, lon, lat }`. It is left out when there is none, and nobody else gets it.

Upload one photo per `POST`. If the reply is lost, check the list before sending again. A second upload makes
another copy. Along with the pin fields, send these values.

- `revision` is a string. Send the current plan or trip revision (`412` if stale, empty string allowed for a
  followed trip). For public uploads and public lists use the route revision shown on the map (`409` if stale).
- For `route` require a position on upload and update. Require explicit confirmation and send `public: true`. Direct uploads return
  `review: "pending"`. The uploader’s list and pin edits include `review` for these photos (`pending`, `accepted`
  or `rejected`). Merge pending photos into the uploader's preview using account URLs. Only approval makes either
  size available publicly. Declined images remain visible in the owner’s gallery. Older photos and photos reviewed
  with a route can omit this field.
  Omit it for a private plan or trip.
- For a direct route upload, send the optional `locale` (`nb`, `nn`, `en` or `es`) for review feedback by email.
  Missing or unsupported languages default to `nb`. A reviewer can correct an ordinary route photo’s public pin on approval.
- `image` is standard base64 without a data URL prefix. Send JPEG, PNG or WebP up to 12 MiB, 8,192 pixels
  on either side and 25 megapixels. The JSON limit is 16 MiB plus 5 KiB.
- `taken_at_ms` is optional UTC milliseconds from the camera, from 1800 through one day ahead. Omit it or send
  `null` if unknown. Never substitute the upload time. Public uploads credit the signed-in username and appear
  on the contributor page. A plan submitted anonymously keeps its photo credits anonymous too.
- `gps` is `null` or the camera's `{ lat, lon }` with optional `altitude` in metres. Check the position and pin
  against hidden zones before sending. Only this GPS metadata survives in the two AVIF images (long sides at most
  2,048 and 320 pixels). Moving or removing a pin never changes it.

Both image endpoints send `image/avif` for new photos and `image/jpeg` for earlier uploads. Use the response
content type. The URLs and access rules are the same on [every storage disk](self-hosting.md#route-photo-storage).
A storage outage returns `503`. Deleting a photo revokes both URLs immediately.

An account has room for 30 photos per plan, trip or route and 1,000 in all, including copies. Invalid uploads and
full albums give `422`. A busy converter gives `503`. A pin on a walker's published route must be within 100 m of
its current line. Withdrawing the route hides its photos. Publishing again does not bring them back.

### Submit and manage a suggestion

A suggestion is a copy. The trip or plan it was made from stays private, and a person reads it before it is published:
[administration.md](administration.md).

- `GET contributed-routes` gives `open`, the current `terms` and your own suggestions with `status` (`pending`,
  `accepted`, `rejected`, `withdrawn`, `removed`) and `reason`. While `open` is false, sending is `403`.
- Send `route`, `activity`, `grade` (`easy`, `medium`, `demanding`, `expert`), `finish` (`loop`, `one_way`,
  `return_same_way`), `months`, `suitable`, `access`, `changes`, `show_author`, `licence` (`CC-BY-4.0`, `CC0`), `terms`,
  `locale`, and `accepted` and `walked`, both true. `src/http/handlers/api/contributed_routes.rs` has the rest.
- Submit one segment with 2 to 100,000 points. For a saved plan, add `plan_id` and `plan_revision`. A deleted
  plan is accepted unless the route is a `copy`.
- For a finished recording, add `trip_id`, `trip_revision`, `from_index` and `to_index`. Count from zero and
  include both endpoints. If the selection crosses a gap, show the straight line that will join it in the public
  copy and ask first. Without `join_gaps: true`, a selection that crosses a gap returns `422`.
- To include photos, send `photo_ids` with up to 30 chosen UUIDs from that plan or trip. An ordinary pin must
  be within 2 m of the submitted section. A photo attached to a trip place requires that exact eligible place
  in `route.places`, even if the pin is on the line. The place may lie off the line. Keep the place UUID private.
  Unplaced photos cannot be submitted. Approval makes the independent copies public, including any camera GPS
  in both sizes. A public copy stays at the submitted place when the private place changes.
- `PUT` sends a new version with `revision`, `from_index` and `to_index`. It can shorten the line and not extend it, so
  that an end that was left out never shows. The approved version stays public until the new one is approved.
- Each account can submit ten versions in 24 hours, including proposed edits to other people's routes.
  Repeating a new submission or an owner update after a lost reply does not count again.
  A `429` gives the wait in seconds in `Retry-After`.
- `GET routes-in-review` has the new ones that wait for a reviewer, newest first and at most 100, as `routes`: rows like
  those of a [search](#search), with `follow` false. `GET routes-in-review/{id}` answers like the preview of a public
  route, with `waiting: true` and the whole line in `lines`. Once decided on, or withdrawn, a route is in neither and the
  second is `404`. A change to a public route is not a new one.
- `withdraw` takes the route off the map. `DELETE` erases it.

### Suggest changes to a published route

Anyone signed in can suggest changes to a walker's published route while its owner has an account and submissions
are open. The editor gets the approved copy alone. The uploader keeps ownership and control of withdrawal and deletion.

1. Read `GET contributed-routes/{id}/edit`. It returns `id`, `version_id` (the map's string `community_revision`),
   `revision` (the route's integer version number) and `route`. The uploader receives the same public copy as any editor.
2. Send the modified geometry, places and details to `POST contributed-routes/{id}/revisions` in the submission
   format above. Include `revision`, a public summary in `changes` and `show_author: true` to credit the editor.
   When only `places` differ from the approved snapshot, send `walked: false` and `accepted: true` to confirm the
   accuracy and publication of those places. A new route, edited geometry or other route details require both
   confirmations. The server makes that comparison again before accepting the proposal.
   The GPX editor generates a line per change and appends the editor's optional note within the 1,000-character limit.
   Omit recording and plan references, cut indexes, dates and duration. The server preserves the original byline,
   walk date, duration, licence and source credit. The response contains the same `id` and a new `revision`.
3. A changed base returns `412`. A pending proposal or an unchanged route returns `409`. This also applies if you
   repeat a proposal after a lost reply. The original stays public during review and after a refusal. Only the
   sender receives the reason for a refusal.
   A route retained after the owner deletes their account still accepts reviewed edits. The editor gains no
   ownership. If the editor leaves or is banned, the pending proposal stops blocking further edits.

The public history returns `{ revisions, more }` with up to 50 entries. Each has `revision`, `published_at`,
`editor` (nullable) and `changes`. Pass the last ordinal as `before` to read the next page. It omits rejected
and pending versions, old geometry and private review details. Withdrawn routes return `404`.

### Report a route and read observations

Signed-in clients send `POST route-reports` with `route_id`, `revision`, `category`, `message`, `observed_on`
and `locale`. Send both `lon` and `lat` or neither. The date is an ISO calendar day from 1900 through today in Norway.
Use `info`, `obstruction`, `correction`, `danger` or `privacy` and up to 2,000 characters of text.

- Optional `audience` is `walkers` by default or `turlink` for the review team alone. A `privacy` report is always private.
- Optional `photo_ids` is an ordered list of up to three distinct UUIDs. For each photo send
  `POST route-reports/photos` with only `{ image }`, base64 pixels under the [route photo limits](#route-photos).
  Strip metadata locally. Check the original camera location and report pin against hidden zones before sending,
  including on retries. Never send GPS metadata or the capture time. The server also re-encodes without metadata.
- Each upload returns `201` with `{ id }`. It has no readable address until submitted. The uploader alone may attach
  it within one hour. All attachments and the report are saved together. Invalid, expired, reused or foreign IDs give
  `422`. A report returns `201` with `{ id }`, or `200` for the same pending report including audience and photo IDs.

Read `GET /api/routes/{id}/reports?revision=…` for the preview on screen. The existing anonymous rows in `reports`
include `photo_ids` only when there are photos. Fetch each from `/api/routes/report-photos/{id}/{size}` with
`thumbnail` or `image`. Both return AVIF with `private, no-store`. The gallery endpoints never serve report photos.
Each row, each entry of `GET /api/routes/{id}/history` and the `community` of a preview has `locale`: the language of
the page or app it was written in (`nb`, `nn`, `en` or `es`), which is the best that is known of the words' own. Give it
to the screen reader where it differs from yours.
Only published reports on the current line appear, danger first. Text edits preserve them. A changed line, expiry,
resolution or ban also makes saved image addresses return `404`. A report without a place belongs in the panel alone.

## The route catalogue

Walking, ski and cycle routes from the Norwegian Mapping Authority (Kartverket), outings reviewed on them, and routes
walkers have contributed. No token is read, so a guest and an account get the same.
[route-catalogue.md](route-catalogue.md) tells how it is made.

| Route | Limit a minute | |
| --- | --- | --- |
| `POST /api/routes/search` | 180 | Find routes |
| `GET /api/routes/{id}?revision=&part=` | 120 | One route, to look at |
| `GET /api/routes/{id}/author?before=&limit=` | 120 | Public routes credited to the same walker |
| `GET /api/routes/{id}/geometry?revision=&section=` | 30 | The line to follow |
| `GET /api/routes/{id}/line?revision=` | 60 | The whole line, to draw |
| `GET /api/routes/map` | 120 | Where the map tiles are |
| `GET /api/routes/map/{version}/{z}/{x}/{y}` | 3,000 | One vector tile |
| `GET /api/routes/walkers` | 120 | All visible walkers' routes, to draw |

A **route** is a trail as the source has it, with no start, direction or walking time. An **outing** is a way along one
that a person has reviewed, with a start.

`revision` names the published version. When it is out of date the answer is `409 api.error.search_stale`.
If the national catalogue is unavailable, `source: "catalogue"` returns `503 api.error.catalogue_unavailable`.
For `source: "all"`, show matching walkers’ routes if there are any (`200`, revision `"0"`). Without a match the
server returns the same `503`. Offer another try. Only a successful search can show an empty result.
A walkers-only search works independently of the catalogue. Show `notice`, the credit and licence, with each result.

### Routes contributed by walkers

`GET /api/routes/walkers` takes no parameters. Its [example answer](../tests/fixtures/api/walker-map.json) shows
the `routes` array. Each entry has `id`, `community_revision`, `name`, `activity`, `grade`, `total_m` and a simplified
`walker_path` of `[longitude, latitude]` pairs. Use the approved version for the line and the first card. A pending
edit leaves that version visible. A withdrawn route or a banned author's route disappears from the next answer.
The response is `private, no-store`. The web map refreshes it every minute and drops expired lines even offline.

In a search with `source` `walkers` or `all`, these are the rows with `community_revision`. Use that as `revision` when you
open one, and say that a walker made it. They come first and are not in the map tiles, so draw a row's `walker_path`.
`walker_elsewhere: true` is a match outside the box. The preview adds `community`: the description, places, months, who
it suits, author, licence, revision number, editor and what was changed. There a key can be `null`.
The preview's optional `community.page` is the same-site reading path `/ruter/<name>-<code>`. Add the current
language prefix as for other website links. Omit the action when the field is absent, including during the notice
to existing uploaders. Older clients can ignore the field.
A walker's route names itself in `route_id`, and its preview says `covers_route: true`. A row does not, because the map
tiles have no path of it.

Offer the author's other routes only when `community.author` has a name and `community.can_contact` is true. When
the person presses the byline, read `GET /api/routes/{id}/author` with the public route UUID. Every route in the
list must have the same owner and credit that owner's current username, including the route in the address.
A missing or ineligible route returns `404`, as does a cursor outside this list.

The answer is `{ author, routes, more }`. The optional `limit` is an integer from 1 to 20, default 20. An invalid
limit gives `422`. The map asks for `?limit=4` to show the latest four. The selected route keeps its place in
the list, so it may be on a later page. Each row has `id`, `title`, `published_at` (UTC), `activity`, `grade`, `licence`,
`distance_m`, `ascent_m` (nullable) and `drawing` in the same 240-unit square as a search result. `published_at`
is the time of first approval, starting over after a withdrawal. The newest publication comes first, with ties
broken by descending route UUID. An edit updates the details and keeps the route's place.

While `more` is true, keep the same address and set `before` to the final route UUID on the
preceding page. Discard an answer if `author` differs from the byline that opened it. Responses are
`private, no-store`. Open a chosen route by its own UUID without a search revision or part.

When at least two heights are available at distinct distances, `community.profile` contains 2 to 192 pairs of
`[distance_m, elevation_m]` in increasing distance order. The distances refer to the published `total_m` and include
the return for `return_same_way`. An end with no elevation may be missing. Draw the profile against distance and
locate the cursor on the selected version’s public line. On the way back, trace the line in reverse. A search or
favourite never includes a profile.

### Search

It is a `POST` so that the area and the text stay out of logs. The body is at most 4 KiB.

```json
{ "box": [10.6, 59.85, 10.9, 60.0], "text": "lake", "activities": ["walking"], "source": "all", "limit": 50 }
```

| Key | |
| --- | --- |
| `box` | Required. `[west, south, east, north]`, at most 200 km a side |
| `text` | At most 80 characters. Case, accents and small spelling mistakes do not matter. From three letters the whole country is searched, unless too many routes match, and the box says what is near |
| `activities` | `walking`, `skiing`, `cycling`, `paddling`, `riding`, `snowshoeing`, `climbing`, `other`. Walking when left out |
| `source` | `catalogue` (the default), `walkers` or `all` |
| `paths` | Set to `true` to include unnamed catalogue paths and search by nearby place. Defaults to `false`. Independent of the map's switches |
| `limit`, `cursor` | 1 to 1,000, 20 when left out. Send the cursor with the same search |

The answer has `revision`, `total`, `results`, `next_cursor` and `notice`. When the whole country was searched,
`in_area` says how many of the matches are in the box. They come first. A page can hold fewer than `limit`: only a
missing `next_cursor` is the end. The order starts from the middle of the box, so do not call it "nearest to you".
`409 api.error.search_too_broad` asks for a smaller area or more of the name.

With `paths: true`, unnamed paths come after named and numbered routes in each area, longest first. The server
looks for a named peak or place within 500 metres of the path's preview in the local base map when making tiles.
When it finds one, `place` can be used to say “Path near Granlia”. Otherwise use “Path”. Neither is a route name.

| Key of a result | |
| --- | --- |
| `kind`, `id` | `route` or `outing`. The id stays the same between versions |
| `route_id`, `covers_route` | An outing's route, and whether the outing is all of it |
| `label`, `name`, `number` | `named`, `numbered` (show "Route 12a") or `unnamed` |
| `place` | A nearby place, when known, for a path with neither a name nor a number |
| `grade_state`, `grade` | `easy`, `medium`, `demanding`, `expert`: the hardest part. The state can be `graded`, `ungraded`, `unknown`, `partial`, `mixed` or `not_understood` |
| `marking` | `unmarked` or `partly`. Absent does **not** mean marked |
| `crossing`, `crossing_m` | `part` or `all` of it is by boat. Leave those metres out of a length you show |
| `shape`, `sections` | `line`, `loop`, `network`, `sections` (parts that are not joined) or `unclear` |
| `length_m` | A route that is one line or loop |
| `mapped_m` | Combined length of mapped lines on a branched or disconnected route, when known. Already excludes gaps and boat crossings |
| `finish`, `total_m`, `one_way_m` | An outing: `loop`, `one_way` or `return_same_way`, and its length |
| `bounds`, `start`, `starts_inside` | All of it, where an outing starts, and whether that is in the box |
| `marker`, `part` | A point on the line in the box, and the piece it is on. It is no start |
| `drawing` | A small picture: lines of `x, y` pairs in a square of 240 |
| `follow`, `follow_reason`, `follow_lines` | Whether it can be followed as one line, a text key saying why not, and whether it can be followed as several lines |

### Preview

`result` has the keys of a search result and more, such as `added_on`, `access`, `restrictions` and the `outings` of a
route (`src/support/route_catalogue/preview.rs`). `preview.lines` is a simplified picture, **never to navigate by**.
With `part` and `revision` from the search, `preview.detail` shows about 4 km around that place. `sections` lists the
parts of a route that is not joined, longest first, at most 50, each with its own `follow`.

Keep the zero-based `sections[].section` for geometry requests within this revision. The optional one-based
`sections[].position` is for display. When present, `result.axis` gives the order of the strip, south to north
(`ns`) or west to east (`we`). When that order is unclear, both fields are absent. Show `section + 1` without a
directional strip.

A suspended outing has no `start`, `end`, `access` or `reviewed_on`, because those are what is in doubt.

### The line to follow

For something with `follow` or `follow_lines`. `revision` is required, and `section` chooses a part. Whether it may be
followed is checked at every request, and a refusal is `409` with a `catalogue.follow.*` key.

- An outing's `line` is in the order it is walked, the way back too. `turns_at` is where it turns.
- A route's `line` has no right direction. Let the person choose, on the device.
- With `follow_lines` there is `lines` instead. Their order means nothing. Say only how near the person is to one of
  them.

At most 20,000 points and 1 MiB, whole or not at all. No request holds the person's position.

### The routes on the map

After the base map is ready, draw walking routes from the tiles and the [walkers' overview](#routes-contributed-by-walkers).
Neither needs a search. Send no credentials or referring URL. Only a public list search sends a box. Stop discovery
while recording, paused or following.

`GET /api/routes/map` gives `{ tiles, minzoom, maxzoom }`, or `404` when there is nothing to draw. The tiles go from
zoom 6 to 12 in one layer, `routes`. Paths without a name or number appear from zoom 10. Keep a tile for a year at
its address. A `204` is an empty tile. On `404`, ask for the tile address again.

| Feature property | Meaning |
| --- | --- |
| `route`, `activity` | Public route id and activity. Several features can share the same route id |
| `name`, `number`, `place`, `boat` | Name or number where available, nearby place for an unnamed path, or `boat: true` for a crossing |
| `grade`, `length_m` | Grade of the route where known, and metres of this part or the whole route, already excluding boat crossings |
| `parts` | How many parts the route has |
| `part`, `position` | Zero-based preview `section` to select and one-based number to display, falling back to `part + 1` |

When a tile feature has no `part`, open the whole route. This includes parts beyond the 50 in a preview. The
`part` **in a search result** locates the marker for `preview.detail` and belongs only in the preview query.
Older tiles can lack the card and section fields. Get the missing facts from the preview.

After migrating an existing publication, run `bin/routes.sh routes:tiles` to build version 7 tiles, nearby names
and part numbers together. This works for an existing [practice catalogue](route-catalogue-practice.md) too.
New imports build them as part of publication. See the [catalogue runbook](route-catalogue.md#runbook).

### The whole line

Every piece as the source has it, to draw and not to follow. `exact: false` means that points were left out to keep the
answer small. On a route in parts, `section_lines` gives the number of consecutive lines for each preview section,
in `section` order. The first lines belong to section zero. Asked for with the current `revision`, a trail from the
catalogue may be kept for a day.

### A new publication, and an open client

After a `409`, search again from the first page. Do not change a line that somebody is following.

## Favourite routes

| Route | Limit a minute | |
| --- | --- | --- |
| `GET favourites` | | All of them, newest first |
| `PUT favourites/{id}` | 60 | Save. `201`, or `200` if it was there |
| `DELETE favourites/{id}` | 60 | `204`, also when it was not there |
| `POST favourites` | 10 | Up to 500 `ids`, newest first, when a guest signs in. Answers `gone`, those that no longer exist |

A favourite is `{ id, saved_at, result }`, where `result` is a search result without `starts_inside`, `marker` and
`part`. A route that is no longer published has `gone: true` and the `name` or `number` it had. One from a walker has
neither.

An outing that is all of its route is saved under the route's id, so use the `id` you get back. An account can save 500
(`422 api.error.favourites_full`). On a `503`, call nothing gone.
