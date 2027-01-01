// Shared distance scale for terrain samples and the pointer on a public route's height profile, and for a goal along a route
// that is followed.
import { metresApart } from '../trips/drawn';

type Point = [number, number];

/**
 * The place `share` of the way through a route that is drawn as `lines`, whose breaks are no part of its length. Of one that
 * `returns` the same way they are the way out alone. `null` where they have no length.
 */
export function placeAlong(lines: ReadonlyArray<readonly Point[]>, share: number, returns: boolean): Point | null {
    const paths = lines.map(profileLine).filter((path) => path !== null);
    const drawn = paths.reduce((sum, { length }) => sum + length, 0);
    let left = (returns ? 2 * Math.min(share, 1 - share) : share) * drawn;
    for (const path of paths) {
        if (left <= path.length) return path.at(left / path.length);
        left -= path.length;
    }
    // Rounding can leave a hair beyond the last of them.
    return paths.at(-1)?.at(1) ?? null;
}

/** Index the continuous path once, in metres. A fraction of the walk then locates a point in logarithmic time. */
export function profileLine(line: readonly Point[]): { length: number; at: (fraction: number) => Point } | null {
    if (line.length < 2) return null;
    const distances = new Float64Array(line.length);
    for (let i = 0; i < line.length; i++) {
        const point = line[i]!;
        if (!(Math.abs(point[0]) <= 180 && Math.abs(point[1]) <= 90)) return null;
        if (!i) continue;
        const previous = line[i - 1]!;
        if (Math.abs(previous[0] - point[0]) > 180) return null;
        distances[i] = distances[i - 1]! + metresApart(previous, point);
    }
    const length = distances[line.length - 1]!;
    if (!Number.isFinite(length) || length <= 0) return null;

    function at(fraction: number): Point {
        const target = fraction * length;
        if (!(target > 0)) return line[0]!;
        if (target >= length) return line[line.length - 1]!;
        // The first vertex at or beyond the target has a strictly shorter predecessor, even at a repeated point.
        let start = 0;
        let end = line.length - 1;
        while (end - start > 1) {
            const mid = Math.floor((start + end) / 2);
            if (distances[mid]! < target) start = mid;
            else end = mid;
        }
        const share = (target - distances[start]!) / (distances[end]! - distances[start]!);
        const [lon, lat] = line[start]!;
        const [x, y] = line[end]!;
        return [lon + (x - lon) * share, lat + (y - lat) * share];
    }

    return { length, at };
}
