// The lines of "My tracks" (R41): the trips this device holds for the owner, drawn on the map as stippled lines. Made from a
// walk's originals, and only as far as the hidden flag goes: a fix that was inside a zone when it was recorded carries
// `hidden: true` and is left out, with a break in the line where it was (the picture must not show where a zone is). That is
// all this does. A zone made AFTER a walk was recorded does not reach the device's originals (R21 cuts what is queued, and the
// server's copy on request), so such a stretch is still drawn here: the lines are the device's own, on the device's own
// screen. A break in the walk (a restart, a pause) is a break in the line too.
import type { CutFixes, Fix } from './types';

/** What tells a walk's line apart from the same walk before a cut: a cached line or review holds only while it is the same. */
export const cutKey = (cut?: CutFixes) =>
    cut?.version ? `v${cut.version}-${cut.updated}` : cut ? `${cut.fromN ?? ''}-${cut.toN ?? ''}` : '';

/** A saved walk's fixes without the ends cut off it (`TripRecord.cut`); the originals stay in the store, for the GPX. */
export function uncut(fixes: readonly Fix[], cut?: CutFixes): Fix[] {
    if (cut?.version) {
        const removed = new Set(cut.removed);
        const gaps = new Set(cut.gaps);
        return fixes
            .filter((fix) => !removed.has(fix.n))
            .map((fix) => {
                const moved = cut.moved?.[fix.n];
                if (gaps.has(fix.n)) return { ...fix, ...moved, gap: true };
                return moved ? { ...fix, ...moved } : fix;
            });
    }
    return fixes.filter((fix) => fix.n >= (cut?.fromN ?? 0) && fix.n <= (cut?.toN ?? Infinity));
}

/**
 * The most points one drawn line has: thirty walks of a few thousand fixes each would otherwise be a hundred thousand vertices.
 */
export const TRACK_MAX_POINTS = 200;

/** `max` of the points, the first and the last always in, the rest evenly spaced. */
function thin(points: Array<[number, number]>, max: number): Array<[number, number]> {
    if (points.length <= max) return points;
    const last = points.length - 1;
    return Array.from({ length: max }, (_, k) => points[Math.round((k * last) / (max - 1))]!);
}

/**
 * One walk's originals as lines of `[lon, lat]`: hidden fixes left out, a break where there is a gap,
 * a stretch of one point dropped.
 */
export function trackLines(fixes: readonly Fix[]): Array<Array<[number, number]>> {
    const lines: Array<Array<[number, number]>> = [];
    let current: Array<[number, number]> = [];
    const close = () => {
        if (current.length > 1) lines.push(thin(current, TRACK_MAX_POINTS));
        current = [];
    };
    for (const fix of fixes) {
        if (fix.hidden) {
            close();
            continue;
        }
        if (fix.gap) close();
        current.push([fix.lon, fix.lat]);
    }
    close();
    return lines;
}
