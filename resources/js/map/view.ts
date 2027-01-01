// What the page's controls may ask of the map without importing it: the map's own code is a chunk loaded after the page is
// up, so a component that needs "the place at the middle of the map" (placing a hidden zone), a zoom step or a fit asks this
// handle, which the map component fills in when the map has started. Until then, and after the map is gone, every call does
// nothing and `centre` answers `null`. The flags are reactive: the buttons that read them redraw.
import { reactive } from 'vue';
import type { Lines } from '../trips/api';
import type { Padding, TrimMap } from './trim-layers';

import type { Box } from '../trips/geometry';

/**
 * What covers the ground goes under the first of these layers that is there: the contours, else the roads of Outdoor, else the
 * tracks of Satellite. Here, because more than one chunk that draws on the map needs it.
 */
export const UNDER = ['contour-minor', 'road-service-casing', 'track'];

/** Camera pose applied from a `/kart` view link (at start or on `hashchange`). */
export interface MapCamera {
    zoom: number;
    lat: number;
    lon: number;
    bearing: number;
    pitch: number;
    mode: '2d' | '3d';
}

/** What the map shows where it stands: its middle, the name nearest to it on the map, and how many metres wide it is there. */
export interface MapAbout {
    lat: number;
    lon: number;
    near: string | null;
    width: number;
}

export interface MapView {
    /** The place at the middle of the map, or `null` while there is no map. */
    centre(): { lat: number; lon: number } | null;
    /** The current camera pose and 2D/3D mode, or `null` while there is no map. */
    camera(): MapCamera | null;
    /**
     * Where the map was last looked at, its middle and zoom: the weather follows it. A person's move, a locate, follow, a fit
     * and a view link change it; a shift the page's layout makes does not (`live-map.ts`). `null` until the map has stopped.
     */
    at: { lat: number; lon: number; zoom: number } | null;
    /** The map could not be started, or has stopped being drawn: what waits for it is to say so. */
    failed: boolean;
    /** The map itself, for a chunk that draws on it (`map/route-layer.ts`); `null` while there is none. */
    live(): Awaited<ReturnType<typeof import('./live').startLiveMap>> | null;
    /** The ground the map showed when it last came to rest, or `null` while there is no map. */
    box: Box | null;
    /** What it showed when it last came to rest, for the words about it (`MapAbout.vue`), or `null` before that. */
    about: MapAbout | null;
    /** How many px the bar of a zone being placed takes of the map's foot, where it would cover the middle; else 0. */
    foot: number;
    /** The screen is moving to another layout, and the map has not its new size yet (`components/map/stage.ts`). */
    staging: boolean;
    /** How the map is turned, in degrees clockwise from north, in steps of a few: for what points at a place. */
    bearing: number;
    pitch: number;
    zoomIn(): void;
    zoomOut(): void;
    /** Eases to this zoom round the same middle. */
    zoomTo(zoom: number): void;
    /** The view on show: flat, or 3D (kart3d's terrain, tilted). The 3D button reads it; the map reports it. */
    mode: '2d' | '3d';
    /** Looks a step to the right and a step down (-1, 0 or 1 each), as a drag would (`MapPad.vue`). */
    pan(x: number, y: number): void;
    /** Turns the map an eighth with the clock (1) or against it (-1), or north up (0). */
    turn(step: 1 | 0 | -1): void;
    /** Tilt a 3D view further from or back towards the vertical. */
    tilt(step: 1 | -1): void;
    /** Asks for flat or 3D; `mode` follows when the map has changed. */
    setMode(mode: '2d' | '3d'): void;
    /** Jumps the camera to a `/kart` view link's pose and switches 2D/3D mode when needed. */
    setCamera(camera: MapCamera): void;
    /** Frames what is drawn (R38), or those lines alone, clear of the panes over the map. */
    fit(only?: Lines): void;
    /** How much of each side of the map a fit leaves free just now, or `null` while there is no map. */
    room(): Padding | null;
    /** Brings one of the person's own trips forward while its row is pointed at; `null` lets it go. */
    pointTrack(track: { uuid: string; lines: Array<Array<[number, number]>> | null } | null): void;
    /** The trip of My tracks under the pointer on the map: its row is lifted. */
    pointed: string | null;
    /** The map the trimmer draws its cut on, or `null` while there is none. */
    trimMap(): TrimMap | null;
    /** The map's element has another size, and its middle has moved this many px: the ground stays where it was on the screen. */
    resize(moved: [number, number]): void;
    /** The zoom is at the end of its range: the zoom buttons are disabled there. */
    atMinZoom: boolean;
    atMaxZoom: boolean;
    /** Every tile of the view failed to load: the screen says so and offers `reload`. */
    tilesFailed: boolean;
    /** Asks for the tiles again ("Try again"). */
    reload(): void;
    /** Rejoin the finder's current text request if the map's own try failed or stalled. */
    ensureRoutes(): void;
    /** Who made what is drawn, as an element the map keeps current (`MapCredits.vue` shows it); `null` while there is no map. */
    credits: HTMLElement | null;
    /** The scale bar, the same way. */
    scale: HTMLElement | null;
    /** The day of the route catalogue's data while something of it is drawn, as the finder words it, for the credits; else ''. */
    sourceDay: string;
}

/** A handle with no map behind it. */
const noMap = (): MapView => ({
    centre: () => null,
    camera: () => null,
    at: null,
    failed: false,
    live: () => null,
    box: null,
    about: null,
    foot: 0,
    staging: false,
    bearing: 0,
    pitch: 0,
    zoomIn: () => {},
    zoomOut: () => {},
    zoomTo: () => {},
    pan: () => {},
    turn: () => {},
    tilt: () => {},
    mode: '2d',
    setMode: () => {},
    setCamera: () => {},
    fit: () => {},
    room: () => null,
    pointTrack: () => {},
    pointed: null,
    trimMap: () => null,
    resize: () => {},
    atMinZoom: false,
    atMaxZoom: false,
    tilesFailed: false,
    reload: () => {},
    ensureRoutes: () => {},
    credits: null,
    scale: null,
    sourceDay: '',
});

/** An empty handle: the map component fills it in. */
export function createMapView(): MapView {
    return reactive(noMap());
}

/** What the map component does when the map is gone: the handle is empty again. */
export function resetMapView(view: MapView): void {
    Object.assign(view, noMap());
}
