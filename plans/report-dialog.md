# Report a route

[Issue #43](https://github.com/ekstremedia/turlink/issues/43) · 2026-12-31 · feat/report-dialog · base d50cfa3 · initial status not started

Walkers can report a problem in a dialog and choose who may see it. Public messages stay anonymous.
Native app screens and the separate mail redesign in #40 are outside this change.

1. Extend route_reports::store and reviews::moderate. Today only privacy complaints stay private.
   Attach up to three private files to a report in one transaction. Reuse the route photo limits and
   expiry worker. Check ownership, duplicate submissions, stale lines and both image sizes over HTTP.
   Send a receipt through community_mail and verify all decisions and alerts with captured mail.
2. Move the inline RouteMessages form into AppDialog. Reuse PhotoMap and strip all camera metadata.
   Check hidden zones again before sending. Keep a closed draft in memory for this preview.
   Make report pins keyboard buttons and show attachments and audience in Reviews. Exercise the
   sender and reviewer flows with synthetic data, including narrow screens and both themes.
3. Update all four languages, release notes, API, privacy and administration guides. Check the
   affected tests, query plans, bundle sizes and static checks. Review the diff and follow PR checks.

The main risk is a saved photo address outliving permission to read the report. Test that first.
A maintainer can review the translations and real-device experience before release.
