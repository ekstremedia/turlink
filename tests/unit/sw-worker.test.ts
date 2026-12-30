// The service worker as a whole, run with an in-memory cache and a `fetch` the test controls: what it keeps at install, what it
// answers and from where, that it lets everything else through without answering, and that a new version waits.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { type BuildPlan, type ClientLike, type Environment, createWorker } from '../../resources/js/sw/handlers';
import { assetsCacheName, pagesCacheName } from '../../resources/js/sw/names';
import { ARCHIVE, MemoryCaches, ORIGIN, archiveServer } from './sw-support';

const plan: BuildPlan = {
    build: 'b1',
    entry: 'assets/app-AAAAAAAA.js',
    precache: [
        { url: '/build/assets/app-AAAAAAAA.js' },
        { url: '/build/assets/turlink_core-BBBBBBBB.wasm' },
        { url: '/examples/trollstien.gpx', revision: 'r1' },
        { url: '/map/outdoor.json', revision: 'r2' },
    ],
};

const DOCUMENT = `<html><script src="/build/${plan.entry}"></script>`;
const OTHER_BUILD = '<html><script src="/build/assets/app-ZZZZZZZZ.js"></script>';

/** A page as `src/routes/pages.rs` sends it: public, to be asked about every time (`CacheHeaders::public().no_cache()`). */
const html = (body: string, cacheControl = 'public, no-cache') =>
    new Response(body, { headers: { 'cache-control': cacheControl } });

/** The server: a file for each address, a count of what was asked, and a switch for "no network". */
function makeServer() {
    const files = new Map<string, () => Response>([
        [
            '/build/assets/app-AAAAAAAA.js',
            () => new Response('app', { headers: { 'content-type': 'text/javascript' } }),
        ],
        [
            '/build/assets/turlink_core-BBBBBBBB.wasm',
            () =>
                new Response(new Uint8Array([0, 0x61, 0x73, 0x6d]), {
                    headers: { 'content-type': 'application/wasm' },
                }),
        ],
        ['/examples/trollstien.gpx', () => new Response('<gpx/>')],
        ['/map/outdoor.json', () => new Response('{"version":8}')],
        ['/map/glyphs/Noto%20Sans%20Regular/0-255.pbf', () => new Response('glyphs')],
        ['/gpx', () => html(DOCUMENT)],
        ['/nn/gpx', () => html(DOCUMENT)],
        ['/rediger-kart', () => html(DOCUMENT)],
        ['/nn/rediger-kart', () => html(DOCUMENT)],
        ['/gpx.webmanifest', () => html('{"name":"x"}')],
        ['/dashboard', () => new Response('private page')],
    ]);
    const asked: string[] = [];
    const archive = archiveServer();
    const state = { offline: false };
    return {
        files,
        asked,
        archive,
        state,
        async fetch(request: Request): Promise<Response> {
            const url = new URL(request.url);
            asked.push(url.pathname);
            if (state.offline) throw new TypeError('Failed to fetch');
            if (url.pathname.startsWith('/tiles/')) return archive.fetch(request);
            const file = files.get(url.pathname);
            return file ? file() : new Response('not found', { status: 404 });
        },
    };
}

/** A worker over a fresh set of stand-ins; `scope` is the registration it runs for. */
function makeWorker(
    scope = '/gpx',
    options: {
        caches?: MemoryCaches;
        server?: ReturnType<typeof makeServer>;
        plan?: BuildPlan;
        tabs?: ClientLike[];
    } = {},
) {
    const caches = options.caches ?? new MemoryCaches();
    const server = options.server ?? makeServer();
    const calls = { skipWaiting: 0, claim: 0, preload: 0, told: [] as unknown[] };
    const tabs = options.tabs ?? [];
    const env: Environment = {
        plan: options.plan ?? plan,
        scope,
        origin: ORIGIN,
        caches,
        fetch: (request) => server.fetch(request),
        clients: {
            matchAll: async () =>
                tabs.map((tab) => ({ ...tab, postMessage: (message: unknown) => void calls.told.push(message) })),
            claim: async () => void calls.claim++,
        },
        skipWaiting: async () => void calls.skipWaiting++,
        navigationPreload: { enable: async () => void calls.preload++ },
        now: () => 1,
        // Never late by default: the network is awaited. A test of a slow network passes its own.
        sleep: () => new Promise<void>(() => {}),
        persistAfterMs: 0,
    };
    return { worker: createWorker(env), caches, server, calls, env };
}

/** What the worker does with `request`: the answer, or `undefined` when it did not answer at all (the browser goes to the network). */
async function fetchOf(
    worker: ReturnType<typeof createWorker>,
    request: Request,
    preloadResponse?: Promise<Response | undefined>,
) {
    let answered: Promise<Response> | undefined;
    const waits: Promise<unknown>[] = [];
    worker.onFetch({
        request,
        respondWith: (response) => void (answered = response),
        waitUntil: (promise) => void waits.push(promise),
        preloadResponse,
    });
    const response = answered ? await answered : undefined;
    await Promise.all(waits);
    return response;
}

/** Runs a lifecycle handler and waits for what it asked to wait for. */
async function lifecycle(handler: (event: { waitUntil(promise: Promise<unknown>): void }) => void) {
    const waits: Promise<unknown>[] = [];
    handler({ waitUntil: (promise) => void waits.push(promise) });
    await Promise.all(waits);
}

const get = (path: string, init: RequestInit & { mode?: RequestMode } = {}) => new Request(`${ORIGIN}${path}`, init);
const navigate = (path: string) => {
    // `new Request` cannot be made with mode navigate, which is the point of the stand-in below.
    const request = get(path);
    return new Proxy(request, {
        get: (target, name) =>
            name === 'mode'
                ? 'navigate'
                : Reflect.get(target, name) instanceof Function
                  ? (Reflect.get(target, name) as Function).bind(target)
                  : Reflect.get(target, name),
    });
};

let fixture: ReturnType<typeof makeWorker>;
beforeEach(() => {
    fixture = makeWorker();
});

describe('install', () => {
    it('keeps every file of the build, and the document of its own language', async () => {
        await lifecycle(fixture.worker.onInstall);
        expect(fixture.caches.held(assetsCacheName('b1')).sort()).toEqual(
            plan.precache.map(({ url }) => `${ORIGIN}${url}`).sort(),
        );
        expect(fixture.caches.held(pagesCacheName('nb', 'b1'))).toEqual([`${ORIGIN}/gpx`]);
    });

    it('keeps the content type the server sent, so that the module is still application/wasm offline', async () => {
        await lifecycle(fixture.worker.onInstall);
        const kept = await fixture.caches.match(`${ORIGIN}/build/assets/turlink_core-BBBBBBBB.wasm`);
        expect(kept!.headers.get('content-type')).toBe('application/wasm');
    });

    it('does not fetch a file that another registration of the same build has kept already', async () => {
        await lifecycle(fixture.worker.onInstall);
        const second = makeWorker('/nn/gpx', { caches: fixture.caches, server: fixture.server });
        fixture.server.asked.length = 0;
        await lifecycle(second.worker.onInstall);
        // Only its own document: the build's files are there.
        expect(fixture.server.asked).toEqual(['/nn/gpx']);
        expect(fixture.caches.held(pagesCacheName('nn', 'b1'))).toEqual([`${ORIGIN}/nn/gpx`]);
    });

    it('fails as a whole when one file cannot be had, so that no worker is active with half a build', async () => {
        fixture.server.files.delete('/map/outdoor.json');
        await expect(lifecycle(fixture.worker.onInstall)).rejects.toThrow('/map/outdoor.json: 404');
    });

    it("fails when the document is another build's (a deploy in the middle of the install)", async () => {
        fixture.server.files.set('/gpx', () => new Response(OTHER_BUILD));
        await expect(lifecycle(fixture.worker.onInstall)).rejects.toThrow('not this build');
        expect(fixture.caches.held(pagesCacheName('nb', 'b1'))).toEqual([]);
    });

    it("a language's page waits for its tabs to close; the registration for the page's workers takes over at once", async () => {
        await lifecycle(fixture.worker.onInstall);
        expect(fixture.calls.skipWaiting, 'a page registration must never skip waiting by itself').toBe(0);

        const workers = makeWorker('/build/assets/');
        await lifecycle(workers.worker.onInstall);
        expect(workers.calls.skipWaiting).toBe(1);
        expect(workers.caches.held(assetsCacheName('b1'))).toHaveLength(plan.precache.length);
        // It keeps no document: it has no language.
        expect([...workers.caches.all.keys()]).toEqual([assetsCacheName('b1')]);
    });
});

describe('activate', () => {
    it('deletes the caches of builds nobody uses and nothing else, then takes the tabs that have no worker', async () => {
        const old = makeWorker('/gpx', { caches: fixture.caches, plan: { ...plan, build: 'b0' } });
        await lifecycle(old.worker.onInstall);
        await lifecycle(fixture.worker.onInstall);
        const tiles = await fixture.caches.open('gpx-tiles-v1');
        await tiles.put(`${ORIGIN}/__tiles__/index`, new Response('[]'));
        await (await fixture.caches.open('unrelated')).put(`${ORIGIN}/x`, new Response('x'));

        await lifecycle(fixture.worker.onActivate);
        expect([...fixture.caches.all.keys()].sort()).toEqual(
            ['gpx-tiles-v1', 'unrelated', assetsCacheName('b1'), pagesCacheName('nb', 'b1')].sort(),
        );
        expect(fixture.calls.preload).toBe(1);
        expect(fixture.calls.claim).toBe(1);
    });

    it("lets the workers' registration claim, without navigation preload (it has no navigations)", async () => {
        const workers = makeWorker('/build/assets/');
        await lifecycle(workers.worker.onActivate);
        expect(workers.calls.preload).toBe(0);
        expect(workers.calls.claim).toBe(1);
    });
});

describe('what it lets through', () => {
    it('does not answer an address that is not on the allow-list, so a signed-in or shared page is never kept', async () => {
        await lifecycle(fixture.worker.onInstall);
        const before = fixture.caches.held(assetsCacheName('b1')).length;
        for (const path of [
            '/dashboard',
            '/trips/1',
            '/share/token',
            '/api/me',
            '/',
            '/nn',
            '/up',
            '/build/manifest.json',
        ]) {
            expect(await fetchOf(fixture.worker, navigate(path)), `navigate ${path}`).toBeUndefined();
            expect(await fetchOf(fixture.worker, get(path)), path).toBeUndefined();
        }
        // The worker did not even look at them: no request of its own, nothing new in any cache.
        expect(fixture.server.asked.filter((path) => path === '/dashboard')).toEqual([]);
        expect(fixture.caches.held(assetsCacheName('b1')).length).toBe(before);
        expect([...fixture.caches.all.keys()].sort()).toEqual(
            [assetsCacheName('b1'), pagesCacheName('nb', 'b1')].sort(),
        );
    });

    it("does not answer a navigation with a query or below the page's path, though the scope covers them", async () => {
        await lifecycle(fixture.worker.onInstall);
        for (const path of ['/gpx?x', '/gpx?source=pwa', '/gpx/share/x', '/gpxfoo', '/gpx/']) {
            expect(await fetchOf(fixture.worker, navigate(path)), path).toBeUndefined();
        }
        expect(fixture.server.asked.filter((path) => path !== '/gpx' && path.startsWith('/gpx'))).toEqual([]);
    });

    it('leaves the satellite layer alone: Esri’s tiles are not kept, and neither is the style that names them', async () => {
        await lifecycle(fixture.worker.onInstall);
        const before = [...fixture.caches.all.keys()].sort();
        const held = fixture.caches.held(assetsCacheName('b1')).length;
        const imagery =
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/14/5000/9000';

        // From a page and from its workers, plain and with a range (a tile is a whole file, but a range must not change the answer).
        for (const registration of [fixture, makeWorker('/build/assets/')]) {
            expect(await fetchOf(registration.worker, new Request(imagery)), imagery).toBeUndefined();
            expect(
                await fetchOf(registration.worker, new Request(imagery, { headers: { range: 'bytes=0-99' } })),
            ).toBeUndefined();
            expect(await fetchOf(registration.worker, get('/map/satellite.json'))).toBeUndefined();
        }
        // The worker did not look at them: no request of its own, nothing new in any cache, and the style was not kept at install.
        expect(fixture.server.asked.filter((path) => path.includes('satellite'))).toEqual([]);
        expect([...fixture.caches.all.keys()].sort()).toEqual(before);
        expect(fixture.caches.held(assetsCacheName('b1')).length).toBe(held);
        expect(plan.precache.map(({ url }) => url)).not.toContain('/map/satellite.json');
    });

    it('does not answer a POST, another origin or a file with a query', async () => {
        await lifecycle(fixture.worker.onInstall);
        expect(
            await fetchOf(fixture.worker, get('/build/assets/app-AAAAAAAA.js', { method: 'POST', body: 'x' })),
        ).toBeUndefined();
        expect(
            await fetchOf(fixture.worker, new Request('https://elsewhere.example/build/assets/app-AAAAAAAA.js')),
        ).toBeUndefined();
        expect(await fetchOf(fixture.worker, get('/build/assets/app-AAAAAAAA.js?x=1'))).toBeUndefined();
    });
});

describe('the document', () => {
    it("is the network's when there is a network, and the copy of it is kept for next time", async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.files.set('/gpx', () => html(`${DOCUMENT}<!-- fresh -->`));
        const response = await fetchOf(fixture.worker, navigate('/gpx'));
        expect(await response!.text()).toContain('fresh');
        const kept = await fixture.caches.match(`${ORIGIN}/gpx`);
        expect(await kept!.text()).toContain('fresh');
    });

    it('is the copy kept when there is no network (offline), so the page opens', async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.state.offline = true;
        const response = await fetchOf(fixture.worker, navigate('/gpx'));
        expect(response!.status).toBe(200);
        expect(await response!.text()).toBe(DOCUMENT);
    });

    it('is the copy kept when the server fails (a 5xx), and the 5xx itself when there is no copy', async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.files.set('/gpx', () => new Response('oops', { status: 502 }));
        expect(await (await fetchOf(fixture.worker, navigate('/gpx')))!.text()).toBe(DOCUMENT);

        const bare = createWorker({ ...fixture.env, caches: new MemoryCaches() });
        const response = await fetchOf(bare, navigate('/gpx'));
        expect(response!.status).toBe(502);
        expect(await response!.text()).toBe('oops');
    });

    it("is exactly the server's answer when that is a 404, and the copy kept is neither shown nor replaced", async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.files.set('/gpx', () => new Response('no such page', { status: 404 }));

        const response = await fetchOf(fixture.worker, navigate('/gpx'));

        expect(response!.status).toBe(404);
        expect(await response!.text()).toBe('no such page');
        expect(await (await fixture.caches.match(`${ORIGIN}/gpx`))!.text()).toBe(DOCUMENT);
    });

    it("is exactly the server's redirect, and never a copy of the page the address once had", async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.files.set('/gpx', () => Response.redirect(`${ORIGIN}/en/gpx`, 302));

        const response = await fetchOf(fixture.worker, navigate('/gpx'));

        expect(response!.status).toBe(302);
        expect(response!.headers.get('location')).toBe(`${ORIGIN}/en/gpx`);
        expect(await (await fixture.caches.match(`${ORIGIN}/gpx`))!.text()).toBe(DOCUMENT);
    });

    it('is an opaque redirect as the browser makes it (a navigation does not follow), and is passed on whole', async () => {
        await lifecycle(fixture.worker.onInstall);
        const opaque = { status: 0, type: 'opaqueredirect', ok: false, headers: new Headers() } as unknown as Response;
        const response = await fetchOf(fixture.worker, navigate('/gpx'), Promise.resolve(opaque));

        expect(response).toBe(opaque);
    });

    it('is kept only when the server called it public, and neither private nor no-store', async () => {
        await lifecycle(fixture.worker.onInstall);
        const cases: Array<[string | null, boolean]> = [
            ['public, no-cache', true],
            ['public, max-age=300', true],
            ['PUBLIC', true],
            ['private', false],
            ['private, no-store', false],
            ['public, private', false],
            ['public, no-store', false],
            ['no-cache', false],
            ['max-age=300', false],
            ['publicly', false],
            [null, false],
        ];
        for (const [header, kept] of cases) {
            const body = `${DOCUMENT}<!-- ${header} -->`;
            fixture.server.files.set('/gpx', () =>
                header === null ? new Response(body) : new Response(body, { headers: { 'cache-control': header } }),
            );
            const response = await fetchOf(fixture.worker, navigate('/gpx'));
            // Shown whatever it says...
            expect(await response!.text(), String(header)).toContain(`<!-- ${header} -->`);
            // ...and kept only when it is meant for everyone.
            const copy = await (await fixture.caches.match(`${ORIGIN}/gpx`))!.text();
            expect(copy.includes(`<!-- ${header} -->`), String(header)).toBe(kept);
            fixture.server.files.set('/gpx', () => html(DOCUMENT));
            await fetchOf(fixture.worker, navigate('/gpx'));
        }
    });

    it('is not kept at install when the server does not call it public (the worker is still installed)', async () => {
        fixture.server.files.set('/gpx', () => html(DOCUMENT, 'private'));
        await lifecycle(fixture.worker.onInstall);
        expect(fixture.caches.held(pagesCacheName('nb', 'b1'))).toEqual([]);
        expect(fixture.caches.held(assetsCacheName('b1'))).toHaveLength(plan.precache.length);
    });

    it('is the network answer, not a failure, when the cache cannot be opened or written', async () => {
        await lifecycle(fixture.worker.onInstall);
        const broken = createWorker({
            ...fixture.env,
            caches: new Proxy(fixture.caches, {
                get: (target, name) =>
                    name === 'open'
                        ? () => Promise.reject(new Error('storage blocked'))
                        : Reflect.get(target, name).bind?.(target),
            }) as MemoryCaches,
        });

        const response = await fetchOf(broken, navigate('/gpx'));

        expect(response!.status).toBe(200);
        expect(await response!.text()).toBe(DOCUMENT);
    });

    it('is a network error when there is neither a network nor a copy, as it would be without the worker', async () => {
        fixture.server.state.offline = true;
        const response = await fetchOf(fixture.worker, navigate('/gpx'));
        expect(response!.type).toBe('error');
    });

    it('is not kept when it belongs to another build: the copy kept must always match the files kept', async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.files.set('/gpx', () => html(OTHER_BUILD));
        const response = await fetchOf(fixture.worker, navigate('/gpx'));
        // The visitor gets the new page (it loads its own files from the network)...
        expect(await response!.text()).toBe(OTHER_BUILD);
        // ...and the copy kept is still this build's.
        expect(await (await fixture.caches.match(`${ORIGIN}/gpx`))!.text()).toBe(DOCUMENT);
    });

    it('uses the navigation preload the browser already started instead of asking again', async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.asked.length = 0;
        const response = await fetchOf(
            fixture.worker,
            navigate('/gpx'),
            Promise.resolve(new Response(`${DOCUMENT}<!-- preloaded -->`)),
        );
        expect(await response!.text()).toContain('preloaded');
        expect(fixture.server.asked).toEqual([]);
    });

    it('shows the copy kept when the network is slow, and waits for the network when there is no copy', async () => {
        const slow = makeWorker('/gpx', { server: fixture.server });
        slow.env.sleep = async () => {};
        const patient = createWorker(slow.env);
        await lifecycle(patient.onInstall);

        let release!: (response: Response) => void;
        const late = new Promise<Response>((resolve) => (release = resolve));
        const shown = await fetchOf(patient, navigate('/gpx'), late);
        expect(await shown!.text()).toBe(DOCUMENT);

        // No copy: the slow network is all there is.
        const bare = createWorker({ ...slow.env, caches: new MemoryCaches() });
        const pending = fetchOf(bare, navigate('/gpx'), late);
        release(new Response(`${DOCUMENT}<!-- late -->`));
        expect(await (await pending)!.text()).toContain('late');
    });

    it('is not asked for by a request that is not a navigation, such as the page asking its own address with XHR', async () => {
        await lifecycle(fixture.worker.onInstall);
        expect(await fetchOf(fixture.worker, get('/gpx', { headers: { 'x-inertia': 'true' } }))).toBeUndefined();
    });
});

describe("the build's files", () => {
    it('come from the device, without the network, from whichever version has them', async () => {
        const old = makeWorker('/gpx', {
            caches: fixture.caches,
            server: fixture.server,
            plan: { ...plan, build: 'b0' },
        });
        await lifecycle(old.worker.onInstall);
        fixture.server.state.offline = true;
        const response = await fetchOf(fixture.worker, get('/build/assets/turlink_core-BBBBBBBB.wasm'));
        expect(response!.headers.get('content-type')).toBe('application/wasm');
        expect(new Uint8Array(await response!.arrayBuffer())).toEqual(new Uint8Array([0, 0x61, 0x73, 0x6d]));
    });

    it('come from the network when they are not kept, and are kept from then on', async () => {
        fixture.server.files.set('/build/assets/Late-CCCCCCCC.js', () => new Response('late'));
        await fetchOf(fixture.worker, get('/build/assets/Late-CCCCCCCC.js'));
        fixture.server.state.offline = true;
        expect(await (await fetchOf(fixture.worker, get('/build/assets/Late-CCCCCCCC.js')))!.text()).toBe('late');
    });

    it('are not kept when the server answers with an error', async () => {
        const response = await fetchOf(fixture.worker, get('/build/assets/Gone-DDDDDDDD.js'));
        expect(response!.status).toBe(404);
        expect(fixture.caches.held(assetsCacheName('b1'))).toEqual([]);
    });

    it('come from the network when the cache cannot be read or written', async () => {
        const broken = new Proxy(new MemoryCaches(), {
            get: (target, name) =>
                name === 'open' || name === 'match'
                    ? () => Promise.reject(new Error('storage blocked'))
                    : (Reflect.get(target, name) as Function).bind(target),
        }) as MemoryCaches;
        const worker = makeWorker('/gpx', { caches: broken, server: fixture.server });

        const response = await fetchOf(worker.worker, get('/build/assets/turlink_core-BBBBBBBB.wasm'));

        expect(response!.status).toBe(200);
        expect(response!.headers.get('content-type')).toBe('application/wasm');
    });

    it("are served to the page's workers too: the reader fetches the module from a worker", async () => {
        const workers = makeWorker('/build/assets/', { caches: fixture.caches, server: fixture.server });
        await lifecycle(workers.worker.onInstall);
        fixture.server.state.offline = true;
        expect((await fetchOf(workers.worker, get('/build/assets/turlink_core-BBBBBBBB.wasm')))!.status).toBe(200);
    });
});

describe('the unhashed files', () => {
    it("are shown from the device at once, and the network's newer copy is kept for next time (stale while revalidate)", async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.files.set('/map/outdoor.json', () => new Response('{"version":9}'));
        const first = await fetchOf(fixture.worker, get('/map/outdoor.json'));
        expect(await first!.text()).toBe('{"version":8}');
        const second = await fetchOf(fixture.worker, get('/map/outdoor.json'));
        expect(await second!.text()).toBe('{"version":9}');
    });

    it('open offline', async () => {
        await lifecycle(fixture.worker.onInstall);
        fixture.server.state.offline = true;
        expect(await (await fetchOf(fixture.worker, get('/examples/trollstien.gpx')))!.text()).toBe('<gpx/>');
    });

    it('a glyph that was used once opens offline afterwards, though it was not kept at install', async () => {
        await lifecycle(fixture.worker.onInstall);
        const glyph = '/map/glyphs/Noto%20Sans%20Regular/0-255.pbf';
        expect(fixture.caches.held(assetsCacheName('b1')).some((url) => url.includes('glyphs'))).toBe(false);
        await fetchOf(fixture.worker, get(glyph));
        fixture.server.state.offline = true;
        expect(await (await fetchOf(fixture.worker, get(glyph)))!.text()).toBe('glyphs');
    });

    it('come from the network when the cache cannot be read or written', async () => {
        const broken = new Proxy(new MemoryCaches(), {
            get: (target, name) =>
                name === 'open' || name === 'match'
                    ? () => Promise.reject(new Error('storage blocked'))
                    : (Reflect.get(target, name) as Function).bind(target),
        }) as MemoryCaches;
        const worker = makeWorker('/gpx', { caches: broken, server: fixture.server });

        const response = await fetchOf(worker.worker, get('/examples/trollstien.gpx'));

        expect(await response!.text()).toBe('<gpx/>');
    });

    it('fail like the network when there is no copy and no network', async () => {
        fixture.server.state.offline = true;
        await expect(fetchOf(fixture.worker, get('/examples/trollstien.gpx'))).rejects.toThrow('Failed to fetch');
    });
});

describe('the manifest', () => {
    it("is the network's when there is one and the copy kept when there is not", async () => {
        await lifecycle(fixture.worker.onInstall);
        await fetchOf(fixture.worker, get('/gpx.webmanifest'));
        fixture.server.state.offline = true;
        expect(await (await fetchOf(fixture.worker, get('/gpx.webmanifest')))!.text()).toBe('{"name":"x"}');
    });
});

describe("the map's tiles", () => {
    const tile = (range: string) => get(`/tiles/${ARCHIVE}`, { headers: { range } });

    it('are kept as they are looked at and answered from the device afterwards, as the 206 they were', async () => {
        await fetchOf(fixture.worker, tile('bytes=0-99'));
        fixture.server.state.offline = true;
        const again = await fetchOf(fixture.worker, tile('bytes=0-99'));
        expect(again!.status).toBe(206);
        expect(again!.headers.get('content-range')).toBe('bytes 0-99/10000');
        expect(new Uint8Array(await again!.arrayBuffer())).toEqual(fixture.server.archive.bytes.slice(0, 100));
    });

    it("are not touched by the registration for the page's workers", async () => {
        const workers = makeWorker('/build/assets/');
        expect(await fetchOf(workers.worker, tile('bytes=0-99'))).toBeUndefined();
    });

    it('come from the network, not the device, when the page asks to reload them; no-store is not that', async () => {
        await fetchOf(fixture.worker, tile('bytes=0-99'));
        fixture.server.asked.length = 0;

        expect(
            await fetchOf(
                fixture.worker,
                get(`/tiles/${ARCHIVE}`, { headers: { range: 'bytes=0-99' }, cache: 'reload' }),
            ),
        ).toBeUndefined();
        // The kept range is still there, untouched, and the worker did not ask for it.
        expect(fixture.server.asked).toEqual([]);

        const stored = await fetchOf(
            fixture.worker,
            get(`/tiles/${ARCHIVE}`, { headers: { range: 'bytes=0-99' }, cache: 'no-store' }),
        );
        expect(stored!.status).toBe(206);
        expect(fixture.server.asked).toEqual([]);
    });

    it('come from the network when the cache cannot be read, and the next request tries the cache again', async () => {
        let failing = true;
        const flaky = new Proxy(new MemoryCaches(), {
            get: (target, name) =>
                name === 'open' && failing
                    ? () => Promise.reject(new Error('storage blocked'))
                    : (Reflect.get(target, name) as Function).bind(target),
        }) as MemoryCaches;
        const worker = makeWorker('/gpx', { caches: flaky });

        const first = await fetchOf(worker.worker, tile('bytes=0-99'));
        expect(first!.status).toBe(206);

        failing = false;
        await fetchOf(worker.worker, tile('bytes=0-99'));
        worker.server.state.offline = true;
        expect((await fetchOf(worker.worker, tile('bytes=0-99')))!.status).toBe(206);
    });

    it('are not touched when the request is not a plain closed range', async () => {
        expect(await fetchOf(fixture.worker, get(`/tiles/${ARCHIVE}`))).toBeUndefined();
        expect(
            await fetchOf(fixture.worker, get(`/tiles/${ARCHIVE}`, { headers: { range: 'bytes=0-' } })),
        ).toBeUndefined();
        expect(
            await fetchOf(fixture.worker, get(`/tiles/basemap.pmtiles`, { headers: { range: 'bytes=0-9' } })),
        ).toBeUndefined();
        expect(fixture.caches.all.has('gpx-tiles-v1')).toBe(false);
    });

    it('tell the pages when the first one is kept, so they can offer to remove them', async () => {
        const tabs = [{ id: 't1', url: `${ORIGIN}/gpx`, postMessage: () => {} }];
        const watched = makeWorker('/gpx', { tabs });
        await fetchOf(watched.worker, tile('bytes=0-99'));
        await fetchOf(watched.worker, tile('bytes=100-199'));
        expect(watched.calls.told).toEqual([{ type: 'tiles-kept' }]);
    });
});

describe('messages from the page', () => {
    /** Sends `data` as the page does, with a channel for the answer. */
    async function send(worker: ReturnType<typeof createWorker>, data: unknown, source = { id: 't1' }) {
        const reply = vi.fn();
        const waits: Promise<unknown>[] = [];
        worker.onMessage({
            data,
            source,
            ports: [{ postMessage: reply }],
            waitUntil: (promise) => void waits.push(promise),
        });
        await Promise.all(waits);
        return reply.mock.calls.map(([message]) => message);
    }

    it('clear-tiles empties the tile cache and says so', async () => {
        await fetchOf(fixture.worker, get(`/tiles/${ARCHIVE}`, { headers: { range: 'bytes=0-99' } }));
        expect(fixture.caches.all.has('gpx-tiles-v1')).toBe(true);
        expect(await send(fixture.worker, { type: 'clear-tiles' })).toEqual([{ ok: true }]);
        expect(fixture.caches.all.has('gpx-tiles-v1')).toBe(false);
        expect(await fixture.worker.tiles.kept()).toBe(false);
    });

    it("does not touch the build's files when the tiles are cleared", async () => {
        await lifecycle(fixture.worker.onInstall);
        await send(fixture.worker, { type: 'clear-tiles' });
        expect(fixture.caches.held(assetsCacheName('b1'))).toHaveLength(plan.precache.length);
        expect(fixture.caches.held(pagesCacheName('nb', 'b1'))).toHaveLength(1);
    });

    it('activate takes over for a tab that is alone, and only then', async () => {
        const tabs = [{ id: 't1', url: `${ORIGIN}/gpx`, postMessage: () => {} }];
        const alone = makeWorker('/gpx', { tabs });
        expect(await send(alone.worker, { type: 'activate' })).toEqual([{ ok: true }]);
        expect(alone.calls.skipWaiting).toBe(1);

        // A second tab of the same language: taking over would change the files under it.
        const busy = makeWorker('/gpx', {
            tabs: [...tabs, { id: 't2', url: `${ORIGIN}/gpx?source=pwa`, postMessage: () => {} }],
        });
        expect(await send(busy.worker, { type: 'activate' })).toEqual([{ ok: false, reason: 'other-tabs' }]);
        expect(busy.calls.skipWaiting).toBe(0);

        // A tab of another language, or of the landing page, is not a tab of this tool's page.
        const elsewhere = makeWorker('/gpx', {
            tabs: [
                ...tabs,
                { id: 't3', url: `${ORIGIN}/nn/gpx`, postMessage: () => {} },
                { id: 't4', url: `${ORIGIN}/`, postMessage: () => {} },
            ],
        });
        expect(await send(elsewhere.worker, { type: 'activate' })).toEqual([{ ok: true }]);
    });

    it('counts every tab under its scope, which is a path prefix: /gpx holds /gpx/share/x and /gpxfoo', async () => {
        for (const url of ['/gpx/share/x', '/gpxfoo', '/gpx?source=pwa', '/gpx/']) {
            const busy = makeWorker('/gpx', {
                tabs: [
                    { id: 't1', url: `${ORIGIN}/gpx`, postMessage: () => {} },
                    { id: 't2', url: `${ORIGIN}${url}`, postMessage: () => {} },
                ],
            });
            expect(await send(busy.worker, { type: 'activate' }), url).toEqual([{ ok: false, reason: 'other-tabs' }]);
            expect(busy.calls.skipWaiting, url).toBe(0);
        }
    });

    it('says which build it is', async () => {
        expect(await send(fixture.worker, { type: 'build' })).toEqual([{ build: 'b1' }]);
    });

    it('ignores a message it does not know', async () => {
        expect(await send(fixture.worker, { type: 'something-else' })).toEqual([]);
        expect(await send(fixture.worker, null)).toEqual([]);
        expect(fixture.calls.skipWaiting).toBe(0);
    });
});

// The tool moved from `/gpx` to `/rediger-kart`. A registration from before keeps its scope and its document, and the two
// scopes of a language live side by side: a new build in one must not take away what the other opens with offline.
describe('the two addresses of the tool', () => {
    const NEXT: BuildPlan = {
        build: 'b2',
        entry: 'assets/app-CCCCCCCC.js',
        precache: [{ url: '/build/assets/app-CCCCCCCC.js' }, { url: '/examples/trollstien.gpx', revision: 'r1' }],
    };
    const OLD = { scope: '/gpx', documents: 'nb', other: '/rediger-kart' };
    const NEW = { scope: '/rediger-kart', documents: 'kb', other: '/gpx' };

    /** The server after a deploy: both addresses answer with the new build's document, and the old files are gone. */
    function deploy(server: ReturnType<typeof makeServer>) {
        const next = () => html(`<html><script src="/build/${NEXT.entry}"></script>`);
        server.files.set('/gpx', next).set('/rediger-kart', next);
        server.files.delete('/build/assets/app-AAAAAAAA.js');
        server.files.set('/build/assets/app-CCCCCCCC.js', () => new Response('next app'));
    }

    async function installed(scope: string, caches: MemoryCaches, server: ReturnType<typeof makeServer>, built = plan) {
        const made = makeWorker(scope, { caches, server, plan: built });
        await lifecycle(made.worker.onInstall);
        await lifecycle(made.worker.onActivate);
        return made;
    }

    it('an old registration installs with its own document, fetched from its own address', async () => {
        const made = await installed('/nn/gpx', new MemoryCaches(), makeServer());
        expect(made.server.asked).toContain('/nn/gpx');
        expect(made.server.asked).not.toContain('/nn/rediger-kart');
        expect(made.caches.held(pagesCacheName('nn', 'b1'))).toEqual([`${ORIGIN}/nn/gpx`]);
    });

    for (const [updated, kept] of [
        [NEW, OLD],
        [OLD, NEW],
    ] as const) {
        it(`a new build at ${updated.scope} leaves what ${kept.scope} opens with offline`, async () => {
            const caches = new MemoryCaches();
            const server = makeServer();
            const before = await installed(kept.scope, caches, server);
            await installed(updated.scope, caches, server);
            deploy(server);
            const after = await installed(updated.scope, caches, server, NEXT);
            server.state.offline = true;

            const old = await fetchOf(before.worker, navigate(kept.scope));
            expect(await old!.text()).toContain(plan.entry);
            expect(await (await fetchOf(before.worker, get('/build/assets/app-AAAAAAAA.js')))!.text()).toBe('app');
            const next = await fetchOf(after.worker, navigate(updated.scope));
            expect(await next!.text()).toContain(NEXT.entry);
            expect(caches.held(pagesCacheName(updated.documents, 'b1'))).toEqual([]);
            expect(caches.held(pagesCacheName(kept.documents, 'b1'))).toHaveLength(1);
        });
    }

    it('the files of the old build go once neither address has a document of it', async () => {
        const caches = new MemoryCaches();
        const server = makeServer();
        await installed('/gpx', caches, server);
        await installed('/rediger-kart', caches, server);
        deploy(server);
        await installed('/rediger-kart', caches, server, NEXT);
        await installed('/gpx', caches, server, NEXT);

        expect([...caches.all.keys()].sort()).toEqual(
            [assetsCacheName('b2'), pagesCacheName('kb', 'b2'), pagesCacheName('nb', 'b2')].sort(),
        );
    });

    // A tab that came by the old address has had it changed in place: it is still the old registration's, whatever its
    // address says, and a tab that stayed at `/gpx` shares the files of one at `/rediger-kart`.
    it('does not take over while the tool is open at the other address of the same language', async () => {
        for (const { scope, other } of [OLD, NEW]) {
            const made = makeWorker(scope, {
                tabs: [
                    { id: 't1', url: `${ORIGIN}${scope}`, postMessage: () => {} },
                    { id: 't2', url: `${ORIGIN}${other}`, postMessage: () => {} },
                ],
            });
            const reply = vi.fn();
            const waits: Promise<unknown>[] = [];
            made.worker.onMessage({
                data: { type: 'activate' },
                source: { id: 't1' },
                ports: [{ postMessage: reply }],
                waitUntil: (promise) => void waits.push(promise),
            });
            await Promise.all(waits);
            expect(reply, scope).toHaveBeenCalledWith({ ok: false, reason: 'other-tabs' });
            expect(made.calls.skipWaiting, scope).toBe(0);
        }
    });
});
