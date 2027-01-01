# Keeping route lines light on the map

**Use simplified lines for browsing on web and mobile. Load more detail only for the route or walk
the person selects.** This applies to Turrutebasen, routes people publish on TurLink, My tracks and the
heatmap. It also applies when a list, search or Favourites highlights several routes at once.

## Rules for every client

1. Draw the base map first. Keep the amount of work for each overlay bounded. Use the tiles, previews
   or regional answers below. Never download a detailed track for every row or every line in view.
2. Use the display lines already available for hit testing, hover, focus and touch previews. Change
   which line stands out locally. Avoid rebuilding unchanged map sources or fetching detail on hover.
3. Keep the overview visible while the selected line loads. Match the answer to the current id,
   revision and section. Ignore late replies for previous selections. Leave other lines simplified.
4. Preserve gaps, endpoints, disconnected sections and privacy cuts. Draw a friend's shared cut only.
   Keep originals for editing and export. Use the dedicated follow data for guidance. Never compute
   official distances, ascent or navigation from a tile, a heatmap curve or a thumbnail.
5. Reuse answers within their lifetime and permitted area. Stop work for hidden layers and discard
   withdrawn, expired or inaccessible data. Keep the [map privacy rules](map-screen.md) when choosing
   a region and when switching accounts.

## How the layers work today

| Layer | While browsing | On selection |
| --- | --- | --- |
| [Turrutebasen](app-api.md#the-routes-on-the-map) | Versioned vector tiles at zooms 6–12, simplified for each zoom. Load tiles for the view. | Show the preview first, then draw the selected route's more detailed line. Respect `exact: false` and use `section_lines` to find a section. |
| [Routes published on TurLink](app-api.md#routes-contributed-by-walkers) | Each approved `walker_path` has at most 64 points. Web gets a common overview from `/api/routes/walkers`. Android gets previews with search results. | Read the approved revision's line, currently up to 9,999 points. A pending edit leaves the approved version in place. |
| [My tracks](app-api.md#ghost-lines) | Server results use lines simplified with a 10 m tolerance in a padded region. Web also caches up to 30 recent device walks with at most 200 points per continuous stretch. | Web reviews the visible recording on the device when available. Otherwise it requests up to 2,000 points for that walk from the server. |
| [Heatmap](app-api.md#the-heatmap) | Start with the same simplified trip lines or shared cuts. Group identical paths, count visits, then round bends for display. Draw each distinct path once and reuse the region across zoom levels. | Use the displayed curves to pick a walk. Open that walk in review using its recorded points. |

The published-route overview on the web grows with the entire collection. The browser reads at most
8 MiB decoded and keeps it for at most a minute. This is a safety limit. Track the size as publication
grows and move to bounded requests such as versioned tiles before that limit becomes a problem.
Any replacement must still remove withdrawn routes promptly and protect the viewer's position.

## Checking a change

Use synthetic data with long, winding routes, many overlapping walks and gaps. Compare request counts,
compressed bytes, points drawn and time to first usable map before and after the change. Pan, zoom and
switch selections quickly on desktop and phone. Check that highlights cause no extra detail requests,
that the chosen section comes into view and that a late response cannot replace it.

See [performance measurements](performance.md#heatmap-with-2500-walks), [which tests to run](testing.md#which-to-run)
and rules R30, R39 and R41 in [the map screen](map-screen.md). Update this table and the relevant tests
when a limit or data source changes.
