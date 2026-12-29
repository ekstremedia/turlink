// The key places of a trip, the inspector's "Key points": where it starts, its highest point and where it ends, each
// with how far along the trip it is, so that a press on one can put the shared cursor there (`gpx/cursor.ts`).
//
// The highest point is the core's (`Track.highestPoint`, `highest_point` in `crates/turlink-core`), so this holds no
// maths of its own: it only picks which of the three are worth a row.
import type { Track } from './track';

/** Which of the three a row is. */
export type KeyPlaceKind = 'start' | 'peak' | 'finish';

/** One row: the point's place in the track's columns and its distance along the trip, in metres. */
export interface KeyPlace {
    kind: KeyPlaceKind;
    index: number;
    distanceM: number;
}

/**
 * The rows for `track`: start, highest point, finish. A trip with no line has none. The highest point has a row only
 * when the trip has a height at all (no height, no row: never a peak at 0 m); it keeps its row when it is the start or
 * the end, as a trip that only climbs ends at its top. A trip of one point has a start and no finish.
 */
export function keyPlaces(track: Track): KeyPlace[] {
    if (track.line === 'none' || track.pointCount === 0) return [];
    const last = track.pointCount - 1;
    const at = (kind: KeyPlaceKind, index: number): KeyPlace => ({ kind, index, distanceM: track.distance[index]! });
    const places = [at('start', 0)];
    const peak = track.highestPoint;
    if (peak !== null) places.push(at('peak', peak));
    if (last > 0) places.push(at('finish', last));
    return places;
}
