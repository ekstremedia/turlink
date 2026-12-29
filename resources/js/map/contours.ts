// Contour lines, drawn in the browser from TurLink's own terrain tiles.
//
// The basemap holds no contours, and building them as vector tiles for the whole of Norway would
// be hundreds of gigabytes for each choice of interval. maplibre-contour makes them on demand from
// the terrain archive the map already reads: a MapLibre worker marches isolines over the elevation
// tiles and hands MapLibre vector tiles as if a server had made them. This file is the data side:
// which intervals at which zoom, how the tile address is spelled, and the layers that draw them.
// `engine.ts` starts the worker.
import type { FilterSpecification, LayerSpecification, Map as MapLibreMap, SourceSpecification } from 'maplibre-gl';

/** The protocol maplibre-contour's worker script registers inside MapLibre's workers. */
const CONTOUR_PROTOCOL = 'dem-contour';
/** The id of the contour source on the map. */
export const CONTOUR_SOURCE = 'turlink-contours';
/** The vector layer inside the contour tiles, and its two fields (maplibre-contour's names). */
const TILE_LAYER = 'contours';

/**
 * `[minor, major]` interval in metres from this zoom on. Wide where the map shows a whole range
 * of mountains, narrow where it shows a hillside, so the lines never turn a slope into a smudge.
 */
export const CONTOUR_THRESHOLDS: Readonly<Record<number, readonly [number, number]>> = {
    10: [200, 1000],
    11: [100, 500],
    12: [50, 250],
    13: [20, 100],
    14: [10, 50],
};

/** No contours below this zoom: at z9 a screen holds a county and every interval is noise. */
const CONTOUR_MINZOOM = 10;

/** The tile address a contour source asks for, with the intervals spelled the way the worker reads them. */
export function contourTileUrl(thresholds = CONTOUR_THRESHOLDS): string {
    const spelled = Object.entries(thresholds)
        .map(([zoom, [minor, major]]) => `${zoom}*${minor}*${major}`)
        .join('~');
    // `overzoom=1`: a contour tile at zoom z reads the terrain tile at z-1, which holds the same
    // number of pixels per metre (the terrain tiles are 512 px, the vector tiles' 256-px equivalent).
    return `${CONTOUR_PROTOCOL}://{z}/{x}/{y}?contourLayer=${TILE_LAYER}&elevationKey=ele&levelKey=level&multiplier=1&overzoom=1&thresholds=${spelled}`;
}

/** The vector source of the contour tiles. */
export function contourSource(): SourceSpecification {
    return { type: 'vector', tiles: [contourTileUrl()], minzoom: CONTOUR_MINZOOM, maxzoom: 14 };
}

/**
 * Takes the contours off `map`, layers and source, and returns what puts them back where they were; nothing when there are
 * none. The source that comes back has none of the old one's tiles.
 */
export function removeContours(map: MapLibreMap): (() => void) | undefined {
    const source = map.getSource(CONTOUR_SOURCE);
    if (!source) return;
    const { layers } = map.getStyle();
    const taken = layers.flatMap((layer, at) =>
        'source' in layer && layer.source === CONTOUR_SOURCE ? [{ layer, before: layers[at + 1]?.id }] : [],
    );
    for (const { layer } of taken) map.removeLayer(layer.id);
    const spec = source.serialize() as SourceSpecification;
    map.removeSource(CONTOUR_SOURCE);
    return () => {
        map.addSource(CONTOUR_SOURCE, spec);
        // From the last, so that the layer each one goes under is there.
        for (const { layer, before } of taken.toReversed()) map.addLayer(layer, before);
    };
}

/** The layer below which the lines go: under the roads and tracks, above the land and the water. */
export const CONTOUR_LINES_BEFORE = 'road-service-casing';

/** Lines first (under the roads), labels second (under the style's first label layer: see `installContours`). */
export function contourLayers(): { lines: LayerSpecification[]; labels: LayerSpecification[] } {
    const major: FilterSpecification = ['>=', ['get', 'level'], 1];
    return {
        lines: [
            {
                id: 'contour-minor',
                type: 'line',
                source: CONTOUR_SOURCE,
                'source-layer': TILE_LAYER,
                layout: { 'line-join': 'round' },
                paint: {
                    'line-color': '#b08968',
                    'line-opacity': 0.55,
                    'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.3, 14, 0.8],
                },
            },
            {
                id: 'contour-major',
                type: 'line',
                source: CONTOUR_SOURCE,
                'source-layer': TILE_LAYER,
                filter: major,
                layout: { 'line-join': 'round' },
                paint: {
                    'line-color': '#8c6239',
                    'line-opacity': 0.75,
                    'line-width': ['interpolate', ['linear'], ['zoom'], 10, 0.6, 14, 1.4],
                },
            },
        ],
        labels: [
            {
                id: 'contour-label',
                type: 'symbol',
                source: CONTOUR_SOURCE,
                'source-layer': TILE_LAYER,
                filter: major,
                minzoom: 12,
                layout: {
                    'symbol-placement': 'line',
                    'text-field': ['concat', ['to-string', ['get', 'ele']], ' m'],
                    'text-font': ['Noto Sans Regular'],
                    'text-size': 10,
                },
                paint: { 'text-color': '#6b4a2b', 'text-halo-color': 'rgba(255,255,255,0.85)', 'text-halo-width': 1.2 },
            },
        ],
    };
}
