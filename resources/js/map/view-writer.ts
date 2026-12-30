// Throttled URL fragment writer for `/kart` (`docs/web-map.md`, "Addresses").
//
// Writes the fragment in place via `history.replaceState(history.state, '', ...)` so no new history entry is pushed
// (Back leaves `/kart`) and Inertia's page state in `history.state` stays intact. Calls are throttled to at most once
// every 400 ms with a trailing flush so the final view is always persisted, and `SecurityError`/`DOMException` from
// browser `replaceState` rate-limiting is caught safely.

/** Minimum interval between `history.replaceState` calls, in milliseconds. */
export const WRITE_INTERVAL_MS = 400;

/** Subset of `Location` needed by the writer. */
export interface WriterLocation {
    readonly pathname: string;
    readonly search: string;
    readonly hash: string;
}

/** Subset of `History` needed by the writer. */
export interface WriterHistory {
    readonly state: unknown;
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

/** Optional overrides for tests (defaults to `window.location`, `window.history` and 400 ms). */
export interface ViewWriterOptions {
    intervalMs?: number;
    location?: WriterLocation;
    history?: WriterHistory;
}

/** Throttled fragment writer returned by `createViewWriter`. */
export interface ViewWriter {
    /** Schedules writing `hash` (e.g. `#14.2/61.5/8.8`), immediately if outside the throttle window, else at its end. */
    write(hash: string): void;
    /** Immediately commits any pending trailing write and clears its timer. */
    flush(): void;
    /** Cancels any pending trailing write without disposing the writer. */
    cancel(): void;
    /** Permanently stops the writer and cancels any pending timer (call on unmount). */
    dispose(): void;
}

/**
 * Creates a throttled fragment writer for `/kart`.
 *
 * Leading writes commit immediately once `intervalMs` has elapsed since the previous commit; any calls inside the
 * window coalesce into a single trailing commit at the end of the window so the last view is never lost.
 */
export function createViewWriter(options: ViewWriterOptions = {}): ViewWriter {
    const intervalMs = options.intervalMs ?? WRITE_INTERVAL_MS;
    const loc: WriterLocation = options.location ?? window.location;
    const hist: WriterHistory = options.history ?? window.history;

    let lastWriteAt = -Infinity;
    let pendingHash: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const clearTimer = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };

    const commit = (hash: string) => {
        if (loc.hash === hash) return;
        try {
            hist.replaceState(hist.state, '', `${loc.pathname}${loc.search}${hash}`);
            lastWriteAt = Date.now();
        } catch {
            // Safari and Firefox can throw SecurityError/DOMException if replaceState is throttled.
        }
    };

    return {
        write(hash) {
            if (disposed) return;
            if (timer !== null) {
                pendingHash = hash;
                return;
            }
            const elapsed = Date.now() - lastWriteAt;
            if (elapsed >= intervalMs) {
                commit(hash);
                return;
            }
            pendingHash = hash;
            timer = setTimeout(() => {
                timer = null;
                const next = pendingHash;
                pendingHash = null;
                if (!disposed && next !== null) commit(next);
            }, intervalMs - elapsed);
        },

        flush() {
            if (disposed) return;
            clearTimer();
            const next = pendingHash;
            pendingHash = null;
            if (next !== null) commit(next);
        },

        cancel() {
            clearTimer();
            pendingHash = null;
        },

        dispose() {
            disposed = true;
            clearTimer();
            pendingHash = null;
        },
    };
}
