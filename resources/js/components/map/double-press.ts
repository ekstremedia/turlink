// A double press on a button that toggles or steps back is one gesture: its second press does nothing.
/** A press this soon after one that acted is a part of the same gesture. */
const SAME_PRESS_MS = 400;

/**
 * Whether `event` is a second press of a gesture that acted at `acted`, on the events' own clock: the click's count says so,
 * or the time does, as a phone may count each of two taps as a first one.
 */
export const secondPress = (event: MouseEvent, acted: number) =>
    event.detail > 1 || event.timeStamp - acted < SAME_PRESS_MS;

/** What the map can hear of a press: MapLibre zooms on `dblclick`, and on two touches by itself. */
const PRESS = ['pointerdown', 'mousedown', 'touchstart', 'click', 'dblclick'] as const;

/** How far apart two presses of one gesture land, in px: a finger is not a mouse. */
const SAME_PLACE = 30;

/**
 * Keeps the second press of the gesture that began with `first` from the map, which lies under what the first one took away: it
 * would zoom there. A press elsewhere, on the map or not, is another one and is let through.
 */
export function keepFromMap(first: MouseEvent) {
    keepSecondPressFrom(first, document.querySelector('.map-canvas'));
}

/** Protect the control that appeared under the finger without delaying a press elsewhere. */
export function keepSecondPressFrom(first: MouseEvent, target: Element | null) {
    if (!target) return;
    const forget = () => {
        for (const type of PRESS) target.removeEventListener(type, stop, { capture: true });
    };
    const stop = (event: Event) => {
        const { clientX, clientY } = (event as TouchEvent).touches?.[0] ?? (event as MouseEvent);
        const near = Math.hypot(clientX - first.clientX, clientY - first.clientY) < SAME_PLACE;
        // An intervening press can open another route with Back in exactly the same place.
        if (!near || !secondPress(event as MouseEvent, first.timeStamp)) return forget();
        event.stopPropagation();
        event.preventDefault();
    };
    for (const type of PRESS) target.addEventListener(type, stop, { capture: true, passive: false });
    // Twice as long: the events of one press come one after another, and its `dblclick` last.
    setTimeout(forget, 2 * SAME_PRESS_MS);
}
