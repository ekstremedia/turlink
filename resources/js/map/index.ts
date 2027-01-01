// The map's entry: everything that needs MapLibre, loaded by the page only through a dynamic
// `import('../map')` once a trip is to be shown. The landing page and `/rediger-kart` before a file is
// opened never fetch this chunk (`tests/bundle/gpx.test.mjs` pins that).
import 'maplibre-gl/dist/maplibre-gl.css';
import 'kart3d/style.css';
import '../../css/trip-map.css';
import type { TripCursor } from '../gpx/cursor';
import type { Editing } from '../gpx/editing';
import type { Playback } from '../gpx/playback';
import type { Suggestion, Track } from '../gpx/track';
import { createEngine } from './engine';
import { gestureWords, kartStrings, tripStrings } from './strings';
import { resolveStyle, type StyleJson } from './style';
import { mountTrip, type TripMap, type TripMapStatus } from './trip-map';

export type { TripMap, TripMapStatus };

// Moderation opens the same lazy viewer for the submitted line, without loading the GPX editor.
export { createEngine, kartStrings, resolveStyle };
export { Marker } from 'maplibre-gl';
export { nameMap } from './strings';
export { linkPhone } from './trip-phone';
export {
    addCompactCredits,
    firstLabelLayer,
    installContours,
    installStyle,
    listenForPlace,
    routeViewerOptions,
    setHillshade,
} from './trip-map';

/** What the page gives the map when it shows a trip. */
export interface StartOptions {
    host: HTMLElement;
    track: Track;
    /** One position lookup started by the Draw button, if this is a new drawing. */
    opening?: Promise<import('./here').Place | null>;
    /** `public/map/outdoor.json` as the page fetched it. */
    style: StyleJson;
    /** `TILES_URL`: where the tile archives are fetched from. */
    tilesUrl: string;
    locale: string;
    cursor: TripCursor;
    /** The page's editor: the map shows its handles and takes its pointer tools. Left out, the map only shows the trip. */
    editing?: Editing;
    /** The editing layers, fetched in parallel with the map for editable files. */
    tools?: typeof import('./edit-tools');
    /** The page's play row under the map, on a phone. */
    playback?: Playback;
    /** The likely GPS spikes of `track`, marked on the map. */
    suggestions: Suggestion[];
    onStatus(status: TripMapStatus): void;
}

/**
 * Shows the trip in `host`: kart3d's viewer over our style, tied to `cursor`. Returns what takes it away (and what the editor
 * draws with: heights and the map's middle).
 */
export function startTripMap(options: StartOptions): TripMap {
    const style = resolveStyle(options.style, options.tilesUrl, location.origin);
    return mountTrip(createEngine(style.terrainTiles, options.opening), {
        host: options.host,
        track: options.track,
        style,
        locale: options.locale,
        strings: tripStrings(options.locale),
        gestureHints: gestureWords(options.locale),
        cursor: options.cursor,
        editing: options.editing,
        tools: options.tools,
        playback: options.playback,
        suggestions: options.suggestions,
        onStatus: (status) => options.onStatus(status),
    });
}
