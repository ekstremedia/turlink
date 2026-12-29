// What the recorder's controller tells the warnings: "Remove everything from this device" takes the copy kept of them
// (`kept.ts`). On its own, and small, because the controller calls it and everything else of the warnings is fetched only
// where they are shown.

/** The Cache Storage cache that holds the copy, and nothing else: not the recorder's database, which holds unsent fixes. */
export const KEPT_CACHE = 'turlink-warnings';

export async function forgetWarnings() {
    try {
        await caches.delete(KEPT_CACHE);
    } catch {
        // No storage here (a private window, blocked): nothing was kept.
    }
}
