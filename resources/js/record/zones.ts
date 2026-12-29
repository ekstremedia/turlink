// Hidden zones (R19 to R21 of `docs/map-screen.md`): a circle a person draws around somewhere they do
// not want a trip to show, kept ONLY in this browser. A fix inside one is never queued for upload, so it never leaves the
// device: the zone is not sent, not logged, not backed up, and the server only ever learns a break in a track.
//
// Two things make the cut safer than a plain circle. The cut is made with a SHIFTED circle (R20): a centre moved by a random
// amount, fixed when the zone is made, and a radius widened by that amount, so the circle contains the one that was drawn
// but its edge is not a constant distance from the real centre. A person who gathers many trips and fits a circle to where
// they all end finds the shifted centre, and the true centre is then at least 0.3 of the radius away from it. The shift is kept
// as a fraction of the radius and a bearing, so that a resize keeps it in that range. And a zone added later reaches what is
// queued and not yet sent by taking those points out of the queue (`library.ts`, `cutUnsent`), and trips already uploaded only by
// the stretches of `seq` the device tells the server to delete (R21), never by the zone itself.
//
// The distances are the core's (`Metres`, handed in): the module has no maths of its own beyond moving a point a few hundred
// metres, which a flat step does well at these sizes.
import { snapOut, type Box } from '../trips/geometry';
import type { LatLon, Metres, Zone } from './types';

/** The smallest and the largest circle a person may draw, in metres. */
export const ZONE_MIN_M = 100;
export const ZONE_MAX_M = 1000;

/**
 * The shift is this part of the radius: a fraction chosen evenly between the two, kept as a
 * fraction (the contract's choice, R20).
 */
const SHIFT_MIN = 0.3;
const SHIFT_MAX = 0.6;

/** Metres in a degree of latitude on the sphere the core measures on (6,371,008.8 m). */
const METRES_PER_DEGREE = (Math.PI / 180) * 6_371_008.8;

/** A radius a zone may have: a whole number of metres from 100 to 1000. */
export function clampRadius(radius: number): number {
    return Math.min(ZONE_MAX_M, Math.max(ZONE_MIN_M, Math.round(radius)));
}

/**
 * A zone with its shift drawn now and kept for good. `random` gives numbers in [0, 1) (`Math.random`, or a fixed series in a
 * test): the first is the direction, evenly over 360 degrees, the second the length.
 */
export function newZone({
    id,
    lat,
    lon,
    radius,
    name,
    random,
}: LatLon & { id: number; radius: number; name?: string; random: () => number }): Zone {
    const kept = clampRadius(radius);
    const bearing = random() * 360;
    const fraction = SHIFT_MIN + (SHIFT_MAX - SHIFT_MIN) * random();
    return { id, lat, lon, radius: kept, shift: { bearing, fraction }, ...(name ? { name } : {}) };
}

/**
 * `from` moved `metres` in the direction `bearing` (degrees from north), by the flat step that is exact enough under a kilometre.
 */
function moved(from: LatLon, bearing: number, metres: number): LatLon {
    const rad = (bearing * Math.PI) / 180;
    return {
        lat: from.lat + (metres * Math.cos(rad)) / METRES_PER_DEGREE,
        lon: from.lon + (metres * Math.sin(rad)) / (METRES_PER_DEGREE * Math.cos((from.lat * Math.PI) / 180)),
    };
}

/**
 * The circle the cut uses: the zone's centre moved by its shift (`fraction` of the radius, towards `bearing`), `radius + shift`
 * wide, so it always contains the drawn one. The length follows the radius, so a resize keeps the shift in R20's range.
 */
export function cutCircle(zone: Zone): LatLon & { radius: number } {
    // A stored zone that lost its shift (or holds something that is not a number) must cut MORE, never nothing: a NaN radius
    // makes every comparison false and would let home go up. The widest shift is the safe default (the circle drawn is
    // always inside it), and a missing bearing is north.
    const shift = (zone.shift ?? {}) as Partial<Zone['shift']>;
    // A fraction outside the contract's range (0.3 to 0.6) is brought into it, so a damaged zone never shifts further than a
    // made one: the cut circle keeps containing the circle that was drawn.
    const fraction = finite(shift.fraction) ? Math.min(SHIFT_MAX, Math.max(SHIFT_MIN, shift.fraction)) : SHIFT_MAX;
    const bearing = finite(shift.bearing) ? shift.bearing : 0;
    const length = fraction * zone.radius;
    return { ...moved(zone, bearing, length), radius: zone.radius + length };
}

function finite(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

/** Check the stored circle before shifting it. A valid shifted circle can exceed 1 km or cross the date line. */
export function checkedCut(zone: Zone) {
    if (
        !finite(zone.lat) ||
        Math.abs(zone.lat) > 90 ||
        !finite(zone.lon) ||
        Math.abs(zone.lon) > 180 ||
        !finite(zone.radius) ||
        zone.radius < ZONE_MIN_M ||
        zone.radius > ZONE_MAX_M
    )
        return null;
    const cut = cutCircle(zone);
    return finite(cut.lat) && finite(cut.lon) ? cut : null;
}

/**
 * Whether `place` is cut by `zone`: inside or on the shifted circle. A zone with no usable centre or radius cuts every place:
 * with a NaN every comparison is false, and a zone that cuts nothing would let the trip it was made for go up.
 */
export function insideCut(zone: Zone, place: LatLon, distance: Metres): boolean {
    const cut = checkedCut(zone);
    if (!cut) return true;
    const metres = distance(cut, place);
    return !finite(metres) || metres <= cut.radius;
}

/** A view whose SHORTER side is up to this long, in metres, names a place (a strip of 26 by 1 km is a street); only a view that
 * is wider and taller than this names a region. */
const LOCATING_BOX_M = 25_000;
/** The grid, in degrees, that a large view is widened outward to before it is sent: coarser than the limit above
 * (0.25 degree of latitude is 27.8 km), so the box says a region and never a place. */
const REGION_GRID_DEG = 0.25;
/** Metres of a degree of arc, for the flat distances below. */
const FLAT_M_PER_DEGREE = 111_195;

/** The shorter side of `box` in metres, as the rule below measures it. */
function shorterSideM(box: Box): number {
    return Math.min(
        (box.north - box.south) * FLAT_M_PER_DEGREE,
        (box.east - box.west) * FLAT_M_PER_DEGREE * Math.cos((((box.north + box.south) / 2) * Math.PI) / 180),
    );
}

/**
 * What the server may be asked about a map view `box` (a `bbox`), given the hidden zones (R19: a zone never leaves the device,
 * and a view centred on a place inside one is that place, as when the map follows the person's own position). **The size of the
 * view alone decides the form of what is sent**: a box that had another form where a zone is would
 * tell the server that one is there.
 *
 *   * A large box (its shorter side over 25 km) is always widened outward to a grid of {@link REGION_GRID_DEG}: a region, whose
 *     middle is the grid's and not the person's, with a zone or without.
 *   * A small box, which names a place, is sent exactly as it is, or not at all (`null`) when a zone's cut circle reaches into
 *     it. That silence still hints a little at where a zone is.
 *
 * The test is plain arithmetic with a margin, not the core's ruler, so that the page does not fetch the WebAssembly module to
 * look at the map (it is fetched when a recording is about to start); a flat distance is exact to metres at these sizes. A zone
 * with no usable place or radius reaches every box, as everywhere here.
 */
export function boxForServer(zones: readonly Zone[], box: Box): Box | null {
    if (shorterSideM(box) > LOCATING_BOX_M) return snapOut(box, REGION_GRID_DEG);
    return zones.some((zone) => reaches(zone, box)) ? null : box;
}

/**
 * The region the heat of a map view `box` is asked for (R30): the square of the {@link REGION_GRID_DEG} grid that the view's
 * middle lies in, with room on every side for a view of this size. It says which square the middle is in and how large the view
 * is, never a place, **and nothing of it depends on a zone**, so it is asked for next to one as anywhere else. (A box widened
 * outward from its edges would not do for a small view: one that crosses a line of the grid would
 * tell that it lies on that line.)
 */
export function regionForServer(box: Box): Box {
    const side = (from: number, to: number, edge: number): [number, number] => {
        // At the world's upper edge take its last complete square, even if the map reports a repeated world.
        const middle = Math.max(-edge, Math.min(edge - REGION_GRID_DEG, (from + to) / 2));
        const square = Math.floor(middle / REGION_GRID_DEG) * REGION_GRID_DEG;
        const room = (Math.ceil(Math.max(0, to - from) / REGION_GRID_DEG) * REGION_GRID_DEG) / 2;
        return [Math.max(-edge, square - room), Math.min(edge, square + REGION_GRID_DEG + room)];
    };
    const [west, east] = side(box.west, box.east, 180);
    const [south, north] = side(box.south, box.north, 90);
    return { west, south, east, north };
}

/**
 * Whether the cut circle of any zone, with its safety margin, reaches into `box`: the test `boxForServer` makes of a small view,
 * for the cell the weather is asked for (`weather/place.ts`).
 */
export function zonesReach(zones: readonly Zone[], box: Box): boolean {
    return zones.some((zone) => reaches(zone, box));
}

/** Whether the cut circle of `zone`, with a safety margin, reaches into `box`. */
function reaches(zone: Zone, box: Box): boolean {
    const cut = checkedCut(zone);
    if (!cut) return true;
    // The nearest point of the box to the circle's centre: the circle reaches in when that is within the radius.
    const north = (Math.min(box.north, Math.max(box.south, cut.lat)) - cut.lat) * FLAT_M_PER_DEGREE;
    // Use the copy of the zone nearest the box, including when the map wraps across the date line.
    const delta = cut.lon - (box.east + box.west) / 2;
    const gap = Math.abs(delta - 360 * Math.round(delta / 360)) - (box.east - box.west) / 2;
    const east = Math.max(0, gap) * FLAT_M_PER_DEGREE * Math.cos((cut.lat * Math.PI) / 180);
    const metres = Math.hypot(north, east);
    return !finite(metres) || metres <= cut.radius * 1.05 + 50;
}

/** Whether any of the zones cuts `place`. */
export function insideAnyZone(zones: readonly Zone[], place: LatLon, distance: Metres): boolean {
    return zones.some((zone) => insideCut(zone, place, distance));
}

/** What `GET trips/{uuid}?fields=seq` answers of a track: parallel arrays, one entry per point, in `seq` order. */
export interface SeqTrack {
    seq: number[];
    lat: number[];
    lon: number[];
}

/**
 * The stretches of an uploaded track that `zone` would have cut, as `[from, to]` pairs of `seq` (both ends included), one for
 * each run of points that follow each other inside the cut circle: what `DELETE trips/{uuid}/points?ranges=` is told (R21).
 * The pairs speak in `seq`, which is not the index when a stretch was deleted before.
 * An uncertain cut withholds an upload but must never authorize a deletion. Return null to stop cleanup.
 */
export function stretchesInside(track: SeqTrack, zone: Zone, distance: Metres): Array<[number, number]> | null {
    const circle = checkedCut(zone);
    if (!circle) return null;
    const ranges: Array<[number, number]> = [];
    let from: number | null = null;
    for (let i = 0; i < track.seq.length; i++) {
        const metres = distance(circle, { lat: track.lat[i]!, lon: track.lon[i]! });
        if (!finite(metres) || metres < 0) return null;
        const cut = metres <= circle.radius;
        if (cut && from === null) from = track.seq[i]!;
        if (!cut && from !== null) {
            ranges.push([from, track.seq[i - 1]!]);
            from = null;
        }
    }
    if (from !== null) ranges.push([from, track.seq[track.seq.length - 1]!]);
    return ranges;
}
