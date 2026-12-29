// What `mountTrip` does when the trip is edited: the new line goes to kart3d without moving the camera, at most
// once a frame, the cursor is put back where kart3d cleared it, the playback's length follows the trip, and the
// editing handles are installed once and told about each change. Driven by a fake viewer and a stand-in for the
// handles (`edit-layer.test.ts` runs the real ones).
import type { RouteViewer, RouteViewerOptions } from 'kart3d/route';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import { gestureWords, kartStrings } from '../../resources/js/map/strings';
import { resolveStyle, type StyleJson } from '../../resources/js/map/style';
import { mountTrip, routeOf, type TripMapEngine } from '../../resources/js/map/trip-map';
import type { FrameClock } from '../../resources/js/map/link';
import type { Track } from '../../resources/js/gpx/track';
import { builtTrack, fixtureTrack, idleEditing, openForEditing, fixtureText } from './support';
import { readFileSync } from 'node:fs';

const handles = vi.hoisted(() => ({
    installed: [] as unknown[],
    layer: { setTrack: vi.fn(), setMode: vi.fn(), raiseHandles: vi.fn(), destroy: vi.fn() },
}));
vi.mock('../../resources/js/map/edit-layer', () => ({
    installEditLayer: (...args: unknown[]) => {
        handles.installed.push(args);
        return handles.layer;
    },
}));

const style = resolveStyle(
    JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as StyleJson,
    'https://tiles.test',
    'https://turlink.test',
);

/** Animation frames the test fires by hand. */
function frames() {
    const waiting = new Map<number, () => void>();
    let next = 1;
    const clock: FrameClock = {
        request: (callback) => (waiting.set(next, callback), next++),
        cancel: (handle) => void waiting.delete(handle),
    };
    return {
        clock,
        get pending() {
            return waiting.size;
        },
        tick() {
            const callbacks = [...waiting.values()];
            waiting.clear();
            callbacks.forEach((callback) => callback());
        },
    };
}

/** A viewer that records the routes and cursors it is given. */
function fakeViewer() {
    const frameListeners = new Set<(frame: unknown) => void>();
    const styleListeners = new Set<(event: { map: unknown }) => void>();
    const stateListeners = new Set<(state: unknown) => void>();
    let state = { mode: '2d', terrain: 'off', ready: true };
    const map = {
        cooperativeGestures: { enable() {} },
        getContainer: () => document.createElement('div'),
        getStyle: vi.fn(() => ({})),
        setGlyphs() {},
        setSprite() {},
        getSource: () => undefined,
        addSource() {},
        getLayer: () => ({}),
        addLayer() {},
        removeLayer() {},
        removeSource() {},
        setLayoutProperty() {},
    };
    const viewer = {
        getState: () => state,
        getMap: () => map,
        on: (event: string, listener: (payload: any) => void) => {
            const set = event === 'frame' ? frameListeners : stateListeners;
            set.add(listener);
            return () => void set.delete(listener);
        },
        onStyleLoad: (listener: (event: { map: unknown }) => void) => {
            styleListeners.add(listener);
            return () => void styleListeners.delete(listener);
        },
        setRoute: vi.fn(),
        setCursor: vi.fn(),
        destroy: vi.fn(),
    };
    return {
        viewer,
        loadStyle: () => styleListeners.forEach((listener) => listener({ map })),
        setMode(mode: '2d' | '3d') {
            state = { ...state, mode };
            stateListeners.forEach((listener) => listener(state));
        },
        emitFrame: (frame: unknown) => frameListeners.forEach((listener) => listener(frame)),
    };
}

async function mount(options: { editing?: boolean; track?: string; trackOf?: Track } = {}) {
    const fake = fakeViewer();
    const time = frames();
    const created: RouteViewerOptions[] = [];
    const engine: TripMapEngine = {
        createViewer: (_host, viewerOptions) => (created.push(viewerOptions), fake.viewer as unknown as RouteViewer),
        contours: Promise.resolve(false),
        heights: { heightAt: async () => null },
        attribution: () => ({}) as ReturnType<TripMapEngine['attribution']>,
        position: async () => null,
        marker: () => ({}) as ReturnType<TripMapEngine['marker']>,
    };
    const track = options.trackOf ?? (await fixtureTrack(options.track ?? 'loop'));
    const cursor = createTripCursor();
    const editing = options.editing ? idleEditing() : undefined;
    // A desktop's map, which keeps kart3d's own credits (`trip-map.test.ts` pins the phone's).
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { value: 960 });
    const map = mountTrip(engine, {
        host,
        track,
        style,
        locale: 'nb',
        strings: kartStrings('nb'),
        gestureHints: gestureWords('nb'),
        cursor,
        editing,
        tools: editing ? await import('../../resources/js/map/edit-tools') : undefined,
        onStatus: () => {},
        frames: time.clock,
    });
    return { fake, time, map, track, cursor, editing, created };
}

const EARTH_RADIUS_M = 6_371_008.8;

/** Great-circle metres between two places, the way kart3d counts them. */
function haversine(a: readonly number[], b: readonly number[]) {
    const [p1, p2] = [(a[1]! * Math.PI) / 180, (b[1]! * Math.PI) / 180];
    const h =
        Math.sin((p2 - p1) / 2) ** 2 +
        Math.cos(p1) * Math.cos(p2) * Math.sin(((b[0]! - a[0]!) * Math.PI) / 180 / 2) ** 2;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/**
 * What kart3d does with the route it is given, as far as the cursor goes: it counts a `distance` in metres along
 * that route and reports a playhead as the fraction of its length. The first segment is all this needs.
 */
function kartRoute(route: { segments: Array<{ coords: number[][] }> }) {
    const coords = route.segments[0]!.coords;
    const along = [0];
    for (let i = 1; i < coords.length; i++) along.push(along[i - 1]! + haversine(coords[i - 1]!, coords[i]!));
    const length = along.at(-1)!;
    return {
        length,
        /** The longitude `distance` metres along it, as the marker is drawn (clamped to the ends). */
        lonAt(distance: number) {
            const d = Math.min(length, Math.max(0, distance));
            let i = 1;
            while (i < along.length - 1 && along[i]! < d) i++;
            const span = along[i]! - along[i - 1]!;
            const t = span > 0 ? (d - along[i - 1]!) / span : 0;
            return coords[i - 1]![0]! + t * (coords[i]![0]! - coords[i - 1]![0]!);
        },
    };
}

/**
 * A track of 40,000 points that zigzags 55 m north and south at every step east. The core's distance is along
 * the zigzag, so a copy thinned to every second point is a straight line a quarter shorter.
 */
function zigzag(): Track {
    const lon = (i: number) => 8.8 + i * 0.001;
    const lat = (i: number) => 61.5 + (i % 2) * 0.0005;
    let metres = 0;
    const spots = Array.from({ length: 40_000 }, (_, i) => {
        if (i > 0) metres += haversine([lon(i - 1), lat(i - 1)], [lon(i), lat(i)]);
        return { at: metres };
    });
    const track = builtTrack([spots]);
    track.lat = Float64Array.from(spots, (_, i) => lat(i));
    return track;
}

beforeEach(() => {
    handles.installed.length = 0;
    handles.layer.setTrack.mockClear();
    handles.layer.setMode.mockClear();
    handles.layer.destroy.mockClear();
});

describe('drawing an edited trip', () => {
    it('gives kart3d the new route without moving the camera, on the next frame', async () => {
        const { fake, time, map } = await mount();
        const { track: edited } = await openEdited();

        map.setTrack(edited);
        expect(fake.viewer.setRoute).not.toHaveBeenCalled();
        time.tick();

        expect(fake.viewer.setRoute).toHaveBeenCalledOnce();
        expect(fake.viewer.setRoute).toHaveBeenCalledWith(routeOf(edited), { fit: false });
    });

    it('draws only the last of the edits that came in one frame', async () => {
        const { fake, time, map, track } = await mount();
        const { track: edited } = await openEdited();

        map.setTrack(edited);
        map.setTrack(track);
        map.setTrack(edited);
        expect(time.pending).toBe(1);
        time.tick();

        expect(fake.viewer.setRoute).toHaveBeenCalledOnce();
        expect(fake.viewer.setRoute).toHaveBeenCalledWith(routeOf(edited), { fit: false });
    });

    it('puts the cursor back where the graph has it, for kart3d clears it with a new route', async () => {
        const { fake, time, map, cursor } = await mount();
        const { track: edited } = await openEdited();
        cursor.fromMap(1200);

        map.setTrack(edited);
        time.tick();

        expect(fake.viewer.setRoute.mock.invocationCallOrder[0]!).toBeLessThan(
            fake.viewer.setCursor.mock.invocationCallOrder[0]!,
        );
        expect(fake.viewer.setCursor).toHaveBeenCalledWith({ distance: 1200 });
    });

    it('keeps the cursor on the trip when a trim made it shorter, and sets none when there is none', async () => {
        const { fake, time, map, cursor } = await mount();
        const { track, editing } = await openForEditing(fixtureText('loop'));
        map.setTrack(track());
        time.tick();
        expect(fake.viewer.setCursor).not.toHaveBeenCalled();

        cursor.fromMap(track().totals!.distanceM);
        editing.select(100);
        expect(await editing.trimEndHere()).toBe(true);
        map.setTrack(track());
        time.tick();

        expect(fake.viewer.setCursor).toHaveBeenCalledWith({ distance: track().totals!.distanceM });
    });

    it('skips the style and the line on a rename, but redraws a changed elevation for the flyover', async () => {
        const { fake, time, map, track } = await mount({ track: 'waypoints' });
        const renamed = { ...track, title: 'Lake' };
        map.setTrack(renamed);
        time.tick();
        expect(fake.viewer.getMap().getStyle).not.toHaveBeenCalled();
        expect(fake.viewer.setRoute).not.toHaveBeenCalled();

        const changed = { ...renamed, ele: track.ele.slice() };
        changed.ele[0] = 1400;
        map.setTrack(changed);
        time.tick();
        expect(fake.viewer.setRoute).toHaveBeenCalledWith(routeOf(changed), { fit: false });
    });

    it('follows the length of the edited trip when it plays back, not the length it opened with', async () => {
        const { fake, time, map, cursor } = await mount();
        const { track: edited } = await openEdited();
        map.setTrack(edited);
        time.tick();

        fake.emitFrame({ playing: true, progress_m: 10, fraction: 0.5 });
        time.tick();

        expect(cursor.distance.value).toBeCloseTo(edited.totals!.distanceM / 2, 6);
    });

    it('draws nothing more once it is gone', async () => {
        const { fake, time, map } = await mount();
        const { track: edited } = await openEdited();
        map.setTrack(edited);

        map.destroy();
        time.tick();

        expect(fake.viewer.setRoute).not.toHaveBeenCalled();
    });
});

describe('a track thinned for drawing', () => {
    /** Where the marker is on the true track for a core distance, as a fraction of the track: its longitude's share. */
    const share = (track: Track, lon: number) => (lon - track.lon[0]!) / (track.lon.at(-1)! - track.lon[0]!);
    /** A move east changes the line while keeping the core distances intact. */
    const east = (track: Track) => ({ ...track, lon: track.lon.map((value) => value + 0.25) });

    it('is shorter for kart3d than for the core, so the graph’s metres are scaled to kart3d’s', async () => {
        const track = zigzag();
        const { fake, created, cursor, time, map } = await mount({ trackOf: track });
        const route = kartRoute(created[0]!.route as never);
        expect(route.length).toBeLessThan(track.totals!.distanceM * 0.8);

        for (const fraction of [0.1, 0.5, 0.9]) {
            const wanted = track.totals!.distanceM * fraction;
            cursor.fromGraph(wanted);
            const sent = fake.viewer.setCursor.mock.lastCall![0] as { distance: number };

            // The marker is where the visitor pointed: the same share of the way along, not too far along.
            expect(share(track, route.lonAt(sent.distance))).toBeCloseTo(fraction, 4);
        }

        // And again for the route an edit draws.
        const moved = east(track);
        map.setTrack(moved);
        time.tick();
        const redrawn = kartRoute(fake.viewer.setRoute.mock.lastCall![0] as never);
        cursor.fromGraph(track.totals!.distanceM * 0.75);
        const sent = fake.viewer.setCursor.mock.lastCall![0] as { distance: number };
        expect(share(moved, redrawn.lonAt(sent.distance))).toBeCloseTo(0.75, 4);
    });

    it('puts the cursor back after a redraw at the same share of the way, and a playhead comes back as the same share', async () => {
        const track = zigzag();
        const { fake, time, map, cursor } = await mount({ trackOf: track });
        cursor.fromGraph(track.totals!.distanceM * 0.6);

        const moved = east(track);
        map.setTrack(moved);
        time.tick();

        const route = kartRoute(fake.viewer.setRoute.mock.lastCall![0] as never);
        const put = fake.viewer.setCursor.mock.lastCall![0] as { distance: number };
        expect(share(moved, route.lonAt(put.distance))).toBeCloseTo(0.6, 4);

        // Round trip: kart3d's playhead at that place reports a fraction of its route, which is the graph's place again.
        fake.emitFrame({ playing: true, fraction: put.distance / route.length, progress_m: put.distance });
        time.tick();
        expect(cursor.distance.value!).toBeCloseTo(track.totals!.distanceM * 0.6, 3);
    });

    it('reads a playhead given only in metres as kart3d’s metres, not ours', async () => {
        const track = zigzag();
        const { fake, time, created, cursor } = await mount({ trackOf: track });
        const route = kartRoute(created[0]!.route as never);

        fake.emitFrame({ playing: true, fraction: Number.NaN, progress_m: route.length / 2 });
        time.tick();

        expect(cursor.distance.value!).toBeCloseTo(track.totals!.distanceM / 2, 3);
    });

    it('leaves a track that was not thinned alone: kart3d’s metres are ours', async () => {
        const { fake, cursor } = await mount();

        cursor.fromGraph(1234);

        expect(fake.viewer.setCursor).toHaveBeenLastCalledWith({ distance: 1234 });
    });
});

describe('the editing handles', () => {
    it('are put on the map once, when its style has loaded, with the trip and the editor', async () => {
        const { fake, editing, track } = await mount({ editing: true });
        expect(handles.installed).toHaveLength(0);

        fake.loadStyle();
        fake.loadStyle();

        expect(handles.installed).toHaveLength(1);
        expect((handles.installed[0] as unknown[])[1]).toBe(track);
        expect((handles.installed[0] as unknown[])[2]).toBe(editing);
        expect(handles.layer.setMode).toHaveBeenCalledWith('2d');
    });

    it('are told about an edit at once, while the line waits for its frame', async () => {
        const { fake, time, map } = await mount({ editing: true });
        const { track: edited } = await openEdited();
        fake.loadStyle();

        map.setTrack(edited);

        expect(handles.layer.setTrack).toHaveBeenLastCalledWith(edited);
        expect(fake.viewer.setRoute).not.toHaveBeenCalled();
        time.tick();
    });

    it('are told when the map goes to 3D and back, and taken away with the map', async () => {
        const { fake, map } = await mount({ editing: true });
        fake.loadStyle();

        fake.setMode('3d');
        expect(handles.layer.setMode).toHaveBeenLastCalledWith('3d');
        fake.setMode('2d');
        expect(handles.layer.setMode).toHaveBeenLastCalledWith('2d');
        map.destroy();

        expect(handles.layer.destroy).toHaveBeenCalledOnce();
    });

    it('are not put on the map for a file with nothing to edit, or when no editor was given', async () => {
        const planned = await mount({ editing: true, track: 'route-only' });
        planned.fake.loadStyle();
        const none = await mount();
        none.fake.loadStyle();

        expect(handles.installed).toHaveLength(0);
    });
});

/** A trip with a point gone, from the real core: an edited track for the map to be given. */
async function openEdited() {
    const stack = await openForEditing(fixtureText('loop'));
    stack.editing.select(5);
    await stack.editing.removeSelected();
    return { track: stack.track() };
}
