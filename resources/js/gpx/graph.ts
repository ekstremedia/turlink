// The graphs' geometry: where each point of the track lands in a graph's drawing, for any value
// recorded along the track (height, speed, heart rate, ...).
//
// Pure functions from a `Track` and one column of its values to numbers and path strings, so a
// component only draws them and the rules (gaps, thinning, axes) are tested without a DOM. The drawing
// is a fixed box, `GRAPH_WIDTH` by `GRAPH_HEIGHT`, that the browser stretches to fit; positions are also
// given as fractions (0 to 1) for the parts drawn in HTML (labels and the cursor), which must not stretch.
//
// What is drawn is presentation, so it lives here and not in the core: thinning a long run to the width
// of the drawing, and where the axes end. The numbers themselves (the speed, the totals) are the core's.
import { MARK_HEIGHT_COMPUTED, type Suggestion, type Track } from './track';

/** The drawing's width in its own units: one column of points per unit of width. */
export const GRAPH_WIDTH = 1000;
/** The drawing's height in its own units; the browser stretches both to the size on screen. */
export const GRAPH_HEIGHT = 200;

/** A tick on an axis: its value and where it sits, as a fraction of the axis (0 first, 1 last). */
export interface Tick {
    value: number;
    at: number;
}

/** One column of values to draw, and what the vertical axis spans. */
export interface GraphSeries {
    /** One value per point of the track; `NaN` where unknown (a gap in the line, never a zero). */
    values: Float64Array;
    /** The lowest and highest value the vertical axis spans. A value outside them runs off the edge and is clipped. */
    min: number;
    max: number;
    /** Larger values are lower down (a pace: the faster, the smaller the number, the higher the line). */
    inverted?: boolean;
    /** Fill the area under the line (the height profile does). */
    area?: boolean;
}

/** Everything a graph draws: path strings, break positions, and the axes' ranges and ticks. */
export interface Graph {
    /** One line (`d` of an SVG path) per unbroken run of points with a value. */
    lines: string[];
    /** The same runs closed down to the bottom, to be filled. Empty unless the series asks for an area. */
    areas: string[];
    /** Where the track breaks between segments, as fractions of the distance. */
    breaks: number[];
    /**
     * Where a value is off the axis and so runs out of the box (a GPS spike, or the slowest legs of a pace):
     * the position along the distance as a fraction, and the edge it leaves by. One for each drawing column
     * and edge at most, drawn as a small mark so the cut line is not mistaken for the whole story.
     */
    clipped: Array<{ at: number; edge: 'top' | 'bottom' }>;
    min: number;
    max: number;
    valueTicks: Tick[];
    distanceTicks: Tick[];
    /** The whole distance in metres: what the horizontal axis spans. */
    distanceM: number;
}

/** A tick step of 1, 2 or 5 times a power of ten, giving about `count` ticks over `span`. */
function niceStep(span: number, count: number): number {
    const rough = span / count;
    const power = 10 ** Math.floor(Math.log10(rough));
    const unit = rough / power;
    return (unit < 1.5 ? 1 : unit < 3.5 ? 2 : unit < 7.5 ? 5 : 10) * power;
}

/** Ticks at multiples of a nice step inside `low..high`, each placed by `place`. */
function ticks(low: number, high: number, count: number, place: (value: number) => number): Tick[] {
    if (!(high > low)) return [];
    const step = niceStep(high - low, count);
    const result: Tick[] = [];
    for (let value = Math.ceil(low / step) * step; value <= high + step * 1e-9; value += step) {
        result.push({ value: Math.round(value * 1e6) / 1e6, at: place(value) });
    }
    return result;
}

/** How far outside the box a point may be drawn: far enough to leave through the edge, near enough to keep the numbers small. */
const OVERSHOOT = 1;

/**
 * The graph of `series` over `track`'s distance.
 *
 * A line is broken wherever the track is: at every segment start, and at every point whose value is
 * unknown. Nothing is drawn across a break, so a gap in the recording reads as a gap. Long runs are
 * thinned to the drawing's width: of the points in one column only the first, the lowest, the highest and
 * the last are kept, in order, so every peak and dip survives.
 */
export function graphOf(track: Track, series: GraphSeries): Graph {
    const { values, min, max, inverted = false, area = false } = series;
    // A track that never moves has no width; a width of 1 m keeps every ratio finite.
    const distanceM = track.totals && track.totals.distanceM > 0 ? track.totals.distanceM : 1;
    const x = (metres: number) => (metres / distanceM) * GRAPH_WIDTH;
    const along = (value: number) => (inverted ? value - min : max - value) / (max - min);
    const y = (value: number) => Math.min(1 + OVERSHOOT, Math.max(-OVERSHOOT, along(value))) * GRAPH_HEIGHT;

    const lines: string[] = [];
    const areas: string[] = [];
    const breaks: number[] = [];
    const clipped: Graph['clipped'] = [];
    const clippedAt = new Set<string>();
    let run: Array<[number, number]> = [];

    const finish = () => {
        if (run.length > 0) {
            const path = run.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)} ${py.toFixed(1)}`).join('');
            lines.push(path);
            if (area) {
                areas.push(
                    `${path}L${run.at(-1)![0].toFixed(1)} ${GRAPH_HEIGHT}L${run[0]![0].toFixed(1)} ${GRAPH_HEIGHT}Z`,
                );
            }
        }
        run = [];
    };

    // Per drawing column, the first, lowest, highest and last point of the current run, by index.
    let column = -1;
    let kept: { first: number; low: number; high: number; last: number } | null = null;
    const flush = () => {
        if (!kept) return;
        const indexes = [...new Set([kept.first, kept.low, kept.high, kept.last])].sort((a, b) => a - b);
        for (const i of indexes) run.push([x(track.distance[i]!), y(values[i]!)]);
        kept = null;
    };

    let next = 0; // the next segment start to meet
    for (let i = 0; i < track.pointCount; i++) {
        const startsSegment = track.starts[next] === i;
        if (startsSegment) {
            next++;
            flush();
            finish();
            if (i > 0) breaks.push(track.distance[i]! / distanceM);
        }
        const value = values[i]!;
        if (Number.isNaN(value)) {
            flush();
            finish();
            continue;
        }
        const here = Math.min(GRAPH_WIDTH - 1, Math.floor(x(track.distance[i]!)));
        const off = along(value);
        if (off < 0 || off > 1) {
            const edge = off < 0 ? 'top' : 'bottom';
            if (!clippedAt.has(`${here}${edge}`)) {
                clippedAt.add(`${here}${edge}`);
                clipped.push({ at: track.distance[i]! / distanceM, edge });
            }
        }
        if (kept && here === column) {
            if (value < values[kept.low]!) kept.low = i;
            if (value > values[kept.high]!) kept.high = i;
            kept.last = i;
        } else {
            flush();
            column = here;
            kept = { first: i, low: i, high: i, last: i };
        }
    }
    flush();
    finish();

    return {
        lines,
        areas,
        breaks,
        clipped,
        min,
        max,
        valueTicks: ticks(min, max, 4, along),
        distanceTicks: ticks(0, distanceM, 5, (metres) => metres / distanceM),
        distanceM,
    };
}

/**
 * The stretches of the line that stand on computed heights, as `d` of SVG paths to draw over it in another style: every leg
 * with a point at an end whose height the core worked out (terrain or neighbours) and did not read from the file. A drawn route
 * is such a line all along, so the height profile of one never passes for a recorded one. A leg between two known values only;
 * none across a break; thinned to one leg a column of the drawing (the same width the line itself is thinned to).
 */
export function computedPaths(track: Track, graph: Graph, series: GraphSeries): string[] {
    const { marks, starts } = track;
    if (!marks) return [];
    const { values, min, max, inverted = false } = series;
    const x = (i: number) => (track.distance[i]! / graph.distanceM) * GRAPH_WIDTH;
    const y = (i: number) => {
        const along = (inverted ? values[i]! - min : max - values[i]!) / (max - min);
        return Math.min(1 + OVERSHOOT, Math.max(-OVERSHOOT, along)) * GRAPH_HEIGHT;
    };
    const paths: string[] = [];
    let path = '';
    let end = -1;
    let column = -1;
    let next = 0;
    for (let i = 0; i < track.pointCount; i++) {
        const startsSegment = starts[next] === i;
        if (startsSegment) next++;
        const computed = i > 0 && !startsSegment && ((marks[i]! | marks[i - 1]!) & MARK_HEIGHT_COMPUTED) !== 0;
        if (!computed || Number.isNaN(values[i]!) || Number.isNaN(values[i - 1]!)) continue;
        const here = Math.floor(x(i));
        // A column that has its leg already is skipped, so a long computed run costs the width of the drawing, not its points.
        // The run goes on through the skipped leg (`end` moves on), so the next leg continues the same path: a run of 100,000
        // points is one path of about a column's worth of segments, not one path for each leg that was kept.
        if (here === column && end === i - 1) {
            end = i;
            continue;
        }
        column = here;
        if (end !== i - 1) {
            if (path) paths.push(path);
            path = `M${x(i - 1).toFixed(1)} ${y(i - 1).toFixed(1)}`;
        }
        path += `L${x(i).toFixed(1)} ${y(i).toFixed(1)}`;
        end = i;
    }
    if (path) paths.push(path);
    return paths;
}

/**
 * The stretch of a graph a suggestion (a likely GPS spike) takes, as fractions of its width: from the point before the
 * run to the point after it. The two long legs the spike adds to the distance are inside it, which is why the mark is
 * a band and not a line at one point: on the graph the spike is that stretch.
 */
export function suggestionSpan(track: Track, suggestion: Suggestion, graph: Graph): { from: number; to: number } {
    const before = Math.max(0, suggestion.first - 1);
    const after = Math.min(track.pointCount - 1, suggestion.first + suggestion.count);
    return { from: track.distance[before]! / graph.distanceM, to: track.distance[after]! / graph.distanceM };
}

/** Where a point sits in the graph, as fractions from the top left: for the cursor's dot. `y` is null for an unknown value. */
export function pointInGraph(
    track: Track,
    graph: Graph,
    series: GraphSeries,
    index: number,
): { x: number; y: number | null } {
    const value = series.values[index]!;
    const along = (series.inverted ? value - series.min : series.max - value) / (series.max - series.min);
    return {
        x: track.distance[index]! / graph.distanceM,
        // Off the top or bottom (a GPS spike): the dot stays on the edge instead of leaving the graph.
        y: Number.isNaN(value) ? null : Math.min(1, Math.max(0, along)),
    };
}
