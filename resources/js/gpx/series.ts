// Which graphs a track has, and what each one's vertical axis spans.
//
// A graph is shown only when the file has the values for it (a track with no times has no speed
// graph, one without a heart-rate sensor no heart-rate graph), and a planned route, which has no times
// and no sensors, gets the height graph alone. The choice of how the speed is read (as a speed or as a
// pace) is the visitor's, so it comes in here as `style` and changes the one graph that depends on it.
//
// The axes are presentation and are decided here, not in the core. One rule needs a word: a GPS spike
// (the example trip has one at 748 m/s) must not squash a whole speed graph flat. The speed axis spans
// up to a little over the 99th percentile of the values, so the spike runs off the top edge as the
// spike it is, instead of making the walk look like a straight line. The pace axis is the same idea from the
// 1st to the 95th percentile, because a pace has a long slow tail of its own. Where a value is cut off, the
// graph marks the edge (`Graph.clipped`), and the readout says the value the graph holds, beyond the axis or
// not. For a recording that is the smoothed one (R48: the core's speeds and heights), so a single bad reading
// is in neither. (Whether to drop a jump from the track is the visitor's decision, taken elsewhere.)
import type { GraphSeries } from './graph';
import { hasHeights, nearestPoint, shownHeights, type Track } from './track';
import type { SpeedStyle } from '../units';

/** Which graph: each is a key under `gpx.graph.` in the texts. */
export type GraphId = 'elevation' | 'speed' | 'pace' | 'heart_rate' | 'cadence' | 'temperature' | 'water_temperature';

/** What the values are measured in, for `units.ts` to write them. */
export type Measure = 'height' | 'speed' | 'pace' | 'heartRate' | 'cadence' | 'temperature';

/** One graph to show. */
export interface GraphSpec {
    id: GraphId;
    measure: Measure;
    series: GraphSeries;
}

/** At most this many values are sorted to find a percentile: enough to place an axis, and a few milliseconds. */
const PERCENTILE_SAMPLE = 20_000;

/** The lowest and highest known value, or null when none is known. (A loop: `Math.min(...list)` fails on 100,000 values.) */
export function rangeOf(values: Float64Array): { low: number; high: number } | null {
    let low = Infinity;
    let high = -Infinity;
    for (const value of values) {
        if (value < low) low = value;
        if (value > high) high = value;
    }
    return low <= high ? { low, high } : null;
}

/** The values at the `fractions` (0 to 1) of the known values in order, from an even sample of them. Null when none is known. */
function percentiles(values: Float64Array, fractions: number[]): number[] | null {
    const stride = Math.max(1, Math.ceil(values.length / PERCENTILE_SAMPLE));
    const sample: number[] = [];
    for (let i = 0; i < values.length; i += stride) if (!Number.isNaN(values[i]!)) sample.push(values[i]!);
    if (sample.length === 0) return null;
    sample.sort((a, b) => a - b);
    return fractions.map((fraction) => sample[Math.min(sample.length - 1, Math.floor(fraction * sample.length))]!);
}

/** An axis around `values` with a margin of a tenth of their span (`flat` each side when they do not vary). */
function around(values: Float64Array, flat: number): { min: number; max: number } | null {
    const range = rangeOf(values);
    if (!range) return null;
    const margin = range.high > range.low ? (range.high - range.low) / 10 : flat;
    return { min: range.low - margin, max: range.high + margin };
}

/** The speed graph, or the pace graph over the same legs. */
function speedSpec(speed: Float64Array, style: SpeedStyle): GraphSpec | null {
    if (style === 'speed') {
        const [high] = percentiles(speed, [0.99]) ?? [];
        if (high === undefined) return null;
        return {
            id: 'speed',
            measure: 'speed',
            series: { values: speed, min: 0, max: high > 0 ? high * 1.1 : 1 },
        };
    }
    // Minutes per kilometre. Standing still (0 m/s) has no pace: a gap, not an infinite number.
    const pace = speed.map((metresPerSecond) => (metresPerSecond > 0 ? 1000 / 60 / metresPerSecond : NaN));
    // The 95th percentile and not the 99th: a pace has no upper limit (a near stop is 60 min/km and more), so
    // its slow tail is long even without a spike. On the example trip the 99th percentile is 56 min/km while a
    // walk is 10-25, and the walk would be squeezed into the top fifth of the graph.
    const [low, high] = percentiles(pace, [0.01, 0.95]) ?? [];
    if (low === undefined || high === undefined) return null;
    const margin = high > low ? (high - low) / 10 : 1;
    return {
        id: 'pace',
        measure: 'pace',
        series: { values: pace, min: Math.max(0, low - margin), max: high + margin, inverted: true },
    };
}

/** The graphs `track` has, in the order they are shown. */
export function graphSpecs(track: Track, style: SpeedStyle): GraphSpec[] {
    const specs: GraphSpec[] = [];
    const shown = shownHeights(track);
    const heights = hasHeights(track) ? around(shown, 5) : null;
    if (heights) specs.push({ id: 'elevation', measure: 'height', series: { values: shown, ...heights, area: true } });

    const speed = track.speed ? speedSpec(track.speed, style) : null;
    if (speed) specs.push(speed);

    const sensors: Array<[GraphId, Measure, Float64Array | null, number]> = [
        ['heart_rate', 'heartRate', track.hr, 5],
        ['cadence', 'cadence', track.cad, 5],
        ['temperature', 'temperature', track.atemp, 1],
        ['water_temperature', 'temperature', track.wtemp, 1],
    ];
    for (const [id, measure, values, flat] of sensors) {
        const axis = values ? around(values, flat) : null;
        if (values && axis) specs.push({ id, measure, series: { values, ...axis } });
    }
    return specs;
}

/** What a graph says at one place of the trip: the point nearest the cursor, how far along it is, and the graph's value there. */
export interface Reading {
    index: number;
    distanceM: number;
    /** NaN where the file has no value at that point: the readout says "unknown" and never writes a zero. */
    value: number;
}

/** The reading of `spec` at `metres` along the trip, or null before there is a cursor. */
export function readingAt(track: Track, spec: GraphSpec, metres: number | null): Reading | null {
    if (metres === null || track.pointCount === 0) return null;
    const index = nearestPoint(track, metres);
    return { index, distanceM: track.distance[index]!, value: spec.series.values[index]! };
}
