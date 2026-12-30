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
            const hasRing = ringOf(style) || ringOf(getComputedStyle(element));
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
                // Back where a dialog's ring began.
                back: element === (window as unknown as { tabStart?: Element }).tabStart,
            };
        }, OF_THE_MAP);
        if (!stop) break;
        const { back, ...of } = stop;
        // Playwright's own accessible-name computation: the same one `getByRole` uses. It has the test's own time and no
        // limit here: on a busy machine a slow answer would pass for a control without a name.
        const named = (await page.locator(':focus').ariaSnapshot()).split('\n')[0]!;
        stops.push({ ...of, named });
        if (back) break;
    }
    return stops;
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
 */
export async function judge(page: Page, where: string, { dialog = false, fewest = 2 } = {}) {
    for (const theme of ['dark', 'light']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        const said = `${where}, ${theme}`;
        if (dialog) await page.locator('dialog[open] button').first().focus();
        const stops = await tabThrough(page, { from: dialog ? 'dialog' : 'top' });
        expect(stops.length, `${said} has controls to reach`).toBeGreaterThan(fewest);
        expect(stops.map((stop) => nameOf(stop)).filter(Boolean).length, said).toBe(stops.length);
        expect(faults(stops), said).toEqual([]);
        expect(await lowContrast(page, dialog ? 'dialog[open]' : 'body'), said).toEqual([]);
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
