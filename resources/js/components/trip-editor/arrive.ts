// Where the keyboard goes on the page of a walk when one of its tools has closed.
import { nextTick } from 'vue';
import { giveFocus, keepInSight, type Focusable } from '../../focus';

/**
 * Puts a focus that the page dropped on the first of `places` that can have it. The page scrolls there only for
 * somebody with a keyboard: the map stays in sight of a hand that pressed a button on it.
 */
export async function arrive(...places: Focusable[]): Promise<void> {
    await nextTick();
    giveFocus(places, { preventScroll: true });
    const now = document.activeElement;
    const ours = places.some((place) => (typeof place === 'string' ? now?.matches(place) : now && place() === now));
    if (ours) await keepInSight(now as HTMLElement);
}
