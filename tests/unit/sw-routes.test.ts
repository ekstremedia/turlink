// The allow-list: which requests the service worker answers, and (as important) that everything else passes through
// untouched, in particular any address a future signed-in or shared page might have.
import { describe, expect, it } from 'vite-plus/test';
import {
    OLD_PAGE_SCOPES,
    PAGE_SCOPES,
    assetsCacheName,
    pagesCacheName,
    oldScopeOf,
    scopeOf,
    staleCaches,
} from '../../resources/js/sw/names';
import { type Asked, type Role, classify, roleOf } from '../../resources/js/sw/routes';

const ORIGIN = 'https://turlink.no';
const nb = roleOf('/gpx')!;
const nn = roleOf('/nn/gpx')!;
const workers = roleOf('/build/assets/')!;

/** A request as the worker sees it: a plain GET of `path`, unless the test says otherwise. */
const ask = (path: string, more: Partial<Asked> = {}): Asked => ({
    method: 'GET',
    url: `${ORIGIN}${path}`,
    mode: 'cors',
    range: null,
    conditional: false,
    ...more,
});
const kind = (asked: Asked, role: Role = nb) => classify(asked, role, ORIGIN).kind;

describe('the roles of the registrations', () => {
    it('are the four languages at both addresses of the tool and the page workers, and nothing else', () => {
        expect(roleOf('/gpx')).toEqual({ kind: 'page', lang: 'nb', path: '/gpx', documents: 'nb' });
        expect(roleOf('/es/gpx')).toEqual({ kind: 'page', lang: 'es', path: '/es/gpx', documents: 'es' });
        expect(roleOf('/rediger-kart')).toEqual({ kind: 'page', lang: 'nb', path: '/rediger-kart', documents: 'kb' });
        expect(roleOf('/es/rediger-kart')).toMatchObject({ lang: 'es', documents: 'ks' });
        expect(workers).toEqual({ kind: 'workers' });
        for (const scope of ['/', '/nn', '/en', '/es', '/gpx/', '/fr/gpx', '/rediger-kart/', '/build/', '/tiles/']) {
            expect(roleOf(scope), scope).toBeNull();
        }
    });

    // The first worker kept a language's document under the language's two letters, and a registration that still runs it
    // deletes the files of every build that no document cache it can read names.
    it('names a document cache of its own for each scope, in the shape the first worker reads', () => {
        const names = [...Object.values(PAGE_SCOPES), ...Object.values(OLD_PAGE_SCOPES)].map((scope) => {
            const role = roleOf(scope)!;
            return pagesCacheName(role.kind === 'page' ? role.documents : '', 'b1');
        });
        expect(new Set(names).size).toBe(8);
        for (const name of names) expect(name).toMatch(/^gpx-pages-[a-z]{2}-\w+$/);
        // The old scopes go on with the names they have on people's devices.
        expect(names.slice(4)).toEqual(['nb', 'nn', 'en', 'es'].map((lang) => `gpx-pages-${lang}-b1`));
    });

    it('never has a scope that covers the landing page', () => {
        // A scope is a path prefix: the landing page is `/`, `/nn`, `/en` and `/es`, so no scope may be a prefix of one of them.
        for (const scope of [...Object.values(PAGE_SCOPES), ...Object.values(OLD_PAGE_SCOPES), '/build/assets/']) {
            for (const landing of ['/', '/nn', '/en', '/es']) {
                expect(landing.startsWith(scope), `${scope} would control ${landing}`).toBe(false);
            }
        }
    });

    it('is found from the language of the page, Bokmål for one the tool does not have', () => {
        expect(scopeOf('nn')).toBe('/nn/rediger-kart');
        expect(scopeOf('fr')).toBe('/rediger-kart');
        expect(oldScopeOf('nn')).toBe('/nn/gpx');
        expect(oldScopeOf('fr')).toBe('/gpx');
    });
});

describe('what the worker answers', () => {
    it("the tool's own document, as a navigation, and only at its own address", () => {
        expect(kind(ask('/gpx', { mode: 'navigate' }))).toBe('page');
        expect(kind(ask('/nn/gpx', { mode: 'navigate' }), nn)).toBe('page');
        // A query string makes it another address: the server may answer it differently, so it goes to the network.
        for (const path of ['/gpx?x', '/gpx?source=pwa', '/nn/gpx?x']) {
            expect(kind(ask(path, { mode: 'navigate' }), path.startsWith('/nn') ? nn : nb), path).toBe('pass');
        }
        expect(kind(ask('/gpx.webmanifest?x'))).toBe('pass');
        expect(kind(ask('/gpx/share/x', { mode: 'navigate' }))).toBe('pass');
        expect(kind(ask('/gpxfoo', { mode: 'navigate' }))).toBe('pass');
        // Not another language's page, not a request that merely asks for the same address (Inertia's XHR, a prefetch).
        expect(kind(ask('/nn/gpx', { mode: 'navigate' }), nb)).toBe('pass');
        expect(kind(ask('/gpx', { mode: 'cors' }))).toBe('pass');
        expect(kind(ask('/gpx/anything', { mode: 'navigate' }))).toBe('pass');
        expect(kind(ask('/gpx', { mode: 'navigate' }), workers)).toBe('pass');
    });

    it('the document at the new address, with the manifest at the address it has always had', () => {
        const moved = roleOf('/rediger-kart')!;
        expect(kind(ask('/rediger-kart', { mode: 'navigate' }), moved)).toBe('page');
        expect(kind(ask('/gpx', { mode: 'navigate' }), moved)).toBe('pass');
        expect(kind(ask('/rediger-kart', { mode: 'navigate' }))).toBe('pass');
        for (const path of ['/rediger-kart?x', '/rediger-kart/share/x', '/rediger-kartfoo']) {
            expect(kind(ask(path, { mode: 'navigate' }), moved), path).toBe('pass');
        }
        expect(kind(ask('/gpx.webmanifest'), moved)).toBe('manifest');
        expect(kind(ask('/nn/gpx.webmanifest'), roleOf('/nn/rediger-kart')!)).toBe('manifest');
        expect(kind(ask('/rediger-kart.webmanifest'), moved)).toBe('pass');
    });

    it('the manifest of its own language', () => {
        expect(kind(ask('/gpx.webmanifest'))).toBe('manifest');
        expect(kind(ask('/nn/gpx.webmanifest'), nn)).toBe('manifest');
        expect(kind(ask('/nn/gpx.webmanifest'), nb)).toBe('pass');
        expect(kind(ask('/gpx.webmanifest'), workers)).toBe('pass');
    });

    it("the build's hashed files, for a page and for its workers", () => {
        for (const path of [
            '/build/assets/app-BiCmALMc.js',
            '/build/assets/Gpx-BOQDK0hO.js',
            '/build/assets/app-a25Piz5t.css',
            '/build/assets/turlink_core-BZ72F6gn.wasm',
            '/build/assets/maplibre-gl-worker-Cz3vIE41.mjs',
            '/build/assets/parse.worker-D4qqk2oB.js',
            '/build/assets/Error-Dz4r_pwp.js',
            '/build/assets/no-ABCDEF_0.svg',
            '/build/assets/gb-ABCDEF-1.svg',
            '/build/assets/es-ABCDEF12.svg',
        ]) {
            expect(kind(ask(path)), path).toBe('immutable');
            expect(kind(ask(path), workers), path).toBe('immutable');
        }
    });

    it('the unhashed files of ours the tool opens with', () => {
        for (const path of [
            '/examples/trollstien.gpx',
            '/icons/gpx-192.png',
            '/icons/gpx-maskable-512.png',
            '/map/outdoor.json',
            '/map/sprites/outdoor.png',
            '/map/sprites/outdoor@2x.json',
            '/map/glyphs/Noto%20Sans%20Regular/0-255.pbf',
            // What the stylesheet draws with: the welcome screen's backgrounds and the three fonts.
            '/images/contours.svg',
            '/images/morning-thumb.webp',
            '/fonts/dm-sans-400.woff2',
            '/fonts/dm-sans-700.woff2',
            '/fonts/manrope-700.woff2',
        ]) {
            // A glyph path has a space in it, which `URL` writes as %20.
            expect(kind(ask(path)), path).toBe('static');
            expect(kind(ask(path), workers), path).toBe('static');
        }
    });

    it('a closed range of a versioned archive, for a page and not for its workers', () => {
        const asked = ask('/tiles/basemap-2026-12.pmtiles', { range: 'bytes=0-16383' });
        expect(classify(asked, nb, ORIGIN)).toEqual({
            kind: 'tile',
            archive: 'basemap-2026-12.pmtiles',
            range: { start: 0, end: 16383 },
        });
        expect(kind(asked, workers)).toBe('pass');
        // The lane is for the browser's own cache (`LaneSource`): the same bytes, and so the same kept copy.
        const inLane = ask('/tiles/basemap-2026-12.pmtiles?lane=432', { range: 'bytes=0-16383' });
        expect(classify(inLane, nb, ORIGIN)).toEqual(classify(asked, nb, ORIGIN));
    });
});

describe('what the worker lets through untouched', () => {
    it('any other address of ours, whatever it is called', () => {
        for (const path of [
            '/',
            '/nn',
            '/en',
            '/es',
            '/login',
            '/dashboard',
            '/trips/42',
            '/share/abc123',
            '/api/trips',
            '/api/me',
            '/up',
            '/robots.txt',
            '/favicon.ico',
            '/storage/anything.png',
            '/build/manifest.json',
            '/build/gpx-sw.js',
            '/build/assets/',
            '/build/assets/notes.txt',
            '/build/assets/app.js',
            '/build/assets/gb.svg',
            '/build/assets/no-abc123.svg',
            '/build/assets/other-ABCDEF12.svg',
            '/examples/other.gpx',
            '/icons/other.png',
            '/map/other.json',
            '/map/glyphs/a/b/c.pbf',
            '/gpx-sw.js',
            '/tiles/',
            '/tiles/secret.txt',
        ]) {
            expect(kind(ask(path, { mode: 'navigate' })), `navigate ${path}`).toBe('pass');
            expect(kind(ask(path)), path).toBe('pass');
            expect(kind(ask(path), workers), `worker ${path}`).toBe('pass');
        }
    });

    it('the route catalogue: a search and what follows it are never answered or kept (`routes/client.ts`)', () => {
        const id = '3ad2bd8d-e391-493e-87fb-a7328939ee3d';
        for (const path of [
            '/api/routes/search',
            `/api/routes/${id}`,
            `/api/routes/${id}?revision=1&part=0`,
            `/api/routes/${id}/geometry?revision=1`,
        ]) {
            for (const role of [nb, nn, workers]) {
                expect(kind(ask(path), role), path).toBe('pass');
                expect(kind(ask(path, { method: 'POST' }), role), `POST ${path}`).toBe('pass');
            }
        }
    });

    it('the satellite layer: its style is not one of the unhashed files kept, and Esri’s tiles are another origin', () => {
        // The style is fetched only when the layer is chosen, and nothing of the layer is kept offline.
        expect(kind(ask('/map/satellite.json'))).toBe('pass');
        expect(kind(ask('/map/satellite.json'), workers)).toBe('pass');

        const imagery =
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/14/5000/9000';
        for (const more of [{}, { range: 'bytes=0-99' }, { mode: 'no-cors' }, { cache: 'reload' }]) {
            expect(classify({ ...ask('/'), url: imagery, ...more }, nb, ORIGIN).kind).toBe('pass');
            expect(classify({ ...ask('/'), url: imagery, ...more }, workers, ORIGIN).kind).toBe('pass');
        }
        // Not even when the address is dressed as one of ours.
        for (const url of [
            'https://server.arcgisonline.com/tiles/basemap-2026-12.pmtiles',
            'https://server.arcgisonline.com/map/outdoor.json',
            'https://turlink.no.example/map/outdoor.json',
        ]) {
            expect(classify({ ...ask('/'), url, range: 'bytes=0-99' }, nb, ORIGIN).kind, url).toBe('pass');
        }
    });

    it('a signed-in or shared page, even one that happens to sit under a path the worker knows', () => {
        for (const path of [
            '/gpx/share/token',
            '/gpx/me',
            '/nn/gpx/share/token',
            '/build/assets/../account',
            '/examples/../account',
        ]) {
            expect(kind(ask(path, { mode: 'navigate' }), nb), path).toBe('pass');
            expect(kind(ask(path, { mode: 'navigate' }), nn), path).toBe('pass');
        }
    });

    it('a request that is not a plain GET of our own origin', () => {
        for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'PATCH']) {
            expect(kind(ask('/build/assets/app-BiCmALMc.js', { method }))).toBe('pass');
            expect(kind(ask('/gpx', { method, mode: 'navigate' }))).toBe('pass');
        }
        expect(
            classify(
                { ...ask('/build/assets/app-BiCmALMc.js'), url: 'https://cdn.example/build/assets/app-BiCmALMc.js' },
                nb,
                ORIGIN,
            ).kind,
        ).toBe('pass');
        expect(classify({ ...ask('/gpx'), url: 'not a url' }, nb, ORIGIN).kind).toBe('pass');
    });

    it('a file with a query string, which is another request than the file', () => {
        expect(kind(ask('/build/assets/app-BiCmALMc.js?x=1'))).toBe('pass');
        expect(kind(ask('/map/outdoor.json?v=2'))).toBe('pass');
    });

    it('a tile request that is not a plain closed range of a versioned archive', () => {
        const tile = (more: Partial<Asked>, path = '/tiles/basemap-2026-12.pmtiles') =>
            kind(ask(path, { range: 'bytes=0-99', ...more }));
        expect(tile({})).toBe('tile');
        expect(tile({ range: null })).toBe('pass');
        expect(tile({ range: 'bytes=100-' })).toBe('pass');
        expect(tile({ range: 'bytes=-100' })).toBe('pass');
        expect(tile({ range: 'bytes=0-9,20-29' })).toBe('pass');
        expect(tile({ conditional: true })).toBe('pass');
        // `reload` is the page asking for the network's answer; `no-store` only asks not to keep it, so it is still served.
        expect(tile({ cache: 'reload' })).toBe('pass');
        expect(tile({ cache: 'no-store' })).toBe('tile');
        expect(tile({ cache: 'default' })).toBe('tile');
        expect(tile({ cache: 'no-cache' })).toBe('tile');
        expect(tile({ method: 'HEAD' })).toBe('pass');
        // A name that may be replaced under the same address is never kept.
        expect(tile({}, '/tiles/basemap.pmtiles')).toBe('pass');
        expect(tile({}, '/tiles/basemap.pmtiles?lane=1')).toBe('pass');
        expect(tile({}, '/tiles/basemap-2026-12.pmtiles?x=1')).toBe('pass');
        expect(tile({}, '/tiles/basemap-2026-13.pmtiles')).toBe('pass');
        expect(tile({}, '/tiles/basemap-2026-12.pmtiles.gz')).toBe('pass');
        expect(tile({}, '/tiles/sub/basemap-2026-12.pmtiles')).toBe('pass');
    });
});

describe('which caches a new worker deletes', () => {
    const tiles = 'gpx-tiles-v1';

    it("its own language's documents of other builds, and the assets of builds no document uses", () => {
        const names = [
            assetsCacheName('old'),
            assetsCacheName('new'),
            pagesCacheName('nb', 'old'),
            pagesCacheName('nb', 'new'),
            tiles,
        ];
        expect(staleCaches(names, 'new', 'nb').sort()).toEqual(
            [assetsCacheName('old'), pagesCacheName('nb', 'old')].sort(),
        );
    });

    it('keeps the assets of a build another language still uses, which has not been updated yet', () => {
        const names = [
            assetsCacheName('old'),
            assetsCacheName('new'),
            pagesCacheName('nb', 'old'),
            pagesCacheName('nn', 'old'),
            pagesCacheName('nb', 'new'),
        ];
        expect(staleCaches(names, 'new', 'nb')).toEqual([pagesCacheName('nb', 'old')]);
        // And once Nynorsk has moved on too, the old assets go.
        expect(
            staleCaches(
                [...names.filter((n) => n !== pagesCacheName('nb', 'old')), pagesCacheName('nn', 'new')].filter(
                    (n) => n !== pagesCacheName('nn', 'old'),
                ),
                'new',
                'nn',
            ),
        ).toEqual([assetsCacheName('old')]);
    });

    it("lets the workers' registration clean up assets but never touch a language's documents", () => {
        const names = [assetsCacheName('a'), assetsCacheName('b'), pagesCacheName('en', 'a')];
        expect(staleCaches(names, 'b', null)).toEqual([]);
        expect(staleCaches([assetsCacheName('a'), assetsCacheName('b')], 'b', null)).toEqual([assetsCacheName('a')]);
    });

    it('never names the tile cache, or anything it does not own', () => {
        const names = [tiles, 'something-else', 'workbox-precache', assetsCacheName('x'), pagesCacheName('nb', 'x')];
        expect(staleCaches(names, 'y', 'nb').sort()).toEqual([assetsCacheName('x'), pagesCacheName('nb', 'x')].sort());
        for (const name of staleCaches(names, 'y', 'nb')) expect(name).not.toBe(tiles);
    });
});
