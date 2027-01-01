// What pointing at a line on the live map is made of, for both kinds of lines: the marked routes' paths (`route-paths.ts`, in the
// finder's chunk) and the person's own tracks (`track-pointing.ts`, in the map's). One piece, so that they step back as far, take
// as long about it and say a name in the same little label. Its rules are in `css/trip-map.css`, which comes with the map.

/** How long it takes to come forward, step back and return. */
export const FADE_MS = 180;
/**
 * How strong the others are while some are in front: they fade a bit and can still be read, a route's line at 3:1 against the
 * woods and the open ground of our map (WCAG 1.4.11). Over the photograph they keep a casing at every zoom, which shines, so
 * they step further back there.
 */
export const DIM = 0.75;
export const AERIAL_DIM = 0.34;
/** What is this near the nearest one, in px, is not clearly farther: what is in front stays in front. */
export const SHARE_PX = 3;
/** Widths of the light edge and centre of any selected trail, including a person's own walk. */
export const WIDE = [
    ['interpolate', ['linear'], ['zoom'], 7, 6, 10, 8, 13, 10, 16, 12],
    ['interpolate', ['linear'], ['zoom'], 7, 3.2, 10, 4.6, 13, 5.6, 16, 6.6],
] as unknown as [number, number];
/** What is in front stays this long after the pointer has left it, so that nothing blinks from one line to the next. */
export const LEAVE_MS = 90;
/** A label nearer the top than this stands under the pointer. */
const LABEL_ROOM_PX = 64;

/**
 * The label by the pointer: a name and one line under it, over the place or, at the top of the map, under it. It stands in the
 * map's `container`, is never in the pointer's way, and a screen reader has the list instead.
 */
export function pointLabel(container: () => HTMLElement) {
    const label = document.createElement('div');
    label.className = 'route-label';
    label.setAttribute('aria-hidden', 'true');
    const title = document.createElement('strong');
    const line = document.createElement('span');
    label.append(title, line);

    let said = '';
    let half = 0;

    return {
        show(heading: string, facts: string, at: { x: number; y: number }) {
            const map = container();
            if (!label.isConnected) map.append(label);
            // One name at a time: a label that lingers after the pointer has left its line goes as another line takes it.
            for (const other of map.querySelectorAll('.route-label.shown'))
                if (other !== label) other.classList.remove('shown');
            const words = `${heading}\n${facts}`;
            // Measured only when the words change: a pointer that moves asks for no layout of the label.
            if (words !== said) {
                said = words;
                title.textContent = heading;
                line.textContent = facts;
                half = label.offsetWidth / 2;
            }
            label.style.left = `${Math.max(half + 4, Math.min(map.clientWidth - half - 4, at.x))}px`;
            label.style.top = `${at.y}px`;
            label.classList.toggle('below', at.y < LABEL_ROOM_PX);
            label.classList.add('shown');
        },
        hide: () => label.classList.remove('shown'),
        remove: () => label.remove(),
    };
}
