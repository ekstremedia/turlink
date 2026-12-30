/**
 * TurLink's own map data: the committed fixture tiles, the style that reads them and the script
 * that builds them all.
 *
 * Nothing on a page may come from another host, so the first claim is about the style: every
 * address in it is TurLink's own (a path on this host, or the configured base) and resolves to a
 * file that is committed. The second is about the fixture set: a few megabytes at most, real
 * PMTiles v3 archives (the 127-byte header is read here without a library) that cover the example
 * trip. The third is about `bin/build-tiles.sh`: it checks its arguments and a dry run touches
 * nothing. The server's side of the files (ranges, caching, path safety) is `tests/tiles.rs`.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { validateStyleMin } from '@maplibre/maplibre-gl-style-spec';
import {
    ATTRIBUTION,
    buildSatelliteStyle,
    buildStyle,
    ESRI_IMAGERY_ATTRIBUTION,
    ESRI_IMAGERY_URL,
    FONTS,
    TILES_VERSION,
} from '../resources/map/style.mjs';

const root = new URL('..', import.meta.url).pathname;
const fixtureDir = join(root, 'tests/fixtures/tiles');
const publicDir = join(root, 'public');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const compare = (a, b) => a.localeCompare(b);
const committedStyle = readJson(join(publicDir, 'map/outdoor.json'));
const committedSatellite = readJson(join(publicDir, 'map/satellite.json'));

/** The hard limit for everything under tests/fixtures/tiles, in bytes: it is in git for good. */
const FIXTURE_BUDGET = 5_000_000;

// ---------------------------------------------------------------------------------------------
// PMTiles v3, read without a library: https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md

const TILE_TYPES = { 1: 'mvt', 2: 'png', 3: 'jpeg', 4: 'webp', 5: 'avif' };
const COMPRESSIONS = { 0: 'unknown', 1: 'none', 2: 'gzip', 3: 'brotli', 4: 'zstd' };

/** The fixed 127-byte header at the start of a PMTiles v3 archive. */
function readHeader(path) {
    const file = readFileSync(path);
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const u64 = (offset) => Number(view.getBigUint64(offset, true));
    // Coordinates are stored as degrees times 10 million.
    const degrees = (offset) => view.getInt32(offset, true) / 1e7;

    return {
        size: file.length,
        magic: file.toString('latin1', 0, 7),
        version: file[7],
        rootDirectory: { offset: u64(8), length: u64(16) },
        metadata: { offset: u64(24), length: u64(32) },
        leafDirectories: { offset: u64(40), length: u64(48) },
        tileData: { offset: u64(56), length: u64(64) },
        addressedTiles: u64(72),
        tileEntries: u64(80),
        tileContents: u64(88),
        clustered: file[96] === 1,
        internalCompression: COMPRESSIONS[file[97]],
        tileCompression: COMPRESSIONS[file[98]],
        tileType: TILE_TYPES[file[99]],
        minZoom: file[100],
        maxZoom: file[101],
        bounds: { west: degrees(102), south: degrees(106), east: degrees(110), north: degrees(114) },
        file,
    };
}

/** The JSON metadata of an archive (gzip inside, as `internalCompression` says). */
function readMetadata(header) {
    const { offset, length } = header.metadata;
    const bytes = header.file.subarray(offset, offset + length);

    return JSON.parse((header.internalCompression === 'gzip' ? gunzipSync(bytes) : bytes).toString('utf8'));
}

const fixtureFiles = readdirSync(fixtureDir).sort(compare);
const basemap = readHeader(join(fixtureDir, `basemap-${TILES_VERSION}.pmtiles`));
const terrain = readHeader(join(fixtureDir, `terrain-${TILES_VERSION}.pmtiles`));

/** The example trip's points: tests/fixtures/gpx/jotunheimen.gpx, a synthetic track near Gjende. */
function exampleTrack() {
    const gpx = readFileSync(join(fixtureDir, '../gpx/jotunheimen.gpx'), 'utf8');
    const points = [...gpx.matchAll(/<trkpt lat="(-?[\d.]+)" lon="(-?[\d.]+)"/g)].map((m) => ({
        lat: Number(m[1]),
        lon: Number(m[2]),
    }));

    assert.ok(points.length > 100, 'the example trip has points');

    return points;
}

test('the fixture set is a few megabytes at most', () => {
    const sizes = fixtureFiles.map((name) => statSync(join(fixtureDir, name)).size);
    const total = sizes.reduce((sum, size) => sum + size, 0);

    assert.ok(total <= FIXTURE_BUDGET, `the tile fixtures are ${total} bytes, over the ${FIXTURE_BUDGET} budget`);
    assert.ok(total > 100_000, 'the fixtures are real tiles, not placeholders');
    // The only file over a megabyte is terrain: a lossless 512 px WebP tile is about 100 KB.
    for (const [index, name] of fixtureFiles.entries()) {
        if (sizes[index] > 1_000_000) {
            assert.match(name, /^terrain-/, `${name} is over 1 MB and is not terrain`);
        }
    }
});

test('the fixture set is the two versioned files the style names and their NOTICE, and nothing else', () => {
    assert.deepEqual(fixtureFiles, [`basemap-${TILES_VERSION}.pmtiles`, 'NOTICE', `terrain-${TILES_VERSION}.pmtiles`]);
});

// What the licences of the data in the fixtures (and so in the full files) ask to be carried with it.
test('the NOTICE carries the licence duties of every source in the tiles', () => {
    const notice = readFileSync(join(fixtureDir, 'NOTICE'), 'utf8');

    for (const [what, pattern] of [
        ['the ODbL statement', /made available under the Open Database License \(ODbL\) 1\.0/],
        ['the OpenStreetMap credit', /\(c\) OpenStreetMap contributors/],
        ['that the tiles are offered under the ODbL', /tiles are offered under the ODbL/],
        ['the planetiler version and profile', /planetiler 0\.11\.2[\s\S]*`openmaptiles` profile/],
        ['the build command', /java -jar planetiler\.jar openmaptiles --area=norway/],
        ['the OpenMapTiles credit', /visibly credit\s+OpenMapTiles\.org/],
        ['Kartverket', /\(c\) Kartverket, CC BY 4\.0/],
        ['the Norwegian Polar Institute', /\(c\) Norwegian Polar Institute, CC BY 4\.0/],
        ['the National Land Survey of Finland', /\(c\) National Land Survey of Finland 2025, CC BY 4\.0/],
        [
            'the Copernicus GLO-30 notice',
            /\(c\) DLR e\.V\. 2010-2014 and \(c\) Airbus Defence and Space GmbH 2014-2018 provided under\s+COPERNICUS by the European Union and ESA; all rights reserved/,
        ],
        ['the CC BY 4.0 link', /https:\/\/creativecommons\.org\/licenses\/by\/4\.0\//],
        ['the ODbL link', /https:\/\/opendatacommons\.org\/licenses\/odbl\/1-0\//],
        ["Mapterhorn's list", /https:\/\/mapterhorn\.com\/attribution/],
    ]) {
        assert.match(notice, pattern, `the NOTICE lacks ${what}`);
    }
});

test('each fixture is a valid PMTiles v3 archive', () => {
    for (const { name, header, type } of [
        { name: 'basemap', header: basemap, type: 'mvt' },
        { name: 'terrain', header: terrain, type: 'webp' },
    ]) {
        assert.equal(header.magic, 'PMTiles', `${name}: magic`);
        assert.equal(header.version, 3, `${name}: version`);
        assert.equal(header.tileType, type, `${name}: tile type`);
        assert.ok(header.clustered, `${name}: clustered, so a reader's ranges stay short`);
        assert.ok(header.addressedTiles > 0 && header.tileEntries > 0, `${name}: has tiles`);
        assert.ok(header.minZoom <= header.maxZoom, `${name}: zoom range`);

        // The sections lie inside the file, in order, without overlapping.
        let end = 127;
        for (const section of ['rootDirectory', 'metadata', 'leafDirectories', 'tileData']) {
            const { offset, length } = header[section];

            assert.ok(offset >= end, `${name}: ${section} starts at ${offset}, before ${end}`);
            end = offset + length;
        }
        assert.ok(end <= header.size, `${name}: sections end at ${end}, past the file's ${header.size} bytes`);
    }
});

test('the fixtures cover the whole example trip, and are cut around it', () => {
    const points = exampleTrack();
    const start = points[0];

    // The trip starts near the east end of Gjende (the phase's own coordinates).
    assert.ok(Math.abs(start.lat - 61.4993) < 1e-4 && Math.abs(start.lon - 8.7829) < 1e-4);

    for (const { name, bounds } of [
        { name: 'basemap', bounds: basemap.bounds },
        { name: 'terrain', bounds: terrain.bounds },
    ]) {
        for (const point of points) {
            assert.ok(
                point.lon >= bounds.west &&
                    point.lon <= bounds.east &&
                    point.lat >= bounds.south &&
                    point.lat <= bounds.north,
                `${name} bounds ${JSON.stringify(bounds)} miss the trip point ${JSON.stringify(point)}`,
            );
        }
        // Not the whole of Norway: a box of about 10 km, which is what keeps it a few megabytes.
        assert.ok(
            bounds.east - bounds.west < 0.5 && bounds.north - bounds.south < 0.2,
            `${name} is cut to the trip's area`,
        );
    }
});

test('the zoom levels the fixtures hold are the ones the style reads', () => {
    assert.equal(basemap.minZoom, 0, 'the basemap fixture reaches down to the world');
    assert.equal(basemap.maxZoom, 14, 'the basemap goes to z14, where trails and huts are');
    assert.ok(terrain.minZoom <= 10 && terrain.maxZoom === 12, `terrain z${terrain.minZoom}-${terrain.maxZoom}`);
});

test('the basemap fixture carries its attribution and the layers the style draws', () => {
    const metadata = readMetadata(basemap);

    assert.match(metadata.attribution, /OpenStreetMap contributors/);
    assert.match(metadata.attribution, /OpenMapTiles/);

    const layers = new Set(metadata.vector_layers.map((layer) => layer.id));

    for (const layer of [...committedStyle.layers, ...committedSatellite.layers].filter(
        (layer) => layer.source === 'basemap',
    )) {
        assert.ok(
            layers.has(layer['source-layer']),
            `${layer.id} draws "${layer['source-layer']}", which the tiles lack`,
        );
    }
});

// ---------------------------------------------------------------------------------------------
// The style

/** Every string in `value` that the browser would fetch: the sources, the sprite and the glyphs. */
function fetchedUrls(style) {
    return [...Object.values(style.sources).map((source) => source.url), style.sprite, style.glyphs];
}

/** The style with the attribution texts taken out: they hold links a reader may click, never fetches. */
function withoutAttribution(style) {
    return JSON.stringify(style, (key, value) => (key === 'attribution' ? undefined : value));
}

test('the committed style is what the generator makes (npm run map)', () => {
    assert.deepEqual(committedStyle, buildStyle());
});

test('the style is valid MapLibre style JSON', () => {
    const errors = validateStyleMin(committedStyle);

    assert.deepEqual(
        errors.map((error) => `${error.identifier ?? ''}: ${error.message}`),
        [],
    );
});

test('every address in the style is a path on TurLink and nothing else', () => {
    for (const url of fetchedUrls(committedStyle)) {
        assert.match(url, /^(pmtiles:\/\/)?\/(tiles|map)\//, `${url} is not a path on this host`);
        assert.doesNotMatch(url, /^(pmtiles:\/\/)?\/\//, `${url} is protocol-relative, so it names a host`);
    }
    // And nowhere else in the style: a layer, a metadata entry or a font may not hide a URL.
    assert.doesNotMatch(withoutAttribution(committedStyle), /(https?:|\/\/[a-z0-9.-]+\.[a-z]{2,})/i);
});

test('the only hosts the attribution links to are the credits the licences ask for', () => {
    const hosts = new Set();

    for (const text of Object.values(ATTRIBUTION)) {
        for (const [, host] of text.matchAll(/href="https:\/\/([^/"]+)/g)) {
            hosts.add(host);
        }
    }

    assert.deepEqual([...hosts].sort(compare), ['mapterhorn.com', 'www.openmaptiles.org', 'www.openstreetmap.org']);
    assert.deepEqual(
        Object.values(committedStyle.sources).map((source) => source.attribution),
        [ATTRIBUTION.basemap, ATTRIBUTION.terrain],
    );
    assert.match(ATTRIBUTION.terrain, /&copy; Kartverket/);
    assert.match(ATTRIBUTION.basemap, /&copy; OpenStreetMap contributors/);
    assert.match(ATTRIBUTION.basemap, /&copy; OpenMapTiles/);
});

test('with another base configured, that base is the only host the style fetches from', () => {
    const style = buildStyle({ tilesUrl: 'https://tiles.example.test/t/', mapUrl: 'https://maps.example.test/m' });
    const hosts = new Set(fetchedUrls(style).map((url) => new URL(url.replace(/^pmtiles:\/\//, '')).host));

    assert.deepEqual([...hosts].sort(compare), ['maps.example.test', 'tiles.example.test']);
    assert.equal(style.sources.basemap.url, `pmtiles://https://tiles.example.test/t/basemap-${TILES_VERSION}.pmtiles`);
    assert.equal(style.glyphs, 'https://maps.example.test/m/glyphs/{fontstack}/{range}.pbf');

    const rest = withoutAttribution(style)
        .replaceAll('https://tiles.example.test/t', '')
        .replaceAll('https://maps.example.test/m', '')
        .replaceAll('pmtiles://', '');

    assert.doesNotMatch(rest, /https?:|\/\/[a-z0-9.-]+\.[a-z]{2,}/i, 'no other host is named');
});

test('each tile source resolves to a file in the fixture set', () => {
    for (const [name, source] of Object.entries(committedStyle.sources)) {
        const path = source.url.replace(/^pmtiles:\/\/\/tiles\//, '');

        assert.ok(
            existsSync(join(fixtureDir, path)),
            `source ${name} names ${source.url}, which is not in the fixtures`,
        );
    }
});

test('the glyphs resolve: each font the labels use has its files and a licence', () => {
    const fonts = new Set();

    for (const layer of committedStyle.layers) {
        for (const font of layer.layout?.['text-font'] ?? []) {
            fonts.add(font);
        }
    }
    assert.deepEqual([...fonts].sort(compare), Object.values(FONTS).flat().sort(compare));

    // The ranges are the script's: it fetches them, and this checks that every one is there for each font.
    const ranges = readFileSync(join(root, 'bin/build-tiles.sh'), 'utf8')
        .match(/^GLYPH_RANGES='([^']+)'/m)?.[1]
        .split(' ');

    // Latin and Latin Extended A and B (Norwegian, Sami: ǧ and ǥ are in 256-511), Cyrillic (Russian
    // names on Svalbard) and the general punctuation block (typographic dashes and quotes).
    assert.deepEqual(ranges, ['0-255', '256-511', '512-767', '1024-1279', '8192-8447']);
    for (const font of fonts) {
        for (const range of ranges) {
            const file = join(publicDir, 'map/glyphs', font, `${range}.pbf`);

            assert.ok(existsSync(file), `${font}: ${range}.pbf is missing`);
            assert.ok(statSync(file).size > 1000, `${font}: ${range}.pbf is empty`);
        }
    }
    const licence = readFileSync(join(publicDir, 'map/glyphs/LICENSE.txt'), 'utf8');

    assert.match(licence, /SIL OPEN FONT LICENSE Version 1\.1/);
    assert.match(licence, /Copyright 2018 The Noto Project Authors/);
    assert.equal(committedStyle.glyphs, '/map/glyphs/{fontstack}/{range}.pbf');
});

/** The width and height of a PNG, from its IHDR chunk. */
function pngSize(path) {
    const file = readFileSync(path);

    assert.equal(file.toString('latin1', 1, 4), 'PNG', `${path} is a PNG`);

    return { width: file.readUInt32BE(16), height: file.readUInt32BE(20) };
}

/** Every icon name an `icon-image` value can produce: a plain name, or the outputs of a `match`. */
function iconNames(layer) {
    const value = layer.layout['icon-image'];

    if (typeof value === 'string') {
        return [value];
    }
    assert.equal(value[0], 'match', `${layer.id}: icon-image is a name or a match`);

    // ['match', input, label, output, label, output, ..., fallback]
    const outputs = value.filter((_, index) => index >= 3 && index % 2 === 1);

    return [...outputs, value.at(-1)];
}

test('the sprite resolves: both sizes exist, fit their PNGs, and hold every icon the style uses', () => {
    assert.equal(committedStyle.sprite, '/map/sprites/outdoor');

    const [one, two] = ['', '@2x'].map((suffix) => ({
        index: readJson(join(publicDir, `map/sprites/outdoor${suffix}.json`)),
        png: pngSize(join(publicDir, `map/sprites/outdoor${suffix}.png`)),
    }));

    assert.deepEqual(Object.keys(one.index), Object.keys(two.index), 'both sizes hold the same icons');
    for (const [name, icon] of Object.entries(one.index)) {
        const big = two.index[name];

        assert.equal(icon.pixelRatio, 1);
        assert.equal(big.pixelRatio, 2);
        assert.deepEqual(
            [big.x, big.y, big.width, big.height],
            [icon.x * 2, icon.y * 2, icon.width * 2, icon.height * 2],
            `${name} at 2x`,
        );
        for (const { sprite, label } of [
            { sprite: one, label: '1x' },
            { sprite: two, label: '2x' },
        ]) {
            const at = sprite.index[name];

            assert.ok(
                at.x + at.width <= sprite.png.width && at.y + at.height <= sprite.png.height,
                `${name} at ${label} lies inside its PNG`,
            );
        }
    }

    const used = new Set();

    for (const layer of committedStyle.layers.filter((layer) => layer.layout?.['icon-image'])) {
        iconNames(layer).forEach((name) => used.add(name));
    }
    assert.ok(used.size >= 5, 'the style draws icons');
    for (const name of used) {
        assert.ok(name in one.index, `the style draws "${name}", which the sprite lacks`);
    }
});

test('neither base map draws OpenStreetMap paths, their steps, casing or names', () => {
    for (const style of [committedStyle, committedSatellite]) {
        const ids = idsOf(style);
        for (const id of ['trail', 'trail-casing', 'steps']) assert.ok(!ids.includes(id), id);
        const roads = style.layers.find(({ id }) => id === 'road-name');
        assert.deepEqual(roads.filter, ['all', ['has', 'name'], ['!=', ['get', 'class'], 'path']]);
    }
});

test('the style is the light outdoor one: tracks on top, hillshade, attribution; contours are drawn by the page, not by the style', () => {
    const ids = committedStyle.layers.map((layer) => layer.id);

    assert.ok(ids.indexOf('hillshade') > ids.indexOf('landcover'), 'hillshade shades the land');
    assert.ok(ids.indexOf('hillshade') < ids.indexOf('water'), 'and lies under water and roads');
    assert.ok(ids.indexOf('track') > ids.indexOf('road-motorway-fill'), 'tracks are drawn above every road');
    assert.ok(ids.indexOf('track') < ids.indexOf('peak'), 'and below the labels');
    assert.equal(committedStyle.sources.terrain.type, 'raster-dem');
    assert.equal(committedStyle.sources.terrain.encoding, 'terrarium');
    assert.equal(committedStyle.sources.terrain.tileSize, 512);
    assert.equal(committedStyle.layers.find((layer) => layer.id === 'background').paint['background-color'], '#f3f1ea');
    // The style holds no contour layer: the tiles have none, and the page makes them from the terrain tiles.
    assert.match(committedStyle.metadata['turlink:contours'], /the map page draws them in the browser/);
    assert.ok(!ids.some((id) => /contour/.test(id)), 'no contour layer in the generated style');
});

// ---------------------------------------------------------------------------------------------
// The satellite style: Esri's imagery under our own tracks and labels. It is the one place a page may name another host
// (docs/map-tiles.md, "The satellite layer"), so the claims here are about how far that exception reaches.

/** Esri's tile host, as `ESRI_IMAGERY_URL` in resources/map/style.mjs has it. */
const ESRI_HOST = 'server.arcgisonline.com';

/** Every address of a style the browser would fetch, with the `pmtiles://` protocol taken off. */
function fetchedAddresses(style) {
    return [
        ...Object.values(style.sources).flatMap((source) => [source.url, ...(source.tiles ?? [])]),
        style.sprite,
        style.glyphs,
    ]
        .filter(Boolean)
        .map((url) => url.replace(/^pmtiles:\/\//, ''));
}

/** The hosts a style fetches from: a path on our own origin has none. */
const hostsOf = (style) => [
    ...new Set(
        fetchedAddresses(style)
            .filter((url) => /^https?:\/\//.test(url))
            .map((url) => new URL(url.replace(/\{[a-z]+\}/g, 'x')).host),
    ),
];

/** The id of every layer of `style`, bottom first. */
const idsOf = (style) => style.layers.map((layer) => layer.id);

test('the committed satellite style is what the generator makes (npm run map)', () => {
    assert.deepEqual(committedSatellite, buildSatelliteStyle());
});

test('the satellite style is valid MapLibre style JSON', () => {
    const errors = validateStyleMin(committedSatellite);

    assert.deepEqual(
        errors.map((error) => `${error.identifier ?? ''}: ${error.message}`),
        [],
    );
});

test('Esri is the only foreign host of any style, and only the satellite style names it', () => {
    const styles = readdirSync(join(publicDir, 'map'))
        .filter((name) => name.endsWith('.json'))
        .sort(compare);

    // A third style is a decision: it has to be listed here, with the hosts it may fetch from.
    assert.deepEqual(styles, ['outdoor.json', 'satellite.json']);
    assert.deepEqual(hostsOf(committedStyle), [], 'outdoor.json fetches from this host and nothing else');
    assert.deepEqual(hostsOf(committedSatellite), [ESRI_HOST]);
    assert.doesNotMatch(JSON.stringify(committedStyle), /arcgisonline|esri/i, 'not even a credit in outdoor.json');
    // And no other string of the satellite style (a layer, a metadata entry) hides a second host.
    const rest = withoutAttribution(committedSatellite).replaceAll(ESRI_IMAGERY_URL, '').replaceAll('pmtiles://', '');

    assert.doesNotMatch(rest, /https?:|\/\/[a-z0-9.-]+\.[a-z]{2,}/i, 'no other host is named');
});

test('the imagery is Esri World Imagery: row before column, 256 px, to zoom 19', () => {
    assert.equal(
        ESRI_IMAGERY_URL,
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    );
    assert.deepEqual(committedSatellite.sources.imagery, {
        type: 'raster',
        tiles: [ESRI_IMAGERY_URL],
        tileSize: 256,
        maxzoom: 19,
        attribution: ESRI_IMAGERY_ATTRIBUTION,
    });
});

test('Esri’s credit is the pinned text, and the map shows it', () => {
    assert.equal(
        ESRI_IMAGERY_ATTRIBUTION,
        'Tiles © Esri · Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community',
    );
    assert.equal(committedSatellite.sources.imagery.attribution, ESRI_IMAGERY_ATTRIBUTION);
    // The credits of our own labels stay: they are OpenStreetMap's and OpenMapTiles'.
    assert.equal(committedSatellite.sources.basemap.attribution, ATTRIBUTION.basemap);
});

test('the satellite style is the imagery with our own overlay on top, from the same tiles as outdoor', () => {
    const ids = idsOf(committedSatellite);
    const overlay = committedSatellite.layers.filter((layer) => layer.source === 'basemap');

    // The same vector source as outdoor.json, so TILES_URL and the app's base URL move both styles alike.
    assert.deepEqual(committedSatellite.sources.basemap, committedStyle.sources.basemap);
    assert.deepEqual(Object.keys(committedSatellite.sources).sort(compare), ['basemap', 'imagery']);
    assert.equal(committedSatellite.sprite, committedStyle.sprite);
    assert.equal(committedSatellite.glyphs, committedStyle.glyphs);
    // No terrain: the photographs carry their own relief, and the hillshade would only dirty them.
    assert.ok(!ids.includes('hillshade'));

    assert.deepEqual(ids.slice(0, 2), ['background', 'imagery']);
    assert.equal(committedSatellite.layers[1].type, 'raster');
    assert.equal(committedSatellite.layers[1].source, 'imagery');
    assert.ok(overlay.length > 0 && overlay.length === committedSatellite.layers.length - 2, 'the rest is ours');

    // Tracks stay above the photographs and below the labels.
    for (const id of ['track', 'peak', 'poi', 'place-town', 'place-small', 'road-name']) {
        assert.ok(ids.includes(id), `the overlay has ${id}`);
    }
    assert.ok(ids.indexOf('track') < ids.indexOf('peak'));
    assert.ok(ids.indexOf('track') < ids.indexOf('poi'));
    // Nothing that would hide the photographs: no fill and no road.
    assert.ok(!committedSatellite.layers.some((layer) => layer.type === 'fill' || layer.type === 'hillshade'));
    assert.ok(!ids.some((id) => id.startsWith('road-') && id !== 'road-name'));
    // The overlay's ids are outdoor's, so a test or the page finds a track by one name in both styles.
    for (const layer of overlay) {
        const same = committedStyle.layers.find((outdoor) => outdoor.id === layer.id);

        assert.ok(same, `${layer.id} is a layer of outdoor too`);
        assert.equal(layer.type, same.type);
        assert.equal(layer['source-layer'], same['source-layer']);
        assert.deepEqual(layer.filter, same.filter);
    }
    assert.match(committedSatellite.metadata['turlink:contours'], /the map page draws them in the browser/);
});

/** How light a `#rrggbb` colour is, 0 (black) to 1 (white): the weighted mean of its channels (Rec. 709 weights, no gamma). */
const lightness = (hex) => {
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);

    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

test('over photographs the overlay is restyled: light text with a dark halo, light tracks', () => {
    const layer = (id) => committedSatellite.layers.find((layer) => layer.id === id);
    const outdoor = (id) => committedStyle.layers.find((layer) => layer.id === id);

    for (const symbol of committedSatellite.layers.filter((layer) => layer.type === 'symbol')) {
        const { 'text-color': color, 'text-halo-color': halo, 'text-halo-width': width } = symbol.paint;

        assert.ok(lightness(color) > 0.7, `${symbol.id}: light text, not ${color}`);
        assert.ok(lightness(halo) < 0.15, `${symbol.id}: a dark halo, not ${halo}`);
        // Each halo is wider than outdoor's: light text on a busy photograph needs more of it.
        assert.ok(width > outdoor(symbol.id).paint['text-halo-width'], `${symbol.id}: a halo wider than outdoor's`);
    }
    assert.ok(lightness(layer('track').paint['line-color']) > 0.5, 'tracks are light too');
    // Outdoor keeps its own look: brown tracks, dark text.
    assert.equal(outdoor('track').paint['line-color'], '#8d6a45');
    assert.ok(lightness(outdoor('road-name').paint['text-color']) < 0.3);
});

test('the satellite style is small: a few tens of kilobytes, fetched only when the layer is chosen', () => {
    const bytes = readFileSync(join(publicDir, 'map/satellite.json')).length;

    assert.ok(bytes < 20_000, `satellite.json is ${bytes} bytes`);
    assert.ok(bytes < statSync(join(publicDir, 'map/outdoor.json')).size, 'smaller than outdoor.json');
});

test('with another base configured, the satellite style fetches from that base and Esri, nobody else', () => {
    const style = buildSatelliteStyle({
        tilesUrl: 'https://tiles.example.test/t/',
        mapUrl: 'https://maps.example.test/m',
    });

    assert.deepEqual(hostsOf(style).sort(compare), ['maps.example.test', ESRI_HOST, 'tiles.example.test']);
    assert.equal(style.sources.basemap.url, `pmtiles://https://tiles.example.test/t/basemap-${TILES_VERSION}.pmtiles`);
    assert.equal(style.sprite, 'https://maps.example.test/m/sprites/outdoor');
    assert.equal(style.glyphs, 'https://maps.example.test/m/glyphs/{fontstack}/{range}.pbf');
    // The imagery's address is Esri's whatever the base is.
    assert.deepEqual(style.sources.imagery.tiles, [ESRI_IMAGERY_URL]);
});

test('the satellite style resolves: its tiles are in the fixtures, its fonts and icons exist', () => {
    assert.ok(
        existsSync(join(fixtureDir, committedSatellite.sources.basemap.url.replace(/^pmtiles:\/\/\/tiles\//, ''))),
    );

    const fonts = new Set(committedSatellite.layers.flatMap((layer) => layer.layout?.['text-font'] ?? []));
    const icons = readJson(join(publicDir, 'map/sprites/outdoor.json'));

    for (const font of fonts) {
        assert.ok(existsSync(join(publicDir, 'map/glyphs', font, '0-255.pbf')), `${font} has glyphs`);
    }
    for (const layer of committedSatellite.layers.filter((layer) => layer.layout?.['icon-image'])) {
        for (const name of iconNames(layer)) {
            assert.ok(name in icons, `the satellite style draws "${name}", which the sprite lacks`);
        }
    }
});

/** The text files under `dir` (relative to the repository), skipping what is generated or not ours. */
function textFiles(dir) {
    const base = join(root, dir);

    if (!existsSync(base)) {
        return [];
    }

    return readdirSync(base, { recursive: true, withFileTypes: true })
        .filter(
            (entry) =>
                entry.isFile() &&
                /\.(rs|ts|vue|js|mjs|css|html|json|sh|conf|toml|webmanifest|yml|yaml|svg|txt|xml)$/.test(entry.name),
        )
        .map((entry) => join(entry.parentPath, entry.name))
        .filter((path) => !/\/(node_modules|target)\//.test(path));
}

// The public/build half of this scan reads whatever build is there (`make verify` runs these tests before
// `npm run build`), so a bundle that names the host is caught on the next run; the request log of the browser tests is the real guard for a page.
test('Esri’s host is written in the generator and the satellite style, and in no page, script, config or bundle', () => {
    const allowed = new Set([join(root, 'resources/map/style.mjs'), join(publicDir, 'map/satellite.json')]);
    const rootFiles = ['vite.config.ts', 'docker-compose.yml', 'Dockerfile', '.env.example', 'Makefile', 'package.json']
        .map((name) => join(root, name))
        .filter((path) => existsSync(path));
    const named = ['src', 'resources', 'lang', 'deployment', 'bin', 'docker', 'public']
        .flatMap(textFiles)
        .concat(rootFiles)
        .filter((path) => !allowed.has(path))
        .filter((path) => /arcgisonline/i.test(readFileSync(path, 'utf8')))
        .map((path) => path.replace(root, ''));

    assert.deepEqual(named, [], 'a file other than the generator and satellite.json names Esri’s host');
    assert.match(readFileSync(join(root, 'resources/map/style.mjs'), 'utf8'), /server\.arcgisonline\.com/);
});

// The stub is a shared fixture (`stubImagery` in `tests/browser/support.ts`): the one place that names Esri's host in a
// browser test, and it answers that host itself and refuses every other foreign origin. Every spec that shows the
// Satellite layer (it names the layer's id, or the style file) must install it, so no test can reach Esri or any
// outside host.
test('only the shared fixture names Esri’s host in the browser tests, and it answers it from a stub that refuses every other origin', () => {
    const specs = textFiles('tests/browser').filter((path) => /arcgisonline/i.test(readFileSync(path, 'utf8')));

    assert.deepEqual(
        specs.map((path) => path.replace(`${root}tests/browser/`, '')),
        ['support.ts'],
    );
    const support = readFileSync(specs[0], 'utf8');
    assert.match(support, /\.route\(/, 'the fixture routes the host to a stub');
    assert.match(
        support,
        /foreign\.push\(url\.href\);\s*return route\.abort\(\)/,
        'the fixture refuses every foreign origin',
    );
});

test('every browser spec that shows the Satellite layer installs the shared stub and expects no foreign request', () => {
    const showing = textFiles('tests/browser').filter(
        (path) =>
            !path.endsWith('support.ts') && /satellite\.json|map-layer-satellite/.test(readFileSync(path, 'utf8')),
    );

    assert.ok(showing.length >= 2, 'the satellite spec and the recording spec show the layer');
    for (const path of showing) {
        const text = readFileSync(path, 'utf8');
        assert.match(text, /stubImagery\(page,/, `${path} shows the satellite layer without the stub`);
        assert.match(
            text,
            /expect\(foreign\)\.toEqual\(\[\]\)/,
            `${path} does not expect an empty list of foreign requests`,
        );
    }
});

// ---------------------------------------------------------------------------------------------
// bin/build-tiles.sh

const script = join(root, 'bin/build-tiles.sh');

/**
 * Runs the build script. Without `--dir` it would use the real `storage/tiles`, where a build may
 * well exist and change what the script says (it refuses to overwrite one), so `TILES_PATH` points
 * at a directory that is never made.
 */
function build(...args) {
    return spawnSync('bash', [script, ...args], {
        encoding: 'utf8',
        cwd: root,
        env: { ...process.env, TILES_PATH: join(tmpdir(), `turlink-tiles-never-made-${process.pid}`) },
    });
}

test('the build script explains itself', () => {
    const result = build('--help');

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: bin\/build-tiles\.sh/);
    assert.match(result.stdout, /--terrain-maxzoom/);
});

test('a dry run prints every step in order and downloads and writes nothing', () => {
    const parent = mkdtempSync(join(tmpdir(), 'turlink-tiles-'));
    const dir = join(parent, 'tiles');

    try {
        const result = build('--dry-run', '--dir', dir, '--version', '2031-07');

        assert.equal(result.status, 0, result.stderr);
        assert.ok(!existsSync(dir), 'a dry run does not even make the tiles directory');

        const steps = [...result.stdout.matchAll(/^==> (\w+): /gm)].map((match) => match[1]);

        assert.deepEqual(steps, ['tools', 'world', 'region', 'basemap', 'terrain']);
        assert.match(result.stdout, /basemap-2031-07\.pmtiles/);
        assert.match(result.stdout, /terrain-2031-07\.pmtiles/);
        assert.match(result.stdout, /--bounds=planet --minzoom=0 --maxzoom=6/, 'the world is z0-6');
        assert.match(
            result.stdout,
            /--minzoom=7 --maxzoom=14 --transportation-z13-paths/,
            'the region is z7-14, with trails',
        );
        assert.match(result.stdout, /--maxzoom=12/, "the terrain stops at 12, the top of Mapterhorn's planet file");

        // The terrain has the basemap's coverage: the world to z6, the area from z7, merged.
        const planet = /https:\/\/download\.mapterhorn\.com\/planet\.pmtiles/.source;

        assert.match(
            result.stdout,
            new RegExp(`extract ${planet} \\S+/terrain-world-2031-07\\.pmtiles --maxzoom=6\\n`),
        );
        assert.match(
            result.stdout,
            new RegExp(
                `extract ${planet} \\S+/terrain-region-2031-07\\.pmtiles --region=\\S+ --minzoom=7 --maxzoom=12\\n`,
            ),
        );
        assert.match(
            result.stdout,
            /merge \S+\/terrain-region-2031-07\.pmtiles \S+\/terrain-world-2031-07\.pmtiles \S+\/terrain-2031-07\.pmtiles\.part\n/,
            "the region goes first, so its metadata is the merged file's",
        );
        // A file is built under another name and moved into place once it verifies.
        assert.match(result.stdout, /mv -f \S+\/terrain-2031-07\.pmtiles\.part \S+\/terrain-2031-07\.pmtiles\n/);
        assert.match(result.stdout, /mv -f \S+\/basemap-2031-07\.pmtiles\.part \S+\/basemap-2031-07\.pmtiles\n/);
    } finally {
        rmSync(parent, { recursive: true, force: true });
    }
});

test('the tools are pinned to a version and a checksum, never "latest"', () => {
    const source = readFileSync(script, 'utf8');

    assert.match(source, /^PLANETILER_VERSION=\d+\.\d+\.\d+$/m);
    assert.match(source, /^PLANETILER_SHA256=[0-9a-f]{64}$/m);
    assert.match(source, /^PMTILES_VERSION=\d+\.\d+\.\d+$/m);
    assert.match(source, /^GLYPHS_SHA256=[0-9a-f]{64}$/m);
    assert.equal([...source.matchAll(/ [0-9a-f]{64}"/g)].length, 4, 'one checksum per pmtiles platform');
    assert.doesNotMatch(source, /releases\/latest/);
});

test('a dry run for one step prints only that step', () => {
    const result = build('--dry-run', 'fixtures', '--version', '2031-07');

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
        [...result.stdout.matchAll(/^==> (\w+): /gm)].map((match) => match[1]),
        ['fixtures'],
    );
    assert.match(result.stdout, /tests\/fixtures\/tiles\/basemap-2031-07\.pmtiles/);
});

test('the build script refuses what it cannot build, before it does anything', () => {
    for (const [args, message] of [
        [['--no-such-option'], /unknown option --no-such-option/],
        [['no-such-step'], /unknown step no-such-step/],
        [['--version', '2026-13'], /--version must look like 2026-12/],
        [['--version', '26-12'], /--version must look like 2026-12/],
        [['--version', '../2026-12'], /--version must look like 2026-12/],
        [['--terrain-maxzoom', '13'], /--terrain-maxzoom must be 0 to 12/],
        [['--terrain-maxzoom', 'high'], /--terrain-maxzoom must be 0 to 12/],
        [['--heap', 'lots'], /--heap must look like 8g/],
        [['--bbox', '1,2,3'], /--bbox must be W,S,E,N/],
        [['--fixture-bbox', 'a,b,c,d'], /--fixture-bbox must be W,S,E,N/],
        [['--area', 'Norway; rm -rf /'], /--area must be a Geofabrik name/],
        [['--area', 'sweden'], /--area sweden has no known outline: give --bbox/],
        [['--dir'], /--dir needs a value/],
    ]) {
        const result = build('--dry-run', ...args);

        assert.equal(result.status, 2, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
        assert.match(result.stderr, message);
        assert.equal(result.stdout.includes('==>'), false, `${args.join(' ')} did something before refusing`);
    }

    // Another area is fine with a box to clip the terrain to.
    assert.equal(build('--dry-run', '--area', 'monaco', '--bbox', '7.4,43.4,7.6,43.8').status, 0);
});

/** A tiles directory with the given (empty) files in it, removed after `check` ran. */
function withTilesDirectory(names, check) {
    const dir = mkdtempSync(join(tmpdir(), 'turlink-tiles-'));

    try {
        for (const name of names) {
            writeFileSync(join(dir, name), 'a file that exists');
        }
        check(dir);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

test('a basemap or terrain file that exists is never overwritten, unless --replace says so', () => {
    for (const [existing, step] of [
        ['basemap-2031-07.pmtiles', 'basemap'],
        ['terrain-2031-07.pmtiles', 'terrain'],
    ]) {
        withTilesDirectory([existing], (dir) => {
            const refused = build('--dry-run', '--dir', dir, '--version', '2031-07', step);

            assert.equal(refused.status, 2, refused.stdout + refused.stderr);
            assert.match(refused.stderr, new RegExp(`${existing} already exists`));
            assert.match(refused.stderr, /never replace a published one: build a new version with --version/);
            assert.match(refused.stderr, /--replace/);
            assert.equal(refused.stdout.includes('==>'), false, 'it refuses before it does anything');

            // The default build includes both, so either file stops it.
            assert.equal(build('--dry-run', '--dir', dir, '--version', '2031-07').status, 2);

            const replaced = build('--dry-run', '--dir', dir, '--version', '2031-07', '--replace', step);

            assert.equal(replaced.status, 0, replaced.stderr);
            assert.match(replaced.stdout, new RegExp(`==> ${step}: `));

            // Another version is a new name, and the steps that write neither file are unaffected.
            assert.equal(build('--dry-run', '--dir', dir, '--version', '2031-08', step).status, 0);
            assert.equal(build('--dry-run', '--dir', dir, '--version', '2031-07', 'world', 'region').status, 0);
        });
    }
});

test('the fixtures are cut from the newest basemap there is, so the month turning breaks nothing', () => {
    withTilesDirectory(['basemap-2025-11.pmtiles', 'basemap-2026-02.pmtiles', 'terrain-2026-02.pmtiles'], (dir) => {
        const newest = build('--dry-run', '--dir', dir, 'fixtures');

        assert.equal(newest.status, 0, newest.stderr);
        assert.match(
            newest.stdout,
            /extract \S+\/basemap-2026-02\.pmtiles \S*tests\/fixtures\/tiles\/basemap-2026-02\.pmtiles/,
        );
        assert.match(newest.stdout, /terrain-2026-02\.pmtiles/);

        // A version given on the command line is the one used.
        const named = build('--dry-run', '--dir', dir, '--version', '2025-11', 'fixtures');

        assert.match(named.stdout, /basemap-2025-11\.pmtiles \S*tests\/fixtures\/tiles\/basemap-2025-11\.pmtiles/);
    });

    // With nothing to cut from it says so, and writes nothing (not even the directory).
    const parent = mkdtempSync(join(tmpdir(), 'turlink-tiles-'));
    const missing = join(parent, 'tiles');

    try {
        const result = build('--dir', missing, 'fixtures');

        assert.equal(result.status, 2, result.stdout + result.stderr);
        assert.match(result.stderr, /no basemap-YYYY-MM\.pmtiles in .*to cut fixtures from.*--version/);
        assert.ok(!existsSync(missing));
    } finally {
        rmSync(parent, { recursive: true, force: true });
    }
});

test('the terrain step builds under a .part name, and a Mapterhorn list that cannot be read is a warning, not a failure', () => {
    const parent = mkdtempSync(join(tmpdir(), 'turlink-tiles-'));
    const dir = join(parent, 'tiles');
    const bin = join(parent, 'bin');
    const tools = join(dir, '.cache/tools');

    try {
        mkdirSync(bin);
        mkdirSync(tools, { recursive: true });
        // No network: curl fails the way it does for an unreachable host, and pmtiles is a stand-in
        // that writes the file it is asked to (the archive's name is the only thing the script reads).
        writeFileSync(join(bin, 'curl'), '#!/bin/sh\nexit 6\n');
        writeFileSync(
            join(tools, 'pmtiles-1.31.2'),
            '#!/bin/sh\ncase "$1" in\nextract) echo "$2 -> $3" >"$3" ;;\nmerge) echo "$2 $3 -> $4" >"$4" ;;\nesac\n',
        );
        chmodSync(join(bin, 'curl'), 0o755);
        chmodSync(join(tools, 'pmtiles-1.31.2'), 0o755);

        const args = [
            '--dir',
            dir,
            '--version',
            '2031-07',
            '--area',
            'monaco',
            '--bbox',
            '7.4,43.4,7.6,43.8',
            'terrain',
        ];
        const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TILES_PATH: '' };
        const run = (...extra) => spawnSync('bash', [script, ...extra, ...args], { encoding: 'utf8', cwd: root, env });

        const built = run();

        assert.equal(built.status, 0, built.stdout + built.stderr);
        assert.match(built.stderr, /could not read Mapterhorn's version .* recording it as unknown/);
        assert.match(readFileSync(join(dir, 'build-2031-07.log'), 'utf8'), /mapterhorn_version=unknown/);
        // The world and the region are extracted separately, merged, and moved into place.
        assert.match(
            readFileSync(join(dir, 'terrain-2031-07.pmtiles'), 'utf8'),
            /terrain-region-2031-07\.pmtiles .*terrain-world-2031-07\.pmtiles/,
        );
        assert.ok(!existsSync(join(dir, 'terrain-2031-07.pmtiles.part')), 'no .part file is left behind');

        // The file now exists, so a second build refuses (and --replace does not).
        assert.equal(run().status, 2);
        assert.equal(run('--replace').status, 0);
    } finally {
        rmSync(parent, { recursive: true, force: true });
    }
});
