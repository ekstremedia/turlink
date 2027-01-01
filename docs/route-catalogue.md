# The route catalogue

The map shows the walking, ski and cycle routes of Norway's national register, with search, a preview and a line to
follow. Most are marked on the ground, not all. This document says where they come from, how they reach the database and
how to run the catalogue. Read it before you change `src/support/route_catalogue/` or run a `routes:` command, and when
somebody reports a wrong route.

The source is one national file from Kartverket, the Norwegian mapping authority, renewed about once a week. TurLink
reads it into its own database, so no visitor's search reaches Kartverket. Visitors always see one complete edition. A
run that fails, or that a person should look at first, changes nothing for them.

To get the routes onto your machine, follow steps 1 to 4 of the [runbook](#runbook). The public endpoints are described
in [app-api.md](app-api.md#the-route-catalogue), the screen in [map-screen.md](map-screen.md).

Four words recur:

- **Segment:** one stretch of line in the source.
- **Route:** segments that TurLink shows as one, sometimes without a name or number.
- **Generation:** one edition as stored, complete and never changed.
- **Outing:** one way along a route that a person has reviewed, with a start and a direction.

## Where the routes come from

- **Dataset:** [Turrutebasen](https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen),
  Geonorge id `d1422d17-6d95-4ef1-96ab-8af31744dd63`.
- **Format:** GML 3.2 in EPSG:25833, by the specification `TurOgFriluftsruter/20171210`
  ([schema](https://skjema.geonorge.no/SOSI/produktspesifikasjon/TurOgFriluftsruter/20171210/turogfriluftsruter.xsd)).
- **Licence:** [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), with
  [Kartverket's terms](https://www.kartverket.no/api-og-data/vilkar-for-bruk).
- **Credit:** "© Kartverket".

Every screen that shows the catalogue gives the credit, links to the licence and says that TurLink has processed the
data (`resources/js/routes/credit.ts`). The API sends the credit and links as `notice`.

The addresses are fixed in the code, and a redirect is followed only within the same host and folder. The archive's
address is the same for every edition, so its SHA-256 says whether it has changed.

Never commit the file or anything taken from it. The tests make their own trails.

### What is odd in the source

| In the file | What TurLink does |
| --- | --- |
| No whole routes. Each segment repeats the name and number of every route it is part of | Gathers the routes itself (`gather.rs`) |
| Some route numbers are made up: they begin with `F_`, hold a date or have no digit | Such a number keeps routes apart, and never joins them by itself (`key.rs`) |
| "Ukjent", "Mangler" or "xx" where there is no name | Reads it as no name |
| Ends that should meet lie some metres apart | Counts up to 30 m as joined |
| One ski code means both "one-way" and "adapted for visually impaired people" | Warns that it may be one-way |
| Several grades on one route | Tells the hardest, never a mean |
| Survey dates that cannot be trusted | Never shows them as "last checked" |
| No start, direction or access, and a season for single segments only | Says nothing of them. Only a review gives a start |

## Which pieces are one route

The rules work within one kind of route (foot, ski, cycle, other) and one maintainer. What counts is the number, and the
names on its segments:

- A real number without a name is one route, in as many loose parts as it has.
- A real number with one name is one route, nameless segments included.
- A real number with several names, or a made-up number, is one route for each name. Its nameless segments become paths
  of their own where they hang together. The web map draws them from zoom 10 and includes them in searches.

One trail often has several made-up numbers. Routes with the same name under such numbers become one when they hang
together, unless the name looks like an area's (`gather.rs`).

A change to these rules needs a new `PARSER_VERSION` (`stage.rs`), which gives every route a new id.

### Identities

A route's public id is a random UUID that outlives the generations, because saved links, favourites and reviews hold it.
A new edition is compared with the visible one by the segments the routes share. The number and name alone never decide.
What is unclear becomes a question for a person, such as "is this renumbered route the same one?". The rules are in
`identity/mod.rs`.

## The import

### A sync

`make routes-sync` does all of this:

1. **Look.** Publish stored reviews that have changed. Then ask the source whether the file is new, and stop when it is
   not.
2. **Fetch** into an unnamed temporary file, so that a stopped run leaves nothing behind (`download.rs`, `archive.rs`).
3. **Stage** the file as a new generation, compared with the visible one (`gml.rs`, `stage.rs`).
4. **Derive** what each route is called, its shape and its pictures (`derive.rs`).
5. **Draw** the map tiles and store the order of the parts and nearby place names (`tiles.rs`, `tiles/labels.rs`).
6. **Decide**: publish, hold for a person, or refuse (`gates.rs`).
7. **Prune** the generations that nothing needs (`prune.rs`).

A run holds a PostgreSQL session lock from before the download until it ends (`lock.rs`). Another run answers `busy`,
and one that loses the lock publishes nothing. Suspending an outing and closing the catalogue wait for no run.

### What the reader does

The file is untrusted input, read one feature at a time. Another schema or projection, two features with one identity or
a passed limit ends the run. A fault in one feature leaves it out, and the edition is then refused. An error carries a
stable code (`Reason` in `mod.rs`) and never a name or a coordinate from the file.

### Staged generations

A generation is written in one transaction. What must outlive it has tables of its own: public ids, answers, reviews,
suspensions and publications. No imported table refers to an account or a trip.

### Derived routes

The source name, grade, shape and measurements come from the stored generation alone. A published generation is
never derived again. The [map tiles](#map-tiles) can be rebuilt independently to add nearby place names or change
the order in which the parts are shown.

### Shape

A route is a `line`, a `loop`, a `network` with branches, `sections` that do not meet, or `unclear`. Ends meet when
their coordinates are identical. One exception: two loose ends within 30 m, each the other's nearest, are joined by a
straight leg in the preview and in the line to follow. The map tiles do not draw that leg.

A marked line or loop can be followed as it is, with no start or direction claimed. Other shapes are followed as their
separate lines. A route that is partly by boat, closed in part or over the limits cannot be followed, and the answer
says why.

## Publication

A publication is one new row and one moved pointer, in one transaction. Its sequence number only grows, also when an
older generation is shown again. A request reads through one snapshot (`publish::read`), so no answer mixes two
editions. A client that asks with an older revision gets `409` and searches again.

### Held and refused

Nothing overrides a refusal. The file is damaged or incomplete (`incomplete_parse`, `family_missing:`,
`catalogue_empty`), our own work on it is not finished (`not_derived`, `previews_missing`, `tiles_missing`), or it was
not compared with what is visible now (`baseline_not_active`, `identities_unknown`).

A person can publish over a hold by naming every reason:

- `first_publication`: nothing has been published before.
- `activity_drop:`, `memberships_drop:`: over 10 % of an activity's routes, or of a kind's entries, are gone.
- `withdrawals=`: at least 20 routes, and over 10 %, lose their id. After a new `PARSER_VERSION`, any number.
- `region_drop:`: a 100 km square loses over 25 % of its line.
- `identity_questions=`, `corrections=`: a person should confirm which route is which.
- `yes_not_applied=`, `answers_after_staging=`: this candidate has not used every answer.
- `review_lost:`: an outing that can be followed would stop being so.
- `older_publication`: the file is older than one already accepted.

### Rollback, closing and pruning

`routes:rollback` shows the previous generation again and pins it, so later syncs publish nothing until `routes:resume`.
A review that has been corrected since is not served in its old form. `routes:close` hides the whole catalogue at once
and deletes nothing.

Pruning keeps the visible generation, the one a rollback goes to, and a waiting candidate with what it was compared to.

## Reviewed outings

An outing adds the starting point that the source lacks. A person writes a document that says which segments of a route
to walk, in which order, from where, and what that rests on. The program checks it against the source (`review.rs`) and
repairs nothing.

### The document

```json
{
  "format": 1,
  "route": "00000000-0000-4000-8000-000000000001",
  "activity": "walking",
  "segments": [
    { "namespace": "urn:example:trails", "local_id": "north-path", "direction": "forward" },
    { "namespace": "urn:example:trails", "local_id": "lake-path", "direction": "backward" }
  ],
  "finish": "return_same_way",
  "start": { "longitude": 15.000001, "latitude": 61.333333 },
  "repeats_ground": false,
  "start_evidence": { "code": "visited", "reference": "example register, entry 12" },
  "access": { "code": "parking", "reference": "example register, entry 12" },
  "restrictions": ["dogs_on_leash"],
  "accepted_remarks": ["crossing"],
  "reviewer": "example register, reviewer 7",
  "reviewed_on": "2026-06-10",
  "recheck_on": "2027-06-10",
  "operator_note": "The crossing is a bridge over the path."
}
```

- An unknown field is refused. `operator_note` may be left out.
- `finish` is `loop`, `return_same_way` or `one_way`, which also needs an `end`.
- The segments must join exactly, and `start` must lie within a metre of where they begin.
- `accepted_remarks` names each remark of `routes:report --route` that somebody has considered.
- `recheck_on` is at most two years after `reviewed_on`.
- A new version adds `outing`, the outing's id, and `corrects`, the version it replaces.
- The reviewer, the note and the references are never served to anybody.

### When it may be followed

An approval rests on the exact segments it uses. It lapses when one of them changes, when something new touches them, or
on its `recheck_on` day. Expiry and suspension are read at each request, so they count at once, also after a rollback.

### What a suspension closes

A suspension closes the **ground**, not only the outing. Every marked route over the same segments can no longer be
followed. Where the source no longer has a segment, everything within 30 m of it closes. That holds until a person lifts
it. A suspended outing shows no start and no direction.

Suspending a route does not suspend its outings. The program names them, and a person decides.

## Routes from walkers

Signed-in people can offer a route of their own when an administrator allows it (`contributed_routes_open`).

- A submission is a **copy**. It gives nobody access to the trip it came from, and its points carry no times. Name, day
  and duration are the walker's choice. A private recording and its hidden ends stay out of the editor.
- The walker confirms having walked it, accepts the terms and chooses CC BY 4.0 or CC0.
- It is private until an administrator approves it in `/admin/turforslag`.
- The byline sits under the title. Anyone can press a current username to see up to four of the uploader's latest
  public routes credited to that name. A correction updates the row without changing its publication order.
  Selecting a row opens the route on the same map. [The API](app-api.md#routes-contributed-by-walkers) describes
  the list and its cursor.
- **See all** opens `/ruter/{id}/forfatter` through that public route. Search titles or sort by title, activity, grade,
  distance, climb or publication date. The totals cover all the author's public routes under that name. The separate
  list of approved edits links to the current routes and shows only changes still in their public history.
- A published route’s detail panel uses the approved heights for its interactive profile. Hover over a marker or
  focus it with the keyboard to read its name, type and note. Choose a place on the map or in the list to read
  the full note, zoom to it or open its position in Google Maps.
- **Suggest changes** opens the approved line and places in the GPX editor. A signed-in walker can move a point,
  add a place or correct a detail. Select a place in the summary to zoom to it. Only new and edited places have
  checkboxes. Unchecking an edit keeps the published place. Unchanged places stay on the route automatically.
  To remove a place, delete it in the editor. The editor also accepts an optional note. A change
  confined to places asks for one confirmation about their accuracy, licence and public credit. Other edits also
  ask whether the editor walked the route. Approval keeps the route link and original author. The history lists the
  editor, date and summary for each approved change.
- **Save a copy and edit** starts an independent plan with credit to the original. Publishing that plan creates
  a separate route. Its reading page credits the original work and licence. The credit loses the author’s name
  when their account is erased or banned.
- The owner can withdraw it, which hides it at once, or erase it. When an account is deleted, approved routes stay
  without the author's name, unless the person asks for them to go. Routes of a banned account are never shown.

These routes never enter the national tiles, have their own credit, and are not hidden by `routes:close`.

A report stays private until an administrator accepts it. Reports about privacy always stay private.
An approved report stays with the line it describes (`route_reports.line`). For a walker’s route this is the
submitted line. For a reviewed outing it is the chosen segments and how the outing ends, even if the source
redraws a segment. For a marked route it is the set of segment lines. Changes to markings, surface or season
keep the report visible. A reroute hides it.

### Opening route pages

The map panel links to the [route page](seo.md#published-routes) when the preview supplies `community.page`.
It opens the same publication on the map through `/kart/?r=<id>`. Existing map links, including the ones in mail
and exported files, still work. A public preview has no direct GPX download. A signed-in person can still save
a credited copy in the editor and export it there. A private recording and its GPX permissions stay separate.

The migration holds back existing publications with an uploader. After the migration, with delivery mail configured
and authorization to email the uploaders, run the following command on the site.

```shell
turlink-web routes:notify-search
```

It sends one message per current uploader, including those with anonymous bylines. It links to My submissions and
explains withdrawal. Only a successful send to the current address releases the earlier routes for that account.
A log or demo mailer cannot release them. Rerun after a mail failure, a change of email during the send or the
return of a previously hidden publication. A crash between send and save can repeat a message. No notification
is possible for a route already retained without an account. New submissions explain search before confirmation.

`public_route_pages` builds on `public_contributed_routes`. The directory, sitemap, page and share picture read this
view. There are no pages for the national catalogue. The first approved version of a new submission can appear
immediately. Later proposals leave the published page unchanged until approved.

## Finding routes

`POST /api/routes/search` takes an area, a text and activities. It is a `POST` to keep the text and the area out of
access logs.

- Without a text it finds what crosses the area.
- A text of three letters or more is looked for in the whole country, with the area's routes first. A shorter text, or a
  very common word, is looked for in the area only.
- Names are compared without case and accents, with `aa` as `å` (`fold.rs`). A word of four letters or more also finds
  names that are nearly like it.
- An outing that covers its whole route is listed instead of the route, until its review expires.
- The default search leaves out unnamed paths. Among equal matches it puts a line or loop under 500 m last.
- The website sends `paths: true`. Named and numbered routes of any length come before unnamed paths in each area.
  Those paths come longest first, and can be found by a nearby place name where one is known. Keep the same
  `paths` choice with every cursor.

A search that takes too long answers `409`.

## Map tiles

All routes are drawn once for each generation as vector tiles for zooms 6 to 12. A tile's address holds a random token,
so browsers can keep it for a year and a new edition gets new addresses. It is served only while its generation is the
visible one.

Outings and walkers' routes stay out of the tiles because a browser can still hold them after a suspension or
withdrawal. The map reads the current [walkers' overview](app-api.md#routes-contributed-by-walkers) separately.
A chosen route's full line is another request, `/api/routes/{id}/line`.

Each selectable part has its own tile feature. The preview keeps up to 50 parts, longest first, with a zero-based
`section` for geometry requests. A tile's `part` is that same index. Extra parts still draw and select the whole route.
For display, `tiles/labels.rs` projects the parts' centres onto the longest axis of their convex hull and numbers
them from south to north or west to east. Where the shape or spacing makes this ambiguous, the preview leaves out
the order and the map uses `section + 1`. The [API](app-api.md#the-routes-on-the-map) lists the card fields.

For a path with neither name nor number, the tile maker looks for the closest peak or place within 500 m of
the preview in the local base map. If the archive or a name is missing the path still works. The display order
and nearby names live in `route_tile_labels`, replaced in the same transaction as the tiles. Search, favourites
and preview use these labels directly. No request looks up places or rearranges the source geometry.

After migrating an existing catalogue to tile version 7, run `bin/routes.sh routes:tiles` once for the published
generation. No new import is needed. The same command works on an existing [practice catalogue](route-catalogue-practice.md).
New imports draw the new tiles automatically.

The web map stops drawing the routes when its scale bar says 20 km. To change that, change `FAR_M` in
`resources/js/map/route-paths.ts` and `MIN_ZOOM` in `tiles.rs` together, raise `TILES_VERSION`, and run `routes:tiles`
after the deploy.

## What leaves the device

Each search, preview and line the web client asks for passes one gate, `resources/js/routes/gate.ts`, before it is sent
and again when the answer comes.

- **None of them is sent while a walk is recorded or paused**, nor when the client cannot tell.
- The map asks for route tiles and `GET /api/routes/walkers` after the base map is ready, even with the finder closed.
  The overview is the same everywhere. It takes no location, login or referring URL. The web map refreshes visible
  lines once a minute and discards stale lines if the next request fails. Monitor the decoded size as the
  catalogue grows. The browser rejects the whole overview above 8 MiB. Move to smaller snapshots well before
  that point to keep the minute-by-minute transfer affordable on a phone.
- The map checks the recorder before fetching each path tile, including retries. An address it learnt earlier gives it
  no permission to fetch tiles during a walk in another tab. A tile request already sent can still finish.
- Only a public list search sends the visible area, rounded outwards to thousandths of a degree, the typed text
  and the activities. Opening a route by its id needs no search.
- While the public list is open, the area is sent again as the map comes to rest. With the map following a person, the
  server therefore gets a coarse trail of where they are.
- Never sent with them: the position itself, a walk, a trip, a cookie, a token, or anything about a hidden zone. The
  server learns which area was looked at, not that a zone is there. Map tiles tell the same, as the base map's do.
- A guest's favourites stay in the browser, and move to an account only after a yes at sign-in. An account's favourites,
  at most 500, are sent with the sign-in and stored on the server, which then knows which routes the account likes.

## What each place sees and keeps

`tests/route_catalogue_logs.rs` checks the application's log.

- **Application log:** at `info`, nothing for an answered request. A fault writes the path, so an opened route's id,
  never the text or the area. At `debug`, and always with `APP_ENV=local`, every path.
- **Rate limiter:** a hash of the network address and a count. For tiles, the address itself, in memory only.
- **Web server in front:** its own settings decide. Usually the network address beside each path, so route ids and
  tiles, not a search's text or area.
- **PostgreSQL:** its own settings decide. With statement logging on, also the text and the area.

Decide the last two before you run a public site, and say so in the privacy page.

## Ceilings

A run ends when it passes a limit in `Limits::default` (`mod.rs`). The main ones, with what a national file needs:
160 MiB of archive (74 MB), 1 GiB unpacked (500 MB), 1,000,000 features (177,000), 40,000,000 points (9,100,000) and
1,500,000 route entries (203,000).

A route that passes a limit of its own (`Ceilings::default` in `draw.rs`) is reported, and the run goes on. A line to
follow has at most 20,000 points.

A search covers at most 200 km a side, 80 characters and 1,000 rows, and may take 2 seconds. One network address gets
180 searches, 120 previews and 3,000 tiles a minute (`src/routes/api.rs`).

## Operating

`bin/routes.sh` runs any `routes:` command, after naming the checkout and database it reaches. The common ones have a
Make target. A decision needs a short note on why: `reference="…"` for Make, `--reference="…"` for the script.

On [your own server](self-hosting.md) both refuse. Run `./target/release/turlink-web routes:status` there, and so on.
With the Docker stack, run `make cmd c='routes:status'`: the Make targets below use the host's `DATABASE_URL` instead.

| To | Type |
| --- | --- |
| See what needs somebody | `make routes-status` |
| Read the source and report, with no database | `make routes-check`, or with `file=/path/to/routes.zip` |
| Fetch and publish | `make routes-sync`, or with `file=/path/to/routes.zip` |
| Publish a held candidate | `make routes-publish generation=7 reasons="corrections=1"` |
| Find a route's id | `make routes-find words="lake path"` |
| Go back, and go on | `make routes-rollback`, `make routes-resume` |
| Hide everything, and show it | `make routes-close`, `make routes-reopen` |
| Stop an outing or a route, and let it go | `make routes-suspend outing=<id>`, `make routes-lift route=<id>` |
| Stop fetching, or stop new follows | `make routes-imports state=off`, `make routes-follow state=off` |
| Report on a generation, an area or a route | `bin/routes.sh routes:report 7`, with `--area=10.6,59.9,10.9,60.0` or `--route=<id>` |
| Check a review, and store it | `bin/routes.sh routes:review 7 /path/to/review.json`, then with `--store` |
| List the outings | `bin/routes.sh routes:outings 7` |
| See identity questions, and answer | `bin/routes.sh routes:questions 7`, `bin/routes.sh routes:answer 3 yes` |
| Correct a public id | `bin/routes.sh routes:correct <route> --identity=<id>`, or `--own` for a new one |
| Draw the tiles, or remove old generations | `bin/routes.sh routes:tiles`, `bin/routes.sh routes:prune` |

Exit codes: 0 done, 1 failed or refused, 2 wrong command line, 3 unchanged, 4 held, 5 pinned, 6 closed, 7 switched off,
75 busy. `make routes-sync` treats the last six as answers. `routes:status --check` exits 8 if something needs somebody.

### Switches

`routes-imports` and `routes-follow` work at once, and `state=on` takes them back. Follow covers every route, also those
from walkers. Whoever is already following one goes on.

### The daily check

`deployment/route-catalogue/` has an example script, service and timer for one sync a day. **Nothing installs them.**
Set the account, folders and script path in the service file to your own. Copy the script to that path with
`install -m 0755` and the two units to `/etc/systemd/system/`, without `.example`. Then run
`sudo systemctl enable --now turlink-routes-check.timer`. The script refuses to run as root and logs codes only.

## Runbook

### 1. Before the first write: which machine, which database

Run `make routes-status`. The line that begins `routes:` names the checkout and the database. If it is not the one you
expect, stop. A `DATABASE_URL` set in your shell goes before the one in `.env`.

To practise, set `DATABASE_URL` in your shell to an empty database, run step 3, and use the made-up files of
[Practise the route catalogue](route-catalogue-practice.md). Give `file=` to every check and sync, or the real file is
fetched.

### 2. What it needs

A run takes about a minute and 250 MB of memory. It stops with `low_disk` when less than 2 GiB is free where downloads
go. A generation takes about 0.5 GiB of database. Keep 3 GiB free on that disk, which the program cannot check.

### 3. After an upgrade, or the first time on a machine

Run the migrations (`cargo run --release --locked -- migrate`, or a deploy), then `make routes-status`. It says what is
left to do:

- `What is published was made by other rules than this program's and is not shown: run routes:sync.` Visitors see no
  routes until you do.
- `The map has no paths of this version for what is published: run routes:tiles.` Search works meanwhile.

When an upgrade gives every route a new id, the sync is held for `withdrawals=`. Old links to routes stop working, and
outings must be reviewed again on the new ids.

### 4. The first run

```shell
make routes-check                              # reads and reports, writes nothing
make routes-sync reference="first run"         # ends held, and prints the generation's number
bin/routes.sh routes:report <generation>       # what it holds
make routes-publish generation=<generation> reference="first run" reasons="first_publication"
make routes-status                             # needs somebody: nothing
```

### 5. Source and rights

Before the first publication, check on the dataset's page that the licence is still CC BY 4.0. If it ever changes, run
`make routes-close` first and ask afterwards.

### 6. Nothing new, or a changed file

`routes: nothing new` is the usual answer. When `routes:status` says that the file has been the same for 14 days, look
at the dataset's page. Withdraw nothing because the source is late. A changed file ends `published`, or `held` (step 9).

### 7. Switch things off

`routes:status` lists a closed catalogue, a pin, both switches and suspended routes under `held back by a person`.
Visitors read `routes.state.unavailable` ("The routes are not available right now.") when the catalogue is closed, and
`catalogue.follow.off` when Follow is off.

### 8. A refused or failed file

- `request_failed`, `http_status`, `download_truncated`: try later.
- `archive_corrupt`, `incomplete_parse`, `family_missing:`, `catalogue_empty`: wait for the next edition. If that fails
  too, the format may have changed.
- `baseline_not_active`, `generation_missing`: something else was published since. Sync and start again.
- Anything else: look the code up in `Reason` in `mod.rs`.

### 9. A held file

Nothing changes until a person says yes. Read `routes:report <generation>` and
[what each reason means](#held-and-refused).

- **Much is gone:** if the source really removed it, publish. If the file looks broken, wait for the next edition.
- **Identity questions:** `routes:questions` prints lines such as
  `route <route> is identity <identity>? shared segments 2; waiting`. Compare the two with `routes:report --route`. The
  same line on the ground is a yes. Answer, then sync.
- **Late answers:** sync once more.

Publish with every reason exactly as printed. `not overridden <reason>` names one you left out.

### 10. Stop one outing, and let it go again

Find the id with `make routes-find`, then use `make routes-suspend`. It counts at once.

| It says | It means |
| --- | --- |
| `Outing <id> is suspended.` `Route <id> is suspended.` | Done. `routes:report` lists what else it closes |
| `Not suspended, and over some of the same segments. Suspend each that is the same way:` | Other outings go there too. Decide for each |
| `It is not in what is shown: withdrawn.` | It is not visible now, and stays closed if it comes back |
| `Route <id> is already suspended. Nothing is recorded, and what it closes stays closed.` | Nothing more to do |
| `Outing <id> is no longer suspended.` `Route <id> is no longer suspended.` | Lifted. An expired review is still expired |
| `Still suspended, and over some of the same segments.` | Others still close this ground. Lift each that is the same way |

Lift only when what was wrong turns out not to be. For a way round it, write a new outing and leave the old one
suspended.

### 11. Review an outing again

Somebody must have looked at the way. The program cannot check that.

1. Get the segments, ends and remarks from `routes:report <generation> --route=<id>`.
2. Write [the document](#the-document) outside the checkout.
3. Run `routes:review`. It says `The review holds.` or lists what is wrong.
4. Add `--store`. It says `Stored version <n> of outing <id>.`
5. Run `make routes-sync`. It says `reviews published under sequence <n>`. Until then `routes:status` lists the review
   as `not synced`.

### 12. Go back, hold still, and go on

Run `make routes-rollback` **once**, since a second one goes one edition further back. It says
`Rolled back, and pinned there.` Suspensions still hold, but `routes:outings` may now list another outing over a way you
had stopped. Suspend that one too.

`make routes-resume` says `The pin is lifted.` The next sync then shows the edition you left, if the source still has
it, or holds it again if it was published over a hold. If it must not come back, stay pinned until a newer one is out.

### 13. Somebody reports a mistake

Ask for the route's name, roughly where it is and what is wrong. Do not ask where the person was, and do not write it
down if they say.

Find it with `make routes-find`. After `Nothing found`, try one word of the name. This command leaves out unnamed
paths. For one of those, list the area with `routes:report --area`.

- **The way is unsafe or wrong:** suspend it first (step 10), find out after.
- **Name, line or grade:** report it to Kartverket. Nothing here edits a route, and one route cannot be hidden alone.
- **A saved link shows another route:** `routes:correct`, then sync. Until then `routes:status` lists
  `correction of route <id>`, and the sync is held for `corrections=`.
- **A claim about rights or privacy:** `make routes-close`, then ask the maintainer.
