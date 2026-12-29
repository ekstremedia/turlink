// The drawing tools change places when a label opens. Only their two empty backgrounds change shape.
import { canMove, EASE, PANE_MS } from '../motion';
import { glide } from '../motion-places';

const timing = { duration: PANE_MS, easing: EASE };

/** Start at the rectangle still on screen, including a slide interrupted by the next press. */
function slide(part: HTMLElement, from: DOMRect) {
    for (const animation of part.getAnimations()) animation.cancel();
    const to = part.getBoundingClientRect();
    const x = from.left - to.left;
    if (!from.width || !to.width || (!x && from.width === to.width)) return;
    return part.animate(
        [{ transform: `translateX(${x}px) scaleX(${from.width / to.width})` }, { transform: 'none' }],
        timing,
    );
}

/** Wait for the neighbouring icons to clear the new label's space. Offsets follow the eased slide. */
function arrive(part: Element) {
    part.animate(
        [
            { opacity: 0, translate: '5px' },
            { opacity: 0, translate: '5px', offset: 0.86 },
            { opacity: 1, translate: '0px' },
        ],
        timing,
    );
}

/** Called before Vue lays out the next tool, whether chosen by pointer, shortcut or command. */
export async function moveDock(dock: HTMLElement, toolChanged: boolean) {
    if (!canMove(dock)) return;
    const surface = dock.querySelector<HTMLElement>('.dock-surface')!;
    const selection = () => dock.querySelector<HTMLElement>('.dock-selection')!;
    const bar = surface.getBoundingClientRect();
    const active = selection().getBoundingClientRect();
    const label = selection().nextElementSibling!;
    const words = label.textContent;
    const was = label.getBoundingClientRect();
    const opacity = was.width ? getComputedStyle(label).opacity : '0';
    const outgoing = dock.querySelector<HTMLElement>('.dock-outgoing')!;
    // The short toolbar on a blank map reveals several tools together.
    const icons = [...dock.querySelectorAll('button > svg, i, .dock-pointer')];
    const hidden = icons.filter((icon) => !icon.getBoundingClientRect().width);
    await glide([...icons, label], () => {
        for (const animation of outgoing.getAnimations()) animation.cancel();
        if (was.width) outgoing.textContent = words;
    });
    if (!dock.isConnected) return;
    slide(surface, bar);
    const marker = selection();
    const moving = slide(marker, active);
    marker.classList.toggle('sliding', !!moving && toolChanged);
    if (moving) moving.onfinish = () => marker.classList.remove('sliding');
    for (const icon of hidden) if (icon.getBoundingClientRect().width) arrive(icon);

    const next = marker.nextElementSibling!;
    const visible = next.getBoundingClientRect().width > 0;
    if (words === next.textContent && Boolean(was.width) === visible) return;
    if (was.width) {
        const x = was.left - dock.getBoundingClientRect().left - dock.clientLeft;
        outgoing.animate(
            [
                { opacity, translate: `${x}px` },
                { opacity: 0, translate: `${x - 7}px`, offset: 0.2 },
            ],
            timing,
        );
    }
    if (visible) arrive(next);
}
