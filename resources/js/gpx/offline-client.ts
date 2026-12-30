// The page's conversation with the browser's service worker API, loaded by `offline.ts` once the page is idle.
//
// It does three things:
//   * registers the worker (`sw/worker.ts`): for the page's own language and for the scripts the page starts as workers
//     (`sw/names.ts` says why), and asks the browser to look for a new version of the worker;
//   * notices a new version that is installed and waiting, and takes it into use, and reloads, when the visitor asks and no
//     other tab of the tool is open (the worker refuses otherwise, see `sw/handlers.ts`);
//   * clears the tile cache for "Remove from this device".
//
// (The files an installed app is opened with are `offline.ts`'s: they need no worker.)
//
// The worker is never told to `skipWaiting` by this file except through that one asked-for message, so a new version never
// replaces the files under a trip that is open.
import { SW_URL, TILES_CACHE, WORKER_SCOPE, oldScopeOf, scopeOf } from '../sw/names';

/** What `begin` needs from the page: the language, and what to tell the page when something happens. */
export interface Begin {
    locale: string;
    /** A new version is waiting. */
    onUpdate: () => void;
    /** Tiles are kept on this device (found at start, or the first one kept later). */
    onTilesKept: () => void;
}

/** The registration that the page is kept up to date by, once there is one. */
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
 * Calls `onWaiting` when a new version of the worker has installed and waits, now or later. Only where `controlled` says
 * that the registration's worker controls the page: else there is nothing the new one would take over from the page.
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
 * Resolves when the registration is installing nothing: the worker it was installing has all the files of its build, or
 * the install has failed (it turns `redundant`). It does not wait for the worker to be active: a new build waits for as
 * long as a tab of the old one is open. `container.ready` would never resolve after a failed install.
 */
export function installedOrFailed(target: Pick<ServiceWorkerRegistration, 'installing'>): Promise<void> {
    const worker = target.installing;
    if (!worker) return Promise.resolve();
    return new Promise((resolve) => {
        const check = () => {
            if (worker.state !== 'installing') resolve();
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
 *
 * A copy installed before the tool moved stays at the old address (`pages/Gpx.vue`). Its registration is the one that
 * controls it, so it comes first and is the one watched for a new version; the new address is registered all the same.
 */
export async function begin(options: Begin): Promise<void> {
    const container = navigator.serviceWorker;
    container.addEventListener('message', (event) => {
        if ((event.data as { type?: unknown } | null)?.type === 'tiles-kept') options.onTilesKept();
    });

    const moved = scopeOf(options.locale);
    const old = oldScopeOf(options.locale);
    const stayed = globalThis.location?.pathname === old;

    try {
        const watched = await container.register(SW_URL, { scope: stayed ? old : moved });
        registration = watched;
        // A tab that came by the old address is controlled by the registration made there, whatever it says now.
        const controls = () => container.controller !== null && container.controller === watched.active;
        watchForUpdate(watched, controls, options.onUpdate);

        // Before the next registration, only an install already under way on the last one is waited for, so that the
        // two do not download the same files at once. Not for ever: a failed install (a file of the build is missing)
        // must not stop the rest.
        let last = watched;
        for (const scope of stayed ? [moved, WORKER_SCOPE] : [WORKER_SCOPE]) {
            await installedOrFailed(last);
            last = await container.register(SW_URL, { scope });
            // Nothing visits these from here, so the browser would look for a new version only when it is asked.
            void last.update().catch(() => {});
        }
        if (!stayed) await updateLeftBehind(container, old);
    } catch {
        // No worker (a private window, a policy): the page has no offline use, and goes on.
    }

    if (await tilesKept().catch(() => false)) options.onTilesKept();
}

/**
 * A registration left at the old address is not visited any more, and would hold its build's files for good. Updated,
 * it takes over once no tab of its own is open, and lets them go.
 */
async function updateLeftBehind(container: ServiceWorkerContainer, scope: string): Promise<void> {
    const left = await container.getRegistration(scope);
    // The answer is whichever registration covers the address, which need not be one made there.
    if (left && new URL(left.scope).pathname === scope) void left.update().catch(() => {});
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
