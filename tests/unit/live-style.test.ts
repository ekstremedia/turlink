// The live map's styles (`/kart`): plain MapLibre over `outdoor.json` or `satellite.json`, with the addresses put where
// this deployment keeps its files, the terrain found for the contours whichever style is on, and the contour lines in
// the right place in each. The real style files are read, so a change to the style generator that breaks this page
// fails here.
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CONTOUR_SOURCE } from '../../resources/js/map/contours';
import {
    accuracyRing,
    installLiveContours,
    isLostTile,
    liveStyle,
    terrainOf,
    verifySatellite,
    type LiveStyleMap,
} from '../../resources/js/map/live-style';
import { resolveStyle, type StyleJson } from '../../resources/js/map/style';

const outdoor = JSON.parse(readFileSync('public/map/outdoor.json', 'utf8')) as StyleJson;
const satellite = JSON.parse(readFileSync('public/map/satellite.json', 'utf8')) as StyleJson;
const ORIGIN = 'https://turlink.test';

describe('the terrain', () => {
    it('is found in the outdoor style under TILES_URL, whichever style is on, and carries its credit', () => {
        const terrain = terrainOf(outdoor, '/tiles', ORIGIN);
        expect(terrain.tiles).toMatch(
            /^pmtiles:\/\/https:\/\/turlink\.test\/tiles\/terrain-[\d-]+\.pmtiles\/\{z\}\/\{x\}\/\{y\}$/,
        );
        expect(terrain.credit).toContain('Mapterhorn');
    });

    it('follows TILES_URL when the archives are elsewhere', () => {
        expect(terrainOf(outdoor, 'https://tiles.turlink.test/files/', ORIGIN).tiles).toMatch(
            /^pmtiles:\/\/https:\/\/tiles\.turlink\.test\/files\/terrain-/,
        );
    });

    it('is refused loudly when the outdoor style has no terrain, not guessed', () => {
        const { terrain: _terrain, ...sources } = outdoor.sources;
        expect(() => terrainOf({ ...outdoor, sources }, '/tiles', ORIGIN)).toThrow(/terrain/);
    });
});

describe('a style for the live map', () => {
    beforeEach(() => {
        vi.stubGlobal('crypto', webcrypto);
    });
    afterEach(() => vi.unstubAllGlobals());
    it('moves our archives under TILES_URL and makes the glyphs and sprite whole addresses', () => {
        const style = liveStyle(outdoor, '/tiles', ORIGIN);
        expect(style.sources.basemap).toMatchObject({
            url: expect.stringMatching(/^pmtiles:\/\/https:\/\/turlink\.test\/tiles\/basemap-/),
        });
        expect(style.sources.terrain).toMatchObject({
            url: expect.stringMatching(/^pmtiles:\/\/https:\/\/turlink\.test\/tiles\/terrain-/),
        });
        expect(style.glyphs).toBe('https://turlink.test/map/glyphs/{fontstack}/{range}.pbf');
        expect(style.sprite).toBe('https://turlink.test/map/sprites/outdoor');
    });

    it('credits the terrain without an English word in front, which the map would show in every language', () => {
        expect((outdoor.sources.terrain as { attribution: string }).attribution).toMatch(/^Terrain: /);
        const { attribution } = liveStyle(outdoor, '/tiles', ORIGIN).sources.terrain as { attribution: string };
        expect(attribution).toMatch(/^<a [^>]*>Mapterhorn<\/a>/);
    });

    it('keeps the background, which plain MapLibre draws and kart3d does not', async () => {
        expect(liveStyle(outdoor, '/tiles', ORIGIN).layers[0]).toMatchObject({ type: 'background' });
        expect(liveStyle(await verifySatellite(satellite), '/tiles', ORIGIN, 'satellite').layers[0]).toMatchObject({
            type: 'background',
        });
    });

    it('leaves the satellite imagery where Esri serves it, and moves only our own archive', async () => {
        const style = liveStyle(await verifySatellite(satellite), '/tiles', ORIGIN, 'satellite');
        expect(style.sources.imagery).toEqual(satellite.sources.imagery);
        expect(style.sources.basemap).toMatchObject({
            url: expect.stringMatching(/^pmtiles:\/\/https:\/\/turlink\.test\/tiles\//),
        });
        expect(Object.keys(style.sources).sort()).toEqual(['basemap', 'imagery']);
    });

    it('is not the style file itself: what it was handed is untouched, so the second layer choice starts from the same text', () => {
        const before = JSON.stringify(outdoor);
        liveStyle(outdoor, '/tiles', ORIGIN);
        expect(JSON.stringify(outdoor)).toBe(before);
    });

    it('does not infer permission from the contents of a style, even after verifying its template', async () => {
        const checked = await verifySatellite(satellite);
        expect(() => liveStyle(checked, '/tiles', ORIGIN)).toThrow();
        expect(() => liveStyle(satellite, '/tiles', ORIGIN, 'satellite')).toThrow();
        expect(() => liveStyle(outdoor, '/tiles', ORIGIN, 'satellite')).toThrow();
        const changed = {
            ...checked,
            sources: { ...checked.sources, imagery: { type: 'raster', tiles: ['https://other.test/'] } },
        } as StyleJson;
        expect(() => liveStyle(changed, '/tiles', ORIGIN, 'satellite')).toThrow();
    });

    it('requires one exact template and refuses extra imagery addresses or missing Web Crypto', async () => {
        const imagery = satellite.sources.imagery as { tiles: string[] };
        const [template] = imagery.tiles;
        for (const extra of [
            { tiles: [template + '?v=1'] },
            { tiles: [template, template] },
            { url: 'https://other.test/tiles.json' },
            { urls: [template] },
            { type: 'vector' },
        ]) {
            const sources = { ...satellite.sources, imagery: { ...imagery, ...extra } } as StyleJson['sources'];
            await expect(verifySatellite({ ...satellite, sources })).rejects.toThrow();
        }
        vi.stubGlobal('crypto', {});
        await expect(verifySatellite(satellite)).rejects.toThrow();
    });

    it('rejects unapproved resources in both the live and trip maps', () => {
        const basemap = outdoor.sources.basemap;
        const altered = [
            { sprite: 'https://other.test/sprite' },
            { glyphs: '//other.test/{fontstack}/{range}.pbf' },
            { sprite: '/other/sprite' },
            { imports: [{ url: 'https://other.test/style' }] },
            { 'font-faces': {} },
            { layers: [{ id: 'inline', type: 'raster', source: satellite.sources.imagery }] },
            { sources: { ...outdoor.sources, extra: satellite.sources.imagery } },
            ...[
                { url: 'pmtiles://https://other.test/basemap-1.pmtiles' },
                { url: 'pmtiles:///tiles/../basemap-1.pmtiles' },
                { url: 'pmtiles:///tiles/terrain-1.pmtiles' },
                { type: 'raster' },
                { data: 'https://other.test/a' },
                { tiles: ['https://other.test/{z}/{x}/{y}'] },
                { attribution: '<img src="https://other.test/credit">' },
            ].map((change) => ({ sources: { ...outdoor.sources, basemap: { ...basemap, ...change } } })),
        ];
        for (const change of altered) {
            const style = { ...outdoor, ...change } as StyleJson;
            for (const render of [liveStyle, resolveStyle]) expect(() => render(style, '/tiles', ORIGIN)).toThrow();
        }
    });

    it('turns a source that is not an archive and not raster into a refusal that names it', () => {
        const broken = {
            ...outdoor,
            sources: { ...outdoor.sources, basemap: { type: 'vector', tiles: ['x'] } },
        } as unknown as StyleJson;
        expect(() => liveStyle(broken, '/tiles', ORIGIN)).toThrow(/basemap/);
        const bad = {
            ...outdoor,
            sources: { ...outdoor.sources, basemap: { type: 'vector', url: 'pmtiles:///tiles/nothing.txt' } },
        } as unknown as StyleJson;
        expect(() => liveStyle(bad, '/tiles', ORIGIN)).toThrow(/not an archive/);
    });
});

/** A map that remembers the order its layers were added in, as MapLibre keeps them. */
function fakeMap(
    initial: string[],
): LiveStyleMap & { order: string[]; sources: Record<string, Record<string, unknown>> } {
    const order = [...initial];
    const sources: Record<string, Record<string, unknown>> = {};
    return {
        order,
        sources,
        getSource: (id) => sources[id],
        addSource: (id, source) => void (sources[id] = source as Record<string, unknown>),
        getLayer: (id) => (order.includes(id) ? { id } : undefined),
        addLayer(layer, before) {
            order.splice(before ? order.indexOf(before) : order.length, 0, layer.id);
        },
    };
}

describe('the contour lines', () => {
    const credit = terrainOf(outdoor, '/tiles', ORIGIN).credit;

    it('go under the roads on Outdoor, and the labels under the first label layer', () => {
        const ids = outdoor.layers.map((layer) => layer.id);
        const map = fakeMap(ids);
        installLiveContours(map, outdoor.layers, credit);

        expect(map.order.indexOf('contour-minor')).toBe(map.order.indexOf('road-service-casing') - 2);
        expect(map.order.indexOf('contour-major')).toBeLessThan(map.order.indexOf('road-service-casing'));
        expect(map.order.indexOf('contour-label')).toBe(map.order.indexOf('water-name') - 1);
        // They are not on top of the tracks, and not under the land.
        expect(map.order.indexOf('contour-minor')).toBeGreaterThan(map.order.indexOf('hillshade'));
    });

    it('go under the tracks on Satellite, which has no road-service-casing, above the imagery', () => {
        const map = fakeMap(satellite.layers.map((layer) => layer.id));
        installLiveContours(map, satellite.layers, credit);

        expect(map.order.indexOf('contour-minor')).toBe(map.order.indexOf('track') - 2);
        expect(map.order.indexOf('contour-minor')).toBeGreaterThan(map.order.indexOf('imagery'));
        expect(map.order.indexOf('contour-label')).toBe(map.order.indexOf('water-name') - 1);
    });

    it('carry the terrain’s credit themselves, so Satellite, which has no terrain source, still credits it', () => {
        const map = fakeMap(satellite.layers.map((layer) => layer.id));
        installLiveContours(map, satellite.layers, credit);
        expect(map.sources[CONTOUR_SOURCE]!.attribution).toBe(credit);
        expect(String(credit)).toContain('Mapterhorn');
    });

    it('are added once: a second call, as after a style change, adds nothing', () => {
        const map = fakeMap(outdoor.layers.map((layer) => layer.id));
        installLiveContours(map, outdoor.layers, credit);
        const once = [...map.order];
        installLiveContours(map, outdoor.layers, credit);
        expect(map.order).toEqual(once);
    });
});

describe('a map error', () => {
    it('is a lost tile when it names a source and a tile: the map shows nothing there and asks again, so it is not logged', () => {
        expect(isLostTile({ sourceId: 'turlink-contours', tile: { tileID: {} } })).toBe(true);
        expect(isLostTile({ sourceId: 'outdoor', tile: {} })).toBe(true);
    });

    it('is a real problem when it names no tile: a style that cannot be read, a source that is wrong', () => {
        expect(isLostTile({})).toBe(false);
        expect(isLostTile({ sourceId: 'outdoor' })).toBe(false);
        expect(isLostTile({ tile: {} })).toBe(false);
    });
});

describe('the accuracy ring', () => {
    it('is a closed ring of 64 points at the radius from the place, in lon/lat', () => {
        const ring = accuracyRing({ lat: 60, lon: 10 }, 100);
        const points = ring.coordinates[0]!;
        expect(points).toHaveLength(65);
        expect(points[0]).toEqual(points[64]);
        // 100 m north is 100 / 111,195 degrees of latitude; 100 m east at 60 N twice that in longitude.
        const north = points.reduce((best, p) => (p[1]! > best[1]! ? p : best));
        expect(north[1]! - 60).toBeCloseTo(100 / 111_195, 5);
        const east = points.reduce((best, p) => (p[0]! > best[0]! ? p : best));
        expect(east[0]! - 10).toBeCloseTo(100 / (111_195 * 0.5), 5);
    });

    it('is a point-sized ring for no accuracy, and never negative', () => {
        const ring = accuracyRing({ lat: 60, lon: 10 }, -5);
        expect(new Set(ring.coordinates[0]!.map((p) => p.join())).size).toBe(1);
    });
});
