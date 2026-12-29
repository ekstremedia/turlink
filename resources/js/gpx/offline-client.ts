// The page's conversation with the browser's service worker API, loaded by `offline.ts` once the page is idle.
//
// It does three things:
//   * registers the worker (`sw/worker.ts`): once for the page's own language and once for the scripts the page starts as
//     workers (`sw/names.ts` says why there are two), and asks the browser to look for a new version of the worker;
//   * notices a new version that is installed and waiting, and takes it into use, and reloads, when the visitor asks and no
//     other tab of the tool is open (the worker refuses otherwise, see `sw/handlers.ts`);
//   * clears the tile cache for "Remove from this device".
//
// (The files an installed app is opened with are `offline.ts`'s: they need no worker.)
//
// The worker is never told to `skipWaiting` by this file except through that one asked-for message, so a new version never
// replaces the files under a trip that is open.
import { SW_URL, TILES_CACHE, WORKER_SCOPE, scopeOf } from '../sw/names';

/** What `begin` needs from the page: the language, and what to tell the page when something happens. */
export interface Begin {
    locale: string;
    /** A new version is waiting. */
    onUpdate: () => void;
    /** Tiles are kept on this device (found at start, or the first one kept later). */
    onTilesKept: () => void;
}

/** The registration of the page's own language, once there is one. */
let registration: ServiceWorkerRegistration | null = null;

/** How long to wait for the worker to answer a message before going on without it. */
const ANSWER_MS = 3000;

/** Sends `message` to `target` and waits for its one answer: a `MessageChannel` carries it, `null` if there is none in time. */
export function ask(target: Pick<ServiceWorker, 'postMessage'>, message: unknown, ms = ANSWER_MS): Promise<unknown> {
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolve(null), ms);
        channel.port1.onmessage = (event) => {
            clearTimeout(timer);
            resolve(event.data);
        };
        target.postMessage(message, [channel.port2]);
    });
}

/**
 * Calls `onWaiting` when a new version of the worker has installed and waits, now or later. Only for a page that a worker
 * controls: with none, the first one simply takes over.
 */
export function watchForUpdate(
    target: Pick<ServiceWorkerRegistration, 'waiting' | 'installing' | 'addEventListener'>,
    controlled: () => boolean,
    onWaiting: () => void,
): void {
    const check = () => {
        if (target.waiting && controlled()) onWaiting();
    };
    check();
    target.addEventListener('updatefound', () => {
        const next = target.installing;
        next?.addEventListener('statechange', () => {
            if (next.state === 'installed') check();
        });
    });
}

/**
 * Resolves when the registration has a worker that is active, or when the one being installed has failed (it turns
 * `redundant`): in both cases there is nothing more to wait for. `container.ready` would never resolve in the second.
 */
export function activeOrFailed(
    target: Pick<ServiceWorkerRegistration, 'active' | 'installing' | 'waiting'>,
): Promise<void> {
    if (target.active) return Promise.resolve();
    const worker = target.installing ?? target.waiting;
    if (!worker) return Promise.resolve();
    return new Promise((resolve) => {
        const check = () => {
            if (worker.state === 'activated' || worker.state === 'redundant') resolve();
        };
        worker.addEventListener('statechange', check);
        check();
    });
}

/**
 * Registers the worker for the page's language and for its workers' scripts, and tells the page whether tiles are kept.
 * Resolves when that is done, also when the browser would not install the worker (the tile check is still made: tiles
 * kept on an earlier visit are the visitor's to remove whatever happens to the worker). Rejects only for a failure
 * of the tile check's own.
 */
export async function begin(options: Begin): Promise<void> {
    const container = navigator.serviceWorker;
    container.addEventListener('message', (event) => {
        if ((event.data as { type?: unknown } | null)?.type === 'tiles-kept') options.onTilesKept();
    });

    try {
        registration = await container.register(SW_URL, { scope: scopeOf(options.locale) });
        watchForUpdate(registration, () => container.controller !== null, options.onUpdate);

        // The second registration waits for the first to be active: they would otherwise download the same files at once.
        // Not for ever: an install that fails (a file of the build is missing) must not stop the rest.
        await activeOrFailed(registration);
        const workers = await container.register(SW_URL, { scope: WORKER_SCOPE });
        // Nothing visits this scope, so the browser would look for a new version of it only when a worker asks for a file.
        void workers.update().catch(() => {});
    } catch {
        // No worker (a private window, a policy): the page has no offline use, and goes on.
    }

    if (await tilesKept().catch(() => false)) options.onTilesKept();
}

/** Whether the tile cache has a range in it. (`caches.open` would make the cache, so it is looked for first.) */
export async function tilesKept(): Promise<boolean> {
    if (typeof caches === 'undefined' || !(await caches.has(TILES_CACHE))) return false;
    const cache = await caches.open(TILES_CACHE);
    return (await cache.keys()).some((request) => !request.url.endsWith('/__tiles__/index'));
}

/**
 * Takes the waiting version into use. `reloading` when the worker agreed (the page reloads when it takes over),
 * `other-tabs` when it refused because another tab of the tool is open, `no-answer` when it did not answer in time
 * (that says nothing about other tabs: trying again may work), `none` when nothing waits.
 */
export async function applyUpdate(): Promise<'reloading' | 'other-tabs' | 'no-answer' | 'none'> {
    const waiting = registration?.waiting;
    if (!waiting) return 'none';
    // Listen first: the worker takes over (and the tab with it) right after it answers.
    const reload = () => location.reload();
    navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true });
    const answer = (await ask(waiting, { type: 'activate' })) as { ok?: boolean } | null;
    if (answer?.ok) return 'reloading';
    navigator.serviceWorker.removeEventListener('controllerchange', reload);
    return answer ? 'other-tabs' : 'no-answer';
}

/**
 * Deletes the kept tiles, through the worker (which also forgets its own count) and directly. Resolves true when the
 * browser has deleted the cache, false when it could not. It does not look again afterwards: the map that is still open
 * may keep a tile a moment later, and that tile belongs to the next removal, not to a failure of this one.
 */
export async function clearTiles(): Promise<boolean> {
    const controller = typeof navigator !== 'undefined' ? navigator.serviceWorker?.controller : null;
    if (controller) await ask(controller, { type: 'clear-tiles' });
    // The worker may be absent, or too slow to answer: the cache is the page's to delete as well.
    try {
        if (typeof caches !== 'undefined') await caches.delete(TILES_CACHE);
        return true;
    } catch {
        return false;
    }
}
