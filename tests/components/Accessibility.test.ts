// Names for everything the /rediger-kart page can be operated with, in each of its four languages, in jsdom: the page is opened with a
// trip, editing is turned on, the drawing tools are out, a point is selected and a suggestion is listed, and then every
// button, link, input, slider and group is asked for its accessible name. Also: every region is named by a heading that
// is there, every drawing is hidden from a screen reader (the graphs' values are text, in the slider and under it), and a
// list of ordinary states (the offer to continue a kept trip, the notice of a new version) is named too.
//
// The browser twin of this file is `tests/browser/accessibility.spec.ts`, which asks a real browser for the name and also
// looks at focus, size and colour, and runs axe-core; this one needs no browser and so runs in every language on every
// change. The rules written out here are the ones the page can break.
import { readFileSync } from 'node:fs';
import { createApp, shallowRef, vaporInteropPlugin } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
// The page fetches the trip view when a file opens. Loaded here first, so that compiling it, a second and more while the
// full check keeps the machine busy, is not part of what a test waits for.
import '../../resources/js/components/TripView.vue';
import UpdateNotice from '../../resources/js/components/UpdateNotice.vue';
import RestoreOffer from '../../resources/js/components/RestoreOffer.vue';
import { coreUrl } from '../../resources/js/gpx/core-url';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import type { Offline } from '../../resources/js/gpx/offline';
import { createSavedCopy } from '../../resources/js/gpx/saved';
import type { SavedStore, StoredCopy } from '../../resources/js/gpx/storage';
import { createViewer } from '../../resources/js/gpx/viewer';
import Gpx from '../../resources/js/pages/Gpx.vue';
import { createI18n, I18N_KEY, type Messages } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { bytesOf, coreParser, fixtureText } from '../unit/support';
import { mountVapor, nextTick } from './mount';

// The map needs WebGL, which jsdom has not: the page gets a stand-in (the real one is checked in the browser).
vi.mock('../../resources/js/map', () => ({
    startTripMap: () => ({
        viewer: { getMap: () => null, onStyleLoad: () => () => {} },
        destroy: () => {},
        setTrack: () => {},
        setSuggestions: () => {},
        watchView: () => () => {},
        heightAt: async () => 1000,
        centre: () => ({ lon: 8.8, lat: 61.5 }),
    }),
}));

const LANGUAGES = { nb, nn, en, es } as Record<string, Messages>;
const wasm = readFileSync('resources/wasm/turlink_core.wasm');
const languages = [
    { code: 'nb', name: 'Norsk bokmål', href: '/rediger-kart' },
    { code: 'nn', name: 'Nynorsk', href: '/nn/rediger-kart' },
    { code: 'en', name: 'English', href: '/en/rediger-kart' },
    { code: 'es', name: 'Español', href: '/es/rediger-kart' },
];

/** Everything that can take the focus or be pressed, as a screen reader would list it. */
const OPERABLE = 'button, a[href], summary, input, select, textarea, [tabindex]:not([tabindex="-1"]), [role="slider"]';

/** The text of an element as a name is made of it: what is shown or hidden from the eye but not from a screen reader. */
function textOf(element: Element): string {
    let text = '';
    for (const node of element.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) text += node.textContent;
        else if (node instanceof Element && node.getAttribute('aria-hidden') !== 'true') text += ` ${textOf(node)} `;
    }
    return text.replace(/\s+/g, ' ').trim();
}

/**
 * The accessible name of `element`, by the order the specification gives: `aria-labelledby`, `aria-label`, the label of a
 * native control, then the content of a control that is named by its content. Enough for this page's markup; a browser
 * test asks the real computation.
 */
function nameOf(element: Element): string {
    const labelledby = element.getAttribute('aria-labelledby');
    if (labelledby) {
        return labelledby
            .split(/\s+/)
            .map((id) => {
                const target = element.ownerDocument.getElementById(id);
                return target ? textOf(target) : '';
            })
            .join(' ')
            .trim();
    }
    const label = element.getAttribute('aria-label');
    if (label?.trim()) return label.trim();
    if (element instanceof HTMLInputElement) {
        const wrapping = element.closest('label');
        if (wrapping) {
            const clone = wrapping.cloneNode(true) as HTMLElement;
            clone.querySelectorAll('input').forEach((input) => input.remove());
            return textOf(clone);
        }
        return '';
    }
    return ['button', 'a', 'summary'].includes(element.tagName.toLowerCase()) ? textOf(element) : '';
}

/** What this page says about one element, for a failure to be found: its tag and its data attributes. */
const describe_ = (element: Element) =>
    `${element.tagName.toLowerCase()}${[...element.attributes]
        .filter((attribute) => attribute.name.startsWith('data-'))
        .map((attribute) => `[${attribute.name}="${attribute.value}"]`)
        .join('')}`;

/** What is wrong with the names under `host`, one sentence each. */
function nameProblems(host: HTMLElement): string[] {
    const problems: string[] = [];
    const operable = [...host.querySelectorAll(OPERABLE)];
    if (operable.length === 0) problems.push('nothing to operate: the page did not render');
    for (const element of operable) {
        const name = nameOf(element);
        if (name === '') problems.push(`${describe_(element)} has no name`);
        // A key shown as it is (`gpx.edit.undo`) or a value that was never filled in (`{name}`) is a text that is missing.
        if (/^[a-z]+(\.[a-z_]+)+$/.test(name)) problems.push(`${describe_(element)} is named by a key: ${name}`);
        if (/[{}]/.test(name)) problems.push(`${describe_(element)} has a placeholder in its name: ${name}`);
    }
    // Drawings are not content: a graph is a slider with its value as text, and the svg inside it is hidden.
    for (const svg of host.querySelectorAll('svg')) {
        if (svg.getAttribute('aria-hidden') !== 'true' && nameOf(svg) === '') {
            problems.push(`an svg is neither hidden nor named: ${describe_(svg)}`);
        }
    }
    for (const image of host.querySelectorAll('img')) {
        if (!image.hasAttribute('alt')) problems.push(`an img has no alt: ${describe_(image)}`);
    }
    // A region is named by a heading that is in the page and has words in it.
    for (const region of host.querySelectorAll('section[aria-labelledby]')) {
        if (nameOf(region) === '') problems.push(`${describe_(region)} is named by a heading with no text`);
    }
    // Two controls with the same name and no other difference are a puzzle for a screen reader's list of buttons.
    const seen = new Map<string, Element>();
    // (What is in a dialog that is not open is not in the page for a screen reader: the Help dialog's example button
    // has the row's words on purpose.)
    for (const element of operable.filter(
        (item) => item.matches('button, a[href], summary') && !item.closest('dialog:not([open])'),
    )) {
        const key = `${element.tagName}:${nameOf(element)}`;
        const twin = seen.get(key);
        if (twin && nameOf(element) !== '') problems.push(`${describe_(element)} and ${describe_(twin)} share a name`);
        seen.set(key, element);
    }
    return problems;
}

// ---------------------------------------------------------------------------------------------
// The page

let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
    forgetStyle();
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
            url === '/map/outdoor.json'
                ? Response.json({ version: 8 })
                : url === coreUrl
                  ? new Response(wasm)
                  : new Response(fixtureText('spikes-timed')),
        ),
    );
});
afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
});

function mountPage(locale: string) {
    const host = document.createElement('div');
    document.body.append(host);
    app = createApp(Gpx as never, { languages, tilesUrl: '/tiles' });
    app.use(vaporInteropPlugin);
    app.provide(
        I18N_KEY,
        createI18n(() => ({ locale, messages: LANGUAGES[locale]! })),
    );
    app.mount(host);
    return host;
}

const click = async (host: HTMLElement, selector: string) => {
    host.querySelector<HTMLElement>(selector)!.click();
    await nextTick();
};

describe('the page, in every language, with a trip open and every tool out', () => {
    for (const { code: locale, name } of languages) {
        it(`${locale}: names every control, hides every drawing and says what each region is`, async () => {
            const host = mountPage(locale);
            // Before anything is open: the drop zone, the example, the drawing, the language links.
            expect(nameProblems(host)).toEqual([]);
            const before = host.querySelectorAll(OPERABLE).length;

            // A trip with times, sensors-free, and spikes to suggest; then everything the editor can show.
            const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
            Object.defineProperty(input, 'files', {
                value: [new File([fixtureText('spikes-timed')], 'spikes.gpx')],
                configurable: true,
            });
            input.dispatchEvent(new Event('change', { bubbles: true }));
            await vi.waitFor(() => expect(host.querySelector('[data-graph="plot"]')).not.toBeNull());
            expect(host.querySelector('[data-suggest="item"]')).toBeNull();

            await click(host, '[data-edit="toggle"]');
            await vi.waitFor(() => expect(host.querySelector('[data-suggest="item"]')).not.toBeNull());
            await click(host, '[data-edit="tool-draw"]');
            // Select a point with the key on the first graph, as a keyboard visitor does, so the point's buttons are on.
            const plot = host.querySelector<HTMLElement>('[data-graph="plot"]')!;
            plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
            await vi.waitFor(() => expect(host.querySelector('[data-edit="readout"]')!.textContent).toMatch(/\d/));

            expect(host.querySelectorAll(OPERABLE).length).toBeGreaterThan(before + 25);
            expect(nameProblems(host)).toEqual([]);
            await click(host, '[data-edit="tool-select"]');
            await click(host, '[data-edit="tool-select"]');
            expect(host.querySelector('[data-edit="group"]')?.getAttribute('aria-pressed')).toBe('true');
            expect(nameProblems(host)).toEqual([]);

            // The graphs' values are text: the slider's value text is a sentence that says a number, and the tabs' reading
            // beside the graph says the same two numbers in few characters.
            const sentence = plot.getAttribute('aria-valuetext')!;
            const readout = host.querySelector('[data-graph="readout"]')!.textContent!.trim();
            expect(sentence).toMatch(/\d/);
            expect(readout).toMatch(/\d.* · .*\d/);
            expect(host.querySelector('[role="tablist"]')!.getAttribute('aria-label')).not.toBe('');
            for (const tab of host.querySelectorAll('[role="tab"]')) expect(nameOf(tab)).not.toBe('');
            expect(plot.getAttribute('role')).toBe('slider');
            expect(plot.getAttribute('aria-valuemin')).toBe('0');
            expect(Number(plot.getAttribute('aria-valuemax'))).toBeGreaterThan(0);
            // Live regions are in the page from the start, so a screen reader reads what appears in them.
            expect(host.querySelectorAll('[role="status"]').length).toBeGreaterThanOrEqual(4);
            expect(host.querySelector('[role="alert"]')).not.toBeNull();
            // The closed switcher names the current language. Its links each use their own language.
            const menu = host.querySelector('.toolbar details.lang')!;
            expect(nameOf(menu.querySelector('summary')!)).toBe(`${LANGUAGES[locale]!['common.language']}: ${name}`);
            const links = [...menu.querySelectorAll('a')];
            expect(links.map((link) => link.getAttribute('lang'))).toEqual(Object.keys(LANGUAGES));
            expect(links.map(nameOf)).toEqual(languages.map((language) => language.name));
            expect(links.filter((link) => link.getAttribute('aria-current') === 'page').map(nameOf)).toEqual([name]);
        });
    }

    it('names the buttons in the language of the page, not in Bokmål, in each of the others', async () => {
        const names = async (locale: string) => {
            const host = mountPage(locale);
            await click(host, '[data-open="draw"]');
            await vi.waitFor(() =>
                expect(host.querySelector('[data-edit="tool-pan"]')?.getAttribute('aria-pressed')).toBe('true'),
            );
            expect(nameProblems(host)).toEqual([]);
            await click(host, '[data-edit="tool-draw"]');
            expect(host.querySelector('[data-edit="draw"]')).not.toBeNull();
            const found = [...host.querySelectorAll('button')].map(nameOf);
            app!.unmount();
            app = undefined;
            document.body.innerHTML = '';
            return found;
        };
        const bokmal = await names('nb');
        for (const locale of ['en', 'es']) {
            const other = await names(locale);
            // Spanish and English share no sentence of the page's with Bokmål: none of their buttons reads as Bokmål's.
            expect(other.filter((name) => bokmal.includes(name))).toEqual([]);
        }
    });
});

// ---------------------------------------------------------------------------------------------
// The two parts of the page that are there only sometimes

describe('the notice of a new version', () => {
    for (const locale of Object.keys(LANGUAGES)) {
        it(`${locale}: its sentence is in a live region and its button has a name`, async () => {
            const offline = {
                updateReady: shallowRef(true),
                updateBlocked: shallowRef(true),
                updateStalled: shallowRef(true),
                tilesKept: shallowRef(false),
                start: () => {},
                applyUpdate: async () => {},
                clearTiles: async () => true,
            } satisfies Offline;
            const host = mountVapor(
                UpdateNotice,
                { offline, tripOpen: false },
                { locale, messages: LANGUAGES[locale]! },
            );

            expect(nameProblems(host)).toEqual([]);
            expect(host.querySelector('[data-update="apply"]')).not.toBeNull();
            expect(host.querySelector('[role="status"]')!.textContent!.trim()).toContain(
                LANGUAGES[locale]!['gpx.update.ready']!,
            );
        });
    }
});

describe('the offer to continue a kept trip', () => {
    const copy: StoredCopy = {
        id: 'x',
        name: 'loop.gpx',
        savedAt: 1,
        bytes: bytesOf(fixtureText('loop')),
        journal: Float64Array.of(4, 5, Number.NaN, Number.NaN, Number.NaN),
    };
    const store: SavedStore = {
        info: async () => ({ id: copy.id, name: copy.name, savedAt: copy.savedAt }),
        load: async () => copy,
        save: async () => {},
        remove: async () => {},
    };

    for (const locale of Object.keys(LANGUAGES)) {
        it(`${locale}: both buttons have a name: the one that carries on says which trip, the icon alone says what it removes`, async () => {
            const viewer = createViewer(coreParser());
            const messages = LANGUAGES[locale]!;
            const keep = createSavedCopy(
                viewer,
                createI18n(() => ({ locale, messages })),
                store,
            );
            await keep.check();
            const host = mountVapor(RestoreOffer, { keep, open: false }, { locale, messages });

            // The two of the row, and the dialog that asks before removing: close, cancel and remove.
            expect(host.querySelectorAll('button')).toHaveLength(5);
            expect(nameProblems(host)).toEqual([]);
            expect(nameOf(host.querySelector('[data-keep="confirm-cancel"]')!)).toBe(
                messages['gpx.keep.confirm.cancel'],
            );
            expect(nameOf(host.querySelector('[data-keep="confirm-remove"]')!)).toBe(
                messages['gpx.keep.confirm.remove'],
            );
            expect(nameOf(host.querySelector('[data-keep="restore"]')!)).toBe(
                `${messages['gpx.keep.offer.restore']} loop.gpx`,
            );
            expect(nameOf(host.querySelector('[data-keep="remove-offer"]')!)).toBe(messages['gpx.keep.remove']);
        });
    }
});
