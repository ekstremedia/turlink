// Keep one browser entry while the finder is open, however many pages the person turns.
// Never put a walk, a press, or the search text in history. Leave Inertia's state intact.
import { pageBack } from '../history';
import { onBeforeUnmount, watch } from 'vue';

/** Consume Back one visible step at a time, including when the map has since rewritten its fragment. */
export function useFinderBack(open: () => boolean, step: () => void) {
    let armed = false;
    let closing = false;
    let url = '';
    let returningTo = '';
    function arm() {
        if (armed || closing || !open()) return;
        try {
            // A pasted fragment starts with null state. Mark that entry before pushing so even a
            // second paste of the same fragment is distinguishable from returning to it on Back.
            if (history.state === null) history.replaceState({ finder: false }, '');
            history.pushState({ ...history.state, finder: true }, '');
            armed = true;
        } catch {
            // Embedded browsers may disallow history writes. Escape and the close control still work.
        }
    }
    function popped(event: PopStateEvent) {
        // A new link has no state yet. Its `hashchange` is not that of a step back, which brings none when the address stays.
        if (event.state === null) returningTo = '';
        if (!armed || event.state === null) return;
        returningTo = location.href;
        armed = false;
        event.stopImmediatePropagation();
        if (!closing && open()) step();
        else if (closing && url) history.replaceState(history.state, '', url);
        closing = false;
        // The previous hash belongs to the map before the panel opened. A pop is not a pasted link.
        const previous = returningTo;
        setTimeout(() => {
            if (returningTo === previous) returningTo = '';
        }, 1000);
        arm();
    }
    function ignore(event: HashChangeEvent) {
        if (!returningTo || event.newURL !== returningTo) return;
        returningTo = '';
        event.stopImmediatePropagation();
    }
    pageBack.hash = ignore;
    pageBack.consume = popped;
    watch(
        open,
        (shown) => {
            if (shown) arm();
            else if (armed && !closing) {
                closing = true;
                url = location.href;
                history.back();
            }
        },
        { immediate: true },
    );
    onBeforeUnmount(() => {
        if (pageBack.hash === ignore) delete pageBack.hash;
        if (pageBack.consume === popped) delete pageBack.consume;
    });
}
