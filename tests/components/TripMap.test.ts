// The map component of the page: what it asks for and when, and what it tells the visitor about the
// map in a live region (failed, no WebGL, no 3D, little detail outside Norway), in four languages.
// The map's own code is a stand-in here: it needs WebGL; tests/browser/map.spec.ts runs the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { defineComponent, h, shallowRef } from 'vue';
import TripMap from '../../resources/js/components/TripMap.vue';
import { createTripCursor } from '../../resources/js/gpx/cursor';
import { forgetStyle } from '../../resources/js/gpx/map-style';
import { drawingStart } from '../../resources/js/gpx/viewer';
import type { TripMapStatus } from '../../resources/js/map';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nn from '../../lang/nn.json';
import nb from '../../lang/nb.json';
import { fixtureTrack, idleEditing, openDrawn } from '../unit/support';
import { mountPage, nextTick, unmountPages } from './mount';

const started = vi.hoisted(() => ({
    calls: [] as Array<{ onStatus(status: unknown): void; [key: string]: unknown }>,
    destroyed: 0,
    stopped: 0,
    fail: false,
    suggestions: [] as unknown[],
}));
vi.mock('../../resources/js/map', () => ({
    startTripMap: (options: (typeof started.calls)[number]) => {
        if (started.fail) throw new Error('no map today');
        started.calls.push(options);
        return {
            destroy: () => void started.destroyed++,
            setTrack: () => {},
            watchView: () => () => {},
            stop: () => void started.stopped++,
            setSuggestions: (suggestions: unknown) => void started.suggestions.push(suggestions),
        };
    },
}));

const track = await fixtureTrack('loop');
const quiet: TripMapStatus = {
    mode: '2d',
    terrain: 'off',
    noWebgl: false,
    outsideNorway: false,
    noPosition: false,
    tilesLost: false,
};

// Reset before each test, not after: the mounted app of the last test is taken away by a hook of
// `mount.ts` that may run after one here, and that unmount must not count against the next test.
beforeEach(() => {
    forgetStyle(); // each test is a new page load: the page keeps the style it fetched
    started.calls.length = 0;
    started.destroyed = 0;
    started.stopped = 0;
    started.fail = false;
    started.suggestions.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

function mount(locale = 'nb', messages: Record<string, string> = nb) {
    const fetched = vi.fn(async () => Response.json({ version: 8 }));
    vi.stubGlobal('fetch', fetched);
    const cursor = createTripCursor();
    const editing = idleEditing();
    const host = mountPage(
        TripMap,
        { track, suggestions: [], cursor, editing, tilesUrl: '/tiles' },
        { locale, messages },
    );
    return { host, fetched, cursor, editing };
}

const notes = (host: HTMLElement) => host.querySelector('[data-map="notes"]')!;
const note = (host: HTMLElement, name: string) => notes(host).querySelector(`[data-map="${name}"]`);
const settle = () => vi.waitFor(() => expect(started.calls).toHaveLength(1));

describe('starting', () => {
    it('fetches the style from our own origin and starts the map with what the page gave it', async () => {
        const { host, fetched, cursor, editing } = mount('nn', nn);

        await settle();

        expect(fetched.mock.calls).toEqual([
            [
                '/map/outdoor.json',
                {
                    credentials: 'omit',
                    referrerPolicy: 'no-referrer',
                    redirect: 'error',
                    signal: expect.any(AbortSignal),
                },
            ],
        ]);
        expect(started.calls[0]).toMatchObject({
            host: host.querySelector('[data-map="host"]'),
            track,
            style: { version: 8 },
            tilesUrl: '/tiles',
            locale: 'nn',
            cursor,
        });
        // Identity, not deep equality: an editor holds refs, and comparing them walks Vue's internals.
        expect(started.calls[0]!.editing).toBe(editing);
        expect(host.querySelector('[data-map="host"]')!.getAttribute('data-map-phase')).toBe('shown');
    });

    it('says the map is loading until it is there, in a live region that exists from the start', async () => {
        const { host } = mount();

        expect(notes(host).getAttribute('role')).toBe('status');
        expect(notes(host).textContent).toContain('Laster kartet');
        await settle();
        await nextTick();
        expect(notes(host).textContent).not.toContain('Laster kartet');
    });

    it('takes the map away when the component goes', async () => {
        mount();
        await settle();

        unmountPages();

        expect(started.destroyed).toBe(1);
    });

    it('starts no map if the component went before the code and the style arrived', async () => {
        let release!: () => void;
        const slow = new Promise<Response>((resolve) => (release = () => resolve(Response.json({ version: 8 }))));
        vi.stubGlobal(
            'fetch',
            vi.fn(() => slow),
        );
        mountPage(TripMap, {
            track,
            suggestions: [],
            cursor: createTripCursor(),
            editing: idleEditing(),
            tilesUrl: '/tiles',
        });

        unmountPages();
        release();
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(started.calls).toHaveLength(0);
    });
});

describe('a map that was lost on the way', () => {
    const phase = (host: HTMLElement) => host.querySelector('[data-map="host"]')!.getAttribute('data-map-phase');
    const again = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-map="again"]');
    const lost = () => Promise.reject(new TypeError('Failed to fetch'));
    /** The trip on a page whose network drops the first `times` requests for the style. */
    async function mountLost(times = 1, opened = track, provide?: Record<symbol, unknown>) {
        const fetched = vi.fn(async () => Response.json({ version: 8 }));
        for (let i = 0; i < times; i++) fetched.mockImplementationOnce(lost);
        vi.stubGlobal('fetch', fetched);
        const shown = shallowRef(opened);
        const props = { suggestions: [], cursor: createTripCursor(), editing: idleEditing(), tilesUrl: '/tiles' };
        const host = mountPage(
            defineComponent({ provide, setup: () => () => h(TripMap as never, { ...props, track: shown.value }) }),
        );
        await vi.waitFor(() => expect(note(host, 'failed')).not.toBeNull());
        expect(note(host, 'failed')!.textContent).toContain(nb['gpx.map.failed']);
        return { host, fetched, shown };
    }
    beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
    afterEach(() => {
        // Before the clock is real again, so that no try is left on it.
        unmountPages();
        vi.useRealTimers();
    });

    it('offers another try when a map script hangs and mounts only once when it arrives late', async () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const requested = vi.fn();
        vi.doMock('../../resources/js/map/edit-tools', async () => {
            requested();
            await held;
            return { Dock: undefined };
        });
        try {
            const { host } = mount();
            await vi.waitFor(() => expect(requested).toHaveBeenCalledTimes(1));
            await vi.advanceTimersByTimeAsync(30_000);
            expect(phase(host)).toBe('failed');
            expect(again(host)).not.toBeNull();
            again(host)!.click();
            release();
            await settle();
            await vi.advanceTimersByTimeAsync(90_000);
            expect(phase(host)).toBe('shown');
            expect(started.calls).toHaveLength(1);
        } finally {
            release();
            vi.doUnmock('../../resources/js/map/edit-tools');
        }
    });

    it('is there when the connection is back', async () => {
        const { host } = await mountLost();
        window.dispatchEvent(new Event('online'));
        window.dispatchEvent(new Event('online'));
        await settle();
        await nextTick();
        expect(phase(host)).toBe('shown');
        expect(note(host, 'failed')).toBeNull();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(started.calls).toHaveLength(1);
    });

    it('is there by itself after a while, and the note stands still until then', async () => {
        const { host } = await mountLost(2);
        const said = note(host, 'failed');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(note(host, 'failed'), 'a new element would be read aloud again').toBe(said);
        await vi.advanceTimersByTimeAsync(15_000);
        await settle();
        await nextTick();
        expect(phase(host)).toBe('shown');
    });

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])('has a "Try again" in %s', (_locale, messages) => {
        expect(messages['gpx.map.retry']).toBe(messages['map.note.tiles_retry']);
    });

    it('is asked for with "Try again", which says that it is loading and keeps the focus', async () => {
        const { host, fetched } = await mountLost(2);
        expect(again(host)!.textContent!.trim()).toBe(nb['gpx.map.retry']);
        again(host)!.focus();
        again(host)!.click();
        await nextTick();
        expect(notes(host).textContent).toContain(nb['gpx.map.loading']);
        expect(document.activeElement).toBe(notes(host));

        await vi.waitFor(() => expect(again(host)).not.toBeNull());
        expect([fetched.mock.calls.length, started.calls.length]).toEqual([2, 0]);
        again(host)!.click();
        await settle();
        await nextTick();
        expect(phase(host)).toBe('shown');
    });

    it('keeps the focus beside the map when it comes by itself while the button has it', async () => {
        const { host } = await mountLost();
        again(host)!.focus();
        window.dispatchEvent(new Event('online'));
        await settle();
        await nextTick();
        expect(again(host)).toBeNull();
        expect(document.activeElement).toBe(notes(host));
    });

    it('takes the focus from nothing else when it comes', async () => {
        const { host } = await mountLost();
        const elsewhere = document.body.appendChild(document.createElement('button'));
        elsewhere.focus();
        window.dispatchEvent(new Event('online'));
        await settle();
        await nextTick();
        expect(again(host)).toBeNull();
        expect(document.activeElement).toBe(elsewhere);
        elsewhere.remove();
    });

    it('shows the trip as it is when the map comes, with the edits made without one', async () => {
        const { shown } = await mountLost();
        const edited = { ...track };
        shown.value = edited;
        await nextTick();
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(started.calls[0]!.track).toBe(edited);
    });

    it('still opens a new drawing where the device was: the position is handed out once', async () => {
        const place = Promise.resolve({ lat: 61.5, lon: 8.8 });
        const take = vi.fn<() => typeof place | null>(() => null).mockReturnValueOnce(place);
        await mountLost(2, (await openDrawn()).track(), { [drawingStart as symbol]: take });
        await vi.advanceTimersByTimeAsync(20_000);
        await settle();
        expect(take).toHaveBeenCalledTimes(1);
        expect(started.calls[0]!.opening).toBe(place);
    });

    it('is not asked for again when its code came and could not draw the trip', async () => {
        started.fail = true;
        const { host, fetched } = mount();
        await vi.waitFor(() => expect(note(host, 'failed')).not.toBeNull());
        expect(again(host)).toBeNull();
        started.fail = false;
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect([fetched.mock.calls.length, started.calls.length]).toEqual([1, 0]);
    });

    it('is not asked for once the trip is closed', async () => {
        const { fetched } = await mountLost();
        unmountPages();
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect([fetched.mock.calls.length, started.calls.length]).toEqual([1, 0]);
    });
});

describe('what it says', () => {
    it('says nothing when all is well', async () => {
        const { host } = mount();
        await settle();

        started.calls[0]!.onStatus(quiet);
        await nextTick();

        expect(note(host, 'failed')).toBeNull();
        expect(note(host, 'no-webgl')).toBeNull();
        expect(note(host, 'no-3d')).toBeNull();
        expect(note(host, 'low-detail')).toBeNull();
        expect(notes(host).textContent!.trim()).toBe('');
    });

    it.each([
        ['nb', nb, 'Kartet kunne ikke lastes'],
        ['nn', nn, 'Kartet kunne ikkje lastast'],
        ['en', en, 'The map could not be loaded'],
        ['es', es, 'No se pudo cargar el mapa'],
    ])('says in %s that the map could not be had, when its code throws', async (locale, messages, words) => {
        started.fail = true;
        const { host } = mount(locale, messages);

        await vi.waitFor(() => expect(note(host, 'failed')).not.toBeNull());

        expect(note(host, 'failed')!.textContent).toContain(words);
        expect(host.querySelector('[data-map="host"]')!.getAttribute('data-map-phase')).toBe('failed');
    });

    it('says the map could not be had when the style does not come', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response('', { status: 404 })),
        );
        const host = mountPage(TripMap, {
            track,
            suggestions: [],
            cursor: createTripCursor(),
            editing: idleEditing(),
            tilesUrl: '/tiles',
        });

        await vi.waitFor(() => expect(note(host, 'failed')).not.toBeNull());
        expect(started.calls).toHaveLength(0);
    });

    it('says why there is no 3D, and the page stays a 2D map', async () => {
        const { host } = mount('en', en);
        await settle();

        started.calls[0]!.onStatus({ ...quiet, mode: '3d', terrain: 'unavailable' });
        await nextTick();

        expect(note(host, 'no-3d')!.textContent).toContain('3D is not available');
        expect(host.querySelector('[data-map="host"]')!.getAttribute('data-map-terrain')).toBe('unavailable');
    });

    it('says a browser without WebGL cannot show the map, and that the numbers and graph still work', async () => {
        const { host } = mount('es', es);
        await settle();

        started.calls[0]!.onStatus({ ...quiet, noWebgl: true });
        await nextTick();

        expect(note(host, 'no-webgl')!.textContent).toContain('WebGL');
    });

    it('does not add "no 3D" to "no WebGL": with no map at all, one line says it', async () => {
        const { host } = mount('nb', nb);
        await settle();

        started.calls[0]!.onStatus({ ...quiet, noWebgl: true, terrain: 'unavailable' });
        await nextTick();

        expect(note(host, 'no-webgl')).not.toBeNull();
        expect(note(host, 'no-3d')).toBeNull();
    });

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])(
        'says in %s that tiles not seen before are missing while the device is offline, and stops when it is back',
        async (locale, messages) => {
            const { host } = mount(locale, messages);
            await settle();
            started.calls[0]!.onStatus(quiet);
            await nextTick();
            expect(note(host, 'offline')).toBeNull();

            window.dispatchEvent(new Event('offline'));
            await nextTick();
            expect(note(host, 'offline')!.textContent!.trim()).toBe(messages['gpx.map.offline']);

            window.dispatchEvent(new Event('online'));
            await nextTick();
            expect(note(host, 'offline')).toBeNull();
        },
    );

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])('says in %s that parts of the map are missing, and in one line when it is offline', async (locale, messages) => {
        const { host } = mount(locale, messages);
        await settle();
        started.calls[0]!.onStatus({ ...quiet, tilesLost: true });
        await nextTick();
        expect(note(host, 'tiles-lost')!.textContent!.trim()).toBe(messages['gpx.map.tiles_lost']);

        window.dispatchEvent(new Event('offline'));
        await nextTick();
        expect(note(host, 'tiles-lost')).toBeNull();
        expect(note(host, 'offline')).not.toBeNull();
        window.dispatchEvent(new Event('online'));

        started.calls[0]!.onStatus(quiet);
        await nextTick();
        expect(note(host, 'tiles-lost')).toBeNull();
    });

    it('says it from the start when the page opens with no network', async () => {
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        try {
            const { host } = mount();
            await settle();

            expect(note(host, 'offline')!.textContent!.trim()).toBe(nb['gpx.map.offline']);
        } finally {
            vi.restoreAllMocks();
        }
    });

    it.each([
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ])('says in %s that no position was found, for as long as the map does', async (locale, messages) => {
        const { host } = mount(locale, messages);
        await settle();

        started.calls[0]!.onStatus({ ...quiet, noPosition: true });
        await nextTick();
        expect(note(host, 'no-position')!.textContent!.trim()).toBe(messages['gpx.map.no_position']);

        started.calls[0]!.onStatus(quiet);
        await nextTick();
        expect(note(host, 'no-position')).toBeNull();
    });

    it('says a trip outside Norway has little detail', async () => {
        const { host } = mount('nb', nb);
        await settle();

        started.calls[0]!.onStatus({ ...quiet, outsideNorway: true });
        await nextTick();

        expect(note(host, 'low-detail')!.textContent).toContain('Utenfor Norge');
        // And it goes again when the next status no longer says so.
        started.calls[0]!.onStatus(quiet);
        await nextTick();
        expect(note(host, 'low-detail')).toBeNull();
    });
});

// Up to 919 px the editing map has no play controls (`trip-map.css`), so nothing may play there either.
describe('editing on a phone', () => {
    /** A window that `matchMedia` calls a phone's or not, and that can be turned. */
    function screenOf(narrow: boolean) {
        // The map and the dock both listen for a resize.
        const query = Object.assign(new EventTarget(), { matches: narrow });
        vi.stubGlobal('matchMedia', () => query);
        return (next: boolean) => {
            query.matches = next;
            query.dispatchEvent(new Event('change'));
        };
    }

    /** Presses `key` on an element inside the map, and says whether the press was kept from the viewer. */
    function held(host: HTMLElement, key: string, on = 'div', modifiers: KeyboardEventInit = {}): boolean {
        const target = document.createElement(on);
        host.querySelector('[data-map="host"]')!.append(target);
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers });
        target.dispatchEvent(event);
        target.remove();
        return event.defaultPrevented;
    }

    it('stops the playback when editing starts, and keeps K and Space from starting it again', async () => {
        screenOf(true);
        const { host, editing } = mount();
        await settle();
        expect([held(host, 'k'), held(host, ' ')]).toEqual([false, false]);
        expect(host.querySelector('section.map')!.hasAttribute('data-map-editing')).toBe(false);

        editing.on.value = true;
        await nextTick();

        expect(started.stopped).toBe(1);
        expect(host.querySelector('section.map')!.hasAttribute('data-map-editing')).toBe(true);
        expect([held(host, 'k'), held(host, 'K'), held(host, ' ')]).toEqual([true, true, true]);
        // Space presses the button that has the focus, and the other keys are not for playing.
        expect([held(host, ' ', 'button'), held(host, 'f'), held(host, 'Enter', 'button')]).toEqual([
            false,
            false,
            false,
        ]);
    });

    // WCAG 2.1.4: kart3d's letters act from the map and its own buttons, and the editor's dock lies in the same element.
    it('keeps the map’s letters from the editor’s own controls, and nothing else', async () => {
        screenOf(false);
        const { host, editing } = mount();
        await settle();
        editing.on.value = true;
        await nextTick();
        const from = (where: string, key: string) => {
            const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
            host.querySelector(where)!.dispatchEvent(event);
            return event.defaultPrevented;
        };
        const tool = '.drawing-dock button';
        expect(['f', 'S', '3', '-', '?'].map((key) => from(tool, key))).toEqual([true, true, true, true, true]);
        expect(['Enter', ' ', 'Tab', 'ArrowRight', 'Escape'].map((key) => from(tool, key))).toEqual(
            Array(5).fill(false),
        );
        expect(['f', 'S', '3'].map((key) => held(host, key, 'button'))).toEqual([false, false, false]);
    });

    // The editor reserves Ctrl/Cmd+K for the palette. Space and Alt+K are left alone.
    it.each(['ctrlKey', 'metaKey', 'altKey'])('reserves only the search shortcut with %s', async (modifier) => {
        screenOf(true);
        const { host, editing } = mount();
        await settle();
        editing.on.value = true;
        await nextTick();

        HTMLDialogElement.prototype.showModal = function () {
            this.open = true;
        };
        const modifiers = { [modifier]: true };
        expect([held(host, 'k', 'div', modifiers), held(host, ' ', 'div', modifiers)]).toEqual([
            modifier !== 'altKey',
            false,
        ]);
    });

    it('holds playback and fullscreen shortcuts while a pin owns the map, leaving pan and Escape alone', async () => {
        screenOf(false);
        const { host } = mount();
        await settle();
        const map = host.querySelector('[data-map="host"]')!;
        const keys = () => ['k', ' ', 'E', 'ArrowRight', 'Escape'].map((key) => held(host, key));
        map.setAttribute('data-placing', '');
        expect(keys()).toEqual([true, true, true, false, false]);
        map.removeAttribute('data-placing');
        expect(keys()).toEqual([false, false, false, false, false]);
    });

    it('leaves a wider screen as it was, until it is turned narrow while editing', async () => {
        const turn = screenOf(false);
        const { host, editing } = mount();
        await settle();

        editing.on.value = true;
        await nextTick();
        expect(started.stopped).toBe(0);
        expect(held(host, 'k')).toBe(false);

        turn(true);
        expect(started.stopped).toBe(1);
        expect(held(host, 'k')).toBe(true);
    });
});
