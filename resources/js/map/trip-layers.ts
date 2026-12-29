// The trip line and the editing preview share a drawing budget and a stacking boundary.
import type { Track } from '../gpx/track';

/** Source and layer shared by the place renderer and the editor's hit test. */
export const WAYPOINTS_SOURCE = 'trip-waypoints';
export const WAYPOINTS_LAYER = 'trip-waypoints-circle';

// The saved-walk preview can hide these layers without importing the pointer handlers or the suggestion renderer.
export const EDIT_LEGS_LAYER = 'trip-edit-legs';
export const EDIT_HANDLES_LAYER = 'trip-edit-handles';
export const SUGGEST_LEGS_LAYER = 'trip-suggest-legs';
export const SUGGEST_BRIDGE_LAYER = 'trip-suggest-bridge';
export const SUGGEST_POINTS_LAYER = 'trip-suggest-points';

/**
 * The most points of a trip given to kart3d; a bigger one is thinned (see `routeOf`). kart3d's own
 * drawing budget is the same number.
 */
export const DRAW_LIMIT = 20_000;

/**
 * The points of a segment (`start` up to `end`) that are drawn when only about every `every`th can be: the first, the last,
 * and from each of as many stretches between them the one farthest from the chord between the point kept before it and the
 * middle of the stretch after it, so that a sharp corner or a moved point is not stepped over. One pass; with `every`
 * 1 each stretch is one point and all are kept.
 */
export function keptPoints({ lon, lat }: Track, start: number, end: number, every: number): number[] {
    const last = end - 1;
    const kept = [start];
    const stretches = Math.ceil((last - start) / every) - 1;
    const stretch = (k: number) => start + 1 + Math.floor((k * (last - start - 1)) / stretches);
    // A degree of longitude is shorter than one of latitude: by this much, where the segment is.
    const narrow = Math.cos((lat[start]! * Math.PI) / 180);
    for (let k = 0; k < stretches; k++) {
        const [from, to] = [stretch(k), stretch(k + 1)];
        // After the last stretch there is the last point alone.
        const after = k + 2 <= stretches ? stretch(k + 2) : end;
        let x = 0;
        let y = 0;
        for (let at = to; at < after; at++) {
            x += lon[at]!;
            y += lat[at]!;
        }
        const before = kept[kept.length - 1]!;
        const [ax, ay] = [lon[before]! * narrow, lat[before]!];
        const [dx, dy] = [(x / (after - to)) * narrow - ax, y / (after - to) - ay];
        const length = dx * dx + dy * dy;
        let best = from;
        let farthest = -1;
        for (let at = from; at < to; at++) {
            const [px, py] = [lon[at]! * narrow - ax, lat[at]! - ay];
            // To the chord itself, not the line through it: where a walk turns back the chord is
            // short, and the turn is off its end.
            const t = length > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy) / length)) : 0;
            const off = (px - t * dx) ** 2 + (py - t * dy) ** 2;
            if (off > farthest) [best, farthest] = [at, off];
        }
        kept.push(best);
    }
    if (last > start) kept.push(last);
    return kept;
}
