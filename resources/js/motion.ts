// How things come and go (R43 of docs/map-screen.md): one curve and three lengths, the same as the app's, and the one way a part
// drawn with `v-if` leaves. The numbers are `tokens.css`'s, said again for the few scripts that move something themselves
// (`tests/design_sources.test.mjs` holds the two together). What a movement looks like is CSS: `motion.css` for the parts of a
// page, `base.css` for dialogs and popovers. Vue's own `<Transition>` is not used: it would add some 8 kB of JavaScript to every
// page, and `inert`, which drives the CSS, is needed on a part that leaves anyway. Every page loads this file; what only a page
// with a list or a moving layout needs is `motion-places.ts`.
import { nextTick, ref, shallowRef, watch, type Ref } from 'vue';

/** Starts softly and lands softly. */
export const EASE = 'cubic-bezier(0.4, 0, 0.2, 1)';
/** Small things: a button, a badge, a colour. */
export const SMALL_MS = 180;
/** Panes, menus and dialogs, and whatever makes room for them. */
export const PANE_MS = 250;
/** Whole screens. */
export const SCREEN_MS = 320;
/**
 * How long what points at a row of the finder rests before the map is told: a wheel that turns moves rows under a pointer
 * that stands still, one after another, and none of those passing is lit.
 */
export const REST_MS = 80;
/** How long a confirmation stays on screen on the map and in Friends. */
export const TOAST_MS = 5000;

/** Whether the person asked for no motion. CSS is switched off in `base.css`; `element.animate` has to ask for itself. */
export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Whether `element` can ease out at all: a browser without animations, or a person who wants none, gets the switch. */
export const canMove = (element: Element | null) => element !== null && 'getAnimations' in element && !reducedMotion();

/** Something that came with the class `arrives` (`motion.css`) goes as it came, and is taken out of the page after that. */
export function depart(element: HTMLElement) {
    if (!canMove(element)) return element.remove();
    element.inert = true;
    element.classList.add('departs');
    void settled(element).then(() => element.remove());
}

/** When the animations of `element`, and of the dialog it is the content of, are over. */
export async function settled(element: HTMLElement | null) {
    const moving = [element, element?.closest('dialog')].flatMap((part) => part?.getAnimations() ?? []);
    await Promise.allSettled(moving.map((animation) => animation.finished));
}

/**
 * A part that is drawn while `source` has something to show, and stays, with the last it showed, until it has eased out:
 *
 *     const { shown, leaving } = useLeaving(() => state.toast, part);
 *     <p v-if="shown" ref="part" class="comes from-below" :inert="leaving">{{ shown.text }}</p>
 *
 * `inert` is both what the CSS moves on and what keeps a part on its way out from being pressed, reached with Tab or read. Wanted
 * again before it is gone, the same element turns round from where it is. The content of a dialog that empties as it closes is
 * held the same way, until the dialog is gone. If the focus is inside, `back` says where it goes first.
 */
export function useLeaving<T>(
    source: () => T | null | undefined | false,
    element: Readonly<Ref<HTMLElement | null>>,
    back?: () => HTMLElement | null | undefined,
) {
    const shown = shallowRef<T | null>(source() || null);
    const leaving = ref(false);
    /** Counts the turns, so that a way out that was interrupted does not end a later one. */
    let turn = 0;

    watch(source, async (wanted) => {
        const mine = ++turn;
        if (wanted) {
            shown.value = wanted;
            leaving.value = false;
            return;
        }
        if (shown.value === null) return;
        if (element.value?.contains(document.activeElement)) back?.()?.focus();
        if (!canMove(element.value)) {
            shown.value = null;
            leaving.value = false;
            return;
        }
        leaving.value = true;
        // The element is `inert` from the next tick, and that is what starts its way out.
        await nextTick();
        await settled(element.value);
        if (mine !== turn) return;
        shown.value = null;
        leaving.value = false;
    });

    return { shown, leaving };
}
