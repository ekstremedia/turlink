// The map of a live link while the signal comes and goes: its code and its style, its contour lines and its tiles. MapLibre needs
// WebGL, so the library is a stand-in here and everything of ours around it is real; the real one is in
// tests/browser/public-walk.spec.ts.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { defineComponent, h, shallowRef } from 'vue';
import PublicWalkMap from '../../resources/js/components/PublicWalkMap.vue';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import type { XY } from '../../resources/js/trips/public-walk';
import { mountPage, nextTick, unmountPages } from './mount';

type Handler = (event?: any) => void;

/** What the library's stand-in remembers: the maps made, the scripts its workers were given, and what those answer. */
const library = vi.hoisted(() => ({
    maps: [] as any[],
    scripts: vi.fn((_url: string) => Promise.resolve()),
    handlers: new Map<string, () => Promise<void>>(),
    webgl: true,
}));

vi.mock('maplibre-gl', () => ({
    Map: class {
        handlers = new Map<string, Set<Handler>>();
        sources = new Map<string, Record<string, unknown>>();
        layers: Array<{ id: string; layout: Record<string, unknown> }> = [];
        removed = 0;
        refreshTiles = vi.fn();
        fitBounds = vi.fn();
        constructor(readonly options: { container: HTMLElement; style: any }) {
            if (!library.webgl) throw new Error('Failed to initialize WebGL');
            library.maps.push(this);
            this.setStyle(options.style);
        }
        /** The style is there when the test says `emit('style.load')`. */
        setStyle(style: any) {
            this.sources = new Map(Object.entries(style.sources).map(([id, spec]) => [id, { ...(spec as object) }]));
            this.layers = style.layers.map((layer: any) => ({ ...layer, layout: { ...layer.layout } }));
        }
        on(type: string, handler: Handler) {
            (this.handlers.get(type) ?? this.handlers.set(type, new Set()).get(type)!).add(handler);
        }
        once(type: string, handler: Handler) {
            this.on(type, handler);
        }
        off(type: string, handler: Handler) {
            this.handlers.get(type)?.delete(handler);
        }
        emit(type: string, event?: unknown) {
            for (const handler of this.handlers.get(type) ?? []) handler(event);
        }
        getSource = (id: string) => this.sources.get(id);
        addSource = (id: string, spec: Record<string, unknown>) => void this.sources.set(id, { ...spec, setData() {} });
        getLayer = (id: string) => this.layers.find((layer) => layer.id === id);
        addLayer(layer: any, before?: string) {
            const at = this.layers.findIndex(({ id }) => id === before);
            this.layers.splice(at < 0 ? this.layers.length : at, 0, { ...layer, layout: { ...layer.layout } });
        }
        setLayoutProperty = (id: string, name: string, value: unknown) =>
            void (this.getLayer(id)!.layout[name] = value);
        setFilter() {}
        getZoom = () => 12;
        getMinZoom = () => 0;
        getMaxZoom = () => 20;
        remove() {
            this.removed++;
            this.emit('remove');
        }
    },
    Marker: class {
        setLngLat = () => this;
        getLngLat = () => ({ lng: 0, lat: 0 });
        addTo = () => this;
        remove() {}
    },
    LngLatBounds: class {
        extend() {}
        isEmpty = () => false;
    },
    AttributionControl: class {
        onAdd = () => Object.assign(document.createElement('div'), { className: 'attribution' });
        onRemove() {}
    },
    addProtocol() {},
    setWorkerUrl() {},
    prewarm() {},
    getGlobalDispatcher: () => ({
        registerMessageHandler: async (type: string, handler: () => Promise<void>) =>
            void library.handlers.set(type, handler),
        broadcast: async () => [],
    }),
    importScriptInWorkers: library.scripts,
}));

const outdoor = JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as object;
/** What the network does with the next requests of the style, first to last; then it works. */
const answers: Array<() => Response | Promise<Response>> = [];

const lines = shallowRef<XY[][]>([]);
function mount(props: Record<string, unknown> = {}) {
    return mountPage(
        defineComponent(
            () => () =>
                h(PublicWalkMap as never, { full: false, tilesUrl: '/tiles', route: [], lines: lines.value, ...props }),
        ),
    );
}
const press = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click();
/** The map, once it is made and has its style. */
async function shown(host: HTMLElement) {
    await vi.waitFor(() => expect(library.maps).toHaveLength(1));
    library.maps[0].emit('style.load');
    await nextTick();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    return library.maps[0];
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    forgetStyle();
    // A new page load for the map's own code, which starts the contour worker once.
    vi.resetModules();
    library.maps.length = 0;
    library.webgl = true;
    library.handlers.clear();
    library.scripts.mockReset();
    library.scripts.mockResolvedValue(undefined);
    answers.length = 0;
    lines.value = [[[10, 60]]];
    vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string) => (answers.shift() ?? (() => Response.json(outdoor)))()),
    );
});
afterEach(() => {
    unmountPages();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('the contour lines', () => {
    const contours = (host: HTMLElement) => host.querySelector('[data-testid="walk-contours"]')!;
    async function open() {
        const host = mount();
        const map = await shown(host);
        press(host, 'walk-layers');
        await nextTick();
        return { host, map };
    }

    it('come when their worker’s script does, also when it was lost the first time they were asked for', async () => {
        library.scripts.mockRejectedValueOnce(new Error('no signal'));
        const { host, map } = await open();
        press(host, 'walk-contours');
        await vi.waitFor(() => expect(library.scripts).toHaveBeenCalledTimes(1));
        await nextTick();
        // The switch stands as it was left: the lines are still wanted.
        expect(contours(host).getAttribute('aria-checked')).toBe('true');

        await vi.advanceTimersByTimeAsync(5_000);
        expect(library.scripts).toHaveBeenCalledTimes(2);
        await library.handlers.get('contour-worker')!();
        await vi.waitFor(() => expect(map.getLayer('contour-minor')).toBeDefined());
    });

    it('are not asked for any more once they are switched off, or the map is gone', async () => {
        library.scripts.mockRejectedValue(new Error('no signal'));
        const { host, map } = await open();
        press(host, 'walk-contours');
        await vi.waitFor(() => expect(library.scripts).toHaveBeenCalledTimes(1));
        press(host, 'walk-contours');
        await nextTick();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(library.scripts).toHaveBeenCalledTimes(1);

        press(host, 'walk-contours');
        await vi.waitFor(() => expect(library.scripts).toHaveBeenCalledTimes(2));
        unmountPages();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(library.scripts).toHaveBeenCalledTimes(2);
        expect(map.getLayer('contour-minor')).toBeUndefined();
    });
});
