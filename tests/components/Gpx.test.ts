// The /rediger-kart page as a whole in jsdom: a virtual-DOM page made of Vapor components, with the reader
// running on the main thread (jsdom has no workers, which is the fallback path) over the REAL
// WebAssembly core (`npm run build:wasm`), served by the stand-in `fetch`. Files come in the three
// ways, a refusal shows its own message in an alert, and nothing is requested but the example, the
// core's module (once, when the first file is opened, never before) and, once a trip is shown, the
// map's style (the map's code itself is replaced by a stand-in here: it needs WebGL, and
// tests/browser/map.spec.ts runs the real one).
import { readFileSync } from 'node:fs';
import { IDBFactory } from 'fake-indexeddb';
import { createApp, nextTick, vaporInteropPlugin } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
// Compile the view, editor and reader before the tests. The page waits for both view and editor to show the totals,
// and compiling the editor alone can take longer than the assertion on a busy machine.
import '../../resources/js/components/TripView.vue';
import '../../resources/js/gpx/file-editor';
import { journalRecord } from '../../resources/js/gpx/journal-entry';
import { createReader } from '../../resources/js/gpx/parse';
import type { WorkerRequest } from '../../resources/js/gpx/parse.worker';
import { DATABASE, idbStore } from '../../resources/js/gpx/storage';
import { coreUrl } from '../../resources/js/gpx/core-url';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import { tripViewSource } from '../../resources/js/gpx/trip-view';
import Gpx from '../../resources/js/pages/Gpx.vue';
import { createI18n, I18N_KEY } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import { fixtureText } from '../unit/support';
import { inertia } from './inertia-stub';
import { easing } from './mount';
import { dismissDialog } from './dialog';

// The page asks the Inertia router to take `#example` out of the address; there is no Inertia app here to answer.
vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

// The map's code is a dynamic import of the page; this stand-in counts how often a map is started and
// destroyed. The import and the style request are made together, when the map component is mounted, so
// "no style request, no map component" is what "none of the map's code is loaded" looks like here (the
// bundle test pins it in the built files).
const map = vi.hoisted(() => ({
    started: [] as unknown[],
    destroyed: 0,
    tracks: [] as unknown[],
    // The terrain under a drawn point: 1 000 m.
    height: async (): Promise<number | null> => 1000,
}));
vi.mock('../../resources/js/map', () => {
    return {
        startTripMap: (options: unknown) => {
            map.started.push(options);
            return {
                viewer: { getMap: () => null, onStyleLoad: () => () => {} },
                destroy: () => void map.destroyed++,
                setTrack: (track: unknown) => void map.tracks.push(track),
                setSuggestions: () => {},
                watchView: () => () => {},
                heightAt: () => map.height(),
                // The middle of the map is in Jotunheimen.
                centre: () => ({ lon: 8.8, lat: 61.5 }),
            };
        },
    };
});

const languages = [{ code: 'nb', name: 'Norsk bokmål', href: '/rediger-kart' }];
const STYLE = '/map/outdoor.json';
/** How often the page (the one virtual-DOM component) has been rendered again since it was mounted. */
const renders = { updates: 0 };

const CORE = coreUrl;
const wasm = readFileSync('resources/wasm/turlink_core.wasm');

/**
 * A `fetch` that answers the example with `gpx`, the style with an empty one and the core's module
 * with the real file (or with what `core` makes), and records every address.
 */
function fetchOf(gpx = fixtureText('waypoints'), core: () => Response = () => new Response(wasm)) {
    return vi.fn(async (url: string) =>
        url === STYLE ? Response.json({ version: 8 }) : url === CORE ? core() : new Response(gpx),
    );
}
let app: ReturnType<typeof createApp> | undefined;

// The page keeps the style it fetched for the life of the page; each test is a new page load.
beforeEach(() => {
    forgetStyle();
    vi.stubGlobal('fetch', fetchOf());
    // jsdom has the dialog element but not its modal behaviour: the toolbar's "Help" dialog calls these two.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});
afterEach(() => {
    app?.unmount();
    app = undefined;
    map.started.length = 0;
    map.tracks.length = 0;
    map.destroyed = 0;
    renders.updates = 0;
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
});

function mountPage(locale = 'nb', messages: Record<string, string> = nb) {
    const host = document.createElement('div');
    document.body.append(host);
    app = createApp(Gpx as never, { languages, tilesUrl: '/tiles' });
    app.mixin({ updated: () => void renders.updates++ });
    app.use(vaporInteropPlugin);
    app.provide(
        I18N_KEY,
        createI18n(() => ({ locale, messages })),
    );
    app.mount(host);
    return host;
}

const fileOf = (name: string, text: string) => new File([text], name, { type: 'application/gpx+xml' });
const text = (host: HTMLElement, selector: string) => host.querySelector(selector)!.textContent!.trim();
/** Presses the toolbar's Overview/Edit switch, as a visitor does. */
const switchTo = async (host: HTMLElement, mode: 'overview' | 'edit') => {
    host.querySelector<HTMLButtonElement>(mode === 'edit' ? '[data-edit="toggle"]' : '[data-mode="overview"]')!.click();
    await nextTick();
};
/** The graph tabs the page has, in order: one for each graph the trip has. */
const tabs = (host: HTMLElement) =>
    [...host.querySelectorAll('[data-graph-tab]')].map((tab) => tab.getAttribute('data-graph-tab'));
/** The graph in view: the one the chosen tab shows. */
const shownGraph = (host: HTMLElement) => host.querySelector('[data-graph-id]')?.getAttribute('data-graph-id');

function choose(host: HTMLElement, file: File) {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

function drop(file: File) {
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [file] } });
    window.dispatchEvent(event);
    return event;
}

/** The row that opens the example trip. */
const exampleButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-open="example"]')!;

describe('the page', () => {
    it('starts empty, with the ways in, and live regions that are there from the start', () => {
        const host = mountPage();

        expect(text(host, 'h1')).toBe('Åpne en GPX-fil');
        expect(host.querySelector('input[type="file"]')).not.toBeNull();
        expect(exampleButton(host).textContent).toContain('Prøv eksempelturen');
        // The regions are in the page before anything is said, so a screen reader announces what changes in them.
        expect(text(host, '[role="status"]')).toBe('');
        expect(text(host, '[role="alert"]')).toBe('');
        expect(host.querySelector('[data-total]')).toBeNull();
    });

    it('opens on the welcome screen: a toolbar with the tool’s name, one panel with the file zone and the rows, and the privacy line', () => {
        const host = mountPage();

        const toolbar = host.querySelector('header.toolbar')!;
        expect(toolbar.querySelector('.brand')!.getAttribute('aria-label')).toBe('TurLink, hjem');
        expect(toolbar.querySelector('strong')!.textContent).toBe('GPX-verktøy');
        expect(toolbar.querySelector('[data-theme-switch]')).not.toBeNull();
        expect(toolbar.querySelector('[data-tool="help"]')!.textContent!.trim()).toBe('Hjelp');
        expect(host.querySelectorAll('h1')).toHaveLength(1);
        expect(host.querySelectorAll('main')).toHaveLength(1);
        const panel = host.querySelector('.open-panel')!;
        expect(panel.querySelector('.case-note')!.textContent).toBe(nb['gpx.intro']);
        expect(panel.querySelector('label.drop-zone input[type="file"]')).not.toBeNull();
        expect(panel.querySelector('.muted-line')!.textContent).toBe(nb['gpx.open.privacy']);
        // The panel is the whole welcome screen's way in: the zone, then the rows in the list under it.
        expect(
            [...panel.querySelectorAll('.open-list [data-open]')].map((row) => row.getAttribute('data-open')),
        ).toEqual(['library', 'draw', 'walks', 'example']);
        expect(host.querySelector('.open-work')!.classList.contains('compact')).toBe(false);
    });

    it('puts what the kept copy says first in the list, inside the same panel', () => {
        const host = mountPage();

        // The offer itself needs a copy in storage (RestoreOffer.test.ts); here it is where the page puts it.
        expect(host.querySelector('.open-list')!.firstElementChild!.getAttribute('data-keep')).toBe('area');
    });

    it('keeps language and theme together at the top and reserves the footer for updates', () => {
        const host = mountPage();

        const foot = host.querySelector('footer')!;
        expect(host.querySelector('header .lang a[href="/rediger-kart"]')).not.toBeNull();
        expect(host.querySelector('header .lang + .theme-control [data-theme-switch]')).not.toBeNull();
        expect(foot.querySelector('a, [data-theme-switch]')).toBeNull();
        expect(foot.querySelector('[data-update="area"]')).not.toBeNull();
        expect(host.querySelector('main')!.contains(foot)).toBe(false);
    });

    it('names the example the same in "Help" and in the panel: one key, one text', () => {
        const host = mountPage();

        const row = host.querySelector('[data-open="example"] span:not(.thumbnail)')!.firstChild!.textContent;
        expect(host.querySelector('[data-tool="help-example"]')!.textContent!.trim()).toBe(row);
        expect(row).toBe(nb['gpx.open.example']);
    });

    it('opens both localized notices from Help before a file is open, keeping the editor in its tab', async () => {
        const host = mountPage('en', en);
        host.querySelector<HTMLButtonElement>('[data-tool="help"]')!.click();
        await nextTick();
        const dialog = host.querySelector('dialog')!;
        expect(dialog.querySelector('a[href="/en/kart/"]')?.textContent).toContain(en['gpx.open.map']);
        expect(dialog.querySelector('a[href="/en/om"]')?.textContent).toContain(en['nav.about_questions']);
        for (const [page, address] of [
            ['privacy', 'personvern'],
            ['terms', 'vilkar'],
        ] as const) {
            const link = dialog.querySelector<HTMLAnchorElement>(`a[href="/en/${address}"]`)!;
            expect(link.textContent!.trim()).toBe(en[`nav.about_${page}`]);
            expect(link.target).toBe('_blank');
            expect(link.relList.contains('noreferrer')).toBe(true);
            expect(link.relList.contains('noopener')).toBe(true);
        }
    });

    it('opens the example from "Help" too, and closes the dialog it was asked in', async () => {
        vi.stubGlobal('fetch', fetchOf());
        const host = mountPage();
        const dialog = host.querySelector('dialog')!;
        host.querySelector<HTMLButtonElement>('[data-tool="help"]')!.click();
        await nextTick();
        expect(dialog.querySelector('h2')!.textContent).toBe('Om TurLink');

        dialog.querySelector<HTMLButtonElement>('[data-tool="help-example"]')!.click();

        await vi.waitFor(() => expect(text(host, '[role="status"]')).toContain('Åpnet Eksempelturen: 100 punkter.'));
    });

    describe('opened from the address', () => {
        // The landing page links to `/rediger-kart#example`, and a drawing starts from `/rediger-kart#draw`: the page does what the button
        // of the same name does (`gpx/start.ts` reads the fragment; the Inertia visit that takes it out of the address is
        // asked for what it needs and answered by nobody here, which is not what these cases are about).
        beforeEach(() => inertia.reset());
        afterEach(() => history.replaceState(null, '', '/'));

        // The tool moved from `/gpx`, which still serves it. An ordinary tab changes what it says; an installed copy
        // keeps the address it was installed at, which a move out of its scope would take it away from.
        it('at the old address, changes it to the new one and keeps the query and the fragment', async () => {
            history.replaceState(null, '', '/gpx?x=1#eksempel');
            mountPage();

            await vi.waitFor(() =>
                expect(inertia.visits.map((visit) => visit.url)).toEqual(['/rediger-kart?x=1#eksempel']),
            );
        });

        it('at the old address in an installed copy, leaves it', async () => {
            vi.stubGlobal('matchMedia', (query: string) => ({
                matches: query === '(display-mode: standalone)',
                addEventListener: () => {},
                removeEventListener: () => {},
            }));
            history.replaceState(null, '', '/gpx#eksempel');
            mountPage();
            await new Promise((resolve) => setTimeout(resolve, 20));

            expect(inertia.visits).toEqual([]);
        });

        it('at the old address in a copy on an iPhone home screen, takes only the start out', async () => {
            Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
            try {
                history.replaceState(null, '', '/gpx?x=1#example');
                const host = mountPage();

                await vi.waitFor(() => expect(host.querySelector('[data-total]')).not.toBeNull());
                expect(inertia.visits.map((visit) => visit.url)).toEqual(['/gpx?x=1']);
            } finally {
                delete (navigator as { standalone?: boolean }).standalone;
            }
        });

        it('#example opens the example trip, as the row does, and is taken out of the address', async () => {
            history.replaceState(null, '', '/gpx?x=1#example');
            const host = mountPage();

            await vi.waitFor(() =>
                expect(text(host, '[role="status"]')).toContain('Åpnet Eksempelturen: 100 punkter.'),
            );
            // The trip view is a chunk the page loads on demand: the status is ready a moment before it is drawn, and on
            // a busy machine (the full `make verify`) that moment was long enough to fail this once.
            await vi.waitFor(() => expect(host.querySelector('[data-total]')).not.toBeNull());
            // Used once: the address the router replaces it with has no fragment, and keeps the path and the query.
            expect(inertia.visits.map((visit) => visit.url)).toEqual(['/rediger-kart?x=1']);
        });

        it('#draw starts in pan mode with the profile already visible', async () => {
            history.replaceState(null, '', '/rediger-kart#draw');
            const host = mountPage();

            await vi.waitFor(() =>
                expect(text(host, '[data-viewer="status"]')).toBe('Tegner «Tegnet rute»: 0 punkter.'),
            );
            await vi.waitFor(() =>
                expect(host.querySelector('[data-edit="tool-pan"]')!.getAttribute('aria-pressed')).toBe('true'),
            );
            expect(inertia.visits.map((visit) => visit.url)).toEqual(['/rediger-kart']);
        });

        it('anything else in the address opens nothing, and leaves the address as it is', async () => {
            history.replaceState(null, '', '/rediger-kart#eksempel');
            const host = mountPage();
            await new Promise((resolve) => setTimeout(resolve, 20));

            expect(text(host, '[role="status"]')).toBe('');
            expect(host.querySelector('.open-work')!.classList.contains('compact')).toBe(false);
            expect(inertia.visits).toEqual([]);
        });
    });

    it('puts the panel out of sight when a trip is open, and shows the trip in its own grid under the toolbar', async () => {
        const host = mountPage();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));

        expect(host.querySelector('.open-work')!.classList.contains('compact')).toBe(true);
        expect(host.querySelector('.studio')!.classList.contains('trip')).toBe(true);
        // One input for the life of the page, so a second file opens through the same one.
        expect(host.querySelectorAll('input[type="file"]')).toHaveLength(1);
        // The heading is the trip's name, and the welcome texts are gone.
        expect(host.querySelectorAll('h1')).toHaveLength(1);
        expect(text(host, 'h1')).toBe('loop.gpx');
        expect(host.querySelector('.open-panel .muted-line')).toBeNull();
        // The grid: the map, the phone's play row (R49), the inspector with the metrics, and the graphs, in that order, with
        // no card or paper behind them.
        const grid = host.querySelector('.work')!;
        expect([...grid.children].map((part) => part.className.split(' ')[0])).toEqual([
            'map',
            'trip-play',
            'inspector',
            'chart',
        ]);
        expect(grid.querySelector('.inspector [data-total]')).not.toBeNull();
        expect(host.querySelector('.trip-paper, .light-scope')).toBeNull();
        // The tool says that the graphs are smoothed and the file is not changed (R48).
        await vi.waitFor(() => expect(text(host, '[data-testid="gpx-smooth-note"]')).toBe(nb['gpx.smooth_note']));
        // The name and the size of the trip are in the inspector.
        expect(text(host, '.trip-title .muted-line')).toBe('401 punkter');
    });

    it('stays a row of buttons while a second file loads, and is the welcome panel again only after a failure', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        // Every state of the panel the page passes through, not only the one it ends in.
        const seen: boolean[] = [];
        const panel = host.querySelector('.open-work')!;
        new MutationObserver(() => seen.push(panel.classList.contains('compact'))).observe(panel, {
            attributes: true,
            attributeFilter: ['class'],
        });
        let loading = false;
        const watching = new MutationObserver(() => {
            if (!text(host, '[role="status"]').startsWith('Leser')) return;
            loading = true;
            expect(host.querySelector('.open-panel .muted-line')).toBeNull();
        });
        watching.observe(host.querySelector('[data-viewer="status"]')!, {
            childList: true,
            subtree: true,
            characterData: true,
        });

        choose(host, fileOf('second.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(text(host, 'h1')).toBe('second.gpx'));
        watching.disconnect();

        expect(loading, 'the page was seen loading').toBe(true);
        expect(seen.every(Boolean)).toBe(true);
        // A file that cannot be shown leaves nothing open: the welcome panel is back, with the problem above it.
        choose(host, fileOf('nope.gpx', 'not xml'));
        await vi.waitFor(() => expect(host.querySelector('[data-viewer="error"] p')).not.toBeNull());
        expect(host.querySelector('.open-work')!.classList.contains('compact')).toBe(false);
        expect(text(host, 'h1')).toBe('Åpne en GPX-fil');
    });

    it('says in the toolbar that a trip is open: the file menu and the export button take the help button’s place', async () => {
        const host = mountPage();
        expect(host.querySelector('[data-tool="export"]')).toBeNull();
        expect(host.querySelector('[data-tool="files"]')).toBeNull();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));

        expect(host.querySelector('[data-tool="help"]')).toBeNull();
        expect(text(host, '[data-tool="files"]')).toBe('GPX-verktøy');
        expect(host.querySelector('[data-tool="export"]')!.getAttribute('aria-label')).toBe('Eksporter');
        expect(host.querySelector('[data-tool="files-more"]')!.getAttribute('aria-label')).toBe('Flere valg');
        // The profile link stays, for the account hint to show.
        expect(host.querySelector('.toolbar a.when-account')).not.toBeNull();
    });

    it('opens another trip through the one file input, from the toolbar’s menu, with no sight of the welcome texts between', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        const input = host.querySelector<HTMLInputElement>('#gpx-file')!;
        const picked = vi.spyOn(input, 'click');

        host.querySelector<HTMLButtonElement>('[data-tool="files"]')!.click();
        await nextTick();
        const menu = host.querySelector<HTMLDialogElement>('dialog[open]')!;
        expect(menu.querySelector('h2')!.textContent).toBe('GPX-verktøy');
        expect([...menu.querySelectorAll('[data-menu]')].map((row) => row.getAttribute('data-menu'))).toEqual([
            'library',
            'cloud-save',
            'open',
            'pick',
            'walks',
            'save',
            'save-as',
            'copy',
            'draw',
            'example',
            'help',
            // The profile link: the toolbar has room for it from 920 px, and the menu has it below (studio.css).
            'profile',
        ]);
        menu.querySelector<HTMLButtonElement>('[data-menu="pick"]')!.click();
        await vi.waitFor(() => expect(picked).toHaveBeenCalledTimes(1));
        expect(host.querySelector('dialog[open]')).toBeNull();

        // The panel stays hidden while the next file loads and is replaced: the grid is there, the welcome panel is not.
        const welcome = vi.fn();
        const watching = new MutationObserver(() => {
            if (host.querySelector('.open-panel h1:not(.sr-only)')) welcome();
        });
        watching.observe(host, { childList: true, subtree: true });
        choose(host, fileOf('second.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(text(host, 'h1')).toBe('second.gpx'));
        watching.disconnect();
        expect(welcome).not.toHaveBeenCalled();
        expect(host.querySelectorAll('input[type="file"]')).toHaveLength(1);
    });

    it('starts the example or a route to draw from the toolbar’s menu over a trip that is open', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));

        host.querySelector<HTMLButtonElement>('[data-tool="files-more"]')!.click();
        await nextTick();
        host.querySelector<HTMLButtonElement>('dialog[open] [data-menu="draw"]')!.click();

        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toContain('Tegner'));
        expect(host.querySelector('[data-edit="tool-pan"]')?.getAttribute('aria-pressed')).toBe('true');
        expect(host.querySelector('[data-edit="draw"]')).toBeNull();
    });

    it('opens the export as a dialog from the toolbar, with the trip’s name and length, and the one download button', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        // Out of sight until it is asked for.
        expect(host.querySelector('dialog[open]')).toBeNull();

        host.querySelector<HTMLButtonElement>('[data-tool="export"]')!.click();
        await nextTick();

        const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!;
        expect(dialog.querySelector('h2')!.textContent).toBe('Eksporter tur');
        expect(dialog.querySelector('[data-export="subject"]')!.textContent).toMatch(/^\s*loop\.gpx · /);
        expect(dialog.querySelectorAll('[data-export="button"]')).toHaveLength(1);
        // The sentence about keeping is the inspector's, always in view, and not the dialog's.
        expect(dialog.querySelector('[data-keep="state"]')).toBeNull();
        expect(host.querySelector('.inspector [data-keep="state"]')).not.toBeNull();
    });

    it('lifts the details over the map on a phone with the button, and puts them down with it or with Escape', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        const toggle = host.querySelector<HTMLButtonElement>('[data-trip="details"]')!;
        const grid = host.querySelector('.work')!;
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(toggle.getAttribute('aria-controls')).toBe('gpx-trip-more');
        expect(host.querySelector('#gpx-trip-more')).not.toBeNull();
        expect(grid.classList.contains('details')).toBe(false);

        toggle.click();
        await nextTick();
        expect(toggle.getAttribute('aria-expanded')).toBe('true');
        expect(grid.classList.contains('details')).toBe(true);

        toggle.click();
        await nextTick();
        expect(grid.classList.contains('details')).toBe(false);

        toggle.click();
        await nextTick();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await nextTick();
        await nextTick();
        expect(grid.classList.contains('details')).toBe(false);
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        // What had the focus in the sheet is hidden now: the focus goes to the button that lifts it, not to the page.
        expect(document.activeElement).toBe(toggle);

        // A new trip starts with the sheet down.
        toggle.click();
        await nextTick();
        choose(host, fileOf('second.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(text(host, 'h1')).toBe('second.gpx'));
        expect(host.querySelector('.work')!.classList.contains('details')).toBe(false);
    });

    it('makes the map and the graphs inert while the sheet of details is up on a phone, so Tab stays in the sheet', async () => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: query === '(max-width: 919px)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
        }));
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        const covered = () => [...host.querySelectorAll('.map, .chart')].map((part) => part.hasAttribute('inert'));
        expect(covered()).toEqual([false, false]);

        host.querySelector<HTMLButtonElement>('[data-trip="details"]')!.click();
        await nextTick();
        expect(covered()).toEqual([true, true]);
        // The inspector, which is the sheet, is not.
        expect(host.querySelector('.inspector')!.closest('[inert]')).toBeNull();

        host.querySelector<HTMLButtonElement>('[data-trip="details"]')!.click();
        await nextTick();
        expect(covered()).toEqual([false, false]);
    });

    it('slides the sheet of details down before it is a row again, and turns it round when it is wanted meanwhile', async () => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: query === '(max-width: 919px)',
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
        }));
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        const sheet = host.querySelector<HTMLElement>('.inspector')!;
        const grid = host.querySelector('.work')!;
        let end = () => {};
        const reverse = vi.fn();
        const animate = vi.fn(() => ({ finished: new Promise<void>((resolve) => (end = resolve)), reverse }));
        const { stop } = easing();
        sheet.animate = animate as unknown as typeof sheet.animate;
        // The row is 500 px down; lifted, its top is at 40.
        sheet.getBoundingClientRect = () => new DOMRect(0, grid.classList.contains('details') ? 40 : 500, 390, 300);
        try {
            const press = async () => {
                host.querySelector<HTMLButtonElement>('[data-trip="details"]')!.click();
                for (let turn = 0; turn < 5; turn++) await nextTick();
            };
            await press();
            expect(animate).toHaveBeenLastCalledWith(
                [{ transform: 'translate(0px, 460px)' }, { transform: 'none' }],
                expect.objectContaining({ duration: 250 }),
            );
            await press();
            expect(animate).toHaveBeenLastCalledWith(
                [expect.anything(), { transform: 'translateY(460px)' }],
                expect.objectContaining({ duration: 250 }),
            );
            // Still the sheet, while what it covered is already in reach again.
            expect(grid.classList.contains('details')).toBe(true);
            expect(host.querySelector('.map')!.hasAttribute('inert')).toBe(false);
            await press();
            expect(reverse).toHaveBeenCalledOnce();
            end();
            for (let turn = 0; turn < 5; turn++) await nextTick();
            expect(grid.classList.contains('details')).toBe(true);
            await press();
            expect(animate).toHaveBeenCalledTimes(3);
            end();
            await vi.waitFor(() => expect(grid.classList.contains('details')).toBe(false));
        } finally {
            stop();
        }
    });

    it('does not make anything inert on a wide screen, where the sheet is not over anything', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));

        host.querySelector<HTMLButtonElement>('[data-trip="details"]')!.click();
        await nextTick();

        // (A shut dialog is inert, here as in a browser.)
        expect(host.querySelector('.work')!.closest('[inert]')).toBeNull();
        expect(host.querySelector('.work [inert]')).toBeNull();
    });

    it('puts the focus on the drop zone’s input when a second file cannot be read, not on the page', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        // The menu button had the focus, and goes away with the trip view.
        const menu = host.querySelector<HTMLButtonElement>('[data-tool="files-more"]')!;
        menu.focus();
        expect(document.activeElement).toBe(menu);

        choose(host, fileOf('nope.gpx', 'not xml'));
        await vi.waitFor(() => expect(host.querySelector('[data-viewer="error"] p')).not.toBeNull());
        await nextTick();

        expect(document.activeElement).toBe(host.querySelector('#gpx-file'));
    });

    it('puts the focus on the name of the trip when the button that opened it goes away', async () => {
        const host = mountPage();
        // jsdom does not lay anything out. A browser drops the focus of a button that is hidden.
        const hides = vi.fn(function (this: Element) {
            return !this.closest('.open-work.compact');
        });
        Object.assign(Element.prototype, { checkVisibility: hides });
        try {
            exampleButton(host).focus();
            exampleButton(host).click();
            await vi.waitFor(() => expect(document.activeElement?.id).toBe('gpx-trip-title'));
        } finally {
            Reflect.deleteProperty(Element.prototype, 'checkVisibility');
        }
    });

    it('says in the alert when the trip view cannot be loaded, and tries again when the next file is opened', async () => {
        const real = tripViewSource.load;
        let calls = 0;
        // The first file's two attempts (the import and its one retry) fail; every later call is the real import.
        const load = vi.spyOn(tripViewSource, 'load').mockImplementation(() => {
            calls++;
            return calls <= 2 ? Promise.reject(new Error('Failed to fetch dynamically imported module')) : real();
        });
        try {
            const host = mountPage();
            choose(host, fileOf('loop.gpx', fixtureText('loop')));

            await vi.waitFor(() =>
                expect(text(host, '[role="alert"]')).toBe('Turvisningen kunne ikke lastes. Åpne filen på nytt.'),
            );
            expect(load).toHaveBeenCalledTimes(2);
            // The file was read and is open, but there is no view of it, and nothing pretends there is.
            expect(host.querySelector('[data-trip]')).toBeNull();
            expect(host.querySelectorAll('[data-total]')).toHaveLength(0);

            // The next file runs the import again (not the rejected promise of the first) and the message goes.
            choose(host, fileOf('second.gpx', fixtureText('waypoints')));
            await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
            expect(load).toHaveBeenCalledTimes(3);
            expect(text(host, '[role="alert"]')).toBe('');
            expect(text(host, 'h1')).toBe('second.gpx');
        } finally {
            load.mockRestore();
        }
    });

    it('says a file is on its way over a trip that is open, and says "opened" to a screen reader alone', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        const opened = host.querySelector('[data-viewer="status"] p')!;
        expect(opened.textContent).toContain('Åpnet loop.gpx');
        expect(opened.classList.contains('sr-only')).toBe(true);

        const drag = (type: string) => {
            const event = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files: [] } });
            window.dispatchEvent(event);
        };
        drag('dragenter');
        await nextTick();

        expect(text(host, '.drop-overlay')).toBe('Slipp filen for å åpne den');
        expect(host.querySelector('.drop-overlay')!.getAttribute('aria-hidden')).toBe('true');
        drag('dragleave');
        await nextTick();
        expect(host.querySelector('.drop-overlay')).toBeNull();
    });

    it('shows totals, the speed switch and the graphs for a chosen file', async () => {
        const host = mountPage();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(text(host, '[role="status"]')).toContain('Åpnet loop.gpx: 401 punkter.'));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
        expect(tabs(host)).toEqual(['elevation', 'speed']);
        expect(shownGraph(host)).toBe('elevation');
        expect(host.querySelector('[data-speed="switch"]')).not.toBeNull();
    });

    it('switches the average and the graph between a speed and a pace, and the other graphs stay', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(tabs(host)).toEqual(['elevation', 'speed']));
        const average = () => host.querySelector('[data-total="speed"]')!.textContent!;
        expect(average()).toContain('km/t');
        expect(average()).toContain('Snittfart i bevegelse');
        // The visitor is looking at the speed graph when the speed becomes a pace: the pace graph is in its place.
        host.querySelector<HTMLElement>('[data-graph-tab="speed"]')!.click();
        await vi.waitFor(() => expect(shownGraph(host)).toBe('speed'));

        const pace = [...host.querySelectorAll<HTMLInputElement>('input[name="gpx-speed-style"]')].find(
            (input) => input.value === 'pace',
        )!;
        pace.checked = true;
        pace.dispatchEvent(new Event('change', { bubbles: true }));

        await vi.waitFor(() => expect(tabs(host)).toEqual(['elevation', 'pace']));
        expect(shownGraph(host)).toBe('pace');
        expect(host.querySelector('[data-graph-tab="elevation"]')).not.toBeNull();
        expect(average()).toContain('min/km');
        expect(average()).toContain('Snitt-tempo i bevegelse');
    });

    it('shows the graphs of the sensors a file has, and only those', async () => {
        const host = mountPage();

        choose(host, fileOf('sensors.gpx', fixtureText('sensors-v1')));
        await vi.waitFor(() => expect(host.querySelector('[data-graph-tab="heart_rate"]')).not.toBeNull());

        expect(tabs(host)).toEqual(['elevation', 'speed', 'heart_rate', 'cadence', 'temperature']);
        // One hint, and the one slider of the graph in view: a tab shows each of the others.
        expect(host.querySelectorAll('#gpx-graph-hint')).toHaveLength(1);
        expect(host.querySelectorAll('[data-graph="plot"]')).toHaveLength(1);
        for (const id of ['speed', 'heart_rate', 'cadence', 'temperature']) {
            host.querySelector<HTMLElement>(`[data-graph-tab="${id}"]`)!.click();
            await vi.waitFor(() => expect(shownGraph(host)).toBe(id));
            expect(host.querySelectorAll('[data-graph="plot"]')).toHaveLength(1);
        }
    });

    it('shows a planned route as a trip with distance and heights, and no time, speed or switch', async () => {
        const host = mountPage();

        choose(host, fileOf('route.gpx', fixtureText('route-only')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(4));

        expect(text(host, '#gpx-totals-heading')).toBe('Tall for den planlagte ruten');
        expect(host.querySelector('[data-total="duration"]')).toBeNull();
        expect(host.querySelector('[data-speed="switch"]')).toBeNull();
        expect(
            [...host.querySelectorAll('[data-graph-id]')].map((graph) => graph.getAttribute('data-graph-id')),
        ).toEqual(['elevation']);
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
    });

    it('shows a file of waypoints only as a list and a map: no totals, no graph', async () => {
        const host = mountPage();

        choose(host, fileOf('places.gpx', fixtureText('waypoints-only')));
        await vi.waitFor(() => expect(text(host, '[role="status"]')).toBe('Åpnet places.gpx: 4 veipunkter.'));

        expect(host.querySelector('[data-total]')).toBeNull();
        expect(host.querySelector('[data-graph-id]')).toBeNull();
        expect(host.querySelector('[data-speed="switch"]')).toBeNull();
        expect(
            [...host.querySelectorAll('[data-places="waypoints"] li')].map((item) => item.textContent!.trim()),
        ).toEqual([
            expect.stringContaining('Hytta'),
            expect.stringContaining('Rast & mat'),
            expect.stringContaining('Utsikt'),
            'Veipunkt uten navn',
        ]);
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
    });

    it('shows no duration, moving or pause time as zero for a file with one timed point', async () => {
        const host = mountPage();

        choose(host, fileOf('one.gpx', fixtureText('one-timed-point')));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));

        for (const key of ['duration', 'moving', 'pause', 'speed']) {
            expect(text(host, `[data-total="${key}"] dd`)).toBe('Ukjent (filen har færre enn to tidspunkt)');
        }
        expect(host.querySelector('[data-speed="switch"]')).toBeNull();
    });

    it('opens a file dropped anywhere on the page, and keeps the browser from opening it itself', async () => {
        const host = mountPage();

        const event = drop(fileOf('dropped.gpx', fixtureText('out-and-back')));
        await vi.waitFor(() => expect(text(host, '[role="status"]')).toContain('Åpnet dropped.gpx'));
        expect(event.defaultPrevented).toBe(true);
    });

    it('starts the parsing worker the moment it is mounted, and stops it when it goes away', () => {
        const workers: Array<{ terminated: boolean }> = [];
        class FakeWorker {
            terminated = false;
            postMessage() {}
            terminate() {
                this.terminated = true;
            }
            constructor() {
                workers.push(this);
            }
        }
        vi.stubGlobal('Worker', FakeWorker);

        mountPage();
        // Before any file is chosen: a file chosen later then finds the worker already there.
        expect(workers).toHaveLength(1);

        app!.unmount();
        app = undefined;
        expect(workers[0]!.terminated).toBe(true);
    });

    it('leaves a drag that carries no files alone', () => {
        mountPage();
        const event = new Event('dragover', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'dataTransfer', { value: { types: ['text/plain'], files: [] } });

        window.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(false);
    });

    it('stops listening when the page goes away', () => {
        mountPage();
        app!.unmount();
        app = undefined;

        const event = drop(fileOf('late.gpx', fixtureText('loop')));

        expect(event.defaultPrevented).toBe(false);
    });

    it('shows the example trip from our own origin: the file, the core and the map’s style, and nothing else', async () => {
        const fetched = fetchOf();
        vi.stubGlobal('fetch', fetched);
        const host = mountPage();

        exampleButton(host).click();
        await vi.waitFor(() => expect(text(host, '[role="status"]')).toContain('Åpnet Eksempelturen: 100 punkter.'));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        expect(fetched.mock.calls.map(([url]) => url).sort()).toEqual(['/examples/trollstien.gpx', CORE, STYLE].sort());
    });

    it('opens a file with no request but the core’s module and the map’s style', async () => {
        const requests = fetchOf();
        vi.stubGlobal('fetch', requests);
        vi.stubGlobal('XMLHttpRequest', vi.fn());
        const host = mountPage();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        // Wait for the track to be shown, so "no request" is about the whole opening and not its first instant.
        await vi.waitFor(() => expect(text(host, '[role="status"]')).toContain('Åpnet loop.gpx: 401 punkter.'));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));

        expect(requests.mock.calls.map(([url]) => url).sort()).toEqual([CORE, STYLE].sort());
        // Both requests are bodyless GETs. The style also refuses redirects and sends no credentials or referrer.
        expect(requests).toHaveBeenCalledWith(CORE);
        expect(requests).toHaveBeenCalledWith(STYLE, {
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
            signal: expect.any(AbortSignal),
        });
        expect(XMLHttpRequest).not.toHaveBeenCalled();
    });

    it('fetches the core once, when the first file is opened, and not for the second', async () => {
        const requests = fetchOf();
        vi.stubGlobal('fetch', requests);
        const host = mountPage();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(requests.mock.calls.filter(([url]) => url === CORE)).toHaveLength(0);

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        choose(host, fileOf('meridian.gpx', fixtureText('meridian-line')));
        await vi.waitFor(() => expect(map.started).toHaveLength(2));

        expect(requests.mock.calls.filter(([url]) => url === CORE)).toHaveLength(1);
    });

    it('loads none of the map’s code, and not the core, until a trip is shown', async () => {
        const fetched = fetchOf();
        vi.stubGlobal('fetch', fetched);
        const host = mountPage();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(fetched).not.toHaveBeenCalled();
        expect(map.started).toHaveLength(0);
        expect(host.querySelector('[data-map="host"]')).toBeNull();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));

        expect(fetched).toHaveBeenCalledWith(STYLE, {
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
            signal: expect.any(AbortSignal),
        });
        expect(host.querySelector('[data-map="host"]')).not.toBeNull();
    });

    it('hands the map the track, the page’s language, the tile base and the one shared cursor', async () => {
        vi.stubGlobal('fetch', fetchOf());
        const host = mountPage('es', es);

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));

        expect(map.started[0]).toMatchObject({ tilesUrl: '/tiles', locale: 'es', style: { version: 8 } });
        expect((map.started[0] as { track: { pointCount: number } }).track.pointCount).toBe(401);
        expect((map.started[0] as { cursor: { distance: unknown } }).cursor.distance).toBeDefined();
    });

    it('does not render the page again when the map moves the cursor: 100 moves, no update of the page', async () => {
        vi.stubGlobal('fetch', fetchOf());
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 20));
        // Opening the file did render the page again: the counter sees a page that updates.
        expect(renders.updates).toBeGreaterThan(0);
        const before = renders.updates;
        const { cursor } = map.started[0] as { cursor: { fromMap(metres: number): void; distance: { value: number } } };

        for (let metres = 0; metres < 5000; metres += 50) cursor.fromMap(metres);
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(renders.updates).toBe(before);
        // The graph did hear it: its slider is where the map put the cursor.
        expect(host.querySelector('[data-graph="plot"]')!.getAttribute('aria-valuenow')).toBe('4950');
    });

    it('a new file starts with no cursor: the graph is cleared and the map is told so', async () => {
        vi.stubGlobal('fetch', fetchOf());
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        type Shared = {
            fromMap(metres: number): void;
            distance: { value: number | null };
            onGraphMove(listener: (metres: number | null) => void): () => void;
        };
        const cursor = (map.started[0] as { cursor: Shared }).cursor;
        const heard: Array<number | null> = [];
        cursor.onGraphMove((metres) => heard.push(metres));
        cursor.fromMap(3000);
        await vi.waitFor(() =>
            expect(host.querySelector('[data-graph="plot"]')!.getAttribute('aria-valuenow')).toBe('3000'),
        );

        choose(host, fileOf('meridian.gpx', fixtureText('meridian-line')));
        await vi.waitFor(() => expect(map.started).toHaveLength(2));

        // The one cursor is empty again, the map that heard it was told, and the new graph shows nothing.
        expect(cursor.distance.value).toBeNull();
        expect(heard).toContain(null);
        const plot = host.querySelector('[data-graph="plot"]')!;
        expect(plot.getAttribute('aria-valuenow')).toBe('0');
        expect(host.querySelector('[data-graph="readout"]')!.textContent!.trim()).toBe('');
        expect((map.started[1] as { cursor: Shared }).cursor.distance.value).toBeNull();
    });

    it('opening another file replaces the map: the old one is destroyed, a new one made', async () => {
        vi.stubGlobal('fetch', fetchOf());
        const host = mountPage();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        choose(host, fileOf('meridian.gpx', fixtureText('meridian-line')));
        await vi.waitFor(() => expect(map.started).toHaveLength(2));

        expect(map.destroyed).toBe(1);
    });

    it('fetches the style once for the whole page load, however many files are opened', async () => {
        const requests = fetchOf();
        vi.stubGlobal('fetch', requests);
        const host = mountPage();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        choose(host, fileOf('meridian.gpx', fixtureText('meridian-line')));
        await vi.waitFor(() => expect(map.started).toHaveLength(2));

        expect(requests.mock.calls.filter(([url]) => url === STYLE)).toHaveLength(1);
        // Both maps were given the same style, not two copies of a second fetch.
        const styles = map.started.map((options) => (options as { style: unknown }).style);
        expect(styles[1]).toBe(styles[0]);
    });
});

describe('a file that cannot be shown', () => {
    const noTrack = 'Filen har ingen punkter å vise: verken spor, ruter eller veipunkter.';
    const doctype =
        'Filen har en dokumenttypedeklarasjon (DOCTYPE), som avvises av sikkerhetshensyn. Den kan ikke åpnes.';
    const cases: Array<[string, string]> = [
        ['empty', 'Filen er tom.'],
        ['malformed', 'Filen er ikke gyldig XML. Den kan være skadet eller avkortet.'],
        ['doctype', doctype],
        // Recorded behaviour change: kart3d opened a DOCTYPE that declares nothing, the core refuses every one.
        ['harmless-doctype', doctype],
        ['not-gpx', 'Dette er ikke en GPX-fil. Filen er gyldig XML, men har ikke GPX-format.'],
        ['invalid-coordinate', 'Filen har et sporpunkt med en ugyldig koordinat.'],
        ['no-points', noTrack],
    ];

    for (const [name, message] of cases) {
        it(`${name}: ${message.slice(0, 32)}…`, async () => {
            const host = mountPage();

            choose(host, fileOf(`${name}.gpx`, fixtureText(name)));
            await vi.waitFor(() => expect(text(host, '[role="alert"]')).toBe(message));
            expect(host.querySelector('[data-total]')).toBeNull();
        });
    }

    it('refuses a file over 20 MB without reading it, with the limit in the message', async () => {
        const host = mountPage();
        const huge = fileOf('huge.gpx', '<gpx/>');
        Object.defineProperty(huge, 'size', { value: 20 * 1024 * 1024 + 1 });
        const read = vi.spyOn(huge, 'arrayBuffer');

        choose(host, huge);
        await vi.waitFor(() =>
            expect(text(host, '[role="alert"]')).toBe('Filen er større enn 20 MB og kan ikke åpnes her.'),
        );
        expect(read).not.toHaveBeenCalled();
    });

    it('says so in the page’s language', async () => {
        const host = mountPage('es', es);

        choose(host, fileOf('x.gpx', fixtureText('not-gpx')));
        await vi.waitFor(() =>
            expect(text(host, '[role="alert"]')).toBe(
                'Esto no es un archivo GPX. Es un XML válido, pero no tiene formato GPX.',
            ),
        );
    });

    it('is cleared when the next file opens', async () => {
        const host = mountPage();
        choose(host, fileOf('x.gpx', fixtureText('not-gpx')));
        await vi.waitFor(() => expect(text(host, '[role="alert"]')).not.toBe(''));

        choose(host, fileOf('loop.gpx', fixtureText('loop')));

        await vi.waitFor(() => expect(text(host, '[role="alert"]')).toBe(''));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
    });

    it('says the core could not start, in an alert, when its module cannot be fetched, and the file goes nowhere', async () => {
        const requests = fetchOf(fixtureText('loop'), () => new Response('gone', { status: 404 }));
        vi.stubGlobal('fetch', requests);
        const host = mountPage();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));

        await vi.waitFor(() => expect(text(host, '[role="alert"]')).toContain('kunne ikke starte regnemodulen'));
        expect(host.querySelector('[data-total]')).toBeNull();
        expect(map.started).toHaveLength(0);
        // The only things asked for are the module; no request carries the file.
        expect(requests.mock.calls.map(([url]) => url)).toEqual([CORE]);
    });

    it('says it in the page’s language, and tries the module again for the next file', async () => {
        let answers = 0;
        const requests = fetchOf(fixtureText('loop'), () =>
            ++answers === 1 ? new Response('gone', { status: 500 }) : new Response(wasm),
        );
        vi.stubGlobal('fetch', requests);
        const host = mountPage('en', en);

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(text(host, '[role="alert"]')).toBe(en['gpx.error.core_unavailable']));

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(text(host, '[role="alert"]')).toBe(''));
        await vi.waitFor(() => expect(host.querySelectorAll('[data-total]')).toHaveLength(8));
    });

    it('says the example could not be fetched', async () => {
        vi.stubGlobal('fetch', async () => new Response('', { status: 500 }));
        const host = mountPage();

        exampleButton(host).click();
        await vi.waitFor(() =>
            expect(text(host, '[role="alert"]')).toBe('Kunne ikke hente eksempelturen. Prøv igjen.'),
        );
    });
});

describe('editing in the page', () => {
    const button = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-edit="${name}"]`)!;
    const totalOf = (host: HTMLElement, name: string) => text(host, `[data-total="${name}"]`);
    const keydown = (init: KeyboardEventInit & { key: string }) =>
        window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    type Shared = { fromGraph(metres: number | null): void; distance: { value: number | null } };

    /** The page with the loop open and editing on (or off, to read the overview first: editing hides the totals). */
    async function opened({ on = true } = {}) {
        vi.stubGlobal('fetch', fetchOf());
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        await vi.waitFor(() => expect(button(host, 'toggle')).not.toBeNull());
        if (on) button(host, 'toggle').click();
        const cursor = (map.started[0] as { cursor: Shared }).cursor;
        return { host, cursor };
    }

    it('shows the tools for a track, and not for a planned route or a file of waypoints', async () => {
        vi.stubGlobal('fetch', fetchOf());
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(button(host, 'toggle')).not.toBeNull());
        expect(host.querySelector('[data-edit="compare"]')).toBeNull();

        choose(host, fileOf('route.gpx', fixtureText('route-only')));
        await vi.waitFor(() => expect(host.querySelector('[data-total]')).not.toBeNull());
        await vi.waitFor(() => expect(host.querySelector('[data-edit="toggle"]')).toBeNull());

        choose(host, fileOf('waypoints.gpx', fixtureText('waypoints-only')));
        await vi.waitFor(() => expect(host.querySelector('[data-total]')).toBeNull());
        expect(host.querySelector('[data-edit="toggle"]')).toBeNull();
    });

    it('changes the totals, the count and the map when a point is deleted, shows before and after, and undo brings it all back', async () => {
        // The totals are the overview's: editing replaces them with the tools, so they are read from the overview.
        const { host, cursor } = await opened({ on: false });
        await vi.waitFor(() => expect(host.querySelector('[data-total="distance"]')).not.toBeNull());
        const distance = totalOf(host, 'distance');
        await switchTo(host, 'edit');
        cursor.fromGraph(1500);
        await vi.waitFor(() => expect(button(host, 'delete').disabled).toBe(false));

        // Trimmed at the point under the cursor, 1.5 km along the 5.5 km loop.
        button(host, 'trim-end').click();
        await vi.waitFor(() => expect(text(host, '.trip-title .muted-line')).not.toContain('401 punkter'));
        // Nothing was opened by it, so what was said of the opening stays as it was and is not read again.
        expect(text(host, '[data-viewer="status"]')).toBe('Åpnet loop.gpx: 401 punkter.');

        // The same file: the cursor was not cleared (it is at the selected point, which is the next one now), and
        // the map was given the new trip, not a new map.
        expect(Math.abs(cursor.distance.value! - 1500)).toBeLessThan(30);
        expect(map.started).toHaveLength(1);
        expect(map.tracks).toHaveLength(1);
        await vi.waitFor(() => expect(host.querySelector('[data-edit="compare"]')).not.toBeNull());
        // "Distanse5,5 km" in the totals (the label and the value) and "5,5 km" in the comparison.
        expect(distance).toContain(text(host, '[data-compare="distance"] [data-compare-cell="original"]'));
        await switchTo(host, 'overview');
        expect(totalOf(host, 'distance')).not.toBe(distance);
        await switchTo(host, 'edit');

        keydown({ key: 'z', ctrlKey: true });
        await vi.waitFor(() => expect(text(host, '.trip-title .muted-line')).toContain('401 punkter'));
        expect(host.querySelector('[data-edit="compare"]')).toBeNull();
        expect(map.tracks).toHaveLength(2);
        await switchTo(host, 'overview');
        expect(totalOf(host, 'distance')).toBe(distance);
        await switchTo(host, 'edit');

        keydown({ key: 'Z', ctrlKey: true, shiftKey: true });
        await vi.waitFor(() => expect(text(host, '.trip-title .muted-line')).not.toContain('401 punkter'));
        await switchTo(host, 'overview');
        expect(totalOf(host, 'distance')).toBe('Distanse1,5 km');
    });

    it('is turned off, with nothing selected, when another file is opened', async () => {
        const { host } = await opened();
        expect(host.querySelector('[data-edit="tools"]')).not.toBeNull();

        choose(host, fileOf('meridian.gpx', fixtureText('meridian-line')));
        await vi.waitFor(() => expect(map.started).toHaveLength(2));

        await vi.waitFor(() => expect(button(host, 'toggle').getAttribute('aria-pressed')).toBe('false'));
        expect(host.querySelector('[data-edit="tools"]')).toBeNull();
    });

    it('protects an edit still waiting for the worker when a second file is dropped onto a named project', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        const { host, cursor } = await opened();
        const save = () => keydown({ key: 's', metaKey: true });
        const warns = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
        const projectButton = (action: string) =>
            host.querySelector<HTMLButtonElement>(`dialog[open] [data-project="${action}"]`);
        save();
        await vi.waitFor(() => expect(projectButton('submit')).not.toBeNull());
        projectButton('submit')!.click();
        await vi.waitFor(() => expect(projectButton('submit')).toBeNull());
        expect(warns()).toBe(false);
        cursor.fromGraph(1500);
        await vi.waitFor(() => expect(button(host, 'delete').disabled).toBe(false));
        button(host, 'delete').click();
        expect(warns()).toBe(true);
        drop(fileOf('next.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(projectButton('cancel')).not.toBeNull());
        expect(warns()).toBe(true);
        projectButton('cancel')!.click();
        await nextTick();
        expect(text(host, '.trip-title .muted-line')).toContain('400 punkter');
        button(host, 'undo').click();
        save();
        await vi.waitFor(() => expect(warns()).toBe(false));
        expect(text(host, '.trip-title .muted-line')).toContain('401 punkter');
        expect(text(host, '[data-viewer="status"]')).toBe('Åpnet loop.gpx: 401 punkter.');
    });

    it('leaves the keys of a text box alone', async () => {
        const { host } = await opened();
        const input = document.createElement('input');
        host.append(input);
        const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });

        input.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(false);
    });

    it('stops listening for the keys when the page goes away', async () => {
        const { host } = await opened();
        await vi.waitFor(() => expect(button(host, 'delete').disabled).toBe(true));
        app!.unmount();
        app = undefined;
        const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });

        window.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(false);
    });
});

describe('export and keeping in the page', () => {
    const edit = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-edit="${name}"]`)!;
    const part = (host: HTMLElement, attribute: string, name: string) =>
        host.querySelector<HTMLElement>(`[data-${attribute}="${name}"]`);

    it('has no section before a trip is open, and shows it for a trip, with what is kept said in words', async () => {
        const host = mountPage();
        expect(part(host, 'export', 'button')).toBeNull();
        // The status region of keeping is there from the start, for what is said later; the page has one alert
        // (the viewer's) until keeping has a problem to report.
        expect(part(host, 'keep', 'announcement')!.getAttribute('role')).toBe('status');
        expect(part(host, 'keep', 'problem')).toBeNull();
        expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1);

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(part(host, 'export', 'button')).not.toBeNull());

        expect(part(host, 'export', 'button')!.textContent!.trim()).toBe(nb['gpx.export.button']);
        // jsdom has no IndexedDB, as a private window may have none: the page does not promise to keep what it cannot.
        expect(part(host, 'keep', 'state')!.textContent).toBe(
            nb['gpx.keep.failed'].replace('{reason}', nb['gpx.keep.reason.unavailable']),
        );
        expect(part(host, 'keep', 'privacy')!.textContent).toBe(nb['gpx.keep.privacy']);
        // Nothing is kept, so there is nothing to remove and nothing to offer.
        expect(part(host, 'keep', 'remove')).toBeNull();
        expect(part(host, 'keep', 'offer')).toBeNull();
    });

    it('keeps a local name per file and command until Cancel or a successful write', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        const host = mountPage();
        const open = async (action: string) => {
            host.querySelector<HTMLButtonElement>('[data-tool="files"]')!.click();
            await nextTick();
            host.querySelector<HTMLButtonElement>(`[data-menu="${action}"]`)!.click();
            return vi.waitFor(() => {
                const field = host.querySelector<HTMLInputElement>('dialog[open] [data-project="name"]');
                expect(field, action).toBeTruthy();
                return field!;
            });
        };
        const chooseFile = async () => {
            const opened = map.started.length;
            choose(host, fileOf('loop.gpx', fixtureText('loop')));
            await vi.waitFor(() => expect(map.started).toHaveLength(opened + 1));
        };
        await chooseFile();
        for (const [action, way] of [
            ['save', 'close'],
            ['save-as', 'escape'],
            ['copy', 'backdrop'],
        ] as const) {
            const field = await open(action);
            expect(field.value).not.toContain('Draft');
            field.value = 'Draft ' + action;
            field.dispatchEvent(new Event('input'));
            await nextTick();
            dismissDialog(field.closest('dialog')!, way);
            await nextTick();
        }
        const copy = await open('copy');
        expect(copy.value).toBe('Draft copy');
        host.querySelector<HTMLButtonElement>('[data-project="submit"]')!.click();
        await vi.waitFor(() => expect(host.querySelector('dialog[open]')).toBeNull());
        expect((await open('copy')).value).not.toBe('Draft copy');
        dismissDialog(host.querySelector('dialog[open]')!, 'close');
        await nextTick();
        expect((await open('save-as')).value).toBe('Draft save-as');
        host.querySelector<HTMLButtonElement>('[data-project="cancel"]')!.click();
        await nextTick();
        expect((await open('save-as')).value).not.toBe('Draft save-as');
        dismissDialog(host.querySelector('dialog[open]')!, 'close');
        await nextTick();
        expect((await open('save')).value).toBe('Draft save');
        dismissDialog(host.querySelector('dialog[open]')!, 'escape');
        await nextTick();
        await chooseFile();
        expect((await open('save')).value).not.toBe('Draft save');
    });

    it('keeps a project name if this browser cannot save it', async () => {
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        const open = async () => {
            host.querySelector<HTMLButtonElement>('[data-tool="save"]')!.click();
            await vi.waitFor(() => expect(host.querySelector('dialog[open] [data-project="name"]')).toBeTruthy());
            return host.querySelector<HTMLInputElement>('[data-project="name"]')!;
        };
        const name = await open();
        name.value = 'Try again';
        name.dispatchEvent(new Event('input'));
        await nextTick();
        host.querySelector<HTMLButtonElement>('[data-project="submit"]')!.click();
        await vi.waitFor(() =>
            expect(name.closest('dialog')!.textContent).toContain(nb['gpx.keep.reason.unavailable']),
        );
        dismissDialog(name.closest('dialog')!, 'escape');
        await nextTick();
        expect((await open()).value).toBe('Try again');
    });

    it('marks the open project, keeps the keyboard through the delete question, and calls no saved name taken', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        const project = (name: string) => host.querySelectorAll<HTMLButtonElement>(`[data-project="${name}"]`);
        const save = async (action: string, name: string) => {
            host.querySelector<HTMLButtonElement>('[data-tool="files"]')!.click();
            await nextTick();
            host.querySelector<HTMLButtonElement>(`[data-menu="${action}"]`)!.click();
            const field = await vi.waitFor(() => {
                const field = host.querySelector<HTMLInputElement>('dialog[open] [data-project="name"]');
                expect(field).toBeTruthy();
                return field!;
            });
            field.value = name;
            field.dispatchEvent(new Event('input'));
            await nextTick();
            return field;
        };
        // Everything that is read out while it is saved, for an alert is read as it is added.
        const read: string[] = [];
        new MutationObserver((changes) => {
            for (const { addedNodes } of changes)
                for (const node of addedNodes)
                    if (node instanceof HTMLElement && node.matches('[role="alert"]'))
                        read.push(node.textContent!.trim());
        }).observe(host, { childList: true, subtree: true });
        for (const [action, name] of [
            ['save', 'Min tur'],
            ['copy', 'En kopi'],
        ] as const) {
            await save(action, name);
            project('submit')[0]!.click();
            await vi.waitFor(() => expect(host.querySelector('dialog[open]')).toBeNull());
        }
        expect(read).toEqual([]);

        const field = await save('copy', 'Min tur');
        expect(read).toEqual([nb['gpx.menu.taken']]);
        expect(field.getAttribute('aria-invalid')).toBe('true');
        expect(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent!.trim()).toBe(read[0]);
        project('cancel')[0]!.click();
        await nextTick();

        host.querySelector<HTMLButtonElement>('[data-tool="files"]')!.click();
        await nextTick();
        host.querySelector<HTMLButtonElement>('[data-menu="open"]')!.click();
        await vi.waitFor(() => expect(project('open')).toHaveLength(2));
        const current = [...project('open')].filter((row) => row.getAttribute('aria-current') === 'true');
        expect(current.map((row) => row.textContent)).toEqual([expect.stringContaining('Min tur')]);

        const ask = async (named: string) => {
            const row = [...project('remove')].find((button) => button.getAttribute('aria-label')!.includes(named))!;
            const id = row.closest('[data-id]')!.getAttribute('data-id');
            row.focus();
            row.click();
            await nextTick();
            await nextTick();
            expect(document.activeElement).toBe(project('cancel')[0]);
            return () => host.querySelector(`[data-id="${id}"] [data-project="remove"]`);
        };
        const back = await ask('En kopi');
        project('cancel')[0]!.click();
        await vi.waitFor(() => expect(back()).not.toBeNull());
        await nextTick();
        expect(document.activeElement).toBe(back());
        await ask('En kopi');
        project('confirm-remove')[0]!.focus();
        project('confirm-remove')[0]!.click();
        await vi.waitFor(() => expect(project('open')).toHaveLength(1));
        await nextTick();
        expect(document.activeElement).toBe(project('open')[0]);
    });

    it('offers a named project for the example without saving it automatically', async () => {
        const host = mountPage();

        exampleButton(host).click();
        await vi.waitFor(() => expect(part(host, 'export', 'button')).not.toBeNull());

        expect(part(host, 'keep', 'state')!.textContent).toBe(nb['gpx.keep.example']);
        expect(host.querySelector('[data-open="projects"]')).toBeNull();
        host.querySelector<HTMLButtonElement>('[data-tool="save"]')!.click();
        await vi.waitFor(() => expect(host.querySelector('dialog[open] [data-project="name"]')).not.toBeNull());
        const field = host.querySelector<HTMLInputElement>('[data-project="name"]')!;
        expect(field.value).toBeTruthy();
        field.value = '  ';
        field.dispatchEvent(new Event('input'));
        await nextTick();
        // The button answers, and the field says what is missing until it is written.
        host.querySelector<HTMLButtonElement>('[data-project="submit"]')!.click();
        await vi.waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'));
        expect(document.activeElement).toBe(field);
        const fault = () => document.getElementById(field.getAttribute('aria-describedby') ?? '');
        expect(fault()!.textContent!.trim()).toBe(nb['gpx.menu.name_missing']);
        field.value = 'A';
        field.dispatchEvent(new Event('input'));
        await nextTick();
        expect(field.hasAttribute('aria-invalid')).toBe(false);
        host.querySelector<HTMLButtonElement>('[data-project="cancel"]')!.click();
        await nextTick();
        expect(host.querySelector('dialog[open]')).toBeNull();
    });

    it('says the changes are not kept in a browser with no storage, goes on editing, and downloads the file with no request', async () => {
        const created: Blob[] = [];
        vi.stubGlobal(
            'URL',
            Object.assign(URL, {
                createObjectURL: (blob: Blob) => (created.push(blob), 'blob:test'),
                revokeObjectURL: () => {},
            }),
        );
        const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        const fetch = fetchOf();
        vi.stubGlobal('fetch', fetch);
        const host = mountPage();
        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(edit(host, 'toggle')).not.toBeNull());
        const requests = fetch.mock.calls.length;
        edit(host, 'toggle').click();
        const cursor = (await vi.waitFor(() => map.started[0] as { cursor: { fromGraph(metres: number): void } }))
            .cursor;
        cursor.fromGraph(1500);
        await vi.waitFor(() => expect(edit(host, 'trim-end').disabled).toBe(false));

        edit(host, 'trim-end').click();

        // jsdom has no IndexedDB, as a private window may have none: the page says so and the trip stays open.
        await vi.waitFor(() => expect(host.querySelector('[data-edit="compare"]')).not.toBeNull(), { timeout: 3000 });
        expect(part(host, 'keep', 'state')!.textContent).toContain('Ikke lagret');
        expect(part(host, 'keep', 'state')!.textContent).toContain(nb['gpx.keep.reason.unavailable']);

        part(host, 'export', 'button')!.click();
        await vi.waitFor(() => expect(created).toHaveLength(1));
        await vi.waitFor(() =>
            expect(part(host, 'export', 'announcement')!.textContent).toBe('Lastet ned loop-turlink.gpx.'),
        );
        expect(clicked).toHaveBeenCalledTimes(1);
        // The file is the edited trip, made here: it reads again as a trip with fewer points than the file had.
        const written = await created[0]!.text();
        expect(written).toContain('<trkpt');
        expect(written.match(/<trkpt /g)!.length).toBeLessThan(401);
        // Neither keeping nor downloading asked the network for anything.
        expect(fetch.mock.calls.length).toBe(requests);
        clicked.mockRestore();
    });
});

describe('continuing a kept trip in poor signal', () => {
    const PARSE = '../../resources/js/gpx/parse';
    afterEach(() => vi.doUnmock(PARSE));
    const part = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-keep="${name}"]`);

    /** Whether the worker's script and the reader's own chunk reach the page. */
    let signal = false;
    /** The page's worker: its script fails to load without a signal, and with one it reads as the real one does. */
    class PageWorker {
        onmessage: ((event: MessageEvent) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        private reader = createReader();
        constructor() {
            if (!signal) setTimeout(() => this.onerror?.(new ErrorEvent('error', { cancelable: true })));
        }
        async postMessage(message: WorkerRequest) {
            if (!signal || message.type !== 'restore') return;
            const result = await this.reader.restore(message.bytes, message.journal);
            this.onmessage?.({ data: { id: message.id, result } } as MessageEvent);
        }
        terminate() {}
    }

    /** A trip kept on an earlier visit with one point deleted, and the page opened again without a signal. */
    async function keptTrip() {
        signal = false;
        const factory = new IDBFactory();
        vi.stubGlobal('indexedDB', factory);
        vi.stubGlobal('Worker', PageWorker);
        vi.doMock(PARSE, () => {
            throw new TypeError('Failed to fetch dynamically imported module');
        });
        const store = idbStore(factory);
        const bytes = new TextEncoder().encode(fixtureText('loop')).buffer as ArrayBuffer;
        const journal = journalRecord({ op: 'delete', at: 5 });
        await store.save({ id: 'kept', name: 'Skogstur.gpx', bytes, journal });
        const host = mountPage();
        await vi.waitFor(() => expect(part(host, 'restore')).not.toBeNull());
        return { host, store };
    }

    it('says the tool could not start, keeps the trip, and opens it at the next press when the signal is back', async () => {
        const { host, store } = await keptTrip();

        part(host, 'restore')!.click();
        await vi.waitFor(() => expect(part(host, 'problem')?.textContent).toBe(nb['gpx.keep.problem.core']));

        expect(await store.load()).toMatchObject({ id: 'kept', name: 'Skogstur.gpx' });
        expect(part(host, 'offer')!.textContent).toContain('Skogstur.gpx');

        signal = true;
        part(host, 'restore')!.click();
        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toContain('Skogstur.gpx'));
        // The loop has 401 points and one was deleted before the reload.
        expect(text(host, '[data-viewer="status"]')).toContain('400');
        expect(await store.load()).toMatchObject({ id: 'kept' });
    });

    it('keeps the trip when the person leaves the page while it is being opened', async () => {
        const { host, store } = await keptTrip();
        part(host, 'restore')!.click();

        app!.unmount();
        app = undefined;
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(await store.load()).toMatchObject({ id: 'kept', name: 'Skogstur.gpx' });
    });
});

describe('a kept trip that the page could not find at first', () => {
    const part = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-keep="${name}"]`);

    /** A trip kept on an earlier visit, in a browser that cannot open the draft's database until `storage.works`. */
    async function hidden() {
        const factory = new IDBFactory();
        const storage = { works: true };
        const open = factory.open.bind(factory);
        const opens = vi.spyOn(factory, 'open').mockImplementation((name, version) => {
            if (!storage.works && name === DATABASE) throw new DOMException('Internal error', 'UnknownError');
            return open(name, version);
        });
        vi.stubGlobal('indexedDB', factory);
        const store = idbStore(factory);
        const bytes = new TextEncoder().encode(fixtureText('loop')).buffer as ArrayBuffer;
        await store.save({ id: 'kept', name: 'Skogstur.gpx', bytes, journal: journalRecord({ op: 'delete', at: 5 }) });
        storage.works = false;
        opens.mockClear();
        const host = mountPage();
        await vi.waitFor(() => expect(opens).toHaveBeenCalledWith(DATABASE, 1));
        await new Promise((resolve) => setTimeout(resolve));
        expect(part(host, 'offer')).toBeNull();
        return { host, store, storage };
    }

    it.each([
        ['the page is shown again', () => document.dispatchEvent(new Event('visibilitychange'))],
        ['the network returns', () => window.dispatchEvent(new Event('online'))],
    ])('is offered when %s', async (_, happens) => {
        const { host, storage } = await hidden();
        storage.works = true;

        happens();

        await vi.waitFor(() => expect(part(host, 'offer')?.textContent).toContain('Skogstur.gpx'));
    });

    it('is named beside another trip before a change replaces it', async () => {
        const { host, store, storage } = await hidden();
        storage.works = true;

        choose(host, fileOf('Kysttur.gpx', fixtureText('loop')));

        await vi.waitFor(() =>
            expect(part(host, 'state')?.textContent).toBe(nb['gpx.keep.replaces'].replace('{name}', 'Skogstur.gpx')),
        );
        expect(await store.load()).toMatchObject({ name: 'Skogstur.gpx' });
    });
});

describe('drawing a route in the page', () => {
    const edit = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-edit="${name}"]`)!;
    const draw = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-open="draw"]')!;

    /** The page with a route to draw open. */
    async function drawing() {
        const fetch = fetchOf();
        vi.stubGlobal('fetch', fetch);
        const host = mountPage();
        draw(host).click();
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        await vi.waitFor(() => expect(edit(host, 'tool-pan').getAttribute('aria-pressed')).toBe('true'));
        expect(host.querySelector('[data-graph="guide"]')).not.toBeNull();
        expect(host.querySelector('[data-edit="draw-centre"]')).toBeNull();
        edit(host, 'tool-draw').click();
        await vi.waitFor(() => expect(edit(host, 'draw-centre')).not.toBeNull());
        return { host, fetch };
    }

    it('keeps the final point when a page visit unmounts the editor before the draft timer runs', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        const { host } = await drawing();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            edit(host, 'draw-centre').click();
            await vi.advanceTimersByTimeAsync(1);
            expect(text(host, '[data-viewer="status"]')).toContain('1 punkt');
            app!.unmount();
            app = undefined;
        } finally {
            vi.useRealTimers();
        }
        const store = idbStore();
        await vi.waitFor(async () => expect(await store.load()).toMatchObject({ name: 'Tegnet rute' }));
        const back = mountPage();
        const restore = () => back.querySelector<HTMLButtonElement>('[data-keep="restore"]');
        await vi.waitFor(() => expect(restore()).toBeTruthy());
        restore()!.click();
        await vi.waitFor(() => expect(text(back, '[data-viewer="status"]')).toContain('1 punkt'));
    });

    it('shows the pen controls on request without inventing totals or readings for an empty route', async () => {
        const { host, fetch } = await drawing();

        expect(text(host, '[data-viewer="status"]')).toBe('Tegner «Tegnet rute»: 0 punkter.');
        expect(edit(host, 'toggle').getAttribute('aria-pressed')).toBe('true');
        expect(edit(host, 'tool-draw').getAttribute('aria-pressed')).toBe('true');
        expect(host.querySelector('[data-total]')).toBeNull();
        expect(host.querySelector('[data-graph-id]')).toBeNull();
        // The module and the style, and nothing else: no example, no file.
        expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual([CORE, STYLE].sort());
    });

    it('draws points with the buttons and shows distance and heights with no time, speed or pause, and the height graph alone', async () => {
        const { host } = await drawing();

        edit(host, 'draw-centre').click();
        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toBe('Tegner «Tegnet rute»: 1 punkt.'));
        // The same count is written in the singular in the title too, not "1 punkter".
        expect(text(host, '.trip-title .muted-line')).toBe('1 punkt');
        edit(host, 'draw-east').click();
        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toBe('Tegner «Tegnet rute»: 2 punkter.'));
        edit(host, 'draw-east').click();
        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toBe('Tegner «Tegnet rute»: 3 punkter.'));

        // While drawing the panel says how much there is: the points and the length, in one line (the totals are the overview's).
        expect(text(host, '[data-edit="draw-info"]')).toBe('3 punkter · 200 m');
        expect(host.querySelector('[data-total]')).toBeNull();
        await switchTo(host, 'overview');
        expect(host.querySelectorAll('[data-total]')).toHaveLength(4);
        expect(text(host, '[data-total="distance"] dd')).toBe('200 m');
        expect(host.querySelector('[data-total="duration"]')).toBeNull();
        expect(host.querySelector('[data-total="pause"]')).toBeNull();
        expect(host.querySelector('[data-speed="switch"]')).toBeNull();
        expect(host.querySelector('[data-edit="compare"]')).toBeNull();
        expect(
            [...host.querySelectorAll('[data-graph-id]')].map((graph) => graph.getAttribute('data-graph-id')),
        ).toEqual(['elevation']);
        expect(host.querySelector('[data-graph="computed-note"]')).not.toBeNull();
        expect(map.tracks.at(-1)).toMatchObject({ pointCount: 3 });
    });

    it('goes on drawing, and can undo and save, when the terrain does not answer', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        const { host } = await drawing();
        const terrain = vi.spyOn(map, 'height').mockImplementation(() => new Promise(() => {}));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            edit(host, 'draw-centre').click();
            await vi.advanceTimersByTimeAsync(4_000);
            expect(text(host, '[data-viewer="status"]')).toBe('Tegner «Tegnet rute»: 0 punkter.');

            await vi.waitFor(
                () => expect(text(host, '[data-viewer="status"]')).toBe('Tegner «Tegnet rute»: 1 punkt.'),
                { timeout: 2_000 },
            );
            expect(host.textContent).toContain(nb['gpx.draw.done.append_unread'].replace('{number}', '1'));
            // The next point does not wait as long once more.
            edit(host, 'draw-east').click();
            await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toContain('2 punkter'));
            expect(edit(host, 'undo').disabled).toBe(false);
            await vi.waitFor(
                () => expect(text(host, '[data-keep="state"]')).toContain('Lagret på denne enheten: Tegnet rute'),
                { timeout: 5_000 },
            );
        } finally {
            vi.useRealTimers();
            terrain.mockRestore();
        }
    });

    it('downloads the route as a track with no time in it, under a name of its own', async () => {
        const created: Blob[] = [];
        vi.stubGlobal(
            'URL',
            Object.assign(URL, {
                createObjectURL: (blob: Blob) => (created.push(blob), 'blob:test'),
                revokeObjectURL: () => {},
            }),
        );
        const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        const { host } = await drawing();
        edit(host, 'draw-centre').click();
        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toContain('1 punkt.'));
        edit(host, 'draw-east').click();
        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toContain('2 punkter'));

        host.querySelector<HTMLButtonElement>('[data-export="button"]')!.click();
        await vi.waitFor(() => expect(created).toHaveLength(1));

        const written = await created[0]!.text();
        expect(written.match(/<trkpt /g)).toHaveLength(2);
        expect(written).not.toContain('<time>');
        expect(written).toContain('<ele>1000</ele>');
        await vi.waitFor(() =>
            expect(host.querySelector('[data-export="announcement"]')!.textContent).toBe(
                'Lastet ned Tegnet rute-turlink.gpx.',
            ),
        );
        clicked.mockRestore();
    });

    it('is replaced by the next file, with editing off again', async () => {
        const { host } = await drawing();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));

        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toContain('loop.gpx'));
        expect(edit(host, 'toggle').getAttribute('aria-pressed')).toBe('false');
        expect(host.querySelector('[data-edit="draw"]')).toBeNull();
    });

    it('speaks the language of the page', async () => {
        vi.stubGlobal('fetch', fetchOf());
        const host = mountPage('en', en);

        expect(draw(host).textContent!.trim()).toBe('Create a new route');
        draw(host).click();
        await vi.waitFor(() => expect(text(host, '[data-viewer="status"]')).toBe('Drawing “Drawn route”: 0 points.'));
    });
});

describe('the warning for a big track', () => {
    it('is not shown for an ordinary file (the boundary at 100,000 is in the viewer and browser tests)', async () => {
        const host = mountPage();

        choose(host, fileOf('loop.gpx', fixtureText('loop')));
        await vi.waitFor(() => expect(text(host, '[role="status"]')).toContain('Åpnet loop.gpx: 401 punkter.'));

        expect(host.querySelector('[data-viewer="warning"]')).toBeNull();
    });
});
