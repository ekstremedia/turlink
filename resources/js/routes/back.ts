// Keep one browser entry while the finder is open, however many pages the person turns.
// Never put a walk, a press, or the search text in history. Leave Inertia's state intact.
import { pageBack } from '../history';
import { onBeforeUnmount, watch } from 'vue';

/** Consume Back one visible step at a time, including when the map has since rewritten its fragment. */
export function useFinderBack(open: () => boolean, step: () => void) {
    let armed = false;
    let closing = false;
    let url = '';
    function arm() {
        if (armed || closing || !open()) return;
        try {
            history.pushState({ ...history.state, finder: true }, '');
            armed = true;
        } catch {
            // Embedded browsers may disallow history writes. Escape and the close control still work.
        }
    }
    function popped(event: PopStateEvent) {
        if (!armed || event.state === null) return;
        armed = false;
        event.stopImmediatePropagation();
        if (!closing && open()) step();
        else if (closing && url) history.replaceState(history.state, '', url);
        closing = false;
        // The previous hash belongs to the map before the panel opened. A pop is not a pasted link.
        window.addEventListener('hashchange', ignore, { once: true, capture: true });
        setTimeout(() => window.removeEventListener('hashchange', ignore, true), 0);
        arm();
    }
    function ignore(event: HashChangeEvent) {
        event.stopImmediatePropagation();
    }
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
        if (pageBack.consume === popped) delete pageBack.consume;
    });
}
