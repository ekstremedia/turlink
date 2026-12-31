# Report a route

[Issue #43](https://github.com/ekstremedia/turlink/issues/43) · 2026-12-31 · feat/report-dialog · initial base d50cfa3 · implemented

Walkers can report a problem in a dialog and choose who may see it. Public messages stay anonymous.
Native app screens and the separate mail redesign in #40 are outside this change.

1. The report handler attaches up to three private files in one transaction. The files use the route
   photo limits and cleanup worker. Moderation and every public image read check the audience. The sender
   receives a receipt and the reviewer's decision.
2. The route panel and menu open the same draft. The browser checks the camera position and the optional
   pin against hidden zones and sends only fresh pixels and the pin. Closing the dialog keeps the draft
   in memory for the current preview. Published pins open the observation and photos by mouse or keyboard.
3. The API, privacy and administration guides describe the new choices. The interface and release notes
   cover Bokmål, Nynorsk, English and Spanish.

The main risk is a saved photo address outliving permission to read the report. The integration test
in `tests/admin_reviews.rs` checks both image sizes after a decision, expiry, a ban and removal.
A maintainer can review the translations and real-device experience before release.
