// How the map screen moves when its layout changes (R38, R43): full screen, the finder opening beside or under the map, the bar
// coming and going, a pane that needs the foot of the map. The stylesheet knows the layouts; this
// is the way from one to the next.
//
//   * What stands on the map (the tools, the credits, the notes, the review) glides from where it was to where it is.
//   * The map gets its new size ONCE. Resized on the way it would be drawn again at every frame, so its element covers both the
//     old room and the new while the parts move: it grows before the movement, and shrinks after it, under what has slid over it.
//   * The ground stays where it was on the screen. A map keeps the place at its middle when it is resized; the middle has moved,
//     and `view.resize` is told by how much. A selected route keeps its centre instead, clear of the controls at the edge.
//
// With reduced motion, and where nothing can be animated, the map takes its new size at once.
import { onScopeDispose, watch, type Ref } from 'vue';
import type { MapView } from '../../map/view';
import { PANE_MS, reducedMotion, SCREEN_MS } from '../../motion';
import { glide } from '../../motion-places';

/**
 * What glides: the groups of tools and each tool in them, the layers panel, the review's card, each part of the foot, the
 * finder's button to come in, and the weather's chip and panel. The line at the foot is as wide as the map, so its two ends glide
 * and not the line: its left edge moves with the finder though the credits stand still.
 */
const PARTS =
    '.map-tools-wrap > .map-tools, .map-tools .map-tool, .map-layers-menu, .map-review, .map-foot > :not(.map-credits), .map-scale, .map-credits-button, .map-credits-box, .map-placing-bar, .route-zoom, .map-weather, .wx-panel';

/** Where an element is on the screen: its four edges, in px from the window's top left. */
type Room = Record<'top' | 'right' | 'bottom' | 'left', number>;

const roomOf = (element: Element): Room => {
    const { top, right, bottom, left } = element.getBoundingClientRect();
    return { top, right, bottom, left };
};
const both = (a: Room, b: Room): Room => ({
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
    left: Math.min(a.left, b.left),
});
const same = (a: Room, b: Room) => a.top === b.top && a.right === b.right && a.bottom === b.bottom && a.left === b.left;

/**
 * Moves the screen `root` to its next layout whenever `layout` answers something else. `full` is full screen, which takes a
 * whole screen's time and not a pane's; the stylesheet's slides follow with `--t-stage`.
 */
export function useStage(
    root: Readonly<Ref<HTMLElement | null>>,
    view: MapView,
    full: () => boolean,
    layout: () => unknown[],
    keepCentre: () => boolean,
) {
    let turn = 0;
    let later: ReturnType<typeof setTimeout> | undefined;
    onScopeDispose(() => clearTimeout(later));

    /** Draws the map in `room`, which may reach outside the terrain it stands in; it was seen in `was`. */
    function place(map: HTMLElement, terrain: Room, was: Room, room: Room, kept: boolean) {
        const insets = [
            room.top - terrain.top,
            terrain.right - room.right,
            terrain.bottom - room.bottom,
            room.left - terrain.left,
        ];
        map.style.inset = insets.some((inset) => inset !== 0) ? insets.map((inset) => `${inset}px`).join(' ') : '';
        if (same(was, room)) return;
        // Back has already restored the previous camera by the time the list gets its room.
        if (kept || keepCentre()) return view.resize([0, 0]);
        view.resize([
            (room.left + room.right - was.left - was.right) / 2,
            (room.top + room.bottom - was.top - was.bottom) / 2,
        ]);
    }

    // Called before the page is drawn anew, while everything still stands where it was.
    watch([full, () => layout().join(), keepCentre] as const, async ([fullNow, next], [fullBefore, last, kept]) => {
        if (fullNow === fullBefore && next === last) return;
        const screen = root.value;
        const terrain = screen?.querySelector('.map-terrain');
        const map = screen?.querySelector<HTMLElement>('.map-canvas');
        if (!screen || !terrain || !map) return;
        const mine = ++turn;
        clearTimeout(later);
        const [ms, token] = fullNow === fullBefore ? [PANE_MS, '--t-pane'] : [SCREEN_MS, '--t-screen'];
        screen.style.setProperty('--t-stage', `var(${token})`);
        view.staging = true;
        const was = roomOf(map);
        // The page has its new layout when this answers, and nothing of it has been painted yet.
        await glide(screen.querySelectorAll(PARTS), () => {}, ms);
        if (mine !== turn) return;
        const now = roomOf(terrain);
        const meanwhile = reducedMotion() || !('animate' in map) ? now : both(was, now);
        place(map, now, was, meanwhile, kept);
        if (same(meanwhile, now)) return void (view.staging = false);
        later = setTimeout(() => {
            place(map, roomOf(terrain), roomOf(map), roomOf(terrain), kept);
            view.staging = false;
        }, ms);
    });
}
