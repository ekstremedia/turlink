// The finder's marks on the map (`map/route-layer.ts`): which results share a dot, what of a chosen one is drawn and framed,
// when the camera moves and when it must not, and that everything goes with it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Course } from '../../resources/js/map/course';
import { DIM } from '../../resources/js/map/pointing';
import { PANE_MS } from '../../resources/js/motion';
import { routeLayer, together, type Chosen } from '../../resources/js/map/route-layer';
import { fakeMap } from './fake-map';

beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

/** Two spots 5 px apart at the start zoom, and one far from both. */
const SPOTS = [
    { id: 'a', lon: 10.0, lat: 60.0 },
    { id: 'b', lon: 10.005, lat: 60.0 },
    { id: 'c', lon: 10.2, lat: 60.0 },
];
const LONG: Chosen = {
    lines: [
        [
            [10.0, 60.0],
            [10.4, 60.2],
        ],
        // A piece without length is not drawn, and no piece is joined to another.
        [[10.5, 60.3]],
        [
            [10.6, 60.3],
            [10.8, 60.4],
        ],
    ],
    bounds: [10.0, 60.0, 10.8, 60.4],
};

/** What is drawn of `LONG` with no paths on the map: the coarse line, without the piece that has no length. */
const COARSE = [LONG.lines[0]!, LONG.lines[2]!];
/** As the server gives it at full detail. */
const FULL = [
    [
        [10.0, 60.0],
        [10.01, 60.009],
        [10.4, 60.2],
    ],
];

function setup(options: Parameters<typeof fakeMap>[0] = {}) {
    const fake = fakeMap(options);
    const pressed: string[][] = [];
    const pointed: string[][] = [];
    const pressPart = vi.fn();
    const pointPart = vi.fn();
    const layer = routeLayer(fake.live, {
        pressPart,
        pointPart,
        press: (ids) => pressed.push(ids),
        point: (ids) => pointed.push(ids),
        words: {
            processed: 'processed by TurLink',
            numbered: (number) => `Route ${number}`,
            path: (activity) => `Unnamed ${activity}`,
            zoomIn: 'Zoom in',
        },
        may: async () => true,
        unfollow: () => {},
    });
    return { ...fake, layer, pressed, pointed, pressPart, pointPart };
}

/** A dot as the map finds it under the pointer: `ids` at a place on the screen. */
const dot = (ids: string, lon = 10) => ({
    properties: { ids, n: 0 },
    geometry: { type: 'Point', coordinates: [lon, 60] },
});
const at = (x: number) => ({ point: { x, y: 300 } });

describe('the dots', () => {
    it('are one where they would lie on each other, across the cells they are sorted into', () => {
        const spot = (id: string, x: number) => ({ id, x, y: 0 });
        expect(together([spot('a', 7.9), spot('b', 8.1), spot('c', 16), spot('d', -1)])).toEqual([
            ['a', 'b'],
            ['c'],
            ['d'],
        ]);
        expect(together([spot('a', 0), spot('b', 27), spot('c', 56), spot('d', 0)], 28)).toEqual([
            ['a', 'b', 'd'],
            ['c'],
        ]);
        // Near ones on the two sides of a line between cells, in either order.
        expect(together([spot('e', 8.5), spot('f', 7.5)])).toEqual([['e', 'f']]);
        expect(together([spot('g', 7.5), spot('h', 8.5)])).toEqual([['g', 'h']]);
        expect(together([])).toEqual([]);
    });

    it('are drawn by the map, under its names: small, plain, with no number and no element in the page', () => {
        const fake = setup();
        fake.layer.spots(SPOTS);
        expect(fake.dots()).toEqual(['a b', 'c']);
        expect(fake.specs.get('found-routes-dot')).toMatchObject({
            type: 'circle',
            source: 'found-dots',
            paint: { 'circle-radius': 3 },
        });
        expect(fake.order.indexOf('found-routes-dot')).toBeLessThan(fake.order.indexOf('place-names'));
        expect(fake.container.children).toHaveLength(0);
        expect(fake.layers.get('found-routes-dot')!['circle-opacity']).toBe(1);
    });

    it('are pressed and pointed at like paths, with a wide place to press for a finger', () => {
        const fake = setup();
        fake.layer.spots(SPOTS);
        fake.features.push(dot('a b'));
        fake.fire('mousemove', at(404));
        vi.advanceTimersByTime(16);
        expect([fake.pointed, fake.canvas.style.cursor]).toEqual([[['a', 'b']], 'pointer']);
        fake.fire('click', at(418));
        expect(fake.pressed).toEqual([]);
        fake.fire('touchstart');
        fake.fire('click', at(418));
        expect(fake.pressed).toEqual([['a', 'b']]);
    });

    it('are gathered anew at another zoom, and given to the map only when they change', () => {
        const fake = setup();
        fake.layer.spots(SPOTS);
        const given = vi.spyOn(fake.sources.get('found-dots')!, 'setData');
        fake.gesture({ zoom: 14 });
        expect(given).not.toHaveBeenCalled();
        fake.state.perDegree = 10_000;
        fake.gesture({ zoom: 17 });
        expect(fake.dots()).toEqual(['a', 'b', 'c']);
        expect(given).toHaveBeenCalledTimes(1);
        fake.layer.spots([]);
        expect(fake.dots()).toEqual([]);
    });

    it('leave no states behind them as they are gathered anew: a number a dot has left serves a later one', () => {
        const fake = setup();
        const told = () => fake.states.get('found-dots')!.size;
        // Each round, other routes: the dot in front is one that no dot before it was.
        for (let round = 0; round < 20; round++) {
            fake.layer.spots([
                { id: `near-${round}`, lon: 10, lat: 60 },
                { id: `far-${round}`, lon: 10.2, lat: 60 },
            ]);
            fake.layer.lift([`far-${round}`]);
            expect(fake.dotsInFront()).toEqual([`far-${round}`]);
            fake.layer.lift([]);
        }
        expect(told()).toBeLessThanOrEqual(4);
    });

    it('grow with their rows, and step back when another is chosen', () => {
        const fake = setup();
        const strength = () => fake.layers.get('found-routes-dot')!['circle-opacity'];
        fake.layer.spots(SPOTS);
        fake.layer.lift(['b']);
        expect([fake.dotsInFront(), strength()]).toEqual([['a b'], 1]);
        fake.layer.lift([]);
        fake.layer.choose('c');
        expect([fake.dotsInFront(), strength()]).toEqual([['c'], DIM]);
        fake.layer.choose(null);
        expect([fake.dotsInFront(), strength()]).toEqual([[], 1]);
    });

    it('give the chosen one a dot of its own, whatever stands by it, and gather it again after', () => {
        const fake = setup();
        fake.layer.spots(SPOTS);
        fake.layer.choose('a');
        expect([fake.dots(), fake.dotsInFront()]).toEqual([['b', 'c', 'a'], ['a']]);
        fake.layer.choose(null);
        expect(fake.dots()).toEqual(['a b', 'c']);
    });

    it('are put on again on a style made again, the one in front too', () => {
        const fake = setup();
        fake.layer.spots(SPOTS);
        fake.layer.lift(['c']);
        for (const id of Array.from(fake.layers.keys())) fake.map.removeLayer(id);
        fake.sources.delete('found-dots');
        fake.fire('idle');
        expect([fake.dots(), fake.dotsInFront()]).toEqual([['a b', 'c'], ['c']]);
    });
});

describe('the line of the chosen one', () => {
    it('draws the selected card between its endpoints and leaves walks to their own layer', () => {
        const fake = setup();
        const lines: [number, number][][] = [
            [
                [10, 60],
                [10.4, 60.2],
            ],
        ];
        fake.layer.card({ id: 'a', lines });
        expect(fake.line()).toEqual(lines);
        expect(fake.sources.get('found-route')).toHaveProperty('attribution');
        fake.layer.card({ id: 'b', community: true, lines });
        expect(fake.sources.get('found-route')).not.toHaveProperty('attribution');
        fake.layer.card({ id: 'c', walk: true, lines });
        vi.advanceTimersByTime(PANE_MS);
        expect(fake.line()).toBeUndefined();
        expect(fake.moves).toEqual([]);
    });

    it('credits the national catalogue only when its route is selected', () => {
        const fake = setup();
        fake.layer.draw({ ...LONG, community: true });
        expect(fake.sources.get('found-route')).not.toHaveProperty('attribution');
        fake.layer.draw(LONG);
        expect(fake.sources.get('found-route')).toHaveProperty('attribution');
        fake.layer.draw({ ...LONG, community: true });
        expect(fake.sources.get('found-route')).not.toHaveProperty('attribution');
    });

    it('is the whole coarse line at every zoom where no path shows it, with a casing under it', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        expect([...fake.layers.keys()]).toEqual([
            'route-contact',
            'route-contact-dot',
            'found-route-casing',
            'found-route',
        ]);
        expect(fake.layers.get('found-route')!['line-opacity']).toBe(1);
        for (const zoom of [15, 13, 9, 13]) {
            fake.gesture({ zoom });
            expect(fake.line(), `zoom ${zoom}`).toEqual(COARSE);
        }
    });

    it('gives way to the full line when it comes, without framing anew, and keeps it through a style made again', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        const moves = fake.moves.length;
        fake.layer.draw({ ...LONG, full: FULL });
        expect(fake.line()).toEqual(FULL);
        expect(fake.layers.get('found-route')!['line-opacity']).toBe(1);
        expect(fake.moves).toHaveLength(moves);
        fake.sources.clear();
        fake.layers.clear();
        fake.ring();
        fake.fire('idle');
        expect(fake.line()).toEqual(FULL);
    });

    it('gives the source its line once, however often the map comes to rest', () => {
        const fake = setup();
        const chosen = { ...LONG, full: FULL };
        fake.layer.draw(chosen);
        const given = vi.spyOn(fake.sources.get('found-route')!, 'setData');
        fake.gesture({ zoom: 12 });
        fake.layer.draw({ ...chosen });
        expect(given).not.toHaveBeenCalled();
    });

    it('waits for the base map to have put its own on', () => {
        const fake = setup({ installed: false });
        fake.layer.draw(LONG);
        expect(fake.sources.size).toBe(0);
        fake.ring();
        fake.fire('idle');
        expect(fake.line()).toEqual(COARSE);
    });

    it('shows just the chosen line once the base map is ready', () => {
        const fake = setup({ installed: false });
        fake.layer.spots(SPOTS);
        fake.layer.choose('c');
        fake.layer.draw(LONG);
        fake.ring();
        fake.fire('idle');
        expect([fake.line(), fake.dots()]).toEqual([COARSE, []]);
    });

    it('is put on again after a style that lost it', () => {
        const fake = setup();
        fake.layer.draw(LONG);
        fake.sources.clear();
        fake.layers.clear();
        fake.ring();
        fake.fire('idle');
        expect([...fake.layers.keys()]).toEqual([
            'route-contact',
            'route-contact-dot',
            'found-route-casing',
            'found-route',
        ]);
        expect(fake.line()).toEqual(COARSE);
    });

    /** The style is back, with what it had when the graphics context went. */
    const restored = (fake: ReturnType<typeof setup>) => {
        fake.state.lost = false;
        for (const type of ['styledata', 'style.load', 'idle']) fake.fire(type);
    };

    it('is seen where its fade ran out while there was no style, and another is drawn', () => {
        const fake = setup();
        fake.layer.draw(LONG);
        fake.layer.draw(null);
        fake.state.lost = true;
        vi.advanceTimersByTime(PANE_MS);
        fake.layer.draw({ ...LONG, lines: COARSE });
        restored(fake);
        vi.advanceTimersByTime(PANE_MS);
        expect([fake.line(), fake.layers.get('found-route')!['line-opacity']]).toEqual([COARSE, 1]);
    });

    it('is as it became while there was no style, with no move of the map', () => {
        const fake = setup();
        fake.layer.draw(LONG);
        fake.state.lost = true;
        fake.layer.draw({ ...LONG, full: FULL });
        restored(fake);
        expect(fake.line()).toEqual(FULL);
    });

    it('leaves a style that is back and already right untouched', () => {
        const fake = setup();
        fake.layer.draw(LONG);
        const touches = [vi.spyOn(fake.map, 'setPaintProperty'), vi.spyOn(fake.sources.get('found-route')!, 'setData')];
        restored(fake);
        expect(touches.flatMap((touch) => touch.mock.calls as unknown[])).toEqual([]);
    });

    it('fades out and goes, unless another takes its place meanwhile', () => {
        const fake = setup();
        fake.layer.draw(LONG);
        fake.layer.draw(null);
        expect(fake.layers.get('found-route')!['line-opacity']).toBe(0);
        expect(fake.sources.has('found-route')).toBe(true);
        fake.layer.draw(LONG);
        vi.advanceTimersByTime(PANE_MS);
        expect(fake.layers.get('found-route')!['line-opacity']).toBe(1);
        fake.layer.draw(null);
        vi.advanceTimersByTime(PANE_MS);
        expect([fake.sources.has('found-route'), fake.layers.size]).toEqual([false, 0]);
        // And an idle map does not bring it back.
        fake.fire('idle');
        expect(fake.layers.size).toBe(0);
    });
});

describe('the way the chosen one is walked', () => {
    const course: Course = {
        way: LONG.lines as Course['way'],
        marks: [{ at: [10, 60], text: 'Start' }],
    };

    it('is given to the map once, and not again with the full line', () => {
        const fake = setup();
        fake.layer.spots(SPOTS);
        fake.layer.choose('c');
        fake.layer.draw({ ...LONG, course });
        fake.layer.draw({ ...LONG, full: FULL, course: { ...course } });
        expect(fake.courses).toEqual([['chosen', course]]);
        fake.layer.draw(null);
        expect(fake.courses.slice(1)).toEqual([['chosen', null]]);
        fake.layer.draw(null);
        expect(fake.courses).toHaveLength(2);
    });

    it('hides the list’s dots with or without a course, and restores them on return', () => {
        const fake = setup();
        fake.layer.spots(SPOTS);
        fake.layer.choose('c');
        expect(fake.dots()).toEqual(['a b', 'c']);
        fake.layer.draw({ ...LONG, course });
        expect(fake.dots()).toEqual([]);
        fake.layer.draw(LONG);
        expect(fake.dots()).toEqual([]);
        fake.layer.draw(null);
        fake.layer.choose(null);
        expect(fake.dots()).toEqual(['a b', 'c']);
    });

    it('lies over its line, also when the line comes after it', () => {
        const fake = setup();
        fake.map.addLayer({ id: 'chosen-course-way', paint: {} });
        fake.layer.choose('c');
        fake.layer.draw({ ...LONG, course });
        const at = (id: string) => fake.order.indexOf(id);
        expect(at('found-route')).toBeGreaterThan(at('found-route-casing'));
        expect(at('chosen-course-way')).toBeGreaterThan(at('found-route'));
    });

    it('goes with the finder', () => {
        const fake = setup();
        fake.layer.choose('c');
        fake.layer.draw({ ...LONG, course });
        fake.layer.dispose();
        expect(fake.courses.at(-1)).toEqual(['chosen', null]);
    });
});

describe('the camera', () => {
    it('shows a chosen route whole at once, from the list’s extent, and Back returns it as it was', () => {
        const fake = setup();
        fake.layer.spots([{ ...SPOTS[0]!, bounds: LONG.bounds }]);
        fake.layer.choose('a');
        expect(fake.moves.map((move) => [move.how, move.to])).toEqual([['fit', LONG.bounds]]);
        expect(fake.moves[0]!.options).toMatchObject({ maxZoom: 15 });
        expect(fake.moves[0]!.options.duration).toBeGreaterThan(0);
        // The preview that follows frames nothing anew.
        fake.layer.draw(LONG);
        fake.layer.draw({ ...LONG, full: FULL });
        expect(fake.moves).toHaveLength(1);
        expect(fake.layer.restore()).toBe(true);
        expect(fake.camera).toMatchObject({ lng: 10, lat: 60, zoom: 14 });
        expect(fake.layer.restore()).toBe(false);
    });

    it('frames a route that no list had from its preview, once', () => {
        const fake = setup();
        fake.layer.choose('unlisted');
        expect(fake.moves).toEqual([]);
        fake.layer.draw(LONG);
        fake.layer.draw({ ...LONG, full: FULL });
        expect(fake.moves.map((move) => [move.how, move.to])).toEqual([['fit', LONG.bounds]]);
    });

    it('frames each route that is chosen, also after the map was moved under the one before', () => {
        const fake = setup();
        fake.layer.spots(SPOTS.map((spot) => ({ ...spot, bounds: LONG.bounds })));
        fake.layer.choose('a');
        fake.gesture({ center: [11, 61] });
        fake.layer.choose('c');
        expect(fake.moves).toHaveLength(2);
        // The person has moved the map since the first: Back leaves it.
        expect(fake.layer.restore()).toBe(false);
    });

    it('is not moved by a preview that comes after the person has moved the map', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.gesture({ center: [11, 61] });
        fake.layer.draw(LONG);
        expect(fake.moves).toEqual([]);
        expect(fake.layer.restore()).toBe(false);
        expect(fake.camera.lng).toBe(11);
    });

    it('is still framed by its preview where the map went to the first position meanwhile', () => {
        const fake = setup();
        fake.layer.choose('unlisted');
        fake.fire('movestart', { looks: true, firstFix: true });
        fake.layer.draw(LONG);
        expect(fake.moves.map((move) => [move.how, move.to])).toEqual([['fit', LONG.bounds]]);
    });

    it.each([
        ['a list has not told the extent of', false],
        ['is in the list too', true],
    ])('is not moved, once the person has, by the outing that takes its path’s place and %s', (_, known) => {
        const fake = setup();
        if (known) fake.layer.spots([{ ...SPOTS[2]!, kind: 'outing', bounds: LONG.bounds }]);
        fake.layer.choose('path');
        fake.gesture({ center: [11, 61] });
        fake.layer.choose('c', 'path');
        fake.layer.draw(LONG);
        expect([fake.moves, fake.camera.lng]).toEqual([[], 11]);
        // Another one is another press.
        fake.layer.choose('a', 'other');
        fake.layer.draw(LONG);
        expect(fake.moves).toHaveLength(1);
    });

    it('has its line taken off a style that comes back with it after the graphics context was away', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        expect(fake.line()).toEqual(COARSE);
        const { getSource } = fake.map;
        fake.map.getSource = () => undefined as never;
        fake.layer.choose(null);
        fake.layer.draw(null);
        fake.map.getSource = getSource;
        fake.fire('idle');
        vi.advanceTimersByTime(PANE_MS);
        expect(fake.line()).toBeUndefined();
    });

    it('frames the outing that takes its path’s place where nobody has moved the map', () => {
        const fake = setup();
        fake.layer.choose('path');
        fake.layer.choose('c', 'path');
        fake.layer.draw(LONG);
        expect(fake.moves.map((move) => move.how)).toEqual(['fit']);
    });

    it('is left where the person put it after the framing, also by a button of the map', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        // A zoom button moves the map with no event of a gesture: it is not one of these moves either.
        fake.fire('movestart', {});
        expect(fake.layer.restore()).toBe(false);
        expect(fake.moves).toHaveLength(1);
    });

    it('keeps the camera it is going back to where another is chosen on the way', () => {
        const fake = setup();
        fake.layer.spots(SPOTS.map((spot) => ({ ...spot, bounds: LONG.bounds })));
        fake.layer.choose('a');
        fake.camera.lng = 11;
        fake.state.slow = true;
        expect(fake.layer.restore()).toBe(true);
        // Still on its way: the next route is chosen, which ends the move where it is.
        fake.layer.choose('c');
        fake.arrive();
        fake.state.slow = false;
        expect(fake.layer.restore()).toBe(true);
        expect(fake.moves.at(-1)!.to).toMatchObject({ center: [10, 60], zoom: 14 });
    });

    it('takes the camera as it is once Back has arrived', () => {
        const fake = setup();
        fake.layer.spots(SPOTS.map((spot) => ({ ...spot, bounds: LONG.bounds })));
        fake.layer.choose('a');
        fake.state.slow = true;
        fake.layer.restore();
        fake.arrive();
        fake.state.slow = false;
        fake.gesture({ center: [10.5, 60] });
        fake.layer.choose('c');
        fake.layer.restore();
        expect(fake.moves.at(-1)!.to).toMatchObject({ center: [10.5, 60] });
    });

    /** As MapLibre says a new size: a move begins and ends round `resize`, and the page then keeps its place. */
    const turned = (fake: ReturnType<typeof setup>) => {
        for (const type of ['movestart', 'resize', 'moveend']) fake.fire(type);
        fake.fire('movestart');
        fake.fire('moveend');
    };

    it('refines a section fit with the full geometry unless the person has moved the map', () => {
        const preview = [10, 60, 10.1, 60.1];
        const detail = [10, 60, 10.4, 60.2];
        for (const arrived of ['early', 'late', 'after pan']) {
            const fake = setup();
            fake.layer.choose('a', undefined, { frame: false });
            fake.layer.draw(LONG);
            const full = () => {
                fake.layer.draw({ ...LONG, full: FULL });
                fake.layer.parts([[LONG.lines[2]!], FULL], 1);
            };
            if (arrived === 'early') full();
            fake.layer.fit(preview, 1);
            if (arrived === 'after pan') fake.fire('movestart');
            if (arrived !== 'early') full();
            expect(
                fake.moves.map(({ to }) => to),
                arrived,
            ).toEqual(arrived === 'early' ? [detail] : arrived === 'late' ? [preview, detail] : [preview]);
            // Pointing at another part never changes the frame.
            const count = fake.moves.length;
            fake.layer.parts([[LONG.lines[2]!], FULL], 0);
            expect(fake.moves).toHaveLength(count);
            fake.layer.dispose();
        }
    });

    it('frames the chosen part again when the display turns, without zooming out to the whole route', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        const part = [10, 60, 10.1, 60.1];
        fake.layer.fit(part);
        turned(fake);
        vi.advanceTimersByTime(350);
        expect(fake.moves.map(({ to }) => to)).toEqual([LONG.bounds, part, part]);
        expect(fake.layer.restore()).toBe(true);
    });

    it('keeps the current frame when results close and still fits the section on a later rotation', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        const part = [10, 60, 10.1, 60.1];
        fake.layer.fit(part);
        fake.layer.forget();
        turned(fake);
        fake.layer.reframe();
        vi.advanceTimersByTime(350);
        expect(fake.moves.map(({ to }) => to)).toEqual([LONG.bounds, part]);
        expect(fake.layer.restore()).toBe(false);
        turned(fake);
        vi.advanceTimersByTime(350);
        expect(fake.moves.map(({ to }) => to)).toEqual([LONG.bounds, part, part]);
    });

    it('returns the camera after the map got another size, which nobody moved', async () => {
        const fake = setup();
        fake.layer.spots(SPOTS.map((spot) => ({ ...spot, bounds: LONG.bounds })));
        fake.layer.choose('a');
        turned(fake);
        expect(fake.layer.restore()).toBe(true);

        // A move of the person's after it counts as before.
        fake.layer.choose('a');
        turned(fake);
        await Promise.resolve();
        fake.fire('movestart');
        expect(fake.layer.restore()).toBe(false);
    });

    it('frames a route from its preview though the map got another size before it came', () => {
        const fake = setup();
        fake.layer.choose('a');
        turned(fake);
        fake.layer.draw(LONG);
        expect(fake.moves.map((move) => move.how)).toEqual(['fit']);
    });

    it('forgets no move of the person’s for a new size that comes while the map moves', async () => {
        const fake = setup();
        fake.layer.spots(SPOTS.map((spot) => ({ ...spot, bounds: LONG.bounds })));
        fake.layer.choose('a');
        fake.fire('movestart', { originalEvent: {} });
        fake.state.moving = true;
        fake.fire('resize');
        await Promise.resolve();
        expect(fake.layer.restore()).toBe(false);
    });

    it('stands farther out on a tilted map, by what the near edge is drawn larger, and no closer than ever', () => {
        const fake = setup();
        fake.camera.pitch = 60;
        fake.state.framedZoom = 11;
        fake.layer.spots([{ ...SPOTS[0]!, bounds: LONG.bounds }]);
        fake.layer.choose('a');
        expect(fake.moves.map((move) => move.how)).toEqual(['ease']);
        const to = fake.moves[0]!.to as { zoom: number; bearing: number };
        expect(to.zoom).toBeCloseTo(11 - Math.log2(1 + Math.sin(Math.PI / 3) / 3), 6);
        expect(to.bearing).toBe(0);
        // Its own move: Back returns the camera.
        expect(fake.layer.restore()).toBe(true);

        fake.state.framedZoom = 19;
        fake.layer.choose('a');
        expect((fake.moves.at(-1)!.to as { zoom: number }).zoom).toBe(15);
    });

    it('returns to where it was before the first of several previews', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        fake.layer.choose('c');
        fake.layer.draw(null);
        fake.layer.draw(LONG);
        expect(fake.moves.at(-1)).toMatchObject({ how: 'fit', to: LONG.bounds });
        expect(fake.layer.restore()).toBe(true);
        expect(fake.camera.zoom).toBe(14);
    });

    it('keeps where it was while a preview gives way to the chooser, and forgets it at the list', () => {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        fake.layer.choose(null);
        fake.layer.draw(null);
        fake.layer.choose('c');
        fake.layer.draw(LONG);
        expect(fake.layer.restore()).toBe(true);
        expect(fake.camera.zoom).toBe(14);

        fake.layer.choose('a');
        fake.layer.draw(LONG);
        fake.layer.choose(null);
        fake.layer.draw(null);
        fake.layer.forget();
        expect(fake.layer.restore()).toBe(false);
    });

    // A route's way has words at its first and last points as an outing's has, so both are given the room for them.
    it('keeps the words at the first and last points clear of the tools, and never takes most of the map', () => {
        const room = (size: { width: number; height: number }, listed?: 'route' | 'outing') => {
            const fake = setup(size);
            if (listed) fake.layer.spots([{ ...SPOTS[0]!, kind: listed, bounds: LONG.bounds }]);
            fake.layer.choose('a');
            fake.layer.draw(LONG);
            expect(fake.moves).toHaveLength(1);
            return fake.moves[0]!.options.padding;
        };
        for (const listed of [undefined, 'route', 'outing'] as const) {
            expect(room({ width: 800, height: 600 }, listed)).toEqual({ left: 64, right: 120, top: 64, bottom: 88 });
            expect(room({ width: 390, height: 300 }, listed)).toEqual({ left: 64, right: 120, top: 48, bottom: 64 });
        }
        expect(room({ width: 100, height: 80 })).toEqual({
            left: 64 * (70 / 184),
            right: 120 * (70 / 184),
            top: 48 * (56 / 112),
            bottom: 64 * (56 / 112),
        });
    });

    // The weather follows where the map is looked at (`live-map.ts`): a move a press asked for, and no other.
    it('says which of its moves look somewhere new: a framing and Back, and never putting a place back in sight', () => {
        const fake = setup();
        const told: Array<[boolean, boolean]> = [];
        fake.map.on('movestart', (event: Record<string, unknown>) => told.push([!!event.turlinkRoute, !!event.looks]));
        fake.layer.centre({ lat: 59.6, lon: 10.1 });
        expect(told).toEqual([[true, false]]);
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        fake.layer.restore();
        // Tilted, the frame is a camera worked out here.
        fake.camera.pitch = 60;
        fake.layer.fit(LONG.bounds);
        expect(fake.moves.map((move) => move.how)).toEqual(['jump', 'fit', 'ease', 'ease']);
        expect(told.slice(1)).toEqual([
            [true, true],
            [true, true],
            [true, true],
        ]);
    });

    it('moves at once with reduced motion', () => {
        vi.stubGlobal('matchMedia', () => ({ matches: true }));
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        fake.layer.restore();
        expect(fake.moves.map((move) => move.options.duration)).toEqual([0, 0]);
    });

    it('puts a place that is out of sight back in the middle at once, but not on a map that is on the move', () => {
        const fake = setup();
        // The map shows 9.6 to 10.4 by 59.7 to 60.3.
        fake.state.moving = true;
        fake.layer.centre({ lat: 59.6, lon: 10.1 });
        expect(fake.moves).toEqual([]);
        fake.state.moving = false;
        fake.layer.centre({ lat: 59.6, lon: 10.1 });
        expect(fake.moves.map((move) => move.how)).toEqual(['jump']);
        // Its own move is not the person's.
        fake.layer.choose('a');
        fake.layer.centre({ lat: 60.2, lon: 10.2 });
        fake.layer.draw(LONG);
        expect(fake.moves.at(-1)!.how).toBe('fit');
    });

    it('counts moves since the finder opened, even on a map that already moved to the first position', () => {
        const fake = setup();
        const away = { lat: 59.6, lon: 10.1 };
        fake.gesture({ center: [10.02, 60] });
        fake.layer.coming(away);
        fake.layer.centre(away);
        expect(fake.moves.map((move) => move.how)).toEqual(['jump']);
    });

    it('leaves a place out of sight where the person has moved the map since, also once that move has ended', async () => {
        const away = { lat: 59.6, lon: 10.1 };
        const panned = setup();
        panned.gesture({ center: [10.02, 60] });
        panned.layer.centre(away);
        expect(panned.moves).toEqual([]);

        // A new size, as when the panel takes its room, is no move of the person's.
        const resized = setup();
        turned(resized);
        await Promise.resolve();
        resized.layer.centre(away);
        expect(resized.moves.map((move) => move.how)).toEqual(['jump']);
    });
});

it('leaves the map still while the place is in sight, up to near its edges', () => {
    const fake = setup();
    fake.layer.centre({ lat: 60.1, lon: 9.66 });
    fake.layer.centre({ lat: 59.76, lon: 10.34 });
    expect(fake.moves).toEqual([]);
    for (const place of [
        { lat: 60, lon: 9.62 },
        { lat: 60, lon: 10.38 },
        { lat: 60.28, lon: 10 },
        { lat: 59.72, lon: 10 },
    ]) {
        fake.camera.lng = 10;
        fake.camera.lat = 60;
        fake.layer.centre(place);
    }
    expect(fake.moves.map((move) => move.how)).toEqual(['jump', 'jump', 'jump', 'jump']);
});

it('takes everything with it', () => {
    const fake = setup();
    fake.layer.spots(SPOTS);
    fake.layer.choose('a');
    fake.layer.draw(LONG);
    // Four of them are the parts': a press, the pointer over them and away, and a finger.
    // Three are for the marked routes' tiles: one that is lost, one that comes and one that leaves the view.
    expect(fake.listening()).toBe(21);
    fake.layer.dispose();
    // A marker that was on its way out goes on its own.
    vi.advanceTimersByTime(PANE_MS);
    expect([
        fake.listening(),
        fake.container.children.length,
        fake.sources.has('found-route'),
        fake.layers.size,
    ]).toEqual([0, 0, false, 0]);
});

describe('the parts of a route in parts', () => {
    const PARTS = [
        [
            [
                [10.0, 60.0],
                [10.1, 60.05],
            ],
        ],
        [
            [
                [10.2, 60.1],
                [10.3, 60.15],
            ],
        ],
    ];
    function looking() {
        const fake = setup();
        fake.layer.choose('a');
        fake.layer.draw(LONG);
        fake.layer.parts(PARTS, null);
        const opacity = (id: string) => fake.layers.get(id)?.['line-opacity'];
        const inFront = () =>
            [0, 1]
                .filter((set) => opacity(`found-part-${set}`) === 1)
                .map((set) => (fake.specs.get(`found-part-${set}`)!.filter as unknown[])[2]);
        return { ...fake, opacity, inFront };
    }

    it('picks the closest parallel part for both a pointer and a finger, regardless of drawing order', () => {
        const fake = looking();
        const section = (part: number, lon: number) => ({
            properties: { part },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [lon, 59.99],
                    [lon, 60.01],
                ],
            },
        });
        fake.features.push(section(1, 10.007), section(0, 10));
        fake.fire('mousemove', at(401));
        expect(fake.pointPart).toHaveBeenCalledWith(0);
        fake.features.reverse();
        fake.fire('touchstart');
        fake.fire('click', { ...at(406), preventDefault: vi.fn() });
        expect(fake.pressPart).toHaveBeenCalledWith(1);
    });

    it('one stands in front while the whole steps back, and each change fades to the next', () => {
        const { layer, opacity, inFront, order } = looking();
        expect([inFront(), opacity('found-route')]).toEqual([[], 1]);
        // Above the route's own line.
        expect(order.indexOf('found-part-0')).toBeGreaterThan(order.indexOf('found-route'));

        layer.parts(PARTS, 0);
        const first = [0, 1].find((set) => opacity(`found-part-${set}`) === 1);
        layer.parts(PARTS, 1);

        expect([inFront(), opacity('found-route'), opacity(`found-part-${first}`)]).toEqual([[1], DIM, 0]);
        layer.parts(PARTS, null);
        expect([inFront(), opacity('found-route')]).toEqual([[], 1]);
    });

    it('go with their route, once they have faded out', () => {
        const fake = looking();
        fake.layer.parts(PARTS, 1);
        fake.layer.parts(undefined, null);
        expect([fake.inFront(), fake.map.getSource('found-parts') !== undefined]).toEqual([[], true]);

        vi.advanceTimersByTime(1000);

        expect(fake.map.getSource('found-parts')).toBeUndefined();
        expect(fake.order.filter((id) => id.startsWith('found-part'))).toEqual([]);
        expect(fake.opacity('found-route')).toBe(1);
    });

    it('are put on a new style again, and go with the finder', () => {
        const fake = looking();
        fake.layer.parts(PARTS, 1);
        const before = fake.listening();
        fake.sources.clear();
        for (const id of Array.from(fake.layers.keys())) fake.map.removeLayer(id);
        fake.ring();
        fake.fire('style.load');
        expect([fake.inFront(), fake.opacity('found-route')]).toEqual([[1], DIM]);

        fake.layer.dispose();
        expect(fake.map.getSource('found-parts')).toBeUndefined();
        expect([before > 0, fake.listening()]).toEqual([true, 0]);
    });
});

describe('suppressing framing for a view link route', () => {
    it('does not frame on choose or draw when frame is false, and restores normal framing afterwards', () => {
        const fake = setup();
        fake.layer.spots([{ id: 'a', lon: 10.0, lat: 60.0, bounds: LONG.bounds }]);

        fake.layer.choose('a', undefined, { frame: false });
        fake.layer.draw(LONG);
        expect(fake.moves).toEqual([]);
        expect(fake.layer.restore()).toBe(false);

        // Even for an unlisted route whose bounds arrive only in draw().
        fake.layer.choose('unlisted', undefined, { frame: false });
        fake.layer.draw(LONG);
        expect(fake.moves).toEqual([]);
        expect(fake.layer.restore()).toBe(false);

        // Normal selection still frames as usual.
        fake.layer.choose(null);
        fake.layer.forget();
        fake.layer.choose('a');
        expect(fake.moves).toHaveLength(1);
    });
});
