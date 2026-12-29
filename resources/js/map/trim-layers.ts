// The line that is kept, the cut faint and dashed, and a marker at the new start and end. The recorder keeps the moving
// handle in view. The saved-walk editor previews either a trim or a middle removal and leaves the camera alone.
//
// It draws on any MapLibre map whose style is loaded, and knows only the fixes and the two ends (`components/TrimStrip.vue`
// gives them, `null` for an end that is not cut). The caller takes its own line of the same track off the map while this one
// is on it, or the cut ends would show solid through the dashes. `set` adds whatever is missing, so it also puts the layers
// back on a style that was made again.
//
// Dragging must stay smooth with 20,000 fixes, and MapLibre takes a source's whole data each time: at most `DRAWN_LIMIT` fixes
// are drawn (every n-th, with each segment's ends), the two ends exactly, and no more than once a frame. MapLibre appears
// only as the narrow `TrimMap` below and no runtime code of it is imported, so a test can run this with a fake map.
import type { GeoJSONSourceSpecification, LayerSpecification } from 'maplibre-gl';
import { PANE_MS } from '../motion';
import { animationFrames, perFrame, type FrameClock } from './link';

/** The map's own ids for the cut. */
export const TRIM_SOURCE = 'trip-trim';
const TRIM_CUT_CASING_LAYER = 'trip-trim-cut-casing';
export const TRIM_CUT_LAYER = 'trip-trim-cut';
const TRIM_KEPT_CASING_LAYER = 'trip-trim-kept-casing';
export const TRIM_KEPT_LAYER = 'trip-trim-kept';
export const TRIM_ENDS_LAYER = 'trip-trim-ends';

const LAYERS = [
    TRIM_CUT_CASING_LAYER,
    TRIM_CUT_LAYER,
    TRIM_KEPT_CASING_LAYER,
    TRIM_KEPT_LAYER,
    TRIM_ENDS_LAYER,
] as const;

/** About how many fixes of a long track are drawn. */
export const DRAWN_LIMIT = 4000;
/** How far inside the map, in px, the end being moved is kept when the caller names no panes. */
const MARGIN = 40;

/** A fix as the line needs it. */
export interface TrimPlace {
    lat: number;
    lon: number;
    /** The first fix after a break: no line leads to it. */
    gap?: boolean;
}

/** A recording is an array of fixes. A saved walk already has columns in memory and can lend them without copying. */
type TrimLine =
    | readonly TrimPlace[]
    | {
          length: number;
          lat: Float64Array;
          lon: Float64Array;
          starts: ReadonlySet<number>;
      };

/** A saved walk borrows the route colours and the stacking order from its viewer. */
interface PreviewStyle {
    track?: string;
    ring?: string;
    start?: string;
    end?: string;
    before?: string;
    available(): boolean;
}

/** How much of each side of the map lies under something, in px. */
export interface Padding {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

/** What the layer needs of MapLibre's map: a test gives it a fake. */
export interface TrimMap {
    getSource(id: string): unknown;
    addSource(id: string, source: GeoJSONSourceSpecification): unknown;
    getLayer(id: string): unknown;
    addLayer(layer: LayerSpecification, before?: string): unknown;
    removeLayer(id: string): unknown;
    removeSource(id: string): unknown;
    getContainer(): { clientWidth: number; clientHeight: number };
    project(place: [number, number]): { x: number; y: number };
    easeTo(options: { center: [number, number]; offset: [number, number]; duration: number }): unknown;
}

export interface TrimLayers {
    /** Keeps the inclusive range when trimming, removes the range otherwise. */
    set(from: number | null, to: number | null, trim?: boolean): void;
    destroy(): void;
}

interface Updatable {
    setData(data: GeoJSONSourceSpecification['data']): unknown;
}

type Feature = Extract<GeoJSONSourceSpecification['data'], { type: 'FeatureCollection' }>['features'][number];

/** The fixes that are drawn of a long track, in order: every n-th, and the first and last of each segment. */
export function drawnFixes(places: TrimLine, limit = DRAWN_LIMIT): number[] {
    const every = Math.max(1, Math.ceil(places.length / limit));
    const drawn: number[] = [];
    for (let i = 0; i < places.length; i++) {
        if (i % every === 0 || gap(places, i) || i + 1 === places.length || gap(places, i + 1)) drawn.push(i);
    }
    return drawn;
}

const gap = (places: TrimLine, index: number) => ('starts' in places ? places.starts.has(index) : places[index]!.gap);

const at = (places: TrimLine, index: number): [number, number] =>
    'starts' in places ? [places.lon[index]!, places.lat[index]!] : [places[index]!.lon, places[index]!.lat];

/** The line through the fixes `first..=last`, a list for each segment: the drawn ones and the two ends exactly. */
function lines(places: TrimLine, drawn: readonly number[], first: number, last: number) {
    const found: Array<Array<[number, number]>> = [];
    if (first >= last) return found;
    let line: Array<[number, number]> = [];
    const add = (index: number) => {
        if (gap(places, index) && index > first) {
            if (line.length > 1) found.push(line);
            line = [];
        }
        line.push(at(places, index));
    };
    add(first);
    for (const index of drawn) if (index > first && index < last) add(index);
    add(last);
    if (line.length > 1) found.push(line);
    return found;
}

/** The cut as GeoJSON: the kept line, the cut ends and a point at each new end. */
export function trimData(
    places: TrimLine,
    drawn: readonly number[],
    from: number | null,
    to: number | null,
    trim = true,
): GeoJSONSourceSpecification['data'] {
    const last = places.length - 1;
    const [start, end] = [from ?? 0, to ?? last];
    const line = (part: 'kept' | 'cut', coordinates: Array<Array<[number, number]>>): Feature => ({
        type: 'Feature',
        properties: { part },
        geometry: { type: 'MultiLineString', coordinates },
    });
    const point = (end_: 'from' | 'to', index: number): Feature => ({
        type: 'Feature',
        properties: { part: 'end', end: end_ },
        geometry: { type: 'Point', coordinates: at(places, index) },
    });
    // The faded line reaches the next retained fix so the lines meet. Only the server can decide whether to bridge a cut.
    const left = trim ? start : start - 1;
    const right = trim ? end : end + 1;
    const outside = [...lines(places, drawn, 0, left), ...lines(places, drawn, right, last)];
    const inside = lines(places, drawn, Math.max(0, left), Math.min(last, right));
    const firstKept = trim ? start : start === 0 ? right : 0;
    const lastKept = trim ? end : end === last ? left : last;
    return {
        type: 'FeatureCollection',
        features: [
            line('cut', trim ? outside : inside),
            line('kept', trim ? inside : outside),
            ...(firstKept <= lastKept ? [point('from', firstKept), point('to', lastKept)] : []),
        ],
    };
}

/** A token's colour, else that of the one that every page has (`--track` is the map screen's own). */
function colour(name: string, otherwise = name): string {
    const style = getComputedStyle(document.documentElement);
    return style.getPropertyValue(name).trim() || style.getPropertyValue(otherwise).trim();
}

/** Adds the source and layers, when they are not on the map already, and returns the source. */
function ensure(map: TrimMap, preview?: PreviewStyle): Updatable {
    if (!map.getSource(TRIM_SOURCE)) {
        map.addSource(TRIM_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    }
    const track = preview?.track ?? (preview ? colour('--route') : colour('--track', '--route'));
    const ring = preview?.ring ?? colour('--ring');
    const line = (
        id: string,
        part: 'kept' | 'cut',
        paint: Extract<LayerSpecification, { type: 'line' }>['paint'],
    ): LayerSpecification => ({
        id,
        type: 'line',
        source: TRIM_SOURCE,
        filter: ['==', ['get', 'part'], part],
        layout: { 'line-join': 'round' },
        paint,
    });
    const layers: Record<(typeof LAYERS)[number], () => LayerSpecification> = {
        [TRIM_CUT_CASING_LAYER]: () =>
            line(TRIM_CUT_CASING_LAYER, 'cut', {
                'line-color': ring,
                'line-width': preview ? 4 : 6,
                'line-opacity': preview ? 0.27 : 0.55,
            }),
        [TRIM_CUT_LAYER]: () =>
            line(TRIM_CUT_LAYER, 'cut', {
                'line-color': track,
                'line-width': preview ? 2 : 3,
                'line-opacity': preview ? 0.42 : 0.6,
                'line-dasharray': preview ? [3, 2] : [1.5, 1.5],
            }),
        [TRIM_KEPT_CASING_LAYER]: () => line(TRIM_KEPT_CASING_LAYER, 'kept', { 'line-color': ring, 'line-width': 8 }),
        [TRIM_KEPT_LAYER]: () => line(TRIM_KEPT_LAYER, 'kept', { 'line-color': track, 'line-width': 5 }),
        [TRIM_ENDS_LAYER]: () => ({
            id: TRIM_ENDS_LAYER,
            type: 'circle',
            source: TRIM_SOURCE,
            filter: ['==', ['get', 'part'], 'end'],
            paint: {
                'circle-radius': 7,
                'circle-color': [
                    'match',
                    ['get', 'end'],
                    'from',
                    preview?.start ?? colour('--start', '--route'),
                    preview?.end ?? colour('--record'),
                ],
                'circle-stroke-color': ring,
                'circle-stroke-width': 3,
            },
        }),
    };
    for (const id of LAYERS) if (!map.getLayer(id)) map.addLayer(layers[id](), preview?.before);
    return map.getSource(TRIM_SOURCE) as Updatable;
}

/** Moves the map to `place` when it is outside the part of the map that can be seen. */
function reveal(map: TrimMap, place: [number, number], padding: Padding): void {
    const { clientWidth: width, clientHeight: height } = map.getContainer();
    const { left, right, top, bottom } = padding;
    const { x, y } = map.project(place);
    // A pixel of slack: a fit puts the track's outermost fixes on the very edge, where rounding must not read as outside.
    if (x >= left - 1 && x <= width - right + 1 && y >= top - 1 && y <= height - bottom + 1) return;
    // MapLibre switches the movement off itself for a person who asked for none.
    map.easeTo({ center: place, offset: [(left - right) / 2, (top - bottom) / 2], duration: PANE_MS });
}

/** Draws the whole recording immediately. A saved-walk preview waits for its first range. */
export function installTrimLayers(
    map: TrimMap,
    places: TrimLine,
    {
        room,
        frames = animationFrames,
        preview,
    }: { room?: () => Padding | null; frames?: FrameClock; preview?: PreviewStyle } = {},
): TrimLayers {
    const drawn = drawnFixes(places);
    const edges = { left: MARGIN, top: MARGIN, right: MARGIN, bottom: MARGIN };
    let ends: [number | null, number | null, boolean] = [null, null, true];
    /** The fix of the end moved since the last frame. */
    let moved: number | null = null;

    function draw() {
        if (places.length < 2 || (preview && !preview.available())) return;
        ensure(map, preview).setData(trimData(places, drawn, ...ends));
        if (!preview && moved !== null) reveal(map, at(places, moved), room?.() ?? edges);
        moved = null;
    }

    const later = perFrame<void>(draw, frames);
    let gone = false;
    if (!preview) draw();

    return {
        set(from, to, trim = true) {
            if (gone) return;
            if (from !== ends[0]) moved = from ?? 0;
            else if (to !== ends[1]) moved = to ?? places.length - 1;
            ends = [from, to, trim];
            later.push();
        },
        destroy() {
            gone = true;
            later.cancel();
            if (preview && !preview.available()) return;
            for (const id of LAYERS) if (map.getLayer(id)) map.removeLayer(id);
            if (map.getSource(TRIM_SOURCE)) map.removeSource(TRIM_SOURCE);
        },
    };
}
