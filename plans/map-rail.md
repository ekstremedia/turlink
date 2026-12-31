# Match the map controls to the editing tools

[Issue #71](https://github.com/ekstremedia/turlink/issues/71) · 2026-12-31 · feat/map-rail · base 54b4bf6 · not started

On GPX and saved trip maps, keep one centred column on the right whenever the buttons fit.
At present kart3d wraps its top row at fixed heights and `gpx-satellite.css` adds another
breakpoint. Neither accounts for hidden zoom buttons or the extra imagery credit.

1. Reproduce the split in `tests/browser/map.spec.ts`. Compare the bar before and after switching
   to Edit, including its width, centre, inset and 44 px targets.
2. Use the same surface and usable height as the point tools in `edit-dock.css` and
   `trip-map.css`. Try CSS Grid with the visible controls first so a resize or an extra button
   needs no script. Check short maps against playback, credits and drawing tools.
3. Fit the layers panel and imagery notice inside the map in `gpx-satellite.css`. Check keyboard
   use, notes and the optional credit. Leave other kart3d panels, the live map and native apps alone.

Inspect both themes on desktop, a short laptop and a touch phone, including full screen.
Run the focused browser, translation, bundle and static checks. Only the maintainer needs to
judge the final appearance on physical devices.
