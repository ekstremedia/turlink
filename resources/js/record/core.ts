// The recorder's side of the WebAssembly core: the things `/kart` asks of it besides what `/rediger-kart` does (new
// maths goes into `turlink-core` once, and the web calls it through the module that is already there).
//
//   * `distance(a, b)`: the great-circle metres the saved trip is added up with, so the distance on the bar, the hidden zone's
//     cut and the server's total are measured by one ruler (`tl_distance`);
//   * `ascent(segments, times)`: the ascent of the walk so far, the number the saved trip's totals have for the same fixes
//     (smoothed heights, 3 m threshold, each segment alone: R36 and R48, `tl_ascent`), and of a route walked there and
//     back as the server counts it; `smoothHeights` gives those heights;
//   * `gpx(name, fixes)`: a walk's originals as a GPX file, written by the writer `/rediger-kart` exports with
//     (`tl_recorded_gpx`);
//   * `follow(route)` and `distanceToLine(route, place)`: the nearest point of a line, what of it has been walked, the ways to
//     its ends and to a goal, and the off-route rule of R27 (`tl_follow_start`, `_fix`, `_goal`, `_walked`, `_closed`,
//     `tl_distance_to_line`), for Follow and for the finder's "Nearby". `followLines(lines)` is the same of a route that branches
//     or lies in loose parts, which has no ends, no way along it and no goal.
//
// This file and the module are fetched when one of these is needed, or a little ahead of it, and never with the page
// (`record/session.ts`). One instance serves the page until it breaks down: then the next need of it makes another. It sees bytes
// in memory and nothing else: the walk does not leave the device here.
//
// Trimming a saved trip is `record/trim.ts`, a module of its own, so that `/kart` does not load it up front.
import type { Fix, Metres } from './types';

/** A route as the map holds it: segments of `[lon, lat]`, the order a GeoJSON line has. */
export type RouteLines = ReadonlyArray<ReadonlyArray<readonly [number, number]>>;

/** Where somebody wants to go on a route: an end of it, or the place on it nearest a press on the map. */
export type GoalChoice = 'start' | 'end' | { lat: number; lon: number };

/** How it stands with the goal (`turlink_core::guide::ToGoal`). */
export interface ToGoal {
    /** Metres along the route to it. */
    leftM: number;
    /** Where on the route it is, in metres along it, and its place. */
    atM: number;
    lat: number;
    lon: number;
    /** It lies on along the route, and not back. */
    forwards: boolean;
    /** This fix reached it: it is gone after this. */
    reached: boolean;
}

/** A place on the route, and how far along it that is. */
export interface AlongRoute {
    alongM: number;
    lat: number;
    lon: number;
}

/** Where a walked stretch begins or ends: on which of the lines that were given, from 0, and how far along that one. */
export interface WalkedEnd extends AlongRoute {
    line: number;
}

/** What one fix says of any route, a line or lines (R27). */
interface NearRoute {
    /** Metres to the nearest point of the whole route, and its place: what the bar says, and where its arrow points. */
    awayM: number;
    nearest: { lat: number; lon: number };
    /** More than 50 m from it in two fixes in a row, and not back within 40 m: what the bar says and what is warned about. */
    off: boolean;
    /** This fix took somebody who was on the route off it. */
    strayed: boolean;
    /** This fix brought them back. */
    returned: boolean;
    /** How many stretches of it have been walked (`Following.walked`). */
    stretches: number;
}

/** What a route of lines has nothing of, because they have no order: `null`, so that nobody shows one by mistake. */
const NO_ORDER = { alongM: null, leftM: null, toStartM: null, toEndM: null, goal: null } as const;

/** What one fix says of a route that is followed as the lines it is made of (`turlink_core::ways::Seen`). */
export type LinesStatus = NearRoute & typeof NO_ORDER;

/** What one fix says of the walk of a route that is one line (`turlink_core::guide::Told`). */
export interface FollowStatus extends NearRoute {
    /** Metres along the route to each of its ends: to the end of a closed one a whole round from home, whichever way. */
    toStartM: number;
    toEndM: number;
    goal: ToGoal | null;
    /** Metres of the route from where on it the walk is told to be, to its end. */
    leftM: number;
    /** Metres from the fix to the route. */
    offsetM: number;
    /** Metres along the route to that place. */
    alongM: number;
    /** More than 50 m off for two fixes in a row, and not yet back: the note is up. */
    offRoute: boolean;
    /** This fix made `offRoute` true: one vibration. */
    wentOff: boolean;
    /** This fix made it false again. */
    backOn: boolean;
    /** At the end, having walked. It goes again when they walk on along the route. The web tells nobody of it. */
    arrived: boolean;
    /** This fix arrived. It can come again after an arrival that fell. */
    justArrived: boolean;
}

/** A route being followed. The module follows one at a time: another that starts lets this one go, one that cannot does not. */
export interface Following<Status = FollowStatus> {
    /** The route's length in metres. Of lines all of them together, which is no distance to walk. */
    lengthM: number;
    /** A loop or an out-and-back: its two ends are one place. */
    closed: boolean;
    /** The next fix of the walk. `null` once the route is over (`live`), and for a place that is not two numbers. */
    fix(lat: number, lon: number): Status | null;
    /**
     * Chooses a goal, or none, and says how it stands with it from the last fix; `null` before the first, when it is chosen all
     * the same, and always for a route of lines, which can have none.
     */
    aim(goal: GoalChoice | null): Status | null;
    /** What of the route has been walked, whichever way: where each stretch begins and ends, in order along its line. */
    walked(): Array<[WalkedEnd, WalkedEnd]>;
    /** Whether fixes are still answered: `false` once another route follows, `stop` was called or the module broke down. */
    live(): boolean;
    /** Stops following: the module lets the route go. */
    stop(): void;
}

/** One number for each fix, segment by segment; `null` or `undefined` where there is none. */
export type Runs = ReadonlyArray<ReadonlyArray<number | null | undefined>>;

/** What the page asks of the core. */
export interface RecordCore {
    distance: Metres;
    /**
     * The core's ascent in metres of heights in runs, a run being one unbroken segment of the walk (a pause or a break starts
     * another) and `null` or `undefined` a fix with no height; `null` when no run has two heights. `times` are the same
     * fixes' times in milliseconds: without them a run is measured as a planned line is (R48), which is not what the server
     * stores for a recording. `returning` is a route walked there and back the same way: the way home climbs what the way
     * out descends. Never throws.
     */
    ascent(segments: Runs, times?: Runs, returning?: boolean): number | null;
    /**
     * The heights to show for the same fixes (R48), run by run, `null` where a fix has none; `null` when the module cannot
     * be trusted. Never throws.
     */
    smoothHeights(segments: Runs, times?: Runs): Array<Array<number | null>> | null;
    /** The GPX file of a walk's originals, or `null` when the module refuses it. Never throws. */
    gpx(name: string | null, fixes: readonly Fix[]): Uint8Array | null;
    /**
     * Starts following a route (R27); `null` for a line with no length or a place that is no number, and the route followed
     * before goes on. `null` too when the module is not trusted: then none does (`Following.live`). Never throws.
     */
    follow(route: RouteLines): Following | null;
    /**
     * Starts following a route as the lines it is made of, one that branches or lies in loose parts: how near it is, whether they
     * are on it, and what of which line has been walked. Their order means nothing. Otherwise as `follow`, and
     * `null` for a line of no places.
     */
    followLines(lines: RouteLines): Following<LinesStatus> | null;
    /**
     * Metres from `place` to the nearest point of the line, not to its start; `null` for a line with no length. The finder's
     * "Nearby" orders by it. Never throws.
     */
    distanceToLine(route: RouteLines, place: { lat: number; lon: number }): number | null;
    /**
     * The module trapped: its memory is in an unknown state, and it gives no more than distances. Whoever has it asks for another
     * (`recordCore`).
     */
    broken(): boolean;
}

/** What the module exports for this (`crates/turlink-wasm/src/lib.rs`). */
interface Exports {
    memory: WebAssembly.Memory;
    tl_alloc(length: number): number;
    tl_distance(latA: number, lonA: number, latB: number, lonB: number): number;
    tl_ascent(pointer: number, length: number, returning: number): number;
    tl_smooth_heights(pointer: number, length: number): number;
    tl_recorded_gpx(pointer: number, length: number, nameLength: number): number;
    tl_recorded_output(): number;
    tl_release_output(): void;
    tl_follow_start(pointer: number, length: number, how: number): number;
    tl_follow_fix(lat: number, lon: number): number;
    tl_follow_goal(kind: number, lat: number, lon: number): number;
    tl_follow_walked(): number;
    tl_follow_closed(): number;
    tl_distance_to_line(pointer: number, length: number, lat: number, lon: number): number;
}

const NEEDED = [
    'tl_alloc',
    'tl_distance',
    'tl_ascent',
    'tl_smooth_heights',
    'tl_recorded_gpx',
    'tl_recorded_output',
    'tl_release_output',
    'tl_follow_start',
    'tl_follow_fix',
    'tl_follow_goal',
    'tl_follow_walked',
    'tl_follow_closed',
    'tl_distance_to_line',
] as const;

/** Bytes a place takes in `tl_follow_start`'s input: its latitude, longitude and 1 when it starts a segment. */
const ROUTE_BYTES = 24;

/** How `tl_follow_start` is to follow a route: as one line, or as its lines. */
const AS_ONE = 0;
const AS_LINES = 1;

/**
 * How many numbers a stretch of `tl_follow_walked` is: its line, then the metres along it, latitude and longitude of both ends.
 */
const WALKED_NUMBERS = 7;

/**
 * How many numbers an answer of following is, and the bit each event has in the fourth (`follow_answer` in
 * `crates/turlink-wasm/src/lib.rs`).
 */
const FOLLOW_NUMBERS = 14;
const FOLLOW_BITS = {
    offRoute: 1,
    wentOff: 2,
    backOn: 4,
    arrived: 8,
    justArrived: 16,
    forwards: 32,
    reached: 64,
    off: 128,
    strayed: 256,
    returned: 512,
} as const;

/** The input of `tl_follow_start`: each place as three little-endian doubles, segments end to end. */
export function packRoute(route: RouteLines): Uint8Array {
    const bytes = new Uint8Array(route.reduce((sum, segment) => sum + segment.length, 0) * ROUTE_BYTES);
    const view = new DataView(bytes.buffer);
    let at = 0;
    for (const segment of route) {
        segment.forEach(([lon, lat], i) => {
            view.setFloat64(at, lat, true);
            view.setFloat64(at + 8, lon, true);
            view.setFloat64(at + 16, i === 0 ? 1 : 0, true);
            at += ROUTE_BYTES;
        });
    }
    return bytes;
}

/** Bytes a fix takes in `tl_recorded_gpx`'s input: five little-endian doubles. */
const FIX_BYTES = 40;
/** Bytes a fix takes in `tl_ascent`'s input: its height and time (NaN for none) and 1 when it starts a segment. */
const HEIGHT_BYTES = 24;

/** The input of `tl_ascent` and `tl_smooth_heights`: little-endian doubles for each fix, segments end to end. */
function packHeights(segments: Runs, times?: Runs): Uint8Array {
    const bytes = new Uint8Array(segments.reduce((sum, segment) => sum + segment.length, 0) * HEIGHT_BYTES);
    const view = new DataView(bytes.buffer);
    let at = 0;
    segments.forEach((segment, run) => {
        segment.forEach((height, i) => {
            view.setFloat64(at, height ?? NaN, true);
            view.setFloat64(at + 8, times?.[run]?.[i] ?? NaN, true);
            view.setFloat64(at + 16, i === 0 ? 1 : 0, true);
            at += HEIGHT_BYTES;
        });
    });
    return bytes;
}

/**
 * The input of `tl_recorded_gpx`: the name's UTF-8 bytes, then each fix as `lat, lon, ele` (NaN for none), `time_ms` and
 * `new_segment` (1 after a restart of the recording, 0 otherwise).
 */
export function packFixes(name: string | null, fixes: readonly Fix[]): { bytes: Uint8Array; nameLength: number } {
    const label = new TextEncoder().encode(name ?? '');
    const bytes = new Uint8Array(label.length + fixes.length * FIX_BYTES);
    bytes.set(label);
    const view = new DataView(bytes.buffer);
    fixes.forEach((fix, i) => {
        const at = label.length + i * FIX_BYTES;
        for (const [k, value] of [fix.lat, fix.lon, fix.ele ?? NaN, fix.t, fix.gap ? 1 : 0].entries()) {
            view.setFloat64(at + k * 8, value, true);
        }
    });
    return { bytes, nameLength: label.length };
}

/** Starts the compiled module. Rejects when it is not the core this page was built for. */
export async function createRecordCore(module: WebAssembly.Module): Promise<RecordCore> {
    const exports = (await WebAssembly.instantiate(module, {})).exports;
    if (
        !(exports.memory instanceof WebAssembly.Memory) ||
        !NEEDED.every((name) => typeof exports[name] === 'function')
    ) {
        throw new Error('the core has no distance, ascent and recorded-walk functions');
    }
    const core = exports as unknown as Exports;
    let trapped = false;
    /** Which route the module follows: a `Following` that is not this one is over. */
    let following = 0;
    /** Bytes into the module's memory, for a function that takes them over. `>>> 0`: a 32-bit pointer must never be negative. */
    const give = (bytes: Uint8Array) => {
        const pointer = core.tl_alloc(bytes.length) >>> 0;
        new Uint8Array(core.memory.buffer, pointer, bytes.length).set(bytes);
        return pointer;
    };

    /** Starts following. What the two ways of it say of a fix differs, and `read` is what tells it from the module's numbers. */
    function start<Status>(
        route: RouteLines,
        how: number,
        read: (near: NearRoute, at: (i: number) => number, has: (bit: number) => boolean) => Status,
    ): Following<Status> | null {
        if (trapped) return null;
        // A route with no stretch of two places has no length: say so before the module is asked, because an empty one is how
        // following is ended.
        if (!route.some((segment) => segment.length >= 2)) return null;
        try {
            const bytes = packRoute(route);
            const lengthM = core.tl_follow_start(give(bytes), bytes.length, how);
            // The module kept the route it had.
            if (!(lengthM > 0)) return null;
            const mine = ++following;
            const live = () => !trapped && mine === following;
            let stretches = 0;
            /** What an answer of the module's says, wherever it came from. */
            const told = (ask: () => number): Status | null => {
                try {
                    const answer = ask() >>> 0;
                    if (answer === 0) return null;
                    const numbers = new Float64Array(core.memory.buffer, answer, FOLLOW_NUMBERS);
                    const at = (i: number) => numbers[i]!;
                    const has = (bit: number) => (at(3) & bit) !== 0;
                    stretches = at(13);
                    const near = {
                        awayM: at(4),
                        nearest: { lat: at(5), lon: at(6) },
                        off: has(FOLLOW_BITS.off),
                        strayed: has(FOLLOW_BITS.strayed),
                        returned: has(FOLLOW_BITS.returned),
                        stretches,
                    };
                    return read(near, at, has);
                } catch {
                    trapped = true;
                    return null;
                }
            };
            return {
                lengthM,
                closed: core.tl_follow_closed() === 1,
                live,
                aim(goal) {
                    if (!live()) return null;
                    const place = typeof goal === 'object' ? goal : null;
                    const kind = goal === null ? 0 : place ? 3 : goal === 'start' ? 1 : 2;
                    return told(() => core.tl_follow_goal(kind, place?.lat ?? 0, place?.lon ?? 0));
                },
                walked() {
                    if (!live() || stretches === 0) return [];
                    try {
                        // Asked before the buffer is read: the list can make the memory grow, and
                        // the buffer before that is empty.
                        const answer = core.tl_follow_walked() >>> 0;
                        const numbers = new Float64Array(core.memory.buffer, answer, stretches * WALKED_NUMBERS);
                        return Array.from({ length: stretches }, (_, i) => {
                            const at = i * WALKED_NUMBERS;
                            const end = (from: number): WalkedEnd => ({
                                line: numbers[at]!,
                                alongM: numbers[from]!,
                                lat: numbers[from + 1]!,
                                lon: numbers[from + 2]!,
                            });
                            return [end(at + 1), end(at + 4)];
                        });
                    } catch {
                        trapped = true;
                        return [];
                    }
                },
                fix(lat, lon) {
                    // A place that is not two numbers is near nothing: the module would break down over it.
                    if (!live() || !Number.isFinite(lat + lon)) return null;
                    return told(() => core.tl_follow_fix(lat, lon));
                },
                stop() {
                    if (!live()) return;
                    following++;
                    try {
                        core.tl_follow_start(give(new Uint8Array(0)), 0, AS_ONE);
                    } catch {
                        trapped = true;
                    }
                },
            };
        } catch {
            trapped = true;
            return null;
        }
    }

    return {
        follow: (route) =>
            start(route, AS_ONE, (near, at, has): FollowStatus => ({
                ...near,
                leftM: at(0),
                offsetM: at(1),
                alongM: at(2),
                offRoute: has(FOLLOW_BITS.offRoute),
                wentOff: has(FOLLOW_BITS.wentOff),
                backOn: has(FOLLOW_BITS.backOn),
                arrived: has(FOLLOW_BITS.arrived),
                justArrived: has(FOLLOW_BITS.justArrived),
                toStartM: at(7),
                toEndM: at(8),
                goal: Number.isNaN(at(9))
                    ? null
                    : {
                          leftM: at(9),
                          atM: at(10),
                          lat: at(11),
                          lon: at(12),
                          forwards: has(FOLLOW_BITS.forwards),
                          reached: has(FOLLOW_BITS.reached),
                      },
            })),
        followLines(lines) {
            // A line of no places is no bytes: the module would give its number to the next one.
            if (!lines.every((line) => line.length)) return null;
            return start(lines, AS_LINES, (near) => ({ ...near, ...NO_ORDER }));
        },
        distanceToLine(route, place) {
            if (trapped) return null;
            try {
                const bytes = packRoute(route);
                const metres = core.tl_distance_to_line(give(bytes), bytes.length, place.lat, place.lon);
                return Number.isNaN(metres) ? null : metres;
            } catch {
                trapped = true;
                return null;
            }
        },
        broken: () => trapped,
        distance: (a, b) => core.tl_distance(a.lat, a.lon, b.lat, b.lon),
        smoothHeights(segments, times) {
            if (trapped) return null;
            try {
                const bytes = packHeights(segments, times);
                const pointer = core.tl_alloc(bytes.length) >>> 0;
                new Uint8Array(core.memory.buffer, pointer, bytes.length).set(bytes);
                const at = core.tl_smooth_heights(pointer, bytes.length) >>> 0;
                if (at === 0) return null;
                const all = new Float64Array(core.memory.buffer, at, bytes.length / HEIGHT_BYTES);
                let next = 0;
                return segments.map((segment) =>
                    segment.map(() => {
                        const height = all[next++];
                        return Number.isNaN(height) ? null : height;
                    }),
                );
            } catch {
                trapped = true;
                return null;
            }
        },
        ascent(segments, times, returning) {
            if (trapped) return null;
            try {
                const bytes = packHeights(segments, times);
                // `>>> 0`: a pointer of the 32-bit module arrives signed and must never be negative.
                const pointer = core.tl_alloc(bytes.length) >>> 0;
                new Uint8Array(core.memory.buffer, pointer, bytes.length).set(bytes);
                const ascent = core.tl_ascent(pointer, bytes.length, returning ? 1 : 0);
                return Number.isNaN(ascent) ? null : ascent;
            } catch {
                // A trap: as for a file, the instance's memory is not trusted again and the number is a dash. The ruler needs
                // no memory of its own and goes on.
                trapped = true;
                return null;
            }
        },
        gpx(name, fixes) {
            // A walk with no fix has no file to give.
            if (fixes.length === 0 || trapped) return null;
            try {
                const { bytes, nameLength } = packFixes(name, fixes);
                // `>>> 0`: a pointer or length of the 32-bit module arrives signed and must never be negative.
                const pointer = core.tl_alloc(bytes.length) >>> 0;
                new Uint8Array(core.memory.buffer, pointer, bytes.length).set(bytes);
                const length = core.tl_recorded_gpx(pointer, bytes.length, nameLength) >>> 0;
                if (length === 0) return null;
                const written = new Uint8Array(core.memory.buffer, core.tl_recorded_output() >>> 0, length).slice();
                core.tl_release_output();
                return written;
            } catch {
                // A trap (memory ran out): the instance is not used for a file again (`trapped`), and the person sees "could
                // not export". The ruler needs no memory of its own and goes on.
                trapped = true;
                return null;
            }
        },
    };
}

let loading: Promise<RecordCore> | null = null;

/**
 * The page's core, fetched on the first call and kept. A failed load is not kept: the next call tries again, so a flaky
 * network when recording starts does not leave the page without it for good. One that has broken down is not kept either: another
 * is made of the module that is here already.
 */
export async function recordCore(url?: string, fetchBytes: typeof fetch = fetch): Promise<RecordCore> {
    const had = loading;
    if (had && (await had).broken() && had === loading) loading = null;
    // The loader and the module's address are imported when asked for: a static import would put the module's name in the
    // JavaScript the page loads first, which the bundle test (`tests/bundle/gpx.test.mjs`) forbids.
    loading ??= Promise.all([import('../gpx/core'), url ? null : import('../gpx/core-url')])
        .then(([{ keptCore }, built]) => keptCore(url ?? built!.coreUrl, fetchBytes))
        .then(createRecordCore)
        .catch((error) => {
            loading = null;
            throw error;
        });
    return loading;
}
