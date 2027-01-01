// Where the keyboard goes when the control it stands on goes away.
//
// A browser drops the focus of a control that is disabled, hidden or taken out of the page, and a visitor with a keyboard or a
// screen reader then starts again from the top. Two functions put it on the sensible next thing, and only when it was
// dropped: somebody who moved on meanwhile, or never had the focus there, is left alone.
//
// Pressed, and gone or off once its work is done: hold it through the work. It goes back to the same control if that can be
// used again, otherwise to the first of the others that can:
//
//     <button ref="save" @click="holdFocus($event.target, remove(row), [() => next.value, '[data-testid=places-title]'])">
//
// Gone for another reason, such as a panel that closes by itself: after the change, `giveFocus(['[data-testid=map-menu]'])`.
// To hold whatever has the focus through a change of state: `holdFocus(document.activeElement, nextTick(), [...])`.
//
// An entry is a selector, or a function for a template ref, which is read only after the work. A heading or a panel does well
// as the last of them: it needs no `tabindex` of its own, is read out as it gets the focus, and shows no ring (base.css).
// What leaves through `useLeaving` has its own word for this, `back` (`motion.ts`).
import { nextTick } from 'vue';

/** Something that may have the focus: a selector, or a function that finds it. */
export type Focusable = string | (() => HTMLElement | null | undefined);

/** Whether `element` can have the focus now: it is in the page, and neither off, nor hidden, nor on its way out. */
function usable(element: Element | null | undefined): element is HTMLElement {
    return (
        element instanceof HTMLElement &&
        element.isConnected &&
        !element.matches(':disabled') &&
        !element.closest('[inert]') &&
        // jsdom does not know it.
        element.checkVisibility?.({ visibilityProperty: true }) !== false
    );
}

/**
 * Scrolls to `element`, which was just given the focus, once the page has come to rest: a dialog that closes and a row that
 * leaves or arrives move it after the browser's own scroll, in a low window right out of it. Only for somebody with a
 * keyboard, and only while the focus is still there. `box` is what to show when it is more than the element.
 */
export async function keepInSight(element: HTMLElement, box: Element = element): Promise<void> {
    const page = element.ownerDocument;
    await new Promise((frame) => requestAnimationFrame(frame));
    // A movement without an end (a pulse, a spinner) is not waited for, and jsdom knows none.
    const moving = (page.getAnimations?.() ?? []).filter(
        ({ effect, playState }) => playState === 'running' && Number.isFinite(effect?.getComputedTiming().endTime),
    );
    await Promise.allSettled(moving.map(({ finished }) => finished));
    if (page.activeElement === element && element.matches(':focus-visible')) box.scrollIntoView?.({ block: 'nearest' });
}

/** Puts the focus on the first of `places` that can have it, wherever it is now. For a link that leads somewhere in the page. */
export function focusFirst(places: Focusable[], options?: FocusOptions): void {
    const next = places
        .map((place) => (typeof place === 'string' ? document.querySelector<HTMLElement>(place) : place()))
        .find(usable);
    if (!next) return;
    next.focus(options);
    if (document.activeElement !== next) {
        // A heading, a list or a panel, which only a script may give the focus.
        next.tabIndex = -1;
        next.focus(options);
    }
    if (!options?.preventScroll) void keepInSight(next);
}

/** Puts the focus on the first of `places` that can have it, if the page has dropped it. */
export function giveFocus(places: Focusable[], options?: FocusOptions): void {
    // Dropped: on the page itself, or still on a control that is off now (the browser moves the focus off it only at its next
    // frame, after this).
    const active = document.activeElement;
    if (!active || active === document.body || !usable(active)) focusFirst(places, options);
}

/**
 * Waits for `work` (what the control around the event's `target` started) and, if that control had the focus when it was
 * pressed and the page has dropped it since, puts it on the control again, or on the first of `instead` that can have it. A
 * focus that went elsewhere (the visitor moved on, or the page put it somewhere on purpose) is left alone, and so is a
 * control that never had it (a tap on a touch screen does not focus a button in Safari).
 */
export async function holdFocus(
    target: EventTarget | null,
    work: Promise<unknown>,
    instead: Focusable[] = [],
): Promise<void> {
    const pressed =
        target instanceof Element ? target.closest<HTMLElement>('button, a, input, select, textarea, summary') : null;
    const had = pressed !== null && document.activeElement === pressed;
    try {
        await work;
    } finally {
        // The controls are turned on again by the render that follows the end of the work.
        await nextTick();
        if (had) giveFocus([() => pressed, ...instead]);
    }
}
