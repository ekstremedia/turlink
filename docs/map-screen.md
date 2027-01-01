# The map screen

This is the contract for `/kart` and for the first screen of the Android and iPhone apps: what is on the screen, what
each control does, and what a client may never do with somebody's position. Read it before you change anything that a
person sees or records on the map.

How the web builds the screen is in [web-map.md](web-map.md), what goes over the wire in [app-api.md](app-api.md), and
how it should look in [design.md](design.md). Follow [the rules for simplified lines](map-lines.md)
for the heatmap, published routes, Turrutebasen and My tracks.

Every rule has a number, which comments, tests and the apps cite. A number never moves to another rule and is never used
again. The gaps are numbers with no rule, and R47 is withdrawn. Where the Android code says R44 of smoothed heights it
means R48, and where it says R46 of a trip that is not sent it means R50. A rule holds for every client unless it is
marked **[web]**, **[app]** (both apps), **[Android]** or **[iPhone]**. The apps are separate projects, so a rule
that changes here has to be changed there too.

If you read only some of it, read the rules that protect people: R11 (nothing recorded is lost), R19 to R21 (hidden
zones), R24 (whose walks a device shows and sends) and R46 (what the weather is told about a place).

| Word | Meaning |
| --- | --- |
| fix | One position as the device recorded it |
| walk, trip | A recording that is not saved yet, and a saved one |
| owner | An account, or the guest of this device |
| the core | `crates/turlink-core`, which computes every number. The web runs it as WebAssembly. The apps port what they need and prove the port against `crates/turlink-core/tests/cases/` |

## The layout

The navbar, the bar, the finder and, on a phone, an open sheet have room of their own, and the map has the rest. The
other parts are drawn over the map. The sizes are in `resources/css/map.css`.

| Part | On a phone, under 744 px | From 744 px |
| --- | --- | --- |
| Navbar | Brand, My position, Friends, **[web]** language and theme, menu. While following a route the navbar hides and **[web]** the menu offers both choices | The same, and the bar stands in it |
| The bar | At the foot: Find routes, Record trip, Create route on the web (Draw route in the apps). A walk's numbers with Pause and Finish take their place, and a followed route splits the bar in two (R27) | In the navbar |
| Tools, top right | Layers, the radar's button (R54), **[web]** 3D, Share this view. Zoom buttons where a mouse needs them, and **[app]** where there is room. Otherwise they are in the layers panel. **[web]** In a window too low for the radar's button as well, 3D and Share this view are there too | The same |
| Weather chip, top left | R46 and R52 | The same |
| Finder (R39) | Under the map | A column beside it |
| Forecast (R46) | A sheet in the finder's place, so one of the two at a time | A pane at the top left |
| Review (R41) | A card at the top and the controls at the foot | **[web]** One card at the top left |
| Scale and credits (R42) | One line at the foot of the map | The same |

**My position** is off, following or released. A press centres the map and follows. Moving the map by hand releases it,
and the next press follows again. Only the start of following zooms in.

### The ids

Every control has an id. It is `data-testid` on the web and the same word in the apps. The components in
`resources/js/components/map/` are the list. A control with states has the state in `data-state`. Tests find a control
by its id, so an id keeps its name.

Every text is a key in `lang/nb.json`, `nn.json`, `en.json` and `es.json`, and the apps ship translations of the same
texts.

## The map itself

### R3. The address

**[web]** Navigate to the map using `/kart/` with the current language prefix. This includes route and shared
walk links within the site. On entry replace the current history entry with `/kart`, keeping the language, query
and fragment. Shared links, canonical tags, mail and GPX use `/kart` directly. Android matches that exact path.
On Android browsers, **Open in the app** (`map-menu-open-app`) opens the current view in TurLink when idle.

`/kart`, `/nn/kart`, `/en/kart` and `/es/kart` are one public page that is the same for everyone: cacheable, with no session
and no cookie. Who is looking is found afterwards with `GET /account/me`, and only where the browser remembers a sign-in
(`turlink-account`). A guest's visit makes no `/account` request.

### R7. Badges, no push

**[web]** Administrators have a link to the review queue beside Friends. Its badge counts pending reviews and animates on changes.

New friend requests are counted on Friends and newly shared trips on Find routes. No client sends push notifications for
them. The server emails about a friend request when mail is set up. **[web]** The first count is quiet. A request that
arrives while the page is open shows a message that opens Friends. Where the server has no websocket the counts are read
once a minute, not while the page is hidden or a walk is recorded.

### R8. Satellite

Satellite is Esri's imagery, and its host is the only foreign host that a client asks. It is asked only while the layer
is chosen, and its tiles are never kept offline. The site must have it switched on (`SATELLITE_ENABLED`).

**[web]** Layers explains what Esri receives and links to the privacy page beside the two maps. Pressing **Satellite**
gives permission in this browser and switches the map immediately. Opening Layers, a saved setting or a shared link
cannot grant permission. Choosing **Outdoor** or removing everything from the device withdraws it.

The GPX editor starts each file on Outdoor. Switching layers leaves the camera and the edit in place. Selecting a
waypoint in the list or choosing **Show on map** in its form pauses playback and centres the map at zoom 16 or closer.

## Who may do what

### R9. Signed out

A guest can see the map and their position, change layers, record, and find and follow routes, also one from a share
link. The last 3 trips stay on the device, with GPX download. Nothing a guest records is sent to the server.

### R9a. The fourth trip

A guest who has 3 finished trips is warned at the press of Record, before anything is lost. The choices are to download
the oldest trip, to sign in, or to go on, which deletes the oldest.

### R10. What needs an account

Older trips, the heatmap, sharing and friends ask for a sign-in where they are pressed, in the screen's own words and
never as a bare error.

### R10a. A guest's trips at a sign-in

An account that signs in where a guest has finished trips is asked whether to move them. Yes is an ordinary upload, cut
by the hidden zones. No changes nothing, and the device remembers for that account which trips were declined. Only trips
the account has not declined are counted, shown and moved, so each account is asked once about each trip, also one
recorded after an earlier yes or no. The mark of earlier versions, that the account was asked, counts as not asked.

A guest who signs in during a walk goes on with it as the guest's, and it sends nothing. The question about it comes
when the walk ends. After a reload or a restart a guest's running walk is found again under the account too (R15), after
a running walk of the account's own.

The same dialog asks about the guest's favourite routes (R51). It comes back only for favourites saved since the last
question, and they leave the device only when the server has them.

## Recording

### R11. Local first

Every fix is written to the device before it is queued, so nothing the network does can delay or lose one. The queue is
sent in numbered batches of at most 500 points, about every 15 seconds or as soon as 500 wait. A walk has one batch on
its way at a time, and the same batch sent twice changes nothing. After a batch that ran out of time the next new one is
half as large, down to 50 points, and they grow again with each that arrives, so that a long queue gets through a slow
connection.

A walk that is being recorded grows while it is sent, so one turn sends only what was queued when it began. What comes
meanwhile goes in the next turn. Between two requests the upload gives way to what waits for it, such as Share, Finish or
the renewal of a live share, and goes on afterwards.

| The server's answer | What the client does |
| --- | --- |
| None, or `5xx` | Waits `min(300, 15 · 2^(n-1))` seconds after the nth failure in a row. **[web]** No whole answer within 15 seconds is none (60 for a whole track or a list). A walk shared live does not wait so long: its renewal, and the batch in doubt that the renewal needs, go again at each beat |
| `429` | Waits for its `Retry-After` |
| `401` | Stops, keeps everything and asks for a sign-in |
| `401 api.error.account_deleted` | Removes what the device holds for that account, and says so |
| `404` | Goes on with a walk being recorded as a new trip. Never sends a finished one again (R24) |
| `409 api.error.trip_seq_gap` | Goes on from the `next_seq` it names. An `upload_epoch` in the reply requires a fresh checkpoint first (R21) |
| `422` that names a field of one point | Drops that point and numbers the rest again |
| Another `4xx` of a batch | Drops nothing. This walk waits as after a failure, and the others go on |
| Another `4xx` of the trip itself (`PUT`, `PATCH`) | Marks the trip refused, says so and still offers its GPX |

Every upload passes one last gate. Before each batch the client reads the stored hidden zones and the account again. A
point inside a zone is taken out. Nothing is sent when the zones cannot be judged or the account is not confirmed.

### R12. What a fix holds

Position, height above mean sea level, accuracy, speed and heading. **[app]** Also the sensors the person has left on,
such as air pressure, steps and battery. A sensor that reads all the time counts within twice the GPS interval of the
fix. One that tells only of changes keeps its latest value. A sensor that is missing or fails never stops a recording.
The fields are in [app-api.md](app-api.md).

### R13. Record, pause, finish and discard

An owner has at most one walk, and it is recording or paused.

| Press | What happens |
| --- | --- |
| Record trip | A walk begins, after the questions of R9a and R20. It waits for GPS until the first fix is kept |
| Pause | Positions and the clock stop. The trip stays open on the server |
| Continue | A new segment begins. The stretch between is neither drawn nor counted |
| Finish | Opens the finish dialog (R37) and nothing else. The walk goes on behind it |
| Save trip | The walk ends |
| Discard, then Discard again | The walk is deleted here, and on the server if it may have it |

- The clock starts at the first kept fix and leaves the pauses out.
- A paused walk comes back paused after a reload, a crash or a restart. It asks nothing and records only after Continue.
- After 30 minutes of pause there is one reminder, also when the page was closed meanwhile.
- A walk of fewer than two fixes can only be discarded.
- A discard made offline waits on the device until the server has answered `204` or `404`.
- **[web]** If the browser takes the permission away, a walk with fixes is paused and not lost.

### R14. A forgotten recording

After 30 minutes within 50 m the device asks once whether the walk is still being recorded. It never stops by itself.
Stop ends the trip where the movement ended, and the fixes after that are dropped, on the server too. It asks again only
when the person has moved on and stopped again, or after a restart, and never while the walk is paused.

### R15. After a crash or a restart

A walk that was being recorded goes on, with a break in the line. After a gap of more than 30 minutes the device asks
first: continue, or save what there is. **[web]** Nothing is recorded while the page is closed, and a note says so.
**[app]** Where Android refuses to restart the recording by itself, one notification asks for a tap. The app never asks
for location "all the time".

### R16. A trip's name

The server names a trip when it ends, in the language the device sends with the end. A name the person typed is theirs,
and the server never replaces it by itself. A trip that has not ended has no name. A guest's trip is named after its
date, on the device.

A walk that has been sent can be renamed and corrected on the site or another device. The server's name and line then win
on the device that recorded it too, at its next sync. A change made on the device that has not been sent yet stays.
Without a network the device shows the last version it knows. The recorded originals on the device are never changed.

### R17. Asking for the location

**[web]** The browser asks at the first press of My position, Record or Follow, never when the page loads. **[app]** The
app asks at its first start. Where permission is already given, the position shows at once. After a no, a note says how
to allow it, and everything that needs no position works.

### R18. How often

Every 5 seconds, with 10 and 2 as the other choices. A fix that is worse than 150 m is dropped before it is stored or
drawn. **[web]** When a recording starts or goes on and the map already has a position, the recorder asks for one new
fix, because a phone that lies still may send none. It never takes over the map's own dot.

**[web]** A fix has a time of its own, often the satellites', and keeps it. The device's clock can be behind that time,
so a fix may be up to 10 minutes ahead of the clock. One from before the press of Record or Continue is dropped. How far
the clock is behind is known from the last reading, the map's own dot included, and the press is counted by the time of
the fixes. If the clock was put right since, the next fix shows it, and one fix at most is lost. The running time, the
pauses and the gap of R15 go by the clock alone. After ten fixes in a row that were dropped for their time a note says
that the clock is wrong, because the dot on the map moves all the same.

## Hidden zones

A hidden zone is a circle round a place, usually a home, that a person wants to keep out of their trips.

### R19. A zone never leaves its device

A zone is a circle of 100 m to 1 km and exists only on the device that made it. It is never in a request, a log or a
backup.

- A fix inside a zone is never queued. The first fix after it begins a new segment.
- The device keeps the whole recording and shows the whole walk's numbers. The server has the visible parts, and the
  saved trip's numbers cover those.
- Nothing may tell how long somebody stayed. The start and end that are saved are those of the first and last point
  uploaded, and **[app]** steps taken inside a zone are not counted.
- The map asks for trip lines by an area. An area whose shorter side is over 25 km is always widened to a grid of 0.25
  degrees. A smaller one is sent as it is, or not at all where a zone reaches it.

### R20. The cut is shifted

Trips that all end at the edge of a circle give away its centre. So each zone gets a random direction and a random shift
of 0.3 to 0.6 of its radius when it is made, and keeps both when it is resized. The cut circle is moved by the shift and
its radius grows by the same length. It always covers the circle that was drawn, and is up to 1.6 times as wide. A fix
on its edge is cut.

It fails closed. A zone whose shift is damaged gets the widest one, to the north, and a fraction outside the range is
brought into it. A stored latitude outside ±90°, longitude outside ±180° or radius outside 100 to 1,000 m
is unusable. A damaged zone keeps new fixes local and pauses uploads and forecasts until repaired or removed.
Keep pending points on the device. Never use a failed zone check as permission to delete an uploaded track.

Every client tests these rows, for a made-up zone at 60, 10:

| Radius | Bearing | Fraction | Cut centre | Cut radius |
| --- | --- | --- | --- | --- |
| 200 m | 0° | 0.5 | 60.0008993, 10 | 300 m |
| 200 m | 90° | 0.5 | 60, 10.0017986 | 300 m |
| 100 m | 180° | 0.3 | 59.9997302, 10 | 130 m |
| 1000 m | 270° | 0.6 | 60, 9.9892082 | 1600 m |
| 400 m | 45° | 0.45 | 60.0011446, 10.0022893 | 580 m |
| 100 m | 45° | 0.45 | 60.0002862, 10.0005723 | 145 m |
| 1000 m | 45° | 0.45 | 60.0028616, 10.0057232 | 1450 m |

A zone is offered the first time somebody records, **[web]** and again to a guest who has signed in. It can be skipped.
The zones are drawn only while the settings are open or one is being placed, so that a glance at the map does not show
where a person lives. **[web]** While one is placed, a press on the map brings that place under the circle, so nobody has
to drag. Removing a zone, or its points from the account, is asked about first. **[app]** While one is placed the map lies flat with north up and follows nobody, so that the
circle on the screen is the zone.

### R21. A zone made later

A new zone cuts everything on the device that is not sent yet, a guest's trips and a walk in progress too. For trips
already uploaded there is a button of its own. The device then reads the account's trips, finds the points inside the
zone and asks the server to delete them by their numbers. The zone itself is never sent. Removing a zone uploads
nothing.

- That can be more trips than the server answers for in a minute. At `429` the device waits as long as `Retry-After`
  says and repeats the same request. It never holds the upload's lock while it waits, so a walk in progress is sent.
  After the first `429` it reads about one trip a second. After five waits in a row without another answer it stops.
- It shows how many trips it has gone through. When it stops early, for whatever reason, it says how far it came, and
  never that it is done. It deletes nothing more when the zone is removed or resized, the account changes or the page is
  left. The stored zones are read again before each delete, because another tab may have changed them.
- A trip with an `edit_version` is read with `corrections?cleanup=1`, which has every place a point has been. The version
  can show first in the answer with the track, and the trip is then read again that way.
- After a lost reply the server may have points the device does not know of. An earlier request can still commit after an
  ordinary read. Before renumbering, use the [upload counter](app-api.md#create-a-trip) to settle that request.
  Delete newly confirmed hidden points by their original numbers. If the walk has no visible point, keep the local
  recording and remove its empty server reservation without sending an end time.
- **[web]** Other tabs are told that the zones have changed, never what they are.
- A cut leaves one trace. Step and battery counts are not rewritten, so the first point after it can show roughly how
  much was cut.

## Shares, logout and delete

### R22. A share hides the ends

A shared trip is cut at both ends: 200 m to begin with, or 0, 500 or 1000 m. The server makes the cut, so the line, the
numbers, the graphs and the GPX all leave the ends out, and the page says how much is hidden. This does not cut a walk
that is shared live, nor the owner's own view (R32).

### R23. Logout

Logout sends what is waiting for up to 10 seconds and then signs out, whether or not all of it went. The rest stays on
the device, locked to the account, and goes on at its next sign-in. A guest or another account never sees it. **[web]**
Logout saves and ends a walk in progress, after asking.

"Remove everything from this device" is a separate button with its own question. It removes recordings, queues, zones,
settings, a guest's favourites and what the weather, the warnings and the radar have kept, for every owner. Deletes and
ends of live sharing that wait for the server are kept until it has answered.

### R24. Delete means everywhere

Deleting a trip asks once and removes it from the server, from every share and from the account's other devices at their
next sync. What the person did not delete is never lost:

- A walk that is being recorded when its trip is deleted elsewhere goes on as a new trip, and the person is told.
- A finished walk with fixes the server never got stays on the device, unsent, with a note and its GPX. A `404` never
  deletes unsent fixes.

Deleting the account asks for proof first. **[app]** It also offers the device's recordings as GPX. Other devices then
get `401 api.error.account_deleted` for 90 days, remove everything they hold for that account and say so. A plain `401`
only locks the data.

### Whose walks the page shows

**[web]** Several people may use one browser, so this belongs to R23 and R24:

- The page remembers the one account that `GET /account/me` confirmed last. Until that answer has come in this visit,
  nothing is sent.
- A login or logout in another tab makes the page unconfirmed again. It hides the walk and its controls until the server
  has said who is signed in. The recording goes on meanwhile.
- A walk belongs to the owner it began under. If another account turns out to be signed in, the walk is stopped, kept
  and locked, and the page says so. A guest's walk goes on.
- Requests name the account they expect, and the server refuses one that comes with another's cookie.

## Settings

### R25. Kept on the device

When to upload (while recording, after the trip, or never), the GPS interval, the hidden zones, keeping the screen on, **[web]** buttons that move the map,
and the theme. **[web]** The language is the address. **[app]** Also the language, the sensors, and mobile data or Wi-Fi
only, which a browser cannot tell apart.

### R25a. The layers a person has chosen

The base map, Routes, My tracks, the heatmap, friends' trips, the map details and the warnings are remembered on the device, and
on the account when signed in, so that the next device shows the same. Only a person's press counts, never a default or
a change the page made. A press that could not be sent waits and wins until it is. A guest's choices are never sent.

### R26. Kept on the account

What a new share starts with (the metres hidden at each end, GPX download, how long a link lives), whether friend
requests are accepted, and the weight and height a person may have entered, which nobody else sees.

### What is new

**[app]** Settings, About, has the list of released changes, for guests too, newest first and in the app's language. It
is asked for when it is opened. An empty list and a request that failed say so, and the latter offers to try again.
**[web]** The front page links to the same list at `/oppdateringer`.

## Old trips, following and sharing

### R27. Following a route

A followed route is a line to look at and not a task. Nothing assumes where a person began, which way they walk or how
much of it they want. The recording never depends on the route: a walk goes on whatever happens to the route.

The bar has two halves. The route's half says "On the route", or how far it is to the nearest point with an arrow
towards it. With no position it says so. The walk's half has the time and distance, or Record trip. A press on a half
opens its sheet.

| What | When |
| --- | --- |
| Off the route | Two fixes in a row more than 50 m from its nearest point. The first fix decides alone |
| On it again | Two in a row within 40 m |
| A goal is reached | Within 30 m of it with at most 60 m left along the route, after having been more than 30 m away |
| A stretch is walked, and drawn pale | The way between two fixes along the route is at most twice their distance and 20 m. A shortcut is not walked |

- **Nobody is told** that they have left the route unless they ask with "Tell me". They then get one message each time.
- **A goal** is an end of the route or a place pressed on it. The bar then says how far it is along the route. Choosing
  one switches "Tell me" on. A goal that is reached goes away.
- **A route that branches**, or lies in loose parts, has no ends, no direction and no goal. The rest is the same.
- **The end of the route** gets no message. **[app]** Following ends by itself when somebody who had come to the end has
  been off the route for ten minutes, with no goal and without "Tell me".
- Another route takes over only when it can be followed. A share that ends takes its own route away and no other.

**[web]** Press the route's name to see its details beside the map, or in a sheet on a phone. The map stays usable.
Closing the details or hiding the route's sheet leaves following and recording running. The details use what was
kept when following began, including the distance, dates, credit, description, places and elevation profile where
available. They make no route or trip request, even while recording. Label heights estimated from public map terrain.

**[web]** **Photos** opens the gallery on request, even while recording or paused. Offer it for a public route or
the walker's own trip saved to the account. Photos belong to the route being followed. Opening the gallery leaves
recording and guidance running.

The separate **About the trip** action opens the full details of a public route or the review of a saved
trip. Keep the route list closed. Closing the details returns directly to guidance. The action is available
only while the recorder is idle and is absent for a share link.

On a loop or an out-and-back the nearest point does not say where along the route somebody is, so the core weighs the
whole walk. The full rules are the comments at the top of `follow.rs`, `guide.rs` and `ways.rs` in
`crates/turlink-core/src/`.

### R28. A share link

A link is a random address, `/t/{code}`, that works without an account. Before making one, tell the walker that
anyone with the link can see their name and trip and forward the link. It can expire, and it stops working the moment
it is withdrawn. It shows finished trips only. The page is never indexed or cached and sends no referrer. Sharing a walk
live is another thing, with its own consent.

**[Android]** While recording or paused, open live sharing with `map-live-share`. Show the sharing state on
the map, also while following and in full screen. Keep `map-live-stop` available without finishing the walk.
In `live-audience`, `live-way` chooses `live-way-friends` or `live-way-link`. Choose `live-online` for the
[friends online at confirmation](app-api.md#live-consent-for-one-walk), `live-all` or individual
`live-friend-{id}` controls and press `live-confirm`. In `live-public`, `live-public-protected` requires
`live-public-password` before `live-public-confirm`. Copy or send the link only on request
(`live-public-copy`, `live-public-share`, `live-public-notice`). Keep the password separate. Explain that
the whole walk outside hidden zones, including both ends, can be seen. Stop with `live-stop` before
switching between friends and a link.

### R29. Friends

Friends are added by exact username, with a request. Friendship opens only what the other has shared with all friends,
and never a position. A block ends it and stops new requests. Every request that cannot be made gets the same answer, so
nobody can find out whether a name exists, has blocked them or takes no requests.

### R30. The heatmap

The heatmap shows finished walks, optionally including the visible parts of walks shared by friends.
Ask for `trips/heat?lines=1` in a region rounded out on a 0.25-degree grid, the same with and without a hidden
zone. Lower the request zoom until the entire region fits 64 tiles a side. No requests while recording or paused.
Reuse the same lines across zoom levels. The server rounds local bends for the heatmap. Use those same curves
for drawing, highlighting and hit testing. Draw each part separately with rounded ends and the same thin strokes at every count.
Keep place names above the lines and show the matching colour scale under the switch.

- **[web]** **[Android]** Draw one line without an outline or glow. Leave the base map unchanged. **[web]** Over
  Satellite the lines have the thin light rim of the dots, or their dark end is lost in the forests.
  Use a deeper purple (#552044) at the usual opacity for unselected routes beneath the heatmap.
  Restore the usual purple (#8a2f6b) when the heatmap closes.
  Use 1.1 px at zoom 6 through 2.4 px at zoom 16 (dp on Android). One, two, three, four, six, eight and twelve
  or more walks use these colours:
  - **[web]** #0f2f9c, #3c37c0, #7138c4, #a83ab0, #d23a80, #e84850 and #f4552a. Each is lighter than the one before, and
    the ends are 3:1 apart, so that the scale is read without telling blue from red.
  - **[Android]** #37a6ff, #3677e8, #7057d1, #b143a3, #e83563, #ef2f35 and #eb2e12.
- **[iPhone]** Use #7139ac, #b026c9, #d61fa8, #f0246e, #f5333f, #fa4b1e and #ff7d00 for the same counts.
  Give them a light edge and a narrow glow. Turn routes grey and soften the ground except on satellite.

Pointing shows the name, date and distance. Use the same card and short list as R39. A walk that is also in My
tracks appears once. Opening it shows its usual review. No pointer location leaves the device. Remove the walks
and highlights when the layer goes or access ends.

### R31. A saved trip

It can be renamed, deleted and downloaded as GPX. **[web]** The owner can also correct it at `/turer/{uuid}#edit`.

### R32. The flyover in the app

**[app]** The app opens the web's trip page in a web view, with a code that lasts ten minutes. The code is asked for at
each press and never kept. The web view loads our own host only, and never gets the app's token.

### Statistics

Whoever is signed in finds their own walks added up by day, month, year and all time, from the menu and from My profile.
It opens on the newest month with a walk, and a step from one day to the next skips the days without one. What counts is
in [app-api.md](app-api.md#walking-statistics). No shared page or link shows any of it. **[app]** The overview and the
months that have been opened are kept on the device and can be read without a network.

### The page of a share link

The page shows the sharer's name and the trip with its numbers, graphs and flyover, cut as in R22. "Walk the same trip"
opens the map and follows the same cut line. GPX is offered only where the share allows it. The document itself holds no
point and no number of the trip.

Every link that is no longer shared gets the same message, under a soft heart of contour lines. The lines are the same
for everybody and use nothing of the trip.

### Sharing a walk while it is recorded

**[web]** The share button stands beside Pause, or in the walk's sheet while a route is followed, and opens the Friends
panel. It is there for the signed-in owner of the walk. A walk that began signed out stays private.

- **Sharing needs the walk to be uploaded.** With uploads set to after the trip or never, the panel says that the
  account gets this walk, and offers to upload just this one or to open the setting. That covers this walk on this
  device only. A change of the setting takes it back, and the hidden zones hold as always.
- **Uploading shows the walk to nobody.** Who may see it is a choice of its own. Stopping the sharing does not stop the
  upload.
- **A short loss of signal does not end the sharing.** The browser goes on asking for up to 60 seconds after the server
  last confirmed it, and sends no new position before it is confirmed again. If the sharing ends without the walker's
  Stop, a note says so, in full screen too. It stays until it is closed or the walk is shared again.
- **A new public link starts with no choices selected.** The walker must select what to show and confirm.
  Editing a link shows only its current permissions. The trail itself can reveal a location without a position marker.
- **[app] A link waits for the phone.** Viewers read that contact was lost and when, and the same page goes on when the
  phone is back. After 30 minutes without contact the sharing ends and the recording goes on. Android has this today.
- **A link can be given out before the first position.** The walk is then created empty, and the viewer waits on the
  same page. An empty page says that the first update comes by itself, and not why there is none. An empty walk is
  removed from the account when it is discarded, when the position is refused, or when hidden zones took every fix.

## The screen

### R34. Leaving the page

**[web]** While a walk is recorded or paused, a link that leaves the page asks first, and so does Log out. The language
links do not ask, because the recording goes on. The browser's own warning guards a closed tab while a walk is recorded.

### R35. Layers

One press on Layers opens the panel and the next closes it. Neither changes the map or asks for Satellite. A press
outside the panel closes it and still does its own work. Routes (`map-routes`) comes first under Trips, on by default, with the activity beside it. This switch is separate from paths on the base map. The panel has the base map, Trips, Weather (R54), Warnings
(R52), Map details (contour lines, huts and peaks) and full screen. **[app]** Map details has marked paths too, off to
begin with like the contour lines. Pressing a switch leaves the panel open and the switch where it is, so that a second
press undoes the first.

**[web]** When the site offers Satellite, the GPX editor puts the same stacked Layers button first in the map
toolbar. Its panel offers Outdoor and Satellite side by side, with the current choice marked. Selecting either
closes this panel. Escape returns to the button. Moving focus outside the panel and its button closes it too.

### R36. The numbers

They cover the whole walk, hidden stretches included, and are worked out on the device. The bar shows time, distance and
ascent. **[web]** Under 360 px, a bar with the share button leaves the ascent to the finish dialog. The decimal sign and
the grouping are the language's. The space before a unit does not break.

| Number | Format | Example in English |
| --- | --- | --- |
| Time | `hh:mm:ss` without the pauses, rounded down | `00:59:59` |
| Distance | Kilometres with two decimals, also under 1 km | `0.10 km` |
| Distance in a list | At most one decimal | `2.2 km`, `3 km` |
| Ascent and height | Whole metres, half rounded up. `–` where there is none | `21 m` |
| Way to a route or a goal | Metres under 100, tens under 1 km, then one decimal | `85 m`, `220 m`, `1.0 km` |

Ascent is the core's: the heights smoothed as in R48, then only climbs of 3 m or more, and nothing across a pause. The
height profile has at most 300 samples, evenly spread, with the first and the last always in. The highest stands 13 %
down in its box and the lowest 83 %.

### R37. The finish dialog

It shows the profile, the time, distance, ascent and height, a name field, and the choices Save trip, Download GPX,
Discard and Back. The name field starts empty. Its hint says what the trip will be called. On the web, closing and
reopening the dialog keeps the name for this recording. The GPX is the whole
recording, hidden stretches too. If saving fails, the dialog stays and the download still works. After a save the map
frames the new trip.

### R38. Fit and full screen

Fit frames the first of these that there is: the walk, the trip in review, the followed route, the tracks shown, the
position. **[app]** The list is shorter. Fit never goes closer than zoom 16 and leaves room for the panes.

Full screen is our own and not the browser's. It leaves the map, the tools, the credits and the radar's strip. The other
parts slide out and come back as they were.

- A circle at the top left tells of a walk: red while recording, amber while paused, an empty ring while waiting for
  GPS. A second sign tells that the walk is shared live. A person must never think they are unseen when they may be
  seen.
- Only a note that something is wrong, the walk's own questions, or a warning somebody asked for (R27) comes in by
  itself.
- It ends with its button, Escape or a press on a trip.

Escape closes one thing at a time, the innermost first: a dialog, the layers panel, the open sheet or panel, full
screen, and then what full screen hid. **[web]** While a zone is placed it is the same as Cancel.

### R39. The finder

Walking routes appear after the base map is ready, whether or not the finder is open. Draw named and numbered
routes at 90% strength, unnamed paths thinner at 78% from zoom 10. Place names stay above them. Draw the catalogue
from versioned public tiles. **[web]** Add the same overview of published walkers’ routes for everyone.
**[Android]** Get walkers’ routes with the list. Only a public list search sends the map box, rounded out to
thousandths of a degree. Hide the other routes and stop discovery while recording, paused or following a route.

- A press within 18 px (9 with a mouse) picks only the nearest trail. **[web]** **[Android]** When the line or dot identifies
  one route, open its details and fit the pressed part immediately. Back returns straight to the map or list of
  origin. Open a personal track in review (R41), even where it overlaps a public route. Keep the card for
  shared walks, grouped heatmap visits and overlapping public routes. Above five choices, start with the list.
- Keep the camera still when the card or short list first appears. Lift the pressed part and mark the spot. Other
  routes, the heatmap and saved tracks fade and can still be pressed. Show footprints only at the start of the
  selected walk. Pointing with a mouse gives the name and length.
- The card (`route-card`) has one page per walk or route here, own walks first, then shortest routes. Swipe or
  use `route-previous` and `route-next`. The page count (`route-pages`) opens the short list (`route-pick`) with
  the current row marked. **[web]** **[Android]** Selecting your own walk from this list opens its review
  immediately, including on the heatmap. When paging, bring the chosen path or pressed section
  into view clear of the card. Leave a path already in view in place. Keep the card open.
  The information circle in the title (`route-preview-title`) opens the details or walk review.
- **[web]** **[Android]** In every route list, including Mine, Favourites and the short list, highlight the
  line of the row under the pointer, keyboard focus or a held finger. Keep the map still. Leaving the row or
  scrolling away restores the previous highlights.
- Press the card or the same line to open it. A list row opens directly. A walk opens its review. Keep the heading,
  fit the part clear of the header, weather, controls, credits and panel, and fit again when the screen changes.
  Give a part its place along the trail and an action for the whole route. Keep the geometry section id stable.
  Mark the part on a strip (`route-part-strip`), simplified above 24 parts. Without a clear order use words alone.
  **[web]** **[Android]** In the card and details, point at or hold a section to highlight it without moving
  the map. Select it to open its details and fit it. **[web]** Arrow keys step through the strip in display
  order. Home and End select the extremes. Use `route-whole` to see the whole route and `route-parts-all`
  for all listed parts.
- Show length, climb, estimated time and a profile where known. For walking use 4 km/h plus 10 minutes per 100 m
  climbed, rounded to ten minutes. Put Follow and More (`route-more`) together and the report action in one place.
  The full view has markings, roads, dates and source.
- Back and Escape take one step through full, half and the card or list of origin, returning to the previous map.
  Close (`map-finder-close`) and a press on empty ground clear the selection. Panning and zooming keep it.
  A selection always has a visible card or details. Only the open details show the places and report pins.
- Find routes always opens the list. Keep the last tab, Routes (`route-tab-public`), Mine (`route-tab-mine`) or
  Favourites (`route-tab-favourites`). Highlight its lines. Filter the map too when searching. Show the count in the
  field, activity beside it and a drawing, name, length, parts and grade in a row. Named routes come before unnamed
  paths, which use nearby place names where possible. If only the list fails, say so and offer another try.
- **[web]** **[Android]** List all favourites together, newest first. Use each route's name as its heading and keep the
  source as secondary information. Search across all saved routes.
- On a phone drag or press the handle (`route-handle`) for a small, half-height or full list. Moving the map by
  hand makes the list small. Search expands it. Keep the search, activity and scroll position.
- **[Android]** Open route details at compact height so the route stays visible. Keep the title on one line
  and end it with an ellipsis if it is too long. Drag down from compact to leave only the handle, title, star
  and close button. The handle follows the finger continuously from this lowest position to full height.
  Tapping switches heights. Keep its background steady during presses and drags. Use the same handle
  (`route-handle`) for the finder, the route chooser, trip reviews and the active route and recording sheets.
  For a route with several parts, put Follow beside the current part's distance, above the strip.
- On a low landscape phone use a 320 px left column, the actions in the header and the card at bottom left.
  From 744 px the card sits below the weather and the list stands at the left. From 1112 px details can stand
  beside that list. Closing just the list (`route-list-close`) keeps the details, selected route, map centre
  and zoom. Closing the details afterwards leaves the map there.

Mine lists trips. **[web]** First the person's own within 10 km, nearest first by the line and not by its start, then the rest,
newest first, then what friends have shared. **[app]** First what friends have shared, then the person's own within 10
km, newest first and with their dates, which the search finds too. All own trips have a list of their own. The search
field filters the rows by name: every word must match, and accents and case do not count, so `o` finds `ø`. Enter opens
the first row. The finder closes when a walk starts. A trip that another device is recording is named as one, and as
unfinished when nothing has been heard of it for 10 minutes.

If the person's own trips or those that friends have shared cannot be read, the finder says which of them, with a button
to try again, and does not say that there are none. **[web]** Something shared that is on the screen goes 2 seconds after
a hint that it may have changed, unless the server has confirmed it. A list with nothing shown yet may take 15 seconds.

**[web, Android]** The report button opens a dialog, full screen on a phone. The pin and up to three pictures are optional.
Closing and reopening the dialog keeps the draft on this preview. Reports meant only for TurLink stay private.
Published messages appear in the details panel. A marker opens the message, date and photos if a place was given.

**[Android]** Back dismisses the keyboard first. Cancelling a Back gesture leaves the view in place. Page with
the arrows or a swipe inside the card. Opening About the trip by id keeps guidance running. Open details request
the public gallery even before the photo row scrolls into view. Keep placed photos on return to the same card.
Clear the pins and photos when the selection closes. A thumbnail opens its picture. Group nearby pictures
behind a thumbnail with a count. Open the group to browse the strip, then a picture to swipe through the gallery.
Show on map singles out the chosen picture. A place pin opens that place and its attached pictures.
Match attachments by published place kind and exact coordinates. A regular picture at the same point stays separate.
Following an offline route still waits for a request to see photos.

Use `route-photo-marker`, `route-photo-pin` (selected), `route-photo-strip` and `route-photo-open-{id}`.
A report pin opens `route-report-detail`. Its close button is `route-report-detail-close`.
The report form uses `route-report-dialog`, `route-report-audience-walkers`, `route-report-audience-turlink`,
`route-report-photos` and `route-report-remove-{index}` (zero based). For a published report use
`route-report-photo-{id}` to toggle the full image. To mark a spot, temporarily return to the map.
A tap places the pin and returns to the draft. Back returns without placing a pin.

**[web]** Guests can swipe through photos in a public route's details. Show arrows only when the row overflows.
Hover or focus a thumbnail to enlarge it at its location on the map. Press to open it. Signed-in walkers
can choose **Add photos** under **More**, even on an empty route. Preview each photo with a route outline, pin and distance.
Offer the slider for missing or off-route positions. Require a pin on every photo before publication. Show progress during publication and return to the map with new
pins in front on success. Mark pending photos in the uploader's carousel, gallery and map. Confirmed administrators can open pending photos and approve them in the viewer. Other visitors see only
approved photos. Before **Submit for review**, explain that
the username, capture time and camera position are public. Anonymous submissions omit the name. An open public route shows its placed photos. Closing the details removes their pins. Group nearby photos behind one thumbnail
with a count. Hover or tap a group to see up to three photos, and use the arrows to browse the rest. A press
opens that photo in the gallery. **Show on map** highlights the chosen photo without hiding the others when zooming.

**[web]** The editor has the same gallery. Save a new plan to the account first. Photos on a plan or trip stay
private unless chosen for publication. Show whether a pin came from GPS, capture time or manual placement.
For a regular route photo, the uploader can set or move a pin by distance along the line, remove a private pin
or delete the photo.

**[web]** Hover or focus a place in the list to highlight its map icon. Open the marker to browse its photos in
the same carousel and viewer as the route. Selecting **Add photos** here fixes the location to that place, even
when it lies off the route. Show the place icon and name below the route outline beside the publication notice.
During review, keep the marker fixed and omit the placement slider. The viewer identifies the sender and links
to their public page when available.

**[web]** A walker's route shows the byline and any shared walk date under the title, before the figures and
description. Press the picture or current username to see up to four of that walker's latest credited routes,
even as a guest. Each row shows a small drawing and its publication date, newest first. Selecting a row opens
that route on the same map. Anonymous bylines and former usernames have no button.

**[web]** When the public preview supplies `community.page`, show **Read the route page** (`route-page`) below
the description. The link opens the [reading page](seo.md#published-routes) in the visitor’s language.
Leave it out for pending submissions and when the field is absent.

**[web]** **See all** opens a page with a searchable, sortable route table, totals for the public routes and a
separate list of publicly credited edits, newest first. A signed-in visitor can send a friend request there
when the author accepts requests and the two have no existing friendship or request.

A published walker's route with height data shows its elevation profile above Follow. Point at the graph,
drag a finger across it or use the arrow keys to read distance and elevation and see the corresponding point on the
map. The camera stays put. With no usable heights, leave the graph out.

A place on the route opens the same details from its map icon or its row under Places. Show its name, kind, note
and coordinates. Zoom centres the map on the place at zoom 16 or closer. The row also has a shortcut for this.
Only a press on Google Maps opens a new tab with the coordinates. Keep the route selected throughout.

### R40. Not ready yet

A control whose function is not built answers with one short message and does nothing else. **[web]** That is "Add GPX
tracks".

### R41. My tracks and the review

My tracks draws the owner's trips on the map, on to begin with, but never while a walk is recorded.
**[web]** **[Android]** Press a personal track or its list row once to open the review. Where several trails
meet, the count (`map-review-choices`) reopens the list with this walk marked. Check shared walks against
the current heatmap before showing them again. **[web]** Dim the other tracks
and heat while the review is on screen. **[web]** **[Android]** A press on empty map ground
closes the review. A press on the line, a drag or editing the trip keeps it open.
**[iPhone]** Press a line for its card (R39) and open it for the review.

The review shows the name, the numbers, the profile with a handle that moves a dot along the line,
Play (the whole trip in 30 seconds), Follow and the trip's menu.
**[web]** **[Android]** For the person's own walk, show the date and start time in the recorded offset
(`map-review-date`). Include the recorded end time when available and both dates when crossing midnight.
Respect trimmed ends. Keep duration (`map-review-time`) separate and never use it to infer an end time.

Each kind of line looks the same in every client. The colours are in `resources/css/map-tokens.css`.

| Line | Look |
| --- | --- |
| The walk | Solid blue on white, over every other line |
| A followed route | Broad, in magenta on white, so that it shows on both sides of the walk. Pale where it is walked |
| My tracks | **[web]** **[Android]** Solid dark green on white. **[iPhone]** Dashed dark green on white |
| The trip in review | Solid dark green on white |

### R42. The credits

They can be put away but never disappear, because the sources' licences ask for them. The short form on the map opens
them. Satellite's are open until the person has pressed OK once, and "Esri" stays on the map after that. The person
closes an open box with OK or **[web]** Escape. Full screen and **[web]** the placing of a hidden zone put it away too,
which is not an OK.

### R43. One motion

Whatever comes, goes or moves eases in and out, on one curve and with three lengths: 180 ms for small things, 250 ms for
panes and 320 ms for screens. The web's are in `resources/css/tokens.css`. A movement that is interrupted turns round
where it is. A part on its way out cannot be pressed or read by a screen reader. **[web]** It keeps its shape, its place
and what it says until it is gone: a route's card slides out to the left as the card it was, and down on a phone. What it
drew on the map goes at once. With reduced motion everything switches at once. The walk's numbers are never animated. What a person may no longer see, such as a friend's position after
logout, goes at once.

### R44. Cutting off an end

The owner of a finished trip on the server can cut off its start or end, for example the drive home. The question before
it says that this cannot be undone. When no answer comes the client says that it does not know, and "Try again" finds
out. The device that recorded the walk keeps every fix, and its GPX is still the whole walk.

### R45. The offer after saving

A saved walk that ends in a drive, or in 10 minutes or more of standing still, gets one note that opens the cutting tool
with the suggestion set. It is judged on the device from the fixes that are sent, so nothing is said of a drive inside a
hidden zone. A guest gets no such note.

The note after a save also has the walk's numbers: the distance and time from this device while the walk waits, and the
walking totals from the server once it is there, with a link to the trip. The two are never mixed. The numbers go when
the trip is cut, and the note when the account changes. **[web]** A second button suggests the trip as a public route.

## The weather

### R46. The weather where the map looks

A chip at the top left shows the forecast for the middle of the map, and opens a panel with the next two hours and seven
days. The data is MET Norway's, asked through our own server, and no client asks MET. A site has it on with
`YR_ENABLED`. The server's side is in [weather.md](weather.md).

#### When it shows and asks

The chip shows at zoom 8 and closer, in Norway, but not in full screen, in the review or while a zone is placed. Without
an answer there is no chip and no error. Nothing is asked while the page is hidden or the app is in the background. A
press outside the forecast closes it and still does its own work. Moving the map does not close it.

A place is asked about when the map has rested on it for 400 ms after a person moved it. A shift that only the layout
made is no move. The same place is not asked about again until its answer expires, and a failure is left alone for 5
minutes. An old forecast is marked with its time and dropped 6 hours after it expired. Rain is dropped after 10 minutes,
because it is soon wrong.

#### Which place the server is told

- The latitude and longitude are rounded to two decimals, about a kilometre. The request has no cookie, no account and
  no referrer.
- The map's own forecast is asked for in the same way over a hidden zone, so no request tells that a zone is there. If
  the device cannot read its zones, it asks for nothing.
- Two places say more than where the map looks: the start of a route in preview, and the coordinates in a link to Yr.
  They are left out where a zone touches any part of the cell.
- A change of the zones never sends a request by itself. The place on the screen then waits until the map has moved.
- After "Remove everything from this device" nothing is asked until the map has moved, because nothing says any more
  what may be asked.
- A start that was held back because the zones changed stays held after a reload or a restart, and so does the wait after
  removing everything.

Two risks are left. While somebody walks with the map open, the cells make a coarse track beside an IP address, so keep
them [out of the server's logs](weather.md#what-is-sent). And a server that sees an outing opened again and again with
no question about its start can guess that a zone is there.

#### The next two hours

What is said of the rain is worked out on the device, so that "in about 25 minutes" counts down. A step is wet from 0.2
mm an hour. Unknown time is never called dry: a hole in the data ends what can be promised, and rain seen beyond it is
still told. Every client passes the cases in `tests/unit/weather-rain-cases.json`.

#### Before you go

The preview of an outing may say how long to wait for dry weather. It does so only when it is wet at the start now,
stops within 60 minutes and then stays dry for at least 30. Nothing is asked about a start while a walk is recorded.

## Heights and trip pages

### R48. Smoothed heights and speeds

Heights and speeds are smoothed wherever they are drawn or counted, ascent included. Recorded points and downloaded GPX
files are never changed, and distance, time and average speed are not smoothed. Each value is replaced by a median and
then a mean of its neighbours within 15 seconds, at most 15 on each side. Planned and drawn lines have no GPS noise and
are shown as they are. Only their ascent is counted from a median of five points. The rule is
`crates/turlink-core/src/smooth.rs`.

### R49. A trip's page on a phone

**[web]** Below 920 px the shared page, the trip page and the GPX tool scroll: first the map, then a row to play the
trip, the numbers and the graph.

### R50. A trip that is not sent

**[app]** One note tells of a finished trip that is still not sent after 10 minutes with a network. **[web]** The page
says what is waiting all the time, because a page that is closed sends nothing.

## Favourite marked routes

### R51. Favourites

A star on the card or in the preview of a route or an outing keeps it as a favourite, at most 500. An outing that covers all of its
route is the same favourite as the route.

- An account's favourites are on the server. A guest's are in this browser alone, until R10a moves them.
- They have their own tab. With the list closed they look like any other route. Opening one asks for it by its id and sends no area.
- A press shows at once, and is taken back with a message if it did not go through.
- One the catalogue no longer has is said to be gone and can be removed. A list that could not be read is never called
  empty, and nothing in it is called gone.
- While a walk is recorded nothing about favourites is asked or sent.

## The danger warnings

### R52. Avalanche, flood, landslide and weather warnings

Avalanche, flood and landslide warnings come from NVE, the Norwegian water and energy directorate, and weather warnings
from MET Norway, all through our own server. A site has them on with `WARNINGS_ENABLED`, and MET's need `YR_ENABLED`
too. Somebody may choose a route by them, so the first rule is that **what is not known is never shown as safe**.

- "No warning" is said only from a list that is current and tells of that day. Otherwise the screen says that it cannot
  be told and links to the source. Beside it stands that no warning does not mean it is safe.
- The list is read every 5 minutes while the page is seen. After 15 minutes it is old and is said to be old.
- An avalanche region with level 0 is "not assessed", and one with no data is "unknown". Neither is drawn as calm.

Avalanche, flood and landslide each have a switch in the layers panel, off to begin with, for today, tomorrow or the day
after. On the map the kinds are told apart without colour. MET's warnings are given in words and never drawn.

The weather chip has a sign for the place in the middle of the map: avalanche from level 3, the others from their first
level. The forecast panel lists every warning there, and the preview of a route every warning that its line crosses. A
warning with no area on the map counts everywhere and says so. NVE asks that all of a warning is shown, so the dialog
has every field that NVE sends, in NVE's own words.

What applies where is worked out on the device. The requests are the same for every place and every route, and no hidden
zone changes them. While a walk is recorded or a route followed, the warnings are kept on the device, so that they can
be read without a network, marked as old. The copy holds public warnings and nothing about the person.

The cases for every client are in `tests/unit/warnings-cases.json`.

## The precipitation radar

### R54. Where it has rained the last hour

The radar's pictures lie on the map, with a strip to play the last hour. They come from MET Norway through our own
server, and a site has them on with `RADAR_ENABLED`. The words say "precipitation", because the data does not tell rain
from snow.

- **On, hidden and off.** The switch is in the layers panel and in the forecast. The strip can hide the radar, which
  leaves a button among the tools, or switch it off. The choice stays on the device and is never sent. After a reload an
  open radar shows the newest picture and does not play.
- **Playing.** When it is switched on, the hour plays once and rests on the newest picture. With reduced motion or data
  saving, or closer than zoom 10, it waits for a press.
- **What is not known.** Only precipitation is drawn. The strip says when a part of the view is out of the radar's
  sight, when a radar is out, and when the pictures are old (20 minutes) or gone (40 minutes). "No precipitation here"
  is said only when all of the view is seen, and only of the newest picture. The time is always that of the picture on
  the map.
- **Privacy.** Every picture is the whole country and no request names a place. Nothing is asked while the radar is off,
  except when the forecast opens and wants to know whether to offer it, nor from a hidden page. With data saving the
  forecast offers it without asking.
- **Room.** The strip is one row during a walk or a followed route, in full screen and in a window up to 510 px high. It
  is away while a sheet or panel needs its place, and in the review.

The link to Yr's map follows R46: coordinates only where no hidden zone touches the cell.

## Tests

Many tests name the rule they hold, so searching for `R20` finds its code and its tests. No test asks MET, NVE or Esri:
they are answered from stubs. [web-map.md](web-map.md#tests) says where to look.

### Android contributions from finished walks

After saving or in an owned review, open `walk-suggest` or `walk-edit`. The pencil opens the same editor.
Only the account's complete saved version can be submitted. Offer to sync that walk separately when needed.
Use `walk-publication`, `walk-cut-start`, `walk-cut-end`, `walk-join`, `walk-title`, `walk-description`, `walk-access`, `walk-suitable-{kind}`, `walk-author`, `walk-submitted`,
`walk-include-place-{id}`, `walk-include-photo-{id}`, `walk-walked`, `walk-accepted`, `walk-next`, `walk-submit`.
Start with private ends, no places or photos selected and no consent. Preview the public copy, including straight
joins. Recheck hidden zones and camera positions before sending. Leave the recording alone. From the map menu,
`my-contributions` lists decisions and reasons. Confirm `walk-withdraw-{id}` before withdrawing a suggestion.

The editor, suggestion steps, submissions and their dialogs follow the app's System, Light or Dark setting.
In `walk-editor`, list `walk-places` as rows with the type icon, name and photos. Open `walk-place-{id}` or
`walk-place-add`. Keep `walk-place-map` and `walk-place-save` in view as the form scrolls. Until a marker is
placed, show how to place it and leave Save disabled. The `walk-place-kind` row opens a sheet of all 15 types.
Choosing `walk-place-kind-{kind}` closes it. Use the website's coloured icons for the row, sheet and marker.

Tap `walk-place-map` to place or move a marker. When the walk has a measurable line, tap `walk-photo-map`
to snap an independent photo to the nearest point on that line. With TalkBack, use `walk-map-center`
to place the marker or snap the photo at the centre of the map.
Dragging, pinching and double tapping move or zoom only the map. Keep the view when placing or moving a marker
or changing its type. Use `walk-map-fit` to show the whole walk again.

Edit `walk-place-name` and `walk-place-note`. Show the `walk-place-ends` switch only for a marker near a hidden
end when `walk-place-private` is off. Moving the marker or making the place private clears the exception.
Recheck hidden zones before saving. Use `walk-place-delete` to remove the place.

In `walk-photos`, use `walk-photo-add` or open `walk-photo-{id}`. Show the photo above the map. Keep the placement
method and distance together below the map or beside it in landscape. When the walk has a measurable line,
use `walk-photo-slider` to adjust the pin. Clear it with `walk-photo-unpin`.
Photos added with `walk-place-photos-{id}` follow the place. Open `walk-place-photo-{id}` without pin controls.
Keep the camera position and time notice visible before upload, with `walk-photo-upload` fixed at the bottom.
For several photos show the current number and total and offer `walk-photo-skip`. On a saved photo use
`walk-photo-place` to save pin changes or `walk-photo-delete` to remove the photo. Only selected photos of
included places may accompany those places into review.

Use `walk-editor-back`, `walk-editor-confirm`, `walk-editor-cancel` and `walk-editor-error` throughout the editor.

Public previews use `route-place-close`, `route-places-toggle`, `route-profile`, `route-profile-readout`, `route-profile-handle`, `route-places`, `route-place-open`,
`route-place-locate`, `route-place-dialog`, `route-place-zoom`, `open-route-photos`, `route-photo-gallery`, `photo-carousel`,
`route-photo-open-{id}`, `route-photo-locate`, `route-photo-close`, `route-photo-retry`, `route-photo-previous`,
`route-photo-next`, `route-details-ascent`, `route-details-time`, `route-season` and `route-suitable`.


Android keeps the public details and the chosen revision alongside a followed route. The route sheet opens them with
`map-follow-details-toggle` under `map-follow-details`. The title, description, places and profile require no request.
`open-route-photos` asks for public pictures only on a press here, also while recording or paused.
