// The part of the map that no pane lies over: what a fit puts its line in (R38). In the review the card stands at the top and the
// controller sits inside it on wide screens. A phone's controller and the trimmer stand at the foot. They are measured because
// their height is that of what they say, and in a low window they stand at the left with free ground beside them. The forecast is
// at the top left too, from 744 px (R46); a phone's sheet of it is under the map and takes nothing.
import type { Padding } from './trim-layers';

/** Where a pane is laid out in the window, whatever moves it in or out just now. */
export interface Place {
    top: number;
    right: number;
    bottom: number;
    left: number;
}

/** What is left at least of either side for the line, however much the panes and the margins take. */
const LEAST_PX = 24;

/** The credits' line at the foot of the map, with the inset under it. */
const CREDITS_PX = 56;

/** With less than this left either way beside the forecast, a fit leaves it out of account: the line would be a speck. */
const USABLE_PX = 160;

/** The most of the height between the panes that the margins take: a phone's sheet leaves 130 px over the bar, and
 * half of it still holds the words at an outing's start. */
const MARGINS_MOST = 1 / 2;

/** The two margins of one side, smaller where they leave nothing between them. */
export function fitMargins(before: number, after: number, size: number): [number, number] {
    const most = Math.max(0, size - LEAST_PX);
    const by = before + after > most ? most / (before + after) : 1;
    return [before * by, after * by];
}

/**
 * The padding that keeps a line clear of `card` (at the top) and `pane` (at the foot), with `margin` to them and to the map's
 * edges: between the two, at the card's right over the pane, or at the right of both, whichever has most of the map.
 */
export function freeGround(host: Place, card: Place | null, pane: Place | null, margin: Padding): Padding {
    const [width, height] = [host.right - host.left, host.bottom - host.top];
    const [under, above] = [card ? card.bottom - host.top : 0, pane ? host.bottom - pane.top : 0];
    const most = Math.max(0, height - under - above) * MARGINS_MOST;
    const tight = Math.min(1, most / (margin.top + margin.bottom));
    const between = { ...margin, top: under + margin.top * tight, bottom: above + margin.bottom * tight };
    const past = (...places: (Place | null)[]) =>
        margin.left + Math.max(host.left, ...places.map((place) => place?.right ?? 0)) - host.left;
    // The credits' line stands at the foot of what is beside the panes.
    const over = { ...between, left: past(card), top: margin.top, bottom: Math.max(above + margin.bottom, CREDITS_PX) };
    const beside = { ...margin, left: past(card, pane), bottom: Math.max(margin.bottom, CREDITS_PX) };
    const area = ({ left, right, top, bottom }: Padding) =>
        Math.max(0, width - left - right) * Math.max(0, height - top - bottom);
    const free = [over, beside].reduce((most, next) => (area(next) > area(most) ? next : most), between);
    const [left, right] = fitMargins(free.left, free.right, width);
    const [top, bottom] = fitMargins(free.top, free.bottom, height);
    return { left, right, top, bottom };
}

/** The panes over the map: the forecast is one that a fit may leave out of account. */
export interface Panes {
    host: Place;
    card: Place | null;
    forecast: Place | null;
    pane: Place | null;
}

/** The padding clear of all the panes, or of all but the forecast where that leaves too little (a phone on its side). */
export function clearOf({ host, card, forecast, pane }: Panes, margin: Padding): Padding {
    if (!card && forecast) {
        const free = freeGround(host, forecast, pane, margin);
        const wide = host.right - host.left - free.left - free.right;
        const high = host.bottom - host.top - free.top - free.bottom;
        if (Math.min(wide, high) >= USABLE_PX) return free;
    }
    return freeGround(host, card, pane, margin);
}

/**
 * An element's box from the layout alone: a pane on its way in has not arrived, and
 * `getBoundingClientRect` says where it is seen.
 */
export function placeOf(element: HTMLElement): Place {
    let [left, top] = [0, 0];
    for (let at: HTMLElement | null = element; at; at = at.offsetParent as HTMLElement | null) {
        left += at.offsetLeft;
        top += at.offsetTop;
    }
    return { left, top, right: left + element.offsetWidth, bottom: top + element.offsetHeight };
}

/** The panes over the map just now, or `null` with none, or none in sight (full screen). */
export function panesOver(host: HTMLElement): Panes | null {
    const map = placeOf(host);
    const shown = (selector: string) => {
        const element = host.closest('.map-screen')?.querySelector<HTMLElement>(`${selector}:not([inert])`);
        return element ? placeOf(element) : null;
    };
    const card = shown('.map-review');
    const panel = shown('.wx-panel');
    const forecast = panel && panel.top < map.bottom ? panel : null;
    const pane = shown('.map-foot > .map-review-controller');
    return card || forecast || pane ? { host: map, card, forecast, pane } : null;
}
