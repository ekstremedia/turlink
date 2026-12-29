// The one gate every request of the route catalogue passes (`docs/route-catalogue.md`, "What leaves the device"): from the
// map view a person chose and whether a walk is being taken, to the box that may be sent, or to why nothing is sent. Plain
// arithmetic with no browser in it; the client (`client.ts`) asks it again before and after every request.
//
// The hidden zones are not asked: the catalogue's routes are public, and a zone must not keep them from being found.
// The zones still cut everything of a person's own that leaves the device (`record/zones.ts`).
import type { Box } from '../trips/geometry';

/** The box sent: `[west, south, east, north]` in WGS 84 degrees, three decimals at most. */
export type SentBox = [number, number, number, number];

/**
 * Why nothing is sent. `unread` is a device that cannot yet say whether a walk is being taken; `invalid` a view that is no
 * rectangle on the globe, one over the antimeridian among them.
 */
export type Refusal = 'recording' | 'unread' | 'invalid' | 'too_wide';

/** What the gate reads of the device, at the moment it is asked. */
export interface GateState {
    /** A walk is recorded, paused or being recovered; `null` when that cannot be told. */
    recording: boolean | null;
}

export type Gated = { box: SentBox } | { refused: Refusal };

/** Grid lines to a degree: a view is sent to three decimals, about 100 m. */
const VIEW_PER_DEGREE = 1000;

/** The server's limit on a side, the metre of rounding it forgives, and its degree (`search.rs`, `Area::new`). */
const MAX_SIDE_M = 200_000;
const SIDE_GRACE_M = 1;
const DEGREE_M = 111_195.08;

/** The grid line at or below `value`, whatever the multiplication rounded to: a value on a line stays where it is. */
function down(value: number, perDegree: number): number {
    let line = Math.floor(value * perDegree);
    if (line / perDegree > value) line -= 1;
    else if ((line + 1) / perDegree <= value) line += 1;
    // A quotient of whole numbers is the double nearest the decimal, so it is written `59.95` and never `59.949999999`.
    return line / perDegree + 0;
}

/** The grid line at or above `value`, never below it. */
function up(value: number, perDegree: number): number {
    let line = Math.ceil(value * perDegree);
    if (line / perDegree < value) line += 1;
    else if ((line - 1) / perDegree >= value) line -= 1;
    return line / perDegree + 0;
}

/** `box` widened outward to a grid of `perDegree` lines to a degree. */
export function outward(box: Box, perDegree = VIEW_PER_DEGREE): Box {
    return {
        west: down(box.west, perDegree),
        south: down(box.south, perDegree),
        east: up(box.east, perDegree),
        north: up(box.north, perDegree),
    };
}

/** Whether `box` is a rectangle on the globe. A comparison with a NaN is false, so one cannot get through. */
function isView({ west, south, east, north }: Box): boolean {
    return west >= -180 && east <= 180 && west < east && south >= -90 && north <= 90 && south < north;
}

/** The longer side of `box` in metres, measured as the server does: the width where it is widest. */
export function longestSideM({ west, south, east, north }: Box): number {
    const nearestTheEquator = south <= 0 && north >= 0 ? 0 : Math.min(Math.abs(south), Math.abs(north));
    const height = (north - south) * DEGREE_M;
    const width = (east - west) * DEGREE_M * Math.cos((nearestTheEquator * Math.PI) / 180);
    return Math.max(height, width);
}

/** Whether a side of `box` is longer than the server searches. */
const tooWide = (box: Box) => longestSideM(box) > MAX_SIDE_M + SIDE_GRACE_M;

/** Whether what would be sent of `view` is within what the server searches, so a caller may choose its area by it. */
export const fitsSearch = (view: Box) => !tooWide(outward(view));

/** Why nothing at all may be asked now, whatever the view; `null` when something may. */
export function withheld({ recording }: GateState): 'recording' | 'unread' | null {
    if (recording === false) return null;
    return recording ? 'recording' : 'unread';
}

/**
 * What may be sent of `view`, the map's own box (a tilted map's is all its visible ground, so only ever larger): the view
 * rounded outward. A refused view is never shrunk, split or broadened.
 */
export function gate(view: Box, state: GateState): Gated {
    const refused = withheld(state);
    if (refused) return { refused };
    if (!isView(view)) return { refused: 'invalid' };
    const box = outward(view);
    if (tooWide(box)) return { refused: 'too_wide' };
    return { box: [box.west, box.south, box.east, box.north] };
}
