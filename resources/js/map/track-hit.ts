// Which of My tracks' lines the pointer or a press is on (R41). The lines are one GeoJSON source (one feature, so that the map
// draws them in one go and a fit frames them), which cannot tell which trip was hit; so the map keeps the owner of each line
// beside them and asks here, in screen pixels, the way a finger reaches. Kept apart from the map to be tested without a browser.
//
// It is asked once a frame while the pointer moves, of hundreds of trips of thousands of places. So the map says which part of
// the ground is within reach (`Near`): a stretch of 32 whose box lies outside is passed over at once, and only what is left is
// put on the screen, a place at a time that is far enough from the last to be told from it.
import { SHARE_PX } from './pointing';

/** How near a press must be to a line, in pixels: a finger's reach on a 3.5 px line, a little under the 44 px target. */
export const TRACK_HIT_PX = 14;

type Point = { x: number; y: number };
type Place = [number, number];

/** The ground within reach, in degrees, and how close two places of a line may be for one of them to be passed over. */
export interface Near {
    west: number;
    south: number;
    east: number;
    north: number;
    stepLon: number;
    stepLat: number;
}

/** The stretches that share one box. */
const CHUNK = 32;
/** `[west, south, east, north]` of every chunk of a line, made once: a line is not changed, only replaced. */
const boxes = new WeakMap<ReadonlyArray<Place>, number[]>();

function boxesOf(line: ReadonlyArray<Place>): number[] {
    let made = boxes.get(line);
    if (made) return made;
    boxes.set(line, (made = []));
    for (let start = 0; start === 0 || start < line.length - 1; start += CHUNK) {
        // Plain reads and comparisons: the first look makes the boxes of every line, and must not be long for it.
        let west = Infinity;
        let south = Infinity;
        let east = -Infinity;
        let north = -Infinity;
        const end = Math.min(line.length - 1, start + CHUNK);
        for (let i = start; i <= end; i++) {
            const place = line[i]!;
            const lon = place[0];
            const lat = place[1];
            if (lon < west) west = lon;
            if (lon > east) east = lon;
            if (lat < south) south = lat;
            if (lat > north) north = lat;
        }
        made.push(west, south, east, north);
    }
    return made;
}

/**
 * Makes the boxes of the lines from `from` on, ahead of the look that needs them, for about `ms` at a time: of 600,000
 * places they are longer in the making than a look may take. Returns the line to go on from, `lines.length` when all are made.
 */
export function boxAhead(lines: ReadonlyArray<ReadonlyArray<Place>>, from: number, ms = 8): number {
    const until = performance.now() + ms;
    let next = from;
    while (next < lines.length && performance.now() < until) boxesOf(lines[next++]!);
    return next;
}

/** Whether the box round two places lies wholly to one side of what is within reach. */
const outside = (near: Near, a: Place, b: Place) =>
    (a[0] < near.west && b[0] < near.west) ||
    (a[0] > near.east && b[0] > near.east) ||
    (a[1] < near.south && b[1] < near.south) ||
    (a[1] > near.north && b[1] > near.north);

/** The squared distance from `p` to the stretch `a` to `b`: to its nearest point, which may be an end. */
function distanceSquared(p: Point, a: Point, b: Point): number {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const length = dx * dx + dy * dy;
    const along = length === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / length));
    const x = a.x + along * dx - p.x;
    const y = a.y + along * dy - p.y;
    return x * x + y * y;
}

/** The squared distance from `press` to a line, or `Infinity` when none of it is within reach. */
function toLine(
    line: ReadonlyArray<Place>,
    press: Point,
    project: (place: Place) => Point,
    near: Near | undefined,
): number {
    const last = line.length - 1;
    if (last < 0) return Infinity;
    const chunks = near ? boxesOf(line) : null;
    let best = Infinity;
    for (let start = 0; start === 0 || start < last; start += CHUNK) {
        if (near && chunks) {
            const at = (start / CHUNK) * 4;
            if (
                chunks[at]! > near.east ||
                chunks[at + 2]! < near.west ||
                chunks[at + 1]! > near.north ||
                chunks[at + 3]! < near.south
            )
                continue;
        }
        const end = Math.min(last, start + CHUNK);
        let from = line[start]!;
        let drawn: Point | null = null;
        // A line of one place is a point: its one stretch is from the place to itself.
        for (let i = last === 0 ? 0 : start + 1; i <= end; i++) {
            const to = line[i]!;
            if (near && i < end && Math.abs(to[0] - from[0]) < near.stepLon && Math.abs(to[1] - from[1]) < near.stepLat)
                continue;
            if (near && outside(near, from, to)) drawn = null;
            else {
                const a: Point = drawn ?? project(from);
                drawn = project(to);
                best = Math.min(best, distanceSquared(press, a, drawn));
            }
            from = to;
        }
    }
    return best;
}

/**
 * The owner (`owners[i]` for `lines[i]`) of the line nearest to `press` within [`TRACK_HIT_PX`], or `null` for none. `project`
 * turns a `[lon, lat]` into the pixels of the same screen as `press`. A line with no owner (the lists differ in length) is not
 * hit. `keep` is the trip that is in front: it stays until another is clearly nearer, so that two walks along one path do not
 * take turns under a still hand. On a press, `hits` collects every distinct walk within reach.
 */
export function trackAt(
    lines: ReadonlyArray<ReadonlyArray<Place>>,
    owners: ReadonlyArray<string>,
    press: Point,
    project: (place: Place) => Point,
    {
        near,
        keep,
        hits,
        distances,
        radius = TRACK_HIT_PX,
    }: {
        near?: Near;
        keep?: string | null;
        hits?: Set<string>;
        distances?: Map<string, number>;
        radius?: number;
    } = {},
): string | null {
    const reach = radius * radius;
    let best: string | null = null;
    let nearest = Infinity;
    let kept = Infinity;
    lines.forEach((line, i) => {
        const owner = owners[i];
        if (owner === undefined) return;
        const squared = toLine(line, press, project, near);
        if (hits && squared <= reach) hits.add(owner);
        if (distances && squared <= reach)
            distances.set(owner, Math.min(distances.get(owner) ?? Infinity, Math.sqrt(squared)));
        if (owner === keep) kept = Math.min(kept, squared);
        if (squared <= nearest) {
            nearest = squared;
            best = owner;
        }
    });
    if (keep && kept <= reach && Math.sqrt(kept) - Math.sqrt(nearest) < SHARE_PX) return keep;
    return nearest <= reach ? best : null;
}
