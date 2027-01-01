// What `GET /api/radar` answers (`docs/app-api.md`, "The radar"; R54) and where its pictures lie: every picture is the whole of
// mainland Norway in Web Mercator, so a place is a pixel, and what is on the screen is a part of one. NOTHING UNKNOWN IS CALLED
// DRY: a pixel the radar does not see, and everything outside the pictures, is `unseen`.
import type { Box } from '../trips/geometry';

export type State = 'ok' | 'old' | 'unavailable';

/** One picture: when it is from, and its address. */
export interface Picture {
    at: number;
    url: string;
}

/** A Norwegian radar that is out. Without `at` nobody knows where it stands. */
export interface Out {
    name: string;
    at?: [number, number];
}

export interface List {
    state: State;
    /** Oldest first. */
    pictures: Picture[];
    /** `[west, south, east, north]` of every picture. */
    bounds: [number, number, number, number];
    /** When it is worth asking again. */
    next: number;
    out: Out[];
}

const MINUTE = 60_000;
/**
 * The newest picture is old, and then no picture of now at all, when it is from longer ago than this (the server's own limits).
 */
const OLD_MS = 20 * MINUTE;
const GONE_MS = 40 * MINUTE;
/** How far a radar sees rain. */
const REACH_KM = 240;
/** What is near the middle of the map: the switch in the forecast panel goes by it. */
const NEAR_KM = 60;
/** Kilometres in a degree of latitude. */
const DEGREE_KM = 111.2;
const RAD = Math.PI / 180;

/** The body as an answer, or `null` when it is not one. */
export function parseList(body: unknown): List | null {
    const answer = body as {
        state?: State;
        pictures?: Array<{ time: string; url: string }>;
        bounds?: number[];
        next?: string;
        out?: Out[];
    } | null;
    const next = Date.parse(answer?.next ?? '');
    if (!['ok', 'old', 'unavailable'].includes(answer?.state ?? '') || Number.isNaN(next)) return null;
    if (answer!.bounds?.length !== 4 || !answer!.bounds.every(Number.isFinite)) return null;
    return {
        state: answer!.state!,
        pictures: (answer!.pictures ?? [])
            .map(({ time, url }) => ({ at: Date.parse(time), url }))
            .filter(({ at }) => !Number.isNaN(at)),
        bounds: answer!.bounds as List['bounds'],
        next,
        out: answer!.out ?? [],
    };
}

/** How new a list is at `now`: what the server said of it, or worse when time has gone since. */
export function stateOf({ pictures, state }: List, now: number): State {
    const newest = pictures.at(-1);
    if (!newest || now - newest.at > GONE_MS) return 'unavailable';
    return now - newest.at > OLD_MS ? 'old' : state;
}

/** A part of a picture, in its pixels. */
export interface Part {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Mercator's y of a latitude, and back. */
const mercator = (lat: number) => Math.asinh(Math.tan(lat * RAD));
const latitude = (y: number) => Math.atan(Math.sinh(y)) / RAD;

/** The pixels of a picture `width` by `height` over `bounds`. */
export function grid([west, south, east, north]: List['bounds'], width: number, height: number) {
    const top = mercator(north);
    const bottom = mercator(south);
    const x = (lon: number) => ((lon - west) / (east - west)) * width;
    const y = (lat: number) => ((top - mercator(lat)) / (top - bottom)) * height;
    return {
        width,
        height,
        /** The whole pixels `box` touches, and `more` of its own size on each side; `null` where the pictures do not reach. */
        part(box: Box, more = 0): Part | null {
            const [left, right, up, down] = [x(box.west), x(box.east), y(box.north), y(box.south)];
            const [wide, high] = [(right - left) * more, (down - up) * more];
            const from = [Math.max(0, Math.floor(left - wide)), Math.max(0, Math.floor(up - high))] as const;
            const to = [Math.min(width, Math.ceil(right + wide)), Math.min(height, Math.ceil(down + high))] as const;
            if (to[0] <= from[0] || to[1] <= from[1]) return null;
            return { x: from[0], y: from[1], width: to[0] - from[0], height: to[1] - from[1] };
        },
        /** The pixel a place is in, which may be outside the picture. */
        at: (place: { lon: number; lat: number }) => ({ x: Math.floor(x(place.lon)), y: Math.floor(y(place.lat)) }),
        /** Whether `box` reaches outside the pictures. */
        leaves: (box: Box) => box.west < west || box.south < south || box.east > east || box.north > north,
        /** The corners of a part, from its upper left and with the clock, as MapLibre asks for them. */
        corners(part: Part): [[number, number], [number, number], [number, number], [number, number]] {
            const lon = (at: number) => west + (at / width) * (east - west);
            const lat = (at: number) => latitude(top - (at / height) * (top - bottom));
            const [l, r] = [lon(part.x), lon(part.x + part.width)];
            const [u, d] = [lat(part.y), lat(part.y + part.height)];
            return [
                [l, u],
                [r, u],
                [r, d],
                [l, d],
            ];
        },
    };
}
export type Grid = ReturnType<typeof grid>;

/** Whether all of `inner` is in `outer`. */
export const holds = (outer: Part, inner: Part) =>
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height;

/** The box around `box` and all that is near `middle`. */
export function withNear(box: Box, middle: { lat: number; lon: number }): Box {
    const high = NEAR_KM / DEGREE_KM;
    const wide = high / Math.cos(middle.lat * RAD);
    return {
        west: Math.min(box.west, middle.lon - wide),
        south: Math.min(box.south, middle.lat - high),
        east: Math.max(box.east, middle.lon + wide),
        north: Math.max(box.north, middle.lat + high),
    };
}

/** The radars that are out and would have seen some of `box`. */
export function outIn(out: Out[], box: Box): Out[] {
    const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);
    return out.filter(({ at }) => {
        if (!at) return true;
        const [lon, lat] = [clamp(at[0], box.west, box.east), clamp(at[1], box.south, box.north)];
        const high = (lat - at[1]) * DEGREE_KM;
        const wide = (lon - at[0]) * DEGREE_KM * Math.cos(((lat + at[1]) / 2) * RAD);
        return Math.hypot(high, wide) <= REACH_KM;
    });
}

/** What a picture says of what the map shows. */
export interface Seen {
    /** Precipitation in view, and in view or near the middle. */
    wet: boolean;
    near: boolean;
    /** The heaviest in view: 1 light, 2 moderate, 3 heavy, and 0 for none. */
    heaviest: number;
    /** Something in view is not seen, or nobody knows whether it is. */
    blind: boolean;
    /** Something in view is known not to be seen. */
    unseen: boolean;
    /** Neither the middle of the map nor anything close to it is seen. */
    middle: boolean;
}

/**
 * What is not seen is known by blocks of 5 km (`bin/radar-mask.mjs`), so a place on the edge of one may be seen all the same: the
 * middle counts as unseen when this many pixels to every side of it are.
 */
const EDGE = 3;
/**
 * The opacity of a pixel tells what it is: nothing at all is dry, the veil is light, and precipitation is strong. One that cannot
 * be told from nothing is outside Norway, where it is not known whether a radar sees: nothing is said of it.
 */
const STRONG = 128;
const UNKNOWN = 1;
/** From which opacity precipitation is moderate and heavy: between the three that `PALETTE` has (`src/support/radar/picture.rs`). */
const MODERATE = 200;
const HEAVY = 225;
const levelOf = (opacity: number) => (opacity < MODERATE ? 1 : opacity < HEAVY ? 2 : 3);

/**
 * Reads `pixels` (red, green, blue and opacity of `part`): what of `view` is wet or not seen, and whether `middle` is. A pixel
 * outside the pictures is not seen.
 */
export function read(
    pixels: Uint8ClampedArray,
    part: Part,
    view: Part | null,
    middle: { x: number; y: number },
    leaves: boolean,
): Seen {
    const seen: Seen = { wet: false, near: false, heaviest: 0, blind: leaves || !view, unseen: false, middle: true };
    const [mx, my] = [middle.x - part.x, middle.y - part.y];
    const at = (x: number, y: number) => pixels[(y * part.width + x) * 4 + 3]!;
    for (let y = 0; y < part.height; y++) {
        const down = y + part.y;
        const row = !!view && down >= view.y && down < view.y + view.height;
        for (let x = 0; x < part.width; x++) {
            const opacity = at(x, y);
            const dim = opacity > 0 && opacity < STRONG;
            if ((!dim || opacity === UNKNOWN) && Math.abs(x - mx) <= EDGE && Math.abs(y - my) <= EDGE)
                seen.middle = false;
            if (!opacity) continue;
            const inView = row && x + part.x >= view.x && x + part.x < view.x + view.width;
            if (!dim) {
                seen.near = true;
                if (inView) seen.heaviest = Math.max(seen.heaviest, levelOf(opacity));
                seen.wet ||= inView;
            } else if (inView) {
                seen.blind = true;
                seen.unseen ||= opacity !== UNKNOWN;
            }
        }
    }
    return seen;
}

/** The size of a PNG, from its first chunk. */
export function sizeOf(png: ArrayBuffer): [number, number] {
    const view = new DataView(png);
    return [view.getUint32(16), view.getUint32(20)];
}

/** The number a PNG's chunk ends with. A palette is short, so no table is made for it. */
function crc(bytes: Uint8Array): number {
    let value = -1;
    for (const byte of bytes) {
        value ^= byte;
        for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
    }
    return ~value >>> 0;
}

/** The place in the palette of what is not seen (`Pixel` in `src/support/radar/picture.rs`). */
const UNSEEN = 4;

/**
 * The same picture with nothing where no radar sees: the grey it has there lay on the map as large pale tiles. Only the palette
 * is written anew, no pixel. As it came where it is not such a picture.
 */
export function bare(png: ArrayBuffer): ArrayBuffer {
    const copy = png.slice(0);
    const view = new DataView(copy);
    const bytes = new Uint8Array(copy);
    // Past the signature: each chunk is its length, its name, its data and its number.
    for (let at = 8; at + 12 <= copy.byteLength;) {
        const length = view.getUint32(at);
        const name = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
        const data = at + 8;
        if (name === 'IDAT') break;
        if (name === 'tRNS' && length > UNSEEN) {
            bytes[data + UNSEEN] = 0;
            view.setUint32(data + length, crc(bytes.subarray(at + 4, data + length)));
        }
        at = data + length + 4;
    }
    return copy;
}
