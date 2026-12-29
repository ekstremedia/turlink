// The recording and live maps both expand their attribution line into the full credits.
import { nextTick, watch, type Ref } from 'vue';
import { EASE, PANE_MS, reducedMotion } from '../../motion';

/**
 * Moves `element`, just shown, into its place from where and as large as the one it replaces was. At once with reduced motion.
 */
function morph(element: HTMLElement, from: DOMRect) {
    const to = element.getBoundingClientRect();
    if (!element.animate || !to.width || reducedMotion()) return;
    const start = `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width}, ${from.height / to.height})`;
    element.animate(
        [
            { transformOrigin: '0 0', transform: start },
            { transformOrigin: '0 0', transform: 'none' },
        ],
        { duration: PANE_MS, easing: EASE },
    );
    // What is inside would be stretched on the way: it comes when the shape is nearly there.
    for (const child of element.children)
        child.animate([{ opacity: 0 }, { opacity: 0, offset: 0.5 }, { opacity: 1 }], { duration: PANE_MS });
}

/** Animate the same handover whether a press, a new layer or full screen changed the credits. */
export function useCreditMotion(
    open: () => boolean,
    button: Readonly<Ref<HTMLElement | null>>,
    box: Readonly<Ref<HTMLElement | null>>,
) {
    watch(open, async (opened) => {
        const from = (opened ? button : box).value?.getBoundingClientRect();
        await nextTick();
        const to = (opened ? box : button).value;
        if (from?.width && to) morph(to, from);
    });
}
