// Where TurLink's map has full detail: Norway.
//
// The basemap and the terrain are built for Norway (`bin/build-tiles.sh`): trails, huts and peaks from z7, terrain to
// z12. Elsewhere there is only the world at z0-6, so a trip in Spain shows a coast and a few cities and the visitor
// should be told why the map is nearly empty.
//
// The outline below is COARSE on purpose: a hand-made polygon around the mainland, generous at
// the coast and along the borders (the tiles are cut to Geofabrik's outline, which takes in some
// of Sweden, Finland and Russia), plus boxes for Svalbard, Bjørnøya and Jan Mayen. It decides
// whether to show a note, not where a border runs; a trip a few kilometres across the border
// gets no note, and one far outside always does.
//
// The weather route answers the same boxes, with a margin (`NORWAY` in `src/http/handlers/api/weather.rs`):
// `tests/weather.rs` reads `MAINLAND` and `ISLANDS` from this file and fails when the two part.
import type { Track } from '../gpx/track';

/** `[lon, lat]` corners of the mainland, counter-clockwise from the south-west. */
const MAINLAND: ReadonlyArray<readonly [number, number]> = [
    [4.3, 57.9],
    [8.0, 57.7],
    [11.6, 58.7],
    [12.8, 60.0],
    [12.9, 61.5],
    [12.3, 63.3],
    // The border runs far east here (Lierne, Sørli and eastern Børgefjell are in Norway): two corners
    // keep them inside, and still leave Östersund (14.6 E, 63.2 N) and the Swedish side of the line out.
    [14.0, 64.3],
    [14.4, 65.2],
    [15.4, 66.4],
    [17.6, 68.0],
    [19.8, 68.6],
    [21.0, 69.0],
    [25.0, 68.7],
    [28.5, 68.7],
    [31.3, 69.3],
    [31.3, 70.6],
    [31.0, 71.4],
    [25.8, 71.4],
    [19.0, 71.1],
    [14.0, 69.5],
    [11.5, 67.2],
    [9.5, 65.0],
    [7.0, 63.4],
    [4.4, 62.3],
    [4.3, 61.0],
];

/** Boxes `[west, south, east, north]`: Svalbard and Bjørnøya together, and Jan Mayen. */
const ISLANDS: ReadonlyArray<readonly [number, number, number, number]> = [
    [9, 73.9, 35, 81],
    [-10, 70.7, -7, 71.3],
];

/** Ray casting: whether `[lon, lat]` is inside the polygon (also of the warned regions, `warnings/applies.ts`). */
export function inside(lon: number, lat: number, polygon: ReadonlyArray<readonly [number, number]>): boolean {
    let crossings = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [xi, yi] = polygon[i]!;
        const [xj, yj] = polygon[j]!;
        if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) crossings = !crossings;
    }
    return crossings;
}

/** Whether a place is where the map has full detail. */
export function inNorway(lon: number, lat: number): boolean {
    return (
        inside(lon, lat, MAINLAND) ||
        ISLANDS.some(([west, south, east, north]) => lon >= west && lon <= east && lat >= south && lat <= north)
    );
}

/** At most this many points are looked at: enough for any trip's shape, and a few microseconds. */
const SAMPLES = 200;

/**
 * Whether most of the trip lies outside Norway, judged by points spread evenly along it. A trip
 * that is half and half is not "outside": the half that is inside has its detail.
 */
export function mostlyOutsideNorway(track: Track): boolean {
    // A file of waypoints only has no line to look along: its places are what the map shows.
    const lon = track.pointCount > 0 ? track.lon : Float64Array.from(track.waypoints, (waypoint) => waypoint.lon);
    const lat = track.pointCount > 0 ? track.lat : Float64Array.from(track.waypoints, (waypoint) => waypoint.lat);
    const count = Math.min(SAMPLES, lon.length);
    let outside = 0;
    for (let i = 0; i < count; i++) {
        const index = count === 1 ? 0 : Math.round((i * (lon.length - 1)) / (count - 1));
        if (!inNorway(lon[index]!, lat[index]!)) outside++;
    }
    return outside * 2 > count;
}
