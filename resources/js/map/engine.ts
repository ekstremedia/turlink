// The trip map's engine: kart3d's real route viewer, with the height source and the contour worker the shared protocols give.
// Loaded only inside the lazily loaded trip map chunk (`index.ts`), never by the page. What MapLibre needs before any map
// (the worker, the `pmtiles://` protocol, the terrain reader, the contour worker) is `protocols.ts`, which the live map on
// `/kart` uses too; it is re-exported here so that this file stays the one place the trip map reads it from.
import { createRouteViewer } from 'kart3d/route';
import { AttributionControl, Marker } from 'maplibre-gl';
import { devicePosition } from './device-position';
import type { HereMarker, Place } from './here';
import { watchLostTiles } from './lost-tiles';
import { followContourWorkers, registerProtocols, startContours, terrainFetcher, whenContours } from './protocols';
import { TERRAIN_MAXZOOM } from './style';
import { createHeightSource } from './terrain-heights';
import type { TripMapEngine } from './trip-map';

export { registerProtocols, startContours, terrainFetcher };

/** The engine `mountTrip` runs on: kart3d's real route viewer and the contour worker. */
export function createEngine(terrainTiles: string, opening?: Promise<Place | null>): TripMapEngine {
    registerProtocols();
    // Begun now, so that it is ready when the style is.
    void startContours(terrainTiles);
    return {
        createViewer(host, options, onMissing) {
            const viewer = createRouteViewer(host, options);
            viewer.onStyleLoad(({ map, reloaded }) => {
                followContourWorkers(map);
                // The map is the same one when its style is made again.
                if (!reloaded) watchLostTiles(map, { terrain: terrainTiles, onMissing });
            });
            return viewer;
        },
        contours: (add) => whenContours(terrainTiles, add),
        // At the archive's highest zoom, the same number the map's terrain source is told (`TERRAIN_MAXZOOM`).
        heights: createHeightSource(terrainFetcher(terrainTiles), TERRAIN_MAXZOOM),
        attribution: (customAttribution) => new AttributionControl({ compact: true, customAttribution }),
        position(exact) {
            const first = opening;
            opening = undefined;
            return !exact && first ? first : devicePosition(exact);
        },
        marker: (element) => new Marker({ element }) as unknown as HereMarker,
    };
}
