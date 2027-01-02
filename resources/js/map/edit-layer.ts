// Editing on the map: the handles of the selected point and its neighbours, the points near enough to
// grab at a high zoom, and the pointer tools (select and drag a point, add a point on the line, draw: add a point at the end
// of the route where the visitor pointed, the one tool that works on a route with no point yet).
//
// What is drawn is small by design. A track can have a hundred thousand points, and a marker for each would
// freeze the page, so only a few are ever on the map: the selected point and the two beside it, and, when
// the view is zoomed in far enough that there are few, the points in view (never more than `MAX_HANDLES`; a
// view with more shows none until it is zoomed further). They are one GeoJSON source and one circle layer.
//
// Only icons use the rendered map for hit testing. For the line, the pointer's place is turned into a
// longitude and latitude once and the trip is scanned in metres (`gpx/hit.ts`), instead of projecting a
// hundred thousand points to the screen. The tools are DOM pointer events on the map's canvas container,
// so a mouse, a pen and a finger all do the same, and a drag keeps its pointer (capture) when it leaves the
// map. Dragging a point moves a preview line, not the trip: the edit is made once, when the pointer is
// released, so a drag is one step of undo and costs one edit however far it goes.
//
// MapLibre appears only as the narrow `EditMap` below, so a test can run all of this with a fake map.
import type { GeoJSONSourceSpecification, LayerSpecification } from 'maplibre-gl';
import { watch } from 'vue';
import { bend, between, controls, legsInView, pathAt, translate, vertex } from './shape';
import type { Editing, Position, StrokeEnd } from '../gpx/editing';
import { metresPerPixel, nearestAmong, nearestLeg, nearestVertex } from '../gpx/hit';
import { MARK_INSERTED, MARK_MOVED, type Track } from '../gpx/track';
import { placeBadge, placeKind } from '../place-icons';
import {
    DRAW_LIMIT,
    EDIT_HANDLES_LAYER,
    EDIT_LEGS_LAYER,
    WAYPOINTS_LAYER,
    WAYPOINTS_SOURCE,
    keptPoints,
} from './trip-layers';

/** The map's own ids for the editing handles. */
export const EDIT_SOURCE = 'trip-edit';
export { EDIT_HANDLES_LAYER, EDIT_LEGS_LAYER };
export const EDIT_PREVIEW_LAYER = 'trip-edit-preview';

/** The most handles drawn for points in view (besides the selected point and its neighbours). */
export const MAX_HANDLES = 300;
/** The zoom from which points in view get a handle: below it a screen holds too many to tell apart. */
export const MIN_HANDLE_ZOOM = 15;
/** How near, in pixels, a pointer must be to a point to take hold of it: a finger is less exact than a mouse. */
export const GRAB_PX = { mouse: 12, pen: 16, touch: 24 } as const;
/** How far a pointer may move, in pixels, and still be a click and not a drag. */
const CLICK_PX = 5;

/** What the editing layer needs of MapLibre's map: a test gives it a fake. */
export interface EditMap {
    getStyle(): unknown;
    queryRenderedFeatures(
        box: [[number, number], [number, number]],
        options: { layers: string[] },
    ): { geometry: GeoJSON.Geometry; id?: number | string }[];
    setFeatureState?(target: { source: string; id: number }, state: { moving: boolean }): unknown;
    touchZoomRotate?: { enable(): void; disable(): void; isEnabled(): boolean };
    getSource(id: string): unknown;
    addSource(id: string, source: GeoJSONSourceSpecification): unknown;
    getLayer(id: string): unknown;
    addLayer(layer: LayerSpecification): unknown;
    moveLayer(id: string): unknown;
    removeLayer(id: string): unknown;
    removeSource(id: string): unknown;
    setLayoutProperty(layer: string, property: string, value: unknown): unknown;
    setPaintProperty(layer: string, property: string, value: [number, number]): unknown;
    project(point: [number, number]): { x: number; y: number };
    getZoom(): number;
    getBounds(): { getWest(): number; getEast(): number; getSouth(): number; getNorth(): number };
    unproject(point: [number, number]): { lng: number; lat: number };
    getCanvasContainer(): HTMLElement;
    dragPan: { enable(): void; disable(): void };
    doubleClickZoom: { enable(): void; disable(): void };
    on(type: 'moveend' | 'zoomend', listener: () => void): unknown;
    off(type: 'moveend' | 'zoomend', listener: () => void): unknown;
}

/** One feature of the handles' GeoJSON. */
type Feature = Extract<GeoJSONSourceSpecification['data'], { type: 'FeatureCollection' }>['features'][number];

/** The source's data, which a real map's source accepts through `setData`. */
interface Updatable {
    setData(data: GeoJSONSourceSpecification['data']): unknown;
}

/** What taking the editing handles away needs. */
export interface EditLayer {
    /** Where a point drawn at the crosshair lands, with the same snap as a press. */
    snap(point: Position): Position;
    /** Keep a new route's stroke below the editable points and dashed preview. */
    raiseHandles(): void;
    /** The trip changed (an edit, an undo): redraw the handles for it. */
    setTrack(track: Track): void;
    /** 2D shows the handles and takes the tools; 3D shows neither (a flat circle on terrain is the wrong place). */
    setMode(mode: '2d' | '3d'): void;
    destroy(): void;
}

/** A drag that is under way: which point, where the pointer started, and whether it has moved enough to count. */
interface Drag {
    kind: 'move' | 'insert' | 'curve' | 'route' | 'place';
    badge?: HTMLCanvasElement;
    indices: number[];
    additive: boolean;
    pointer: number;
    index: number;
    x: number;
    y: number;
    moved: boolean;
    lon: number;
    lat: number;
}

/** A potential click. Freehand resolves its endpoint at press time, even on touch screens. */
interface Press {
    pointer: number;
    x: number;
    y: number;
    end?: number | null;
    place?: number;
}

/** The rectangle stays in screen pixels until release, including on a rotated map. */
interface Box {
    pointer: number;
    x: number;
    y: number;
    left: number;
    top: number;
    additive: boolean;
    element?: HTMLElement;
}

/** Filter by the four corners before projecting. A north-up view needs no per-point projections. */
function boxed(map: EditMap, track: Track, box: Box, event: PointerEvent) {
    const x = event.clientX - box.left,
        y = event.clientY - box.top;
    const left = Math.min(x, box.x),
        right = Math.max(x, box.x);
    const top = Math.min(y, box.y),
        bottom = Math.max(y, box.y);
    const corners = [
        map.unproject([left, top]),
        map.unproject([right, top]),
        map.unproject([right, bottom]),
        map.unproject([left, bottom]),
    ];
    const lons = corners.map((p) => p.lng),
        lats = corners.map((p) => p.lat);
    const west = Math.min(...lons),
        east = Math.max(...lons),
        south = Math.min(...lats),
        north = Math.max(...lats);
    const rotated = lats[0] !== lats[1] || lons[0] !== lons[3];
    const indices: number[] = [];
    for (let i = 0; i < track.pointCount; i++) {
        const lon = track.lon[i]!,
            lat = track.lat[i]!;
        if (lon < west || lon > east || lat < south || lat > north) continue;
        if (rotated) {
            const p = map.project([lon, lat]);
            if (p.x < left || p.x > right || p.y < top || p.y > bottom) continue;
        }
        indices.push(i);
    }
    return indices;
}

type Grip = Position & { role: 'grip' | 'snap'; index: number };

/** The marks of a point as the colour of its handle says: moved or added points are told apart from the recorder's. */
function marked(track: Track, index: number): number {
    const marks = track.marks?.[index] ?? 0;
    return marks & (MARK_MOVED | MARK_INSERTED) ? 1 : 0;
}

/** The indices of the points in view, or none when there are more than `MAX_HANDLES` of them. */
export function pointsInView(
    track: Track,
    bounds: { west: number; east: number; south: number; north: number },
): number[] {
    const found: number[] = [];
    for (let i = 0; i < track.pointCount; i++) {
        const lon = track.lon[i]!;
        const lat = track.lat[i]!;
        if (lon < bounds.west || lon > bounds.east || lat < bounds.south || lat > bounds.north) continue;
        if (found.length === MAX_HANDLES) return [];
        found.push(i);
    }
    return found;
}

const emptyData: GeoJSONSourceSpecification['data'] = { type: 'FeatureCollection', features: [] };

/** Adds the handles' source and layers (when they are not there already) and returns the source. */
function ensure(map: EditMap): Updatable | null {
    if (!map.getSource(EDIT_SOURCE)) {
        // Adding a source while WebGL recovers creates a blank style. onStyleLoad will redraw the handles.
        if (!map.getStyle()) return null;
        map.addSource(EDIT_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    }
    if (!map.getLayer(EDIT_LEGS_LAYER)) {
        map.addLayer({
            id: EDIT_LEGS_LAYER,
            type: 'line',
            source: EDIT_SOURCE,
            filter: ['==', ['get', 'kind'], 'legs'],
            paint: {
                'line-color': '#0f766e',
                'line-width': 3,
                'line-translate-anchor': 'viewport',
                'line-translate-transition': { duration: 0 },
            },
        });
    }
    if (!map.getLayer(EDIT_PREVIEW_LAYER)) {
        map.addLayer({
            id: EDIT_PREVIEW_LAYER,
            type: 'line',
            source: EDIT_SOURCE,
            filter: ['==', ['get', 'kind'], 'preview'],
            paint: { 'line-color': '#d97706', 'line-width': 3, 'line-dasharray': [2, 2] },
        });
    }
    if (!map.getLayer(EDIT_HANDLES_LAYER)) {
        map.addLayer({
            id: EDIT_HANDLES_LAYER,
            type: 'circle',
            source: EDIT_SOURCE,
            filter: ['==', ['geometry-type'], 'Point'],
            paint: {
                'circle-translate-anchor': 'viewport',
                'circle-translate-transition': { duration: 0 },
                'circle-radius': [
                    'match',
                    ['get', 'role'],
                    'selected',
                    9,
                    'neighbour',
                    6,
                    'grip',
                    7,
                    'curve',
                    7,
                    'snap',
                    8,
                    5,
                ],
                'circle-color': [
                    'case',
                    ['==', ['get', 'role'], 'curve'],
                    '#8052b2',
                    ['==', ['get', 'role'], 'snap'],
                    '#d97706',
                    ['==', ['get', 'role'], 'selected'],
                    '#2663df',
                    ['==', ['get', 'marked'], 1],
                    '#d97706',
                    '#ffffff',
                ],
                'circle-stroke-color': [
                    'case',
                    ['==', ['get', 'role'], 'selected'],
                    '#ffffff',
                    ['==', ['get', 'marked'], 1],
                    '#92400e',
                    '#0f766e',
                ],
                'circle-stroke-width': 2,
            },
        });
    }
    return map.getSource(EDIT_SOURCE) as Updatable;
}

/** The handles as GeoJSON: points with a role, and while dragging the line the point would make. */
export function handlesData(
    track: Track,
    selected: number | null,
    inView: readonly number[],
    drag: Drag | null,
    group: number[] = [],
    curve = false,
    grip: Grip | null = null,
    connect = false,
): Extract<GeoJSONSourceSpecification['data'], { type: 'FeatureCollection' }> {
    const roles = new Map<number, 'selected' | 'neighbour' | 'view'>();
    for (const i of inView) roles.set(i, 'view');
    if (selected !== null && selected < track.pointCount) {
        for (const i of [selected - 1, selected + 1]) {
            // A neighbour across a break is no neighbour: the line does not join them.
            const joined = i >= 0 && i < track.pointCount && !track.starts.includes(Math.max(i, selected));
            if (joined) roles.set(i, 'neighbour');
        }
        roles.set(selected, 'selected');
    }
    for (const index of group) if (index < track.pointCount) roles.set(index, 'selected');
    const features: Feature[] = [];
    const xy = (p: Position) => [p.lon, p.lat];
    function point(p: Position, role: string, index: number, mark = 0) {
        features.push({
            type: 'Feature',
            properties: { index, role, marked: mark },
            geometry: { type: 'Point', coordinates: xy(p) },
        });
    }
    function line(points: Position[], kind = 'preview') {
        if (points.length > 1)
            features.push({
                type: 'Feature',
                properties: { kind },
                geometry: { type: 'LineString', coordinates: points.map(xy) },
            });
    }
    const moved = new Map<number, Position>();
    const sampled = drag && drag.indices.length > MAX_HANDLES + 1 && selected !== null;
    if (drag?.moved && drag.kind === 'move') {
        const indices = sampled ? [selected, ...group] : drag.indices;
        const next = translate(track, indices, drag.index, drag);
        indices.forEach((index, i) => moved.set(index, next[i]!));
    }
    const at = (i: number) => moved.get(i) ?? vertex(track, i);
    if (connect && !drag && selected !== null && group.length === 1 && roles.has(selected) && roles.has(group[0]!))
        line([at(selected), at(group[0]!)]);
    for (const [index, role] of roles) point(at(index), role, index, marked(track, index));
    // A line through sampled handles would draw false edges to the skipped points.
    if (sampled && moved.size) return { type: 'FeatureCollection', features };
    const joined = (i: number) => i >= 0 && i + 1 < track.pointCount && !track.starts.includes(i + 1);
    if (drag?.moved && drag.kind !== 'move') {
        const i = drag.index;
        const inside = drag.kind === 'curve' ? bend(track, i, drag) : [drag];
        line([at(i), ...inside, at(i + 1)]);
        point(drag, drag.kind === 'curve' ? 'curve' : 'grip', i);
    } else {
        const anchors = moved.size
            ? [...moved.keys()]
            : selected !== null && selected < track.pointCount
              ? [selected]
              : [];
        for (const i of anchors) {
            const local: Position[] = [];
            if (joined(i - 1) && !moved.has(i - 1)) local.push(at(i - 1));
            local.push(at(i));
            if (joined(i)) local.push(at(i + 1));
            line(local, moved.size ? 'preview' : 'legs');
        }
        if (curve && selected !== null && !moved.size)
            for (const p of controls(track, selected)) point(p, 'curve', p.index);
        if (grip && !drag) point(grip, grip.role, grip.index);
    }
    return { type: 'FeatureCollection', features };
}

/** The route preview uses the same drawing budget as the map. Keep gaps and isolated points. */
function routePreview(track: Track, part: number | null): GeoJSON.FeatureCollection {
    const every = Math.max(1, Math.ceil(track.pointCount / DRAW_LIMIT));
    const features: Feature[] = [];
    for (const [i, start] of track.starts.entries()) {
        if (part !== null && i !== part) continue;
        const end = track.starts[i + 1] ?? track.pointCount;
        if (end <= start) continue;
        const xy = (at: number) => [track.lon[at]!, track.lat[at]!];
        if (end > start + 1)
            features.push({
                type: 'Feature',
                properties: { kind: 'legs' },
                geometry: {
                    type: 'LineString',
                    coordinates: keptPoints(track, start, end, every).map(xy),
                },
            });
        for (const at of end > start + 1 ? [start, end - 1] : [start])
            features.push({
                type: 'Feature',
                properties: { role: 'grip' },
                geometry: { type: 'Point', coordinates: xy(at) },
            });
    }
    return { type: 'FeatureCollection', features };
}

/**
 * Puts the editing handles and tools on `map` for `track`, tied to `editing`. Nothing is drawn or listened
 * to while editing is off.
 */
export function installEditLayer(map: EditMap, track: Track, editing: Editing): EditLayer {
    let current = track;
    let flat = true;
    let drag: Drag | null = null;
    let box: Box | null = null;
    let panning = false;
    let press: Press | null = null;
    /** The points a handle is drawn for: what a pointer can take hold of. */
    let grabbable: number[] = [];
    let visible: number[] | undefined;
    let sampledGroup: number[] | undefined;
    let shown: number[] = [];
    let legs: number[] | undefined;
    let grip: Grip | null = null;
    let lastEvent: PointerEvent | null = null;
    let touchWasOn = false;
    let ink: ReturnType<typeof import('./freehand').startInk> | undefined;
    let joinTarget: number | null = null;
    let ends: number[] | undefined;
    let inkGeneration = 0;
    const container = map.getCanvasContainer();

    // A place being put down and the Trim tool have the map to themselves.
    // The hand still lets MapLibre pan from anywhere, including a place icon.
    const placing = () => editing.placing?.value || editing.trimming?.value;
    const ready = () => editing.on.value && !placing() && flat;
    const active = () => ready() && editing.tool.value !== 'pan';
    // Finishing a stroke selects its last sample in the inspector. Only a click marks a join.
    const markedPoint = () => (editing.tool.value === 'freehand' ? editing.joinFrom.value : editing.selected.value);
    let previewed: Track | null = null;
    let previewPart: number | null = null;
    let offset: [number, number] = [0, 0];

    // A pointer move only changes two paint properties. Project the actual samples once, at release.
    function shiftPreview(x: number, y: number) {
        if (offset[0] === x && offset[1] === y) return;
        offset = [x, y];
        if (map.getLayer(EDIT_LEGS_LAYER)) map.setPaintProperty(EDIT_LEGS_LAYER, 'line-translate', offset);
        if (map.getLayer(EDIT_HANDLES_LAYER)) map.setPaintProperty(EDIT_HANDLES_LAYER, 'circle-translate', offset);
    }

    function draw() {
        const moving = active() && editing.tool.value === 'translate';
        const whole = moving && !editing.recorded;
        container.toggleAttribute('data-move-route', moving);
        container.toggleAttribute(
            'data-place-point',
            active() && (editing.tool.value === 'draw' || editing.tool.value === 'add'),
        );
        container.toggleAttribute('data-draw-point', active() && editing.tool.value === 'draw');
        if (!whole || current !== previewed || previewPart !== editing.routePart.value || !map.getSource(EDIT_SOURCE)) {
            previewed = null;
            shiftPreview(0, 0);
        }
        if (!active() || (moving && editing.recorded)) {
            grabbable = [];
            if (map.getSource(EDIT_SOURCE)) (map.getSource(EDIT_SOURCE) as Updatable).setData(emptyData);
            return;
        }
        const source = ensure(map);
        if (!source) return;
        if (whole) {
            previewPart = editing.routePart.value;
            if (!previewed) source.setData(routePreview(current, previewPart));
            previewed = current;
            return;
        }
        // The viewport and track stay fixed through a drag. A pointer move need only draw the few visible handles.
        visible ??= visibleHandles();
        const selected = markedPoint();
        if (editing.joinFrom.value === null) joinTarget = null;
        grabbable = [...visible];
        if (selected !== null && selected < current.pointCount) {
            grabbable.push(selected);
            if (selected > 0 && !current.starts.includes(selected)) grabbable.push(selected - 1);
            if (selected + 1 < current.pointCount && !current.starts.includes(selected + 1))
                grabbable.push(selected + 1);
        }
        // Large selections still act on every point. Keep the GeoJSON preview bounded like the visible handles.
        const group = editing.group.value;
        if (sampledGroup !== group) {
            sampledGroup = group;
            const stride = Math.ceil(group.length / MAX_HANDLES);
            shown = stride > 1 ? group.filter((_, i) => i % stride === 0) : group;
        }
        for (const i of shown) if (i < current.pointCount) grabbable.push(i);
        source.setData(
            handlesData(
                current,
                selected,
                visible,
                drag,
                joinTarget === null ? shown : [joinTarget],
                editing.curve.value,
                grip,
                joinTarget !== null || editing.connection.value === 'join',
            ),
        );
    }

    function visibleHandles() {
        if (!current.edit.drawn && map.getZoom() < MIN_HANDLE_ZOOM) return [];
        const bounds = map.getBounds();
        return pointsInView(current, {
            west: bounds.getWest(),
            east: bounds.getEast(),
            south: bounds.getSouth(),
            north: bounds.getNorth(),
        });
    }

    function refresh() {
        ink?.hide();
        joinTarget = null;
        visible = undefined;
        legs = undefined;
        grip = null;
        draw();
    }

    /** The place under the pointer, and how many metres a pixel is there. */
    function place(event: MouseEvent, constrain = false) {
        const box = container.getBoundingClientRect();
        let x = event.clientX,
            y = event.clientY;
        if (constrain && drag) {
            if (Math.abs(x - drag.x) > Math.abs(y - drag.y)) y = drag.y;
            else x = drag.x;
        }
        x -= box.left;
        y -= box.top;
        const { lng, lat } = map.unproject([x, y]);
        return { x, y, lon: lng, lat, metresPerPixel: metresPerPixel(map.getZoom(), lat) };
    }

    const grabPx = (event: PointerEvent) =>
        GRAB_PX[event.pointerType === 'touch' ? 'touch' : event.pointerType === 'pen' ? 'pen' : 'mouse'];

    /** Test only the two ends of each stroke, even when the map omits intermediate handles at this zoom. */
    function endpointAt(event: PointerEvent, joining = false): StrokeEnd | undefined {
        if (!current.pointCount || (joining && current.starts.length < 2)) return;
        ends ??= current.starts.flatMap((start, i) => {
            const end = (current.starts[i + 1] ?? current.pointCount) - 1;
            return end === start ? [start] : [start, end];
        });
        const p = place(event);
        const hit = nearestAmong(current, ends, p.lon, p.lat, grabPx(event) * p.metresPerPixel);
        if (hit) return { index: hit.index, ...vertex(current, hit.index) };
    }

    /** Both the rectangle and point tools own the pointer until release or cancellation. */
    function capture(event: PointerEvent) {
        touchWasOn = map.touchZoomRotate?.isEnabled() ?? false;
        if (touchWasOn) map.touchZoomRotate?.disable();
        map.dragPan.disable();
        container.setPointerCapture?.(event.pointerId);
        editing.cancelDrag.value = abandon;
        event.preventDefault();
    }

    /** Release capture and restore panning even if the track or tool changed mid-drag. */
    function dropDrag(keepPreview = false) {
        const pointer = drag?.pointer ?? box?.pointer;
        if (pointer === undefined) return;
        if (drag?.kind === 'route' && !keepPreview) shiftPreview(0, 0);
        if (drag?.badge) {
            drag.badge.remove();
            if (map.getSource(WAYPOINTS_SOURCE))
                map.setFeatureState?.({ source: WAYPOINTS_SOURCE, id: drag.index }, { moving: false });
        }
        box?.element?.remove();
        box = null;
        drag = null;
        editing.cancelDrag.value = null;
        lastEvent = null;
        if (touchWasOn) map.touchZoomRotate?.enable();
        map.dragPan.enable();
        if (container.hasPointerCapture?.(pointer)) container.releasePointerCapture(pointer);
    }

    /** Hit-test the same small set that was drawn. Hidden points remain selectable by click. */
    function target(where: ReturnType<typeof place>, radius: number) {
        const tolerance = radius * where.metresPerPixel;
        const selected = editing.selected.value;
        if (editing.curve.value && selected !== null) {
            const cosine = Math.cos((where.lat * Math.PI) / 180);
            const handle = controls(current, selected).find(
                (p) => Math.hypot((p.lon - where.lon) * cosine, p.lat - where.lat) * 111_320 <= tolerance,
            );
            if (handle) return { ...handle, kind: 'curve' as const };
        }
        const near = nearestAmong(current, grabbable, where.lon, where.lat, tolerance);
        if (near) return { kind: 'move' as const, index: near.index, ...vertex(current, near.index) };
        // There is no time or sensor sample for an inserted point on a recording.
        if (editing.recorded) return null;
        const hit = between(current, (legs ??= legsInView(current, map)), where, tolerance);
        return hit ? { ...hit, kind: 'insert' as const } : null;
    }

    /** Find the closest visible icon. Use its file index even when names or coordinates coincide. */
    function placeHit({ x, y }: { x: number; y: number }, radius: number) {
        if (!current.waypoints.length || !map.getLayer(WAYPOINTS_LAYER)) return null;
        const pad = Math.max(1, radius - 16);
        // MapLibre's symbol index can lag a phone layout change. Project small sets directly,
        // but keep the spatial lookup for files with thousands of waypoints.
        const hits =
            current.waypoints.length <= MAX_HANDLES
                ? current.waypoints.keys()
                : map
                      .queryRenderedFeatures(
                          [
                              [x - pad, y - pad],
                              [x + pad, y + pad],
                          ],
                          { layers: [WAYPOINTS_LAYER] },
                      )
                      .map((hit) => hit.id);
        let best = Math.max(radius, 16) + 1;
        let match = null;
        for (const id of hits) {
            if (typeof id !== 'number') continue;
            const point = current.waypoints[id];
            if (!point) continue;
            const at = map.project([point.lon, point.lat]);
            const distance = Math.hypot(at.x - x, at.y - y);
            if (distance >= best) continue;
            best = distance;
            match = { kind: 'place' as const, index: id, lon: point.lon, lat: point.lat };
        }
        return match;
    }

    /** Shift one small canvas, leaving the source and all other markers alone until release. */
    function shiftPlace(d: Drag, x: number, y: number) {
        if (!d.badge) {
            const badge = placeBadge(placeKind(current.waypoints[d.index]!.sym));
            if (!badge) return;
            const origin = map.project([d.lon, d.lat]);
            d.badge = badge.canvas;
            d.badge.className = 'moving-place';
            d.badge.style.left = origin.x - 16 + 'px';
            d.badge.style.top = origin.y - 16 + 'px';
            container.append(d.badge);
            map.setFeatureState?.({ source: WAYPOINTS_SOURCE, id: d.index }, { moving: true });
        }
        d.badge.style.translate = x + 'px ' + y + 'px';
    }

    /** Match a leg or an isolated point, respecting the empty space between different routes. */
    function routeHit(where: ReturnType<typeof place>, radius: number) {
        const reach = radius * where.metresPerPixel;
        return nearestLeg(current, where.lon, where.lat, reach) ?? nearestVertex(current, where.lon, where.lat, reach);
    }

    function selectRoute(index: number) {
        let part = current.starts.length - 1;
        while (part > 0 && current.starts[part]! > index) part--;
        editing.routePart.value = part;
    }

    function contextMenu(event: MouseEvent) {
        if (!active() || editing.recorded || editing.tool.value !== 'translate' || editing.busy.value || drag) return;
        const hit = routeHit(place(event), GRAB_PX.mouse);
        if (!hit) return;
        event.preventDefault();
        event.stopPropagation();
        selectRoute(hit.index);
        editing.routeMenu.value = { x: event.clientX, y: event.clientY };
    }

    function down(event: PointerEvent) {
        if (!ready() || drag || box || (event.pointerType === 'mouse' && event.button !== 0)) return;
        press = null;
        if (event.isPrimary === false) return;
        const tool = editing.tool.value;
        if (tool === 'pan' && (!current.waypoints.length || !editing.editPlace.value)) return;
        if (tool === 'freehand') {
            if (ink) press = { pointer: event.pointerId, x: event.clientX, y: event.clientY, end: ink.press(event) };
            return;
        }
        if (tool === 'select' && panning) return;
        const where = place(event);
        const radius = grabPx(event);
        const additive = event.shiftKey || event.ctrlKey || event.metaKey;
        // Leave the pointer uncaptured so a drag from an icon can still pan.
        if (tool === 'pan' || (tool === 'select' && !editing.grouping.value && !additive)) {
            const icon = editing.editPlace.value && placeHit(where, radius);
            if (icon) press = { pointer: event.pointerId, x: event.clientX, y: event.clientY, place: icon.index };
            if (icon || tool === 'pan') return;
        }
        let hit: (Position & { kind: Drag['kind']; index: number }) | null = null;
        if (tool === 'select') {
            // Group and cut gestures keep their box selection even when started on a walk handle.
            if (
                !editing.recorded ||
                !(additive || editing.grouping.value || editing.correction?.value || editing.busy.value)
            )
                hit = target(where, radius);
            if (
                !hit &&
                current.pointCount &&
                !editing.busy.value &&
                (event.pointerType !== 'touch' || editing.grouping.value)
            ) {
                const { left, top } = container.getBoundingClientRect();
                box = {
                    pointer: event.pointerId,
                    x: where.x,
                    y: where.y,
                    left,
                    top,
                    additive,
                };
                grip = null;
                capture(event);
                return;
            }
        }
        if (tool === 'translate' && !editing.busy.value) {
            hit = placeHit(where, radius);
            if (!hit && !editing.recorded && current.pointCount) {
                const near = routeHit(where, radius);
                if (near && editing.routePart.value !== null) selectRoute(near.index);
                if (near) hit = { kind: 'route', index: near.index, lon: where.lon, lat: where.lat };
            }
        }
        if (!hit) {
            press = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
            return;
        }
        const selected = editing.selected.value;
        const group = selected === null ? [] : [selected, ...editing.group.value];
        grip = null;
        drag = {
            ...hit,
            pointer: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            moved: false,
            indices: !editing.recorded && group.includes(hit.index) ? group : [hit.index],
            additive: additive || editing.grouping.value,
        };
        capture(event);
    }

    /** Preserve the grab offset, including when Shift locks the movement to one axis. */
    function displacement(d: Drag, event: PointerEvent, shift: boolean) {
        let x = event.clientX - d.x,
            y = event.clientY - d.y;
        if (shift) {
            if (Math.abs(x) > Math.abs(y)) y = 0;
            else x = 0;
        }
        return { x, y };
    }

    function preview(event: PointerEvent, shift = event.shiftKey, alt = event.altKey) {
        if (!active() || press || (editing.recorded && !drag)) return;
        if (editing.tool.value === 'freehand') {
            if (event.buttons) ink?.drag(event, alt);
            else {
                const end = ink?.hover(event, alt);
                const next = end && editing.canJoin(end.index) ? end.index : null;
                if (joinTarget !== next) {
                    joinTarget = next;
                    draw();
                }
            }
            return;
        }
        if (drag && event.pointerId !== drag.pointer) return;
        if (drag && !drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= CLICK_PX) return;
        if (editing.tool.value === 'translate') {
            if (drag) {
                drag.moved = true;
                const { x, y } = displacement(drag, event, shift);
                if (drag.kind === 'place') shiftPlace(drag, x, y);
                else shiftPreview(x, y);
            }
            return;
        }
        const where = place(event, shift);
        const snap = editing.snapping.value && !alt && !(shift && drag) ? pathAt(map, where.x, where.y, where) : null;
        if (drag) {
            drag.moved = true;
            drag.lon = (snap ?? where).lon;
            drag.lat = (snap ?? where).lat;
        } else {
            let next: Grip | null = null;
            if (editing.tool.value === 'select') {
                const hit = target(where, grabPx(event));
                if (hit?.kind === 'insert') next = { ...hit, role: 'grip' };
            } else if (snap) next = { ...snap, index: -1, role: 'snap' };
            if (grip?.index === next?.index && grip?.lon === next?.lon && grip?.lat === next?.lat) return;
            grip = next;
        }
        draw();
    }

    function moveTo(event: PointerEvent) {
        if (box) {
            if (box.pointer !== event.pointerId) return;
            const x = event.clientX - box.left,
                y = event.clientY - box.top;
            if (!box.element) {
                if (Math.hypot(x - box.x, y - box.y) <= CLICK_PX) return;
                box.element = document.createElement('div');
                box.element.className = 'selection-box';
                container.append(box.element);
            }
            const style = box.element.style;
            style.left = Math.min(x, box.x) + 'px';
            style.top = Math.min(y, box.y) + 'px';
            style.width = Math.abs(x - box.x) + 'px';
            style.height = Math.abs(y - box.y) + 'px';
            return;
        }
        // Returning to the press location after a stroke or pan must never count as a tap.
        if (
            (press?.end !== undefined || press?.place !== undefined) &&
            press.pointer === event.pointerId &&
            Math.hypot(event.clientX - press.x, event.clientY - press.y) > CLICK_PX
        ) {
            press = null;
            if (editing.joinFrom.value !== null) void editing.pickEnd(null);
        }
        if (!active() || (!drag && !ink && event.pointerType === 'touch')) return;
        lastEvent = event;
        preview(event);
    }

    function finish(event: PointerEvent) {
        if (box && event.pointerId === box.pointer) {
            const done = box;
            dropDrag();
            if (done.element) {
                editing.selectPoints(boxed(map, current, done, event), done.additive);
                return;
            }
            // A click can still pick a single sample below the zoom at which handles appear.
            press = { pointer: event.pointerId, x: done.left + done.x, y: done.top + done.y };
        }
        if (drag && event.pointerId === drag.pointer) {
            const done = drag;
            if (done.kind === 'place') {
                const { x: dx, y: dy } = displacement(done, event, event.shiftKey);
                dropDrag();
                if (done.moved && (dx || dy)) {
                    const origin = map.project([done.lon, done.lat]);
                    const at = map.unproject([origin.x + dx, origin.y + dy]);
                    void editing.movePlace(done.index, { lon: at.lng, lat: at.lat });
                } else if (!done.moved && Math.hypot(dx, dy) <= CLICK_PX) editing.editPlace.value?.(done.index);
                return;
            }
            if (done.kind === 'route') {
                const [dx, dy] = offset;
                dropDrag(true);
                if (!done.moved) selectRoute(done.index);
                if (!dx && !dy) return;
                const original = current;
                void editing
                    .moveRoute((lon, lat) => {
                        const p = map.project([lon, lat]);
                        const moved = map.unproject([p.x + dx, p.y + dy]);
                        return { lon: moved.lng, lat: moved.lat };
                    })
                    .finally(() => {
                        if (current === original && !drag) shiftPreview(0, 0);
                    });
                return;
            }
            dropDrag();
            if (done.moved) {
                if (done.kind === 'insert') void editing.insertAt(done.index, done.lon, done.lat);
                else if (done.kind === 'curve') void editing.reshape(bend(current, done.index, done), done.index);
                else if (done.indices.length > 1)
                    void editing.reshape(translate(current, done.indices, done.index, done), done.indices);
                else void editing.move(done.index, done.lon, done.lat);
            } else if (done.kind === 'insert') grip = { index: done.index, lon: done.lon, lat: done.lat, role: 'grip' };
            else if (done.kind === 'move') {
                if (done.additive) editing.togglePoint(done.index);
                else editing.select(done.index);
            }
            draw();
            return;
        }
        if (!press || event.pointerId !== press.pointer) return;
        const began = press;
        press = null;
        if (!ready() || Math.hypot(event.clientX - began.x, event.clientY - began.y) > CLICK_PX) return;
        if (began.place !== undefined) {
            editing.editPlace.value?.(began.place);
            return;
        }
        if (began.end !== undefined) {
            ink?.hide();
            joinTarget = null;
            void editing.pickEnd(began.end);
            return;
        }
        const where = place(event);
        const tolerance = grabPx(event) * where.metresPerPixel;
        if (editing.tool.value === 'select') {
            const near = nearestVertex(current, where.lon, where.lat, tolerance);
            if (near) {
                if (event.shiftKey || event.ctrlKey || event.metaKey || editing.grouping.value)
                    editing.togglePoint(near.index);
                else editing.select(near.index);
            } else if (!event.ctrlKey && !event.metaKey && !editing.grouping.value) editing.select(null);
            return;
        }
        const { lon, lat } = snapPoint(where, event.altKey, where);
        if (editing.tool.value === 'draw') void editing.drawAt(lon, lat);
        else if (editing.tool.value === 'add') {
            const leg = nearestLeg(current, where.lon, where.lat, tolerance);
            if (leg) void editing.insertAt(leg.index, lon, lat);
        }
    }

    function snapPoint(point: Position, bypass = false, pixel?: { x: number; y: number }) {
        if (!editing.snapping.value || bypass) return point;
        const { x, y } = pixel ?? map.project([point.lon, point.lat]);
        return pathAt(map, x, y, point) ?? point;
    }

    function abandon() {
        press = null;
        grip = null;
        lastEvent = null;
        dropDrag();
        draw();
    }
    function cancel(event: PointerEvent) {
        // Terra listens for pointerup only. Drop an interrupted stroke before the next press can inherit it.
        if (ink) syncInk();
        if (event.pointerId === drag?.pointer || event.pointerId === box?.pointer || event.pointerId === press?.pointer)
            abandon();
    }
    function leave() {
        if (ink) {
            ink.hide();
            lastEvent = null;
            if (joinTarget !== null) {
                joinTarget = null;
                draw();
            }
        }
        if (!drag && grip) {
            grip = null;
            lastEvent = null;
            draw();
        }
    }
    function doubleClick(event: MouseEvent) {
        if (!active() || editing.recorded || editing.tool.value !== 'select' || editing.grouping.value) return;
        const p = place(event);
        const hit = nearestVertex(current, p.lon, p.lat, GRAB_PX.mouse * p.metresPerPixel);
        if (!hit) return;
        event.preventDefault();
        editing.select(hit.index);
        editing.curve.value = true;
    }
    function stopPan() {
        panning = false;
    }
    function key(event: KeyboardEvent) {
        if (event.key === ' ' && event.type === 'keyup') stopPan();
        if (
            !active() ||
            (event.target instanceof Element &&
                event.target.closest('dialog, input, textarea, select, [contenteditable]'))
        )
            return;
        if (editing.tool.value === 'select' && event.type === 'keydown' && !drag && !box) {
            // TripMap prevents Space from playing the walk while editing.
            if (event.key === ' ') panning = true;
            if (
                !event.defaultPrevented &&
                (event.key === 'Delete' || event.key === 'Backspace') &&
                !document.querySelector('dialog[open]')
            )
                editing.pointKey(event);
        }
        // The keyboard draws where the cross is, as a press draws under the pointer.
        const onMap = event.target instanceof HTMLCanvasElement && container.contains(event.target);
        if (event.key === 'Enter' && event.type === 'keydown' && onMap) {
            if (editing.tool.value !== 'draw' || event.repeat || event.defaultPrevented) return;
            event.preventDefault();
            void editing.drawAtCentre(event.altKey);
        } else if (event.key === 'Escape' && event.type === 'keydown') {
            if (drag || box || press) abandon();
            else if (editing.recorded && editing.selected.value !== null) editing.select(null);
            else if (editing.joinFrom.value !== null) void editing.pickEnd(null);
            else if (editing.tool.value === 'freehand' || editing.tool.value === 'translate') editing.setTool('select');
            else if (editing.group.value.length) {
                editing.select(null);
                editing.grouping.value = false;
            } else if (editing.curve.value || editing.grouping.value) editing.setTool('select');
            else if (grip) abandon();
            else return;
            event.preventDefault();
        } else if (lastEvent && (event.key === 'Alt' || event.key === 'Shift'))
            preview(lastEvent, event.shiftKey, event.altKey);
    }
    function wheel(event: WheelEvent) {
        if (drag || box) event.preventDefault();
    }
    function syncInk() {
        const generation = ++inkGeneration;
        joinTarget = null;
        ink?.stop();
        ink = undefined;
        editing.inkReady.value = false;
        if (active() && editing.tool.value === 'freehand') {
            void import('./freehand')
                .then(({ startInk }) => {
                    if (generation === inkGeneration) {
                        ink = startInk(map, editing, syncInk, endpointAt);
                        editing.inkReady.value = true;
                    }
                })
                .catch(() => {
                    if (generation === inkGeneration) editing.toolFailed();
                });
        }
    }

    container.addEventListener('pointerdown', down);
    container.addEventListener('contextmenu', contextMenu, true);
    container.addEventListener('pointermove', moveTo);
    container.addEventListener('pointerup', finish);
    container.addEventListener('pointercancel', cancel);
    map.on('moveend', refresh);
    map.on('zoomend', refresh);
    container.addEventListener('pointerleave', leave);
    container.addEventListener('dblclick', doubleClick);
    container.addEventListener('wheel', wheel, { passive: false, capture: true });
    window.addEventListener('keydown', key);
    window.addEventListener('keyup', key);
    window.addEventListener('blur', stopPan);
    // A double-click belongs to the selected point, or to the two positions being drawn.
    let zoomOff = false;
    function syncDoubleClickZoom() {
        const wanted = active() && !editing.recorded;
        if (wanted === zoomOff) return;
        zoomOff = wanted;
        if (wanted) map.doubleClickZoom.disable();
        else map.doubleClickZoom.enable();
    }

    // One finger on the map edits while editing is on (the page scrolls from outside it): the browser must
    // not take the touch for scrolling.
    const stopWatching = watch(
        [
            editing.on,
            markedPoint,
            editing.tool,
            editing.curve,
            editing.group,
            editing.snapping,
            editing.routePart,
            placing,
        ],
        () => {
            container.style.touchAction = active() ? 'none' : '';
            if (!active()) dropDrag();
            syncDoubleClickZoom();
            draw();
        },
        { flush: 'sync' },
    );
    const stopMode = watch(
        [editing.on, editing.tool, placing],
        () => {
            stopPan();
            abandon();
            syncInk();
        },
        { flush: 'sync' },
    );
    syncDoubleClickZoom();
    syncInk();
    draw();

    return {
        snap: snapPoint,
        raiseHandles() {
            for (const id of [EDIT_PREVIEW_LAYER, EDIT_HANDLES_LAYER]) if (map.getLayer(id)) map.moveLayer(id);
        },
        setTrack(next) {
            if (box && current !== next) dropDrag();
            if (press?.place !== undefined && current !== next) press = null;
            // A preceding move can finish while the next point is held. Release only if its target changed.
            if (
                drag &&
                (drag.kind === 'place' ||
                    drag.kind === 'route' ||
                    next.pointCount !== current.pointCount ||
                    (drag.kind === 'move' ? drag.indices : [drag.index, drag.index + 1]).some(
                        (i) => next.lon[i] !== current.lon[i] || next.lat[i] !== current.lat[i],
                    ) ||
                    next.starts.length !== current.starts.length ||
                    next.starts.some((start, i) => start !== current.starts[i]))
            )
                dropDrag();
            ends = undefined;
            current = next;
            refresh();
        },
        setMode(mode) {
            const changed = flat !== (mode === '2d');
            flat = mode === '2d';
            if (changed) syncInk();
            container.style.touchAction = active() ? 'none' : '';
            if (!active()) dropDrag();
            syncDoubleClickZoom();
            draw();
        },
        destroy() {
            stopWatching();
            stopMode();
            inkGeneration++;
            ink?.stop();
            container.removeEventListener('pointerleave', leave);
            container.removeEventListener('dblclick', doubleClick);
            container.removeEventListener('wheel', wheel, true);
            window.removeEventListener('keydown', key);
            window.removeEventListener('keyup', key);
            window.removeEventListener('blur', stopPan);
            dropDrag();
            if (zoomOff) map.doubleClickZoom.enable();
            zoomOff = false;
            container.removeEventListener('pointerdown', down);
            container.removeEventListener('contextmenu', contextMenu, true);
            container.removeEventListener('pointermove', moveTo);
            container.removeEventListener('pointerup', finish);
            container.removeEventListener('pointercancel', cancel);
            map.off('moveend', refresh);
            map.off('zoomend', refresh);
            container.style.touchAction = '';
            container.removeAttribute('data-move-route');
            container.removeAttribute('data-place-point');
            container.removeAttribute('data-draw-point');
            if (map.getLayer(EDIT_HANDLES_LAYER)) map.removeLayer(EDIT_HANDLES_LAYER);
            for (const id of [EDIT_PREVIEW_LAYER, EDIT_LEGS_LAYER]) if (map.getLayer(id)) map.removeLayer(id);
            if (map.getSource(EDIT_SOURCE)) map.removeSource(EDIT_SOURCE);
        },
    };
}
