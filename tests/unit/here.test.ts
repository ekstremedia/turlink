// The visitor's position on a trip's map (`map/here.ts`), over a fake map, marker and device: where the button stands, what a
// press does and says, when a new route's first view goes to the visitor and when it is left alone.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { devicePosition } from '../../resources/js/map/device-position';
import { installHere, type HereMap, type HereMarker, type Place } from '../../resources/js/map/here';
import { hereWords } from '../../resources/js/map/strings';

const TRONDHEIM: Place = { lon: 10.4, lat: 63.4 };
const MADRID: Place = { lon: -3.7, lat: 40.4 };

/** A map at `zoom`, with kart3d's column of buttons, and a device that answers when the test says so. */
function setUp({ zoom = 4 }: { zoom?: number } = {}) {
    const host = document.createElement('div');
    host.innerHTML =
        '<div class="kart3d-rail"><button class="kart3d-mode"></button><button class="kart3d-fit"></button><button class="kart3d-compass"></button></div>';
    const listeners = new Set<(event: { originalEvent?: unknown }) => void>();
    const map = {
        zoom,
        getZoom: () => map.zoom,
        jumpTo: vi.fn(),
        easeTo: vi.fn(),
        on: (_: string, listener: (event: object) => void) => void listeners.add(listener),
        off: (_: string, listener: (event: object) => void) => void listeners.delete(listener),
    };
    const marker = { setLngLat: vi.fn((): HereMarker => marker), addTo: vi.fn(), remove: vi.fn() };
    const dots: HTMLElement[] = [];
    const answers: Array<(place: Place | null) => void> = [];
    const position = vi.fn((_exact: boolean) => new Promise<Place | null>((done) => answers.push(done)));
    const missing: boolean[] = [];
    const now: { map: HereMap | null } = { map };
    const here = installHere({
        host,
        words: hereWords('nb'),
        position,
        marker: (element) => (dots.push(element), marker),
        map: () => now.map,
        onMissing: (is) => void missing.push(is),
    });
    const button = host.querySelector<HTMLButtonElement>('.map-here')!;
    /** Answers the oldest question still open, and lets what waited for it run. */
    const answer = async (place: Place | null) => {
        answers.shift()!(place);
        await Promise.resolve();
        await Promise.resolve();
    };
    const move = (event: { originalEvent?: unknown }) => listeners.forEach((listener) => listener(event));
    return { host, map, marker, dots, position, missing, here, button, answer, move, listeners, now };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('the button', () => {
    it('stands after "show the whole route", is named in the page’s language, and asks nothing before it is pressed', () => {
        const { host, button, position } = setUp();

        expect([...host.querySelectorAll('button')].map((each) => each.className.split(' ').at(-1))).toEqual([
            'kart3d-mode',
            'kart3d-fit',
            'map-here',
            'kart3d-compass',
        ]);
        expect(button.getAttribute('aria-label')).toBe('Vis posisjonen min');
        expect(button.title).toBe('Vis posisjonen min');
        expect(position).not.toHaveBeenCalled();
        expect(['nn', 'en', 'es', 'xx'].map((locale) => hereWords(locale).go)).toEqual([
            'Vis posisjonen min',
            'Show my position',
            'Mostrar mi posición',
            'Vis posisjonen min',
        ]);
    });

    it('goes to the exact position, close, as the visitor’s own move, and marks the place', async () => {
        const { button, position, answer, map, marker, dots } = setUp();

        button.click();
        expect(position).toHaveBeenCalledWith(true);
        expect(button.getAttribute('aria-busy')).toBe('true');
        await answer(TRONDHEIM);

        expect(button.hasAttribute('aria-busy')).toBe(false);
        expect(map.easeTo).toHaveBeenCalledWith(
            { center: [10.4, 63.4], zoom: 15 },
            { originalEvent: expect.any(Event) },
        );
        expect(marker.setLngLat).toHaveBeenCalledWith([10.4, 63.4]);
        expect(marker.addTo).toHaveBeenCalledWith(map);
        expect(dots[0]!.getAttribute('aria-label')).toBe('Min posisjon');
    });

    it('stays at a closer zoom, goes outside Norway too, and moves the one dot', async () => {
        const { button, answer, map, dots, marker } = setUp({ zoom: 17 });

        button.click();
        await answer(TRONDHEIM);
        button.click();
        await answer(MADRID);

        expect(map.easeTo).toHaveBeenLastCalledWith({ center: [-3.7, 40.4], zoom: 17 }, expect.anything());
        expect(dots).toHaveLength(1);
        expect(marker.setLngLat).toHaveBeenLastCalledWith([-3.7, 40.4]);
    });

    it('says when there is no position, for a while, and leaves the map alone', async () => {
        const { button, answer, map, missing, dots } = setUp();

        button.click();
        await answer(null);

        expect(missing).toEqual([false, true]);
        expect(map.easeTo).not.toHaveBeenCalled();
        expect(dots).toHaveLength(0);
        vi.advanceTimersByTime(8000);
        expect(missing).toEqual([false, true, false]);
    });

    it('answers the last press alone', async () => {
        const { button, answer, map } = setUp();

        button.click();
        button.click();
        await answer(MADRID);
        expect(map.easeTo).not.toHaveBeenCalled();
        expect(button.getAttribute('aria-busy')).toBe('true');
        await answer(TRONDHEIM);

        expect(map.easeTo).toHaveBeenCalledTimes(1);
    });

    it('is off while there is no map, and does nothing after the map is taken away', async () => {
        const { host, here, button, answer, map, missing } = setUp();
        here.disable(true);
        expect(button.disabled).toBe(true);
        here.disable(false);

        button.click();
        here.destroy();
        await answer(TRONDHEIM);

        expect(map.easeTo).not.toHaveBeenCalled();
        expect(missing).toEqual([false]);
        expect(host.querySelector('.map-here')).toBeNull();
    });
});

describe('the first view of a route to draw', () => {
    it('goes to the visitor from a rough position, and lets go of the map', async () => {
        const { here, position, answer, map, marker, listeners } = setUp();

        void here.start(() => true);
        expect(position).toHaveBeenCalledWith(false);
        // The map takes its size while the device is asked: no move of the visitor's.
        for (const listener of listeners) listener({});
        await answer(TRONDHEIM);

        expect(map.jumpTo).toHaveBeenCalledWith({ center: [10.4, 63.4], zoom: 14 });
        expect(marker.setLngLat).toHaveBeenCalledWith([10.4, 63.4]);
        expect(listeners.size).toBe(0);
    });

    it.each([
        ['has moved the map', ({ move }: ReturnType<typeof setUp>) => move({ originalEvent: {} })],
        ['has zoomed', ({ map }: ReturnType<typeof setUp>) => void (map.zoom = 9)],
    ])('is left alone when the visitor %s meanwhile, with the dot on it', async (_what, act) => {
        const set = setUp();

        void set.here.start(() => true);
        act(set);
        await set.answer(TRONDHEIM);

        expect(set.map.jumpTo).not.toHaveBeenCalled();
        expect(set.marker.setLngLat).toHaveBeenCalled();
    });

    it('is left alone when there is a point already', async () => {
        const { here, answer, map } = setUp();

        void here.start(() => false);
        await answer(TRONDHEIM);

        expect(map.jumpTo).not.toHaveBeenCalled();
    });

    it.each([
        ['no position', null],
        ['a position where the map has little to draw on', MADRID],
    ])('stays over Norway and says nothing with %s', async (_what, place) => {
        const { here, answer, map, missing, dots } = setUp();

        void here.start(() => true);
        await answer(place);

        expect(map.jumpTo).not.toHaveBeenCalled();
        expect(dots).toHaveLength(0);
        expect(missing).toEqual([]);
    });

    it('gives way to a press on the button', async () => {
        const { here, button, answer, map } = setUp();

        void here.start(() => true);
        button.click();
        await answer(TRONDHEIM);
        expect(map.jumpTo).not.toHaveBeenCalled();
        await answer(TRONDHEIM);

        expect(map.easeTo).toHaveBeenCalledTimes(1);
    });
});

describe('the device’s position', () => {
    /** A device that answers with `reply` and remembers how it was asked. */
    const device = (reply: (yes: PositionCallback, no: PositionErrorCallback) => void) => {
        const getCurrentPosition = vi.fn((yes: PositionCallback, no: PositionErrorCallback, _how: PositionOptions) =>
            reply(yes, no),
        );
        return { getCurrentPosition } as unknown as Geolocation & { getCurrentPosition: typeof getCurrentPosition };
    };

    it('is the place alone, asked for with the GPS only when it is to be exact', async () => {
        const at = device((yes) =>
            yes({ coords: { longitude: 10.4, latitude: 63.4, accuracy: 9 } } as GeolocationPosition),
        );

        expect(await devicePosition(true, at)).toEqual(TRONDHEIM);
        await devicePosition(false, at);

        expect(at.getCurrentPosition.mock.calls.map(([, , how]) => how.enableHighAccuracy)).toEqual([true, false]);
    });

    it('is null when it is refused, and in a browser without one', async () => {
        const refused = device((_, no) => no({ code: 1 } as GeolocationPositionError));

        expect(await devicePosition(true, refused)).toBeNull();
        vi.stubGlobal('navigator', {});
        expect(await devicePosition(true)).toBeNull();
        vi.unstubAllGlobals();
    });
});
