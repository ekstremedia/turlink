// How a live friend's dot and card come and go (`map/friends-overlay.ts`), with a map that only remembers what it was asked. What
// the browser really draws of it, with two accounts, is `tests/browser/updates.spec.ts`.
import { nextTick, reactive } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { overlay } from '../../resources/js/map/friends-overlay';
import { PANE_MS, SCREEN_MS } from '../../resources/js/motion';
import type { LiveFriends } from '../../resources/js/trips/live-friends';
import { startRead, type LiveWalk, type Trail } from '../../resources/js/trips/live-walk';

const walk = (): LiveWalk => {
    const now = Date.now();
    return {
        uuid: 'u',
        source: 's',
        friendship_id: 1,
        username: 'mark',
        name: 'Mark',
        epoch: 1,
        projection_version: 1,
        position: { lon: 8.3, lat: 61.6, t: now },
        server_ms: now,
        valid_until_ms: now + 30_000,
        start: startRead(),
    };
};

let faded: () => void;
let calm = false;
beforeEach(() => {
    calm = false;
    vi.stubGlobal('matchMedia', () => ({ matches: calm }));
    const finished = new Promise<void>((done) => (faded = done));
    HTMLElement.prototype.getAnimations = () => [{ finished } as unknown as Animation];
});
afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
});

function start() {
    const host = document.body.appendChild(document.createElement('div'));
    Object.defineProperties(host, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    const canvas = host.appendChild(document.createElement('canvas'));
    canvas.tabIndex = 0;
    const sources = new Set(['position-ring']);
    const map = {
        getContainer: () => host,
        getSource: (id: string) => sources.has(id) || undefined,
        addSource: (id: string) => sources.add(id),
        removeSource: (id: string) => sources.delete(id),
        getLayer: (id: string) => id === 'poi' || sources.has(id),
        isSourceLoaded: vi.fn(() => true),
        removeLayer: vi.fn(),
        addLayer: vi.fn(),
        setPaintProperty: vi.fn(),
        fitBounds: vi.fn(),
        // The names on the map: one a step to the north of the friend.
        project: ([lon, lat]: [number, number]) => ({ x: lon, y: lat }),
        queryRenderedFeatures: () => [
            { geometry: { type: 'Point', coordinates: [8.3, 61.61] }, properties: { name: 'Gjendebu' } },
        ],
        getCanvas: () => canvas,
        on: vi.fn(),
        off: vi.fn(),
    };
    class Marker {
        element: HTMLElement;
        constructor({ element }: { element: HTMLElement }) {
            this.element = element;
        }
        setLngLat() {
            return this;
        }
        getLngLat = () => ({ lng: 8.3, lat: 61.6 });
        addTo() {
            host.append(this.element);
            return this;
        }
        getElement = () => this.element;
        remove = () => this.element.remove();
    }
    class LngLatBounds {
        extend() {
            return this;
        }
    }
    const one = walk();
    const state = reactive({
        rendererFailed: false,
        concealed: false,
        disconnected: false,
        now: 1,
        walks: [one],
        trail: null as Trail | null,
        focused: null as LiveWalk | null,
        camera: null as Trail | null,
        hidden: new Map(),
        place: null as LiveFriends['state']['place'],
    });
    const model = { state, allowed: () => true, idle: () => true, fitted: vi.fn(), rendererFailure: vi.fn() };
    const stop = overlay(
        { map, Marker, LngLatBounds } as unknown as Parameters<typeof overlay>[0],
        model as unknown as LiveFriends,
        { t: (key: string) => key, number: (value: number) => value.toFixed(1) } as unknown as Parameters<
            typeof overlay
        >[2],
    );
    const dot = () => host.querySelector<HTMLElement>('.friend-pick');
    return { state, map, model, one, dot, stop };
}

it('the card is out of reach until the friend is chosen, and stays in the page to ease in and out', () => {
    const { state, one, dot } = start();
    const card = dot()!.querySelector<HTMLElement>('.friend-card')!;
    expect([card.inert, card.hidden]).toEqual([true, false]);
    expect(dot()!.getAttribute('aria-label')).toBe('Mark');
    state.focused = one;
    expect(card.inert).toBe(false);
    expect(dot()!.hasAttribute('aria-label')).toBe(false);
    state.focused = null;
    expect(dot()!.getAttribute('aria-label')).toBe('Mark');
    expect([card.inert, card.hidden]).toEqual([true, false]);
});

it('the card says that the connection is gone only while it is', () => {
    const { state, dot } = start();
    const said = () => dot()!.querySelector('small')!.textContent;
    expect(said()).not.toContain('map.live.disconnected');
    state.disconnected = true;
    expect(said()).toContain('map.live.disconnected');
    state.disconnected = false;
    expect(said()).not.toContain('map.live.disconnected');
});

it('gives the focus to the map when the marker that has it goes, and takes it from nobody else', () => {
    for (const away of ['walks', 'concealed'] as const) {
        const { state, dot } = start();
        dot()!.focus();
        expect(document.activeElement).toBe(dot());
        if (away === 'walks') state.walks = [];
        else state.concealed = true;
        expect(document.activeElement!.tagName).toBe('CANVAS');
        document.body.innerHTML = '';
    }
    const { state } = start();
    const elsewhere = document.body.appendChild(document.createElement('button'));
    elsewhere.focus();
    state.walks = [];
    expect(document.activeElement).toBe(elsewhere);
});

it('says where the chosen friend is among the names, anew only when the friend has come some way', () => {
    const { state, one } = start();
    expect(state.place).toBeNull();
    state.focused = one;
    expect(state.place).toMatchObject({ source: 's', at: [8.3, 61.6], near: { name: 'Gjendebu' } });
    expect(state.place!.near!.awayM).toBeCloseTo(1112, 0);
    const step = (lat: number) =>
        (state.walks = [{ ...one, position: { ...one.position!, lat }, projection_version: 2 }]);
    step(61.6001);
    expect(state.place!.at[1]).toBe(61.6);
    step(61.602);
    expect(state.place!.at[1]).toBe(61.602);
    state.focused = null;
    expect(state.place).toBeNull();
});

it('a friend who stops sharing fades off the map, and is out of reach meanwhile', async () => {
    const { state, dot } = start();
    state.walks = [];
    expect(dot()!.inert).toBe(true);
    faded();
    await vi.waitFor(() => expect(dot()).toBeNull());
});

it('everything goes at once when it must not be seen, when the map goes, and with reduced motion', async () => {
    const concealed = start();
    concealed.state.concealed = true;
    expect(concealed.dot()).toBeNull();

    const closed = start();
    closed.state.walks = [];
    expect(closed.dot()).not.toBeNull();
    closed.stop();
    expect(closed.dot()).toBeNull();

    calm = true;
    const still = start();
    still.state.walks = [];
    await nextTick();
    expect(still.dot()).toBeNull();
});

it.each([
    [false, SCREEN_MS],
    [true, 0],
])('the map moves to the friend’s line in a screen’s time, or at once (reduced motion: %s)', (reduced, duration) => {
    calm = reduced;
    const { state, one, map, model } = start();
    const trail = {
        walk: one,
        chunks: [],
        lines: [
            [
                [8.3, 61.6],
                [8.31, 61.61],
            ],
        ],
    } as unknown as Trail;
    state.trail = trail;
    state.camera = state.trail;
    expect(map.fitBounds.mock.lastCall![1]).toMatchObject({ duration });
    expect(model.fitted).toHaveBeenCalled();
    const opacity = () => map.setPaintProperty.mock.calls.filter(([, property]) => property === 'line-opacity');
    const reveal = map.on.mock.calls.find(([type]) => type === 'render')?.[1];
    expect(map.addLayer.mock.calls[0]![0].paint['line-opacity-transition'].duration).toBe(reduced ? 0 : PANE_MS);
    if (reduced) expect(reveal).toBeUndefined();
    else {
        map.isSourceLoaded.mockReturnValue(false);
        reveal();
        expect(opacity()).toEqual([]);
        map.isSourceLoaded.mockReturnValue(true);
        reveal();
        expect(map.off).toHaveBeenCalledWith('render', reveal);
    }
    state.now++;
    state.trail = { ...trail, walk: { ...one, server_ms: one.server_ms + 100 } };
    expect(opacity()).toHaveLength(2);
    expect(map.addLayer).toHaveBeenCalledTimes(2);
});

it('only counts visible segments for the focused grant and cancels a pending fade on withdrawal', () => {
    const { state, one, map, dot } = start();
    state.focused = one;
    state.trail = {
        walk: one,
        chunks: [],
        lines: [
            [
                [0, 0],
                [0.01, 0],
            ],
            [
                [10, 0],
                [10.01, 0],
            ],
        ],
    };
    expect(dot()?.textContent).toContain('2.2\u00a0km');
    const reveal = map.on.mock.calls.find(([type]) => type === 'render')![1];
    state.walks = [{ ...one, epoch: 2 }];
    expect(dot()?.querySelector('small')?.textContent).toBe('map.live.age');
    expect(map.off).toHaveBeenCalledWith('render', reveal);
    reveal();
    expect(map.setPaintProperty.mock.calls.some(([, property]) => property === 'line-opacity')).toBe(false);
});
