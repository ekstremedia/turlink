// Exercise placement with a synthetic map so no browser test needs tiles or WebGL.
import { h, shallowRef } from 'vue';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import PhotoMap from '../../resources/js/route-photos/PhotoMap.vue';
import { fetchStyle } from '../../resources/js/gpx/map-style';
import { mountPage, nextTick, unmountPages } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);
vi.mock('../../resources/js/gpx/map-style', () => ({ fetchStyle: vi.fn(async () => ({})) }));

const extend = vi.fn(),
    created = vi.fn(),
    stop = vi.fn();
const events = new EventTarget();
const map = {
    fitBounds: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    jumpTo: vi.fn(),
    remove: vi.fn(),
    project: () => ({ x: 10, y: 10 }),
    getContainer: () => document.body,
    setLayoutProperty: vi.fn(),
    getSource: () => undefined,
    on: (name: string, listener: EventListener) => events.addEventListener(name, listener),
    once: (name: string, listener: EventListener) => events.addEventListener(name, listener, { once: true }),
};
const setLngLat = vi.fn();
vi.mock('../../resources/js/map/live', () => ({
    CONTOUR_SOURCE: 'contours',
    registerProtocols: vi.fn(),
    liveStyle: () => ({ sources: {}, layers: [] }),
    terrainOf: () => ({ tiles: [] }),
    watchLostTiles: vi.fn(),
    compactPreviewCredits: vi.fn(),
    showDetails: vi.fn(),
    whenContours: () => stop,
    LngLatBounds: class {
        extend = extend;
    },
    Map: class {
        constructor(options: unknown) {
            created(options);
            Object.assign(this, map);
        }
    },
    Marker: class {
        element: HTMLElement;
        constructor({ element }: { element: HTMLElement }) {
            this.element = element;
        }
        getElement() {
            return this.element;
        }
        setLngLat = setLngLat;
        addTo() {
            document.body.append(this.element);
        }
        remove() {
            this.element.remove();
        }
    },
}));
const line = [
    [1, 2],
    [3, 4],
];
const props = { lines: [line, [[5, 6]]], t: (key: string) => key, point: { lon: 7, lat: 8 } };
afterEach(() => vi.unstubAllGlobals());

it('frames the reviewed pin and route, picks coordinates and moves the pin without rebuilding the map', async () => {
    const disconnect = vi.fn();
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            disconnect = disconnect;
        },
    );
    const point = shallowRef<typeof props.point | null>(props.point);
    const onPick = vi.fn();
    const host = mountPage({
        render: () => h(PhotoMap as never, { ...props, point: point.value, review: true, onPick }),
    });
    await vi.dynamicImportSettled();
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(extend.mock.calls).toEqual([[[1, 2]], [[3, 4]], [[7, 8]]]);
    expect(created.mock.calls[0]![0].style.sources.placement.data.coordinates).toEqual([line]);
    expect(setLngLat).toHaveBeenCalledWith([7, 8]);
    events.dispatchEvent(Object.assign(new Event('click'), { lngLat: { lng: 3, lat: 4 } }));
    expect(onPick).toHaveBeenCalledWith({ lon: 3, lat: 4 });
    point.value = { lon: 3, lat: 4 };
    await nextTick();
    expect(map.jumpTo).toHaveBeenLastCalledWith({ center: [3, 4] });
    expect(setLngLat).toHaveBeenLastCalledWith([3, 4]);
    expect(document.querySelectorAll('.photo-map-pin')).toHaveLength(1);
    point.value = null;
    await nextTick();
    expect(document.querySelector('.photo-map-pin')).toBeNull();
    expect(created).toHaveBeenCalledTimes(1);

    events.dispatchEvent(new Event('load'));
    expect(map.setLayoutProperty).toHaveBeenCalledWith('hillshade', 'visibility', 'visible');
    host.querySelector<HTMLButtonElement>('.photo-relief')!.click();
    await nextTick();
    expect(map.setLayoutProperty).toHaveBeenLastCalledWith('hillshade', 'visibility', 'none');
    expect(stop).toHaveBeenCalled();
    for (const button of host.querySelectorAll('.photo-camera button')) (button as HTMLButtonElement).click();
    expect(map.zoomIn).toHaveBeenCalledOnce();
    expect(map.zoomOut).toHaveBeenCalledOnce();
    expect(map.fitBounds).toHaveBeenCalledOnce();
    unmountPages();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(map.remove).toHaveBeenCalledOnce();
});

it.each([
    [true, 'admin.reviews.position_failed'],
    [false, 'community.photos.map_failed'],
] as const)('explains unavailable maps and hides controls for review=%s', async (review, message) => {
    vi.mocked(fetchStyle).mockRejectedValueOnce(new Error('offline'));
    const host = mountPage(PhotoMap, { ...props, review });
    await vi.dynamicImportSettled();
    expect(host.querySelector('[role=alert]')?.textContent).toBe(message);
    expect(host.querySelector('button')).toBeNull();
});
