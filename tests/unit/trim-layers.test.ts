// The cut on the map, with a fake map: how the line splits into kept and cut, the markers at the new ends, a long track drawn
// thinned, one drawing a frame, and the end being moved kept in view.
import { describe, expect, it } from 'vite-plus/test';
import { effectScope, nextTick, shallowRef } from 'vue';
import { useWalkPreview } from '../../resources/js/components/trip-editor/walk-preview';
import {
    DRAWN_LIMIT,
    drawnFixes,
    installTrimLayers,
    TRIM_CUT_LAYER,
    TRIM_ENDS_LAYER,
    TRIM_KEPT_LAYER,
    TRIM_SOURCE,
    trimData,
    type Padding,
    type TrimMap,
    type TrimPlace,
} from '../../resources/js/map/trim-layers';

/** A line going east, a fix every 0.001 degrees: fix `i` is at x = 100 + 100 i on a map 1000 px wide. */
const line = (count: number): TrimPlace[] => Array.from({ length: count }, (_, i) => ({ lat: 60, lon: i / 1000 }));

function fakeMap() {
    const sources = new Map<string, { data: any; drawn: number; setData(data: any): void }>();
    const layers = new Map<string, any>();
    const moves: Array<{ center: [number, number]; offset: [number, number]; duration: number }> = [];
    const map: TrimMap = {
        getSource: (id) => sources.get(id),
        addSource: (id, spec) => {
            const source = {
                data: (spec as any).data,
                drawn: 0,
                setData(data: any) {
                    source.data = data;
                    source.drawn++;
                },
            };
            sources.set(id, source);
        },
        removeSource: (id) => void sources.delete(id),
        getLayer: (id) => layers.get(id),
        addLayer: (layer) => void layers.set(layer.id, layer),
        removeLayer: (id) => void layers.delete(id),
        getContainer: () => ({ clientWidth: 1000, clientHeight: 600 }),
        project: ([lon]) => ({ x: 100 + lon * 100_000, y: 300 }),
        easeTo: (options) => void moves.push(options),
    };
    const source = () => sources.get(TRIM_SOURCE)!;
    return { map, layers, sources, moves, source };
}

/** Animation frames the test lets pass. */
function frames() {
    let waiting: Array<() => void> = [];
    return {
        clock: { request: (callback: () => void) => waiting.push(callback), cancel: () => void (waiting = []) },
        pass: () => {
            const now = waiting;
            waiting = [];
            now.forEach((callback) => callback());
        },
    };
}

function install(count: number, padding?: Padding) {
    const fake = fakeMap();
    const frame = frames();
    const layers = installTrimLayers(fake.map, line(count), { frames: frame.clock, room: () => padding ?? null });
    const set = (from: number | null, to: number | null) => {
        layers.set(from, to);
        frame.pass();
    };
    return { ...fake, ...frame, trim: layers, set };
}

const part = (data: any, name: string) => data.features.filter((feature: any) => feature.properties.part === name);
const lons = (data: any, name: string) =>
    part(data, name)[0].geometry.coordinates.map((segment: Array<[number, number]>) =>
        segment.map(([lon]) => Math.round(lon * 1000)),
    );
const ends = (data: any) =>
    part(data, 'end').map((feature: any) => [
        feature.properties.end,
        Math.round(feature.geometry.coordinates[0] * 1000),
    ]);

describe('the split into kept and cut', () => {
    it('keeps the whole line until an end is cut, with a marker at each end', () => {
        const { source, layers } = install(6);

        expect(lons(source().data, 'kept')).toEqual([[0, 1, 2, 3, 4, 5]]);
        expect(lons(source().data, 'cut')).toEqual([]);
        expect(ends(source().data)).toEqual([
            ['from', 0],
            ['to', 5],
        ]);
        expect(layers.get(TRIM_CUT_LAYER).paint['line-dasharray']).toEqual([1.5, 1.5]);
        expect(layers.get(TRIM_KEPT_LAYER).paint['line-dasharray']).toBeUndefined();
        expect(layers.has(TRIM_ENDS_LAYER)).toBe(true);
        // Kept over cut, and the markers over both.
        expect([...layers.keys()].indexOf(TRIM_CUT_LAYER)).toBeLessThan([...layers.keys()].indexOf(TRIM_KEPT_LAYER));
        expect([...layers.keys()].at(-1)).toBe(TRIM_ENDS_LAYER);
    });

    it('draws each cut end to the new end’s fix, and moves the markers there', () => {
        const { set, source } = install(6);

        set(1, 3);

        expect(lons(source().data, 'cut')).toEqual([
            [0, 1],
            [3, 4, 5],
        ]);
        expect(lons(source().data, 'kept')).toEqual([[1, 2, 3]]);
        expect(ends(source().data)).toEqual([
            ['from', 1],
            ['to', 3],
        ]);
    });

    it('joins nothing across a break', () => {
        const places = line(8);
        places[4]!.gap = true;
        const data = trimData(places, drawnFixes(places), 2, 6);

        expect(lons(data, 'kept')).toEqual([
            [2, 3],
            [4, 5, 6],
        ]);
        expect(lons(data, 'cut')).toEqual([
            [0, 1, 2],
            [6, 7],
        ]);
    });

    it('fades a middle removal to both retained neighbours without inventing a bridge across a gap', () => {
        const places = line(10);
        places[5]!.gap = true;
        const data = trimData(places, drawnFixes(places), 3, 6, false);

        expect(lons(data, 'kept')).toEqual([
            [0, 1, 2],
            [7, 8, 9],
        ]);
        expect(lons(data, 'cut')).toEqual([
            [2, 3, 4],
            [5, 6, 7],
        ]);
        expect(ends(data)).toEqual([
            ['from', 0],
            ['to', 9],
        ]);
    });

    it('moves the markers when removal includes an endpoint and leaves none if everything is cut', () => {
        const places = line(6);
        const remove = (first: number, last: number) => trimData(places, drawnFixes(places), first, last, false);

        expect(ends(remove(0, 2))).toEqual([
            ['from', 3],
            ['to', 5],
        ]);
        expect(ends(remove(4, 5))).toEqual([
            ['from', 0],
            ['to', 3],
        ]);
        expect(ends(remove(0, 5))).toEqual([]);
        expect(lons(remove(2, 2), 'cut')).toEqual([[1, 2, 3]]);
    });

    it('draws a long track thinned, with the two ends and each segment’s exactly', () => {
        const places = Array.from({ length: 20_000 }, (_, i) => ({ lat: 60, lon: i / 1000, gap: i === 9_999 }));
        const drawn = drawnFixes(places);

        expect(drawn.length).toBeLessThanOrEqual(DRAWN_LIMIT + 4);
        expect(drawn).toEqual(expect.arrayContaining([0, 9_998, 9_999, 19_999]));
        const [first, second] = lons(trimData(places, drawn, 7, 19_992), 'kept');
        expect([first[0], first.at(-1), second[0], second.at(-1)]).toEqual([7, 9_998, 9_999, 19_992]);
    });
});

describe('on the map', () => {
    it('draws once a frame however often a handle moves', () => {
        const { trim, pass, source } = install(6);

        trim.set(1, null);
        trim.set(2, null);
        trim.set(3, null);
        expect(source().drawn).toBe(1);
        pass();

        expect(source().drawn).toBe(2);
        expect(ends(source().data)[0]).toEqual(['from', 3]);
    });

    it('keeps the end being moved in view, and leaves the map alone while it can be seen', () => {
        const { set, moves } = install(20);

        set(null, 5);
        expect(moves).toEqual([]);
        // Fix 9 lies at x 1000, outside the 40 px margin: the end that moved is shown, not the other.
        set(null, 9);
        set(1, 9);

        expect(moves).toEqual([{ center: [0.009, 60], offset: [0, 0], duration: 250 }]);
    });

    it('takes the panes over the map into account', () => {
        const { set, moves } = install(20, { left: 36, top: 150, right: 72, bottom: 250 });

        set(null, 9);

        expect(moves[0]!.offset).toEqual([-18, -50]);
    });

    it('puts its layers back on a style that was made again', () => {
        const { set, layers, sources, source } = install(6);
        layers.clear();
        sources.clear();

        set(1, null);

        expect(layers.size).toBe(5);
        expect(lons(source().data, 'kept')).toEqual([[1, 2, 3, 4, 5]]);
    });

    it('takes everything away, a drawing that waits included', () => {
        const { trim, pass, layers, sources } = install(6);

        trim.set(1, null);
        trim.destroy();
        pass();
        trim.set(2, null);
        pass();

        expect(layers.size).toBe(0);
        expect(sources.size).toBe(0);
    });
});

/** A saved walk already has a red route, endpoint markers and an edit layer. A style restart recreates those first. */
function savedWalk() {
    const fake = fakeMap();
    const { layers, sources } = fake;
    const frame = frames();
    const line = 'kart3d-route-line';
    const handles = 'trip-edit-handles';
    const map = {
        ...fake.map,
        getLayoutProperty: (id: string) => layers.get(id).visibility,
        setLayoutProperty: (id: string, _: string, value: string) => (layers.get(id).visibility = value),
        getPaintProperty: (id: string) => layers.get(id).colour,
    };
    const listeners = new Set<(event: { map: typeof map }) => void>();
    const reload = () => {
        layers.clear();
        sources.clear();
        layers.set(line, { colour: 'red', visibility: 'visible' });
        layers.set('kart3d-route-casing', { colour: 'white' });
        layers.set('kart3d-route-start', { colour: 'green' });
        layers.set('kart3d-route-end', { colour: 'black' });
        layers.set('kart3d-route-walked-line', { visibility: 'none' });
        layers.set(handles, {});
        for (const listener of listeners) listener({ map });
    };
    reload();
    const viewer = {
        getMap: () => map,
        onStyleLoad(listener: (event: { map: typeof map }) => void) {
            listeners.add(listener);
            listener({ map });
            return () => listeners.delete(listener);
        },
    };
    const track = {
        pointCount: 20,
        starts: [0, 10],
        lon: Float64Array.from({ length: 20 }, (_, i) => i / 1000),
        lat: new Float64Array(20).fill(60),
    };
    const range = shallowRef<{ first: number; last: number; trim: boolean } | null>(null);
    const editing = { map: shallowRef({ viewer }), focusedSuggestion: shallowRef<number | null>(null) };
    const draft = { editing, ready: shallowRef({ track }), range };
    const scope = effectScope();
    scope.run(() => useWalkPreview(draft as unknown as Parameters<typeof useWalkPreview>[0], frame.clock));
    const set = async (cut: typeof range.value) => {
        range.value = cut;
        await nextTick();
        frame.pass();
    };
    return { ...fake, ...frame, line, handles, editing, range, scope, set, reload, listeners };
}

describe('cutting a saved walk', () => {
    it('reuses the overlay while dragging, preserves gaps and colours, and keeps the camera still', async () => {
        const { set, line, handles, layers, moves, source, sources, scope, listeners } = savedWalk();
        await set({ first: 1, last: 18, trim: true });
        const overlay = source();
        expect(layers.get(line).visibility).toBe('none');
        expect(layers.get(handles).visibility).toBe('none');
        expect(layers.get(TRIM_KEPT_LAYER).paint['line-color']).toBe('red');
        expect(layers.get(TRIM_CUT_LAYER).paint['line-opacity']).toBeLessThan(0.5);
        expect(layers.get(TRIM_ENDS_LAYER).paint['circle-color'].slice(-2)).toEqual(['green', 'black']);
        expect(ends(overlay.data)).toEqual([
            ['from', 1],
            ['to', 18],
        ]);

        await set({ first: 8, last: 12, trim: false });
        expect(source()).toBe(overlay);
        expect(overlay.drawn).toBe(2);
        expect(lons(overlay.data, 'cut')).toEqual([
            [7, 8, 9],
            [10, 11, 12, 13],
        ]);
        expect(moves).toEqual([]);
        await set(null);
        expect(layers.get(line).visibility).toBe('visible');
        expect(layers.get(handles).visibility).toBeUndefined();
        expect(layers.get('kart3d-route-walked-line').visibility).toBe('none');
        expect(sources.size).toBe(0);
        expect(listeners.size).toBe(0);
        scope.stop();
    });

    it('restores the preview on a new style and drops queued work on close or GPS focus', async () => {
        const { set, reload, line, layers, editing, sources, pass, source, listeners, scope } = savedWalk();
        await set({ first: 12, last: 14, trim: true });
        reload();
        pass();
        expect(layers.get(line).visibility).toBe('none');
        expect(lons(source().data, 'kept')).toEqual([[12, 13, 14]]);
        editing.focusedSuggestion.value = 0;
        await nextTick();
        expect(layers.get(line).visibility).toBe('visible');
        expect(sources.size).toBe(0);
        editing.focusedSuggestion.value = null;
        await nextTick();
        scope.stop();
        pass();
        expect(layers.get(line).visibility).toBe('visible');
        expect(listeners.size).toBe(0);
        expect(sources.size).toBe(0);
    });
});
