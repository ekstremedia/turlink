// A tooltip or a popup of something on the map. The browser's top layer paints it over all that always stands on the map,
// such as the weather, whatever part of the page it was drawn in.

/** Lift it, placed in the window from then on. False where the browser cannot: it is then placed where it was drawn. */
export function lift(part: HTMLElement) {
    if (!('showPopover' in part)) return false;
    part.popover = 'manual';
    part.showPopover();
    return true;
}
