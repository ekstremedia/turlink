// The style made ready for kart3d: where each address ends up, what is left out, how the layers
// are put on a map, and the options the viewer is made with. Plain data in and out, and a fake map
// that records the order of the calls, so nothing here needs WebGL.
import { readFileSync } from 'node:fs';
import type { LayerSpecification } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vite-plus/test';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import { contourLayers, contourTileUrl, CONTOUR_SOURCE, CONTOUR_THRESHOLDS } from '../../resources/js/map/contours';
import {
    PLACEHOLDER_ID,
    PLACEHOLDER_LAYER,
    resolveStyle,
    TERRAIN_MAXZOOM,
    tilesBase,
    type StyleJson,
} from '../../resources/js/map/style';
import {
    DRAW_LIMIT,
    firstLabelLayer,
    installContours,
    installStyle,
    routeOf,
    setHillshade,
    viewerOptions,
    withLocalNames,
    type StyleMap,
} from '../../resources/js/map/trip-map';
import { gestureWords, kartStrings } from '../../resources/js/map/strings';
import { builtTrack, fixtureTrack, manifest, trackOf } from './support';

const twoSegments = await fixtureTrack('two-segments');
const style = JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as StyleJson;
const ORIGIN = 'https://turlink.example';

describe('tilesBase', () => {
    it('puts a path on the page’s origin and keeps a full address, with no trailing slash', () => {
        expect(tilesBase('/tiles', ORIGIN)).toBe('https://turlink.example/tiles');
        expect(tilesBase('/tiles/', ORIGIN)).toBe('https://turlink.example/tiles');
        expect(tilesBase('tiles', ORIGIN)).toBe('https://turlink.example/tiles');
        expect(tilesBase('https://tiles.example/t//', ORIGIN)).toBe('https://tiles.example/t');
    });
});

describe('resolveStyle', () => {
    it('finds the archives at TILES_URL under the PMTiles protocol, and nowhere else', () => {
        const resolved = resolveStyle(style, '/tiles', ORIGIN);

        expect(resolved.sources.basemap).toMatchObject({
            type: 'vector',
            url: 'pmtiles://https://turlink.example/tiles/basemap-2026-12.pmtiles',
        });
        expect(resolved.sources.terrain).toMatchObject({
            type: 'raster-dem',
            encoding: 'terrarium',
            url: 'pmtiles://https://turlink.example/tiles/terrain-2026-12.pmtiles',
        });
        expect(resolved.terrainTiles).toBe(
            'pmtiles://https://turlink.example/tiles/terrain-2026-12.pmtiles/{z}/{x}/{y}',
        );
    });

    it('follows TILES_URL to another host of ours, and that host is the only one the addresses name', () => {
        const resolved = resolveStyle(style, 'https://tiles.example/v1', ORIGIN);

        const addresses = JSON.stringify([resolved.sources, resolved.terrainTiles]);
        expect(addresses).toContain('pmtiles://https://tiles.example/v1/basemap-2026-12.pmtiles');
        expect(addresses).not.toContain('turlink.example/tiles');
        // The glyphs and the sprite are not tiles: they stay on the page's own origin.
        expect(new URL(resolved.glyphs).origin).toBe(ORIGIN);
        expect(new URL(resolved.sprite).origin).toBe(ORIGIN);
    });

    it('gives MapLibre absolute glyph and sprite addresses, with the templates intact', () => {
        const resolved = resolveStyle(style, '/tiles', ORIGIN);

        expect(resolved.glyphs).toBe('https://turlink.example/map/glyphs/{fontstack}/{range}.pbf');
        expect(resolved.sprite).toBe('https://turlink.example/map/sprites/outdoor');
    });

    it('leaves out the background (kart3d has one) and names the hillshade layer to hide in 3D', () => {
        const resolved = resolveStyle(style, '/tiles', ORIGIN);

        expect(resolved.layers.some((layer) => layer.type === 'background')).toBe(false);
        expect(resolved.layers.length).toBe(style.layers.length - 1);
        expect(resolved.hillshade).toEqual(['hillshade']);
    });

    it('carries the credits the licences ask for, the terrain’s without its English label', () => {
        const resolved = resolveStyle(style, '/tiles', ORIGIN);

        expect(resolved.basemapCredit).toContain('OpenMapTiles');
        expect(resolved.basemapCredit).toContain('OpenStreetMap contributors');
        expect(resolved.terrainCredit).toContain('Mapterhorn');
        expect(resolved.terrainCredit).toContain('Kartverket');
        expect(resolved.terrainCredit).toContain('Norwegian Polar Institute');
        expect(resolved.terrainCredit).toContain('Copernicus');
        // kart3d writes «Terreng:» (or its translation) itself.
        expect(resolved.terrainCredit).not.toMatch(/^Terrain:/);
    });

    it('refuses a style that is not the one it was written for, saying what is missing', () => {
        expect(() => resolveStyle({ ...style, sources: {} }, '/tiles', ORIGIN)).toThrow(/basemap and terrain/);
        const odd = {
            ...style,
            sources: { ...style.sources, basemap: { ...style.sources.basemap!, url: 'pmtiles:///tiles/x.png' } },
        } as StyleJson;
        expect(() => resolveStyle(odd, '/tiles', ORIGIN)).toThrow(/not an archive/);
    });

    it('is the outdoor style’s alone: the satellite style has no terrain, and is refused with what is missing', () => {
        const satellite = JSON.parse(readFileSync('public/map/satellite.json', 'utf8')) as StyleJson;

        expect(() => resolveStyle(satellite, '/tiles', ORIGIN)).toThrow(/basemap and terrain/);
    });

    it('moves our archives and nothing else: the satellite style’s imagery has tiles and no url, so a base rewrite leaves it', () => {
        const satellite = JSON.parse(readFileSync('public/map/satellite.json', 'utf8')) as StyleJson;
        const withUrl = Object.entries(satellite.sources)
            .filter(([, source]) => 'url' in source)
            .map(([id]) => id);

        // The one archive the satellite style reads is outdoor's own basemap, found by the same `pmtiles://<base>/<file>` address.
        expect(withUrl).toEqual(['basemap']);
        expect(satellite.sources.basemap).toEqual(style.sources.basemap);
        expect(satellite.sources.imagery).toMatchObject({ type: 'raster', tileSize: 256, maxzoom: 19 });
        expect((satellite.sources.imagery as { tiles: string[] }).tiles).toEqual([
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        ]);
    });

    it('knows the highest zoom of the terrain archive: the constant is what the fixture says', () => {
        const file = readFileSync('tests/fixtures/tiles/terrain-2026-12.pmtiles');
        // PMTiles v3 header: byte 100 is the lowest zoom, byte 101 the highest.
        expect(file[101]).toBe(TERRAIN_MAXZOOM);
    });
});

describe('labels in the page’s language', () => {
    const labels = (locale: string) => withLocalNames(style.layers, locale).filter((layer) => layer.type === 'symbol');

    it('asks for the name in that language and falls back to the local name', () => {
        const place = labels('nn').find((layer) => layer.id === 'place-town')!;

        expect(place.layout!['text-field']).toEqual(['coalesce', ['get', 'name:nn'], ['get', 'name']]);
    });

    it('reaches inside a bigger expression (the peak’s name and height) without touching the height', () => {
        const peak = labels('es').find((layer) => layer.id === 'peak')!;

        const text = JSON.stringify(peak.layout!['text-field']);
        expect(text).toContain('["coalesce",["get","name:es"],["get","name"]]');
        expect(text).toContain('["get","ele"]');
    });

    it('leaves every layer that is not a label as it was', () => {
        const before = style.layers.filter((layer) => layer.type !== 'symbol');
        const after = withLocalNames(style.layers, 'en').filter((layer) => layer.type !== 'symbol');

        expect(after).toEqual(before);
    });
});

/** A map that records what is done to it, in order, and knows what was added. */
function fakeMap() {
    const calls: string[] = [];
    const sources = new Set<string>();
    const layers = new Map<string, string | undefined>();
    const map: StyleMap = {
        setGlyphs: (url) => void calls.push(`glyphs ${url}`),
        setSprite: (url) => void calls.push(`sprite ${url}`),
        getStyle: () => ({}),
        getSource: (id) => (sources.has(id) ? {} : undefined),
        addSource: (id) => void (sources.add(id), calls.push(`source ${id}`)),
        getLayer: (id) => (layers.has(id) || id === PLACEHOLDER_LAYER ? {} : undefined),
        addLayer: (layer: LayerSpecification, before) =>
            void (layers.set(layer.id, before), calls.push(`layer ${layer.id} before ${before}`)),
        setLayoutProperty: (layer, property, value) => void calls.push(`${layer}.${property}=${String(value)}`),
    };
    return { map, calls, sources, layers };
}

describe('installStyle', () => {
    const resolved = resolveStyle(style, '/tiles', ORIGIN);

    it('adds every source and layer under the placeholder, then hides the placeholder', () => {
        const { map, layers, sources, calls } = fakeMap();

        installStyle(map, resolved, 'nb');

        expect([...sources].sort()).toEqual(['basemap', 'terrain']);
        expect(layers.size).toBe(resolved.layers.length);
        // Every layer goes below kart3d's placeholder, so the route (above it) stays on top of the map.
        expect([...layers.values()].every((before) => before === PLACEHOLDER_LAYER)).toBe(true);
        expect(calls.at(-1)).toBe(`${PLACEHOLDER_LAYER}.visibility=none`);
        expect(calls[0]).toMatch(/^glyphs https:\/\/turlink\.example\/map\/glyphs\//);
    });

    it('adds only what is missing when asked again (a restored graphics context)', () => {
        const { map, calls } = fakeMap();
        installStyle(map, resolved, 'nb');
        const first = calls.length;

        installStyle(map, resolved, 'nb');

        const added = calls.slice(first).filter((call) => /^(source|layer) /.test(call));
        expect(added).toEqual([]);
    });
});

describe('contours', () => {
    it('are two lines and a label over one source: the lines under the roads, the label under the first label layer', () => {
        const resolved = resolveStyle(style, '/tiles', ORIGIN);
        const first = firstLabelLayer(resolved)!;
        // The first label layer of the style, and the road layer, exist on the real map.
        const before = fakeMap();
        before.layers.set('road-service-casing', undefined);
        before.layers.set(first, undefined);

        installContours(before.map, first);

        expect(first).toBe('water-name');
        expect(before.calls[0]).toBe(`source ${CONTOUR_SOURCE}`);
        expect(before.calls.slice(1)).toEqual([
            'layer contour-minor before road-service-casing',
            'layer contour-major before road-service-casing',
            // Below every label of the style, so a peak, hut or place name wins any collision with an elevation.
            `layer contour-label before ${first}`,
        ]);
        const labelIds = resolved.layers.filter((layer) => layer.type === 'symbol').map((layer) => layer.id);
        expect(labelIds.indexOf(first)).toBe(0);
        expect(labelIds).toContain('peak');
    });

    it('put the label under kart3d’s placeholder when the style has no label layer to go under', () => {
        const { map, calls } = fakeMap();

        installContours(map, null);

        expect(calls.at(-1)).toBe(`layer contour-label before ${PLACEHOLDER_LAYER}`);
    });

    it('are added once, however often the style loads', () => {
        const { map, calls } = fakeMap();
        installContours(map);
        const first = calls.length;

        installContours(map);

        expect(calls.length).toBe(first);
    });

    it('name every interval the way the worker reads it, and the layers read the worker’s own fields', () => {
        const url = contourTileUrl();

        expect(url).toBe(
            'dem-contour://{z}/{x}/{y}?contourLayer=contours&elevationKey=ele&levelKey=level&multiplier=1&overzoom=1' +
                '&thresholds=10*200*1000~11*100*500~12*50*250~13*20*100~14*10*50',
        );
        expect(Object.keys(CONTOUR_THRESHOLDS).map(Number)).toEqual([10, 11, 12, 13, 14]);
        const { lines, labels } = contourLayers();
        for (const layer of [...lines, ...labels]) {
            expect(layer).toMatchObject({ source: CONTOUR_SOURCE, 'source-layer': 'contours' });
        }
        // Only the major lines are named, so the labels are the sparse ones.
        expect((labels[0] as { filter?: unknown }).filter).toEqual(['>=', ['get', 'level'], 1]);
    });
});

describe('setHillshade', () => {
    it('shows the style’s shading in 2D and hides it in 3D, where kart3d draws its own', () => {
        const { map, calls } = fakeMap();
        installStyle(map, resolveStyle(style, '/tiles', ORIGIN), 'nb');
        calls.length = 0;

        setHillshade(map, ['hillshade'], '3d');
        setHillshade(map, ['hillshade'], '2d');

        expect(calls).toEqual(['hillshade.visibility=none', 'hillshade.visibility=visible']);
    });

    it('skips a layer that is not on the map yet', () => {
        const { map, calls } = fakeMap();

        setHillshade(map, ['hillshade'], '3d');

        expect(calls).toEqual([]);
    });
});

describe('viewerOptions', () => {
    const track = twoSegments;
    const options = (locale = 'nb') =>
        viewerOptions({
            host: document.createElement('div'),
            track,
            style: resolveStyle(style, '/tiles', ORIGIN),
            locale,
            strings: kartStrings(locale),
            gestureHints: gestureWords(locale),
            cursor: createTripCursor(),
            onStatus: () => {},
        });

    it('starts flat, in the light theme, with the page’s own card and graph left to the page', () => {
        expect(options()).toMatchObject({
            mode: '2d',
            theme: 'light',
            basemap: PLACEHOLDER_ID,
            routeCard: false,
            profile: false,
            profileToggle: false,
        });
    });

    it('gives kart3d one placeholder basemap that no request can leave the page for', () => {
        const basemaps = options().sources!.basemaps;

        expect(Object.keys(basemaps)).toEqual([PLACEHOLDER_ID]);
        expect(basemaps[PLACEHOLDER_ID]!.tiles.startsWith('data:image/png;base64,')).toBe(true);
        expect(basemaps[PLACEHOLDER_ID]!.attribution).toContain('OpenStreetMap');
    });

    it('reads the terrain through the PMTiles protocol, as the archive is: 512 px, z12, Terrarium', () => {
        expect(options().sources!.terrain).toMatchObject({
            tiles: 'pmtiles://https://turlink.example/tiles/terrain-2026-12.pmtiles/{z}/{x}/{y}',
            tileSize: 512,
            maxzoom: 12,
            encoding: 'terrarium',
        });
    });

    it('speaks the page’s language', () => {
        expect(options('nn').strings!.play).toBe('Spel av');
        expect(options('es').strings!.play).toBe('Reproducir');
        expect(options('en').strings!.play).toBe('Play');
        expect(options('nb').strings!.play).toBe('Spill av');
    });
});

describe('routeOf', () => {
    it('keeps the segments of the file apart, so a gap between them is a gap', () => {
        const route = routeOf(twoSegments)!;

        expect(route.segments).toHaveLength(2);
        expect(route.segments.map((segment) => segment.coords.length)).toEqual([150, 150]);
        // The first point of the second segment is 2.5 km from the last of the first: nothing joins them.
        expect(route.segments[1]!.coords[0]).toEqual([
            twoSegments.lon[150],
            twoSegments.lat[150],
            twoSegments.ele[150],
        ]);
    });

    it('carries a height where the file has one and null where it has not, never zero', async () => {
        const route = routeOf(await fixtureTrack('no-heights'))!;

        expect(route.segments[0]!.coords.every((coord) => coord[2] === null)).toBe(true);
    });

    it('carries the title of the file', async () => {
        expect(routeOf(await fixtureTrack('loop'))!.title).toBe('Loop');
    });

    it('draws a planned route as the line when the file has nothing else', async () => {
        const route = routeOf(await fixtureTrack('route-only'))!;

        expect(route.segments).toHaveLength(1);
        expect(route.segments[0]!.coords).toHaveLength(manifest['route-only']!.facts.pointCount);
    });

    it('thins a track of more than the draw limit to every n-th point’s worth, keeping the ends of each segment', () => {
        const spots = (from: number, count: number) =>
            Array.from({ length: count }, (_, i) => ({ at: (from + i) * 3 }));
        const track = builtTrack([spots(0, 30_001), spots(30_001, 30_000)]);

        const route = routeOf(track)!;

        // 60,001 points: every 4th. Each segment starts where it did and ends where it did.
        expect(route.segments).toHaveLength(2);
        const [first, second] = route.segments.map((segment) => segment.coords);
        expect(first![0]).toEqual([track.lon[0], track.lat[0], null]);
        expect(first!.at(-1)![0]).toBe(track.lon[30_000]);
        expect(first).toHaveLength(7_501);
        expect(second![0]![0]).toBe(track.lon[30_001]);
        expect(second!.at(-1)![0]).toBe(track.lon[60_000]);
        expect(first!.length + second!.length).toBeLessThanOrEqual(DRAW_LIMIT);
    });

    // Every n-th point alone would step over a corner or a moved point that fell between two of them.
    it('keeps a corner and a moved point that lie off the stride, and the marker on them halfway along', async () => {
        // 60,001 points about 3 m apart, so every 4th is drawn: east, one point moved 200 m north at 15,001, and at
        // 45,001 a right angle to the north.
        const [spot, corner] = [15_001, 45_001];
        const coords = Array.from({ length: 60_001 }, (_, i): [number, number, null] => [
            8 + Math.min(i, corner) * 0.000056,
            61 + Math.max(0, i - corner) * 0.000027 + (i === spot ? 0.0018 : 0),
            null,
        ]);
        const track = await trackOf([coords]);

        const route = routeOf(track)!.segments[0]!.coords;

        expect(route).toHaveLength(15_001);
        expect(route).toContainEqual(coords[spot]);
        expect(route).toContainEqual(coords[corner]);
        // The marker goes by one ratio of lengths for the whole trip (`drawnScale`): halfway along the file it is still
        // within a few metres of where the file is halfway.
        const metres = (a: readonly (number | null)[], b: readonly (number | null)[]) =>
            Math.hypot((b[0]! - a[0]!) * 111_195 * Math.cos((61 * Math.PI) / 180), (b[1]! - a[1]!) * 111_195);
        const drawn = route.slice(1).reduce((sum, to, i) => sum + metres(route[i]!, to), 0);
        let left = (track.distance[30_000]! * drawn) / track.totals!.distanceM;
        let at = 1;
        for (; left > metres(route[at - 1]!, route[at]!); at++) left -= metres(route[at - 1]!, route[at]!);
        const [from, to] = [route[at - 1]!, route[at]!];
        const part = left / metres(from, to);
        const marker = [from[0] + (to[0] - from[0]) * part, from[1] + (to[1] - from[1]) * part];
        expect(metres(marker, coords[30_000]!)).toBeLessThan(10);
    });

    it('leaves a track of the draw limit or fewer untouched', () => {
        const track = builtTrack([Array.from({ length: DRAW_LIMIT }, (_, i) => ({ at: i * 3 }))]);

        expect(routeOf(track)!.segments[0]!.coords).toHaveLength(DRAW_LIMIT);
    });

    it('has no route for a file of waypoints only, which kart3d would refuse', async () => {
        expect(routeOf(await fixtureTrack('waypoints-only'))).toBeNull();
    });

    it('has no route for a line of one point, which kart3d draws nothing from', async () => {
        const track = await trackOf([[[8, 61, 100]]]);

        expect(routeOf(track)).toBeNull();
    });
});

vi.stubGlobal('location', { origin: ORIGIN });
