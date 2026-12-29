// How the weather chip becomes the forecast panel, and the panel the chip again (R43 and R46 of docs/map-screen.md): one thing
// that opens and closes. The panel is laid out at its full size from the first frame, and these move, all together:
//
//   * the pane, the panel's empty ground, by its size and corners, from the chip's rectangle to its own;
//   * the cards below it, which slide by exactly the distance its lower edge travels;
//   * the forecast, which is cut to the same rectangle and never laid out again;
//   * the panel's symbol and degrees, from the chip's;
//   * the whole panel, by `translate`, where it does not stand at the chip's height: a phone's sheet. The chip, whose other words
//     fade over the pane, goes along.
//
// A size and a cut are not among R43's three properties: this is its one exception. What fades is CSS (`weather-box.css`), and
// there the chip has no ground of its own while the panel is on the screen. `stage.ts` moves both parts by
// `transform`, which is left to it.
import { canMove, EASE, SCREEN_MS } from '../../motion';

/** The animations of this file, by which the next turn finds them. */
const GROW = 'grow';
/** What they move, one part or another. */
const MOVED = [
    'translate',
    'scale',
    'left',
    'top',
    'width',
    'height',
    'borderRadius',
    'boxShadow',
    'clipPath',
    'zIndex',
] as const;

type Part = HTMLElement | SVGElement;
/**
 * In every movement, and the same all the way: a browser moves `translate` apart from the page's own thread and a size never, and
 * on a busy phone the forecast would run ahead of its edge. With a property like this in it, all of a
 * movement stays on that thread.
 */
const TOGETHER = { order: '0' };
/** Over the terrain's parts while a phone's sheet passes the credits on its way (`weather-box.css`). */
const zIndex = 'var(--over, 1)';

type Look = Partial<Record<(typeof MOVED)[number], string>>;
/** How a part looks where the chip is, and in the open panel. */
type Ends = { chip: Look; open: Look };

const growing = (part: Part) => part.getAnimations().find(({ id }) => id === GROW);

/** How a part on its way looks just now, or nothing for one at rest. */
function seen(part: Part): Look | undefined {
    if (!growing(part)) return undefined;
    const style = getComputedStyle(part);
    return Object.fromEntries(MOVED.map((name) => [name, style[name]]));
}

/** Where a part stands, without what `glide` (`motion-places.ts`) moves it by just now. */
function placeOf(part: Part) {
    const { left, top } = part.getBoundingClientRect();
    const { e, f } = new DOMMatrixReadOnly(getComputedStyle(part).transform);
    return { left: left - e, top: top - f };
}

/** The two ends of every part, measured with nothing of this file on its way. */
function endsOf(panel: HTMLElement, chip: HTMLElement, below: Part[]): Map<Part, Ends> {
    const find = <T extends Part>(within: Element, selector: string) => within.querySelector<T>(selector);
    const [pane, room] = [find<HTMLElement>(panel, '.wx-pane')!, find<HTMLElement>(panel, '.wx-room')!];
    const [panelAt, chipAt] = [placeOf(panel), placeOf(chip)];
    const [panelBox, chipBox] = [panel.getBoundingClientRect(), chip.getBoundingClientRect()];
    /** Down from the panel's place to the chip's. */
    const down = chipAt.top - panelAt.top;
    /** The chip's left edge in the panel; its top is the panel's own, once the panel is `down` there. */
    const edge = chipAt.left - panelAt.left;
    const within = (part: Part) => {
        const { left, top, right, bottom } = part.getBoundingClientRect();
        return {
            left: left - panelBox.left,
            top: top - panelBox.top,
            right: right - panelBox.left,
            bottom: bottom - panelBox.top,
        };
    };
    const [paneAt, roomAt] = [within(pane), within(room)];
    const [paneStyle, roomStyle] = [getComputedStyle(pane), getComputedStyle(room)];
    /** The hairline, which the forecast is inside. */
    const line = pane.clientLeft;
    const corner = parseFloat(getComputedStyle(chip).borderTopLeftRadius);
    const cut = [
        line - roomAt.top,
        roomAt.right - (edge + chipBox.width - line),
        roomAt.bottom - (chipBox.height - line),
        edge + line - roomAt.left,
    ];

    const ends = new Map<Part, Ends>([
        [panel, { chip: { translate: `0px ${down}px`, zIndex }, open: { translate: '0px 0px', zIndex } }],
        [chip, { chip: { translate: '0px 0px', zIndex }, open: { translate: `0px ${-down}px`, zIndex } }],
        [
            pane,
            {
                chip: {
                    left: `${pane.offsetLeft + edge - paneAt.left}px`,
                    top: `${pane.offsetTop - paneAt.top}px`,
                    width: `${chipBox.width}px`,
                    height: `${chipBox.height}px`,
                    borderRadius: `${corner}px`,
                    // The chip's own is off while the panel is on the screen; this is the same (`.glass`).
                    boxShadow: 'var(--lift)',
                },
                // By the panel's size, not in px: a warning that comes meanwhile makes the panel higher.
                open: {
                    left: `${pane.offsetLeft}px`,
                    top: `${pane.offsetTop}px`,
                    width: `calc(100% + ${2 * line}px)`,
                    height: `calc(100% + ${2 * line}px)`,
                    borderRadius: paneStyle.borderTopLeftRadius,
                    boxShadow: paneStyle.boxShadow,
                },
            },
        ],
        [
            room,
            {
                chip: { clipPath: `inset(${cut.map((px) => `${px}px`).join(' ')} round ${corner - line}px)` },
                open: { clipPath: `inset(0px 0px 0px 0px round ${roomStyle.borderTopLeftRadius})` },
            },
        ],
    ]);
    for (const [own, chips] of [
        ['.wx-now > .wx-symbol', '.wx-symbol'],
        ['.wx-degrees', '.map-weather-degrees'],
    ] as const) {
        const [part, other] = [find<Part>(panel, own), find<Part>(chip, chips)];
        if (!part || !other) continue;
        const [to, from] = [within(part), other.getBoundingClientRect()];
        const scale = from.width / (to.right - to.left);
        // By the middle of the two lines of text: the letters stand alike in both, whatever the lines' heights are.
        const middle = from.top - chipBox.top + from.height / 2;
        const x = edge + from.left - chipBox.left - to.left;
        const y = middle - (scale * (to.bottom - to.top)) / 2 - to.top;
        ends.set(part, {
            chip: { translate: `${x}px ${y}px`, scale: `${scale}` },
            open: { translate: '0px 0px', scale: '1' },
        });
    }
    // The following cards keep their own size and spacing as the leading card grows or shrinks.
    for (const card of below) {
        ends.set(card, {
            chip: { translate: `0px ${down + chipBox.height - panelBox.height}px` },
            open: { translate: '0px 0px' },
        });
    }
    return ends;
}

/**
 * Opens the panel out of the chip, or closes it round the chip. Called when the page is laid out for it and before it is painted.
 * Every part goes from how it is seen now, so a press on the way turns it all round. Answers whether there was a chip to grow
 * out of or to go back to: without one nothing here moves, and what was on its way is at its end.
 */
export function grow(panel: HTMLElement, opening: boolean): boolean {
    if (!canMove(panel) || !('animate' in panel)) return true;
    // The warnings' sign alone is no weather, and has nothing the panel could close round.
    const chip = document.querySelector<HTMLElement>(
        `.map-weather:not(.map-weather-alone)${opening ? '' : ':not([inert])'}`,
    );
    if (!chip) {
        for (const animation of panel.getAnimations({ subtree: true })) if (animation.id === GROW) animation.finish();
        return false;
    }
    const below = [...(panel.closest('.wx-cards')?.querySelectorAll<HTMLElement>(':scope > .wx-panel ~ *') ?? [])];
    const parts = [
        panel,
        chip,
        ...below,
        ...panel.querySelectorAll<Part>('.wx-pane, .wx-room, .wx-symbol, .wx-degrees'),
    ];
    const looks = new Map(parts.map((part) => [part, seen(part)]));
    for (const part of parts) growing(part)?.cancel();
    for (const [part, { chip: atChip, open }] of endsOf(panel, chip, below)) {
        const [start, end] = opening ? [atChip, open] : [open, atChip];
        const look = looks.get(part);
        const from = look
            ? Object.fromEntries(Object.keys(end).map((name) => [name, look[name as keyof Look]!]))
            : start;
        part.animate(
            [
                { ...from, ...TOGETHER },
                { ...end, ...TOGETHER },
            ],
            {
                id: GROW,
                duration: SCREEN_MS,
                easing: EASE,
                // What goes stays where it ended until it is taken away.
                fill: (opening ? part === chip : panel.contains(part)) ? 'forwards' : 'none',
            },
        );
    }
    return true;
}
