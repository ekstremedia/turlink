// Where the fixes of a track lie on the trimmer's slider, and the profile drawn behind it. The slider runs over time, because
// a drive home is most of the kilometres and little of the time; over distance for a track without times.
//
// Only positions on a screen are worked out here. Every number the trimmer shows is the core's (`record/trim.ts`).
import { PROFILE_HEIGHT, PROFILE_WIDTH } from './profile';
import type { TrimFix } from './trim';

/** Each fix's place on the slider. */
export interface TrimAxis {
    /**
     * What `at` counts: milliseconds from the first timed fix, metres along the track, or (a track that neither lasts nor
     * moves) the fix's number.
     */
    by: 'time' | 'distance' | 'index';
    /** One per fix, never going back. */
    at: Float64Array;
    /** `at` of the last fix: the slider's `max`. */
    total: number;
}

/** The profile's paths, in the box `record/profile.ts` names. */
export interface TrimProfile {
    /** Speed where the track has times, else height; `null` when it has nothing to draw. */
    of: 'speed' | 'height' | null;
    line: string;
    area: string;
}

/** Metres in a degree of latitude; a leg is short enough to be measured flat. */
const METRES_PER_DEGREE = 111_195;
/** The most points of the profile: about one to a pixel of the slider. */
const COLUMNS = 300;
/** The speed (m/s) that fills the profile at least, so that a walk's noise is not stretched over the box. */
const SPEED_FLOOR_MS = 3;
/** The climb (m) that fills the profile at least. */
const HEIGHT_FLOOR_M = 10;

/** Metres between two fixes that are joined: nothing across a break. */
function legM(before: TrimFix, fix: TrimFix): number {
    if (fix.gap) return 0;
    const north = (fix.lat - before.lat) * METRES_PER_DEGREE;
    const east = (fix.lon - before.lon) * METRES_PER_DEGREE * Math.cos((fix.lat * Math.PI) / 180);
    return Math.hypot(north, east) || 0;
}

/** `at` of every fix from `step`, the way from the fix before: a step back or an unknown one stands still. */
function added(fixes: readonly TrimFix[], step: (index: number) => number): Float64Array {
    const at = new Float64Array(fixes.length);
    for (let i = 1; i < fixes.length; i++) at[i] = at[i - 1]! + Math.max(0, step(i) || 0);
    return at;
}

export function trimAxis(fixes: readonly TrimFix[]): TrimAxis {
    const last = fixes.length - 1;
    // A fix without a time stands where the last timed one did, and a clock that ran backwards does not move the slider.
    let latest: number | null = null;
    const byTime = added(fixes, (i) => {
        latest = fixes[i - 1]!.t ?? latest;
        const t = fixes[i]!.t;
        return t == null || latest === null ? 0 : t - latest;
    });
    if (byTime[last]! > 0) return { by: 'time', at: byTime, total: byTime[last]! };
    const byDistance = added(fixes, (i) => legM(fixes[i - 1]!, fixes[i]!));
    if (byDistance[last]! > 0) return { by: 'distance', at: byDistance, total: byDistance[last]! };
    return { by: 'index', at: added(fixes, () => 1), total: Math.max(0, last) };
}

/** The fix nearest to `value` on the slider. */
export function nearestFix({ at }: TrimAxis, value: number): number {
    let low = 0;
    let high = at.length - 1;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (at[middle]! < value) low = middle + 1;
        else high = middle;
    }
    return low > 0 && value - at[low - 1]! <= at[low]! - value ? low - 1 : low;
}

/** The speed at a fix as the core reads it: the recorded one, else the leg's distance over its time. */
function speedAt(fixes: readonly TrimFix[], index: number): number | null {
    const fix = fixes[index]!;
    if (fix.gap || index === 0) return null;
    const before = fixes[index - 1]!;
    if (fix.t == null || before.t == null || fix.t <= before.t) return null;
    const recorded = fix.speed;
    return recorded != null && recorded >= 0 && Number.isFinite(recorded)
        ? recorded
        : legM(before, fix) / ((fix.t - before.t) / 1000);
}

/**
 * The profile over the slider. Fixes that fall in one column are one point, their mean; a fix with no value is left out, and
 * the line stops at a break.
 */
export function trimProfile(fixes: readonly TrimFix[], axis: TrimAxis): TrimProfile {
    const of = axis.by === 'time' ? 'speed' : 'height';
    /** The runs of the line: each point as its place (0 to 1) and value. */
    const runs: Array<Array<[number, number]>> = [];
    let run: Array<[number, number]> = [];
    let column = -1;
    let places = 0;
    let values = 0;
    let count = 0;
    const point = () => {
        if (count) run.push([places / count, values / count]);
        places = values = count = 0;
    };
    const stop = () => {
        point();
        if (run.length) runs.push(run);
        run = [];
    };
    for (let i = 0; i < fixes.length; i++) {
        if (fixes[i]!.gap) stop();
        const value = of === 'speed' ? speedAt(fixes, i) : (fixes[i]!.ele ?? null);
        if (value === null || !Number.isFinite(value)) continue;
        const place = axis.total ? axis.at[i]! / axis.total : 0;
        const here = Math.floor(place * (COLUMNS - 1));
        if (here !== column) point();
        column = here;
        places += place;
        values += value;
        count++;
    }
    stop();

    let low = of === 'speed' ? 0 : Infinity;
    let high = -Infinity;
    for (const one of runs) {
        for (const [, value] of one) {
            low = Math.min(low, value);
            high = Math.max(high, value);
        }
    }
    if (high === -Infinity) return { of: null, line: '', area: '' };
    const span = Math.max(of === 'speed' ? SPEED_FLOOR_MS : HEIGHT_FLOOR_M, high - low);
    const round = (value: number) => Math.round(value * 100) / 100;
    // The stroke is 2 px: the lowest value keeps a little room under it and the highest over it.
    const y = (value: number) => round(PROFILE_HEIGHT * (0.94 - (0.86 * (value - low)) / span));
    let line = '';
    let area = '';
    for (const one of runs) {
        const xs = one.map(([place]) => round(place * PROFILE_WIDTH));
        const path = one.map(([, value], i) => `${i ? 'L' : 'M'}${xs[i]} ${y(value)}`).join('');
        line += path;
        area += `${path}L${xs.at(-1)} ${PROFILE_HEIGHT}L${xs[0]} ${PROFILE_HEIGHT}Z`;
    }
    return { of, line, area };
}
