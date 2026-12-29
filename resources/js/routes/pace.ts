// When the finder looks at the map to ask again: after it has rested, and at least a second after the search before.
// What holds it back stops the look, and who lets go says so (`rested`). Whether there is anything to ask is the
// caller's to say (`finder.ts`): whether the view is another one than the list is of.

/** How long the map is left at rest before it is looked at. */
export const SETTLE_MS = 300;
/** The least time from the start of one search to the start of one that the map asks for. */
export const APART_MS = 1000;

export function createPace({ held, ask }: { held: () => boolean; ask: () => void }) {
    let last = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function fire() {
        if (held()) return;
        // Another search may have started since the wait was set.
        const soon = last + APART_MS - Date.now();
        if (soon > 0) timer = setTimeout(fire, soon);
        else ask();
    }

    return {
        /** The map has come to rest or has its new size, or what held a search back is gone. */
        rested() {
            clearTimeout(timer);
            timer = setTimeout(fire, Math.max(SETTLE_MS, last + APART_MS - Date.now()));
        },
        /** A search has started, whatever asked for it. */
        started() {
            last = Date.now();
        },
        /** The map is not looked at any more. */
        forget() {
            clearTimeout(timer);
        },
    };
}
