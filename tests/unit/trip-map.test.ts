// `mountTrip`, the wiring of a trip's map, driven by a fake viewer and a fake engine: what the page is
// told (no 3D, no WebGL, little detail outside Norway), when the style and the contours are added,
// what is hidden in 3D, and that taking the map away leaves nothing listening.
import type { RouteViewer, RouteViewerOptions } from 'kart3d/route';
import type { IControl } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vite-plus/test';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import { gestureWords, kartStrings } from '../../resources/js/map/strings';
import { PLACEHOLDER_LAYER, resolveStyle, type StyleJson } from '../../resources/js/map/style';
import {
    cooperateWithPage,
    DRAWING_START_VIEW,
    mountTrip,
    VIEWER_KEY,
    type GestureMap,
    type StyleMap,
    type TripMapEngine,
    type TripMapStatus,
} from '../../resources/js/map/trip-map';
import { readFileSync } from 'node:fs';
import { fixtureTrack, openDrawn, trackFromGpx } from './support';

/** The fixtures this file mounts, read once by the real core. */
const tracks = {
    'meridian-line': await fixtureTrack('meridian-line'),
    spain: await fixtureTrack('spain'),
    'two-segments': await fixtureTrack('two-segments'),
    waypoints: await fixtureTrack('waypoints'),
    'waypoints-only': await fixtureTrack('waypoints-only'),
    'route-only': await fixtureTrack('route-only'),
    // A route to draw, with no point yet.
    drawn: (await openDrawn()).track(),
    // Every segment a single point: kart3d has no line to draw.
    'single-points': await trackFromGpx(
        `<gpx version="1.1"><trk><trkseg><trkpt lat="61.50" lon="8.80"/></trkseg><trkseg><trkpt lat="61.52" lon="8.85"/></trkseg></trk></gpx>`,
    ),
};

const style = resolveStyle(
    JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as StyleJson,
    '/tiles',
    'https://t.example',
);

interface State {
    mode: '2d' | '3d';
    terrain: 'off' | 'loading' | 'ok' | 'unavailable';
    ready: boolean;
    error?: { code: string };
}

/** A viewer that holds a state the test sets, remembers its listeners and its map, and says what was done to it. */
function fakeViewer() {
    let state: State = { mode: '2d', terrain: 'off', ready: false };
    const listeners = new Map<string, Set<(payload: any) => void>>();
    const styleListeners = new Set<(event: { map: unknown }) => void>();
    const calls: string[] = [];
    const layers = new Set<string>();
    // A source keeps the data it was given, and takes new data as a GeoJSON source does.
    const sources = new Map<string, { data?: unknown; setData(data: unknown): void }>();
    const gestures = { enabled: 0 };
    const container = document.createElement('div');
    container.innerHTML =
        '<div class="maplibregl-desktop-message">Use Ctrl + scroll to zoom the map</div><div class="maplibregl-mobile-message">Use two fingers to move the map</div>';
    const map: StyleMap &
        GestureMap & {
            has(id: string): boolean;
            fitBounds(bounds: unknown): void;
            getZoom(): number;
            jumpTo(view: unknown): void;
            on(): void;
            off(): void;
            getCenter?: () => { lng: number; lat: number };
        } = {
        cooperativeGestures: { enable: () => void gestures.enabled++ },
        getContainer: () => container,
        setGlyphs: () => {},
        setSprite: () => {},
        getStyle: () => ({}),
        getSource: (id) => sources.get(id),
        addSource: (id, source) => {
            const made = {
                data: (source as { data?: unknown }).data,
                setData(data: unknown) {
                    made.data = data;
                },
            };
            sources.set(id, made);
            calls.push(`source ${id}`);
        },
        fitBounds: (bounds: unknown) => void calls.push(`fit ${JSON.stringify(bounds)}`),
        // The camera, as the visitor's position moves it (`map/here.ts`).
        getZoom: () => 4,
        jumpTo: (view: { center: number[]; zoom: number }) =>
            void calls.push(`jump ${view.center.join()} ${view.zoom}`),
        on: () => {},
        off: () => {},
        getLayer: (id) => (layers.has(id) || id === PLACEHOLDER_LAYER ? {} : undefined),
        addLayer: (layer) => void (layers.add(layer.id), calls.push(`layer ${layer.id}`)),
        setLayoutProperty: (id, _property, value) => void calls.push(`${id}=${String(value)}`),
        has: (id) => layers.has(id),
    };
    // The controls a trip map adds itself: each stands in the container as MapLibre makes a compact attribution, open.
    const controls: Array<{ control: unknown; position: string }> = [];
    Object.assign(map, {
        addControl: (control: unknown, position: string) => {
            controls.push({ control, position });
            container.insertAdjacentHTML(
                'beforeend',
                '<details class="maplibregl-ctrl-attrib" open><summary class="maplibregl-ctrl-attrib-button" title="Toggle attribution" aria-label="Toggle attribution"></summary></details>',
            );
        },
    });
    let hasMap = true;
    const viewer = {
        getState: () => state,
        getMap: () => (hasMap ? map : null),
        on: (event: string, listener: (payload: any) => void) => {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event)!.add(listener);
            return () => void listeners.get(event)!.delete(listener);
        },
        onStyleLoad: (listener: (event: { map: unknown }) => void) => {
            styleListeners.add(listener);
            return () => void styleListeners.delete(listener);
        },
        setCursor: vi.fn(),
        setRoute: vi.fn(),
        getFlyover: vi.fn((): { playing: boolean; position: [number, number] | null } | null => null),
        pause: vi.fn(),
        stop: vi.fn(),
        destroy: vi.fn(),
    };
    return {
        viewer: viewer as unknown as RouteViewer,
        raw: viewer,
        map,
        calls,
        controls,
        gestures,
        container,
        listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0) + styleListeners.size,
        setState(next: Partial<State>) {
            state = { ...state, ...next };
            listeners.get('state')?.forEach((listener) => listener(state));
        },
        loadStyle: () => styleListeners.forEach((listener) => listener({ map })),
        loseMap: () => void (hasMap = false),
        dropStyle: () => (sources.clear(), layers.clear()),
        /** The engine's word that parts of the map are missing, or are no more. */
        missing: (_now: boolean) => {},
    };
}

/** `width` is the map's own, in CSS pixels: a desktop's unless a test says otherwise. */
function mount(
    opts: {
        fixture?: keyof typeof tracks;
        contours?: TripMapEngine['contours'];
        width?: number;
        position?: TripMapEngine['position'];
    } = {},
) {
    const fake = fakeViewer();
    const created: RouteViewerOptions[] = [];
    const engine: TripMapEngine = {
        createViewer: (_host, options, onMissing) => (created.push(options), (fake.missing = onMissing!), fake.viewer),
        contours: opts.contours ?? ((add) => (add(), () => {})),
        heights: { heightAt: async () => null },
        attribution: (customAttribution) => ({ customAttribution }) as unknown as IControl,
        position: opts.position ?? (async () => null),
        marker: () => {
            const marker = {
                setLngLat: (place: [number, number]) => (fake.calls.push(`dot ${place.join()}`), marker),
                addTo: () => {},
                remove: () => void fake.calls.push('dot off'),
            };
            return marker;
        },
    };
    const statuses: TripMapStatus[] = [];
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { value: opts.width ?? 960 });
    const map = mountTrip(engine, {
        host,
        track: tracks[opts.fixture ?? 'meridian-line'],
        style,
        locale: 'nb',
        strings: kartStrings('nb'),
        gestureHints: gestureWords('nb'),
        cursor: createTripCursor(),
        onStatus: (status) => statuses.push(status),
    });
    return { fake, map, statuses, host, created };
}

describe('placing a point', () => {
    it('keeps the current view on entry and the panned view on exit when placing from the toolbar', () => {
        const { map, host, fake } = mount();
        const credits = document.createElement('div');
        credits.className = 'kart3d-credits';
        host.append(credits);
        const jumpTo = vi.fn();
        const setMode = vi.fn();
        Object.assign(fake.map, {
            getCenter: () => ({ lng: 8.4, lat: 61.6 }),
            getBearing: () => 11,
            getPitch: () => 32,
            jumpTo,
        });
        Object.assign(fake.raw, { setMode });
        fake.setState({ mode: '3d' });
        fake.raw.getFlyover.mockReturnValue({ playing: true, position: [8.4, 61.6] });
        expect(map.place({ lon: 8.8, lat: 61.5 }, undefined, vi.fn(), true)).toBe(true);
        expect(fake.raw.pause).toHaveBeenCalledOnce();
        expect(fake.raw.stop).not.toHaveBeenCalled();
        expect(host.hasAttribute('data-placing')).toBe(true);
        // The bar of the place can lie over the credits, and is the next stop after the map.
        expect(credits.inert).toBe(true);
        fake.map.getCenter = () => ({ lng: 8.6, lat: 61.7 });
        expect(map.centre()).toEqual({ lon: 8.6, lat: 61.7 });
        map.place(null);
        expect(host.hasAttribute('data-placing')).toBe(false);
        expect(credits.inert).toBe(false);
        expect(jumpTo).not.toHaveBeenCalled();
        expect(setMode).not.toHaveBeenCalled();
        map.destroy();
    });

    it('picks a map click or tap at its location, never a pan or a control, and releases each listener', () => {
        const { map, host, fake } = mount();
        const canvas = document.createElement('canvas');
        const listeners = new Map<string, Set<(event: unknown) => void>>();
        const fire = (type: string, event?: unknown) => listeners.get(type)?.forEach((fn) => fn(event));
        const click = (target: Element = canvas, detail = 1) =>
            fire('click', {
                originalEvent: { button: 0, detail, target },
                lngLat: { lat: 61.51, lng: 8.74 },
                preventDefault: vi.fn(),
            });
        Object.assign(fake.map, {
            getCenter: () => ({ lng: 8.4, lat: 61.6 }),
            getBearing: () => 0,
            getPitch: () => 0,
            getCanvas: () => canvas,
            jumpTo: vi.fn(),
            on: (type: string, fn: (event: unknown) => void) => {
                if (!listeners.has(type)) listeners.set(type, new Set());
                listeners.get(type)!.add(fn);
            },
            off: (type: string, fn: (event: unknown) => void) => listeners.get(type)?.delete(fn),
        });
        const moved = vi.fn();
        const picked = vi.fn();
        const at = { lon: 8.8, lat: 61.5 };
        map.place(at, moved, picked);
        fire('mousedown');
        fire('dragstart');
        fire('moveend');
        expect(moved).toHaveBeenCalledOnce();
        click();
        fire('mousedown');
        click(document.createElement('button'));
        expect(picked).not.toHaveBeenCalled();
        click();
        click(canvas, 2);
        expect(picked).toHaveBeenCalledExactlyOnceWith({ lon: 8.74, lat: 61.51 });

        const next = vi.fn();
        map.place(at, undefined, next);
        fire('moveend');
        fire('touchstart');
        click();
        expect(next).toHaveBeenCalledExactlyOnceWith({ lon: 8.74, lat: 61.51 });
        expect(moved).toHaveBeenCalledOnce();
        expect(picked).toHaveBeenCalledOnce();
        map.place(null);
        click();
        expect(next).toHaveBeenCalledOnce();
        expect([...listeners.values()].every((set) => !set.size)).toBe(true);
        map.place(at, moved, next);
        map.destroy();
        expect(host.hasAttribute('data-placing')).toBe(false);
        expect([...listeners.values()].every((set) => !set.size)).toBe(true);
    });

    it('faces north and restores the exact 3D camera even when the target changes', () => {
        const { map, host, fake } = mount();
        const center = { lng: 8.4, lat: 61.6 };
        const jumpTo = vi.fn();
        Object.assign(fake.map, {
            getCenter: () => center,
            getZoom: () => 12.25,
            getBearing: () => 123,
            getPitch: () => 41,
            jumpTo,
        });
        fake.setState({ mode: '3d' });
        const setMode = vi.fn((mode: '2d' | '3d') => fake.setState({ mode }));
        Object.assign(fake.raw, { setMode });
        expect(map.place({ lon: 8.8, lat: 61.5 })).toBe(true);
        expect(host.hasAttribute('data-placing')).toBe(true);
        expect(jumpTo).toHaveBeenCalledWith({ center: [8.8, 61.5], zoom: 16, pitch: 0, bearing: 0 });
        map.place({ lon: 8.9, lat: 61.7 });
        map.place(null);
        map.place(null);
        expect(setMode.mock.calls).toEqual([['2d'], ['3d']]);
        expect(jumpTo).toHaveBeenCalledTimes(3);
        expect(jumpTo).toHaveBeenLastCalledWith({ center, zoom: 12.25, pitch: 41, bearing: 123 });
        expect(host.hasAttribute('data-placing')).toBe(false);
        fake.loseMap();
        expect(map.place({ lon: 8, lat: 61 })).toBe(false);
        map.destroy();
    });
});

// WCAG 2.5.1 and 2.5.7: what a drag and two fingers do is done by single presses too (`TripPad.vue`).
describe('the buttons that move the map', () => {
    function ready() {
        const mounted = mount();
        const moves: unknown[][] = [];
        const listeners: Array<() => void> = [];
        /** What listens for the end of a movement. */
        const ends: Array<() => void> = [];
        const camera = { zoom: 4, bearing: 10, pitch: 0 };
        Object.assign(mounted.fake.map, {
            getZoom: () => camera.zoom,
            getMinZoom: () => 4,
            getMaxZoom: () => 18,
            getBearing: () => camera.bearing,
            getPitch: () => camera.pitch,
            panBy: (...given: unknown[]) => moves.push(['pan', ...given]),
            easeTo: (...given: unknown[]) => moves.push(['ease', ...given]),
            on: (event: string, listener: () => void) => (event === 'moveend' ? ends : listeners).push(listener),
            off: (event: string, listener: () => void) => {
                const all = event === 'moveend' ? ends : listeners;
                all.splice(all.indexOf(listener), 1);
            },
        });
        Object.defineProperties(mounted.fake.container, { clientWidth: { value: 600 }, clientHeight: { value: 300 } });
        return { ...mounted, moves, listeners, ends, camera };
    }

    it('look a third of the map further and turn it an eighth, as the visitor’s own moves', () => {
        const { map, moves } = ready();
        map.pan(1, 0);
        map.pan(0, -1);
        map.turn(1);
        map.turn(0);
        // With an event of the visitor's a flyover lets go of the camera.
        const own = { originalEvent: expect.any(Event) };
        expect(moves).toEqual([
            ['pan', [100, 0], expect.anything(), own],
            ['pan', [0, -100], expect.anything(), own],
            ['ease', expect.objectContaining({ bearing: 45 }), own],
            ['ease', expect.objectContaining({ bearing: 0 }), own],
        ]);
    });

    it('zoom with kart3d’s own buttons, and do nothing while there is no map', () => {
        const { map, host, fake, moves } = ready();
        const pressed: string[] = [];
        for (const name of ['kart3d-zoom-in', 'kart3d-zoom-out']) {
            const button = document.createElement('button');
            button.className = name;
            button.addEventListener('click', () => pressed.push(name));
            host.append(button);
        }
        map.zoomBy(1);
        map.zoomBy(-1);
        expect(pressed).toEqual(['kart3d-zoom-in', 'kart3d-zoom-out']);
        fake.loseMap();
        map.pan(1, 0);
        map.turn(1);
        expect(moves).toEqual([]);
    });

    it('are told how the map stands, from when it has a style until they go', () => {
        const { map, fake, listeners, camera } = ready();
        const views: unknown[] = [];
        const before = fake.listenerCount();
        const stop = map.watchView((view) => views.push(view));
        expect(views).toEqual([]);
        fake.loadStyle();
        Object.assign(camera, { zoom: 18, bearing: 90 });
        listeners.forEach((listener) => listener());
        expect(views).toEqual([
            { bearing: 10, atMinZoom: true, atMaxZoom: false },
            { bearing: 90, atMinZoom: false, atMaxZoom: true },
        ]);
        stop();
        expect(fake.listenerCount()).toBe(before);
        expect(listeners).toEqual([]);
    });

    it('are told the tilt in 3D when a movement ends, and that of a flyover when it stops', () => {
        const { map, fake, listeners, ends, camera } = ready();
        const tilts: Array<number | undefined> = [];
        const tell = (all: Array<() => void>, pitch: number) => {
            Object.assign(camera, { pitch });
            all.forEach((listener) => listener());
        };
        fake.setState({ mode: '3d' });
        Object.assign(camera, { pitch: 45 });
        const stop = map.watchView(({ pitch }) => tilts.push(pitch));
        fake.loadStyle();
        tell(listeners, 50);
        expect(tilts.splice(0)).toEqual([45, 45]);
        tell(ends, 55);
        expect(tilts.splice(0)).toEqual([55]);

        const fly = (playing: boolean) => {
            fake.raw.getFlyover.mockReturnValue({ playing, position: null });
            fake.setState({});
        };
        fly(true);
        for (const pitch of [56, 57, 58]) tell(ends, pitch);
        expect(new Set(tilts.splice(0))).toEqual(new Set([55]));
        fly(false);
        expect(tilts.splice(0)).toEqual([58]);

        stop();
        expect(ends).toEqual([]);
    });
});

describe('the play button', () => {
    // WCAG 4.1.2: its name already says what a press does now, "Pause" while it plays.
    it('has no pressed state beside a name that changes', () => {
        const { host, fake } = mount();
        host.innerHTML = '<button class="kart3d-play" aria-pressed="true" aria-label="Pause"></button>';
        fake.setState({ ready: true });
        expect(host.querySelector('.kart3d-play')!.hasAttribute('aria-pressed')).toBe(false);
    });
});

describe('stopping the playback', () => {
    it('focuses an off-route marker as a visitor move, pausing playback and retaining any closer zoom', () => {
        const { map, fake, host } = mount();
        const jumpTo = vi.fn();
        const event = new MouseEvent('click');
        const marker = { lon: 8.86, lat: 61.54 };
        Object.assign(fake.map, { jumpTo });
        fake.raw.getFlyover.mockReturnValue({ playing: true, position: null });
        expect(map.focusPlace(marker, event)).toBe(true);
        expect(fake.raw.pause).toHaveBeenCalledOnce();
        expect(fake.raw.stop).not.toHaveBeenCalled();
        expect(jumpTo).toHaveBeenCalledExactlyOnceWith(
            { center: [marker.lon, marker.lat], zoom: 16 },
            { originalEvent: event },
        );
        expect(host.hasAttribute('data-placing')).toBe(false);
        Object.assign(fake.map, { getZoom: () => 18.25 });
        fake.raw.getFlyover.mockReturnValue(null);
        map.focusPlace(marker, event);
        expect(jumpTo).toHaveBeenLastCalledWith(
            { center: [marker.lon, marker.lat], zoom: 18.25 },
            { originalEvent: event },
        );
        expect(fake.raw.pause).toHaveBeenCalledOnce();
        fake.loseMap();
        expect(map.focusPlace(marker, event)).toBe(false);
        expect(jumpTo).toHaveBeenCalledTimes(2);
        map.destroy();
    });

    it('shows the whole route with the playback paused, and with the places as they are now', () => {
        const { map, fake } = mount();
        const fitBounds = vi.fn();
        Object.assign(fake.map, { fitBounds, getPitch: () => 0, getBearing: () => 0 });
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        fake.raw.getFlyover.mockReturnValue({ playing: true, position: null });
        const far = { lon: 9.9, lat: 62.5, name: 'Bench', sym: 'bench', desc: null, ele: null };
        map.setPlaces([far]);
        map.showWhole();
        expect(fake.raw.pause).toHaveBeenCalledOnce();
        expect(fake.raw.stop).not.toHaveBeenCalled();
        const [west, south, east, north] = fitBounds.mock.calls[0]![0];
        expect([east, north]).toEqual([far.lon, far.lat]);
        expect(west).toBeLessThan(east);
        expect(south).toBeLessThan(north);
        vi.unstubAllGlobals();
        map.destroy();
    });

    // The viewer's own stop fits the whole route again, so a trip with no playhead is left as it is.
    it('stops a trip that is playing, and leaves one that was never played where it is', () => {
        const { fake, map } = mount();

        map.stop();
        fake.raw.getFlyover.mockReturnValue({ playing: false, position: null });
        map.stop();
        expect(fake.raw.stop).not.toHaveBeenCalled();

        fake.raw.getFlyover.mockReturnValue({ playing: true, position: null });
        map.stop();
        expect(fake.raw.stop).toHaveBeenCalledTimes(1);
    });

    // A phone that is editing has no control for it, so the marker of a paused trip would stay for good.
    it('stops a paused trip, which still has its playhead on the map', () => {
        const { fake, map } = mount();

        fake.raw.getFlyover.mockReturnValue({ playing: false, position: [10, 60] });
        map.stop();

        expect(fake.raw.stop).toHaveBeenCalledTimes(1);
    });
});

describe('the status the page is told', () => {
    it('is told at once, flat and quiet', () => {
        const { statuses } = mount();

        expect(statuses).toEqual([
            {
                mode: '2d',
                terrain: 'off',
                noWebgl: false,
                outsideNorway: false,
                noPosition: false,
                tilesLost: false,
            },
        ]);
    });

    it('says while parts of the map are missing', () => {
        const { fake, statuses } = mount();
        fake.missing(true);
        expect(statuses.at(-1)).toMatchObject({ tilesLost: true });
        fake.missing(false);
        expect(statuses.at(-1)).toMatchObject({ tilesLost: false });
        expect(statuses).toHaveLength(3);
    });

    it('follows the viewer into 3D and says when the terrain cannot be had', () => {
        const { fake, statuses } = mount();

        fake.setState({ mode: '3d', terrain: 'loading' });
        fake.setState({ mode: '3d', terrain: 'ok' });
        fake.setState({ mode: '2d', terrain: 'unavailable' });

        expect(statuses.map((s) => `${s.mode} ${s.terrain}`)).toEqual([
            '2d off',
            '3d loading',
            '3d ok',
            '2d unavailable',
        ]);
    });

    it('does not repeat itself: a state that changes nothing the page shows says nothing', () => {
        const { fake, statuses } = mount();

        fake.setState({ ready: true });
        fake.setState({ ready: true });

        expect(statuses).toHaveLength(1);
    });

    it('says there is no WebGL when the viewer says so', () => {
        const { fake, statuses } = mount();

        fake.setState({ terrain: 'unavailable', error: { code: 'webgl_missing' } });

        expect(statuses.at(-1)).toMatchObject({ noWebgl: true });
        fake.setState({ error: { code: 'something_else' } });
        expect(statuses.at(-1)).toMatchObject({ noWebgl: false });
    });

    it('says a trip outside Norway has little detail, a trip in Norway not', () => {
        expect(mount({ fixture: 'spain' }).statuses[0]).toMatchObject({ outsideNorway: true });
        expect(mount({ fixture: 'meridian-line' }).statuses[0]).toMatchObject({ outsideNorway: false });
    });
});

describe('a route drawn on the map', () => {
    it('gets the note about Norway when it is drawn out of it, and loses it when that is taken back', async () => {
        const { map, statuses } = mount({ fixture: 'drawn' });
        const { editing, track } = await openDrawn();
        // Two points in Spain, then more in Norway than in Spain.
        const draw = async (places: Array<[number, number]>) => {
            for (const [lon, lat] of places) await editing.drawAt(lon, lat);
            map.setTrack(track());
        };

        await draw([
            [-3.7, 40.4],
            [-3.71, 40.41],
        ]);
        expect(statuses.at(-1)).toMatchObject({ outsideNorway: true });

        await draw([
            [8.8, 61.5],
            [8.81, 61.5],
            [8.82, 61.5],
        ]);
        expect(statuses.at(-1)).toMatchObject({ outsideNorway: false });
        expect(statuses.map((status) => status.outsideNorway)).toEqual([false, true, false]);
    });
});

describe('the credits', () => {
    it('are kart3d’s own line on a wide map, and no control is added', () => {
        const { fake, created } = mount({ width: 960 });

        fake.loadStyle();

        expect(created[0]!.credits).toBe(true);
        expect(fake.controls).toEqual([]);
    });

    it('are a shut button in the corner of a phone’s map, named in the page’s language, added once', () => {
        const { fake, created } = mount({ width: 360 });

        fake.loadStyle();
        // A style loaded again (a lost context) keeps the controls the map has.
        fake.loadStyle();

        expect(created[0]!.credits).toBe(false);
        expect(fake.controls).toHaveLength(1);
        expect(fake.controls[0]!.position).toBe('top-left');
        const credits = fake.container.querySelector('.maplibregl-ctrl-attrib')!;
        // A press shut what was added open.
        expect(credits.hasAttribute('open')).toBe(false);
        const button = credits.querySelector('summary')!;
        expect([button.title, button.getAttribute('aria-label')]).toEqual(['Kartdata', 'Kartdata']);
        // The terrain's credit is the control's own too, so that 3D, where the style's hillshade is hidden, keeps it.
        expect(fake.controls[0]!.control).toEqual({ customAttribution: style.terrainCredit });
        // The terrain source carries the same text, so that the control writes it once.
        expect(style.sources.terrain).toMatchObject({ attribution: style.terrainCredit });
    });
});

describe('what is put on the map', () => {
    it('hands kart3d the route, the options and its strings', () => {
        const { created } = mount({ fixture: 'two-segments' });

        expect(created).toHaveLength(1);
        expect(created[0]!.route!.segments).toHaveLength(2);
        expect(created[0]).toMatchObject({ mode: '2d', theme: 'light', strings: { play: 'Spill av' } });
    });

    it('adds the style when the map’s style has loaded, and the contours after it', () => {
        const { fake } = mount();

        fake.loadStyle();

        const sources = fake.calls.filter((call) => call.startsWith('source '));
        expect(sources).toEqual(['source basemap', 'source terrain', 'source turlink-contours']);
        expect(fake.map.has('hillshade')).toBe(true);
        expect(fake.map.has('contour-minor')).toBe(true);
        // The style first, then the contour layers (which go under the roads, so the roads must exist).
        expect(fake.calls.indexOf('layer road-service-casing')).toBeLessThan(fake.calls.indexOf('layer contour-minor'));
    });

    it('is there without the contours while their worker is not, and gets them when it comes', () => {
        let ready!: () => void;
        const { fake } = mount({ contours: (add) => ((ready = add), () => {}) });
        fake.loadStyle();
        expect(fake.calls).toContain('source basemap');
        expect(fake.calls).not.toContain('source turlink-contours');

        ready();
        expect(fake.calls).toContain('source turlink-contours');
    });

    it('waits for no contours once the map is taken away, and once for a style made again', () => {
        const stops: Array<ReturnType<typeof vi.fn<() => void>>> = [];
        const { fake, map } = mount({
            contours: () => {
                stops.push(vi.fn());
                return stops.at(-1)!;
            },
        });
        fake.loadStyle();
        fake.loadStyle();
        expect(stops.map((stop) => stop.mock.calls.length)).toEqual([1, 0]);

        map.destroy();
        expect(stops.at(-1)).toHaveBeenCalledTimes(1);
        expect(fake.calls).not.toContain('source turlink-contours');
    });

    it('marks the waypoints of a trip with their names, once, and brings no camera move for a trip with a line', () => {
        const { fake } = mount({ fixture: 'waypoints' });

        fake.loadStyle();
        fake.loadStyle();

        expect(fake.calls.filter((call) => call === 'source trip-waypoints')).toHaveLength(1);
        expect(fake.map.has('trip-waypoints-circle') && fake.map.has('trip-waypoints-label')).toBe(true);
        expect(fake.calls.some((call) => call.startsWith('fit '))).toBe(false);
        expect(fake.calls).not.toContain('source trip-routes');
    });

    it('adds, moves, relabels and clears waypoints on an unchanged walk, including after a style reload', () => {
        const { fake, map } = mount({ fixture: 'meridian-line' });
        const track = tracks['meridian-line'];
        const point = { ...tracks.waypoints.waypoints[0]!, name: 'Spring' };
        const source = () => fake.map.getSource('trip-waypoints');
        fake.loadStyle();
        map.setTrack({ ...track, waypoints: [point] });
        expect(source()).toMatchObject({ data: { features: [{ properties: { name: 'Spring' } }] } });

        const moved = { ...point, name: 'Well', lon: 9, lat: 61 };
        map.setTrack({ ...track, waypoints: [moved] });
        const expected = { data: { features: [{ properties: { name: 'Well' }, geometry: { coordinates: [9, 61] } }] } };
        expect(source()).toMatchObject(expected);
        fake.dropStyle();
        fake.loadStyle();
        expect(source()).toMatchObject(expected);
        map.setTrack(track);
        expect(source()).toMatchObject({ data: { features: [] } });
        expect(fake.calls.some((call) => /^(?:fit|jump)/.test(call))).toBe(false);
        map.destroy();
    });

    it('draws nothing of the kind for a trip that has no waypoint and no planned route beside it', () => {
        const { fake } = mount({ fixture: 'meridian-line' });

        fake.loadStyle();

        expect(fake.calls.some((call) => call.includes('trip-waypoints') || call.includes('trip-routes'))).toBe(false);
    });

    it('shows a file of waypoints only: no route for kart3d, the places marked, the camera on them, no cursor link', () => {
        const { fake, created } = mount({ fixture: 'waypoints-only' });

        // kart3d is given no route (it refuses an empty one) and the cursor is not linked to a distance.
        expect(created[0]!.route).toBeNull();
        expect(fake.raw.setCursor).not.toHaveBeenCalled();
        fake.loadStyle();

        expect(fake.map.has('trip-waypoints-circle')).toBe(true);
        const fit = fake.calls.find((call) => call.startsWith('fit '));
        expect(fit).toBeDefined();
        const [[west, south], [east, north]] = JSON.parse(fit!.slice(4));
        const places = tracks['waypoints-only'].waypoints;
        expect([west, east]).toEqual([Math.min(...places.map((p) => p.lon)), Math.max(...places.map((p) => p.lon))]);
        expect([south, north]).toEqual([Math.min(...places.map((p) => p.lat)), Math.max(...places.map((p) => p.lat))]);
    });

    it('starts a route to draw over Norway: kart3d gets no route, there are no dots, and the cursor is tied for when there is a line', () => {
        const { fake, created, map } = mount({ fixture: 'drawn' });

        expect(created[0]!.route).toBeNull();
        fake.loadStyle();

        expect(fake.calls.find((call) => call.startsWith('fit '))).toBe(`fit ${JSON.stringify(DRAWING_START_VIEW)}`);
        expect(fake.map.has('trip-points-circle')).toBe(false);
        // The graph's cursor reaches the map's, as for a trip with a line: this one will have a line with its second point.
        const withLine = mount({ fixture: 'meridian-line' });
        withLine.fake.loadStyle();
        expect(fake.listenerCount()).toBe(withLine.fake.listenerCount());
        map.destroy();
    });

    it('goes from Norway to where the visitor is when a new route is started, and asks for no other trip', async () => {
        const position = vi.fn(async () => ({ lon: 10.4, lat: 63.4 }));
        const opened = mount({ fixture: 'meridian-line', position });
        opened.fake.loadStyle();
        expect(position).not.toHaveBeenCalled();

        const { fake, map } = mount({ fixture: 'drawn', position });
        fake.loadStyle();
        await vi.waitFor(() => expect(fake.calls).toContain('jump 10.4,63.4 14'));
        expect(fake.calls).toContain('dot 10.4,63.4');

        // The style made again (a lost graphics context) leaves the camera where it is, and asks nothing more.
        fake.calls.length = 0;
        fake.loadStyle();
        expect(position).toHaveBeenCalledTimes(1);
        expect(fake.calls.filter((call) => /^(?:fit|jump)/.test(call))).toEqual([]);
        map.destroy();
        expect(fake.calls).toContain('dot off');
    });

    it('stays over Norway when a point was drawn before the position came', async () => {
        let answer!: (place: { lon: number; lat: number }) => void;
        const { fake, map } = mount({ fixture: 'drawn', position: () => new Promise((done) => (answer = done)) });
        fake.loadStyle();
        const { editing, track } = await openDrawn();
        await editing.drawAt(8.8, 61.5);
        map.setTrack(track());

        answer({ lon: 10.4, lat: 63.4 });

        await vi.waitFor(() => expect(fake.calls).toContain('dot 10.4,63.4'));
        expect(fake.calls.filter((call) => call.startsWith('jump'))).toEqual([]);
        map.destroy();
    });

    it('tells the map the dots of a drawn route as it is edited: a dot for its first point, none for a line', async () => {
        const { fake, map } = mount({ fixture: 'drawn' });
        fake.loadStyle();
        const { editing, track } = await openDrawn();

        await editing.drawAt(8.8, 61.5);
        map.setTrack(track());
        expect(fake.map.has('trip-points-circle')).toBe(true);
        const source = fake.map.getSource('trip-points') as { data: { geometry: { coordinates: unknown[] } } };
        expect(source.data.geometry.coordinates).toEqual([[8.8, 61.5]]);

        await editing.drawAt(8.81, 61.5);
        map.setTrack(track());
        expect((fake.map.getSource('trip-points') as typeof source).data.geometry.coordinates).toEqual([]);
        map.destroy();
    });

    it('puts the dots of the trip as it is now back on a style that is loaded again, not those it opened with', async () => {
        const { fake, map } = mount({ fixture: 'drawn' });
        fake.loadStyle();
        const { editing, track } = await openDrawn();
        await editing.drawAt(8.8, 61.5);
        map.setTrack(track());

        // A lost context: the style comes again without anything that was added to it.
        fake.dropStyle();
        fake.loadStyle();

        const source = fake.map.getSource('trip-points') as { data: { geometry: { coordinates: unknown[] } } };
        expect(source?.data.geometry.coordinates).toEqual([[8.8, 61.5]]);
        map.destroy();
    });

    it("answers for the editor: the height at a place is the engine's, and the middle of the map is the viewer's", async () => {
        const { map, fake } = mount({ fixture: 'drawn' });
        fake.map.getCenter = () => ({ lng: 8.9, lat: 61.6 });

        expect(await map.heightAt(8.8, 61.5)).toBeNull();
        expect(map.centre()).toEqual({ lon: 8.9, lat: 61.6 });
        fake.loseMap();
        expect(map.centre()).toBeNull();
        map.destroy();
    });

    it('does not leave the map empty for a track of single points: kart3d gets no route, the points are dots and the camera is on them', () => {
        const { fake, created } = mount({ fixture: 'single-points' });

        expect(created[0]!.route).toBeNull();
        fake.loadStyle();

        expect(fake.map.has('trip-points-circle')).toBe(true);
        const fit = fake.calls.find((call) => call.startsWith('fit '));
        expect(JSON.parse(fit!.slice(4))).toEqual([
            [8.8, 61.5],
            [8.85, 61.52],
        ]);
    });

    it('gives kart3d a planned route as the route when that is all the file has', () => {
        const { created } = mount({ fixture: 'route-only' });

        expect(created[0]!.route!.segments).toHaveLength(1);
    });

    it('shows the style’s hillshade in 2D and hides it in 3D, where kart3d draws its own', () => {
        const { fake } = mount();
        fake.loadStyle();
        fake.calls.length = 0;

        fake.setState({ mode: '3d', terrain: 'ok' });
        fake.setState({ mode: '2d', terrain: 'ok' });

        expect(fake.calls).toEqual(['hillshade=none', 'hillshade=visible']);
    });
});

describe('leaving the page its scrolling', () => {
    it('turns on cooperative gestures once the map exists, and says the hints in the page’s language', () => {
        const { fake } = mount();
        expect(fake.gestures.enabled).toBe(0);

        fake.loadStyle();

        expect(fake.gestures.enabled).toBe(1);
        const said = (selector: string) => fake.container.querySelector(selector)!.textContent;
        expect(said('.maplibregl-mobile-message')).toBe('Bruk to fingre for å flytte kartet');
        expect(said('.maplibregl-desktop-message')).toMatch(/^Bruk (Ctrl|⌘) \+ rull/);
    });

    it('names the key a Mac has and the key the rest have', () => {
        const map = (container: HTMLElement): GestureMap => ({
            cooperativeGestures: { enable: () => {} },
            getContainer: () => container,
        });
        const page = () => {
            const container = document.createElement('div');
            container.innerHTML = '<p class="maplibregl-desktop-message"></p><p class="maplibregl-mobile-message"></p>';
            return container;
        };
        const [mac, other] = [page(), page()];

        cooperateWithPage(map(mac), gestureWords('es'), true);
        cooperateWithPage(map(other), gestureWords('en'), false);

        expect(mac.querySelector('.maplibregl-desktop-message')!.textContent).toBe(
            'Usa ⌘ + rueda para hacer zoom en el mapa',
        );
        expect(other.querySelector('.maplibregl-desktop-message')!.textContent).toBe(
            'Use Ctrl + scroll to zoom the map',
        );
        expect(other.querySelector('.maplibregl-mobile-message')!.textContent).toBe('Use two fingers to move the map');
    });

    it('has the hint in all four languages, none of them empty, and Bokmål for any other', () => {
        for (const locale of ['nb', 'nn', 'en', 'es']) {
            for (const [key, text] of Object.entries(gestureWords(locale)))
                expect(text, `${locale}.${key}`).not.toBe('');
        }
        expect(gestureWords('de')).toEqual(gestureWords('nb'));
        expect(gestureWords('nn').twoFingers).toBe('Bruk to fingrar for å flytte kartet');
    });

    it('does not fail when MapLibre has no element for a hint', () => {
        const container = document.createElement('div');

        expect(() =>
            cooperateWithPage(
                { cooperativeGestures: { enable: () => {} }, getContainer: () => container },
                gestureWords('nb'),
                false,
            ),
        ).not.toThrow();
    });
});

describe('taking it away', () => {
    it('destroys the viewer and leaves no listener behind, and the host no handle', () => {
        const { fake, map, host } = mount();
        expect(fake.listenerCount()).toBeGreaterThan(0);
        expect((host as unknown as Record<symbol, unknown>)[VIEWER_KEY]).toBe(fake.viewer);

        map.destroy();

        expect(fake.raw.destroy).toHaveBeenCalledOnce();
        expect(fake.listenerCount()).toBe(0);
        expect((host as unknown as Record<symbol, unknown>)[VIEWER_KEY]).toBeUndefined();
    });

    it('tells the page nothing more after it is gone', () => {
        const { fake, map, statuses } = mount();
        map.destroy();
        const before = statuses.length;

        fake.setState({ mode: '3d' });

        expect(statuses).toHaveLength(before);
    });
});
