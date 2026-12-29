// What a file holds besides its line, drawn on the map: waypoints as markers with their names, the
// planned routes of a file that also has a recorded track as dashed lines, and a dot for each part of
// the track that is a single point, which no line shows. Also the camera for the files kart3d draws
// nothing for.
//
// kart3d draws one route (the track, or the planned routes when that is all there is) and carries a
// route's `points` without drawing them, so these are plain MapLibre layers added in the same
// `onStyleLoad` as our own style, through the same small `StyleMap`. Like the rest of `trip-map.ts` this
// file knows no MapLibre code, only its specifications, so a test can run it with a fake map.
import type { GeoJSONSourceSpecification, LayerSpecification } from 'maplibre-gl';
import type { Track } from '../gpx/track';
import { placeBadge, placeKind, type PlaceKind } from '../place-icons';
import { EDIT_LEGS_LAYER, WAYPOINTS_SOURCE, WAYPOINTS_LAYER } from './trip-layers';

/** The map's own ids for what this file adds. */
export const ROUTES_SOURCE = 'trip-routes';
export const ROUTES_LAYER = 'trip-routes-line';
export { WAYPOINTS_SOURCE, WAYPOINTS_LAYER };
export const WAYPOINT_LABELS_LAYER = 'trip-waypoints-label';
/** The dots of the parts that are a single point. */
export const POINTS_SOURCE = 'trip-points';
export const POINTS_LAYER = 'trip-points-circle';

/** The part of MapLibre's map that adding these needs: a test gives it a fake. */
export interface PlacesMap {
    getStyle(): unknown;
    getSource(id: string): unknown;
    addSource(id: string, source: GeoJSONSourceSpecification): unknown;
    getLayer(id: string): unknown;
    addLayer(layer: LayerSpecification, before?: string): unknown;
    hasImage?(id: string): boolean;
    addImage?(id: string, image: ImageData, options: { pixelRatio: number }): unknown;
}

/** The part of MapLibre's map that moving the camera to the places needs. */
export interface CameraMap {
    fitBounds(
        bounds: [[number, number], [number, number]],
        options: { padding: number; maxZoom: number; duration: number },
    ): unknown;
}

/** The planned routes beside a track as GeoJSON lines. */
function routesData(track: Track): GeoJSONSourceSpecification['data'] {
    return {
        type: 'FeatureCollection',
        features: track.routes.map((route) => {
            const coordinates: Array<[number, number]> = [];
            for (let i = 0; i < route.lonlat.length; i += 2) coordinates.push([route.lonlat[i]!, route.lonlat[i + 1]!]);
            return {
                type: 'Feature' as const,
                properties: { name: route.name ?? '' },
                geometry: { type: 'LineString' as const, coordinates },
            };
        }),
    };
}

/** Rasterise the picker's vector at double resolution once per kind present in this map style. */
function installBadge(map: PlacesMap, kind: PlaceKind, id: string): boolean {
    if (!map.hasImage || !map.addImage) return false;
    if (map.hasImage(id)) return true;
    const badge = placeBadge(kind);
    if (!badge) return false;
    map.addImage(id, badge.pen.getImageData(0, 0, 64, 64), { pixelRatio: 2 });
    return true;
}

/**
 * Adds the waypoints and the planned routes of `track` to `map`, once: asked again after a restored
 * context it adds only what is missing. They go on top of the style, under what kart3d adds after.
 */
export function installPlaces(map: PlacesMap, track: Track): void {
    syncPoints(map, track);
    if (track.routes.length > 0 && !map.getSource(ROUTES_SOURCE)) {
        map.addSource(ROUTES_SOURCE, { type: 'geojson', data: routesData(track) });
        map.addLayer({
            id: ROUTES_LAYER,
            type: 'line',
            source: ROUTES_SOURCE,
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            // Dashed and blue: a plan, next to the solid line of what was walked.
            paint: { 'line-color': '#1d4ed8', 'line-width': 3, 'line-dasharray': [2, 2] },
        });
    }
    syncWaypoints(map, track);
}

/** Update saved places without replacing the recorded line or resetting the camera. */
export function syncWaypoints(map: PlacesMap, track: Track): void {
    const source = map.getSource(WAYPOINTS_SOURCE) as
        | { setData?(data: GeoJSONSourceSpecification['data']): unknown }
        | undefined;
    if (!source && !track.waypoints.length) return;
    const icons = new Map<PlaceKind, string>();
    const data: GeoJSONSourceSpecification['data'] = {
        type: 'FeatureCollection',
        features: track.waypoints.map((waypoint, id) => {
            const kind = placeKind(waypoint.sym);
            if (!icons.has(kind)) icons.set(kind, 'trip-place-' + kind);
            return {
                type: 'Feature' as const,
                id,
                properties: { name: waypoint.name ?? '', icon: icons.get(kind) },
                geometry: { type: 'Point' as const, coordinates: [waypoint.lon, waypoint.lat] },
            };
        }),
    };
    // Register new symbols before MapLibre sees the data, including after a style reload.
    let badges = true;
    for (const [kind, id] of icons) badges = badges && installBadge(map, kind, id);
    if (source) {
        source.setData?.(data);
        return;
    }
    map.addSource(WAYPOINTS_SOURCE, { type: 'geojson', data });
    map.addLayer(
        badges
            ? {
                  id: WAYPOINTS_LAYER,
                  type: 'symbol',
                  source: WAYPOINTS_SOURCE,
                  paint: { 'icon-opacity': ['case', ['boolean', ['feature-state', 'moving'], false], 0.2, 1] },
                  layout: {
                      'icon-image': ['get', 'icon'],
                      'icon-allow-overlap': true,
                      'icon-padding': 0,
                  },
              }
            : {
                  id: WAYPOINTS_LAYER,
                  type: 'circle',
                  source: WAYPOINTS_SOURCE,
                  paint: {
                      'circle-radius': 6,
                      'circle-color': '#11645b',
                      'circle-stroke-color': '#ffffff',
                      'circle-stroke-width': 2,
                  },
              },
    );
    map.addLayer({
        id: WAYPOINT_LABELS_LAYER,
        type: 'symbol',
        source: WAYPOINTS_SOURCE,
        filter: ['!=', ['get', 'name'], ''],
        layout: {
            'text-field': ['get', 'name'],
            'text-font': ['Noto Sans Bold'],
            'text-size': 12,
            'text-anchor': 'top',
            'text-offset': [0, 1.55],
            // A label that would cover another gives way; the marker stays.
            'text-optional': true,
        },
        paint: {
            'text-opacity': ['case', ['boolean', ['feature-state', 'moving'], false], 0.2, 1],
            'text-color': '#1b1b18',
            'text-halo-color': '#ffffff',
            'text-halo-width': 1.5,
        },
    });
}

/**
 * Shows a dot for every part (segment) of a single point: a line needs two, so it would not be seen. Called when the trip
 * is put on the map and again after every edit, because a route being drawn has such a part from its first point, and
 * from each part it starts, until the next one.
 */
export function syncPoints(map: PlacesMap, track: Track): void {
    const coordinates: Array<[number, number]> = [];
    track.starts.forEach((start, i) => {
        if ((track.starts[i + 1] ?? track.pointCount) - start === 1)
            coordinates.push([track.lon[start]!, track.lat[start]!]);
    });
    const data: GeoJSONSourceSpecification['data'] = {
        type: 'Feature',
        properties: {},
        geometry: { type: 'MultiPoint', coordinates },
    };
    const source = map.getSource(POINTS_SOURCE) as
        | { setData(data: GeoJSONSourceSpecification['data']): unknown }
        | undefined;
    if (source) return void source.setData(data);
    if (coordinates.length === 0 || !map.getStyle()) return;
    map.addSource(POINTS_SOURCE, { type: 'geojson', data });
    map.addLayer(
        {
            id: POINTS_LAYER,
            type: 'circle',
            source: POINTS_SOURCE,
            paint: {
                'circle-radius': 5,
                'circle-color': '#0f766e',
                'circle-stroke-color': '#ffffff',
                'circle-stroke-width': 2,
            },
        },
        // Under the edit handles when those are there, so that the dot of a point does not cover its handle.
        map.getLayer(EDIT_LEGS_LAYER) ? EDIT_LEGS_LAYER : undefined,
    );
}

/** `[[west, south], [east, north]]` around every place the file has (its points and its waypoints), or null without any. */
export function placeBounds(track: Track): [[number, number], [number, number]] | null {
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    const include = (lon: number, lat: number) => {
        west = Math.min(west, lon);
        east = Math.max(east, lon);
        south = Math.min(south, lat);
        north = Math.max(north, lat);
    };
    for (let i = 0; i < track.pointCount; i++) include(track.lon[i]!, track.lat[i]!);
    for (const { lon, lat } of track.waypoints) include(lon, lat);
    if (west > east) return null;
    return [
        [west, south],
        [east, north],
    ];
}

/**
 * Brings a file that kart3d draws nothing for into view: kart3d fits its camera to a route, and there is
 * none. That is a file of waypoints only, or a track whose segments are all one point. One place alone
 * would be zoomed to the limit, hence the cap.
 */
export function showPlaces(map: CameraMap, track: Track): void {
    const bounds = placeBounds(track);
    if (!drawsLine(track) && bounds) map.fitBounds(bounds, { padding: 60, maxZoom: 13, duration: 0 });
}

/**
 * Whether kart3d has a line to draw for the track: some segment (or planned route) has two points or
 * more. A file whose segments are each a single point has none, and `trip-map.ts` gives kart3d no route.
 */
export function drawsLine(track: Track): boolean {
    return track.starts.some((start, i) => (track.starts[i + 1] ?? track.pointCount) - start >= 2);
}
