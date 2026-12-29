// Which graphs a track has, and the axes they get: a graph only when the file has the values, a planned
// route gets heights alone, and one GPS spike does not flatten the speed graph.
import { describe, expect, it } from 'vite-plus/test';
import { graphOf } from '../../resources/js/gpx/graph';
import { graphSpecs, rangeOf, readingAt } from '../../resources/js/gpx/series';
import { openGpx } from '../../resources/js/gpx/core';
import { fixtureTrack, builtTrack, trackWithSpeedSpike, trackOf, core, bytesOf } from './support';

/** The ids of the graphs a fixture has, in order. */
const idsOf = async (name: string, style: 'speed' | 'pace' = 'speed') =>
    graphSpecs(await fixtureTrack(name), style).map((spec) => spec.id);

describe('which graphs a track has', () => {
    it('has heights and speed for a track with both, and nothing else', async () => {
        expect(await idsOf('loop')).toEqual(['elevation', 'speed']);
        expect(await idsOf('loop', 'pace')).toEqual(['elevation', 'pace']);
    });

    it('has no speed graph without times, and no height graph without heights', async () => {
        expect(await idsOf('no-times')).toEqual(['elevation']);
        expect(await idsOf('no-heights')).toEqual(['speed']);
        expect(await idsOf('one-timed-point')).toEqual(['elevation']);
    });

    it('has heart rate, cadence and temperature only for a file that has them, and not the water temperature', async () => {
        expect(await idsOf('sensors-v1')).toEqual(['elevation', 'speed', 'heart_rate', 'cadence', 'temperature']);
        expect(await idsOf('sensors-v2')).toEqual(['elevation', 'speed', 'heart_rate', 'cadence', 'temperature']);
        // None of them in a file without the extension.
        for (const id of ['heart_rate', 'cadence', 'temperature', 'water_temperature']) {
            expect(await idsOf('jotunheimen')).not.toContain(id);
        }
    });

    it('has the water temperature when a file has it', () => {
        const track = { ...builtTrack([[{ at: 0 }, { at: 100 }]]), wtemp: Float64Array.from([9, 10]) };

        expect(graphSpecs(track, 'speed').map((spec) => spec.id)).toEqual(['water_temperature']);
    });

    it('gives a planned route the height graph alone, and a file of waypoints none', async () => {
        expect(await idsOf('route-only')).toEqual(['elevation']);
        expect(await idsOf('waypoints-only')).toEqual([]);
    });

    it('has no graph for a column that has no known value', () => {
        const track = { ...builtTrack([[{ at: 0 }, { at: 100 }]]), hr: Float64Array.from([NaN, NaN]) };

        expect(graphSpecs(track, 'speed')).toEqual([]);
    });
});

describe('the axes', () => {
    it('lets the example trip’s GPS spike run off the top of the speed graph instead of flattening it', async () => {
        const track = await trackWithSpeedSpike();
        const [, speed] = graphSpecs(track, 'speed');

        expect(speed!.id).toBe('speed');
        // The spike is hundreds of m/s; the axis stops a little above what a walk does.
        expect(rangeOf(speed!.series.values)!.high).toBeGreaterThan(100);
        expect(speed!.series.min).toBe(0);
        expect(speed!.series.max).toBeGreaterThan(1);
        expect(speed!.series.max).toBeLessThan(10);
    });

    it('keeps the walk readable in the speed graph, and marks the spike’s cut at the top', async () => {
        const track = await trackWithSpeedSpike();
        const [, speed] = graphSpecs(track, 'speed');
        const graph = graphOf(track, speed!.series);

        // A walking speed (1.4 m/s) is more than half the way up the axis: nowhere near the floor that an
        // axis to 748 m/s would give it (0.2 %).
        expect(1.4 / speed!.series.max).toBeGreaterThan(0.5);
        // The spike (two points: 748 and 501 m/s) leaves by the top, and is marked there.
        expect(graph.clipped.length).toBeGreaterThanOrEqual(1);
        expect(graph.clipped.every((mark) => mark.edge === 'top')).toBe(true);
        const spikeAt = track.distance[[...track.speed!].findIndex((value) => value > 100)]! / graph.distanceM;
        expect(graph.clipped.some((mark) => Math.abs(mark.at - spikeAt) < 0.002)).toBe(true);
        // Only the few values above the 99th percentile are cut: the marks stay a handful.
        expect(graph.clipped.length).toBeLessThan(track.pointCount / 50);
    });

    it('keeps the walk readable in the pace graph too: the slow tail is cut at the bottom, not the walk squeezed to the top', async () => {
        const track = await fixtureTrack('jotunheimen');
        const [, pace] = graphSpecs(track, 'pace');
        const graph = graphOf(track, pace!.series);

        // The median pace of the example is about 15 min/km; with the axis from the fast end to the 95th
        // percentile it sits in the middle of the graph (from the top: (15 - min) / (max - min)).
        const { min, max } = pace!.series;
        const fromTop = (15 - min) / (max - min);
        expect(fromTop).toBeGreaterThan(0.25);
        expect(fromTop).toBeLessThan(0.75);
        expect(max).toBeLessThan(40);
        // The cut tail is marked at the bottom, a small share of the values.
        expect(graph.clipped.length).toBeGreaterThan(0);
        expect(graph.clipped.some((mark) => mark.edge === 'bottom')).toBe(true);
    });

    it('draws the pace in minutes per kilometre, upside down, with standing still as a gap', async () => {
        const track = await fixtureTrack('jotunheimen');
        const [, pace] = graphSpecs(track, 'pace');

        expect(pace!.id).toBe('pace');
        expect(pace!.measure).toBe('pace');
        expect(pace!.series.inverted).toBe(true);
        // 1.3 m/s is 12.8 min/km.
        const known = [...pace!.series.values].filter((value) => !Number.isNaN(value));
        expect(known.length).toBeGreaterThan(100);
        expect(Math.min(...known)).toBeGreaterThan(0);
        const speed = track.speed!;
        const standing = speed.findIndex((value) => value === 0);
        if (standing >= 0) expect(pace!.series.values[standing]).toBeNaN();
    });

    it('puts a margin of a tenth around heights, and a fixed margin around a flat one', () => {
        const varying = builtTrack([
            [
                { at: 0, ele: 100 },
                { at: 100, ele: 200 },
            ],
        ]);
        const flat = builtTrack([
            [
                { at: 0, ele: 500 },
                { at: 100, ele: 500 },
            ],
        ]);

        const [heights] = graphSpecs(varying, 'speed');
        const [level] = graphSpecs(flat, 'speed');

        expect([heights!.series.min, heights!.series.max]).toEqual([90, 210]);
        expect([level!.series.min, level!.series.max]).toEqual([495, 505]);
    });
});

describe('rangeOf', () => {
    it('is the lowest and highest known value, over 100,000 values where a spread would fail', () => {
        const values = Float64Array.from({ length: 100_000 }, (_, i) => (i % 7 === 0 ? NaN : i));

        expect(rangeOf(values)).toEqual({ low: 1, high: 99_999 });
    });

    it('is nothing when no value is known', () => {
        expect(rangeOf(Float64Array.from([NaN, NaN]))).toBeNull();
        expect(rangeOf(new Float64Array())).toBeNull();
    });
});

describe('readingAt', () => {
    it('is the nearest point, its distance and the graph’s value there, and nothing before there is a cursor', async () => {
        const track = await fixtureTrack('loop');
        const [heights] = graphSpecs(track, 'speed');

        expect(readingAt(track, heights!, null)).toBeNull();
        const middle = readingAt(track, heights!, track.totals!.distanceM / 2)!;
        expect(middle.distanceM).toBe(track.distance[middle.index]);
        expect(middle.value).toBe(heights!.series.values[middle.index]);
        expect(readingAt(track, heights!, 0)!.index).toBe(0);
        // Past the end it is the last point, not a point that is not there.
        expect(readingAt(track, heights!, track.totals!.distanceM * 2)!.index).toBe(track.pointCount - 1);
    });

    it('keeps a value the file does not have as NaN, which the readout writes as unknown and never as zero', () => {
        const track = builtTrack([[{ at: 0 }, { at: 100 }, { at: 200 }]]);
        const spec = { ...graphSpecs({ ...track, wtemp: Float64Array.from([9, NaN, 10]) }, 'speed')[0]! };

        expect(readingAt(track, spec, 100)!.value).toBeNaN();
        expect(readingAt(track, spec, 200)!.value).toBe(10);
    });
});

// R48: what a graph draws of a recording is the smoothed height; what the file says, and what is exported, stays.
describe('the heights a graph draws', () => {
    /** Five points 5 s apart, level at 100 m, with one bad reading of 160 m in the middle. */
    const spiked = [100, 100, 160, 100, 100];
    const line = [spiked.map((ele, i): [number, number, number] => [10, 60 + i * 0.0001, ele])];
    const times = [spiked.map((_, i) => 1_700_000_000_000 + i * 5_000)];

    it('are the smoothed ones for a recording, the axis and the reading at the cursor included', async () => {
        const track = await trackOf(line, times);
        const [elevation] = graphSpecs(track, 'speed');

        expect([...elevation!.series.values]).toEqual([100, 100, 100, 100, 100]);
        expect(elevation!.series.max).toBeLessThan(160);
        expect(readingAt(track, elevation!, track.distance[2]!)!.value).toBe(100);
        // The recorded points are as they were: the map's line and the exported file are made from these.
        expect([...track.ele]).toEqual(spiked);
    });

    it('are the file’s own for a line without times, which is planned or drawn', async () => {
        const [elevation] = graphSpecs(await trackOf(line), 'speed');

        expect([...elevation!.series.values]).toEqual(spiked);
    });

    it('leave the exported file as recorded', async () => {
        const body = spiked
            .map(
                (ele, i) =>
                    `<trkpt lat="${60 + i * 0.0001}" lon="10"><ele>${ele}</ele><time>${new Date(times[0]![i]!).toISOString()}</time></trkpt>`,
            )
            .join('');
        const { session } = await openGpx(
            core,
            bytesOf(
                `<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>${body}</trkseg></trk></gpx>`,
            ),
        );
        const exported = session!.exportGpx();
        session!.close();

        expect(exported.ok && new TextDecoder().decode(exported.bytes).match(/<ele>[^<]+/g)).toEqual(
            spiked.map((ele) => `<ele>${ele}`),
        );
    });
});
