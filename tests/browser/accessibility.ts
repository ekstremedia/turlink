// The accessibility checks the browser specs share (`accessibility.spec.ts` for /rediger-kart and the landing page,
// `account.spec.ts` and `passkeys.spec.ts` for the account pages): tab through a page and judge every stop, find text
// that is too faint against what is behind it, and run axe-core over the page. The first two are written out, each with
// the number it comes from; axe-core, a development dependency, is a second opinion that knows rules these two do not:
// landmarks, labels, ARIA, duplicate ids, the document's language.
import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';

/** axe-core's own script, read once; it is run in the page with `evaluate`, which a content security policy would not stop. */
const AXE = readFileSync('node_modules/axe-core/axe.min.js', 'utf8');

/**
 * What axe-core finds wrong with the page, one sentence each (the rule, how bad, where). The rule sets are WCAG 2.0 to
 * 2.2 at levels A and AA, as the page promises, and axe's best practices (landmarks, one `h1`, headings in order).
 * `color-contrast` is left to `lowContrast` below, which reads the colours as the browser draws them over the photographs
 * and gradients that axe can only call "incomplete" (it neither passes nor fails them, so asking axe would prove nothing).
 * `within` is the part of the page to judge (the whole document unless another is named).
 */
export async function axeViolations(page: Page, within?: string) {
    await page.evaluate(`if (!window.axe) { ${AXE} }`);
    return page.evaluate(async (within) => {
        const axe = (window as unknown as { axe: any }).axe;
        const result = await axe.run(within ? { include: [within] } : document, {
            runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] },
            rules: { 'color-contrast': { enabled: false } },
        });
        return result.violations.map(
            (violation: any) =>
                `${violation.id} (${violation.impact}): ${violation.nodes
                    .map((node: any) => node.target.join(' '))
                    .join('; ')}`,
        ) as string[];
    }, within);
}

/** What WCAG 2.2 asks of a target (2.5.8 says 24 px; the page keeps to 44 px, as Apple and Google do for touch). */
export const TARGET = 44;

/** The controls that belong to the map's own libraries and are not ours to size: its canvas, and its credits, links in a line of text. */
const OF_THE_MAP = 'canvas, [data-map="host"] a, .map-credits-text a';

export interface Stop {
    tag: string;
    /** What the stop is: the data attribute the page gave it, or its class, so that a failure says where. */
    where: string;
    /** The element's own box, or its label's for a native input that is hidden or tiny and drawn by its label. */
    width: number;
    height: number;
    visible: boolean;
    /** The outline or shadow that shows where the focus is, as the browser computed it. */
    ring: string;
    /** The computed name, in Playwright's rendering ("button \"Name\""). */
    named: string;
    ofMap: boolean;
    /** The stop is inside an open dialog: in a modal one, Tab must never come out to the page behind it. */
    inDialog: boolean;
}

/**
 * Tabs through the whole page, one stop at a time, until the focus leaves it (or comes back to the start), and says
 * what each stop is. The page is left as it was. The Tab key starts at the first heading, so that what comes before it
 * (a toolbar) is left out; `from: 'top'` starts at the very top of the document, which takes the toolbar in.
 * `from: 'dialog'` is for an open modal dialog, where Tab goes round in a ring: it starts from the control that has the
 * focus and ends when the ring is closed, with that control as the last stop.
 */
export async function tabThrough(
    page: Page,
    { from = 'heading' }: { from?: 'heading' | 'top' | 'dialog' } = {},
): Promise<Stop[]> {
    // Put the starting point of the Tab key at the top of the page, on its heading (a blur would leave it where the focus was).
    await page.evaluate((from) => {
        const mark = window as unknown as { tabStart?: Element | null };
        mark.tabStart = from === 'dialog' ? document.activeElement : undefined;
        if (from === 'dialog') return;
        if (from === 'top') {
            // A blur alone leaves the starting point of the Tab key where the focus was: put it before the first
            // element of the page, on a probe that is gone again, so the next Tab is the document's first stop.
            const probe = document.createElement('span');
            probe.tabIndex = -1;
            document.body.prepend(probe);
            probe.focus();
            probe.remove();
            return;
        }
        const heading = document.querySelector('h1') as HTMLElement;
        heading.tabIndex = -1;
        heading.focus();
        heading.removeAttribute('tabindex');
    }, from);
    const stops: Stop[] = [];
    for (let i = 0; i < 150; i++) {
        await page.keyboard.press('Tab');
        const stop = await page.evaluate((ofMap) => {
            const element = document.activeElement as HTMLElement;
            if (!element || element === document.body) return null;
            // A native control that is drawn by its label (the file input of the drop zone, the radio buttons) is judged by the label.
            const label = element instanceof HTMLInputElement ? element.closest('label') : null;
            const box = (label ?? element).getBoundingClientRect();
            // A text field sits in a `.control` box that carries the ring (`.control:focus-within`): the field itself has none.
            const owner = label && element.matches('.sr-only') ? label : (element.closest('.control') ?? element);
            const style = getComputedStyle(owner);
            const ringOf = (css: CSSStyleDeclaration) =>
                (css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0) ||
                (css.boxShadow !== 'none' && css.boxShadow !== '');
            // A ring that stands wider than the control is drawn by a part of it (the drawing of the weather, `.wx-plot`).
            const drawn = getComputedStyle(element, '::after');
            const hasRing =
                ringOf(style) ||
                ringOf(getComputedStyle(element)) ||
                (element.matches(':focus-visible') && drawn.content !== 'none' && ringOf(drawn));
            const shown = getComputedStyle(element);
            return {
                tag: element.tagName.toLowerCase(),
                where:
                    Object.entries(element.dataset)
                        .map(([key, value]) => `${key}=${value}`)
                        .join(' ') || String(element.className).slice(0, 50),
                width: Math.round(box.width),
                height: Math.round(box.height),
                visible: box.width > 0 && box.height > 0 && shown.visibility !== 'hidden' && shown.display !== 'none',
                ring: hasRing ? `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}` : '',
                ofMap: element.matches(ofMap),
                inDialog: element.closest('dialog[open]') !== null,
                // The calendar button inside a date field, which the browser draws and names itself.
                inField: element.matches('input[type="date"]:not(:focus)'),
                // Back where a dialog's ring began.
                back: element === (window as unknown as { tabStart?: Element }).tabStart,
            };
        }, OF_THE_MAP);
        if (!stop) break;
        const { back, inField, ...of } = stop;
        if (inField) continue;
        // Playwright's own accessible-name computation: the same one `getByRole` uses. It has the test's own time and no
        // limit here: on a busy machine a slow answer would pass for a control without a name.
        // That tree leaves out a summary that is only a picture (the map's credits button), whose name is its label.
        const named =
            (await page.locator(':focus').ariaSnapshot()).split('\n')[0] ||
            (await page.evaluate(() => {
                const label = document.activeElement?.matches('summary') && document.activeElement.ariaLabel;
                return label ? `- text: ${label}` : '';
            }));
        stops.push({ ...of, named });
        if (back) break;
    }
    return stops;
}

/**
 * Presses Tab (Shift+Tab with `back`) until the focus is on an element that matches `selector`, and returns how many
 * presses it took. A page whose control cannot be reached fails here, with the stops that were passed.
 */
export async function tabTo(page: Page, selector: string, { back = false, limit = 120 } = {}) {
    const passed: string[] = [];
    for (let presses = 1; presses <= limit; presses++) {
        await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
        const stop = await page.evaluate((selector) => {
            const element = document.activeElement as HTMLElement | null;
            return {
                matches: Boolean(element?.matches(selector)),
                label: `${element?.tagName.toLowerCase()}${element?.dataset?.edit ? `[${element.dataset.edit}]` : ''}`,
            };
        }, selector);
        if (stop.matches) return presses;
        passed.push(stop.label);
    }
    throw new Error(`${selector} cannot be reached by ${back ? 'Shift+' : ''}Tab. Passed: ${passed.join(', ')}`);
}

/** Doubles the browser's own letter size, as its settings do: what is measured in `em` in a media query follows too. */
export async function doubleLetters(page: Page) {
    const browser = await page.context().newCDPSession(page);
    await browser.send('Page.setFontSizes', { fontSizes: { standard: 32 } });
}

/** Whether some of what has the focus is in sight, and not behind something that stays in place over the page (WCAG 2.4.11). */
const inSight = (page: Page) =>
    page.evaluate(() => {
        const element = document.activeElement as HTMLElement;
        // A box that its label draws is judged by the label.
        const owner = (element as HTMLInputElement).labels?.[0]?.contains(element)
            ? element.closest('label')!
            : element;
        const { left, top, width, height } = owner.getBoundingClientRect();
        return [0.1, 0.3, 0.5, 0.7, 0.9].some((x) =>
            [0.1, 0.3, 0.5, 0.7, 0.9].some((y) => {
                const hit = document.elementFromPoint(left + width * x, top + height * y);
                return hit !== null && owner.contains(hit);
            }),
        );
    });

/** Goes through the whole page with Tab and back with Shift+Tab, and sees that no stop is hidden where the focus lands. */
export async function neverHidden(page: Page, where: string) {
    for (const key of ['Tab', 'Shift+Tab']) {
        // From where the keyboard is to the end, and once more from the start.
        let judged = 0;
        for (let presses = 0, ends = 0; presses < 120 && ends < 2; presses++) {
            await page.keyboard.press(key);
            const stop = await page.evaluate(() => {
                const now = document.activeElement as HTMLElement;
                return now === document.body
                    ? ''
                    : now.ariaLabel || now.textContent!.trim() || now.outerHTML.slice(0, 80);
            });
            if (!stop) ends++;
            else {
                judged++;
                await expect.poll(() => inSight(page), `${where}, ${key}: ${stop} is in sight`).toBe(true);
            }
        }
        expect(judged, `${where}, ${key}: the page has stops`).toBeGreaterThan(15);
    }
}

/**
 * Goes on to the control with the Tab key, as somebody without a mouse does, and sees that some of it is in sight where the
 * focus lands: nothing that stays in place on a small window may hide it whole (WCAG 2.4.11).
 */
export async function reach(page: Page, selector: string, way: { back?: boolean } = {}) {
    await tabTo(page, selector, way);
    await expect.poll(() => inSight(page), `${selector} is in sight when it has the focus`).toBe(true);
}

/** Playwright reports a native summary as text, without a role or quotes around its name. */
export const nameOf = (stop: Stop) =>
    stop.tag === 'summary' && stop.named.startsWith('- text: ')
        ? stop.named.slice('- text: '.length)
        : (/"((?:[^"\\]|\\.)*)"/.exec(stop.named)?.[1] ?? '');

/** What is wrong with the stops, one sentence each: not seen, no ring, no name, a key for a name, too small to hit. */
export function faults(stops: Stop[]) {
    const problems: string[] = [];
    for (const stop of stops) {
        const label = `${stop.tag} (${stop.where})`;
        const name = nameOf(stop);
        if (!stop.visible) problems.push(`${label} is a stop but cannot be seen`);
        if (!stop.ring) problems.push(`${label} shows no focus`);
        if (name.trim() === '') problems.push(`${label} has no name`);
        // A text that is the key itself ("gpx.edit.undo") is what a missing translation looks like.
        if (/^[a-z]+(\.[a-z_]+)+$/.test(name)) problems.push(`${label} is named by a key: ${name}`);
        if (!stop.ofMap && (stop.height < TARGET || stop.width < TARGET)) {
            problems.push(`${label} is ${stop.width}x${stop.height} px`);
        }
    }
    // The Tab key did not get stuck: the same control twice in a row is a trap.
    stops.forEach((stop, i) => {
        if (i > 0 && stop.named === stops[i - 1]!.named && stop.where === stops[i - 1]!.where) {
            problems.push(`${stop.tag} (${stop.where}) is a stop twice in a row`);
        }
    });
    return problems;
}

/**
 * All of the above on a state of a page that took some doing to reach, in both themes, switched where the page stands
 * so that the way there is not gone twice. `dialog` judges the open modal dialog alone, round its ring of stops from
 * its first control. `fewest` is how many stops there must be more than, so that a page that drew nothing does not pass.
 * `apart` leaves out the stops whose `where` it matches, for what WCAG lets be smaller (a link in a sentence) or what
 * Playwright's snapshot cannot name (MapLibre's credits button): axe judges them still.
 */
export async function judge(
    page: Page,
    where: string,
    { dialog = false, fewest = 2, apart }: { dialog?: boolean; fewest?: number; apart?: RegExp } = {},
) {
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        const said = `${where}, ${theme}`;
        if (dialog) await page.locator('dialog[open] button').first().focus();
        const all = await tabThrough(page, { from: dialog ? 'dialog' : 'top' });
        const stops = all.filter((stop) => !apart?.test(stop.where));
        expect(stops.length, `${said} has controls to reach`).toBeGreaterThan(fewest);
        expect(stops.map((stop) => nameOf(stop)).filter(Boolean).length, said).toBe(stops.length);
        expect(faults(stops), said).toEqual([]);
        expect(await lowContrast(page, dialog ? 'dialog[open]' : 'body'), said).toEqual([]);
        expect(await faintControls(page, dialog ? 'dialog[open]' : 'body'), said).toEqual([]);
        expect(await axeViolations(page, dialog ? 'dialog[open]' : undefined), said).toEqual([]);
    }
}

/**
 * The pieces of text in the page that are not 4.5:1 (3:1 when large) against what is behind them, as the browser draws
 * them: each element's colour over its own background and its ancestors', white at the bottom. The map's own controls
 * and credits are the library's, and a disabled control is exempt (WCAG 1.4.3). `within` is the part of the page to
 * judge (the main area unless another is named).
 */
export function lowContrast(page: Page, within = 'main') {
    return page.evaluate((within) => {
        // `rgb()`/`rgba()` as numbers of 0-255; a `color-mix()` is computed as `color(srgb r g b / a)` with r, g, b in 0-1.
        const parse = (css: string) => {
            const numbers = css.match(/[\d.]+(?:e-?\d+)?/g)!.map(Number);
            return css.startsWith('color(srgb') ? numbers.map((n, i) => (i < 3 ? n * 255 : n)) : numbers;
        };
        const lin = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        const lum = ([r, g, b]: number[]) => 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
        const over = (top: number[], under: number[]) => {
            const a = top[3] ?? 1;
            return [0, 1, 2].map((i) => top[i]! * a + under[i]! * (1 - a));
        };
        const behind = (element: Element) => {
            const layers: number[][] = [];
            for (let node: Element | null = element; node; node = node.parentElement) {
                // The forecast panel's ground is an empty pane behind what it holds (`weather-box.css`).
                for (const ground of [node, node.querySelector(':scope > .wx-pane')]) {
                    if (!ground) continue;
                    const color = parse(getComputedStyle(ground).backgroundColor);
                    if ((color[3] ?? 1) > 0) layers.push(color);
                }
            }
            return layers.reduceRight((under, layer) => over(layer, under), [255, 255, 255]);
        };
        // Three or more opaque shadows of one colour around the letters, none of them to one side.
        const HALO = /^(rgb\([^)]+\)) 0px 0px \dpx(?:, \1 0px 0px \dpx){2,}$/;
        const bad: string[] = [];
        const walker = document.createTreeWalker(document.querySelector(within)!, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (!node.textContent!.trim()) continue;
            const element = node.parentElement!;
            if (element.closest('[data-map="host"], [disabled], .sr-only, [aria-hidden="true"]')) continue;
            const style = getComputedStyle(element);
            if (style.visibility === 'hidden' || style.display === 'none') continue;
            const size = parseFloat(style.fontSize);
            const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
            // Words over the map have a halo for a ground: it is the first thing around every letter, whatever the map has there.
            const halo = style.textShadow.match(HALO);
            const background = halo ? parse(halo[1]!) : behind(element);
            const a = lum(over(parse(style.color), background));
            const b = lum(background);
            const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
            if (contrast < (large ? 3 : 4.5)) {
                bad.push(`${node.textContent!.trim().slice(0, 30)}: ${contrast.toFixed(2)}:1 (${style.color})`);
            }
        }
        return bad;
    }, within);
}

/**
 * What reaches out to the right of a page that is 320 px wide, the width of a page of 1280 px zoomed to 400 % (WCAG 1.4.10):
 * the page is asked to scroll sideways, or something is cut off at its edge. What scrolls in a box of its own, such as a wide
 * table, and the map are left out. Set the width before the page is opened, so that it is drawn for it.
 */
export function sideways(page: Page, within = 'body') {
    return page.evaluate((within) => {
        const wide: string[] = [];
        const width = document.documentElement.clientWidth;
        if (document.documentElement.scrollWidth > width + 1)
            wide.push(`the page is ${document.documentElement.scrollWidth} px wide in ${width} px`);
        // A sheet scrolls, and would hide this: its words are to fit in it all the same.
        for (const sheet of document.querySelectorAll<HTMLElement>('dialog[open]'))
            if (sheet.scrollWidth > sheet.clientWidth + 1)
                wide.push(`an open dialog holds ${sheet.scrollWidth} px in ${sheet.clientWidth} px`);
        for (const element of document.querySelector(within)!.querySelectorAll<HTMLElement>('*')) {
            if (element.closest('[data-map="host"], svg, .sr-only, [aria-hidden="true"], [inert]')) continue;
            const holds = [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim());
            if (!holds && !element.matches('button, a, input, select, textarea, img')) continue;
            const box = element.getBoundingClientRect();
            if (
                !box.width ||
                !box.height ||
                !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
            )
                continue;
            if (box.right <= width + 1 && box.left >= -1) continue;
            let scrolls = false;
            for (let up = element.parentElement; up && !scrolls; up = up.parentElement)
                scrolls =
                    up !== document.body &&
                    /auto|scroll/.test(getComputedStyle(up).overflowX) &&
                    up.scrollWidth > up.clientWidth;
            if (!scrolls)
                wide.push(
                    `${element.tagName.toLowerCase()}.${String(element.className).slice(0, 40)} from ${Math.round(box.left)} to ${Math.round(box.right)} px: ${element.textContent!.trim().slice(0, 30)}`,
                );
        }
        return wide;
    }, within);
}

/** The text spaced out as far as WCAG 1.4.12 lets a person do it. */
const SPACED =
    '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; transition: none !important } p { margin-bottom: 2em !important }';

/** What leaves the window to the side when the text is spaced out. The page is left as it was. */
export async function sidewaysWhenSpaced(page: Page, within = 'body') {
    const style = await page.addStyleTag({ content: SPACED });
    const wide = await sideways(page, within);
    await style.evaluate((element) => (element as HTMLStyleElement).remove());
    return wide;
}

/**
 * The words that are cut off when a person spaces the text out as WCAG 1.4.12 lets them: lines of 1.5, letters 0.12 em and words
 * 0.16 em apart, and room after a paragraph. Only what was whole before counts. The page is left as it was.
 */
export function clippedWhenSpaced(page: Page, within = 'body') {
    return page.evaluate(
        ([within, spaced]) => {
            const cut = () => {
                const found = new Map<Text, string>();
                const walker = document.createTreeWalker(document.querySelector(within)!, NodeFilter.SHOW_TEXT);
                for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
                    if (!node.data.trim()) continue;
                    const element = node.parentElement!;
                    if (
                        element.closest(
                            '[data-map="host"], svg, .sr-only, [aria-hidden="true"], [inert], script, style',
                        )
                    )
                        continue;
                    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
                    const range = document.createRange();
                    range.selectNodeContents(node);
                    const box = range.getBoundingClientRect();
                    if (!box.width) continue;
                    for (
                        let up: Element | null = element;
                        up && up !== document.documentElement;
                        up = up.parentElement
                    ) {
                        const style = getComputedStyle(up);
                        const edge = up.getBoundingClientRect();
                        const across =
                            /hidden|clip/.test(style.overflowX) &&
                            (box.right > edge.right + 2 || box.left < edge.left - 2);
                        // The letters are lower than their line, so a line that sticks out a little has lost nothing.
                        const down =
                            /hidden|clip/.test(style.overflowY) &&
                            (box.bottom > edge.bottom + 4 || box.top < edge.top - 4);
                        // What can be scrolled to is not lost.
                        if (/auto|scroll/.test(style.overflowY + style.overflowX)) break;
                        if (across || down) {
                            found.set(
                                node,
                                `${node.data.trim().slice(0, 40)} (in ${up.tagName.toLowerCase()}.${String(up.className).slice(0, 40)})`,
                            );
                            break;
                        }
                    }
                }
                return found;
            };
            const before = cut();
            const style = document.createElement('style');
            style.textContent = spaced;
            document.head.append(style);
            const after = cut();
            style.remove();
            return [...after].filter(([node]) => !before.has(node)).map(([, said]) => said);
        },
        [within, SPACED] as const,
    );
}

/**
 * The controls that cannot be told from what is behind them by 3:1 (WCAG 1.4.11): the drawing of a button or link without words,
 * and the edge or ground of a field. A control that is disabled is exempt. What is over the map or a photo is judged against the
 * ground the page gives it, so a control without a ground of its own there has to be looked at.
 */
export function faintControls(page: Page, within = 'body') {
    return page.evaluate((within) => {
        const parse = (css: string) => {
            const numbers = css.match(/[\d.]+(?:e-?\d+)?/g)?.map(Number) ?? [0, 0, 0, 0];
            return css.startsWith('color(srgb') ? numbers.map((n, i) => (i < 3 ? n * 255 : n)) : numbers;
        };
        const lin = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        const lum = ([r, g, b]: number[]) => 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
        const over = (top: number[], under: number[]) =>
            [0, 1, 2].map((i) => top[i]! * (top[3] ?? 1) + under[i]! * (1 - (top[3] ?? 1)));
        const ratio = (a: number[], b: number[]) =>
            (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
        const behind = (element: Element | null) => {
            const layers: number[][] = [];
            for (let node = element; node; node = node.parentElement) {
                const color = parse(getComputedStyle(node).backgroundColor);
                if ((color[3] ?? 1) > 0) layers.push(color);
            }
            return layers.reduceRight((under, layer) => over(layer, under), [255, 255, 255]);
        };
        const seen = (element: Element) => {
            const box = element.getBoundingClientRect();
            return (
                box.width > 0 &&
                box.height > 0 &&
                element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
            );
        };
        const where = (element: Element) =>
            `${element.tagName.toLowerCase()} ${element.getAttribute('data-testid') ?? element.getAttribute('aria-label') ?? element.getAttribute('name') ?? String(element.className).slice(0, 40)}`;
        const faint: string[] = [];
        for (const element of document
            .querySelector(within)!
            .querySelectorAll<HTMLElement>('button, a[href], summary, input, select, textarea')) {
            if (
                !seen(element) ||
                element.closest('[inert], [disabled], [aria-disabled="true"], [data-map="host"] canvas')
            )
                continue;
            if (element.matches('input, select, textarea')) {
                if (element.matches('[type="hidden"], [type="range"], [type="file"], .sr-only')) continue;
                // A box or a dot that the browser draws itself is its own affair.
                if (
                    element.matches('[type="checkbox"], [type="radio"]') &&
                    getComputedStyle(element).appearance === 'auto'
                )
                    continue;
                // The box that is drawn round a bare field, or round a group of them, is the field's own edge.
                const owner = element.closest('.control, .field-group') ?? element;
                const style = getComputedStyle(owner);
                const outside = behind(owner.parentElement);
                const edge =
                    parseFloat(style.borderTopWidth) || parseFloat(style.borderBottomWidth)
                        ? ratio(
                              over(
                                  parse(
                                      parseFloat(style.borderTopWidth) ? style.borderTopColor : style.borderBottomColor,
                                  ),
                                  outside,
                              ),
                              outside,
                          )
                        : 1;
                const ground = ratio(behind(owner), outside);
                if (Math.max(edge, ground) < 3)
                    faint.push(`${where(element)}: edge ${edge.toFixed(2)}:1, ground ${ground.toFixed(2)}:1`);
                continue;
            }
            // Words say what the control is, and `lowContrast` judges them.
            const words = [...element.querySelectorAll<HTMLElement>('*'), element].some(
                (one) =>
                    !one.closest('.sr-only, svg') &&
                    [...one.childNodes].some((node) => node.nodeType === 3 && node.textContent!.trim()) &&
                    seen(one),
            );
            const drawing = element.querySelector('svg');
            if (words || !drawing || !seen(drawing)) continue;
            // A chosen button can have its ground as a part of its own, which glides from one button to the next.
            const plate = [...element.querySelectorAll<HTMLElement>('[aria-hidden="true"]:not(svg)')].find(
                (one) =>
                    !one.childElementCount &&
                    one.getBoundingClientRect().width >= drawing.getBoundingClientRect().width &&
                    (parse(getComputedStyle(one).backgroundColor)[3] ?? 1) === 1,
            );
            const ground = behind(plate ?? drawing);
            const inks = [
                ...drawing.querySelectorAll('path, circle, rect, line, polyline, polygon, use'),
                drawing,
            ].flatMap((shape) => {
                const style = getComputedStyle(shape);
                return [style.stroke, style.fill]
                    .filter((ink) => ink && ink !== 'none' && !ink.startsWith('url'))
                    .map((ink) => ratio(over(parse(ink), ground), ground));
            });
            const best = Math.max(1, ...inks);
            if (best < 3) faint.push(`${where(element)}: ${best.toFixed(2)}:1`);
        }
        return faint;
    }, within);
}
