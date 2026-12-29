# Changelog

What changed on the website and in the API, and why. Newest first. The short list for the people who use TurLink is
written as [Release notes](docs/changelog.md) says.

## Unreleased

- Take a route once when the answer to it is lost and the walker presses Send or Save again. A second `POST` made a
  second suggestion or plan, and a second `PUT` was refused as changed by another device. The same content from the same
  account now gets the first answer again, before the daily limit is counted. On `/gpx`, work done after a lost save
  goes on from the version that did arrive.

- Save the open route as a new one when it was deleted on another device or in another tab. Save and Save as both said
  that the route was gone, though all of it came with the request. A credited copy points to the GPX file instead, since
  only the deleted plan knew whom to credit.

- Name the places of a GPX file whose text is too long to save or publish. The advice was to trim the line, because the
  server gave every refusal of a route the same key. It now names the title, the description, the places or the line.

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
