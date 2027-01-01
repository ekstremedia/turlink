// The map screen in jsdom: the contract's ids (`docs/map-screen.md`) are where the screen says they are, a press does what
// the contract says (record, pause, finish, discard, the guest's fourth trip, the menu and its badge, the layers, follow and
// release, My tracks, the finder, full screen and Escape, the question before a link leaves, hidden zones), and what the
// controller decides reaches the map. The controller is the real one over an in-memory store; the map itself (WebGL) is a spy.
// Real browser, real IndexedDB, real geolocation: `tests/browser/record.spec.ts`. The panes' layout at a size is CSS and is
// looked at in a browser (`tests/browser/map.spec.ts`), not here.
import { dismissDialog } from './dialog';
import { heatAnswer } from '../unit/browse-fakes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { expectNoAutofill } from './autofill';
import { reactive } from 'vue';
import MapScreen from '../../resources/js/components/map/MapScreen.vue';
import MapTools from '../../resources/js/components/map/MapTools.vue';
// The friends panel is fetched when it opens. Loaded here first, so that no test waits for it to be compiled.
import '../../resources/js/components/FriendsView.vue';
// So is the finder's public view, with the control that leads to the person's own.
import '../../resources/js/components/routes/RouteFinder.vue';
import { shareSheetSource } from '../../resources/js/components/map/share-sheet-source';
// So is the trimmer (`Trim turen`).
import '../../resources/js/components/map/TrimPanel.vue';
// So are the weather's chip and panel.
import '../../resources/js/components/map/WeatherChip.vue';
import '../../resources/js/components/map/WeatherBox.vue';
import { trimSource } from '../../resources/js/components/map/trim-source';
import { createTrimmer, openTrimmer } from '../../resources/js/record/trim';
import { core } from '../unit/support';
import '../../resources/js/map-icons';
import { rememberedView } from '../../resources/js/map/view-memory';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import { rememberAccount, rememberAccountId } from '../../resources/js/account';
import type { Discovered } from '../../resources/js/record/account';
import type { FollowFacts } from '../../resources/js/trips/types';
import { observeSession } from '../../resources/js/record/observer';
import type { FollowStatus, GoalChoice } from '../../resources/js/record/core';
import { GUEST, type GeoFix } from '../../resources/js/record/types';
import { followsNothing } from '../unit/browse-fakes';
import { START, T0, fixAt, tripRecord } from '../unit/record-support';
import { inertia } from './inertia-stub';
import { answer, NOON } from '../unit/weather-support';
import { accountWith, GUEST_PAGE, setupMap } from './map-support';
import type { Reply } from '../../resources/js/record/sync';
import type { HeatTrails } from '../../resources/js/trips/heat-trails';
import { easing, mountPage, nextTick, unmountPages } from './mount';

// The trimmer counts with the REAL core, read from its file (the page fetches it).
vi.mock('../../resources/js/record/trim', async (original) => {
    const actual = await original<typeof import('../../resources/js/record/trim')>();
    return { ...actual, openTrimmer: vi.fn() };
});

// The screen takes a `#walk=` code out of the address through Inertia, which owns the history entry (`pages/Gpx.vue` says why).
vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

/** What the screen told the live map, in order. */
const map = vi.hoisted(() => ({
    started: [] as Array<{
        layer: string;
        tilesUrl: string;
        locale: string;
        onUserMove: () => void;
        onView: (view: { atMinZoom: boolean; atMaxZoom: boolean; tilesFailed: boolean }) => void;
        onMode: (mode: '2d' | '3d') => void;
        onCredits: (credits: HTMLElement, scale: HTMLElement) => void;
        /** What the map says of the trips that are pointed at on it, and what it asks the page about them. */
        onTrack: (uuid: string | null) => void;
        trackWords: (uuid: string) => { name: string; detail: string } | null;
    }>,
    layers: [] as string[],
    /** What of the base layer was to be shown, each time the map was told. */
    details: [] as unknown[],
    positions: [] as unknown[],
    follow: [] as boolean[],
    lines: [] as unknown[],
    tracks: [] as unknown[],
    /** The trip of each line of each draw of My tracks (a press on a line opens it). */
    owners: [] as unknown[],
    /** The footprints markers of each draw of My tracks, the review's line and dot, the followed route, the heat cells. */
    markers: [] as unknown[],
    reviews: [] as Array<{ line: unknown; dot: unknown }>,
    routes: [] as unknown[],
    /** What of the followed route is drawn as walked, and where its goal is. */
    walked: [] as Array<[unknown, unknown]>,
    /** The way a line is walked, each time it was given: of the followed or the chosen one, and what. */
    courses: [] as Array<[string, unknown]>,
    heat: [] as Array<HeatTrails | null>,
    /** What of the account's the map had last been given each time it was told to let go of all that fades. */
    cuts: [] as unknown[],
    zones: [] as unknown[],
    placing: [] as Array<number | null>,
    /** The trip each row of the finder asked the map to bring forward (`null`: none), and whether tracks may be pointed at. */
    pointed: [] as unknown[],
    pointable: [] as boolean[],
    /** The controls' asks: `zoomIn`, `zoomOut`, `fit`, `mode:3d`, `reload`. */
    asked: [] as string[],
    /** The lines each `fit` was asked to frame alone (`undefined`: the usual frame). */
    fits: [] as unknown[],
    /** The views a link asked for. */
    cameras: [] as unknown[],
    /** How far the middle of the map had moved each time it was told its new size. */
    resized: [] as Array<[number, number]>,
    centred: 0,
    removed: 0,
}));
vi.mock('../../resources/js/map/live', () => ({
    startLiveMap: vi.fn(
        async (options: {
            layer: string;
            locale: string;
            tilesUrl: string;
            onUserMove: () => void;
            onView: (view: { atMinZoom: boolean; atMaxZoom: boolean; tilesFailed: boolean }) => void;
            onMode: (mode: '2d' | '3d') => void;
            onCredits: (credits: HTMLElement, scale: HTMLElement) => void;
            onTrack: (uuid: string | null) => void;
            trackWords: (uuid: string) => { name: string; detail: string } | null;
        }) => {
            map.started.push(options);
            const credits = document.createElement('details');
            credits.textContent = 'Tiles © Esri | © OpenStreetMap contributors';
            const scale = document.createElement('div');
            scale.textContent = '300 m';
            options.onCredits(credits, scale);
            return {
                setLayer: async (layer: string) => void map.layers.push(layer),
                setDetails: (details: unknown) => void map.details.push(details),
                setPosition: (fix: unknown) => void map.positions.push(fix),
                setFollow: (on: boolean) => void map.follow.push(on),
                centre: () => void map.centred++,
                setLine: (line: unknown) => void map.lines.push(line),
                setTracks: (lines: unknown, owners?: unknown) => {
                    map.tracks.push(lines);
                    map.owners.push(owners);
                },
                pointTrack: (track: unknown) => void map.pointed.push(track),
                setTrackPointing: (on: boolean) => void map.pointable.push(on),
                trackUnder: () => false,
                zoomIn: () => void map.asked.push('zoomIn'),
                zoomOut: () => void map.asked.push('zoomOut'),
                // The real map answers through `onMode` once kart3d has changed the view (it can also fall back to flat itself).
                setMode: (mode: '2d' | '3d') => {
                    map.asked.push(`mode:${mode}`);
                    options.onMode(mode);
                },
                fit: (only?: unknown) => {
                    map.asked.push('fit');
                    map.fits.push(only);
                },
                setCamera: (camera: unknown) => void map.cameras.push(camera),
                resize: (moved: [number, number]) => void map.resized.push(moved),
                reload: () => void map.asked.push('reload'),
                setMarkers: (markers: unknown) => void map.markers.push(markers),
                setReview: (line: unknown, dot: unknown) => void map.reviews.push({ line, dot }),
                setFollowRoute: (route: unknown) => void map.routes.push(route),
                setFollowWalked: (walked: unknown, goal: unknown) => void map.walked.push([walked, goal]),
                setCourse: (of: string, course: unknown) => void map.courses.push([of, course]),
                setHeatTrails: (trails: HeatTrails | null) => void map.heat.push(trails),
                cutFades: () =>
                    void map.cuts.push([map.tracks.at(-1), map.markers.at(-1), map.reviews.at(-1), map.heat.at(-1)]),
                setZones: (zones: unknown) => void map.zones.push(zones),
                setPlacing: (radius: number | null) => void map.placing.push(radius),
                centreOfMap: () => ({ lat: 60.2, lon: 10.3 }),
                camera: () => ({ zoom: 12, lat: 60.2, lon: 10.3, bearing: 0, pitch: 0, mode: '2d' as const }),
                lineLength: () => 0,
                remove: () => void map.removed++,
            };
        },
    ),
}));

const LANGUAGES = [
    { code: 'nb', name: 'Norsk bokmål', href: '/kart' },
    { code: 'en', name: 'English', href: '/en/kart' },
];

const fetchTexts = shareSheetSource.texts;
afterEach(() => void (shareSheetSource.texts = fetchTexts));

beforeEach(() => {
    sessionStorage.removeItem('turlink-map-view');
    localStorage.removeItem('turlink-esri-v1');
    // The page's texts already have the finder's: the tests are given every one.
    shareSheetSource.texts = async (url) => (url.endsWith('route-texts') ? {} : fetchTexts(url));
    // jsdom has the dialog element but not its modal behaviour.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
    // The page is /kart: a link to the same page (the hash of a link, the brand to `/`) is told apart from one that
    // leaves it.
    window.history.replaceState({}, '', '/kart');
    inertia.reset();
    Object.values(map).forEach((value) => Array.isArray(value) && (value.length = 0));
    map.centred = 0;
    map.removed = 0;
});
afterEach(() => vi.useRealTimers());

type Harness = ReturnType<typeof setupMap>;

/** Lets pending promises (the store, the controller, a dynamic import) settle and the screen draw. */
async function settle() {
    for (let i = 0; i < 12; i++) {
        await Promise.resolve();
        await nextTick();
    }
}

/**
 * What the browser does when Escape is pressed in a modal dialog: the element closes by itself (its `open` attribute goes) and
 * fires `close`, whatever the page thinks. Not `close()`, which a page calls; this is the way a person does it.
 */
async function escapeDialog(host: HTMLElement) {
    const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!;
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    dialog.removeAttribute('open');
    dialog.dispatchEvent(new Event('close'));
    await settle();
}

async function mountScreen(
    harness: Harness = setupMap(),
    {
        messages = undefined as Record<string, string> | undefined,
        storage = 'device' as 'device' | 'memory',
        satelliteEnabled = true,
        weather = undefined as boolean | undefined,
    } = {},
) {
    await harness.ctl.init();
    // Friends, the finder's views and the weather are virtual-DOM children. Use the same interop as the Inertia page.
    const host = mountPage(
        MapScreen,
        {
            ctl: harness.ctl,
            returnView: rememberedView(location),
            languages: LANGUAGES,
            tilesUrl: '/tiles',
            satelliteEnabled,
            storage,
            ...(weather !== undefined && { weather }),
        },
        messages ? { messages, locale: 'en' } : undefined,
    );
    await settle();
    return { host, ...harness };
}

/** The panel reads its own HTTP resources, independently of the map controller's fake server. */
function mockPanel(badges?: () => Promise<Response>, stalled?: Promise<Response>) {
    localStorage.setItem('turlink-account', '1');
    localStorage.setItem('turlink-account-id', '7');
    vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('friends-texts')) {
            const reply = stalled;
            stalled = undefined;
            return reply ?? Response.json(nb);
        }
        if (url === '/account/me')
            return badges?.() ?? Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } });
        return Response.json(url === '/account/friends' ? { friendships: [] } : { blocks: [] });
    });
}
function resetPanel() {
    localStorage.clear();
    vi.unstubAllGlobals();
}

const id = (host: HTMLElement, testid: string) => host.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const press = async (element: HTMLElement | null) => {
    element!.click();
    await settle();
};
/** The finder's own view, "Mine and shared", by its tab, as a person gets there. */
async function openMine(host: HTMLElement) {
    await vi.waitFor(() => expect(id(host, 'route-tab-mine')).not.toBeNull());
    await press(id(host, 'route-tab-mine'));
}
/** Opens the layers panel, which holds the base maps, My tracks, the heatmap and Full screen. */
async function openLayers(host: HTMLElement) {
    if (!id(host, 'map-layers-menu')) await press(id(host, 'map-layers'));
}
/** Into full screen by its row in the layers panel. The way out is the tool with the same id. */
async function goFullScreen(host: HTMLElement) {
    await openLayers(host);
    await press(id(host, 'map-fullscreen'));
}
const immersive = (host: HTMLElement) => id(host, 'map-screen')!.classList.contains('immersive');
/** The GPX of a trip of the finder: its row opens the review, and the review's menu has the download (R41). */
async function downloadGpx(host: HTMLElement, uuid: string) {
    await press(id(host, `map-trip-${uuid}`));
    await press(id(host, `map-trip-menu-${uuid}`));
    await press(id(host, `map-trip-gpx-${uuid}`));
}

/**
 * A control's accessible name as a screen reader reads it (the part of the computation these buttons need): `aria-label` first,
 * else the text of its content with what is `aria-hidden` left out.
 */
function accessibleName(element: Element): string {
    const label = element.getAttribute('aria-label');
    if (label) return label;
    const read = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
        if (!(node instanceof Element) || node.getAttribute('aria-hidden') === 'true') return '';
        return [...node.childNodes].map(read).join('');
    };
    return read(element).replace(/\s+/g, ' ').trim();
}

/** The device gives a reading, as the browser's `watchPosition` does. */
const reading = (harness: Harness, fix: GeoFix) => {
    // Match the recording device's wall clock to each synthetic fix, as on a phone with the right time.
    harness.clock((fix.t - T0) / 1000);
    harness.fix(fix);
};

describe('the screen and its ids', () => {
    it('never promises persistence or a queued upload for a temporary walk', async () => {
        const { ctl, host } = await mountScreen(setupMap(), { storage: 'memory' });
        ctl.state.sync.status = 'waiting';
        ctl.state.sync.waiting = 2;
        ctl.state.notes.saved = { uuid: 'local', name: 'Walk', local: true };
        await settle();
        expect(id(host, 'map-toast')!.textContent).toContain(nb['map.note.storage_memory']);
        expect(host.textContent).not.toContain(nb['map.note.upload_waiting'].replace('{count}', '2'));
    });

    // A plural beside a one reads as a fault: "1 punkter venter", "1 turer".
    it('says one waiting point and one old trip as one, and more as many', async () => {
        const { ctl, host } = await mountScreen();
        const say = async (count: number) => {
            ctl.state.sync.status = 'waiting';
            ctl.state.sync.waiting = count;
            ctl.state.dialog = { kind: 'adopt', count };
            await settle();
            return host.textContent!.replace(/\s+/g, ' ');
        };

        const one = await say(1);
        expect(one).toContain('1 punkt venter på å bli sendt.');
        expect(one).toContain('Denne enheten har 1 tur fra før du logget inn. Vil du legge den i kontoen din?');
        const two = await say(2);
        expect(two).toContain('2 punkter venter på å bli sendt.');
        expect(two).toContain('Denne enheten har 2 turer fra før du logget inn. Vil du legge dem i kontoen din?');
    });

    it('names the trips, the favourites or both in the first sign-in’s question', async () => {
        const { ctl, host } = await mountScreen();
        const say = async (count: number, favourites: number) => {
            const ids = Array.from({ length: favourites }, (_, n) => `${n}`);
            ctl.state.dialog = { kind: 'adopt', count, favourites: { ids, until: '' } };
            await settle();
            return [
                host.querySelector('dialog[open] h2')!.textContent!.trim(),
                ...[...id(host, 'map-adopt')!.querySelectorAll('p')].map((p) => p.textContent!.trim()),
            ];
        };

        expect(await say(0, 1)).toEqual([
            'Flytte favorittene til kontoen din?',
            'Denne nettleseren har 1 favorittrute fra før du logget inn. Vil du legge den i kontoen din?',
        ]);
        expect(await say(0, 3)).toEqual([
            'Flytte favorittene til kontoen din?',
            'Denne nettleseren har 3 favorittruter fra før du logget inn. Vil du legge dem i kontoen din?',
        ]);
        expect(await say(2, 3)).toEqual([
            'Flytte turer og favoritter til kontoen din?',
            'Denne enheten har 2 turer fra før du logget inn. Vil du legge dem i kontoen din?',
            'Favorittruter som flyttes med: 3.',
        ]);
    });

    it.each([
        ['failed', 'map.adopt.failed'],
        ['full', 'map.adopt.full'],
    ] as const)('says in the toast that the favourites were not moved (%s)', async (why, key) => {
        const { ctl, host } = await mountScreen();
        ctl.state.notes.unmoved = why;
        await settle();
        expect(id(host, 'map-toast')!.textContent!.trim()).toBe(nb[key]);
    });

    it('has the contract’s parts for a guest who is not recording: the navbar, the actions and the tools, not the walk', async () => {
        const { host } = await mountScreen();

        for (const testid of [
            'map-screen',
            'map-canvas',
            'map-header',
            'map-home',
            'map-locate',
            'map-accuracy',
            'map-menu',
            'map-dock',
            'map-find',
            'map-record',
            'map-draw',
            'map-tools',
            'map-layers',
            'map-3d',
            'map-zoom-in',
            'map-zoom-out',
            'map-credits-button',
        ]) {
            expect(id(host, testid), testid).not.toBeNull();
        }
        // The map itself is the region called "Kart": what one can do here has a name of its own.
        expect(id(host, 'map-dock')!.getAttribute('aria-label')).toBe('Turvalg');
        // What is only there at times: the walk, Fit (the review), Friends (an account), and what a panel holds.
        for (const testid of [
            'map-numbers',
            'map-controller',
            'map-pause',
            'map-finish',
            'map-browser-note',
            'map-fit',
            'map-friends',
            'map-layers-menu',
            'map-fullscreen',
            'map-tracks',
        ]) {
            expect(id(host, testid), testid).toBeNull();
        }
        // The map is flat to begin with; there is no compass button (the web's tools have none).
        expect(id(host, 'map-3d')!.dataset.state).toBe('off');
        expect(id(host, 'map-3d')!.getAttribute('aria-pressed')).toBe('false');
        expect(id(host, 'map-compass')).toBeNull();
        expect(host.querySelector('h1')?.textContent).toBeTruthy();
    });

    it('has the main actions right after the navbar in the document, so that Tab meets them before the map', async () => {
        const { host } = await mountScreen();
        const order = [...id(host, 'map-screen')!.querySelectorAll<HTMLElement>('a, button, summary')]
            .filter((control) => !control.closest('details:not([open]) ul'))
            .map((control) =>
                control.hasAttribute('data-theme-switch') ? 'theme' : (control.dataset.testid ?? control.localName),
            )
            .slice(0, 8);
        expect(order).toEqual([
            'map-home',
            'map-locate',
            'summary',
            'theme',
            'map-menu',
            'map-find',
            'map-record',
            'map-draw',
        ]);
    });

    it('says "GPS" on the position’s button until there is a position, and then how exact it is', async () => {
        const harness = setupMap({ permission: 'granted' });
        const { host } = await mountScreen(harness);
        const locate = id(host, 'map-locate')!;
        const accuracy = id(host, 'map-accuracy')!;
        expect(accuracy.textContent).toBe('GPS');
        // What is written on it is in its name (WCAG 2.5.3).
        expect(accessibleName(locate)).toBe('Vis posisjonen min. Min posisjon GPS');

        await press(locate);
        for (const [metres, says] of [
            [12.4, '± 12 m'],
            [999.4, '± 999 m'],
            [999.6, '± 1 km'],
            [1540, '± 1,5 km'],
            [23_400, '± 23 km'],
        ] as const) {
            reading({ host, ...harness } as Harness, fixAt(0, 0, 0, { h_acc: metres }));
            await settle();
            expect(accuracy.textContent!.replace(/\u00a0/g, ' '), String(metres)).toBe(says);
        }
        expect(accessibleName(locate)).toContain('Vis posisjonen min: følger deg. Min posisjon ± 23');
    });

    it('links Create route to the GPX tool’s new route and Home from the brand, in the page’s language', async () => {
        const { host } = await mountScreen();
        expect(accessibleName(id(host, 'map-draw')!)).toBe('Lag rute');
        expect(id(host, 'map-draw')!.getAttribute('href')).toBe('/rediger-kart#draw');
        expect(id(host, 'map-home')!.getAttribute('href')).toBe('/');
    });

    it('names every button and never leaves one with no text for a screen reader', async () => {
        const { host } = await mountScreen();
        const unnamed = [...host.querySelectorAll('button, a')].filter(
            (control) => !(control.getAttribute('aria-label') || control.textContent?.trim()),
        );
        expect(unnamed.map((control) => control.outerHTML)).toEqual([]);
    });

    it('starts the map in its own chunk with the page’s tile address and the remembered layer', async () => {
        const harness = setupMap({ settings: { layer: 'satellite' } });
        localStorage.setItem('turlink-esri-v1', 'yes');
        await mountScreen(harness);
        expect(map.started).toHaveLength(1);
        expect(map.started[0]).toMatchObject({ layer: 'satellite', tilesUrl: '/tiles' });
    });

    it('says plainly that the map could not be drawn, and goes on without it', async () => {
        const live = await import('../../resources/js/map/live');
        vi.mocked(live.startLiveMap).mockRejectedValueOnce(new Error('no webgl'));
        const { host } = await mountScreen();
        expect(host.querySelector('[role="alert"]')?.textContent).toContain('Kartet kunne ikke vises');
        expect(id(host, 'map-record')).not.toBeNull();
    });
});

describe('a map whose code or style was lost at the start', () => {
    const missing = (host: HTMLElement) => id(host, 'map-canvas')!.querySelector('[role="alert"]');
    /** The screen on a weak network: what `startLiveMap` throws when `/map/outdoor.json` did not come, `times` times. */
    async function lostScreen(times = 1) {
        const { startLiveMap } = await import('../../resources/js/map/live');
        for (let i = 0; i < times; i++) vi.mocked(startLiveMap).mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const screen = await mountScreen();
        expect(missing(screen.host)?.textContent).toBe(nb['map.error.no_map']);
        expect(map.started).toHaveLength(0);
        return screen;
    }
    afterEach(async () => {
        vi.useRealTimers();
        // A try that a test did not come to is not the next test's.
        vi.mocked((await import('../../resources/js/map/live')).startLiveMap).mockReset();
    });

    it('starts when the signal is back', async () => {
        const { host } = await lostScreen();
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(map.started).toHaveLength(1);
        expect(missing(host)).toBeNull();
        // The page's own state is on it, as on a map that came at once.
        expect(map.positions).not.toHaveLength(0);
    });

    it('starts by itself after five seconds, and the sentence stands still until then', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        const { host } = await lostScreen(2);
        const said = missing(host);
        await vi.advanceTimersByTimeAsync(5_000);
        await settle();
        expect(missing(host), 'a new element would be read aloud again').toBe(said);
        await vi.advanceTimersByTimeAsync(15_000);
        await settle();
        expect(map.started).toHaveLength(1);
        expect(missing(host)).toBeNull();
    });

    it('starts with "Try again", and never twice', async () => {
        const { host } = await lostScreen();
        const button = id(host, 'map-start-again')!;
        expect(button.textContent!.trim()).toBe(nb['map.note.tiles_retry']);
        button.focus();
        button.click();
        button.click();
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(map.started).toHaveLength(1);
        expect(id(host, 'map-start-again')).toBeNull();
        await vi.waitFor(() =>
            expect(document.activeElement, 'the focus is on the map, not lost with the button').toBe(
                id(host, 'map-canvas'),
            ),
        );
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(map.started).toHaveLength(1);
    });

    it('takes the focus of "Try again" also when it comes by itself, and of nothing else', async () => {
        const first = await lostScreen();
        id(first.host, 'map-start-again')!.focus();
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(map.started).toHaveLength(1);
        expect(document.activeElement).toBe(id(first.host, 'map-canvas'));
        unmountPages();
        map.started.length = 0;

        const { host } = await lostScreen();
        id(host, 'map-layers')!.focus();
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(map.started).toHaveLength(1);
        expect(document.activeElement).toBe(id(host, 'map-layers'));
    });

    it('says so again when "Try again" did not help', async () => {
        const { host } = await lostScreen(2);
        const said = missing(host);
        await press(id(host, 'map-start-again'));
        expect(missing(host)?.textContent).toBe(nb['map.error.no_map']);
        expect(missing(host), 'read aloud anew').not.toBe(said);
        expect(id(host, 'map-start-again')).not.toBeNull();
    });

    it('shows live friends when it comes after all, also when they gave up on it', async () => {
        const { ctl } = await lostScreen(2);
        const installs: Array<Promise<unknown>> = [];
        const renderer = vi.fn(async (install: (current: () => boolean) => Promise<void>) => {
            installs.push(install(() => true).catch((error: unknown) => error));
            await installs.at(-1);
        });
        Object.assign(ctl.state, { live: { state: {}, renderer, rendererFailure: vi.fn(), cancelCamera: vi.fn() } });
        await settle();
        expect(renderer).toHaveBeenCalledTimes(1);
        expect(await installs[0]).toBeInstanceOf(Error);

        window.dispatchEvent(new Event('online'));
        await settle();
        expect(map.started).toHaveLength(1);
        expect(renderer).toHaveBeenCalledTimes(2);
    });

    it('offers no other try to a browser without WebGL', async () => {
        const { startLiveMap } = await import('../../resources/js/map/live');
        vi.mocked(startLiveMap).mockImplementationOnce(async (options) => {
            (options as unknown as { onProblem(problem: string): void }).onProblem('no-webgl');
            throw new Error('the browser gave no WebGL');
        });
        const { host } = await mountScreen();
        expect(missing(host)?.textContent).toBe(nb['map.error.no_map']);
        expect(id(host, 'map-start-again')).toBeNull();
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(map.started).toHaveLength(0);
    });

    it('asks for nothing once the page is left', async () => {
        await lostScreen();
        unmountPages();
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(map.started).toHaveLength(0);
    });
});

describe('recording', () => {
    async function recordingScreen() {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        return screen;
    }

    it('keeps a guest recording private if an account is discovered while walking', async () => {
        const { ctl, host, remember } = await recordingScreen();
        remember(7);
        await ctl.accountFound(accountWith(0));
        Object.assign(ctl.state, { live: { state: {}, renderer: async () => {} } });
        await settle();
        expect(ctl.state.account.kind).toBe('account');
        expect(ctl.state.recorder.trip?.owner).toBe(GUEST);
        expect(id(host, 'map-pause')).not.toBeNull();
        expect(id(host, 'map-live-share')).toBeNull();
    });

    it('asks about a guest’s walk that is saved after a sign-in, and shows it in the account at a yes', async () => {
        const screen = await recordingScreen();
        const { ctl, host, remember } = screen;
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 20));
        await ctl.recorder.idle();
        remember(7);
        await ctl.accountFound(accountWith(0));
        await settle();
        expect(id(host, 'map-adopt')).toBeNull();

        await press(id(host, 'map-finish'));
        await press(id(host, 'map-finish-save'));
        await vi.waitFor(() => expect(id(host, 'map-adopt')).not.toBeNull());
        expect(id(host, 'map-adopt')!.textContent).toContain('Denne enheten har 1 tur fra før du logget inn.');
        await press(id(host, 'map-adopt-yes'));
        await vi.waitFor(() => expect(ctl.state.trips).toHaveLength(1));
        expect(id(host, 'map-adopt')).toBeNull();
    });

    it('puts the walk in the place of the actions, waiting for GPS first and without numbers', async () => {
        // The time counts from the walk's start to the page's own clock, and the walk starts at the harness's fixed T0: the
        // clock stands at it, or this test fails from that time of day on.
        vi.useFakeTimers({ toFake: ['Date'], now: T0 });
        const screen = await recordingScreen();
        const { host } = screen;

        for (const gone of ['map-record', 'map-dock', 'map-time', 'map-profile', 'map-live-share', 'map-live-controls'])
            expect(id(host, gone), gone).toBeNull();
        for (const there of ['map-numbers', 'map-controller', 'map-pause', 'map-finish'])
            expect(id(host, there), there).not.toBeNull();
        expect(id(host, 'map-status')!.dataset.state).toBe('waiting');
        expect(id(host, 'map-status')!.textContent!.trim()).toBe('Venter på GPS');
        // In sight while there are no numbers, and said by the walk's own voice, never by two.
        expect(id(host, 'map-status')!.classList.contains('sr-only')).toBe(false);
        expect(id(host, 'map-status')!.hasAttribute('role')).toBe(false);
        expect(id(host, 'map-said')!.textContent).toBe('Venter på GPS');
        expect(id(host, 'map-pause')!.dataset.state).toBe('recording');
        expect(id(host, 'map-browser-note')!.textContent).toContain('bare opp mens denne siden er åpen');
    });

    it('says that the clock is wrong when it keeps every fix out of the walk, and not after it is put right', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: T0 });
        const screen = await recordingScreen();
        const { host, ctl } = screen;
        // The phone is an hour behind the satellites: the dot moves, and nothing can be recorded.
        for (let second = 0; second < 60; second += 5) screen.fix(fixAt(3600 + second, second));
        await ctl.recorder.idle();
        await settle();
        expect(ctl.state.position).not.toBeNull();
        expect(id(host, 'map-status')!.dataset.state).toBe('waiting');
        expect(id(host, 'map-clock-note')!.textContent).toContain('Klokken på enheten går feil');

        reading(screen, fixAt(3665, 65));
        await ctl.recorder.idle();
        await settle();
        expect(id(host, 'map-status')!.dataset.state).toBe('recording');
        expect(ctl.recorder.state.error).toBeUndefined();
        expect(id(host, 'map-clock-note')?.inert ?? true).toBe(true);
    });

    it('shows time, distance and ascent in the contract’s shapes once there are fixes, and height with its profile in the finish dialog', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: T0 });
        const screen = await recordingScreen();
        const { host } = screen;

        reading(screen, fixAt(0, 0, 0, { ele: 100 }));
        reading(screen, fixAt(5, 40, 0, { ele: 112 }));
        await screen.ctl.recorder.idle();
        await settle();

        expect(id(host, 'map-status')!.dataset.state).toBe('recording');
        expect(id(host, 'map-time')!.textContent).toBe('00:00:00');
        expect(id(host, 'map-distance')!.textContent).toBe('0,04\u00a0km');
        // The harness's core has no ascent: an em dash, as the contract says.
        expect(id(host, 'map-ascent')!.textContent).toBe('–');
        // The status is said by the dot and the numbers; the words are for a screen reader.
        expect(id(host, 'map-status')!.classList.contains('sr-only')).toBe(true);
        expect(id(host, 'map-profile')).toBeNull();

        await press(id(host, 'map-finish'));
        expect(id(host, 'map-finish-dialog')!.textContent).toContain('112\u00a0m');
        // Two heights draw the profile.
        expect(id(host, 'map-profile')!.dataset.state).toBe('drawn');
        expect(id(host, 'map-profile')!.querySelector('svg[role="img"]')!.getAttribute('aria-label')).toBe(
            'Høydeprofil',
        );
    });

    it('counts the time once a second from the page’s clock', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
        vi.setSystemTime(T0);
        const screen = await recordingScreen();
        reading(screen, fixAt(0, 0));
        await screen.ctl.recorder.idle();
        vi.advanceTimersByTime(3_725_000);
        await settle();
        expect(id(screen.host, 'map-time')!.textContent).toBe('01:02:05');
    });

    it('draws the walk’s line on the map as it grows and the position dot with it', async () => {
        const screen = await recordingScreen();
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await settle();

        const line = map.lines.at(-1) as Array<Array<[number, number]>>;
        expect(line).toHaveLength(1);
        expect(line[0]).toHaveLength(2);
        expect(map.positions.at(-1)).toMatchObject({ lat: expect.closeTo(START.lat + 40 / 111_195, 6) });
    });

    it('has no profile in the finish dialog for a walk with fewer than two heights', async () => {
        const screen = await recordingScreen();
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await settle();
        await press(id(screen.host, 'map-finish'));
        expect(id(screen.host, 'map-finish-dialog')).not.toBeNull();
        expect(id(screen.host, 'map-profile')).toBeNull();
    });

    it('makes the type and not the row give way for a very long walk', async () => {
        // From the harness's own day: the time itself is a very long one today.
        vi.useFakeTimers({ toFake: ['Date'], now: T0 });
        const screen = await recordingScreen();
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await settle();
        const walk = () => id(screen.host, 'map-controller')!;
        expect(walk().classList.contains('is-long')).toBe(false);
        const numbers = screen.ctl.numbers.bind(screen.ctl);
        vi.spyOn(screen.ctl, 'numbers').mockImplementation((now) => ({ ...numbers(now)!, ascentM: 1000 }));
        reading(screen, fixAt(10, 80));
        await screen.ctl.recorder.idle();
        await settle();
        expect(walk().classList.contains('is-long')).toBe(true);
    });

    it('gives Pause the focus when Record trip had it, for the button is gone', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const { host } = await mountScreen(harness);
        document.body.append(host);
        id(host, 'map-record')!.focus();
        await press(id(host, 'map-record'));
        expect(document.activeElement).toBe(id(host, 'map-pause'));
    });

    it('pauses and continues from one button that changes its name, and says so in the bar', async () => {
        const screen = await recordingScreen();
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await settle();
        const pause = id(screen.host, 'map-pause')!;
        expect(accessibleName(pause)).toBe('Pause');

        await press(pause);
        expect(screen.ctl.recorder.state.phase).toBe('paused');
        expect(pause.dataset.state).toBe('paused');
        expect(accessibleName(pause)).toBe('Fortsett');
        expect(id(screen.host, 'map-status')!.dataset.state).toBe('paused');
        expect(id(screen.host, 'map-status')!.textContent!.trim()).toBe('På pause');
        // For the eye the label over the time says so, because the time stands still.
        expect(id(screen.host, 'map-time')!.previousElementSibling!.textContent).toBe('På pause');
        // A paused walk is still a walk: it keeps the bar, and the actions do not come back.
        expect(id(screen.host, 'map-controller')).not.toBeNull();
        expect(id(screen.host, 'map-dock')).toBeNull();

        await press(pause);
        expect(screen.ctl.recorder.state.phase).toBe('recording');
        expect(pause.dataset.state).toBe('recording');
    });

    it('asks nothing when Finish is pressed but opens the dialog, and the walk goes on behind it', async () => {
        const screen = await recordingScreen();
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await press(id(screen.host, 'map-finish'));

        expect(id(screen.host, 'map-finish-dialog')).not.toBeNull();
        expect(screen.ctl.recorder.state.phase).toBe('recording');
        for (const testid of [
            'map-finish-time',
            'map-finish-distance',
            'map-finish-ascent',
            'map-finish-height',
            'map-finish-name',
            'map-finish-save',
            'map-finish-gpx',
            'map-finish-discard',
            'map-finish-back',
        ])
            expect(id(screen.host, testid), testid).not.toBeNull();
    });

    describe('the finish dialog', () => {
        async function finishing(fixes = 2) {
            const screen = await recordingScreen();
            for (let i = 0; i < fixes; i++) reading(screen, fixAt(i * 5, i * 40));
            await screen.ctl.recorder.idle();
            await settle();
            await press(id(screen.host, 'map-finish'));
            return screen;
        }
        const field = (host: HTMLElement) => id(host, 'map-finish-name') as unknown as HTMLInputElement;
        const type = async (input: HTMLInputElement, text: string) => {
            input.value = text;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await settle();
        };

        it('has a name field of 120 characters, empty, with the day’s name as its placeholder and the hint under it', async () => {
            const screen = await finishing();
            const input = field(screen.host);
            expect(input.value).toBe('');
            expect(input.maxLength).toBe(120);
            expectNoAutofill(input);
            expect(input.placeholder).toBe(screen.ctl.walkName());
            expect(input.placeholder).not.toBe('');
            expect(screen.host.querySelector('#map-finish-name-hint')!.textContent).toContain('La feltet stå tomt');
            expect(input.getAttribute('aria-describedby')).toBe('map-finish-name-hint');
        });

        it('saves under the typed name, ends the walk and shows the trip saved', async () => {
            const screen = await finishing();
            await type(field(screen.host), '  Skogen rundt ');
            await press(id(screen.host, 'map-finish-save'));

            expect(screen.ctl.recorder.state.phase).toBe('idle');
            expect(id(screen.host, 'map-finish-dialog')).toBeNull();
            expect((await screen.store.trips(GUEST))[0]!.typedName).toBe('Skogen rundt');
            // The dock is back; the walk's toast says where it is kept; My tracks is on with the new line.
            expect(id(screen.host, 'map-dock')).not.toBeNull();
            expect(id(screen.host, 'map-toast')!.textContent).toContain('Turen er lagret på denne enheten');
            expect(screen.ctl.state.settings.tracks).toBe(true);

            await press(id(screen.host, 'map-record'));
            reading(screen, fixAt(10, 80));
            reading(screen, fixAt(15, 120));
            await screen.ctl.recorder.idle();
            await settle();
            await press(id(screen.host, 'map-finish'));
            expect(field(screen.host).value).toBe('');
        });

        it('with fewer than two fixes says so and offers only Discard and Back', async () => {
            const screen = await finishing(1);
            expect(id(screen.host, 'map-finish-note')!.textContent).toContain('minst to punkter');
            for (const gone of ['map-finish-name', 'map-finish-save', 'map-finish-gpx'])
                expect(id(screen.host, gone), gone).toBeNull();
            expect(id(screen.host, 'map-finish-discard')).not.toBeNull();
            expect(id(screen.host, 'map-finish-back')).not.toBeNull();
        });

        it('downloads the GPX with the typed name and ends nothing', async () => {
            const screen = await finishing();
            await type(field(screen.host), 'Min tur');
            await press(id(screen.host, 'map-finish-gpx'));

            expect(screen.log.downloads).toHaveLength(1);
            expect(screen.log.downloads[0]!.text).toContain('Min tur');
            expect(screen.ctl.recorder.state.phase).toBe('recording');
            expect(id(screen.host, 'map-finish-dialog')).not.toBeNull();
        });

        it('keeps the dialog and says so when the end could not be written, and Download still works', async () => {
            const screen = await finishing();
            vi.spyOn(screen.store, 'updateTrip').mockRejectedValueOnce(new Error('quota'));
            await press(id(screen.host, 'map-finish-save'));

            expect(screen.ctl.recorder.state.phase).toBe('recording');
            expect(id(screen.host, 'map-finish-error')!.textContent).toContain('Kunne ikke lagre på enheten');
            await press(id(screen.host, 'map-finish-gpx'));
            expect(screen.log.downloads).toHaveLength(1);
        });

        it('keeps the unfinished name through Back and each dismissal, including after a failed save', async () => {
            const screen = await finishing();
            await type(field(screen.host), 'Halv');
            await press(id(screen.host, 'map-finish-back'));
            expect(id(screen.host, 'map-finish-dialog')).toBeNull();
            expect(screen.ctl.recorder.state.phase).toBe('recording');

            await press(id(screen.host, 'map-finish'));
            expect(field(screen.host).value).toBe('Halv');
            vi.spyOn(screen.store, 'updateTrip').mockRejectedValueOnce(new Error('quota'));
            await press(id(screen.host, 'map-finish-save'));
            for (const way of ['escape', 'close', 'backdrop'] as const) {
                dismissDialog(screen.host.querySelector('dialog[open]')!, way);
                await settle();
                expect(id(screen.host, 'map-finish-dialog')).toBeNull();
                await press(id(screen.host, 'map-finish'));
                expect(field(screen.host).value).toBe('Halv');
            }
            await escapeDialog(screen.host);
            expect(id(screen.host, 'map-finish-dialog')).toBeNull();
            expect(screen.host.querySelector('dialog[open]')).toBeNull();
            expect(screen.ctl.recorder.state.phase).toBe('recording');
        });

        it('Escape in the discard question shows the dialog again, with the element open, and a second Escape closes it (the walk stays)', async () => {
            const screen = await finishing();
            await press(id(screen.host, 'map-finish-discard'));
            expect(id(screen.host, 'map-discard-dialog')).not.toBeNull();

            // The element closes itself, as a browser does; the question was one step in the dialog, so the form comes back.
            await escapeDialog(screen.host);
            expect(id(screen.host, 'map-discard-dialog')).toBeNull();
            expect(id(screen.host, 'map-finish-dialog')).not.toBeNull();
            expect(document.activeElement).toBe(id(screen.host, 'map-finish-discard'));
            expect(screen.host.querySelector('dialog[open]')).not.toBeNull();
            expect(screen.ctl.recorder.state.phase).toBe('recording');

            await escapeDialog(screen.host);
            expect(screen.ctl.state.dialog).toBeNull();
            expect(screen.host.querySelector('dialog[open]')).toBeNull();
            expect(screen.ctl.recorder.state.phase).toBe('recording');
            // Finish is alive again.
            await press(id(screen.host, 'map-finish'));
            expect(id(screen.host, 'map-finish-dialog')).not.toBeNull();
        });

        it('asks once before it discards, from the device only for a guest, and discards on the second press', async () => {
            const screen = await finishing();
            await press(id(screen.host, 'map-finish-discard'));

            const ask = id(screen.host, 'map-discard-dialog')!;
            expect(ask.textContent).toContain('Turen slettes fra denne enheten');
            expect(ask.textContent).not.toContain('fra kontoen din');
            expect(screen.ctl.recorder.state.phase).toBe('recording');
            // The safe answer has the focus.
            expect(document.activeElement).toBe(id(screen.host, 'map-discard-back'));

            await press(id(screen.host, 'map-discard-confirm'));
            expect(screen.ctl.recorder.state.phase).toBe('idle');
            expect(await screen.store.trips(GUEST)).toEqual([]);
            expect(id(screen.host, 'map-toast')!.textContent).toBe('Opptaket er forkastet.');
            expect(id(screen.host, 'map-record')).not.toBeNull();
        });

        it('goes back from the discard question to the dialog with Back', async () => {
            const screen = await finishing();
            await press(id(screen.host, 'map-finish-discard'));
            await press(id(screen.host, 'map-discard-back'));
            expect(id(screen.host, 'map-discard-dialog')).toBeNull();
            expect(id(screen.host, 'map-finish-dialog')).not.toBeNull();
            expect(screen.ctl.recorder.state.phase).toBe('recording');
            // On the button that asked.
            expect(document.activeElement).toBe(id(screen.host, 'map-finish-discard'));
        });

        it('leaves the focus on Record after a walk is discarded', async () => {
            const screen = await finishing();
            id(screen.host, 'map-finish')!.focus();
            await press(id(screen.host, 'map-finish-discard'));
            await press(id(screen.host, 'map-discard-confirm'));
            await vi.waitFor(() => expect(document.activeElement).toBe(id(screen.host, 'map-record')));
        });
    });
});

describe('the reminder of a long pause', () => {
    it('is asked once after 30 minutes of pause, and Continue goes on recording', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await press(id(screen.host, 'map-pause'));

        harness.clock(31 * 60);
        screen.ctl.tick();
        await settle();
        const dialog = id(screen.host, 'map-paused-reminder')!;
        expect(dialog.textContent).toContain('30 minutter');
        for (const testid of ['map-paused-continue', 'map-paused-finish'])
            expect(id(screen.host, testid)).not.toBeNull();

        await press(id(screen.host, 'map-paused-continue'));
        expect(screen.ctl.recorder.state.phase).toBe('recording');
        expect(id(screen.host, 'map-paused-reminder')).toBeNull();
    });

    it('closing it with Escape keeps the walk paused and does not ask again', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await press(id(screen.host, 'map-pause'));
        harness.clock(31 * 60);
        screen.ctl.tick();
        await settle();

        await escapeDialog(screen.host);
        expect(screen.ctl.recorder.state.phase).toBe('paused');
        screen.ctl.tick();
        await settle();
        expect(id(screen.host, 'map-paused-reminder')).toBeNull();
    });

    it('Finish in the reminder opens the finish dialog', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await press(id(screen.host, 'map-pause'));
        harness.clock(31 * 60);
        screen.ctl.tick();
        await settle();

        await press(id(screen.host, 'map-paused-finish'));
        expect(id(screen.host, 'map-finish-dialog')).not.toBeNull();
        expect(screen.ctl.recorder.state.phase).toBe('paused');
    });
});

describe('leaving the map while a walk is kept (R34)', () => {
    async function walking(pause = false) {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        if (pause) await press(id(screen.host, 'map-pause'));
        return screen;
    }
    /** Exercise the click handlers without asking jsdom to navigate when the map lets the click through. */
    const clickLink = (link: HTMLElement, ctrlKey = false) => {
        const event = Object.assign(new Event('click', { bubbles: true, cancelable: true }), { button: 0, ctrlKey });
        link.dispatchEvent(event);
        return event;
    };

    it('asks before the brand’s link leaves while recording, and Stay changes nothing', async () => {
        const screen = await walking();
        const event = clickLink(id(screen.host, 'map-home')!);
        await settle();

        expect(event.defaultPrevented).toBe(true);
        expect(id(screen.host, 'map-leave')).not.toBeNull();
        await press(id(screen.host, 'map-leave-stay'));
        expect(id(screen.host, 'map-leave')).toBeNull();
        expect(screen.ctl.recorder.state.phase).toBe('recording');
    });

    it('asks while paused too, and a link from the menu is covered by the same question', async () => {
        const screen = await walking(true);
        await press(id(screen.host, 'map-menu'));
        const event = clickLink(id(screen.host, 'map-menu-gpx')!);
        await settle();
        expect(event.defaultPrevented).toBe(true);
        expect(id(screen.host, 'map-leave')).not.toBeNull();
    });

    async function signedInWalking(pause = false) {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        if (pause) await press(id(screen.host, 'map-pause'));
        return screen;
    }

    it('returns to the header opener when Friends closes during recording', async () => {
        const screen = await signedInWalking();
        mockPanel();
        try {
            await press(id(screen.host, 'map-friends'));
            await vi.waitFor(() => expect(id(screen.host, 'friends-settings')).not.toBeNull());
            await escapeDialog(screen.host);
            await settle();
            expect(document.activeElement).toBe(id(screen.host, 'map-friends'));
        } finally {
            resetPanel();
        }
    });

    it.each([false, true])('protects the Friends settings link during a walk, paused = %s', async (pause) => {
        const screen = await signedInWalking(pause);
        mockPanel();
        try {
            await press(id(screen.host, 'map-friends'));
            await vi.waitFor(() => expect(id(screen.host, 'friends-settings')).not.toBeNull());
            const link = id(screen.host, 'friends-settings')!;
            const event = clickLink(link);
            await settle();
            expect(event.defaultPrevented).toBe(true);
            expect(id(screen.host, 'map-leave')).not.toBeNull();
            await press(id(screen.host, 'map-leave-stay'));
            expect(screen.ctl.recorder.state.phase).toBe(pause ? 'paused' : 'recording');
            expect(id(screen.host, 'friends-settings')).toBe(link);
        } finally {
            resetPanel();
        }
    });

    it.each(['Save', 'Discard'])(
        'keeps a recovered Stop visible after %s without a live module until reconciliation',
        async (action) => {
            vi.useFakeTimers({ toFake: ['performance'] });
            const h = await signedInWalking();
            h.fix(fixAt(0, 0));
            reading(h, fixAt(5, 7));
            await h.ctl.recorder.idle();
            h.clock(20);
            await h.ctl.syncNow();
            const trip = h.ctl.state.trips[0]!;
            const publication = {
                generation: 'a'.repeat(64),
                epoch: 1,
                permit: 'permit',
                authority: 'authority',
                fence: 'fence',
                renewAt: Date.now(),
                stopping: false,
            };
            await h.store.updateTrip(trip.uuid, () => ({ publication }));
            h.ctl.state.trips = [{ ...trip, publication }];
            h.ctl.state.liveUnavailable = true;
            await settle();
            await press(id(h.host, 'map-live-stop'));
            await vi.waitFor(() =>
                expect(id(h.host, 'map-live-controls')?.textContent).toContain(nb['map.live.stopping']),
            );
            h.ctl.openFinish();
            if (action === 'Discard') {
                h.server.refuse({ status: 0 }, 'remove');
                await h.ctl.requestDiscard();
                await h.ctl.confirmDiscard();
            } else await h.ctl.saveFinish('Trip');
            await settle();
            expect(h.ctl.state.recorder.phase).toBe('idle');
            expect(id(h.host, 'live-withdrawing')?.textContent).toContain(nb['map.live.stopping']);
            if (action === 'Save') await h.store.updateTrip(trip.uuid, () => ({ publication: undefined }));
            h.clock(80);
            // The failed delete retries after elapsed time. Moving the recorder's clock alone won't release it.
            vi.advanceTimersByTime(60_000);
            await h.ctl.syncNow();
            await vi.waitFor(() => expect(id(h.host, 'live-withdrawing')).toBeNull());
        },
    );

    it.each(['Save', 'Discard'])('enables Log out after local %s even if the server stalls', async (action) => {
        const h = await signedInWalking();
        h.fix(fixAt(0, 0));
        reading(h, fixAt(5, 7));
        await h.ctl.recorder.idle();
        h.clock(20);
        await h.ctl.syncNow();
        const send = vi.fn(() => new Promise<never>(() => {}));
        if (action === 'Save') h.server.api.end = send;
        else h.server.api.deleteTrip = send;
        await press(id(h.host, 'map-finish'));
        if (action === 'Save') await press(id(h.host, 'map-finish-save'));
        else {
            await press(id(h.host, 'map-finish-discard'));
            await press(id(h.host, 'map-discard-confirm'));
        }
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        expect(h.ctl.state.recorder.phase).toBe('idle');
        await press(id(h.host, 'map-menu'));
        expect((id(h.host, 'map-menu-logout') as HTMLButtonElement).disabled).toBe(false);
    });

    it('keeps the unload warning while a concealed forced stop writes to the device', async () => {
        const h = await signedInWalking();
        h.fix(fixAt(0, 0));
        await h.ctl.recorder.idle();
        const update = h.store.updateTrip.bind(h.store);
        let commit!: () => void;
        vi.spyOn(h.store, 'updateTrip').mockImplementationOnce(async (...args) => {
            await new Promise<void>((resolve) => (commit = resolve));
            return update(...args);
        });
        const stop = h.ctl.accountMismatch();
        await vi.waitFor(() => expect(commit).toBeDefined());
        expect(h.ctl.state.recorder.trip).toBeNull();
        expect(map.lines.at(-1)).toEqual([]);
        for (const control of ['map-numbers', 'map-pause', 'map-finish']) expect(id(h.host, control)).toBeNull();
        const pending = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(pending);
        commit();
        await stop;
        expect(pending.defaultPrevented).toBe(true);
        const ended = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(ended);
        expect(ended.defaultPrevented).toBe(false);
    });

    it('keeps unload protection when ownership drifts while the logout question is open', async () => {
        const h = await signedInWalking();
        await press(id(h.host, 'map-menu'));
        await press(id(h.host, 'map-menu-logout'));
        h.remember(8);
        await h.ctl.accountChanged();
        await settle();
        if (id(h.host, 'map-leave-go')) await press(id(h.host, 'map-leave-go'));
        expect(h.log.logouts).toBe(0);
        expect(h.ctl.recorder.state.phase).toBe('recording');
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        await press(id(h.host, 'map-menu'));
        expect((id(h.host, 'map-menu-logout') as HTMLButtonElement).disabled).toBe(true);
        h.remember(7);
        await h.ctl.accountFound(accountWith(0));
        await settle();
        expect((id(h.host, 'map-menu-logout') as HTMLButtonElement).disabled).toBe(false);
    });

    it('disables logout while Save is pending after Escape and keeps unload protection on failure', async () => {
        const h = await signedInWalking();
        h.fix(fixAt(0, 0));
        reading(h, fixAt(5, 7));
        await h.ctl.recorder.idle();
        await press(id(h.host, 'map-finish'));
        let fail!: () => void;
        vi.spyOn(h.store, 'updateTrip').mockImplementationOnce(
            () => new Promise((_, reject) => (fail = () => reject(new Error('full')))),
        );
        const save = h.ctl.saveFinish('');
        await vi.waitFor(() => expect(fail).toBeDefined());
        await escapeDialog(h.host);
        await press(id(h.host, 'map-menu'));
        const disabled = (id(h.host, 'map-menu-logout') as HTMLButtonElement).disabled;
        fail();
        await save;
        await settle();
        expect(disabled).toBe(true);
        expect((id(h.host, 'map-menu-logout') as HTMLButtonElement).disabled).toBe(false);
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
    });

    it('keeps the map Settings link unavailable until a Friends write finishes, then asks before leaving', async () => {
        const h = await signedInWalking();
        mockPanel();
        let finish!: () => void;
        try {
            const send = fetch;
            vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
                if (options?.method !== 'POST') return send(url, options);
                await new Promise<void>((resolve) => (finish = resolve));
                return new Response(null, { status: 422 });
            });
            await press(id(h.host, 'map-friends'));
            await vi.waitFor(() => expect(id(h.host, 'friends-list')).not.toBeNull());
            await press(id(h.host, 'friend-add-toggle'));
            const field = id(h.host, 'friends-add-field') as HTMLInputElement;
            expectNoAutofill(field);
            field.value = 'pending_user';
            field.dispatchEvent(new Event('input', { bubbles: true }));
            await press(id(h.host, 'friends-add'));
            await vi.waitFor(() => expect(finish).toBeDefined());
            const settings = id(h.host, 'friends-settings')!;
            expect(settings.hasAttribute('href')).toBe(false);
            expect((settings as HTMLButtonElement).disabled).toBe(true);
            finish();
            await vi.waitFor(() => expect(id(h.host, 'friends-settings')?.getAttribute('href')).toBe('/profil'));
            clickLink(id(h.host, 'friends-settings')!);
            await settle();
            expect(id(h.host, 'map-leave')).not.toBeNull();
        } finally {
            finish?.();
            resetPanel();
        }
    });

    it('asks before Log out ends a walk, recording or paused: Stay changes nothing, "Log out" logs out', async () => {
        for (const pause of [false, true]) {
            const screen = await signedInWalking(pause);
            await press(id(screen.host, 'map-menu'));
            await press(id(screen.host, 'map-menu-logout'));

            // Nothing has happened yet: the question is up, in the words for a log out.
            expect(screen.log.logouts).toBe(0);
            expect(id(screen.host, 'map-menu-dialog')?.closest('dialog')?.hasAttribute('open')).toBeFalsy();
            expect(id(screen.host, 'map-leave')!.textContent).toContain('Når du logger ut, avsluttes opptaket');
            expect(id(screen.host, 'map-leave-go')!.textContent).toBe('Logg ut');
            await press(id(screen.host, 'map-leave-stay'));
            expect(id(screen.host, 'map-leave')).toBeNull();
            expect(screen.log.logouts).toBe(0);
            expect(screen.ctl.recorder.state.phase).toBe(pause ? 'paused' : 'recording');

            await press(id(screen.host, 'map-menu'));
            await press(id(screen.host, 'map-menu-logout'));
            await press(id(screen.host, 'map-leave-go'));
            await settle();
            expect(screen.log.logouts).toBe(1);
            expect(screen.log.navigated).toEqual(['/kart/']);
        }
    });

    it('offers the app in the menu on Android alone, for the view on show, and never during a walk', async () => {
        const opened = async (screen: { host: HTMLElement }) => {
            await press(id(screen.host, 'map-menu'));
            return id(screen.host, 'map-menu-open-app');
        };
        expect(await opened(await mountScreen(setupMap()))).toBeNull();

        const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 16)');
        try {
            window.history.replaceState({}, '', '/kart#14/61.5/8.8');
            const screen = await mountScreen(setupMap());
            const link = (await opened(screen))!;
            expect(link.textContent).toContain('Åpne i appen');
            expect(link.getAttribute('href')).toMatch(/^intent:\/\/turlink\.no\/kart#14\/61\.5\/8\.8/);
            clickLink(link);
            await settle();
            expect(id(screen.host, 'map-menu-dialog')?.closest('dialog')?.hasAttribute('open')).toBeFalsy();

            expect(await opened(await signedInWalking())).toBeNull();
        } finally {
            agent.mockRestore();
        }
    });

    it('explains a failed logout and leaves the current account ready to retry', async () => {
        const h = await mountScreen(setupMap({ discovered: accountWith(0) }));
        vi.spyOn(h.api, 'logout').mockResolvedValueOnce({ status: 503 });
        await press(id(h.host, 'map-menu'));
        await press(id(h.host, 'map-menu-logout'));
        expect(h.log.navigated).toEqual([]);
        expect(id(h.host, 'map-note-logout-failed')?.textContent).toContain('logge ut');
        await press(id(h.host, 'map-menu'));
        await press(id(h.host, 'map-menu-logout'));
        expect(h.log.navigated).toEqual(['/kart/']);
        expect(id(h.host, 'map-note-logout-failed')).toBeNull();
    });

    it('logs out at once when no walk exists (nothing to ask about)', async () => {
        const screen = await mountScreen(setupMap({ discovered: accountWith(0) }));
        await press(id(screen.host, 'map-menu'));
        await press(id(screen.host, 'map-menu-logout'));
        expect(id(screen.host, 'map-leave')).toBeNull();
        expect(screen.log.logouts).toBe(1);
    });

    it('leaves with "Leave the map" and not before', async () => {
        const screen = await walking();
        const assign = vi.fn();
        vi.stubGlobal('location', {
            assign,
            href: 'http://localhost/map',
            origin: 'http://localhost',
            pathname: '/kart',
            search: '',
        });
        try {
            clickLink(id(screen.host, 'map-home')!);
            await settle();
            expect(assign).not.toHaveBeenCalled();
            await press(id(screen.host, 'map-leave-go'));
            expect(assign).toHaveBeenCalledWith(new URL('/', document.baseURI).href);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('asks nothing when no walk is kept, for a link to the same page, for a new tab or for a modified click', async () => {
        const idle = await mountScreen();
        expect(clickLink(id(idle.host, 'map-home')!).defaultPrevented).toBe(false);
        expect(id(idle.host, 'map-leave')).toBeNull();

        const screen = await walking();
        const home = id(screen.host, 'map-home') as HTMLAnchorElement;
        home.target = '_blank';
        expect(clickLink(home).defaultPrevented).toBe(false);
        home.target = '';
        expect(clickLink(home, true).defaultPrevented).toBe(false);
        expect(id(screen.host, 'map-leave')).toBeNull();
    });

    it('lets the browser ask on unload only while recording, not while paused or idle', async () => {
        const unload = () => {
            const event = new Event('beforeunload', { cancelable: true });
            window.dispatchEvent(event);
            return event.defaultPrevented;
        };
        // Idle: a page with nothing recorded may be closed without a word.
        const idle = await mountScreen();
        expect(idle.ctl.recorder.state.phase).toBe('idle');
        expect(unload()).toBe(false);

        const screen = await walking();
        expect(unload()).toBe(true);
        await press(id(screen.host, 'map-pause'));
        expect(unload()).toBe(false);
    });
});

describe('the first recording and the guest’s limit', () => {
    it.each(['live', 'after', 'never'] as const)(
        'offers %s before recording to an account, even after a guest offer',
        async (mode) => {
            const harness = setupMap({ discovered: accountWith(0), settings: { upload: 'after' } });
            await harness.store.putMeta('zone-offered', true);
            const { host, ctl, log } = await mountScreen(harness);
            await press(id(host, 'map-record'));
            expect(ctl.recorder.state.phase).toBe('idle');
            const select = id(host, 'map-offer-upload') as HTMLSelectElement;
            expect(select.value).toBe('after');
            expect(id(host, 'map-zone-offer')!.textContent).toContain(nb['map.zone.upload_account']);
            select.value = mode;
            select.dispatchEvent(new Event('change', { bubbles: true }));
            await settle();
            expect(ctl.state.settings.upload).toBe('after');
            await press(id(host, 'map-zone-offer-skip'));
            expect(ctl.state.settings.upload).toBe(mode);
            expect(log.saved.at(-1)).toMatchObject({ upload: mode });
            expect(ctl.recorder.state.phase).toBe('recording');
            await ctl.stop();
            await press(id(host, 'map-record'));
            expect(ctl.recorder.state.phase).toBe('recording');
        },
    );

    it('cancels without starting or changing upload settings and asks again on the next press', async () => {
        const { host, ctl } = await mountScreen(
            setupMap({ discovered: accountWith(0), settings: { upload: 'never' } }),
        );
        await press(id(host, 'map-record'));
        const select = id(host, 'map-offer-upload') as HTMLSelectElement;
        select.value = 'live';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        await escapeDialog(host);
        expect(ctl.state.settings.upload).toBe('never');
        expect(ctl.recorder.state.phase).toBe('idle');
        await press(id(host, 'map-record'));
        expect((id(host, 'map-offer-upload') as HTMLSelectElement).value).toBe('never');
    });

    it('offers a hidden zone first, skippable, and records after "skip"', async () => {
        const screen = await mountScreen();
        await press(id(screen.host, 'map-record'));

        expect(id(screen.host, 'map-zone-offer')).not.toBeNull();
        expect(id(screen.host, 'map-zone-offer')!.textContent).toContain(nb['map.zone.upload_guest']);
        expect(id(screen.host, 'map-offer-upload')).toBeNull();
        expect(screen.ctl.recorder.state.phase).toBe('idle');
        await press(id(screen.host, 'map-zone-offer-skip'));
        expect(screen.ctl.recorder.state.phase).toBe('recording');

        // It is offered once: stop, and the next recording starts straight away.
        await screen.ctl.stop();
        await press(id(screen.host, 'map-record'));
        expect(screen.ctl.recorder.state.phase).toBe('recording');
    });

    it('opens the settings from "add a hidden zone" in the offer', async () => {
        const screen = await mountScreen();
        await press(id(screen.host, 'map-record'));
        await press(id(screen.host, 'map-zone-offer-add'));
        expect(id(screen.host, 'map-settings')).not.toBeNull();
        expect(screen.ctl.state.panel).toBe('settings');
        expect(screen.ctl.recorder.state.phase).toBe('idle');
    });

    it('warns before the fourth trip, naming the oldest, and starts nothing until the person answers', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        for (let i = 0; i < 3; i++) {
            await harness.store.putTrip(
                tripRecord(`g${i}`, GUEST, { startedAtMs: T0 - (3 - i) * 86_400_000, nextN: 1 }),
            );
            await harness.store.appendFix(`g${i}`, { n: 0, t: T0, lat: START.lat, lon: START.lon, hidden: false });
        }
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));

        const dialog = id(screen.host, 'map-guest-limit')!;
        expect(dialog).not.toBeNull();
        // Named by its day in the page's language, as the server would name it (the file below keeps the ISO date).
        expect(dialog.textContent).toContain('15. des.');
        for (const answer of ['export', 'signin', 'continue'])
            expect(id(screen.host, `map-guest-limit-${answer}`), answer).not.toBeNull();
        expect(screen.ctl.recorder.state.phase).toBe('idle');

        await press(id(screen.host, 'map-guest-limit-continue'));
        expect(screen.ctl.recorder.state.phase).toBe('recording');
        expect((await harness.store.trips(GUEST)).filter((trip) => !trip.running)).toHaveLength(2);
    });

    it('exports the oldest from the warning without leaving it', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        for (let i = 0; i < 3; i++) {
            await harness.store.putTrip(
                tripRecord(`g${i}`, GUEST, { startedAtMs: T0 - (3 - i) * 86_400_000, nextN: 1 }),
            );
            await harness.store.appendFix(`g${i}`, { n: 0, t: T0, lat: START.lat, lon: START.lon, hidden: false });
        }
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        await press(id(screen.host, 'map-guest-limit-export'));

        expect(screen.log.downloads).toHaveLength(1);
        expect(screen.log.downloads[0]!.name).toBe('turlink-2026-12-15.gpx');
        expect(id(screen.host, 'map-guest-limit')).not.toBeNull();
    });
});

describe('the menu', () => {
    const rows = (host: HTMLElement) =>
        [...id(host, 'map-menu-dialog')!.querySelectorAll<HTMLElement>('a, button')].map((row) =>
            row.dataset.testid!.replace('map-menu-', ''),
        );

    it('is a dialog from the menu button: Log in, GPX tool, Settings and About for a guest, then the languages and the theme', async () => {
        const { host } = await mountScreen();
        const dialog = id(host, 'map-menu-dialog')!.closest('dialog')!;
        expect(dialog.hasAttribute('open')).toBe(false);
        await press(id(host, 'map-menu'));

        expect(dialog.hasAttribute('open')).toBe(true);
        // A small pane has no title bar; its name is for a screen reader.
        expect(dialog.getAttribute('aria-label')).toBe('Meny');
        expect(dialog.querySelector('.modal-head')).toBeNull();
        // No Create account (Log in knows whether that is open), and nothing that is one press away already.
        expect(rows(host)).toEqual([
            'login',
            'gpx',
            'settings',
            'about',
            'map-language-nb',
            'map-language-en',
            'map-theme',
        ]);
        expect(id(host, 'map-menu-login')!.getAttribute('href')).toBe('/logg-inn');
        expect(id(host, 'map-menu-gpx')!.getAttribute('href')).toBe('/rediger-kart');
    });

    it('has the languages as links by their codes, named in full, with the page’s own marked', async () => {
        const { host } = await mountScreen();
        await press(id(host, 'map-menu'));
        const [nb, en] = [id(host, 'map-language-nb')!, id(host, 'map-language-en')!];
        expect(nb.getAttribute('aria-current')).toBe('page');
        expect(en.getAttribute('aria-current')).toBeNull();
        expect(en.getAttribute('href')).toBe('/en/kart');
        expect(accessibleName(en)).toBe('EN English');
    });

    it('offers the profile and statistics to a signed-in person, and counts nothing on its button', async () => {
        const { host } = await mountScreen(setupMap({ discovered: accountWith(5) }));
        expect(accessibleName(id(host, 'map-menu')!)).toBe('Åpne meny');

        await press(id(host, 'map-menu'));
        expect(rows(host).slice(0, 6)).toEqual(['profile', 'stats', 'gpx', 'settings', 'about', 'logout']);
        expect(id(host, 'map-menu-profile')!.getAttribute('href')).toBe('/profil');
        expect(id(host, 'map-menu-stats')!.getAttribute('href')).toBe('/statistikk');
    });

    it('gives a guest no Friends in the navbar', async () => {
        const { host } = await mountScreen();
        expect(id(host, 'map-friends')).toBeNull();
    });

    it.each([0, 1, 9, 10])(
        'counts %i friend requests on Friends and the shared trips on Find routes',
        async (count) => {
            const account = accountWith(0);
            if (account.kind !== 'account') throw new Error('expected an account');
            account.me.badges = { friend_requests: count, shared_trips: 2 };
            const { host } = await mountScreen(setupMap({ discovered: account }));
            const visible = count > 9 ? '9+' : String(count);
            expect(id(host, 'map-friends-badge')?.textContent).toBe(count ? visible : undefined);
            expect(id(host, 'friend-request-toast')).toBeNull();
            // The number for the eye, and the words for a screen reader.
            expect(accessibleName(id(host, 'map-friends')!)).toBe(count ? `Venner, ${count} venter` : 'Venner');
            expect(id(host, 'map-find-badge')!.textContent).toBe('2');
            expect(accessibleName(id(host, 'map-find')!)).toBe('Finn ruter, 2 venter');
        },
    );

    it('announces an increase once, even above the badge limit, and clears it on withdrawal', async () => {
        const { ctl, host } = await mountScreen(setupMap({ discovered: accountWith(0) }), { messages: en });
        const account = ctl.state.account;
        if (account.kind !== 'account') throw new Error('expected an account');
        const toast = () => id(host, 'friend-request-toast');
        const update = async (requests: number, trips = 0) => {
            account.me.badges = { friend_requests: requests, shared_trips: trips };
            await settle();
        };
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        await update(1);
        expect(toast()?.textContent?.trim()).toBe('New friend request');
        expect(toast()?.closest('[role="status"]')).not.toBeNull();
        vi.advanceTimersByTime(2000);
        await update(1, 5);
        vi.advanceTimersByTime(2999);
        await settle();
        expect(toast()).not.toBeNull();
        vi.advanceTimersByTime(1);
        await settle();
        expect(toast()).toBeNull();
        await update(11);
        expect(toast()?.textContent?.trim()).toBe('10 new friend requests');
        expect(id(host, 'map-friends-badge')?.textContent).toBe('9+');
        vi.advanceTimersByTime(2500);
        await update(12);
        const stack = () => [...host.querySelectorAll('.app-toast')].map((row) => row.textContent?.trim());
        expect(stack()).toEqual(['New friend request', '10 new friend requests']);
        vi.advanceTimersByTime(2500);
        await settle();
        expect(stack()).toEqual(['New friend request']);
        await update(0);
        expect(toast()).toBeNull();
        expect(id(host, 'map-friends-badge')).toBeNull();
    });

    it('opens Friends from full screen even if the request was withdrawn before the list loaded', async () => {
        const { host, ctl } = await mountScreen(setupMap({ discovered: accountWith(0) }));
        const account = ctl.state.account;
        if (account.kind !== 'account') throw new Error('expected an account');
        mockPanel();
        try {
            await goFullScreen(host);
            account.me.badges.friend_requests = 1;
            await settle();
            await press(id(host, 'friend-request-toast'));
            await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
            expect(id(host, 'map-friends-panel')?.closest('dialog')?.open).toBe(true);
            expect(id(host, 'map-friends')).not.toBeNull();
            expect(id(host, 'friends-requests-in')).toBeNull();
            expect(id(host, 'map-friends-badge')).toBeNull();
            expect(id(host, 'friend-request-toast')).toBeNull();
        } finally {
            resetPanel();
        }
    });

    it('keeps account discovery and the open Friends panel quiet', async () => {
        const { ctl, host, remember } = await mountScreen();
        remember(7);
        await ctl.accountFound(accountWith(1));
        await settle();
        expect(id(host, 'map-friends-badge')?.textContent).toBe('1');
        expect(id(host, 'friend-request-toast')).toBeNull();
        mockPanel(async () => Response.json({ user: { id: 7 }, badges: { friend_requests: 2, shared_trips: 0 } }));
        try {
            await press(id(host, 'map-friends'));
            await vi.waitFor(() => expect(id(host, 'map-friends-badge')?.textContent).toBe('2'));
            expect(id(host, 'friend-request-toast')).toBeNull();
        } finally {
            resetPanel();
        }
    });

    it('counts live friends separately from requests and clears the count when the live viewer closes', async () => {
        const { ctl, host } = await mountScreen(setupMap({ discovered: accountWith(2) }));
        const positions = new Map(Array.from({ length: 12 }, (_, id) => [id, 'walk-' + id]));
        Object.assign(ctl.state, { live: { state: {}, positions, renderer: async () => {} } });
        await settle();
        expect(id(host, 'map-friends-live')?.textContent).toBe('12');
        expect(id(host, 'map-friends-badge')?.textContent).toBe('1');
        expect(accessibleName(id(host, 'map-friends')!)).toBe('Venner, 12 på kartet, 1 venter');
        delete ctl.state.live;
        await settle();
        expect(id(host, 'map-friends-live')).toBeNull();
        expect(accessibleName(id(host, 'map-friends')!)).toBe('Venner, 1 venter');
    });

    it('has no badge at zero', async () => {
        const { host } = await mountScreen(setupMap({ discovered: accountWith(0) }));
        expect(host.querySelector('.map-badge')).toBeNull();
        expect(accessibleName(id(host, 'map-find')!)).toBe('Finn ruter');
    });

    it('speaks the full localized count on both buttons', async () => {
        const { host } = await mountScreen(setupMap({ discovered: accountWith(24689) }), { messages: en });
        expect(accessibleName(id(host, 'map-friends')!)).toContain('12,345 waiting');
        expect(accessibleName(id(host, 'map-find')!)).toContain('12,344 waiting');
        expect(id(host, 'map-friends-badge')?.textContent).toBe('9+');
        expect(id(host, 'map-find-badge')?.textContent).toBe('9+');
    });

    it.each([
        null,
        {},
        { 'friends.add': 1 },
        { 'friends.add': 'Ask', 'friends.explain': 'Privacy' },
        { ...nb, 'friends.cancel': '' },
    ])('rejects malformed panel messages %j', async (bad) => {
        const { host } = await mountScreen(setupMap({ discovered: accountWith(0) }));
        mockPanel(undefined, Promise.resolve(Response.json(bad)));
        try {
            await press(id(host, 'map-friends'));
            await vi.waitFor(() => expect(id(host, 'map-friends-retry')).not.toBeNull());
            expect(id(host, 'friends-add-field')).toBeNull();
        } finally {
            resetPanel();
        }
    });

    it('focuses Menu when a session loss retires both Friends and an active recording', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        const { host, ctl } = await mountScreen(harness);
        mockPanel();
        try {
            await press(id(host, 'map-record'));
            await press(id(host, 'map-friends'));
            await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
            localStorage.removeItem('turlink-account-id');
            window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account-id' }));
            await ctl.accountMismatch();
            await settle();
            expect(ctl.state.recorder.phase).toBe('idle');
            expect(document.activeElement?.getAttribute('data-testid')).toBe('map-menu');
        } finally {
            resetPanel();
        }
    });

    it('keeps a recording running when storage drifts before a same-account discovery', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        const { host, ctl } = await mountScreen(harness);
        mockPanel();
        try {
            await press(id(host, 'map-record'));
            await press(id(host, 'map-friends'));
            await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
            expect(ctl.state.recorder.phase).toBe('recording');
            localStorage.removeItem('turlink-account-id');
            window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account-id' }));
            await settle();
            expect(ctl.state.recorder.phase).toBe('recording');
            expect(id(host, 'map-friends-panel')).toBeNull();
        } finally {
            resetPanel();
        }
    });
    it('reports the latest badge failure even when another badge read completes later', async () => {
        const { host, ctl } = await mountScreen(setupMap({ discovered: accountWith(0) }));
        let finish!: (reply: Response) => void;
        const badges = vi
            .fn(async () => new Response(null, { status: 503 }))
            .mockImplementationOnce(() => new Promise<Response>((resolve) => (finish = resolve)));
        mockPanel(badges);
        try {
            await press(id(host, 'map-friends'));
            await vi.waitFor(() => expect(badges).toHaveBeenCalledOnce());
            await ctl.refreshBadges!();
            finish(Response.json({ user: { id: 7 }, badges: { friend_requests: 1, shared_trips: 2 } }));
            await settle();
            expect(id(host, 'friends-badges-failed')).not.toBeNull();
            expect(id(host, 'friends-retry')).not.toBeNull();
        } finally {
            resetPanel();
        }
    });
    it('coalesces repeated reopenings into one fresh list read after a pending read', async () => {
        const { host } = await mountScreen(setupMap({ discovered: accountWith(0) }));
        mockPanel();
        const real = fetch;
        let release!: (reply: Response) => void;
        let reads = 0;
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (url === '/account/friends' && ++reads === 1)
                return new Promise<Response>((resolve) => (release = resolve));
            return real(url, init);
        });
        try {
            await press(id(host, 'map-friends'));
            await vi.waitFor(() => expect(reads).toBe(1));
            for (let i = 0; i < 2; i++) {
                await escapeDialog(host);
                await press(id(host, 'map-friends'));
            }
            release(Response.json({ friendships: [] }));
            await vi.waitFor(() => expect(reads).toBe(2));
        } finally {
            resetPanel();
        }
    });

    it.each(['texts', 'lists'])('expires focus from a delayed %s retry when the panel reopens', async (source) => {
        const { host } = await mountScreen(setupMap({ discovered: accountWith(0) }));
        mockPanel();
        const real = fetch;
        let release!: () => void;
        let calls = 0;
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (source === 'texts' ? url.endsWith('friends-texts') : url === '/account/friends') {
                calls++;
                if (calls === 1) return new Response(null, { status: 503 });
                if (calls === 2) await new Promise<void>((resolve) => (release = resolve));
            }
            return real(url, init);
        });
        try {
            await press(id(host, 'map-friends'));
            const retry = source === 'texts' ? 'map-friends-retry' : 'friends-retry';
            await vi.waitFor(() => expect(id(host, retry)).not.toBeNull());
            await press(id(host, retry));
            await vi.waitFor(() => expect(release).toBeDefined());
            await escapeDialog(host);
            await press(id(host, 'map-friends'));
            const close = host.querySelector<HTMLButtonElement>('dialog[open] .modal-head button')!;
            close.focus();
            release();
            await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
            await settle();
            expect(document.activeElement).toBe(close);
        } finally {
            release?.();
            resetPanel();
        }
    });

    it('offers a retry after stalled panel texts and ignores the late result', async () => {
        const { host } = await mountScreen(setupMap({ discovered: accountWith(0) }));
        let late!: (reply: Response) => void;
        mockPanel(undefined, new Promise((resolve) => (late = resolve)));
        vi.useFakeTimers();
        try {
            await press(id(host, 'map-friends'));
            await vi.advanceTimersByTimeAsync(15_001);
            const retry = id(host, 'map-friends-retry');
            expect(retry).not.toBeNull();
            late(Response.json(nb));
            await settle();
            expect(id(host, 'map-friends-retry')).toBe(retry);
            vi.useRealTimers();
            await press(retry);
            await vi.waitFor(() => expect(id(host, 'friend-add-toggle')).not.toBeNull());
            expect(document.activeElement).toBe(id(host, 'friend-add-toggle'));
        } finally {
            resetPanel();
        }
    });

    it('closes on a choice: Settings opens the settings and About its dialog', async () => {
        const screen = await mountScreen();
        const open = () => id(screen.host, 'map-menu-dialog')!.closest('dialog')!.hasAttribute('open');
        await press(id(screen.host, 'map-menu'));
        await press(id(screen.host, 'map-menu-settings'));
        expect(open()).toBe(false);
        expect(screen.ctl.state.panel).toBe('settings');
        expect(id(screen.host, 'map-settings')).not.toBeNull();

        screen.ctl.openPanel('none');
        await press(id(screen.host, 'map-menu'));
        await press(id(screen.host, 'map-menu-about'));
        expect(open()).toBe(false);
        expect(screen.host.textContent).toContain('Om TurLink');
        expect(screen.host.textContent).toContain('Prøv eksempeltur');
    });

    it('logs out through the controller, which ends the session and goes back to the map', async () => {
        const screen = await mountScreen(setupMap({ discovered: accountWith(1) }));
        await press(id(screen.host, 'map-menu'));
        await press(id(screen.host, 'map-menu-logout'));
        await settle();
        expect(screen.log.logouts).toBe(1);
        expect(screen.log.navigated).toEqual(['/kart/']);
    });
});

describe('the credits (R42)', () => {
    beforeEach(() => localStorage.setItem('turlink-esri-v1', 'yes'));
    /** Which of the two is on the map: the box or the button. */
    const shown = (host: HTMLElement) =>
        ['map-credits-box', 'map-credits-button'].filter(
            (testid) => !id(host, testid)!.closest('[style*="display: none"]'),
        );

    it('start as a button with the credits in short on Outdoor, beside the scale, which opens the library’s text and takes the focus to OK', async () => {
        const { host, ctl } = await mountScreen();
        expect(shown(host)).toEqual(['map-credits-button']);
        const button = id(host, 'map-credits-button')!;
        // The name says what it is and has what is written on it (WCAG 2.5.3).
        expect(accessibleName(button)).toBe('Kildene til kartet: © Kartverket © OpenMapTiles © OpenStreetMap');
        expect(host.querySelector('.map-credits-line')!.textContent).toContain('300 m');

        await press(button);
        expect(shown(host)).toEqual(['map-credits-box']);
        expect(id(host, 'map-credits-box')!.textContent).toContain('OpenStreetMap contributors');
        expect(document.activeElement).toBe(id(host, 'map-credits-ok'));

        await press(id(host, 'map-credits-ok')!);
        expect(shown(host)).toEqual(['map-credits-button']);
        expect(document.activeElement).toBe(button);
        expect(ctl.state.settings.creditsRead, 'Satellite’s own have not been read').toBe(false);
    });

    it('stand open for Satellite until OK, which is remembered, and name Esri on the button after it', async () => {
        const { host, ctl, log } = await mountScreen();
        ctl.setSetting('layer', 'satellite');
        await settle();
        expect(shown(host)).toEqual(['map-credits-box']);

        // Back and forth without an answer: still not read.
        ctl.setSetting('layer', 'outdoor');
        await settle();
        expect(shown(host)).toEqual(['map-credits-button']);
        ctl.setSetting('layer', 'satellite');
        await settle();
        expect(shown(host)).toEqual(['map-credits-box']);

        await press(id(host, 'map-credits-ok')!);
        expect(shown(host)).toEqual(['map-credits-button']);
        expect(id(host, 'map-credits-button')!.textContent).toContain('© Esri');
        expect(log.saved.at(-1)!.creditsRead).toBe(true);
    });

    it('start as the button on Satellite too once they have been read, and open again when asked', async () => {
        const { host } = await mountScreen(setupMap({ settings: { layer: 'satellite', creditsRead: true } }));
        expect(shown(host)).toEqual(['map-credits-button']);
        await press(id(host, 'map-credits-button')!);
        expect(shown(host)).toEqual(['map-credits-box']);
    });

    it('are shut by full screen, which is no answer: the box is open again afterwards', async () => {
        const { host, ctl } = await mountScreen(setupMap({ settings: { layer: 'satellite' } }));
        expect(shown(host)).toEqual(['map-credits-box']);
        await goFullScreen(host);
        expect(shown(host)).toEqual(['map-credits-button']);
        expect(id(host, 'map-credits-button')!.textContent).toContain('© Esri');
        expect(ctl.state.settings.creditsRead).toBe(false);

        await press(id(host, 'map-fullscreen'));
        expect(shown(host)).toEqual(['map-credits-box']);
    });

    it('open in full screen when asked, and OK there counts', async () => {
        const { host, ctl } = await mountScreen(setupMap({ settings: { layer: 'satellite' } }));
        await goFullScreen(host);
        await press(id(host, 'map-credits-button')!);
        expect(shown(host)).toEqual(['map-credits-box']);
        await press(id(host, 'map-credits-ok')!);
        expect(ctl.state.settings.creditsRead).toBe(true);
        await press(id(host, 'map-fullscreen'));
        expect(shown(host)).toEqual(['map-credits-button']);
    });
});

describe('full screen, fit, zoom and Escape (R38)', () => {
    it('full screen is a row of the layers panel, which becomes a tool that undoes it, with the focus on it', async () => {
        const { host } = await mountScreen();
        document.body.append(host);
        await goFullScreen(host);

        expect(immersive(host)).toBe(true);
        expect(id(host, 'map-layers-menu')).toBeNull();
        const exit = id(host, 'map-fullscreen')!;
        expect(exit.closest('.map-tools')).not.toBeNull();
        expect(exit.dataset.state).toBe('on');
        expect(accessibleName(exit)).toBe('Lukk fullskjerm');
        expect(document.activeElement).toBe(exit);
        // The panel still opens there, without the row: one element has the id.
        await openLayers(host);
        expect(host.querySelectorAll('[data-testid="map-fullscreen"]')).toHaveLength(1);
        await press(id(host, 'map-layers'));

        await press(exit);
        expect(immersive(host)).toBe(false);
        expect(id(host, 'map-fullscreen')).toBeNull();
        expect(document.activeElement).toBe(id(host, 'map-layers'));
    });

    it('leaves only the map, the tools and the credits: the rest is out of reach and comes back as it was', async () => {
        const { host, ctl } = await mountScreen();
        ctl.openPanel('finder');
        await settle();
        await openMine(host);
        const search = id(host, 'map-finder-search') as unknown as HTMLInputElement;
        search.value = 'bessegg';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();

        await goFullScreen(host);
        for (const out of ['map-header', 'map-dock', 'map-finder'])
            expect(id(host, out)!.closest('[inert]'), out).not.toBeNull();
        for (const kept of ['map-canvas', 'map-tools', 'map-fullscreen', 'map-locate', 'map-credits-button'])
            expect(id(host, kept)!.closest('[inert]'), kept).toBeNull();
        // My position is one of the tools now; the one in the navbar has given up the id.
        expect(host.querySelectorAll('[data-testid="map-locate"]')).toHaveLength(1);
        expect(id(host, 'map-locate')!.closest('.map-tools')).not.toBeNull();

        await press(id(host, 'map-fullscreen'));
        for (const back of ['map-header', 'map-dock', 'map-finder'])
            expect(id(host, back)!.closest('[inert]'), back).toBeNull();
        expect((id(host, 'map-finder-search') as unknown as HTMLInputElement).value).toBe('bessegg');
    });

    it('leaves a circle that says the walk goes on: an empty ring, red, and the colour of a pause', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        const { host } = screen;
        await goFullScreen(host);
        expect(id(host, 'map-fullscreen-dot'), 'no walk').toBeNull();
        await press(id(host, 'map-fullscreen'));

        await press(id(host, 'map-record'));
        expect(id(host, 'map-fullscreen-dot'), 'the bar says it').toBeNull();
        await goFullScreen(host);
        const dot = () => id(host, 'map-fullscreen-dot')!;
        // The ring is for the eye; the walk's voice says the same.
        const says = () => [dot().dataset.state, id(host, 'map-said')!.textContent];
        expect(says()).toEqual(['waiting', 'Venter på GPS']);
        expect(dot().closest('[aria-hidden="true"]')).not.toBeNull();
        expect(dot().closest('button')).toBeNull();
        expect(id(host, 'map-fullscreen-live'), 'not shared').toBeNull();

        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await settle();
        expect(says()).toEqual(['recording', 'Tar opp']);
        await screen.ctl.pressPause();
        await settle();
        expect(says()).toEqual(['paused', 'På pause']);
    });

    // A screen reader hears words that come into a region, not a region that comes with its words.
    it('says each change of the walk in one region that is there before the walk and after it', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        const { host, ctl } = screen;
        const voice = id(host, 'map-said')!;
        expect([voice.getAttribute('role'), voice.textContent]).toEqual(['status', '']);
        await press(id(host, 'map-record'));
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await ctl.recorder.idle();
        await settle();
        expect(voice.textContent).toBe('Tar opp');
        await press(id(host, 'map-pause'));
        expect(voice.textContent).toBe('På pause');
        // Going on is said as much as stopping.
        await press(id(host, 'map-pause'));
        expect(voice.textContent).not.toBe('På pause');
        expect(voice.textContent).not.toBe('');
        expect(id(host, 'map-said')).toBe(voice);
        expect(host.querySelectorAll('.map-walk [role="status"]')).toHaveLength(0);
    });

    it('holds back a note that says how things are, and lets one that says something is wrong come in', async () => {
        const { host, ctl } = await mountScreen(setupMap(), { storage: 'memory' });
        await goFullScreen(host);
        expect(host.textContent).not.toContain(nb['map.note.storage_memory']);

        map.started[0]!.onView({ atMinZoom: false, atMaxZoom: false, tilesFailed: true });
        await settle();
        expect(id(host, 'map-tiles-note')).not.toBeNull();
        expect(immersive(host)).toBe(true);

        await press(id(host, 'map-fullscreen'));
        expect(host.textContent).toContain(nb['map.note.storage_memory']);
        expect(ctl.state.panel).toBe('none');
    });

    const escape = async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await settle();
    };

    it('Escape steps back one at a time: the layers panel, then full screen, then the finder it hid', async () => {
        const screen = await mountScreen();
        document.body.append(screen.host);
        screen.ctl.openPanel('finder');
        await openMine(screen.host);
        await goFullScreen(screen.host);
        // Full screen takes the finder out of view, but it is still the person's choice; the layers panel goes first.
        await press(id(screen.host, 'map-layers'));
        expect(id(screen.host, 'map-layers')!.getAttribute('aria-expanded')).toBe('true');

        await escape();
        expect(id(screen.host, 'map-layers')!.getAttribute('aria-expanded')).toBe('false');
        expect(document.activeElement).toBe(id(screen.host, 'map-layers'));
        expect(id(screen.host, 'map-screen')!.classList.contains('immersive')).toBe(true);

        await escape();
        expect(immersive(screen.host)).toBe(false);
        expect(document.activeElement).toBe(id(screen.host, 'map-layers'));
        expect(screen.ctl.state.panel).toBe('finder');

        await escape();
        expect(screen.ctl.state.panel).toBe('none');
    });

    it('Escape leaves a dialog to its own close, and does not step back while one is open', async () => {
        const screen = await mountScreen();
        await goFullScreen(screen.host);
        screen.ctl.state.dialog = { kind: 'still' };
        await settle();
        await escape();
        expect(id(screen.host, 'map-screen')!.classList.contains('immersive')).toBe(true);
    });

    it('Escape is left to the share sheet while the page shows one: the sheet is the page\u2019s, outside the screen, and Escape must reach its dialog', async () => {
        const screen = await mountScreen();
        await goFullScreen(screen.host);
        // The sheet is not in the screen's own tree (`pages/Map.vue` brings it), so the screen knows of it by the controller.
        screen.ctl.askShare('trip-1');
        await settle();
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        document.dispatchEvent(event);
        await settle();
        expect(event.defaultPrevented).toBe(false);
        expect(id(screen.host, 'map-screen')!.classList.contains('immersive')).toBe(true);

        // Once the sheet is closed the steps are the screen's again.
        screen.ctl.closeShare();
        await escape();
        expect(id(screen.host, 'map-screen')!.classList.contains('immersive')).toBe(false);
    });

    it('zoom in and zoom out ask the map, from the tools and from the panel’s row for a finger', async () => {
        const { host } = await mountScreen();
        await press(id(host, 'map-zoom-in'));
        await press(id(host, 'map-zoom-out'));
        await openLayers(host);
        await press(id(host, 'map-layers-zoom-in'));
        await press(id(host, 'map-layers-zoom-out'));
        expect(map.asked).toEqual(['zoomIn', 'zoomOut', 'zoomIn', 'zoomOut']);
        expect(accessibleName(id(host, 'map-layers-zoom-in')!)).toBe(accessibleName(id(host, 'map-zoom-in')!));
    });

    it('3D asks the map for 3D and back for flat, and the button is pressed as the map says the view is', async () => {
        const screen = await mountScreen();
        const button = id(screen.host, 'map-3d')!;
        expect(button.getAttribute('aria-label')).toBe('3D-visning');
        expect([button.dataset.state, button.getAttribute('aria-pressed')]).toEqual(['off', 'false']);

        await press(button);
        expect(map.asked).toEqual(['mode:3d']);
        expect([button.dataset.state, button.getAttribute('aria-pressed')]).toEqual(['on', 'true']);
        await press(button);
        expect(map.asked).toEqual(['mode:3d', 'mode:2d']);
        expect([button.dataset.state, button.getAttribute('aria-pressed')]).toEqual(['off', 'false']);

        // kart3d falls back to flat when the terrain does not come: the button follows the map, not the press.
        await press(button);
        map.started[0]!.onMode('2d');
        await settle();
        expect([button.dataset.state, button.getAttribute('aria-pressed')]).toEqual(['off', 'false']);
    });

    it('starts the map in the page’s language', async () => {
        await mountScreen();
        expect(map.started[0]!.locale).toBe('nb');
    });

    it('disables the zoom buttons at the ends of the zoom range, as the map reports them', async () => {
        const screen = await mountScreen();
        const zoomIn = id(screen.host, 'map-zoom-in') as unknown as HTMLButtonElement;
        const zoomOut = id(screen.host, 'map-zoom-out') as unknown as HTMLButtonElement;
        expect([zoomIn.disabled, zoomOut.disabled]).toEqual([false, false]);

        map.started[0]!.onView({ atMinZoom: false, atMaxZoom: true, tilesFailed: false });
        await settle();
        expect([zoomIn.disabled, zoomOut.disabled]).toEqual([true, false]);
        map.started[0]!.onView({ atMinZoom: true, atMaxZoom: false, tilesFailed: false });
        await settle();
        expect([zoomIn.disabled, zoomOut.disabled]).toEqual([false, true]);
    });

    it('says the map could not be loaded when every tile failed, and "Try again" asks the map to reload', async () => {
        const screen = await mountScreen();
        expect(id(screen.host, 'map-tiles-note')).toBeNull();
        map.started[0]!.onView({ atMinZoom: false, atMaxZoom: false, tilesFailed: true });
        await settle();
        expect(id(screen.host, 'map-tiles-note')!.textContent).toContain(nb['map.note.tiles_failed']);
        await press(id(screen.host, 'map-tiles-retry'));
        expect(map.asked).toContain('reload');
    });

    it('gives the focus of "Try again" to the map when the tiles come and the note goes, and takes no other', async () => {
        const { host } = await mountScreen();
        const tiles = async (tilesFailed: boolean) => {
            map.started[0]!.onView({ atMinZoom: false, atMaxZoom: false, tilesFailed });
            await settle();
        };
        await tiles(true);
        id(host, 'map-tiles-retry')!.focus();
        await tiles(false);
        expect(document.activeElement).toBe(id(host, 'map-canvas'));

        await tiles(true);
        id(host, 'map-layers')!.focus();
        await tiles(false);
        expect(document.activeElement).toBe(id(host, 'map-layers'));
    });
});

describe('My tracks (R41)', () => {
    async function withOldTrip(settings = {}) {
        const harness = setupMap({ settings });
        await harness.store.putTrip(tripRecord('old', GUEST, { nextN: 2, distanceM: 400 }));
        await harness.store.appendFix('old', { n: 0, t: T0, lat: START.lat, lon: START.lon, hidden: false });
        await harness.store.appendFix('old', {
            n: 1,
            t: T0 + 5000,
            lat: START.lat + 0.001,
            lon: START.lon,
            hidden: false,
        });
        return mountScreen(harness);
    }

    it('is on by default and draws the device’s old trips as lines on the map', async () => {
        const screen = await withOldTrip();
        await openLayers(screen.host);
        const tracks = id(screen.host, 'map-tracks')!;
        expect(tracks.getAttribute('role')).toBe('switch');
        expect(tracks.getAttribute('aria-checked')).toBe('true');
        expect(tracks.dataset.state).toBe('on');
        const lines = map.tracks.at(-1) as Array<Array<[number, number]>>;
        expect(lines).toHaveLength(1);
        expect(lines[0]).toHaveLength(2);
    });

    it('turns off and on, remembers it on the device, and takes the lines away and brings them back', async () => {
        const screen = await withOldTrip();
        await openLayers(screen.host);
        await press(id(screen.host, 'map-tracks'));
        expect(id(screen.host, 'map-tracks')!.dataset.state).toBe('off');
        expect(screen.log.saved.at(-1)).toMatchObject({ tracks: false });
        expect(map.tracks.at(-1)).toEqual([]);

        await press(id(screen.host, 'map-tracks'));
        expect(screen.log.saved.at(-1)).toMatchObject({ tracks: true });
        expect(map.tracks.at(-1)).toHaveLength(1);
        expect(id(screen.host, 'map-toast')).toBeNull();
    });

    it('says so under the switch when it is turned on with no trip at all, until it is off or the panel shuts', async () => {
        const screen = await mountScreen(setupMap({ settings: { tracks: false } }));
        await openLayers(screen.host);
        await press(id(screen.host, 'map-tracks'));
        expect(id(screen.host, 'map-tracks-none')!.textContent).toBe('Ingen egne spor på denne enheten ennå.');
        // A toast would come up under the panel.
        expect(id(screen.host, 'map-toast')).toBeNull();
        await press(id(screen.host, 'map-tracks'));
        expect(id(screen.host, 'map-tracks-none')).toBeNull();
    });

    it('says so too when there are trips but nothing of them can be drawn (every fix hidden)', async () => {
        const harness = setupMap({ settings: { tracks: false } });
        await harness.store.putTrip(tripRecord('hid', GUEST, { nextN: 2 }));
        await harness.store.appendFix('hid', { n: 0, t: T0, lat: START.lat, lon: START.lon, hidden: true });
        await harness.store.appendFix('hid', {
            n: 1,
            t: T0 + 5000,
            lat: START.lat + 0.001,
            lon: START.lon,
            hidden: true,
        });
        const screen = await mountScreen(harness);
        await openLayers(screen.host);
        await press(id(screen.host, 'map-tracks'));
        expect(id(screen.host, 'map-tracks-none')!.textContent).toBe('Ingen egne spor på denne enheten ennå.');
        expect(map.tracks.at(-1)).toEqual([]);
    });

    it('does not say so when a trip is drawn', async () => {
        const screen = await withOldTrip({ tracks: false });
        await openLayers(screen.host);
        await press(id(screen.host, 'map-tracks'));
        expect(id(screen.host, 'map-tracks-none')).toBeNull();
        expect(map.tracks.at(-1)).toHaveLength(1);
    });

    it('keeps the old trips off the map while a walk is recorded, and brings them back when it ends', async () => {
        const screen = await withOldTrip();
        expect(map.tracks.at(-1)).toHaveLength(1);
        await screen.store.putMeta('zone-offered', 'upload');
        await press(id(screen.host, 'map-record'));
        expect(map.tracks.at(-1)).toEqual([]);
        await screen.ctl.stop();
        await settle();
        expect((map.tracks.at(-1) as unknown[]).length).toBeGreaterThan(0);
    });

    it('leaves a hidden fix out of what the map is given (the flag set when it was recorded), with a break where it was', async () => {
        const harness = setupMap();
        await harness.store.putTrip(tripRecord('cut', GUEST, { nextN: 5 }));
        const fixes = [
            { lat: START.lat, hidden: false },
            { lat: START.lat + 0.001, hidden: false },
            { lat: START.lat + 0.002, hidden: true },
            { lat: START.lat + 0.003, hidden: false },
            { lat: START.lat + 0.004, hidden: false },
        ];
        for (const [n, { lat, hidden }] of fixes.entries()) {
            await harness.store.appendFix('cut', { n, t: T0 + n * 5000, lat, lon: START.lon, hidden });
        }
        await mountScreen(harness);

        const lines = map.tracks.at(-1) as Array<Array<[number, number]>>;
        expect(lines).toHaveLength(2);
        const drawn = lines.flat().map(([, lat]) => lat);
        expect(drawn).not.toContain(START.lat + 0.002);
        expect(drawn).toEqual([START.lat, START.lat + 0.001, START.lat + 0.003, START.lat + 0.004]);
    });

    it('reads no fixes and draws nothing again in a round of the upload that changes nothing', async () => {
        const screen = await withOldTrip();
        expect(map.tracks).toHaveLength(1);
        const read = vi.spyOn(screen.store, 'fixes');
        const before = map.tracks.length;

        // A round of the upload reads the list of trips again and replaces it: the same trips, a new array.
        await screen.ctl.syncNow();
        await settle();
        await screen.ctl.syncNow();
        await settle();

        expect(read).not.toHaveBeenCalled();
        expect(map.tracks).toHaveLength(before);
    });

    it('reads only the new trip when one is added, and keeps the others', async () => {
        const screen = await withOldTrip();
        const read = vi.spyOn(screen.store, 'fixes');
        await screen.store.putTrip(tripRecord('new', GUEST, { nextN: 2, startedAtMs: T0 + 7_200_000 }));
        await screen.store.appendFix('new', { n: 0, t: T0, lat: START.lat + 0.01, lon: START.lon, hidden: false });
        await screen.store.appendFix('new', {
            n: 1,
            t: T0 + 5000,
            lat: START.lat + 0.011,
            lon: START.lon,
            hidden: false,
        });
        await screen.ctl.syncNow();
        await settle();

        expect(read.mock.calls.map(([uuid]) => uuid)).toEqual(['new']);
        expect(map.tracks.at(-1)).toHaveLength(2);
    });

    async function saved() {
        const harness = setupMap({ settings: { tracks: false } });
        // An older trip a kilometre to the east: a fit of everything would reach out to it.
        await harness.store.putTrip(tripRecord('far', GUEST, { nextN: 2 }));
        await harness.store.appendFix('far', { n: 0, t: T0, lat: START.lat, lon: START.lon + 0.02, hidden: false });
        await harness.store.appendFix('far', {
            n: 1,
            t: T0 + 5000,
            lat: START.lat,
            lon: START.lon + 0.021,
            hidden: false,
        });
        const screen = await mountScreen(harness);
        await screen.store.putMeta('zone-offered', 'upload');
        await press(id(screen.host, 'map-record'));
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        reading(screen, fixAt(10, 90));
        await screen.ctl.recorder.idle();
        await press(id(screen.host, 'map-finish'));
        map.asked.length = 0;
        map.fits.length = 0;
        await press(id(screen.host, 'map-finish-save'));
        await settle();
        return screen;
    }

    it('turns My tracks on after Save and frames the saved trip’s lines alone, not the other tracks (R37)', async () => {
        const screen = await saved();

        expect(screen.ctl.state.settings.tracks).toBe(true);
        expect(map.asked).toContain('fit');
        const framed = map.fits.at(-1) as Array<Array<[number, number]>>;
        // The bounds of what was framed are the walk's own: its three fixes, not the trip a kilometre away.
        const places = framed.flat();
        expect(places).toHaveLength(3);
        const lons = places.map(([lon]) => lon);
        const lats = places.map(([, lat]) => lat);
        expect(Math.min(...lons)).toBeCloseTo(fixAt(0, 0).lon, 6);
        expect(Math.max(...lons)).toBeCloseTo(fixAt(0, 0).lon, 6);
        expect(Math.min(...lats)).toBeCloseTo(fixAt(0, 0).lat, 6);
        expect(Math.max(...lats)).toBeCloseTo(fixAt(10, 90).lat, 6);
        // All the tracks are drawn all the same: the saved one and the older one.
        expect((map.tracks.at(-1) as unknown[]).length).toBe(2);
    });

    it('shows them to someone who had turned them off, and still remembers that they had', async () => {
        const screen = await saved();
        expect(screen.ctl.state.settings.tracks).toBe(true);

        // The next press writes the settings down: what was chosen, not what the saved walk shows.
        await openLayers(screen.host);
        await press(id(screen.host, 'map-layer-contours'));
        expect(screen.log.saved.at(-1)).toMatchObject({ contours: false, tracks: false });
    });

    it('frames the saved trip once, not again at the next round of the upload', async () => {
        const screen = await saved();
        const fits = map.fits.length;
        await screen.ctl.syncNow();
        await settle();
        expect(map.fits).toHaveLength(fits);
    });
});

describe('the toast', () => {
    it('says "Not ready yet" for Add GPX tracks, with its own id, and takes itself away after five seconds', async () => {
        const screen = await mountScreen();
        screen.ctl.openPanel('finder');
        await settle();
        await openMine(screen.host);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        await press(id(screen.host, 'map-finder-add'));
        expect(id(screen.host, 'map-note-not-ready')!.tagName).toBe('P');
        expect(id(screen.host, 'map-note-not-ready')!.textContent).toContain('Ikke klart ennå');
        expect(screen.host.querySelector('.map-toast-region')!.getAttribute('role')).toBe('status');

        vi.advanceTimersByTime(5000);
        await settle();
        expect(id(screen.host, 'map-note-not-ready')).toBeNull();
    });

    it('leaves no timer behind when the screen goes while the toast is still up', async () => {
        const screen = await mountScreen();
        screen.ctl.openPanel('finder');
        await settle();
        await openMine(screen.host);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const before = vi.getTimerCount();
        await press(id(screen.host, 'map-finder-add'));
        expect(id(screen.host, 'map-note-not-ready')).not.toBeNull();
        expect(vi.getTimerCount()).toBeGreaterThan(before);

        unmountPages();
        expect(vi.getTimerCount()).toBe(before);
    });
});

describe('returning to the map', () => {
    it('starts the next map on the view that was left, without a second camera move', async () => {
        window.history.replaceState({}, '', '/kart#14.2/61.5/8.8/25/40&-huts');
        await mountScreen();
        unmountPages();
        window.history.replaceState({}, '', '/en/kart');
        await mountScreen();
        expect(location.hash).toBe('#14.2/61.5/8.8/25/40&-huts');
        expect(map.started.at(-1)).toMatchObject({
            camera: { zoom: 14.2, lat: 61.5, lon: 8.8, bearing: 25, pitch: 40, mode: '3d' },
            details: { huts: false },
        });
        expect(map.cameras).toEqual([]);
    });

    it('restores the link’s overrides but reads a manually changed switch from the latest settings', async () => {
        window.history.replaceState({}, '', '/kart#12/60.2/10.3&-huts&-peaks');
        const first = await mountScreen();
        first.ctl.setSetting('peaks', true);
        await settle();
        unmountPages();
        window.history.replaceState({}, '', '/kart');
        const next = await mountScreen(setupMap({ settings: { peaks: false, huts: true } }));
        expect(next.ctl.state.viewOverlay).not.toHaveProperty('peaks');
        expect(next.ctl.state.viewOverlay.huts).toBe(false);
        expect(location.hash).toBe('#12/60.2/10.3&-huts&-peaks');
    });

    it('keeps an explicit view or finder ahead of the last view', async () => {
        window.history.replaceState({}, '', '/kart#14/61.5/8.8&-huts');
        await mountScreen();
        window.dispatchEvent(new Event('pagehide'));
        unmountPages();
        window.history.replaceState({}, '', '/kart#find');
        const screen = await mountScreen();
        expect(id(screen.host, 'map-finder')).not.toBeNull();
        expect(map.started.at(-1)).toMatchObject({ camera: undefined, details: { huts: true } });
        unmountPages();
        window.history.replaceState({}, '', '/kart#12/60/10');
        await mountScreen();
        expect(map.started.at(-1)).toMatchObject({ camera: { zoom: 12, lat: 60, lon: 10 } });
    });
});

describe('a pasted link', () => {
    it('is read from the event, as the map may have written its own view over it meanwhile', async () => {
        window.history.replaceState({}, '', '/kart#14/61.5/8.8');
        const screen = await mountScreen();
        const paste = async (hash: string) => {
            window.dispatchEvent(new HashChangeEvent('hashchange', { newURL: `${location.origin}/kart${hash}` }));
            await settle();
        };
        await paste('#12/61.7/8.4&satellite');
        expect(location.hash).toBe('#14/61.5/8.8');
        expect(screen.ctl.state.viewOverlay.layer).toBe('satellite');
        expect(map.cameras.at(-1)).toMatchObject({ zoom: 12, lat: 61.7, lon: 8.4 });
        await paste('#find');
        expect(id(screen.host, 'map-finder')).not.toBeNull();
    });
});

describe('the layers', () => {
    it('uses Outdoor for existing preferences, links and prior credit acknowledgement until a local choice', async () => {
        window.history.replaceState({}, '', '/kart#14/61.5/8.8&satellite');
        const screen = await mountScreen(setupMap({ settings: { layer: 'satellite', creditsRead: true } }));
        expect(map.started[0]).toMatchObject({ layer: 'outdoor' });
        await press(id(screen.host, 'map-layers'));
        expect(id(screen.host, 'map-layer-outdoor')!.dataset.state).toBe('on');
        const notice = id(screen.host, 'map-satellite-notice')!;
        expect(notice.textContent).toContain('Esri');
        expect(notice.closest('[data-testid="map-layers-menu"]')).not.toBeNull();
        expect(id(screen.host, 'map-layer-satellite')!.getAttribute('aria-describedby')).toBe(notice.id);
        expect(map.layers).toEqual([]);
        await press(id(screen.host, 'map-layers'));
        expect(map.layers).toEqual([]);
        expect(localStorage.getItem('turlink-esri-v1')).toBeNull();
        expect(screen.log.saved).toEqual([]);
        expect(screen.ctl.state.viewOverlay.layer).toBe('satellite');
        expect(screen.ctl.state.settings.layer).toBe('satellite');
    });

    it('honours the site switch even on devices that previously agreed', async () => {
        localStorage.setItem('turlink-esri-v1', 'yes');
        const { host } = await mountScreen(setupMap({ settings: { layer: 'satellite' } }), { satelliteEnabled: false });
        expect(map.started[0]).toMatchObject({ layer: 'outdoor' });
        await press(id(host, 'map-layers'));
        expect(id(host, 'map-layer-satellite')).toBeNull();
        expect(id(host, 'map-satellite-notice')).toBeNull();
        expect(id(host, 'map-layer-heatmap')).not.toBeNull();
    });

    it('switches to Satellite on a single press, remembers it and withdraws on Outdoor or a storage event', async () => {
        const screen = await mountScreen();
        await press(id(screen.host, 'map-layers'));
        expect(id(screen.host, 'map-layer-outdoor')!.dataset.state).toBe('on');
        expect(id(screen.host, 'map-layer-satellite')!.dataset.state).toBe('off');

        await press(id(screen.host, 'map-layer-satellite'));
        expect(id(screen.host, 'map-satellite-notice')!.closest('dialog, [role="dialog"]')).toBeNull();
        expect(localStorage.getItem('turlink-esri-v1')).toBe('yes');
        expect(id(screen.host, 'map-layer-satellite')!.dataset.state).toBe('on');
        expect(id(screen.host, 'map-layer-outdoor')!.dataset.state).toBe('off');
        expect(screen.log.saved.at(-1)).toMatchObject({ layer: 'satellite' });
        expect(map.layers).toEqual(['satellite']);
        await press(id(screen.host, 'map-layer-outdoor'));
        expect(localStorage.getItem('turlink-esri-v1')).toBeNull();
        await press(id(screen.host, 'map-layer-satellite'));
        expect(map.layers).toEqual(['satellite', 'outdoor', 'satellite']);
        window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-esri-v1', newValue: null }));
        await settle();
        expect(map.layers).toEqual(['satellite', 'outdoor', 'satellite', 'outdoor']);
    });

    it('keeps an explicit choice local to this page when browser storage is blocked', async () => {
        const { host } = await mountScreen();
        await openLayers(host);
        const blocked = () => {
            throw new Error('No storage');
        };
        vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked, removeItem: blocked });
        try {
            await press(id(host, 'map-layer-satellite'));
            expect(map.layers).toEqual(['satellite']);
            await press(id(host, 'map-layer-outdoor'));
            expect(map.layers).toEqual(['satellite', 'outdoor']);
        } finally {
            vi.unstubAllGlobals();
        }
        expect(localStorage.getItem('turlink-esri-v1')).toBeNull();
    });

    it('forgets imagery consent together with device data', async () => {
        localStorage.setItem('turlink-esri-v1', 'yes');
        const { ctl } = await mountScreen(setupMap({ settings: { layer: 'satellite' } }));
        await ctl.requestRemoveAll();
        await ctl.confirmRemoveAll();
        await settle();
        expect(map.layers).toEqual(['outdoor']);
        expect(localStorage.getItem('turlink-esri-v1')).toBeNull();
    });

    it('sends a guest who presses the heatmap to sign in instead of switching it on', async () => {
        const screen = await mountScreen();
        await press(id(screen.host, 'map-layers'));
        await press(id(screen.host, 'map-layer-heatmap'));

        expect(id(screen.host, 'map-layer-heatmap')!.dataset.state).toBe('off');
        // Its own id: the finder's prompt (`map-finder-signin`) is another, and the two are never the same element.
        expect(id(screen.host, 'map-heat-signin')).not.toBeNull();
        expect(id(screen.host, 'map-heat-signin')).not.toBe(id(screen.host, 'map-finder-signin'));
        // Friends' trips are for an account too: a guest has no such switch.
        expect(id(screen.host, 'map-heat-friends')).toBeNull();
        expect(screen.ctl.state.settings.heat).toBe(false);
    });

    it('is named "Map layers": the two maps, the trips and the map’s details as named groups of switches, and Full screen', async () => {
        const { host } = await mountScreen();
        expect(id(host, 'map-layers-menu')).toBeNull();
        await openLayers(host);
        const menu = id(host, 'map-layers-menu')!;
        expect([menu.getAttribute('role'), menu.getAttribute('aria-label')]).toEqual(['group', 'Kartlag']);
        expect(id(host, 'map-layer-outdoor')!.getAttribute('aria-pressed')).toBe('true');
        expect(id(host, 'map-layer-satellite')!.getAttribute('aria-pressed')).toBe('false');

        // Each group by its name, with its switches as they are at first.
        const groups = [...menu.querySelectorAll('[role="group"]')].map((group) => [
            document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent,
            Object.fromEntries(
                [...group.querySelectorAll<HTMLElement>('[role="switch"]')].map((one) => [
                    one.dataset.testid,
                    one.getAttribute('aria-checked'),
                ]),
            ),
        ]);
        expect(groups).toEqual([
            ['Turer', { 'map-routes': 'true', 'map-tracks': 'true', 'map-layer-heatmap': 'false' }],
            [
                'Kartdetaljer',
                {
                    'map-layer-contours': 'true',
                    'map-layer-huts': 'true',
                    'map-layer-peaks': 'true',
                },
            ],
        ]);
        expect(
            [...menu.querySelectorAll<HTMLElement>('hr, button')].map((row) => row.dataset.testid ?? row.tagName),
        ).toEqual([
            'map-layer-outdoor',
            'map-layer-satellite',
            'HR',
            'map-routes',
            'map-tracks',
            'map-layer-heatmap',
            'map-layer-contours',
            'map-layer-huts',
            'map-layer-peaks',
            'HR',
            'map-fullscreen',
            'map-layers-zoom-out',
            'map-layers-zoom-in',
        ]);
    });

    it('switches each detail of the map for a guest or anyone, alone, and remembers it', async () => {
        const first = { contours: true, huts: true, peaks: true };
        const screen = await mountScreen();
        expect(map.started[0], 'the map starts with them, not after its first draw').toMatchObject({ details: first });
        expect(map.details).toEqual([first]);
        await openLayers(screen.host);

        for (const [detail, name] of [
            ['contours', 'Høydekurver'],
            ['huts', 'Hytter'],
            ['peaks', 'Fjelltopper'],
        ] as const) {
            const row = () => id(screen.host, `map-layer-${detail}`)!;
            expect(accessibleName(row())).toBe(name);
            for (const on of [!first[detail], first[detail]]) {
                await press(row());
                expect([row().dataset.state, row().getAttribute('aria-checked')]).toEqual([on ? 'on' : 'off', `${on}`]);
                expect(screen.log.saved.at(-1)).toMatchObject({ ...first, [detail]: on });
                expect(map.details.at(-1)).toEqual({ ...first, [detail]: on });
            }
        }
        expect(map.details, 'told once at the start and once for each press').toHaveLength(7);
    });

    it('starts the map with the details as the person left them', async () => {
        const left = { contours: false, huts: false, peaks: false };
        await mountScreen(setupMap({ settings: left }));
        expect(map.started[0]).toMatchObject({ details: left });
        expect(map.details).toEqual([left]);
    });

    describe('the layers panel closes when the person goes elsewhere', () => {
        const menus = [['the layers panel', 'map-layers', 'map-layers-menu']] as const;

        for (const [name, button, menu] of menus) {
            const shown = (host: HTMLElement) => id(host, menu) !== null;

            it(`closes ${name} on a press outside it, and keeps it open on a press inside it`, async () => {
                const screen = await mountScreen();
                await press(id(screen.host, button));
                expect(shown(screen.host)).toBe(true);

                // Inside: on the menu's own entries.
                id(screen.host, menu)!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
                await settle();
                expect(shown(screen.host)).toBe(true);

                // Outside: on the map behind.
                id(screen.host, 'map-canvas')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
                await settle();
                expect(shown(screen.host)).toBe(false);
                expect(id(screen.host, button)!.getAttribute('aria-expanded')).toBe('false');
            });

            it(`closes ${name} when the focus moves to something outside it, and keeps it when it moves inside`, async () => {
                const screen = await mountScreen();
                await press(id(screen.host, button));
                const entry = id(screen.host, menu)!.querySelector<HTMLElement>('button, a')!;

                // From the button to an entry of the menu: still the menu's.
                id(screen.host, button)!.dispatchEvent(
                    new FocusEvent('focusout', { bubbles: true, relatedTarget: entry }),
                );
                await settle();
                expect(shown(screen.host)).toBe(true);

                // From the entry to the record button: gone elsewhere.
                entry.dispatchEvent(
                    new FocusEvent('focusout', { bubbles: true, relatedTarget: id(screen.host, 'map-record') }),
                );
                await settle();
                expect(shown(screen.host)).toBe(false);
            });

            it(`keeps ${name} open when the focus leaves the window (nothing took it)`, async () => {
                const screen = await mountScreen();
                await press(id(screen.host, button));

                id(screen.host, button)!.dispatchEvent(
                    new FocusEvent('focusout', { bubbles: true, relatedTarget: null }),
                );
                await settle();

                expect(shown(screen.host)).toBe(true);
            });
        }
    });

    it('lets a signed-in person switch the heatmap on and off and choose to include friends’ trips', async () => {
        const screen = await mountScreen(setupMap({ discovered: accountWith(0) }));
        await press(id(screen.host, 'map-layers'));
        // It keeps its place while the heatmap is off, so that turning it on moves nothing, and cannot be pressed.
        const friends = () => id(screen.host, 'map-heat-friends') as unknown as HTMLButtonElement;
        expect(friends().disabled).toBe(true);

        await press(id(screen.host, 'map-layer-heatmap'));
        expect(id(screen.host, 'map-layer-heatmap')!.dataset.state).toBe('on');
        expect(id(screen.host, 'map-heat-friends')!.dataset.state).toBe('off');
        await press(id(screen.host, 'map-heat-friends'));
        expect(id(screen.host, 'map-heat-friends')!.dataset.state).toBe('on');
        expect(screen.ctl.state.settings).toMatchObject({ heat: true, heatFriends: true });

        // Off again: the choice is kept for the next time.
        await press(id(screen.host, 'map-layer-heatmap'));
        expect(friends().disabled).toBe(true);
        expect(friends().dataset.state).toBe('on');
    });
});

describe('locate and follow', () => {
    it('goes from off to follow on a press, centres the map, and is released by a move of the person’s own', async () => {
        const screen = await mountScreen();
        const locate = id(screen.host, 'map-locate')!;
        await press(locate);
        reading(screen, fixAt(0, 0));
        await settle();

        expect(locate.dataset.state).toBe('follow');
        expect(map.follow.at(-1)).toBe(true);
        expect(map.centred).toBe(1);

        // The map reports a pan, a rotate or a pinch; the button shows it.
        map.started[0]!.onUserMove();
        await settle();
        expect(locate.dataset.state).toBe('released');
        expect(map.follow.at(-1)).toBe(false);
        expect(locate.getAttribute('aria-label')).toContain('Vis posisjonen min: følger ikke lenger. Min posisjon');

        // A press goes back to follow.
        await press(locate);
        expect(locate.dataset.state).toBe('follow');
        expect(map.centred).toBe(2);
    });

    it('asks nothing of the position on page load, only on the first press', async () => {
        const harness = setupMap({ permission: 'prompt' });
        const screen = await mountScreen(harness);
        expect(map.positions).toEqual([null]);
        // Nobody is watching the position yet: the browser has not been asked.
        expect(harness.watching()).toBe(false);
        await press(id(screen.host, 'map-locate'));
        expect(harness.watching()).toBe(true);
    });

    it('shows the position at once when the permission is already given', async () => {
        const harness = setupMap({ permission: 'granted' });
        await mountScreen(harness);
        expect(harness.watching()).toBe(true);
        harness.fix(fixAt(0, 0));
        await settle();
        expect(map.positions.at(-1)).toMatchObject({ lat: START.lat });
    });
});

describe('the notes', () => {
    it('says the location is refused, and how to allow it, with the contract’s id', async () => {
        const screen = await mountScreen(setupMap({ permission: 'denied' }));
        const note = id(screen.host, 'map-permission-note')!;
        expect(note.textContent).toContain('Nettleseren har ikke fått bruke posisjonen din');
        expect(note.textContent).toContain('Tillat posisjon');
        // The map and everything that needs no position keep working: a press of record starts nothing, and is told why.
        expect(id(screen.host, 'map-toast')).toBeNull();
        await press(id(screen.host, 'map-record'));
        expect(screen.ctl.recorder.state.phase).toBe('idle');
        expect(id(screen.host, 'map-toast')!.textContent).toContain(nb['map.note.no_permission']);
        expect(id(screen.host, 'map-layers')).not.toBeNull();
        await press(id(screen.host, 'map-locate'));
        expect(id(screen.host, 'map-locate')!.dataset.state).toBe('off');
    });

    it('closes the note of a refused location, which may cover a small map, and says it again at the next press', async () => {
        const { host } = await mountScreen(setupMap({ permission: 'denied' }));
        await press(id(host, 'map-permission-note')!.querySelector('button'));
        expect(id(host, 'map-permission-note')).toBeNull();
        await press(id(host, 'map-locate'));
        expect(id(host, 'map-permission-note')!.textContent).toContain(nb['map.note.no_permission_how']);
    });

    it('says a walk deleted elsewhere was kept as a new trip, and a deleted account was removed, and lets each be closed', async () => {
        const screen = await mountScreen(setupMap({ discovered: accountWith(0) }));
        screen.ctl.state.notes.keptAsNew = true;
        screen.ctl.state.notes.accountDeleted = true;
        await settle();

        expect(id(screen.host, 'map-note-kept-as-new')!.textContent).toContain('lagret den som en ny tur');
        expect(id(screen.host, 'map-note-account-deleted')!.textContent).toContain('Kontoen er slettet');

        await press(id(screen.host, 'map-note-kept-as-new')!.querySelector('button'));
        expect(id(screen.host, 'map-note-kept-as-new')).toBeNull();
        expect(id(screen.host, 'map-note-account-deleted')).not.toBeNull();
    });

    it('asks for a sign-in again, keeping everything, when the upload was refused with a plain 401', async () => {
        const screen = await mountScreen(setupMap({ discovered: accountWith(0) }));
        screen.ctl.state.notes.signin = true;
        await settle();
        expect(screen.host.querySelector('.map-walk-notes')?.textContent).toContain('Logg inn igjen');
        expect(screen.host.querySelector('.map-note-link')?.getAttribute('href')).toBe('/logg-inn');
    });

    it('says a walk the server refused is kept on the device, with its GPX still to export, and tells a deleted walk apart', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putTrip(tripRecord('refused', accountWith(0).owner, { failed: 'rejected', nextN: 1 }));
        await harness.store.appendFix('refused', { n: 0, t: T0, lat: START.lat, lon: START.lon, hidden: false });
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);

        expect(screen.host.querySelector('.map-walk-notes')?.textContent).toContain('kunne ikke sendes til kontoen');
        await downloadGpx(screen.host, 'refused');
        expect(screen.log.downloads).toHaveLength(1);
        // It is a refusal, not a deletion: the other note is not there.
        expect(screen.host.querySelector('.map-walk-notes')?.textContent ?? '').not.toContain('slettet et annet sted');
    });

    it('says a walk deleted elsewhere that still has unsent fixes is kept on the device, with its GPX to export (R24)', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        const owner = accountWith(0).owner;
        await harness.store.putTrip(tripRecord('gone', owner, { failed: 'gone', nextN: 1 }));
        await harness.store.appendFix('gone', { n: 0, t: T0, lat: START.lat, lon: START.lon, hidden: false });
        await harness.store.queueAppend('gone', { n: 0, point: { t: T0, lat: START.lat, lon: START.lon } });
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        await screen.ctl.refreshServerTrips();
        await settle();

        const notes = screen.host.querySelector('.map-walk-notes')?.textContent ?? '';
        expect(notes).toContain('slettet et annet sted');
        expect(notes).toContain('GPX');
        expect(notes).not.toContain('kunne ikke sendes til kontoen');
        await downloadGpx(screen.host, 'gone');
        expect(screen.log.downloads).toHaveLength(1);
    });

    it('says nothing of a walk the server deleted when nothing of it is unsent: the list of trips takes it away', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putTrip(tripRecord('gone', accountWith(0).owner, { failed: 'gone', nextN: 1 }));
        const screen = await mountScreen(harness);
        await screen.ctl.refreshServerTrips();
        await settle();

        expect(await harness.store.trip('gone')).toBeUndefined();
        expect(screen.host.querySelector('.map-walk-notes')?.textContent ?? '').not.toContain('slettet et annet sted');
    });

    it('says the walk was stopped and kept for its account when the account changed while recording', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        const screen = await mountScreen(harness);
        screen.ctl.state.notes.accountChanged = true;
        await settle();

        expect(screen.host.querySelector('.map-walk-notes')?.textContent).toContain(
            'Kontoen ble byttet mens du tok opp',
        );
    });

    it('says that live sharing ended by itself, in full screen too, until it is closed or the walk is shared again', async () => {
        const { owner } = accountWith(0);
        const screen = await mountScreen(setupMap({ discovered: accountWith(0) }));
        const walk = tripRecord('walk', owner, { running: true, endedAtMs: undefined });
        const note = () => id(screen.host, 'map-note-sharing-ended');
        const show = async (extra: Partial<typeof walk>) => {
            screen.ctl.state.trips = [{ ...walk, ...extra }];
            await settle();
        };
        await show({});
        expect(note()).toBeNull();
        await goFullScreen(screen.host);
        await show({ sharingEnded: true });
        expect(note()!.textContent).toContain(nb['map.live.ended']);
        // A new choice that waits for its answer has not ended yet.
        await show({ sharingEnded: true, publication: { preparing: true } as never });
        expect(note()).toBeNull();
        await show({ sharingEnded: true });
        expect(note()).not.toBeNull();
        await show({});
        expect(note()).toBeNull();

        // Closed, it stays closed. A later end of a share is told of again.
        await show({ sharingEnded: true });
        await press(note()!.querySelector('button'));
        expect(note()).toBeNull();
        await show({});
        await show({ sharingEnded: true });
        expect(note()).not.toBeNull();

        // A finished walk is shared with nobody, so there is nothing to choose again.
        await show({ sharingEnded: true, running: false });
        expect(note()).toBeNull();
    });
});

describe('forgotten and resumed recordings', () => {
    async function recordingScreen() {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        return screen;
    }

    it('asks "still recording?" once after half an hour within 50 m, and keeps recording on "continue"', async () => {
        const screen = await recordingScreen();
        for (let second = 0; second <= 1800; second += 60) {
            reading(screen, fixAt(second, (second % 120) / 60));
            await screen.ctl.recorder.idle();
        }
        await settle();
        expect(id(screen.host, 'map-still')).not.toBeNull();

        await press(id(screen.host, 'map-still-continue'));
        expect(id(screen.host, 'map-still')).toBeNull();
        expect(screen.ctl.recorder.state.phase).toBe('recording');
    });

    it('ends the trip where the movement ended on "stop" from the question', async () => {
        const screen = await recordingScreen();
        reading(screen, fixAt(0, 0));
        // Moving on: 100 m from where it began, which is the anchor of the stillness that follows (R14).
        reading(screen, fixAt(10, 100));
        for (let second = 70; second <= 1900; second += 60) {
            reading(screen, fixAt(second, 100 + (second % 120) / 60));
            await screen.ctl.recorder.idle();
        }
        await settle();
        await press(id(screen.host, 'map-still-stop'));
        expect(screen.ctl.recorder.state.phase).toBe('idle');
        expect((await screen.store.trips(GUEST))[0]!.endedAtMs).toBe(T0 + 10_000);
    });

    it('closing the "still recording?" question with Escape means "continue", never "stop"', async () => {
        const screen = await recordingScreen();
        for (let second = 0; second <= 1800; second += 60) {
            reading(screen, fixAt(second, (second % 120) / 60));
            await screen.ctl.recorder.idle();
        }
        await settle();
        await escapeDialog(screen.host);
        expect(screen.ctl.recorder.state.phase).toBe('recording');
    });

    it('asks to continue a recording found after a long gap, with the minutes, and continues on "continue"', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        await harness.store.putTrip(
            tripRecord('run', GUEST, {
                running: true,
                endedAtMs: undefined,
                startedAtMs: T0 - 4_000_000,
                lastFixMs: T0 - 3_000_000,
                nextN: 1,
            }),
        );
        await harness.store.appendFix('run', {
            n: 0,
            t: T0 - 3_000_000,
            lat: START.lat,
            lon: START.lon,
            hidden: false,
        });
        harness.clock(0);
        const screen = await mountScreen(harness);

        const dialog = id(screen.host, 'map-resume')!;
        expect(dialog.textContent).toContain('50 minutter');
        await press(id(screen.host, 'map-resume-continue'));
        expect(screen.ctl.recorder.state.phase).toBe('recording');
    });
});

describe('where the focus goes when something closes (not to the page behind)', () => {
    const focused = () => (document.activeElement as HTMLElement | null)?.dataset.testid;

    async function finishing() {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        reading(screen, fixAt(0, 0));
        reading(screen, fixAt(5, 40));
        await screen.ctl.recorder.idle();
        await press(id(screen.host, 'map-finish'));
        return screen;
    }

    it('lands on Record after Save, where the dock is again', async () => {
        const screen = await finishing();
        await press(id(screen.host, 'map-finish-save'));
        expect(screen.ctl.recorder.state.phase).toBe('idle');
        expect(focused()).toBe('map-record');
    });

    it('lands on Record after Discard', async () => {
        const screen = await finishing();
        await press(id(screen.host, 'map-finish-discard'));
        await press(id(screen.host, 'map-discard-confirm'));
        expect(screen.ctl.recorder.state.phase).toBe('idle');
        expect(focused()).toBe('map-record');
    });

    it('lands on Find routes when the finder is closed with its button or with Escape', async () => {
        const screen = await mountScreen();
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        await press(id(screen.host, 'map-finder-close'));
        expect(focused()).toBe('map-find');

        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await settle();
        expect(id(screen.host, 'map-finder')).toBeNull();
        expect(focused()).toBe('map-find');
    });

    async function recording() {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        return screen;
    }
    const click = (link: HTMLElement) =>
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

    it('returns to the menu button when the leave question, opened from the menu, is answered with Stay or Escape', async () => {
        const screen = await recording();
        await press(id(screen.host, 'map-menu'));
        click(id(screen.host, 'map-menu-gpx')!);
        await settle();
        expect(id(screen.host, 'map-leave')).not.toBeNull();
        await press(id(screen.host, 'map-leave-stay'));
        expect(focused()).toBe('map-menu');

        await press(id(screen.host, 'map-menu'));
        click(id(screen.host, 'map-menu-gpx')!);
        await settle();
        await escapeDialog(screen.host);
        expect(id(screen.host, 'map-leave')).toBeNull();
        expect(focused()).toBe('map-menu');

        // Log out is asked the same way and comes back the same way.
        await press(id(screen.host, 'map-menu'));
        await press(id(screen.host, 'map-menu-logout'));
        await press(id(screen.host, 'map-leave-stay'));
        expect(focused()).toBe('map-menu');
    });

    it('returns to the link itself when the question was opened by a link outside the menu', async () => {
        const screen = await recording();
        click(id(screen.host, 'map-home')!);
        await settle();
        await press(id(screen.host, 'map-leave-stay'));
        expect(focused()).toBe('map-home');
    });
});

describe('the finder', () => {
    async function withTrips(count: number) {
        const harness = setupMap();
        for (let i = 0; i < count; i++) {
            await harness.store.putTrip(
                tripRecord(`g${i}`, GUEST, {
                    startedAtMs: T0 - (count - i) * 86_400_000,
                    nextN: 1,
                    distanceM: 1200 + i,
                }),
            );
            await harness.store.appendFix(`g${i}`, { n: 0, t: T0, lat: START.lat, lon: START.lon, hidden: false });
        }
        return mountScreen(harness);
    }

    it('is closed until Find routes is pressed, has a title with a close button, and the close button closes it', async () => {
        const screen = await withTrips(2);
        expect(id(screen.host, 'map-finder')).toBeNull();

        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        expect(id(screen.host, 'map-finder')).not.toBeNull();
        expect(id(screen.host, 'map-finder')!.querySelector('h2')!.textContent).toBe('Finn ruter');
        expect(screen.ctl.state.panel).toBe('finder');
        // On a phone the finder covers the dock's place: the screen says it is finding, and the stylesheet hides the dock.
        expect(id(screen.host, 'map-screen')!.classList.contains('finding')).toBe(true);

        await press(id(screen.host, 'map-finder-close'));
        expect(id(screen.host, 'map-finder')).toBeNull();
        expect(id(screen.host, 'map-screen')!.classList.contains('finding')).toBe(false);
    });

    it('makes its rows only while the person’s own list is shown', async () => {
        const screen = await withTrips(2);
        const made = vi.spyOn(screen.ctl.trips, 'finderRows');
        /** The trips are read anew, as after each fix that is stored or a trip that is saved. */
        const change = async () => {
            screen.ctl.state.trips = [...screen.ctl.state.trips];
            await settle();
        };

        await change();
        await press(id(screen.host, 'map-find'));
        await change();
        expect(made, 'closed, and open on the public routes').not.toHaveBeenCalled();

        await openMine(screen.host);
        expect(made).toHaveBeenCalled();
        expect(screen.host.querySelectorAll('button[data-testid^="map-trip-g"]')).toHaveLength(2);

        await press(id(screen.host, 'map-finder-close'));
        made.mockClear();
        await change();
        expect(made, 'closed again').not.toHaveBeenCalled();
    });

    it('lists a guest’s last three trips with their numbers and the sign-in prompt, and a row opens the review with the GPX in its menu', async () => {
        const screen = await withTrips(5);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);

        const rows = screen.host.querySelectorAll('button[data-testid^="map-trip-g"]');
        expect(rows).toHaveLength(3);
        expect(rows[0]!.textContent).toContain('1,2\u00a0km');
        expect(id(screen.host, 'map-finder-signin')!.querySelector('a')!.getAttribute('href')).toBe('/logg-inn');

        await downloadGpx(screen.host, 'g4');
        // g4 is the newest of the five, a day before the synthetic walk's own day.
        expect(screen.log.downloads).toEqual([{ name: 'turlink-2026-12-17.gpx', text: 'GPX 2026-12-17 1' }]);
    });

    it('filters the list by name as you type, ignoring case and accents, and says so when nothing matches (R39)', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        const owner = accountWith(0).owner;
        for (const [uuid, name] of [
            ['a', 'Åsgårdsletta rundt'],
            ['b', 'Mølen på langs'],
        ] as const)
            await harness.store.putTrip(tripRecord(uuid, owner, { name, nextN: 0 }));
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        const search = id(screen.host, 'map-finder-search') as unknown as HTMLInputElement;
        expectNoAutofill(search);
        const type = async (text: string) => {
            search.value = text;
            search.dispatchEvent(new Event('input', { bubbles: true }));
            await settle();
        };
        const names = () => [...screen.host.querySelectorAll('.map-trip-text strong')].map((row) => row.textContent);

        expect(names()).toHaveLength(2);
        await type('ASGARD');
        expect(names()).toEqual(['Åsgårdsletta rundt']);
        await type('molen lang');
        expect(names()).toEqual(['Mølen på langs']);
        await type('zzz');
        expect(names()).toEqual([]);
        expect(id(screen.host, 'map-finder-empty')!.textContent).toContain('Ingen treff');

        // Closing and opening again starts with an empty field.
        await press(id(screen.host, 'map-finder-close'));
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        expect((id(screen.host, 'map-finder-search') as unknown as HTMLInputElement).value).toBe('');
    });

    it('has Add GPX tracks with its note, and the button only says it is not ready (R40)', async () => {
        const screen = await withTrips(1);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        expect(id(screen.host, 'map-finder-add-note')!.textContent).toContain('bare i denne fanen');
        await press(id(screen.host, 'map-finder-add'));
        expect(id(screen.host, 'map-note-not-ready')).not.toBeNull();
        expect(screen.ctl.state.panel).toBe('finder');
    });

    it('closes when a walk starts, and the dock is not there while it lasts', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        await screen.ctl.pressRecord();
        await settle();
        expect(id(screen.host, 'map-finder')).toBeNull();
        expect(id(screen.host, 'map-find')).toBeNull();
    });

    it('marks the walk being recorded and has no sign-in prompt for an account', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-record'));
        screen.ctl.openPanel('finder');
        await settle();
        await openMine(screen.host);

        const row = screen.host.querySelector('[data-testid^="map-trip-"][data-state="recording"]');
        expect(row).not.toBeNull();
        expect(row!.textContent).toContain('Opptak pågår');
        expect(id(screen.host, 'map-finder-signin')).toBeNull();
    });

    it('says there are no trips yet', async () => {
        const screen = await mountScreen();
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        expect(id(screen.host, 'map-finder')!.textContent).toContain('Ingen turer på denne enheten ennå');
    });

    it('says when an unfinished trip on another device was last heard from', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        const heard = Date.parse('2026-12-23T11:00:00.000Z');
        harness.api.list = async () => ({
            status: 200,
            body: {
                trips: [
                    {
                        uuid: 'srv',
                        started_at_ms: T0,
                        totals: { distance_m: 1200 },
                        updated_at: '2026-12-23T11:00:00.000Z',
                    },
                ],
                full: true,
                server_time: '2026-12-23T12:00:00.000Z',
            },
        });
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        const row = id(screen.host, 'map-trip-srv')!;
        const when = new Intl.DateTimeFormat('nb', { dateStyle: 'medium', timeStyle: 'short' }).format(heard);
        expect(row.textContent).toContain(nb['map.trips.unfinished']);
        expect(row.textContent).toContain(`${nb['map.trips.last_heard'].replace('{time}', when)} · 1,2\u00a0km`);
        expect(row.hasAttribute('disabled')).toBe(true);
    });

    it('opened before the account answers asks for its trips when it does, and not while full screen hides it', async () => {
        for (const fullscreen of [false, true]) {
            const account = accountWith(0);
            const harness = setupMap({ discovered: { kind: 'offline', owner: account.owner, me: null } });
            harness.api.list = async () => ({
                status: 200,
                body: { trips: [{ uuid: 'srv', started_at_ms: T0, distance_m: 1200 }], full: true, server_time: 'T' },
            });
            const lists = vi.spyOn(harness.api, 'sharedTrips');
            const screen = await mountScreen(harness);
            await press(id(screen.host, 'map-find'));
            await openMine(screen.host);
            expect(id(screen.host, 'map-trip-srv')).toBeNull();
            expect(lists).not.toHaveBeenCalled();
            if (fullscreen) await goFullScreen(screen.host);

            await screen.ctl.accountFound(account);
            await settle();
            // Asking for the list also marks it seen, so nothing is asked for a finder that is not on the screen.
            expect(lists).toHaveBeenCalledTimes(fullscreen ? 0 : 1);
            if (fullscreen) await press(id(screen.host, 'map-fullscreen'));
            await settle();
            expect(lists).toHaveBeenCalledTimes(1);
            expect(id(screen.host, 'map-trip-srv')).not.toBeNull();
            unmountPages();
        }
    });
});

describe('the settings and the hidden zones', () => {
    async function settingsScreen(harness: Harness = setupMap()) {
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-menu'));
        await press(id(screen.host, 'map-menu-settings'));
        return screen;
    }

    it('keeps the interval, the screen and the layer on the device, and hides the upload setting from a guest', async () => {
        const screen = await settingsScreen();
        expect(id(screen.host, 'map-setting-upload')).toBeNull();

        const interval = id(screen.host, 'map-setting-interval') as unknown as HTMLSelectElement;
        expect([...interval.options].map((option) => option.value)).toEqual(['10', '5', '2']);
        expect(interval.value).toBe('5');
        interval.value = '2';
        interval.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        expect(screen.log.saved.at(-1)).toMatchObject({ interval: 2 });

        const screenOn = id(screen.host, 'map-setting-screen') as unknown as HTMLInputElement;
        expect(screenOn.checked).toBe(true);
        screenOn.checked = false;
        screenOn.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        expect(screen.log.saved.at(-1)).toMatchObject({ screen: false });

        const pad = id(screen.host, 'map-setting-pad') as unknown as HTMLInputElement;
        expect(pad.checked).toBe(false);
        pad.checked = true;
        pad.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        expect(screen.log.saved.at(-1)).toMatchObject({ pad: true });
        expect(id(screen.host, 'map-pad')).not.toBeNull();

        const layer = id(screen.host, 'map-setting-layer') as unknown as HTMLSelectElement;
        expect(document.getElementById(layer.getAttribute('aria-describedby')!)?.textContent).toContain('Esri');
        expect(map.layers).toEqual([]);
        layer.value = 'satellite';
        layer.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        expect(layer.value).toBe('satellite');
        expect(screen.log.saved.at(-1)).toMatchObject({ layer: 'satellite' });
        expect(map.layers).toEqual(['satellite']);
    });

    it('lets a signed-in person choose when to upload', async () => {
        const screen = await settingsScreen(setupMap({ discovered: accountWith(0) }));
        const upload = id(screen.host, 'map-setting-upload') as unknown as HTMLSelectElement;
        expect([...upload.options].map((option) => option.value)).toEqual(['live', 'after', 'never']);
        upload.value = 'after';
        upload.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        expect(screen.log.saved.at(-1)).toMatchObject({ upload: 'after' });
        expect(screen.ctl.uploadMode()).toBe('after');
    });

    it('links to the other languages and holds the theme switch; nothing is stored for either', async () => {
        const screen = await settingsScreen();
        const links = [...id(screen.host, 'map-setting-language')!.querySelectorAll('a')];
        expect(links.map((link) => link.getAttribute('href'))).toEqual(['/kart', '/en/kart']);
        expect(links[0]!.getAttribute('aria-current')).toBe('page');
        expect(id(screen.host, 'map-setting-theme')!.querySelector('[data-theme-switch]')).not.toBeNull();
        // No mobile-data switch and no optional sensors on the web.
        expect(
            screen.host.querySelector('[data-testid^="map-setting-sensor"], [data-testid="map-setting-network"]'),
        ).toBeNull();
    });

    it('places a zone under a crosshair, shows the circle drawn, and sizes it between 100 m and 1 km', async () => {
        const screen = await settingsScreen();
        await press(id(screen.host, 'map-zone-add'));

        expect(id(screen.host, 'map-zone-placing')).not.toBeNull();
        expect(screen.ctl.state.panel).toBe('none');
        expect(map.placing.at(-1)).toBe(300);

        const radius = id(screen.host, 'map-zone-radius') as unknown as HTMLInputElement;
        expect([radius.min, radius.max]).toEqual(['100', '1000']);
        radius.value = '500';
        radius.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        expect(map.placing.at(-1)).toBe(500);

        await press(id(screen.host, 'map-zone-confirm'));
        expect(id(screen.host, 'map-zone-placing')).toBeNull();
        expect(screen.ctl.state.zones).toHaveLength(1);
        expect(screen.ctl.state.zones[0]).toMatchObject({ lat: 60.2, lon: 10.3, radius: 500 });
        expect(map.zones.at(-1)).toEqual([{ lat: 60.2, lon: 10.3, radius: 500 }]);
        expect(map.placing.at(-1)).toBeNull();
        // Back in the settings, with the zone in the list.
        expect(id(screen.host, 'map-zone-1')).not.toBeNull();
    });

    it('draws the zones on the map only while the settings or the placing of a zone is open (R20)', async () => {
        const harness = setupMap();
        await harness.store.putZone({
            id: 1,
            lat: 60.2,
            lon: 10.3,
            radius: 300,
            shift: { bearing: 0, fraction: 0.4 },
        });
        const screen = await mountScreen(harness);
        await settle();
        // The main map: the zone is saved on the device and is nowhere on the map.
        expect(screen.ctl.state.zones).toHaveLength(1);
        expect(map.zones.at(-1)).toEqual([]);

        screen.ctl.openPanel('settings');
        await settle();
        expect(map.zones.at(-1)).toEqual([{ lat: 60.2, lon: 10.3, radius: 300 }]);

        // Placing another closes the settings and shows the zones while it lasts.
        screen.ctl.startPlacing();
        await settle();
        expect(map.zones.at(-1)).toEqual([{ lat: 60.2, lon: 10.3, radius: 300 }]);

        screen.ctl.cancelPlacing();
        screen.ctl.openPanel('none');
        await settle();
        expect(map.zones.at(-1)).toEqual([]);

        screen.ctl.openPanel('finder');
        await settle();
        await openMine(screen.host);
        expect(map.zones.at(-1)).toEqual([]);
    });

    it('cancels placing without making a zone', async () => {
        const screen = await settingsScreen();
        await press(id(screen.host, 'map-zone-add'));
        await press(id(screen.host, 'map-zone-cancel'));
        expect(screen.ctl.state.zones).toEqual([]);
        expect(id(screen.host, 'map-zone-placing')).toBeNull();
    });

    it('resizes and removes a zone, and says the hidden area is wider than the circle', async () => {
        const harness = setupMap();
        await harness.store.putZone({
            id: 1,
            lat: START.lat,
            lon: START.lon,
            radius: 200,
            shift: { bearing: 90, fraction: 0.4 },
        });
        const screen = await settingsScreen(harness);
        expect(id(screen.host, 'map-zones')!.textContent).toContain('1,6 ganger så bredt');

        const radius = id(screen.host, 'map-zone-radius-1') as unknown as HTMLInputElement;
        radius.value = '700';
        radius.dispatchEvent(new Event('change', { bubbles: true }));
        await settle();
        expect((await harness.store.zones())[0]!.radius).toBe(700);
        // The shift fixed when the zone was made is not redrawn by a resize: its bearing and its fraction of the radius stay.
        expect((await harness.store.zones())[0]!.shift).toEqual({ bearing: 90, fraction: 0.4 });

        const motion = easing();
        try {
            await press(id(screen.host, 'map-zone-remove-1'));
            await press(id(screen.host, 'map-zone-question-yes'));
            expect(await harness.store.zones()).toEqual([]);
            // Its row is out of reach and eases out where it stood.
            expect(id(screen.host, 'map-zone-1')!.closest('[inert]')).not.toBeNull();
            await motion.end();
            expect(id(screen.host, 'map-zone-1')).toBeNull();
        } finally {
            motion.stop();
        }
    });

    it('offers "remove from uploaded trips" only to a signed-in person, and explains that the zone is never sent', async () => {
        const seed = async (harness: Harness) =>
            harness.store.putZone({
                id: 1,
                lat: START.lat,
                lon: START.lon,
                radius: 200,
                shift: { bearing: 0, fraction: 0.3 },
            });
        const guestHarness = setupMap();
        await seed(guestHarness);
        const guest = await settingsScreen(guestHarness);
        expect(id(guest.host, 'map-zone-clean-1')).toBeNull();

        const accountHarness = setupMap({ discovered: accountWith(0) });
        await seed(accountHarness);
        const account = await settingsScreen(accountHarness);
        expect(id(account.host, 'map-zone-clean-1')).not.toBeNull();
        expect(id(account.host, 'map-zones')!.textContent).toContain('aldri hvor området ligger');
    });

    it('shows how far the removal from uploaded trips has come, and where it stopped', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        const shift = { bearing: 0, fraction: 0.3 };
        for (const zone of [1, 2])
            await harness.store.putZone({ id: zone, lat: START.lat, lon: START.lon, radius: 200, shift });
        const { host } = await settingsScreen(harness);
        const button = (zone: number) => id(host, `map-zone-clean-${zone}`) as HTMLButtonElement;
        const off = (zone: number) => button(zone).getAttribute('aria-disabled') === 'true';
        const clean = async () => {
            await press(button(1));
            await press(id(host, 'map-zone-question-yes'));
        };
        const under = (zone: number) => id(host, `map-zone-${zone}`)!.textContent;
        expect(off(1)).toBe(false);

        // Three trips from home. The server lets the first through and then refuses for as long as it is asked.
        let list!: () => void;
        const trips = [{ uuid: 'a' }, { uuid: 'b' }, { uuid: 'c' }];
        harness.api.list = () =>
            new Promise((resolve) => (list = () => resolve({ status: 200, body: { trips, full: true } })));
        const home = { seq: [0], lat: [START.lat], lon: [START.lon] };
        let refusing = true;
        harness.api.seqTrack = async (uuid: string) =>
            refusing && uuid !== 'a' ? { status: 429, retryAfter: 2 } : { status: 200, body: { track: home } };
        harness.api.deletePoints = async () => ({ status: 200, body: {} });

        await clean();
        // Nothing is known of how many there are before the list has come.
        expect(under(1)).toContain('aldri hvor området ligger');
        expect([off(1), off(2)]).toEqual([true, true]);
        list();
        for (let wait = 0; wait < 5; wait++) {
            await vi.waitFor(() => expect(harness.wakes).toHaveLength(1));
            await settle();
            expect(under(1)).toContain('Turer sjekket: 1 av 3.');
            expect(under(2)).not.toContain('Turer sjekket');
            expect([off(1), off(2)]).toEqual([true, true]);
            harness.wakes.shift()!();
        }
        await vi.waitFor(() => expect(off(1)).toBe(false));
        expect(host.textContent).toContain(
            'Turer renset: 1. Turer sjekket: 1 av 3. For mange forespørsler. Prøv igjen om litt.',
        );

        // The next press gets through, and says only that it is done.
        refusing = false;
        await clean();
        list();
        await vi.waitFor(() => expect(host.textContent).toContain('Turer renset: 3.'));
        expect(host.textContent).not.toContain('Turer sjekket');
    });

    it('removes everything from the device only after its own confirmation', async () => {
        const harness = setupMap();
        await harness.store.putZone({
            id: 1,
            lat: START.lat,
            lon: START.lon,
            radius: 200,
            shift: { bearing: 0, fraction: 0.3 },
        });
        const screen = await settingsScreen(harness);

        await press(id(screen.host, 'map-remove-all'));
        expect(await harness.store.zones()).toHaveLength(1);
        expect(id(screen.host, 'map-remove-all-confirm')).not.toBeNull();
        // The web says what else goes: the favourites of this browser, not an account's.
        expect(screen.host.textContent).toContain(nb['map.settings.remove_all_favourites']);

        await press(id(screen.host, 'map-remove-all-confirm'));
        expect(await harness.store.zones()).toEqual([]);
    });

    it('removes what the tab remembers about the weather it asked for, too', async () => {
        // Cells that were looked at, some of them inside a hidden zone (`weather/memory.ts`).
        sessionStorage.setItem('turlink-weather', JSON.stringify({ zones: 'x', told: '6150,873', held: ['6150,873'] }));
        const forgot = vi.fn();
        window.addEventListener('turlink:forget-weather', forgot);
        const screen = await settingsScreen();

        await press(id(screen.host, 'map-remove-all'));
        expect(sessionStorage.getItem('turlink-weather')).not.toBeNull();
        await press(id(screen.host, 'map-remove-all-confirm'));
        // No cell is left: only that something had been asked (`weather/forget.ts`).
        expect(JSON.parse(sessionStorage.getItem('turlink-weather')!)).toEqual({ held: [], wiped: true });
        // A chip that is running is told to drop its own copy.
        expect(forgot).toHaveBeenCalledTimes(1);
        window.removeEventListener('turlink:forget-weather', forgot);
    });

    it('does not put a view back when leaving after removing everything', async () => {
        window.history.replaceState({}, '', '/kart#14/61.5/8.8&-huts');
        await mountScreen();
        unmountPages();
        window.history.replaceState({}, '', '/kart');
        const screen = await settingsScreen();
        expect(location.hash).toBe('#14/61.5/8.8&-huts');
        await press(id(screen.host, 'map-remove-all'));
        await press(id(screen.host, 'map-remove-all-confirm'));
        expect(sessionStorage.getItem('turlink-map-view')).toBeNull();
        window.dispatchEvent(new Event('pagehide'));
        expect(sessionStorage.getItem('turlink-map-view')).toBeNull();
    });
});

describe('the texts', () => {
    it('are in the page’s language: the English screen has no Bokmål on it', async () => {
        const screen = await mountScreen(setupMap(), { messages: en });
        const text = screen.host.textContent ?? '';
        const labels = [...screen.host.querySelectorAll('[aria-label]')].map((element) =>
            element.getAttribute('aria-label'),
        );
        expect(text).toContain('Record a trip');
        expect(labels).toContain('Map layers');
        expect(text).not.toContain('Ta opp tur');
    });

    it('never shows a key for want of a text', async () => {
        const harness = setupMap({ discovered: accountWith(3) });
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        const noKey = () => expect(screen.host.textContent).not.toMatch(/\b(map|nav|common)\.[a-z_]+(\.[a-z_]+)?\b/);
        for (const open of ['map-layers', 'map-menu']) await press(id(screen.host, open));
        noKey();
        await press(id(screen.host, 'map-menu-about'));
        noKey();
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        noKey();
        // Recording, paused, finishing and the discard question: every text of the walk's panes.
        screen.ctl.openPanel('none');
        await press(id(screen.host, 'map-record'));
        noKey();
        await press(id(screen.host, 'map-pause'));
        noKey();
        await press(id(screen.host, 'map-finish'));
        noKey();
        await press(id(screen.host, 'map-finish-discard'));
        noKey();
    });
});

// --- The account's trips on the map, the review, following and the heatmap ---------------------------------------------

/** A saved walk of an account on the device: `fixes` places 100 m apart going north, an hour long, answered by the server. */
async function savedWalk(
    harness: Harness,
    uuid: string,
    fixes = 6,
    extra: Partial<ReturnType<typeof tripRecord>> = {},
) {
    await harness.store.putTrip(
        tripRecord(uuid, accountWith(0).owner, {
            nextN: fixes,
            distanceM: (fixes - 1) * 100,
            runMs: 600_000,
            created: true,
            ...extra,
        }),
    );
    for (let n = 0; n < fixes; n++) {
        const fix = fixAt(n * 10, n * 100, 0, { ele: 100 + n * 5 });
        await harness.store.appendFix(uuid, { n, ...fix, hidden: false });
    }
}
const view = { west: 10, south: 60, east: 10.4, north: 60.2, zoom: 12 };
type Started = {
    onSettled: (view: { west: number; south: number; east: number; north: number; zoom: number }) => void;
    onMarker: (uuid: string) => void;
    onHeat: (ids: string[]) => void;
};
const started = () => map.started[0] as unknown as Started;
const serverGhost = (uuid: string, name: string | null = 'Fra serveren') => ({
    type: 'Feature',
    properties: { uuid, name, started_at_ms: T0 - 1000, distance_m: 900 },
    geometry: {
        type: 'MultiLineString',
        coordinates: [
            [
                [10.2, 60.1],
                [10.2, 60.108],
            ],
        ],
    },
});
const ghostsAnswer = (...features: unknown[]) => ({ status: 200, body: { type: 'FeatureCollection', features } });

describe('the ghosts and their footprints', () => {
    it('draws the account’s other trips under the live line with a marker named by the trip, and takes them away with My tracks', async () => {
        const harness = setupMap({ discovered: accountWith(0), settings: { tracks: true } });
        harness.api.lines = async () => ghostsAnswer(serverGhost('srv'));
        const screen = await mountScreen(harness);
        started().onSettled(view);
        await screen.ctl.trips.refresh();
        await settle();

        expect(map.markers.at(-1)).toEqual([{ uuid: 'srv', name: 'Fra serveren', lon: 10.2, lat: 60.1 }]);
        expect(JSON.stringify(map.tracks.at(-1))).toContain('60.108');
        // The line comes with its trip, so that a press on it can open the review (finding 13).
        expect(map.owners.at(-1)).toEqual(['srv']);

        await openLayers(screen.host);
        await press(id(screen.host, 'map-tracks'));
        expect(map.markers.at(-1)).toEqual([]);
        expect(map.tracks.at(-1)).toEqual([]);
    });

    it('asks the server for ghosts only for an account that has My tracks on', async () => {
        const asked: string[] = [];
        const guest = setupMap({ settings: { tracks: true } });
        guest.api.lines = async ({ bbox }) => (asked.push(bbox), ghostsAnswer());
        const guestScreen = await mountScreen(guest);
        started().onSettled(view);
        await guestScreen.ctl.trips.refresh();
        expect(asked).toEqual([]);
    });

    it('opens the review of a trip when its footprints are pressed', async () => {
        const harness = setupMap({ discovered: accountWith(0), settings: { tracks: true } });
        harness.api.lines = async () => ghostsAnswer(serverGhost('srv'));
        harness.api.trip = async () => ({
            status: 200,
            body: {
                trip: {
                    uuid: 'srv',
                    name: 'Fra serveren',
                    started_at_ms: T0,
                    ended_at_ms: T0 + 2_700_000,
                    utc_offset_s: -18_000,
                    totals: { distance_m: 900, ascent_m: 30, duration_s: 1800 },
                },
                track: { lon: [10.2, 10.2, 10.2], lat: [60.1, 60.104, 60.108], ele: [10, 20, 40], starts: [0] },
            },
        });
        const screen = await mountScreen(harness);
        started().onSettled(view);
        await screen.ctl.trips.refresh();
        await goFullScreen(screen.host);
        started().onMarker('srv');
        await settle();

        // Full screen would hide what the press opens: it ends.
        expect(immersive(screen.host)).toBe(false);
        expect(id(screen.host, 'map-review')!.closest('[inert]')).toBeNull();
        expect(id(screen.host, 'map-review-title')!.textContent).toBe('Fra serveren');
        expect(id(screen.host, 'map-review-date')!.textContent).toBe('18. des. 2026 · 05:00–05:45');
        expect(id(screen.host, 'map-review-distance')!.textContent).toBe('0,90\u00a0km');
        expect(id(screen.host, 'map-review-ascent')!.textContent).toBe('30\u00a0m');
        expect(id(screen.host, 'map-review-time')!.textContent).toBe('00:30:00');
        // The map got the trip's line and the dot at the handle's place; the map is framed on the line alone.
        expect(map.reviews.at(-1)!.line).not.toBeNull();
        expect(map.reviews.at(-1)!.dot).toEqual([10.2, 60.1]);
        expect(map.fits.at(-1)).toEqual(map.reviews.at(-1)!.line);
        // A trip of the server downloads from the server: a link, not the device's export.
        await press(id(screen.host, 'map-trip-menu-srv'));
        expect(id(screen.host, 'map-trip-gpx-srv')!.getAttribute('href')).toBe('/account/trips/srv/gpx');
    });

    describe("the trip menu's rows for sharing and for the trip's own page", () => {
        const serverTrip = {
            status: 200,
            body: {
                // The owner's own read says so (`access: "owner"`, `docs/app-api.md`); the owner's rows depend on it.
                trip: { uuid: 'srv', name: 'Fra serveren', started_at_ms: T0, ended_at_ms: T0 + 1, access: 'owner' },
                track: { lon: [10.2, 10.2, 10.2], lat: [60.1, 60.104, 60.108], ele: [10, 20, 40], starts: [0] },
            },
        };
        async function reviewServerTrip(messages?: Record<string, string>) {
            const harness = setupMap({ discovered: accountWith(0), settings: { tracks: true } });
            harness.api.lines = async () => ghostsAnswer(serverGhost('srv'));
            harness.api.trip = async () => serverTrip;
            const asked: string[] = [];
            harness.api.shares = async (uuid) => (asked.push(uuid), { status: 200, body: { shares: [] } });
            const screen = await mountScreen(harness, { messages });
            started().onSettled(view);
            await screen.ctl.trips.refresh();
            started().onMarker('srv');
            await settle();
            await press(id(screen.host, 'map-trip-menu-srv'));
            return { ...screen, asked };
        }

        it('opens the saved walk with its sharing choices, without fetching the sheet on the map', async () => {
            const { host, ctl, asked } = await reviewServerTrip();
            expect(id(host, 'map-trip-page-srv')!.getAttribute('href')).toBe('/turer/srv');
            expect(id(host, 'map-trip-share-srv')!.getAttribute('href')).toBe('/turer/srv#share');
            expect(ctl.state.sharing.uuid).toBeNull();
            expect(asked).toEqual([]);
        });

        it('says in the toast that the sheet could not be had, once for each time the page says so', async () => {
            const { host, ctl } = await reviewServerTrip();
            ctl.askShare('srv');
            expect(id(host, 'map-toast')).toBeNull();

            ctl.shareFailed();
            await settle();

            expect(id(host, 'map-toast')!.textContent).toBe(nb['map.trips.share_failed']);
            expect(ctl.state.sharing.uuid).toBeNull();
        });

        it("writes the page's address with the language's prefix", async () => {
            const { host } = await reviewServerTrip(en);

            expect(id(host, 'map-trip-page-srv')!.getAttribute('href')).toBe('/en/turer/srv');
        });

        it('has neither for a trip that exists on this device only: the server holds no page of it', async () => {
            const harness = setupMap({ discovered: accountWith(0) });
            await harness.store.putMeta('zone-offered', 'upload');
            await savedWalk(harness, 'w1', 6, { created: false });
            const screen = await mountScreen(harness);
            await press(id(screen.host, 'map-find'));
            await openMine(screen.host);
            await press(id(screen.host, 'map-trip-w1'));
            await press(id(screen.host, 'map-trip-menu-w1'));

            expect(id(screen.host, 'map-trip-gpx-w1')).not.toBeNull();
            expect(id(screen.host, 'map-trip-share-w1')).toBeNull();
            expect(id(screen.host, 'map-trip-page-w1')).toBeNull();
        });
    });
});

describe('the review', () => {
    async function openReview(extra = {}, walk: Partial<ReturnType<typeof tripRecord>> = {}) {
        const harness = setupMap({ discovered: accountWith(0), ...extra });
        await harness.store.putMeta('zone-offered', 'upload');
        await savedWalk(harness, 'w1', 6, walk);
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        await press(id(screen.host, 'map-trip-w1'));
        return { ...screen, harness };
    }

    it('takes the place of the actions and the position’s button, brings Fit, and Back to the map brings them back', async () => {
        const { host } = await openReview();
        expect(id(host, 'map-review')).not.toBeNull();
        expect(id(host, 'map-finder')).toBeNull();
        for (const gone of ['map-dock', 'map-locate']) expect(id(host, gone), gone).toBeNull();
        for (const kept of ['map-layers', 'map-zoom-in', 'map-zoom-out', 'map-3d', 'map-fit']) {
            expect(id(host, kept), kept).not.toBeNull();
        }
        // The foot of the map is the review's.
        expect(id(host, 'map-screen')!.classList.contains('has-pane')).toBe(true);
        map.asked.length = 0;
        await press(id(host, 'map-fit'));
        expect(map.asked).toEqual(['fit']);

        await press(id(host, 'map-review-close'));
        expect(id(host, 'map-review')).toBeNull();
        expect(id(host, 'map-fit')).toBeNull();
        expect(id(host, 'map-screen')!.classList.contains('has-pane')).toBe(false);
        for (const back of ['map-dock', 'map-locate']) expect(id(host, back), back).not.toBeNull();
    });

    it('keeps the playback controls in the card on a wide map, in the foot on a phone, and preserves playback across turns', async () => {
        let phone = false;
        const changes = new Set<() => void>();
        vi.stubGlobal('matchMedia', (query: string) => ({
            get matches() {
                return phone && query.startsWith('(max-width: 743.98px)');
            },
            addEventListener: (_: string, change: () => void) => changes.add(change),
            removeEventListener: (_: string, change: () => void) => changes.delete(change),
        }));
        const { host } = await openReview();
        await press(id(host, 'map-review-play'));
        for (const narrow of [false, true, false]) {
            phone = narrow;
            for (const change of changes) change();
            await settle();
            const place = host.querySelector(narrow ? '.map-foot' : '.map-review')!;
            expect(host.querySelectorAll('.map-review-controller')).toHaveLength(1);
            for (const part of ['profile', 'play', 'progress', 'follow', 'record']) {
                expect(place.contains(id(host, 'map-review-' + part)), part).toBe(true);
            }
            expect(id(host, 'map-review-play')!.dataset.state).toBe('playing');
        }
    });

    it('has the playback controls in the card on a phone’s map that is low too, where two panes would lie over each other', async () => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            // As in a window of 320 x 256: a laptop's at 400 %.
            matches: ['(max-height: 510px)', '(max-width: 599.98px)', '(max-height: 300px)'].some((low) =>
                query.includes(low),
            ),
            addEventListener: () => {},
            removeEventListener: () => {},
        }));
        const { host } = await openReview();
        expect(id(host, 'map-review')!.contains(id(host, 'map-review-play'))).toBe(true);
        expect(host.querySelectorAll('.map-review-controller')).toHaveLength(1);
    });

    it('waits out full screen with its panes out of reach, playing on, and is there again after it', async () => {
        const { host } = await openReview();
        await press(id(host, 'map-review-play'));
        await goFullScreen(host);
        for (const pane of ['map-review', 'map-review-controller'])
            expect(id(host, pane)!.closest('[inert]'), pane).not.toBeNull();
        expect(id(host, 'map-locate'), 'not in the review, in full screen either').toBeNull();
        expect(id(host, 'map-screen')!.classList.contains('has-pane')).toBe(false);
        expect(id(host, 'map-review-play')!.dataset.state).toBe('playing');

        await press(id(host, 'map-fullscreen'));
        for (const pane of ['map-review', 'map-review-controller'])
            expect(id(host, pane)!.closest('[inert]'), pane).toBeNull();
        expect(id(host, 'map-review-play')!.dataset.state).toBe('playing');
    });

    it('shows the trip’s numbers and its profile with a handle that is a slider', async () => {
        const { host } = await openReview();
        expect(id(host, 'map-review-title')!.textContent).toMatch(/des\./);
        expect(id(host, 'map-review-date')!.textContent).toBe('18. des. 2026 · 11:00–12:00');
        expect(id(host, 'map-review-distance')!.textContent).toBe('0,50\u00a0km');
        expect(id(host, 'map-review-time')!.textContent).toBe('00:10:00');
        const handle = id(host, 'map-review-handle') as unknown as HTMLInputElement;
        expect(handle.type).toBe('range');
        expect(accessibleName(handle)).toBe('Høydeprofil');
        expect(id(host, 'map-profile')!.dataset.state).toBe('drawn');
        expect(id(host, 'map-review-progress')!.textContent).toBe('0,00 / 0,50 km');
    });

    it('shows both dates for an overnight walk using the saved trim and the recorded offset', async () => {
        const { host } = await openReview(
            {},
            {
                endedAtMs: Date.UTC(2026, 11, 19, 1),
                cut: {
                    startedAtMs: Date.UTC(2026, 11, 18, 22, 45),
                    endedAtMs: Date.UTC(2026, 11, 18, 23, 30),
                },
            },
        );
        expect(id(host, 'map-review-date')!.textContent).toBe('18. des. 2026 23:45 – 19. des. 2026 00:30');
    });

    it('shows only the start without a recorded end', async () => {
        const { host } = await openReview({}, { endedAtMs: undefined });
        expect(id(host, 'map-review-date')!.textContent).toBe('18. des. 2026 · 11:00');
    });

    it('omits the date when the start is missing', async () => {
        const { host } = await openReview({}, { startedAtMs: 0 });
        expect(id(host, 'map-review-date')).toBeNull();
    });

    it('moves the dot and "1,20 / 2,96 km"-style progress with the handle, and play runs the whole trip and stops at the end', async () => {
        const { host } = await openReview();
        const handle = id(host, 'map-review-handle') as unknown as HTMLInputElement;
        handle.value = '500';
        handle.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        expect(id(host, 'map-review-progress')!.textContent).toBe('0,25 / 0,50 km');
        expect(handle.getAttribute('aria-valuetext')).toBe('0,25 / 0,50 km');
        const dot = map.reviews.at(-1)!.dot as [number, number];
        expect(dot[1]).toBeGreaterThan(60.1);

        vi.useFakeTimers();
        const play = id(host, 'map-review-play')!;
        expect(play.dataset.state).toBe('idle');
        play.click();
        await vi.advanceTimersByTimeAsync(1000);
        expect(play.dataset.state).toBe('playing');
        expect(accessibleName(play)).toBe('Stopp avspilling');
        await vi.advanceTimersByTimeAsync(31_000);
        expect(play.dataset.state).toBe('idle');
        expect(id(host, 'map-review-progress')!.textContent).toBe('0,50 / 0,50 km');
    });

    it('keeps the pencil out of a review that is still waiting for its upload', async () => {
        const { host } = await openReview();
        expect(id(host, 'map-review-edit')).toBeNull();
        expect(id(host, 'map-review')).not.toBeNull();
    });

    it('closes with Escape, one step at a time: the trip’s menu first, then the review', async () => {
        const { host, ctl } = await openReview();
        await press(id(host, 'map-trip-menu-w1'));
        expect(id(host, 'map-trip-gpx-w1')).not.toBeNull();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await settle();
        expect(id(host, 'map-trip-gpx-w1')).toBeNull();
        expect(id(host, 'map-review')).not.toBeNull();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await settle();
        expect(id(host, 'map-review')).toBeNull();
        expect(ctl.trips.state.review).toBeNull();
    });

    it('starts a recording from Record trip, and the review is gone', async () => {
        const { host, ctl } = await openReview();
        await press(id(host, 'map-review-record'));
        expect(ctl.state.recorder.phase).toBe('recording');
        expect(id(host, 'map-review')).toBeNull();
        expect(id(host, 'map-numbers')).not.toBeNull();
    });

    it('downloads the device’s own GPX from the trip’s menu', async () => {
        const { host, log } = await openReview();
        await press(id(host, 'map-trip-menu-w1'));
        await press(id(host, 'map-trip-gpx-w1'));
        expect(log.downloads).toHaveLength(1);
        expect(log.downloads[0]!.text).toContain('GPX');
    });

    it('keeps a failed rename on dismissal and forgets it on success', async () => {
        const { host, harness, ctl } = await openReview();
        const open = async () => {
            await press(id(host, 'map-trip-menu-w1'));
            await press(id(host, 'map-trip-rename-w1'));
            return host.querySelector<HTMLInputElement>('[data-testid="map-trip-rename-field"]')!;
        };
        const field = await open();
        field.value = '  Nytt navn  ';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        harness.api.rename = async () => ({ status: 500 });
        await press(id(host, 'map-trip-rename-save'));
        for (const way of ['close', 'backdrop', 'escape'] as const) {
            dismissDialog(host.querySelector('dialog[open]')!, way);
            await settle();
            // The entry that opened it went with the menu.
            expect(document.activeElement).toBe(id(host, 'map-trip-menu-w1'));
            expect((await open()).value).toBe('  Nytt navn  ');
        }
        dismissDialog(host.querySelector('dialog[open]')!, 'close');
        await settle();
        harness.api.rename = async () => ({ status: 200 });
        await ctl.trips.rename('w1', 'Endret');
        expect((await open()).value).toBe('  Nytt navn  ');
        expect(field.closest('dialog')!.textContent).toContain(nb['trip.page.draft_changed']);
        await press(id(host, 'map-trip-rename-save'));
        // The card updates before the rename dialog fades. Our own save is not a conflicting edit.
        expect(field.closest('dialog')!.textContent).not.toContain(nb['trip.page.draft_changed']);
        expect((await open()).value).toBe('Nytt navn');
    });

    it('renames a trip: the field has the name, an empty one cannot be saved, and the server is told', async () => {
        const { host, harness } = await openReview();
        const renamed: Array<[string, string]> = [];
        harness.api.rename = async (uuid, name) => (renamed.push([uuid, name]), { status: 200 });
        await press(id(host, 'map-trip-menu-w1'));
        await press(id(host, 'map-trip-rename-w1'));
        const field = id(host, 'map-trip-rename-field') as unknown as HTMLInputElement;
        expectNoAutofill(field);
        expect(field.value).toBe(id(host, 'map-review-title')!.textContent);
        field.value = '   ';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        expect((id(host, 'map-trip-rename-save') as unknown as HTMLButtonElement).disabled).toBe(true);
        field.value = 'Kveldstur';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        await press(id(host, 'map-trip-rename-save'));
        expect(renamed).toEqual([['w1', 'Kveldstur']]);
        expect(id(host, 'map-review-title')!.textContent).toBe('Kveldstur');
        expect(host.querySelector('dialog[open]')).toBeNull();
    });

    it('keeps a verified walk open and reports a storage failure when deletion aborts', async () => {
        const { host, harness } = await openReview();
        vi.spyOn(harness.store, 'enqueueDiscard').mockRejectedValueOnce(new Error('storage offline'));
        await press(id(host, 'map-trip-menu-w1'));
        await press(id(host, 'map-trip-delete-w1'));
        await press(id(host, 'map-trip-delete-yes'));
        expect(await harness.store.trip('w1')).toBeDefined();
        expect(id(host, 'map-review')).not.toBeNull();
        expect(host.textContent).toContain(nb['map.trips.delete_storage']);
        expect(host.textContent).not.toContain(nb['map.error.storage']);
        expect(host.textContent).not.toContain(nb['map.trips.delete_unverified']);
    });

    it('keeps the review and explains a deferred account delete offline', async () => {
        const { host, harness } = await openReview({
            discovered: { kind: 'offline', owner: accountWith(0).owner, me: null },
        });
        await press(id(host, 'map-trip-menu-w1'));
        await press(id(host, 'map-trip-delete-w1'));
        await press(id(host, 'map-trip-delete-yes'));
        expect(await harness.store.trip('w1')).toBeDefined();
        expect(id(host, 'map-review')).not.toBeNull();
        expect(host.textContent).toContain(nb['map.trips.delete_unverified']);
    });

    it('says the saved trip changed when its original is gone, and reads it afresh when it is opened again', async () => {
        const { host, harness, ctl } = await openReview();
        // Another tab removed the original this review was read from. The account still holds the trip.
        await harness.store.deleteTrip('w1');
        harness.api.trip = async () => ({
            status: 200,
            body: {
                trip: {
                    uuid: 'w1',
                    name: 'Fra serveren',
                    started_at_ms: T0,
                    ended_at_ms: T0 + 600_000,
                    access: 'owner',
                },
                track: { lon: [10, 10, 10], lat: [60, 60.001, 60.002], ele: [1, 2, 3], starts: [0] },
            },
        });
        await press(id(host, 'map-trip-menu-w1'));
        await press(id(host, 'map-trip-delete-w1'));
        await press(id(host, 'map-trip-delete-yes'));
        // The viewer is verified, so nothing asks them to verify, and no delete was queued for the account.
        expect(host.textContent).toContain(nb['map.trips.delete_changed']);
        expect(host.textContent).not.toContain(nb['map.trips.delete_unverified']);
        expect(await harness.store.meta('discards:' + accountWith(0).owner)).toBeUndefined();
        expect(id(host, 'map-review')).not.toBeNull();

        await press(id(host, 'map-review-close'));
        await ctl.trips.openReview('w1');
        await settle();
        expect(id(host, 'map-review-title')!.textContent).toBe('Fra serveren');
        expect(ctl.trips.state.review!.trip!.onDevice).toBe(false);
    });

    it('explains offline copies, asks before deletion and removes the trip from this device and the screen', async () => {
        const { host, harness, ctl } = await openReview();
        await press(id(host, 'map-trip-menu-w1'));
        await press(id(host, 'map-trip-delete-w1'));
        expect(id(host, 'map-trip-delete-confirm')!.textContent).toContain(nb['map.trips.delete_confirm']);
        expect(await harness.store.trip('w1')).toBeDefined();
        await press(id(host, 'map-trip-delete-yes'));
        expect(await harness.store.trip('w1')).toBeUndefined();
        expect(ctl.trips.state.review).toBeNull();
        expect(id(host, 'map-review')).toBeNull();
        expect(id(host, 'map-toast')!.textContent).toContain(nb['map.trips.deleted']);
    });

    it('says a trip that cannot be read, once, and closes', async () => {
        const harness = setupMap({ discovered: accountWith(0), settings: { tracks: true } });
        harness.api.lines = async () => ghostsAnswer(serverGhost('srv'));
        const screen = await mountScreen(harness);
        started().onSettled(view);
        await screen.ctl.trips.refresh();
        started().onMarker('srv');
        await settle();
        expect(id(screen.host, 'map-review')).toBeNull();
        expect(screen.host.textContent).toContain('Turen kunne ikke åpnes');
    });
});

/** A route the core has, of which it never says anything. */
const silentRoute = () => ({
    lengthM: 500,
    closed: false,
    aim: () => null,
    walked: () => [],
    fix: () => null,
    live: () => true,
    stop: vi.fn(),
});

describe('following', () => {
    const focused = () => (document.activeElement as HTMLElement | null)?.dataset.testid;
    /** A core that follows a scripted walk over 500 m: each fix answers the next of `steps`, and a goal is `goalM` away. */
    interface Step {
        endM?: number;
        off?: boolean;
        strayed?: boolean;
        returned?: boolean;
        awayM?: number;
        reached?: boolean;
    }
    function scripted(steps: Step[], goalM = 320) {
        let [at, now] = [0, null as Step | null];
        const stopped = vi.fn();
        const alive = vi.fn(() => true);
        let wanted: GoalChoice | null = null;
        const status = (): FollowStatus | null => {
            if (!now) return null;
            const { endM = 480, off = false, strayed = false, returned = false, awayM = 0, reached = false } = now;
            return {
                awayM,
                nearest: { lat: START.lat + 0.001, lon: START.lon },
                off,
                strayed,
                returned,
                toStartM: 500 - endM,
                toEndM: endM,
                goal: wanted && {
                    leftM: goalM,
                    atM: wanted === 'start' ? 0 : 500,
                    lat: START.lat + 0.004,
                    lon: START.lon,
                    forwards: true,
                    reached,
                },
                stretches: 0,
                offsetM: awayM,
                alongM: 500 - endM,
                offRoute: off,
                wentOff: strayed,
                backOn: returned,
                arrived: false,
                justArrived: false,
                leftM: endM,
            };
        };
        const aim = vi.fn((goal: GoalChoice | null) => ((wanted = goal), status()));
        return {
            stopped,
            alive,
            aim,
            follows: {
                follow: () => ({
                    lengthM: 500,
                    closed: false,
                    aim,
                    walked: () => [],
                    fix: () => {
                        now = steps[Math.min(at++, steps.length - 1)]!;
                        return status();
                    },
                    live: alive,
                    stop: stopped,
                }),
                distanceToLine: () => null,
                broken: () => !alive(),
            },
        };
    }

    async function follow(steps: Parameters<typeof scripted>[0]) {
        const script = scripted(steps);
        const harness = setupMap({ discovered: accountWith(0), follows: script.follows });
        await harness.store.putMeta('zone-offered', 'upload');
        await savedWalk(harness, 'w1');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        await press(id(screen.host, 'map-trip-w1'));
        await press(id(screen.host, 'map-review-follow'));
        const fix = async (seconds: number, metres = 0) => {
            harness.clock(seconds);
            harness.fix(fixAt(seconds, metres));
            await screen.ctl.recorder.idle();
            await settle();
        };
        return { ...screen, harness, script, fix };
    }
    /** What the two halves of the bar say. */
    const half = (host: HTMLElement, which: 'route' | 'walk') =>
        [...(id(host, `map-pair-${which}`)?.querySelectorAll('.map-half-name > span:not(.sr-only), strong') ?? [])].map(
            (part) => part.textContent!.replace(/\u00a0/g, ' ').trim(),
        );
    const routeSays = (host: HTMLElement) => half(host, 'route').at(-1) ?? null;

    it('leaves a private walk out of the tab’s saved view even after a pan', async () => {
        await follow([{ endM: 480 }]);
        map.started[0]!.onUserMove();
        window.dispatchEvent(new Event('pagehide'));
        expect(sessionStorage.getItem('turlink-map-view')).toBeNull();
    });

    it('has the route and Record trip in the bar, in the place of the actions, and nothing of it on the map', async () => {
        const { host, fix } = await follow([{ endM: 480 }, { endM: 300, off: true, awayM: 1234 }]);
        expect(id(host, 'map-review')).toBeNull();
        expect(id(host, 'map-pair')!.closest('.map-bar')).not.toBeNull();
        expect(id(host, 'map-dock')).toBeNull();
        expect(id(host, 'map-record')!.closest('[data-testid="map-pair"]')).not.toBeNull();
        expect(id(host, 'map-pair-walk')).toBeNull();
        // The tools stay where they are, and the way to the whole route is in its sheet.
        expect(id(host, 'map-screen')!.classList.contains('has-pane')).toBe(false);
        expect(id(host, 'map-fit')).toBeNull();
        expect(map.routes.at(-1)).not.toBeNull();
        expect(half(host, 'route')[1]).toBe(nb['map.status.waiting']);
        await fix(0);
        expect(routeSays(host)).toBe('På ruten');
        await fix(5);
        expect(routeSays(host)).toBe('1,2 km til ruten');
        expect(host.querySelector('.map-half-arrow')).not.toBeNull();
        expect(host.textContent).not.toMatch(/igjen/);
    });

    it('has the walk beside the route once one is recorded, with its own numbers, and stopping the route leaves it be', async () => {
        const { host, ctl, fix } = await follow([{ endM: 480 }, { endM: 300, off: true, awayM: 90 }]);
        await press(id(host, 'map-record'));
        expect(ctl.state.recorder.phase).toBe('recording');
        expect(id(host, 'map-controller')).toBeNull();
        expect(id(host, 'map-browser-note')).toBeNull();
        await fix(0);
        await fix(60, 80);
        // They are walking: how far the route is from them, not how far they have to it.
        expect(routeSays(host)).toBe('90 m fra ruten');
        const [name, numbers] = half(host, 'walk');
        expect(name).toBe('Min tur');
        expect(numbers).toMatch(/^\d+:\d\d:\d\d · 0,08 km$/);

        await press(id(host, 'map-pair-route'));
        await press(id(host, 'map-follow-stop'));
        expect(ctl.trips.state.follow).toBeNull();
        expect(ctl.state.recorder.phase).toBe('recording');
        expect(id(host, 'map-pair')).toBeNull();
        // The walk has its own bar again, with the same walk in it.
        expect(id(host, 'map-distance')!.textContent).toBe('0,08\u00a0km');
        expect(focused()).toBe('map-pause');
    });

    it('lets Record trip ease out of the place the walk’s half comes into, out of reach meanwhile', async () => {
        const { host, fix } = await follow([{ endM: 480 }]);
        const button = id(host, 'map-record')!;
        const motion = easing();
        try {
            await press(button);
            await fix(0);
            expect([button.isConnected, button.hasAttribute('inert')]).toEqual([true, true]);
            // One of each for whoever looks for it: the one on its way out is not Record trip any more.
            expect(id(host, 'map-record')).toBeNull();
            expect(id(host, 'map-pair-walk')!.hasAttribute('inert')).toBe(false);
            await motion.end();
            expect(button.isConnected).toBe(false);
        } finally {
            motion.stop();
        }
    });

    it('opens and closes a half’s sheet by the same press, one at a time, and closes it on Escape', async () => {
        const { host, fix } = await follow([{ endM: 480 }]);
        await press(id(host, 'map-record'));
        await fix(0);
        const open = () => ['route', 'walk'].map((which) => id(host, `map-${which}-sheet`) !== null);
        const pressed = () => ['route', 'walk'].map((which) => id(host, `map-pair-${which}`)!.ariaExpanded);
        expect(open()).toEqual([false, false]);
        await press(id(host, 'map-pair-route'));
        expect([open(), pressed()]).toEqual([
            [true, false],
            ['true', 'false'],
        ]);
        await press(id(host, 'map-pair-walk'));
        expect(open()).toEqual([false, true]);
        await press(id(host, 'map-pair-walk'));
        expect(open()).toEqual([false, false]);
        await press(id(host, 'map-pair-route'));
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
        await settle();
        expect(open()).toEqual([false, false]);
        expect(focused()).toBe('map-pair-route');
    });

    it('closes the route’s sheet when another route takes its place, since it may have other rows', async () => {
        const { host, ctl } = await follow([{ endM: 480 }]);
        await press(id(host, 'map-pair-route'));
        ctl.trips.tellFollow(true);
        await settle();
        expect(id(host, 'map-route-sheet')).not.toBeNull();
        expect(await ctl.trips.startFollow('w1')).toBe(true);
        await settle();
        expect(id(host, 'map-route-sheet')).toBeNull();
        expect(id(host, 'map-pair-route')!.ariaExpanded).toBe('false');
    });

    it('gives the finish its own slider stop and lets the keyboard pick a goal on a short route', async () => {
        const { host, ctl, script } = await follow([{ endM: 480 }]);
        await press(id(host, 'map-pair-route'));
        const slider = id(host, 'map-goal-along') as HTMLInputElement;
        for (const lengthM of [1230, 80]) {
            const current = ctl.trips.state.follow!;
            ctl.trips.state.follow = { ...current, way: { ...current.way!, lengthM } };
            if (current.goal) ctl.trips.aimFollow(null);
            await settle();
            await press(id(host, 'map-goal-end'));
            expect(slider.valueAsNumber).toBe(Number(slider.max));
            expect(slider.valueAsNumber).toBeGreaterThan(1);
            slider.valueAsNumber--;
            slider.dispatchEvent(new Event('input'));
            await settle();
            expect(script.aim).toHaveBeenLastCalledWith(expect.objectContaining({ lat: expect.any(Number) }));
        }
    });

    it('says in the route’s sheet how far each end is, takes one for a goal, and lets it go by the same press', async () => {
        const { host, fix, script } = await follow([{ endM: 480 }]);
        await fix(0);
        await press(id(host, 'map-pair-route'));
        const said = (testid: string) => id(host, testid)!.textContent!.replace(/\u00a0/g, ' ');
        expect([said('map-goal-start'), said('map-goal-end')]).toEqual(['20 mTil start', '480 mTil slutt']);
        const tells = () => id(host, 'map-follow-tell')!.ariaChecked;
        const pressed = () => ['start', 'end'].map((end) => id(host, `map-goal-${end}`)!.ariaPressed);
        expect([tells(), pressed(), id(host, 'map-goal-clear')]).toEqual(['false', ['false', 'false'], null]);

        await press(id(host, 'map-goal-end'));
        expect(script.aim).toHaveBeenLastCalledWith('end');
        // Whoever has a goal is told when they leave the route, and the bar says how far the goal is.
        expect([tells(), pressed()]).toEqual(['true', ['false', 'true']]);
        expect(half(host, 'route')).toEqual(['På ruten', '320 m til slutt']);
        expect(map.walked.at(-1)![1]).toEqual([START.lon, START.lat + 0.004]);
        expect((map.courses.at(-1)![1] as { marks: Array<{ text: string }> }).marks.map(({ text }) => text)).toEqual([
            nb['map.follow.goal'],
        ]);
        await press(id(host, 'map-goal-start'));
        expect(half(host, 'route')[1]).toBe('320 m til start');

        await press(id(host, 'map-goal-start'));
        expect(script.aim).toHaveBeenLastCalledWith(null);
        expect([tells(), pressed()]).toEqual(['false', ['false', 'false']]);
        expect(routeSays(host)).toBe('På ruten');
        expect(map.walked.at(-1)![1]).toBeNull();
    });

    it('takes a press on the route on the map for a goal only while the route’s sheet is open', async () => {
        const { host, fix, script } = await follow([{ endM: 480 }]);
        await fix(0);
        const { followedPressable, onFollowed } = map.started.at(-1) as unknown as {
            followedPressable: () => boolean;
            onFollowed: (place: { lat: number; lon: number }, again: boolean) => void;
        };
        expect(followedPressable()).toBe(false);
        await press(id(host, 'map-pair-route'));
        expect(followedPressable()).toBe(true);
        onFollowed({ lat: 60, lon: 10 }, false);
        await settle();
        expect(script.aim).toHaveBeenLastCalledWith({ lat: 60, lon: 10 });
        expect(half(host, 'route')).toEqual(['På ruten', '320 m til målet']);
        expect(id(host, 'map-route-sheet')!.textContent).toContain(nb['map.follow.goal_point']);
        onFollowed({ lat: 60, lon: 10 }, true);
        await settle();
        expect(script.aim).toHaveBeenLastCalledWith(null);
        await press(id(host, 'map-pair-route'));
        expect(followedPressable()).toBe(false);
    });

    it('shows the whole route on the map from its sheet, which closes for it', async () => {
        const { host, ctl } = await follow([{ endM: 480 }]);
        await press(id(host, 'map-pair-route'));
        await press(id(host, 'map-follow-whole'));
        expect(map.fits.at(-1)).toEqual(ctl.trips.state.follow!.segments);
        expect(id(host, 'map-route-sheet')).toBeNull();
    });

    it('has the walk’s whole account in its sheet, with Pause and Finish, whatever the route says', async () => {
        const { host, ctl, fix } = await follow([{ endM: 480, off: true, awayM: 700 }]);
        await press(id(host, 'map-record'));
        await fix(0);
        await fix(60, 80);
        await press(id(host, 'map-pair-walk'));
        const sheet = id(host, 'map-walk-sheet')!;
        expect(id(host, 'map-distance')!.closest('[data-testid="map-walk-sheet"]')).toBe(sheet);
        expect(id(host, 'map-distance')!.textContent).toBe('0,08\u00a0km');
        // That the page has to stay open is said here, and not over the map.
        expect(id(host, 'map-browser-note')!.closest('[data-testid="map-walk-sheet"]')).toBe(sheet);
        expect(sheet.textContent).not.toContain('ruten');
        await press(id(host, 'map-pause'));
        expect(ctl.state.recorder.phase).toBe('paused');
        expect(half(host, 'walk')[0]).toBe('På pause');
        await press(id(host, 'map-pause'));
        expect(ctl.state.recorder.phase).toBe('recording');
        await press(id(host, 'map-finish'));
        expect(id(host, 'map-finish-dialog')).not.toBeNull();
        expect(ctl.trips.state.follow).not.toBeNull();
    });

    describe('on a phone', () => {
        beforeEach(() => {
            vi.stubGlobal('matchMedia', (query: string) => ({
                matches: query.startsWith('(max-width: 743.98px)'),
                addEventListener: () => {},
                removeEventListener: () => {},
            }));
        });
        afterEach(() => vi.unstubAllGlobals());

        it('gives the map the navbar’s place, and leaves the menu, My position and the layers on it', async () => {
            const { host } = await follow([{ endM: 480 }]);
            expect(id(host, 'map-screen')!.classList.contains('bare')).toBe(true);
            expect(id(host, 'map-header')!.hasAttribute('inert')).toBe(true);
            expect(id(host, 'map-menu')!.closest('[inert]')).toBeNull();
            const tools = [...id(host, 'map-tools')!.querySelectorAll('button')].map((tool) => tool.dataset.testid);
            expect(tools).toEqual(['map-locate', 'map-layers']);
            await press(id(host, 'map-layers'));
            for (const moved of ['map-3d', 'map-view-share', 'map-fullscreen'])
                expect(id(host, moved)!.closest('[data-testid="map-layers-menu"]'), moved).not.toBeNull();
            await press(id(host, 'map-menu'));
            await press(id(host, 'map-friends'));
            expect(id(host, 'map-friends')).toBeDefined();
        });

        it('speaks the full count on both the compact menu and its Friends row', async () => {
            const { host, ctl } = await follow([{ endM: 480 }]);
            if (ctl.state.account.kind !== 'account') throw new Error('expected an account');
            ctl.state.account.me.badges.friend_requests = 12;
            await settle();
            expect(accessibleName(id(host, 'map-menu')!)).toBe('Åpne meny, 12 venter');
            await press(id(host, 'map-menu'));
            expect(accessibleName(id(host, 'map-friends')!)).toBe('Venner, 12 venter');
        });

        it('opens a sheet in the place of the finder, and the finder from it by About the trip', async () => {
            const { host, ctl } = await follow([{ endM: 480 }]);
            await press(id(host, 'map-pair-route'));
            expect(id(host, 'map-screen')!.classList.contains('sheeted')).toBe(true);
            ctl.openPanel('finder');
            await settle();
            expect(id(host, 'map-route-sheet')).toBeNull();
            expect(id(host, 'map-screen')!.classList.contains('sheeted')).toBe(false);
        });
    });

    it('takes the bar and the line away and says so when the core has broken down', async () => {
        const { host, harness, script } = await follow([{ endM: 480 }]);
        harness.fix(fixAt(0, 0));
        await settle();
        script.alive.mockReturnValue(false);
        harness.fix(fixAt(5, 100));
        await settle();
        expect(id(host, 'map-pair')).toBeNull();
        expect(map.routes.at(-1)).toBeNull();
        expect(id(host, 'map-toast')!.textContent).toBe(nb['map.follow.lost']);
    });

    /** A route is followed in an instance of the module that has broken down; `next` is what the page gets after it. */
    async function brokenDown(next: Partial<ReturnType<typeof scripted>['follows']> = {}) {
        const [first, second] = [scripted([{ endM: 480 }]), scripted([{ endM: 470, off: true, awayM: 60 }])];
        const instances = [first.follows, { ...second.follows, ...next }];
        const harness = setupMap({ discovered: accountWith(0), follows: () => instances.shift()! });
        await harness.store.putMeta('zone-offered', 'upload');
        await savedWalk(harness, 'w1');
        const screen = await mountScreen(harness);
        const openAndFollow = async () => {
            await harness.ctl.trips.openReview('w1');
            await settle();
            await press(id(screen.host, 'map-review-follow'));
        };
        await openAndFollow();
        harness.fix(fixAt(0, 0));
        await settle();
        expect(routeSays(screen.host)).toBe('På ruten');
        first.alive.mockReturnValue(false);
        return { ...screen, harness, openAndFollow };
    }

    it('follows a route that is opened again after the core has broken down, as the words say', async () => {
        const { host, harness, openAndFollow } = await brokenDown();
        harness.fix(fixAt(5, 100));
        await settle();
        expect(id(host, 'map-toast')!.textContent).toBe(nb['map.follow.lost']);
        await openAndFollow();
        expect(routeSays(host)).toBe('60 m til ruten');
    });

    it('says that the route is lost also where a start that comes to nothing is what finds it out', async () => {
        const { host, openAndFollow } = await brokenDown({ follow: () => null as never });
        await openAndFollow();
        expect(id(host, 'map-pair')).toBeNull();
        expect(id(host, 'map-toast')!.textContent).toBe(nb['map.follow.lost']);
    });

    /** Follows a public outing whose start is where the device's first fix is. */
    async function followOuting(ctl: ReturnType<typeof setupMap>['ctl'], facts?: FollowFacts) {
        const line: Array<Array<[number, number]>> = [
            [
                [START.lon, START.lat],
                [START.lon, START.lat + 0.01],
            ],
        ];
        const outing = {
            id: 'o1',
            revision: '7',
            name: 'Turen over fjellet',
            facts,
            start: line[0]![0]!,
            marks: [{ at: line[0]![0]!, text: 'Start' }],
            credit: '© Kartverket',
            line,
            segments: line,
        };
        const started = ctl.trips.startFollowOuting(
            async () => outing,
            () => true,
        );
        expect(await started).toBe('followed');
        await settle();
        return outing;
    }

    it('says of a route nobody has come to how far it is, and warns of nothing', async () => {
        const harness = setupMap({
            follows: scripted([{ off: true, awayM: 1500 }, { off: true, awayM: 304 }, {}]).follows,
        });
        const { host, ctl } = await mountScreen(harness);
        await followOuting(ctl);
        const said = [];
        for (const at of [0, 1, 2]) {
            harness.fix(fixAt(at, 0));
            await settle();
            said.push(routeSays(host));
        }
        expect(said).toEqual(['1,5 km til ruten', '300 m til ruten', 'På ruten']);
        expect(id(host, 'map-toast')).toBeNull();
    });

    it('opens the panel of the followed outing by About the trip, and not while a walk is recorded', async () => {
        const harness = setupMap({ follows: scripted([{}]).follows });
        await harness.store.putMeta('zone-offered', 'device');
        const { host, ctl } = await mountScreen(harness);
        await followOuting(ctl);
        await press(id(host, 'map-pair-route'));
        await press(id(host, 'map-follow-about'));
        expect(ctl.state.panel).toBe('finder');
        expect(id(host, 'map-route-sheet')).toBeNull();
        ctl.openPanel('none');
        await settle();
        await press(id(host, 'map-record'));
        expect(ctl.state.recorder.phase).toBe('recording');
        await press(id(host, 'map-pair-route'));
        // Nothing is asked of the catalogue on a walk (R39).
        expect(id(host, 'map-follow-about')).toBeNull();
    });

    it.each([false, true])('offers photos only for an account walk (on server: %s)', async (created) => {
        const harness = setupMap({
            discovered: accountWith(0),
            settings: { upload: 'never' },
            follows: scripted([{}]).follows,
        });
        await savedWalk(harness, 'w1', 6, { created });
        const { host, ctl } = await mountScreen(harness);
        expect(await ctl.trips.startFollow('w1')).toBe(true);
        await settle();
        await press(id(host, 'map-pair-route'));
        await press(id(host, 'map-follow-name'));
        await vi.dynamicImportSettled();
        expect(id(host, 'map-follow-details')).not.toBeNull();
        expect(!!id(host, 'open-route-photos')).toBe(created);
    });

    it('keeps the map usable while inspecting a followed public route and returns to its sheet on Escape', async () => {
        const harness = setupMap({ follows: scripted([{}]).follows });
        const { host, ctl } = await mountScreen(harness);
        await followOuting(ctl, {
            byline: 'Northwalker',
            description: 'Follow the river.',
            places: [{ label: 'Bridge', note: 'Open daily' }],
            profile: [
                [0, 20],
                [400, 60],
                [1100, 18],
            ],
        });
        await press(id(host, 'map-pair-route'));
        await press(id(host, 'map-follow-name'));
        const panel = id(host, 'map-follow-details')!;
        expect(panel.closest('dialog')).toBeNull();
        expect(panel.tagName).toBe('ASIDE');
        expect(panel.textContent).toContain('Northwalker');
        expect(panel.textContent).toContain('Follow the river.');
        expect(panel.textContent).toContain('Bridge');
        expect(panel.textContent).toContain('Open daily');
        expect(id(host, 'map-canvas')!.closest('[inert]')).toBeNull();
        expect(ctl.state.panel).toBe('none');
        await vi.waitFor(() => expect(id(panel, 'route-profile-handle')).not.toBeNull());
        id(panel, 'route-profile-handle')!.focus();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
        await settle();
        expect(id(host, 'map-follow-details')).toBeNull();
        expect(document.activeElement).toBe(id(host, 'map-follow-name'));
        expect(ctl.trips.state.follow?.uuid).toBe('o1');
        await press(id(host, 'map-follow-name'));
        await press(id(host, 'map-follow-details-close'));
        expect(document.activeElement).toBe(id(host, 'map-follow-name'));
        expect(ctl.trips.state.follow?.uuid).toBe('o1');
    });

    it('says when there is no position, before anything of the route', async () => {
        const { host, harness, fix } = await follow([{}, { off: true, awayM: 80 }]);
        harness.unavailable();
        await settle();
        expect(routeSays(host)).toBe('Ingen posisjon nå');
        await fix(0);
        expect(routeSays(host)).toBe('På ruten');
        harness.unavailable();
        await settle();
        expect(routeSays(host)).toBe('Ingen posisjon nå');
        await fix(1);
        expect(routeSays(host)).toBe('80 m til ruten');
        harness.denied();
        await settle();
        expect(routeSays(host)).toBe('Ingen posisjon nå');
    });

    /** Whether the bar is out. */
    const out = (host: HTMLElement) => id(host, 'map-pair')!.closest('[inert]') !== null;

    it('is out in full screen, and comes in by itself for whoever has asked to be told (R38)', async () => {
        const steps = [{}, { off: true, strayed: true, awayM: 80 }, { returned: true }];
        for (const asked of [false, true]) {
            const { host, ctl, harness, fix } = await follow(steps);
            ctl.trips.tellFollow(asked);
            await fix(0);
            await goFullScreen(host);
            const states = [out(host)];
            for (const at of [1, 2]) {
                await fix(at);
                states.push(out(host));
                expect(immersive(host)).toBe(true);
            }
            harness.unavailable();
            await settle();
            expect([...states, out(host)]).toEqual([true, !asked, true, !asked]);
        }
    });

    it('says that a public outing went with the account that changed, over the account’s own clearing of the toast', async () => {
        const harness = setupMap({ discovered: accountWith(0), follows: scripted([{ endM: 480 }]).follows });
        const { host, ctl } = await mountScreen(harness);
        const outing = await followOuting(ctl);
        expect(id(host, 'map-pair')!.textContent).toContain('Turen over fjellet');
        // The map draws its ends and whose data it is, for as long as it is followed, and nothing of it again for a fix. No arrows:
        // it can be walked either way, and there is no goal.
        expect(map.courses.at(-1)).toEqual([
            'follow',
            { way: outing.segments, arrows: [], marks: outing.marks, credit: '© Kartverket' },
        ]);
        const drawn = map.courses.length;
        harness.fix(fixAt(0, 0));
        await settle();
        expect(map.courses).toHaveLength(drawn);
        await ctl.accountFound({ kind: 'guest', owner: 'guest' });
        await settle();
        expect(map.courses.at(-1)).toEqual(['follow', null]);
        expect(id(host, 'map-pair')).toBeNull();
        expect(id(host, 'map-toast')!.textContent).toBe(nb['map.follow.lost']);
    });

    const nobody: Discovered = { kind: 'guest', owner: 'guest' };
    const someoneElse = { ...accountWith(0), owner: 'a8' } as Discovered;
    it.each<[string, Discovered, (harness: ReturnType<typeof setupMap>) => Promise<void>]>([
        ['another tab signs out', nobody, (h) => (h.remember(null), h.ctl.accountChanged())],
        ['another tab signs in as someone else', someoneElse, (h) => (h.remember(8), h.ctl.accountChanged())],
        ['the server says that it is another’s', nobody, (h) => h.ctl.accountMismatch()],
    ])('goes on saying that the outing is lost through both steps of a change, when %s', async (_, found, change) => {
        // The page lets go of the account at once, and hears whose it is now a moment later.
        const rediscover = vi.fn(async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return found;
        });
        const follows = scripted([{ endM: 480 }]).follows;
        const harness = setupMap({ discovered: accountWith(0), follows, rediscover });
        const { host, ctl } = await mountScreen(harness);
        await followOuting(ctl);
        await change(harness);
        await vi.waitFor(() => expect(ctl.state.account.kind).toBe(found.kind));
        expect(rediscover).toHaveBeenCalledTimes(1);
        await settle();
        expect(ctl.trips.state.follow).toBeNull();
        expect(id(host, 'map-toast')?.textContent).toBe(nb['map.follow.lost']);
    });

    it.each<[string, (harness: ReturnType<typeof setupMap>) => Promise<void>]>([
        ['another tab signs out', (h) => (h.remember(null), h.ctl.accountChanged())],
        ['the server says that the session is another’s', (h) => h.ctl.accountMismatch()],
    ])('leaves nothing of the account to fade on the map when %s', async (_, change) => {
        const harness = setupMap({ discovered: accountWith(0) });
        await savedWalk(harness, 'w1');
        const { ctl } = await mountScreen(harness);
        await ctl.trips.openReview('w1');
        await settle();
        expect(map.tracks.at(-1)).not.toEqual([]);
        expect(map.reviews.at(-1)!.line).not.toBeNull();
        map.cuts.length = 0;
        await change(harness);
        await settle();
        // The map was told after it had been emptied: before that there is nothing on its way out to take away.
        expect(map.cuts.at(-1)).toEqual([[], [], { line: null, dot: null }, null]);
    });

    it('says nothing of a start that Stop called off', async () => {
        const { host, ctl } = await follow([{ endM: 480 }]);
        await ctl.trips.openReview('w1');
        await settle();
        id(host, 'map-review-follow')!.click();
        ctl.trips.stopFollow();
        await settle();
        expect(ctl.trips.state.follow).toBeNull();
        expect(id(host, 'map-toast')).toBeNull();
    });

    it('says and buzzes when they leave the route and come back only for whoever has asked to be told (R27)', async () => {
        const steps = [{}, { off: true, strayed: true, awayM: 80 }, { off: true, awayM: 90 }, { returned: true }];
        for (const asked of [false, true]) {
            const buzz = vi.fn();
            Object.defineProperty(navigator, 'vibrate', { value: buzz, configurable: true });
            const { host, fix } = await follow(steps);
            await fix(0);
            if (asked) {
                await press(id(host, 'map-pair-route'));
                await press(id(host, 'map-follow-tell'));
            }
            const said = [];
            for (const at of [1, 2, 3]) {
                await fix(at);
                const toast = host.querySelector('.map-toast-region .app-toast');
                said.push([buzz.mock.calls.length, toast?.textContent ?? null]);
            }
            const [off, back] = [nb['map.follow.off_route'], nb['map.follow.back_on_route']];
            expect(said).toEqual(asked ? [[1, off], [1, off], [2, back]] : [[0, null], [0, null], [0, null]]); // prettier-ignore
            Reflect.deleteProperty(navigator, 'vibrate');
        }
    });

    /** What is heard of the map and not shown on it. */
    const heard = (host: HTMLElement) => id(host, 'map-heard')!.textContent!.trim();

    it('takes the goal away where it is reached, and with it what it had turned on', async () => {
        const { host, ctl, fix } = await follow([{}, { reached: true }]);
        await fix(0);
        ctl.trips.aimFollow('end');
        await settle();
        expect(routeSays(host)).toBe('320 m til slutt');
        await fix(1);
        expect(routeSays(host)).toBe('På ruten');
        expect(ctl.trips.state.follow).toMatchObject({ goal: null, tell: false, reached: 1 });
        // Who sees the map sees that the goal is gone from it. It is heard once, and nothing more is shown.
        expect(heard(host)).toBe(nb['map.follow.reached']);
        expect(id(host, 'map-toast')).toBeNull();
        ctl.trips.aimFollow('end');
        await settle();
        expect(heard(host)).toBe('');
    });

    it('says once that the position is lost while it follows without recording, and that it is back', async () => {
        const { host, ctl, fix } = await follow([{}]);
        await fix(0);
        expect(heard(host)).toBe('');
        ctl.state.positionLost = true;
        await settle();
        expect(heard(host)).toBe(nb['map.note.no_position']);
        expect(routeSays(host)).toBe(nb['map.follow.no_position']);
        await fix(1);
        expect(heard(host)).toBe(nb['map.note.position_back']);

        // Refused: its own note says so, and how to allow it.
        Object.assign(ctl.state, { positionLost: true, permission: 'denied' });
        await settle();
        expect(heard(host)).toBe('');
    });

    it('goes with the route by Stop following, and the actions have their place again with the focus', async () => {
        const { host, script, fix } = await follow([{}]);
        await fix(0);
        await press(id(host, 'map-pair-route'));
        await press(id(host, 'map-follow-stop'));
        expect(script.stopped).toHaveBeenCalled();
        expect([id(host, 'map-pair'), id(host, 'map-route-sheet')]).toEqual([null, null]);
        expect(map.routes.at(-1)).toBeNull();
        expect(map.courses.at(-1)).toEqual(['follow', null]);
        expect(id(host, 'map-dock')).not.toBeNull();
        expect(focused()).toBe('map-find');
    });

    describe('"Walk the same trip" of a shared page: the address /map#walk={code}', () => {
        const CODE = 'ExampleCode0000000000x';
        const route = {
            status: 200,
            body: {
                trip: { uuid: 'u', name: 'Rute fra Ola', started_at_ms: 0 },
                track: { count: 2, t: [0, 1], lat: [60, 60.001], lon: [10, 10], ele: [null, null], starts: [] },
            },
        };

        it('follows the cut route of the code at once, with no account, and takes the code out of the address', async () => {
            const script = scripted([{ endM: 480 }]);
            const harness = setupMap({ follows: script.follows });
            const asked: string[] = [];
            harness.api.shared = async (code) => (asked.push(code), route);
            window.history.replaceState({}, '', `/kart#walk=${CODE}`);

            const screen = await mountScreen(harness);

            expect(asked).toEqual([CODE]);
            expect(id(screen.host, 'map-pair')).not.toBeNull();
            expect(screen.host.textContent).toContain('Rute fra Ola');
            // A reload must not start the route again: the code is taken out of the address, in place (no new history entry).
            expect(inertia.visits.map((visit) => visit.url)).toEqual(['/kart']);
            map.started[0]!.onUserMove();
            window.dispatchEvent(new Event('pagehide'));
            expect(sessionStorage.getItem('turlink-map-view')).toBeNull();
        });

        it('says it could not follow a code that reads nothing, shows no bar, and still takes the code out of the address', async () => {
            const harness = setupMap({});
            harness.api.shared = async () => ({ status: 404 });
            window.history.replaceState({}, '', `/kart#walk=${CODE}`);

            const screen = await mountScreen(harness);

            expect(screen.host.textContent).toContain('Ruten kunne ikke følges');
            expect(id(screen.host, 'map-pair')).toBeNull();
            expect(inertia.visits.map((visit) => visit.url)).toEqual(['/kart']);
        });

        it('says nothing of a code whose route was called off while it was on its way', async () => {
            const harness = setupMap({ follows: scripted([{ endM: 480 }]).follows });
            let answer: (reply: typeof route) => void = () => {};
            harness.api.shared = () => new Promise((done) => (answer = done));
            window.history.replaceState({}, '', `/kart#walk=${CODE}`);
            const screen = await mountScreen(harness);
            screen.ctl.trips.stopFollow();
            answer(route);
            await settle();
            expect(id(screen.host, 'map-pair')).toBeNull();
            expect(id(screen.host, 'map-toast')).toBeNull();
        });

        /** The page shown again, as a visitor coming back to the tab: what is due is asked at once. */
        const shownAgain = async () => {
            document.dispatchEvent(new Event('visibilitychange'));
            await settle();
        };

        it('ends the route and says so when the link is withdrawn while it is followed', async () => {
            const harness = setupMap({ follows: scripted([{ endM: 480 }]).follows });
            harness.api.shared = async () => route;
            window.history.replaceState({}, '', `/kart#walk=${CODE}`);
            let status = 204;
            const send = vi.fn(async () => new Response(null, { status }));
            vi.stubGlobal('fetch', send);
            const screen = await mountScreen(harness);

            await shownAgain();
            expect(send).toHaveBeenCalledWith(`/api/shared/${CODE}/status`, expect.anything());
            expect(id(screen.host, 'map-pair')).not.toBeNull();
            for (status of [500, 429]) await shownAgain();
            expect(id(screen.host, 'map-pair')).not.toBeNull();
            expect(screen.host.textContent).not.toContain('Ruten kunne ikke følges');

            await press(id(screen.host, 'map-pair-route'));
            await press(id(screen.host, 'map-follow-name'));
            expect(id(screen.host, 'map-follow-details')!.textContent).toContain(nb['map.follow.no_profile']);
            expect(id(screen.host, 'map-follow-details')!.textContent).not.toContain(CODE);
            status = 404;
            await shownAgain();
            expect(id(screen.host, 'map-follow-details')).toBeNull();
            expect(id(screen.host, 'map-pair')).toBeNull();
            expect(map.routes.at(-1)).toBeNull();
            expect(screen.host.textContent).toContain('Ruten kunne ikke følges');
            expect(screen.host.textContent).not.toContain('Rute fra Ola');
            await shownAgain();
            expect(send).toHaveBeenCalledTimes(4);
        });

        it('asks nothing about the link while a walk is recorded or paused, and asks again when it is over', async () => {
            const harness = setupMap({ follows: scripted([{ endM: 480 }]).follows });
            await harness.store.putMeta('zone-offered', 'upload');
            harness.api.shared = async () => route;
            window.history.replaceState({}, '', `/kart#walk=${CODE}`);
            const send = vi.fn(async () => new Response(null, { status: 404 }));
            vi.stubGlobal('fetch', send);
            const screen = await mountScreen(harness);

            await press(id(screen.host, 'map-record'));
            expect(harness.ctl.state.recorder.phase).toBe('recording');
            await shownAgain();
            await harness.ctl.pressPause();
            expect(harness.ctl.state.recorder.phase).toBe('paused');
            await shownAgain();
            expect(send).not.toHaveBeenCalled();
            expect(id(screen.host, 'map-pair')).not.toBeNull();

            await harness.ctl.stop();
            await shownAgain();
            expect(send).toHaveBeenCalledTimes(1);
            expect(id(screen.host, 'map-pair')).toBeNull();
        });

        it('asks nothing for an address that holds no code, and leaves #find as it is', async () => {
            const harness = setupMap({ discovered: accountWith(0) });
            const asked: string[] = [];
            harness.api.shared = async (code) => (asked.push(code), route);
            for (const hash of ['#walk=', '#walk=short', `#walk=${CODE}/../x`, '#walking=1']) {
                window.history.replaceState({}, '', `/kart${hash}`);
                await mountScreen(setupMap({ discovered: accountWith(0) }));
            }
            window.history.replaceState({}, '', '/kart#find');
            const screen = await mountScreen(harness);

            expect(asked).toEqual([]);
            expect(inertia.visits).toEqual([]);
            expect(id(screen.host, 'map-finder')).not.toBeNull();
        });
    });

    it('tells a trip that cannot be followed, and goes on showing the review', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        await savedWalk(harness, 'w1');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        await press(id(screen.host, 'map-trip-w1'));
        await press(id(screen.host, 'map-review-follow'));
        expect(screen.host.textContent).toContain('Ruten kunne ikke følges');
        expect(id(screen.host, 'map-review')).not.toBeNull();
        expect(id(screen.host, 'map-pair')).toBeNull();
    });
});

describe('the heatmap', () => {
    const cells = { status: 200, body: heatAnswer(2, [[10.2, 60.1]]) };

    it('pages a busy path locally and discards the chooser with a withdrawn layer', async () => {
        const harness = setupMap({ discovered: accountWith(0), settings: { heat: true, heatFriends: true } });
        const answer = heatAnswer(55, [[10.2, 60.1]]);
        Object.assign(answer.trails[0]!.walks[1]!, { owner_name: 'Birch', owner_username: 'birch' });
        const heat = vi.spyOn(harness.api, 'heat').mockResolvedValue({ status: 200, body: answer });
        const { ctl, host } = await mountScreen(harness);
        started().onSettled(view);
        await ctl.trips.refresh();
        await settle();
        started().onHeat(answer.trails[0]!.walks.map((walk) => walk.uuid));
        await settle();
        await vi.waitFor(() => expect(host.querySelectorAll('[data-testid="route-pick"] strong')).toHaveLength(50));
        expect(id(host, 'route-choice-walk-0')!.textContent).toContain(nb['routes.yours']);
        // Own walks come first, so the shared one follows all 54 of them on the second page.
        expect(id(host, 'route-choice-walk-1')).toBeNull();
        await press(id(host, 'route-pick-more'));
        expect(host.querySelectorAll('[data-testid="route-pick"] strong')).toHaveLength(55);
        expect(id(host, 'route-choice-walk-1')!.textContent).toContain(nb['map.finder.shared']);
        expect(heat).toHaveBeenCalledTimes(1);
        ctl.setSetting('heat', false);
        await settle();
        expect(id(host, 'route-pick')).toBeNull();
        expect(ctl.state.panel).toBe('none');
    });

    it('keeps the same heat and tracks through unrelated preferences and hidden-zone changes', async () => {
        const harness = setupMap({ discovered: accountWith(0), settings: { heat: true, tracks: true } });
        const heat = vi.spyOn(harness.api, 'heat').mockResolvedValue(cells);
        const lines = vi.spyOn(harness.api, 'lines');
        const { ctl } = await mountScreen(harness);
        started().onSettled(view);
        await ctl.trips.refresh();
        await settle();
        const draws = map.heat.length;

        ctl.setSetting('contours', !ctl.state.settings.contours);
        await settle();
        const zone = await ctl.addZone({ lat: 60.1, lon: 10.2, radius: 300 });
        await settle();
        await ctl.removeZone(zone!.id);
        await settle();
        expect(heat).toHaveBeenCalledTimes(1);
        expect(lines).toHaveBeenCalledTimes(1);
        expect(map.heat).toHaveLength(draws);

        ctl.setSetting('tracks', false);
        await settle();
        ctl.setSetting('tracks', true);
        await settle();
        expect(lines).toHaveBeenCalledTimes(2);
        expect(heat).toHaveBeenCalledTimes(1);
        expect(map.heat).toHaveLength(draws);
    });

    it('asks for the still view on account confirmation and a new owner with identical preferences', async () => {
        const account = accountWith(0);
        if (account.kind !== 'account') throw new Error('expected an account');
        const harness = setupMap({
            discovered: { kind: 'offline', owner: account.owner, me: null },
            settings: { heat: true, tracks: true },
        });
        const heat = vi.spyOn(harness.api, 'heat').mockResolvedValue(cells);
        const lines = vi.spyOn(harness.api, 'lines');
        const { ctl, remember } = await mountScreen(harness);
        started().onSettled(view);
        await ctl.trips.refresh();
        expect(heat).not.toHaveBeenCalled();
        expect(lines).not.toHaveBeenCalled();

        await ctl.accountFound(account);
        await settle();
        expect(heat).toHaveBeenCalledTimes(1);
        expect(lines).toHaveBeenCalledTimes(1);

        remember(8);
        await ctl.accountFound({ ...account, owner: 'a8', me: { ...account.me, user: { ...account.me.user, id: 8 } } });
        await settle();
        expect(heat).toHaveBeenCalledTimes(2);
        expect(lines).toHaveBeenCalledTimes(2);
    });

    it('draws one visit, keeps it during a refresh, and replaces it with the busier trail', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        const asked: Array<{ z: number; friends: boolean }> = [];
        let answer!: (result: Reply) => void;
        harness.api.heat = async ({ z, friends }) => {
            asked.push({ z, friends });
            return friends
                ? new Promise<Reply>((resolve) => (answer = resolve))
                : { status: 200, body: heatAnswer(1, [[10.2, 60.1]]) };
        };
        const screen = await mountScreen(harness);
        started().onSettled(view);
        await openLayers(screen.host);
        await press(id(screen.host, 'map-layer-heatmap'));
        await settle();
        expect(asked).toEqual([{ z: 12, friends: false }]);
        expect(map.heat.at(-1)?.features).toMatchObject([{ properties: { n: 1 }, geometry: { type: 'Point' } }]);
        const draws = map.heat.length;

        await press(id(screen.host, 'map-heat-friends'));
        expect(asked.at(-1)).toEqual({ z: 12, friends: true });
        expect(map.heat).toHaveLength(draws);
        answer({
            status: 200,
            body: heatAnswer(4, [
                [10.2, 60.1],
                [10.20045, 60.1],
            ]),
        });
        await settle();
        expect(map.heat).toHaveLength(draws + 1);
        expect(map.heat.at(-1)?.features).toMatchObject([{ properties: { n: 4 }, geometry: { type: 'LineString' } }]);

        await press(id(screen.host, 'map-layer-heatmap'));
        expect(map.heat.at(-1)).toBeNull();
    });

    it('draws nothing and says to zoom in when the server counts the view too wide', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        harness.api.heat = async () => ({ status: 422, body: { errors: { bbox: ['api.error.out_of_range'] } } });
        const screen = await mountScreen(harness);
        started().onSettled(view);
        await openLayers(screen.host);
        await press(id(screen.host, 'map-layer-heatmap'));
        await settle();
        expect(map.heat.at(-1)).toBeNull();
        expect(id(screen.host, 'map-heat-note')!.textContent).toBe('Zoom inn for å se varmekartet.');
    });

    it('says the heatmap could not be loaded when the server fails, and no note while it works', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        harness.api.heat = async () => ({ status: 500 });
        const screen = await mountScreen(harness);
        started().onSettled(view);
        await openLayers(screen.host);
        await press(id(screen.host, 'map-layer-heatmap'));
        await settle();
        expect(id(screen.host, 'map-heat-note')!.textContent).toBe('Varmekartet kunne ikke hentes.');
        harness.api.heat = async () => cells;
        await screen.ctl.trips.refresh();
        await settle();
        expect(id(screen.host, 'map-heat-note')).toBeNull();
    });
});

describe('the finder’s groups', () => {
    it('says how far a trip beside one is in metres, and never 0 km', async () => {
        const harness = setupMap({
            discovered: accountWith(0),
            follows: { follow: () => null, distanceToLine: (_route, _place) => 40 },
        });
        await savedWalk(harness, 'w1');
        const screen = await mountScreen(harness);
        harness.fix(fixAt(0, 0));
        await settle();
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        expect(id(screen.host, 'map-trip-w1')!.textContent).toContain('40\u00a0m fra deg · 0,5\u00a0km');
    });

    it('has Nearby with its heading and each row’s distance, My tracks under it, and the rows are buttons with drawings', async () => {
        const harness = setupMap({
            discovered: accountWith(0),
            follows: { follow: () => null, distanceToLine: (_route, _place) => 3200 },
        });
        await savedWalk(harness, 'w1');
        const screen = await mountScreen(harness);
        harness.fix(fixAt(0, 0));
        await settle();
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);

        const nearby = id(screen.host, 'map-finder-nearby')!;
        expect(nearby.querySelector('h3')!.textContent).toBe('I nærheten · 10 km');
        const row = id(nearby, 'map-trip-w1')!;
        expect(row.tagName).toBe('BUTTON');
        expect(row.querySelector('.map-trip-text span')!.textContent).toBe('3,2\u00a0km fra deg · 0,5\u00a0km');
        expect(row.querySelector('svg path')!.getAttribute('d')).toMatch(/^M/);
        // The trip is nearby, so it is not also under My tracks.
        expect(id(screen.host, 'map-finder-mine')).toBeNull();
        expect(id(screen.host, 'map-finder-shared')).toBeNull();
        expect(id(screen.host, 'map-finder-list')!.querySelectorAll('button')).toHaveLength(1);
    });

    it('puts a trip too far away under My tracks and says there are no routes nearby, only when there is a position', async () => {
        const harness = setupMap({
            discovered: accountWith(0),
            follows: { follow: () => null, distanceToLine: () => 25_000 },
        });
        await savedWalk(harness, 'w1');
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        // No fix yet: nothing to be near.
        expect(id(screen.host, 'map-finder-none-nearby')).toBeNull();
        expect(id(screen.host, 'map-finder-mine')!.querySelector('h3')!.textContent).toBe('Mine spor');

        harness.fix(fixAt(0, 0));
        await settle();
        await press(id(screen.host, 'map-finder-close'));
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        expect(id(screen.host, 'map-finder-none-nearby')!.textContent).toContain('Ingen ruter i nærheten ennå');
        expect(id(screen.host, 'map-finder-nearby')).toBeNull();
        expect(id(screen.host, 'map-finder-mine')!.querySelectorAll('button')).toHaveLength(1);
    });

    it('opens the first row on Enter in the search field, and the search ignores which group a row is in', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        await savedWalk(harness, 'a', 6, { typedName: 'Åsgårdsletta rundt', startedAtMs: T0 });
        await savedWalk(harness, 'b', 6, { typedName: 'Mølen på langs', startedAtMs: T0 - 5000 });
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        const search = id(screen.host, 'map-finder-search') as unknown as HTMLInputElement;
        search.value = 'molen';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        expect([...screen.host.querySelectorAll('.map-trip-text strong')].map((row) => row.textContent)).toEqual([
            'Mølen på langs',
        ]);
        // What the search found is said a moment after the last key, and nothing once the field is empty.
        const said = id(screen.host, 'map-finder-found')!;
        expect(said.getAttribute('role')).toBe('status');
        const type = (words: string) => {
            search.value = words;
            search.dispatchEvent(new Event('input', { bubbles: true }));
        };
        expect(said.textContent).toBe('');
        await vi.waitFor(() => expect(said.textContent).toBe(nb['map.finder.found_one']), { timeout: 2000 });
        type('finnes ikke');
        await vi.waitFor(() => expect(said.textContent).toBe(nb['map.finder.empty']), { timeout: 2000 });
        type('');
        await vi.waitFor(() => expect(said.textContent).toBe(''), { timeout: 2000 });
        type('molen');
        await settle();
        search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await settle();
        expect(screen.ctl.trips.state.review?.uuid).toBe('b');
        expect(id(screen.host, 'map-review-title')!.textContent).toBe('Mølen på langs');
    });

    it('is opened by the address /map#find, and the walk being recorded is a row that cannot be pressed', async () => {
        window.history.replaceState({}, '', '/kart#find');
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await mountScreen(harness);
        expect(id(screen.host, 'map-finder')).not.toBeNull();
        screen.ctl.openPanel('none');
        await press(id(screen.host, 'map-record'));
        screen.ctl.openPanel('finder');
        await settle();
        await openMine(screen.host);
        const row = screen.host.querySelector<HTMLButtonElement>('[data-testid^="map-trip-"][data-state="recording"]')!;
        expect(row.disabled).toBe(true);
    });
});

describe('Shared with me and the friend’s trip in review', () => {
    /** One trip of `GET trips/shared`: the cut summary, who shared it and whether the person has seen the list since. */
    const sharedTrip = (uuid: string, owner: string, extra: Record<string, unknown> = {}) => ({
        uuid,
        name: `Turen til ${owner}`,
        started_at_ms: T0,
        ended_at_ms: T0 + 600_000,
        utc_offset_s: 3600,
        totals: { distance_m: 4200 },
        access: 'friend',
        owner: { name: owner, username: owner.toLowerCase() },
        shared_at: '2026-12-18T09:00:00.000Z',
        new: true,
        ...extra,
    });
    /** The cut trip of a friend, as `GET trips/{uuid}` answers it: with the sharer's name and whether the share allows GPX. */
    const friendTrip = (gpx: boolean) => ({
        status: 200,
        body: {
            trip: {
                uuid: 'sh1',
                name: 'Turen til Ola',
                started_at_ms: T0,
                ended_at_ms: T0 + 600_000,
                totals: { distance_m: 4200 },
                access: 'friend',
                owner: { name: 'Ola', username: 'ola' },
                gpx,
                cut: { start_m: 200, end_m: 200, empty: false },
            },
            track: { lon: [10.2, 10.2, 10.2], lat: [60.1, 60.104, 60.108], ele: [10, 20, 40], starts: [0] },
        },
    });

    it.each(['stalled', 'failed', 'reopened'])(
        'bounds a recording Follow from opening Friends before lazy texts are ready (%s)',
        async (phase) => {
            const harness = setupMap({
                discovered: accountWith(0),
                follows: {
                    follow: () => silentRoute(),
                    distanceToLine: () => null,
                },
            });
            await harness.store.putMeta('zone-offered', 'upload');
            const detail = friendTrip(true);
            harness.api.sharedTrips = async () => ({
                status: 200,
                sharedRevision: 'e'.repeat(64),
                body: { trips: [sharedTrip('sh1', 'Ola', { gpx: true, cut: detail.body.trip.cut, new: false })] },
            });
            harness.api.trip = async () => detail;
            const { host, ctl } = await mountScreen(harness);
            const texts =
                phase === 'stalled'
                    ? new Promise<Response>(() => {})
                    : Promise.resolve(new Response(null, { status: 503 }));
            mockPanel(undefined, texts);
            try {
                if (phase === 'reopened') {
                    await press(id(host, 'map-friends'));
                    await vi.waitFor(() => expect(id(host, 'map-friends-retry')).not.toBeNull());
                    await escapeDialog(host);
                }
                await ctl.trips.loadFinder();
                expect(await ctl.trips.startFollow('sh1')).toBe(true);
                await press(id(host, 'map-record'));
                expect(ctl.state.recorder.phase).toBe('recording');
                expect(ctl.trips.checkingSharedFollow()).toBe(true);
                vi.useFakeTimers();
                await press(id(host, 'map-friends'));
                await vi.advanceTimersByTimeAsync(1999);
                expect(id(host, 'map-pair')).not.toBeNull();
                await vi.advanceTimersByTimeAsync(1);
                expect(id(host, 'map-pair')).toBeNull();
                expect(ctl.trips.state.follow).toBeNull();
                expect(ctl.state.recorder.phase).toBe('recording');
            } finally {
                resetPanel();
            }
        },
    );

    async function withShared(...trips: unknown[]) {
        const harness = setupMap({ discovered: accountWith(5) });
        const calls = { seen: 0 };
        harness.api.sharedTrips = async () => ({ status: 200, body: { trips, server_time: 'T' } });
        harness.api.markSharedSeen = async () => (calls.seen++, { status: 204 });
        const screen = await mountScreen(harness);
        return { ...screen, calls };
    }

    it('has the trips friends shared in a group of its own, each row with the sharer’s name where a place goes', async () => {
        const { host } = await withShared(sharedTrip('sh1', 'Ola'), sharedTrip('sh2', 'Pia', { new: false }));
        await press(id(host, 'map-find'));
        await openMine(host);

        const group = id(host, 'map-finder-shared')!;
        expect(group.querySelector('h3')!.textContent).toBe(nb['map.finder.shared']);
        expect([...group.querySelectorAll('button')].map((row) => row.dataset.testid)).toEqual([
            'map-trip-sh1',
            'map-trip-sh2',
        ]);
        expect(id(group, 'map-trip-sh1')!.textContent).toContain('Ola');
        expect(id(group, 'map-trip-sh1')!.textContent).toContain('Turen til Ola');
    });

    it('draws a shared row’s route small, and never on the map', async () => {
        const drawing = [
            [
                [10, 60],
                [10.01, 60.01],
            ],
        ];
        const { host } = await withShared(sharedTrip('sh1', 'Ola', { drawing }), sharedTrip('sh2', 'Pia'));
        await press(id(host, 'map-find'));
        await openMine(host);

        expect(id(host, 'map-trip-sh1')!.querySelector('.map-trip-drawing path')!.getAttribute('d')).toMatch(/^M.+L/);
        expect(id(host, 'map-trip-sh2')!.querySelector('.map-trip-drawing path')?.getAttribute('d') ?? '').toBe('');
        // The coarse line is for the row alone: pointing at it draws nothing on the map.
        id(host, 'map-trip-sh1')!.dispatchEvent(Object.assign(new Event('pointerenter'), { pointerType: 'mouse' }));
        await vi.waitFor(() => expect(map.pointed.at(-1)).toEqual({ uuid: 'sh1', lines: null }));
    });

    it('does not restore a shared count the finder acknowledged after a Friends badge request began', async () => {
        const { host, calls } = await withShared(sharedTrip('sh1', 'Ola'));
        let late!: (reply: Response) => void;
        const badges = vi
            .fn(async () => Response.json({ user: { id: 7 }, badges: { friend_requests: 1, shared_trips: 0 } }))
            .mockImplementationOnce(() => new Promise<Response>((resolve) => (late = resolve)));
        mockPanel(badges);
        try {
            await press(id(host, 'map-friends'));
            await vi.waitFor(() => expect(badges).toHaveBeenCalledOnce());
            await escapeDialog(host);
            await press(id(host, 'map-find'));
            await openMine(host);
            expect(calls.seen).toBe(1);
            late(Response.json({ user: { id: 7 }, badges: { friend_requests: 1, shared_trips: 2 } }));
            await vi.waitFor(() => expect(id(host, 'map-friends-badge')?.textContent).toBe('1'));
            expect(id(host, 'map-find-badge')).toBeNull();
        } finally {
            resetPanel();
        }
    });

    it.each([false, true])(
        'reconciles a delayed seen acknowledgement even when Friends has never mounted (Follow %s)',
        async (following) => {
            const harness = setupMap({ discovered: accountWith(5) });
            let seen!: () => void;
            harness.api.sharedTrips = async () => ({
                status: 200,
                body: { trips: [sharedTrip('sh1', 'Ola')], server_time: 'T' },
            });
            harness.api.markSharedSeen = () => new Promise((resolve) => (seen = () => resolve({ status: 204 })));
            const { host, ctl } = await mountScreen(harness);
            await press(id(host, 'map-find'));
            await openMine(host);
            await vi.waitFor(() => expect(seen).toBeDefined());
            const account = ctl.state.account;
            if (account.kind !== 'account') throw new Error('Expected account');
            expect(ctl.refreshBadges).toBeUndefined();
            account.me.badges = { friend_requests: 1, shared_trips: 3 };
            const revision = 'a'.repeat(64);
            vi.spyOn(ctl.trips, 'checkingSharedFollow').mockReturnValue(following);
            const check = vi.spyOn(ctl.trips, 'refreshShared').mockResolvedValue(undefined);
            const read = vi.fn(async () => ({
                sharedRevision: revision,
                status: 200,
                body: { user: { id: 7 }, badges: { friend_requests: 1, shared_trips: 2 } },
            }));
            harness.api.me = read;
            seen();
            await settle();
            expect(read).toHaveBeenCalledOnce();
            if (following) {
                expect(read).toHaveBeenCalledWith(true);
                expect(check).toHaveBeenCalledOnce();
                expect(await check.mock.calls[0]![1]).toBe(revision);
            } else expect(check).not.toHaveBeenCalled();
            expect(id(host, 'map-friends-badge')?.textContent).toBe('1');
            expect(id(host, 'map-find-badge')?.textContent).toBe('2');
        },
    );

    /** A friend's trip that is followed, and a way to say whether the page is before the person. */
    async function followingFriendsTrip() {
        const harness = setupMap({
            discovered: accountWith(0),
            follows: {
                follow: () => silentRoute(),
                distanceToLine: () => null,
            },
        });
        await harness.store.putMeta('zone-offered', 'upload');
        const detail = friendTrip(true);
        harness.api.sharedTrips = async () => ({
            status: 200,
            body: { trips: [sharedTrip('sh1', 'Ola', { gpx: true, cut: detail.body.trip.cut, new: false })] },
        });
        harness.api.trip = async () => detail;
        const screen = await mountScreen(harness);
        await screen.ctl.trips.loadFinder();
        expect(await screen.ctl.trips.startFollow('sh1')).toBe(true);
        await settle();
        return screen;
    }
    const seenBy = (state: 'hidden' | 'visible') => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
        document.dispatchEvent(new Event('visibilitychange'));
    };

    it('says that a friend’s route is no longer shown when the page takes it away', async () => {
        const { host, ctl } = await followingFriendsTrip();
        ctl.trips.concealShared();
        await settle();
        expect(id(host, 'map-pair')).toBeNull();
        expect(id(host, 'map-toast')!.textContent).toBe(nb['map.follow.ended']);
    });

    it('keeps the words until the page is before the person again', async () => {
        const { host, ctl } = await followingFriendsTrip();
        try {
            seenBy('hidden');
            ctl.trips.concealShared();
            await settle();
            expect(id(host, 'map-toast')).toBeNull();

            seenBy('visible');
            await settle();
            expect(id(host, 'map-toast')!.textContent).toBe(nb['map.follow.ended']);
        } finally {
            delete (document as unknown as Record<string, unknown>).visibilityState;
        }
    });

    it('says nothing of the route when the person logs out', async () => {
        const { host, ctl, log } = await followingFriendsTrip();
        await ctl.logout();
        await settle();
        expect(log.logouts).toBe(1);
        expect(ctl.trips.state.follow).toBeNull();
        expect(ctl.trips.state.shared).toEqual([]);
        expect(id(host, 'map-toast')).toBeNull();
        expect(ctl.trips.state.followHidden).toBe(0);
    });

    it('says nothing of the route when the session is refused or the account deleted', async () => {
        const { host, ctl } = await followingFriendsTrip();
        const account = ctl.state.account;
        // `session.ts` sets this on the page; the observer watches nothing without it.
        ctl.refused = vi.fn(async () => {});
        rememberAccount(true);
        rememberAccountId(account.kind === 'account' ? account.me.user.id : 0);
        try {
            // What the API calls on the first `401`, before the answer is read: a plain one and a deleted account's alike.
            observeSession(ctl)!.denied!();
            await settle();
            expect(ctl.trips.state.follow).toBeNull();
            expect(ctl.trips.state.shared).toEqual([]);
            expect(id(host, 'map-toast')).toBeNull();
            expect(ctl.trips.state.followHidden).toBe(0);
        } finally {
            rememberAccount(false);
        }
    });

    it('keeps the words over a page that is being left, and says them if it comes back', async () => {
        const { host, ctl } = await followingFriendsTrip();
        // On `pagehide` the page is still "visible", and `Map.vue` conceals what friends shared right then.
        window.dispatchEvent(new Event('pagehide'));
        ctl.trips.concealShared();
        await settle();
        expect(id(host, 'map-toast')).toBeNull();

        window.dispatchEvent(new Event('pageshow'));
        await settle();
        expect(id(host, 'map-toast')!.textContent).toBe(nb['map.follow.ended']);
    });

    // Words that still wait belong to the sign-in the route was taken from.
    it.each(['logged out', 'another account', 'out and in again'])(
        'drops the waiting words when the browser is %s before the page is shown again',
        async (since) => {
            const screen = await followingFriendsTrip();
            window.dispatchEvent(new Event('pagehide'));
            screen.ctl.trips.concealShared();
            await settle();
            // As after a log out on `/profil` and Back to the restored map, which hears of it from nothing but storage.
            if (since === 'out and in again') screen.signedAgain();
            else screen.remember(since === 'logged out' ? null : 99);
            window.dispatchEvent(new Event('pageshow'));
            await settle();
            expect(id(screen.host, 'map-toast')).toBeNull();
        },
    );

    it.each(['refused', 'logged out in another tab'])(
        'drops the words that wait on a hidden page when the session is %s',
        async (how) => {
            const screen = await followingFriendsTrip();
            const { ctl, host } = screen;
            const account = ctl.state.account;
            try {
                seenBy('hidden');
                ctl.trips.concealShared();
                await settle();
                if (how === 'refused') {
                    ctl.refused = vi.fn(async () => {});
                    rememberAccount(true);
                    rememberAccountId(account.kind === 'account' ? account.me.user.id : 0);
                    observeSession(ctl)!.denied!();
                } else {
                    screen.remember(null);
                    await ctl.accountChanged();
                }
                await settle();
                seenBy('visible');
                await settle();
                expect(id(host, 'map-toast')?.textContent ?? '').not.toContain(nb['map.follow.ended']);
            } finally {
                rememberAccount(false);
                delete (document as unknown as Record<string, unknown>).visibilityState;
            }
        },
    );

    it('keeps the waiting words while the same account is only unconfirmed', async () => {
        const { ctl, host } = await followingFriendsTrip();
        const account = ctl.state.account;
        const state = ctl.state as { account: typeof account };
        try {
            seenBy('hidden');
            ctl.trips.concealShared();
            await settle();
            state.account = { kind: 'offline', owner: account.owner, me: null };
            seenBy('visible');
            await settle();
            expect(id(host, 'map-toast')).toBeNull();
            state.account = account;
            await settle();
            expect(id(host, 'map-toast')!.textContent).toBe(nb['map.follow.ended']);
        } finally {
            delete (document as unknown as Record<string, unknown>).visibilityState;
        }
    });

    it('rechecks counts when a delayed seen acknowledgement overlaps a newer badge response', async () => {
        const harness = setupMap({ discovered: accountWith(5) });
        let seen!: () => void;
        harness.api.sharedTrips = async () => ({
            status: 200,
            body: { trips: [sharedTrip('sh1', 'Ola')], server_time: 'T' },
        });
        harness.api.markSharedSeen = () => new Promise((resolve) => (seen = () => resolve({ status: 204 })));
        const { host } = await mountScreen(harness);
        const badges = vi.fn(async () =>
            Response.json({ user: { id: 7 }, badges: { friend_requests: 1, shared_trips: 3 } }),
        );
        mockPanel(badges);
        try {
            await press(id(host, 'map-find'));
            await openMine(host);
            await vi.waitFor(() => expect(seen).toBeDefined());
            await press(id(host, 'map-friends'));
            await vi.waitFor(() => expect(id(host, 'map-find-badge')?.textContent).toBe('3'));
            seen();
            await vi.waitFor(() => expect(badges).toHaveBeenCalledTimes(2));
            expect(id(host, 'map-find-badge')?.textContent).toBe('3');
            expect(id(host, 'map-friends-badge')?.textContent).toBe('1');
        } finally {
            resetPanel();
        }
    });

    it('clears the count of shared trips on Find routes when the group opens, and leaves the requests on Friends', async () => {
        const { host, calls } = await withShared(sharedTrip('sh1', 'Ola'), sharedTrip('sh2', 'Pia'));
        // accountWith(5): three friend requests and two shared trips are waiting.
        expect(id(host, 'map-find-badge')!.textContent).toBe('2');

        await press(id(host, 'map-find'));
        await openMine(host);

        expect(calls.seen).toBe(1);
        expect(id(host, 'map-find-badge')).toBeNull();
        // The requests are still waiting: that count is the person's to clear, by answering them.
        expect(id(host, 'map-friends-badge')!.textContent).toBe('3');
    });

    it('keeps the count when the list was not read, and has no group for a person nobody shared with', async () => {
        const harness = setupMap({ discovered: accountWith(5) });
        harness.api.sharedTrips = async () => ({ status: 500 });
        const broken = await mountScreen(harness);
        await press(id(broken.host, 'map-find'));
        await openMine(broken.host);
        expect(id(broken.host, 'map-finder-shared')).toBeNull();
        expect(id(broken.host, 'map-find-badge')!.textContent).toBe('2');

        const none = await mountScreen(setupMap({ discovered: accountWith(0) }));
        await press(id(none.host, 'map-find'));
        await openMine(none.host);
        expect(id(none.host, 'map-finder-shared')).toBeNull();
    });

    it('says that the shared trips could not be read, beside one’s own, and "Try again" brings them', async () => {
        const harness = setupMap({ discovered: accountWith(5) });
        await savedWalk(harness, 'w1', 6, { endSent: true });
        harness.api.sharedTrips = async () => ({ status: 503 });
        const { host } = await mountScreen(harness);
        await press(id(host, 'map-find'));
        await openMine(host);

        expect(id(host, 'map-trip-w1')).not.toBeNull();
        expect(id(host, 'map-finder-unread')!.textContent).toContain(nb['map.finder.shared_unread']);
        // Said of the person's own trips only when those are what is missing.
        expect(id(host, 'map-finder-unread')!.textContent).not.toContain(nb['map.finder.unread']);

        harness.api.sharedTrips = async () => ({
            status: 200,
            body: { trips: [sharedTrip('sh1', 'Ola')], server_time: 'T' },
        });
        await press(id(host, 'map-finder-retry'));
        expect(id(host, 'map-trip-sh1')).not.toBeNull();
        expect(id(host, 'map-finder-unread')).toBeNull();
    });

    it('does not say that there are no trips when it could not read the shared ones', async () => {
        const harness = setupMap({ discovered: accountWith(5) });
        harness.api.sharedTrips = async () => ({ status: 0 });
        const { host } = await mountScreen(harness);
        await press(id(host, 'map-find'));
        await openMine(host);

        expect(id(host, 'map-finder-unread')).not.toBeNull();
        expect(host.textContent).not.toContain(nb['map.trips.empty']);
    });

    it('does not say that there are no trips while the shared ones are on the way', async () => {
        const harness = setupMap({ discovered: accountWith(5) });
        let arrive = () => {};
        harness.api.sharedTrips = () =>
            new Promise((done) => (arrive = () => done({ status: 200, body: { trips: [], server_time: 'T' } })));
        const { host } = await mountScreen(harness);
        await press(id(host, 'map-find'));
        await openMine(host);
        expect(id(host, 'map-finder-mine-view')!.textContent).not.toContain(nb['map.trips.empty']);
        expect(id(host, 'map-finder-unread')).toBeNull();

        arrive();
        await settle();
        expect(id(host, 'map-finder-mine-view')!.textContent).toContain(nb['map.trips.empty']);
    });

    it('says that the shared trips are missing when the connection takes them from the open finder', async () => {
        const { host, ctl } = await withShared(sharedTrip('sh1', 'Ola'));
        await press(id(host, 'map-find'));
        await openMine(host);
        expect(id(host, 'map-trip-sh1')).not.toBeNull();

        // What the page does at `offline` (`pages/Map.vue`).
        ctl.trips.concealShared();
        await settle();
        expect(id(host, 'map-trip-sh1')).toBeNull();
        expect(id(host, 'map-finder-unread')!.textContent).toContain(nb['map.finder.shared_unread']);
        await press(id(host, 'map-finder-retry'));
        expect(id(host, 'map-trip-sh1')).not.toBeNull();
        expect(id(host, 'map-finder-unread')).toBeNull();
    });

    it('opens a friend’s trip in review: the cut trip with "Shared by", and a menu with GPX only, nothing to change or delete', async () => {
        const { host, harness } = await openFriendTrip(true);

        expect(id(host, 'map-review-title')!.textContent).toBe('Turen til Ola');
        expect(id(host, 'map-review-owner')!.textContent).toBe(nb['map.review.shared_by'].replace('{name}', 'Ola'));
        expect(harness).toBeDefined();
        await press(id(host, 'map-trip-menu-sh1'));
        expect(id(host, 'map-trip-gpx-sh1')).not.toBeNull();
        for (const gone of ['share', 'page', 'rename', 'delete'])
            expect(id(host, `map-trip-${gone}-sh1`), gone).toBeNull();
        // The pencil edits a trip of one's own.
        expect(id(host, 'map-review-edit')).toBeNull();
        // Following it is what a friend may do, as with any trip.
        expect(id(host, 'map-review-follow')).not.toBeNull();
    });

    it('has no menu at all for a friend’s trip whose share does not allow GPX, and still says whose it is', async () => {
        const { host } = await openFriendTrip(false);

        expect(id(host, 'map-review-owner')).not.toBeNull();
        expect(id(host, 'map-review-publish')).toBeNull();
        expect(id(host, 'map-trip-menu-sh1')).toBeNull();
        expect(id(host, 'map-review-follow')).not.toBeNull();
    });

    it('offers the editor on a synced walk without a shared-by line', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        await savedWalk(harness, 'w1', 6, { endSent: true });
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        await press(id(screen.host, 'map-trip-w1'));

        expect(id(screen.host, 'map-review-owner')).toBeNull();
        expect(id(screen.host, 'map-review-publish')?.getAttribute('href')).toBe('/turer/w1#suggest');
        expect(id(screen.host, 'map-review-edit')?.getAttribute('href')).toBe('/turer/w1#edit');
    });

    async function openFriendTrip(gpx: boolean) {
        const harness = setupMap({ discovered: accountWith(0) });
        harness.api.sharedTrips = async () => ({
            status: 200,
            body: { trips: [sharedTrip('sh1', 'Ola', { gpx })], server_time: 'T' },
        });
        harness.api.trip = async () => friendTrip(gpx);
        const screen = await mountScreen(harness);
        await press(id(screen.host, 'map-find'));
        await openMine(screen.host);
        await press(id(screen.host, 'map-trip-sh1'));
        return { ...screen, harness };
    }
});

it('retires an account’s saved-trip toast immediately, even mid-fade', async () => {
    const { host, ctl } = await mountScreen(setupMap({ discovered: accountWith(0) }));
    const motion = easing();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
        ctl.state.notes.saved = { uuid: 'walk', name: 'Private name', local: false };
        await settle();
        vi.advanceTimersByTime(5000);
        await settle();
        expect(id(host, 'map-toast')?.textContent).toContain('Private name');
        expect(id(host, 'map-toast')?.hasAttribute('inert')).toBe(true);
        await ctl.accountMismatch();
        await settle();
        expect(host.textContent).not.toContain('Private name');
    } finally {
        motion.stop();
    }
});

it('hides recording controls and the old line while a different remembered account is unverified', async () => {
    const h = setupMap({ discovered: accountWith(0) });
    await h.store.putMeta('zone-offered', 'upload');
    const { ctl, host } = await mountScreen(h);
    await press(id(host, 'map-record'));
    h.fix(fixAt(0, 0));
    await ctl.recorder.idle();
    await press(id(host, 'map-finish'));
    h.remember(8);
    await ctl.accountChanged();
    await settle();
    expect(map.lines.at(-1)).toEqual([]);
    for (const test of ['map-numbers', 'map-pause', 'map-finish', 'map-finish-dialog', 'map-record'])
        expect(id(host, test)).toBeNull();
    h.remember(7);
    await ctl.accountFound(accountWith(0));
    await settle();
    expect(id(host, 'map-numbers')).not.toBeNull();
    expect(id(host, 'map-finish')).not.toBeNull();
});

it('does not reveal rows or a private draft from a panel read that settles after pagehide', async () => {
    const { host } = await mountScreen(setupMap({ discovered: accountWith(0) }));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    let badges = 0;
    mockPanel(async () => {
        if (++badges === 2) await pending;
        return Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } });
    });
    try {
        await press(id(host, 'map-friends'));
        await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
        await press(id(host, 'friend-add-toggle'));
        const field = id(host, 'friends-add-field') as HTMLInputElement;
        field.value = 'private_draft';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await escapeDialog(host);
        await press(id(host, 'map-friends'));
        await vi.waitFor(() => expect(badges).toBe(2));
        // A read queued by another reopen must also wait for pageshow.
        await escapeDialog(host);
        await press(id(host, 'map-friends'));
        window.dispatchEvent(new Event('pagehide'));
        release();
        await vi.waitFor(() => expect((id(host, 'friends-add') as HTMLButtonElement).disabled).toBe(false));
        expect(id(host, 'friends-list')).toBeNull();
        expect((id(host, 'friends-add-field') as HTMLInputElement).value).toBe('');
        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
        await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
        expect((id(host, 'friends-add-field') as HTMLInputElement).value).toBe('private_draft');
    } finally {
        release();
        resetPanel();
    }
});

it('reports a failed discard marker after the finish dialog was closed and keeps the walk going', async () => {
    const h = setupMap({ discovered: accountWith(0) });
    await h.store.putMeta('zone-offered', 'upload');
    const { ctl, host } = await mountScreen(h);
    await press(id(host, 'map-record'));
    h.fix(fixAt(0, 0));
    h.fix(fixAt(5, 10));
    await ctl.recorder.idle();
    h.clock(20);
    await ctl.syncNow();
    await press(id(host, 'map-finish'));
    await press(id(host, 'map-finish-discard'));
    let fail!: () => void;
    vi.spyOn(h.store, 'enqueueDiscard').mockImplementationOnce(async (_, __, commit) => {
        if (!commit()) return false;
        return new Promise<boolean>((_, reject) => {
            fail = () => reject(new Error('busy'));
        });
    });
    const pending = ctl.confirmDiscard();
    await vi.waitFor(() => expect(fail).toBeDefined());
    ctl.closeDialog();
    ctl.closeDialog();
    fail();
    await pending;
    await settle();
    expect(host.textContent).toContain(nb['map.error.storage']);
    expect(id(host, 'map-finish')).not.toBeNull();
});

describe('a page whose build has been replaced on the server', () => {
    const reload = vi.fn();
    /** What the server answers about this page's own script, and each question it got. */
    let own: (signal: AbortSignal) => Promise<Response> | Response;
    let asked: Array<[string, RequestInit | undefined]> = [];
    beforeEach(() => {
        asked = [];
        own = () => new Response(null, { status: 404 });
        reload.mockClear();
        vi.stubGlobal('location', { href: location.href, origin: location.origin, hash: '', reload });
        vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
            if (init?.method !== 'HEAD') return Response.json({});
            asked.push([url, init]);
            return own(init.signal!);
        });
    });
    afterEach(() => vi.unstubAllGlobals());

    /** What Vite says of every part that could not be fetched, before the import is refused. */
    const lost = () => window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));
    let there = false;
    const withoutCore = () => {
        there = false;
        return setupMap({
            follows: () => {
                if (there) return followsNothing;
                lost();
                throw new TypeError('Failed to fetch dynamically imported module');
            },
        });
    };
    const notes = (host: HTMLElement) => host.querySelector('.map-walk-notes')!;

    it('says at Record that there is a new version and loads it, in place of "try again" for ever', async () => {
        const { ctl, host } = await mountScreen(withoutCore());
        await press(id(host, 'map-record'));

        expect(ctl.recorder.state.phase).toBe('idle');
        expect(id(host, 'map-note-replaced')!.textContent).toContain(nb['map.error.replaced']);
        expect(notes(host).textContent).not.toContain(nb['map.error.core']);
        // The script itself is asked for, past the copy that this browser keeps for a year.
        expect(asked).toEqual([
            [
                expect.stringContaining('MapNotes'),
                { method: 'HEAD', cache: 'no-store', signal: expect.any(AbortSignal) },
            ],
        ]);
        expect(reload).not.toHaveBeenCalled();
        await press(id(host, 'map-reload'));
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it('says it again at the next press when the note was closed', async () => {
        const { host } = await mountScreen(withoutCore());
        await press(id(host, 'map-record'));
        await press(id(host, 'map-note-replaced')!.querySelector<HTMLElement>('.map-note-close'));
        expect(notes(host).textContent).toBe('');
        await press(id(host, 'map-record'));
        expect(id(host, 'map-note-replaced')).not.toBeNull();
    });

    it.each([
        ['the script is still there', () => new Response(null, { status: 200 })],
        ['the server is down', () => new Response(null, { status: 502 })],
        ['the answer is lost', () => Promise.reject(new TypeError('Failed to fetch'))],
        ['the answer does not come', () => new Promise<Response>(() => {})],
    ])('never sends a person away from the map on a guess: %s', async (_, answer) => {
        own = answer;
        const { ctl, host } = await mountScreen(withoutCore());
        await press(id(host, 'map-record'));
        expect(notes(host).textContent).toContain(nb['map.error.core']);
        expect(id(host, 'map-reload')).toBeNull();

        // The next press does start the walk.
        there = true;
        await press(id(host, 'map-record'));
        await press(id(host, 'map-zone-offer-skip'));
        expect(ctl.recorder.state.phase).toBe('recording');
        expect(notes(host).textContent).not.toContain(nb['map.error.core']);
    });

    it('asks again at a later press when the first question hung until it was given up', async () => {
        const limit = new AbortController();
        const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
        try {
            own = (signal) =>
                new Promise((_, refuse) => signal.addEventListener('abort', () => refuse(signal.reason as Error)));
            const { host } = await mountScreen(withoutCore());
            await press(id(host, 'map-record'));
            await press(id(host, 'map-record'));
            // One at a time.
            expect(asked).toHaveLength(1);
            limit.abort();
            await settle();
            expect(id(host, 'map-reload')).toBeNull();

            own = () => new Response(null, { status: 404 });
            await press(id(host, 'map-record'));
            expect(asked).toHaveLength(2);
            expect(id(host, 'map-reload')).not.toBeNull();
        } finally {
            timeout.mockRestore();
        }
    });

    it('asks nothing without a network', async () => {
        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        try {
            const { host } = await mountScreen(withoutCore());
            await press(id(host, 'map-record'));
            expect(notes(host).textContent).toContain(nb['map.error.core_offline']);
            // A press that fails again is answered again, also when the note was closed.
            await press(notes(host).querySelector<HTMLElement>('.map-note-close'));
            expect(notes(host).textContent).toBe('');
            await press(id(host, 'map-record'));
            expect(notes(host).textContent).toContain(nb['map.error.core_offline']);
            expect(asked).toEqual([]);
        } finally {
            online.mockRestore();
        }
    });

    it('says it for any other part of the page, but not in the middle of a walk', async () => {
        const { ctl, host } = await mountScreen();
        await press(id(host, 'map-record'));
        await press(id(host, 'map-zone-offer-skip'));
        expect(ctl.recorder.state.phase).toBe('recording');
        // The weather, the finder, the friends: each is a file of the same build.
        lost();
        lost();
        await settle();
        expect(asked).toHaveLength(1);
        expect(id(host, 'map-note-replaced')).toBeNull();

        await ctl.stop();
        await ctl.confirmDiscard();
        await settle();
        expect(ctl.recorder.state.phase).toBe('idle');
        expect(id(host, 'map-note-replaced')).not.toBeNull();
    });

    it('does not offer a reload that would lose the walks a browser keeps in memory alone', async () => {
        const { ctl, host } = await mountScreen(withoutCore(), { storage: 'memory' });
        ctl.state.trips = [tripRecord('33333333-3333-4333-8333-000000000001', GUEST)];
        await press(id(host, 'map-record'));
        expect(id(host, 'map-reload')).toBeNull();
        expect(notes(host).textContent).toContain(nb['map.error.core']);
        ctl.state.trips = [];
        await settle();
        expect(id(host, 'map-reload')).not.toBeNull();
    });

    it('stops listening when the screen goes', async () => {
        await mountScreen();
        unmountPages();
        lost();
        await settle();
        expect(asked).toEqual([]);
    });
});

it('says that starting needs the network, lets the note be closed, and takes it away when the connection is back', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
        const { ctl, host } = await mountScreen(setupMap());
        const notes = () => host.querySelector('.map-walk-notes')!;
        ctl.state.notes.core = true;
        await settle();
        expect(notes().textContent).toContain(nb['map.error.core_offline']);
        await press(notes().querySelector<HTMLElement>('.map-note-close')!);
        expect(notes().textContent).toBe('');
        ctl.state.notes.core = false;
        await settle();
        ctl.state.notes.core = true;
        await settle();
        expect(notes().textContent).toContain(nb['map.error.core_offline']);
        online.mockReturnValue(true);
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(notes().textContent).toBe('');
    } finally {
        online.mockRestore();
    }
});

it('recovers a failed opening when a later passive update arrives', async () => {
    const { host, ctl } = await mountScreen(setupMap({ discovered: accountWith(0) }));
    mockPanel();
    const original = fetch;
    let broken = true;
    vi.stubGlobal('fetch', (url: string) =>
        url === '/account/friends' && broken ? Promise.resolve(new Response(null, { status: 503 })) : original(url),
    );
    try {
        await press(id(host, 'map-friends'));
        await vi.waitFor(() => expect(id(host, 'friends-retry')).not.toBeNull());
        broken = false;
        await ctl.refreshFriends!(() => true);
        await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
    } finally {
        resetPanel();
    }
});

it('keeps the close button focused across a stalled badge refresh', async () => {
    const { host } = await mountScreen(setupMap({ discovered: accountWith(0) }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    mockPanel(async () => {
        if (++reads === 2) await gate;
        return Response.json({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } });
    });
    try {
        await press(id(host, 'map-friends'));
        await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
        await press(id(host, 'friends-refresh'));
        const close = host.querySelector<HTMLButtonElement>('dialog[open] button.square')!;
        close.focus();
        release();
        await vi.waitFor(() => expect((id(host, 'friends-refresh') as HTMLButtonElement).disabled).toBe(false));
        expect(document.activeElement).toBe(close);
    } finally {
        release();
        resetPanel();
    }
});

it('keeps one Share icon beside Pause for an account, off the terrain, even when paused', async () => {
    const h = setupMap({ discovered: accountWith(0) });
    await h.store.putMeta('zone-offered', 'upload');
    const { ctl, host } = await mountScreen(h);
    Object.assign(ctl.state, { live: { state: {}, renderer: async () => {} } });
    await settle();
    expect(id(host, 'map-live-share')).toBeNull();
    await press(id(host, 'map-record'));
    const button = id(host, 'map-live-share')!;
    expect(id(host, 'map-controller')!.contains(button)).toBe(true);
    expect(button.nextElementSibling).toBe(id(host, 'map-pause'));
    expect(button.querySelector('svg')).not.toBeNull();
    const viewIcon = id(host, 'map-view-share')!.querySelector('svg')!;
    expect(viewIcon.childElementCount).toBeGreaterThan(0);
    expect(viewIcon.innerHTML).not.toBe(button.querySelector('svg')!.innerHTML);
    expect(button.getAttribute('aria-label')).toBe(nb['map.live.share']);
    expect(button.title).toBe(nb['map.live.share']);
    expect(id(host, 'map-live-controls')).toBeNull();
    await press(id(host, 'map-pause'));
    expect(id(host, 'map-live-share')).toBe(button);
    expect(host.querySelectorAll('[data-testid=map-live-share]')).toHaveLength(1);
});

it('closes the chosen friend with Escape while a slow answer keeps the profile out of sight', async () => {
    const { ctl } = await mountScreen(setupMap({ discovered: accountWith(0) }));
    const dismiss = vi.fn();
    // `profile` is what may be shown now, and `state.profile` who was chosen.
    const live = { state: { profile: {} }, profile: undefined, dismiss, renderer: async () => {} };
    Object.assign(ctl.state, { live });
    await settle();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(dismiss).toHaveBeenCalledOnce();
});

it('returns focus to the surviving sharing action after Stop is acknowledged', async () => {
    const h = setupMap({ discovered: accountWith(0) });
    await h.store.putMeta('zone-offered', 'upload');
    const { ctl, host } = await mountScreen(h);
    await press(id(host, 'map-record'));
    Object.assign(ctl.state, {
        live: {
            state: { sharing: true },
            renderer: async () => {},
            stop: async () => {
                ctl.state.live!.state.sharing = false;
            },
        },
    });
    await settle();
    const stop = id(host, 'map-live-stop')!;
    expect(id(host, 'map-live-share')?.getAttribute('aria-label')).toBe(nb['map.live.unverified']);
    expect(id(host, 'map-live-controls')?.textContent).toContain(nb['map.live.unverified']);
    stop.focus();
    await press(stop);
    expect(id(host, 'map-live-stop')).toBeNull();
    expect(document.activeElement).toBe(id(host, 'map-live-share'));
});

it('lets an idle viewer retry a missing live model inside the ordinary Friends dialog', async () => {
    const { host, ctl } = await mountScreen(setupMap({ discovered: accountWith(0) }));
    mockPanel();
    const retry = vi.fn();
    window.addEventListener('turlink:check-updates', retry);
    try {
        ctl.state.liveUnavailable = true;
        await press(id(host, 'map-friends'));
        await vi.waitFor(() => expect(id(host, 'friends-list')).not.toBeNull());
        const button = id(host, 'map-live-retry');
        expect(button).not.toBeNull();
        retry.mockClear();
        button!.focus();
        await press(button);
        expect(retry).toHaveBeenCalledOnce();
        expect(document.activeElement).toBe(id(host, 'friend-add-toggle'));
        delete ctl.state.liveUnavailable;
        await settle();
        expect(id(host, 'map-live-retry')).toBeNull();
    } finally {
        window.removeEventListener('turlink:check-updates', retry);
        resetPanel();
    }
});

it.each([false, true])(
    'can fence the recovered walk before loading the sharing model (import failed %s)',
    async (failed) => {
        const h = setupMap({ discovered: accountWith(0) });
        await h.store.putMeta('zone-offered', 'upload');
        const { host, ctl, store } = await mountScreen(h);
        await press(id(host, 'map-record'));
        const trip = ctl.state.trips[0]!;
        const publication = {
            generation: 'a'.repeat(64),
            epoch: 1,
            permit: 'permit',
            authority: 'authority',
            fence: 'fence',
            renewAt: Date.now(),
            stopping: false,
        };
        await store.updateTrip(trip.uuid, () => ({ publication }));
        ctl.state.trips = [{ ...trip, publication }];
        ctl.state.liveUnavailable = failed;
        await settle();
        expect(id(host, 'map-live-controls')?.textContent).toContain(nb['map.live.unverified']);
        expect(id(host, 'map-live-controls')?.querySelector('.map-note')).not.toBeNull();
        expect(id(host, 'map-live-said')!.textContent).toBe(nb['map.live.unverified']);
        expect(!!id(host, 'map-live-model-retry')).toBe(failed);
        const stop = vi.spyOn(ctl.sync, 'stopSharing').mockResolvedValueOnce({ status: 412 });
        await press(id(host, 'map-live-stop'));
        expect(id(host, 'map-live-controls')?.textContent).toContain(nb['map.live.unverified']);
        stop.mockClear();
        await press(id(host, 'map-live-stop'));
        expect(stop).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(id(host, 'map-live-controls')?.textContent).toContain(nb['map.live.stopping']));
        expect((await store.trip(trip.uuid))?.publication?.stopping).toBe(true);
        h.remember(8);
        await press(id(host, 'map-live-stop'));
        expect(stop).toHaveBeenCalledOnce();
    },
);

it.each(['reload', 'jump'])('uses confirmed pending Stop in the fallback after a clock %s', async (stage) => {
    vi.useFakeTimers();
    const h = setupMap({ discovered: accountWith(0) });
    await h.store.putMeta('zone-offered', 'upload');
    const { host, ctl, store } = await mountScreen(h);
    await press(id(host, 'map-record'));
    const trip = ctl.state.trips[0]!;
    const publication = {
        generation: 'a'.repeat(64),
        epoch: 1,
        permit: 'test',
        authority: 'proof',
        fence: 'fence',
        renewAt: Date.now(),
        stopping: true,
        withdrawalUntil: Date.now() + (stage === 'reload' ? -1000 : 120000),
    };
    await store.updateTrip(trip.uuid, { publication });
    ctl.state.trips = [{ ...trip, publication }];
    ctl.state.liveUnavailable = true;
    await settle();
    if (stage === 'jump') vi.setSystemTime(Date.now() + 180000);
    await vi.advanceTimersByTimeAsync(1500);
    expect(ctl.withdrawals.stopping).toBe(true);
    expect(id(host, 'map-live-controls')?.textContent).toContain(nb['map.live.stopping']);
    expect(id(host, 'map-live-stop')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(118501);
    expect(ctl.withdrawals.stopping).toBe(false);
    expect(id(host, 'map-live-stop')).toBeNull();
});

describe('pointing at a trip of one’s own', () => {
    /** Two trips of a guest with a line each, and the newest first in the list. */
    async function screen(options: Parameters<typeof setupMap>[0] = {}) {
        const harness = setupMap(options);
        await harness.store.putMeta('zone-offered', 'upload');
        for (const [i, name] of ['Gammel runde', 'Ny runde'].entries()) {
            const uuid = `g${i}`;
            await harness.store.putTrip(
                tripRecord(uuid, GUEST, { name, startedAtMs: T0 - (2 - i) * 86_400_000, nextN: 2, distanceM: 1200 }),
            );
            for (const n of [0, 1]) {
                const at = { lat: START.lat + n / 1000 + i / 100, lon: START.lon };
                await harness.store.appendFix(uuid, { n, t: T0 + n, ...at, hidden: false });
            }
        }
        const mounted = await mountScreen(harness);
        document.body.append(mounted.host);
        await press(id(mounted.host, 'map-find'));
        await openMine(mounted.host);
        const row = (uuid: string) => id(mounted.host, `map-trip-${uuid}`)!;
        await vi.waitFor(() => expect(row('g1').querySelector('path')).not.toBeNull());
        const pointer = async (uuid: string, type: string, pointerType = 'mouse') => {
            row(uuid).dispatchEvent(Object.assign(new Event(type), { pointerType }));
            await settle();
        };
        /** The trip the map was last asked to bring forward. */
        const asked = () => (map.pointed.at(-1) as { uuid: string } | null)?.uuid ?? null;
        return { ...mounted, row, pointer, asked };
    }
    const rest = () => new Promise((resolve) => setTimeout(resolve, 120));

    it('tells the map of the row the pointer rests on, with the row’s line, and lets it go the same way', async () => {
        const { pointer, asked } = await screen();
        await pointer('g1', 'pointerenter');
        // A wheel that turns moves rows under the pointer: none of those passing is told.
        expect(map.pointed).toEqual([]);
        await vi.waitFor(() => expect(asked()).toBe('g1'));
        const [lon, lat] = [START.lon, START.lat + 0.01];
        expect(map.pointed.at(-1)).toEqual({
            uuid: 'g1',
            lines: [
                [
                    [lon, lat],
                    [lon, lat + 0.001],
                ],
            ],
        });

        await pointer('g1', 'pointerleave');
        expect(asked()).toBe('g1');
        await vi.waitFor(() => expect(asked()).toBeNull());
    });

    it('highlights on focus and touch hold, releasing when the list scrolls', async () => {
        const { row, pointer, asked } = await screen();
        await pointer('g1', 'pointerenter', 'touch');
        await pointer('g1', 'pointercancel', 'touch');
        await rest();
        expect(asked()).toBeNull();
        await pointer('g1', 'pointerenter', 'touch');
        await vi.waitFor(() => expect(asked()).toBe('g1'));
        await pointer('g1', 'pointercancel', 'touch');
        await vi.waitFor(() => expect(asked()).toBeNull());

        row('g0').focus();
        await vi.waitFor(() => expect(asked()).toBe('g0'));
        row('g0').blur();
        await vi.waitFor(() => expect(asked()).toBeNull());
    });

    it('lets go at once when the view is changed, the finder closes, a review opens or the row goes', async () => {
        const { host, row, pointer, asked } = await screen();
        const held = async (uuid = 'g1') => {
            await pointer(uuid, 'pointerenter');
            await vi.waitFor(() => expect(asked()).toBe(uuid));
        };

        await held();
        await press(id(host, 'route-tab-public'));
        expect(asked()).toBeNull();
        await openMine(host);

        await held();
        await press(id(host, 'map-finder-close'));
        expect(asked()).toBeNull();
        await press(id(host, 'map-find'));
        await openMine(host);

        await held('g0');
        const search = id(host, 'map-finder-search') as unknown as HTMLInputElement;
        search.value = 'ny';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        expect(asked()).toBeNull();

        await held();
        await press(row('g1'));
        expect(asked()).toBeNull();
    });

    // A row that goes from under the pointer, or that is made anew elsewhere in the list, never says that it was left.
    it('forgets a row the search takes away, and draws nothing for it when it is back', async () => {
        const { host, row, pointer, asked } = await screen();
        const search = id(host, 'map-finder-search') as unknown as HTMLInputElement;
        const type = async (value: string) => {
            search.value = value;
            search.dispatchEvent(new Event('input', { bubbles: true }));
            await settle();
        };
        await pointer('g1', 'pointerenter');
        await vi.waitFor(() => expect(asked()).toBe('g1'));
        await type('gammel');
        await vi.waitFor(() => expect(asked()).toBeNull());
        await type('');
        await rest();
        expect(row('g1')).not.toBeNull();
        expect(asked()).toBeNull();
        // Pointed at again, it is told again.
        await pointer('g1', 'pointerenter');
        await vi.waitFor(() => expect(asked()).toBe('g1'));
    });

    it('forgets a row that moves to Nearby, where it is another button', async () => {
        const { host, row, pointer, asked, fix } = await screen({
            follows: { follow: () => null, distanceToLine: () => 100 },
        });
        const before = row('g1');
        await pointer('g1', 'pointerenter');
        await vi.waitFor(() => expect(asked()).toBe('g1'));
        fix(fixAt(0, 0));
        await vi.waitFor(() => expect(id(host, 'map-finder-nearby')).not.toBeNull());
        await rest();
        expect(row('g1')).not.toBe(before);
        expect(asked()).toBeNull();
    });

    it('lifts the row of the trip that is under the pointer on the map, and scrolls nothing', async () => {
        const { row } = await screen();
        const scrolled = vi.fn();
        Element.prototype.scrollIntoView = scrolled;
        const lifted = () => ['g0', 'g1'].map((uuid) => row(uuid).classList.contains('trip-lifted'));

        map.started[0]!.onTrack('g0');
        await settle();
        expect(lifted()).toEqual([true, false]);
        map.started[0]!.onTrack(null);
        await settle();
        expect(lifted()).toEqual([false, false]);
        expect(scrolled).not.toHaveBeenCalled();
        Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    });

    it('says of a trip on the map its name, its date and its length', async () => {
        const { ctl } = await screen();
        ctl.showTracks();
        await vi.waitFor(() => expect(map.owners.at(-1)).toContain('g1'));
        expect(map.started[0]!.trackWords('g1')).toEqual({
            name: 'Ny runde',
            length_m: 1200,
            startedAtMs: 1797501600000,
            detail: '17. des. 2026 · 1,2\u00a0km',
        });
        expect(map.started[0]!.trackWords('gone')).toBeNull();
    });

    it('lets the map be pointed at only while nothing else is done on it', async () => {
        const { host, ctl, row, pointer, asked } = await screen();
        const pointable = () => map.pointable.at(-1);
        expect(pointable()).toBe(true);

        await press(row('g1'));
        await vi.waitFor(() => expect(pointable()).toBe(false));
        await press(id(host, 'map-review-close'));
        expect(pointable()).toBe(true);

        ctl.startPlacing();
        await settle();
        expect(pointable()).toBe(false);
        ctl.cancelPlacing();
        await settle();
        expect(pointable()).toBe(true);

        await ctl.pressRecord();
        await vi.waitFor(() => expect(pointable()).toBe(false));
        // Nor is a trip drawn over the walk for a row.
        ctl.openPanel('finder');
        await settle();
        await openMine(host);
        await pointer('g1', 'pointerenter');
        await rest();
        expect(asked()).toBeNull();
    });
});

describe('cutting a trip (Trim turen)', () => {
    /** Two minutes on foot (12 m in 10 s), then a minute by car (150 m in 10 s): the drive begins after point 12. */
    const POINTS = Array.from({ length: 19 }, (_, i) => fixAt(i * 10, i <= 12 ? i * 12 : 144 + (i - 12) * 150, 0));

    /** `GET trips/{uuid}` of the account's own trip, with the points up to and including `end`. */
    function detail(uuid: string, end = POINTS.length - 1, extra: Record<string, unknown> = {}) {
        const points = POINTS.slice(0, end + 1);
        return {
            status: 200,
            body: {
                trip: {
                    uuid,
                    name: 'Morgentur',
                    access: 'owner',
                    started_at_ms: T0,
                    ended_at_ms: points.at(-1)!.t,
                    totals: { distance_m: end === POINTS.length - 1 ? 1044 : 144, ascent_m: 3, duration_s: end * 10 },
                    ...extra,
                },
                track: {
                    t: points.map((p) => p.t),
                    lat: points.map((p) => p.lat),
                    lon: points.map((p) => p.lon),
                    ele: points.map(() => 10),
                    speed: points.map(() => null),
                    seq: points.map((_, i) => i),
                    starts: [0],
                },
            },
        };
    }

    beforeEach(() => {
        vi.mocked(openTrimmer).mockImplementation((fixes) => createTrimmer(core, fixes));
        vi.spyOn(trimSource, 'texts').mockResolvedValue({});
    });
    afterEach(() => vi.restoreAllMocks());

    /** An account's review of the trip `uuid`, which the server holds; `walk` puts it on this device too. */
    async function review({
        walk,
        uuid = 'w1',
    }: { walk?: Partial<ReturnType<typeof tripRecord>>; uuid?: string } = {}) {
        const harness = setupMap({ discovered: accountWith(0) });
        await harness.store.putMeta('zone-offered', 'upload');
        /** The last `seq` the server holds, and what `POST trim` does when it is asked. */
        const server = {
            end: POINTS.length - 1,
            answer: 200,
            cuts: true,
            asked: [] as unknown[],
            wait: Promise.resolve(),
        };
        harness.api.trip = async () => detail(uuid, server.end);
        harness.api.trimTrack = async () => detail(uuid, server.end);
        harness.api.trim = async (_uuid?: string, ends?: { from_seq: number | null; to_seq: number | null }) => {
            server.asked.push(ends);
            await server.wait;
            if (server.cuts) server.end = ends!.to_seq ?? server.end;
            return server.answer === 200
                ? { status: 200, body: { trip: detail(uuid, server.end).body.trip } }
                : { status: server.answer };
        };
        if (walk) {
            // The device's own numbers: a fix in a hidden zone at number 3 was never sent, so they differ from `seq`.
            await harness.store.putTrip(
                tripRecord(uuid, accountWith(0).owner, {
                    nextN: POINTS.length + 1,
                    distanceM: 1044,
                    runMs: 180_000,
                    created: true,
                    endSent: true,
                    ...walk,
                }),
            );
            const fixes = [...POINTS.slice(0, 3), fixAt(25, 30), ...POINTS.slice(3)];
            for (const [n, fix] of fixes.entries()) {
                await harness.store.appendFix(uuid, { n, ...fix, hidden: n === 3 });
            }
        }
        const screen = await mountScreen(harness);
        await screen.ctl.trips.openReview(uuid);
        await settle();
        await press(id(screen.host, `map-trip-menu-${uuid}`));
        return { ...screen, harness, server };
    }

    /** Opens the trimmer from the menu and waits for its chunk and the track. */
    async function trim(screen: Awaited<ReturnType<typeof review>>) {
        await press(id(screen.host, 'map-trip-trim-w1'));
        await vi.waitFor(() => expect(id(screen.host, 'map-trim')).not.toBeNull());
        await measured(screen.host);
    }

    /** The core's numbers are in. */
    async function measured(host: HTMLElement) {
        await vi.waitFor(() => expect(id(host, 'trim-kept-distance')!.textContent!.trim()).not.toBe('–'));
        await settle();
    }

    /** Moves the end back to point 12, where the drive begins. */
    async function cutDrive(host: HTMLElement) {
        for (let i = 0; i < 6; i++) await press(id(host, 'trim-to-back'));
    }

    /** Takes the drive off the end and says yes to the question. */
    async function saveWithoutDrive(screen: Awaited<ReturnType<typeof review>>) {
        await cutDrive(screen.host);
        id(screen.host, 'map-trim-save')!.focus();
        await press(id(screen.host, 'map-trim-save'));
        await press(id(screen.host, 'map-trim-confirm-yes'));
    }

    const distanceShown = (host: HTMLElement) => id(host, 'map-review')!.querySelector('dd')!.textContent;

    it('is offered for an own finished trip the server has, on this device or not', async () => {
        expect(id((await review()).host, 'map-trip-trim-w1')).not.toBeNull();
        const own = await review({ walk: {} });
        expect(id(own.host, 'map-trip-trim-w1')!.textContent).toContain(nb['map.trips.trim']);
    });

    it('says that it waits while points are still to be sent', async () => {
        const { host } = await review({ walk: { endSent: false } });
        expect(id(host, 'map-trip-trim-w1')).toBeNull();
        expect(id(host, 'map-trip-trim-waiting-w1')!.hasAttribute('disabled')).toBe(true);
        expect(id(host, 'map-trip-trim-waiting-w1')!.textContent).toContain(nb['map.trips.trim_waiting']);
    });

    it('is not offered to a guest, nor for a friend’s trip', async () => {
        const harness = setupMap();
        await harness.store.putTrip(tripRecord('g1', GUEST, { created: false }));
        await harness.store.appendFix('g1', { n: 0, ...POINTS[0]!, hidden: false });
        const guest = await mountScreen(harness);
        await guest.ctl.trips.openReview('g1');
        await settle();
        await press(id(guest.host, 'map-trip-menu-g1'));
        expect(id(guest.host, 'map-trip-gpx-g1')).not.toBeNull();
        expect(guest.host.querySelector('[data-testid^="map-trip-trim"]')).toBeNull();

        const friend = setupMap({ discovered: accountWith(0) });
        friend.api.trip = async () => detail('f1', 18, { access: 'friend', owner: { name: 'Ola' }, gpx: true });
        const shared = await mountScreen(friend);
        await shared.ctl.trips.openReview('f1');
        await settle();
        await press(id(shared.host, 'map-trip-menu-f1'));
        expect(shared.host.querySelector('[data-testid^="map-trip-trim"]')).toBeNull();
    });

    it('says what goes, cuts on the server, and shows the new numbers', async () => {
        const screen = await review();
        const { host, server } = screen;
        await trim(screen);
        // The review's own line is off the map, and Save waits for a handle to be moved.
        expect(map.reviews.at(-1)!.line).toBeNull();
        expect(id(host, 'map-trim-save')!.hasAttribute('disabled')).toBe(true);
        await cutDrive(host);
        await press(id(host, 'map-trim-save'));
        const question = id(host, 'map-trim-confirm')!.textContent!;
        expect(question).toContain(nb['trim.to']);
        expect(question).toContain(nb['trim.lost'].split('{')[0]!);
        expect(question).toContain(nb['trim.confirm']);
        expect(id(host, 'map-trim-kept-here')).toBeNull();
        expect(server.asked).toEqual([]);
        await press(id(host, 'map-trim-confirm-yes'));

        // The end that was not moved is `null`: any number there would be remembered as a cut.
        expect(server.asked).toEqual([{ from_seq: null, to_seq: server.end }]);
        expect(server.end).toBeLessThan(18);
        await vi.waitFor(() => expect(id(host, 'map-trim')).toBeNull());
        await settle();
        expect(distanceShown(host)).toContain('0,14');
        expect(map.reviews.at(-1)!.line).not.toBeNull();
        expect(id(host, 'map-toast')!.textContent).toContain(nb['trim.saved']);
    });

    it('keeps the focus on the menu while the track is fetched, says so, and gives it to the first handle', async () => {
        const screen = await review();
        const { host, harness } = screen;
        document.body.append(host);
        let reply = () => {};
        const track = harness.api.trimTrack;
        harness.api.trimTrack = async (...of) => (await new Promise<void>((done) => (reply = done)), track(...of));
        const said = () => [...host.querySelectorAll('[role=status]')].map((region) => region.textContent).join(' ');
        id(host, 'map-trip-trim-w1')!.focus();
        await press(id(host, 'map-trip-trim-w1'));
        const focused = () => document.activeElement?.getAttribute('data-testid');
        await vi.waitFor(() => expect(focused()).toBe('map-trip-menu-w1'));
        expect(said()).not.toContain(nb['map.trips.trim_fetching']);
        await vi.waitFor(() => expect(said()).toContain(nb['map.trips.trim_fetching']), { timeout: 2000 });
        expect(focused()).toBe('map-trip-menu-w1');
        reply();
        await vi.waitFor(() => expect(focused()).toBe('trim-handle-from'), { timeout: 3000 });
        expect(said()).not.toContain(nb['map.trips.trim_fetching']);
    });

    it('trades places with the review’s own controls and numbers, and the cut is off the map before it has gone', async () => {
        const screen = await review();
        const { host } = screen;
        const motion = easing();
        try {
            await press(id(host, 'map-trip-trim-w1'));
            await vi.waitFor(() => expect(id(host, 'map-trim')).not.toBeNull());
            const [own, numbers] = [id(host, 'map-review-play'), id(host, 'map-review-distance')].map((part) =>
                part!.closest('.comes[inert]'),
            );
            expect([!!own, !!numbers]).toEqual([true, true]);
            await motion.end();
            await motion.end();
            expect([id(host, 'map-review-play'), id(host, 'map-review-distance')]).toEqual([null, null]);

            await press(id(host, 'map-trim-cancel'));
            expect(id(host, 'map-trim')!.closest('[inert]')).not.toBeNull();
            expect(id(host, 'map-review-play')!.closest('[inert]')).toBeNull();
            await motion.end();
            expect(id(host, 'map-trim')).toBeNull();
            // A trimmer asked for again is a new one.
            await press(id(host, 'map-trip-menu-w1'));
            await press(id(host, 'map-trip-trim-w1'));
            await vi.waitFor(() => expect(id(host, 'map-trim')).not.toBeNull());
        } finally {
            motion.stop();
        }
    });

    it('cuts nothing on Cancel or Escape', async () => {
        const screen = await review();
        const { host, server, ctl } = screen;
        for (const leave of [
            () => press(id(host, 'map-trim-cancel')),
            async () => {
                document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
                await settle();
            },
        ]) {
            if (!id(host, 'map-trip-trim-w1')) await press(id(host, 'map-trip-menu-w1'));
            await trim(screen);
            await cutDrive(host);
            await leave();
            expect(id(host, 'map-trim')).toBeNull();
            expect(ctl.trips.state.review!.status).toBe('ready');
            expect(map.reviews.at(-1)!.line).not.toBeNull();
            expect(distanceShown(host)).toContain('1,04');
        }
        expect(server.asked).toEqual([]);
    });

    it('says a refusal, and keeps the walk as it was', async () => {
        const screen = await review({ walk: {} });
        const { host, server, harness } = screen;
        server.answer = 422;
        server.cuts = false;
        await trim(screen);
        await saveWithoutDrive(screen);
        expect(id(host, 'map-trim-problem')!.textContent).toContain(nb['trim.refused']);
        expect(document.activeElement).toBe(id(host, 'map-trim-save'));
        expect((await harness.store.trip('w1'))!.cut).toBeUndefined();
    });

    it('marks the cut fixes in this browser’s copy and leaves the originals whole', async () => {
        const screen = await review({ walk: {} });
        const { server, harness, ctl } = screen;
        await trim(screen);
        await cutDrive(screen.host);
        await press(id(screen.host, 'map-trim-save'));
        // What this browser keeps is said before the cut.
        expect(id(screen.host, 'map-trim-kept-here')!.textContent).toContain(nb['trim.kept_here']);
        await press(id(screen.host, 'map-trim-confirm-yes'));
        await vi.waitFor(() => expect(id(screen.host, 'map-trim')).toBeNull());
        await settle();

        const walk = (await harness.store.trip('w1'))!;
        // The device's number of the fix is one up from `seq`: the hidden fix is among them.
        expect(walk.cut).toMatchObject({ toN: server.end + 1, distanceM: 144 });
        expect(await harness.store.fixes('w1')).toHaveLength(20);
        expect((await ctl.trackOf('w1')).flat()).toHaveLength(server.end + 1);
        expect(distanceShown(screen.host)).toContain('0,14');
        expect(ctl.trips.state.review!.trip!.segments.flat()).toHaveLength(server.end + 1);
    });

    it('does not claim that nothing changed when the answer is lost, and finds out on Try again', async () => {
        const screen = await review({ walk: {} });
        const { host, server, harness } = screen;
        server.answer = 0;
        await trim(screen);
        await saveWithoutDrive(screen);
        expect(id(host, 'map-trim-problem')!.textContent).toContain(nb['trim.unknown']);
        expect(id(host, 'map-trim-save')).toBeNull();
        expect(document.activeElement).toBe(id(host, 'map-trim-retry'));
        expect((await harness.store.trip('w1'))!.cut).toBeUndefined();
        // A try that fails as well keeps the button, and is said in a line of its own.
        const answer = harness.api.trimTrack;
        harness.api.trimTrack = async () => ({ status: 0 }) as never;
        const before = id(host, 'map-trim-problem');
        await press(id(host, 'map-trim-retry'));
        await vi.waitFor(() => expect(id(host, 'map-trim-problem')).not.toBe(before));
        expect(id(host, 'map-trim-problem')!.textContent).toContain(nb['trim.unknown']);
        expect(document.activeElement).toBe(id(host, 'map-trim-retry'));
        harness.api.trimTrack = answer;
        await press(id(host, 'map-trim-retry'));
        await vi.waitFor(() => expect(id(host, 'map-trim')).toBeNull());
        await settle();
        expect((await harness.store.trip('w1'))!.cut).toMatchObject({ toN: server.end + 1 });
        expect(distanceShown(host)).toContain('0,14');
    });

    /** The list of trips as the server answers it now: the summary of `w1` with the points up to `end`. */
    const listed = (end: number) => async () => ({
        status: 200,
        body: { trips: [detail('w1', end).body.trip], deleted: [], full: true, server_time: '2026-01-01T12:00:00Z' },
    });

    it('marks a walk cut in another browser when the list names it, and draws it cut', async () => {
        const screen = await review({ walk: {} });
        const { host, server, harness, ctl } = screen;
        // The line is read, and kept, while the walk is whole.
        expect((await ctl.trackOf('w1')).flat()).toHaveLength(POINTS.length);
        harness.api.list = listed(POINTS.length - 1);
        await ctl.refreshServerTrips();
        expect((await harness.store.trip('w1'))!.cut).toBeUndefined();

        server.end = 12;
        harness.api.list = listed(12);
        await ctl.refreshServerTrips();
        expect((await harness.store.trip('w1'))!.cut).toMatchObject({ toN: 13, distanceM: 144 });
        expect((await ctl.trackOf('w1')).flat()).toHaveLength(13);
        ctl.trips.closeReview();
        await ctl.trips.openReview('w1');
        await settle();
        expect(ctl.trips.state.review!.trip!.segments.flat()).toHaveLength(13);
        expect(distanceShown(host)).toContain('0,14');
    });

    describe('after a walk that ends in a drive (R45)', () => {
        /** The `uuid` `setupMap` gives the first walk. */
        const UUID = '33333333-3333-4333-8333-000000000001';

        /** Records `points` and saves them in the finish dialog. */
        async function walked({
            discovered = accountWith(0),
            points = POINTS,
            offline = false,
            summary = false,
            zone = undefined as { lat: number; lon: number; radius: number } | undefined,
        } = {}) {
            const harness = setupMap({ discovered });
            await harness.store.putMeta('zone-offered', 'upload');
            if (offline) for (let i = 0; i < 100; i++) harness.server.refuse({ status: 0 });
            if (summary)
                harness.server.refuse(
                    {
                        status: 200,
                        body: {
                            trip: { uuid: UUID, name: 'Heia' },
                            walk: { distance_m: 144, moving_s: 116, steps: null, ascent_m: 12, active_kcal: 9 },
                        },
                    },
                    'end',
                );
            harness.api.trip = async () => detail(UUID);
            harness.api.trimTrack = async () => detail(UUID);
            const asked = vi.fn(async (): Promise<Reply> => ({ status: 404 }));
            harness.api.trim = asked;
            const screen = await mountScreen(harness);
            if (zone) await screen.ctl.addZone(zone);
            await press(id(screen.host, 'map-record'));
            for (const point of points) {
                harness.clock((point.t - T0) / 1000);
                harness.fix(point);
                await settle();
            }
            await press(id(screen.host, 'map-finish'));
            await press(id(screen.host, 'map-finish-save'));
            await settle();
            return { ...screen, harness, asked };
        }

        const note = (host: HTMLElement) => id(host, 'map-note-trim');
        const button = (host: HTMLElement) => id(host, 'map-note-trim-open') as HTMLButtonElement;

        it('says so once it is sent, and opens the trimmer with the drive taken off and nothing saved', async () => {
            const { host, asked } = await walked();
            await vi.waitFor(() => expect(note(host)).not.toBeNull());
            expect(note(host)!.textContent).toContain(nb['map.note.ends_in_drive']);
            await vi.waitFor(() => expect(button(host).disabled).toBe(false));
            expect(button(host).textContent).toContain(nb['map.trips.trim']);

            await press(button(host));
            await vi.waitFor(() => expect(id(host, 'map-trim')).not.toBeNull());
            // The suggestion is taken: Save waits for no handle to be moved.
            await vi.waitFor(() => expect(id(host, 'map-trim-save')!.hasAttribute('disabled')).toBe(false));
            expect(id(host, 'trim-lost-to')!.textContent).toContain(nb['trim.lost'].split('{')[0]!);
            expect(id(host, 'trim-lost-from')!.textContent).toContain(nb['trim.nothing']);
            expect(asked).not.toHaveBeenCalled();
            expect(note(host)).toBeNull();

            // Opened again from the menu, the trimmer has nothing taken.
            await press(id(host, 'map-trim-cancel'));
            await press(id(host, `map-trip-menu-${UUID}`));
            await press(id(host, `map-trip-trim-${UUID}`));
            await measured(host);
            expect(id(host, 'map-trim-save')!.hasAttribute('disabled')).toBe(true);
        });

        it('never cuts this walk with the trimmer of another trip that was open', async () => {
            const screen = await walked();
            const { host, harness, ctl, asked } = screen;
            await vi.waitFor(() => expect(button(host).disabled).toBe(false));
            // Another trip, which only the server has, is in the trimmer with a cut made and not saved.
            const before = { ...harness.api };
            harness.api.trip = async (...of) => (of[0] === 'w1' ? detail('w1') : before.trip(...of));
            harness.api.trimTrack = async () => detail('w1');
            await ctl.trips.openReview('w1');
            await settle();
            await ctl.trips.openReview('w1', { trim: true });
            await vi.waitFor(() => expect(id(host, 'map-trim')).not.toBeNull());
            await measured(host);
            await cutDrive(host);
            const other = id(host, 'map-trim')!;

            const motion = easing();
            try {
                await press(button(host));
                await vi.waitFor(() => expect(ctl.trips.state.review!.uuid).toBe(UUID));
                await vi.waitFor(() => expect(ctl.trips.state.review!.trimming).toBeTruthy());
                await settle();
                // Whatever is still to be seen of the other trip's trimmer is out of reach, or gone.
                expect(other.isConnected && !other.closest('[inert]')).toBe(false);
            } finally {
                motion.stop();
            }
            expect(asked).not.toHaveBeenCalled();
        });

        it('waits offline until the walk is sent', async () => {
            const { host } = await walked({ offline: true });
            await vi.waitFor(() => expect(note(host)).not.toBeNull());
            expect(button(host).disabled).toBe(true);
            expect(button(host).textContent).toContain(nb['map.trips.trim_waiting']);
            expect(id(host, 'map-saved-local')?.textContent).toContain('00:03:00');
            expect(id(host, 'map-saved-summary')).toBeNull();
        });

        it('words a long standstill as one', async () => {
            vi.mocked(openTrimmer).mockResolvedValue({
                suggested: { from: null, to: 12, toReason: 'standstill' },
                measure: () => null,
            });
            const { host } = await walked({ summary: true });
            await vi.waitFor(() => expect(note(host)).not.toBeNull());
            expect(note(host)!.textContent).toContain(nb['map.note.ends_in_standstill']);
            await vi.waitFor(() => expect(id(host, 'map-saved-summary')?.textContent).toContain('9 kcal'));
            expect(id(host, 'map-saved-publish')).toBeNull();
        });

        it('is not said to a guest, nor of a walk that ends on foot', async () => {
            const guest = await walked({ discovered: GUEST_PAGE });
            expect(note(guest.host)).toBeNull();
            expect(id(guest.host, 'map-saved-publish')).toBeNull();
            expect(id(guest.host, 'map-saved-stats')).toBeNull();
            expect(id(guest.host, 'map-saved-local')?.textContent).toContain('00:03:00');
            expect(openTrimmer).not.toHaveBeenCalled();

            const onFoot = await walked({ points: POINTS.slice(0, 13) });
            await vi.waitFor(() => expect(openTrimmer).toHaveBeenCalled());
            await settle();
            expect(note(onFoot.host)).toBeNull();
        });

        it('shows the walk from the end reply and links to its own page until the account changes', async () => {
            const { host, ctl } = await walked({ points: POINTS.slice(0, 13), summary: true });
            await vi.waitFor(() => expect(id(host, 'map-saved-summary')?.textContent).toContain('9 kcal'));
            expect(id(host, 'map-saved-stats')?.getAttribute('href')).toBe('/turer/' + UUID);
            expect(id(host, 'map-saved-stats')?.textContent).toContain(nb['nav.stats']);
            expect(id(host, 'map-saved-local')).toBeNull();
            await ctl.accountFound(GUEST_PAGE);
            await settle();
            expect(id(host, 'map-saved-summary')).toBeNull();
            expect(id(host, 'map-saved-stats')).toBeNull();
        });

        it('offers publishing the newly synced walk until dismissed, never a waiting upload', async () => {
            const { host } = await walked({ points: POINTS.slice(0, 13) });
            await vi.waitFor(() =>
                expect(id(host, 'map-saved-publish')?.getAttribute('href')).toBe('/turer/' + UUID + '#suggest'),
            );
            await press(id(host, 'map-note-publish')!.querySelector('button'));
            await vi.waitFor(() => expect(id(host, 'map-saved-publish')).toBeNull());

            const offline = await walked({ points: POINTS.slice(0, 13), offline: true });
            await settle();
            expect(id(offline.host, 'map-saved-publish')).toBeNull();
            expect(id(offline.host, 'map-saved-local')?.textContent).toContain('00:02:00');
            expect(id(offline.host, 'map-saved-stats')).toBeNull();
        });

        it('judges only what leaves the device, never a fix in a hidden zone', async () => {
            const home = { ...POINTS.at(-1)!, radius: 200 };
            await walked({ zone: home });
            await vi.waitFor(() => expect(openTrimmer).toHaveBeenCalled());
            const judged = vi.mocked(openTrimmer).mock.calls[0]![0];
            expect(judged.length).toBeGreaterThan(0);
            expect(judged.length).toBeLessThan(POINTS.length);
            expect(judged.map((fix) => fix.t)).not.toContain(POINTS.at(-1)!.t);
        });

        it('saves the walk and says nothing when the trimmer cannot be had', async () => {
            vi.mocked(openTrimmer).mockRejectedValue(new Error('offline'));
            const { host, ctl } = await walked();
            await vi.waitFor(() => expect(openTrimmer).toHaveBeenCalled());
            await settle();
            expect(ctl.state.notes.saved?.uuid).toBe(UUID);
            expect(note(host)).toBeNull();
        });
    });

    it.each([
        { status: 200, cuts: true, said: 'trim.saved' },
        // The server cut, and the answer was lost.
        { status: 0, cuts: true, said: 'trim.unknown' },
        { status: 422, cuts: false, said: 'trim.refused' },
    ] as const)(
        'keeps the trimmer on Escape while it saves, and after the review is closed follows a $status',
        async ({ status, cuts, said }) => {
            const screen = await review({ walk: {} });
            const { host, server, harness, ctl } = screen;
            Object.assign(server, { answer: status, cuts });
            let answer = () => {};
            server.wait = new Promise<void>((resolve) => (answer = resolve));
            harness.api.list = () => listed(server.end)();
            await trim(screen);
            await saveWithoutDrive(screen);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
            await settle();
            expect(id(host, 'map-trim')).not.toBeNull();
            await press(id(host, 'map-review-close'));
            expect(ctl.trips.state.review).toBeNull();
            answer();
            await vi.waitFor(() => expect(id(host, 'map-toast')?.textContent).toContain(nb[said]));
            await settle();
            await vi.waitFor(async () =>
                expect((await harness.store.trip('w1'))!.cut?.toN).toBe(cuts ? server.end + 1 : undefined),
            );
            expect((await ctl.trackOf('w1')).flat()).toHaveLength(cuts ? server.end + 1 : POINTS.length);
        },
    );
});

describe('the weather', () => {
    const stopped = {
        west: 8.6,
        south: 61.45,
        east: 8.85,
        north: 61.55,
        zoom: 12,
        at: { lat: 61.50423, lon: 8.73161, zoom: 12 },
    };
    afterEach(() => vi.unstubAllGlobals());
    const stub = () => {
        // A tab that has asked nothing: one where everything was removed waits for the map to move (`weather/memory.ts`).
        sessionStorage.clear();
        // Only the clock, at the made-up forecast's noon; the timers stay real.
        vi.useFakeTimers({ now: NOON, toFake: ['Date'] });
        const asked: string[] = [];
        // With today, so that the panel has a tab to put the focus on.
        const today = { date: '2026-03-10', partial: true, sym: 'cloudy', tmin: 0, tmax: 4 };
        vi.stubGlobal('fetch', async (url: string) => {
            asked.push(url);
            // The radar does not reach the place: what it says is `WeatherChip.test.ts`'s and `WeatherBox.test.ts`'s.
            if (url.startsWith('/api/weather/rain'))
                return Response.json({ radar: 'none', expires: new Date(NOON + 180_000).toISOString() });
            return Response.json(url.endsWith('texts') ? nb : answer({ days: [today] }));
        });
        return asked;
    };

    /** A window that `matchMedia` calls a phone's or not; the answer turns it. */
    function windowOf(phone: boolean) {
        const listeners = new Set<() => void>();
        let narrow = phone;
        vi.stubGlobal('matchMedia', (query: string) => ({
            get matches() {
                return narrow && query.startsWith('(max-width: 743.98px)');
            },
            addEventListener: (_: string, listener: () => void) => listeners.add(listener),
            removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
        }));
        return async (next: boolean) => {
            narrow = next;
            listeners.forEach((listener) => listener());
            await settle();
        };
    }

    /** The screen with the chip up, where the map stopped. */
    async function withChip({ phone = false, harness = setupMap() } = {}) {
        const asked = stub();
        const turn = windowOf(phone);
        const screen = await mountScreen(harness, { weather: true });
        (started().onSettled as (view: typeof stopped) => void)(stopped);
        await vi.waitFor(() => expect(id(screen.host, 'map-weather')).not.toBeNull(), { timeout: 3000 });
        const weather = () => asked.filter((url) => url.startsWith('/api/weather'));
        return { ...screen, turn, asked, weather };
    }

    const panel = (host: HTMLElement) => id(host, 'map-weather-box');
    const focused = () => (document.activeElement as HTMLElement | null)?.dataset.testid;
    const classes = (host: HTMLElement) => id(host, 'map-screen')!.classList;
    const barOut = (host: HTMLElement) => host.querySelector('.map-bar')!.hasAttribute('inert');
    const escape = async (from: EventTarget = document) => {
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        from.dispatchEvent(event);
        await settle();
    };
    /** A press on the chip, until the panel is there with the focus on today's tab. */
    async function openPanel(host: HTMLElement) {
        await press(id(host, 'map-weather'));
        await vi.waitFor(() => expect(panel(host)?.querySelector('[role="tab"]')).toBe(document.activeElement));
        await settle();
    }
    const closed = (host: HTMLElement) => vi.waitFor(() => expect(panel(host)).toBeNull());

    it('follows where the map stops, on a site that has it switched on', async () => {
        const { host, weather } = await withChip();
        // On the map from outside the terrain: the phone's sheet has a row of the screen's grid (`weather-box.css`).
        expect(id(host, 'map-weather')!.parentElement).toBe(id(host, 'map-screen'));
        // The forecast and the radar's rain, of the same cell and in that order.
        expect(weather()).toEqual(['/api/weather?lat=61.50&lon=8.73', '/api/weather/rain?lat=61.50&lon=8.73']);
    });

    it('takes the chip away while the panel is open, and asks nothing for that', async () => {
        const { host, weather } = await withChip();
        await openPanel(host);
        expect(id(host, 'map-weather')).toBeNull();
        expect(panel(host)!.closest('.wx-stack')!.parentElement).toBe(id(host, 'map-screen'));
        await press(id(host, 'map-weather-close'));
        await closed(host);
        await vi.waitFor(() => expect(focused()).toBe('map-weather'));
        expect(weather()).toHaveLength(2);
    });

    it('closes the panel and only the panel by Escape, wherever the focus is', async () => {
        const screen = await withChip();
        screen.ctl.openPanel('finder');
        await settle();
        await openPanel(screen.host);
        // From 744 px the two stand side by side.
        expect(screen.ctl.state.panel).toBe('finder');
        expect(classes(screen.host).contains('forecasting')).toBe(false);
        (document.activeElement as HTMLElement).blur();

        await escape(document.body);
        await closed(screen.host);
        expect(screen.ctl.state.panel).toBe('finder');
        await vi.waitFor(() => expect(focused()).toBe('map-weather'));
        await escape();
        expect(screen.ctl.state.panel).toBe('none');
    });

    it('closes the layers panel before the forecast, one for each press', async () => {
        const { host } = await withChip();
        await openPanel(host);
        await openLayers(host);
        await escape();
        expect(id(host, 'map-layers')!.getAttribute('aria-expanded')).toBe('false');
        expect(panel(host)).not.toBeNull();
        await escape();
        await closed(host);
    });

    it('leaves Escape to a dialog on top of the panel', async () => {
        const screen = await withChip();
        await openPanel(screen.host);
        screen.ctl.state.dialog = { kind: 'still' };
        await settle();
        await escape();
        expect(panel(screen.host)).not.toBeNull();
        await escapeDialog(screen.host);
        await escape();
        await closed(screen.host);
    });

    it('has the finder or the sheet on a phone, the bar out for both', async () => {
        const screen = await withChip({ phone: true });
        screen.ctl.openPanel('finder');
        await settle();

        await openPanel(screen.host);
        expect(screen.ctl.state.panel).toBe('none');
        // Not on Find routes, which the closing of the finder would give the focus to.
        expect(focused()).toBeUndefined();
        expect(document.activeElement!.getAttribute('role')).toBe('tab');
        expect(classes(screen.host).contains('forecasting')).toBe(true);
        expect(classes(screen.host).contains('no-bar')).toBe(true);
        expect(barOut(screen.host)).toBe(true);

        screen.ctl.openPanel('finder');
        await settle();
        await closed(screen.host);
        expect(screen.ctl.state.panel).toBe('finder');
        expect(classes(screen.host).contains('forecasting')).toBe(false);
        expect(screen.weather()).toHaveLength(2);
    });

    it('closes the forecast when a wide window with both becomes a phone’s, and keeps it through other turns', async () => {
        const screen = await withChip({ phone: true });
        await openPanel(screen.host);
        await screen.turn(false);
        expect(panel(screen.host)).not.toBeNull();
        expect(barOut(screen.host)).toBe(false);
        screen.ctl.openPanel('finder');
        await settle();
        expect(panel(screen.host)).not.toBeNull();

        await screen.turn(true);
        await closed(screen.host);
        expect(screen.ctl.state.panel).toBe('finder');
        expect(screen.weather()).toHaveLength(2);
    });

    it('keeps the bar under the sheet while a walk is recorded, and gives the place back when it ends', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const screen = await withChip({ phone: true, harness });
        await press(id(screen.host, 'map-record'));
        await openPanel(screen.host);
        expect(barOut(screen.host)).toBe(false);
        expect(classes(screen.host).contains('no-bar')).toBe(false);

        await press(id(screen.host, 'map-finish'));
        await press(id(screen.host, 'map-finish-discard'));
        await press(id(screen.host, 'map-discard-confirm'));
        await closed(screen.host);
        expect(barOut(screen.host)).toBe(false);
        expect(focused()).toBe('map-record');
    });

    it('has one sheet at a time on a phone: the forecast or a half of the bar', async () => {
        const harness = setupMap({ follows: { follow: () => silentRoute(), distanceToLine: () => null } });
        const screen = await withChip({ phone: true, harness });
        await screen.ctl.trips.startFollowOuting(
            async () => ({
                id: 'o1',
                revision: '7',
                name: 'Rundtur',
                start: [10, 60],
                marks: [],
                credit: '',
                line: [[[10, 60], [10, 60.01]]], // prettier-ignore
                segments: [[[10, 60], [10, 60.01]]], // prettier-ignore
            }),
            () => true,
        );
        await settle();
        await press(id(screen.host, 'map-pair-route'));
        await openPanel(screen.host);
        expect(id(screen.host, 'map-route-sheet')).toBeNull();
    });

    it('is neither fetched nor asked about on a site that has it off', async () => {
        const asked = stub();
        const { host } = await mountScreen(setupMap(), { weather: false });
        (started().onSettled as (view: typeof stopped) => void)(stopped);
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(id(host, 'map-weather')).toBeNull();
        expect(asked.filter((url) => url.includes('weather'))).toEqual([]);
    });
});

describe('share view button', () => {
    const realMatchMedia = window.matchMedia;
    const realShare = Object.getOwnPropertyDescriptor(navigator, 'share');
    const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

    afterEach(() => {
        window.matchMedia = realMatchMedia;
        if (realShare) Object.defineProperty(navigator, 'share', realShare);
        else delete (navigator as unknown as Record<string, unknown>).share;
        if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard);
        else delete (navigator as unknown as Record<string, unknown>).clipboard;
    });

    function setPointer(coarse: boolean) {
        window.matchMedia = vi.fn((query: string) => ({
            matches: query === '(pointer: coarse)' ? coarse : false,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
        })) as unknown as typeof window.matchMedia;
    }

    it('is last in map-tools and copies the full URL of an untouched map on desktop', async () => {
        setPointer(false);
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

        const { host } = await mountScreen();
        await settle();

        const tools = id(host, 'map-tools')!;
        const buttons = [...tools.querySelectorAll('button')];
        const shareBtn = id(host, 'map-view-share')!;
        expect(buttons.at(-1)).toBe(shareBtn);
        expect(shareBtn.getAttribute('aria-label')).toBe(nb['map.tools.share']);
        expect(shareBtn.getAttribute('title')).toBe(nb['map.tools.share']);

        await press(shareBtn);
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(writeText).toHaveBeenCalledWith(`${location.origin}/kart#12/60.2/10.3`);
        expect(id(host, 'map-toast')?.textContent?.trim()).toBe(nb['map.tools.share_copied']);
    });

    it('announces when the clipboard refuses the write', async () => {
        setPointer(false);
        const writeText = vi.fn().mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

        const { host } = await mountScreen();
        await settle();

        await press(id(host, 'map-view-share'));
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(id(host, 'map-toast')?.textContent?.trim()).toBe(nb['map.tools.share_failed']);
    });

    it('uses navigator.share on a touch device and stays silent on AbortError', async () => {
        setPointer(true);
        const share = vi.fn().mockResolvedValue(undefined);
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'share', { value: share, configurable: true });
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

        const { host } = await mountScreen();
        await settle();

        await press(id(host, 'map-view-share'));
        expect(share).toHaveBeenCalledTimes(1);
        expect(share).toHaveBeenCalledWith({ url: `${location.origin}/kart#12/60.2/10.3` });
        expect(writeText).not.toHaveBeenCalled();
        expect(id(host, 'map-toast')).toBeNull();

        // Dismissing the native share sheet is silent.
        share.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'));
        await press(id(host, 'map-view-share'));
        expect(writeText).not.toHaveBeenCalled();
        expect(id(host, 'map-toast')).toBeNull();

        // Any other share failure falls back to clipboard.
        share.mockRejectedValueOnce(new DOMException('Not allowed', 'NotAllowedError'));
        await press(id(host, 'map-view-share'));
        expect(writeText).toHaveBeenCalledWith(`${location.origin}/kart#12/60.2/10.3`);
        expect(id(host, 'map-toast')?.textContent?.trim()).toBe(nb['map.tools.share_copied']);
    });
});

// What docs/accessibility.md asks of the map itself: words for what is drawn, a question before something is lost, and a focus
// that is never dropped.
describe('the map for somebody who does not see it or uses the keyboard alone', () => {
    const zoneAt = (zone: number) => ({
        id: zone,
        lat: START.lat,
        lon: START.lon,
        radius: 300,
        shift: { bearing: 0, fraction: 0.3 },
    });
    async function zoned(harness: Harness = setupMap(), zones = [1, 2]) {
        for (const zone of zones) await harness.store.putZone(zoneAt(zone));
        const screen = await mountScreen(harness);
        id(screen.host, 'map-menu')!.focus();
        await press(id(screen.host, 'map-menu'));
        await press(id(screen.host, 'map-menu-settings'));
        return screen;
    }
    const question = (host: HTMLElement) => id(host, 'map-zone-question')!;
    /** The live regions that hold words now. */
    const said = (host: HTMLElement) =>
        [...host.querySelectorAll('[role="status"]')].map((region) => region.textContent!.trim()).filter(Boolean);

    it('describes what the map shows when it has come to rest, on its canvas', async () => {
        const { host, ctl } = await mountScreen();
        const about = id(host, 'map-about')!;
        expect(about.closest('[role="status"], [aria-live]'), 'it is no live region').toBeNull();
        expect(about.textContent).toBe('');
        const { onRest } = map.started[0] as unknown as { onRest: (about: object) => void };
        onRest({ lat: 61.5, lon: 8.75, near: 'Gjendesheim', width: 4200 });
        await settle();
        expect(about.textContent!.replaceAll('\u00a0', ' ')).toBe(
            `Nærmest midten er Gjendesheim. Kartet er omtrent 4,2 km bredt. Nord er opp. ${nb['map.about.keys']} ${nb['map.about.routes']}`,
        );
        onRest({ lat: 61.5, lon: 8.75, near: null, width: 800 });
        ctl.state.position = { ...fixAt(0, 0), lat: 61.5, lon: 8.76 };
        await settle();
        expect(about.textContent).toContain('Midten er 61,5° nord og 8,75° øst.');
        expect(about.textContent!.replaceAll('\u00a0', ' ')).toMatch(/Du er 5\d0 m fra midten\./);
    });

    it('names the hidden zones, and asks before one is removed', async () => {
        const { host, ...harness } = await zoned();
        const row = id(host, 'map-zone-2')!;
        expect(row.querySelector('h4')!.textContent).toBe('Skjult område 2');
        expect(accessibleName(id(host, 'map-zone-remove-2')!)).toBe('Fjern området, Skjult område 2');
        expect(row.querySelector('label')!.textContent!.trim()).toMatch(/^Radius: 300.m, Skjult område 2$/);

        id(host, 'map-zone-remove-1')!.focus();
        await press(id(host, 'map-zone-remove-1'));
        expect(question(host).textContent).toContain('Skjult område 1 fjernes.');
        expect(await harness.store.zones(), 'nothing is done yet').toHaveLength(2);
        const dialog = question(host).closest('dialog')!;
        dialog.removeAttribute('open');
        dialog.dispatchEvent(new Event('close'));
        await settle();
        expect(await harness.store.zones()).toHaveLength(2);

        await press(id(host, 'map-zone-remove-1'));
        id(host, 'map-zone-remove-1')!.focus();
        await press(id(host, 'map-zone-question-yes'));
        expect((await harness.store.zones()).map((zone) => zone.id)).toEqual([2]);
        expect(document.activeElement).toBe(id(host, 'map-zone-remove-2'));
        expect(said(host)).toContain('Skjult område 1 er fjernet.');
        expect(id(host, 'map-settings')!.querySelector('[role="status"]'), 'it is said in the dialog').not.toBeNull();

        await press(id(host, 'map-zone-remove-2'));
        id(host, 'map-zone-remove-2')!.focus();
        await press(id(host, 'map-zone-question-yes'));
        expect(document.activeElement).toBe(id(host, 'map-zone-add'));
    });

    it('asks before the points of a zone are deleted from the account, and keeps the focus on its button', async () => {
        const harness = setupMap({ discovered: accountWith(0) });
        const clean = vi.spyOn(harness.ctl, 'cleanZone');
        const { host } = await zoned(harness);
        await press(id(host, 'map-zone-clean-2'));
        expect(question(host).textContent).toContain('Punktene i Skjult område 2 slettes fra turene på kontoen din.');
        expect(question(host).textContent).toContain('Det kan ikke angres.');
        expect(clean).not.toHaveBeenCalled();
        id(host, 'map-zone-clean-2')!.focus();
        let list!: () => void;
        harness.api.list = () =>
            new Promise((resolve) => (list = () => resolve({ status: 200, body: { trips: [], full: true } })));
        await press(id(host, 'map-zone-question-yes'));
        expect(clean).toHaveBeenCalledWith(2);
        // `disabled` would drop the focus while the server works.
        const button = id(host, 'map-zone-clean-2') as unknown as HTMLButtonElement;
        expect([button.disabled, button.getAttribute('aria-disabled')]).toEqual([false, 'true']);
        expect(document.activeElement).toBe(button);
        await press(button);
        expect(question(host)).toBeNull();
        list();
        await vi.waitFor(() => expect(said(id(host, 'map-settings')!)).toContain('Turer renset: 0.'));
    });

    it('takes the focus to the bar of the zone, lets Escape leave it, and brings it back to the zones', async () => {
        const { host, ctl } = await zoned(setupMap(), []);
        await press(id(host, 'map-zone-add'));
        const bar = host.querySelector<HTMLElement>('.map-placing-bar')!;
        expect(document.activeElement).toBe(bar);
        expect(bar.getAttribute('role')).toBe('group');
        const named = document.getElementById(bar.getAttribute('aria-labelledby')!)!;
        expect(named.textContent).toBe(nb['map.zone.place_hint']);
        // Shift and Tab from the bar is the map, whose keys it is about.
        expect(host.querySelector('.map-canvas')!.nextElementSibling!.contains(bar)).toBe(true);

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await settle();
        expect([ctl.state.placing, ctl.state.panel]).toEqual([null, 'settings']);
        expect(document.activeElement).toBe(id(host, 'map-zone-add'));

        await press(id(host, 'map-zone-add'));
        await press(id(host, 'map-zone-confirm'));
        expect(document.activeElement).toBe(id(host, 'map-zone-radius-1'));

        (document.activeElement as HTMLElement).blur();
        ctl.openPanel('none');
        await settle();
        expect(document.activeElement).toBe(id(host, 'map-menu'));
    });

    it('says that everything is gone from the device, where it was asked for', async () => {
        const { host, ctl } = await zoned();
        await press(id(host, 'map-remove-all'));
        await press(id(host, 'map-remove-all-confirm'));
        await vi.waitFor(() => expect(said(id(host, 'map-settings')!)).toContain(nb['map.settings.removed_all']));
        ctl.openPanel('none');
        await settle();
        ctl.openPanel('settings');
        await settle();
        expect(said(id(host, 'map-settings')!)).not.toContain(nb['map.settings.removed_all']);
    });

    it('leaves the words of something that went wrong three times as long as a confirmation', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const { host, ctl } = await mountScreen();
        ctl.state.notes.discarded = true;
        ctl.state.sharing.failures++;
        await settle();
        const toasts = () =>
            [...host.querySelectorAll('[data-testid="map-toast"]')].map((one) => one.textContent!.trim());
        expect(toasts()).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(6_000);
        await settle();
        expect(toasts()).toEqual([nb['map.trips.share_failed']]);
        await vi.advanceTimersByTimeAsync(10_000);
        await settle();
        expect(toasts()).toEqual([]);
    });

    it('moves the tools that do not fit beside the radar’s in the lowest window to the layers panel', async () => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: query === '(max-height: 303px)',
            media: query,
            addEventListener() {},
            removeEventListener() {},
        }));
        try {
            const { ctl } = setupMap();
            await ctl.init();
            const ui = reactive({ layersOpen: false, fullscreen: false, radarTool: '', radarOn: false });
            const view = reactive({ mode: '2d', bearing: 0, atMinZoom: false, atMaxZoom: false });
            const host = mountPage(MapTools, { ctl, ui, view, reviewing: false, bare: false });
            const tools = () =>
                [...id(host, 'map-tools')!.querySelectorAll<HTMLElement>('button')]
                    .filter((button) => !button.closest('[inert]'))
                    .map((button) => button.dataset.testid);
            expect(tools(), 'they fit').toEqual([
                'map-layers',
                'map-3d',
                'map-zoom-in',
                'map-zoom-out',
                'map-view-share',
            ]);
            ui.radarTool = 'Nedbørradar';
            ui.layersOpen = true;
            await settle();
            expect(tools()).toEqual(['map-layers', 'map-radar-toggle']);
            const panel = id(host, 'map-layers-menu')!;
            for (const moved of ['map-3d', 'map-view-share'])
                expect(panel.querySelector(`[data-testid="${moved}"]`), moved).not.toBeNull();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('takes the focus of a note that is closed to the next one, and then to the walk', async () => {
        const { host, ctl } = await mountScreen();
        ctl.state.notes.otherTab = ctl.state.notes.exportFailed = true;
        await settle();
        const closes = () => [
            ...host.querySelectorAll<HTMLElement>('.map-walk-notes [data-row]:not([inert]) .map-note-close'),
        ];
        const [first, second] = closes();
        // Two notes have a button each, and the name says which.
        expect(first!.getAttribute('aria-label')).toBe(`${nb['nav.close']}: ${nb['map.note.other_tab']}`);
        expect(second!.getAttribute('aria-label')).toBe(`${nb['nav.close']}: ${nb['map.error.export_failed']}`);
        first!.focus();
        await press(first!);
        expect(document.activeElement).toBe(second);
        await press(second!);
        expect(closes()).toEqual([]);
        expect(document.activeElement).toBe(id(host, 'map-record'));
    });

    it('reads only what is new among the notes, and no count that grows', async () => {
        const { host, ctl } = await mountScreen();
        const region = host.querySelector('.map-walk-notes')!;
        expect(region.getAttribute('aria-atomic')).toBe('false');
        Object.assign(ctl.state.sync, { status: 'waiting', waiting: 4 });
        await settle();
        const note = () => region.querySelector('[data-row="waiting"]');
        const row = note()!;
        const heard = () =>
            [...row.querySelectorAll('span')]
                .filter((span) => !span.closest('[aria-hidden="true"]'))
                .map((span) => span.textContent)
                .join('');
        expect(row.textContent).toContain('4');
        expect(heard()).toBe(nb['map.note.waits']);
        // The next try is over in a moment, and the note stands through it.
        Object.assign(ctl.state.sync, { status: 'sending', waiting: 8 });
        await settle();
        expect(note()).toBe(row);
        expect(heard()).toBe(nb['map.note.waits']);
        Object.assign(ctl.state.sync, { status: 'idle', waiting: 0 });
        await settle();
        expect(note()?.closest('[inert]') ?? null).toBe(note());
    });

    it('says what the heatmap asks of a guest in a region that was there', async () => {
        const { host } = await mountScreen();
        await press(id(host, 'map-layers'));
        const regions = [...id(host, 'map-layers-menu')!.querySelectorAll('[role="status"]')];
        await press(id(host, 'map-layer-heatmap'));
        const words = regions.find((region) => region.textContent!.includes(nb['map.guest.sign_in_for']));
        expect(words).toBeDefined();
        expect(words!.querySelector('a'), 'the link is beside what is said').toBeNull();
        expect(id(host, 'map-heat-signin')!.querySelector('a')!.textContent).toBe(nb['nav.login']);
    });
});
