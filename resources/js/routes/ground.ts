// The ground the finder asks about (R39): what the map shows, as long as there is enough of the map to look at.
//
// Under the map, on a phone and in a page at 400 %, the list can take all but an edge of it, as it does when the search field
// has the focus. The rows would go with the ground, in the hands of somebody who came to read them. So while only an edge is
// left the ground stays what it was, and moves only where the map itself is moved, as by "Search in a wider area".
import type { Box } from '../trips/geometry';
import type { MapView } from '../map/view';

/** With less of the map than this, in px, nobody looks for a route on it. */
export const EDGE_PX = 120;

/** `listed`: the list is before the person, and what the map shows is its ground. `before`: what the panel has covered. */
export function searchGround(view: MapView, listed: () => boolean, before: () => Box | null) {
    /** The last ground there was enough of the map for, and the camera over the edge that was left after it. */
    let seen: Box | null = null;
    let from: ReturnType<MapView['camera']> = null;

    /** The layout says it at once, and the map itself only once the panel stands. */
    const covered = () => {
        const terrain = view.live()?.map?.getContainer?.().closest('.map-terrain');
        return !!terrain?.clientHeight && terrain.clientHeight < EDGE_PX;
    };

    return {
        covered,
        /** The map has come to rest, or the panel has. */
        settled() {
            if (view.staging || !view.box) return;
            if (covered()) {
                seen ??= before();
                from ??= view.camera();
            } else if (listed()) [seen, from] = [view.box, null];
        },
        /** What a search is to ask about now; `null` while there is no map. */
        now(): Box | null {
            if (!view.box || !covered()) return view.box;
            const { west, south, east, north } = (seen ??= before() ?? view.box);
            const to = from && view.camera();
            if (!from || !to) return seen;
            // Each side by itself, so that a map that stands still gives exactly the ground it had.
            const more = (2 ** (from.zoom - to.zoom) - 1) / 2;
            const [wider, higher] = [(east - west) * more, (north - south) * more];
            const [lon, lat] = [to.lon - from.lon, to.lat - from.lat];
            return {
                west: west + lon - wider,
                south: south + lat - higher,
                east: east + lon + wider,
                north: north + lat + higher,
            };
        },
    };
}
