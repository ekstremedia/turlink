// The map of `/kart`: kart3d's map viewer (`createMapViewer`) over our own style (`live-style.ts`), with the person's
// position, the line of the walk being recorded, and the two base layers. Loaded only as a chunk of its own once the page is up
// (`live.ts`). kart3d makes the MapLibre map and owns what makes 3D real: the terrain, the tilt, the sky and its hillshade; the
// page has its own tool column, so the viewer is made with `controls: false`, `credits: false` and no camera of its own
// (`hostCamera` is off: kart3d tilts the map when 3D is asked for).
//
// What is drawn, bottom to top: kart3d's background, the style (Outdoor, or Satellite with our huts and names over Esri's
// imagery; the contours, huts and peaks of either as the layers panel has them, `showDetails`) under kart3d's hidden placeholder
// basemap, kart3d's terrain and hillshade, the contour lines (`installLiveContours`), My tracks (solid lines on a white
// casing, R41), the walk's line (one GeoJSON source that grows with each fix, with a dot at its start), the accuracy ring, and
// the position's dot with its heading. Everything of ours is put on in `viewer.onStyleLoad`, which kart3d calls for the first
// style and for every one made again (a restored graphics context): the position, the lines and the tracks are kept in memory
// here and drawn again. A change of base layer (and "Try again" after lost tiles) never replaces the style: kart3d warns that
// `setStyle` wipes its terrain, sky and hillshade, so the base layer's own sources and layers are taken off and the other's put
// on in their place (`removeBase`, `installBase`), under the placeholder, with the contours put back among them. The scale bar is
// MapLibre's own control, and so is the text of the credits; the box it stands in (`MapCredits.vue`) and the zoom, fit and 3D
// buttons are the page's (`view.ts`).
//
// Position and follow: the dot comes from the browser's fixes (the page's `controller`); follow keeps the position in view
// and turns the map with the heading when the device gives one, and a pan, a rotate or a pinch of the person's own releases it
// (an animation the map makes itself has no `originalEvent`, so it never does). A reduced-motion preference moves the map
// without animating.
import { createMapViewer } from 'kart3d';
import 'kart3d/style.css';
import {
    AttributionControl,
    LngLatBounds,
    Marker,
    ScaleControl,
    type GeoJSONSource,
    type Map as MapLibreMap,
    type StyleSpecification,
} from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// The trip map's rules, named by both maps so that they stay in the one stylesheet the two share with the libraries'.
import '../../css/trip-map.css';
import type { GeoFix } from '../record/types';
// Types only: the map's chunk imports no code of the trips (a module shared with the page makes the bundler cut a runtime chunk
// that `/rediger-kart` would load up front, `tests/bundle/gpx.test.mjs`); the page does the work and hands the map what
// it draws.
import type { TripMarker } from '../trips/api';
import type { Box } from '../trips/geometry';
import type { HeatTrails } from '../trips/heat-trails';
import { removeContours } from './contours';
import { courseLayer, type Course } from './course';
import { framePlaces, type Lines } from './frame';
import { clearOf, panesOver } from './room';
import { canMove, EASE, PANE_MS, settled as easedOut, SMALL_MS } from '../motion';
import { HEAT_EDGE, HEAT_LAYERS, HEAT_SOURCE, heatLayers, rimmed } from './heat-layers';
import { layerFade } from './layer-fade';
import { trackPointing, type PointedTrack, type TrackWords } from './track-pointing';
import {
    accuracyRing,
    installLiveContours,
    isLostTile,
    liveStyle,
    showDetails,
    terrainOf,
    verifySatellite,
    type MapDetails,
    type Terrain,
} from './live-style';
import { watchLostTiles } from './lost-tiles';
import { followContourWorkers, registerProtocols, startContours, terrainFetcher, whenContours } from './protocols';
import { createRetry, STYLE_MS } from './retry';
import { panStep, turnStep } from './steps';
import { kartStrings, nameMap } from './strings';
import { terrainFade } from './terrain-fade';
import {
    PLACEHOLDER_ID,
    PLACEHOLDER_LAYER,
    PLACEHOLDER_TILE,
    TERRAIN_MAXZOOM,
    TERRAIN_TILE_SIZE,
    type StyleJson,
} from './style';
import { createTileWatch } from './tile-watch';
import type { Padding } from './trim-layers';
import type { MapAbout, MapCamera } from './view';

export type BaseLayer = 'outdoor' | 'satellite';
/** The view on show: flat (the first load, no terrain to fetch) or 3D (kart3d's terrain, tilted). */
export type MapMode = '2d' | '3d';

/** What the page gives the map. */
export interface LiveMapOptions {
    host: HTMLElement;
    /** `TILES_URL`: where our tile archives are. */
    tilesUrl: string;
    layer: BaseLayer;
    /** Recheck before fetching a style and before adding its third-party sources after an await. */
    satelliteAllowed(): boolean;
    /** What of either base layer shows from the first draw on. */
    details: MapDetails;
    /**
     * Camera pose from an opened `/kart` view link: applied at start and marks the map as moved so the first fix does
     * not jump.
     */
    camera?: MapCamera;
    /** The page's language: the words of kart3d's own messages on the map (a terrain that did not come). */
    locale: string;
    /** Called when the person pans, rotates or pinches the map: follow ends. */
    onUserMove(): void;
    /** Called with a failure the page should say (WebGL missing). */
    onProblem?(problem: 'no-webgl'): void;
    /**
     * The view is flat or 3D, at the start and at every change (kart3d also falls back to flat when the terrain does not come).
     */
    onMode?(mode: MapMode): void;
    /** The zoom is at an end of its range, every tile of the view failed, or the map is turned another way (in steps of 5°). */
    onView?(view: { atMinZoom: boolean; atMaxZoom: boolean; tilesFailed: boolean; bearing: number }): void;
    /**
     * Who made what is drawn, and the scale bar: two elements the map keeps current, for the page to put on its own line at the
     * foot of the map. Once, when the map is up.
     */
    onCredits?(credits: HTMLElement, scale: HTMLElement): void;
    /**
     * The view has stopped moving (and once when the map is up): the page asks the server for the ghosts and the heat of it, and
     * for the weather where the map was last looked at (`at`: its middle, which in a tilted view is not the middle of the
     * box, unless the layout has shifted it since).
     */
    onSettled?(view: Box & { zoom: number; at: { lat: number; lon: number; zoom: number } }): void;
    /** The map has come to rest and drawn its names: what it shows now, for the words about it (`MapAbout.vue`). */
    onRest?(about: MapAbout): void;
    /** A footprints marker was pressed: the review of that trip opens. */
    onMarker?(uuid: string): void;
    /** A press outside the line in review closes it, unless another interaction owns the map. */
    onReviewOutside?(): void;
    /** A press hit several walks on the heatmap. The chooser uses only their local summaries. */
    onHeat?(uuids: string[]): void;
    /** Whether a press on the route that is followed is for the page just now (`onFollowed`); else it is the map's own. */
    followedPressable?(): boolean;
    /** The followed route was pressed, here on it. `again`: where its goal is already. */
    onFollowed?(place: { lat: number; lon: number }, again: boolean): void;
    /** The trip of My tracks under the pointer (or with the focus) on the map changed; `null` once it has left. */
    onTrack?(uuid: string | null): void;
    /** What the label by the pointer says of a trip of My tracks. */
    trackWords?(uuid: string): TrackWords | null;
    /**
     * The inner SVG of the footprints on a marker (`icons.footprints`). The page hands it in so that the map's chunk does not
     * import the icons itself: the page's own chunk has them, and a second importer would split them into a chunk of their own
     * that `/rediger-kart` would load up front (`tests/bundle/gpx.test.mjs`).
     */
    markerIcon?: string;
}

/** What the page does with it. */
export interface LiveMap {
    /** The most the scale bar is wide, in px: what it says is the distance over that much of the map. */
    readonly scaleWidth: number;
    setLayer(layer: BaseLayer): Promise<void>;
    /** The contours, huts and peaks on either base layer (R35). */
    setDetails(details: MapDetails): void;
    /**
     * The dot, its ring and heading; `null` takes them away. The first fix also moves the map there,
     * unless the person has already.
     */
    setPosition(fix: GeoFix | null): void;
    /** Follow mode: the map keeps the position in view. */
    setFollow(on: boolean): void;
    /** The locate press: centres on the position and, if the map is far out, comes in to street level. */
    centre(): void;
    /** The line of the walk: segments of `[lon, lat]`. */
    setLine(segments: Array<Array<[number, number]>>): void;
    /**
     * My tracks: the owner's old trips as solid lines under the walk's line (R41); an empty list takes them away. `owners[i]`
     * is the trip of `lines[i]`: a press on a line calls `onMarker` with it, as a press on the footprints does.
     */
    setTracks(lines: Array<Array<[number, number]>>, owners?: ReadonlyArray<string>): void;
    /**
     * Brings one trip forward while its row is pointed at, and the other tracks and footprints step back
     * (`track-pointing.ts`); a trip that is not drawn is drawn from the row's own lines meanwhile. `null` lets it go.
     */
    pointTrack(track: PointedTrack | null): void;
    /** Whether the tracks on the map may be pointed at: not while a walk is recorded, a review is open or a zone is placed. */
    setTrackPointing(on: boolean): void;
    /** A trip of My tracks has the pointer this moment: what else lies there is not pointed at. */
    trackUnder(): boolean;
    /** Hand presses on tracks to the route card, which can also show what lies beneath. */
    pickTrails(on: boolean): void;
    /** The walks under a single press, measured on this screen. */
    walksAt: ReturnType<typeof trackPointing>['walksAt'];
    /** Apply the Mine filter to the lines we have already read. */
    matchTracks(ids: readonly string[] | undefined): void;
    /** Give the walk on the card its footprint, and let other walks step back. */
    selectTrack(uuid: string | undefined, quiet: boolean): void;
    zoomIn(): void;
    zoomOut(): void;
    /** Eases to this zoom round the same middle. */
    zoomTo(zoom: number): void;
    /** Looks a step to the right and a step down (-1, 0 or 1 each). A step is a third of the map's short side. */
    pan(x: number, y: number): void;
    /** Turns the map to the next eighth with the clock (1) or against it (-1), or north up (0). */
    turn(step: 1 | 0 | -1): void;
    /** Flat or 3D: kart3d turns the terrain on and tilts the map, or takes both away. `onMode` tells the page what is on. */
    setMode(mode: MapMode): void;
    /** Moves the map to a `/kart` view link's pose and mode, marking the map as moved and holding the link's pitch in
     * 3D. */
    setCamera(camera: MapCamera): void;
    /**
     * Frames what is drawn (R38, `frame.ts`), else the start view; never past zoom 16, with room left for the panes of the review
     * and of a route that is followed. Releases follow. With `only` it frames those lines alone: the trip just saved (R37).
     */
    fit(only?: Lines): void;
    /** How much of each side of the map a fit leaves free just now. */
    room(): Padding;
    /**
     * The host has another size: the map takes it, and the ground stays where it was on the screen when the middle of the host
     * has moved `[x, y]` px (a map keeps the place at its middle, so the ground would jump by that much). A
     * map on the move is left to it.
     */
    resize(moved: [number, number]): void;
    /** What is missing of the map is asked for again, or every tile where nothing is known to be ("Try again"). */
    reload(): void;
    /** The footprints at the start of each trip My tracks draws (R41); an empty list takes them away. */
    setMarkers(markers: ReadonlyArray<TripMarker>): void;
    /** The trip in review: its line (solid, in `--track`) and the dot the handle moves along it; `null` takes either away. */
    setReview(line: Lines | null, dot: [number, number] | null): void;
    /** The route being followed, in its own colour (R27); `null` takes it away. */
    setFollowRoute(route: Lines | null): void;
    /** What of it has been walked, drawn pale, and where its goal is. */
    setFollowWalked(walked: Lines, goal: [number, number] | null): void;
    /**
     * Which way a line is walked and where it starts, ends or turns (`course.ts`): of the outing that is followed, or of the one
     * chosen in the route finder; `null` takes it away.
     */
    setCourse(of: 'follow' | 'chosen', course: Course | null): void;
    /** The heatmap's trails (R30, `heatTrails`) round the view they were asked for; `null` takes them away. */
    setHeatTrails(trails: HeatTrails | null): void;
    /**
     * What of ours is fading out is gone now: the account went, or everything was removed, and
     * nothing of it may be seen any more.
     */
    cutFades(): void;
    /** The hidden zones as the person drew them (never the shifted circle the cut uses), for the editor. */
    setZones(zones: ReadonlyArray<{ lat: number; lon: number; radius: number }>): void;
    /**
     * The circle a new zone would have, kept at the middle of the map while the person pans; `null` takes it away. `foot` is what
     * the bar takes of the map's foot where it would cover that middle: the middle is then that of the rest.
     */
    setPlacing(radius: number | null, foot?: number): void;
    /** The place at the middle of the map: where a zone being placed goes. */
    centreOfMap(): { lat: number; lon: number };
    /** The current camera pose and 2D/3D mode, for writing `/kart`'s view fragment. */
    camera(): MapCamera;
    /** How many points the walk's line has on the map now (for the browser tests). */
    lineLength(): number;
    remove(): void;
}

/** The key the map is kept on its host under, for the browser tests (`tests/browser/support.ts`). */
export const LIVE_KEY = Symbol.for('turlink.live-map');

const STYLE_URLS: Record<BaseLayer, string> = { outdoor: '/map/outdoor.json', satellite: '/map/satellite.json' };
/** From this zoom a locate press stays where it is; from further out it comes in to it. */
const STREET_ZOOM = 15;
/** The scale bar's room, on the page's line (`map.css`); the route finder reads the map's scale by it too. */
const SCALE_WIDTH_PX = 92;

/**
 * Below this speed the person counts as standing still. A heading says nothing then: no arrow is shown, and the map does not
 * turn. A fix that gives no speed keeps its arrow, but does not turn the map.
 */
const WALKING_MPS = 0.5;

const LINE_SOURCE = 'record-line';
const START_SOURCE = 'record-start';
const TRACKS_SOURCE = 'my-tracks';
const REVIEW_SOURCE = 'review-line';
const FOLLOW_SOURCE = 'follow-route';
/**
 * A width that goes by the zoom: `far` from zoom 9 and out, `near` from zoom 13, where one walks. A
 * network is lines from afar, no blot.
 */
const byZoom = (far: number, near: number) =>
    ['interpolate', ['linear'], ['zoom'], 9, far, 13, near] as unknown as number;
const FOLLOW_WIDTH = byZoom(3.5, 10.5);
const WALKED_SOURCE = 'follow-walked';
const RING_SOURCE = 'position-ring';
const ZONE_SOURCE = 'hidden-zones';
/** The layers of either style with names that belong to one place. */
const NAMES = ['place-small', 'place-town', 'place-region', 'peak', 'poi', 'water-name'];
/** The length of the equator, which is 512 px at zoom 0. */
const EQUATOR_M = 40_075_016.686;
/** How far beside the followed route a finger may land and still press it, in px. */
const PRESS_PX = 14;
/** Fit never comes in closer than this (R38). */
const FIT_MAX_ZOOM = 16;
/**
 * The padding of a fit, in px, where nothing lies over the map but the tools and the credits (R38). A low screen has less at its
 * edges, and `fitPadding` shrinks what does not fit. In the review and beside the forecast the panes are measured (`room.ts`).
 */
const FIT_PADDING = {
    map: { left: 36, top: 36, right: 72, bottom: 52 },
    low: { left: 20, top: 24, right: 64, bottom: 44 },
};
/** The margin of a fit to the panes and to the map's edges, where there are panes (`room.ts`). */
const PANE_MARGIN = {
    line: { left: 20, top: 20, right: 72, bottom: 20 },
    // An outing's first and last points have words over or under them (`course.ts`), which are clear of the tools too.
    outing: { left: 64, top: 48, right: 120, bottom: 40 },
};
/** The same words where nothing but the tools lies over the map. */
const WORDS_ROOM = { left: 64, top: 48, right: 120 };
/** A window that was turned has its new layout, and the map its new size, after this long. */
const TURNED_MS = 300;

/**
 * The padding of a fit, shrunk so that it never takes more than 70 % of the map either way: the map is smaller than the screen
 * when the finder is open under it, and MapLibre refuses a fit whose padding does not leave room for the bounds.
 */
function fitPadding(pad: typeof FIT_PADDING.map, host: HTMLElement) {
    const across = (a: number, b: number, size: number) => (a + b > size * 0.7 ? (size * 0.7) / (a + b) : 1);
    const horizontal = across(pad.left, pad.right, host.clientWidth);
    const vertical = across(pad.top, pad.bottom, host.clientHeight);
    return {
        left: pad.left * horizontal,
        right: pad.right * horizontal,
        top: pad.top * vertical,
        bottom: pad.bottom * vertical,
    };
}

/** Fetch only the chosen base style. The viewer and recorder share the same local addresses. */
export async function fetchStyle(layer: BaseLayer): Promise<StyleJson> {
    const response = await fetch(STYLE_URLS[layer], {
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: AbortSignal.timeout(STYLE_MS),
    });
    if (!response.ok) throw new Error(`the ${layer} style answered ${response.status}`);
    const style = (await response.json()) as StyleJson;
    return layer === 'satellite' ? verifySatellite(style) : style;
}

/** Start the recording map and expose its style host for the optional local overlay. */
export async function startLiveMap(options: LiveMapOptions): Promise<
    LiveMap & {
        fetchTerrain: ReturnType<typeof terrainFetcher> | null;
        map: MapLibreMap;
        Marker: typeof Marker;
        LngLatBounds: typeof LngLatBounds;
    }
> {
    const { host, tilesUrl } = options;
    const origin = location.origin;
    const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

    // The outdoor style is always needed (its terrain feeds the contours), the satellite one only when it is chosen.
    const [outdoor, satellite] = await Promise.all([
        fetchStyle('outdoor'),
        options.layer === 'satellite' && options.satelliteAllowed() ? fetchStyle('satellite') : undefined,
    ]);
    const styles: Partial<Record<BaseLayer, StyleSpecification>> = {
        outdoor: liveStyle(outdoor, tilesUrl, origin),
        satellite: satellite && liveStyle(satellite, tilesUrl, origin, 'satellite'),
    };
    registerProtocols();
    const terrain: Terrain = terrainOf(outdoor, tilesUrl, origin);
    // Begun now, so that they are ready when the base map has been drawn.
    void startContours(terrain.tiles);

    let layer: BaseLayer = satellite ? 'satellite' : 'outdoor';
    /** The layer last asked for: a slow style fetch that has been overtaken by a later press is dropped. */
    let chosen: BaseLayer = layer;
    let details = options.details;
    let position: GeoFix | null = null;
    let line: Array<Array<[number, number]>> = [];
    let tracks: Array<Array<[number, number]>> = [];
    /** The trip of each line of `tracks`, for a press on a line. */
    let trackOwners: ReadonlyArray<string> = [];
    let allHeat: HeatTrails | null = null;
    let heat: HeatTrails | null = null;
    let allTracks: Lines = [];
    let allOwners: ReadonlyArray<string> = [];
    let matching: Set<string> | null = null;
    let selectedTrack: string | undefined;
    let picking = false;
    let reviewLine: Lines | null = null;
    let followRoute: Lines | null = null;
    let followWalked: Lines = [];
    let followGoal: [number, number] | null = null;
    let follow = false;
    let moved = options.camera !== undefined;
    let gone = false;
    let zones: ReadonlyArray<{ lat: number; lon: number; radius: number }> = [];
    let placing: number | null = null;
    let placingFoot = 0;
    /**
     * What the map draws in, from the page's tokens (`tokens.css`), read once: the same in both themes, so none is read again.
     */
    const colour = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const paint = {
        walk: colour('--walk'),
        zone: colour('--zone'),
        ring: colour('--ring'),
        start: colour('--start'),
        track: colour('--track'),
        follow: colour('--follow'),
        heat: [
            colour('--heat-low'),
            colour('--heat-two'),
            colour('--heat-three'),
            colour('--heat-mid'),
            colour('--heat-six'),
            colour('--heat-eight'),
            colour('--heat-high'),
            colour('--heat-visit-edge'),
        ] as const,
    };
    let atMinZoom = false;
    let atMaxZoom = false;
    /** No tile of the base map came (`tile-watch.ts`), and parts of the map are missing still after another try. */
    let noTiles = false;
    let partsMissing = false;
    /** The chosen layer's style did not come. The map stays as it was until it does. */
    let styleLost = false;
    /** How the map is turned, in steps that an arrow on the page can be seen to move by. */
    let bearing = 0;
    const tell = () =>
        options.onView?.({ atMinZoom, atMaxZoom, tilesFailed: noTiles || partsMissing || styleLost, bearing });
    const tiles = createTileWatch((failed) => {
        noTiles = failed;
        tell();
    });

    // The credit of the style's own basemap goes to kart3d's placeholder, which carries it as the one
    // raster basemap kart3d insists on.
    const basemap = outdoor.sources.basemap;
    const hillshade = outdoor.layers.filter((layer) => layer.type === 'hillshade').map((layer) => layer.id);
    let viewer: ReturnType<typeof createMapViewer>;
    try {
        viewer = createMapViewer(host, {
            // Flat first: no terrain to fetch before the first picture, and 3D is one press away.
            mode: '2d',
            // The style is one light look; kart3d's dark theme dims only its own layers.
            theme: 'light',
            // The page has its own tool column and its own credits (`MapCredits.vue`).
            controls: false,
            credits: false,
            hostCamera: false,
            basemap: PLACEHOLDER_ID,
            strings: kartStrings(options.locale),
            center: options.camera
                ? [options.camera.lon, options.camera.lat]
                : ((outdoor as unknown as { center?: [number, number] }).center ?? [8.8, 61.5]),
            zoom: options.camera ? options.camera.zoom : ((outdoor as unknown as { zoom?: number }).zoom ?? 9),
            bearing: options.camera ? options.camera.bearing : 0,
            sources: {
                basemaps: {
                    [PLACEHOLDER_ID]: {
                        tiles: PLACEHOLDER_TILE,
                        tileSize: 256,
                        maxzoom: 14,
                        attribution: basemap && 'attribution' in basemap ? (basemap.attribution ?? '') : '',
                    },
                },
                terrain: {
                    tiles: terrain.tiles,
                    tileSize: TERRAIN_TILE_SIZE,
                    maxzoom: TERRAIN_MAXZOOM,
                    encoding: 'terrarium',
                    attribution: terrain.credit,
                },
            },
        });
    } catch {
        options.onProblem?.('no-webgl');
        throw new Error('the browser gave no WebGL');
    }
    // No WebGL: kart3d makes no map, and tells so in its state. The page says it in its own words.
    if (viewer.getState().error?.code === 'webgl_missing') {
        viewer.destroy();
        options.onProblem?.('no-webgl');
        throw new Error('the browser gave no WebGL');
    }
    nameMap(host, options.locale);
    // kart3d's status line (a terrain that is loading or did not come) is made for the top of its map, where the place card and
    // the tools lie over it on a phone: the middle of the map is clear of both. Set here and not in `map.css`, which the page
    // loads up front and which must hold no kart3d rule (`tests/bundle/gpx.test.mjs`).
    const top = host.querySelector<HTMLElement>('.kart3d-top');
    if (top) Object.assign(top.style, { alignSelf: 'center', paddingTop: '0' });
    /** The viewer's MapLibre map: kart3d hands it out with the first style, and it is the same object for the viewer's life. */
    let map!: MapLibreMap;
    const ink = colour('--map-paper-ink');
    // The chosen one's colour is the finder's own (`route-finder.css`), which is not there before the finder is.
    const course = (id: string, token: string) =>
        courseLayer(
            () => map,
            id,
            () => ({ colour: colour(token), ring: paint.ring, ink }),
        );
    const courses = {
        follow: course('follow-course', '--follow'),
        chosen: course('chosen-course', '--found-route'),
    };
    /**
     * MapLibre gathers the credits of the sources that are drawn and keeps them current. Only its text is used, in the page's own
     * box (`MapCredits.vue`): `compact` would bring the library's button, which shuts at every drag and rings blue at a click.
     */
    const credits = new AttributionControl({ compact: false });
    /** The scale bar (`map-scale`), metric. */
    const scale = new ScaleControl({ maxWidth: SCALE_WIDTH_PX, unit: 'metric' });
    /** The credits and the scale bar, on the first style only: a style made again keeps its controls. */
    const addControls = () => {
        const bar = scale.onAdd(map);
        bar.dataset.testid = 'map-scale';
        options.onCredits?.(credits.onAdd(map), bar);
    };

    // The position's dot: a marker, so that the heading is a rotation of one element and the dot stays crisp at every zoom.
    const dot = document.createElement('div');
    dot.className = 'position-dot';
    dot.dataset.testid = 'map-position';
    dot.innerHTML = '<span class="position-heading"></span><span class="position-centre"></span>';
    const marker = new Marker({ element: dot, rotationAlignment: 'map', pitchAlignment: 'map' });
    let markerOn = false;

    const linesData = (lines: Lines | null) => ({
        type: 'Feature' as const,
        properties: {},
        geometry: { type: 'MultiLineString' as const, coordinates: lines ?? [] },
    });
    /** The walk's line. A segment of one point has no length to draw. */
    const lineData = () => linesData(line.filter((segment) => segment.length > 1));
    const heatData = () => ({ type: 'FeatureCollection' as const, features: heat?.features ?? [] });
    /** The dot where the walk began: the first point of its first segment, none before there is one. */
    const startData = () => ({
        type: 'Feature' as const,
        properties: {},
        geometry: { type: 'MultiPoint' as const, coordinates: line[0]?.[0] ? [line[0][0]] : [] },
    });

    const ringData = () => ({
        type: 'Feature' as const,
        properties: {},
        geometry: position
            ? accuracyRing(position, position.h_acc ?? 0)
            : { type: 'Polygon' as const, coordinates: [] },
    });

    /**
     * The place under the crosshair: the map's centre, except while a tilted or raised camera is on its way. MapLibre lifts the
     * camera's target to the ground only as the ease goes, so the centre is then not yet what the screen's middle shows.
     */
    const screenMiddle = () => {
        if (!map.isMoving() || (map.getPitch() === 0 && !map.getTerrain())) return map.getCenter();
        const { clientWidth, clientHeight } = map.getContainer();
        return map.unproject([clientWidth / 2, (clientHeight - placingFoot) / 2]);
    };

    /** The zones as drawn, and the circle being placed at the middle of the screen. A circle's polygon is `accuracyRing`'s. */
    const zoneData = () => {
        const circles = zones.map((zone) => accuracyRing(zone, zone.radius));
        if (placing !== null) {
            const { lng, lat } = screenMiddle();
            circles.push(accuracyRing({ lat, lon: lng }, placing));
        }
        return {
            type: 'Feature' as const,
            properties: {},
            geometry: { type: 'MultiPolygon' as const, coordinates: circles.map((circle) => circle.coordinates) },
        };
    };
    /**
     * The base layer's style on kart3d's map: its sources and layers under kart3d's hidden placeholder, so that kart3d's
     * hillshade and everything of ours lie over them. Nothing is added twice, so a style made again takes it as a no-op.
     */
    function installBase() {
        if (layer === 'satellite' && !options.satelliteAllowed()) layer = chosen = 'outdoor';
        const style = styles[layer]!;
        if (style.glyphs) map.setGlyphs(style.glyphs);
        if (typeof style.sprite === 'string') map.setSprite(style.sprite);
        for (const [id, source] of Object.entries(style.sources)) if (!map.getSource(id)) map.addSource(id, source);
        const before = map.getLayer(PLACEHOLDER_LAYER) ? PLACEHOLDER_LAYER : undefined;
        // A style switch retains our overlays. Insert the new ground below them, and names above.
        const ground = map.getLayer('heat-visits')
            ? (map.getLayersOrder().find((id) => id.startsWith('found-') || id === 'heat-visits') ?? 'heat-visits')
            : before;
        for (const base of style.layers)
            if (!map.getLayer(base.id)) map.addLayer(base, base.type === 'symbol' ? before : ground);
        showDetails(map, style.layers, details);
        // The placeholder asks for no tile, and kart3d does not show it again once hidden.
        if (before) map.setLayoutProperty(PLACEHOLDER_LAYER, 'visibility', 'none');
        showHillshade(viewer.getState().mode);
    }
    /**
     * Takes the base layer's own sources and layers off the map, and the contours with them (their lines sit among its layers,
     * under its roads, and are put back in place by `installContours`). Kart3d's own layers, the terrain, the sky and everything
     * of ours stay: the style is never replaced (`setStyle` would wipe the terrain), so a base layer is switched by taking its
     * parts off and putting the other's on.
     */
    function removeBase(which: BaseLayer) {
        removeContours(map);
        const { sources, layers } = styles[which]!;
        for (const { id } of layers.toReversed()) if (map.getLayer(id)) map.removeLayer(id);
        for (const id of Object.keys(sources)) if (map.getSource(id)) map.removeSource(id);
    }
    /**
     * Whether the base map has been drawn once. The hillshade and the contours are the look of the ground, and their terrain
     * tiles are three times the bytes of the map's own: asked for together, a phone on a slow network waits for all
     * of them before it shows a road.
     */
    let baseDrawn = false;
    let stopContours = () => {};
    /**
     * The contour lines and labels over the base layer that is on (once the contour worker is up). A second call does nothing.
     */
    function installContours() {
        if (!baseDrawn) return;
        stopContours();
        stopContours = whenContours(terrain.tiles, () => {
            if (!map.getStyle()) return;
            installLiveContours(map, map.getStyle().layers, terrain.credit);
            showDetails(map, styles[layer]!.layers, details);
        });
    }
    /** The style's hillshade is shown flat and hidden in 3D, where kart3d's own shading is on: both would be twice the shade. */
    function showHillshade(mode: MapMode) {
        for (const id of hillshade)
            if (map.getLayer(id))
                map.setLayoutProperty(id, 'visibility', baseDrawn && mode === '2d' ? 'visible' : 'none');
    }

    /** Pointing at one of My tracks (`track-pointing.ts`): made once the map is there, and put on with each style. */
    let pointing: ReturnType<typeof trackPointing> | undefined;
    /** What else of ours comes and goes: made with the map, as `pointing` is. */
    let quietTracks = false;
    const behindReviewOrCard = () => quietTracks || !!reviewLine;
    let fades: Record<'heat' | 'review' | 'followed', ReturnType<typeof layerFade>> | undefined;
    /**
     * Puts a source of ours on the style, and says whether it is new and so lacks its layers. One that is there is given what it
     * is to have now: a style made again after the graphics context was away has the data of when it went.
     */
    function added(source: string, data: Parameters<GeoJSONSource['setData']>[0]) {
        const held = map.getSource<GeoJSONSource>(source);
        if (held) void held.setData(data);
        else map.addSource(source, { type: 'geojson', data });
        return !held;
    }
    /**
     * Gives a source of ours new data. Before the first style is on there is no source yet, and `install` gives it the data then.
     */
    const redraw = (source: string, data: Parameters<GeoJSONSource['setData']>[0]) =>
        void map.getSource<GeoJSONSource>(source)?.setData(data);
    /** Puts everything of ours on the style that is on now. A second call adds nothing twice. */
    function install() {
        if (gone) return;
        installBase();
        // Leave the names above every trail, with public routes below the heat trails (R30).
        const names = map.getLayer('water-name') ? 'water-name' : undefined;
        if (added(HEAT_SOURCE, heatData()))
            for (const trail of heatLayers(paint.heat, layer === 'satellite')) map.addLayer(trail, names);
        // My tracks lie under the walk's line (R41).
        if (added(TRACKS_SOURCE, linesData(tracks))) {
            map.addLayer(
                {
                    id: 'my-tracks-casing',
                    type: 'line',
                    source: TRACKS_SOURCE,
                    layout: { 'line-join': 'round', 'line-cap': 'round' },
                    paint: { 'line-color': paint.ring, 'line-width': 6, 'line-opacity': 0.82 },
                },
                names,
            );
            map.addLayer(
                {
                    id: 'my-tracks',
                    type: 'line',
                    source: TRACKS_SOURCE,
                    layout: { 'line-join': 'round', 'line-cap': 'round' },
                    paint: { 'line-color': paint.track, 'line-width': 3.5 },
                },
                names,
            );
        }
        // The trip that is pointed at is drawn once more, over the others and under the review.
        pointing ??= trackPointing(map, {
            tracks: () => ({ lines: tracks, owners: trackOwners }),
            heat: () => heat,
            marker: (uuid) => markers.get(uuid)?.element,
            words: (uuid) => options.trackWords?.(uuid) ?? null,
            told: (uuid) => options.onTrack?.(uuid),
            aerial: () => layer === 'satellite',
            colours: { track: paint.track, casing: paint.ring },
            before: names ?? `${REVIEW_SOURCE}-casing`,
        });
        pointing.install();
        // The trip in review: solid, 5 px, `--track` on a white casing of 8 px (R41). The route being followed is wide and in its
        // own colour (R27), over the review's line, which closes when following starts.
        for (const [source, lines, stroke, width, casing] of [
            [REVIEW_SOURCE, reviewLine, paint.track, 5, 8],
            [FOLLOW_SOURCE, followRoute, paint.follow, FOLLOW_WIDTH, byZoom(5.5, 14)],
        ] as const) {
            if (!added(source, linesData(lines))) continue;
            map.addLayer({
                id: `${source}-casing`,
                type: 'line',
                source,
                layout: { 'line-join': 'round', 'line-cap': 'round' },
                paint: { 'line-color': paint.ring, 'line-width': casing, 'line-opacity': 0.95 },
            });
            map.addLayer({
                id: source,
                type: 'line',
                source,
                layout: { 'line-join': 'round', 'line-cap': 'round' },
                paint: { 'line-color': stroke, 'line-width': width },
            });
        }
        // What of it has been walked is pale: 68 % of the casing's white over it leaves 32 % of its colour.
        if (added(WALKED_SOURCE, linesData(followWalked))) {
            map.addLayer({
                id: WALKED_SOURCE,
                type: 'line',
                source: WALKED_SOURCE,
                layout: { 'line-join': 'round', 'line-cap': 'butt' },
                paint: { 'line-color': paint.ring, 'line-width': FOLLOW_WIDTH, 'line-opacity': 0.68 },
            });
        }
        // The walk: a solid line of 4.4 px on a white casing of 7.5 px at 95 %, over the wide one of a
        // route, and a dot where it began.
        if (added(LINE_SOURCE, lineData())) {
            map.addLayer({
                id: 'record-line-casing',
                type: 'line',
                source: LINE_SOURCE,
                layout: { 'line-join': 'round', 'line-cap': 'round' },
                paint: { 'line-color': paint.ring, 'line-width': 7.5, 'line-opacity': 0.95 },
            });
            map.addLayer({
                id: 'record-line',
                type: 'line',
                source: LINE_SOURCE,
                layout: { 'line-join': 'round', 'line-cap': 'round' },
                paint: { 'line-color': paint.walk, 'line-width': 4.4 },
            });
        }
        if (added(START_SOURCE, startData())) {
            map.addLayer({
                id: 'record-start',
                type: 'circle',
                source: START_SOURCE,
                paint: {
                    'circle-color': paint.start,
                    'circle-radius': 6,
                    'circle-stroke-color': paint.ring,
                    'circle-stroke-width': 3,
                },
            });
        }
        // The accuracy ring: a fill at 12 % and an edge of 1 px at 52 %.
        if (added(RING_SOURCE, ringData())) {
            map.addLayer({
                id: 'position-ring',
                type: 'fill',
                source: RING_SOURCE,
                paint: { 'fill-color': paint.walk, 'fill-opacity': 0.12 },
            });
            map.addLayer({
                id: 'position-ring-edge',
                type: 'line',
                source: RING_SOURCE,
                paint: { 'line-color': paint.walk, 'line-width': 1, 'line-opacity': 0.52 },
            });
        }
        if (added(ZONE_SOURCE, zoneData())) {
            map.addLayer({
                id: 'hidden-zones-fill',
                type: 'fill',
                source: ZONE_SOURCE,
                paint: { 'fill-color': paint.zone, 'fill-opacity': 0.18 },
            });
            map.addLayer({
                id: 'hidden-zones-edge',
                type: 'line',
                source: ZONE_SOURCE,
                paint: { 'line-color': paint.zone, 'line-width': 2, 'line-dasharray': [2, 2] },
            });
        }
        fades ??= {
            heat: layerFade(map, HEAT_LAYERS, { full: () => (behindReviewOrCard() ? 0.32 : 1) }),
            review: layerFade(map, [`${REVIEW_SOURCE}-casing`, REVIEW_SOURCE]),
            followed: layerFade(map, [`${FOLLOW_SOURCE}-casing`, FOLLOW_SOURCE, WALKED_SOURCE]),
        };
        for (const { dress } of Object.values(fades)) dress();
        courses.follow.install();
        courses.chosen.install();
        installContours();
    }
    /**
     * Whether the tiles of this source say if the network is there: only the base style's own do. Not the contours (made here),
     * kart3d's terrain (its status line tells for itself), or anything another part of the page lays over the map.
     */
    const watched = (sourceId?: string) => sourceId! in styles[layer]!.sources;
    // kart3d tells us when the map has a style that takes layers: now or soon for the first, and again for every one made after
    // (a restored graphics context). The map comes with the first.
    let stopStyle: () => void = () => {};
    await new Promise<void>((ready) => {
        stopStyle = viewer.onStyleLoad((event) => {
            map = event.map;
            if (!event.reloaded) addControls();
            followContourWorkers(map);
            install();
            ready();
        });
    });
    map.once('idle', () => {
        baseDrawn = true;
        showHillshade(viewer.getState().mode);
        installContours();
    });
    const startView = { center: map.getCenter(), zoom: map.getZoom() };
    /** The zoom buttons are disabled at the ends of the range. */
    const showZoom = () => {
        const [min, max, zoom] = [map.getMinZoom(), map.getMaxZoom(), map.getZoom()];
        const [nextMin, nextMax] = [zoom <= min + 0.01, zoom >= max - 0.01];
        if (nextMin === atMinZoom && nextMax === atMaxZoom) return;
        [atMinZoom, atMaxZoom] = [nextMin, nextMax];
        tell();
    };
    map.on('zoom', showZoom);
    showZoom();
    // Flat or 3D, from kart3d's state: it also falls back to flat when the terrain does not come.
    const terrainChange = terrainFade(map, host);
    let mode = viewer.getState().mode;
    const stopState = viewer.on('state', (state) => {
        terrainChange.status(state);
        showHillshade(state.mode);
        if (state.mode === mode) return;
        mode = state.mode;
        options.onMode?.(mode);
    });
    options.onMode?.(mode);
    /**
     * Moves the map to a link's camera pose and mode. Calling `map.jumpTo` right after `viewer.setMode` cancels
     * kart3d's own 600 ms pitch ease before the next frame, so the link's bearing and pitch (including 0 in 3D) hold
     * with no visible jump; in 2D the synchronous `moveend` also runs kart3d's `setMaxPitch(0)`.
     */
    const applyCamera = (camera: MapCamera) => {
        terrainChange.cut();
        moved = true;
        follow = false;
        if (viewer.getState().mode !== camera.mode) viewer.setMode(camera.mode);
        // The page's own address, edited or gone back to, names the middle the map already has, rounded to a quarter of a pixel
        // (`writeView`). The map then keeps its middle to the last decimal, so that nobody has looked anywhere new.
        const here = map.getCenter();
        const halfPixel = 180 / (512 * 2 ** map.getZoom());
        const stands = Math.hypot(here.lat - camera.lat, here.lng - camera.lon) < halfPixel;
        map.jumpTo(
            {
                center: stands ? [here.lng, here.lat] : [camera.lon, camera.lat],
                zoom: camera.zoom,
                bearing: camera.bearing,
                pitch: camera.mode === '3d' ? camera.pitch : 0,
            },
            // A link somebody followed looks somewhere new, unless it names where the map stands (`looked`, below).
            looks,
        );
    };
    /** Sent with a camera call that looks somewhere, as a person's own moves carry `originalEvent` (`looked`, below). */
    const looks = { looks: true };
    if (options.camera?.mode === '3d') applyCamera(options.camera);
    const lostTiles = watchLostTiles(map, {
        terrain: terrain.tiles,
        satelliteAllowed: () => options.satelliteAllowed(),
        onMissing: (missing) => {
            partsMissing = missing;
            tell();
        },
    });
    // Having a listener keeps MapLibre from writing every error to the console; a lost tile is expected, the rest is logged.
    map.on('error', (event) => {
        if (!isLostTile(event)) return console.error(event.error);
        if (watched((event as unknown as { sourceId?: string }).sourceId)) tiles.lost();
    });
    map.on('data', (event) => {
        const { dataType, tile, sourceId } = event as unknown as {
            dataType?: string;
            tile?: unknown;
            sourceId?: string;
        };
        if (dataType === 'source' && tile !== undefined && watched(sourceId)) tiles.loaded();
    });
    map.on('idle', () => tiles.idle(lostTiles.whole()));

    const showWalked = () => redraw(WALKED_SOURCE, linesData(followWalked));
    const showZones = () => redraw(ZONE_SOURCE, zoneData());
    // The circle being placed stays under the crosshair while the map moves under it, and once more when it has stopped.
    const followPlacing = () => placing !== null && showZones();
    map.on('move', followPlacing);
    map.on('moveend', followPlacing);

    // Where the map was last looked at, which the weather asks about (R46): the start view, then wherever a person, a locate,
    // follow or a fit takes it. A shift the page's layout makes (`resize`, and MapLibre's own at a new size) and any other
    // move the map makes by itself leave it where it was: nobody looked anywhere new, and asking about the shifted middle
    // would give a hidden zone away.
    let looked = { lat: startView.center.lat, lon: startView.center.lng, zoom: startView.zoom };
    /** The middle where the map last stopped, whatever moved it. */
    let stopped = startView.center;
    let looking = false;
    map.on('move', (event) => {
        const { originalEvent, looks } = (event ?? {}) as { originalEvent?: unknown; looks?: boolean };
        if (originalEvent || looks) looking = true;
    });
    // The page asks the server about a view once it has stopped moving, and once when the map is up.
    const settled = () => {
        const bounds = map.getBounds();
        const centre = map.getCenter();
        if (looking) {
            // A zoom or a turn about the middle looks nowhere new, also where the layout had shifted the middle, until it
            // has put the place outside the view: nobody is looking at what they cannot see.
            const stays =
                Math.abs(centre.lat - stopped.lat) + Math.abs(centre.lng - stopped.lng) <= 1e-6 &&
                bounds.contains([looked.lon, looked.lat]);
            const { lat, lon } = stays ? looked : { lat: centre.lat, lon: centre.lng };
            looked = { lat, lon, zoom: map.getZoom() };
            looking = false;
        }
        stopped = centre;
        options.onSettled?.({
            west: bounds.getWest(),
            south: bounds.getSouth(),
            east: bounds.getEast(),
            north: bounds.getNorth(),
            zoom: map.getZoom(),
            at: { ...looked },
        });
    };
    map.on('moveend', settled);
    /** The name nearest to the middle, of those that can be read on the map now. */
    const nearName = () => {
        const layers = NAMES.filter((id) => map.getLayer(id));
        const middle = map.project(map.getCenter());
        let [name, nearest] = [null as string | null, Infinity];
        for (const { geometry, properties } of layers.length ? map.queryRenderedFeatures({ layers }) : []) {
            if (geometry.type !== 'Point' || !properties.name) continue;
            const { x, y } = map.project(geometry.coordinates as [number, number]);
            const away = Math.hypot(x - middle.x, y - middle.y);
            if (away < nearest) [name, nearest] = [String(properties.name), away];
        }
        return name;
    };
    let rested = true;
    map.on('moveend', () => (rested = false));
    map.on('idle', () => {
        if (rested) return;
        rested = true;
        const { lat, lng } = map.getCenter();
        const metresPerPixel = (EQUATOR_M * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** map.getZoom());
        options.onRest?.({ lat, lon: lng, near: nearName(), width: metresPerPixel * host.clientWidth });
    });
    const turnedTo = () => {
        const next = Math.round(map.getBearing() / 5) * 5;
        if (next === bearing) return;
        bearing = next;
        tell();
    };
    map.on('rotate', turnedTo);
    turnedTo();
    map.on('moveend', () => {
        courses.follow.turned();
        courses.chosen.turned();
    });
    map.once('load', () => {
        rested = false;
        settled();
    });

    // One footprint at the selected walk's start. A trip may still be loading when the map starts.
    let starts: readonly TripMarker[] = [];
    const markers = new Map<string, { marker: Marker; element: HTMLButtonElement; key: string }>();
    const markerElement = (trip: TripMarker) => {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = 'map-marker';
        element.dataset.testid = `map-marker-${trip.uuid}`;
        // The paths are our own file's (`map-icons.ts`, handed in by the page), never a visitor's text.
        element.innerHTML = `<span class="map-marker-mark comes"><svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${options.markerIcon}</svg></span>`;
        element.addEventListener('click', () => options.onMarker?.(trip.uuid));
        pointing!.watch(element, trip.uuid, [trip.lon, trip.lat]);
        return element;
    };
    /**
     * The review's dot fades with its line. The library sets its style, so this is an animation over that, and it leaves nothing
     * behind: the library dims the dot where a mountain hides it.
     */
    const fadeDot = (opacity: [number, number]) =>
        canMove(reviewDot) ? reviewDot.animate({ opacity }, { duration: SMALL_MS, easing: EASE }) : null;
    async function takeDot() {
        reviewDotOn = false;
        await fadeDot([1, 0])?.finished;
        if (!reviewDotOn) reviewMarker.remove();
    }
    /** Footprints that are no longer wanted fade out, out of reach, before they go. The library owns the button itself. */
    const withdrawn = new Set<Marker>();
    async function withdraw({ marker, element }: { marker: Marker; element: HTMLButtonElement }) {
        const mark = element.querySelector<HTMLElement>('.map-marker-mark');
        element.inert = mark!.inert = true;
        withdrawn.add(marker);
        await easedOut(mark);
        marker.remove();
        withdrawn.delete(marker);
    }
    /** A finger can land a little to either side of the visible stroke. */
    function onLine(layer: string, { x, y }: { x: number; y: number }) {
        return (
            map.getLayer(layer) &&
            map.queryRenderedFeatures(
                [
                    [x - PRESS_PX, y - PRESS_PX],
                    [x + PRESS_PX, y + PRESS_PX],
                ],
                { layers: [layer] },
            ).length > 0
        );
    }
    // A press on the followed route, while the page asks for a goal on it. Before the tracks', which may lie under it.
    map.on('click', (event) => {
        // While a zone is placed a press brings the place to the crosshair, for whoever cannot drag the map there (WCAG 2.5.7).
        // The second of two is a zoom's.
        if (placing !== null) {
            event.preventDefault();
            if (event.originalEvent.detail > 1) return;
            options.onUserMove();
            return void move([event.lngLat.lng, event.lngLat.lat]);
        }
        const target = event.originalEvent?.target;
        if (target instanceof Element && target.closest('.map-marker')) return event.preventDefault();
        if (event.defaultPrevented) return;
        if (reviewLine) {
            event.preventDefault();
            if (!map.isMoving() && !onLine(REVIEW_SOURCE, event.point)) options.onReviewOutside?.();
            return;
        }
        if (!options.followedPressable?.() || !onLine(FOLLOW_SOURCE, event.point)) return;
        const { x, y } = event.point;
        event.preventDefault();
        const goal = followGoal && map.project(followGoal);
        const again = !!goal && Math.hypot(goal.x - x, goal.y - y) <= 2 * PRESS_PX;
        options.onFollowed?.({ lat: event.lngLat.lat, lon: event.lngLat.lng }, again);
    });
    // A press on one of My tracks' lines opens that trip, as its footprints do (R41). A press on a footprints button is theirs
    // alone (its element is in the map's container, so the click reaches the map too), and a drag is no click.
    map.on('click', (event) => {
        if (event.defaultPrevented || picking) return;
        // What is in front under a mouse is what a press there opens (`track-pointing.ts`); a finger has nothing in front.
        const hits = heat ? new Set<string>() : undefined;
        const owner = pointing!.at(event.point, hits);
        if (!owner) return;
        // Nothing drawn under the track answers the same press (the route finder's paths).
        event.preventDefault();
        if (hits?.size) {
            const walks = [...hits].flatMap((id) => heat!.groups.get(id)!);
            if (walks.length > 1) {
                walks.sort((a, b) => b.startedAtMs - a.startedAtMs);
                options.onHeat?.(walks.map((walk) => walk.uuid));
                return;
            }
        }
        options.onMarker?.(owner);
    });
    /** The dot the review's handle moves along its line: 8 px in `--here` with a 3 px white ring (R41). */
    const reviewDot = document.createElement('div');
    reviewDot.className = 'review-dot';
    reviewDot.dataset.testid = 'map-review-dot';
    const reviewMarker = new Marker({ element: reviewDot });
    let reviewDotOn = false;

    // A move the person made ends follow; one the map made itself (an easeTo) has no `originalEvent`.
    const release = (event: { originalEvent?: unknown }) => {
        moved = true;
        if (event.originalEvent) {
            terrainChange.cut();
            options.onUserMove();
        }
    };
    // Keyboard panning reports movestart without a drag. Programmatic moves have no original event.
    map.on('movestart', (event) => {
        if (event.originalEvent) release(event);
    });
    // kart3d eases the tilt itself when 3D is turned on or off: only a pitch the person made (two fingers, Ctrl-drag) counts.
    map.on('pitchstart', (event) => {
        if (event.originalEvent) release(event);
    });
    map.on('dragstart', release);
    map.on('rotatestart', release);
    map.on('zoomstart', release);

    const move = (centre: [number, number], bearing?: number, zoom?: number) =>
        map.easeTo(
            {
                center: centre,
                ...(bearing === undefined ? {} : { bearing }),
                ...(zoom === undefined ? {} : { zoom }),
                duration: reduced() ? 0 : 600,
            },
            looks,
        );

    const room = (): Padding => {
        const panes = panesOver(host);
        const words = !reviewLine && courses.follow.shown();
        if (panes) return clearOf(panes, words ? PANE_MARGIN.outing : PANE_MARGIN.line);
        const edges = FIT_PADDING[host.clientHeight < 530 ? 'low' : 'map'];
        return fitPadding(words ? { ...edges, ...WORDS_ROOM } : edges, host);
    };
    /** What was framed last, and the window's width then, until the map is moved to look elsewhere. */
    let held: { bounds: LngLatBounds; width: number } | null = null;
    const frame = (bounds: LngLatBounds, data: object) =>
        map.fitBounds(
            bounds,
            { padding: room(), maxZoom: FIT_MAX_ZOOM, duration: reduced() ? 0 : 600 },
            { ...data, framing: true },
        );
    map.on('movestart', (event) => {
        const { originalEvent, looks, framing } = event as {
            originalEvent?: unknown;
            looks?: boolean;
            framing?: boolean;
        };
        if ((originalEvent || looks) && !framing) held = null;
    });
    // A phone or a tablet that is turned has its panes elsewhere, and what lay between them may be under one: it is framed again.
    // Only for another width: a keyboard or the browser's own bars change the height alone, and move nothing.
    let turned: ReturnType<typeof setTimeout> | undefined;
    const onTurn = () => {
        clearTimeout(turned);
        turned = setTimeout(() => {
            if (!held || held.width === innerWidth || !panesOver(host)) return;
            held.width = innerWidth;
            // The page's own move, so it is no look (`looked`, above).
            frame(held.bounds, {});
        }, TURNED_MS);
    };
    window.addEventListener('resize', onTurn);

    const styleRetry = createRetry(() => void showChosen());
    function loseStyle(lost: boolean) {
        if (lost) styleRetry.failed();
        else styleRetry.done();
        if (lost === styleLost) return;
        styleLost = lost;
        tell();
    }
    /** Puts the layer that was chosen last on the map, once its style is here. */
    async function showChosen() {
        // The permission may have been withdrawn since it was chosen.
        if (chosen === 'satellite' && !options.satelliteAllowed()) chosen = 'outdoor';
        const next = chosen;
        try {
            styles[next] ??= liveStyle(await fetchStyle(next), tilesUrl, origin, next);
        } catch {
            // A layer that was chosen since has its own answer.
            if (!gone && chosen === next) loseStyle(true);
            return;
        }
        if (gone || chosen !== next) return;
        loseStyle(false);
        if (next === layer) return;
        terrainChange.cut();
        const before = layer;
        layer = next;
        // The base layer's parts are swapped on the map the viewer made; the terrain, the tilt
        // and what is ours are not touched, but for the rim that the heat has over photographs.
        removeBase(before);
        installBase();
        map.setLayoutProperty(HEAT_EDGE, 'visibility', rimmed(layer === 'satellite'));
        installContours();
        // What the other layer lacked is not missing any more.
        lostTiles.again();
        pointing!.restyled();
    }

    function footprint() {
        const uuid = selectedTrack;
        const at = uuid ? pointing!.linesOf(uuid)[0]?.[0] : undefined;
        const name = uuid && at ? options.trackWords?.(uuid)?.name : undefined;
        const start = uuid ? starts.find((trip) => trip.uuid === uuid) : undefined;
        const selected = uuid && at && name ? { uuid, name, lon: at[0], lat: at[1] } : start;
        const wanted = selected ? [selected] : [];
        for (const [uuid, held] of markers) {
            if (selected?.uuid !== uuid) {
                void withdraw(held);
                markers.delete(uuid);
            }
        }
        for (const trip of wanted) {
            const { uuid } = trip;
            const key = `${trip.name}|${trip.lon}|${trip.lat}`;
            const held = markers.get(uuid);
            if (held && held.key === key) continue;
            held?.marker.remove();
            const element = markerElement(trip);
            element.setAttribute('aria-label', trip.name);
            const footprints = new Marker({ element }).setLngLat([trip.lon, trip.lat]).addTo(map);
            markers.set(uuid, { marker: footprints, element, key });
        }
        pointing!.redrawn();
    }

    /** Mine filters the same geometry for drawing and hit testing. The first matching walk may
     * be different from the one that originally stood for a group of identical lines. */
    function matchingHeat(): HeatTrails | null {
        if (!allHeat || !matching) return allHeat;
        const kept: HeatTrails = { features: [], lines: [], owners: [], groups: new Map() };
        const owners = new Map<string, string>();
        for (const [key, group] of allHeat.groups) {
            const walks = group.filter((walk) => matching!.has(walk.uuid));
            if (!walks.length) continue;
            const first = walks[0]!.uuid;
            owners.set(key, first);
            kept.groups.set(first, walks);
        }
        for (const [i, key] of allHeat.owners.entries()) {
            const first = owners.get(key);
            if (!first) continue;
            kept.features.push(allHeat.features[i]!);
            kept.lines.push(allHeat.lines[i]!);
            kept.owners.push(first);
        }
        return kept;
    }

    function showHeat() {
        heat = matchingHeat();
        if (selectedTrack) footprint();
        else pointing!.redrawn();
        fades!.heat.show(!!heat?.features.length, () => redraw(HEAT_SOURCE, heatData()));
    }

    /** Keep the filter independent of the data that arrives as the map moves. */
    function showTracks() {
        if (matching) {
            const kept = allTracks.flatMap((_, i) => (matching!.has(allOwners[i]!) ? [i] : []));
            tracks = kept.map((i) => allTracks[i]!);
            trackOwners = kept.map((i) => allOwners[i]!);
        } else {
            tracks = allTracks;
            trackOwners = allOwners;
        }
        pointing!.present(tracks.length > 0, () => redraw(TRACKS_SOURCE, linesData(tracks)));
        pointing!.redrawn();
    }

    const handle: LiveMap = {
        scaleWidth: SCALE_WIDTH_PX,
        async setLayer(next) {
            if (next === 'satellite' && !options.satelliteAllowed()) next = 'outdoor';
            if (next === chosen && !styleLost) return;
            chosen = next;
            await showChosen();
        },

        setDetails(next) {
            details = next;
            showDetails(map, styles[layer]!.layers, details);
        },

        setPosition(fix) {
            position = fix;
            if (!fix) {
                marker.remove();
                markerOn = false;
            } else {
                marker.setLngLat([fix.lon, fix.lat]);
                if (!markerOn) {
                    marker.addTo(map);
                    markerOn = true;
                }
                const arrow = dot.querySelector<HTMLElement>('.position-heading');
                if (arrow) {
                    arrow.hidden = fix.bearing === undefined || (fix.speed ?? WALKING_MPS) < WALKING_MPS;
                    arrow.style.transform = `rotate(${fix.bearing ?? 0}deg)`;
                }
                if (!moved && !follow) {
                    // The first fix of a map the person has not touched: the map goes where they are.
                    moved = true;
                    map.jumpTo(
                        { center: [fix.lon, fix.lat], zoom: Math.max(map.getZoom(), 14) },
                        { ...looks, firstFix: true },
                    );
                } else if (follow) {
                    move(
                        [fix.lon, fix.lat],
                        fix.bearing !== undefined && (fix.speed ?? 0) >= WALKING_MPS ? fix.bearing : undefined,
                    );
                }
            }
            redraw(RING_SOURCE, ringData());
        },

        setFollow(on) {
            follow = on;
        },

        centre() {
            if (!position) return;
            move([position.lon, position.lat], undefined, map.getZoom() < STREET_ZOOM ? STREET_ZOOM : undefined);
        },

        setLine(segments) {
            // The recorder makes a new line of every fix; a pause or a note comes with the one the map has.
            if (segments === line) return;
            line = segments;
            redraw(LINE_SOURCE, lineData());
            redraw(START_SOURCE, startData());
        },

        cutFades() {
            terrainChange.cut();
            pointing!.cut();
            for (const fade of [...Object.values(fades!), ...Object.values(courses)]) fade.cut();
            for (const marker of withdrawn) marker.remove();
            withdrawn.clear();
            if (!reviewDotOn) reviewMarker.remove();
        },

        setTracks(lines, owners = []) {
            allTracks = lines;
            allOwners = owners;
            showTracks();
        },

        pointTrack: (track) => pointing!.row(track),
        setTrackPointing: (on) => pointing!.allow(on),
        trackUnder: () => pointing!.over(),
        pickTrails: (on) => {
            picking = on;
        },
        walksAt: (point, reach) => pointing!.walksAt(point, reach),
        matchTracks(ids) {
            if (!ids && !matching) return;
            if (ids && matching?.size === ids.length && ids.every((id) => matching!.has(id))) return;
            matching = ids ? new Set(ids) : null;
            if (allHeat) showHeat();
            showTracks();
        },
        selectTrack(uuid, quiet) {
            const previous = selectedTrack;
            selectedTrack = uuid;
            const before = behindReviewOrCard();
            quietTracks = quiet;
            pointing!.select(uuid, behindReviewOrCard());
            if (before !== behindReviewOrCard()) fades!.heat.dress();
            if (previous !== uuid) footprint();
        },

        zoomIn() {
            map.zoomIn({ duration: reduced() ? 0 : 300 }, looks);
        },

        zoomOut() {
            map.zoomOut({ duration: reduced() ? 0 : 300 }, looks);
        },

        zoomTo(zoom) {
            map.easeTo({ zoom, duration: reduced() ? 0 : 600 }, looks);
        },

        pan: (x, y) => panStep(map, x, y, looks),
        turn: (step) => turnStep(map, step, looks),

        setMode(next) {
            if (baseDrawn && next !== mode) terrainChange.capture();
            viewer.setMode(next);
        },

        setCamera: applyCamera,

        fit(only) {
            const places = framePlaces({ walk: line, review: reviewLine, route: followRoute, tracks, position, only });
            // A fit is the person's own move: follow ends.
            options.onUserMove();
            if (places.length === 0) {
                map.easeTo({ center: startView.center, zoom: startView.zoom, duration: reduced() ? 0 : 600 }, looks);
                return;
            }
            const bounds = places.reduce((box, place) => box.extend(place), new LngLatBounds(places[0], places[0]));
            held = { bounds, width: innerWidth };
            frame(bounds, looks);
        },

        room,

        resize([x, y]) {
            const still = !map.isMoving();
            map.resize();
            if (still && (x || y)) map.panBy([x, y], { duration: 0 });
        },

        reload() {
            tiles.reset();
            // What is on the screen stays, and only what is missing is asked for.
            const asked = lostTiles.again();
            if (styleLost) {
                loseStyle(false);
                return void showChosen();
            }
            if (asked) return;
            // New sources ask for every tile again (kart3d's terrain and ours, the lines and the heat, are left as they are).
            removeBase(layer);
            installBase();
            installContours();
        },

        setMarkers(list) {
            starts = list;
            footprint();
        },

        setReview(line, dot) {
            // The handle and play move the dot ten times a second: the same line is not sent to the map's worker again.
            if (line !== reviewLine) {
                const before = behindReviewOrCard();
                reviewLine = line;
                if (before !== behindReviewOrCard()) {
                    pointing!.select(selectedTrack, behindReviewOrCard());
                    fades!.heat.dress();
                }
                fades!.review.show(!!line, () => {
                    redraw(REVIEW_SOURCE, linesData(line));
                });
            }
            if (!dot) {
                if (reviewDotOn) void takeDot();
                return;
            }
            reviewMarker.setLngLat(dot);
            if (!reviewDotOn) {
                reviewMarker.addTo(map);
                reviewDotOn = true;
                fadeDot([0, 1]);
            }
        },

        setFollowRoute(route) {
            followRoute = route;
            fades!.followed.show(!!route, () => {
                redraw(FOLLOW_SOURCE, linesData(route));
                showWalked();
            });
        },

        setFollowWalked(walked, goal) {
            followWalked = walked;
            followGoal = goal;
            // With the route away it goes with it, once that has faded.
            if (followRoute || walked.length) showWalked();
        },

        setCourse: (of, course) => courses[of].set(course),

        setHeatTrails(trails) {
            allHeat = trails;
            showHeat();
        },

        setZones(next) {
            zones = next;
            showZones();
        },

        setPlacing(radius, foot = 0) {
            placing = radius;
            if (foot !== placingFoot) {
                placingFoot = foot;
                // The same place, in the middle of what is left. Nobody looks anywhere new (`looked`, above).
                map.easeTo({ padding: { top: 0, right: 0, bottom: foot, left: 0 }, duration: reduced() ? 0 : PANE_MS });
            }
            showZones();
        },

        centreOfMap() {
            const { lng, lat } = screenMiddle();
            return { lat, lon: lng };
        },

        camera() {
            const center = map.getCenter();
            const currentMode = viewer.getState().mode;
            return {
                zoom: map.getZoom(),
                lat: center.lat,
                lon: center.lng,
                bearing: map.getBearing(),
                pitch: currentMode === '3d' ? map.getPitch() : 0,
                mode: currentMode,
            };
        },

        lineLength: () => line.reduce((sum, segment) => sum + segment.length, 0),

        remove() {
            gone = true;
            styleRetry.dispose();
            stopContours();
            terrainChange.dispose();
            clearTimeout(turned);
            window.removeEventListener('resize', onTurn);
            pointing?.dispose();
            for (const { stop } of Object.values(fades ?? {})) stop();
            delete (host as unknown as Record<symbol, unknown>)[LIVE_KEY];
            marker.remove();
            reviewMarker.remove();
            courses.follow.dispose();
            courses.chosen.dispose();
            for (const { marker: footprints } of markers.values()) footprints.remove();
            stopState();
            stopStyle();
            // They listen to the map, and were never the map's own controls.
            if (map) {
                credits.onRemove();
                scale.onRemove();
            }
            // kart3d takes the map away (`map.remove()` is not ours to call).
            viewer.destroy();
        },
    };
    const live = Object.assign(handle, {
        map,
        Marker,
        LngLatBounds,
        fetchTerrain: terrain.tiles.startsWith(`pmtiles://${origin}/`) ? terrainFetcher(terrain.tiles) : null,
    });
    (host as unknown as Record<symbol, unknown>)[LIVE_KEY] = live;
    return live;
}
