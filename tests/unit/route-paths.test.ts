// The marked routes as paths on the map (`map/route-paths.ts`, driven through `map/route-layer.ts` as the finder does): when they
// are drawn and gone, what steps back and comes forward, what a press and a hover do, which routes still need a dot, and that
// missing tiles leave the map as it was.
import { validateStyleMin, type LayerSpecification, type SourceSpecification } from '@maplibre/maplibre-gl-style-spec';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { routeLayer, type Spot } from '../../resources/js/map/route-layer';
import { pick } from '../../resources/js/map/path-pointing';
import { farZoom, SMALL_PX } from '../../resources/js/map/route-paths';
import { DIM, FADE_MS } from '../../resources/js/map/pointing';
import { PANE_MS, SCREEN_MS } from '../../resources/js/motion';
import { DEADLINE_MS } from '../../resources/js/routes/client';
import { mapCredit } from '../../resources/js/routes/credit';
import { fakeMap } from './fake-map';

const ABOUT = { tiles: '/api/routes/map/dev/{z}/{x}/{y}', minzoom: 6, maxzoom: 12 };
const answered = () => new Response(JSON.stringify(ABOUT), { status: 200 });
let server: (url: string) => Promise<Response>;
const asked = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>((url, init) => {
    // As `fetch`, which fails once its signal says so.
    const stopped = new Promise<never>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
    );
    return Promise.race([server(url), stopped]);
});
/** Whether the gate lets the paths' address be asked for. */
const gate = { open: true };

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    server = async () => answered();
    gate.open = true;
    asked.mockClear();
    vi.stubGlobal('fetch', asked);
});
/** Every layer made, each disposed after its case: they listen on the window too. */
const made: Array<() => void> = [];
afterEach(() => {
    for (const dispose of made.splice(0)) dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const VIEW = { activities: ['foot', 'bike'], named: false };
const WORDS = {
    processed: 'processed by TurLink',
    numbered: (number: string) => `No. ${number}`,
    path: (activity: string) => `Unnamed ${activity}`,
    zoomIn: 'Zoom in',
};
/** Another publication's address. */
const NEXT = { ...ABOUT, tiles: '/api/routes/map/next/{z}/{x}/{y}' };

/** A route spot whose extent is `px` wide at the start zoom. */
const spot = (id: string, lon: number, px = 200, more: Partial<Spot> = {}): Spot => ({
    id,
    lon,
    lat: 60,
    kind: 'route',
    bounds: [lon, 60, lon + px / 1000, 60.001],
    name: `Route ${id}`,
    facts: '3 km',
    ...more,
});
/** A path from 100 px to 300 px of the screen, `down` px below its middle; the map is 800 by 600 around 10° E 60° N. */
const path = (route: string, down = 0, name?: string) => ({
    properties: { route, ...(name ? { name } : {}) },
    geometry: {
        type: 'LineString',
        coordinates: [
            [9.7, 60 - down / 1000],
            [9.9, 60 - down / 1000],
        ],
    },
});
/** On the path that is `down` px below the middle. */
const on = (down = 0) => ({ point: { x: 200, y: 300 + down }, originalEvent: {} });
const NOWHERE = { point: { x: 600, y: 100 }, originalEvent: {} };

const MAIN = ['found-routes-casing', 'found-routes'];
/** The lines of the two sets for many found by name. */
const NAMEDS = ['found-named-0', 'found-named-1'];
const OURS = [
    ...MAIN,
    'found-named-0-casing',
    'found-named-0',
    'found-named-1-casing',
    'found-named-1',
    'found-front-0-casing',
    'found-front-0',
    'found-front-1-casing',
    'found-front-1',
];

function setup(options: Partial<Parameters<typeof routeLayer>[1]> = {}) {
    const fake = fakeMap();
    const pressed: string[][] = [];
    const pointed: string[][] = [];
    /** How many moves the camera had made each time following was let go. */
    const released: number[] = [];
    const layer = routeLayer(fake.live, {
        press: (ids) => pressed.push(ids),
        point: (ids) => pointed.push(ids),
        words: WORDS,
        may: async () => gate.open,
        unfollow: () => released.push(fake.moves.length),
        ...options,
    });
    made.push(() => layer.dispose());
    const opacity = (id: string) => fake.layers.get(id)?.['line-layer-opacity'];
    /** The front pair that shows, and the routes it shows: those whose state says so. */
    const front = () => {
        const shown = [0, 1].filter((at) => opacity(`found-front-${at}`) === 1);
        expect(shown.length).toBeLessThan(2);
        // Many found by name are shown by the filter of their own lines, with nothing else in front.
        const many = NAMEDS.filter((id) => opacity(id) === 1);
        expect(many.length).toBeLessThan(2);
        if (many.length) {
            expect(shown).toEqual([]);
            const [, , match] = fake.specs.get(many[0]!)!.filter as unknown[][];
            return [...(match![2] as string[])].sort();
        }
        const states = [...(fake.states.get('found-routes') ?? [])];
        return states.flatMap(([id, state]) => (state[`front${shown[0]}`] ? [String(id)] : [])).sort();
    };
    /** What stands forward on the screen: the front set that shows, and of the many's own lines what is laid out. */
    const forward = () => {
        const found = new Set<string>();
        for (const at of [0, 1].filter((at) => opacity(`found-front-${at}`) === 1))
            for (const [id, state] of fake.states.get('found-routes') ?? [])
                if (state[`front${at}`]) found.add(String(id));
        for (const [id, spec] of fake.specs) {
            if (!/^found-named(-\d)?$/.test(id) || opacity(id) !== 1) continue;
            const match = (spec.laid as unknown[][] | undefined)?.[2];
            for (const one of (match?.[2] as string[] | undefined) ?? []) found.add(one);
        }
        return [...found].sort();
    };
    /** The path layers, as they are ordered; the dots' are told apart. */
    const ours = () => fake.order.filter((id) => /^found-(routes|named|front)/.test(id) && !id.endsWith('-dot'));
    const dotted = () => fake.dots().flatMap((ids) => ids.split(' '));
    const label = () => fake.container.querySelector<HTMLElement>('.route-label.shown');
    /** One animation frame, in which the pointer is looked at. */
    const frame = () => vi.advanceTimersByTime(16);
    const hover = (event: object) => {
        fake.fire('mousemove', event as Record<string, unknown>);
        frame();
    };
    const open = async (view = VIEW) => {
        layer.paths(view);
        await vi.advanceTimersByTimeAsync(0);
    };
    return {
        ...fake,
        layer,
        pressed,
        pointed,
        released,
        opacity,
        front,
        forward,
        ours,
        dotted,
        label,
        frame,
        hover,
        open,
    };
}

/** As many rows as the finder adds in one go (`routes/finder.ts`). */
const PIECE = 150;
const widthOfFront = (map: ReturnType<typeof setup>) => map.layers.get('found-front-0')!['line-width'];

/** The style is back, with what it had when the graphics context went. */
function restored(map: ReturnType<typeof setup>) {
    map.state.lost = false;
    for (const type of ['styledata', 'style.load', 'render', 'idle']) map.fire(type);
}

describe('the paths', () => {
    it('are drawn under the base map’s names while there is a view, and taken off without one', async () => {
        const map = setup();
        await map.open();
        expect(map.sources.get('found-routes')).toMatchObject({
            type: 'vector',
            tiles: [`${location.origin}${ABOUT.tiles}`],
            minzoom: 6,
            maxzoom: 12,
        });
        expect(map.order).toEqual([
            'ground',
            'roads',
            ...OURS,
            'place-names',
            'peak-names',
            'kart3d-basemap-host',
            'tracks',
        ]);
        expect(map.opacity('found-routes')).toBe(1);

        map.layer.paths(null);
        expect([map.opacity('found-routes'), map.sources.has('found-routes')]).toEqual([0, true]);
        vi.advanceTimersByTime(200);
        expect([map.sources.has('found-routes'), map.layers.size, map.asks.transform]).toEqual([false, 0, null]);
    });

    it('are taken off though nothing is to be shown is said twice, and stay when the view is back before they have faded', async () => {
        const map = setup();
        await map.open();
        map.layer.paths(null);
        map.layer.paths(null);
        vi.advanceTimersByTime(200);
        expect(map.sources.has('found-routes')).toBe(false);

        await map.open();
        map.layer.paths(null);
        vi.advanceTimersByTime(100);
        await map.open();
        vi.advanceTimersByTime(200);
        expect([map.sources.has('found-routes'), map.opacity('found-routes')]).toEqual([true, 1]);
        // Asked at the first and once more each time they were put on again: not for the two "nothing".
        expect(asked).toHaveBeenCalledTimes(3);
    });

    it('are of the chosen activities, casing and line alike', async () => {
        const map = setup();
        const of = (activities: string[]) => ['in', ['get', 'activity'], ['literal', activities]];
        await map.open();
        for (const id of MAIN) expect(map.specs.get(id)!.filter).toEqual(of(['foot', 'bike']));
        await map.open({ activities: ['ski'], named: false });
        for (const id of MAIN) expect(map.specs.get(id)!.filter).toEqual(of(['ski']));
    });

    it('fade and come back with no transition where less motion is asked for', async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const map = setup();
        await map.open();
        expect(map.layers.get('found-routes')!['line-layer-opacity-transition']).toEqual({ duration: 0 });
        map.layer.paths(null);
        vi.advanceTimersByTime(0);
        expect(map.sources.has('found-routes')).toBe(false);
    });

    it('are asked for, and their tiles, without cookie or referrer', async () => {
        const map = setup();
        await map.open();
        expect(asked).toHaveBeenCalledWith(
            '/api/routes/map',
            expect.objectContaining({ credentials: 'omit', referrerPolicy: 'no-referrer' }),
        );
        // Every other request is left as it is.
        expect(map.asks.transform!('https://cache.kartverket.no/1/2/3.png')).toEqual({
            url: 'https://cache.kartverket.no/1/2/3.png',
        });
        const tile = `${location.origin}/api/routes/map/dev/10/1/2`;
        const url = String(map.asks.transform!(tile).url);
        expect(url).toMatch(/^route-tile:\/\//);
        const { readRouteTile } = await import('../../resources/js/map/route-protocol');
        const controller = new AbortController();
        await readRouteTile({ url }, controller);
        expect(asked).toHaveBeenLastCalledWith(
            tile,
            expect.objectContaining({
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                signal: controller.signal,
            }),
        );
        asked.mockClear();
        // The URL came before a second tab acquired the recorder lock.
        gate.open = false;
        expect((await readRouteTile({ url }, controller)).data.byteLength).toBe(0);
        gate.open = true;
        controller.abort();
        await expect(readRouteTile({ url }, controller)).rejects.toThrow();
        map.layer.dispose();
        await expect(readRouteTile({ url }, new AbortController())).rejects.toThrow();
        expect(asked).not.toHaveBeenCalled();
    });

    it('come back under the names after a change of base map and on a style made again', async () => {
        const map = setup();
        await map.open();
        map.layer.lift(['a']);
        // A new base map lies over them.
        for (const id of ['ground', 'roads', 'place-names', 'peak-names']) map.map.moveLayer(id, 'kart3d-basemap-host');
        expect(map.order.indexOf('found-routes')).toBeLessThan(map.order.indexOf('ground'));
        map.fire('idle');
        expect(map.order).toEqual([
            'ground',
            'roads',
            ...OURS,
            'place-names',
            'peak-names',
            'kart3d-basemap-host',
            'tracks',
        ]);

        // A restored graphics context makes the style again, without them.
        for (const id of OURS) map.map.removeLayer(id);
        map.sources.delete('found-routes');
        map.states.clear();
        map.fire('idle');
        expect(map.ours()).toEqual(OURS);
        expect([map.opacity('found-routes'), map.front()]).toEqual([DIM, ['a']]);
    });

    it('are back over a new base map as soon as the style changes, not when its tiles have come', async () => {
        const map = setup();
        await map.open();
        map.map.addLayer({ id: 'imagery', paint: {} }, 'kart3d-basemap-host');
        for (const id of ['ground', 'roads', 'place-names', 'peak-names']) map.map.moveLayer(id, 'kart3d-basemap-host');
        map.fire('styledata');
        expect(map.order.slice(map.order.indexOf('found-routes-casing'))).toEqual([
            ...OURS,
            'place-names',
            'peak-names',
            'kart3d-basemap-host',
            'tracks',
        ]);
        expect(map.order.indexOf('imagery')).toBeLessThan(map.order.indexOf('found-routes-casing'));
    });

    it('are left alone where nothing is amiss: a touch of the map is a new frame, and that ends in another idle', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('a', 9.7), spot('tiny', 9.9, SMALL_PX - 1)]);
        map.layer.lift(['a', 'tiny']);
        const touches = [
            vi.spyOn(map.map, 'setPaintProperty'),
            vi.spyOn(map.map, 'moveLayer'),
            vi.spyOn(map.map, 'setFeatureState'),
            vi.spyOn(map.map, 'setFilter'),
            vi.spyOn(map.map, 'addLayer'),
        ];
        for (let turn = 0; turn < 3; turn++) {
            map.fire('idle');
            map.fire('styledata');
        }
        expect(touches.map((touch) => touch.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    });

    it('have their states again where a style made again has kept the layers and forgotten them', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('a', 9.7), spot('tiny', 9.9, SMALL_PX - 1)]);
        map.layer.lift(['tiny']);
        expect([map.front(), map.dotsInFront()]).toEqual([['tiny'], ['tiny']]);
        map.states.clear();
        map.fire('idle');
        expect([map.front(), map.dotsInFront()]).toEqual([['tiny'], ['tiny']]);
    });

    it('name their source, licence and hand in the map’s own credits', async () => {
        const map = setup();
        await map.open();
        const { attribution } = map.sources.get('found-routes') as unknown as { attribution: string };
        const read = document.createElement('p');
        read.innerHTML = attribution;
        expect(read.textContent).toBe('© Kartverket (Turrutebasen, CC BY 4.0, processed by TurLink)');
        const link = read.querySelector('a')!;
        expect([link.href, link.rel]).toEqual(['https://creativecommons.org/licenses/by/4.0/', 'noreferrer']);
    });

    it('wait for the base map before anything is added', async () => {
        const map = setup();
        map.sources.delete('position-ring');
        await map.open();
        expect(map.ours()).toEqual([]);
        map.ring();
        map.fire('idle');
        expect(map.ours()).toEqual(OURS);
    });

    it('go with the layer, and nothing keeps listening', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('a', 0, 'A'));
        map.hover(on());
        map.layer.dispose();
        expect([map.sources.size, map.layers.size, map.listening(), map.label()]).toEqual([1, 0, 0, null]);
        expect(map.canvas.style.cursor).toBe('');
    });
});

describe('what is in front', () => {
    it('is the lifted row’s path, the others faded, and all come back', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('a', 9.7), spot('b', 10)]);
        map.layer.lift(['a']);
        expect([map.front(), map.opacity('found-routes'), map.opacity('found-routes-casing')]).toEqual([
            ['a'],
            DIM,
            DIM,
        ]);
        // The next one fades in on the other pair while this one fades out.
        const before = ['found-front-0', 'found-front-1'].find((id) => map.opacity(id) === 1);
        map.layer.lift(['b']);
        expect(map.front()).toEqual(['b']);
        expect(map.opacity(before!)).toBe(0);
        map.layer.lift([]);
        expect([map.front(), map.opacity('found-routes')]).toEqual([[], 1]);
    });

    it('is the path under the pointer: one hit test a frame and one change for each change of route', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('a', 0, 'A'), path('b', 40, 'B'));
        // A change of hover lays no tile out again, which would show what the set held before meanwhile.
        const filtered = vi.spyOn(map.map, 'setFilter');
        const turns = vi.spyOn(map.map, 'setFeatureState');

        map.fire('mousemove', on());
        map.fire('mousemove', on());
        map.fire('mousemove', on());
        expect(map.tests).toHaveLength(0);
        map.frame();
        expect(map.tests).toHaveLength(1);
        map.hover(on(1));
        map.hover(on(2));
        expect(map.pointed).toEqual([['a']]);
        expect([map.front(), map.canvas.style.cursor]).toEqual([['a'], 'pointer']);
        // Said once of the one route, for casing and line of the one pair.
        expect(turns).toHaveBeenCalledTimes(1);

        map.hover(on(40));
        expect(map.pointed).toEqual([['a'], ['b']]);
        expect(map.front()).toEqual(['b']);
        expect(turns).toHaveBeenCalledTimes(2);

        // The third takes the first pair, which drops what it held before it fades in.
        map.features.push(path('c', 80, 'C'));
        map.hover(on(80));
        expect(map.front()).toEqual(['c']);
        expect(filtered).not.toHaveBeenCalled();
    });

    it('is shown by each front layer for the features that say so, and dots likewise', async () => {
        const map = setup();
        map.layer.spots([spot('tiny', 9.9, SMALL_PX - 1)]);
        await map.open();
        const said = (at: number, value: unknown) => [
            'case',
            ['boolean', ['feature-state', `front${at}`], false],
            value,
            0,
        ];
        for (const at of [0, 1]) {
            const selected = [
                'case',
                [
                    'any',
                    ['==', ['feature-state', `part${at}`], null],
                    ['==', ['get', 'part'], ['feature-state', `part${at}`]],
                ],
                1,
                0,
            ];
            expect(map.layers.get(`found-front-${at}`)!['line-opacity']).toEqual(said(at, selected));
            expect(map.layers.get(`found-front-${at}-casing`)!['line-opacity']).toEqual(said(at, selected));
            expect(map.layers.get(`found-front-${at}-dot`)!['circle-radius']).toEqual(said(at, 5.5));
            expect(map.layers.get(`found-front-${at}-dot`)!['circle-stroke-width']).toEqual(said(at, 2));
        }
        expect(map.layers.get('found-routes')!['line-opacity']).toMatchObject([
            'step',
            ['zoom'],
            ['case', expect.any(Array), 0.9, 0],
            10,
            ['case', expect.any(Array), 0.9, 0.78],
        ]);
        expect(map.sources.get('found-routes')).toMatchObject({ promoteId: 'route' });
        // A dot's state goes by its number.
        expect((map.sources.get('found-dots') as unknown as { promoteId?: string }).promoteId).toBeUndefined();
        // The sets that states drive are of the same routes, so the map lays them out once; the many's are its own.
        for (const id of OURS.filter((id) => !id.startsWith('found-named')))
            expect(map.specs.get(id)!.filter).toEqual(map.specs.get('found-routes')!.filter);
    });

    it('lets go a moment after the pointer has left the paths or the map, with nothing left lit', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('a', 0, 'A'));
        for (const leave of [() => map.hover(NOWHERE), () => map.fire('mouseout')]) {
            map.hover(on());
            expect(map.front()).toEqual(['a']);
            leave();
            vi.advanceTimersByTime(40);
            expect(map.front()).toEqual(['a']);
            vi.advanceTimersByTime(60);
            expect([map.front(), map.opacity('found-routes'), map.canvas.style.cursor, map.label()]).toEqual([
                [],
                1,
                '',
                null,
            ]);
            expect(map.pointed.at(-1)).toEqual([]);
        }
    });

    it('leaves the pointer to one of the person’s own tracks where one lies on it', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('a', 0, 'A'));
        map.hover(on());
        expect([map.front(), map.label()?.textContent]).toEqual([['a'], 'A']);

        map.state.trackUnder = true;
        map.hover(on(1));
        expect([map.front(), map.label(), map.canvas.style.cursor]).toEqual([[], null, '']);

        map.state.trackUnder = false;
        map.hover(on(2));
        expect(map.front()).toEqual(['a']);
    });

    it('takes no hit test while the map moves', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('a', 0, 'A'));
        map.state.moving = true;
        map.hover(on());
        expect(map.tests).toHaveLength(0);
        map.state.moving = false;

        map.hover(on());
        expect(map.tests).toHaveLength(1);
    });

    it('is what a name search found, the rest faded', async () => {
        const map = setup();
        await map.open({ activities: ['foot'], named: true });
        map.layer.spots([spot('a', 9.7), spot('b', 10)]);
        expect([map.front(), map.opacity('found-routes')]).toEqual([['a', 'b'], DIM]);
        // A search that found nothing leaves every path faded.
        map.layer.spots([]);
        expect([map.front(), map.opacity('found-routes')]).toEqual([[], DIM]);
        await map.open({ activities: ['foot'], named: false });
        expect(map.opacity('found-routes')).toBe(1);
    });

    it('is the chosen one, also where it was chosen before the tiles’ address came', async () => {
        const map = setup();
        map.layer.spots([spot('a', 9.7)]);
        map.layer.choose('a');
        await map.open();
        expect([map.front(), map.opacity('found-routes')]).toEqual([['a'], DIM]);
        map.layer.choose(null);
        expect([map.front(), map.opacity('found-routes')]).toEqual([[], 1]);
    });
});

/** A state is done over for every layer of every tile on the page's own thread: thousands of them block it. */
describe('a name search that finds many', () => {
    const NAMED = { activities: ['foot'], named: true };
    const ids = (count: number) => Array.from({ length: count }, (_, at) => `m${String(at).padStart(3, '0')}`);
    const hits = (count: number) =>
        ids(count).map((id, at) => spot(id, 9.6 + (at % 20) * 0.04, 200, { lat: 59.9 + Math.floor(at / 20) * 0.02 }));
    const MANY = ids(200);
    /** The front pair that shows. */
    const pair = (map: ReturnType<typeof setup>) => [0, 1].find((at) => map.opacity(`found-front-${at}`) === 1);
    /** Whether either set of many stands forward. */
    const stands = (map: ReturnType<typeof setup>) => Math.max(...NAMEDS.map((id) => map.opacity(id) as number));
    /** Which paths the lines of the many are filtered to, of which activities: the set that stands, else one that has any. */
    const sifted = (map: ReturnType<typeof setup>) => {
        const sets = NAMEDS.map((id) => {
            const filters = [`${id}-casing`, id].map((layer) => map.specs.get(layer)!.filter);
            expect(filters[0]).toEqual(filters[1]);
            const [all, activities, match] = filters[0] as [string, unknown[]?, unknown[]?];
            return all === 'all'
                ? { activities: (activities![2] as string[][])[1], ids: match![2] as string[], on: map.opacity(id) }
                : null;
        }).filter((set) => set !== null);
        const set = sets.find(({ on }) => on === 1) ?? sets[0];
        return set ? { activities: set.activities, ids: set.ids } : null;
    };
    async function found(count = 200) {
        const map = setup();
        await map.open(NAMED);
        const writes = vi.spyOn(map.map, 'setFeatureState');
        const filters = vi.spyOn(map.map, 'setFilter');
        map.layer.spots(hits(count));
        // The frame by which the map has laid them out.
        map.fire('render');
        /** How many states and filters were written since the last time. */
        const written = () => {
            const calls = [writes.mock.calls.length, filters.mock.calls.length];
            writes.mockClear();
            filters.mockClear();
            return calls;
        };
        return { map, written };
    }

    it('keeps every page of a name search independent of the previous batch of visible rows', async () => {
        const map = setup();
        await map.open(NAMED);
        map.layer.paths({ ...NAMED, matches: MANY.slice(0, 50) });
        map.layer.spots(hits(MANY.length));
        map.layer.paths({ ...NAMED, matches: MANY });
        map.fire('render');
        expect(sifted(map)).toEqual({ activities: ['foot'], ids: MANY });
    });

    it('shows them by the filter of their own lines, with no state written for any', async () => {
        const { map, written } = await found();
        // Once, for casing and line, however many there are.
        expect(written()).toEqual([0, 2]);
        expect(sifted(map)).toEqual({ activities: ['foot'], ids: MANY });
        expect([map.front(), stands(map), map.opacity('found-routes'), pair(map)]).toEqual([MANY, 1, DIM, undefined]);
        expect(map.states.get('found-routes')).toBeUndefined();
    });

    it('writes the pointed row’s alone, one row fading into the next, and nothing as it is left', async () => {
        const { map, written } = await found();
        written();
        map.layer.lift(['m001']);
        const first = pair(map)!;
        expect([map.front(), stands(map), written()]).toEqual([['m001'], 0, [1, 0]]);
        map.layer.lift(['m002']);
        expect([map.front(), pair(map), written()]).toEqual([['m002'], 1 - first, [1, 0]]);
        map.layer.lift([]);
        expect([map.front(), stands(map), pair(map), written()]).toEqual([MANY, 1, undefined, [0, 0]]);
    });

    it('lights their dots from afar by what the dots’ own data says', async () => {
        const { map, written } = await found();
        written();
        map.gesture({ zoom: 7 });
        vi.advanceTimersByTime(1000);
        map.fire('idle');
        const all = map.dotsInFront().flatMap((dot) => dot.split(' '));
        expect(all.sort()).toEqual(MANY);
        expect(written()).toEqual([0, 0]);
        map.layer.lift(['m050']);
        expect(map.dotsInFront()).toHaveLength(1);
        map.layer.lift([]);
        expect(map.dotsInFront().flatMap((dot) => dot.split(' '))).toHaveLength(200);
        // The dot of the one row, written once.
        expect(written()).toEqual([2, 0]);
    });

    /** Each too small to see as a path, so each is to have a dot, after two corners of it have been looked at. */
    const small = (count: number) => hits(count).map((hit) => ({ ...hit, bounds: [hit.lon, 60, hit.lon, 60] }));
    const marked = (map: ReturnType<typeof setup>) => map.dots().flatMap((dot) => dot.split(' '));

    it('works out their places five hundred at a time, the page free to answer between', async () => {
        const map = setup();
        await map.open(NAMED);
        const projected = vi.spyOn(map.map, 'project');
        map.layer.spots(small(2500));
        const tasks = [projected.mock.calls.length];
        while (vi.getTimerCount() && marked(map).length < 2500) {
            const before = projected.mock.calls.length;
            vi.advanceTimersToNextTimer();
            tasks.push(projected.mock.calls.length - before);
        }
        expect(marked(map)).toHaveLength(2500);
        // Three of a spot: its place and the two corners.
        expect(Math.max(...tasks)).toBeLessThanOrEqual(1500);
    });

    it('cancels gathering dots when a preview arrives between two slices and restores them on Back', async () => {
        const map = setup();
        await map.open(NAMED);
        const outing = spot('o1', 9.9, 300, { kind: 'outing' });
        // The preview arrives during the camera move to the outing.
        map.state.slow = true;
        map.layer.spots([...small(1200), outing]);
        map.layer.choose('o1');
        const line: Array<Array<[number, number]>> = [
            [
                [9.9, 60],
                [10.2, 60],
            ],
        ];
        map.layer.draw({ lines: line, bounds: outing.bounds! });
        vi.advanceTimersByTime(1000);
        expect(marked(map)).toEqual([]);
        map.arrive();
        map.layer.draw(null);
        map.layer.choose(null);
        map.fire('render');
        vi.advanceTimersByTime(1000);
        expect(marked(map).sort()).toEqual([...ids(1200), 'o1'].sort());
    });

    it('has the dots right once the map rests, though a row is pointed at and it moves between two slices', async () => {
        const map = setup();
        await map.open(NAMED);
        map.layer.spots(small(1200));
        map.layer.lift(['m007']);
        map.layer.choose('m008');
        map.gesture({ center: [9.8, 60], zoom: 13 });
        vi.advanceTimersByTime(1000);
        const rested = map.dots();
        expect(marked(map).sort()).toEqual(ids(1200).sort());
        // Gathered anew where it stands, they are the same.
        map.fire('moveend');
        vi.advanceTimersByTime(1000);
        expect(map.dots()).toEqual(rested);
    });

    it('leaves the places of one answer unfinished where the next has come', async () => {
        const map = setup();
        await map.open(NAMED);
        map.layer.spots(small(2500));
        // Looked at again while they are worked out, as at an idle of the map: nothing is half done on it.
        map.fire('idle');
        map.layer.spots(small(3));
        vi.advanceTimersByTime(1000);
        expect(marked(map).sort()).toEqual(ids(3));
    });

    it('gives the map each answer that follows as a filter, and what another found nowhere in its dots', async () => {
        const { map, written } = await found(300);
        written();
        map.layer.spots(hits(250));
        map.fire('render');
        expect([written(), sifted(map)!.ids, stands(map)]).toEqual([[0, 2], ids(250), 1]);
        // What the other set had is taken off it once it has faded.
        vi.advanceTimersByTime(FADE_MS);
        expect(written()).toEqual([0, 2]);
        // The same ones again, as when the map has moved and the search is asked anew.
        map.layer.spots(hits(250));
        expect(written()).toEqual([0, 0]);
    });

    it('takes them off once they have faded, and not before', async () => {
        const { map, written } = await found();
        written();
        await map.open({ activities: ['foot'], named: false });
        // As they fade they are as they were.
        expect([map.front(), stands(map), written()]).toEqual([[], 0, [0, 0]]);
        vi.advanceTimersByTime(FADE_MS);
        expect([sifted(map), written()]).toEqual([null, [0, 2]]);
    });

    it('keeps them where they are found again before they have faded', async () => {
        const { map, written } = await found();
        written();
        map.layer.spots([]);
        map.layer.spots(hits(200));
        vi.advanceTimersByTime(FADE_MS);
        expect([map.front(), written()]).toEqual([MANY, [0, 0]]);
    });

    it('gives a few their states again, and the many fade out under them', async () => {
        const { map } = await found();
        map.layer.spots(hits(3));
        expect([map.front(), stands(map), pair(map) !== undefined]).toEqual([ids(3), 0, true]);
        vi.advanceTimersByTime(FADE_MS);
        expect(sifted(map)).toBeNull();
    });

    it('lets one of them be opened and left again with nothing written for the rest', async () => {
        const { map, written } = await found();
        written();
        map.layer.choose('m007');
        expect([map.front(), stands(map)]).toEqual([['m007'], 0]);
        map.layer.choose(null);
        expect([map.front(), stands(map), written()]).toEqual([MANY, 1, [1, 0]]);
    });

    it('filters them to the activities that are chosen now', async () => {
        const { map } = await found();
        await map.open({ activities: ['bike'], named: true });
        expect(sifted(map)!.activities).toEqual(['bike']);
    });

    it('has them again on a new base map’s style, and what was found while there was none', async () => {
        const { map } = await found();
        // Another base map: our layers and sources are gone with the old style.
        for (const id of map.order.filter((id) => id.startsWith('found-'))) map.map.removeLayer(id);
        for (const id of ['found-routes', 'found-dots']) map.sources.delete(id);
        map.fire('idle');
        expect([map.front(), sifted(map)!.ids]).toEqual([MANY, MANY]);

        map.state.lost = true;
        map.layer.spots(hits(250));
        await map.open({ activities: ['bike'], named: true });
        map.state.lost = false;
        for (const type of ['styledata', 'style.load', 'render', 'idle']) map.fire(type);
        expect([map.front(), stands(map)]).toEqual([ids(250), 1]);
        expect(sifted(map)).toEqual({ activities: ['bike'], ids: ids(250) });
    });

    it('leaves none of them strong, cleared while there was no style', async () => {
        const { map } = await found();
        map.state.lost = true;
        await map.open({ activities: ['foot'], named: false });
        map.layer.spots([]);
        vi.advanceTimersByTime(FADE_MS);
        map.state.lost = false;
        for (const type of ['styledata', 'style.load', 'render', 'idle']) map.fire(type);
        expect([map.front(), stands(map), sifted(map)]).toEqual([[], 0, null]);
    });
});

describe('an answer that comes in pieces', () => {
    const NAMED = { activities: ['foot'], named: true };
    const ids = (count: number, of = 'm') =>
        Array.from({ length: count }, (_, at) => `${of}${String(at).padStart(4, '0')}`);
    const rows = (count: number, of = 'm') =>
        ids(count, of).map((id, at) =>
            spot(id, 9.6 + (at % 20) * 0.04, 200, { lat: 59.9 + Math.floor(at / 20) * 0.0002 }),
        );
    /** A map on a name search, whose layouts wait to be let through. */
    async function searching() {
        const map = setup();
        await map.open(NAMED);
        map.state.slowLayout = true;
        const filters = vi.spyOn(map.map, 'setFilter');
        /** As the finder hands rows over: how many there are now, of which name, and whether that is all. */
        const give = (count: number, whole = false, of = 'sti', letters = 'm') =>
            map.layer.spots(rows(count, letters), of, whole);
        /** How often a filter was written since the last time, casing and line as one. */
        const written = () => {
            const times = filters.mock.calls.length / 2;
            filters.mockClear();
            return times;
        };
        return { map, give, written };
    }
    /** Lays out what was asked for, and lets the cross-fade end. */
    const laid = (map: ReturnType<typeof setup>) => {
        map.layOut();
        vi.advanceTimersByTime(FADE_MS);
    };

    it('keeps what stands forward until what follows is laid out, from the first rows to thousands', async () => {
        const { map, give } = await searching();
        give(50);
        expect(map.forward()).toEqual(ids(50));
        let shown = ids(50);
        const atLeast = () => {
            const now = new Set(map.forward());
            expect(shown.filter((id) => !now.has(id))).toEqual([]);
            shown = [...now];
        };
        for (const count of [200, 350, 500, 6000]) {
            give(count, count === 6000);
            atLeast();
            vi.advanceTimersByTime(100);
            atLeast();
            laid(map);
            atLeast();
        }
        expect(map.forward()).toEqual(ids(6000));
    });

    it('writes the filter once for each layout while pieces come, and once when the answer is whole', async () => {
        const { map, give, written } = await searching();
        give(50);
        written();
        for (let count = 200; count <= 3000; count += PIECE) give(count);
        expect(written()).toBe(1);
        laid(map);
        // What came meanwhile, at once.
        expect(written()).toBe(1);
        for (let count = 3000; count < 6000; count += PIECE) give(count);
        expect(written()).toBe(0);
        give(6000, true);
        expect(written()).toBe(1);
        laid(map);
        expect([written(), map.forward()]).toEqual([0, ids(6000)]);
    });

    it('lets nothing go after a pan, whose answer under the same name starts with few again', async () => {
        const { map, give, written } = await searching();
        give(500, true);
        laid(map);
        written();
        for (const count of [50, 200, 350, 500]) {
            give(count, count === 500);
            expect(map.forward()).toEqual(ids(500));
            laid(map);
        }
        expect([map.forward(), written()]).toEqual([ids(500), 0]);
    });

    it('drops what the whole answer no longer has in one change, once the rest is laid out', async () => {
        const { map, give } = await searching();
        give(500, true);
        laid(map);
        give(50);
        give(300, true);
        expect(map.forward()).toEqual(ids(500));
        laid(map);
        expect(map.forward()).toEqual(ids(300));
    });

    it('lets another name’s routes take the place of the last only once they are laid out', async () => {
        const { map, give } = await searching();
        give(500, true);
        laid(map);
        give(300, true, 'ste', 'k');
        expect(map.forward()).toEqual(ids(500));
        vi.advanceTimersByTime(500);
        expect(map.forward()).toEqual(ids(500));
        laid(map);
        expect(map.forward()).toEqual(ids(300, 'k'));
    });

    it('never brings the last name’s routes back for a new name whose first rows are few', async () => {
        const { map, give } = await searching();
        give(500, true);
        laid(map);
        give(50, false, 'ste', 'k');
        expect(map.forward()).toEqual(ids(50, 'k'));
        vi.advanceTimersByTime(FADE_MS);
        give(200, false, 'ste', 'k');
        expect(map.forward()).toEqual(ids(50, 'k'));
        laid(map);
        expect(map.forward()).toEqual(ids(200, 'k'));
    });

    it('nor where one of the new name is pointed at and left while its many are laid out', async () => {
        const { map, give } = await searching();
        give(500, true);
        laid(map);
        give(200, true, 'ste', 'k');
        map.layer.lift(['k0001']);
        expect(map.forward()).toEqual(['k0001']);
        map.layer.lift([]);
        expect(map.forward()).toEqual([]);
        laid(map);
        expect(map.forward()).toEqual(ids(200, 'k'));
    });

    it('makes the change after a while, though no layout is told of', async () => {
        const { map, give } = await searching();
        give(50);
        give(200, true);
        vi.advanceTimersByTime(1499);
        expect(map.forward()).toEqual(ids(50));
        vi.advanceTimersByTime(1);
        const strong = NAMEDS.map((id) => Number(map.opacity(id))).sort((a, b) => a - b);
        expect([strong, map.opacity('found-front-0'), map.opacity('found-front-1')]).toEqual([[0, 1], 0, 0]);
    });

    it('gives ninety-nine their states, and a hundred their lines’ filter', async () => {
        const { map, give, written } = await searching();
        give(99, true);
        expect([map.forward(), written()]).toEqual([ids(99), 0]);
        give(100, true);
        expect([map.forward(), written()]).toEqual([ids(99), 1]);
        laid(map);
        expect(map.forward()).toEqual(ids(100));
        expect(map.states.get('found-routes')!.size).toBe(99);
    });

    it('shows the path of an outing that is all of its route among a hundred or more', async () => {
        const { map } = await searching();
        const outing = spot('o1', 9.9, 200, { kind: 'outing', route: 'r1', covers: true });
        map.layer.spots([...rows(120), outing], 'sti', true);
        laid(map);
        expect(map.forward()).toEqual([...ids(120), 'o1', 'r1'].sort());
        // Its own dot is strong too.
        expect(map.dotsInFront().flatMap((dot) => dot.split(' '))).toContain('o1');
    });

    it('lets the dots’ emphasis fade with the lines’', async () => {
        const { map } = await searching();
        map.gesture({ zoom: 7 });
        map.layer.spots(rows(200), 'sti', true);
        vi.advanceTimersByTime(FADE_MS);
        map.layer.spots(rows(30), 'stil', true);
        const strong = () =>
            (map.sources.get('found-dots')!.data as { features: Array<{ properties: object }> }).features.some((dot) =>
                Object.entries(dot.properties).some(([name, on]) => name.startsWith('many') && on === true),
            );
        expect(strong()).toBe(true);
        vi.advanceTimersByTime(FADE_MS);
        expect(strong()).toBe(false);
    });

    it('opens, names and lights a hit that is pressed or pointed at while the many stand forward', async () => {
        const { map, give } = await searching();
        give(200, true);
        laid(map);
        map.features.push(path('m0001', 0));
        map.hover(on());
        expect(map.label()!.textContent).toContain('Route m0001');
        expect([map.forward(), map.pointed.at(-1)]).toEqual([['m0001'], ['m0001']]);
        map.fire('click', on());
        expect(map.pressed).toEqual([['m0001']]);
    });
});

describe('a press on the nearest trail', () => {
    it('picks a marked section even when an outing in the list covers that trail', async () => {
        const pick = vi.fn();
        const map = setup({ pick });
        await map.open();
        map.layer.spots([spot('outing', 9.7, 200, { kind: 'outing', route: 'r', covers: true })]);
        map.features.push({ ...path('r'), properties: { route: 'r', name: 'River', part: 2, position: 5 } });
        map.hover(on());
        expect(map.pointed.at(-1)).toEqual(['outing']);
        map.fire('click', { ...on(), lngLat: { lng: 9.8, lat: 60 } });
        expect(pick).toHaveBeenCalledWith(
            [expect.objectContaining({ id: 'r', name: 'River', part: 2, position: 5 })],
            [9.8, 60],
        );
    });

    it('keeps the nearest part of a route, the routes that share the trail and the walks over it', async () => {
        const pick = vi.fn();
        const empty = vi.fn();
        const map = setup({ pick, empty });
        await map.open();
        const marked = (down: number, part: number) => ({
            ...path('b', down),
            properties: {
                route: 'b',
                number: '12',
                activity: 'walking',
                part,
                parts: 5,
                position: part + 1,
                length_m: 3456,
                grade: 'easy',
            },
        });
        map.features.push(path('other', 8), marked(5, 0), marked(2, 1), path('a', 3, 'Pine'));
        const here = { ...on(), lngLat: { lng: 9.8, lat: 60 } };
        Object.assign(map.live as object, { walksAt: () => [{ id: 'mine', walk: true, px: 1, name: 'Sunday' }] });
        map.fire('click', here);
        expect(pick).toHaveBeenCalledWith(
            expect.arrayContaining([
                expect.objectContaining({ id: 'mine', walk: true, name: 'Sunday' }),
                expect.objectContaining({
                    id: 'b',
                    part: 1,
                    parts: 5,
                    position: 2,
                    name: 'No. 12',
                    length_m: 3456,
                    grade: 'easy',
                }),
                expect.objectContaining({ id: 'a', name: 'Pine' }),
            ]),
            [9.8, 60],
        );
        expect(pick.mock.calls[0]![0]).toHaveLength(3);
        expect(empty).not.toHaveBeenCalled();
        Object.assign(map.live as object, { walksAt: () => [] });
        map.features.length = 0;
        map.fire('click', { ...here, defaultPrevented: true });
        map.fire('click', here);
        expect(empty).toHaveBeenCalledOnce();
    });

    it('selects one part on a card without moving and removes its ring when opened', async () => {
        const map = setup();
        await map.open();
        map.layer.card({ id: 'hill', part: 1 }, [9.8, 60]);
        expect(map.front()).toEqual(['hill']);
        expect(map.states.get('found-routes')?.get('hill')).toMatchObject({ part1: 1 });
        expect(map.moves).toHaveLength(0);
        expect(map.sources.get('route-contact')?.data).toMatchObject({
            features: [{ geometry: { coordinates: [9.8, 60] } }],
        });
        map.layer.card(null);
        expect(map.sources.has('route-contact')).toBe(false);
        expect(map.front()).toEqual([]);
    });

    it('leaves a nameless path under zoom ten out of the pointer and press tests', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('link'), path('route', 8, 'Named'));
        map.gesture({ zoom: 9.8 });
        map.hover(on());
        expect(map.front()).toEqual(['route']);
        map.fire('click', on());
        expect(map.pressed).toEqual([['route']]);
        map.gesture({ zoom: 10 });
        map.fire('click', on());
        expect(map.pressed.at(-1)).toEqual(['link']);
    });

    it('does not read a long search filter back from the map after every frame', async () => {
        const map = setup();
        await map.open();
        map.layer.paths({ ...VIEW, named: true, matches: Array.from({ length: 1000 }, (_, i) => String(i)) });
        const read = vi.spyOn(map.map, 'getFilter');
        map.fire('styledata');
        map.fire('idle');
        expect(read).not.toHaveBeenCalled();
    });

    it('filters the public paths even for a name which has no results, then restores them', async () => {
        const map = setup();
        await map.open();
        const normal = map.map.getFilter('found-routes');
        map.layer.paths({ ...VIEW, named: true, matches: [] });
        expect(map.map.getFilter('found-routes')).toEqual(['literal', false]);
        map.layer.paths({ ...VIEW, named: true, matches: ['a'] });
        expect(map.map.getFilter('found-routes')).toEqual([
            'all',
            normal,
            ['in', ['get', 'route'], ['literal', ['a']]],
        ]);
        map.layer.paths(VIEW);
        expect(map.map.getFilter('found-routes')).toEqual(normal);
    });
});

describe('a press on the paths', () => {
    it('opens only routes sharing the nearest trail and keeps several in front until the list is back', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('far', 8), path('b', 3), path('a', 1));
        map.hover(on());
        map.fire('click', on());
        expect(map.pressed).toEqual([['a', 'b']]);
        expect([map.front(), map.label(), map.canvas.style.cursor]).toEqual([['a', 'b'], null, '']);
        // The pointer has not moved: a look already queued, or the map coming to rest, brings no label back.
        map.frame();
        map.fire('moveend');
        expect(map.label()).toBeNull();
        map.layer.forget();
        expect([map.front(), map.opacity('found-routes')]).toEqual([[], 1]);
    });

    it('keeps paths without a name or a number beside routes sharing the same trail', async () => {
        const map = setup();
        await map.open();
        const numbered = { ...path('numbered', 6), properties: { route: 'numbered', number: '7' } };
        map.features.push(path('path', 1), numbered, path('named', 6, 'Stien'), path('other path', 5));
        map.hover(on(3));
        map.fire('click', on(3));
        expect(map.pressed).toEqual([['numbered', 'named', 'path', 'other path']]);
    });

    // Two routes on one trail are two features on one line, which the map returns in any order.
    it('names a route before a path without name or number at the same distance, under the pointer too', async () => {
        const map = setup();
        await map.open();
        // Lines on the same ground can differ by a fraction of a pixel in a tile.
        map.features.push(path('bare'), path('named', 0.3, 'Named'));
        map.hover(on());
        expect(map.label()!.textContent).toBe('Named +1');
        map.fire('click', on());
        expect(map.pressed.at(-1)).toEqual(['named', 'bare']);
        map.fire('mouseout', {});
        vi.advanceTimersByTime(200);
        // A path that is clearly nearer is what is pointed at.
        map.features.splice(0, 2, path('bare'), path('named', 2, 'Named'));
        map.hover(on());
        expect(map.label()!.textContent).toBe('Unnamed undefined +1');
    });

    it('reaches farther with a finger, and does nothing away from every path', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('a', 12));
        map.fire('click', on());
        expect(map.pressed).toEqual([]);
        map.fire('touchstart');
        map.fire('click', on());
        expect(map.pressed).toEqual([['a']]);
        vi.advanceTimersByTime(2000);
        map.fire('click', on());
        expect(map.pressed).toHaveLength(1);
    });

    it('is not taken where something above the paths has taken it', async () => {
        const map = setup();
        await map.open();
        map.features.push(path('a'));
        map.fire('click', { ...on(), defaultPrevented: true });
        expect(map.pressed).toEqual([]);
    });
});

describe('the path of a route that has outings in the list', () => {
    /** An outing that is all of route `r`, and one of a part of route `p`, which has a row of its own beside it. */
    const ALL = spot('all', 9.7, 200, { kind: 'outing', route: 'r', covers: true });
    const PART = spot('part', 9.7, 200, { kind: 'outing', route: 'p', covers: false });
    const LISTED = [ALL, PART, spot('p', 9.7)];

    it('is the outing’s: a press opens it, and the pointer lifts it under its own name and lights the path', async () => {
        const map = setup();
        map.layer.spots(LISTED);
        await map.open();
        map.features.push(path('r', 0, 'Tile name'), path('p', 60, 'P'), path('other', 120, 'Other'));
        map.hover(on());
        expect(map.pointed.at(-1)).toEqual(['all']);
        expect(map.label()!.textContent).toBe('Route all3 km');
        expect(map.front()).toEqual(['all', 'r']);
        map.fire('click', on());
        expect(map.pressed.at(-1)).toEqual(['all']);
        // Both the route and what is reviewed of it are in the list: one chooses.
        map.fire('click', on(60));
        expect(map.pressed.at(-1)).toEqual(['p', 'part']);
        map.fire('click', on(120));
        expect(map.pressed.at(-1)).toEqual(['other']);
    });

    // A path without a name or a number is in no list, so of one with an outing over a part of it only the outing is.
    it('is offered beside an outing of a part of it also where the route is in no list', async () => {
        const map = setup();
        map.layer.spots([PART]);
        await map.open();
        map.features.push(path('p'));
        map.hover(on());
        expect(map.label()!.textContent).toBe('Route part +13 km');
        // The path lights up: the outing has none of its own.
        expect(map.front()).toEqual(['p', 'part']);
        map.fire('click', on());
        expect(map.pressed.at(-1)).toEqual(['part', 'p']);
    });

    it('is every outing’s where there are several, and the route’s again when they have left the list', async () => {
        const map = setup();
        map.layer.spots([ALL, { ...ALL, id: 'back' }]);
        await map.open();
        map.features.push(path('r'));
        map.fire('click', on());
        map.layer.spots([]);
        map.fire('click', on());
        expect(map.pressed).toEqual([['all', 'back'], ['r']]);
    });

    it('is lit by the row of an outing that is all of it, and by no other', async () => {
        const map = setup();
        map.layer.spots(LISTED);
        await map.open();
        map.layer.lift(['all']);
        expect(map.front()).toEqual(['all', 'r']);
        map.layer.lift(['part']);
        expect(map.front()).toEqual(['part']);
        map.layer.lift([]);
        map.layer.choose('all');
        expect(map.front()).toEqual(['all', 'r']);
    });

    it('is lit for an unlisted outing until the outing’s own line arrives', async () => {
        const map = setup();
        await map.open();
        map.layer.choose('all', 'r');
        expect(map.front()).toEqual(['all', 'r']);
        const lines = [
            [
                [9.7, 60],
                [9.9, 60],
            ],
        ];
        map.layer.draw({ lines, bounds: [9.7, 59.99, 9.9, 60.01] });
        expect(map.front()).toEqual([]);
        expect(map.line()).toEqual(lines);
        map.layer.draw(null);
        map.layer.choose(null);
        expect(map.front()).toEqual([]);
    });
});

describe('the label', () => {
    it('says the name and facts of the nearest, how many more share the trail, and takes the tile’s name for the unlisted', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('a', 9.7)]);
        map.features.push(path('a', 0, 'Tile name'), path('b', 1), path('c', 40, 'Gamle stien'), path('d', 80));
        map.hover(on());
        expect([
            map.label()!.querySelector('strong')!.textContent,
            map.label()!.querySelector('span')!.textContent,
        ]).toEqual(['Route a +1', '3 km']);
        map.hover(on(40));
        expect(map.label()!.textContent).toBe('Gamle stien');
        // A path with no name and no number is called by what kind it is, and lit alone.
        map.hover(on(80));
        expect([map.label()!.textContent, map.front()]).toEqual(['Unnamed undefined', ['d']]);
    });

    it('keeps one that is in front until another is clearly nearer', () => {
        const found = [
            { id: 'b', px: 1 },
            { id: 'a', px: 3 },
        ];
        expect(pick(found, ['a'])).toEqual(['a']);
        expect(pick([{ id: 'b', px: 0 }, found[1]!], ['a'])).toEqual(['b', 'a']);
        expect(pick([], ['a'])).toEqual([]);
    });
});

describe('a name from the tiles', () => {
    it('is the name without underscores, else the number, else what kind of path it is', async () => {
        const map = setup();
        await map.open();
        const of = (route: string, down: number, more: object) => ({
            ...path(route, down),
            properties: { route, ...more },
        });
        map.features.push(
            of('a', 0, { activity: 'walking', name: 'Gudbrandsdalsleden_Hovin__kirke' }),
            of('b', 40, { activity: 'walking', number: '12_a' }),
            of('c', 80, { activity: 'skiing' }),
        );
        const said = [0, 40, 80].map((down) => {
            map.hover(on(down));
            return [map.label()!.textContent, map.front()];
        });
        expect(said).toEqual([
            ['Gudbrandsdalsleden Hovin kirke', ['a']],
            ['No. 12_a', ['b']],
            ['Unnamed skiing', ['c']],
        ]);
        // And to whoever asks for it, as the chooser does.
        expect(['a', 'b', 'c'].map((id) => map.layer.nameOf(id))).toEqual([
            'Gudbrandsdalsleden Hovin kirke',
            'No. 12_a',
            'Unnamed skiing',
        ]);
    });

    it('is a boat crossing for one that the tiles say is a boat, whoever it is a walk of', async () => {
        const map = setup();
        await map.open();
        map.features.push({ ...path('a'), properties: { route: 'a', activity: 'walking', boat: true } });
        map.hover(on());
        expect([map.label()!.textContent, map.layer.nameOf('a')]).toEqual(['Unnamed boat', 'Unnamed boat']);
    });

    it('is not the list’s: a listed route keeps its title', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('a', 9.7)]);
        map.features.push({ ...path('a'), properties: { route: 'a', name: 'Other' } });
        map.hover(on());
        expect(map.label()!.querySelector('strong')!.textContent).toBe('Route a');
    });
});

describe('another publication', () => {
    const address = (map: ReturnType<typeof setup>) =>
        (map.sources.get('found-routes') as unknown as { tiles: string[] } | undefined)?.tiles;

    it('is looked for beside each search: the same address changes nothing', async () => {
        const map = setup();
        await map.open();
        const before = map.sources.get('found-routes');
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        expect([asked.mock.calls.length, map.sources.get('found-routes') === before]).toEqual([2, true]);
        expect(address(map)).toEqual([`${location.origin}${ABOUT.tiles}`]);
    });

    it('gives the paths its address, and what failed at the old one is forgotten', async () => {
        const map = setup();
        await map.open();
        map.fire('error', {
            sourceId: 'found-routes',
            tile: { tileID: { canonical: { z: 10, x: 1, y: 2 } } },
            error: { status: 429 },
        });
        server = async () => new Response(JSON.stringify(NEXT), { status: 200 });
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        expect(address(map)).toEqual([`${location.origin}${NEXT.tiles}`]);
        await vi.advanceTimersByTimeAsync(600_000);
        window.dispatchEvent(new Event('online'));
        expect(map.refreshed).toEqual([]);
    });

    it('is looked for when the paths are put on again', async () => {
        const map = setup();
        await map.open();
        map.layer.paths(null);
        vi.advanceTimersByTime(1000);
        server = async () => new Response(JSON.stringify(NEXT), { status: 200 });
        await map.open();
        expect(address(map)).toEqual([`${location.origin}${NEXT.tiles}`]);
    });

    it('takes the paths off where nothing is published any more, and every route has its dot', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('big', 9.8)]);
        vi.advanceTimersByTime(1000);
        expect(map.dotted()).toEqual([]);
        const missing = new Response('{"message":"Not found"}', { status: 404 });
        server = async () => missing;
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        expect(missing.bodyUsed).toBe(true);
        expect([map.ours(), map.sources.has('found-routes'), map.dotted()]).toEqual([[], false, ['big']]);
        // Published again: the next search finds it.
        server = async () => answered();
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        expect(map.ours()).toEqual(OURS);
    });

    it('is not taken for gone by an answer that is none: a fault, a limit or no network', async () => {
        const map = setup();
        await map.open();
        for (const answer of [
            async () => new Response('', { status: 503 }),
            async () => new Response('', { status: 429, headers: { 'Retry-After': '7' } }),
            async () => Promise.reject(new TypeError('offline')),
        ]) {
            server = answer;
            map.layer.searched();
            await vi.advanceTimersByTimeAsync(0);
        }
        await vi.advanceTimersByTimeAsync(600_000);
        expect([asked.mock.calls.length, map.ours(), address(map)]).toEqual([
            4,
            OURS,
            [`${location.origin}${ABOUT.tiles}`],
        ]);
    });

    it('is not asked about while there are no paths, as on a walk', async () => {
        const map = setup();
        map.layer.searched();
        await map.open();
        map.layer.paths(null);
        vi.advanceTimersByTime(1000);
        asked.mockClear();
        map.layer.searched();
        expect(asked).not.toHaveBeenCalled();
    });
});

describe('dots', () => {
    const SPOTS = [
        spot('big', 9.8, 200),
        spot('tiny', 9.9, SMALL_PX - 1),
        spot('outing', 10, 200, { kind: 'outing' }),
        spot('unknown', 10.1, 200, { bounds: undefined }),
    ];

    it('are only for what has no visible path, outings always', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        // No paths yet: every route has its dot.
        expect(map.dotted().sort()).toEqual(['big', 'outing', 'tiny', 'unknown']);
        await map.open();
        vi.advanceTimersByTime(1000);
        expect(map.dotted().sort()).toEqual(['outing', 'tiny', 'unknown']);
        map.layer.paths(null);
        vi.advanceTimersByTime(1000);
        expect(map.dotted().sort()).toEqual(['big', 'outing', 'tiny', 'unknown']);
    });

    it('lie over the paths, step back with them, and the one pointed at does not', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        const dots = ['routes', 'named-0', 'named-1', 'front-0', 'front-1'].map((set) => `found-${set}-dot`);
        expect(map.order.filter((id) => id.startsWith('found-'))).toEqual([...OURS, ...dots]);
        map.layer.lift(['tiny']);
        expect([map.dotsInFront(), map.layers.get('found-routes-dot')!['circle-opacity']]).toEqual([['tiny'], DIM]);
        map.layer.lift([]);
        expect([map.dotsInFront(), map.layers.get('found-routes-dot')!['circle-opacity']]).toEqual([[], 1]);
    });

    it('keep their casing far out over the photograph, where a thin line is lost', async () => {
        const map = setup();
        await map.open();
        /** The casing's width at zoom 10: `['interpolate', ['linear'], ['zoom'], zoom, width, …]`. */
        const far = () => {
            const width = map.layers.get('found-routes-casing')!['line-width'] as number[];
            for (let at = 3; at < width.length; at += 2) if (width[at] === 10) return width[at + 1];
        };
        expect(far()).toEqual(['case', expect.any(Array), 0, 0]);
        map.map.addLayer({ id: 'imagery', paint: {} }, 'roads');
        map.fire('styledata');
        expect(far()).toEqual(['case', expect.any(Array), 2.9, 2.9 * 0.7]);
        map.map.removeLayer('imagery');
        map.fire('idle');
        expect(far()).toEqual(['case', expect.any(Array), 0, 0]);
    });

    it('step further back over the photograph, also when it comes while one is in front', async () => {
        const map = setup();
        await map.open();
        const others = () => map.opacity('found-routes');
        map.layer.lift(['a']);
        expect(others()).toBe(DIM);
        map.map.addLayer({ id: 'imagery', paint: {} }, 'roads');
        map.fire('styledata');
        expect(others()).toBe(0.34);
        map.map.removeLayer('imagery');
        map.fire('idle');
        expect(others()).toBe(DIM);
    });

    it('are under the names also before there are any paths', () => {
        const map = setup();
        map.layer.spots(SPOTS);
        expect(map.order.indexOf('found-routes-dot')).toBeGreaterThan(map.order.indexOf('roads'));
        expect(map.order.indexOf('found-front-1-dot')).toBeLessThan(map.order.indexOf('place-names'));
    });

    it('stay when the paths go', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        map.layer.paths(null);
        vi.advanceTimersByTime(1000);
        expect([map.ours(), map.sources.has('found-dots'), map.layers.has('found-routes-dot')]).toEqual([
            [],
            true,
            true,
        ]);
    });

    it('under a short path is one route with it in a press', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        const point = map.map.project([9.9, 60]);
        map.features.push({ properties: { ids: 'tiny', n: 0 }, geometry: { type: 'Point', coordinates: [9.9, 60] } });
        map.features.push({
            properties: { route: 'tiny' },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [9.9, 60],
                    [9.907, 60],
                ],
            },
        });
        map.fire('click', { point });
        expect(map.pressed).toEqual([['tiny']]);
    });
});

describe('the chosen one', () => {
    const LINE = [
        [
            [9.7, 60],
            [9.9, 60],
        ],
    ];
    const chosen = { lines: LINE, bounds: [9.7, 59.99, 9.9, 60.01] };
    const own = (map: ReturnType<typeof setup>) =>
        (map.sources.get('found-route')?.data as { coordinates: unknown } | undefined)?.coordinates;

    it('shows its preview over nearby paths until the full line arrives at the same width', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('a', 9.7)]);
        map.layer.choose('a');
        expect(map.front()).toEqual(['a']);
        map.layer.draw(chosen);
        expect([own(map), map.front()]).toEqual([LINE, []]);

        const full = [[...LINE[0]!, [9.91, 60.001]]];
        map.layer.draw({ ...chosen, full });
        expect([own(map), map.front()]).toEqual([full, []]);
        expect(map.layers.get('found-route')!['line-width']).toEqual(widthOfFront(map));
        expect(map.order.slice(-3)).toEqual(['found-route', 'route-contact', 'route-contact-dot']);
    });

    it('stays in front while another is pointed at before the preview arrives', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('a', 9.7)]);
        map.layer.choose('a');
        map.features.push(path('b', 40, 'B'));
        map.hover(on(40));
        map.layer.lift(['b']);
        expect(map.front()).toEqual(['a', 'b']);
    });

    it('keeps the preview of an outing or marked route at any zoom, even with the overview closed', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([spot('a', 9.7), spot('walk', 9.7, 200, { kind: 'outing' })]);
        map.layer.choose('walk');
        map.layer.draw(chosen);
        expect(own(map)).toEqual(LINE);

        map.layer.choose('a');
        map.layer.draw({ ...chosen, lines: [...LINE] });
        vi.advanceTimersByTime(1000);
        expect(own(map)).toEqual(LINE);
        // Too far out for the paths.
        map.gesture({ zoom: 7 });
        expect(own(map)).toEqual(LINE);
        map.gesture({ zoom: 14 });
        vi.advanceTimersByTime(1000);
        expect(own(map)).toEqual(LINE);
        // The paths go, as on a walk.
        map.layer.paths(null);
        vi.advanceTimersByTime(1000);
        expect(own(map)).toEqual(LINE);
    });
});

describe('a map too far out for the paths', () => {
    const SPOTS = [spot('big', 9.8, 200), spot('tiny', 9.9, SMALL_PX - 1)];
    /** At 60° N the scale says 20 km from about 7.5 and out. */
    const FAR = 7;
    const lines = (map: ReturnType<typeof setup>) => OURS.map((id) => map.opacity(id));
    const dot = (map: ReturnType<typeof setup>) => map.layers.get('found-routes-dot')?.['circle-opacity'];
    const button = (map: ReturnType<typeof setup>) =>
        map.container.querySelector<HTMLElement>('[data-testid="route-zoom-in"]');
    const offered = (map: ReturnType<typeof setup>) => !!button(map) && !button(map)!.hasAttribute('inert');

    async function far(view = VIEW) {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open(view);
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        return map;
    }

    it('is where the scale bar says 20 km, which is farther in to the south than to the north', () => {
        // MapLibre's own reckoning: metres over the bar's 92 px in tiles of 512 px, and it says 20 km from 20 000 of them.
        const metres = (zoom: number, lat: number) =>
            (92 * 2 * Math.PI * 6_371_008.8 * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
        for (const lat of [59, 61.5, 70]) expect(metres(farZoom(92, lat), lat)).toBeCloseTo(20_000, 6);
        expect(farZoom(92, 59)).toBeCloseTo(7.53, 2);
        expect(farZoom(92, 70)).toBeCloseTo(6.94, 2);
    });

    it('draws no path and no dot of an area search, and both come back nearer', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        map.gesture({ zoom: farZoom(92, 60) + 0.01 });
        expect([map.opacity('found-routes'), dot(map), offered(map)]).toEqual([1, 1, false]);

        map.gesture({ zoom: farZoom(92, 60) });
        // The dots fade as they are: nothing is added to them meanwhile.
        expect([map.opacity('found-routes'), dot(map), map.dotted()]).toEqual([0, 0, ['tiny']]);
        vi.advanceTimersByTime(1000);
        // Faded out, they are gone with their source.
        expect([lines(map), dot(map), map.dotted()]).toEqual([OURS.map(() => 0), undefined, []]);

        map.gesture({ zoom: 14 });
        expect([map.opacity('found-routes'), dot(map), map.dotted(), offered(map)]).toEqual([1, 1, ['tiny'], false]);
    });

    it('goes by the latitude too, at the same zoom', async () => {
        const map = setup();
        await map.open();
        map.gesture({ zoom: 7.2, center: [10, 59] });
        expect(map.opacity('found-routes')).toBe(0);
        map.gesture({ center: [10, 70] });
        expect(map.opacity('found-routes')).toBe(1);
    });

    it('is so from the start where the map already stands out there', async () => {
        const map = setup();
        map.gesture({ zoom: FAR });
        map.layer.spots(SPOTS);
        await map.open();
        expect([lines(map), dot(map), map.dotted(), offered(map)]).toEqual([OURS.map(() => 0), undefined, [], true]);
    });

    it('keeps the dots of a name search, which lie where their routes are', async () => {
        const map = await far({ ...VIEW, named: true });
        expect([map.opacity('found-routes'), map.dotted().sort(), map.dotsInFront()]).toEqual([
            0,
            ['big', 'tiny'],
            ['big', 'tiny'],
        ]);
        expect(dot(map)).toBe(DIM);
        // The name goes, and its dots with it; typed again, they are back.
        map.layer.paths(VIEW);
        expect([dot(map), map.dotted()]).toEqual([undefined, []]);
        map.layer.paths({ ...VIEW, named: true });
        expect([dot(map), map.dotted().sort()]).toEqual([DIM, ['big', 'tiny']]);
    });

    it('marks the place of the row under the pointer, and lets it fade when it is left', async () => {
        const map = await far();
        map.layer.lift(['big']);
        expect([map.dotted(), map.dotsInFront(), dot(map)]).toEqual([['big'], ['big'], 0]);
        map.layer.lift([]);
        // Still on the map, and drawn by no layer that shows.
        expect([map.dotted(), map.dotsInFront(), dot(map)]).toEqual([['big'], [], 0]);
    });

    it('draws the chosen one, by its own line', async () => {
        const map = await far();
        map.layer.choose('big');
        map.layer.draw({
            lines: [
                [
                    [9.7, 60],
                    [9.9, 60],
                ],
            ],
            bounds: [9.7, 59.99, 9.9, 60.01],
        });
        // The framing of a choice comes in; it is looked at from afar.
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        expect(map.sources.has('found-route')).toBe(true);
    });

    it.each([
        ['of an area', VIEW],
        ['of a name', { ...VIEW, named: true }],
    ])('gives the chosen one of a search %s a dot until its line is drawn, or while it is small', async (_, view) => {
        const line = (lon: number) => ({
            lines: [
                [
                    [lon, 60],
                    [lon + 0.01, 60],
                ],
            ],
        });
        const map = await far(view);
        const has = (id: string) => map.dotted().includes(id);
        map.layer.choose('big');
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        // Its preview is on the way.
        expect([has('big'), map.dotsInFront()]).toEqual([true, ['big']]);

        map.layer.draw({ ...line(9.8), bounds: [9.8, 60, 10, 60.001] });
        expect([has('big'), map.line()?.length]).toEqual([false, 1]);
        // Still none as the map comes to rest, or from nearer and out again.
        map.gesture({ zoom: 14 });
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        expect(has('big')).toBe(false);

        // Too small to see as a line: the dot says where it is.
        map.layer.draw(null);
        map.layer.choose('tiny');
        map.layer.draw({ ...line(9.9), bounds: [9.9, 60, 9.9 + (SMALL_PX - 1) / 1000, 60.001] });
        expect(has('tiny')).toBe(true);
    });

    /** What each line layer says of being drawn at all: MapLibre asks for no tile of a source with none of them. */
    const visibility = (map: ReturnType<typeof setup>) =>
        OURS.map((id) => (map.specs.get(id)!.layout as { visibility?: string }).visibility);
    const all = (value: string) => OURS.map(() => value);

    it.each([
        ['of an area', VIEW],
        ['of a name', { ...VIEW, named: true }],
    ])('asks for no tile from afar, in a search %s', async (_, view) => {
        // Where the map starts out there, the layers are made hidden.
        const start = setup();
        start.gesture({ zoom: FAR });
        const added = vi.spyOn(start.map, 'addLayer');
        await start.open(view);
        expect(visibility(start)).toEqual(all('none'));
        expect(added.mock.calls.filter(([{ id }]) => OURS.includes(id))).toHaveLength(OURS.length);
        for (const [layer] of added.mock.calls.filter(([{ id }]) => OURS.includes(id)))
            expect(layer).toMatchObject({ layout: { visibility: 'none' } });
        start.layer.dispose();

        const map = setup();
        await map.open(view);
        expect(visibility(map)).toEqual(all('visible'));
        map.gesture({ zoom: FAR });
        // While they fade they are drawn.
        vi.advanceTimersByTime(FADE_MS - 1);
        expect(visibility(map)).toEqual(all('visible'));
        vi.advanceTimersByTime(1);
        expect(visibility(map)).toEqual(all('none'));

        // Nearer again they are there before they fade in.
        const said: string[] = [];
        const { setLayoutProperty, setPaintProperty } = map.map;
        map.map.setLayoutProperty = (id, name, value) => {
            said.push(`${id} ${String(value)}`);
            setLayoutProperty(id, name, value);
        };
        map.map.setPaintProperty = (id, name, value) => {
            if (name === 'line-layer-opacity') said.push(`${id} strength`);
            setPaintProperty(id, name, value);
        };
        map.gesture({ zoom: 14 });
        expect(visibility(map)).toEqual(all('visible'));
        expect(said.indexOf('found-routes visible')).toBeLessThan(said.indexOf('found-routes strength'));
        vi.advanceTimersByTime(1000);
        expect(visibility(map)).toEqual(all('visible'));

        // Out and in again before they have faded: nothing is taken away.
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(FADE_MS - 1);
        map.gesture({ zoom: 14 });
        vi.advanceTimersByTime(1000);
        expect(visibility(map)).toEqual(all('visible'));
    });

    it('takes its lines off the map at once where less motion is asked for', async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const map = setup();
        await map.open();
        map.gesture({ zoom: FAR });
        expect(visibility(map)).toEqual(all('none'));
    });

    it('changes the overview strengths at the border while the map moves, the dots once it stops', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        vi.advanceTimersByTime(1000);
        const dots = () => map.sources.get('found-dots')?.data;
        /** The map passes a zoom on its way. */
        const passes = (zoom: number) => {
            map.state.moving = true;
            map.camera.zoom = zoom;
            map.fire('zoom');
            map.fire('render');
            vi.advanceTimersByTime(1000);
        };
        const stops = () => {
            map.state.moving = false;
            map.fire('moveend');
        };
        const near = dots();
        expect(map.dotted()).toEqual(['tiny']);

        passes(FAR);
        expect([map.opacity('found-routes'), dots() === near]).toEqual([0, true]);
        stops();
        expect(map.dotted()).toEqual([]);

        const out = dots();
        passes(14);
        expect([map.opacity('found-routes'), dots() === out]).toEqual([1, true]);
        stops();
        expect(map.dotted()).toEqual(['tiny']);
    });

    const PREVIEW = {
        lines: [
            [
                [9.8, 60],
                [10, 60],
            ],
        ],
        bounds: [9.8, 60, 10, 60.001],
    };
    it('keeps the preview across the zoom boundary and loads tiles without waiting for a list', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        map.layer.choose('big');
        map.layer.draw(PREVIEW);
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        expect(map.line()).toHaveLength(1);
        const listening = map.listening();
        map.state.loading = true;
        map.gesture({ zoom: 14 });
        expect([visibility(map), lines(map), map.line()]).toEqual([all('visible'), OURS.map(() => 0), PREVIEW.lines]);
        map.layer.draw(null);
        map.layer.choose(null);
        map.fire('render');
        expect([visibility(map), lines(map)]).toEqual([all('visible'), OURS.map(() => 0)]);

        map.state.loading = false;
        map.fire('render');
        expect([map.opacity('found-routes'), map.front()]).toEqual([1, []]);
        vi.advanceTimersByTime(PANE_MS);
        expect([map.line(), map.listening()]).toEqual([undefined, listening]);
    });

    it('lets the lines come as their tiles do after a second and a half', async () => {
        const map = await far();
        const listening = map.listening();
        map.state.loading = true;
        map.gesture({ zoom: 14 });
        vi.advanceTimersByTime(1499);
        expect(map.opacity('found-routes')).toBe(0);
        vi.advanceTimersByTime(1);
        map.fire('render');
        expect(map.opacity('found-routes')).toBe(1);
        expect(map.listening()).toBeGreaterThan(listening);

        map.state.loading = false;
        map.fire('render');
        expect(map.listening()).toBe(listening);
    });

    it('waits for nothing once the map is out again or the view is gone', async () => {
        const map = await far();
        const listening = map.listening();
        map.state.loading = true;
        map.gesture({ zoom: 14 });
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(2000);
        expect([lines(map), map.listening()]).toEqual([OURS.map(() => 0), listening]);

        map.gesture({ zoom: 14 });
        map.layer.paths(null);
        vi.advanceTimersByTime(2000);
        expect([map.sources.has('found-routes'), map.listening()]).toEqual([false, listening]);
    });

    it('keeps a name search’s dots on the way in until the paths that take their places are drawn', async () => {
        const map = await far({ ...VIEW, named: true });
        map.state.loading = true;
        map.gesture({ zoom: 14 });
        expect(map.dotted()).toEqual(['big', 'tiny']);
        map.state.loading = false;
        map.fire('render');
        expect(map.dotted()).toEqual(['tiny']);
    });

    it('gathers no dot of an area search while the paths are on their way', async () => {
        const map = await far();
        map.state.loading = true;
        map.gesture({ zoom: 14 });
        expect(map.dotted()).toEqual(['tiny']);
    });

    /** What the lines say of being there, and how strong the paths are. */
    const stands = (map: ReturnType<typeof setup>) => [visibility(map), lines(map)];
    const OUT = [all('none'), OURS.map(() => 0)];
    const IN = [all('visible'), OURS.map((id) => (id.startsWith('found-routes') ? 1 : 0))];

    it('says anew that nothing is drawn, where the context went near and the map is far out when it is back', async () => {
        const map = setup();
        await map.open();
        map.state.lost = true;
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        expect(stands(map)).toEqual(IN);
        restored(map);
        expect(stands(map)).toEqual(OUT);
    });

    it('says anew that nothing is drawn, where the context went while the lines were fading out', async () => {
        const map = setup();
        await map.open();
        map.gesture({ zoom: FAR });
        expect(visibility(map)).toEqual(all('visible'));
        map.state.lost = true;
        vi.advanceTimersByTime(1000);
        restored(map);
        expect(stands(map)).toEqual(OUT);
    });

    it('draws them again, where the context went far out and the map is near when it is back', async () => {
        const map = await far();
        expect(stands(map)).toEqual(OUT);
        map.state.lost = true;
        map.gesture({ zoom: 14 });
        vi.advanceTimersByTime(2000);
        restored(map);
        expect(stands(map)).toEqual(IN);
    });

    /** Whatever of ours is on the style: sources and layers. */
    const left = (map: ReturnType<typeof setup>) => [
        [...map.sources.keys()].filter((id) => id.startsWith('found')),
        map.order.filter((id) => id.startsWith('found')),
    ];
    const NOTHING = [[], []];
    const of = (activities: string[]) => ['in', ['get', 'activity'], ['literal', activities]];

    it.each([
        ['the context was away for longer than the fade', false],
        ['the context went while the lines were fading out', true],
    ])('takes off the paths of a view that went, where %s', async (_, fading) => {
        const map = setup();
        await map.open();
        if (fading) map.layer.paths(null);
        map.state.lost = true;
        if (!fading) map.layer.paths(null);
        vi.advanceTimersByTime(1000);
        restored(map);
        expect([left(map), map.asks.transform]).toEqual([NOTHING, null]);
    });

    it('takes all of ours off a style that is back after the finder has closed, and listens no more', async () => {
        const map = setup();
        const before = map.listening();
        map.layer.spots(SPOTS);
        await map.open();
        map.layer.choose('big');
        map.layer.draw(PREVIEW);
        expect(left(map)[0]).toEqual(['found-routes', 'found-route']);
        map.state.lost = true;
        map.layer.dispose();
        vi.advanceTimersByTime(1000);
        restored(map);
        expect([left(map), map.asks.transform]).toEqual([NOTHING, null]);
        expect(map.listening()).toBeLessThanOrEqual(before);
        expect(map.listening()).toBe(0);
    });

    it('leaves what a finder that was opened again has drawn, where the one before closed with no style', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        map.state.lost = true;
        map.layer.dispose();
        const next = routeLayer(map.live, {
            press: () => {},
            point: () => {},
            words: WORDS,
            may: async () => true,
            unfollow: () => {},
        });
        made.push(() => next.dispose());
        next.spots(SPOTS);
        next.paths(VIEW);
        await vi.advanceTimersByTimeAsync(0);
        restored(map);
        expect([map.ours(), map.opacity('found-routes'), map.dotted()]).toEqual([OURS, 1, ['tiny']]);
    });

    it('has the activities that were chosen while there was no style', async () => {
        const map = setup();
        await map.open();
        map.state.lost = true;
        await map.open({ activities: ['ski'], named: false });
        restored(map);
        // The many found by name have their own, which is nothing here.
        for (const id of OURS.filter((id) => !id.startsWith('found-named')))
            expect(map.specs.get(id)!.filter, id).toEqual(of(['ski']));
    });

    it('draws from the address that came while there was no style', async () => {
        const map = setup();
        await map.open();
        map.state.lost = true;
        server = async () => new Response(JSON.stringify(NEXT), { status: 200 });
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        restored(map);
        expect((map.sources.get('found-routes') as unknown as { tiles: string[] }).tiles).toEqual([
            `${location.origin}${NEXT.tiles}`,
        ]);
    });

    it('takes the paths off where nothing was published any more while there was no style', async () => {
        const map = setup();
        await map.open();
        map.state.lost = true;
        server = async () => new Response('', { status: 404 });
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        restored(map);
        expect(left(map)).toEqual(NOTHING);
    });

    it('has the dots and what is in front as they became while there was no style', async () => {
        const map = setup();
        map.layer.spots([spot('walk', 9.8, 200, { kind: 'outing' }), ...SPOTS]);
        await map.open();
        expect(map.dotted()).toEqual(['walk', 'tiny']);
        map.state.lost = true;
        map.layer.spots(SPOTS);
        map.layer.lift(['tiny']);
        // A map that moves with no style gathers a dot for every row: no path is there to show any of them.
        map.gesture({ center: [10.001, 60] });
        restored(map);
        expect([map.dotted(), map.front(), map.dotsInFront()]).toEqual([['tiny'], ['tiny'], ['tiny']]);
    });

    it('gives the dot in front its state on a style made again, also with nothing pointed at before', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        map.state.lost = true;
        map.layer.lift(['tiny']);
        map.states.clear();
        restored(map);
        expect([map.front(), map.dotsInFront()]).toEqual([['tiny'], ['tiny']]);
    });

    it.each([
        ['the path is on its way', false],
        ['an outing that may not be followed is open', true],
    ])('gives the chosen one no dot while its own line is drawn and can be seen, where %s', async (_, outing) => {
        const map = await far({ ...VIEW, named: true });
        const open = outing ? 'walk' : 'big';
        if (outing) map.layer.spots([...SPOTS, spot('walk', 9.8, 200, { kind: 'outing' })]);
        map.layer.choose(open);
        map.layer.draw(PREVIEW);
        // Out past the scale's 3 km, and in again, to before the tiles are there.
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        map.state.loading = true;
        map.gesture({ zoom: 14 });
        // The name search stays in the list, with no extra markers over the preview.
        expect([map.line()?.length, map.dotted()]).toEqual([1, []]);
        // Too small on the screen to be seen: the dot says where it is.
        map.layer.draw({ ...PREVIEW, bounds: [9.8, 60, 9.801, 60.001] });
        expect(map.dotted()).toEqual([open]);
    });

    it('takes the chosen one’s dot as soon as its line is drawn, and gives it back as the line goes', async () => {
        const map = setup();
        map.layer.spots([spot('walk', 9.8, 200, { kind: 'outing' })]);
        await map.open();
        map.layer.choose('walk');
        expect(map.dotted()).toEqual(['walk']);
        map.layer.draw(PREVIEW);
        expect(map.dotted()).toEqual([]);
        map.layer.draw(null);
        expect(map.dotted()).toEqual(['walk']);
    });

    it('holds the wait where the view goes and comes back within the fade while tiles are on their way', async () => {
        const map = await far();
        map.state.loading = true;
        map.gesture({ zoom: 14 });
        map.layer.paths(null);
        vi.advanceTimersByTime(FADE_MS / 2);
        await map.open();
        expect(lines(map)).toEqual(OURS.map(() => 0));
        map.state.loading = false;
        map.fire('render');
        expect(map.opacity('found-routes')).toBe(1);

        // No longer than it would have been.
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        map.state.loading = true;
        map.gesture({ zoom: 14 });
        map.layer.paths(null);
        vi.advanceTimersByTime(FADE_MS / 2);
        await map.open();
        vi.advanceTimersByTime(1500 - FADE_MS / 2);
        expect(map.opacity('found-routes')).toBe(1);
    });

    it('lights the dot that is pointed at where the same dots came under other numbers while there was no style', async () => {
        const map = setup();
        const two = ['a', 'b'].map((id, at) => spot(id, 9.8 + at / 10, 200, { kind: 'outing' }));
        map.layer.spots(two);
        await map.open();
        map.state.lost = true;
        map.layer.spots([]);
        map.layer.spots(two);
        restored(map);
        map.layer.lift(['b']);
        expect(map.dotsInFront()).toEqual(['b']);
    });

    it('steps the other paths back for a row that was pointed at while there was no style', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        map.state.lost = true;
        map.layer.lift(['big']);
        restored(map);
        expect([map.opacity('found-routes'), map.front()]).toEqual([DIM, ['big']]);
    });

    it('gathers the dots at an idle only where the camera has moved, and on a style that is back', async () => {
        const map = await far({ ...VIEW, named: true });
        const looked = vi.spyOn(map.map, 'project');
        map.fire('idle');
        map.fire('idle');
        expect(looked).not.toHaveBeenCalled();
        // A camera that has moved with nothing said of it.
        map.camera.lng += 0.001;
        map.fire('idle');
        expect(looked).toHaveBeenCalled();
        looked.mockClear();
        map.fire('style.load');
        expect(looked).toHaveBeenCalled();
    });

    it('takes the dots of a list to choose from as the whole list is back, from afar', async () => {
        const map = await far();
        map.layer.choose(null, 'big');
        expect(map.dotted()).toEqual(['big']);
        map.layer.forget();
        expect(map.dotted()).toEqual([]);
    });

    it('hides all dots without projecting other results during the camera move to a preview', async () => {
        const map = setup();
        map.layer.spots([spot('walk', 9.8, 200, { kind: 'outing' }), ...SPOTS]);
        await map.open();
        map.state.slow = true;
        map.layer.choose('walk');
        expect(map.dotted()).toEqual(['tiny', 'walk']);
        const looked = vi.spyOn(map.map, 'project');
        // A zoom in passing, at which the other results would be gathered in another way.
        map.camera.zoom = FAR;
        map.layer.draw(PREVIEW);
        expect(map.dotted()).toEqual([]);
        // The line's two corners, to see how large it is: no result's place.
        expect(looked).toHaveBeenCalledTimes(2);
        map.arrive();
        map.layer.draw(null);
        map.layer.choose(null);
        expect(map.dotted()).toEqual(['walk', 'tiny']);
    });

    it('touches nothing of a style that stands as it should, near or far: a touch is a frame, and a frame an idle', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        map.layer.lift(['big']);
        const touches = [
            vi.spyOn(map.map, 'setPaintProperty'),
            vi.spyOn(map.map, 'setLayoutProperty'),
            vi.spyOn(map.map, 'moveLayer'),
            vi.spyOn(map.map, 'removeSource'),
            vi.spyOn(map.map, 'setFilter'),
            vi.spyOn(map.map, 'addLayer'),
            vi.spyOn(map.map, 'setFeatureState'),
            vi.spyOn(map.sources.get('found-dots')!, 'setData'),
        ];
        const still = () => {
            for (const touch of touches) touch.mockClear();
            map.fire('idle');
            map.fire('styledata');
            map.fire('style.load');
            expect(touches.flatMap((touch) => touch.mock.calls as unknown[])).toEqual([]);
        };
        still();
        map.layer.lift([]);
        map.gesture({ zoom: FAR });
        vi.advanceTimersByTime(1000);
        still();
    });

    it('leaves a fade that is under way alone when the style changes for another reason', async () => {
        const map = setup();
        await map.open();
        map.gesture({ zoom: FAR });
        map.fire('styledata');
        map.fire('idle');
        expect(visibility(map)).toEqual(all('visible'));
    });

    it('stays undrawn when the view goes and comes back within the fade, far out', async () => {
        const map = await far();
        map.layer.paths(null);
        vi.advanceTimersByTime(FADE_MS / 2);
        await map.open();
        vi.advanceTimersByTime(1000);
        expect([stands(map), map.sources.has('found-routes')]).toEqual([OUT, true]);

        // Also where the map had only just gone out, and the lines were still fading.
        map.gesture({ zoom: 14 });
        map.fire('render');
        map.gesture({ zoom: FAR });
        map.layer.paths(null);
        vi.advanceTimersByTime(FADE_MS / 2);
        await map.open();
        vi.advanceTimersByTime(1000);
        expect(stands(map)).toEqual(OUT);
    });

    it('names the source with whatever of the catalogue is drawn, and holds no dots where there are none', async () => {
        const map = await far({ ...VIEW, named: true });
        const credit = { attribution: mapCredit(WORDS.processed) };
        expect(map.sources.get('found-dots')).toMatchObject(credit);
        // MapLibre names the sources its layers use, empty or not: with nothing to stand for, there is none.
        map.layer.spots([]);
        expect([map.sources.has('found-dots'), map.order.filter((id) => id.endsWith('-dot'))]).toEqual([false, []]);
        map.layer.spots(SPOTS);
        expect([map.dotted(), map.sources.get('found-dots')]).toEqual([
            ['big', 'tiny'],
            expect.objectContaining(credit),
        ]);

        map.layer.choose('big');
        map.layer.draw(PREVIEW);
        map.gesture({ zoom: FAR });
        expect(map.sources.get('found-route')).toMatchObject(credit);
    });

    it('is not pressed where nothing is drawn, but a name search’s dot is', async () => {
        const map = await far();
        map.fire('click', on());
        expect(map.tests).toEqual([]);
        map.layer.paths({ ...VIEW, named: true });
        map.fire('click', on());
        expect((map.tests.at(-1) as [unknown, { layers: string[] }])[1].layers).toEqual(['found-routes-dot']);
    });

    it('takes away the label of a path that goes out of sight', async () => {
        const map = setup();
        map.layer.spots(SPOTS);
        await map.open();
        map.features.push(path('big'));
        map.hover(on());
        expect(map.label()).not.toBeNull();
        map.gesture({ zoom: FAR });
        expect([map.label(), map.canvas.style.cursor]).toEqual([null, '']);
    });

    it('has a button that comes in about the middle to where the paths show', async () => {
        const map = await far();
        expect([offered(map), button(map)!.textContent, button(map)!.tagName]).toEqual([true, 'Zoom in', 'BUTTON']);
        const told: unknown[] = [];
        map.map.on('movestart', (event: Record<string, unknown>) => told.push(event.looks));
        button(map)!.click();
        // A press that looks somewhere new, for the weather (`live-map.ts`).
        expect(told).toEqual([true]);
        const move = map.moves.at(-1)!;
        expect(move.how).toBe('ease');
        expect(move.options).toEqual({ zoom: farZoom(92, 60) + 0.01, duration: SCREEN_MS });
        // Following the position is let go before the camera moves: its next fix would stop the move half way.
        expect(map.released).toEqual([map.moves.length - 1]);
        expect([map.camera.lng, map.camera.lat, map.opacity('found-routes')]).toEqual([10, 60, 1]);
        // The button is out, and the focus is on the map.
        expect([offered(map), map.canvas.focused]).toEqual([false, 1]);
    });

    it('comes no nearer than the server’s tiles need, and at once where less motion is asked for', async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        server = async () => new Response(JSON.stringify({ ...ABOUT, minzoom: 11 }), { status: 200 });
        const map = await far();
        button(map)!.click();
        expect(map.moves.at(-1)!.options).toEqual({ zoom: 11, duration: 0 });
    });

    it('offers it only while the paths would be drawn, and not over what hushes it', async () => {
        const map = await far();
        map.layer.hush(true);
        expect(offered(map)).toBe(false);
        map.layer.hush(false);
        expect(offered(map)).toBe(true);
        map.layer.paths(null);
        expect(offered(map)).toBe(false);
        await map.open();
        expect(offered(map)).toBe(true);
        // Nothing published: there is nothing to come in to.
        server = async () => new Response('', { status: 404 });
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        expect(offered(map)).toBe(false);
        server = async () => answered();
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        expect(offered(map)).toBe(true);
        map.layer.dispose();
        expect([button(map), map.listening()]).toEqual([null, 0]);
    });
});

describe('paths that are not there', () => {
    it('leave the map as it was where nothing is published: no retry until the view changes, and no error', async () => {
        const logged = vi.spyOn(console, 'error');
        server = async () => new Response('', { status: 404 });
        const map = setup();
        map.layer.spots([spot('big', 9.8)]);
        await map.open();
        for (let idle = 0; idle < 3; idle++) map.fire('idle');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(asked).toHaveBeenCalledTimes(1);
        expect([map.ours(), map.dotted(), logged.mock.calls]).toEqual([[], ['big'], []]);
        // Pointing and pressing where there is nothing do nothing, and a lifted row fades nothing.
        map.hover(on());
        map.fire('click', on());
        map.layer.lift(['other']);
        expect([map.pressed, map.layers.get('found-routes-dot')!['circle-opacity']]).toEqual([[], 1]);

        server = async () => answered();
        await map.open({ activities: ['foot'], named: false });
        expect(map.ours()).toEqual(OURS);
    });

    it('are not drawn after an answer that is no address, or none at all, and nothing is logged', async () => {
        const logged = vi.spyOn(console, 'error');
        for (const answer of [
            async () => new Response('<html>', { status: 200 }),
            async () => new Response('{}', { status: 200 }),
            async () =>
                new Response(JSON.stringify({ ...ABOUT, tiles: 'https://elsewhere.example/{z}' }), { status: 200 }),
            async () => Promise.reject(new TypeError('offline')),
        ]) {
            server = answer;
            const map = setup();
            await map.open();
            expect(map.ours()).toEqual([]);
        }
        expect(logged).not.toHaveBeenCalled();
    });

    it('are asked for once at a time', async () => {
        let answer!: (response: Response) => void;
        server = () => new Promise((resolve) => (answer = resolve));
        const map = setup();
        await map.open();
        await map.open({ activities: ['ski'], named: false });
        expect(asked).toHaveBeenCalledTimes(1);
        answer(answered());
        await vi.advanceTimersByTimeAsync(0);
        expect(map.ours()).toEqual(OURS);
    });

    it('are waited for only so long: a request that stalls does not stand in the way of the next', async () => {
        server = () => new Promise(() => {});
        const map = setup();
        await map.open();
        await vi.advanceTimersByTimeAsync(DEADLINE_MS - 1);
        map.layer.searched();
        expect(asked).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        server = async () => answered();
        map.layer.searched();
        await vi.advanceTimersByTimeAsync(0);
        expect([asked.mock.calls.length, map.ours()]).toEqual([2, OURS]);
    });

    it('are stopped on their way once the paths are taken off or the layer is gone', async () => {
        server = () => new Promise(() => {});
        for (const stop of [
            (map: ReturnType<typeof setup>) => map.layer.paths(null),
            (map: ReturnType<typeof setup>) => map.layer.dispose(),
        ]) {
            const map = setup();
            await map.open();
            const { signal } = asked.mock.calls.at(-1)![1]!;
            expect(signal!.aborted).toBe(false);
            stop(map);
            expect(signal!.aborted).toBe(true);
        }
        // Put on again at once, they are asked for at once.
        const map = setup();
        await map.open();
        map.layer.paths(null);
        server = async () => answered();
        await map.open();
        expect(map.ours()).toEqual(OURS);
    });

    it('are not asked for past the gate, when the paths are put on or the connection returns', async () => {
        gate.open = false;
        const map = setup();
        await map.open();
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(0);
        expect([asked.mock.calls.length, map.ours()]).toEqual([0, []]);
        gate.open = true;
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(0);
        expect([asked.mock.calls.length, map.ours()]).toEqual([1, OURS]);
        // Put on again with an address already: the gate is asked for that look too.
        map.layer.paths(null);
        vi.advanceTimersByTime(1000);
        gate.open = false;
        await map.open();
        expect(asked).toHaveBeenCalledTimes(1);
    });

    it('are not asked for by the minute after a 429 once the gate says no', async () => {
        server = async () => new Response('', { status: 429, headers: { 'Retry-After': '7' } });
        const map = setup();
        await map.open();
        gate.open = false;
        await vi.advanceTimersByTimeAsync(7000);
        expect(asked).toHaveBeenCalledTimes(1);
    });
});

describe('a tile that did not arrive', () => {
    const AT = { z: 10, x: 542, y: 297 };
    const OTHER = { z: 10, x: 543, y: 297 };
    /** As MapLibre reports it: with no `status` where nothing answered. */
    const fail = (map: ReturnType<typeof setup>, at: typeof AT, status?: number, sourceId = 'found-routes') =>
        map.fire('error', { sourceId, tile: { tileID: { canonical: { ...at, key: 'x' } } }, error: { status } });
    const back = () => window.dispatchEvent(new Event('online'));

    /** The tiles that were asked for by their address: the first of what is missing, to see whether it can be had. */
    const tried = () =>
        asked.mock.calls.flatMap(([url]) => (/\/\d+\/\d+\/\d+$/.exec(String(url)) ? [String(url)] : []));
    /** Time goes, and what was asked for in it is answered. */
    const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    it('is asked for once more when the connection is back', async () => {
        const map = setup();
        await map.open();
        fail(map, AT);
        fail(map, OTHER, 503);
        fail(map, { z: 10, x: 1, y: 1 }, undefined, 'basemap');
        back();
        await after(0);
        expect(map.refreshed).toEqual([['found-routes', [AT, OTHER]]]);
        // Nothing failed since: nothing more is asked for.
        back();
        await after(600_000);
        expect(map.refreshed).toHaveLength(1);
    });

    // A phone in the mountains often says all the time that it is connected.
    it('is asked for by itself until it can be had, and the lines that stand in for it stay until then', async () => {
        const map = setup();
        await map.open();
        server = async () => Promise.reject(new TypeError('offline'));
        fail(map, AT);
        fail(map, OTHER);
        await after(5_000 + 15_000 + 45_000);
        expect([tried().length, map.refreshed]).toEqual([3, []]);
        expect(tried()[0]).toBe(`${location.origin}${ABOUT.tiles.replace('{z}/{x}/{y}', '10/542/297')}`);
        expect(asked.mock.calls.at(-1)![1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
        server = async () => answered();
        await after(60_000);
        expect(map.refreshed).toEqual([['found-routes', expect.arrayContaining([AT, OTHER])]]);
    });

    it('waits five seconds again when the last one came, and longer each time where it does not', async () => {
        const map = setup();
        await map.open();
        fail(map, AT);
        await after(5_000);
        expect(map.refreshed).toHaveLength(1);
        // The map could not use what it got.
        fail(map, AT);
        await after(14_999);
        expect(map.refreshed).toHaveLength(1);
        await after(1);
        expect(map.refreshed).toHaveLength(2);
        map.fire('data', { sourceId: 'found-routes', tile: { tileID: { canonical: AT } } });
        fail(map, OTHER);
        await after(5_000);
        expect(map.refreshed).toHaveLength(3);
    });

    it('does not keep the others away when it cannot be had itself', async () => {
        const map = setup();
        await map.open();
        server = async (url) => (url.endsWith('/10/542/297') ? new Response('', { status: 500 }) : answered());
        fail(map, AT);
        fail(map, OTHER);
        await after(5_000);
        expect(map.refreshed).toEqual([]);
        await after(15_000);
        // The map says of each what became of it.
        expect(map.refreshed).toEqual([['found-routes', expect.arrayContaining([OTHER])]]);
    });

    it('is not asked for any more once it has left the view', async () => {
        const map = setup();
        await map.open();
        server = async () => Promise.reject(new TypeError('offline'));
        fail(map, AT);
        await after(5_000);
        expect(tried()).toHaveLength(1);
        map.fire('dataabort', { sourceId: 'found-routes', tile: { tileID: { canonical: AT } } });
        back();
        await after(600_000);
        expect(tried()).toHaveLength(1);
    });

    it('that the map cannot use is not asked for sooner because others come', async () => {
        const map = setup();
        await map.open();
        fail(map, AT);
        for (let second = 0; second < 600; second += 5) {
            await after(5_000);
            if (!map.refreshed.length) continue;
            map.fire('data', { sourceId: 'found-routes', tile: { tileID: { canonical: OTHER } } });
            fail(map, AT);
        }
        expect(tried().length).toBeGreaterThan(8);
        expect(tried().length).toBeLessThanOrEqual(12);
    });

    it('is asked for when a 429’s minute is over, and a minute later if there is another', async () => {
        const map = setup();
        await map.open();
        fail(map, AT, 429);
        // The connection has nothing to do with it.
        back();
        await after(59_999);
        expect(tried()).toEqual([]);
        server = async () => new Response('', { status: 429 });
        await after(1);
        expect(tried()).toHaveLength(1);
        server = async () => answered();
        await after(59_999);
        expect(map.refreshed).toEqual([]);
        await after(1);
        expect(map.refreshed).toEqual([['found-routes', [AT]]]);
    });

    it('is not asked for past the gate, as when a walk is recorded in another tab', async () => {
        const map = setup();
        await map.open();
        fail(map, AT);
        gate.open = false;
        await after(65_000);
        back();
        await after(0);
        expect([tried(), map.refreshed]).toEqual([[], []]);
        gate.open = true;
        await after(60_000);
        expect(map.refreshed).toEqual([['found-routes', [AT]]]);
    });

    it('is not asked for again after a 404', async () => {
        const map = setup();
        await map.open();
        fail(map, AT, 404);
        await after(600_000);
        expect(tried()).toEqual([]);
    });

    it('is left alone while there are no paths, as on a walk, and once the layer is gone', async () => {
        for (const stop of [
            (map: ReturnType<typeof setup>) => map.layer.paths(null),
            (map: ReturnType<typeof setup>) => map.layer.dispose(),
        ]) {
            const map = setup();
            await map.open();
            fail(map, AT, 429);
            fail(map, OTHER);
            stop(map);
            back();
            await after(600_000);
            expect(map.refreshed).toEqual([]);
            expect(asked).toHaveBeenCalledTimes(1);
            asked.mockClear();
        }
    });

    it('may be the address: it is asked for again when the connection is back', async () => {
        server = async () => Promise.reject(new TypeError('offline'));
        const map = setup();
        await map.open();
        expect(map.ours()).toEqual([]);
        server = async () => answered();
        back();
        await vi.advanceTimersByTimeAsync(0);
        expect([asked.mock.calls.length, map.ours()]).toEqual([2, OURS]);
    });

    it('may be the address under a limit: asked once more when the server said, and not while on a walk', async () => {
        const limit = async () => new Response('', { status: 429, headers: { 'Retry-After': '7' } });
        server = limit;
        let map = setup();
        await map.open();
        await vi.advanceTimersByTimeAsync(6_999);
        expect(asked).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(asked).toHaveBeenCalledTimes(2);
        // Limited again: it is not asked in a loop.
        await vi.advanceTimersByTimeAsync(600_000);
        expect(asked).toHaveBeenCalledTimes(2);

        map.layer.dispose();
        asked.mockClear();
        map = setup();
        await map.open();
        map.layer.paths(null);
        await vi.advanceTimersByTimeAsync(600_000);
        back();
        expect(asked).toHaveBeenCalledTimes(1);
    });
});

describe('approved walker paths', () => {
    const walk = (revision = '1', span = 200) =>
        spot('walk', 9.7, span, {
            kind: 'outing',
            walker: {
                revision,
                activity: 'foot',
                line: [
                    [9.7, 60],
                    [9.9, 60],
                ],
            },
        });

    it('uses valid map expressions for the overview, the lifted section and its press ring', async () => {
        const map = setup();
        document.body.append(map.container);
        made.push(() => map.container.remove());
        for (const token of ['--track', '--found-route', '--ring', '--waiting-route', '--waiting-ring'])
            map.container.style.setProperty(token, '#123456');
        await map.open();
        map.layer.walkers([walk()]);
        map.layer.paths({ ...VIEW, matches: ['a', 'walk'] });
        map.layer.card({ id: 'a', part: 1 }, [10, 60]);
        const layers = [...map.specs.entries()].flatMap(([id, spec]) => {
            if (!id.startsWith('found-') && !id.startsWith('route-contact')) return [];
            const layer = { ...spec };
            delete layer.laid;
            return [{ ...layer, paint: map.layers.get(id) }];
        });
        const points: SourceSpecification = { type: 'geojson', data: { type: 'FeatureCollection', features: [] } };
        expect(
            validateStyleMin({
                version: 8,
                sources: {
                    'found-routes': { type: 'vector', tiles: ['https://example.invalid/{z}/{x}/{y}'] },
                    'route-contact': points,
                    'found-walkers': points,
                },
                layers: layers as LayerSpecification[],
            }),
        ).toEqual([]);
    });

    it('uses deeper purple beneath the heat and restores the usual route colour and width when it goes', async () => {
        const map = setup();
        document.body.append(map.container);
        made.push(() => map.container.remove());
        map.container.style.setProperty('--found-route', '#8a2f6b');
        map.container.style.setProperty('--heat-route', '#552044');
        await map.open();
        map.layer.walkers([walk()]);
        const main = map.layers.get('found-routes')!;
        const width = main['line-width'];
        map.layer.paths({ ...VIEW, heat: true });
        expect(main['line-width']).not.toEqual(width);
        expect(main['line-opacity']).toEqual([
            'step',
            ['zoom'],
            ['case', expect.any(Array), 0.9, 0],
            10,
            ['case', expect.any(Array), 0.9, 0.78],
        ]);
        expect(main['line-color']).toBe('#552044');
        expect(map.layers.get('found-walkers')!['line-color']).toBe('#552044');
        expect(map.layers.get('found-walkers')!['line-opacity']).toBe(0.9);
        map.features.push(path('route'));
        map.fire('click', on());
        expect(map.pressed).toEqual([['route']]);
        map.layer.paths(VIEW);
        expect(main['line-width']).toEqual(width);
        expect(main['line-color']).toBe('#8a2f6b');
        expect(map.layers.get('found-walkers')!['line-color']).toBe('#8a2f6b');
    });

    it('forgets a withdrawn overview even when a previous search still lists it', async () => {
        const map = setup();
        await map.open({ ...VIEW, named: true });
        map.layer.spots([walk('1', 2)]);
        map.layer.walkers([walk('1', 2)]);
        expect(map.sources.has('found-walkers')).toBe(true);
        expect(map.dotted()).toEqual(['walk']);
        map.layer.walkers([]);
        expect(map.sources.has('found-walkers')).toBe(false);
        expect(map.dotted()).toEqual([]);
        map.layer.spots([walk()]);
        expect(map.sources.has('found-walkers')).toBe(false);
    });

    it('credits only the dots that include a catalogue entry', async () => {
        const map = setup();
        await map.open({ ...VIEW, named: true });
        map.gesture({ zoom: 7 });
        vi.advanceTimersByTime(1000);
        map.layer.spots([walk()]);
        expect(map.dotted()).toEqual(['walk']);
        expect(map.sources.get('found-dots')).not.toHaveProperty('attribution');
        map.layer.spots([walk(), spot('big', 9.8, 200)]);
        expect(map.sources.get('found-dots')).toHaveProperty('attribution');
        map.layer.spots([walk()]);
        expect(map.sources.get('found-dots')).not.toHaveProperty('attribution');
    });

    it('draws and highlights a result with no catalogue, and forgets each withdrawn preview', async () => {
        const map = setup();
        map.layer.paths({ ...VIEW, source: 'walkers' });
        map.layer.spots([walk()]);
        await vi.advanceTimersByTimeAsync(0);
        expect(asked).not.toHaveBeenCalled();
        expect(map.dotted()).toEqual([]);
        const source = map.sources.get('found-walkers')!;
        expect(source.data).toMatchObject({
            features: [{ properties: { route: 'walk' }, geometry: path('walk').geometry }],
        });
        const update = vi.spyOn(source, 'setData');
        map.layer.lift(['walk']);
        expect(map.states.get('found-walkers')?.get('walk')).toMatchObject({ front1: true });
        map.layer.lift([]);
        map.features.push(path('walk'));
        map.hover(on());
        expect(map.pointed.at(-1)).toEqual(['walk']);
        map.hover(NOWHERE);
        map.layer.spots([walk()]);
        expect(update).not.toHaveBeenCalled();
        map.layer.spots([walk('2')]);
        expect(update).toHaveBeenCalledOnce();
        map.layer.spots([]);
        expect(map.sources.has('found-walkers')).toBe(false);
    });

    it('keeps both overviews interactive while a walker route is open, then restores the list', async () => {
        const map = setup();
        await map.open();
        const selected = walk();
        map.layer.spots([selected, spot('other', 9.7), spot('tiny', 9.9, 2)]);
        const update = vi.spyOn(map.sources.get('found-walkers')!, 'setData');
        const overview = ['found-routes', 'found-walkers'];
        const visible = () => overview.map((id) => map.map.getLayoutProperty(id, 'visibility'));
        map.features.push(path('other'));
        map.hover(on());
        expect(map.label()).not.toBeNull();
        map.layer.choose(selected.id);
        const lines = [selected.walker!.line];
        map.layer.draw({ lines, bounds: selected.bounds!, community: true });
        expect(map.line()).toEqual(lines);
        expect(map.label()).toBeNull();
        expect(map.dotted()).toEqual([]);
        expect(overview.map(map.opacity)).toEqual([DIM, DIM]);

        // Faded paths remain interactive while the preview is open.
        const queries = map.tests.length;
        map.fire('click', on());
        vi.advanceTimersByTime(FADE_MS);
        expect(visible()).toEqual(['visible', 'visible']);
        map.hover(on());
        expect(map.tests.length).toBeGreaterThan(queries);
        expect(map.pressed).toEqual([['other']]);
        map.pressed.length = 0;
        map.hover(NOWHERE);
        vi.advanceTimersByTime(FADE_MS);

        map.layer.draw(null);
        map.layer.choose(null);
        map.fire('render');
        expect(visible()).toEqual(['visible', 'visible']);
        expect(overview.map(map.opacity)).toEqual([1, 1]);
        expect(map.dotted()).toEqual(['tiny']);
        expect(update).not.toHaveBeenCalled();
        map.fire('click', on());
        expect(map.pressed).toEqual([['other']]);
    });

    it('replaces or removes walker paths changed while the graphics context was away', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([walk()]);
        const update = vi.spyOn(map.sources.get('found-walkers')!, 'setData');
        map.state.lost = true;
        map.layer.spots([walk('2')]);
        expect(update).not.toHaveBeenCalled();
        restored(map);
        expect(update).toHaveBeenCalledOnce();
        map.state.lost = true;
        map.layer.spots([]);
        restored(map);
        expect(map.sources.has('found-walkers')).toBe(false);
        expect(map.sources.has('found-routes')).toBe(true);
    });

    it('drops catalogue tiles on a restored style after switching to walkers only', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([walk()]);
        map.state.lost = true;
        map.layer.paths({ ...VIEW, source: 'walkers' });
        restored(map);
        expect(map.sources.has('found-walkers')).toBe(true);
        expect(map.sources.has('found-routes')).toBe(false);
        expect(map.asks.transform).toBeNull();
    });

    it('uses the same strokes as catalogue paths and leaves a dot for a tiny path', async () => {
        const map = setup();
        await map.open();
        map.layer.spots([walk('1', 2)]);
        expect(map.dotted()).toEqual(['walk']);
        expect(map.layers.get('found-walkers')!['line-width']).toEqual(map.layers.get('found-routes')!['line-width']);
        map.layer.paths({ ...VIEW, source: 'catalogue' });
        expect(map.sources.has('found-walkers')).toBe(false);
        expect(map.sources.has('found-routes')).toBe(true);
        map.layer.paths({ ...VIEW, source: 'walkers' });
        expect(map.sources.has('found-routes')).toBe(false);
        expect(map.sources.has('found-walkers')).toBe(true);
        map.layer.paths(null);
        expect(map.sources.has('found-walkers')).toBe(false);
    });
});
