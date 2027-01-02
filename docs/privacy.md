# Privacy

A walk shows where somebody lives, when they are away and sometimes where they are now. Read this before you change
anything that stores, shares or sends a place. To report a hole, see [SECURITY.md](../SECURITY.md).

## What is stored

The device keeps every GPS fix and the hidden zones. The server keeps the account (name, username, email, password hash,
settings, passkeys, sign-ins, sessions with IP address), friends, blocks, shares, favourites, reports and saved or
suggested routes. Of an uploaded walk it keeps the points with time and sensor values, the line, numbers, heatmap cells,
description and marked places.

Without an account, a walk stays in the browser, which keeps the last three. A signed-in person uploads during the walk
(the default), after it, or never. With after or never, they can still let one walk upload, to share it live. An opened
GPX file stays in the browser, unless the person saves it to the account or suggests it as a route.

The last map view can reveal where someone lives. When you leave the map, the browser tab keeps the view, its
layers and any selected public route in `sessionStorage`. It keeps no private trip or share code. The saved fragment
stays in the browser. Opening the map again makes the usual requests for the area on screen (see
[What leaves the device](#what-leaves-the-device)). Signing out, choosing **Remove everything from this device**
or closing the tab clears the remembered view. This does not erase addresses in the browser's history.

A public route credits the original uploader by default. They can clear the username checkbox before submitting it.
Anyone, including a guest, can open a current byline to see that uploader's public routes credited to the
same name. Only those publications count towards the route total, distance and known climb. The server checks
the owner and current username for each route. Anonymous routes, former usernames and private walks stay out.
Reusing a username never transfers another person's publications or edits.

Each published route can have a page that search engines can find. The submission form explains this.
[Earlier uploaders receive an email](route-catalogue.md#opening-route-pages) before their pages become available.
The page includes the route's public description, places, photos, distance, climb and optional duration. It gives
no recording times, private trip link or identity for an anonymous byline. The share picture shows the public
route outline and pins. Withdrawal, removal or a ban stops new page and image reads and removes the route from
the directory and sitemap. Search engines and sharing services may keep copies of a page or share card afterwards.

A new route that waits for a reviewer is shown on the map and in the route finder of the person who sent it and of
administrators. The page reads it from the account and sends no view for it. No public answer has it.

Anyone signed in can propose changes to an approved route using only its public line and places. Until approval the
proposal is for the editor and reviewers. Approval adds the editor's username and explanation to the public history,
even if the original route has an anonymous byline. Previous lines and moderation reasons stay out of public history.
The contributor page lists edits separately, only while the public history credits the editor's current username
and the submitting account matches. Deleting an editor's account removes their username from edits to other
people's routes and cancels pending edits.

Only a signed-in visitor sees their own friendship or request status on this page. A friend request from the
page checks the public byline again before sending, so it cannot go to a new holder of the username.

## Route reports

Only the review team can read a new report and its photos. The default choice allows publication after review,
without the sender's name. Choosing **Only TurLink** or reporting a privacy problem rules out publication.
The sender receives a receipt and the decision, including the reviewer's reply. Administrator alerts contain
only a link to the queue. The report text, place and photos stay out of email.

Closing the dialog keeps its draft in memory for the current route preview. The browser checks the optional pin
and known camera positions against hidden zones before sending. It sends only re-encoded pixels and the explicitly
chosen pin. Neither saved image size retains camera metadata. Avoid identifying details in the text and pictures.
Unattached files expire after an hour. Attached files follow the report, including when the account is deleted.
Saved public image addresses stop working when the report is no longer public.

## Route photos

Only the uploader sees photos on a saved plan or trip, even when the walk is shared live or by link. When suggesting
a route, the uploader chooses which photos to copy. Those copies become public on approval. Adding a photo directly
to an already public route sends it for separate review. The uploader sees a pending label on the map and in
the gallery. Administrators can inspect the submitted image in the review queue. Guests and other members can
only see it once approved. A reviewer can correct the map pin when approving a photo. This leaves the camera GPS
unchanged. Declined photos stay in the uploader’s own gallery until deleted. The site stores the reason with
the photo and emails it privately to the uploader. The message includes a route link and no photo attachment.

The uploader can describe what a photo shows, for people who cannot see it. The text is stored with the photo and has
the same readers. It is deleted with the photo. A new text on a public photo sends both back to review, and
nobody else sees the photo until they are approved. A reviewer approves the text they read: if it has changed
since, the approval is refused. Only captions explicitly sent with a route suggestion go to review with that route.
Leaving a caption out keeps the album text private, even when the photo itself is selected.

A photo attached to a place on a finished walk follows that place privately. Removing the place unpins the
photo. Submitting the photo requires selecting its place too, with the same visibility and hidden-end checks
as for the place itself. A public copy contains the place kind and location, never the private marker ID.
Later edits to the private marker leave the submitted copy unchanged.

**Both the photo and its thumbnail keep the camera's GPS coordinates and altitude when available.** Anyone who
can see either size can read them, even if the uploader moves or removes the pin. The web uploader keeps the
original file and unrelated metadata on the device. It sends the camera capture time when available.
Published photos show that time and link the uploader's public username to their contributor page. The page
groups recent public photos by route and day added. Photos submitted with an anonymous route omit the name
and profile entry. Renaming an account removes the previous credit and a new holder never inherits it. The server also keeps the camera coordinates
with each private photo so another device can check its own hidden zones before publication.

The device checks the camera position or matched recording point and the pin before uploading. It checks the
camera coordinates and pin of each selected photo again before submission, including retries. A hidden zone
blocks the photo even if the uploader accepts a warning for the route. Adding a zone later leaves existing
pictures unchanged.

New uploads are stored as private AVIF objects on the [configured disk](self-hosting.md#route-photo-storage).
Clients always fetch them through TurLink. A draft and its published copy can share the same immutable files
while retaining separate access rules and pins. Deletion revokes access to that copy at once. The queue worker
removes the files after the last copy is deleted and retries if the storage provider is unavailable.

## Who can read a trip

Only `TripPolicy` in `src/models/trip.rs` decides.

| Reader | Reads |
| --- | --- |
| The owner | Everything |
| A friend the finished trip is shared with | The cut trip |
| Anybody with a working link | The cut trip and the owner's name, not the username |
| Anybody with the owner's ten-minute view code | The whole track, no GPX file |
| Everybody else, administrators too | `404`, as if there were no trip |

The cut trip lacks the first and last 200 m, or what the owner chose from 0 to 2,000 m. The server cuts the points
(`Cut::left` in `src/models/trip_cut.rs`) and makes the line, times, numbers and GPX file from what is left. The name
and the description are shown whole, in the GPX file too, and a marked place near a hidden end only if its owner asked
for that. A trip without a typed name is named after a place it passed, outside the ends the account hides.
`trip_lines` and `trip_cells` hold uncut data, for the owner only. Friends' lists read `trip_cuts` and
`trip_cut_cells`, which change together with the share or the points.

By default, a link lasts 30 days and allows no GPX download. A withdrawn share is a `404` at the next read. A link's
page sets no cookie, is never cached or indexed, and sends no referrer.

## Hidden zones

A hidden zone is a circle of 100 m to 1 km around a place that must not show in a trip, such as a home. It stays on the
device that made it. The server sees only a gap in the track.

- The cut uses a wider circle, moved at random once, so that the ends of many trips do not point at the home.
- Points inside are never queued, and every batch is checked again just before it is sent.
- If the zones cannot be read, nothing is sent. A damaged zone cuts everything.
- A new zone also cuts what waits to be sent. If a reply went missing, the device blocks late batches and asks which
  points arrived. It deletes newly confirmed points in the zone by number before continuing. The zone stays local.
  A point that arrived before the change can remain visible until this succeeds.
- Points already acknowledged before the change are removed from uploaded trips only on request. A recording with
  no visible points stays on the device, and an empty reservation on the server is removed.

See `zones.ts` and `sync.ts` in `resources/js/record/`, and R19 to R21 in [the map's rules](map-screen.md), which the
apps follow too.

## Live sharing

Uploading a walk shows it to nobody. Live sharing is a separate choice for one walk, with chosen friends or a link
(`src/models/live_walk.rs` and `public_walk.rs`).

- Friends see the whole trail, both ends included, and the latest position. Hidden zones still apply.
- For a new link, nothing is selected in advance. The owner can share the trail, position, numbers, graphs,
  name, username, preview picture and the route being followed. Parts of that route that touch a hidden zone stay private.
- Android can ask for a password too. Such a link has to be stopped before anything about it can change.
- Online friends are the accepted friends whose maps checked for live walks in the last 30 seconds at confirmation.
  The cache keeps that signal for 30 seconds. The owner sees the grants. Nobody is added when they come online later.
- A password-protected link has no preview. The server keeps a bcrypt hash until the link is cleared. The viewer
  unlocks it with the password and keeps an additional credential in memory. The cache holds a hash of that credential
  tied to one publication for at most eight hours. Every read still checks the current link and lease.
- It lasts at most eight hours after the owner confirmed it, and ends within 60 seconds if the recorder goes silent.
  A link made in the Android app waits 30 minutes instead. Viewers are told that contact is lost and keep the last
  picture, also when the owner's Stop could not get through. The app says so before the link is made.
- The owner can stop it from any signed-in device. It also ends with the walk, with the friendship, or when the app that
  shares it is signed out.
- Every read checks the permission in the same query as the data.
- The secret part of a live link comes after `#` and is sent in a header, never in a request's address. The server
  keeps a hash.
- The owner and people watching through the link see a viewer count when available. It counts up to 1,000 tabs
  that used the link in the last 15 seconds.

## What leaves the device

Everything goes to our own server, maps and fonts too, except satellite photographs.

| Request | What it tells |
| --- | --- |
| Map and trails | The pieces of map on the screen, and so the area. The web map requests archive ranges without account cookies. |
| Own and friends' trips | A large view, rounded out to 0.25 degrees. A small one as it is, or nothing if a hidden zone reaches in. The same goes for the 10 km around the position |
| Heatmap | Always a region on that grid |
| Routes on the map | National route tiles reveal the area in view, even with the finder closed. The separate overview of walkers' routes is the same everywhere and sends no account, view or referring URL |
| Route finder | Only a public list search sends the view rounded out to three decimals, the search text and activities. Hidden zones do not change this. Opening a route sends its public id |
| Public REST API (`api.turlink.no`) | `GET /v1/routes` carries `bbox`, `q` and filters in the URL query string. TurLink's application log omits query strings (`tests/live_logs.rs`), and the reverse proxy omits request URLs (`docs/self-hosting.md#the-proxy`). Only published routes with public credits are returned; `place` (OSM) and route photos are excluded. |
| A saved or suggested route | Its line. Through a hidden zone it is not saved, and suggested only after a warning |
| Route photos | On request, the route or photo ID. On upload, a resized JPEG, any camera position and capture time, the chosen pin and any description |
| Rain radar, danger warnings | No place. Answers cover the country |
| Weather | The middle of the map to about a kilometre, in a hidden zone too. Our server asks MET Norway, which never sees the person. [More](weather.md#what-is-sent) |
| Satellite photographs | Esri gets the IP address and the tiles viewed while Satellite is on |
| Profile picture | Gravatar gets a hash of a verified email from our server, when its owner asks for a picture |

The last four are off by default. Trips, heat and the route finder ask for nothing while a walk is recorded.
The web map stops route discovery, including tiles and the walkers' overview, during recording and pauses across
tabs, and while following. The walker can still open **Photos** on the route being followed.

The overview contains approved public lines and card details. It has no account or private trip details. The map
keeps these lines in memory and refreshes them every minute while the layer is visible. A withdrawal or ban
removes a line from the next answer. A failed refresh clears the old lines. The account remembers an explicit
choice to show or hide routes, independently of the paths on the base map.

On the web, Layers explains what Esri receives before the person chooses a map. Selecting **Satellite** gives
permission and shows the imagery immediately. The browser remembers permission for later visits and shared links.
Opening Layers alone sends nothing to Esri. Choosing **Outdoor** withdraws permission across tabs.

## Signing in

When someone leaves the name field during signup, the device can suggest a searchable username from their full
name. If the username field is empty and untouched, it sends the proposed username and a single-use proof to
TurLink to check availability. The suggestion can reveal the name it came from. The person can change or clear
it before signing up and can edit their name, username and email later in their profile.

When someone creates an account, their device solves an ALTCHA challenge from this site. The challenge contains
random values and an expiry time. The device returns the proof with the form. No account details, location or
device activity go to a CAPTCHA provider. To prevent reuse the server caches the random challenge identifier
for five minutes. The existing request limits apply separately.

Each app and browser holds a random token, and the database only its SHA-256. The profile lists them, and each can be
ended alone. One unused for 400 days stops working. A new password ends all the others.

Adding a [passkey](passkeys.md) needs proof from the last ten minutes, a password or a passkey, so that a stolen session
cannot leave a way in. A reset link works once, for an hour. Asking for one never says whether the account exists.

## Blocks and banned accounts

A block ends the friendship, its shares and any request, silently. It does not close a link the other person already
has. A friend request gives the same refusal for a name that is unknown, blocked, banned or takes no requests.

An account that an administrator bans loses its sign-ins and live sharing. Its links, published routes and photos
are hidden until the ban is lifted. Friends keep the finished trips shared with them.

## What is deleted

- A trip goes at once, with its shares. Its id stays for 90 days, so that the owner's other devices delete it too.
- Deleting a plan or trip deletes its private photos. Published copies are separate. The uploader can delete
  each from the public gallery. Withdrawing a route hides its photos, even if the route is published again.
  Deleting the uploader's account removes all their photos in both sizes. Downloads cannot be recalled.
- An account goes at once, with its trips. The hashes of its tokens stay for 90 days, so that its devices are told to
  delete what they hold. A published route stays without author, date and duration, unless the person removes it too. Of
  a banned account no hashes and no routes are kept. Copies on the server look up the source author when read, so
  the name disappears there too. A file somebody already exported cannot be recalled.
- **Trim trip** on the map, and removing a hidden zone's area, delete the points at once, with their editing history.
  **Cut ends** and the other corrections on the trip's own page can be undone, so the server keeps those points for the
  owner.
- What a live share displayed goes when it is stopped or the walk ends, or else at the next hourly clean-up.
- The administrators' log, which holds field names and no values, goes after twelve months.

The queue worker does the hourly clean-up (`src/support/retention.rs`). Links, sign-ins and live permissions expire on
time without it.

## Rules a change must keep

1. A new way to read a trip uses `TripPolicy` and gets a row in the table of readers in `tests/sharing.rs`.
2. Anything new that sends a person's own place checks the hidden zones first.
3. A new sign-in calls `Browser::sign_in`, or `tokens::issue` for an app. Both refuse a banned account. Test it in
   `tests/bans.rs`.
4. A page with a code or a trip's id in its address uses `keep_private`. All dead codes give the same `404`.
5. No position, code or token goes into the app's log (`tests/live_logs.rs`). The web server in front has
   [a log of its own](self-hosting.md#the-proxy).
6. A new outside service is off by default, and our server asks it, not the browser.
7. New wording in `/personvern` or `/vilkar` needs a new `VERSION` in `src/config/legal.rs`. That closes public sign-up
   until the operator sets `LEGAL_PUBLISHED_VERSION` to it.
