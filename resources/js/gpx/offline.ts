// The page's side of "installable and usable offline": what the page shows about the service worker and when it starts it.
// This file is small on purpose, because it is in the page's first load; the code that talks to the browser's service
// worker API (`offline-client.ts`) is a chunk of its own that the page asks for only once it is idle.
//
// What the page learns from here: `updateReady` (a new version of the tool is waiting, `UpdateNotice`), `updateBlocked`
// (it cannot take over because another tab of the tool is open), `updateStalled` (the worker did not answer) and
// `tilesKept` (map tiles are kept on this device, so "Remove from this device" has something to remove). Nothing is stored
// here and nothing is requested before the page has loaded and gone idle: a visitor who only looks never waits for the
// worker's download, and the landing page has none of this.
//
// The one thing done at once is the consumer of `launchQueue`, the files an installed app was opened with: it needs no worker,
// so a browser that cannot or will not register one (save-data, an insecure page) still opens a file given to the app.
import { shallowRef, type ShallowRef } from 'vue';

/** What the browser hands an installed app opened with files: `window.launchQueue`. */
export interface LaunchQueue {
    setConsumer: (consumer: (params: { files?: Array<{ getFile(): Promise<File> }> }) => void | Promise<void>) => void;
}

/** What the page shows of the offline use, and the three things it can ask for. */
export interface Offline {
    /** A new version of the tool is installed and waiting for the tool to be closed. */
    updateReady: ShallowRef<boolean>;
    /** The visitor asked for it now and another tab of the tool stopped it. */
    updateBlocked: ShallowRef<boolean>;
    /** The visitor asked for it now and the worker did not answer (not the same as another tab: trying again may work). */
    updateStalled: ShallowRef<boolean>;
    /** Map tiles of earlier views are kept on this device. */
    tilesKept: ShallowRef<boolean>;
    /** Registers the worker once the page is idle. Does nothing where service workers cannot be used, and only once. */
    start(): void;
    /**
     * Takes the waiting version into use and reloads, if no other tab is open (`updateBlocked` says when one is). Never rejects.
     */
    applyUpdate(): Promise<void>;
    /** Deletes the kept map tiles. Resolves true when the browser has deleted them, false when it could not. Never rejects. */
    clearTiles(): Promise<boolean>;
}

/** What `createOffline` needs from the page, and what a test replaces. */
export interface OfflineOptions {
    /** The page's language, which decides the registration's scope. */
    locale: string;
    /** A GPX file the installed app was opened with (the browser hands it over once the page asks). */
    open: (file: File) => void;
    /** What the page is in: a test says it is, the built page decides by itself. */
    enabled?: boolean;
    /** Loads the code that talks to the browser. A test passes a stand-in. */
    load?: () => Promise<typeof import('./offline-client')>;
    /** Runs `job` when the page is idle. A test runs it at once. */
    idle?: (job: () => void) => void;
    /** The browser's `window.launchQueue`; a test passes a fake. */
    launchQueue?: LaunchQueue;
}

/**
 * Runs `job` once the page has loaded and the browser has nothing better to do (at most a few seconds later). Safari has
 * no `requestIdleCallback`, so a timer stands in for it there.
 */
export function whenIdle(job: () => void): void {
    const later = () => {
        const idle = (window as { requestIdleCallback?: (job: () => void, options: { timeout: number }) => void })
            .requestIdleCallback;
        if (idle) idle.call(window, job, { timeout: 4000 });
        else setTimeout(job, 2000);
    };
    if (document.readyState === 'complete') later();
    else window.addEventListener('load', later, { once: true });
}

/** Gives the first file the app was opened with to `open`. Nothing happens without a launch queue (Firefox, Safari). */
export function consumeLaunches(queue: LaunchQueue | undefined, open: (file: File) => void): void {
    queue?.setConsumer(async (params) => {
        const handle = params.files?.[0];
        if (handle) open(await handle.getFile());
    });
}

/** Whether this page may use a service worker, and the visitor has not asked the browser to save data. */
function usable(): boolean {
    if (import.meta.env.DEV || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
    const connection = (navigator as { connection?: { saveData?: boolean } }).connection;
    // The worker downloads the whole tool (a few megabytes) in the background: not on a connection set to save data.
    return window.isSecureContext && connection?.saveData !== true;
}

/** The page's offline state, and `start` to begin it. Nothing happens until `start` is called. */
export function createOffline(options: OfflineOptions): Offline {
    const updateReady = shallowRef(false);
    const updateBlocked = shallowRef(false);
    const updateStalled = shallowRef(false);
    const tilesKept = shallowRef(false);
    const load = options.load ?? (() => import('./offline-client'));
    const enabled = options.enabled ?? usable();
    let client: Promise<typeof import('./offline-client')> | null = null;
    let started = false;

    return {
        updateReady,
        updateBlocked,
        updateStalled,
        tilesKept,

        start() {
            if (started) return;
            started = true;
            // Before anything else, and whether or not a worker will be registered: a file the app was opened with is the
            // visitor's wish now, and the browser holds the launch until a consumer is set.
            consumeLaunches(options.launchQueue ?? (window as { launchQueue?: LaunchQueue }).launchQueue, options.open);
            if (!enabled) return;
            (options.idle ?? whenIdle)(() => {
                client = load();
                void client
                    .then((code) =>
                        code.begin({
                            locale: options.locale,
                            onUpdate: () => (updateReady.value = true),
                            onTilesKept: () => (tilesKept.value = true),
                        }),
                    )
                    // A browser that refuses (a private window, a policy, a server with no worker file)
                    // is a page with no offline use.
                    .catch(() => {});
            });
        },

        async applyUpdate() {
            updateBlocked.value = false;
            updateStalled.value = false;
            try {
                const code = await (client ?? load());
                const result = await code.applyUpdate();
                updateBlocked.value = result === 'other-tabs';
                updateStalled.value = result === 'no-answer';
            } catch {
                // The code could not be loaded, or the browser refused: say it did not happen, and let the visitor try again.
                updateStalled.value = true;
            }
        },

        async clearTiles() {
            try {
                const code = await (client ?? load());
                const cleared = await code.clearTiles();
                if (cleared) tilesKept.value = false;
                return cleared;
            } catch {
                return false;
            }
        },
    };
}
