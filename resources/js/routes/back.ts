// Keep one browser entry while the finder is open, however many pages the person turns.
// Never put a walk, a press, or the search text in history. Leave Inertia's state intact.
import { pageBack } from '../history';
import { onBeforeUnmount, watch } from 'vue';

/** Consume Back one visible step at a time, including when the map has since rewritten its fragment. */
export function useFinderBack(open: () => boolean, step: () => void) {
    let origin = '';
    let closing = false;
    let url = '';
    let returningTo = '';
    function arm() {
        if (origin || closing || !open()) return;
        try {
            history.pushState({ ...history.state, finder: true }, '');
            origin = location.href;
        } catch {
            // Embedded browsers may disallow history writes. Escape and the close control still work.
        }
    }
    function popped(event: PopStateEvent) {
        // A pasted fragment has null state. It can also be the entry we opened from,
        // in which case its hashchange must not open the finder again on Escape.
        if (!origin || (event.state === null && location.href !== origin)) return;
        returningTo = location.href;
        origin = '';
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
            else if (origin && !closing) {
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
