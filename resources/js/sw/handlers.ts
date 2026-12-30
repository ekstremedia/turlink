// What the service worker does, written as a function of its environment so that a test can run it with an in-memory
// cache and a `fetch` it controls (`worker.ts` is the thin file that hands it the real ones and listens for the events).
//
// WHAT IT IS FOR. The tool installs as an app and opens, with no network, in every language the visitor has used: the
// page, the example trip, the WebAssembly reader and the map's code. It is deliberately NOT a general cache. Which
// requests it touches is `routes.ts`'s allow-list; the rest are never answered by it (no `respondWith`), so the browser
// treats them as if no worker existed.
//
// THE LIFECYCLE, and why it is written this way:
//   * install   downloads the build's files into `gpx-assets-<build>` (skipping what a sibling registration already
//               fetched) and, for a page registration, the document at its own address into `gpx-pages-<scope>-<build>`.
//               It fails as a whole if one file fails, so a worker is never active with half a build.
//   * waiting   a new build's worker does NOT `skipWaiting`: while a tab runs the old build, its own lazily loaded
//               chunks, worker and module are the old build's, and the old worker (which has them) must keep serving it.
//               It becomes active when the last tab of the old one is closed, or when the page asks (`activate` below),
//               which the worker allows only if no other tab of this language is open. The exception is the registration
//               for the page's workers: it serves only files that never change under a name (hashed) plus the map's
//               static files, so a new one may take over at once.
//   * activate  deletes the caches of builds nobody uses, enables navigation preload so the worker's start-up never
//               delays the document, and claims the tabs that have no worker yet (the first visit's own tab). It can claim
//               without harm: a worker only activates when no tab is controlled by the one it replaces.
import { OLD_PAGE_SCOPES, PAGE_SCOPES, assetsCacheName, pagesCacheName, staleCaches } from './names';
import { type Role, type Route, classify, manifestPath, roleOf } from './routes';
import { type CacheLike, type CacheStorageLike, createTileCache } from './tiles';

/** What the build knows (`bin/sw-plan.ts`): the build's id, its entry script and every file to keep for offline use. */
export interface BuildPlan {
    build: string;
    /**
     * The entry script as the manifest names it (`assets/app-<hash>.js`): a document that does not load it is another build's.
     */
    entry: string;
    /** The files to download at install. `revision` is a hash of an unhashed file, so a changed file gives a new build. */
    precache: Array<{ url: string; revision?: string }>;
}

/** `CacheStorage` as the worker uses it. */
export interface Caches extends CacheStorageLike {
    keys(): Promise<string[]>;
    match(request: string): Promise<Response | undefined>;
}

/** A tab, as `clients.matchAll` lists it. */
export interface ClientLike {
    id: string;
    url: string;
    postMessage(message: unknown): void;
}

/** Everything the worker takes from the browser, so that a test can hand it an in-memory cache and a `fetch` it controls. */
export interface Environment {
    plan: BuildPlan;
    /** The registration's scope, as a path: `/rediger-kart`, `/nn/rediger-kart`, ..., or `/build/assets/`. */
    scope: string;
    origin: string;
    caches: Caches;
    fetch: (request: Request) => Promise<Response>;
    clients: {
        matchAll(options?: { type?: 'window'; includeUncontrolled?: boolean }): Promise<ClientLike[]>;
        claim(): Promise<void>;
    };
    skipWaiting(): Promise<void>;
    /** `registration.navigationPreload`, where the browser has it. */
    navigationPreload?: { enable(): Promise<void> };
    now: () => number;
    /** How long the network may take for the document before a copy kept is shown instead. */
    networkTimeoutMs?: number;
    /** Resolves after `ms`; a test passes one it controls. */
    sleep?: (ms: number) => Promise<void>;
    /** How long the tile cache waits for more changes before it writes its index (`tiles.ts`). */
    persistAfterMs?: number;
}

/** The parts of the browser's events this file uses. */
export interface ExtendableLike {
    waitUntil(promise: Promise<unknown>): void;
}
/** A `fetch` event as the worker uses it: the request, the way to answer it, and the preloaded navigation if there is one. */
export interface FetchLike extends ExtendableLike {
    request: Request;
    respondWith(response: Promise<Response>): void;
    preloadResponse?: Promise<Response | undefined>;
}
/** A `message` event as the worker uses it: what a page sent, who sent it, and the ports to answer on. */
export interface MessageLike extends ExtendableLike {
    data: unknown;
    source: { id?: string } | null;
    ports: ReadonlyArray<{ postMessage(message: unknown): void }>;
}

/**
 * A page's wait for the network before it shows the copy kept: long enough for a slow mobile
 * network, short enough for a dead one.
 */
const NETWORK_TIMEOUT_MS = 4000;

const CONDITIONAL = ['if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since'];

/**
 * The service worker of one registration, as handlers `worker.ts` wires to the browser's events: `onInstall`, `onActivate`,
 * `onFetch` (which answers only what `routes.ts` allows), `onMessage` (`build`, `clear-tiles`, `activate`), and `tiles`, the
 * tile cache it uses. `env.scope` decides what it is for: the page at one address, or the page's own workers.
 */
export function createWorker(env: Environment) {
    const { plan, caches, origin } = env;
    const role = roleFor(env.scope);
    const own = role.kind === 'page' ? role.documents : null;
    // The workers' registration has no document of its own: the paths below are used only where a page is answered.
    const pagePath = role.kind === 'page' ? role.path : '';
    const manifest = role.kind === 'page' ? manifestPath(role.lang) : '';
    const sleep = env.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const timeout = env.networkTimeoutMs ?? NETWORK_TIMEOUT_MS;
    const here = (path: string) => `${origin}${path}`;

    const tiles = createTileCache({
        storage: caches,
        origin,
        fetch: env.fetch,
        now: env.now,
        persistAfterMs: env.persistAfterMs,
        // The visitor's pages learn that there is now something to remove, without asking again.
        onFirstTile: () =>
            void env.clients
                .matchAll({ type: 'window' })
                .then((all) => all.forEach((one) => one.postMessage({ type: 'tiles-kept' }))),
    });

    const assets = () => caches.open(assetsCacheName(plan.build));
    const documents = () =>
        own ? caches.open(pagesCacheName(own, plan.build)) : Promise.reject(new Error('no documents here'));

    /** Keeps `response` in `cache` under `url`, for a 200 only (a 206 or an error is not a file). */
    const keep = (cache: Promise<CacheLike>, url: string, response: Response) =>
        response.status === 200 ? cache.then((c) => c.put(url, response)) : Promise.resolve();

    /** The build's own document: it loads this build's entry script, and a document of another build is not ours to keep. */
    const isOurs = async (response: Response) => (await response.clone().text()).includes(`/build/${plan.entry}`);

    async function install(): Promise<void> {
        const cache = await assets();
        await Promise.all(
            plan.precache.map(async ({ url, revision }) => {
                if (await cache.match(here(url))) return;
                // An unhashed file is fetched past the browser's own cache: its revision is what makes this build.
                const response = await env.fetch(new Request(here(url), { cache: revision ? 'reload' : 'default' }));
                if (!response.ok || response.status !== 200) throw new Error(`${url}: ${response.status}`);
                await cache.put(here(url), response);
            }),
        );
        if (role.kind === 'page') {
            const response = await env.fetch(new Request(here(role.path), { cache: 'reload' }));
            if (!response.ok || !(await isOurs(response))) throw new Error(`${role.path} is not this build's page`);
            // The worker is still installed when the server says the page is not for keeping (it then opens online only).
            if (keepable(response)) await (await documents()).put(here(role.path), response);
        } else {
            await env.skipWaiting();
        }
    }

    async function activate(): Promise<void> {
        const stale = staleCaches(await caches.keys(), plan.build, own);
        await Promise.all(stale.map((name) => caches.delete(name)));
        if (role.kind === 'page') await env.navigationPreload?.enable().catch(() => {});
        await env.clients.claim();
    }

    /**
     * The network's answer for a navigation, exactly as the server gave it (a redirect, a 404 and a 500 included), or null
     * when the network gave none (offline, or the connection failed).
     */
    async function fromNetwork(event: FetchLike): Promise<Response | null> {
        try {
            return (await event.preloadResponse) ?? (await env.fetch(event.request));
        } catch {
            return null;
        }
    }

    /**
     * The document. The server's own answer is the answer: a page, a redirect, a 404. A copy kept stands in for it only
     * when the network gave none or the server failed (5xx), so a wrong address is never turned into a page that is
     * not there. What is kept is the build's own 200 that the server called public (`keepable`); anything else is
     * shown and forgotten. A cache that fails (a full disk, a blocked storage) is the same as an empty one.
     */
    async function page(
        event: FetchLike,
        address: string,
        cacheOf: () => Promise<CacheLike>,
        ours: (r: Response) => Promise<boolean>,
    ): Promise<Response> {
        const network = fromNetwork(event);
        const first = await Promise.race([network, sleep(timeout).then(() => 'late' as const)]);
        const copy = () => quietly(async () => (await cacheOf()).match(address), undefined);
        if (first === 'late') {
            // A slow network: show what is kept at once if there is something, and the network's answer if there is not.
            const kept = await copy();
            if (kept) return kept;
        }
        const response = first === 'late' ? await network : first;
        if (response && response.status < 500) {
            if (keepable(response)) {
                // Cloned now: once the page starts reading `response` it can no longer be copied.
                const forCache = response.clone();
                event.waitUntil(
                    quietly(async () => {
                        if (await ours(forCache.clone())) await (await cacheOf()).put(address, forCache);
                    }, undefined),
                );
            }
            return response;
        }
        return (await copy()) ?? response ?? Response.error();
    }

    async function immutable(event: FetchLike): Promise<Response> {
        const kept = await quietly(() => caches.match(event.request.url), undefined);
        if (kept) return kept;
        const response = await env.fetch(event.request);
        event.waitUntil(quietly(() => keep(assets(), event.request.url, response.clone()), undefined));
        return response;
    }

    /** Stale while revalidate: what is kept is shown at once and the network's newer copy is kept for the next time. */
    async function fresh(event: FetchLike): Promise<Response> {
        const url = event.request.url;
        const cache = await quietly(assets, null);
        const kept = cache
            ? await quietly(async () => (await cache.match(url)) ?? (await caches.match(url)), undefined)
            : undefined;
        // `no-cache`: ask the server whether the file changed even where the browser's own copy is still fresh (the map's
        // glyphs and sprites, the icons and the fonts live a month), so the copy kept here is never older than the last visit.
        const refresh = env.fetch(new Request(event.request, { cache: 'no-cache' })).then(async (response) => {
            if (cache) await quietly(() => keep(Promise.resolve(cache), url, response.clone()), undefined);
            return response;
        });
        if (!kept) return refresh;
        event.waitUntil(refresh.catch(() => {}));
        return kept;
    }

    async function answer(route: Route, event: FetchLike): Promise<Response> {
        switch (route.kind) {
            case 'page':
                return page(event, here(pagePath), documents, isOurs);
            case 'manifest':
                return page(event, here(manifest), documents, async () => true);
            case 'immutable':
                return immutable(event);
            case 'static':
                return fresh(event);
            case 'tile': {
                const { response, done } = await tiles.serve(event.request, route.archive, route.range);
                event.waitUntil(done);
                return response;
            }
            default:
                return env.fetch(event.request);
        }
    }

    function onFetch(event: FetchLike): void {
        const { request } = event;
        const route = classify(
            {
                method: request.method,
                url: request.url,
                mode: request.mode,
                range: request.headers.get('range'),
                conditional: CONDITIONAL.some((name) => request.headers.has(name)),
                cache: request.cache,
            },
            role,
            origin,
        );
        // Not on the allow-list: no `respondWith`, so the browser fetches it as if there were no worker.
        if (route.kind !== 'pass') event.respondWith(answer(route, event));
    }

    async function onMessage(event: MessageLike): Promise<void> {
        const reply = (message: unknown) => event.ports[0]?.postMessage(message);
        const type = (event.data as { type?: unknown } | null)?.type;
        if (type === 'build') {
            // Which version this is: what the tests and anyone looking at a stuck update ask.
            reply({ build: plan.build });
        } else if (type === 'clear-tiles') {
            await tiles.clear();
            reply({ ok: true });
        } else if (type === 'activate' && role.kind === 'page') {
            // Taking over replaces the files under a tab that is running the old build, and it would do it to every tab
            // this registration controls at once: so only a tab that is alone may ask for it. "Controls" is the scope, a
            // path PREFIX (`names.ts`): `/rediger-kart/share/x` and `/rediger-kartfoo` are under `/rediger-kart`, so a
            // tab there counts too. Both addresses of the language count: a tab that came by the old one says the new
            // one once it has changed it.
            const scopes = [PAGE_SCOPES[role.lang], OLD_PAGE_SCOPES[role.lang]];
            const others = (await env.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter(
                (one) =>
                    one.id !== event.source?.id && scopes.some((scope) => inScope(new URL(one.url).pathname, scope)),
            );
            if (others.length > 0) return reply({ ok: false, reason: 'other-tabs' });
            await env.skipWaiting();
            reply({ ok: true });
        }
    }

    return {
        role,
        tiles,
        onInstall: (event: ExtendableLike) => event.waitUntil(install()),
        onActivate: (event: ExtendableLike) => event.waitUntil(activate()),
        onFetch,
        onMessage: (event: MessageLike) => event.waitUntil(onMessage(event)),
    };
}

/**
 * Runs `job`; what it resolves to, or `otherwise` if it throws or rejects. For the caches, which must never break a
 * request the network can answer.
 */
async function quietly<T, O>(job: () => Promise<T>, otherwise: O): Promise<T | O> {
    try {
        return await job();
    } catch {
        return otherwise;
    }
}

/**
 * Whether the server meant `response` to be kept by anyone: a 200 whose `Cache-Control` says `public` and neither
 * `private` nor `no-store`. A page that is for one visitor (a signed-in page, a share link's) says so with one of the two,
 * and a copy of it must never be on a device that shows it later without the server's say.
 */
function keepable(response: Response): boolean {
    if (response.status !== 200) return false;
    const directives = (response.headers.get('cache-control') ?? '')
        .toLowerCase()
        .split(',')
        .map((part) => part.trim().split('=')[0]);
    return directives.includes('public') && !directives.includes('private') && !directives.includes('no-store');
}

/** Whether `path` is in a scope, which is a path prefix: `/rediger-kart` holds `/rediger-kart`, `/rediger-kart/share/x`
 * and `/rediger-kartfoo`. */
function inScope(path: string, scope: string): boolean {
    return path.startsWith(scope);
}

/**
 * The role of a registration from its scope; a scope that is neither a language's page nor the workers' is
 * a mistake worth a loud failure.
 */
function roleFor(scope: string): Role {
    const found = roleOf(scope);
    if (!found) throw new Error(`the worker has no role under the scope ${scope}`);
    return found;
}
