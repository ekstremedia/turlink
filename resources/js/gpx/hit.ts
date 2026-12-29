// Finding the part of the trip under a pointer, in metres.
//
// The editing tools on the map need to know which point a click or a drag is at. Projecting every vertex to
// the screen to compare (`map.project` 100,000 times) would be slow and would tie this to MapLibre. Instead the
// pointer's place is turned into a place on the ground once, and the trip is scanned in metres around it:
// a flat approximation (an equirectangular projection centred on the pointer) that is exact enough for
// the few metres a pointer is wide, at any latitude. The scan is one pass over the columns with no allocation
// (a few milliseconds for 100,000 points; `tests/browser/big.spec.ts` measures it).
import type { Track } from './track';

/**
 * Metres in a degree of latitude (and, at the equator, of longitude). Good to about 0.5 % anywhere: far inside a pointer's width.
 */
const METRES_PER_DEGREE = 111_320;

/** The metres a pixel is wide on a map at `zoom` and `latitude` (MapLibre's 512 px tiles). */
export function metresPerPixel(zoom: number, latitude: number): number {
    return (78_271.517 * Math.cos((latitude * Math.PI) / 180)) / 2 ** zoom;
}

/** A point of the trip near the pointer, and how near. */
export interface NearVertex {
    index: number;
    metres: number;
}

/** A leg of the trip near the pointer: between `index` and `index + 1`, where on it (0 to 1), and how near. */
export interface NearLeg {
    index: number;
    /** How far along the leg the nearest place is: 0 at `index`, 1 at the next point. */
    along: number;
    metres: number;
}

/** East and north offsets, in metres, of (lon, lat) from (lon0, lat0). */
const east = (lon: number, lon0: number, cosine: number) => (lon - lon0) * METRES_PER_DEGREE * cosine;
const north = (lat: number, lat0: number) => (lat - lat0) * METRES_PER_DEGREE;

/**
 * The point of `track` nearest (lon, lat) and within `toleranceM` metres of it, or null when none is. The first
 * of two equally near points wins, so a click on a place the trip passes twice picks the earlier pass.
 */
export function nearestVertex(track: Track, lon: number, lat: number, toleranceM: number): NearVertex | null {
    const cosine = Math.cos((lat * Math.PI) / 180);
    let best: NearVertex | null = null;
    let bestSquared = toleranceM * toleranceM;
    for (let i = 0; i < track.pointCount; i++) {
        const dx = east(track.lon[i]!, lon, cosine);
        const dy = north(track.lat[i]!, lat);
        const squared = dx * dx + dy * dy;
        if (squared < bestSquared || (best === null && squared <= bestSquared)) {
            best = { index: i, metres: Math.sqrt(squared) };
            bestSquared = squared;
        }
    }
    return best;
}

/** Like `nearestVertex`, but looking only at the points in `indices` (the ones the map draws a handle for). */
export function nearestAmong(
    track: Track,
    indices: readonly number[],
    lon: number,
    lat: number,
    toleranceM: number,
): NearVertex | null {
    const cosine = Math.cos((lat * Math.PI) / 180);
    let best: NearVertex | null = null;
    let bestSquared = toleranceM * toleranceM;
    for (const i of indices) {
        const dx = east(track.lon[i]!, lon, cosine);
        const dy = north(track.lat[i]!, lat);
        const squared = dx * dx + dy * dy;
        if (squared < bestSquared || (best === null && squared <= bestSquared)) {
            best = { index: i, metres: Math.sqrt(squared) };
            bestSquared = squared;
        }
    }
    return best;
}

/**
 * The leg of `track` nearest (lon, lat) and within `toleranceM` metres of it, with the place on it that is
 * nearest. The gap between two segments is no leg: a click near the empty space between them finds nothing there.
 */
export function nearestLeg(track: Track, lon: number, lat: number, toleranceM: number): NearLeg | null {
    const cosine = Math.cos((lat * Math.PI) / 180);
    const starts = new Set(track.starts);
    let best: NearLeg | null = null;
    let bestSquared = toleranceM * toleranceM;
    let ax = east(track.lon[0]!, lon, cosine);
    let ay = north(track.lat[0]!, lat);
    for (let i = 1; i < track.pointCount; i++) {
        const bx = east(track.lon[i]!, lon, cosine);
        const by = north(track.lat[i]!, lat);
        if (!starts.has(i)) {
            const sx = bx - ax;
            const sy = by - ay;
            const length = sx * sx + sy * sy;
            // The pointer is at the origin: how far along the leg is the foot of the perpendicular from it?
            const along = length === 0 ? 0 : Math.min(1, Math.max(0, -(ax * sx + ay * sy) / length));
            const px = ax + along * sx;
            const py = ay + along * sy;
            const squared = px * px + py * py;
            if (squared < bestSquared) {
                best = { index: i - 1, along, metres: Math.sqrt(squared) };
                bestSquared = squared;
            }
        }
        ax = bx;
        ay = by;
    }
    return best;
}

/** Where on the leg after `index` a place `along` of the way is: what a new point there is made at. */
export function placeOnLeg(track: Track, index: number, along: number): { lon: number; lat: number } {
    return {
        lon: track.lon[index]! + (track.lon[index + 1]! - track.lon[index]!) * along,
        lat: track.lat[index]! + (track.lat[index + 1]! - track.lat[index]!) * along,
    };
}

/** The place `metres` east and `metresNorth` north of (lon, lat). */
export function offsetPlace(lon: number, lat: number, metres: number, metresNorth: number) {
    const cosine = Math.cos((lat * Math.PI) / 180);
    return { lon: lon + metres / (METRES_PER_DEGREE * cosine), lat: lat + metresNorth / METRES_PER_DEGREE };
}
