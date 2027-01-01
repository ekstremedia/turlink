// What the finder's test files share (`RouteFinder*.test.ts`): the live map and the route server stood in for, the routes they
// answer, and the map screen opened with the finder on it. Import this first: its mocks must be there before the screen is.
import { afterEach, beforeEach, expect, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import MapScreen from '../../resources/js/components/map/MapScreen.vue';
import type { ScreenUi } from '../../resources/js/components/map/screen';
import { routeFinderSource } from '../../resources/js/components/map/route-finder-source';
import { askedTexts, shareSheetSource } from '../../resources/js/components/map/share-sheet-source';
import { setupMap } from './map-support';
import { mountPage, nextTick } from './mount';
// Fetched when the finder opens. Loaded here first, so that no test waits for it to be compiled.
import '../../resources/js/components/routes/RouteFinder.vue';
import '../../resources/js/routes/on-map';
import '../../resources/js/map-icons';
// The weather's chip and panel, fetched when a site has the weather on: loaded here first, as the finder is.
import '../../resources/js/components/map/WeatherChip.vue';
import '../../resources/js/components/map/WeatherBox.vue';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

/** The screen's own state, kept so that a test can read what the preview told the weather. */
const screens = vi.hoisted(() => [] as ScreenUi[]);
vi.mock('../../resources/js/components/map/screen', async (importOriginal) => {
    const real = await importOriginal<typeof import('../../resources/js/components/map/screen')>();
    return {
        ...real,
        createScreenUi: () => {
            const ui = real.createScreenUi();
            screens.push(ui);
            return ui;
        },
    };
});

/** What the screen gave the map, so that a test can say what the map shows. */
const map = vi.hoisted(() => ({
    started: [] as Array<{ onSettled?: (view: Record<string, number>) => void; onUserMove?: () => void }>,
    /** A map that can be drawn on, for the tests of what the finder draws. */
    fake: null as null | Record<string, unknown>,
}));
vi.mock('../../resources/js/map/live', () => ({
    startLiveMap: vi.fn(async (options: (typeof map.started)[number]) => {
        map.started.push({
            ...options,
            onSettled(view) {
                options.onSettled?.(view);
                // The base map has finished its first frame. Only now may its public layers start.
                (map.fake?.map as { fire?: (type: string) => void } | undefined)?.fire?.('idle');
            },
        });
        // Every call does nothing; it is not a thenable.
        return new Proxy(
            {},
            {
                get: (_, name) =>
                    name === 'then' ? undefined : (map.fake?.[name as string] ?? (() => Promise.resolve())),
            },
        );
    }),
}));

export const VIEW = { west: 10.06, south: 60.0, east: 10.13, north: 60.02, zoom: 12 };
export const uuid = (n: number) => `0d6f0d0e-7a43-4a2c-9a39-${String(n).padStart(12, '0')}`;
export const notice = {
    attribution: '© Kartverket',
    licence_url: 'https://creativecommons.org/licenses/by/4.0/',
    source_url: 'https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen',
    source_updated: '2026-12-15T06:00:00Z',
};
export const summary = (n: number, more: object = {}) => ({
    kind: 'route',
    id: uuid(n),
    label: 'named',
    name: `Runde ${n}`,
    activity: 'walking',
    special_types: [],
    grade_state: 'graded',
    grade: 'easy',
    shape: 'line',
    sections: 1,
    length_m: 640,
    bounds: [10.06, 60, 10.12, 60.02],
    follow: false,
    follow_reason: 'catalogue.follow.too_long',
    ...more,
});
export const row = (n: number, more: object = {}) => ({
    ...summary(n, more),
    starts_inside: true,
    marker: [10.07, 60.01],
    part: 0,
    drawing: [[0, 0, 240, 240]],
});
export const page = (rows: unknown[], more = false) => ({
    revision: '12',
    results: rows,
    ...(more ? { next_cursor: 'c1' } : {}),
    notice,
});
export const preview = (more: object = {}) => ({
    revision: '12',
    result: {
        ...summary(1),
        end: [10.07, 60.01],
        restrictions: ['dogs_on_leash', 'fee', 'not_told_yet'],
        ...more,
    },
    preview: {
        lines: [
            [
                [10.07, 60.01],
                [10.08, 60.011],
            ],
        ],
        partial: false,
    },
    notice,
});

/** What the route server was asked, and what it answers next: queued answers first, else by the address. */
export const server = {
    asked: [] as Array<{ url: string; body?: Record<string, unknown> }>,
    queue: [] as Array<Response | Promise<Response> | 'offline'>,
    /** Whether the map's paths are published. */
    tiles: false,
    walkers: [] as unknown[],
    reports: [] as unknown[],
    /** The new routes in review, as an admin gets them. */
    waiting: [] as unknown[],
    /** The one that is opened, what an approval answers, and what was approved. */
    one: null as unknown,
    decision: 200,
    decided: [] as unknown[],
};
export const reply = (body: unknown, status = 200, headers?: Record<string, string>) =>
    new Response(JSON.stringify(body), { status, headers });

const fetchTexts = shareSheetSource.texts;
export const component = routeFinderSource.component;

beforeEach(() => {
    localStorage.clear();
    window.history.replaceState({}, '', '/kart');
    map.started.length = 0;
    map.fake = null;
    server.asked.length = 0;
    server.queue.length = 0;
    server.tiles = false;
    server.walkers = [];
    server.reports = [];
    server.waiting = [];
    server.one = null;
    server.decision = 200;
    server.decided = [];
    shareSheetSource.texts = async (url) => (url.endsWith('/map/route-texts') ? nb : {});
    askedTexts.clear();
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        server.asked.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
        // The map's paths are asked for beside the list, and take none of the answers that wait. With none published the
        // routes keep their dots.
        if (url === '/api/routes/map')
            return reply(server.tiles ? { tiles: `${url}/{z}/{x}/{y}`, minzoom: 5, maxzoom: 12 } : {});
        if (url === '/api/routes/walkers') return reply({ routes: server.walkers });
        // Walker reports run beside, and never consume an answer intended for, the public route requests.
        if (url.includes('/reports?')) return reply({ reports: server.reports });
        if (url === '/admin/reviews/routes' && init?.method === 'POST') {
            server.decided.push(JSON.parse(init.body as string));
            if (server.decision === 200) server.waiting = [];
            return reply({ count: 1 }, server.decision);
        }
        if (url === '/admin/reviews/routes') return reply({ routes: server.waiting });
        if (url.startsWith('/admin/reviews/routes/')) return reply(server.one ?? {}, server.one ? 200 : 404);
        const next = server.queue.shift();
        if (next === 'offline') throw new TypeError('offline');
        if (next) return next;
        if (url.includes('/line?')) {
            const of = url.slice('/api/routes/'.length).split('/')[0]!;
            return reply({ revision: '12', id: of, exact: true, lines: preview().preview.lines, notice });
        }
        return reply(
            url.includes('/search')
                ? page([row(1), row(2)])
                : preview({ id: url.slice('/api/routes/'.length).split('?')[0] }),
        );
    });
});
afterEach(() => {
    vi.useRealTimers();
    shareSheetSource.texts = fetchTexts;
    routeFinderSource.component = component;
    vi.unstubAllGlobals();
});

export async function settle() {
    for (let i = 0; i < 12; i++) {
        await Promise.resolve();
        await nextTick();
    }
    // A response's body is read over a macrotask or two.
    await new Promise((resolve) => setTimeout(resolve));
    await nextTick();
}

export const id = (host: HTMLElement, testid: string) => host.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
export const press = async (element: Element | null | undefined) => {
    (element as HTMLElement).click();
    await settle();
};
export const text = (host: HTMLElement, testid: string) => id(host, testid)?.textContent?.replace(/\s+/g, ' ').trim();
export const focused = () => (document.activeElement as HTMLElement | null)?.dataset.testid;
export const key = (on: Element, name: string) =>
    on.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
export const searches = () => server.asked.filter((asked) => asked.url.includes('/search'));
/** What the line under the field says as it is seen: the words that are not on their way out. */
export function lineSays(host: HTMLElement) {
    const shown = [...id(host, 'route-line')!.querySelectorAll('.route-said > :not(.sr-only):not(.route-gone)')];
    return shown
        .map((part) => {
            const copy = part.cloneNode(true) as HTMLElement;
            copy.querySelector('.route-coming:not(.route-now)')?.remove();
            return copy.textContent!.replace(/\s+/g, ' ').trim();
        })
        .filter(Boolean)
        .join(' | ');
}
/** The button at the line's end while it is offered: its test id and its words. */
export function lineButton(host: HTMLElement) {
    const button = id(host, 'route-line')!.querySelector<HTMLButtonElement>('.route-here.route-worth');
    return button ? [button.dataset.testid, button.textContent!.trim()] : null;
}
/** Another place than `VIEW`, of the same size. */
export const ELSEWHERE = { ...VIEW, west: 10.2, east: 10.27 };
/** The person moves the map to `view`, and it comes to rest there: asked about a moment later. */
export async function moveMap(view: typeof VIEW = ELSEWHERE) {
    map.started[0]!.onUserMove!();
    map.started[0]!.onSettled!(view);
    await settle();
}
/** The number of searches once it is `count`: a move's waits for the map to rest, and a second after the last. */
export const asked = (count: number) => vi.waitFor(() => expect(searches()).toHaveLength(count), { timeout: 3000 });
/** Longer than a move that is going to be asked about takes. */
export const rested = () => new Promise((resolve) => setTimeout(resolve, 1200));
/** An answer held back until it is given. */
export function held() {
    let give!: (response: Response) => void;
    server.queue.push(new Promise<Response>((resolve) => (give = resolve)));
    return (response: Response) => give(response);
}
export function typeName(host: HTMLElement, value: string) {
    const field = id(host, 'route-search') as HTMLInputElement;
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
}
/** jsdom lays nothing out and keeps no scroll: the element is given one that can be read back. */
export function scrolledTo(element: Element, top: number) {
    Object.defineProperty(element, 'scrollTop', { value: top, writable: true, configurable: true });
    return element as HTMLElement;
}
/** Longer than ✕ takes a press for a part of the one before it (`MapFinder.vue`). */
export const later = () => new Promise((resolve) => setTimeout(resolve, 450));

/** A window narrower than the finder's column: no field takes the focus by itself, and a keyboard may stand on the screen. */
export function narrowWindow(bound: 'min-width' | 'max-width' = 'min-width') {
    const real = window.matchMedia.bind(window);
    vi.stubGlobal('matchMedia', (query: string) =>
        query.includes(bound) ? { matches: bound === 'max-width' } : real(query),
    );
}

/** The map screen with the finder open and the map at rest on `view`. */
export async function mountFinder({
    harness = setupMap(),
    view = VIEW as typeof VIEW | null,
    rows = true,
    position = null as { lat: number; lon: number } | null,
    weather = false,
    warnings = false,
} = {}) {
    await harness.ctl.init();
    if (position) harness.ctl.state.position = { ...position, t: Date.now(), h_acc: 8 } as never;
    const host = mountPage(MapScreen, {
        ctl: harness.ctl,
        languages: [],
        tilesUrl: '/tiles',
        storage: 'device',
        weather,
        warnings,
    });
    await settle();
    await vi.waitFor(() => expect(map.started).toHaveLength(1));
    if (view) map.started[0]!.onSettled!(view);
    await press(id(host, 'map-find'));
    await vi.waitFor(() => expect(id(host, 'route-finder')).not.toBeNull());
    if (rows) await vi.waitFor(() => expect(id(host, `route-row-${uuid(1)}`)).not.toBeNull());
    return { host, ...harness };
}

export const tab = (host: HTMLElement, which: 'public' | 'mine' | 'favourites') => id(host, `route-tab-${which}`)!;
/** The tabs as a screen reader is told them: each with whether it is chosen. */
export const chosen = (host: HTMLElement) =>
    [...id(host, 'route-tabs')!.querySelectorAll('[role="tab"]')].map((one) => one.getAttribute('aria-selected'));
/** The state's sentence once it is `expected`. */
export const says = (host: HTMLElement, expected: string) =>
    vi.waitFor(() => expect(text(host, 'route-state')).toBe(expected), { timeout: 2000 });

/** What the hoisted mocks above keep. */
export { map, screens };
