// The page's side of the offline tool: the facade that starts it when the page is idle (`gpx/offline.ts`) and the code it loads
// then (`gpx/offline-client.ts`), against fakes of the browser's `serviceWorker`, `launchQueue` and `caches`. The worker is
// tested in `sw-*.test.ts`; that the two work together in a real browser is `tests/browser/offline.spec.ts`.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
    applyUpdate,
    ask,
    begin,
    clearTiles,
    installedOrFailed,
    tilesKept,
    watchForUpdate,
} from '../../resources/js/gpx/offline-client';
import { type LaunchQueue, consumeLaunches, createOffline, whenIdle } from '../../resources/js/gpx/offline';
import { TILES_CACHE } from '../../resources/js/sw/names';

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

/** A fake worker that answers the messages it is sent through the port that comes with them, as the real one does. */
function fakeWorker(answer: (message: { type?: string }) => unknown) {
    const messages: unknown[] = [];
    return {
        messages,
        postMessage(message: { type?: string }, transfer?: Transferable[] | StructuredSerializeOptions) {
            messages.push(message);
            const reply = answer(message);
            const port = Array.isArray(transfer) ? (transfer[0] as MessagePort | undefined) : undefined;
            if (reply !== undefined) port?.postMessage(reply);
        },
    };
}

describe('starting only when the page is idle', () => {
    it('loads and starts nothing before the idle moment, and once after it', async () => {
        const begun = vi.fn(async (_options: { locale: string }) => {});
        const load = vi.fn(
            async () => ({ begin: begun }) as unknown as typeof import('../../resources/js/gpx/offline-client'),
        );
        let idle: () => void = () => {};
        const offline = createOffline({
            locale: 'nn',
            open: () => {},
            enabled: true,
            load,
            idle: (job) => (idle = job),
        });

        offline.start();
        offline.start();
        expect(load).not.toHaveBeenCalled();

        idle();
        await vi.waitFor(() => expect(begun).toHaveBeenCalledTimes(1));
        expect(load).toHaveBeenCalledTimes(1);
        expect(begun.mock.calls[0]![0]).toMatchObject({ locale: 'nn' });
    });

    it('does nothing at all where the page may not use a worker (an insecure page, no support, save-data)', () => {
        const load = vi.fn();
        const idle = vi.fn();
        const offline = createOffline({ locale: 'nb', open: () => {}, enabled: false, load, idle });

        offline.start();

        expect(idle).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
        expect(offline.updateReady.value).toBe(false);
    });

    it('is a page with no offline use when the browser refuses to register: nothing is thrown', async () => {
        const failing = vi.fn(async () => {
            throw new Error('SecurityError');
        });
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        const offline = createOffline({
            locale: 'nb',
            open: () => {},
            enabled: true,
            load: async () => ({ begin: failing }) as unknown as typeof import('../../resources/js/gpx/offline-client'),
            idle: (job) => job(),
        });

        offline.start();
        await vi.waitFor(() => expect(failing).toHaveBeenCalled());
        await new Promise((resolve) => setTimeout(resolve, 10));
        process.off('unhandledRejection', unhandled);

        expect(unhandled).not.toHaveBeenCalled();
        expect(offline.updateReady.value).toBe(false);
    });

    it('passes what the code reports on to the page: a waiting version and tiles kept', async () => {
        const offline = createOffline({
            locale: 'en',
            open: () => {},
            enabled: true,
            idle: (job) => job(),
            load: async () =>
                ({
                    begin: async (options: { onUpdate(): void; onTilesKept(): void }) => {
                        options.onUpdate();
                        options.onTilesKept();
                    },
                }) as unknown as typeof import('../../resources/js/gpx/offline-client'),
        });

        offline.start();
        await vi.waitFor(() => expect(offline.updateReady.value).toBe(true));

        expect(offline.tilesKept.value).toBe(true);
    });

    it("sets the consumer of the app's files at once, with no worker, no idle moment and no code loaded", async () => {
        const open = vi.fn();
        let consumer: Parameters<LaunchQueue['setConsumer']>[0] = () => {};
        const load = vi.fn();
        const idle = vi.fn();
        const offline = createOffline({
            locale: 'nb',
            open,
            enabled: false, // save-data, no service worker, an insecure page
            load,
            idle,
            launchQueue: { setConsumer: (set) => (consumer = set) },
        });

        offline.start();
        const file = new File(['<gpx/>'], 'from-the-desktop.gpx');
        await consumer({ files: [{ getFile: async () => file }] });

        expect(open).toHaveBeenCalledWith(file);
        expect(idle).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
    });

    it('sets that consumer once, however many times it is started, and also where the worker is on', async () => {
        const setConsumer = vi.fn();
        const offline = createOffline({
            locale: 'nb',
            open: () => {},
            enabled: true,
            idle: () => {},
            launchQueue: { setConsumer },
        });

        offline.start();
        offline.start();

        expect(setConsumer).toHaveBeenCalledTimes(1);
    });

    it('uses window.launchQueue when none is passed', () => {
        const setConsumer = vi.fn();
        vi.stubGlobal('launchQueue', { setConsumer });

        createOffline({ locale: 'nb', open: () => {}, enabled: false }).start();

        expect(setConsumer).toHaveBeenCalledTimes(1);
    });

    it('says the update is blocked by another tab when the worker would not take over', async () => {
        const offline = createOffline({
            locale: 'nb',
            open: () => {},
            enabled: true,
            idle: () => {},
            load: async () =>
                ({
                    applyUpdate: async () => 'other-tabs',
                }) as unknown as typeof import('../../resources/js/gpx/offline-client'),
        });

        await offline.applyUpdate();

        expect(offline.updateBlocked.value).toBe(true);
        expect(offline.updateStalled.value).toBe(false);
    });

    it('says the worker did not answer, and not that another tab is open, when it was silent; a retry clears it', async () => {
        const results = ['no-answer', 'reloading'];
        const offline = createOffline({
            locale: 'nb',
            open: () => {},
            enabled: true,
            idle: () => {},
            load: async () =>
                ({
                    applyUpdate: async () => results.shift(),
                }) as unknown as typeof import('../../resources/js/gpx/offline-client'),
        });

        await offline.applyUpdate();
        expect(offline.updateStalled.value).toBe(true);
        expect(offline.updateBlocked.value).toBe(false);

        await offline.applyUpdate();
        expect(offline.updateStalled.value).toBe(false);
    });

    it('never rejects: code that cannot be loaded (offline, a lost chunk) is a worker that did not answer', async () => {
        const offline = createOffline({
            locale: 'nb',
            open: () => {},
            enabled: true,
            idle: () => {},
            load: async () => {
                throw new Error('Failed to fetch dynamically imported module');
            },
        });

        await expect(offline.applyUpdate()).resolves.toBeUndefined();
        expect(offline.updateStalled.value).toBe(true);
        expect(await offline.clearTiles()).toBe(false);
    });

    it('forgets that tiles are kept once they are cleared, and keeps saying so when they are not', async () => {
        for (const cleared of [true, false]) {
            const offline = createOffline({
                locale: 'nb',
                open: () => {},
                enabled: true,
                idle: () => {},
                load: async () =>
                    ({
                        clearTiles: async () => cleared,
                    }) as unknown as typeof import('../../resources/js/gpx/offline-client'),
            });
            offline.tilesKept.value = true;

            expect(await offline.clearTiles()).toBe(cleared);

            expect(offline.tilesKept.value).toBe(!cleared);
        }
    });

    it('waits for the load event and then for the browser to be idle', () => {
        const idleJobs: Array<() => void> = [];
        vi.stubGlobal('requestIdleCallback', (job: () => void, options: { timeout: number }) => {
            expect(options.timeout).toBeGreaterThan(0);
            idleJobs.push(job);
        });
        Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' });
        try {
            const job = vi.fn();
            whenIdle(job);
            expect(idleJobs).toHaveLength(0);

            Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'complete' });
            window.dispatchEvent(new Event('load'));
            expect(job).not.toHaveBeenCalled();
            expect(idleJobs).toHaveLength(1);

            idleJobs[0]!();
            expect(job).toHaveBeenCalledTimes(1);
        } finally {
            Reflect.deleteProperty(document, 'readyState');
        }
    });

    it('uses a timer where the browser has no idle callback (Safari)', () => {
        vi.useFakeTimers();
        vi.stubGlobal('requestIdleCallback', undefined);
        try {
            const job = vi.fn();
            whenIdle(job);
            expect(job).not.toHaveBeenCalled();
            vi.advanceTimersByTime(2500);
            expect(job).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('a file the installed app is opened with', () => {
    it('is given to the page when the browser hands it over', async () => {
        let consumer: Parameters<LaunchQueue['setConsumer']>[0] = () => {};
        const open = vi.fn();
        consumeLaunches({ setConsumer: (set) => (consumer = set) }, open);

        const file = new File(['<gpx/>'], 'from-the-desktop.gpx');
        await consumer({ files: [{ getFile: async () => file }] });

        expect(open).toHaveBeenCalledWith(file);
    });

    it('opens only the first of several, and nothing when the app was opened without a file', async () => {
        let consumer: Parameters<LaunchQueue['setConsumer']>[0] = () => {};
        const open = vi.fn();
        consumeLaunches({ setConsumer: (set) => (consumer = set) }, open);
        const first = new File(['1'], 'first.gpx');
        const second = new File(['2'], 'second.gpx');

        await consumer({ files: [{ getFile: async () => first }, { getFile: async () => second }] });
        await consumer({});
        await consumer({ files: [] });

        expect(open.mock.calls).toEqual([[first]]);
    });

    it('is not an error in a browser that has no launch queue (Firefox, Safari)', () => {
        expect(() => consumeLaunches(undefined, () => {})).not.toThrow();
    });
});

describe('looking for a version that waits', () => {
    function registration(waiting: object | null = null) {
        const listeners: Record<string, Array<() => void>> = {};
        const target = {
            waiting,
            installing: null as null | { state: string; addEventListener(type: string, listener: () => void): void },
            addEventListener: (type: string, listener: () => void) => (listeners[type] ??= []).push(listener),
        };
        return { target: target as unknown as ServiceWorkerRegistration, raw: target, listeners };
    }

    it('says so at once when one waits and a worker controls the page', () => {
        const onWaiting = vi.fn();
        watchForUpdate(registration({}).target, () => true, onWaiting);
        expect(onWaiting).toHaveBeenCalledTimes(1);
    });

    it('says nothing for the first worker of a page that nothing controls yet: it simply takes over', () => {
        const onWaiting = vi.fn();
        watchForUpdate(registration({}).target, () => false, onWaiting);
        expect(onWaiting).not.toHaveBeenCalled();
    });

    it('says so when a new version finishes installing later, and not before', () => {
        const { target, raw, listeners } = registration();
        const onWaiting = vi.fn();
        watchForUpdate(target, () => true, onWaiting);
        expect(onWaiting).not.toHaveBeenCalled();

        const state: Record<string, Array<() => void>> = {};
        const next = {
            state: 'installing',
            addEventListener: (type: string, listener: () => void) => (state[type] ??= []).push(listener),
        };
        raw.installing = next;
        listeners.updatefound!.forEach((listener) => listener());
        state.statechange!.forEach((listener) => listener());
        expect(onWaiting).not.toHaveBeenCalled();

        raw.waiting = {} as never;
        next.state = 'installed';
        state.statechange!.forEach((listener) => listener());
        expect(onWaiting).toHaveBeenCalledTimes(1);
    });
});

describe('asking the worker', () => {
    it('gets the answer through the channel it sent, and gives up after a while with null', async () => {
        const worker = fakeWorker((message) => (message.type === 'ping' ? { pong: true } : undefined));

        expect(await ask(worker, { type: 'ping' })).toEqual({ pong: true });

        vi.useFakeTimers();
        try {
            const silent = ask(worker, { type: 'nothing' }, 50);
            await vi.advanceTimersByTimeAsync(60);
            expect(await silent).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('waiting for what a registration is installing', () => {
    /** A worker whose state the test changes. */
    function worker(state: string) {
        const listeners: Array<() => void> = [];
        return {
            state,
            addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
            become(next: string) {
                this.state = next;
                listeners.forEach((listener) => listener());
            },
        };
    }

    it('is at once for a registration that installs nothing, with an active worker or without', async () => {
        await expect(installedOrFailed({ installing: null })).resolves.toBeUndefined();
    });

    // Not `activated`: a new build waits while tabs of the old one are open, and may wait for days.
    it('is when the worker being installed has installed', async () => {
        const installing = worker('installing');
        let done = false;
        const waiting = installedOrFailed({ installing: installing as unknown as ServiceWorker }).then(
            () => (done = true),
        );

        await Promise.resolve();
        expect(done).toBe(false);

        installing.become('installed');
        await waiting;
        expect(done).toBe(true);
    });

    // A copy installed at the first address, at the first visit after a deploy.
    it('is not at once where an old worker is active while the new build is still installing', async () => {
        const installing = worker('installing');
        const registration = { active: {}, waiting: null, installing: installing as unknown as ServiceWorker };
        let done = false;
        const waiting = installedOrFailed(registration).then(() => (done = true));

        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(done).toBe(false);

        installing.become('installed');
        await waiting;
        expect(done).toBe(true);
    });

    it('is also when the install failed (the worker turns redundant), which `container.ready` would never say', async () => {
        const installing = worker('installing');
        const waiting = installedOrFailed({ installing: installing as unknown as ServiceWorker });

        installing.become('redundant');

        await expect(waiting).resolves.toBeUndefined();
    });
});

describe('beginning', () => {
    /** A browser whose first registration fails to install: its worker turns redundant. */
    function failingInstall(onWorkers: () => void) {
        const container = new EventTarget() as EventTarget & {
            controller: null;
            ready: Promise<never>;
            register: ReturnType<typeof vi.fn>;
        };
        container.controller = null;
        // `ready` never resolves, as the browser's does when no worker becomes active.
        container.ready = new Promise<never>(() => {});
        const listeners: Array<() => void> = [];
        const installing = {
            state: 'installing',
            addEventListener: (_type: string, listener: () => void) => listeners.push(listener),
        };
        container.register = vi.fn(async (_url: string, options: { scope: string }) => {
            if (options.scope === '/build/assets/') {
                onWorkers();
                return { update: async () => {} };
            }
            // The install fails a moment after the registration is made.
            setTimeout(() => {
                installing.state = 'redundant';
                listeners.forEach((listener) => listener());
            }, 0);
            return { active: null, waiting: null, installing, update: async () => {}, addEventListener: () => {} };
        });
        vi.stubGlobal('navigator', { serviceWorker: container });
        return container;
    }

    it("goes on to register for the page's workers and to check the tiles when the first install fails, and does not hang", async () => {
        const onWorkers = vi.fn();
        failingInstall(onWorkers);
        vi.stubGlobal('caches', {
            has: async () => true,
            open: async () => ({ keys: async () => [{ url: 'https://t.test/__tiles__/basemap-2026-12.pmtiles/0-9' }] }),
        });
        const onTilesKept = vi.fn();

        await begin({ locale: 'nb', onUpdate: () => {}, onTilesKept });

        expect(onWorkers).toHaveBeenCalledTimes(1);
        expect(onTilesKept).toHaveBeenCalledTimes(1);
    });

    it('still checks the tiles when the browser refuses to register at all', async () => {
        const container = new EventTarget() as EventTarget & { register: ReturnType<typeof vi.fn> };
        container.register = vi.fn(async () => {
            throw new DOMException('not allowed', 'SecurityError');
        });
        vi.stubGlobal('navigator', { serviceWorker: container });
        vi.stubGlobal('caches', {
            has: async () => true,
            open: async () => ({ keys: async () => [{ url: 'https://t.test/__tiles__/basemap-2026-12.pmtiles/0-9' }] }),
        });
        const onTilesKept = vi.fn();

        await expect(begin({ locale: 'nb', onUpdate: () => {}, onTilesKept })).resolves.toBeUndefined();

        expect(onTilesKept).toHaveBeenCalledTimes(1);
    });

    it('tells the page when the worker says the first tile is kept', async () => {
        const container = failingInstall(() => {});
        vi.stubGlobal('caches', { has: async () => false });
        const onTilesKept = vi.fn();

        await begin({ locale: 'nb', onUpdate: () => {}, onTilesKept });
        expect(onTilesKept).not.toHaveBeenCalled();
        container.dispatchEvent(new MessageEvent('message', { data: { type: 'tiles-kept' } }));

        expect(onTilesKept).toHaveBeenCalledTimes(1);
    });
});

describe('taking a waiting version into use', () => {
    /** A page with a registration in `begin`'s module state: `begin` made it, so the test goes through `begin`. */
    async function begun(
        waiting: { postMessage: ReturnType<typeof fakeWorker>['postMessage'] } | null,
        more: {
            getRegistration?: ReturnType<typeof vi.fn>;
            /** The worker that controls the page: the watched registration's active one, if nothing else is said. */
            controller?: object | null;
            /** The watched registration's active worker; `null` while its first one is installing. */
            active?: object | null;
            onUpdate?: () => void;
        } = {},
    ) {
        const container = new EventTarget() as EventTarget & {
            controller: object | null;
            ready: Promise<unknown>;
            register: ReturnType<typeof vi.fn>;
        };
        const active = more.active === undefined ? {} : more.active;
        container.controller = more.controller === undefined ? active : more.controller;
        const registration = {
            waiting,
            active,
            installing: null,
            update: async () => {},
            addEventListener: () => {},
        };
        container.register = vi.fn(async () => registration);
        container.ready = Promise.resolve(registration);
        if (more.getRegistration) Object.assign(container, { getRegistration: more.getRegistration });
        vi.stubGlobal('navigator', { serviceWorker: container });
        vi.stubGlobal('caches', { has: async () => false });
        await begin({ locale: 'es', onUpdate: more.onUpdate ?? (() => {}), onTilesKept: () => {} });
        return container;
    }

    it("registers one script under the page's own scope and then under the scope of the page's workers", async () => {
        const container = await begun(null);

        expect(container.register.mock.calls.map(([url, options]) => [url, options.scope])).toEqual([
            ['/gpx-sw.js', '/es/rediger-kart'],
            ['/gpx-sw.js', '/build/assets/'],
        ]);
    });

    // An installed copy from before the tool moved stays at `/es/gpx` (`pages/Gpx.vue`): that registration controls it,
    // so it is the one kept up and watched, and the new address gets one all the same.
    it('registers the old scope too, and first, for a page that stayed at the old address', async () => {
        vi.stubGlobal('location', { pathname: '/es/gpx' });
        const container = await begun(null);

        expect(container.register.mock.calls.map(([, options]) => options.scope)).toEqual([
            '/es/gpx',
            '/es/rediger-kart',
            '/build/assets/',
        ]);
    });

    it('takes the waiting version of the old scope into use on a page that stayed at the old address', async () => {
        vi.stubGlobal('location', { pathname: '/es/gpx', reload: () => {} });
        const waiting = fakeWorker(() => ({ ok: true }));
        await begun(waiting);

        expect(await applyUpdate()).toBe('reloading');
        expect(waiting.messages).toEqual([{ type: 'activate' }]);
    });

    // Nothing visits the old scope from here, so its registration would hold an old build's files for good.
    it('asks a registration left at the old address to update itself', async () => {
        vi.stubGlobal('location', { pathname: '/es/rediger-kart' });
        const update = vi.fn(async () => {});
        const getRegistration = vi.fn(async () => ({ scope: 'https://t.test/es/gpx', update }));

        await begun(null, { getRegistration });

        expect(getRegistration).toHaveBeenCalledWith('/es/gpx');
        expect(update).toHaveBeenCalledTimes(1);
    });

    it('leaves a registration of another scope alone when there is none at the old address', async () => {
        vi.stubGlobal('location', { pathname: '/es/rediger-kart' });
        const update = vi.fn(async () => {});
        // `getRegistration` answers with whatever scope covers the address, which is not ours to ask.
        const getRegistration = vi.fn(async () => ({ scope: 'https://t.test/', update }));

        await begun(null, { getRegistration });

        expect(update).not.toHaveBeenCalled();
    });

    it('says that a version waits where the watched registration is the one that controls the page', async () => {
        const onUpdate = vi.fn();

        await begun(
            fakeWorker(() => ({ ok: true })),
            { onUpdate },
        );

        expect(onUpdate).toHaveBeenCalledTimes(1);
    });

    // A tab that came by the old address is the old registration's, though the page watches the new one: its version
    // could not take the tab over, and its button would do nothing.
    it('says nothing of a version waiting where another registration controls the page', async () => {
        const onUpdate = vi.fn();
        const waiting = fakeWorker(() => ({ ok: true }));

        await begun(waiting, { controller: {}, onUpdate });
        // Nor of the new registration's first worker, which is installed, and waiting, before it is active.
        await begun(waiting, { controller: {}, active: null, onUpdate });
        await begun(waiting, { controller: null, active: null, onUpdate });

        expect(onUpdate).not.toHaveBeenCalled();
    });

    it('reloads the page when the worker agrees, and does not when another tab holds the old version', async () => {
        const reload = vi.fn();
        vi.stubGlobal('location', { reload });
        const agreeing = fakeWorker(() => ({ ok: true }));
        const container = await begun(agreeing);

        expect(await applyUpdate()).toBe('reloading');
        container.dispatchEvent(new Event('controllerchange'));
        expect(reload).toHaveBeenCalledTimes(1);
        expect(agreeing.messages).toEqual([{ type: 'activate' }]);

        const refusing = fakeWorker(() => ({ ok: false }));
        const second = await begun(refusing);
        expect(await applyUpdate()).toBe('other-tabs');
        second.dispatchEvent(new Event('controllerchange'));
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it('does nothing when no version waits', async () => {
        await begun(null);
        expect(await applyUpdate()).toBe('none');
    });

    it('says the worker did not answer, which is not the same as another tab being open, and does not reload', async () => {
        vi.useFakeTimers();
        try {
            const reload = vi.fn();
            vi.stubGlobal('location', { reload });
            const silent = fakeWorker(() => undefined);
            const container = await begun(silent);

            const result = applyUpdate();
            await vi.advanceTimersByTimeAsync(3100);

            expect(await result).toBe('no-answer');
            container.dispatchEvent(new Event('controllerchange'));
            expect(reload).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('the tiles kept on this device', () => {
    /** The tile cache as the browser's `caches` API shows it, with the entries (addresses) it holds. */
    function fakeCaches(initial: string[] | null) {
        const state = { entries: initial };
        const api = {
            has: async (name: string) => name === TILES_CACHE && state.entries !== null,
            open: async () => ({ keys: async () => (state.entries ?? []).map((url) => ({ url })) }),
            delete: vi.fn(async (name: string) => {
                if (name === TILES_CACHE) state.entries = null;
                return true;
            }),
        };
        vi.stubGlobal('caches', api);
        return { api, state };
    }

    it('counts a range as kept and the index of the ranges as not', async () => {
        fakeCaches(null);
        expect(await tilesKept()).toBe(false);

        fakeCaches(['https://t.test/__tiles__/index']);
        expect(await tilesKept()).toBe(false);

        fakeCaches(['https://t.test/__tiles__/index', 'https://t.test/__tiles__/basemap-2026-12.pmtiles/0-9']);
        expect(await tilesKept()).toBe(true);
    });

    it('is cleared through the worker, which forgets its count, and then from the page itself', async () => {
        const { api, state } = fakeCaches(['https://t.test/__tiles__/basemap-2026-12.pmtiles/0-9']);
        const worker = fakeWorker(() => ({ ok: true }));
        vi.stubGlobal('navigator', { serviceWorker: { controller: worker } });

        expect(await clearTiles()).toBe(true);

        expect(worker.messages).toEqual([{ type: 'clear-tiles' }]);
        expect(api.delete).toHaveBeenCalledWith(TILES_CACHE);
        expect(state.entries).toBeNull();
    });

    it('is cleared by the page alone when no worker controls it or none answers', async () => {
        const { state } = fakeCaches(['https://t.test/__tiles__/basemap-2026-12.pmtiles/0-9']);
        vi.stubGlobal('navigator', { serviceWorker: { controller: null } });

        expect(await clearTiles()).toBe(true);
        expect(state.entries).toBeNull();
    });

    it('is cleared even if the map that is still open keeps another tile a moment later', async () => {
        const { api, state } = fakeCaches(['https://t.test/__tiles__/basemap-2026-12.pmtiles/0-9']);
        api.delete.mockImplementation(async (name: string) => {
            // The map stores a tile between the deletion and anything that looks again.
            if (name === TILES_CACHE) state.entries = ['https://t.test/__tiles__/basemap-2026-12.pmtiles/10-19'];
            return true;
        });
        vi.stubGlobal('navigator', { serviceWorker: { controller: null } });

        expect(await clearTiles()).toBe(true);
    });

    it('says it was not cleared when the browser will not delete the cache', async () => {
        const { api } = fakeCaches(['https://t.test/__tiles__/basemap-2026-12.pmtiles/0-9']);
        api.delete.mockRejectedValue(new Error('blocked'));
        vi.stubGlobal('navigator', { serviceWorker: { controller: null } });

        expect(await clearTiles()).toBe(false);
    });
});
