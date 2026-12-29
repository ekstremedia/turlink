// Builds TurLink's two map styles, from one set of our own tiles:
//
//   outdoor    a light MapLibre style for walking, with the tracks drawn on top and a hillshade made from
//              the terrain tiles.
//   satellite  Esri's World Imagery with the same tracks, huts, peaks and labels drawn on top of it,
//              restyled to read over photographs. It is the one style that names another host
//              (docs/map-tiles.md, "The satellite layer").
//
//   node resources/map/style.mjs [--tiles-url URL] [--map-url URL]     (or: npm run map, which also draws the sprite)
//
// writes public/map/outdoor.json and public/map/satellite.json. Every URL in the outdoor style points at
// TurLink's own files: the tiles at `tilesUrl` (the TILES_URL setting; the committed file uses its default,
// /tiles), the glyphs and the sprite at `mapUrl` (default /map). Both are bases, so a web server or another
// host of ours may take them over (docs/map-tiles.md). The satellite style does the same for its own
// files, and adds one address that is not ours: `ESRI_IMAGERY_URL`.
//
// The tile layers are those of the OpenMapTiles schema (https://openmaptiles.org/schema/), which
// bin/build-tiles.sh builds. Contour lines are not part of the tiles and not in either style: they
// are drawn in the browser from the terrain tiles, which needs map JavaScript (maplibre-contour,
// resources/js/map/contours.ts).

import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The version in the tile file names: `basemap-<version>.pmtiles`. A new tile build changes it. */
export const TILES_VERSION = '2026-12';

/** Attribution the map shows. OpenMapTiles' licence asks for its credit next to OpenStreetMap's. */
export const ATTRIBUTION = {
    basemap:
        '<a href="https://www.openmaptiles.org/" target="_blank">&copy; OpenMapTiles</a> ' +
        '<a href="https://www.openstreetmap.org/copyright" target="_blank">&copy; OpenStreetMap contributors</a>',
    terrain:
        'Terrain: <a href="https://mapterhorn.com/attribution" target="_blank">Mapterhorn</a> ' +
        '(&copy; Kartverket, Norwegian Polar Institute, Copernicus DEM)',
};

/**
 * Esri World Imagery, the satellite layer's photographs. The row comes before the column, `{z}/{y}/{x}`, unlike
 * every other source of ours. The layer is off unless `SATELLITE_ENABLED` is set: whoever runs a site needs the
 * right to use the pictures (docs/map-tiles.md, "The satellite layer").
 */
export const ESRI_IMAGERY_URL =
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

/** The deepest zoom Esri serves photographs for here; MapLibre stretches the last level beyond it. */
export const ESRI_IMAGERY_MAXZOOM = 19;

/**
 * Esri's credit: the service's own copyright text with a "Tiles © Esri" lead, and a middle dot where an em dash
 * would be. The map shows it whenever the imagery is on. Plain text: it needs no link, and none may name a second host.
 */
export const ESRI_IMAGERY_ATTRIBUTION =
    'Tiles © Esri · Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community';

/** The label fonts: Noto Sans, as glyph PBFs under `<mapUrl>/glyphs/`. */
export const FONTS = { regular: ['Noto Sans Regular'], bold: ['Noto Sans Bold'], italic: ['Noto Sans Italic'] };

const COLORS = {
    land: '#f3f1ea',
    water: '#a9d3e6',
    waterLine: '#8fc3dc',
    wood: '#d3e4c0',
    grass: '#e3edd3',
    farmland: '#f0ebd2',
    wetland: '#d6e9e0',
    rock: '#dedbd3',
    sand: '#f1e6c1',
    ice: '#f6fbfd',
    residential: '#e8e4dc',
    park: '#cfe3bd',
    parkEdge: '#86b676',
    building: '#d8d3c9',
    road: '#ffffff',
    roadCasing: '#c9c4b8',
    roadMajor: '#fbe39a',
    roadMajorCasing: '#d3b45a',
    roadMotorway: '#f5b88a',
    roadMotorwayCasing: '#c98954',
    rail: '#8a8a8a',
    boundary: '#8a7a9b',
    textWater: '#2f6b8f',
};

// Both maps share their tracks and labels. Photographs need lighter colours and a wider, dark text halo.
const THEMES = {
    outdoor: {
        text: '#2f2f2f',
        textWater: COLORS.textWater,
        textPeak: '#5a3e2b',
        region: '#7a6a8a',
        country: '#5f5270',
        halo: '#ffffff',
        // Added to each layer's own halo width: the photographs need a wider halo for the same text.
        haloExtra: 0,
        track: '#8d6a45',
    },
    satellite: {
        text: '#ffffff',
        textWater: '#bfe3f5',
        textPeak: '#ffe3b8',
        region: '#e6dcf0',
        country: '#f4effa',
        halo: '#10141a',
        haloExtra: 0.5,
        track: '#f2c078',
    },
};

/** A zoom-dependent number: `stops` is `[zoom, value, zoom, value, ...]`, eased by `base`. */
const byZoom = (base, ...stops) => ['interpolate', ['exponential', base], ['zoom'], ...stops];

const is = (key, ...values) =>
    values.length === 1 ? ['==', ['get', key], values[0]] : ['in', ['get', key], ['literal', values]];

const all = (...filters) => ['all', ...filters];

/** A layer of the basemap tiles. */
const vector = (layer, id, extra) => ({ id, source: 'basemap', 'source-layer': layer, ...extra });

const onLand = ['!=', ['get', 'brunnel'], 'tunnel'];
/** Farm and forest tracks stay visible. The path class looked like a planned route on top of the map. */
function trackLayer(theme) {
    return vector('transportation', 'track', {
        type: 'line',
        minzoom: 12,
        filter: all(is('class', 'track'), onLand),
        paint: { 'line-color': theme.track, 'line-width': byZoom(1.4, 12, 0.8, 18, 4), 'line-dasharray': [5, 2] },
    });
}

/**
 * Labels, from the broadest down: water, roads, peaks, huts and other places, towns, regions and countries. Each text
 * field shows the local `name`; the tiles also carry name:nb, name:nn, name:en and name:es, for the map page to choose
 * from by language.
 */
function labelLayers(theme) {
    // Every label is its colour with a halo of its own width, plus what the theme adds.
    const paint = (color, halo) => ({
        'text-color': color,
        'text-halo-color': theme.halo,
        'text-halo-width': halo + theme.haloExtra,
    });

    return [
        vector('water_name', 'water-name', {
            type: 'symbol',
            minzoom: 9,
            layout: { 'text-field': ['get', 'name'], 'text-font': FONTS.italic, 'text-size': 12 },
            paint: paint(theme.textWater, 1.2),
        }),
        vector('waterway', 'waterway-name', {
            type: 'symbol',
            minzoom: 12,
            filter: ['has', 'name'],
            layout: {
                'text-field': ['get', 'name'],
                'text-font': FONTS.italic,
                'text-size': 11,
                'symbol-placement': 'line',
            },
            paint: paint(theme.textWater, 1.2),
        }),
        vector('transportation_name', 'road-name', {
            type: 'symbol',
            minzoom: 13,
            filter: all(['has', 'name'], ['!=', ['get', 'class'], 'path']),
            layout: {
                'text-field': ['get', 'name'],
                'text-font': FONTS.regular,
                'text-size': 11,
                'symbol-placement': 'line',
            },
            paint: paint(theme.text, 1.5),
        }),
        vector('mountain_peak', 'peak', {
            type: 'symbol',
            minzoom: 8,
            filter: is('class', 'peak', 'volcano'),
            layout: {
                'icon-image': 'peak',
                'icon-size': byZoom(1, 8, 0.7, 14, 1),
                'text-field': [
                    'format',
                    ['get', 'name'],
                    {},
                    ['case', ['has', 'ele'], ['concat', '\n', ['to-string', ['get', 'ele']], ' m'], ''],
                    { 'font-scale': 0.85 },
                ],
                'text-font': FONTS.regular,
                'text-size': 11,
                'text-anchor': 'top',
                'text-offset': [0, 0.6],
                'text-optional': true,
                // The higher peaks (rank 1) win a crowded label space.
                'symbol-sort-key': ['get', 'rank'],
            },
            paint: paint(theme.textPeak, 1.5),
        }),
        vector('poi', 'poi', {
            type: 'symbol',
            minzoom: 12,
            // Information boards at trailheads, but not every guidepost (27 in a few tiles at Gjendesheim).
            filter: is(
                'subclass',
                'alpine_hut',
                'wilderness_hut',
                'camp_site',
                'shelter',
                'viewpoint',
                'parking',
                'board',
            ),
            layout: {
                'icon-image': [
                    'match',
                    ['get', 'subclass'],
                    ['alpine_hut', 'wilderness_hut'],
                    'hut',
                    'camp_site',
                    'camp',
                    'shelter',
                    'shelter',
                    'viewpoint',
                    'viewpoint',
                    'parking',
                    'parking',
                    'info',
                ],
                'icon-size': byZoom(1, 12, 0.8, 16, 1),
                'text-field': ['get', 'name'],
                'text-font': FONTS.regular,
                'text-size': 11,
                'text-anchor': 'top',
                'text-offset': [0, 0.8],
                'text-optional': true,
            },
            paint: paint(theme.text, 1.5),
        }),
        vector('place', 'place-small', {
            type: 'symbol',
            minzoom: 11,
            filter: is('class', 'village', 'hamlet', 'suburb', 'neighbourhood', 'isolated_dwelling'),
            layout: {
                'text-field': ['get', 'name'],
                'text-font': FONTS.regular,
                'text-size': byZoom(1.2, 11, 11, 16, 15),
                'text-max-width': 8,
            },
            paint: paint(theme.text, 1.5),
        }),
        vector('place', 'place-town', {
            type: 'symbol',
            minzoom: 7,
            filter: is('class', 'town', 'city'),
            layout: {
                'text-field': ['get', 'name'],
                'text-font': FONTS.bold,
                'text-size': byZoom(1.2, 7, 12, 14, 18),
                'text-max-width': 8,
            },
            paint: paint(theme.text, 1.8),
        }),
        vector('place', 'place-region', {
            type: 'symbol',
            minzoom: 4,
            maxzoom: 9,
            filter: is('class', 'state', 'province'),
            layout: {
                'text-field': ['get', 'name'],
                'text-font': FONTS.regular,
                'text-size': 11,
                'text-transform': 'uppercase',
                'text-letter-spacing': 0.1,
                'text-max-width': 7,
            },
            paint: paint(theme.region, 1.5),
        }),
        vector('place', 'place-country', {
            type: 'symbol',
            maxzoom: 8,
            filter: is('class', 'country'),
            layout: {
                'text-field': ['get', 'name'],
                'text-font': FONTS.bold,
                'text-size': byZoom(1.2, 1, 10, 6, 16),
                'text-max-width': 6,
            },
            paint: paint(theme.country, 1.8),
        }),
    ];
}

/** The vector source both styles read: our own tiles, through the PMTiles protocol. */
const basemapSource = (base, version) => ({
    // MapLibre reads a PMTiles archive through the `pmtiles://` protocol (the map page registers it, resources/js/map/engine.ts).
    type: 'vector',
    url: `pmtiles://${base}/basemap-${version}.pmtiles`,
    attribution: ATTRIBUTION.basemap,
});

/** What the two styles share besides their layers and sources: the name of a style, where it opens, the sprite and the glyphs. */
function frame({ name, version, mapUrl, sources, layers }) {
    const maps = mapUrl.replace(/\/+$/, '');

    return {
        version: 8,
        name,
        metadata: {
            'turlink:tiles-version': version,
            'turlink:contours':
                'not in this file: the map page draws them in the browser from the terrain tiles (resources/js/map/contours.ts, maplibre-contour)',
        },
        center: [8.8, 61.5],
        zoom: 9,
        sources,
        sprite: `${maps}/sprites/outdoor`,
        glyphs: `${maps}/glyphs/{fontstack}/{range}.pbf`,
        layers,
    };
}

/** The outdoor style: a plain object, `JSON.stringify`-ready. */
export function buildStyle({ tilesUrl = '/tiles', mapUrl = '/map', version = TILES_VERSION } = {}) {
    const base = tilesUrl.replace(/\/+$/, '');
    // Line widths as zoom stops, so a casing is the same curve a little wider (a zoom expression
    // may only be the top-level expression of a paint value).
    const roadWidths = {
        motorway: [6, 0.5, 14, 4, 18, 22],
        major: [8, 0.4, 14, 3, 18, 18],
        minor: [12, 0.5, 14, 2, 18, 14],
        service: [14, 0.6, 18, 7],
    };
    const widen = (stops, extra) => stops.map((value, i) => (i % 2 ? value + extra : value));
    const roadCasing = (id, filter, stops, color, minzoom) =>
        vector('transportation', `${id}-casing`, {
            type: 'line',
            minzoom,
            filter,
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': color, 'line-width': byZoom(1.5, ...widen(stops, 1.5)) },
        });
    const roadFill = (id, filter, stops, color, minzoom) =>
        vector('transportation', id, {
            type: 'line',
            minzoom,
            filter,
            layout: { 'line-cap': 'round', 'line-join': 'round' },
            paint: { 'line-color': color, 'line-width': byZoom(1.5, ...stops) },
        });

    const motorway = all(is('class', 'motorway', 'trunk'), onLand);
    const major = all(is('class', 'primary', 'secondary'), onLand);
    const minor = all(is('class', 'tertiary', 'minor'), onLand);
    const service = all(is('class', 'service'), onLand);

    const layers = [
        { id: 'background', type: 'background', paint: { 'background-color': COLORS.land } },

        vector('landcover', 'landcover', {
            type: 'fill',
            paint: {
                'fill-color': [
                    'match',
                    ['get', 'class'],
                    'wood',
                    COLORS.wood,
                    'grass',
                    COLORS.grass,
                    'farmland',
                    COLORS.farmland,
                    'wetland',
                    COLORS.wetland,
                    'rock',
                    COLORS.rock,
                    'sand',
                    COLORS.sand,
                    'ice',
                    COLORS.ice,
                    COLORS.land,
                ],
                'fill-opacity': byZoom(1, 7, 0.6, 12, 1),
            },
        }),
        vector('landuse', 'landuse', {
            type: 'fill',
            minzoom: 8,
            filter: is(
                'class',
                'residential',
                'suburb',
                'neighbourhood',
                'commercial',
                'industrial',
                'retail',
                'cemetery',
                'quarry',
                'pitch',
                'playground',
            ),
            paint: { 'fill-color': COLORS.residential, 'fill-opacity': 0.8 },
        }),
        vector('park', 'park', {
            type: 'fill',
            minzoom: 6,
            paint: { 'fill-color': COLORS.park, 'fill-opacity': 0.35 },
        }),
        vector('park', 'park-outline', {
            type: 'line',
            minzoom: 8,
            paint: {
                'line-color': COLORS.parkEdge,
                'line-width': byZoom(1.3, 8, 0.6, 14, 1.8),
                'line-dasharray': [4, 2],
                'line-opacity': 0.8,
            },
        }),

        // The terrain as shade, over the land and under water, roads and labels.
        {
            id: 'hillshade',
            type: 'hillshade',
            source: 'terrain',
            paint: {
                'hillshade-exaggeration': byZoom(1, 5, 0.25, 12, 0.5),
                'hillshade-shadow-color': '#5b5547',
                'hillshade-highlight-color': '#ffffff',
                'hillshade-accent-color': '#8a7f6a',
                'hillshade-illumination-direction': 335,
            },
        },

        vector('water', 'water', { type: 'fill', paint: { 'fill-color': COLORS.water } }),
        vector('waterway', 'waterway', {
            type: 'line',
            minzoom: 8,
            filter: is('class', 'river', 'canal', 'stream', 'drain', 'ditch'),
            layout: { 'line-cap': 'round' },
            paint: {
                'line-color': COLORS.waterLine,
                'line-width': byZoom(
                    1.4,
                    8,
                    ['match', ['get', 'class'], 'river', 0.6, 0.2],
                    14,
                    ['match', ['get', 'class'], 'river', 3, 1],
                    18,
                    ['match', ['get', 'class'], 'river', 10, 3],
                ),
            },
        }),
        vector('building', 'building', {
            type: 'fill',
            minzoom: 14,
            paint: { 'fill-color': COLORS.building, 'fill-opacity': 0.9 },
        }),

        // Roads: casings first so crossings read as one network, then the fills.
        roadCasing('road-service', service, roadWidths.service, COLORS.roadCasing, 14),
        roadCasing('road-minor', minor, roadWidths.minor, COLORS.roadCasing, 12),
        roadCasing('road-major', major, roadWidths.major, COLORS.roadMajorCasing, 8),
        roadCasing('road-motorway', motorway, roadWidths.motorway, COLORS.roadMotorwayCasing, 6),
        roadFill('road-service-fill', service, roadWidths.service, COLORS.road, 14),
        roadFill('road-minor-fill', minor, roadWidths.minor, COLORS.road, 12),
        roadFill('road-major-fill', major, roadWidths.major, COLORS.roadMajor, 8),
        roadFill('road-motorway-fill', motorway, roadWidths.motorway, COLORS.roadMotorway, 6),
        vector('transportation', 'rail', {
            type: 'line',
            minzoom: 10,
            filter: all(is('class', 'rail'), onLand),
            paint: { 'line-color': COLORS.rail, 'line-width': byZoom(1.4, 10, 0.5, 16, 2) },
        }),
        vector('transportation', 'aerialway', {
            type: 'line',
            minzoom: 11,
            filter: is('class', 'aerialway'),
            paint: { 'line-color': '#7a6a8a', 'line-width': 1, 'line-dasharray': [6, 3] },
        }),
        vector('transportation', 'ferry', {
            type: 'line',
            minzoom: 8,
            filter: is('class', 'ferry'),
            paint: { 'line-color': COLORS.textWater, 'line-width': 1, 'line-dasharray': [4, 3] },
        }),

        // Above the roads.
        trackLayer(THEMES.outdoor),

        vector('boundary', 'boundary-country', {
            type: 'line',
            filter: all(['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]),
            paint: {
                'line-color': COLORS.boundary,
                'line-width': byZoom(1.3, 2, 0.6, 10, 1.6),
                'line-dasharray': [5, 2],
            },
        }),
        vector('boundary', 'boundary-region', {
            type: 'line',
            minzoom: 5,
            filter: all(['==', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]),
            paint: { 'line-color': COLORS.boundary, 'line-width': 0.8, 'line-dasharray': [2, 3], 'line-opacity': 0.8 },
        }),

        ...labelLayers(THEMES.outdoor),
    ];

    return frame({
        name: 'TurLink outdoor',
        version,
        mapUrl,
        sources: {
            basemap: basemapSource(base, version),
            terrain: {
                type: 'raster-dem',
                url: `pmtiles://${base}/terrain-${version}.pmtiles`,
                encoding: 'terrarium',
                tileSize: 512,
                attribution: ATTRIBUTION.terrain,
            },
        },
        layers,
    });
}

/**
 * The satellite style: Esri's photographs, then our own tracks, huts, peaks and labels from the same tiles as the
 * outdoor style. Nothing else of ours goes over them: no land cover, water or roads (the photographs show those), and
 * no hillshade, so no terrain source either. The page fetches this file only when the layer is chosen, and the photographs
 * with it; nothing here is kept offline (resources/js/sw/routes.ts).
 */
export function buildSatelliteStyle({ tilesUrl = '/tiles', mapUrl = '/map', version = TILES_VERSION } = {}) {
    const base = tilesUrl.replace(/\/+$/, '');

    return frame({
        name: 'TurLink satellite',
        version,
        mapUrl,
        sources: {
            basemap: basemapSource(base, version),
            imagery: {
                type: 'raster',
                tiles: [ESRI_IMAGERY_URL],
                tileSize: 256,
                maxzoom: ESRI_IMAGERY_MAXZOOM,
                attribution: ESRI_IMAGERY_ATTRIBUTION,
            },
        },
        layers: [
            // What shows while a photograph is on its way: dark, as the map is by default.
            { id: 'background', type: 'background', paint: { 'background-color': '#1b2026' } },
            { id: 'imagery', type: 'raster', source: 'imagery' },
            trackLayer(THEMES.satellite),
            ...labelLayers(THEMES.satellite),
        ],
    });
}

function option(name, fallback) {
    const at = process.argv.indexOf(name);

    return at > -1 ? process.argv[at + 1] : fallback;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const options = { tilesUrl: option('--tiles-url', '/tiles'), mapUrl: option('--map-url', '/map') };
    const out = join(dirname(fileURLToPath(import.meta.url)), '../../public/map');

    for (const [file, style] of [
        ['outdoor.json', buildStyle(options)],
        ['satellite.json', buildSatelliteStyle(options)],
    ]) {
        writeFileSync(join(out, file), `${JSON.stringify(style, null, 2)}\n`);
        console.log(`wrote ${join(out, file)}`);
    }
}
