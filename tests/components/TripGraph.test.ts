// One graph of a value along the trip: what it draws, gaps as gaps, and a cursor that a pointer, a finger or
// the keyboard moves, with a readout that is also text for a screen reader. The same component draws the
// height, the speed (or pace) and the sensors; the elevation graph is the one most is tested on.
import { describe, expect, it, vi } from 'vite-plus/test';
import TripGraph from '../../resources/js/components/TripGraph.vue';
import { createTripCursor, type TripCursor } from '../../resources/js/gpx/cursor';
import * as graphModule from '../../resources/js/gpx/graph';
import { graphSpecs, type GraphId } from '../../resources/js/gpx/series';
import type { Suggestion, Track } from '../../resources/js/gpx/track';
import type { SpeedStyle } from '../../resources/js/units';
import { fixtureTrack, trackOf, trackWithSpeedSpike } from '../unit/support';
import { mountVapor, nextTick } from './mount';

const meridian = await fixtureTrack('meridian-line');

/** The graph `id` of `track`, with the cursor the test holds, mounted. */
function mountGraph(
    track: Track = meridian,
    {
        id = 'elevation',
        style = 'speed',
        cursor = createTripCursor(),
        suggestions = [],
        focusedSuggestion = null,
    }: {
        id?: GraphId;
        style?: SpeedStyle;
        cursor?: TripCursor;
        suggestions?: Suggestion[];
        focusedSuggestion?: number | null;
    } = {},
) {
    const spec = graphSpecs(track, style).find((candidate) => candidate.id === id);
    if (!spec) throw new Error(`the track has no ${id} graph`);
    const host = mountVapor(TripGraph, { track, cursor, spec, suggestions, focusedSuggestion });
    const plot = host.querySelector<HTMLElement>('[data-graph="plot"]');
    return {
        host,
        plot,
        cursor,
        // What the graph says at the cursor is the slider's value text (the visible, terse readout is the tabs', `TripGraphs`).
        readout: () => plot?.getAttribute('aria-valuetext') ?? '',
        labels: () => [...host.querySelectorAll('[aria-hidden="true"] span')].map((span) => span.textContent!.trim()),
    };
}

async function press(plot: HTMLElement, key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
    plot.dispatchEvent(event);
    await nextTick();
    return event;
}

/** A pointer event at `fraction` of a plot 200 px wide that starts at x 50 (jsdom has no layout). */
async function point(plot: HTMLElement, type: string, fraction: number) {
    plot.getBoundingClientRect = () =>
        ({ left: 50, width: 200, top: 0, height: 100, right: 250, bottom: 100, x: 50, y: 0 }) as DOMRect;
    plot.dispatchEvent(new MouseEvent(type, { clientX: 50 + 200 * fraction, bubbles: true }));
    await nextTick();
}

describe('what it draws', () => {
    it('draws the line and the area, with axes in the page’s units', () => {
        const { host, labels } = mountGraph();

        expect(host.querySelectorAll('path[data-run]')).toHaveLength(1);
        expect(host.querySelector('path[data-run]')!.getAttribute('d')).toMatch(/^M[\d.]+ [\d.]+L/);
        expect(host.querySelectorAll('line[data-break]')).toHaveLength(0);
        expect(labels()).toContain('300 m');
        expect(labels()).toContain('0 m');
        expect(labels()).toContain('10 km');
    });

    it('is the panel of the tab that names it, and says which graph it is', () => {
        const { host } = mountGraph();

        const panel = host.querySelector('section')!;
        expect(panel.getAttribute('role')).toBe('tabpanel');
        expect(panel.getAttribute('data-graph-id')).toBe('elevation');
        expect(panel.getAttribute('aria-labelledby')).toBe('gpx-graph-tab-elevation');
        expect(host.querySelector('[data-graph="plot"]')!.getAttribute('aria-label')).toContain('Høydeprofil');
    });

    it('draws a gap between segments: two lines, one break, no line across it', async () => {
        const { host } = mountGraph(await fixtureTrack('two-segments'));

        const lines = [...host.querySelectorAll('path[data-run]')].map((path) => path.getAttribute('d')!);
        expect(lines).toHaveLength(2);
        for (const d of lines) expect(d.match(/M/g)).toHaveLength(1);
        expect(host.querySelectorAll('line[data-break]')).toHaveLength(1);
    });

    it('draws every break, even two at the same distance (a segment of no length between two others)', async () => {
        // The middle segment's two points are the same place: its start and the next segment's
        // start sit at one distance, so two breaks share a position. A key made from the position
        // would repeat, and the second break would be dropped or the update garbled.
        const track = await trackOf([
            [
                [8, 61, 100],
                [8.001, 61, 110],
            ],
            [
                [8.001, 61, 110],
                [8.001, 61, 110],
            ],
            [
                [8.002, 61, 120],
                [8.003, 61, 130],
            ],
        ]);
        const warn = vi.spyOn(console, 'warn');
        const { host } = mountGraph(track);

        const breaks = [...host.querySelectorAll('line[data-break]')];
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
        expect(breaks).toHaveLength(2);
        expect(breaks[0]!.getAttribute('x1')).toBe(breaks[1]!.getAttribute('x1'));
    });
});

describe('suggested fixes', () => {
    const spike = (first: number): Suggestion => ({
        first,
        count: 2,
        offsetM: 800,
        basis: 'speed',
        distanceChangeM: -1600,
        ascentChangeM: null,
        descentChangeM: null,
    });

    it('marks each likely GPS spike as a band over the stretch it takes, on every graph', () => {
        const { host } = mountGraph(meridian, { suggestions: [spike(20), spike(60)] });

        const bands = [...host.querySelectorAll<SVGGElement>('g[data-suggestion]')];
        expect(bands.map((band) => band.getAttribute('data-first'))).toEqual(['20', '60']);
        // From the point before the run to the point after it: 3 of 100 steps of the line, and in its own units.
        const rect = bands[0]!.querySelector('rect')!;
        expect(Number(rect.getAttribute('x'))).toBeCloseTo((19 / 100) * 1000, 0);
        expect(Number(rect.getAttribute('width'))).toBeCloseTo(30, 0);
        expect(Number(rect.getAttribute('fill-opacity'))).toBeLessThan(0.3);
    });

    it('draws the one in focus stronger, and none when there are no suggestions', async () => {
        const { host } = mountGraph(meridian, { suggestions: [spike(20), spike(60)], focusedSuggestion: 60 });

        const opacity = (first: number) =>
            Number(host.querySelector(`g[data-suggestion][data-first="${first}"] rect`)!.getAttribute('fill-opacity'));
        expect(opacity(60)).toBeGreaterThan(opacity(20));
        expect(mountGraph().host.querySelectorAll('g[data-suggestion]')).toHaveLength(0);
    });
});

describe('the other graphs', () => {
    it('draws the speed in kilometres an hour, from zero, and reads it out in words', async () => {
        const { plot, readout, labels } = mountGraph(await fixtureTrack('loop'), { id: 'speed' });

        expect(labels()[0]).toMatch(/^[\d,]+ km\/t$/);
        expect(labels()).toContain('0 km/t');
        plot!.dispatchEvent(new FocusEvent('focus'));
        await press(plot!, 'ArrowRight', { shiftKey: true });
        expect(readout()).toMatch(/^Fart [\d,]+ km\/t etter /);
    });

    it('draws the pace in minutes a kilometre, and reads it out the same way', async () => {
        const { host, plot, readout, labels } = mountGraph(await fixtureTrack('loop'), { id: 'pace', style: 'pace' });

        expect(host.querySelector('section')!.getAttribute('data-graph-id')).toBe('pace');
        expect(labels().some((label) => /^\d+:\d\d min\/km$/.test(label))).toBe(true);
        plot!.dispatchEvent(new FocusEvent('focus'));
        await press(plot!, 'ArrowRight', { shiftKey: true });
        expect(readout()).toMatch(/^Tempo \d+:\d\d min\/km etter /);
    });

    it('reads out the true value of a GPS spike, though the graph clips it at the top', async () => {
        const track = await trackWithSpeedSpike();
        const spike = [...track.speed!].findIndex((value) => value > 100);
        expect(spike).toBeGreaterThan(0);
        const { plot, readout, host } = mountGraph(track, { id: 'speed' });

        // Point the cursor at the spike by its distance.
        plot!.dispatchEvent(new FocusEvent('focus'));
        const fraction = track.distance[spike]! / track.totals!.distanceM;
        await point(plot!, 'pointermove', fraction);

        // About 2 700 km/h (748 m/s), written with the language's grouping and decimal comma.
        const written = readout()!.match(/^Fart ([\d\s\u00a0]+),\d km\/t etter/);
        expect(written).not.toBeNull();
        expect(Number(written![1]!.replace(/[\s\u00a0]/g, ''))).toBeGreaterThan(1000);
        // The cut is marked at the top edge, where the spike leaves the graph, and nowhere else.
        const marks = [...host.querySelectorAll('[data-clipped]')];
        expect(marks.length).toBeGreaterThan(0);
        expect(marks.every((mark) => mark.getAttribute('data-edge') === 'top')).toBe(true);
        // The dot stays inside the graph, on its top edge.
        const dot = host.querySelector<HTMLElement>('[data-graph="dot"]');
        expect(parseFloat(dot!.style.top)).toBe(0);
    });

    it('draws a sensor, and says the value is unknown where the sensor gave none', async () => {
        const track = await fixtureTrack('sensors-v1');
        const { plot, readout, host, labels } = mountGraph(track, { id: 'heart_rate' });

        expect(host.querySelector('section')!.getAttribute('data-graph-id')).toBe('heart_rate');
        expect(labels().some((label) => label.endsWith('slag/min'))).toBe(true);
        // The sensor dropped out for points 60 to 64 of 200: the line is broken there.
        expect(host.querySelectorAll('path[data-run]').length).toBe(2);
        const gap = (track.distance[62]! / track.totals!.distanceM) as number;
        await point(plot!, 'pointermove', gap);
        expect(readout()).toMatch(/^Puls: ukjent etter /);
        // And a point the sensor did read, as a number of beats.
        await point(plot!, 'pointermove', track.distance[100]! / track.totals!.distanceM);
        expect(readout()).toMatch(/^Puls \d+ slag\/min etter /);
        expect(host.querySelector('[data-graph="cursor"]')).not.toBeNull();
    });

    it('names cadence and the temperature in the page’s language', async () => {
        const track = await fixtureTrack('sensors-v2');

        const label = (id: GraphId) => mountGraph(track, { id }).plot!.getAttribute('aria-label');
        expect(label('cadence')).toContain('Kadens');
        expect(label('temperature')).toContain('Lufttemperatur');
    });
});

describe('the cursor and the keyboard', () => {
    it('is a focusable slider named in the page’s language, with no cursor until one is set', () => {
        const { plot, readout, host } = mountGraph();

        expect(plot!.getAttribute('role')).toBe('slider');
        expect(plot!.tabIndex).toBe(0);
        expect(plot!.getAttribute('aria-label')).toContain('Høydeprofil');
        expect(plot!.getAttribute('aria-valuemin')).toBe('0');
        expect(plot!.getAttribute('aria-valuemax')).toBe('11120');
        // Described by the page's one hint, which `TripGraphs` writes.
        expect(plot!.getAttribute('aria-describedby')).toBe('gpx-graph-hint');
        expect(readout()).toBe('');
        expect(host.querySelector('[data-graph="cursor"]')).toBeNull();
    });

    it('puts the cursor at the start when focused', async () => {
        const { plot, readout, host } = mountGraph();

        plot!.dispatchEvent(new FocusEvent('focus'));
        await nextTick();

        expect(readout()).toBe('Høyde 100 m etter 0 m');
        expect(host.querySelector('[data-graph="cursor"]')).not.toBeNull();
    });

    it('moves by a hundredth with an arrow, a tenth with shift or page keys, and to the ends', async () => {
        const { plot, readout } = mountGraph();
        plot!.dispatchEvent(new FocusEvent('focus'));

        await press(plot!, 'ArrowRight');
        expect(plot!.getAttribute('aria-valuenow')).toBe('111');
        await press(plot!, 'ArrowRight', { shiftKey: true });
        expect(plot!.getAttribute('aria-valuenow')).toBe('1223');
        await press(plot!, 'PageUp');
        expect(plot!.getAttribute('aria-valuenow')).toBe('2335');
        await press(plot!, 'ArrowLeft');
        expect(plot!.getAttribute('aria-valuenow')).toBe('2224');
        await press(plot!, 'ArrowDown');
        await press(plot!, 'PageDown');
        expect(plot!.getAttribute('aria-valuenow')).toBe('1001');

        await press(plot!, 'End');
        expect(plot!.getAttribute('aria-valuenow')).toBe('11120');
        expect(readout()).toBe('Høyde 590 m etter 11,1 km');
        await press(plot!, 'Home');
        expect(plot!.getAttribute('aria-valuenow')).toBe('0');
    });

    it('stops at the ends, and ignores keys it does not own', async () => {
        const { plot } = mountGraph();
        plot!.dispatchEvent(new FocusEvent('focus'));

        await press(plot!, 'ArrowLeft');
        expect(plot!.getAttribute('aria-valuenow')).toBe('0');
        await press(plot!, 'End');
        await press(plot!, 'ArrowUp');
        expect(plot!.getAttribute('aria-valuenow')).toBe('11120');

        const tab = await press(plot!, 'Tab');
        expect(tab.defaultPrevented).toBe(false);
        const arrow = await press(plot!, 'ArrowRight');
        expect(arrow.defaultPrevented).toBe(true);
    });

    it('gives the readout as the slider’s value text, for a screen reader', async () => {
        const { plot, readout } = mountGraph();
        plot!.dispatchEvent(new FocusEvent('focus'));
        await press(plot!, 'ArrowRight', { shiftKey: true });

        expect(plot!.getAttribute('aria-valuetext')).toBe('Høyde 200 m etter 1,11 km');
        expect(readout()).toBe('Høyde 200 m etter 1,11 km');
    });

    it('says the height is unknown where the file has none, and shows no dot', async () => {
        const track = await trackOf([
            [
                [8, 61, 100],
                [8.01, 61, null],
                [8.02, 61, 120],
            ],
        ]);
        const { plot, readout, host } = mountGraph(track);
        plot!.dispatchEvent(new FocusEvent('focus'));
        await press(plot!, 'PageUp');
        await press(plot!, 'End');
        await press(plot!, 'Home');
        // Half way is the point with no height.
        for (let i = 0; i < 50; i++) await press(plot!, 'ArrowRight');

        expect(readout()).toMatch(/^Høyde: ukjent etter (5\d\d\d?) m|^Høyde: ukjent etter \d,\d+ km$/);
        expect(host.querySelector('[data-graph="dot"]')).toBeNull();
        expect(host.querySelector('[data-graph="cursor"]')).not.toBeNull();
    });
});

describe('the cursor and a pointer or a finger', () => {
    it('follows the pointer across the graph and shows a dot at the height', async () => {
        const { plot, readout, host } = mountGraph();

        await point(plot!, 'pointermove', 0.5);
        expect(readout()).toBe('Høyde 425 m etter 5,56 km');
        expect(host.querySelector('[data-graph="dot"]')).not.toBeNull();
        expect(host.querySelector<HTMLElement>('[data-graph="cursor"]')!.style.left).toBe('50%');

        await point(plot!, 'pointermove', 1);
        expect(readout()).toBe('Høyde 590 m etter 11,1 km');
    });

    it('points at once when a finger touches down, and keeps the drag', async () => {
        const { plot, readout } = mountGraph();
        let captured: number | null = null;
        plot!.setPointerCapture = (id: number) => void (captured = id);
        const down = new MouseEvent('pointerdown', { clientX: 50 + 200 * 0.25, bubbles: true });
        Object.defineProperty(down, 'pointerId', { value: 7 });
        plot!.getBoundingClientRect = () => ({ left: 50, width: 200 }) as DOMRect;

        plot!.dispatchEvent(down);
        await nextTick();

        expect(captured).toBe(7);
        expect(readout()).toBe('Høyde 350 m etter 2,78 km');
    });

    it('clamps a pointer outside the graph to its ends', async () => {
        const { plot, readout } = mountGraph();

        await point(plot!, 'pointermove', -0.5);
        expect(readout()).toBe('Høyde 100 m etter 0 m');
        await point(plot!, 'pointermove', 3);
        expect(readout()).toBe('Høyde 590 m etter 11,1 km');
    });

    it('ignores a graph with no width instead of dividing by it', async () => {
        const { plot, readout } = mountGraph();
        plot!.getBoundingClientRect = () => ({ left: 0, width: 0 }) as DOMRect;

        plot!.dispatchEvent(new MouseEvent('pointermove', { clientX: 10, bubbles: true }));
        await nextTick();

        expect(readout()).toBe('');
    });
});

describe('the cursor it shares with the map and the other graphs', () => {
    function mountShared() {
        const cursor = createTripCursor();
        const graph = mountGraph(meridian, { cursor });
        return { ...graph, plot: graph.plot! };
    }

    it('follows the map: the line, the value and the readout move with a move from the map', async () => {
        const { cursor, readout, plot } = mountShared();
        expect(readout()).toBe('');

        cursor.fromMap(5000);
        await nextTick();

        expect(plot.getAttribute('aria-valuenow')).toBe('5000');
        expect(readout()).toContain('5 km');
    });

    it('moves with the cursor of a graph beside it: two graphs, one distance', async () => {
        const track = await fixtureTrack('loop');
        const cursor = createTripCursor();
        const first = mountGraph(track, { id: 'elevation', cursor });
        const second = mountGraph(track, { id: 'speed', cursor });

        await press(first.plot!, 'End');

        expect(second.plot!.getAttribute('aria-valuenow')).toBe(first.plot!.getAttribute('aria-valuenow'));
        expect(second.readout()).toMatch(/^Fart /);
    });

    it('does not draw the whole graph again for each move of the map: 200 moves, one drawing', async () => {
        const drawing = vi.spyOn(graphModule, 'graphOf');
        const { cursor } = mountShared();
        const drawn = drawing.mock.calls.length;

        for (let metres = 0; metres < 10_000; metres += 50) {
            cursor.fromMap(metres);
            await nextTick();
        }

        expect(drawn).toBeGreaterThan(0);
        expect(drawing.mock.calls.length).toBe(drawn);
        drawing.mockRestore();
    });

    it('tells the map about a move on the graph, and a move from the map is not told back to it', async () => {
        const { cursor, plot } = mountShared();
        const heard: Array<number | null> = [];
        cursor.onGraphMove((metres) => heard.push(metres));

        cursor.fromMap(2000);
        await press(plot, 'ArrowRight');
        await press(plot, 'Home');

        // The key moved 1 % of the track from where the map had put the cursor, then Home went to the start.
        expect(heard).toHaveLength(2);
        const total = meridian.distance.at(-1)!;
        expect(heard[0]).toBeCloseTo(2000 + 0.01 * total, 1);
        expect(heard[1]).toBe(0);
    });

    it('says whether a place was picked: a press, a drag and a key pick it, a pass-over and a focus do not', async () => {
        const { cursor, plot } = mountShared();
        const heard: boolean[] = [];
        cursor.onGraphMove((_metres, chosen) => heard.push(chosen));
        plot.getBoundingClientRect = () => ({ left: 50, width: 200 }) as DOMRect;
        plot.setPointerCapture = () => {};
        const at = (type: string, buttons: number) =>
            plot.dispatchEvent(new MouseEvent(type, { clientX: 100, buttons, bubbles: true }));

        // Focus first sets the cursor at the start; the pointer then passes over without a button.
        plot.dispatchEvent(new FocusEvent('focus'));
        at('pointermove', 0);
        // A press, then the pointer moving with the button down (a mouse drag, a finger sliding).
        at('pointerdown', 1);
        at('pointermove', 1);
        await press(plot, 'ArrowRight');

        expect(heard).toEqual([false, false, true, true, true]);
    });

    it('tells the map when the cursor is cleared, and the graph shows no readout then', async () => {
        // (That a new file starts with no cursor is a page matter: tests/components/Gpx.test.ts opens two files.)
        const { cursor, readout } = mountShared();
        const heard: Array<number | null> = [];
        cursor.fromMap(3000);
        await nextTick();
        expect(readout()).not.toBe('');
        cursor.onGraphMove((metres) => heard.push(metres));

        cursor.fromGraph(null);
        await nextTick();

        expect(cursor.distance.value).toBeNull();
        expect(heard).toEqual([null]);
        expect(readout()).toBe('');
    });
});
