# The map in the browser

`/kart` shows the map, records a walk, and shows a person's trips, the route catalogue and friends. Read this before you
change its code in `resources/js/map`, `record`, `trips`, `routes` or `components/map`.

What the screen must do, and what may leave the device, is in [map-screen.md](map-screen.md). Its rules have numbers
such as R19, which the code quotes. The GPX tool and the pages of a single trip show another map
(`resources/js/map/index.ts`). They share the styles, the tile protocol and the contour lines with this one.

## The parts, and who owns which state

```
pages/Map.vue
  ├─ record/session.ts            opens the device's store, finds out who is signed in
  │    └─ record/controller.ts    the page's one state
  │         ├─ recorder.ts        takes positions
  │         ├─ sync.ts            sends them
  │         └─ trips/model.ts     other trips, the review, following, the heatmap
  └─ components/map/MapScreen.vue
       └─ MapCanvas.vue           hands the page's state to the map
            └─ map/live-map.ts    MapLibre
```

| Part | Owns |
| --- | --- |
| `record/controller.ts` | One reactive `state`: account, recording, settings, zones, open panel. The network, the store and the clock are handed in (`ControllerDeps`), so a test can drive it. |
| `trips/model.ts` | Everything on the map that this person is not recording now |
| `components/map/screen.ts` | What only the screen cares about: full screen, menus, sheets, toasts |
| `map/view.ts` | A handle to the map. Its calls do nothing until the map is up, and its flags tell the page about zoom, mode and lost tiles. |
| `map/live-map.ts` | The MapLibre map, its layers, its camera, and a copy of the data it draws |

Data goes one way. The controller changes its state, a watcher in `MapCanvas.vue` hands it to the map, and the map
reports back through callbacks such as `onUserMove` and `onSettled`.

The server sends the same document to everyone: no session, no cookie, and an ETag. The page finds out who is looking
by asking `/account/me`, and only when a hint in the browser says that somebody is signed in. It waits four seconds at
most. After that it records on the device, sends nothing, and asks again. If the map itself cannot start, the record
button, the numbers and the finder still work.

## What is loaded, and when

The first load has the controller and the screen, but no map and no WebAssembly.

| Piece | Fetched when |
| --- | --- |
| The map (`map/live.ts`: MapLibre, kart3d, contours) | The page has mounted |
| The core (`record/core.ts` and the WebAssembly file) | A recording starts or is recovered, a trip is opened, exported or followed, a zone is made or judges what is sent, or the finder has a trip to open |
| The route finder | The pointer or focus reaches "Find routes", a trail is pressed or a link requests a preview |
| Route photos | **Photos** opens the gallery. Thumbnails load as needed, the larger AVIF image on selection, and the EXIF reader when adding a file |
| The share sheet, the trimmer | "Share" is pressed, a trip is about to be cut |
| Weather, warnings, radar | The site has them switched on, and the map is close enough or the layer is on. Warnings also for a previewed or followed route and a walk, the radar also for the forecast |
| Friends (`record/updates.ts`, `trips/live-friends.ts`) | The server has confirmed an account |

The core does the maths: distances, ascent, how far along a route you are. Looking at the map never needs it.
Nothing is fetched ahead of a press when the browser's data saver is on (`record/ahead.ts`).

A piece that loads later has a small `*Host.vue` on the screen, and often a `*-source.ts` that holds the `import()`.
Tests replace the functions in that file to make a fetch slow or fail. Texts follow the same pattern:
`/map/share-texts` and its siblings (`src/http/handlers/map_texts.rs`) keep them out of the document.

`tests/bundle/gpx.test.mjs` pins the size of the first load and the list of what is imported on demand. Two things
break it easily:

- Host components are virtual-DOM on purpose. A Vapor `<component :is>` adds 2.4 kB to the first file of every page.
- The map's chunk may import only types from `trips/`. A shared module makes the bundler cut out a runtime chunk, which
  `/rediger-kart` then loads up front.

A map left open through a release still asks for the files of its own build. The live site keeps them for a week
(`bin/keep-assets.sh`). After that `MapNotes.vue` hears Vite's `vite:preloadError`, asks whether its own script is still
there, and offers a reload if it is not. In poor signal it never does, because a reload could lose the map.

## From Record to a synced walk

1. `pressRecord` in the controller loads the core. It stops if the browser has refused the position.
2. `recorder.ts` takes a Web Lock, so that one tab records at a time. It holds the lock while the walk is paused too.
3. A position worse than 150 m is dropped, and so is one that comes sooner than the chosen interval, one from before the
   press, and one more than 10 minutes ahead of the device's clock (R18 of [map-screen.md](map-screen.md)).
4. Each position is written to IndexedDB before the next is taken: first the original (`fixes`), then the upload queue
   (`queue`) if it is outside every hidden zone, then the trip. A crash loses one position at most.
5. After a pause, a reload or a zone, the next queued point carries `new_segment`. No distance is counted across it.
6. `sync.ts` creates the trip, sends the points in batches of 500 or fewer, and sends the end last. It runs every 15 seconds, or
   as soon as 500 points wait. A point's `seq` is its place in the queue.
7. Save and Discard are in `finishing.ts`. A discarded walk is deleted on the server before any points are sent.

The upload reads nothing but the queue. Three promises follow the walk all the way:

- It is never sent under another account than its own. A guest's walk goes to an account only if the person says yes to
  that (R10a). A walk that goes on through a sign-in is the guest's until it ends, and the question comes then.
  If the page starts without a remembered account, it looks for an interrupted walk again when it learns the account,
  before starting a new one.
- Unsent points are never deleted because the server answered `404`.
- Nothing is sent until the server has confirmed the account in this page load.

With uploads set to after the trip or never, a person can let one walk through, to share it live. `uploadOnce` on the
trip in the device's store holds that choice. It ends if the setting is changed.

The top of `sync.ts` lists what each refusal from the server leads to. The routes are in [app-api.md](app-api.md).

## Where hidden zones are cut

R19 to R21 in [map-screen.md](map-screen.md#hidden-zones) say what a hidden zone is and how its circle is moved. The
maths is in `record/zones.ts`.

| Gate | What it does |
| --- | --- |
| `recorder.ts` | A position inside a zone is kept on the device and never queued. If the zones cannot be read, every position counts as inside. |
| `sync.ts`, before each batch | Reads the zones again and takes out what is inside. This covers a zone that another tab has just made. |
| `record/dispatch.ts` | A lock shared by all tabs, so that a request and a change of zones never overlap |
| `route-photos/prepare.ts` and `client.ts` | Check the source position and pin before upload, and the camera GPS and pin of selected photos before submission, including retries |
| `hidden-zones.ts` | A new or larger zone cuts every unsent queue. Confirmed uploads are cut by `seq` on request, and a `429` is waited out without the lock. For a lost reply, `sync.ts` first blocks delayed batches and removes newly confirmed hidden points. |
| `boxForServer` | What the server is told about the view when it is asked for trips. A large box is rounded. A small one is exact, and is not sent when a zone reaches into it. |
| `regionForServer` | The same for the heatmap: always a region on a grid, which no zone changes |
| `record/publication.ts` | Live sharing shows only points that the server has acknowledged, and only while the zones are unchanged |

The size of the trips' box alone decides whether it is rounded. If a zone decided it, the rounding would reveal the
zone.

A new request that holds a place must pass one of these gates. The route catalogue has its own, `routes/gate.ts`. Its
routes are public, so it does not ask the zones, but it sends nothing while a walk is recorded. Weather is asked for by
a coarse cell ([weather.md](weather.md)).

## Other trips, following and the finder

`trips/model.ts` asks for the trips in a view once the map has rested for 350 ms. It asks for a larger box than the
view and remembers the answer for a minute, so a small pan costs nothing. It asks for no other trips while a walk is
recorded. Trips that the device recorded are drawn from the device.

Following is in `trips/following.ts`. The route can be a trip, a share link or a public route. Every start takes a
number, and only the latest may take effect, so a slow answer never replaces what was pressed after it. A link is
checked once a minute, except while a walk is recorded (`share-watch.ts`). The route goes when the link is withdrawn.

`FollowDetails.vue` opens beside the map or as a phone sheet. The title brings up the facts kept for that line,
including a walker's published profile and places, without opening the finder or fetching the trip again.
Only a public catalogue path can use terrain tiles for an estimated profile. The separate **About the trip**
action opens the full preview or review while the recorder is idle. Set the route id before opening the
finder so its synchronous panel watcher skips the list and Back returns to guidance.

After the base map draws, `routes/on-map.ts` starts the public layer independently of the finder. Marked routes
use [vector tiles](route-catalogue.md). All visitors get the same short-lived public set of walkers’ lines.
See [map lines](map-lines.md) for each layer’s limits and when to fetch more detail.
The map alone sends no search rectangle. `routes/selection.ts` holds the pressed point, nearby pages and step.
A single route opens straight into details, fitting the pressed section. My tracks opens the trip review directly,
even over a public route. The review count reopens the choices at the original press. Recheck public walker
editions before restoring their names and lines. Pressing empty ground outside the reviewed line closes it.
Shared walks, grouped heatmap visits and multiple public routes retain the card. Above five choices the list
opens first. Choosing your own walk there opens the review directly, even on the heatmap. Restore shared
walks from the current heatmap when returning to the list. Back returns to a card only when one was shown.
Paging brings an offscreen path into view unless the person has moved the map again. On an ordered route,
the strip displays parts by position and selects each by section id. When the results and details sit side by side,
closing the results discards the search camera and keeps the selected route framed as the map widens.
Only the public tab starts an area search. Mine reads the person's trips and the shared list. Favourites uses the
saved list. For a guest, join saved walker route ids to the current public overview for their names, distances,
grades and drawings. The tab can request the overview while the route layer is hidden. Keep those details in
memory only and drop them with the overview. Neither tab starts an area search.

Pressing a current byline opens `AuthorRoutes.vue`, which
asks for the latest four publications. A selection opens that exact route even if the search already holds an
older result. **See all** opens `RouteAuthor.vue` through the selected route's UUID. The URL keeps the title
search, sort and independent page numbers for routes and edits, so Back restores both lists.

### Route reports

The report button beside messages opens a draft in `ReportDialog.vue`, loaded with the photo tools. The placement map
uses the preview line. Press, drag, or pan with the keyboard and press Enter to mark its centre. The optional
pin and camera locations are checked at dispatch. Only the pin is sent. `RouteMessages.vue` lists published
observations and opens the same photos from a dated map button. See [the API](app-api.md#report-a-route-and-read-observations).

### Route photos

`route-photos/PhotoButton.vue` opens the same gallery from the finder, followed route and editor. Only the
signed-in person's own list enables edits, even when merged with a public gallery. **Show on map** puts the chosen
photo first so it remains the cover of its group while zooming. Other groups stay visible. The amendment
editor uses the approved line for photo edits. New photos are reviewed separately. Signed-in uploaders see
their pending photos alongside public pins, using their account URLs. Amendments start on Details and keep
the previous cut unless the editor chooses Trim route beside the preview map. A selected public preview asks once for its published list by route ID and revision. Search
results, recorded positions and private albums are never part of this request. Closing the details removes the markers. `PhotoCarousel.vue` reuses that list, including unplaced photos.
A resize observer compares the thumbnail row with the space available before arrows are added. Selecting a
thumbnail opens it in list order. A change in the gallery refreshes both the row and the markers.
Before publishing, review one prepared image at a time locally and adjust each missing position with the
distance slider. Expand the route outline to load a larger outdoor map with optional hillshade and contours.
Tapping near the line uses the same positioner as the slider. Done keeps the draft and Back restores it.
After confirmation, show upload progress. Return to the map on success and put new pins
first in their groups. A failed batch keeps the gallery open with the error.

`route-photos/markers.ts` groups placed photos by screen distance, anchored to a photo on the line. The map
loads only visible covers, at most four on narrow maps and seven on wider ones. A hover or tap expands a group
into up to three thumbnails. Buttons and arrow keys move the window one picture at a time. The chosen photo
opens first, followed by the rest of its group. Only the gallery loads full images.

`prepare.ts` reads GPS and capture time locally. It accepts JPEG, PNG, WebP and, where the browser can decode
them, HEIC and HEIF, up to 25 MiB and 64 megapixels. It sends an upright JPEG up to 2,048 pixels on its longer
side, with camera GPS and capture time sent separately. The server encodes both saved sizes as AVIF. See [the API](app-api.md#route-photos) and [privacy](privacy.md#route-photos).

With no usable GPS, try the capture time against the open track's timestamps or the current recording. Use the
camera's offset if present, otherwise the device's local time on that date. Take an exact fix or the nearer of
two fixes at most 60 seconds apart in the same segment. On a live walk allow up to ten seconds after the latest
fix. A saved plan or public route has no point times of its own.

For either source, a separate instance of the WebAssembly core finds the nearest point on the route without
disturbing guidance. Beyond 100 m leave the photo unplaced. The uploader can choose a distance along the route
instead. Moving the pin leaves the camera GPS unchanged.

A photo attached to a saved walk's marker in the app can be selected on the sharing step after its
place is selected. Check the private marker ID, kind and position, including for a place off the line.
Deselecting the place clears its photo choices. Keep private marker IDs out of the submitted route.

## Friends on the map

The map and the profile use the same badge for incoming requests. The profile starts with the server's count and
reads it again from `/account/me` when its private channel joins or changes. The Friends page updates the incoming
list directly. Only the map panel loads the separate activity feed.

On a developer's site a websocket carries hints and no positions. A hint makes the page ask the server again over HTTP,
where every read is checked (`record/updates.ts`). A public site has no websocket yet and answers `204`. The page then
asks by itself: for the friends every 10 seconds, counted from the last question, and for the counts of requests and
shared trips once a minute. It asks for neither while the page is hidden or a walk is recorded.

A `204` also starts a refresh once a minute on the profile, the standalone Friends page and a trip with the
owner’s share sheet open. The profile only reads `/account/me` for the count. Each refresh uses the same account
allowance and waits as a socket hint. Hidden tabs catch up on return.

A read of the friends that gets no answer, or a `5xx`, is tried again after 1 and 2 seconds, and then at the ordinary
pace. The friends stay on the map during those two tries, but never past the lease that came with the last good answer,
and not if a hint had said that something changed. Any other refusal takes them away at once. "Disconnected" means that a
socket was lost, or that the tries failed too where the page asks by itself.

`trips/live-friends.ts` holds the answer in memory only: one list that allows every marker, and one trail at a time. It
never enters the device's store, the page's props or the address.

The positions go when the permission runs out, and when the browser is offline, the page is hidden or a walk is
recorded. Code that copies the picture of the map must respect this. The fade into 3D takes no copy while a friend's
trail shows.

The recorder measures the time between uploads and the wait for a retry with `performance.now()`. A server's
`Retry-After` also has a date for other tabs and later visits. Once this page has read it, setting the clock back
cannot add to the wait. A fresh date from another tab is checked against the time left.

A person's own live sharing is in `trips/live-sharing.ts` and `record/publication.ts`. A renewal without an answer, or with
a `5xx`, is tried again at every beat until the lease has run out by `performance.now()`, which no change of the clock
moves. No position is sent meanwhile. A share that ends without the person's Stop leaves `sharingEnded` on the walk, and
the map says so until the walk is shared again. In each round `sync.ts` sends pending discards first, then uploads
the shared walk before the older walks. Even when the share already needs another renewal, one request for an older
walk gets through before the round ends. The next round checks the share again. Work waiting in `exclusive`, such
as Share or Finish, takes precedence after a request. A running walk's turn sends only what was queued when it began.

## Addresses

Use `BROWSER_MAP` in `map-address.ts` and `support/map_link.rs` for links on the site, including routes
and “Walk the same trip”. The final slash avoids Android’s exact app-link match (#75). Inertia replaces the
entry before the map writes views. Language changes in place already stay in the document. Only Android’s
**Open in the app** menu action targets the installed package directly. It falls back to the same browser view.
Keep the canonical path for emails, exports, the sitemap, links for sharing and existing app filters.

The flag in the navbar changes language in place, keeping the map's current view and any recording. The theme
switch is beside it. During route following on a phone the navbar is hidden, so the menu also offers both controls.

The address follows the view, so that a copied link opens the same map:

```
/kart#14.2/61.5/8.8                      zoom / latitude / longitude
/kart#14.2/61.5/8.8/30/45&satellite      a bearing, a pitch (one that is given means 3D) and a layer
```

`map/view-link.ts` reads and writes the format. The server writes it in emails (`src/support/map_link.rs`). An installed
app opens the addresses that its own version names, so it must accept `/kart` and also `/map`, which links already sent
have. It reads only what is after the `#`. `tests/fixtures/map-links.json` holds the format to the server's links.

- What a link leaves out has a fixed meaning, whatever the settings of the person who opens it.
- The layers in a link apply to the view and do not change the person's saved settings.
- Unknown words are ignored, so an older client can open a newer link.
- `r=` names a public route. A private trip is never written to the address.
- `/kart?r=<id>`, without a place, opens a route on the website and shows all of it. Older emails and exported GPX files
  have `/map?r=<id>`, which redirects there with the query kept, so it must go on working.
- `#walk=<code>` starts to follow a shared trip and is then taken out of the address. `#find` opens the finder.

When the map closes, `map/view-memory.ts` keeps the last view in this tab's `sessionStorage`. It uses the same
camera, layer switches and public route as a view link. Only switches still controlled by a link override the
latest device and account choices. A quick departure reads the camera directly, even while an address update
is waiting. An untouched start view and the first automatic position are never saved.

A bare `/kart` in any language checks for a recording on the device before using the saved view. A recording,
a followed walk or an address with its own query or fragment takes precedence. The saved view goes through the
same startup path as a link, so the map opens at that place and the first position leaves it there. Sign-out and
**Remove everything from this device** clear the view. Without working storage the usual start view applies.

`map/view-writer.ts` writes at most every 400 ms, and passes on `history.state`, where Inertia keeps its page. To remove
a word for good, use Inertia's `router.replace`. After a bare `replaceState`, Inertia puts the old address back.

## Layers

From the bottom up:

1. The base style: the ground, the radar, the warned areas, contour lines, roads and names
2. The terrain's shading in 3D
3. The heatmap
4. My trips, then the trip that is pointed at
5. The trip in review, the followed route, and what has been walked of it
6. The walk being recorded, and its start
7. The accuracy ring and the hidden zones

Marked routes lie over the roads and under the names. The position, the footprints and the friends are HTML markers
above it all.

For the heatmap, `trips/model.ts` asks for `trips/heat?lines=1` after the view settles, never while recording or
paused. It sends a padded region on the same grid with or without hidden zones and lowers the request zoom to
fit the region in 64 tiles. A covered view reuses the same answer for a minute at any zoom. The server draws
from `trip_lines` and the permitted `trip_cuts`. Its fixed grid measures overlap only. The coordinates and
colour of each stretch are independent of zoom. The server softens bends after measuring overlap. It leaves
the ends of each segment in place, including cuts. My tracks and the opened walk keep their own geometry.

`trips/heat-trails.ts` keeps one drawing per distinct geometry. Only the lines, dots and counts reach MapLibre.
`track-pointing.ts` and the public paths share a nearest-line hit test. Heatmap walks at a press use the same
pages and short list as other walks. A new answer replaces each walk’s cut. A missing walk leaves the list,
closing its card if selected. The heatmap draws each trail once in a thin stroke, from dark blue to orange.
Public routes use a deeper purple at their usual opacity to distinguish them from the four-walk colour.
The ground keeps its original colours on both base maps. My tracks use solid green strokes with a white edge.

While a trail is selected the other routes, walks and heat trails fade. They still answer presses.
All lists bring the row’s line forward on hover, keyboard focus or touch, preserving the selection and camera.
A saved outing can also highlight the catalogue route it covers. When the pointer leaves, restore all matching
favourites. Pointing alone never requests a preview.
A preview draws the coarse line first. The complete line replaces it and supplies the extent of a chosen part.
A single continuous marked route can use terrain heights. The recording core computes ascent. Walking time
assumes four kilometres per hour plus ten minutes per hundred metres climbed, rounded to ten minutes.

A layer that is always there goes in `install()` in `live-map.ts`, through `added(source, data)`, with its data in a
variable of that file. `install()` runs again when the graphics context has been lost.

A layer that loads later follows `map/radar-layer.ts`: a chunk that gets the map from `live.ts`, imports only types from
MapLibre, and puts itself back when the style changes. Change the style only when something is wrong. Each change draws
a frame that ends in an `idle` event, so code that answers `idle` with a change never stops.

The base map is made by `resources/map/style.mjs`. `npm run map` writes it to `public/map`
([map-tiles.md](map-tiles.md)). The GPX tool and the mobile apps read the same files, so contours, huts and peaks are
switched on and off in the browser (`showDetails`) and never in the files.

The web maps share `record/satellite.ts`. Choosing Satellite beside the Esri notice grants this browser permission
to fetch imagery. See R8 and [map-tiles.md](map-tiles.md#the-satellite-layer).

## 3D

The map starts flat. kart3d, the library that makes the map, adds terrain, tilt and shading when 3D is pressed, and goes
back to flat if the terrain does not load.

- Never call `setStyle`. It wipes the terrain. `removeBase` and `installBase` change the base layer.
- The style's own shading is hidden in 3D, or the ground is shaded twice.
- `getBounds()` of a tilted map reaches to the horizon. Do not use it as "what is on the screen".
- kart3d eases the tilt when the mode changes. `applyCamera` stops that with `jumpTo`, so that a link opens at its own
  angle.

## Offline

`/kart` has no service worker. An open page goes on recording without a network and sends the walk later, but the page
cannot be opened without one. The worker belongs to the GPX tool ([offline.md](offline.md)). Where the tool has
been used, it also answers for the scripts that MapLibre runs as workers.

## A weak signal

What a map did not get is asked for again without a press: when the browser says that the network is back, and after 5,
15, 45 and then every 60 seconds, since a phone in the mountains often counts as connected all the time. Nothing is asked
for while the page is hidden. After a `429` it waits a minute, and a `404` is an answer. The clock is `map/retry.ts`, and
all our maps use it. Something else that came, such as a new reading of a live link, shortens one wait a minute at most
(`soon`).

- **The map's code and style** have 30 seconds to arrive. `MapCanvas.vue` and `TripMap.vue` also offer "Try again".
  `PublicWalkMap.vue`, `PreviewMap.vue` and `ReviewMap.vue` retry automatically. An administrator can still see the
  route outline and select a place while waiting. Only the current attempt can create a viewer if a script arrives
  late. A browser without WebGL gets no other try.
- **The icons** come from one sheet. Once MapLibre is idle, `watchSprite` checks for the peak symbol and asks for
  the sheet again if it is missing. It leaves a new style to finish loading before it checks again.
- **The style of a base layer** that was chosen is `showChosen` in `live-map.ts`. The map stays as it was until it is here.
- **Tiles**, and an archive whose header could not be read, are `map/lost-tiles.ts`. MapLibre never asks for them again
  while they are in view. They are read first and handed to MapLibre when they can be had, or the coarser picture that
  stands in for them would blink at every try. One is read alone, and the others only when the server works. One that
  failed goes last. `/kart` and a trip's map say so when parts are missing after the first try. A live link and the
  preview of a route say nothing. `LaneSource` gives each range 15 seconds, including the header and directories
  that several requests can be waiting for. A timeout releases the shared read from `ArchiveCache`.
- **The marked routes' tiles** are `map/route-tiles.ts`, which asks the gate of a recorded walk first.
- **The contour worker** is loaded again by `whenContours` (`map/protocols.ts`).

A button that goes when the map comes by itself hands on the focus it may have.

## Mistakes that are easy to make

- Check the source type before reading `tiles[0]`. On a tile source this can be a URL template. On the radar’s
  image source it can be a tile object. The radar handles its own image requests.
- MapLibre puts `originalEvent` on the moves a person makes, and those end "follow my position". A move of the page's
  own that must end it, such as Fit, has to say so. One that looks somewhere passes `{ looks: true }`. A change of
  layout must not, or it asks for new weather.
- The map is resized once, before or after the parts of the screen glide (`stage.ts`). Resized in each frame, it is
  drawn anew in each frame.
- IndexedDB refuses Vue's reactive proxies. Use `toRaw`.
- Another tab can sign out while you wait for an answer. Compare `ownerVersion` (controller) or `epoch` (trips
  model) before you use it.
- Contours and shading wait for the first `idle`. Their tiles are three times the size of the map's own, and would hold
  back the roads on a slow network.
- Feature state on thousands of routes blocks the page. Use a layer filter.

## Tests

| To check | Look in |
| --- | --- |
| Rules without a screen: recorder, sync, zones, trips, the address | `tests/unit`, with an in-memory store and a clock |
| A layer | `tests/unit`, with `fake-map.ts` in place of MapLibre |
| The screen, its ids and the keyboard | `tests/components/MapScreen.test.ts`, with the real controller |
| The document: size, texts, cache headers, no cookie | `tests/map.rs` |
| What is loaded up front | `tests/bundle/gpx.test.mjs`, after `npm run build` |
| The real map, position and storage | `tests/browser`: `record`, `trips`, `follow`, `sharing`, `weather`, `warnings`, `radar`, `live-3d`, `map-layout`, `mishaps` |

```shell
npm run test:components -- tests/unit/zones.test.ts
npm run test:browser -- --project=app tests/browser/record.spec.ts
```

The browser tests drive the built app, so build it first ([testing.md](testing.md)). They use the tiles in
`tests/fixtures/tiles` and reach the map through `Symbol.for('turlink.live-map')` on its element. Weather, warnings and
radar are off, and a test answers those requests itself. A test that shows the satellite layer uses `stubImagery`, which
refuses every other host. `tests/browser/geolocation.ts` moves the position.
