// Only the public line and the core's distance function are needed by a read-only reviewer.
import type { Metres } from '../record/types';
import type { Point } from './route';

/** A longitude-first route coordinate as the core expects it. */
export const position = ([lon, lat]: Point) => ({ lat, lon });
/** Distances are measured once when the line changes. A trim is an inexpensive pair of lookups. */
export function measure(points: Point[], distance: Metres) {
    const along = new Float64Array(points.length);
    for (let i = 1; i < points.length; i++)
        along[i] = along[i - 1]! + distance(position(points[i - 1]!), position(points[i]!));
    return along;
}
