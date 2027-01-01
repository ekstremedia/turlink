// The editing handles and pointer tools on the map, with a fake map and the REAL editor and core: what is drawn
// (never hundreds of thousands of markers), what a mouse, a pen and a finger can do, and that a drag is one edit.
import { describe, expect, it, vi } from 'vite-plus/test';
import { metresPerPixel } from '../../resources/js/gpx/hit';
import {
    EDIT_HANDLES_LAYER,
    EDIT_LEGS_LAYER,
    EDIT_PREVIEW_LAYER,
    EDIT_SOURCE,
    GRAB_PX,
    handlesData,
    installEditLayer,
    MAX_HANDLES,
    MIN_HANDLE_ZOOM,
    pointsInView,
    type EditMap,
} from '../../resources/js/map/edit-layer';
import { WAYPOINTS_LAYER } from '../../resources/js/map/trip-layers';
import { builtTrack, openDrawn, openForEditing } from './support';

const CENTRE = { lon: 8.8, lat: 61.5, x: 200, y: 150 };

/** A fake map, centred on (8.8, 61.5) at pixel (200, 150), that remembers what was added and what was listened for. */
function fakeMap(zoom = 17) {
    const container = document.createElement('div');
    document.body.append(container);
    const sources = new Map<string, { data: any; setData(data: any): void }>();
    const layers = new Set<string>();
    const listeners = new Map<string, Set<() => void>>();
    const state = { zoom };
    const enablePan = vi.fn();
    const disablePan = vi.fn();
    const setPaintProperty = vi.fn();
    const enableZoom = vi.fn();
    const disableZoom = vi.fn();
    const metres = () => metresPerPixel(state.zoom, CENTRE.lat);
    const lonPerPx = () => metres() / (111_320 * Math.cos((CENTRE.lat * Math.PI) / 180));
    const latPerPx = () => metres() / 111_320;
    const map: EditMap & { state: typeof state; fire(type: string): void } = {
        state,
        getStyle: () => ({}),
        queryRenderedFeatures: () => [],
        getSource: (id) => sources.get(id),
        addSource: (id, spec) => {
            sources.set(id, { data: (spec as any).data, setData: (data) => void (sources.get(id)!.data = data) });
        },
        removeSource: (id) => void sources.delete(id),
        getLayer: (id) => (layers.has(id) ? {} : undefined),
        addLayer: (layer) => void layers.add(layer.id),
        moveLayer: vi.fn(),
        removeLayer: (id) => void layers.delete(id),
        setLayoutProperty: () => {},
        setPaintProperty,
        project: ([lon, lat]) => ({
            x: CENTRE.x + (lon - CENTRE.lon) / lonPerPx(),
            y: CENTRE.y - (lat - CENTRE.lat) / latPerPx(),
        }),
        getZoom: () => state.zoom,
        getBounds: () => ({
            getWest: () => CENTRE.lon - CENTRE.x * lonPerPx(),
            getEast: () => CENTRE.lon + (400 - CENTRE.x) * lonPerPx(),
            getNorth: () => CENTRE.lat + CENTRE.y * latPerPx(),
            getSouth: () => CENTRE.lat - (300 - CENTRE.y) * latPerPx(),
        }),
        unproject: ([x, y]) => ({
            lng: CENTRE.lon + (x - CENTRE.x) * lonPerPx(),
            lat: CENTRE.lat - (y - CENTRE.y) * latPerPx(),
        }),
        getCanvasContainer: () => container,
        dragPan: { enable: enablePan, disable: disablePan },
        doubleClickZoom: { enable: enableZoom, disable: disableZoom },
        on: (type, listener) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener),
        off: (type, listener) => void listeners.get(type)?.delete(listener),
        fire: (type) => listeners.get(type)?.forEach((listener) => listener()),
    };
    const data = () =>
        sources.get(EDIT_SOURCE)?.data as { features: Array<{ properties: any; geometry: any }> } | undefined;
    return {
        map,
        setPaintProperty,
        /** The calls that turn the map's own dragging on and off. */
        enablePan,
        disablePan,
        /** The calls that turn the map's double-click zoom on and off. */
        enableZoom,
        disableZoom,
        container,
        sources,
        layers,
        listeners,
        /** Where on the screen a place is. */
        pixel: (lon: number, lat: number) => ({
            x: CENTRE.x + (lon - CENTRE.lon) / lonPerPx(),
            y: CENTRE.y - (lat - CENTRE.lat) / latPerPx(),
        }),
        /** The place at a pixel. */
        place: (x: number, y: number) => map.unproject([x, y]),
        data,
        /** The handles: the points in the source. */
        points: () => (data()?.features ?? []).filter((feature) => feature.geometry.type === 'Point'),
        /** The lines in the source: the legs of the selected point, or a dragged point's preview. */
        lines: () => (data()?.features ?? []).filter((feature) => feature.geometry.type === 'LineString'),
    };
}

type Fake = ReturnType<typeof fakeMap>;

/** A pointer event of a kind and a pointer, at a pixel. */
function pointer(
    container: HTMLElement,
    type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'contextmenu',
    x: number,
    y: number,
    init: { pointerId?: number; pointerType?: string; button?: number; isPrimary?: boolean } = {},
) {
    const event = new MouseEvent(type, {
        clientX: x,
        clientY: y,
        button: init.button ?? 0,
        bubbles: true,
        cancelable: true,
    });
    Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
    Object.defineProperty(event, 'pointerType', { value: init.pointerType ?? 'mouse' });
    Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
    container.dispatchEvent(event);
    return event;
}

/** Ten points in a row, 50 pixels (about 15 m at this zoom) apart from pixel (100, 150) eastward, as a GPX file. */
function rowOfTen(fake: Fake) {
    const points = Array.from({ length: 10 }, (_, i) => fake.place(100 + 50 * i, 150));
    const body = points
        .map(({ lng, lat }, i) => `<trkpt lat="${lat}" lon="${lng}"><ele>${100 + i}</ele></trkpt>`)
        .join('');
    return `<gpx version="1.1"><trk><trkseg>${body}</trkseg></trk></gpx>`;
}

/** The layer on a fake map over the real editor with `rowOfTen` open and editing on. */
async function setUp(zoom = 17, recorded = false) {
    const fake = fakeMap(zoom);
    const stack = await openForEditing(rowOfTen(fake));
    stack.editing.recorded = recorded;
    stack.editing.toggle();
    const layer = installEditLayer(fake.map, stack.track(), stack.editing);
    /** Waits for the edits asked for, then shows the new trip on the map. */
    const settle = async () => {
        await vi.waitFor(() => expect(stack.editing.busy.value).toBe(0));
        layer.setTrack(stack.track());
    };
    return { fake, layer, settle, ...stack };
}

it('opens only a stationary icon tap and leaves the hand, selection and cancellation gestures intact', async () => {
    const { fake, layer, editing, track } = await setUp();
    const { lon, lat, x, y } = CENTRE;
    const waypoint = { lon, lat, name: 'Spring', sym: 'water', desc: null, ele: null };
    layer.setTrack({ ...track(), waypoints: [waypoint] });
    fake.layers.add(WAYPOINTS_LAYER);
    fake.map.queryRenderedFeatures = () => [{ id: 0, geometry: { type: 'Point', coordinates: [lon, lat] } }];
    const open = vi.fn();
    editing.editPlace.value = open;
    const tap = () => {
        pointer(fake.container, 'pointerdown', x, y);
        pointer(fake.container, 'pointerup', x, y);
    };
    editing.setTool('pan');
    pointer(fake.container, 'pointerdown', x, y);
    pointer(fake.container, 'pointermove', x + 40, y);
    pointer(fake.container, 'pointerup', x, y);
    expect(open).not.toHaveBeenCalled();
    expect(fake.disablePan).not.toHaveBeenCalled();
    tap();
    expect(open).toHaveBeenCalledWith(0);
    editing.setTool('select');
    tap();
    expect(open).toHaveBeenCalledTimes(2);
    expect(editing.selected.value).toBeNull();
    editing.grouping.value = true;
    tap();
    expect(editing.selected.value).toBe(2);
    editing.setTool('translate');
    pointer(fake.container, 'pointerdown', x, y);
    pointer(fake.container, 'pointercancel', x, y);
    pointer(fake.container, 'pointerup', x, y);
    editing.setTool('pan');
    pointer(fake.container, 'pointerdown', x, y);
    layer.setTrack(track());
    pointer(fake.container, 'pointerup', x, y);
    expect(open).toHaveBeenCalledTimes(2);
    layer.destroy();
});

it('draws under the cross with Enter on the map itself, once for a press and only with the pen', async () => {
    const { fake, layer, editing } = await setUp();
    const draw = vi.spyOn(editing, 'drawAtCentre').mockResolvedValue(true);
    const canvas = fake.container.appendChild(document.createElement('canvas'));
    const button = fake.container.appendChild(document.createElement('button'));
    const enter = (on: HTMLElement, repeat = false) => {
        const event = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true });
        on.dispatchEvent(event);
        return event.defaultPrevented;
    };
    expect(enter(canvas)).toBe(false);
    editing.setTool('draw');
    expect(enter(button)).toBe(false);
    expect(enter(canvas, true)).toBe(false);
    expect(draw).not.toHaveBeenCalled();
    expect(enter(canvas)).toBe(true);
    expect(draw).toHaveBeenCalledOnce();
    layer.destroy();
});

it('snaps the crosshair to the same visible road as a click when snapping is enabled', async () => {
    const { fake, layer, editing } = await setUp();
    const path = [fake.place(80, 157), fake.place(360, 157)].map((point) => [point.lng, point.lat]);
    fake.layers.add('track');
    fake.map.queryRenderedFeatures = () => [{ geometry: { type: 'LineString', coordinates: path } }];
    editing.setTool('draw');
    editing.snapping.value = true;
    const centre = { lon: CENTRE.lon, lat: CENTRE.lat };
    expect(layer.snap(centre).lat).toBeCloseTo(fake.place(200, 157).lat, 8);
    editing.snapping.value = false;
    expect(layer.snap(centre)).toEqual(centre);
    layer.destroy();
});

it('lets a walker tap, cancel a drag and start a box from a point in group mode', async () => {
    const { fake, layer, editing, track } = await setUp(17, true);
    const finger = { pointerType: 'touch' };
    const escape = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    const before = track();
    const move = vi.spyOn(editing, 'move');
    pointer(fake.container, 'pointerdown', 150, 150, finger);
    pointer(fake.container, 'pointerup', 150, 150, finger);
    expect(editing.selected.value).toBe(1);
    pointer(fake.container, 'pointermove', 175, 150);
    expect(fake.points().some((p) => p.properties.role === 'grip')).toBe(false);
    fake.container.dispatchEvent(new MouseEvent('dblclick', { clientX: 150, clientY: 150 }));
    expect(editing.curve.value).toBe(false);
    pointer(fake.container, 'pointerdown', 150, 150);
    pointer(fake.container, 'pointermove', 220, 170);
    expect(escape()).toBe(false);
    pointer(fake.container, 'pointerup', 220, 170);
    expect(editing.selected.value).toBe(1);
    expect(escape()).toBe(false);
    expect(editing.selected.value).toBeNull();
    editing.grouping.value = true;
    pointer(fake.container, 'pointerdown', 149, 149);
    pointer(fake.container, 'pointermove', 220, 170);
    pointer(fake.container, 'pointerup', 220, 170);
    expect(editing.selected.value).toBe(1);
    expect(editing.group.value).toEqual([2]);
    expect(move).not.toHaveBeenCalled();
    expect(track()).toBe(before);
    layer.destroy();
});

it.each(['mouse', 'touch'])(
    'drags one visible walk point in Select with a %s and never inserts a point',
    async (pointerType) => {
        const { fake, layer, editing } = await setUp(17, true);
        const move = vi.spyOn(editing, 'move').mockResolvedValue(true);
        const insert = vi.spyOn(editing, 'insertAt');
        const drag = (x: number) => {
            pointer(fake.container, 'pointerdown', x, 150, { pointerType });
            pointer(fake.container, 'pointermove', 180, 165, { pointerType });
            pointer(fake.container, 'pointermove', 210, 180, { pointerType });
            pointer(fake.container, 'pointerup', 210, 180, { pointerType });
        };
        drag(150);
        const { lng, lat } = fake.place(210, 180);
        expect(move).toHaveBeenCalledExactlyOnceWith(1, lng, lat);
        drag(175);
        expect(move).toHaveBeenCalledOnce();
        expect(insert).not.toHaveBeenCalled();
        layer.destroy();
    },
);

it('releases the current tool and cancels pending presses until place picking ends', async () => {
    const { fake, layer, editing } = await setUp();
    editing.setTool('draw');
    const draw = vi.spyOn(editing, 'drawAt').mockResolvedValue(false);
    pointer(fake.container, 'pointerdown', 125, 150);
    editing.placing.value = true;
    expect(fake.container.style.touchAction).toBe('');
    expect(fake.container.hasAttribute('data-place-point')).toBe(false);
    expect(fake.points()).toHaveLength(0);
    pointer(fake.container, 'pointerup', 125, 150);
    pointer(fake.container, 'pointerdown', 225, 160);
    pointer(fake.container, 'pointerup', 225, 160);
    expect(draw).not.toHaveBeenCalled();
    editing.placing.value = false;
    expect(fake.container.hasAttribute('data-place-point')).toBe(true);
    pointer(fake.container, 'pointerdown', 325, 160);
    pointer(fake.container, 'pointerup', 325, 160);
    expect(draw).toHaveBeenCalledOnce();
    layer.destroy();
});

it('updates the map source just once when marking a Freehand endpoint', async () => {
    const { fake, layer, editing, settle } = await setUp();
    editing.select(3);
    await editing.splitHere();
    await settle();
    editing.select(null);
    editing.setTool('freehand');
    const changes = vi.spyOn(fake.sources.get(EDIT_SOURCE)!, 'setData');
    void editing.pickEnd(3);
    expect(fake.points().find((p) => p.properties.role === 'selected')?.properties.index).toBe(3);
    layer.destroy();
    expect(changes).toHaveBeenCalledTimes(1);
});

describe('selecting a rectangle', () => {
    it('keeps Select more through a box, extra taps and deselecting the last point', async () => {
        const { fake, editing, track } = await setUp();
        editing.pressTool('select');
        const tap = (x: number) => {
            pointer(fake.container, 'pointerdown', x, 150);
            pointer(fake.container, 'pointerup', x, 150);
        };
        pointer(fake.container, 'pointerdown', 125, 110);
        pointer(fake.container, 'pointermove', 224, 192);
        pointer(fake.container, 'pointerup', 224, 192);
        expect(editing.selected.value).toBe(1);
        expect(editing.group.value).toEqual([2]);
        tap(250);
        expect(editing.group.value).toEqual([2, 3]);
        tap(250);
        fake.container.dispatchEvent(new MouseEvent('dblclick', { clientX: 250, clientY: 150 }));
        expect(editing.curve.value).toBe(false);
        expect(editing.group.value).toEqual([2]);
        tap(150);
        tap(200);
        expect(editing.selected.value).toBeNull();
        expect(editing.grouping.value).toBe(true);
        expect(track().edit.undo).toBe(0);
    });

    it('picks even hidden samples in either direction, then Delete joins the survivors', async () => {
        const { fake, editing, settle, track } = await setUp(MIN_HANDLE_ZOOM - 1);
        const original = track();
        editing.select(8);
        pointer(fake.container, 'pointerdown', 224, 192);
        pointer(fake.container, 'pointermove', 125, 110);
        expect(fake.container.querySelector('.selection-box')).not.toBeNull();
        expect(editing.selected.value).toBe(8);
        pointer(fake.container, 'pointerup', 125, 110);
        expect(fake.container.querySelector('.selection-box')).toBeNull();
        expect(editing.selected.value).toBe(1);
        expect(editing.group.value).toEqual([2]);
        expect(fake.enablePan).toHaveBeenCalled();
        fake.container.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
        await settle();
        expect(track().pointCount).toBe(8);
        expect(track().lon[1]).toBe(original.lon[3]);
        expect(track().starts).toEqual([0]);
    });

    it('uses the screen rectangle on a rotated map and never deletes while typing', async () => {
        const { fake, editing, track } = await setUp();
        // Rotate the horizontal row 45 degrees about the centre of the view.
        const project = fake.map.project.bind(fake.map);
        const unproject = fake.map.unproject.bind(fake.map);
        fake.map.project = (point) => {
            const { x, y } = project(point);
            return { x: 200 + (x - 200 - y + 150) * Math.SQRT1_2, y: 150 + (x - 200 + y - 150) * Math.SQRT1_2 };
        };
        fake.map.unproject = ([x, y]) =>
            unproject([200 + (x - 200 + y - 150) * Math.SQRT1_2, 150 + (y - 150 - x + 200) * Math.SQRT1_2]);
        pointer(fake.container, 'pointerdown', 100, 129);
        pointer(fake.container, 'pointermove', 270, 204);
        pointer(fake.container, 'pointerup', 270, 204);
        expect(editing.selected.value).toBe(2);
        expect(editing.group.value).toEqual([3]);
        const field = document.createElement('input');
        fake.container.append(field);
        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
        expect(editing.busy.value).toBe(0);
        expect(track().pointCount).toBe(10);
    });

    it('reserves touch drags for pan until Select more, and restores the previous selection on cancel', async () => {
        const { fake, editing, track } = await setUp();
        const finger = { pointerType: 'touch' };
        editing.select(4);
        pointer(fake.container, 'pointerdown', 110, 100, finger);
        pointer(fake.container, 'pointerup', 230, 180, finger);
        expect(fake.disablePan).not.toHaveBeenCalled();
        editing.grouping.value = true;
        pointer(fake.container, 'pointerdown', 110, 100, finger);
        pointer(fake.container, 'pointermove', 230, 180, finger);
        expect(fake.container.querySelector('.selection-box')).not.toBeNull();
        editing.cancelDrag.value?.();
        expect(fake.container.querySelector('.selection-box')).toBeNull();
        expect(editing.selected.value).toBe(4);
        expect(track().edit.undo).toBe(0);
        expect(fake.enablePan).toHaveBeenCalled();
    });
});

describe('what is drawn', () => {
    it('is nothing until editing is on, and nothing again when it is off', async () => {
        const fake = fakeMap();
        const stack = await openForEditing(rowOfTen(fake));
        installEditLayer(fake.map, stack.track(), stack.editing);
        expect(fake.sources.has(EDIT_SOURCE)).toBe(false);

        stack.editing.toggle();
        expect(fake.data()!.features.length).toBeGreaterThan(0);
        expect(fake.layers).toEqual(new Set([EDIT_HANDLES_LAYER, EDIT_LEGS_LAYER, EDIT_PREVIEW_LAYER]));

        stack.editing.toggle();
        expect(fake.data()!.features).toEqual([]);
    });

    it('is the selected point and the two beside it, with their roles, when too far out for the rest', async () => {
        const { fake, editing } = await setUp(MIN_HANDLE_ZOOM - 1);

        editing.select(4);

        expect(fake.points().map(({ properties }: any) => [properties.index, properties.role])).toEqual(
            expect.arrayContaining([
                [3, 'neighbour'],
                [4, 'selected'],
                [5, 'neighbour'],
            ]),
        );
        expect(fake.points()).toHaveLength(3);
    });

    it('draws the two legs of the selected point as a line, so an edit shows before the map’s own line is redrawn', async () => {
        const { fake, editing } = await setUp(MIN_HANDLE_ZOOM - 1);

        editing.select(4);

        const [legs, ...more] = fake.lines();
        expect(more).toEqual([]);
        expect(legs.properties.kind).toBe('legs');
        expect(legs.geometry.coordinates).toHaveLength(3);
    });

    it('adds the points in view when zoomed in far enough to tell them apart', async () => {
        const { fake, editing } = await setUp(MIN_HANDLE_ZOOM);
        editing.select(4);
        fake.map.fire('moveend');

        // The row is 450 pixels wide at this zoom and the view 400: seven of the ten are in it, three of them the selection.
        expect(fake.points()).toHaveLength(7);
        expect(fake.points().filter(({ properties }: any) => properties.role === 'view')).toHaveLength(4);
    });

    it('draws a handle in the colour of a moved or added point, told apart by its mark', async () => {
        const { fake, editing, settle } = await setUp();
        editing.select(4);
        await editing.nudge('north', 3);
        await settle();

        const marked = fake.points().map(({ properties }: any) => [properties.index, properties.marked]);
        expect(marked).toEqual(expect.arrayContaining([[4, 1]]));
        expect(marked.filter(([, mark]) => mark === 1)).toEqual([[4, 1]]);
    });

    it('never draws more than a few hundred handles, however many points are in view', () => {
        const spots = Array.from({ length: MAX_HANDLES + 1 }, (_, i) => ({ at: i * 10 }));
        // `builtTrack` puts the points at latitude 61.5 and steps them 0.001 degree east from 8.8.
        const view = { west: 8, east: 10, south: 61, north: 62 };

        // One more than the most: none at all, the view is to be zoomed further (not a cut-off set that looks like the whole).
        expect(pointsInView(builtTrack([spots]), view)).toEqual([]);
        // Exactly the most: all of them.
        expect(pointsInView(builtTrack([spots.slice(0, MAX_HANDLES)]), view)).toHaveLength(MAX_HANDLES);
        // A view with only some of the points in it is those.
        expect(pointsInView(builtTrack([spots]), { ...view, east: 8.8 + 0.0495 })).toHaveLength(50);
    });

    it('does not draw across a break: a point beside a break has no neighbour on the other side', () => {
        const track = builtTrack([
            [{ at: 0 }, { at: 10 }],
            [{ at: 20 }, { at: 30 }],
        ]);

        const handles = (selected: number) =>
            (handlesData(track, selected, [], null) as any).features.filter((f: any) => f.geometry.type === 'Point');
        expect(
            handles(1)
                .map((feature: any) => feature.properties.index)
                .sort(),
        ).toEqual([0, 1]);
        expect(
            handles(2)
                .map((feature: any) => feature.properties.index)
                .sort(),
        ).toEqual([2, 3]);
        // The legs stop at the break too: the first point of a segment has one leg, not one back across the gap.
        const legs = (handlesData(track, 2, [], null) as any).features.find(
            (f: any) => f.geometry.type === 'LineString',
        );
        expect(legs.geometry.coordinates).toHaveLength(2);
    });

    it('draws a selection that is no longer in the trip as nothing', () => {
        const track = builtTrack([[{ at: 0 }, { at: 10 }]]);

        expect((handlesData(track, 50, [], null) as any).features).toEqual([]);
    });

    it('is redrawn when the view moves, and when the trip changes', async () => {
        const { fake, editing, settle } = await setUp(MIN_HANDLE_ZOOM);
        editing.select(4);
        const before = fake.points().length;

        await editing.removeSelected();
        await settle();

        expect(fake.points().length).toBeLessThan(before);
    });
});

it('never grabs the line in a saved walk while moving places', async () => {
    const { fake, editing, layer } = await setUp(17, true);
    editing.setTool('translate');
    const route = vi.spyOn(editing, 'moveRoute');
    pointer(fake.container, 'pointerdown', 150, 150);
    pointer(fake.container, 'pointermove', 150, 180);
    pointer(fake.container, 'pointerup', 150, 180);
    expect(fake.disablePan).not.toHaveBeenCalled();
    expect(route).not.toHaveBeenCalled();
    expect(fake.lines()).toHaveLength(0);
    pointer(fake.container, 'contextmenu', 150, 150);
    expect(editing.routeMenu.value).toBeNull();
    layer.destroy();
});

describe('moving an entire route', () => {
    it('selects just the clicked line, drags it alone and leaves the normal context menu in gaps', async () => {
        const { fake, editing, track, settle } = await setUp();
        editing.select(3);
        await editing.splitHere();
        await settle();
        const before = track();
        editing.setTool('translate');
        const context = (x: number) => pointer(fake.container, 'contextmenu', x, 150, { button: 2 });
        expect(context(275).defaultPrevented).toBe(false);
        expect(editing.routeMenu.value).toBeNull();
        expect(context(380).defaultPrevented).toBe(true);
        expect(editing.routePart.value).toBe(1);
        expect(fake.lines()).toHaveLength(1);
        editing.routeMenu.value = null;
        pointer(fake.container, 'pointerdown', 380, 150);
        pointer(fake.container, 'pointermove', 380, 125);
        pointer(fake.container, 'pointerup', 380, 125);
        await settle();
        expect(track().lat.slice(0, 4)).toEqual(before.lat.slice(0, 4));
        for (let i = 4; i < 10; i++) expect(track().lat[i]).toBeGreaterThan(before.lat[i]!);
        editing.routePart.value = null;
        expect(fake.lines()).toHaveLength(2);
        pointer(fake.container, 'pointerdown', 115, 150);
        pointer(fake.container, 'pointerup', 115, 150);
        expect(editing.routePart.value).toBe(0);
        expect(track().edit.undo).toBe(2);
        editing.setTool('select');
        expect(context(115).defaultPrevented).toBe(false);
    });

    it('moves every part together from the grab location, with no changes to recorded elevations or gaps', async () => {
        const { fake, editing, track, settle } = await setUp();
        editing.select(3);
        await editing.splitHere();
        await settle();
        const before = track();
        editing.setTool('translate');
        expect(fake.lines()).toHaveLength(2);
        pointer(fake.container, 'pointerdown', 125, 153, { pointerType: 'touch' });
        pointer(fake.container, 'pointermove', 145, 123, { pointerType: 'touch' });
        expect(track()).toBe(before);
        expect(fake.setPaintProperty).toHaveBeenCalledWith('trip-edit-legs', 'line-translate', [20, -30]);
        pointer(fake.container, 'pointerup', 145, 123, { pointerType: 'touch' });
        await settle();
        expect(track().edit.undo).toBe(2);
        expect(track().starts).toEqual([0, 4]);
        expect(track().ele).toEqual(before.ele);
        for (let i = 0; i < 10; i++) {
            const point = fake.place(120 + i * 50, 120);
            expect(track().lon[i]).toBeCloseTo(point.lng, 9);
            expect(track().lat[i]).toBeCloseTo(point.lat, 9);
        }
        await editing.undo();
        expect(track().lon).toEqual(before.lon);
        expect(track().lat).toEqual(before.lat);
    });

    it('keeps panning away from the line and cancels a constrained drag when the tool changes', async () => {
        const { fake, editing, track, settle } = await setUp();
        editing.setTool('translate');
        pointer(fake.container, 'pointerdown', 200, 60);
        pointer(fake.container, 'pointermove', 200, 100);
        pointer(fake.container, 'pointerup', 200, 100);
        expect(fake.disablePan).not.toHaveBeenCalled();
        pointer(fake.container, 'pointerdown', 200, 150);
        pointer(fake.container, 'pointermove', 219, 101);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true }));
        expect(fake.setPaintProperty).toHaveBeenCalledWith('trip-edit-legs', 'line-translate', [0, -49]);
        editing.setTool('select');
        pointer(fake.container, 'pointerup', 219, 101);
        await settle();
        expect(track().edit.undo).toBe(0);
        expect(fake.enablePan).toHaveBeenCalledOnce();
    });
});

describe('dragging a point', () => {
    it('updates the preview on Shift and Alt changes without waiting for another pointer move', async () => {
        const { fake, editing, layer } = await setUp();
        // Even a cached style with the old overlay must only offer the visible track.
        for (const id of ['track', 'steps', 'trail']) fake.layers.add(id);
        const path = [fake.place(80, 117), fake.place(360, 117)].map((p) => [p.lng, p.lat]);
        fake.map.queryRenderedFeatures = (_, { layers }) => {
            expect(layers).toEqual(['track']);
            return [{ geometry: { type: 'LineString', coordinates: path } }];
        };
        editing.snapping.value = true;
        editing.select(2);
        const lat = () => fake.points().find((p) => p.properties.index === 2)!.geometry.coordinates[1];
        pointer(fake.container, 'pointerdown', 200, 150);
        pointer(fake.container, 'pointermove', 280, 120);
        expect(lat()).toBeCloseTo(fake.place(280, 117).lat, 8);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt', altKey: true }));
        expect(lat()).toBeCloseTo(fake.place(280, 120).lat, 8);
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
        expect(lat()).toBeCloseTo(fake.place(280, 117).lat, 8);
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true }));
        expect(lat()).toBeCloseTo(CENTRE.lat, 8);
        window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift' }));
        expect(lat()).toBeCloseTo(fake.place(280, 117).lat, 8);
        expect(editing.snapping.value).toBe(true);
        layer.destroy();
    });

    it('gives touch a grip and one undo for a drag from the middle of a leg', async () => {
        const { fake, editing, track, settle } = await setUp();
        const touch = { pointerType: 'touch' };
        pointer(fake.container, 'pointerdown', 225, 150, touch);
        pointer(fake.container, 'pointerup', 225, 150, touch);
        expect(fake.points().some((p) => p.properties.role === 'grip')).toBe(true);
        expect(track().edit.undo).toBe(0);
        pointer(fake.container, 'pointerdown', 225, 150, touch);
        pointer(fake.container, 'pointermove', 240, 98, touch);
        pointer(fake.container, 'pointerup', 240, 98, touch);
        await settle();
        expect(track().pointCount).toBe(11);
        expect(track().lat[3]).toBeCloseTo(fake.place(240, 98).lat, 8);
        await editing.undo();
        expect(track().pointCount).toBe(10);
    });

    it('leaves the original endpoints and times in place when a curve is made by keyboard', async () => {
        const { editing, track, settle } = await setUp();
        editing.select(2);
        const original = track();
        editing.curve.value = true;
        editing.pointKey(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true }));
        await settle();
        expect(track().pointCount).toBe(21);
        expect(track().lon[2]).toBe(original.lon[2]);
        expect(track().lon[14]).toBe(original.lon[3]);
        expect(track().lat[8]).toBeGreaterThan(original.lat[2]!);
        await editing.undo();
        expect(track().lat).toEqual(original.lat);
    });

    it('does not rescan the track during a drag but refreshes the handles when the camera stops', async () => {
        const { fake } = await setUp();
        const bounds = vi.spyOn(fake.map, 'getBounds');
        pointer(fake.container, 'pointerdown', 200, 150);
        for (let i = 1; i <= 100; i++) pointer(fake.container, 'pointermove', 200 + i, 150 + i);
        expect(bounds).not.toHaveBeenCalled();
        fake.map.fire('moveend');
        expect(bounds).toHaveBeenCalledOnce();
    });

    it('makes one edit when the pointer is released, and only then', async () => {
        const { fake, editing, track, settle } = await setUp();
        editing.select(4);
        const start = fake.pixel(track().lon[4]!, track().lat[4]!);

        pointer(fake.container, 'pointerdown', start.x, start.y);
        expect(fake.disablePan).toHaveBeenCalledOnce();
        pointer(fake.container, 'pointermove', start.x + 20, start.y - 10);
        pointer(fake.container, 'pointermove', start.x + 60, start.y - 40);
        // Under way: the trip is as it was, and a line shows where the point would go.
        expect(track().edit.undo).toBe(0);
        expect(fake.lines().map(({ properties }: any) => properties.kind)).toEqual(['preview']);
        const preview = fake.data()!.features.find(({ properties }) => properties.index === 4)!;
        const wanted = fake.place(start.x + 60, start.y - 40);
        expect(preview.geometry.coordinates).toEqual([wanted.lng, wanted.lat]);

        pointer(fake.container, 'pointerup', start.x + 60, start.y - 40);
        await settle();

        expect(fake.enablePan).toHaveBeenCalledOnce();
        expect(track().edit.undo).toBe(1);
        expect(track().lon[4]).toBeCloseTo(wanted.lng, 9);
        expect(track().lat[4]).toBeCloseTo(wanted.lat, 9);
        expect(track().marks![4]).toBe(1);
        expect(fake.lines().map(({ properties }: any) => properties.kind)).toEqual(['legs']);
    });

    it('can be taken back with one undo, to the place it was', async () => {
        const { fake, editing, track, settle } = await setUp();
        const original = { lon: track().lon[4]!, lat: track().lat[4]! };
        editing.select(4);
        const start = fake.pixel(original.lon, original.lat);

        pointer(fake.container, 'pointerdown', start.x, start.y);
        pointer(fake.container, 'pointermove', start.x, start.y - 80);
        pointer(fake.container, 'pointerup', start.x, start.y - 80);
        await settle();
        await editing.undo();

        expect([track().lon[4], track().lat[4]]).toEqual([original.lon, original.lat]);
    });

    it('is a selection, and no edit, when the pointer hardly moved', async () => {
        const { fake, editing, track } = await setUp();
        editing.select(4);
        const neighbour = fake.pixel(track().lon[5]!, track().lat[5]!);

        pointer(fake.container, 'pointerdown', neighbour.x, neighbour.y);
        pointer(fake.container, 'pointermove', neighbour.x + 2, neighbour.y + 1);
        pointer(fake.container, 'pointerup', neighbour.x + 2, neighbour.y + 1);

        expect(editing.selected.value).toBe(5);
        expect(track().edit.undo).toBe(0);
        expect(fake.enablePan).toHaveBeenCalled();
    });

    it('pans over a hidden sample with Space held, leaving the selection alone', async () => {
        const { fake, editing, track } = await setUp(MIN_HANDLE_ZOOM - 1);
        editing.select(1);
        const far = fake.pixel(track().lon[8]!, track().lat[8]!);

        window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
        pointer(fake.container, 'pointerdown', far.x, far.y);
        pointer(fake.container, 'pointermove', far.x + 40, far.y);
        pointer(fake.container, 'pointerup', far.x + 40, far.y);
        window.dispatchEvent(new KeyboardEvent('keyup', { key: ' ' }));

        expect(fake.disablePan).not.toHaveBeenCalled();
        expect(editing.selected.value).toBe(1);
        expect(track().edit.undo).toBe(0);
    });

    it('is given up by a cancelled pointer (a touch the browser took for scrolling): nothing is edited', async () => {
        const { fake, editing, track } = await setUp();
        editing.select(4);
        const start = fake.pixel(track().lon[4]!, track().lat[4]!);

        pointer(fake.container, 'pointerdown', start.x, start.y);
        pointer(fake.container, 'pointermove', start.x + 50, start.y);
        pointer(fake.container, 'pointercancel', start.x + 50, start.y);

        expect(fake.enablePan).toHaveBeenCalledOnce();
        expect(track().edit.undo).toBe(0);
        expect(fake.lines().map(({ properties }: any) => properties.kind)).toEqual(['legs']);
    });

    it('ignores a second pointer while one is dragging, and the secondary mouse buttons', async () => {
        const { fake, editing, track } = await setUp();
        editing.select(4);
        const start = fake.pixel(track().lon[4]!, track().lat[4]!);

        pointer(fake.container, 'pointerdown', start.x, start.y, { button: 2 });
        expect(fake.disablePan).not.toHaveBeenCalled();
        pointer(fake.container, 'pointerdown', start.x, start.y, { pointerId: 1 });
        pointer(fake.container, 'pointerdown', start.x, start.y, { pointerId: 2 });
        pointer(fake.container, 'pointerup', start.x + 100, start.y, { pointerId: 2 });

        expect(fake.disablePan).toHaveBeenCalledOnce();
        expect(fake.enablePan).not.toHaveBeenCalled();
    });

    it('is not blocked by a press that was never released here: a pan let go outside the map', async () => {
        const { fake, editing, track, settle } = await setUp();
        editing.setTool('add');
        const between = fake.pixel((track().lon[2]! + track().lon[3]!) / 2, track().lat[2]!);

        // The pointer goes down on the map and comes up outside it: no pointerup reaches the container.
        pointer(fake.container, 'pointerdown', between.x, between.y + 200);
        pointer(fake.container, 'pointermove', between.x + 80, between.y + 200);
        // The next click is still a click.
        pointer(fake.container, 'pointerdown', between.x, between.y - 6);
        pointer(fake.container, 'pointerup', between.x, between.y - 6);
        await settle();

        expect(track().pointCount).toBe(11);
    });

    it('leaves a press that a second finger joined alone: two fingers are the map’s', async () => {
        const { fake, editing, track } = await setUp();
        editing.setTool('add');
        const between = fake.pixel((track().lon[2]! + track().lon[3]!) / 2, track().lat[2]!);
        pointer(fake.container, 'pointerdown', between.x, between.y - 6, { pointerType: 'touch', pointerId: 1 });
        pointer(fake.container, 'pointerdown', between.x, between.y - 6, {
            pointerType: 'touch',
            pointerId: 2,
            isPrimary: false,
        });

        pointer(fake.container, 'pointerup', between.x, between.y - 6, { pointerType: 'touch', pointerId: 1 });

        expect(track().pointCount).toBe(10);
    });

    it('keeps a second drag under the hand when the move of a different point arrives', async () => {
        const { fake, editing, track, settle } = await setUp();
        const before = track().lat[4]!;
        const first = editing.move(2, track().lon[2]!, before + 0.0001);
        pointer(fake.container, 'pointerdown', 300, 150);
        pointer(fake.container, 'pointermove', 300, 123);
        await first;
        await settle();
        expect(fake.enablePan).not.toHaveBeenCalled();
        pointer(fake.container, 'pointerup', 300, 123);
        await settle();
        expect(track().lat[4]).toBeGreaterThan(before);
        expect(track().edit.undo).toBe(2);
    });

    it('gives the map its panning back, and lets go of the pointer, when the trip changes under a drag', async () => {
        const { fake, editing, track, settle } = await setUp();
        const held = new Set<number>();
        Object.assign(fake.container, {
            setPointerCapture: (id: number) => held.add(id),
            hasPointerCapture: (id: number) => held.has(id),
            releasePointerCapture: vi.fn((id: number) => held.delete(id)),
        });
        editing.select(4);
        const start = fake.pixel(track().lon[4]!, track().lat[4]!);
        pointer(fake.container, 'pointerdown', start.x, start.y);
        pointer(fake.container, 'pointermove', start.x + 40, start.y - 20);
        expect(held.has(1)).toBe(true);

        // Ctrl+Z, a queued edit or anything else that changes the trip lands in the middle of the drag.
        await editing.removeSelected();
        await settle();

        expect(fake.enablePan).toHaveBeenCalledOnce();
        expect(held.size).toBe(0);
        // The drag is over: the release afterwards edits nothing, and the point is not moved to where it ended.
        const undoSteps = track().edit.undo;
        pointer(fake.container, 'pointerup', start.x + 40, start.y - 20);
        await settle();
        expect(track().edit.undo).toBe(undoSteps);
        expect(fake.lines().map(({ properties }: any) => properties.kind)).not.toContain('preview');
    });

    it('gives the panning back too when editing is turned off in the middle of a drag', async () => {
        const { fake, editing, track } = await setUp();
        editing.select(4);
        const start = fake.pixel(track().lon[4]!, track().lat[4]!);
        pointer(fake.container, 'pointerdown', start.x, start.y);
        pointer(fake.container, 'pointermove', start.x + 40, start.y);

        editing.toggle();

        expect(fake.enablePan).toHaveBeenCalledOnce();
    });

    it('lets a finger take a point from farther away than a mouse can', async () => {
        const { fake, editing, track } = await setUp();
        editing.select(4);
        const start = fake.pixel(track().lon[4]!, track().lat[4]!);
        const away = (GRAB_PX.mouse + GRAB_PX.touch) / 2;

        pointer(fake.container, 'pointerdown', start.x, start.y + away, { pointerType: 'mouse' });
        pointer(fake.container, 'pointerup', start.x, start.y + away, { pointerType: 'mouse' });
        expect(editing.selected.value).toBeNull();
        fake.disablePan.mockClear();

        pointer(fake.container, 'pointerdown', start.x, start.y + away, { pointerType: 'touch' });
        expect(fake.disablePan).toHaveBeenCalledOnce();
    });

    it('keeps one finger for the map while editing, so the browser does not scroll the page from it', async () => {
        const fake = fakeMap();
        const stack = await openForEditing(rowOfTen(fake));
        installEditLayer(fake.map, stack.track(), stack.editing);
        expect(fake.container.style.touchAction).toBe('');

        stack.editing.toggle();
        expect(fake.container.style.touchAction).toBe('none');

        stack.editing.toggle();
        expect(fake.container.style.touchAction).toBe('');
    });
});

describe('selecting and adding with a click', () => {
    it('selects the point nearest the click, within reach, with the select tool', async () => {
        const { fake, editing, track } = await setUp(MIN_HANDLE_ZOOM - 1);
        const near = fake.pixel(track().lon[7]!, track().lat[7]!);

        pointer(fake.container, 'pointerdown', near.x + 3, near.y + 3);
        pointer(fake.container, 'pointerup', near.x + 3, near.y + 3);

        expect(editing.selected.value).toBe(7);
    });

    it('selects nothing when the click is far from the line', async () => {
        const { fake, editing, track } = await setUp();
        const near = fake.pixel(track().lon[7]!, track().lat[7]!);

        pointer(fake.container, 'pointerdown', near.x, near.y + 120);
        pointer(fake.container, 'pointerup', near.x, near.y + 120);

        expect(editing.selected.value).toBeNull();
    });

    it('adds a point where the click was, on the leg it is near, with the add tool', async () => {
        const { fake, editing, track, settle } = await setUp();
        editing.setTool('add');
        const between = fake.pixel((track().lon[2]! + track().lon[3]!) / 2, track().lat[2]!);

        pointer(fake.container, 'pointerdown', between.x, between.y - 6);
        pointer(fake.container, 'pointerup', between.x, between.y - 6);
        await settle();

        const wanted = fake.place(between.x, between.y - 6);
        expect(track().pointCount).toBe(11);
        expect(track().lon[3]).toBeCloseTo(wanted.lng, 9);
        expect(track().lat[3]).toBeCloseTo(wanted.lat, 9);
        expect(track().marks![3]).toBe(6);
        expect(editing.selected.value).toBe(3);
    });

    it('adds nothing when the click is not near the line, and a drag with the add tool pans the map instead', async () => {
        const { fake, editing, track } = await setUp();
        editing.setTool('add');
        const between = fake.pixel((track().lon[2]! + track().lon[3]!) / 2, track().lat[2]!);

        pointer(fake.container, 'pointerdown', between.x, between.y + 200);
        pointer(fake.container, 'pointerup', between.x, between.y + 200);
        pointer(fake.container, 'pointerdown', between.x, between.y);
        pointer(fake.container, 'pointermove', between.x + 40, between.y);
        pointer(fake.container, 'pointerup', between.x + 40, between.y);

        expect(track().pointCount).toBe(10);
        expect(fake.disablePan).not.toHaveBeenCalled();
    });

    it('draws a point at the click with the draw tool, wherever it is, and the next click goes on from it', async () => {
        const { fake, editing, track, settle } = await setUp();
        editing.setTool('draw');
        const [first, second] = [fake.place(300, 80), fake.place(340, 60)];

        for (const { x, y } of [fake.pixel(first.lng, first.lat), fake.pixel(second.lng, second.lat)]) {
            pointer(fake.container, 'pointerdown', x, y);
            pointer(fake.container, 'pointerup', x, y);
            await settle();
        }

        expect(track().pointCount).toBe(12);
        expect(track().lon[10]).toBeCloseTo(first.lng, 9);
        expect(track().lat[11]).toBeCloseTo(second.lat, 9);
        expect(track().starts).toEqual([0]);
        expect(editing.selected.value).toBe(11);
    });

    it('reserves double click for curve handles and drawing in flat editing only', async () => {
        const { fake, editing, layer } = await setUp();
        expect(fake.disableZoom).toHaveBeenCalledOnce();
        editing.setTool('draw');
        editing.setTool('add');
        expect(fake.enableZoom).not.toHaveBeenCalled();
        editing.toggle();
        expect(fake.enableZoom).toHaveBeenCalledOnce();
        editing.toggle();
        layer.setMode('3d');
        expect(fake.enableZoom).toHaveBeenCalledTimes(2);
        layer.setMode('2d');
        layer.destroy();
        expect(fake.enableZoom).toHaveBeenCalledTimes(3);
    });

    it('does not grab a point with the draw tool: a click on the selected point draws one beside it, and a drag pans the map', async () => {
        const { fake, editing, track, settle } = await setUp();
        editing.setTool('draw');
        editing.select(9);
        const on = fake.pixel(track().lon[9]!, track().lat[9]!);

        pointer(fake.container, 'pointerdown', on.x, on.y);
        expect(fake.disablePan).not.toHaveBeenCalled();
        pointer(fake.container, 'pointerup', on.x, on.y);
        await settle();
        pointer(fake.container, 'pointerdown', 100, 100);
        pointer(fake.container, 'pointermove', 160, 100);
        pointer(fake.container, 'pointerup', 160, 100);

        expect(track().pointCount).toBe(11);
    });

    it('draws with a finger as with a mouse, and draws the first point of a route that has none', async () => {
        const fake = fakeMap();
        const stack = await openDrawn();
        const layer = installEditLayer(fake.map, stack.track(), stack.editing);
        const spot = fake.place(250, 120);

        pointer(fake.container, 'pointerdown', 250, 120, { pointerType: 'touch' });
        pointer(fake.container, 'pointerup', 250, 120, { pointerType: 'touch' });
        await vi.waitFor(() => expect(stack.editing.busy.value).toBe(0));
        layer.setTrack(stack.track());

        expect(stack.track().pointCount).toBe(1);
        expect(stack.track().lon[0]).toBeCloseTo(spot.lng, 9);
        expect(fake.points()).toHaveLength(1);
    });

    it('does nothing at all while editing is off', async () => {
        const { fake, editing, track } = await setUp();
        editing.toggle();
        const near = fake.pixel(track().lon[7]!, track().lat[7]!);

        pointer(fake.container, 'pointerdown', near.x, near.y);
        pointer(fake.container, 'pointerup', near.x, near.y);

        expect(editing.selected.value).toBeNull();
        expect(fake.disablePan).not.toHaveBeenCalled();
    });
});

describe('the 3D view', () => {
    it('shows no handles and takes no pointer, and has them again in 2D', async () => {
        const { fake, layer, editing, track } = await setUp();
        editing.select(4);
        const start = fake.pixel(track().lon[4]!, track().lat[4]!);

        layer.setMode('3d');
        expect(fake.data()!.features).toEqual([]);
        expect(fake.container.style.touchAction).toBe('');
        pointer(fake.container, 'pointerdown', start.x, start.y);
        expect(fake.disablePan).not.toHaveBeenCalled();

        layer.setMode('2d');
        expect(fake.data()!.features.length).toBeGreaterThan(0);
        expect(fake.container.style.touchAction).toBe('none');
    });
});

describe('taking it away', () => {
    it('removes the layers and the source, and every listener', async () => {
        const { fake, layer, editing, track } = await setUp();
        editing.select(4);
        const start = fake.pixel(track().lon[4]!, track().lat[4]!);

        layer.destroy();

        expect(fake.layers.size).toBe(0);
        expect(fake.sources.size).toBe(0);
        expect([...fake.listeners.values()].every((set) => set.size === 0)).toBe(true);
        expect(fake.container.style.touchAction).toBe('');
        pointer(fake.container, 'pointerdown', start.x, start.y);
        expect(fake.disablePan).not.toHaveBeenCalled();
        editing.select(5);
        expect(fake.sources.size).toBe(0);
    });
});
