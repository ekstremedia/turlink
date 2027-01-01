// The tool as an installable app that opens with no network, in the built app and a real browser with its service worker ON
// (every other spec runs with workers blocked, `playwright.config.ts`).
//
// What is proved here, and where the rest is: the worker's routing, caching and lifecycle logic runs against fakes in
// `tests/unit/sw-*.test.ts`; this file shows that the pieces are wired in the real build: the page registers the worker when it is
// idle, the worker keeps what the build says, a page and its workers open offline in every language, a range of a tile archive comes
// back byte for byte, an address outside the allow-list is never kept, the landing page is not touched, a new version waits for
// a trip that is open, and "Remove from this device" empties the tile cache. The tool is at `/rediger-kart`; what
// copies from before the move need of `/gpx`, its first address, is under "The first address".
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { builtFiles, STATIC_FILES } from '../../bin/sw-plan';
import { ENTRY_OVERHEAD } from '../../resources/js/sw/tiles';
import {
    fixture,
    graph,
    inViewer,
    mapReady,
    openExport,
    plot,
    showEditing,
    showOverview,
    status,
    totals,
    watchForProblems,
} from './support';

test.use({ serviceWorkers: 'allow' });

const LANGUAGES = [
    { path: '/rediger-kart', code: 'nb', example: /Prøv eksempelturen/ },
    { path: '/nn/rediger-kart', code: 'nn', example: /Prøv eksempelturen/ },
    { path: '/en/rediger-kart', code: 'en', example: /Try the example trip/ },
    { path: '/es/rediger-kart', code: 'es', example: /Probar la ruta de ejemplo/ },
];

/** The archive the fixture tiles hold: versioned, so the worker keeps ranges of it. */
const ARCHIVE = '/tiles/basemap-2026-12.pmtiles';

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;
const en = JSON.parse(readFileSync('lang/en.json', 'utf8')) as Record<string, string>;

/**
 * Waits until the tool's worker is installed and controls this page, and the registration for the page's own workers
 * (the GPX reader and MapLibre's) is active too: the page registers them one after the other once it is idle.
 */
async function installed(page: Page, scope = '/rediger-kart') {
    await expect
        .poll(
            () =>
                page.evaluate(async (pageScope) => {
                    const registrations = await navigator.serviceWorker.getRegistrations();
                    const active = (path: string) =>
                        registrations.some(
                            (one) => new URL(one.scope).pathname === path && one.active?.state === 'activated',
                        );
                    return active(pageScope) && active('/build/assets/') && navigator.serviceWorker.controller !== null;
                }, scope),
            { message: 'the worker was not installed', timeout: 30_000 },
        )
        .toBe(true);
}

/** The addresses of everything the worker has kept, by cache. */
const caches = (page: Page) =>
    page.evaluate(async () => {
        const result: Record<string, string[]> = {};
        for (const name of await window.caches.keys()) {
            result[name] = (await (await window.caches.open(name)).keys()).map(
                (request) => new URL(request.url).pathname,
            );
        }
        return result;
    });

/** What the page's worker says it is: the build it was made from. */
const buildOf = (page: Page, which: 'controller' | 'waiting' = 'controller') =>
    page.evaluate(async (target) => {
        const worker =
            target === 'waiting'
                ? (await navigator.serviceWorker.getRegistration('/rediger-kart'))?.waiting
                : navigator.serviceWorker.controller;
        if (!worker) return null;
        return new Promise<string>((resolve) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = (event) => resolve((event.data as { build: string }).build);
            worker.postMessage({ type: 'build' }, [channel.port2]);
        });
    }, which);

/** Opens the example trip from the button, in whatever language the page is in. */
async function openExample(page: Page, example = /Prøv eksempelturen/) {
    await page.getByRole('button', { name: example }).click();
    await expect(totals(page, 'distance')).toBeVisible();
}

/** Opens the tests' synthetic trip, for what needs a map with tiles: the fixture tiles lie around it, not around the example. */
async function openTiledTrip(page: Page) {
    await page.locator('#gpx-file').setInputFiles(fixture('jotunheimen'));
    await expect(status(page)).toContainText(/2\D?820/);
}

/** How many ranges of the tile archives are kept (the index is one more entry). */
const keptTiles = async (page: Page) =>
    ((await caches(page))['gpx-tiles-v1'] ?? []).filter((path) => !path.endsWith('/index')).length;

// ---------------------------------------------------------------------------------------------
// Installing

test('the page registers its worker only when it is idle, after the page has loaded', async ({ page }) => {
    await page.addInitScript(() => {
        const registered: Array<{ state: string; scope: string | undefined }> = [];
        (window as unknown as { registered: typeof registered }).registered = registered;
        const original = navigator.serviceWorker.register.bind(navigator.serviceWorker);
        navigator.serviceWorker.register = (url, options) => {
            registered.push({ state: document.readyState, scope: options?.scope });
            return original(url, options);
        };
    });

    await page.goto('/nn/rediger-kart');
    await expect(page.getByRole('button', { name: /eksempelturen/ })).toBeVisible();
    await installed(page, '/nn/rediger-kart');

    const registered = await page.evaluate(
        () => (window as unknown as { registered: Array<{ state: string; scope: string }> }).registered,
    );
    // Its own language's page first, then the workers' scope: and never while the page was still loading.
    expect(registered.map(({ scope }) => scope)).toEqual(['/nn/rediger-kart', '/build/assets/']);
    expect(registered.map(({ state }) => state)).toEqual(['complete', 'complete']);
});

test("what installing keeps: every file of the build, in the build's own cache, with the right types", async ({
    page,
}) => {
    await page.goto('/rediger-kart');
    await installed(page);

    const manifest = JSON.parse(readFileSync('public/build/manifest.json', 'utf8'));
    const expected = [...builtFiles(manifest), ...STATIC_FILES];
    const kept = await caches(page);
    const [assets] = Object.entries(kept).filter(([name]) => name.startsWith('gpx-assets-'));
    expect(assets, "no cache of the build's files").toBeDefined();
    expect(assets![1].sort()).toEqual(expected.sort());
    // The document of this language, kept beside them; the other languages' are not there until visited.
    expect(
        Object.entries(kept)
            .filter(([name]) => name.startsWith('gpx-pages-'))
            .map(([name, urls]) => [name.split('-')[2], urls]),
    ).toEqual([['kb', ['/rediger-kart']]]);

    // Kept as served: the module is still application/wasm, which the reader's `WebAssembly.compile` does not need but a stricter one would.
    const wasm = expected.find((path) => path.endsWith('.wasm'))!;
    const type = await page.evaluate(
        async (path) => (await window.caches.match(path))!.headers.get('content-type'),
        wasm,
    );
    expect(type).toBe('application/wasm');
});

test('the worker file and the manifest are served as a browser needs them', async ({ request }) => {
    const worker = await request.get('/gpx-sw.js');
    expect(worker.status()).toBe(200);
    expect(worker.headers()['content-type']).toMatch(/javascript/);
    expect(worker.headers()['cache-control']).toContain('no-cache');
    expect(worker.headers()['set-cookie']).toBeUndefined();
    // The script itself, and nothing else: the worker's own cache names, and no other host.
    const script = await worker.text();
    expect(script).toContain('gpx-assets-');
    expect(script).not.toMatch(/https?:\/\//);
    // Asked again with what it said (the browser's check for a new version), it answers with no body: a 304, which is the
    // file's own ETag and Last-Modified (a static file), not a promise made by the page routes' `CacheHeaders`.
    expect(worker.headers()['etag'] ?? worker.headers()['last-modified']).toBeTruthy();
    const again = await request.get('/gpx-sw.js', {
        headers: worker.headers()['etag']
            ? { 'if-none-match': worker.headers()['etag']! }
            : { 'if-modified-since': worker.headers()['last-modified']! },
    });
    expect(again.status()).toBe(304);
    expect((await again.body()).length).toBe(0);

    const manifest = await request.get('/en/gpx.webmanifest');
    expect(manifest.headers()['content-type']).toContain('application/manifest+json');
    expect(manifest.headers()['cache-control']).toContain('no-cache');
    const body = await manifest.json();
    expect(body.id).toBe('/en/gpx');
    expect(body.start_url).toBe('/en/rediger-kart');
    expect(body.scope).toBe('/en/rediger-kart');
    expect(body.lang).toBe('en');

    // Every icon the manifest names is there.
    for (const icon of body.icons as Array<{ src: string }>) {
        const response = await request.get(icon.src);
        expect(response.status(), icon.src).toBe(200);
        expect(response.headers()['content-type']).toBe('image/png');
    }
});

// ---------------------------------------------------------------------------------------------
// Offline

test.describe('with no network, in every language visited before', () => {
    test("the page and the example trip open, with the reader and the map's code from the device", async ({
        page,
        context,
    }) => {
        test.setTimeout(120_000);
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));

        for (const { path } of LANGUAGES) {
            await page.goto(path);
            await installed(page, path);
        }

        await context.setOffline(true);
        for (const { path, code, example } of LANGUAGES) {
            const started = Date.now();
            await page.goto(path);
            await expect(page.locator('html')).toHaveAttribute('lang', code);
            await expect(page.getByRole('button', { name: example })).toBeVisible();
            const opened = Date.now() - started;

            await openExample(page, example);
            // The reader (a worker, which fetched the module through the worker's registration) and the graphs work.
            await expect(status(page)).toContainText(/1\D?357/);
            await expect(graph(page)).toBeVisible();
            // The map's code is there; what is not there is a tile never looked at, and the page says so.
            await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', {
                timeout: 30_000,
            });
            const messages = code === 'en' ? en : nb;
            if (code === 'en' || code === 'nb') {
                await expect(page.locator('[data-map="offline"]')).toHaveText(messages['gpx.map.offline']!);
            } else {
                await expect(page.locator('[data-map="offline"]')).toBeVisible();
            }
            test.info().annotations.push({ type: 'offline page ready', description: `${path}: ${opened} ms` });
        }
        expect(errors).toEqual([]);
    });

    test('a map looked at before comes back from the device, tiles and all', async ({ page, context }) => {
        test.setTimeout(120_000);
        await page.goto('/rediger-kart');
        await installed(page);
        await openTiledTrip(page);
        await mapReady(page);
        await expect.poll(() => keptTiles(page), { message: 'no tiles were kept', timeout: 30_000 }).toBeGreaterThan(3);
        // The bookkeeping is written a few seconds after the last tile; wait for it so that a reload finds it.
        await expect
            .poll(async () => ((await caches(page))['gpx-tiles-v1'] ?? []).some((path) => path.endsWith('/index')), {
                timeout: 30_000,
            })
            .toBe(true);

        await context.setOffline(true);
        await page.reload();
        await openTiledTrip(page);
        await mapReady(page);
        await expect(page.locator('[data-map="offline"]')).toBeVisible();
    });

    test('the unhashed files and the module come from the device too, whoever asks', async ({ page, context }) => {
        await page.goto('/rediger-kart');
        await installed(page);
        await context.setOffline(true);

        const answers = await page.evaluate(async () => {
            const get = async (path: string) => {
                const response = await fetch(path);
                return {
                    status: response.status,
                    type: response.headers.get('content-type'),
                    bytes: (await response.arrayBuffer()).byteLength,
                };
            };
            return {
                example: await get('/examples/trollstien.gpx'),
                style: await get('/map/outdoor.json'),
                contours: await get('/images/contours.svg'),
                thumbnail: await get('/images/morning-thumb.webp'),
                font: await get('/fonts/manrope-700.woff2'),
            };
        });
        expect(answers.contours).toMatchObject({ status: 200, type: expect.stringContaining('svg') });
        expect(answers.thumbnail).toMatchObject({ status: 200, type: 'image/webp' });
        expect(answers.font.status).toBe(200);
        expect(answers.example.status).toBe(200);
        expect(answers.example.bytes).toBeGreaterThan(100_000);
        expect(answers.style.status).toBe(200);
        expect(answers.style.type).toContain('json');
    });
});

// ---------------------------------------------------------------------------------------------
// The first address: a copy installed at `/gpx` stays there, and its registration goes on

/** Saves the example trip as a project of this device, under `name`. */
async function saveProject(page: Page, name: string) {
    await openExample(page);
    await mapReady(page);
    await page.keyboard.press('Control+s');
    await page.locator('[data-project="name"]').fill(name);
    await page.locator('[data-project="submit"]').click();
    await expect(page.locator('[data-keep="state"]')).toContainText(name);
}

/** Opens the tool at `address` and, from its list of saved projects, the one called `name`. */
async function findsProject(page: Page, address: string, name: string) {
    await page.goto(address);
    await page.locator('[data-open="projects"]').click();
    await page.locator('[data-project="open"]').filter({ hasText: name }).click();
    await expect(totals(page, 'distance')).toBeVisible();
}

/** What an iPhone says in a copy on the home screen, which is how the page knows that it may not leave its address. */
const installedCopy = (context: BrowserContext) =>
    context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));

const scopes = (page: Page) =>
    page.evaluate(async () =>
        (await navigator.serviceWorker.getRegistrations())
            .filter((one) => one.active?.state === 'activated')
            .map((one) => new URL(one.scope).pathname)
            .sort(),
    );

test('a copy installed at the first address opens offline there and at the new one, with its saved projects', async ({
    page,
    context,
}) => {
    test.setTimeout(120_000);
    await installedCopy(context);
    await page.goto('/gpx');
    await installed(page, '/gpx');
    await expect(page).toHaveURL('/gpx');
    await expect.poll(() => scopes(page), { timeout: 30_000 }).toEqual(['/build/assets/', '/gpx', '/rediger-kart']);
    await saveProject(page, 'Uten nett');

    await context.setOffline(true);
    for (const address of ['/gpx', '/rediger-kart']) {
        await findsProject(page, address, 'Uten nett');
        await expect(page).toHaveURL(address);
    }
});

// The upgrade itself, from the worker of the build before the move. It needs that build running beside this one: build
// commit 41e8a54 in a directory of its own, start it (`SERVER_PORT=… APP_URL=… tests/browser/start-app.sh`) and give its
// address in TURLINK_BASE_URL. Skipped without it.
test.describe('from the worker of the build before the tool moved', () => {
    const before = process.env.TURLINK_BASE_URL ?? '';
    test.skip(!before, 'TURLINK_BASE_URL names no server of the build before the move');
    test.describe.configure({ timeout: 180_000 });

    /** The names of the caches of documents and files, without the tiles. */
    const builds = async (page: Page) => Object.keys(await caches(page)).filter((name) => !name.includes('tiles'));

    /** The tool at `/gpx` of the old build, installed, with a project saved in it; then the new build is deployed. */
    async function upgraded(page: Page, proxy: Awaited<ReturnType<typeof proxyOf>>, to: string) {
        await page.goto(`${proxy.url}/gpx`);
        await installed(page, '/gpx');
        await expect.poll(() => scopes(page), { timeout: 30_000 }).toEqual(['/build/assets/', '/gpx']);
        const old = (await buildOf(page))!;
        await saveProject(page, 'Fra før');
        // Away from the tool, so that the next visit finds no trip open.
        await page.goto(`${proxy.url}/up`);
        proxy.state.upstream = new URL(to);
        return old;
    }

    test('an installed copy updates itself, stays at its address and opens offline with its projects', async ({
        page,
        context,
        baseURL,
    }) => {
        await installedCopy(context);
        const proxy = await proxyOf(before);
        try {
            const old = await upgraded(page, proxy, baseURL!);

            await page.goto(`${proxy.url}/gpx`);
            // The old registration installed the new worker, which waits until it is asked for.
            await expect(page.locator('[data-update="notice"]')).toHaveText(nb['gpx.update.ready']!, {
                timeout: 30_000,
            });
            await page.getByRole('button', { name: nb['gpx.update.apply']! }).click();
            await expect.poll(() => buildOf(page).catch(() => old), { timeout: 30_000 }).not.toBe(old);
            await expect(page).toHaveURL(`${proxy.url}/gpx`);
            await expect
                .poll(() => scopes(page), { timeout: 30_000 })
                .toEqual(['/build/assets/', '/gpx', '/rediger-kart']);
            const now = (await buildOf(page))!;
            await expect
                .poll(async () => (await builds(page)).sort(), { timeout: 30_000 })
                .toEqual([`gpx-assets-${now}`, `gpx-pages-kb-${now}`, `gpx-pages-nb-${now}`]);

            await context.setOffline(true);
            for (const address of ['/gpx', '/rediger-kart']) {
                await findsProject(page, `${proxy.url}${address}`, 'Fra før');
                await expect(page).toHaveURL(`${proxy.url}${address}`);
            }
        } finally {
            await proxy.close();
        }
    });

    // The tab is the old registration's to control, whatever its address has been changed to. A version waiting at the
    // new one is not one it can take, so a button for it would do nothing.
    test('an ordinary tab that comes by the old address is not told of a version it cannot take', async ({
        page,
        baseURL,
    }) => {
        const proxy = await proxyOf(before);
        try {
            await upgraded(page, proxy, baseURL!);

            await page.goto(`${proxy.url}/gpx`);
            await expect(page).toHaveURL(`${proxy.url}/rediger-kart`);
            await expect.poll(() => scopes(page), { timeout: 30_000 }).toContain('/rediger-kart');
            await expect(page.locator('[data-update="notice"]')).toHaveText('');
        } finally {
            await proxy.close();
        }
    });

    test('a browser that goes to the new address keeps the old one opening, offline too', async ({
        page,
        context,
        baseURL,
    }) => {
        const proxy = await proxyOf(before);
        try {
            const old = await upgraded(page, proxy, baseURL!);

            await page.goto(`${proxy.url}/rediger-kart`);
            await installed(page, '/rediger-kart');
            // Nothing visits `/gpx` now: the page asks its registration to update, and the old build's files go.
            await expect
                .poll(async () => (await builds(page)).filter((name) => name.endsWith(old)), { timeout: 30_000 })
                .toEqual([]);

            await context.setOffline(true);
            await findsProject(page, `${proxy.url}/rediger-kart`, 'Fra før');
            // An ordinary tab at the old address says the new one, served from the old registration's copy.
            await findsProject(page, `${proxy.url}/gpx`, 'Fra før');
            await expect(page).toHaveURL(`${proxy.url}/rediger-kart`);
        } finally {
            await proxy.close();
        }
    });
});

// ---------------------------------------------------------------------------------------------
// The map and editing with the worker in control (the other specs run with workers blocked)

test.describe('with the worker in control', () => {
    test.describe.configure({ timeout: 120_000 });

    test('the map draws flat and in 3D through the worker, from our own files alone', async ({
        page,
        context,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await page.goto('/rediger-kart');
        await installed(page);
        // The context's requests are also the worker's own, which the page's are not.
        const foreign: string[] = [];
        const tilesByWorker: string[] = [];
        context.on('request', (request) => {
            const url = request.url();
            if (!url.startsWith(baseURL!) && !/^(data|blob):/.test(url)) foreign.push(url);
            if (request.serviceWorker() && new URL(url).pathname.endsWith('.pmtiles')) tilesByWorker.push(url);
        });

        await openTiledTrip(page);
        await mapReady(page);
        await page.getByRole('button', { name: 'Visning: 3D' }).click();
        await expect.poll(() => inViewer(page, (v) => v.getState().terrain), { timeout: 30_000 }).toBe('ok');
        await page.waitForLoadState('networkidle');

        expect(tilesByWorker.length, 'no tile was fetched by the worker').toBeGreaterThan(0);
        expect(foreign).toEqual([]);
        expect(problems).toEqual([]);
    });

    test('a named project reopens offline with the title, description, waypoint and history', async ({
        page,
        context,
    }) => {
        await page.goto('/rediger-kart');
        await installed(page);
        await context.setOffline(true);
        await page.reload();
        await openExample(page);
        await mapReady(page);
        await showEditing(page);
        await page.getByTestId('write-walk').click();
        await page.getByTestId('walk-name').fill('Åsen 🥾');
        await page.getByTestId('walk-description').fill('Stopp ved vannet.');
        await page.getByTestId('apply-text').click();
        await page.getByTestId('add-place').click();
        await page.getByTestId('kind-toilet').click();
        await page.getByTestId('place-done').click();
        const toilet = page.getByTestId('manage-toilet');
        await expect(toilet).toHaveCount(1);
        await page.keyboard.press('Control+s');
        await page.locator('[data-project="name"]').fill('Uten nett');
        await page.locator('[data-project="submit"]').click();
        await expect(page.locator('[data-keep="state"]')).toContainText('Uten nett');

        await page.reload();
        await page.locator('[data-open="projects"]').click();
        await page.locator('[data-project="open"]').filter({ hasText: 'Uten nett' }).click();
        await mapReady(page);
        await expect(page.locator('#gpx-trip-title')).toHaveText('Åsen 🥾');
        await expect(page.locator('.trip-description')).toHaveText('Stopp ved vannet.');
        await showEditing(page);
        await expect(toilet).toHaveCount(1);
        await page.locator('[data-edit="undo"]').click();
        await expect(toilet).toHaveCount(0);
    });

    test('a trip is edited and undone with no network, and the map follows', async ({ page, context }) => {
        const errors: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        const route = () =>
            inViewer(page, (v) => v.getMap().getSource('kart3d-route').serialize().data.features[0].geometry);
        await page.goto('/rediger-kart');
        await installed(page);
        await openExample(page);
        await mapReady(page);

        await context.setOffline(true);
        await page.reload();
        await openExample(page);
        await mapReady(page);
        const distance = await totals(page, 'distance').innerText();
        const before = await route();

        await showEditing(page);
        await plot(page).scrollIntoViewIfNeeded();
        const box = (await plot(page).boundingBox())!;
        await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
        await page.locator('[data-edit="trim-end"]').click();

        await expect(page.locator('[data-edit="compare"]')).toBeVisible();
        await expect.poll(route).not.toEqual(before);
        await showOverview(page);
        await expect(totals(page, 'distance')).not.toHaveText(distance);

        await showEditing(page);
        await page.keyboard.press('Control+z');

        await expect.poll(route).toEqual(before);
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        expect(errors).toEqual([]);
    });
});

// ---------------------------------------------------------------------------------------------
// What the worker keeps and what it does not

test('an address outside the allow-list goes to the network untouched, and is never kept', async ({
    page,
    context,
    request,
}) => {
    await page.goto('/rediger-kart');
    await installed(page);

    const outside = [
        '/up',
        '/robots.txt',
        '/favicon.ico',
        '/examples/other.gpx',
        '/map/other.json',
        '/build/manifest.json',
        '/api/me',
        '/dashboard',
    ];
    // Who answered each: the worker's `respondWith` is what `fromServiceWorker()` reports, and for these it must be nobody.
    const answeredBy = new Map<string, boolean>();
    context.on('response', (response) =>
        answeredBy.set(new URL(response.url()).pathname, response.fromServiceWorker()),
    );
    // `no-cache`: the browser's own memory cache (the favicon, fetched with the page) must not answer before the network does.
    const online = await page.evaluate(
        async (paths) => Promise.all(paths.map(async (path) => (await fetch(path, { cache: 'no-cache' })).status)),
        outside,
    );
    // (Chromium gives Playwright no response event for `/favicon.ico` at all, from the worker or not; its status is
    // compared with the server's below, and a worker answer would have been kept, which the cache check below catches.)
    const reported = outside.filter((path) => path !== '/favicon.ico');
    await expect.poll(() => reported.filter((path) => !answeredBy.has(path))).toEqual([]);
    for (const path of reported) expect(answeredBy.get(path), `${path} was answered by the worker`).toBe(false);
    // They answered as the server answers: the worker did not stand in for it (404 stays 404, 200 stays 200).
    expect(online[0]).toBe(200);
    for (const [index, path] of outside.entries()) {
        expect(online[index], path).toBe((await request.get(path)).status());
    }
    expect(online[3]).not.toBe(200);
    expect(online[4]).not.toBe(200);
    // And nothing of them is in any cache.
    const everything = Object.values(await caches(page)).flat();
    for (const path of outside) expect(everything, path).not.toContain(path);
    // A hashed asset that does not exist is the network's 404, and that is not kept either.
    const missing = (await request.get('/build/assets/nothing-ABCDEFGH.js')).status();
    expect(missing).not.toBe(200);
    expect(await page.evaluate(async () => (await fetch('/build/assets/nothing-ABCDEFGH.js')).status)).toBe(missing);
    expect(Object.values(await caches(page)).flat()).not.toContain('/build/assets/nothing-ABCDEFGH.js');

    // Offline the difference shows: what the tool needs is there, what it never asked the worker to keep is not.
    await context.setOffline(true);
    const offline = await page.evaluate(async () => {
        const attempt = (path: string) =>
            fetch(path).then(
                (r) => r.status,
                () => 'network error',
            );
        return {
            up: await attempt('/up'),
            api: await attempt('/api/me'),
            example: await attempt('/examples/trollstien.gpx'),
        };
    });
    expect(offline).toEqual({ up: 'network error', api: 'network error', example: 200 });
});

test("a navigation with a query, or below the tool's address, is the server's own, though the scope covers it", async ({
    page,
    request,
}) => {
    await page.goto('/rediger-kart');
    await installed(page);

    // `/rediger-kart?x` and `/rediger-kart/share/x` are under the `/rediger-kart` registration, and `/rediger-kartfoo` too (a scope is a path prefix); none
    // is on the allow-list, so the worker must not answer, whatever the server does with them.
    for (const path of ['/rediger-kart?x', '/rediger-kart/share/x', '/rediger-kartfoo', '/en/rediger-kart?x']) {
        const response = await page.goto(path);
        const direct = await request.get(path);
        expect(response!.fromServiceWorker(), `${path} came from the worker`).toBe(false);
        expect(response!.status(), path).toBe(direct.status());
    }
    // Nothing of them was kept (the page kept is `/rediger-kart` itself, once, as installed).
    const kept = Object.values(await caches(page)).flat();
    for (const path of ['/rediger-kart/share/x', '/rediger-kartfoo']) expect(kept, path).not.toContain(path);
    // The address itself, from the same page, is the worker's.
    expect((await page.goto('/rediger-kart'))!.fromServiceWorker()).toBe(true);
});

test('a range of a tile archive comes back from the device exactly as the server sent it', async ({
    page,
    context,
    request,
}) => {
    await page.goto('/rediger-kart');
    await installed(page);

    const ranges = ['bytes=0-16383', 'bytes=16384-20479', 'bytes=1000-1999'];
    const fetchRanges = (address: string) =>
        page.evaluate(
            async ({ archive, ranges: list }) =>
                Promise.all(
                    list.map(async (range) => {
                        const response = await fetch(archive, { headers: { range } });
                        const bytes = new Uint8Array(await response.arrayBuffer());
                        return {
                            status: response.status,
                            contentRange: response.headers.get('content-range'),
                            etag: response.headers.get('etag'),
                            length: bytes.length,
                            hash: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
                                b.toString(16).padStart(2, '0'),
                            ).join(''),
                        };
                    }),
                ),
            { archive: address, ranges },
        );

    const first = await fetchRanges(`${ARCHIVE}?lane=17`);
    // What the server itself says, asked without the worker (the API context does not go through one).
    for (const [index, range] of ranges.entries()) {
        const direct = await request.get(ARCHIVE, { headers: { range } });
        expect(first[index]!.status).toBe(206);
        expect(first[index]!.contentRange).toBe(direct.headers()['content-range']);
        expect(first[index]!.etag).toBe(direct.headers()['etag']);
        expect(first[index]!.length).toBe((await direct.body()).length);
    }
    await expect.poll(() => keptTiles(page)).toBe(ranges.length);

    await context.setOffline(true);
    // In another lane, as after the device's secret for them was lost (`LaneSource`): the kept copy is the range's, not the address's.
    const again = await fetchRanges(`${ARCHIVE}?lane=432`);
    expect(again).toEqual(first);
    // A range never asked for before is not in the cache, and offline it fails like any other request does. (Far from the
    // ranges above: the browser's own HTTP cache answers a sub-range of one it holds, which is not the worker's doing.)
    const unseen = await page.evaluate(
        (archive) =>
            fetch(archive, { headers: { range: 'bytes=700000-700099' } }).then(
                (r) => r.status,
                () => 'network error',
            ),
        ARCHIVE,
    );
    expect(unseen).toBe('network error');
});

test('the landing page is not under the worker: no script file, no control, the same bytes, and nothing of it is kept', async ({
    page,
    request,
}) => {
    await page.goto('/rediger-kart');
    await installed(page);

    // Only the theme, rotating heading and language switcher run here. Compare the bare tags and their
    // contents in order so an unrelated script cannot replace one of them and still pass a count check.
    const partials = ['theme', 'changing_words', 'languages'].map((name) =>
        readFileSync(`resources/views/partials/${name}.html`, 'utf8'),
    );
    const scripts = await page.evaluate((sources) => {
        const parser = new DOMParser();
        return sources.map((source) => {
            const script = parser.parseFromString(source, 'text/html').querySelector('script')!;
            return `<script>${script.textContent}</script>`;
        });
    }, partials);

    for (const path of ['/', '/nn', '/en', '/es']) {
        const response = await page.goto(path);
        const direct = await request.get(path);
        // The page the browser got through a profile with a worker installed is the page a plain request gets.
        expect(response!.fromServiceWorker(), `${path} came from the worker`).toBe(false);
        expect(response!.status()).toBe(direct.status());
        for (const header of ['content-type', 'cache-control', 'etag']) {
            expect(response!.headers()[header], `${path} ${header}`).toBe(direct.headers()[header]);
        }
        expect(await response!.text()).toBe(await direct.text());

        const seen = await page.evaluate(async () => ({
            controlled: navigator.serviceWorker.controller !== null,
            registration: (await navigator.serviceWorker.getRegistration())?.scope ?? null,
            scripts: [...document.scripts]
                .filter((script) => script.type !== 'application/ld+json')
                .map((script) => script.outerHTML),
            schemas: [...document.scripts]
                .filter((script) => script.type === 'application/ld+json')
                .map((script) => String(JSON.parse(script.text)['@type']))
                .sort(),
            scriptFiles: document.querySelectorAll('script[src]').length,
        }));
        expect(seen, path).toEqual({
            controlled: false,
            registration: null,
            scripts,
            schemas: ['Organization', 'WebSite'],
            scriptFiles: 0,
        });
    }

    // And no copy of it was made. (Offline, the browser's own HTTP cache would still show a landing page it had seen
    // in the last five minutes, so the worker's caches are what is checked.)
    for (const [name, urls] of Object.entries(await caches(page))) {
        for (const path of ['/', '/nn', '/en', '/es']) expect(urls, `${name} keeps ${path}`).not.toContain(path);
    }
});

// ---------------------------------------------------------------------------------------------
// A new version waits

/**
 * A server in front of the app that serves the same pages and, when `state.version` is 2, a worker script with another build id: a
 * new version of the tool, without building twice. It rewrites only the worker's own script, and the host the app checks.
 */
async function proxyOf(target: string) {
    // `document`: what the server does with `/rediger-kart` itself, for the tests of a redirect and a missing page.
    const state = {
        version: 1,
        document: 'normal' as 'normal' | 'redirect' | 'missing' | 'down',
        // Which app is behind the proxy: changing it is a deploy.
        upstream: new URL(target),
    };
    const server: Server = createServer((incoming, outgoing) => {
        if (incoming.url === '/rediger-kart' && state.document !== 'normal') {
            if (state.document === 'redirect') outgoing.writeHead(302, { location: '/en/rediger-kart' });
            else if (state.document === 'missing') outgoing.writeHead(404, { 'content-type': 'text/plain' });
            else outgoing.writeHead(503, { 'content-type': 'text/plain' });
            outgoing.end(state.document === 'redirect' ? '' : `the server says ${state.document}`);
            return;
        }
        const { upstream } = state;
        const asked = { ...incoming.headers, host: upstream.host, 'accept-encoding': 'identity' };
        if (incoming.url === '/gpx-sw.js') {
            delete asked['if-none-match'];
            delete asked['if-modified-since'];
        }
        const forward = httpRequest(
            {
                host: upstream.hostname,
                port: upstream.port,
                path: incoming.url,
                method: incoming.method,
                // Not compressed, and always the whole script (not a 304): it is changed as text.
                headers: asked,
            },
            (answer) => {
                if (incoming.url !== '/gpx-sw.js' || state.version === 1) {
                    outgoing.writeHead(answer.statusCode ?? 500, answer.headers);
                    answer.pipe(outgoing);
                    return;
                }
                const chunks: Buffer[] = [];
                answer.on('data', (chunk: Buffer) => chunks.push(chunk));
                answer.on('end', () => {
                    const script = Buffer.concat(chunks).toString('utf8');
                    const id = /build:[`"']([0-9a-f]{12})[`"']/.exec(script)?.[1];
                    if (!id) throw new Error('the worker script has no build id the test can change');
                    const body = Buffer.from(script.replaceAll(id, `${id.slice(0, 8)}vers2`));
                    const headers = { ...answer.headers, 'content-length': String(body.length) };
                    delete headers.etag;
                    delete headers['last-modified'];
                    outgoing.writeHead(200, headers);
                    outgoing.end(body);
                });
            },
        );
        incoming.pipe(forward);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The worker can still have a connection open when the test finishes. Nothing else uses this proxy.
    const close = () =>
        new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
    return { state, url, close };
}

test.describe("the document is the server's answer", () => {
    test('a redirect is followed, a 404 is shown as it is, and the copy kept stands in only for a server that is down or failing', async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        const proxy = await proxyOf(baseURL!);
        try {
            await page.goto(`${proxy.url}/rediger-kart`);
            await installed(page);
            const documents = Object.entries(await caches(page)).filter(([name]) => name.startsWith('gpx-pages-'));
            expect(documents.map(([, urls]) => urls)).toEqual([['/rediger-kart']]);

            // The server now sends visitors of /rediger-kart elsewhere: the browser goes there; no copy of /rediger-kart is put in its place.
            proxy.state.document = 'redirect';
            await page.goto(`${proxy.url}/rediger-kart`);
            await expect(page).toHaveURL(`${proxy.url}/en/rediger-kart`);

            // The server says there is no such page: that is what is shown, status and all.
            proxy.state.document = 'missing';
            const missing = await page.goto(`${proxy.url}/rediger-kart`);
            expect(missing!.status()).toBe(404);
            expect(await missing!.text()).toBe('the server says missing');
            expect(missing!.fromServiceWorker()).toBe(true);

            // A failing server (5xx): the page kept opens, so the tool is there when the server is not.
            proxy.state.document = 'down';
            const down = await page.goto(`${proxy.url}/rediger-kart`);
            expect(down!.status()).toBe(200);
            await expect(page.getByRole('button', { name: /Prøv eksempelturen/ })).toBeVisible();
        } finally {
            await proxy.close();
        }
    });
});

/** Asks the browser to look for a new version of the tool now, which it does by itself at the next visit. */
const checkForUpdate = (page: Page) =>
    page.evaluate(async () => void (await (await navigator.serviceWorker.getRegistration('/rediger-kart'))!.update()));

test.describe('a new version', () => {
    test('is installed in the background and waits while a trip is open, without a button and without touching the page', async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        const proxy = await proxyOf(baseURL!);
        try {
            await page.goto(`${proxy.url}/rediger-kart`);
            await installed(page);
            const first = (await buildOf(page))!;
            await openExample(page);
            const distance = await totals(page, 'distance').innerText();

            proxy.state.version = 2;
            await checkForUpdate(page);

            // The new version is installed and says so, in the page's language, in a live region.
            await expect(page.locator('[data-update="notice"]')).toHaveText(nb['gpx.update.ready']!, {
                timeout: 30_000,
            });
            expect(await buildOf(page, 'waiting')).not.toBe(first);
            // It did not take over: the page still has the worker it started with, and the trip is as it was.
            expect(await buildOf(page)).toBe(first);
            await expect(page.locator('[data-update="apply"]')).toHaveCount(0);
            await expect(totals(page, 'distance')).toHaveText(distance);
            // Nothing the open page uses was taken away: both versions' caches are there.
            const names = Object.keys(await caches(page)).filter((name) => name.startsWith('gpx-assets-'));
            expect(names).toHaveLength(2);
        } finally {
            await proxy.close();
        }
    });

    test("is taken into use from a button when no trip is open, and the old version's files are deleted", async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        const proxy = await proxyOf(baseURL!);
        try {
            await page.goto(`${proxy.url}/rediger-kart`);
            await installed(page);
            const first = (await buildOf(page))!;

            proxy.state.version = 2;
            await checkForUpdate(page);
            await expect(page.locator('[data-update="notice"]')).toHaveText(nb['gpx.update.ready']!, {
                timeout: 30_000,
            });

            await page.getByRole('button', { name: nb['gpx.update.apply']! }).click();
            // The page reloads under the new version.
            await expect.poll(() => buildOf(page).catch(() => null), { timeout: 30_000 }).not.toBe(first);
            await expect(page.getByRole('button', { name: /Prøv eksempelturen/ })).toBeVisible();
            await expect(page.locator('[data-update="notice"]')).toHaveText('');
            // Old files go once nothing uses them: both registrations have moved on.
            await expect
                .poll(
                    async () => Object.keys(await caches(page)).filter((name) => name.startsWith('gpx-assets-')).length,
                    { timeout: 30_000 },
                )
                .toBe(1);
        } finally {
            await proxy.close();
        }
    });

    test('is not forced on another tab of the tool, which would have its files changed under it', async ({
        page,
        context,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        const proxy = await proxyOf(baseURL!);
        try {
            await page.goto(`${proxy.url}/rediger-kart`);
            await installed(page);
            const first = (await buildOf(page))!;
            const other = await context.newPage();
            await other.goto(`${proxy.url}/rediger-kart`);
            await expect(other.getByRole('button', { name: /Prøv eksempelturen/ })).toBeVisible();

            proxy.state.version = 2;
            await checkForUpdate(page);
            await expect(page.locator('[data-update="notice"]')).toContainText(nb['gpx.update.ready']!, {
                timeout: 30_000,
            });

            await page.getByRole('button', { name: nb['gpx.update.apply']! }).click();
            await expect(page.locator('[data-update="notice"]')).toContainText(nb['gpx.update.other_tabs']!);
            expect(await buildOf(page)).toBe(first);

            // With the other tab closed it goes through.
            await other.close();
            await expect(async () => {
                await page.getByRole('button', { name: nb['gpx.update.apply']! }).click();
                await expect.poll(() => buildOf(page).catch(() => null), { timeout: 3000 }).not.toBe(first);
            }).toPass({ timeout: 30_000 });
        } finally {
            await proxy.close();
        }
    });
});

test('the cap counts what the browser really stores: an entry costs no more than the overhead the worker adds to its body', async ({
    page,
}) => {
    await page.goto('/up');
    // The same shape as a kept range (the six headers the worker replays), measured by the browser's own estimate.
    const perEntryOverhead = await page.evaluate(async () => {
        const used = async () => (await navigator.storage.estimate()).usage ?? 0;
        await window.caches.delete('overhead-probe');
        const cache = await window.caches.open('overhead-probe');
        const body = 1024;
        const count = 500;
        const before = await used();
        for (let index = 0; index < count; index++) {
            const start = index * 20_000;
            await cache.put(
                `${location.origin}/__tiles__/basemap-2026-12.pmtiles/${start}-${start + body - 1}`,
                new Response(new Uint8Array(body), {
                    headers: {
                        'content-range': `bytes ${start}-${start + body - 1}/9999999999`,
                        'content-type': 'application/octet-stream',
                        etag: '"abcdef0123456789"',
                        'cache-control': 'public, max-age=31536000, immutable',
                        'accept-ranges': 'bytes',
                        'last-modified': 'Thu, 17 Dec 2026 10:52:29 GMT',
                    },
                }),
            );
        }
        const overhead = ((await used()) - before) / count - body;
        await window.caches.delete('overhead-probe');
        return overhead;
    });

    test.info().annotations.push({ type: 'bytes of overhead an entry costs', description: String(perEntryOverhead) });
    // Within a tenth of what the worker assumes, so that 100 MB on the cap is at most about 100 MB on the device.
    expect(perEntryOverhead).toBeGreaterThan(100);
    expect(perEntryOverhead).toBeLessThan(ENTRY_OVERHEAD * 1.1);
});

// ---------------------------------------------------------------------------------------------
// Remove from this device

test('"Remove from this device" also empties the tile cache, says so, and leaves the files that make the tool open offline', async ({
    page,
    context,
}) => {
    test.setTimeout(120_000);
    await page.goto('/rediger-kart');
    await installed(page);
    await openTiledTrip(page);
    await mapReady(page);
    await expect.poll(() => keptTiles(page), { timeout: 30_000 }).toBeGreaterThan(3);

    // The button is there because tiles are kept, though no trip is: it removes what this tool keeps.
    await openExport(page);
    const remove = page.locator('[data-keep="remove"]');
    await expect(remove).toBeVisible();
    await remove.click();

    await expect(page.locator('[data-keep="announcement"]')).toHaveText(nb['gpx.keep.removed_tiles']!);
    expect(Object.keys(await caches(page))).not.toContain('gpx-tiles-v1');
    await expect(remove).toHaveCount(0);
    // The tool itself is not the visitor's data: it still opens with no network.
    expect(Object.keys(await caches(page)).some((name) => name.startsWith('gpx-assets-'))).toBe(true);
    await context.setOffline(true);
    await page.reload();
    await openExample(page);
});

test('the idle page, with no trip open, offers to remove the kept tiles, by keyboard, and says what it removed', async ({
    page,
}) => {
    test.setTimeout(120_000);
    await page.goto('/rediger-kart');
    await installed(page);
    await openTiledTrip(page);
    await mapReady(page);
    await expect.poll(() => keptTiles(page), { timeout: 30_000 }).toBeGreaterThan(3);

    // A new visit: no trip is open, and nothing else is kept, but the tiles are.
    await page.reload();
    await expect(page.getByRole('button', { name: /Prøv eksempelturen/ })).toBeVisible();
    const offer = page.locator('[data-keep="tiles-offer"]');
    await expect(offer).toBeVisible({ timeout: 30_000 });
    await expect(offer).toContainText(nb['gpx.keep.tiles_kept']!);

    await page.locator('[data-keep="remove-tiles"]').focus();
    await page.keyboard.press('Enter');

    await expect(page.locator('[data-keep="announcement"]')).toHaveText(nb['gpx.keep.removed_tiles']!);
    await expect(offer).toHaveCount(0);
    expect(Object.keys(await caches(page))).not.toContain('gpx-tiles-v1');
    // The keyboard focus is on the line that says it, not dropped to the top of the page.
    await expect(page.locator('[data-keep="announcement"]')).toBeFocused();
});

// ---------------------------------------------------------------------------------------------
// Opening a file with the installed app

test('a file the installed app is opened with is read in the browser like one the visitor chose', async ({
    page,
    baseURL,
}) => {
    // Chromium hands such a file to `window.launchQueue`; a stand-in records the consumer the page sets.
    await page.addInitScript(() => {
        // Chromium has its own `launchQueue`, which a plain assignment would not replace.
        Object.defineProperty(window, 'launchQueue', {
            configurable: true,
            value: {
                setConsumer: (consumer: unknown) => ((window as unknown as { consumer: unknown }).consumer = consumer),
            },
        });
    });
    const requests: string[] = [];
    page.on('request', (request) => requests.push(`${request.method()} ${request.url()}`));
    await page.goto('/en/rediger-kart');
    await page.waitForFunction(() => (window as unknown as { consumer?: unknown }).consumer !== undefined, undefined, {
        timeout: 30_000,
    });

    const gpx = readFileSync('tests/fixtures/gpx/loop.gpx', 'utf8');
    await page.evaluate(async (text) => {
        const consumer = (window as unknown as { consumer: (params: unknown) => Promise<void> }).consumer;
        await consumer({
            files: [{ getFile: async () => new File([text], 'from-the-desktop.gpx', { type: 'application/gpx+xml' }) }],
        });
    }, gpx);

    await expect(status(page)).toContainText('from-the-desktop.gpx');
    await expect(totals(page, 'distance')).toBeVisible();
    // Nothing carried the file anywhere.
    expect(requests.filter((line) => line.startsWith('POST') || line.includes('from-the-desktop'))).toEqual([]);
    void baseURL;
});

// At `/gpx` an ordinary tab changes its address as it starts. A launch that waits is handed over as soon as the page asks,
// in the middle of that change.
test('a file that waits at the start is kept while the first address changes to the new one', async ({ page }) => {
    const gpx = readFileSync('tests/fixtures/gpx/loop.gpx', 'utf8');
    await page.addInitScript((text) => {
        Object.defineProperty(window, 'launchQueue', {
            configurable: true,
            value: {
                setConsumer: (consumer: (params: unknown) => void) =>
                    consumer({ files: [{ getFile: async () => new File([text], 'from-the-desktop.gpx') }] }),
            },
        });
    }, gpx);

    await page.goto('/gpx');

    await expect(page).toHaveURL('/rediger-kart');
    await expect(status(page)).toContainText('from-the-desktop.gpx');
    await expect(totals(page, 'distance')).toBeVisible();
});

// ---------------------------------------------------------------------------------------------
// Measurements, for the record: what installing costs and how big it is.

test('measurement: what the first visit pays for the worker, and what is kept', async ({ page }) => {
    const manifest = JSON.parse(readFileSync('public/build/manifest.json', 'utf8'));
    await page.goto('/rediger-kart');
    const started = Date.now();
    await installed(page);
    const installMs = Date.now() - started;

    const sizes = await page.evaluate(async () => {
        const total: Record<string, number> = {};
        for (const name of await window.caches.keys()) {
            const cache = await window.caches.open(name);
            let bytes = 0;
            for (const request of await cache.keys()) bytes += (await (await cache.match(request))!.blob()).size;
            total[name] = bytes;
        }
        return total;
    });
    const files = builtFiles(manifest).length + STATIC_FILES.length;
    test.info().annotations.push({ type: 'files kept at install', description: String(files) });
    test.info().annotations.push({ type: 'bytes kept at install', description: JSON.stringify(sizes) });
    test.info().annotations.push({ type: 'install, from idle to active, ms', description: String(installMs) });
    // The whole tool, kept for offline use, stays in the few megabytes the build is (the map chunk is most of it).
    const assets = Object.entries(sizes).find(([name]) => name.startsWith('gpx-assets-'))![1];
    expect(assets).toBeLessThan(4_500_000);
    expect(assets).toBeGreaterThan(2_000_000);
});
