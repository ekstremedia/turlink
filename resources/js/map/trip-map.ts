// The trip on TurLink's map: kart3d's route viewer over our own vector style, with the graph's
// cursor tied to its playback.
//
// This is the wiring, kept free of MapLibre so that a test can run it with a fake viewer and a
// fake map: `engine.ts` supplies the real viewer, and `index.ts` is the lazily loaded entry that
// puts the two together. What is decided here:
//   - the route kart3d draws is built from the core's columns: the track's own segments (or, for a file
//     with no track, its planned routes), so a gap between two segments is a gap (kart3d draws no line
//     across it and its camera does not fly across it);
//   - what kart3d does not draw is added beside it (`places.ts`): waypoints as markers, and the planned
//     routes of a file that also has a track as dashed lines. A file of waypoints only has no route, so
//     the camera is moved to them here;
//   - the style is added through kart3d's `onStyleLoad`, never `setStyle` (which would wipe the
//     route and the terrain), under kart3d's hidden placeholder basemap so the route stays on top;
//   - kart3d draws its own hillshade in 3D, so the style's is shown in 2D only;
//   - on a phone's map kart3d's line of credits gives way to a button that shows them;
//   - a route to draw starts where the visitor is, if the device may say, and a button goes there on any trip (`here.ts`);
//   - the page is told what it needs to say to the visitor (no 3D, low detail outside Norway, no position found).
import { routeLength } from 'kart3d/route';
import type { RouteDocument, RouteViewer, RouteViewerOptions, Strings } from 'kart3d/route';
import type { IControl, LayerSpecification, Map as MapLibreMap, MapMouseEvent, SourceSpecification } from 'maplibre-gl';
import type { TripCursor } from '../gpx/cursor';
import type { Editing, Position } from '../gpx/editing';
import type { Playback } from '../gpx/playback';
import type { Suggestion, Track } from '../gpx/track';
import { linkPhone } from './trip-phone';
import { contourLayers, contourSource, CONTOUR_LINES_BEFORE, CONTOUR_SOURCE, removeContours } from './contours';
import { mostlyOutsideNorway } from './coverage';
import type { EditLayer, EditMap } from './edit-layer';
import { animationFrames, linkCursor, perFrame, type FrameClock } from './link';
import { drawsLine, installPlaces, showPlaces, syncPoints, syncWaypoints } from './places';
import type { HeightSource } from './terrain-heights';
import { DRAW_LIMIT, keptPoints } from './trip-layers';
export { DRAW_LIMIT };
import { installHere, type AskPosition, type HereMap, type HereMarker } from './here';
import { panStep, tiltStep, turnStep } from './steps';
import { hereWords, nameMap, type GestureHints } from './strings';
import { showWhole } from './whole';
import type { SuggestLayer, SuggestMap } from './suggest-layer';
import {
    PLACEHOLDER_ID,
    PLACEHOLDER_LAYER,
    PLACEHOLDER_TILE,
    TERRAIN_MAXZOOM,
    TERRAIN_TILE_SIZE,
    type ResolvedStyle,
    type StyleJson,
} from './style';

/** What the page tells the visitor about the map, as it changes. */
export interface TripMapStatus {
    /** The view on show. */
    mode: '2d' | '3d';
    /** The elevation model: `unavailable` means 3D cannot be had and the map stays flat. */
    terrain: 'off' | 'loading' | 'ok' | 'unavailable';
    /** The browser gave no WebGL, so there is no map at all. */
    noWebgl: boolean;
    /** Most of the trip lies where the map has no detail (outside Norway). */
    outsideNorway: boolean;
    /** The visitor asked for their position and there was none to be had: said for a few seconds. */
    noPosition: boolean;
    /** Parts of the map did not come, not at the next try either. They are asked for until they do (`lost-tiles.ts`). */
    tilesLost: boolean;
}

/** The part of MapLibre's map that adding the style needs: a test gives it a fake. */
export interface StyleMap {
    getStyle(): unknown;
    setGlyphs(url: string): unknown;
    setSprite(url: string): unknown;
    getSource(id: string): unknown;
    addSource(id: string, source: SourceSpecification): unknown;
    getLayer(id: string): unknown;
    addLayer(layer: LayerSpecification, before?: string): unknown;
    setLayoutProperty(layer: string, property: string, value: unknown): unknown;
}

/** What the real engine supplies. */
export interface TripMapEngine {
    /** kart3d's viewer. `onMissing` is told when parts of its map are missing after another try, and when none are any more. */
    createViewer(host: HTMLElement, options: RouteViewerOptions, onMissing?: (missing: boolean) => void): RouteViewer;
    /** Calls `add` when the contour worker is ready to answer tile requests, until the function it returns is called. */
    contours(add: () => void): () => void;
    /**
     * The ground's height at a place from the terrain tiles the map reads (`terrain-heights.ts`),
     * for the points of a drawn route.
     */
    heights: Pick<HeightSource, 'heightAt'>;
    /** MapLibre's compact credits control, with `customAttribution` beside what the map's sources say. */
    attribution(customAttribution: string): IControl;
    /** The device's position, asked for once. */
    position: AskPosition;
    /** MapLibre's marker drawn with `element`. */
    marker(element: HTMLElement): HereMarker;
}

/** What a trip's map is made from. */
export interface TripMapOptions {
    host: HTMLElement;
    track: Track;
    style: ResolvedStyle;
    /** The page's language: the controls' words and the labels on the map. */
    locale: string;
    strings: Strings;
    /** What the map says when the wheel or one finger is left to the page. */
    gestureHints: GestureHints;
    cursor: TripCursor;
    /** The editor, when the trip can be edited on the map: its handles and pointer tools are put on the map. */
    editing?: Editing;
    /** Kept separate so viewers of a saved trip never load the drawing layers. */
    tools?: typeof import('./edit-tools');
    /** The page's play row under the map, on a phone (`trip-phone.ts`). */
    playback?: Playback;
    /** The likely GPS spikes of `track`, to mark on the map (the one in `editing.focusedSuggestion` stronger). */
    suggestions?: Suggestion[];
    /** Called with the status at once and on every change. */
    onStatus(status: TripMapStatus): void;
    /** Animation frames, for a test to drive. */
    frames?: FrameClock;
}

/** How the map stands, for the buttons that move it. */
export interface PadView {
    /** The tilt the map last rested at, in 3D alone: it is read out, so it does not follow each degree on the way. */
    pitch?: number;
    bearing: number;
    atMinZoom: boolean;
    atMaxZoom: boolean;
}

/** A trip on a map; `destroy` takes it all away (the map, its layers, every listener). */
export interface TripMap {
    /** One press of a button for moving the map (`TripPad.vue`): the visitor's own move, so that a flyover lets go of the camera. */
    pan(x: number, y: number): void;
    zoomBy(step: 1 | -1): void;
    turn(step: 1 | 0 | -1): void;
    /** Tilt a 3D view further from or back towards the vertical. */
    tilt(step: 1 | -1): void;
    /** Tells how the map stands, now and as it moves, until the function it returns is called. */
    watchView(tell: (view: PadView) => void): () => void;
    /** Brings all that the file holds into the free part of the map: its line, its other routes and its places (`whole.ts`). */
    showWhole(): void;
    /** On-demand owner tools draw transient marks on this same viewer. */
    readonly viewer: RouteViewer;
    /** Swap only the background beneath the route. A null style removes the imagery source entirely. */
    setSatellite(imagery: StyleJson | null): void;
    /** Centre on the marker itself, including stops off the line. Return false while no map can show it. */
    focusPlace(position: Position, event: MouseEvent): boolean;
    /** Pan under the crosshair or pick directly. Pass null to finish. With keepView the camera stays where the user put it. */
    place(position: Position | null, moved?: () => void, onPick?: (at: Position) => void, keepView?: boolean): boolean;
    /** Replace only the markers after an owner write. */
    setPlaces(places: Track['waypoints']): void;
    /**
     * The trip was edited: draws `track` instead, without moving the camera. The handles are redrawn at once; the line
     * is given to kart3d at most once a frame (it validates and simplifies the whole route each time), so edits that
     * come faster than frames, such as a key held down, cost one redraw each frame and not one each.
     */
    setTrack(track: Track): void;
    /** The suggestions changed (an edit, or one turned down): marks these, which belong to the trip last given to `setTrack`. */
    setSuggestions(suggestions: Suggestion[]): void;
    /**
     * The ground's height in metres at a place, or null where the terrain has none: what a point drawn there
     * gets as its height. Never rejects.
     */
    heightAt(lon: number, lat: number): Promise<number | null>;
    /** Current zoom for placing an offset copy of a route. */
    zoom(): number;
    /**
     * The place at the middle of the map as it is now (where a keyboard visitor draws a point), or null while there is no map.
     */
    centre(snap?: boolean): { lon: number; lat: number } | null;
    /** Stops the playback, playing or paused, which shows the whole route again. With no playhead the map is left as it is. */
    stop(): void;
    destroy(): void;
}

/** The property of the host element under which the viewer can be found, for tests and for debugging. */
export const VIEWER_KEY = Symbol.for('turlink.trip-map');

/**
 * The line as a kart3d route: its segments as they are, heights where the file has them. Null when
 * there is nothing for kart3d to draw: a file of waypoints only, or one whose segments are all a single
 * point (kart3d draws nothing from fewer than two and refuses a route with none).
 */
export function routeOf(track: Track): RouteDocument | null {
    if (!drawsLine(track)) return null;
    // kart3d keeps the route it is given whole (for its distances, cursor and flyover) and thins only the copy it
    // draws, after validating and walking all of it: 80 ms for 100,000 points, 8 ms for 20,000 (measured in the
    // page). A big track is thinned here to about every n-th point's worth (`keptPoints`), so each edit's redraw
    // costs what a 20,000-point file does, and the thinning itself about 4 ms for 100,000 points (Node). That makes
    // kart3d's route a little shorter than ours: `drawnScale` is the ratio, which the cursor's distances are
    // multiplied by.
    const every = Math.max(1, Math.ceil(track.pointCount / DRAW_LIMIT));
    const segments = track.starts.map((start, i) => ({
        coords: keptPoints(track, start, track.starts[i + 1] ?? track.pointCount, every).map(
            (at): [number, number, number | null] => [
                track.lon[at]!,
                track.lat[at]!,
                Number.isNaN(track.ele[at]!) ? null : track.ele[at]!,
            ],
        ),
    }));
    return { version: 1, ...(track.title ? { title: track.title } : {}), segments };
}

/**
 * How many of kart3d's metres make one of the core's: the length of `route` (what kart3d was given) over the
 * track's own distance. It is 1 for a track that was not thinned, so nothing changes for the ordinary file, and
 * for a trip with no length. kart3d counts a cursor's `distance` along the route it holds, so the graph's metres
 * are multiplied by this before they are sent, or a thinned route puts the marker too far along.
 */
function drawnScale(track: Track, route: RouteDocument | null): number {
    const own = track.totals?.distanceM ?? 0;
    if (!route || track.pointCount <= DRAW_LIMIT || own <= 0) return 1;
    const drawn = routeLength(route);
    return drawn > 0 ? drawn / own : 1;
}

/** Where the camera starts for a route with no point yet: Norway, `[[west, south], [east, north]]`. */
export const DRAWING_START_VIEW: [[number, number], [number, number]] = [
    [4.5, 57.9],
    [31.2, 71.2],
];

/** The part of MapLibre's map that leaving the page's scrolling alone needs: a test gives it a fake. */
export interface GestureMap {
    cooperativeGestures: { enable(): void };
    getContainer(): HTMLElement;
}

/**
 * Makes the map leave the page's scrolling alone, so a visitor can get past it. A map that takes every
 * wheel turn and every finger is a trap on a page that is longer than the map: on a phone the one
 * finger that scrolls the page grabs the map instead. With MapLibre's cooperative gestures the wheel
 * zooms only with Ctrl (⌘ on a Mac) and one finger scrolls the page; two fingers move the map.
 * Dragging with a mouse is unchanged. MapLibre shows its hint in English, so the words are put in
 * place here, in the page's language, in the elements it made for them.
 */
export function cooperateWithPage(map: GestureMap, words: GestureHints, mac = /Mac/.test(navigator.userAgent)): void {
    map.cooperativeGestures.enable();
    const container = map.getContainer();
    const say = (selector: string, text: string) => {
        const element = container.querySelector(selector);
        if (element) element.textContent = text;
    };
    say('.maplibregl-desktop-message', mac ? words.cmdScroll : words.ctrlScroll);
    say('.maplibregl-mobile-message', words.twoFingers);
}

/** Replaces `["get", "name"]` anywhere in an expression by the name in `locale`, or else the local one. */
function localized(value: unknown, locale: string): unknown {
    if (!Array.isArray(value)) return value;
    if (value.length === 2 && value[0] === 'get' && value[1] === 'name') {
        return ['coalesce', ['get', `name:${locale}`], ['get', 'name']];
    }
    return value.map((part) => localized(part, locale));
}

/** The style's layers with their labels in the page's language where the tiles have it. */
export function withLocalNames(layers: LayerSpecification[], locale: string): LayerSpecification[] {
    return layers.map((layer) =>
        layer.type === 'symbol' && layer.layout?.['text-field']
            ? { ...layer, layout: { ...layer.layout, 'text-field': localized(layer.layout['text-field'], locale) } }
            : layer,
    ) as LayerSpecification[];
}

/** Adds the style's sources and layers to `map`, once: asked again after a restored context it adds only what is missing. */
export function installStyle(map: StyleMap, style: ResolvedStyle, locale: string): void {
    map.setGlyphs(style.glyphs);
    map.setSprite(style.sprite);
    installBase(map, style, locale);
}

function installBase(map: StyleMap, style: ResolvedStyle, locale: string): void {
    for (const [id, source] of Object.entries(style.sources)) if (!map.getSource(id)) map.addSource(id, source);
    for (const layer of withLocalNames(style.layers, locale)) {
        // Under kart3d's placeholder: the route, the cursor and kart3d's own labels stay above the map.
        if (!map.getLayer(layer.id)) map.addLayer(layer, PLACEHOLDER_LAYER);
    }
    // The placeholder asks for no tile, and kart3d does not show it again once hidden.
    map.setLayoutProperty(PLACEHOLDER_LAYER, 'visibility', 'none');
}

/** The id of the first label layer of the style, which the contour labels go under (null if it has none). */
export function firstLabelLayer(style: ResolvedStyle): string | null {
    return style.layers.find((layer) => layer.type === 'symbol')?.id ?? null;
}

/**
 * Adds the contour source and layers (the worker must be ready first). The lines go under the roads; the
 * elevation labels go under the style's FIRST label layer, because MapLibre places the symbols of the layers
 * higher in the order first: put there, a contour label never takes the room of a peak, hut or place name.
 */
export function installContours(map: StyleMap, firstLabel: string | null = null): void {
    if (map.getSource(CONTOUR_SOURCE)) return;
    map.addSource(CONTOUR_SOURCE, contourSource());
    const { lines, labels } = contourLayers();
    for (const layer of lines)
        map.addLayer(layer, map.getLayer(CONTOUR_LINES_BEFORE) ? CONTOUR_LINES_BEFORE : PLACEHOLDER_LAYER);
    const labelsBefore = firstLabel && map.getLayer(firstLabel) ? firstLabel : PLACEHOLDER_LAYER;
    for (const layer of labels) map.addLayer(layer, labelsBefore);
}

/** Shows the style's hillshade in 2D and hides it in 3D, where kart3d's own shading is on and both would be twice the shade. */
export function setHillshade(map: StyleMap, ids: string[], mode: '2d' | '3d'): void {
    for (const id of ids)
        if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', mode === '2d' ? 'visible' : 'none');
}

/** The options kart3d's route viewer is made with. */
export function viewerOptions(options: TripMapOptions): RouteViewerOptions {
    const { host, style, strings, track } = options;
    return routeViewerOptions(style, strings, routeOf(track), host.clientWidth > 640);
}

/** GPX and moderation both draw the same local map, with the host choosing its controls and compact credits. */
export function routeViewerOptions(
    style: ResolvedStyle,
    strings: Strings,
    route: RouteDocument | null,
    credits: boolean,
): RouteViewerOptions {
    return {
        route,
        // 2D first: no terrain to fetch before the first picture, and the tilt is one click away.
        mode: '2d',
        // The style is one light look; kart3d's dark theme dims only its own layers.
        theme: 'light',
        basemap: PLACEHOLDER_ID,
        strings,
        // Read once, when the viewer is made. kart3d's line wraps over three lines on a phone, so a map no wider than
        // MapLibre's own limit for a compact control gets that control instead (`mountTrip`).
        credits,
        // The page has its own totals and graph; the dock keeps play, stop, speed and follow.
        routeCard: false,
        profile: false,
        profileToggle: false,
        sources: {
            basemaps: {
                [PLACEHOLDER_ID]: {
                    tiles: PLACEHOLDER_TILE,
                    tileSize: 256,
                    maxzoom: 14,
                    attribution: style.basemapCredit,
                },
            },
            terrain: {
                tiles: style.terrainTiles,
                tileSize: TERRAIN_TILE_SIZE,
                maxzoom: TERRAIN_MAXZOOM,
                encoding: 'terrarium',
                attribution: style.terrainCredit,
            },
        },
    };
}

/** The part of MapLibre's map that adding the compact credits needs: a test gives it a fake. */
export interface CreditsMap {
    addControl(control: IControl, position: 'top-left'): unknown;
    getContainer(): HTMLElement;
}

/**
 * The credits as a shut button, as `/kart` has them (`live-map.ts`): one press, one key, from the text the licences ask
 * for. In the corner that is free on a phone: kart3d's dock is at the foot of the map and its controls at the top
 * right.
 */
export function addCompactCredits(map: CreditsMap, control: IControl, name: string): void {
    map.addControl(control, 'top-left');
    const button = map.getContainer().querySelector<HTMLElement>('.maplibregl-ctrl-attrib-button')!;
    // A compact control with a text opens itself as it is added, over the map it was to leave free: a press shuts it.
    button.click();
    // MapLibre names its button in English only.
    button.title = name;
    button.setAttribute('aria-label', name);
}

/** A tap generates the same MapLibre click as a mouse. A drag back to its starting pixel still belongs to the map. */
export function listenForPlace(map: MapLibreMap, moved?: () => void, onPick?: (at: Position) => void) {
    let dragged = false;
    const press = () => {
        dragged = false;
    };
    const drag = () => {
        dragged = true;
    };
    function click(event: MapMouseEvent) {
        const { button, detail, target } = event.originalEvent;
        if (dragged || event.defaultPrevented || button !== 0 || detail > 1 || (target && target !== map.getCanvas()))
            return;
        event.preventDefault();
        onPick?.({ lat: event.lngLat.lat, lon: event.lngLat.lng });
    }
    if (moved) map.on('moveend', moved);
    if (onPick) {
        map.on('mousedown', press);
        map.on('touchstart', press);
        map.on('dragstart', drag);
        map.on('click', click);
    }
    return () => {
        if (moved) map.off('moveend', moved);
        if (!onPick) return;
        map.off('mousedown', press);
        map.off('touchstart', press);
        map.off('dragstart', drag);
        map.off('click', click);
    };
}

/** Shows the trip on a map in `options.host`. Throws what kart3d throws for a route it cannot draw. */
export function mountTrip(engine: TripMapEngine, options: TripMapOptions): TripMap {
    const { host, track, style, locale, cursor, editing, strings } = options;
    let base = style;
    let installed = style;
    let contoursReady = false;
    const made = viewerOptions(options);
    const viewer = engine.createViewer(host, made, (missing) => {
        tilesLost = missing;
        report();
    });
    nameMap(host, locale);
    const unlinkPhone = linkPhone(viewer, {
        words: strings,
        playback: options.playback,
        editing: () => editing?.on.value ?? false,
    });
    // Put on the map with its first style: a style made again (a lost context) keeps the map's controls.
    let ownCredits = !made.credits;
    // Worked out again with every edit: a route drawn from nothing is nowhere until it has points.
    let outsideNorway = mostlyOutsideNorway(track);
    let gone = false;
    let restoreCamera: (() => void) | undefined;
    let stopPlacement: (() => void) | undefined;
    let stopContours: (() => void) | undefined;
    // The trip as it is now: an edit replaces it, and everything below that needs the trip asks for this.
    let shown = track;
    let shownSuggestions = options.suggestions ?? [];
    let editLayer: EditLayer | null = null;
    let suggestLayer: SuggestLayer | null = null;
    let noPosition = false;
    let tilesLost = false;
    // The camera of the first style is where the trip is; a style made again (a lost context) leaves it where the visitor has it.
    let placed = false;

    const here = installHere({
        host,
        words: hereWords(locale),
        position: (exact) => engine.position(exact),
        marker: (element) => engine.marker(element),
        map: () => viewer.getMap() as unknown as HereMap | null,
        onMissing(missing) {
            noPosition = missing;
            report();
        },
    });

    let last = '';
    const report = () => {
        const state = viewer.getState();
        const status: TripMapStatus = {
            mode: state.mode,
            terrain: state.terrain,
            noWebgl: state.error?.code === 'webgl_missing',
            outsideNorway,
            noPosition,
            tilesLost,
        };
        here.disable(status.noWebgl || state.error?.code === 'webgl_lost');
        const key = JSON.stringify(status);
        if (key !== last) {
            last = key;
            options.onStatus(status);
        }
    };

    // MapLibre may restore the old layers after a lost context, even if permission changed in the meantime.
    function clearPreviousBase(map: MapLibreMap) {
        if (installed === base) return;
        removeContours(map);
        for (const { id } of installed.layers.toReversed()) if (map.getLayer(id)) map.removeLayer(id);
        if (map.getSource('imagery')) map.removeSource('imagery');
        installed = base;
    }

    const stopStyle = viewer.onStyleLoad(({ map }) => {
        const styleMap = map as unknown as StyleMap;
        cooperateWithPage(map as unknown as GestureMap, options.gestureHints);
        if (ownCredits) {
            ownCredits = false;
            // The terrain's credit, which the sources alone drop in 3D, where the style's hillshade is hidden.
            const control = engine.attribution(style.terrainCredit);
            addCompactCredits(map as unknown as CreditsMap, control, strings.helpDataHeading!);
        }
        clearPreviousBase(map as unknown as MapLibreMap);
        installStyle(styleMap, base, locale);
        // The trip as it is now: a style loaded again (a lost context) has none of what edits have put on it since.
        installPlaces(styleMap, shown);
        showPlaces(map, track);
        // A route to draw has no point to bring into view yet: the camera starts over the whole country, and goes to the
        // visitor when the device has said where that is.
        if (!placed && track.edit.drawn && track.pointCount === 0) {
            map.fitBounds(DRAWING_START_VIEW, { padding: 20, duration: 0 });
            void here.start(() => shown.pointCount === 0);
        }
        placed = true;
        setHillshade(styleMap, style.hillshade, viewer.getState().mode);
        if (editing && options.tools && shown.edit.editable) {
            const { installEditLayer, installSuggestLayer } = options.tools;
            // A style loaded again (after a lost context) has none of the handles' layers: drawing them again adds them.
            if (!editLayer) editLayer = installEditLayer(map as unknown as EditMap, shown, editing);
            editLayer.setMode(viewer.getState().mode);
            editLayer.setTrack(shown);
            // Marked in both views and with editing on or off: a suggestion is a question, not a tool.
            if (!suggestLayer) {
                suggestLayer = installSuggestLayer(
                    map as unknown as SuggestMap,
                    shown,
                    shownSuggestions,
                    editing.focusedSuggestion,
                );
            }
            suggestLayer.set(shown, shownSuggestions);
        }
        stopContours?.();
        stopContours = engine.contours(() => {
            if (gone || !viewer.getMap()) return;
            contoursReady = true;
            if (base === style) installContours(styleMap, firstLabelLayer(style));
        });
    });
    const stopState = viewer.on('state', (state) => {
        const map = viewer.getMap();
        if (map) setHillshade(map as unknown as StyleMap, style.hillshade, state.mode);
        editLayer?.setMode(state.mode);
        // The button's name says what a press does now. "Pause, pressed" would be heard as paused already.
        host.querySelector('.kart3d-play')?.removeAttribute('aria-pressed');
        report();
    });
    // With no line there is nothing to play along and no graph to tie to. A route being drawn has none yet, and gets
    // one with its second point, so it is tied from the start (its length is read at each use: 0 until then).
    const clock = options.frames ?? animationFrames;
    let hasLine = drawsLine(track);
    let scale = drawnScale(track, routeOf(track));
    const unlink =
        track.totals || track.edit.drawn
            ? linkCursor(
                  viewer,
                  cursor,
                  () => shown.totals?.distanceM ?? 0,
                  () => scale,
              )
            : () => {};
    (host as unknown as Record<symbol, unknown>)[VIEWER_KEY] = viewer;
    report();

    // kart3d clears the host's cursor with each new route, so it is put back where the graph has it.
    const drawRoute = perFrame((next: Track) => {
        const route = routeOf(next);
        scale = drawnScale(next, route);
        viewer.setRoute(route, { fit: false });
        // A blank drawing already has handles when kart3d inserts its first line above them.
        if (route && !hasLine) editLayer?.raiseHandles();
        hasLine = !!route;
        const at = cursor.distance.value;
        if (at !== null && next.totals) viewer.setCursor({ distance: Math.min(at, next.totals.distanceM) * scale });
    }, clock);

    /** While a place is put down its bar can lie over the credits: they can be read, and are no stop for the keyboard. */
    function keepCredits(still: boolean) {
        for (const credits of host.querySelectorAll<HTMLElement>('.kart3d-credits, .maplibregl-ctrl-attrib'))
            credits.inert = still;
    }

    return {
        viewer,
        setSatellite(imagery) {
            // Both local styles share their vector source, glyphs and sprites. Retain these and kart3d's
            // terrain, camera and overlays. Replacing the entire style would destroy the editing layers.
            const previous = base;
            base = imagery
                ? {
                      ...style,
                      sources: { ...style.sources, imagery: imagery.sources.imagery! },
                      layers: imagery.layers.filter((layer) => layer.type !== 'background'),
                  }
                : style;
            const map = viewer.getMap();
            // The first style load or context restoration will pick up the new choice.
            if (gone || previous === base || !map?.getStyle() || !map.getLayer(PLACEHOLDER_LAYER)) return;
            clearPreviousBase(map);
            installBase(map, base, locale);
            if (!imagery) {
                setHillshade(map, style.hillshade, viewer.getState().mode);
                if (contoursReady) installContours(map, firstLabelLayer(style));
            }
        },
        focusPlace(position, event) {
            const map = viewer.getMap();
            if (!map || gone) return false;
            // A stop refits the line. Pause instead, then mark this as a visitor move for the initial GPS fix.
            if (viewer.getFlyover()?.playing) viewer.pause();
            map.jumpTo(
                { center: [position.lon, position.lat], zoom: Math.max(16, map.getZoom()) },
                { originalEvent: event },
            );
            host.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
            return true;
        },
        showWhole() {
            const map = viewer.getMap();
            if (!map || gone) return;
            // As for one place: a flyover would take the camera back with its next frame.
            if (viewer.getFlyover()?.playing) viewer.pause();
            showWhole(map, host, shown);
        },
        pan(x, y) {
            const map = viewer.getMap();
            if (map) panStep(map, x, y, { originalEvent: new Event('click') });
        },
        turn(step) {
            const map = viewer.getMap();
            if (map) turnStep(map, step, { originalEvent: new Event('click') });
        },
        tilt(step) {
            const map = viewer.getMap();
            if (map) tiltStep(map, step, { originalEvent: new Event('click') });
        },
        zoomBy(step) {
            // kart3d's own button, which during a flyover comes closer without letting go of it.
            host.querySelector<HTMLButtonElement>(step > 0 ? '.kart3d-zoom-in' : '.kart3d-zoom-out')?.click();
        },
        watchView(tell) {
            let stop = () => {};
            const wait = viewer.onStyleLoad(({ map }) => {
                stop();
                let pitch = map.getPitch();
                const look = () => {
                    const zoom = map.getZoom();
                    tell({
                        bearing: map.getBearing(),
                        pitch: viewer.getState().mode === '3d' ? Math.round(pitch) : undefined,
                        atMinZoom: zoom <= map.getMinZoom(),
                        atMaxZoom: zoom >= map.getMaxZoom(),
                    });
                };
                // A flyover ends a movement with every frame. Its tilt is told when it stops, or lets go of the camera.
                const flies = () => {
                    const flyover = viewer.getFlyover();
                    return !!flyover?.playing && flyover.following !== false;
                };
                const rest = () => {
                    if (!flies()) pitch = map.getPitch();
                    look();
                };
                look();
                map.on('move', look);
                map.on('moveend', rest);
                const standing = () => `${viewer.getState().mode} ${flies()}`;
                let stood = standing();
                const unwatch = viewer.on('state', () => {
                    if (standing() === stood) return;
                    stood = standing();
                    rest();
                });
                stop = () => {
                    unwatch();
                    map.off('move', look);
                    map.off('moveend', rest);
                };
            });
            return () => {
                wait();
                stop();
            };
        },
        setPlaces(places) {
            shown = { ...shown, waypoints: places };
            const map = viewer.getMap();
            if (map && map.getStyle()) syncWaypoints(map as unknown as StyleMap, shown);
        },
        place(position, moved, onPick, keepView = false) {
            const map = viewer.getMap();
            if (!position) {
                stopPlacement?.();
                stopPlacement = undefined;
                host.removeAttribute('data-placing');
                keepCredits(false);
                restoreCamera?.();
                restoreCamera = undefined;
                return true;
            }
            if (!map || gone) return false;
            stopPlacement?.();
            stopPlacement = listenForPlace(map, moved, onPick);
            host.setAttribute('data-placing', '');
            keepCredits(true);
            if (keepView) {
                // Stop would refit the route and lose the spot the person just found.
                if (viewer.getFlyover()?.playing) viewer.pause();
                restoreCamera = undefined;
                return true;
            }
            if (!restoreCamera) {
                const { mode } = viewer.getState();
                const camera = {
                    center: map.getCenter(),
                    zoom: map.getZoom(),
                    bearing: map.getBearing(),
                    pitch: map.getPitch(),
                };
                const flyover = viewer.getFlyover();
                if (flyover?.playing || flyover?.position) viewer.stop();
                restoreCamera = () => {
                    if (!viewer.getMap()) return;
                    if (viewer.getState().mode !== mode) viewer.setMode(mode);
                    map.jumpTo(camera);
                };
            }
            // jumpTo cancels kart3d's camera movement in the same frame, including the pitch on return to 3D.
            if (viewer.getState().mode !== '2d') viewer.setMode('2d');
            map.jumpTo({
                center: [position.lon, position.lat],
                zoom: Math.max(16, map.getZoom()),
                bearing: 0,
                pitch: 0,
            });
            return true;
        },
        heightAt: (lon, lat) => engine.heights.heightAt(lon, lat),
        zoom: () => viewer.getMap()?.getZoom() ?? 16,
        centre(snap = false) {
            const centre = viewer.getMap()?.getCenter();
            if (!centre) return null;
            const point = { lon: centre.lng, lat: centre.lat };
            return snap && editLayer ? editLayer.snap(point) : point;
        },
        setTrack(next) {
            const previous = shown;
            shown = next;
            const map = viewer.getMap();
            if (
                previous.waypoints !== next.waypoints &&
                (previous.waypoints.length || next.waypoints.length) &&
                map?.getStyle()
            )
                syncWaypoints(map as unknown as StyleMap, next);
            // A label or a saved place never moves the line. Keep the current camera and hit index.
            if (
                previous.lat === next.lat &&
                previous.lon === next.lon &&
                previous.ele === next.ele &&
                previous.starts === next.starts
            ) {
                if (previous.waypoints !== next.waypoints) editLayer?.setTrack(next);
                return;
            }
            if (map) syncPoints(map as unknown as StyleMap, next);
            editLayer?.setTrack(next);
            // The suggestions that come with this trip follow at once (`setSuggestions`); until then the old ones, which the
            // layer checks against the trip.
            suggestLayer?.set(next, shownSuggestions);
            drawRoute.push(next);
            outsideNorway = mostlyOutsideNorway(next);
            report();
        },
        stop() {
            // A paused flyover has a playhead on the map too.
            const flyover = viewer.getFlyover();
            if (flyover?.playing || flyover?.position) viewer.stop();
        },
        setSuggestions(next) {
            shownSuggestions = next;
            suggestLayer?.set(shown, next);
        },
        destroy() {
            gone = true;
            stopContours?.();
            stopPlacement?.();
            stopPlacement = undefined;
            restoreCamera = undefined;
            host.removeAttribute('data-placing');
            drawRoute.cancel();
            editLayer?.destroy();
            suggestLayer?.destroy();
            here.destroy();
            unlinkPhone();
            unlink();
            stopState();
            stopStyle();
            delete (host as unknown as Record<symbol, unknown>)[VIEWER_KEY];
            viewer.destroy();
        },
    };
}
