// The live map's styles: the data side of `/kart`, free of MapLibre so that a test reads the real style files without a
// map.
//
// `/kart` is kart3d's map viewer (MapLibre) over `public/map/outdoor.json` or `public/map/satellite.json`. Both name
// our tile archives as `pmtiles:///tiles/<file>.pmtiles` and the glyphs and sprite by a path; `liveStyle` puts them
// where this deployment keeps them (`TILES_URL`), makes the glyphs and sprite whole addresses and takes the English label
// off the terrain's credit, and changes nothing else. kart3d's `resolveStyle` is not used: it insists on a terrain source and takes the background out, and the
// satellite style has no terrain source. The viewer owns the terrain (our archive, handed to it by `live-map.ts`);
// these styles' layers are added to its map under its placeholder basemap.
//
// The terrain (for the contours) is the outdoor style's, whichever style is on: the satellite style has none, and the
// contour worker needs the archive's address either way. The contour source carries the terrain's credit itself, so
// Satellite credits Mapterhorn although it has no terrain source of its own.
import type { FilterSpecification, LayerSpecification, SourceSpecification, StyleSpecification } from 'maplibre-gl';
import { contourLayers, contourSource, CONTOUR_SOURCE } from './contours';
import type { BaseLayer } from './live-map';
import { imagerySource, mapArchive, mapResources, tilesBase, withoutLabel, type StyleJson } from './style';

/** The part of MapLibre's map that adding the contours needs: a test gives it a fake. */
export interface LiveStyleMap {
    getSource(id: string): unknown;
    addSource(id: string, source: SourceSpecification): unknown;
    getLayer(id: string): unknown;
    addLayer(layer: LayerSpecification, before?: string): unknown;
}

/** The part of MapLibre's map that showing and hiding the details needs. */
export interface DetailsMap {
    getLayer(id: string): unknown;
    setLayoutProperty(id: string, name: 'visibility', value: 'visible' | 'none'): unknown;
    setFilter(id: string, filter: FilterSpecification | undefined): unknown;
}

/** The contour worker's tile address and the terrain's credit (without its «Terrain:» label: the credits list writes its own). */
export interface Terrain {
    tiles: string;
    credit: string;
}

/** The terrain archive of the outdoor style under `tilesUrl`, as the contour worker reads it. */
export function terrainOf(outdoor: StyleJson, tilesUrl: string, origin: string): Terrain {
    const terrain = mapArchive('terrain', outdoor.sources.terrain, tilesBase(tilesUrl, origin));
    return {
        tiles: terrain.url + '/{z}/{x}/{y}',
        credit: withoutLabel(terrain.attribution ?? ''),
    };
}

// A JSON file cannot supply this proof. It belongs only to the exact template checked at fetch time.
const verified = Symbol('verified imagery');

/** Verify the single imagery template before any map can use the satellite style. */
export async function verifySatellite(style: StyleJson): Promise<StyleJson> {
    const [template] = imagerySource(style).tiles;
    // Pin the SHA-256 of ESRI_IMAGERY_URL in resources/map/style.mjs. No script carries the provider’s address.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(template));
    if (btoa(String.fromCharCode(...new Uint8Array(digest))) !== '/EpsaHwCgMaWWkAoquZOXwQPIiaDvKPsiBuThlwR5Go=')
        throw new Error('unexpected imagery address');
    const checked = { ...style, [verified]: template };
    return checked;
}

/** The chosen layer decides which sources are permitted. Outdoor is the only option for previews. */
export function liveStyle(
    style: StyleJson,
    tilesUrl: string,
    origin: string,
    layer: BaseLayer = 'outdoor',
): StyleSpecification {
    let imagery: string | undefined;
    if (layer === 'satellite') {
        if (!(verified in style) || typeof style[verified] !== 'string') throw new Error('unverified imagery');
        imagery = style[verified];
    }
    const resources = mapResources(style, tilesUrl, origin, imagery);
    // The credits of a page in Norwegian or Spanish have no English word in front of the terrain's.
    const terrain = resources.sources.terrain as { attribution?: string } | undefined;
    if (terrain?.attribution) terrain.attribution = withoutLabel(terrain.attribution);
    return {
        version: 8,
        ...resources,
        layers: style.layers.map((item) => ({ ...item })),
    };
}

/** Where the lines go, in the order of preference: under the roads on Outdoor, under the tracks on Satellite. */
const LINES_BEFORE = ['road-service-casing', 'track'];

/**
 * Adds the contour source and layers once: the lines under the first of `LINES_BEFORE` that the style has, the elevation
 * labels under the style's first label layer (MapLibre places the symbols of the layers higher in the order first, so
 * a contour label never takes the room of a peak, hut or place name). Does nothing when they are there.
 */
export function installLiveContours(map: LiveStyleMap, layers: readonly LayerSpecification[], credit: string): void {
    if (map.getSource(CONTOUR_SOURCE)) return;
    map.addSource(CONTOUR_SOURCE, { ...contourSource(), attribution: credit } as SourceSpecification);
    const { lines, labels } = contourLayers();
    const linesBefore = LINES_BEFORE.find((id) => map.getLayer(id));
    for (const layer of lines) map.addLayer(layer, linesBefore);
    const firstLabel = layers.find((layer) => layer.type === 'symbol')?.id;
    for (const layer of labels) map.addLayer(layer, firstLabel && map.getLayer(firstLabel) ? firstLabel : undefined);
}

/** What a person can take off either base layer in the layers panel (R35): a flag for each, on while it shows. */
export interface MapDetails {
    contours: boolean;
    huts: boolean;
    peaks: boolean;
}

const CONTOUR_LAYERS = Object.values(contourLayers()).flatMap((layers) => layers.map(({ id }) => id));
const WITHOUT_HUTS: FilterSpecification = [
    '!',
    ['in', ['get', 'subclass'], ['literal', ['alpine_hut', 'wilderness_hut']]],
];

/**
 * Shows and hides the details on the base layer that is on, and on the contours when they are there. It is done here and not in
 * the style files, which the trip pages, `/rediger-kart` and the Android app draw too. A hidden layer costs nothing:
 * MapLibre lays out none of it, and makes no contour tile while all of theirs are hidden. `layers` are the style's own,
 * for the filter a shared layer goes back to.
 */
export function showDetails(map: DetailsMap, layers: readonly LayerSpecification[], details: MapDetails): void {
    for (const id of CONTOUR_LAYERS)
        if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', details.contours ? 'visible' : 'none');
    if (map.getLayer('peak')) map.setLayoutProperty('peak', 'visibility', details.peaks ? 'visible' : 'none');

    // Huts share a layer with other places. Restore its original filter when they return.
    const poi = layers.find((layer) => layer.id === 'poi');
    if (poi && 'filter' in poi && poi.filter && map.getLayer('poi'))
        map.setFilter('poi', details.huts ? poi.filter : (['all', poi.filter, WITHOUT_HUTS] as FilterSpecification));
}

/**
 * Whether a MapLibre `error` event is one tile that did not arrive (a fetch the moving map cancelled, a network that dropped).
 * The tile stays blank until `lost-tiles.ts` asks for it again, and MapLibre would write each one to the console, which hides the
 * errors that matter; anything that names no tile (a style, a glyph, a source) is still logged.
 */
export function isLostTile(event: object): boolean {
    // MapLibre's tile errors carry the source and the tile as extra fields its `ErrorEvent` type does not list.
    const { sourceId, tile } = event as { sourceId?: string; tile?: unknown };
    return Boolean(sourceId) && tile !== undefined;
}

/** Metres in a degree of latitude, on the sphere the core measures on. */
const METRES_PER_DEGREE = (Math.PI / 180) * 6_371_008.8;

/**
 * The circle of `metres` around a place, as a GeoJSON polygon of 64 steps: the accuracy ring. A flat step, exact at this size.
 */
export function accuracyRing(centre: { lat: number; lon: number }, metres: number) {
    const radius = Math.max(0, metres);
    const cos = Math.cos((centre.lat * Math.PI) / 180);
    const ring: Array<[number, number]> = [];
    for (let step = 0; step <= 64; step++) {
        const angle = ((step % 64) / 64) * 2 * Math.PI;
        ring.push([
            centre.lon + (radius * Math.sin(angle)) / (METRES_PER_DEGREE * cos),
            centre.lat + (radius * Math.cos(angle)) / METRES_PER_DEGREE,
        ]);
    }
    return { type: 'Polygon' as const, coordinates: [ring] };
}
