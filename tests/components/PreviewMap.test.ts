// Exercise the publishing preview's camera and markers without loading WebGL or tiles.
import { expect, it, vi } from 'vite-plus/test';
import { h, shallowRef, type Component } from 'vue';
import PreviewMap from '../../resources/js/route-library/PreviewMap.vue';
import type { Place } from '../../resources/js/route-library/route';
import { fakeMap } from '../unit/fake-map';
import { mountPage } from './mount';

const view = fakeMap();
const loaded = vi.fn();
vi.mock('../../resources/js/gpx/map-style', () => ({ fetchStyle: async () => ({}) }));
vi.mock('../../resources/js/map/live-style', () => ({ liveStyle: () => ({}) }));
vi.mock('../../resources/js/map/live', () => ({
    registerProtocols: vi.fn(),
    compactPreviewCredits: vi.fn(),
    Marker: (view.live as { Marker: unknown }).Marker,
    LngLatBounds: class {
        extend() {}
    },
    Map: vi.fn(function () {
        return { ...view.map, once: loaded, resize: vi.fn(), remove: vi.fn() };
    }),
}));

it('focuses a change before load, keeps it in view on resize and shows a removed place only while inspecting it', async () => {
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
