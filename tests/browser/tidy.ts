// What the eye may miss on a page, found by measuring (`docs/design.md`, "Nothing over anything"): words that are cut, words that lie
// under something, two things drawn in one place, and a page wider than its window. `tidy.spec.ts` goes over the pages with it, and any
// spec that has brought a page to a state of its own can ask `untidy(page)` too. It sees what is in the window, so a long page is asked once
// for each windowful (`untidyDown`). It does not see a word cut at its top or foot, nor a sign that lies under something, and it has no
// taste: that things stand on one line and that a page is calm is judged from the pictures (`TURLINK_SHOTS`).
import { type Page } from '@playwright/test';

/** The sizes a page is looked at in: a small phone, a phone with its letters twice as large, a phone on its side, a tablet and a desktop. */
export const SIZES = [
    { tag: 's', width: 360, height: 740, letters: 1 },
    { tag: 'mx', width: 390, height: 844, letters: 2 },
    { tag: 'side', width: 740, height: 360, letters: 1 },
    { tag: 't', width: 820, height: 1180, letters: 1 },
    { tag: 'w', width: 1280, height: 800, letters: 1 },
] as const;
export type Size = (typeof SIZES)[number];

/** The window's size, and letters as large as a person can ask their browser for: every page's type is in rem. */
export async function sized(page: Page, { width, height, letters }: Size) {
    await page.setViewportSize({ width, height });
    if (letters === 1) return;
    await page.addInitScript((times) => {
        const grow = () => document.documentElement?.style.setProperty('font-size', `${times * 100}%`);
        grow();
        document.addEventListener('DOMContentLoaded', grow);
    }, letters);
}

/**
 * The faults that can be seen now in the page, or in the part `within` (what lies behind an open dialog or menu is not looked at),
 * each on a line of its own.
 */
export const untidy = (page: Page, within = 'body') =>
    page.evaluate((selector) => {
        interface Piece {
            element: Element;
            text: string;
            left: number;
            right: number;
            top: number;
            bottom: number;
            room: Room;
        }
        interface Room {
            left: number;
            right: number;
            top: number;
            bottom: number;
        }
        const faults = new Set<string>();
        const root = document.querySelector(selector);
        if (!root) return [`there is no ${selector}`];

        const seen = (element: Element) =>
            element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
            Number(getComputedStyle(element).opacity) > 0.05 &&
            !element.closest('[inert]');
        const name = (element: Element) =>
            element.closest<HTMLElement>('[data-testid]')?.dataset.testid ??
            (element.className.toString().split(' ')[0] || element.tagName.toLowerCase());
        /** The part of the window that shows `element`: what a parent that scrolls or cuts leaves of it. */
        const roomOf = (element: Element): Room => {
            const room = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
            for (
                let part: Element | null = element;
                part && part !== document.documentElement;
                part = part.parentElement
            ) {
                const { overflowX, overflowY, position } = getComputedStyle(part);
                if (/auto|scroll|hidden|clip/.test(overflowX + overflowY)) {
                    const box = part.getBoundingClientRect();
                    room.left = Math.max(room.left, box.left);
                    room.top = Math.max(room.top, box.top);
                    room.right = Math.min(room.right, box.right);
                    room.bottom = Math.min(room.bottom, box.bottom);
                }
                if (position === 'fixed') break;
            }
            return room;
        };
        const shows = (box: DOMRect, room: Room) =>
            box.bottom > room.top + 1 &&
            box.top < room.bottom - 1 &&
            box.right > room.left + 1 &&
            box.left < room.right - 1;

        const pieces: Piece[] = [];
        /** What of a piece can be seen: a long name is cut short with dots. */
        const side = ({ left, right, room }: Piece) =>
            [Math.max(left, room.left), Math.min(right, room.right)] as const;
        /** And between its top and its foot: a line may be half scrolled out of its list. */
        const height = ({ top, bottom, room }: Piece) =>
            [Math.max(top, room.top), Math.min(bottom, room.bottom)] as const;
        const add = (element: Element, text: string, box: DOMRect, room: Room) => {
            const { left, right, top, bottom } = box;
            pieces.push({ element, text, left, right, top, bottom, room });
        };
        const words = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        while (words.nextNode()) {
            const node = words.currentNode as Text;
            const element = node.parentElement!;
            if (!node.data.trim() || /SCRIPT|STYLE|NOSCRIPT|OPTION|TITLE/.test(element.tagName) || !seen(element))
                continue;
            if (element.closest('.sr-only') || getComputedStyle(element).clipPath !== 'none') continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            const room = roomOf(element);
            for (const box of range.getClientRects())
                if (box.width > 1 && box.height > 1 && shows(box, room))
                    add(element, node.data.trim().slice(0, 28), box, room);
        }
        // What stands in a field, or stands in for it, is no text of the page: it is measured in the field's own letters.
        const pen = document.createElement('canvas').getContext('2d')!;
        for (const field of root.querySelectorAll<HTMLInputElement>('input, textarea')) {
            const text = field.type === 'password' ? field.placeholder : field.value || field.placeholder;
            if (!text || /checkbox|radio|range|date|hidden|file/.test(field.type) || !seen(field)) continue;
            const { font, letterSpacing, paddingLeft, paddingRight, borderLeftWidth } = getComputedStyle(field);
            pen.font = font;
            pen.letterSpacing = letterSpacing === 'normal' ? '0px' : letterSpacing;
            const box = field.getBoundingClientRect();
            const room = roomOf(field);
            if (!shows(box, room)) continue;
            const left = box.left + parseFloat(borderLeftWidth) + parseFloat(paddingLeft);
            const wide = pen.measureText(text).width;
            // A person's own words may be longer than the field. What we put there to help says so with dots.
            const inside = field.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
            if (
                !field.value &&
                wide > inside + 1 &&
                getComputedStyle(field).textOverflow !== 'ellipsis' &&
                field.matches('input')
            )
                faults.add(`"${text.slice(0, 28)}" in ${name(field)} is longer than its field`);
            const end = Math.min(left + wide, box.right - parseFloat(paddingRight));
            add(
                field,
                text.slice(0, 28),
                new DOMRect(left, box.top + box.height / 2 - 8, Math.max(2, end - left), 16),
                room,
            );
        }
        const lines = pieces.length;
        for (const element of root.querySelectorAll('svg, img')) {
            if (!seen(element) || element.parentElement!.closest('svg')) continue;
            const box = element.getBoundingClientRect();
            const room = roomOf(element);
            // A picture or a graph is a ground to write on. A sign is not.
            if (box.width > 4 && box.width <= 48 && box.height > 4 && shows(box, room))
                add(element, 'a sign', box, room);
        }

        /** What both belong to: a field's sign lies under the field's own button, and a headline's lines are set close. */
        const whole = (element: Element) => element.closest('label, button, a, h1, .say');
        const paints = (element: Element) => {
            const { backgroundColor, backgroundImage } = getComputedStyle(element);
            const ground = !/^rgba\(.*, 0\)$|^transparent$/.test(backgroundColor) || backgroundImage !== 'none';
            return ground || !(element instanceof HTMLElement) || element instanceof HTMLImageElement;
        };
        /** A heading that stands still while what is under it scrolls: a line on its way past it is no fault. */
        const scrolledUnder = (element: Element, over: Element) => {
            for (let part: Element | null = over; part && !part.contains(element); part = part.parentElement)
                if (getComputedStyle(part).position === 'sticky') return true;
            return false;
        };
        /** What lies over the middle of a piece, if it is another's and hides it. */
        const cover = ({ element, left, right, top, bottom, room }: Piece) => {
            const x = (Math.max(left, room.left) + Math.min(right, room.right)) / 2;
            const y = (Math.max(top, room.top) + Math.min(bottom, room.bottom)) / 2;
            const over = document.elementFromPoint(x, y);
            if (!over || element.contains(over) || over.contains(element)) return null;
            if (whole(over) && whole(over) === whole(element)) return null;
            // A picture lies over the letters that stand in for it.
            if (over instanceof HTMLImageElement && over.parentElement!.contains(element)) return null;
            if (scrolledUnder(element, over)) return null;
            // The room that a finger gets round a link is outside the link's own box, and what has no ground hides nothing.
            const boxes = [...over.getClientRects()];
            const inside = boxes.some((box) => box.left <= x && box.right >= x && box.top <= y && box.bottom >= y);
            return inside && paints(over) ? over : null;
        };

        for (const piece of pieces.slice(0, lines)) {
            const { element, text, left, right, room } = piece;
            const cut = Math.max(room.left - left, right - room.right);
            // Words that end in dots say themselves that there is more, and a row of tabs is scrolled sideways.
            const dots = getComputedStyle(element).textOverflow === 'ellipsis';
            if (cut > 1.5 && !dots && !element.closest('[role="tablist"]'))
                faults.add(`"${text}" in ${name(element)} is cut by ${Math.round(cut)} px`);
            const over = cover(piece);
            if (over) faults.add(`"${text}" in ${name(element)} lies under ${name(over)}`);
        }
        pieces.forEach((one, index) => {
            for (const other of pieces.slice(index + 1)) {
                if (one.element.contains(other.element) || other.element.contains(one.element)) continue;
                if (whole(one.element)?.matches('h1, .say') && whole(one.element) === whole(other.element)) continue;
                const [[from, to], [otherFrom, otherTo]] = [side(one), side(other)];
                const wide = Math.min(to, otherTo) - Math.max(from, otherFrom);
                const [[top, bottom], [otherTop, otherBottom]] = [height(one), height(other)];
                const high = Math.min(bottom, otherBottom) - Math.max(top, otherTop);
                // Lines of one paragraph reach a little into each other, and so do big letters set close.
                if (wide <= 2 || high <= 5 || cover(one) || cover(other)) continue;
                if (scrolledUnder(one.element, other.element) || scrolledUnder(other.element, one.element)) continue;
                faults.add(
                    `"${one.text}" in ${name(one.element)} and "${other.text}" in ${name(other.element)} are in one place`,
                );
            }
        });
        const { scrollWidth } = document.documentElement;
        if (scrollWidth > innerWidth) faults.add(`the page is ${scrollWidth} px wide in a window of ${innerWidth}`);
        return [...faults];
    }, within);

/**
 * `untidy` for a page or a part that is longer than the window: once at its top and once for every windowful after it. What scrolls is
 * put back at its top.
 */
export async function untidyDown(page: Page, within = 'body') {
    const faults = new Set<string>();
    const scroll = (turn: number) =>
        page.evaluate(
            ([selector, turns]) => {
                const root = document.querySelector(selector)!;
                const inner = [root, ...root.querySelectorAll('*')].filter(
                    (part) =>
                        /auto|scroll/.test(getComputedStyle(part).overflowY) &&
                        part.scrollHeight > part.clientHeight + 8,
                );
                const page = document.scrollingElement!;
                const parts = selector === 'body' ? [page, ...inner.filter((part) => part !== page)] : inner;
                let more = false;
                for (const part of parts) {
                    // Some of the last windowful is seen again, so that nothing is only ever seen at an edge.
                    part.scrollTo({ top: turns * (part.clientHeight - 60), behavior: 'instant' });
                    more ||= part.scrollTop + part.clientHeight < part.scrollHeight - 1;
                }
                return more;
            },
            [within, turn] as const,
        );
    for (let turn = 0, more = true; more && turn < 40; turn++) {
        more = await scroll(turn);
        for (const fault of await untidy(page, within)) faults.add(fault);
    }
    await scroll(0);
    return [...faults];
}
