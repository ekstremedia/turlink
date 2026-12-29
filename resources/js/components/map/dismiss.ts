// What a menu of the map screen does when the person goes elsewhere: it closes. A press outside it closes it (the map, another
// control), and so does the focus leaving it (Tab out of its last entry, or a click that lands on a control outside). Escape is
// each menu's own, as it also gives the focus back to its button. Shared by the account menu and the layers menu.
import { onBeforeUnmount, onMounted, type Ref } from 'vue';

/**
 * Closes `open` when a press lands outside `root`, and when the focus moves to something outside it. A focus that leaves the
 * window altogether (`relatedTarget` is null) keeps the menu as it was: it is the person coming back to it.
 * Returns the `focusout` handler for the menu's root element.
 */
export function closeWhenLeft(root: Ref<HTMLElement | null>, open: Ref<boolean>) {
    const pressed = (event: Event) => {
        if (open.value && !root.value?.contains(event.target as Node)) open.value = false;
    };
    onMounted(() => document.addEventListener('pointerdown', pressed));
    onBeforeUnmount(() => document.removeEventListener('pointerdown', pressed));

    return function focusOut(event: FocusEvent) {
        const next = event.relatedTarget as Node | null;
        if (open.value && next && !root.value?.contains(next)) open.value = false;
    };
}
