// The graph area of a trip: one tab for each graph the file has, the graph of the chosen tab, the reading at the cursor
// beside the tabs, the one hint they share and the note about breaks.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import TripGraphs from '../../resources/js/components/TripGraphs.vue';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import type { Track } from '../../resources/js/gpx/track';
import type { SpeedStyle } from '../../resources/js/units';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import { fixtureText, fixtureTrack, openDrawn, openForEditing, trackOf } from '../unit/support';
import { mountVapor, nextTick } from './mount';

async function mountGraphs(
    name: string | Track,
    speedStyle: SpeedStyle = 'speed',
    locale = 'nb',
    messages?: Record<string, string>,
    smoothNote = false,
) {
    const track = typeof name === 'string' ? await fixtureTrack(name) : name;
    const cursor = createTripCursor();
    const host = mountVapor(
        TripGraphs,
        { track, cursor, speedStyle, suggestions: [], focusedSuggestion: null, smoothNote },
        { locale, messages },
    );
    /** The tabs, in order: one for each graph the file has. */
    const ids = () => [...host.querySelectorAll('[data-graph-tab]')].map((tab) => tab.getAttribute('data-graph-tab'));
    /** The graphs that are drawn: only the chosen tab's. */
    const shown = () =>
        [...host.querySelectorAll('[data-graph-id]')].map((graph) => graph.getAttribute('data-graph-id'));
    const tab = (id: string) => host.querySelector<HTMLButtonElement>(`[data-graph-tab="${id}"]`)!;
    const readout = () => host.querySelector('[data-graph="readout"]')!.textContent!.trim();
    return { host, cursor, ids, shown, tab, readout };
}

async function press(element: HTMLElement, key: string) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    element.dispatchEvent(event);
    await nextTick();
    return event;
}

describe('TripGraphs', () => {
    it('keeps a named profile before there is a leg, then names the graph and its slider alike', async () => {
        const { track, editing } = await openDrawn({ centre: () => null, heightAt: async () => 100 });
        const blank = await mountGraphs(track());
        expect(blank.host.textContent).toContain(nb['gpx.draw.profile_empty']);
        expect(blank.readout()).toBe('0 m');
        expect(blank.shown()).toEqual([]);

        await editing.drawAt(8.8, 61.5);
        const start = await mountGraphs(track());
        expect(start.host.textContent).toContain(nb['gpx.draw.profile_next']);
        expect(start.readout()).toBe('0 m · 100 m');
        expect(start.shown()).toEqual([]);

        await editing.drawAt(8.801, 61.5);
        const route = await mountGraphs(track());
        expect(route.tab('elevation').textContent?.trim()).toBe('Ruteprofil');
        expect(route.host.querySelector('[data-graph="plot"]')?.getAttribute('aria-label')).toContain('Ruteprofil');
        expect((await mountGraphs('route-only')).tab('elevation').textContent?.trim()).toBe('Høydeprofil');
    });

    it('keeps the distance when a drawing has no terrain data, without inventing a height', async () => {
        const { track, editing } = await openDrawn({ centre: () => null, heightAt: async () => null });
        await editing.drawAt(8.8, 61.5);
        expect((await mountGraphs(track())).readout()).toBe('0 m');
        await editing.drawAt(8.801, 61.5);
        const route = await mountGraphs(track());
        expect(route.readout()).toMatch(/^[1-9]\d* m$/);
        expect(route.host.textContent).toContain(nb['gpx.graph.no_heights_drawn']);
        expect(route.shown()).toEqual([]);
    });

    it('has a tab for each graph the file has values for, in order', async () => {
        expect((await mountGraphs('loop')).ids()).toEqual(['elevation', 'speed']);
        expect((await mountGraphs('sensors-v2')).ids()).toEqual([
            'elevation',
            'speed',
            'heart_rate',
            'cadence',
            'temperature',
        ]);
        expect((await mountGraphs('route-only')).ids()).toEqual(['elevation']);
    });

    it('has the pace tab instead of the speed tab when the pace is chosen', async () => {
        expect((await mountGraphs('loop', 'pace')).ids()).toEqual(['elevation', 'pace']);
    });

    it('says why there is no height graph for a file without heights, and still has the speed', async () => {
        const { host, ids, shown } = await mountGraphs('no-heights');

        expect(host.querySelector('[data-graph="no-heights"]')!.textContent!.trim()).toBe(
            'Filen har ingen høyder, så det finnes ingen høydeprofil å vise.',
        );
        expect(ids()).toEqual(['speed']);
        expect(shown()).toEqual(['speed']);
    });

    it('keeps the distance slider for a file with nothing to plot, where a keyboard finds a place', async () => {
        const text = fixtureText('no-heights').replace(/<time>.*?<\/time>/g, '');
        const { host, cursor, shown } = await mountGraphs((await openForEditing(text)).track());

        expect(shown()).toEqual([]);
        expect(host.querySelector('[data-graph="no-heights"]')).not.toBeNull();
        const slider = host.querySelector<HTMLInputElement>('[data-graph="slider"]')!;
        slider.focus();
        await press(slider, 'End');
        expect(cursor.distance.value).toBe(Number(slider.max));
    });

    it('has one hint, which the graph is described by', async () => {
        const { host } = await mountGraphs('sensors-v1');

        const hints = host.querySelectorAll('#gpx-graph-hint');
        expect(hints).toHaveLength(1);
        expect(hints[0]!.textContent).toContain('piltastene');
        for (const plot of host.querySelectorAll('[data-graph="plot"]')) {
            expect(plot.getAttribute('aria-describedby')).toBe('gpx-graph-hint');
        }
    });

    it('says how many breaks there are, once for all the graphs, and nothing when there are none', async () => {
        expect((await mountGraphs('two-segments')).host.textContent).toContain('Antall brudd: 1.');
        expect((await mountGraphs('loop')).host.textContent).not.toContain('Antall brudd');
    });

    it('draws nothing at all for a file of waypoints only', async () => {
        const { host } = await mountGraphs('waypoints-only');

        expect(host.querySelector('[data-graph-id]')).toBeNull();
        expect(host.querySelector('[data-graph-tab]')).toBeNull();
        expect(host.querySelector('#gpx-graph-hint')).toBeNull();
    });

    it('speaks the language of the page', async () => {
        const { host, tab } = await mountGraphs('loop', 'speed', 'en', en);

        expect([...host.querySelectorAll('[role="tab"]')].map((button) => button.textContent!.trim())).toEqual([
            'Elevation profile',
            'Speed',
        ]);
        expect(host.querySelector('[role="tablist"]')!.getAttribute('aria-label')).toBe('Graphs');
        tab('speed').click();
        await nextTick();
        expect(host.querySelector('[data-graph="plot"]')!.getAttribute('aria-label')).toContain('Speed');
    });
});

// R48: the tool says once that what it draws is smoothed, and that the file is not changed.
describe('the line about smoothing', () => {
    const note = (host: Element) => host.querySelectorAll('[data-testid="gpx-smooth-note"]');

    it('is there once for a file with times, in the page’s language, and stays when the tab changes', async () => {
        const { host, tab } = await mountGraphs('loop', 'speed', 'nb', undefined, true);

        expect(note(host)).toHaveLength(1);
        expect(note(host)[0]!.textContent!.trim()).toBe(nb['gpx.smooth_note']);
        tab('speed').click();
        await nextTick();
        expect(note(host)).toHaveLength(1);
    });

    it('is not there for a file without times, which is drawn as it is, nor on a page that did not ask for it', async () => {
        expect(note((await mountGraphs('no-times', 'speed', 'nb', undefined, true)).host)).toHaveLength(0);
        expect(note((await mountGraphs('loop')).host)).toHaveLength(0);
    });
});

// The map's playback moves the cursor once per frame; a screen reader told each of them falls behind.
describe('what a screen reader hears of the cursor', () => {
    afterEach(() => vi.useRealTimers());

    it('moves the compact thumb on each frame but speaks only the latest playback distance', async () => {
        const track = await fixtureTrack('meridian-line');
        const cursor = createTripCursor();
        const host = mountVapor(TripGraphs, {
            track,
            cursor,
            speedStyle: 'speed',
            suggestions: [],
            focusedSuggestion: null,
            collapsed: true,
        });
        const slider = host.querySelector<HTMLInputElement>('[data-graph="slider"]')!;
        expect(host.querySelector('[data-graph="plot"]')).toBeNull();
        vi.useFakeTimers();
        cursor.fromMap(100, true);
        await nextTick();
        expect(slider.valueAsNumber).toBe(100);
        expect(slider.getAttribute('aria-valuetext')).toBe('0 m');
        cursor.fromMap(200, true);
        await nextTick();
        vi.advanceTimersByTime(1000);
        await nextTick();
        expect(slider.getAttribute('aria-valuetext')).toBe('200 m');
        cursor.fromGraph(300);
        await nextTick();
        expect(slider.getAttribute('aria-valuetext')).toBe('300 m');
    });

    async function listen() {
        const { host, cursor } = await mountGraphs('meridian-line');
        const plot = host.querySelector('[data-graph="plot"]')!;
        vi.useFakeTimers();
        /** Lets the page catch up with what moved, then `ms` pass. */
        const after = async (ms: number) => {
            await nextTick();
            vi.advanceTimersByTime(ms);
            await nextTick();
        };
        return { cursor, after, place: () => plot.getAttribute('aria-valuenow'), plot };
    }

    it('is told once a second while the map plays, the last place when it stops', async () => {
        const { cursor, after, place, plot } = await listen();
        cursor.fromGraph(1000);
        await after(0);
        const words = plot.getAttribute('aria-valuetext');

        for (let frame = 1; frame <= 9; frame++) {
            cursor.fromMap(1000 + frame * 100, true);
            await after(100);
        }
        expect(place()).toBe('1000');
        expect(plot.getAttribute('aria-valuetext')).toBe(words);
        await after(100);
        expect(place()).toBe('1900');
        expect(plot.getAttribute('aria-valuetext')).not.toBe(words);

        // Nothing more moves: nothing more is said, and nothing is left waiting.
        cursor.fromMap(2000, true);
        await after(1000);
        expect(place()).toBe('2000');
        expect(vi.getTimerCount()).toBe(0);
    });

    it('is told at once what the visitor moves, on the graph or by choosing a point, during playback too', async () => {
        const { cursor, after, place } = await listen();
        cursor.fromMap(100, true);
        await after(100);

        cursor.fromGraph(4000);
        await after(0);
        expect(place()).toBe('4000');
        // What playback left waiting does not come back over it.
        await after(2000);
        expect(place()).toBe('4000');

        // A point chosen while editing moves the cursor from the map's side, and is the visitor's own move.
        cursor.fromMap(200);
        await after(0);
        expect(place()).toBe('200');
        cursor.fromMap(300);
        await after(0);
        expect(place()).toBe('300');
    });
});

describe('the tabs', () => {
    it('are a tab list whose tabs control the one panel, with the chosen one selected and the only one in the tab order', async () => {
        const { host, tab } = await mountGraphs('sensors-v1');

        const tabs = [...host.querySelectorAll<HTMLElement>('[role="tab"]')];
        expect(tabs.map((button) => button.getAttribute('aria-selected'))).toEqual([
            'true',
            'false',
            'false',
            'false',
            'false',
        ]);
        expect(tabs.map((button) => button.tabIndex)).toEqual([0, -1, -1, -1, -1]);
        const panel = host.querySelector('[role="tabpanel"]')!;
        expect(panel.id).toBe(tab('elevation').getAttribute('aria-controls'));
        expect(panel.getAttribute('aria-labelledby')).toBe(tab('elevation').id);
    });

    it('draw the graph of the tab chosen with a click, and only that one', async () => {
        const { tab, shown } = await mountGraphs('sensors-v1');
        expect(shown()).toEqual(['elevation']);

        tab('heart_rate').click();
        await nextTick();

        expect(shown()).toEqual(['heart_rate']);
        expect(tab('heart_rate').getAttribute('aria-selected')).toBe('true');
        expect(tab('heart_rate').tabIndex).toBe(0);
        expect(tab('elevation').tabIndex).toBe(-1);
    });

    it('move with the arrow keys, round the ends, and with Home and End, and choose the tab they land on', async () => {
        const { host, tab, shown } = await mountGraphs('sensors-v1');
        const list = host.querySelector<HTMLElement>('[role="tablist"]')!;

        await press(tab('elevation'), 'ArrowRight');
        expect(shown()).toEqual(['speed']);
        await nextTick();
        expect(document.activeElement).toBe(tab('speed'));

        await press(tab('speed'), 'ArrowLeft');
        await press(tab('elevation'), 'ArrowLeft');
        // Left of the first is the last.
        expect(shown()).toEqual(['temperature']);
        await press(tab('temperature'), 'ArrowRight');
        expect(shown()).toEqual(['elevation']);

        await press(tab('elevation'), 'End');
        expect(shown()).toEqual(['temperature']);
        await press(tab('temperature'), 'Home');
        expect(shown()).toEqual(['elevation']);

        // A key that is not the tabs' is left alone, for the page (the editor's shortcuts, the plot's own keys).
        expect((await press(tab('elevation'), 'ArrowDown')).defaultPrevented).toBe(false);
        expect((await press(tab('elevation'), 'ArrowRight')).defaultPrevented).toBe(true);
        expect(list.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
    });

    it('draw the pace graph under the pace tab, the speed graph’s place', async () => {
        const { tab, shown } = await mountGraphs('loop', 'pace');

        tab('pace').click();
        await nextTick();

        expect(shown()).toEqual(['pace']);
    });
});

describe('the reading beside the tabs', () => {
    it('is empty until there is a cursor, then the distance and the value of the chosen graph, and follows the other tabs', async () => {
        const { cursor, readout, tab } = await mountGraphs('sensors-v1');
        expect(readout()).toBe('');

        cursor.fromMap(500);
        await nextTick();
        const height = readout();
        // The point nearest 500 m (the file is under 800 m long), then the height there.
        expect(height).toMatch(/^(49|50)\d m · [\d\s\u00a0]+ m$/);

        tab('heart_rate').click();
        await nextTick();
        // The same place, another value: the one cursor is shared.
        expect(readout()).toMatch(/^(49|50)\d m · [\d\s\u00a0]+ slag\/min$/);
        expect(readout().split(' · ')[0]).toBe(height.split(' · ')[0]);
    });

    it('says unknown where the file has no value, and never zero', async () => {
        const track = await trackOf([
            [
                [8, 61, 100],
                [8.01, 61, null],
                [8.02, 61, 120],
            ],
        ]);
        const { cursor, readout } = await mountGraphs(track);

        cursor.fromMap(track.distance[1]!);
        await nextTick();

        // The graph's own word for it (`gpx.graph.unknown`), not the comparison table's.
        expect(readout().endsWith(` · ${nb['gpx.graph.unknown']}`)).toBe(true);
        expect(nb['gpx.graph.unknown']).toBe('ukjent');
        expect(readout()).not.toMatch(/ · 0 m$/);
    });

    it('is the cursor of the map: moving it on the graph moves it on the page, and the sentence stays with the slider', async () => {
        const { host, cursor } = await mountGraphs('loop');

        cursor.fromMap(100);
        await nextTick();

        const plot = host.querySelector('[data-graph="plot"]')!;
        expect(plot.getAttribute('aria-valuetext')).toMatch(/^Høyde [\d\s\u00a0]+ m etter /);
        expect(host.querySelector('[data-graph="readout"]')!.textContent).not.toContain('etter');
    });
});
