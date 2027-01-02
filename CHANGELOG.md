# Changelog

What changed on the website and in the API, and why. Newest first. The short list for the people who use TurLink is
written as [Release notes](docs/changelog.md) says.

## Unreleased

- Show the whole route from the editor's toolbar, with every place and other route of the file clear of the tools, and
  the map's turn and tilt kept. It takes the place of the map library's button while editing. "Map only" moves to the
  tool search, and a button over the map brings the panels back (#110).

- Publish a route from the editor as it is: the whole line and every place are chosen, the date comes from the file, and
  the form opens on the details. Only a walk recorded in TurLink still starts with its ends hidden. Places are one list
  that can be scrolled, and each can be shown on the map. Pressing Publish during an edit now waits for it (#110).

- Show one climb for a walker's route, in the sender's dialog and when it is published. Drawn routes and files were
  measured as recordings without duration and could show far too little. A new version that goes the same way keeps the
  distance and climb of the one before. `routes:recalculate-heights` corrects the stored versions, and only with
  `--write` (#110).

- Draw the map's own place icons in the emails about routes and in the picture of a shared route. Icons that would cover
  each other move apart, with a thin line to their place (#110).

- Add a public, read-only REST API v1 on `api.turlink.no` (`/v1/routes`, `/v1/routes/{id}`,
  `/v1/routes/{id}/geometry`, `/v1/routes/{id}/gpx`, `/v1/openapi.json`) with OpenAPI 3.2.1 documentation,
  RFC 9457 `application/problem+json` errors, RFC 7946 `application/geo+json`, GPX 1.1 attribution metadata,
  RFC 8288 `Link` cursor pagination, `ETag`/`304`, scoped `GET`-only CORS on `/v1/*`, an introduction page with
  a live route mini-map, and a self-hosted Scalar API reference (#101).

- Add a visible Trim tool to the map editor. It needs no selected point and opens the slider of saved trips, with the cut
  shown on the map. Use cuts both ends as one step of undo, and Cancel and Escape change nothing (#105).

- Add tilt buttons to the 3D maps, snap points drawn with Enter and let the goal slider reach both ends and points
  between them on short routes. Keep generated passwords out of focus labels. Publish only photo descriptions sent
  for review and require individual review of routes that include them (#99).

- Make the website usable with a keyboard, a screen reader, 400 % zoom and one finger, after a review against the 48
  Norwegian requirements and the six new ones in WCAG 2.2. Add a first link past the header on every page, buttons that
  move, turn and zoom the map, messages that are read out, and clearer keyboard focus. The word that changes on the
  front page now rests after two changes. Say what works and what does not on `/tilgjengelighet`. Keep it so with a checklist in
  `docs/accessibility.md` and browser tests (#98).

- Let walkers describe their photos. `POST route-photos/for/{kind}/{id}` and `PUT route-photos/{id}` take a
  `description` of at most 300 characters. A new text on a public route is reviewed before it is shown (#98).

- Give error pages a title and the page's own language. When the administrators' two hours are over, ask for the proof in
  a dialog over the page, so that nothing typed is lost (#98).

- Ask before a shared link is withdrawn. Show the descriptions that go with a route's photos before it is published, and
  take the ones to publish in `photo_descriptions` (#98).

- Let “Record walk” and “My position” ask the browser again after its question was dismissed (#98).

- Move a point 10 m as well as 1 m at a press, and draw a route with Enter at the middle of the map (#98).

- Move the map of a shared live walk with buttons, switched on under Layers. Close the photos on the map with Escape and keep
  the route open. Read photos without a description with their number and how far along the route they are (#98).

- Draw the heaviest rain darker on the radar, so that the levels differ without colour (#98).

- Slide a route's card out as the card it was when it closes, with everything it says, instead of an empty panel in
  the full height of the window. The list and the sheets of a phone keep their size on the way out too. Show no focus
  ring round a title or a message that only takes the focus to be read out, and make the link past the list 44 px
  high (#89).

- Show walking routes as the map opens. Open a route or personal walk with one press. Press empty
  ground to close it. Closing search results keeps the selected route, its details and the map view.
  While following, About the trip opens just the details. The comparison arrows bring a path back into
  view. Preview and choose sections on the strip. The information circle opens details, including the
  recorded date and times for personal walks. Choosing your walk from a heatmap list opens the
  review directly. Hover over or hold a list row to highlight its line. Show all favourites by name
  in one list. Draw My tracks in solid green. Use a deeper purple for routes beneath the thin blue to
  red heatmap lines and leave the ground colours unchanged. Rebuild route tiles after deploying (#89).

- Link to the Android app’s repository, which is public now, from the README and the contribution workflow.

- Put passkeys first on `/admin/bekreft` and let any passkey on an administrator account open the panel directly
  without a separate approval step. Hide the email field off screen for password managers (verified with Keeper),
  and offer to add a passkey after password confirmation when the account has none (#76).

- Keep unfinished dialog entries in memory for each item until submission or Cancel. Require a press and release
  on the backdrop to dismiss a dialog from outside (#91).

- Give published community routes server-rendered pages, share pictures and a public directory. Require an
  email notice before listing existing publications (#74).

- Describe hiking in Norway and editing GPX files in all four languages. Link the map, editor and FAQ from the
  server HTML and in-app help, and identify the site, organization and web app with JSON-LD (#73).

- Test the map's browser address and the “Open in the app” link without a browser, so coverage counts them (#75).

- Mark an issue `in-progress` when somebody starts on it and `pr-ready` when its pull request is ready, so that two
  agents never work on the same one. The merge closes it.

- Document how to place markers and photos on a saved Android walk. Give the app and its tests shared names for the
  type picker, photo map and map controls (#84).

- Keep Android visitors in the browser when they open the map from the website. The map menu offers an explicit
  “Open in the app” action. External links keep their usual addresses (#75).

- Document the Android route preview, gallery and report controls so the apps can share the same map behaviour
  and test identifiers (#77).

- Restore the last map view and selected public route when returning through a plain map link in the same tab.
  Clear the view on sign-out or removal of device data (#72).

- Centre the map controls opposite the editing tools on GPX files and saved walks. Keep them in one column until
  they need to wrap to clear the other controls (#71).

- Show the account email for password managers at the admin confirmation and submit silently filled passwords.
  After confirming with the password, administrators can approve one existing passkey by using it (#76).

- Preselect up to 50 places so people publishing a route they drew do not accidentally leave its places out.
  Keep places from recordings and GPX files private until selected. Give the Sharing label room on narrow phones (#51).

- Run the full test suites once for what a pull request changes. A later update from `main` that leaves those changes as
  they were gets a short run. The label `full-ci` asks for everything, and `main` always gets it.
  A merge no longer stops the run on `main` of the one before it.
  The Docker image includes `jq` so the “All checks” test also runs locally.

- Round sharp bends and soften short zigzags on the heatmap without changing the saved walks or their heat counts (#48).

- Distinguish playback speed from walking speed and shorten the zoom reset label on the map in Nynorsk and Spanish.
  Use the verb “Pausar” for the Spanish pause button.

- Give account and review emails a shared illustrated layout with an embedded header, a copyable code, labelled
  route changes and a plain text alternative. Send alerts in the language each administrator last signed in with.

- Open route reports in a dialog with an optional map pin, up to three photos and a choice of audience.
  Keep private reports and their photos out of public reads. Send a receipt and let reviewers reply with every decision.

- Draw the heatmap on the saved walks at every zoom. Press a line to open a walk or choose between overlapping walks.
  The new `lines=1` option on `trips/heat` keeps the cell response available for older apps (#48).

- Test fixed photo locations, missed map clicks and keyboard navigation in photo groups. Check that failed moderation
  keeps the reviewer's reason and a refreshed queue keeps the decision attached to the right photo.

- #59 · Allow an app to attach private photos to places on a finished walk. To include one in a route for review,
  choose both the photo and its place. This also works for places off the path, such as a nearby shelter.

- Run the pull request checks through symbolic links too, including temporary directories on macOS.

- Stop coding agents that start a whole test suite locally, including browser retries that can select every test.
  Keep Rust package checks and the WebKit layout check focused. People and CI can still run the full suites.

- Show a new route that waits for a reviewer in the route finder, for the person who sent it and for administrators: gold
  on the map, first in the list and marked as in review. It opens like any other route, but cannot be followed or shared.
  An administrator can publish it from there, or open it in the review queue. Approved while it is open, it turns into the
  public one. The public search, map tiles and previews know nothing of it
  (`routes-in-review` and `/admin/reviews/routes`).

- Show a suggested place on the map of its route, for the person who sent it and for administrators, with a gold ring and
  a clock until it is reviewed. It opens like any other place. Approved, it turns green and then looks like the rest.
  Pins and photos that arrive while a map is open now ease in, and `docs/design.md` says so for the whole site.

- Lay the tooltip of a place and the strip of photos over the weather and everything else that stands on the map.

- Let the size tests of the built scripts and styles fail at 10 % above the measured size, not at 0.5 %. A few bytes from
  the names of the built files could fail a change that did not touch the page.

- Show a reviewer's decision at once to everybody signed in who has the route open: photos, messages, a new version or a
  removal, and the sender's list of suggestions. An approved photo's marker turns from gold to green and then white,
  without a flicker. Each open route has a channel that says only `changed`. A site without the socket, as in
  production, asks once a minute while a photo in review is on show.

- Show a suggested change to a route that was copied from the public ones. Such a copy has no automatic checks, and the
  review dialog was blank on a local site, with only the buttons left.

- Give the second test user, `vennvennesen`, a password of its own, and make up a password on each local site for every
  account that has none in `.env` (`.env.accounts`, which Git ignores). The password lines are gone from `.env.example`.
  `make accounts` lists the accounts in a table with colours.

- Add `make info`, which shows where a local site is, its login, admin and mail pages, database and logs, and the other
  sites on the machine. `make up` and `make rebuild` now stop in a worktree, where they started a second Docker stack on
  the same ports, and point to `make site`.

- Show a waiting page during local Docker builds and return to the requested address after restart. Keep the GitHub
  notices compatible with the previous server while a deploy updates templates.

- Add `make update-web` to pull and rebuild just the Docker web server, with `NO_PULL=1` for local edits.

- Link to TurLink’s source code from the homepage footer and the sources guide, and explain how to contribute on the About page.

- Give contributors and coding agents one review process. Check the PR description, changelog and approval
  separately so text edits do not restart the test suite (#52).

- Set the advisory Codecov target for changed lines to 80 per cent. CI still requires 90 per cent each for Rust and web code.

- Add `make dev`, which runs a worktree's site with Vite beside it, so that Vue, TypeScript and CSS update without a
  build, and `make site-reset`, which empties that site's own database and fills it again. `make site` now builds what
  changed instead of keeping an old build.
- Give a worktree's site walks for its accounts, a friend who shares one, and a friend request, a suggested route, a
  suggested change, a report and photos to review, all without mail (`bin/example-data.mjs`). Friend mail now reaches the
  local catcher from these sites too.
- Make a test user and an administrator on every local site from `TEST_USER_…` and `TEST_ADMIN_…` in `.env`
  (`dev:accounts`). `make worktree`, `make site`, the Docker stack, `make deploy` of it and `make fresh` run it. It
  refuses anything but a local site with a local database, and leaves an account that is there alone.
- Sign in as that administrator with the button on a local site's login page, and list a local site's accounts with
  `make accounts`.
- Give a worktree's site weather and rain radar without `with=` when the main checkout has them on.
- Keep a public live link for 30 minutes when the phone that asked for it loses contact. Its page says when contact was
  lost and goes on by itself. Other links and friends still lose the walk within a minute (#41).
- Give every page one Norwegian address, the same in all four languages, such as `/kart`, `/logg-inn` and
  `/turer/{uuid}`. Old addresses answer `301` with the query kept (`src/support/moved.rs`). The GPX tool is at
  `/rediger-kart`, and `/gpx` still serves it so that installed copies keep working. Form endpoints and the API did not
  move, except the POST of the locked `/tech-stack` page, now `/teknologi`. A test keeps the old addresses out of our
  own links.

- Recheck catalogue photos and sender links against the active publication, keep pin corrections on the reviewed revision, and batch photo audit entries.

- Keep photo decisions visible on phones and show the original marker when opening a photo from the route carousel.

- Show the place icon beside the photo preview caption and link reviewers to the sender’s public page when available.

- Let administrators approve pending route and marker photos from the full photo viewer on the map.

- Keep marker photos attached to their place during review and after publication.

- Align marker labels with photo thumbnails and route titles in the admin queue and show the place icon and name during review.

- Put the photo upload notice beside the route preview, with the location label below the map.

- Highlight places from the sidebar. Reuse the route carousel, viewer and moderation queue for place photos.

- Pair each approved thumbnail with its own route drawing and distance from the start in the uploader’s email.

- Add an administrator shortcut beside Friends on the map with a live pending review count.

- Refresh open admin review queues across sessions after submissions, decisions and withdrawals.

- Confirm photo approvals by email and open the admin account when a sender has no public profile.

- Let reviewers correct a photo pin on approval. Require feedback on photo declines and email it privately per uploader and route.

- Fix blank photo review maps, simplify thumbnail rows and link senders to their public contributor pages.

- Show pending routes, reports and photos in one searchable, sortable admin table. Preview each photo on its route, publish selected photos and routes together, or decline selected photos.

- Review direct photo uploads before publication and show pending images to their uploader. Start route amendments on Details with optional trimming.

- List added places once in route update emails and highlight changes to places, public photos and the route line on the map.

- Expand a photo’s route outline to place it by tapping the map or moving the slider. Toggle terrain and contours.

- Allow a private per-clone admin fixture for loopback worktree sites.
- Show published photo pins in Suggest changes. Photo edits use the approved route and take effect immediately.
- Allow reviewed edits to public routes retained after account deletion.
- Require a position for every published photo and keep the upload controls in one row.
- Preview each photo with its route position and distance. Use the slider for missing or off-route positions. Show upload progress and bring new pins forward on the map.
- Credit public photos to their uploader, show capture times and list recent photos on contributor pages.
  Anonymous submissions keep their anonymity. Place the photo action above the copy action in the signed-in route menu.
- Highlight carousel photos on the map and retain other photos after zooming to one. Retry failed thumbnails.
- Replace the photo button on populated route previews with a swipeable thumbnail row. Show arrows only when needed.
- Match the expanded route photo strip and its arrows to the active light or dark theme.

- Open a pasted map link every time. A map that had just come to rest could write its own view over the link before it
  was read, and the link was lost.
- Show the route a link opens when the first position comes before the route does. The map went to the position and
  stayed there.
- Ask in the bug and feature forms on GitHub whether it is about the website, the API, Android or iPhone and iPad.
- Keep private paths out of debug assertions and sensitive values out of test failures. Generate credentials for
  account tests and check the WebAssembly answer buffers without dereferencing returned pointers.
- Start test processes without a shell and check map addresses, GPX namespaces, inline scripts and theme selectors
  more precisely in the test suite.
- Start the TurLink MCP server even when the signup solver is not installed. Only registering a new test account
  needs it, and then says to run `npm ci`.
- Run the checks on every pull request and every push to `main`, without a label. A new push stops the run before it,
  and one check, “All checks”, tells whether everything passed.
- Measure how much of the code the tests run, and ask for at least 90 per cent of the lines in Rust and in the browser.
- Keep a friend's open profile when the server is slow to confirm a new position. It is out of sight while it waits, comes
  back with the focus it had, and Escape closes it meanwhile too. It used to close for good.
- Fit “Create route” in the map's bar at 320 px on Linux, where letters are set on whole pixels.
- Add photos from the editor, route preview and walk. The gallery places a selected picture by GPS, capture time
  or hand. Hover or tap a group on the selected route to browse up to three thumbnails at a time.
  Both AVIF sizes keep the camera's GPS coordinates, with a warning before publication.
- Store new route photos on a private local, Cloudflare R2 or Amazon S3 disk. Changing `FILESYSTEM_DISK`
  preserves earlier links and access rules.
- Keep the build machine’s directory out of the public asset manifest.
- Keep the trim controls for a saved walk in reach on small phones with long labels.
- Fit signed-in map settings on a laptop by placing the satellite privacy notice beside the layer selector.
- Fit all six homepage links on two rows at 360 px, including in Spanish.
- Refresh the friend request count on an open profile once a minute when the server has no socket.
- Restore radar playback and 3D controls by keeping image sources out of tile retries.
- Keep retrying missing map tiles if another layer finishes loading or leaves the view during a retry.
- Keep earlier scripts and styles for open tabs when rebuilding with `make prod-assets`, including on failure.
- Advance the map tests’ elapsed clock with the simulated walk so a failed discard can retry. Give the wheel
  test enough page to scroll in the new trip layout.
- Check the language menu on the GPX toolbar and compare every language link on denied admin and trip pages.
- Check GPX requests against the built language flags and layer selector. Read the replay layers in one frame.
- Exercise the desktop Save button when recovering a route deleted on another device.
- Check both combined and walkers-only searches after a route is withdrawn while the catalogue is unavailable.
- Align the Node versions in the installation guide and package manifests with the test dependencies.
- Update contributor instructions, route and live sharing contracts, and the issue forms for public reports.
- Wait for Mark’s panel to receive an action before simulating a closed tab in its tests. Use separate browser sessions
  for the local sign-in shortcuts and for the administrator and walker in the small-phone user table test.
- Fix broken Rust documentation links and check them in `make verify` and CI.
- Explain how to point the database tools at a second clone.
- Give pending actions a chance to run between overdue steps of Mark’s simulated walk.
- Say when the national route catalogue is unavailable and a combined search finds no routes from walkers. Keep
  showing walkers’ routes when there are matches. Searches limited to walkers can still give an empty list.
- Keep observations on a marked route after a change of marking, surface or season. Compare the segment lines of
  the reported edition with the current ones. Two migrations record those lines and recover older reports where
  the edition is still available. Leave a report on its original edition if its line can no longer be checked.

- Let a walker retry deleting a plan or suggestion after losing the connection. The server confirms the deletion
  again when the route is gone from that account, and still refuses to delete a newer revision.
- Let a walker publish after a save whose answer was lost. Confirm that the saved plan matches before using its
  revision, and keep the public copy’s shorter line and selected places.
- Keep a GPX draft with commands only a newer editor understands, including inside a gesture.

- Flush the GPX draft when navigating within the site. Leaving the editor during the 250 ms wait lost the last edit.

- Continue editing the new copy after a save conflict in My routes. Later saves now use the copy’s revision.

- Hide unsaved edits to a private route when the session expires. The same account can sign back in from another tab
  and continue editing without a reload or a browser-local copy.

- Refresh requests on Friends and links in the open trip share sheet once a minute when the site has no socket.

- Wait for the upload of a trip’s end before renaming it, so the name typed at Finish cannot overwrite the new one.
- Look for the account’s interrupted walk when sign-in finishes after the map has opened. A press of Record waits for
  that check so it cannot start a second walk.
- Measure the wait between uploads and after a lost or refused request by elapsed time. Setting the clock back an
  hour used to add an hour to that wait.
- Give older walks a turn between live updates on slow connections. Sending one position could take long enough
  for the next renewal to keep every older upload waiting.
- Check the website’s test server and readers against the API’s own answers for empty shared trips, signup,
  late uploads and walkers’ routes. The same six examples are available to both apps.
- Say in the finder when the trips that friends shared could not be read, with a button to try again. A slow connection has
  15 seconds for the list, and not 2, when nothing shared is on the screen yet.
- Give the page of a trip and of a share link a button to try again, and try again when the network is back. Stop waiting for
  a shared trip that the server has not begun to answer after 30 seconds. Keep the trip on the screen when only the file with
  its description and stops is lost, and list the stops without it.
- Keep a person's own trip in the apps' 3D view after the ten minutes of its code. The code itself still ends then.
- Keep the scripts and styles of earlier builds on the live site for a week, so that a map left open through a release can
  still record. When they are gone, the map says that there is a new version and offers to load it.
- Take a route once when the answer to it is lost and the walker presses Send or Save again. A second `POST` made a
  second suggestion or plan, and a second `PUT` was refused as changed by another device. The same content from the same
  account now gets the first answer again, before the daily limit is counted. On `/gpx`, work done after a lost save
  goes on from the version that did arrive.

- Save the open route as a new one when it was deleted on another device or in another tab. Save and Save as both said
  that the route was gone, though all of it came with the request. A credited copy points to the GPX file instead, since
  only the deleted plan knew whom to credit.

- Name the places of a GPX file whose text is too long to save or publish. The advice was to trim the line, because the
  server gave every refusal of a route the same key. It now names the title, the description, the places or the line.
- Name the route after the `#`, beside a place, in the emails about a published route and about a report. An installed
  Android app opens the address and reads only that part, so it showed the map without the route. `/map?r=` in emails
  that were sent before, and in exported GPX files, works on the website as it did.
- Keep reports on a walker's route, and on a reviewed outing, when a new version has the same line. They were bound to the
  version, so a corrected title took published warnings away and left waiting reports that could never be approved. The
  reviewer is now told which line a report is about, and how many published reports a new line takes off the route.
- End a request of the administrators' pages that has no answer after 15 seconds, or a minute for a submission that is
  opened to be read. On a network that hangs, a decision locked its dialog until the page was loaded again, and the
  reason that was written was lost.
- Answer a friend request that is accepted twice with the same friendship. After a lost answer the second press got a
  404, and the apps took the new friend off the list.
- Recover missing icons on all maps and keep the selected place when a review map comes back. A stalled script or
  archive request now times out so a new attempt can begin.
- Ask the server again for a map archive's header or directory that could not be read. One lost answer was kept for the
  life of the page, so the map stayed blank until it was reloaded.
- Load the contour lines' worker again after a lost try, on every map. "Contour lines" on a live link stays on and the
  lines come when the signal is back.
- Load the map of a live link again when its first load was lost, also while the walk's numbers go on arriving.
- Start `/map` again when its code or style was lost: when the network is back, after a while, and with "Try again". A walk
  being recorded no longer needs a reload of the page to get its map.
- Load the map of an opened trip or file again in the same way, with the edits made meanwhile. A reload of `/gpx` could
  cost edits that were not kept yet.
- Ask again for the map tiles that a weak signal lost, on every map and without a press. They were left as holes until
  they had been moved out of view. `/map` and the map of a trip say so while parts are missing, and "Try again" on `/map`
  keeps what is already there. A server that has too much to do is asked for one lost tile a round.
- Give up a map style that has not come after 30 seconds, so that the next try can begin.
- Keep the focus on the map when "Try again" goes away because the map or its tiles came by themselves.
- Ask again for the marked routes' tiles in the same way. They waited for the browser to say that the network was back,
  which a phone in the mountains often never does.
- Finish a change to Satellite on `/map` when its style was lost on the way. The map stays as it was, says so, and
  changes when the signal is back or with "Try again". Satellite was marked as chosen and nothing more happened.
- Keep the archives of an old map edition for months, and never point their names at the new files. Pages and apps that
  stay open go on asking for the edition they began with.
- Go on drawing a route when the terrain does not answer. A point waited for its height without a limit, and every later
  point, undo and the saving waited behind it. After five seconds it is drawn without a height, and the page says so.
  A point that is moved meanwhile keeps the height it had instead of losing it.
- Keep unsaved changes to a route from the account when the map opens in another tab. The map writes down who is signed in,
  and the page took the same person for somebody else and reloaded. The list of recorded walks closed the same way.
- Keep a GPX draft that a newer version of the tool has made. A page from before a release says so instead of deleting it.
- Look again for a kept GPX draft when the first look at the browser's storage failed. Until the storage has said what is
  kept, no other trip is written over it, and removing map tiles leaves it alone. A draft found after a change was made is
  named first, and only the next change replaces it.
- Keep the draft in the GPX tool when its reader could not be fetched, or when the page is left while the draft opens.
  Only a draft that was read and found damaged is deleted, and not one that another tab has kept in its place meanwhile. The
  next try starts a new worker instead of failing for good.
- Keep a live share when a renewal gets no answer or a server error. It is tried again until the lease the server gave has run
  out by the device's own steady clock, and a batch without an answer goes again in time for it. When a share ends without the
  walker's Stop, the map says so.
- End the upload's turn for a walk that is being recorded with the points that were queued when it began, and let Share, Finish
  and other waiting work in between two batches. On a slow connection new points came faster than they were sent, so the turn
  never ended and Share gave no answer.
- Renew or stop a live share before the rest of a long upload of older walks. They held the upload lock, on a slow connection
  for longer than the lease.
- Send the points of a long walk in smaller batches after one that ran out of time, and in larger ones again after each that
  arrives. The same 500 points were sent again and again on a slow connection, and nothing behind them got through.
- Ask for the friends on the map every 10 seconds where the server has no websocket, as on a public site, and for the
  counts of requests and shared trips once a minute. A friend left the map after 30 seconds and never came back.
- Try a failed read of the friends again after 1 and 2 seconds there too, with the friends still on the map within the time
  their last answer allows, and say "Disconnected" only when the tries have failed.
- Selecting a route on the map hides the other routes, saved tracks, footprints and heatmap until you return to the list.
- Hover over a route marker or focus it with the keyboard to see its name, type and note.
- Route corrections keep unchanged places automatically. Editors and reviewers can zoom to each change, and
  reviewers can approve and publish in one step.
- Select a route author's name to see their four latest publications. **See all** opens their searchable, sortable
  public routes, totals and approved edits. Signed-in visitors can send a friend request when the author allows it.
- Open route details in a side panel while following a walk.
- Where Satellite is enabled, select it in Layers on the map or in the GPX editor to switch immediately. The Esri
  privacy notice appears next to the choice.
- Reviewers can zoom to a moved place and see the old and proposed locations together.
- The GPX editor can centre the map on a waypoint.
- Trace a published route’s elevation profile on the map. Open a place from its marker or the route panel to zoom in
  or view it in Google Maps.
- Signed-in walkers can propose edits to a published route. The editor lists the changes automatically and accepts an
  optional note. Place-only edits need a single confirmation. Reviewers can compare versions, and approval notifies both the original uploader and the editor.
- New route submissions show the author's username by default. Authors can opt out, and revisions keep the previous choice.
- The map and GPX editor now use “Create route” and “Create a new route”.
- Language menus now show the current flag and open to a list of flags and full language names.
- Added a searchable guide to map layers, licences, weather and technology with permanent links and a matching repository guide.
  Turn on Northern Norway to see a storm sweep the flag off the summit.

- Record a walk on a phone whose clock is behind the time of its GPS fixes. Every fix was refused as one from the future
  while the dot on the map moved, and the walk could not be saved. A fix may now be ten minutes ahead of the clock and
  keeps its own time. A note tells when the clock is too wrong to record by.
- Offer an account every walk a guest recorded on the device. An account was asked once, so a walk recorded signed out
  after that answer, or one that went on through a sign-in, was in no list and was never sent. The browser now remembers
  which trips were declined, asks when a guest's walk ends under an account, and finds a guest's running walk again after
  a reload. Whoever has answered before is asked once more about the trips still on the device.
- Show a walk's new name on the browser that recorded it, after a rename on the site or another device. The name held in
  that browser always won. A name typed here still wins until the end of the walk is sent. The browser reads the whole
  list of trips once more, for renames it has passed over. A sent trip is not renamed while the account is unconfirmed,
  because nothing would send the name.
- Remove a hidden zone from every uploaded trip, however many there are. The run ended at the server's first "too many
  requests" and began again at the newest trip, so the oldest were never reached in a large account. It now waits as long
  as the server says, reads one trip a second after that, and shows how far it is. It stops when the zone is removed or
  resized, or when the server goes on refusing, and says how far it came. It also ends when the page is left.
- Let a recorder share a live walk with friends online at confirmation or require a password to open its link.
  The viewer checks access again on every update so Stop also closes an unlocked link.

- Show the number of pending friend requests on the profile and update it as requests arrive or are answered.
  Friends shows requests once, keeps activity on the map and opens the username form when you choose Add friend.

- Group profile settings by task, simplify profile editing and explain when a Gravatar photo can be imported.
  Set GPX downloads for recipients when sharing a trip.
- Put language and theme controls in the header across the site. Use the landing page’s ridge photo on account pages
  and keep username suggestions in the signup form without a separate announcement.

- Ask for sudo at the start of a production deploy and keep it valid through the build so the restart never waits for a password.

- Link login and signup below each heading. Slide the forms under a stationary header when motion is enabled and keep the automatic check in the background.

- Suggest a username from the full name during signup. Check availability and add four random digits if needed.

- Require a short, single-use ALTCHA check before validating a new account on the website or in the apps.

- Explain who can see a name, location or map preview on a shared walk. The updated privacy notice needs a new operator approval before public sign-up can open.

- Prepare issue forms for bugs, ideas and setup questions. Review container updates and pinned dependencies separately.

- Start public live links with every option off. Explain who sees the walker's name before creating a finished-trip link.
- Check map sources before loading them and leave cookies off style and archive requests.
- Pause uploads and forecasts when a stored hidden zone is damaged, and keep uncertain points out of cleanup.
- Disable debug output and require secure session cookies on deployed sites. Keep reset links out of staging logs.
- Check both nextest downloads before extraction and pin the CI database image by digest.
- Show the whole map menu on a phone held sideways, including the language and theme controls.
- Check all five footer links and the three inline scripts on the front page. Measure the forecast after the phone layout settles.
- Check that a newly hidden point is removed after a lost upload reply, and wait for the radar image to load in map tests.
- Find Homebrew’s PostgreSQL tools during full verification and flag missing database settings before the build.
- Measure the route preview size against the points selected by the bounded simplifier.
- Give each Docker project its own containers and build images, show when the site is ready and use its database and Redis ports for new worktrees.
- Protect hidden stretches when an upload reply is lost, and keep the end time of an entirely hidden walk on the device.
- Retire automatic place names when points are removed. Look up a copied route's author only while the account exists.
- Check recording in every tab before fetching route tiles. Link exported GPX credits to the current site.
- Bound the work to simplify long, irregular tracks and share the failed-code limit across public reads.
- Return a retry time for daily submissions and count IPv6 requests by network.
- Make account copies, satellite imagery and maintainer tools opt-in. Keep host versions and site verification out of the distribution.
- Pin CI actions and the weather client by commit, and limit elevation to deployment steps that need it.

- A page with what is new, in four languages and without signing in. The apps read the same list.
- A walker's route opens from the favourites again, also in the apps that are installed. It was loaded over and over until
  the server refused.
- The panel for the simulated friend Mark keeps its answer to a press for at least five seconds, so that it can be read.

## v2026.12.29

- Layers opens and closes with one press, so that a look at the choices leaves the map as it was.
- Walking statistics with an estimate of active calories, so that people can follow their walks over time.

## v2026.12.28.3

- The heatmap shows trails again, and the radar lines up with the weather, so that the map stays easy to read.

## v2026.12.28.2

- A walk can be shared live with a link, and its owner chooses which details go along.
- A better page for those who follow a live walk on a phone, and better messages about friends.
