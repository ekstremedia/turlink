// The graph's geometry: gaps are gaps, thinning keeps the peaks, the axes fit the data, a value off the
// axis runs off the edge. The same geometry draws every graph, so it is tested on a column that is not
// a height too.
import { describe, expect, it } from 'vite-plus/test';
import {
    GRAPH_HEIGHT,
    GRAPH_WIDTH,
    computedPaths,
    graphOf,
    pointInGraph,
    suggestionSpan,
    type GraphSeries,
} from '../../resources/js/gpx/graph';
import { rangeOf } from '../../resources/js/gpx/series';
import { builtTrack, fixtureTrack, trackOf } from './support';

const verticesIn = (path: string) => (path.match(/[ML]/g) ?? []).length;
/** The heights as a series with the axis the page would give them. */
const heightsOf = (track: { ele: Float64Array }, extra: Partial<GraphSeries> = {}): GraphSeries => {
    const range = rangeOf(track.ele)!;
    const margin = range.high > range.low ? (range.high - range.low) / 10 : 5;
    return { values: track.ele, min: range.low - margin, max: range.high + margin, area: true, ...extra };
};

describe('graphOf', () => {
    it('draws one line for one segment, with an area under it when asked', async () => {
        const track = await fixtureTrack('loop');
        const graph = graphOf(track, heightsOf(track));

        expect(graph.lines).toHaveLength(1);
        expect(graph.areas).toHaveLength(1);
        expect(graph.breaks).toEqual([]);
        expect(graphOf(track, heightsOf(track, { area: false })).areas).toEqual([]);
    });

    it('draws a line for each segment and never one across the gap', async () => {
        const track = await fixtureTrack('two-segments');
        const graph = graphOf(track, heightsOf(track));

        expect(graph.lines).toHaveLength(2);
        for (const line of graph.lines) expect(line.match(/M/g)).toHaveLength(1);
        // The break sits where the first segment ends, as a fraction of the whole distance.
        expect(graph.breaks).toHaveLength(1);
        expect(graph.breaks[0]).toBeCloseTo(track.distance[149]! / track.totals!.distanceM, 6);
        // The first line ends at the break and the second starts there: nothing between.
        const endOfFirst = Number(
            graph.lines[0]!.match(/L([\d.]+) /g)!
                .at(-1)!
                .slice(1),
        );
        const startOfSecond = Number(graph.lines[1]!.match(/^M([\d.]+) /)![1]);
        expect(endOfFirst).toBeCloseTo(startOfSecond, 1);
    });

    it('breaks a line at a point whose value is unknown', async () => {
        const track = await trackOf([
            [
                [8, 61, 100],
                [8.001, 61, 110],
                [8.002, 61, null],
                [8.003, 61, 120],
                [8.004, 61, 130],
            ],
        ]);
        const graph = graphOf(track, heightsOf(track));

        expect(graph.lines).toHaveLength(2);
        expect(graph.lines.map(verticesIn)).toEqual([2, 2]);
        // The hole is not a segment break: no dashed marker for it.
        expect(graph.breaks).toEqual([]);
    });

    it('fits the axes to the series and puts ticks inside them', async () => {
        const track = await fixtureTrack('meridian-line');
        const graph = graphOf(track, heightsOf(track));

        expect(graph.min).toBeLessThan(100);
        expect(graph.max).toBeGreaterThan(590);
        for (const tick of [...graph.valueTicks, ...graph.distanceTicks]) {
            expect(tick.at).toBeGreaterThanOrEqual(0);
            expect(tick.at).toBeLessThanOrEqual(1);
        }
        // Heights run 100 to 590 m, drawn from 51 to 639 m: a tick every 100 m.
        expect(graph.valueTicks.map((tick) => tick.value)).toEqual([100, 200, 300, 400, 500, 600]);
        expect(graph.distanceTicks[0]).toEqual({ value: 0, at: 0 });
    });

    it('has the smallest value at the bottom, and at the top when the axis is inverted (a pace)', () => {
        const track = builtTrack([[{ at: 0 }, { at: 100 }, { at: 200 }]]);
        const values = Float64Array.from([10, 20, 30]);

        const plain = graphOf(track, { values, min: 10, max: 30 }).lines[0]!;
        const inverted = graphOf(track, { values, min: 10, max: 30, inverted: true }).lines[0]!;

        expect(plain).toBe('M0.0 200.0L500.0 100.0L1000.0 0.0');
        expect(inverted).toBe('M0.0 0.0L500.0 100.0L1000.0 200.0');
    });

    it('lets a value off the axis run off the edge, clipped by the box, and not far beyond it', () => {
        const track = builtTrack([[{ at: 0 }, { at: 100 }, { at: 200 }]]);
        const values = Float64Array.from([5, 1e9, -1e9]);

        const [line] = graphOf(track, { values, min: 0, max: 10 }).lines;
        const ys = [...line!.matchAll(/[ML][\d.]+ (-?[\d.]+)/g)].map((match) => Number(match[1]));

        // One box above and one below at the most: the numbers stay small whatever the spike.
        expect(ys).toEqual([100, -GRAPH_HEIGHT, 2 * GRAPH_HEIGHT]);
    });

    it('marks where a value left the box, once for each column and edge, and for no value inside it', () => {
        const track = builtTrack([[{ at: 0 }, { at: 100 }, { at: 100.01 }, { at: 200 }, { at: 300 }]]);
        const values = Float64Array.from([5, 1e9, 1e9, -1e9, 10]);

        const { clipped } = graphOf(track, { values, min: 0, max: 10 });

        // Two points of the spike fall in one column of the drawing: one mark. The edge is where it left by.
        expect(clipped.map((mark) => mark.edge)).toEqual(['top', 'bottom']);
        expect(clipped[0]!.at).toBeCloseTo(100 / 300 / 1, 1);
        expect(graphOf(track, { values: Float64Array.from([0, 3, 5, 7, 10]), min: 0, max: 10 }).clipped).toEqual([]);
        // An unknown value is a gap and no spike.
        expect(graphOf(track, { values: Float64Array.from([5, NaN, 5, NaN, 5]), min: 0, max: 10 }).clipped).toEqual([]);
    });

    it('marks the edge by the way the graph is drawn: in a pace the large values leave at the bottom', () => {
        const track = builtTrack([[{ at: 0 }, { at: 100 }]]);

        const { clipped } = graphOf(track, { values: Float64Array.from([5, 90]), min: 3, max: 20, inverted: true });

        expect(clipped.map((mark) => mark.edge)).toEqual(['bottom']);
    });

    it('gives a flat series the range it was given, with ticks inside it', () => {
        const track = builtTrack([[{ at: 0 }, { at: 100 }]]);

        const graph = graphOf(track, { values: Float64Array.from([500, 500]), min: 495, max: 505 });

        expect(graph.max - graph.min).toBe(10);
        expect(graph.valueTicks.every((tick) => tick.value >= 495 && tick.value <= 505)).toBe(true);
    });

    it('survives a track that never moves', async () => {
        const track = await trackOf([
            [
                [8, 61, 500],
                [8, 61, 510],
            ],
        ]);
        const graph = graphOf(track, heightsOf(track));

        expect(Number.isFinite(graph.distanceM)).toBe(true);
        expect(graph.lines).toHaveLength(1);
        expect(graph.lines[0]).not.toContain('NaN');
    });

    it('thins 100,000 points to the width of the drawing and keeps every peak and dip', async () => {
        const count = 100_000;
        const coords: Array<[number, number, number | null]> = Array.from({ length: count }, (_, i) => [
            8 + i * 0.00001,
            61,
            // A slow wave with a single sharp peak and a single sharp dip a few points wide.
            1000 + 300 * Math.sin(i / 5000) + (i === 61_234 ? 500 : 0) + (i === 12_345 ? -400 : 0),
        ]);
        const track = await trackOf([coords]);
        const series = heightsOf(track);
        const graph = graphOf(track, series);

        const vertices = graph.lines.map(verticesIn).reduce((a, b) => a + b, 0);
        expect(vertices).toBeLessThanOrEqual(4 * GRAPH_WIDTH);
        expect(vertices).toBeGreaterThan(GRAPH_WIDTH);
        // The extremes are drawn: the topmost y is the highest point and the lowest y the lowest.
        const ys = graph.lines.flatMap((line) => [...line.matchAll(/[ML][\d.]+ ([\d.]+)/g)].map((m) => Number(m[1])));
        const { low, high } = rangeOf(track.ele)!;
        const y = (h: number) => ((series.max - h) / (series.max - series.min)) * GRAPH_HEIGHT;
        expect(Math.min(...ys)).toBeCloseTo(y(high), 0);
        expect(Math.max(...ys)).toBeCloseTo(y(low), 0);
    });
});

describe('suggestionSpan', () => {
    const suggestion = (first: number, count: number) => ({
        first,
        count,
        offsetM: 0,
        basis: 'speed' as const,
        distanceChangeM: 0,
        ascentChangeM: null,
        descentChangeM: null,
    });
    // Six points 100 m apart along a line: the graph is 500 m wide.
    const track = builtTrack([[0, 100, 200, 300, 400, 500].map((at) => ({ at }))]);
    const graph = graphOf(track, { values: new Float64Array(6), min: 0, max: 1 });

    it('runs from the point before the run to the point after it, as fractions of the graph', () => {
        expect(suggestionSpan(track, suggestion(2, 1), graph)).toEqual({ from: 0.2, to: 0.6 });
        expect(suggestionSpan(track, suggestion(1, 4), graph)).toEqual({ from: 0, to: 1 });
    });

    it('stays inside the graph for a run the trip does not have, instead of reading past its end', () => {
        const { from, to } = suggestionSpan(track, suggestion(5, 3), graph);

        expect(from).toBe(0.8);
        expect(to).toBe(1);
        expect(suggestionSpan(track, suggestion(0, 1), graph).from).toBe(0);
    });
});

describe('pointInGraph', () => {
    it('places a point by its distance and value, and has no height for an unknown one', async () => {
        const track = await trackOf([
            [
                [8, 61, 100],
                [8.001, 61, null],
                [8.002, 61, 200],
            ],
        ]);
        const series = heightsOf(track);
        const graph = graphOf(track, series);

        expect(pointInGraph(track, graph, series, 0).x).toBe(0);
        expect(pointInGraph(track, graph, series, 2).x).toBeCloseTo(1, 9);
        expect(pointInGraph(track, graph, series, 1).y).toBeNull();
        const top = pointInGraph(track, graph, series, 2).y!;
        const bottom = pointInGraph(track, graph, series, 0).y!;
        expect(top).toBeLessThan(bottom);
    });

    it('keeps the dot on the edge for a value off the axis, such as a GPS spike', () => {
        const track = builtTrack([[{ at: 0 }, { at: 100 }]]);
        const series: GraphSeries = { values: Float64Array.from([5, 1e6]), min: 0, max: 10 };
        const graph = graphOf(track, series);

        expect(pointInGraph(track, graph, series, 1).y).toBe(0);
    });
});

describe('computedPaths', () => {
    /** A track of `count` points 100 m apart, 10 m higher each, with `marks` for its points. */
    function marked(marks: number[] | null, starts?: number[]) {
        const track = builtTrack([
            Array.from({ length: marks?.length ?? 6 }, (_, i) => ({ at: i * 100, ele: 1000 + i * 10 })),
        ]);
        if (marks) track.marks = Float64Array.from(marks);
        if (starts) track.starts = starts;
        return track;
    }
    const pathsOf = (track: ReturnType<typeof marked>) => {
        const series = heightsOf(track);
        return computedPaths(track, graphOf(track, series), series);
    };

    it("has nothing for a trip with no marks: its heights are the file's", () => {
        expect(pathsOf(marked(null))).toEqual([]);
        expect(pathsOf(marked([0, 1, 2, 3, 0, 0]))).toEqual([]);
    });

    it('is the legs that end at or start from a computed height (mark 4), joined into one path where they follow each other', () => {
        const paths = pathsOf(marked([0, 0, 4, 4, 0, 0]));

        // Legs 1-2, 2-3 and 3-4 touch a computed point; the run is one path of four vertices.
        expect(paths).toHaveLength(1);
        expect(verticesIn(paths[0]!)).toBe(4);
        // From point 1 (100 m of the 500 m the drawing spans, 200 of its 1000 units).
        expect(paths[0]!.startsWith('M200.0 ')).toBe(true);
    });

    it('is the whole line for a drawn route, and a path for each separate stretch otherwise', () => {
        expect(pathsOf(marked([4, 4, 4, 4, 4, 4]))).toHaveLength(1);
        expect(pathsOf(marked([4, 0, 0, 0, 0, 4]))).toHaveLength(2);
    });

    it('draws nothing across a break or a leg with an unknown height', () => {
        const broken = marked([4, 4, 4, 4, 4, 4], [0, 3]);
        expect(pathsOf(broken)).toHaveLength(2);

        const unknown = marked([4, 4, 4, 4, 4, 4]);
        unknown.ele[2] = NaN;
        expect(pathsOf(unknown)).toHaveLength(2);
    });

    it('costs the width of the drawing, not the points of the route, for a long computed run: one path, not one for each leg kept', () => {
        const count = 100_000;
        const long = builtTrack([Array.from({ length: count }, (_, i) => ({ at: i, ele: 1000 + (i % 50) }))]);
        long.marks = new Float64Array(count).fill(4);
        const series = heightsOf(long);

        const paths = computedPaths(long, graphOf(long, series), series);

        expect(paths).toHaveLength(1);
        expect(verticesIn(paths[0]!)).toBeLessThanOrEqual(GRAPH_WIDTH + 2);
        // And it is the whole line: from the first point to the last, in the drawing's width.
        expect(paths[0]!.startsWith('M0.0 ')).toBe(true);
        expect(
            Number(
                paths[0]!
                    .match(/L([\d.]+) /g)!
                    .at(-1)!
                    .slice(1),
            ),
        ).toBeGreaterThan(GRAPH_WIDTH - 2);
    });

    it('still starts a path of its own after a leg with an unknown height or a break in a long run', () => {
        const count = 100_000;
        const long = builtTrack([Array.from({ length: count }, (_, i) => ({ at: i, ele: 1000 + (i % 50) }))]);
        long.marks = new Float64Array(count).fill(4);
        long.ele[40_000] = Number.NaN;
        long.starts = [0, 70_000];
        const series = { ...heightsOf(long), min: 990, max: 1050 };

        const paths = computedPaths(long, graphOf(long, series), series);

        // Before the unknown height, between it and the break, and after the break.
        expect(paths).toHaveLength(3);
        for (const path of paths) expect(verticesIn(path)).toBeLessThanOrEqual(GRAPH_WIDTH + 2);
    });
});
