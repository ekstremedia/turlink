// The small map beside a route that is about to be published, in poor signal: an outline of the route stands in until the map
// comes, and it does come. The map's own code is a stand-in; tests/browser/route-library.spec.ts has the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import PreviewMap from '../../resources/js/route-library/PreviewMap.vue';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import { mountPage, unmountPages } from './mount';

interface MadeMap {
    said: Record<string, (event: unknown) => void>;
}
const made = vi.hoisted(() => ({ maps: [] as MadeMap[], watched: vi.fn() }));
vi.mock('../../resources/js/map/live', async () => ({
    registerProtocols: () => {},
    watchLostTiles: made.watched,
    isLostTile: (await import('../../resources/js/map/live-style')).isLostTile,
    Map: class {
        constructor() {
            made.maps.push(this);
        }
        said: MadeMap['said'] = {};
        on(type: string, then: (event: unknown) => void) {
            this.said[type] = then;
        }
        once() {}
        remove() {}
    },
    LngLatBounds: class {
        extend() {}
    },
    Marker: class {},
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
    made.maps.length = 0;
    made.watched.mockClear();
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
        await vi.waitFor(() => expect(made.maps).toHaveLength(1));
        expect(made.watched).toHaveBeenCalledWith(made.maps[0], {
            terrain: expect.stringMatching(/^pmtiles:.*terrain.*\/{z}\/{x}\/{y}$/),
        });
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(made.maps).toHaveLength(1);
    });

    it('writes to the console what goes wrong with the map, and not every tile that was lost', async () => {
        online = true;
        mount();
        await vi.waitFor(() => expect(made.maps).toHaveLength(1));
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { said } = made.maps[0]!;
        said.error!({ sourceId: 'basemap', tile: {}, error: new TypeError('Failed to fetch') });
        expect(logged).not.toHaveBeenCalled();
        const broken = new Error('layers.water.paint: unknown property');
        said.error!({ error: broken });
        expect(logged.mock.calls).toEqual([[broken]]);
        logged.mockRestore();
    });

    it('asks for nothing once it is closed', async () => {
        mount();
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        unmountPages();
        online = true;
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(made.maps).toHaveLength(0);
    });
});
