// Whether the map's tiles are arriving: the screen says so at once when a view's worth of tiles failed and none came
// (`map.note.tiles_failed`, with a "Try again" button), and not for the one or two tiles a small pan asks for and a network
// drops: `lost-tiles.ts` asks for those again, and has them said if they still do not come. Free of MapLibre so that a test
// drives it: the live map tells it each lost and each loaded tile, and when the map has gone idle.

/** Fewer lost tiles than this in one round, with none loaded, is a hiccup of the network and not a map that cannot load. */
export const TILES_LOST_MIN = 3;

/** What the live map reports to; `report` is called only when the answer changes. */
export function createTileWatch(report: (failed: boolean) => void) {
    let lost = 0;
    let loaded = 0;
    let failed = false;
    return {
        /** A tile did not arrive. */
        lost() {
            lost++;
        },
        /** A tile of the base map arrived. */
        loaded() {
            loaded++;
        },
        /**
         * The map has nothing more to load: if tiles were asked for since the last time, at least `TILES_LOST_MIN` of them failed
         * and none came, the map cannot load; if any came, the connection is fine; a handful of failures alone say nothing. An
         * idle with no tile asked for (a map that did not move) changes nothing, unless the view is known to be `whole`: one
         * that was moved back to where its tiles are kept asks for none.
         */
        idle(whole = false) {
            if (!whole && lost + loaded === 0) return;
            const now = whole || loaded > 0 ? false : lost >= TILES_LOST_MIN || failed;
            lost = loaded = 0;
            if (now === failed) return;
            failed = now;
            report(now);
        },
        /** The person asked again: the answer is "not failed" until the next idle says otherwise. */
        reset() {
            lost = loaded = 0;
            if (!failed) return;
            failed = false;
            report(false);
        },
    };
}
