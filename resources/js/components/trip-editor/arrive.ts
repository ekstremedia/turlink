// Where the keyboard goes on the page of a walk when one of its tools has closed.
import { nextTick } from 'vue';
import { giveFocus } from '../../focus';

/**
 * Puts a focus that the page dropped on the first of the selectors `places` that can have it. The page scrolls there only for
 * somebody with a keyboard: the map stays in sight of a hand that pressed a button on it.
 */
export async function arrive(...places: string[]): Promise<void> {
    await nextTick();
    giveFocus(places, { preventScroll: true });
    const now = document.activeElement;
    if (places.some((place) => now?.matches(place)) && now?.matches(':focus-visible'))
        now.scrollIntoView({ block: 'nearest' });
}
