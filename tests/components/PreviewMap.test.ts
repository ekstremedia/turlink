// The small map beside a route that is about to be published, in poor signal: an outline of the route stands in until the map
// comes, and it does come. The map's own code is a stand-in; tests/browser/route-library.spec.ts has the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { h, shallowRef, type Component } from 'vue';
import type { Place } from '../../resources/js/route-library/route';
import { fakeMap } from '../unit/fake-map';
import PreviewMap from '../../resources/js/route-library/PreviewMap.vue';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import { mountPage, unmountPages } from './mount';

let view: ReturnType<typeof fakeMap>;
const loaded = vi.fn();
const watched = vi.fn();
const named = vi.fn();
const makeMap = vi.fn(function () {
    return { ...view.map, once: loaded, resize: vi.fn(), remove: vi.fn() };
});
vi.mock('../../resources/js/map/live', async () => ({
    registerProtocols: vi.fn(),
    compactPreviewCredits: vi.fn(),
    nameMap: (...args: unknown[]) => named(...args),
    watchLostTiles: watched,
    isLostTile: (await import('../../resources/js/map/live-style')).isLostTile,
    Map: makeMap,
    LngLatBounds: class {
        extend() {}
    },
    get Marker() {
        return (view.live as { Marker: unknown }).Marker;
    },
}));

const outdoor = JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as object;
let online = false;
const mount = () =>
    mountPage(PreviewMap, {
        points: [
            [10, 60],
            [10.01, 60.01],
        ],
        first: 0,
        last: 1,
        places: [],
        tilesUrl: '/tiles',
        label: 'Kart',
    });

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    forgetStyle();
    view = fakeMap();
    makeMap.mockClear();
    loaded.mockClear();
    watched.mockClear();
    named.mockClear();
    online = false;
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
            if (!online) throw new TypeError('Failed to fetch');
            return Response.json(outdoor);
        }),
    );
});
afterEach(() => {
    unmountPages();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('the preview of a route in poor signal', () => {
    it('gets its map when the signal is back, one, which asks again for the tiles it lost', async () => {
        const host = mount();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        expect(host.querySelector('[data-testid="plan-preview"] svg path')).not.toBeNull();
        online = true;
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() => expect(makeMap).toHaveBeenCalledTimes(1));
        expect(watched).toHaveBeenCalledWith(makeMap.mock.results[0]!.value, {
            terrain: expect.stringMatching(/^pmtiles:.*terrain.*\/{z}\/{x}\/{y}$/),
        });
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(makeMap).toHaveBeenCalledTimes(1);
        // The map's own name, and that of its credits, would be English otherwise.
        expect(named.mock.calls).toEqual([[host.querySelector('.plan-map-canvas'), 'nb']]);
    });

    it('writes to the console what goes wrong with the map, and not every tile that was lost', async () => {
        online = true;
        mount();
        await vi.waitFor(() => expect(makeMap).toHaveBeenCalledTimes(1));
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        view.fire('error', { sourceId: 'basemap', tile: {}, error: new TypeError('Failed to fetch') });
        expect(logged).not.toHaveBeenCalled();
        const broken = new Error('layers.water.paint: unknown property');
        view.fire('error', { error: broken });
        expect(logged.mock.calls).toEqual([[broken]]);
        logged.mockRestore();
    });

    it('looks at a place that is pressed, and leaves a double press to the zoom', async () => {
        online = true;
        mount();
        await vi.waitFor(() => expect(makeMap).toHaveBeenCalledTimes(1));
        const at = [10.005, 60.002];
        view.fire('click', { lngLat: at, originalEvent: { detail: 2 } });
        expect(view.moves).toEqual([]);
        view.fire('click', { lngLat: at, originalEvent: { detail: 1 } });
        expect(view.moves.map(({ how, to }) => [how, (to as { center: unknown }).center])).toEqual([['ease', at]]);
    });

    it('asks for nothing once it is closed', async () => {
        mount();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        unmountPages();
        online = true;
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(makeMap).toHaveBeenCalledTimes(0);
    });
});

it('focuses a change before load, keeps it in view on resize and shows a removed place only while inspecting it', async () => {
    online = true;
    const added: Place = { kind: 'hut', lon: 10.002, lat: 60.003, name: 'Cabin', note: '' };
    const removed: Place = { kind: 'parking', lon: 10.007, lat: 60.008, name: 'Parking', note: '' };
    const preview = shallowRef<{ showPlace(place: Place): void; fit(): void }>();
    const host = mountPage({
        render: () =>
            h(PreviewMap as unknown as Component, {
                ref: preview,
                points: [
                    [10, 60, null],
                    [10.01, 60.01, null],
                ],
                first: 0,
                last: 1,
                places: [added],
                tilesUrl: '/tiles',
                label: 'Preview',
            }),
    });
    Object.defineProperties(host.querySelector('.plan-map-canvas')!, {
        clientWidth: { value: 300 },
        clientHeight: { value: 180 },
    });
    preview.value!.showPlace(added);
    await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
    loaded.mock.calls[0]![1]();
    expect(view.camera).toMatchObject({ lng: added.lon, lat: added.lat });
    expect(view.camera.zoom).toBeGreaterThanOrEqual(16);
    expect(view.container.querySelectorAll('.plan-place')).toHaveLength(1);
    expect(view.container.querySelectorAll('.plan-place-focus')).toHaveLength(1);
    view.fire('resize');
    expect(view.moves.at(-1)?.to).toMatchObject({ center: [added.lon, added.lat] });

    preview.value!.showPlace(removed);
    expect(view.camera).toMatchObject({ lng: removed.lon, lat: removed.lat });
    expect(view.container.querySelectorAll('.plan-place')).toHaveLength(2);
    expect(view.container.querySelectorAll('.plan-place-focus')).toHaveLength(1);
    preview.value!.fit();
    expect(view.moves.at(-1)?.how).toBe('fit');
    expect(view.container.querySelectorAll('.plan-place')).toHaveLength(1);
    expect(view.container.querySelector('.plan-place-focus')).toBeNull();
});
