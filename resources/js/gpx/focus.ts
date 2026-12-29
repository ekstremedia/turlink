// Keeping the keyboard where it was when a button turns itself off.
//
// Several buttons are disabled while their own edit is being made (the next one would read the trip as it was), and
// undo turns itself off when its last step is taken back. A browser drops the focus of a control that is disabled, to
// the page, and a visitor with a keyboard then starts again from the top. `holdFocus` gives the focus back once the work
// is done: to the same button if it is usable again, otherwise to the first of some others that is.
import { nextTick } from 'vue';

/**
 * Waits for `work` (what the button around the event's `target` started) and, if that button had the focus when it was
 * pressed and the page has dropped it since, puts it on the button again, or on the first of the `instead` selectors that
 * matches an enabled element. A focus that went elsewhere (the visitor moved on, or the page put it somewhere on purpose)
 * is left alone, and so is a button that never had it (a tap on a touch screen does not focus a button in Safari).
 */
export async function holdFocus(
    target: EventTarget | null,
    work: Promise<unknown>,
    instead: string[] = [],
): Promise<void> {
    const pressed = target instanceof Element ? target.closest<HTMLElement>('button') : null;
    const had = pressed !== null && document.activeElement === pressed;
    try {
        await work;
    } finally {
        // The buttons are turned on again by the render that follows the end of the work.
        await nextTick();
        const usable = (element: Element | null): element is HTMLElement =>
            element instanceof HTMLElement && element.isConnected && !(element as HTMLButtonElement).disabled;
        // Dropped: on the page itself, or still on a button that is off now (the browser moves the focus off it only at its
        // next frame, after this).
        const active = document.activeElement;
        if (had && (!active || active === document.body || !usable(active))) {
            const target = [pressed, ...instead.map((selector) => document.querySelector(selector))].find(usable);
            target?.focus();
        }
    }
}
