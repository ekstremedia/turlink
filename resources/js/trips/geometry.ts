// The Web Mercator grid of the heatmap, view bounds and the finder's small route drawings.
// Independent of the map renderer and the browser.
import type { RouteLines } from '../record/core';

/** The radius of the sphere the Web Mercator plane is made on, in metres (EPSG:3857; `crates/turlink-core/src/cells.rs`). */
const RADIUS_M = 6_378_137;
/** The latitude the plane ends at. */
const MAX_LAT = 85.051_128_779_806_59;
/** The most tiles a heat request may be wide and tall (`docs/app-api.md`, "The heatmap"). */
const HEAT_MAX_TILES = 64;
/** Metres of the Web Mercator plane round the world. */
export const PLANE_M = 2 * Math.PI * RADIUS_M;

/** Geographic bounds in degrees. */
export interface Box {
    west: number;
    south: number;
    east: number;
    north: number;
}

/** The plane's y for a latitude, in metres. */
export const planeY = (lat: number) =>
    RADIUS_M * Math.log(Math.tan(Math.PI / 4 + (Math.min(MAX_LAT, Math.max(-MAX_LAT, lat)) * Math.PI) / 360));
/** The latitude of a y of the plane. */
export const latOf = (y: number) => ((2 * Math.atan(Math.exp(y / RADIUS_M)) - Math.PI / 2) * 180) / Math.PI;

/**
 * Four numbers as the server's `bbox` reads them: `west,south,east,north`, to five decimals. A map that is panned over the
 * antimeridian reports longitudes beyond 180 (the world repeats); the server refuses those, so they are held to the world's edge.
 * (A view across the line is asked for as the part on one side: the line is not handled, and it does not matter in Norway.)
 */
export function bboxText(box: Box): string {
    const held = (value: number, limit: number) => Math.min(limit, Math.max(-limit, value));
    return [held(box.west, 180), held(box.south, 90), held(box.east, 180), held(box.north, 90)]
        .map((value) => value.toFixed(5))
        .join(',');
}

/**
 * `box` widened outward to the lines of a grid of `step` degrees, and held to the world: the box says a region, never a place.
 */
export function snapOut(box: Box, step: number): Box {
    return {
        west: Math.max(-180, Math.floor(box.west / step) * step),
        south: Math.max(-90, Math.floor(box.south / step) * step),
        east: Math.min(180, Math.ceil(box.east / step) * step),
        north: Math.min(90, Math.ceil(box.north / step) * step),
    };
}

/**
 * `box` grown by `share` of its own width and height on every side (held to the world): a request that a small pan stays inside.
 */
export function widen(box: Box, share: number): Box {
    const [width, height] = [box.east - box.west, box.north - box.south];
    return {
        west: Math.max(-180, box.west - width * share),
        south: Math.max(-90, box.south - height * share),
        east: Math.min(180, box.east + width * share),
        north: Math.min(90, box.north + height * share),
    };
}

/** Whether `inner` lies inside `outer`. */
export function within(inner: Box, outer: Box): boolean {
    return (
        inner.west >= outer.west && inner.south >= outer.south && inner.east <= outer.east && inner.north <= outer.north
    );
}

/** Whether a heat request for `box` at the integer zoom `z` is within the 64 tiles a side that the server counts (R30). */
export function heatFits(box: Box, z: number): boolean {
    const wide = ((box.east - box.west) / 360) * 2 ** z;
    const tall = ((planeY(box.north) - planeY(box.south)) / PLANE_M) * 2 ** z;
    return wide <= HEAT_MAX_TILES && tall <= HEAT_MAX_TILES;
}

/** The whole world, for the finder's drawings. */
export const WORLD: Box = { west: -180, south: -90, east: 180, north: 90 };

/**
 * A route drawn small, for the finder's rows: the lines scaled to fit a `size` by `size` box with `pad` round it, keeping their
 * shape (a degree of longitude is `cos(latitude)` of a degree of latitude), as one SVG path with a `M` for each segment. Empty
 * for no line.
 */
export function routePath(lines: RouteLines, size = 48, pad = 5): string {
    return routeDrawing(lines, size, pad)?.path ?? '';
}

/** A small drawing and its projection, so a single selected photo can move without redrawing the line. */
export function routeDrawing(lines: RouteLines, size: number, pad: number) {
    if (!lines.some((line) => line.length > 1)) return null;
    // A full editing copy can have more points than a spread call to Math.min accepts.
    let minLat = 90,
        maxLat = -90,
        minLon = 180,
        maxLon = -180;
    for (const line of lines)
        for (const [lon, lat] of line) {
            minLat = Math.min(minLat, lat);
            maxLat = Math.max(maxLat, lat);
            minLon = Math.min(minLon, lon);
            maxLon = Math.max(maxLon, lon);
        }
    const across = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
    const [width, height] = [(maxLon - minLon) * across, maxLat - minLat];
    const scale = (size - 2 * pad) / Math.max(width, height, 1e-9);
    const [dx, dy] = [(size - width * scale) / 2, (size - height * scale) / 2];
    const round = (value: number) => Math.round(value * 10) / 10;
    const project = (lon: number, lat: number) => ({
        x: round(dx + (lon - minLon) * across * scale),
        y: round(dy + (maxLat - lat) * scale),
    });
    const path = lines
        .filter((line) => line.length > 1)
        .map((line) =>
            line
                .map(([lon, lat], i) => {
                    const { x, y } = project(lon, lat);
                    return `${i === 0 ? 'M' : 'L'}${x} ${y}`;
                })
                .join(''),
        )
        .join('');
    return { path, project };
}

/** The box of the circle of `radiusM` metres round a place: what a request for "Nearby" asks the server for (2 % to spare). */
export function aroundBox(place: { lat: number; lon: number }, radiusM: number): Box {
    const dLat = ((radiusM * 1.02) / RADIUS_M) * (180 / Math.PI);
    const dLon = dLat / Math.max(0.01, Math.cos((place.lat * Math.PI) / 180));
    return {
        west: Math.max(-180, place.lon - dLon),
        east: Math.min(180, place.lon + dLon),
        south: Math.max(-90, place.lat - dLat),
        north: Math.min(90, place.lat + dLat),
    };
}
