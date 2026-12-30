// What a map asks for again after poor signal, when, and what it leaves alone. The map is a stand-in that says what MapLibre's
// says (`TileManager._loadTile`, `VectorTileSource.load`), and so is what a try at a tile answers: the reader that really asks is
// in map-archive-failure.test.ts, and the two together under a map in PublicWalkMap.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CONTOUR_SOURCE, contourTileUrl } from '../../resources/js/map/contours';
import { watchLostTiles } from '../../resources/js/map/lost-tiles';
import { tileAt, type At } from '../../resources/js/map/protocols';
import { HELD } from './archive-support';

/** The status that a try at an address is answered with now, 0 for no answer; and every try there was. */
const network = vi.hoisted(() => ({ answer: (_url: string): number | Promise<number> => 200 }));
const asked = vi.hoisted(() => vi.fn(async (url: string) => network.answer(url)));
vi.mock('maplibre-gl', () => ({}));
vi.mock('../../resources/js/map/protocols', async (original) => ({
    ...(await original<typeof import('../../resources/js/map/protocols')>()),
    tryArchive: asked,
    tryImage: asked,
}));

const ARCHIVE = 'pmtiles://https://t.example/tiles/basemap-2026-12.pmtiles';
const TERRAIN = 'pmtiles://https://t.example/tiles/terrain-2026-12.pmtiles/{z}/{x}/{y}';
const NEXT: At = { ...HELD, x: HELD.x + 1 };
const FAILED = new TypeError('Failed to fetch');
const SPRITE = location.origin + '/map/sprites/outdoor';

let hidden = false;
function look(now: boolean) {
    hidden = !now;
    document.dispatchEvent(new Event('visibilitychange'));
}

const maps: Array<{ emit(type: string, event?: unknown): void }> = [];
function watched({ satelliteAllowed = (): boolean => true } = {}) {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const source = (id: string, type: string, address: string) => ({
        id,
        type,
        tiles: [address] as string[] | undefined,
        url: ARCHIVE,
        setUrl: vi.fn(),
    });
    const sources = new Map<string, unknown>([
        ['basemap', source('basemap', 'vector', `${ARCHIVE}/{z}/{x}/{y}`)],
        ['terrain', source('terrain', 'raster-dem', TERRAIN)],
        ['kart3d-terrain-dem', source('kart3d-terrain-dem', 'raster-dem', TERRAIN)],
        ['imagery', source('imagery', 'raster', 'https://imagery.example/tile/{z}/{y}/{x}')],
        [CONTOUR_SOURCE, source(CONTOUR_SOURCE, 'vector', contourTileUrl())],
        ['record-line', { id: 'record-line', type: 'geojson' }],
        ['found-routes', source('found-routes', 'vector', 'route-tile://1/api/routes/map/1/{z}/{x}/{y}')],
    ]);
    const on = (type: string, listener: (event: unknown) => void) =>
        void listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    const map = {
        on,
        once: on,
        getSource: (id: string) => sources.get(id),
        refreshTiles: vi.fn(),
        getSprite: () => [{ id: 'default', url: SPRITE }],
        isStyleLoaded: vi.fn(() => true),
        hasImage: vi.fn((name: string) => name === 'peak'),
        setSprite: vi.fn(),
        sources,
        emit: (type: string, event: unknown = {}) => listeners.get(type)?.forEach((listener) => listener(event)),
        /** A tile's request failed: with `error`, or because nothing answered. */
        lose: (sourceId: string, at: At = HELD, error: object = FAILED) =>
            map.emit('error', { sourceId, tile: { tileID: { canonical: at } }, error }),
        /** A tile came, or something else of a source did. */
        came: (sourceId: string, at: At = HELD) =>
            map.emit('data', { dataType: 'source', sourceId, tile: { tileID: { canonical: at } } }),
        left: (sourceId: string, at: At = HELD) =>
            map.emit('dataabort', { sourceId, tile: { tileID: { canonical: at } } }),
    };
    maps.push(map);
    const missing = vi.fn();
    const watch = watchLostTiles(map as never, { terrain: TERRAIN, satelliteAllowed, onMissing: missing });
    return { map, missing, again: () => watch.again(), whole: () => watch.whole() };
}
/** Time goes, and what was asked for in it is answered. */
const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    hidden = false;
    network.answer = () => 200;
    asked.mockClear();
});
afterEach(() => {
    for (const map of maps.splice(0)) map.emit('remove');
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('a map whose icons were lost', () => {
    it('asks for the sheet again after an unnamed network error, once per try until the icons are back', async () => {
        const { map } = watched();
        map.hasImage.mockReturnValue(false);
        // MapLibre marks the style loaded even if the image or its index failed to arrive.
        map.emit('error', { error: FAILED });
        map.emit('data', { dataType: 'style' });
        map.emit('idle');
        await after(4_999);
        expect(map.setSprite).not.toHaveBeenCalled();
        await after(1);
        expect(map.setSprite.mock.calls).toEqual([[SPRITE]]);
        window.dispatchEvent(new Event('online'));
        expect(map.setSprite).toHaveBeenCalledTimes(1);
        map.emit('error', { error: FAILED });
        map.emit('idle');
        window.dispatchEvent(new Event('online'));
        expect(map.setSprite).toHaveBeenCalledTimes(2);
        map.hasImage.mockImplementation((key) => key === 'peak');
        map.emit('idle');
        window.dispatchEvent(new Event('online'));
        await after(90_000);
        expect(map.setSprite).toHaveBeenCalledTimes(2);
    });

    it('does not interrupt a new style or start a sprite request in a hidden page', async () => {
        const { map } = watched();
        map.hasImage.mockReturnValue(false);
        // The first load may just be slow. No request before MapLibre has settled.
        map.emit('data', { dataType: 'style' });
        await after(30_000);
        expect(map.setSprite).not.toHaveBeenCalled();
        map.emit('idle');
        map.isStyleLoaded.mockReturnValue(false);
        window.dispatchEvent(new Event('online'));
        expect(map.setSprite).not.toHaveBeenCalled();

        look(false);
        map.isStyleLoaded.mockReturnValue(true);
        map.emit('idle');
        await after(90_000);
        expect(map.setSprite).not.toHaveBeenCalled();
        look(true);
        expect(map.setSprite).toHaveBeenCalledOnce();
    });

    it('leaves a loaded sheet alone even after an unrelated error, or a recovery during the wait', async () => {
        const { map } = watched();
        map.emit('error', { error: FAILED });
        map.emit('idle');
        await after(5_000);
        expect(map.setSprite).not.toHaveBeenCalled();
        map.hasImage.mockReturnValueOnce(false);
        map.emit('idle');
        await after(5_000);
        expect(map.setSprite).not.toHaveBeenCalled();
    });

    it.each([404, 429])('respects a %i for the sprite and stops when the map closes', async (status) => {
        const { map } = watched();
        map.hasImage.mockReturnValue(false);
        map.emit('error', { error: { status, url: SPRITE + '@2x.png' } });
        map.emit('idle');
        window.dispatchEvent(new Event('online'));
        await after(59_999);
        expect(map.setSprite).not.toHaveBeenCalled();
        await after(1);
        expect(map.setSprite).toHaveBeenCalledTimes(status === 429 ? 1 : 0);
        map.emit('idle');
        map.emit('remove');
        await after(90_000);
        expect(map.setSprite).toHaveBeenCalledTimes(status === 429 ? 1 : 0);
    });
});

describe('a tile that was lost', () => {
    it.each(['basemap', 'terrain', 'kart3d-terrain-dem'])('is loaded again by its place in %s', async (source) => {
        const { map } = watched();
        map.lose(source);
        map.lose(source, NEXT);
        await after(4_999);
        expect(asked).not.toHaveBeenCalled();
        await after(1);
        expect(map.refreshTiles.mock.calls).toEqual([[source, [HELD, NEXT]]]);
        // It came: nothing more is asked for.
        map.came(source);
        map.came(source, NEXT);
        window.dispatchEvent(new Event('online'));
        await after(10 * 60_000);
        expect(map.refreshTiles).toHaveBeenCalledTimes(1);
    });

    it('is not taken from the map while it cannot be had: one request a round, after 5, 15, 45 and every 60 seconds', async () => {
        const { map, missing } = watched();
        network.answer = () => 0;
        map.lose('basemap');
        map.lose('basemap', NEXT);
        const rounds: number[] = [];
        for (const wait of [5_000, 15_000, 45_000, 60_000, 60_000]) {
            await after(wait - 1);
            const before = asked.mock.calls.length;
            await after(1);
            rounds.push(asked.mock.calls.length - before);
        }
        expect(rounds).toEqual([1, 1, 1, 1, 1]);
        expect(map.refreshTiles).not.toHaveBeenCalled();
        expect(missing.mock.calls).toEqual([[true]]);

        network.answer = () => 200;
        window.dispatchEvent(new Event('online'));
        await after(0);
        expect(map.refreshTiles.mock.calls).toEqual([['basemap', expect.arrayContaining([HELD, NEXT])]]);
        map.came('basemap', HELD);
        expect(missing.mock.calls, 'one of the two is not here yet').toEqual([[true]]);
        map.came('basemap', NEXT);
        expect(missing.mock.calls).toEqual([[true], [false]]);
    });

    it.each([500, 503])(
        'is asked for once a round of a server that says %i, however many were lost',
        async (status) => {
            const { map } = watched();
            network.answer = () => status;
            for (let i = 0; i < 40; i++)
                map.lose('basemap', { ...HELD, x: HELD.x + i }, new Error(`Bad response code: ${status}`));
            await after(5_000 + 15_000 + 45_000);
            expect(asked).toHaveBeenCalledTimes(3);
            expect(map.refreshTiles).not.toHaveBeenCalled();
        },
    );

    it('that cannot be made does not stand in the way of the others', async () => {
        const { map } = watched();
        const broken = tileAt(`${ARCHIVE}/{z}/{x}/{y}`, HELD);
        network.answer = (url) => (url === broken ? 500 : 200);
        map.lose('basemap', HELD);
        map.lose('basemap', NEXT);
        await after(5_000);
        expect(map.refreshTiles).not.toHaveBeenCalled();
        await after(15_000);
        expect(map.refreshTiles.mock.calls).toEqual([['basemap', [NEXT]]]);
    });

    it('is not asked for again after a 404, at the start or later', async () => {
        const { map, missing } = watched();
        map.lose('basemap', HELD, new Error('Bad response code: 404'));
        map.lose('imagery', HELD, Object.assign(new Error('not found'), { status: 404 }));
        await after(10 * 60_000);
        expect(asked).not.toHaveBeenCalled();

        // The archive went away while the page was open.
        network.answer = () => 404;
        map.lose('basemap');
        await after(5_000);
        window.dispatchEvent(new Event('online'));
        await after(10 * 60_000);
        expect(asked).toHaveBeenCalledTimes(1);
        expect([map.refreshTiles.mock.calls, missing.mock.calls]).toEqual([[], []]);
    });

    it('waits a whole minute after a 429, also when the network has been away in between', async () => {
        const { map } = watched();
        map.lose('basemap', HELD, new Error('Bad response code: 429'));
        map.came('basemap', NEXT);
        await after(59_999);
        expect(asked).not.toHaveBeenCalled();
        network.answer = () => 429;
        await after(1);
        window.dispatchEvent(new Event('online'));
        await after(59_000);
        expect(asked).toHaveBeenCalledTimes(1);
        network.answer = () => 200;
        await after(1_000);
        expect(map.refreshTiles.mock.calls).toEqual([['basemap', [HELD]]]);
    });

    it('is asked for soon once another has come, and not because the walk’s own line was drawn', async () => {
        const { map } = watched();
        network.answer = () => 0;
        map.lose('basemap');
        await after(20_000);
        network.answer = () => 200;
        map.came('record-line');
        await after(5_000);
        expect(map.refreshTiles).not.toHaveBeenCalled();
        map.came('basemap', NEXT);
        await after(5_000);
        expect(map.refreshTiles).toHaveBeenCalledTimes(1);
    });

    it('leaves the radar image alone when it is redrawn or fails', async () => {
        const { map, whole } = watched();
        // MapLibre stores the image's loaded tiles by world wrap, with the first at key 0.
        map.sources.set('radar', { id: 'radar', type: 'image', tiles: { 0: { tileID: { canonical: HELD } } } });
        map.came('radar');
        map.lose('radar');
        expect(whole()).toBe(true);
        await after(5_000);
        expect(asked).not.toHaveBeenCalled();
        expect(map.refreshTiles).not.toHaveBeenCalled();
    });

    it('is left alone when it has left the view, or its layer the map', async () => {
        const { map, missing } = watched();
        map.lose('basemap');
        map.left('basemap');
        map.lose('terrain');
        map.sources.delete('terrain');
        await after(10 * 60_000);
        expect([asked.mock.calls, map.refreshTiles.mock.calls, missing.mock.calls]).toEqual([[], [], []]);
    });

    it('skips tiles that left or arrived while the first source was waiting, and continues with the next source', async () => {
        const { map } = watched();
        let answer!: (status: number) => void;
        asked.mockImplementationOnce(() => new Promise<number>((done) => (answer = done)));
        map.lose('basemap');
        map.lose('basemap', NEXT);
        map.lose('terrain');
        map.lose(CONTOUR_SOURCE);
        await after(5_000);
        expect(asked).toHaveBeenCalledOnce();
        map.left('basemap', NEXT);
        map.came('terrain');
        answer(200);
        await after(0);
        expect(map.refreshTiles.mock.calls).toEqual([
            ['basemap', [HELD]],
            [CONTOUR_SOURCE, [HELD]],
        ]);
        expect(asked).toHaveBeenCalledTimes(2);
    });

    it('waits until somebody looks at the page', async () => {
        const { map } = watched();
        map.lose('basemap');
        look(false);
        await after(10 * 60_000);
        expect(asked).not.toHaveBeenCalled();
        look(true);
        await after(0);
        expect(map.refreshTiles).toHaveBeenCalledTimes(1);
    });

    it('is not asked for twice at the same time', async () => {
        const { map } = watched();
        let answer!: (status: number) => void;
        network.answer = () => new Promise<number>((done) => (answer = done));
        map.lose('basemap');
        await after(5_000);
        window.dispatchEvent(new Event('online'));
        await after(10_000);
        expect(asked).toHaveBeenCalledTimes(1);
        answer(200);
        await after(0);
        expect(map.refreshTiles).toHaveBeenCalledTimes(1);
    });

    it('is given to no map that went while the answer was on its way', async () => {
        const { map, missing } = watched();
        let answer!: (status: number) => void;
        network.answer = () => new Promise<number>((done) => (answer = done));
        map.lose('basemap');
        await after(5_000);
        map.emit('remove');
        answer(200);
        await after(10 * 60_000);
        expect([map.refreshTiles.mock.calls, missing.mock.calls, asked.mock.calls.length]).toEqual([[], [], 1]);
    });

    it('that comes and cannot be drawn is not asked for in a loop', async () => {
        const { map } = watched();
        const broken = () => map.lose('basemap', HELD, new Error('Unimplemented type: 4'));
        map.refreshTiles.mockImplementation(broken);
        broken();
        await after(5_000 + 15_000 + 45_000 + 60_000);
        expect(map.refreshTiles).toHaveBeenCalledTimes(4);
    });

    it('that comes and cannot be drawn is not asked for sooner because others come and are drawn', async () => {
        const { map } = watched();
        // The others beat the news that this one failed, each time.
        map.refreshTiles.mockImplementation(() => {
            map.came('basemap', NEXT);
            setTimeout(() => map.lose('basemap', HELD, new Error('Unimplemented type: 4')), 1);
        });
        map.lose('basemap');
        await after(10 * 60_000);
        // 5, 15, 45 and then every 60 seconds, but for one a minute that another tile brings forward.
        expect(map.refreshTiles.mock.calls.length).toBeGreaterThan(8);
        expect(map.refreshTiles.mock.calls.length).toBeLessThanOrEqual(12);
    });
});

describe('what is said of it', () => {
    it('goes once the view has nothing missing, and does not come and go while the map is moved in between', async () => {
        const { map, missing, whole } = watched();
        network.answer = () => 0;
        map.lose('basemap');
        expect(whole()).toBe(false);
        await after(5_000);
        // A pan without a network: the hole leaves the view and the next tile is lost before the map comes to rest.
        map.left('basemap');
        map.lose('basemap', NEXT);
        map.emit('idle');
        expect(missing.mock.calls).toEqual([[true]]);

        map.left('basemap', NEXT);
        map.emit('idle');
        expect(missing.mock.calls).toEqual([[true], [false]]);
        expect(whole()).toBe(true);
    });

    it('is not that the map is whole while its archive is gone from the server', () => {
        const { map, whole, again } = watched();
        map.lose('basemap', HELD, new Error('Bad response code: 404'));
        map.emit('idle');
        expect(whole()).toBe(false);
        expect(again(), 'there is nothing to ask for').toBe(false);
        map.left('basemap');
        expect(whole()).toBe(true);
    });
});

describe('the contour lines', () => {
    it('are made again when the terrain they are made of can be had', async () => {
        const { map } = watched();
        const at = { z: 14, x: HELD.x * 2 + 1, y: HELD.y * 2 };
        network.answer = () => 0;
        map.lose(CONTOUR_SOURCE, at);
        await after(5_000);
        expect(map.refreshTiles).not.toHaveBeenCalled();
        expect(asked).toHaveBeenLastCalledWith(tileAt(TERRAIN, { z: 12, x: HELD.x >> 1, y: HELD.y >> 1 }));
        network.answer = () => 200;
        await after(15_000);
        expect(map.refreshTiles.mock.calls).toEqual([[CONTOUR_SOURCE, [at]]]);
    });
});

describe('the imagery', () => {
    it('is read again as a whole, and only when all that was lost can be had', async () => {
        const { map } = watched();
        map.lose('imagery');
        map.lose('imagery', NEXT);
        network.answer = (url) => (url.endsWith(String(NEXT.x)) ? 503 : 200);
        await after(5_000);
        expect(map.refreshTiles, 'the pictures that are there would go').not.toHaveBeenCalled();
        network.answer = () => 200;
        await after(15_000);
        expect(map.refreshTiles.mock.calls).toEqual([['imagery']]);
    });

    it('does not wait for a picture that its host does not have', async () => {
        const { map } = watched();
        map.lose('imagery');
        map.lose('imagery', NEXT);
        network.answer = (url) => (url.endsWith(String(NEXT.x)) ? 404 : 200);
        await after(5_000);
        expect(map.refreshTiles.mock.calls).toEqual([['imagery']]);
    });

    it('is not asked for without permission, nor once it has been withdrawn', async () => {
        let allowed = false;
        const { map } = watched({ satelliteAllowed: () => allowed });
        map.lose('imagery');
        await after(5_000);
        allowed = true;
        window.dispatchEvent(new Event('online'));
        await after(60_000);
        expect(asked).not.toHaveBeenCalled();

        // Withdrawn while the first of two was on its way.
        map.lose('imagery');
        map.lose('imagery', NEXT);
        network.answer = () => {
            allowed = false;
            return 200;
        };
        await after(60_000);
        expect(asked).toHaveBeenCalledTimes(1);
        expect(map.refreshTiles).not.toHaveBeenCalled();
    });
});

describe('a source whose archive could not be read', () => {
    it('is loaded again once its header can be, and never while it cannot', async () => {
        const { map, missing } = watched();
        const source = map.sources.get('basemap') as {
            tiles?: string[];
            url: string;
            setUrl: ReturnType<typeof vi.fn>;
        };
        delete source.tiles;
        network.answer = () => 0;
        map.emit('error', { sourceId: 'basemap', error: FAILED });
        await after(5_000);
        expect(source.setUrl).not.toHaveBeenCalled();
        expect(missing).toHaveBeenLastCalledWith(true);

        network.answer = () => 200;
        await after(15_000);
        expect(source.setUrl.mock.calls).toEqual([[source.url]]);
        map.emit('data', { dataType: 'source', sourceId: 'basemap', sourceDataType: 'metadata' });
        expect(missing).toHaveBeenLastCalledWith(false);
        expect(map.refreshTiles).not.toHaveBeenCalled();
    });
});

describe('"Try again"', () => {
    it('asks at once, and says whether there was anything to ask for', async () => {
        const { map, missing, again } = watched();
        expect(again()).toBe(false);
        network.answer = () => 0;
        map.lose('basemap');
        await after(5_000);
        expect(again()).toBe(true);
        await after(0);
        expect(missing.mock.calls).toEqual([[true], [false], [true]]);
        network.answer = () => 200;
        again();
        await after(0);
        expect(map.refreshTiles.mock.calls).toEqual([['basemap', [HELD]]]);
        expect(missing).toHaveBeenLastCalledWith(false);
    });
});

describe('what others look after', () => {
    it('is left to them: the marked routes, our own lines, and kart3d’s word about its terrain', async () => {
        const { map, missing } = watched();
        network.answer = () => 0;
        map.lose('found-routes');
        map.lose('record-line');
        map.emit('error', { error: new Error('a style') });
        await after(60_000);
        expect(asked).not.toHaveBeenCalled();
        map.lose('kart3d-terrain-dem');
        await after(5_000);
        expect(asked).toHaveBeenCalled();
        expect(missing).not.toHaveBeenCalled();
    });
});
