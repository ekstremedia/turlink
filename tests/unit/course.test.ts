// The way a line is walked, on the live map (`map/course.ts`): its arrows, its named dots and its credit, that they come and go
// together, and that nothing of them is given to the map twice.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { arrowImage, awayFrom, courseLayer, type Course } from '../../resources/js/map/course';
import { PANE_MS } from '../../resources/js/motion';
import { fakeMap } from './fake-map';

let still = false;
beforeEach(() => {
    still = false;
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: still }));
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const COURSE: Course = {
    way: [
        [
            [10, 60],
            [10.01, 60.01],
        ],
    ],
    marks: [
        { at: [10, 60], text: 'Start' },
        { at: [10.01, 60.01], text: 'Slutt' },
    ],
    credit: '© Kartverket',
};
const LAYERS = ['follow-course-way', 'follow-course-dot', 'follow-course-text'];

function setup() {
    const fake = fakeMap();
    const layer = courseLayer(
        () => fake.map as never,
        'follow-course',
        () => ({ colour: '#a02090', ring: '#ffffff', ink: '#102010' }),
    );
    const source = () => fake.sources.get('follow-course') as undefined | Record<string, unknown>;
    const opacity = () => [
        fake.layers.get(LAYERS[0]!)?.['icon-opacity'],
        fake.layers.get(LAYERS[1]!)?.['circle-opacity'],
        fake.layers.get(LAYERS[1]!)?.['circle-stroke-opacity'],
        fake.layers.get(LAYERS[2]!)?.['text-opacity'],
    ];
    return { ...fake, layer, source, opacity, ours: () => fake.order.filter((id) => id.startsWith('follow-course')) };
}

describe('the way a line is walked', () => {
    it('is arrows along it and named dots over them, and its source says whose data it is', () => {
        const it = setup();
        it.layer.set(COURSE);
        expect(it.ours()).toEqual(LAYERS);
        expect(it.source()!.attribution).toBe('© Kartverket');
        const { features } = it.source()!.data as { features: Array<{ geometry: unknown; properties: unknown }> };
        expect(features.map(({ geometry }) => geometry)).toEqual([
            { type: 'MultiLineString', coordinates: COURSE.way },
            { type: 'Point', coordinates: [10, 60] },
            { type: 'Point', coordinates: [10.01, 60.01] },
        ]);
        expect(features.slice(1).map(({ properties }) => properties)).toEqual([{ text: 'Start' }, { text: 'Slutt' }]);
        expect(it.specs.get(LAYERS[0]!)!.layout).toMatchObject({
            'symbol-placement': 'line',
            'icon-image': 'way-arrow',
        });
        expect(it.opacity()).toEqual([1, 1, 1, 1]);
        expect(it.layers.get(LAYERS[0]!)!['icon-opacity-transition']).toEqual({ duration: PANE_MS });
    });

    it('fades out and then goes, whole, and one that comes meanwhile stays', () => {
        const it = setup();
        it.layer.set(COURSE);
        it.layer.set(null);
        expect([it.opacity(), it.ours()]).toEqual([[0, 0, 0, 0], LAYERS]);
        vi.advanceTimersByTime(PANE_MS);
        expect([it.ours(), it.source()]).toEqual([[], undefined]);

        it.layer.set(COURSE);
        it.layer.set(null);
        const next = { ...COURSE, marks: [] };
        it.layer.set(next);
        vi.advanceTimersByTime(PANE_MS * 2);
        expect([it.opacity(), it.ours()]).toEqual([[1, 1, 1, 1], LAYERS]);
        expect((it.source()!.data as { features: unknown[] }).features).toHaveLength(1);
    });

    it('whose marks move fades out where it was and in where it is', () => {
        const it = setup();
        const moved = { ...COURSE, marks: [{ at: [10.01, 60.01] as [number, number], text: 'Start' }] };
        const at = () => (it.source()!.data as { features: Array<{ geometry: unknown }> }).features[1]!.geometry;
        it.layer.set(COURSE);

        it.layer.set(moved);

        expect([it.opacity(), at()]).toEqual([[0, 0, 0, 0], { type: 'Point', coordinates: [10, 60] }]);
        vi.advanceTimersByTime(PANE_MS);
        expect([it.opacity(), at()]).toEqual([[1, 1, 1, 1], { type: 'Point', coordinates: [10.01, 60.01] }]);
        // The same places again are drawn at once: there is nothing to move.
        it.layer.set({ ...moved, credit: '© Other' });
        expect([it.opacity(), it.source()!.attribution]).toEqual([[1, 1, 1, 1], '© Other']);
        // Taken away while it moves, nothing comes back.
        it.layer.set(COURSE);
        it.layer.set(null);
        vi.advanceTimersByTime(PANE_MS * 2);
        expect([it.ours(), it.source()]).toEqual([[], undefined]);
    });

    it('has its arrows on their own way, which go with the walker and leave the rest as it is', () => {
        const it = setup();
        const arrows = (lines: Course['way']) => ({ ...COURSE, arrows: lines });
        const drawn = () =>
            (it.source()!.data as { features: Array<{ geometry: { coordinates: unknown } }> }).features[0]!.geometry
                .coordinates;
        it.layer.set(arrows([]));
        expect(drawn()).toEqual([]);
        const source = it.source();
        const onward: Course['way'] = [[[10.005, 60.005], [10.01, 60.01]]]; // prettier-ignore

        it.layer.set(arrows(onward));

        expect([drawn(), it.opacity(), it.source() === source]).toEqual([onward, [1, 1, 1, 1], true]);
        // A mark that is called something else has its words put on the right side again.
        it.layer.set({ ...arrows(onward), marks: COURSE.marks.map(({ at }) => ({ at, text: 'Mål' })) });
        expect([it.source() === source, it.opacity()]).toEqual([false, [1, 1, 1, 1]]);
    });

    it('comes and goes at once with reduced motion', () => {
        still = true;
        const it = setup();
        it.layer.set(COURSE);
        expect(it.layers.get(LAYERS[2]!)!['text-opacity-transition']).toEqual({ duration: 0 });
        it.layer.set(null);
        vi.advanceTimersByTime(0);
        expect(it.ours()).toEqual([]);
    });

    it('is put on a style made again, with its picture, and only one that is still to be shown', () => {
        const it = setup();
        it.layer.set(COURSE);
        /** Everything a new style has lost. */
        const lose = () => {
            for (const id of LAYERS) it.map.removeLayer(id);
            it.map.removeSource('follow-course');
            it.images.clear();
        };
        lose();
        it.layer.install();
        it.layer.install();
        expect([it.ours(), [...it.images.keys()]]).toEqual([LAYERS, ['way-arrow']]);
        it.layer.set(null);
        vi.advanceTimersByTime(PANE_MS);
        it.layer.install();
        expect(it.ours()).toEqual([]);
    });

    /** The graphics context is taken away: the map has no style, and anything drawn would make it a new and empty one. */
    function lose(it: ReturnType<typeof setup>) {
        const { getStyle, getSource, getLayer, addSource, addLayer } = it.map;
        const drawn = vi.fn();
        Object.assign(it.map, {
            getStyle: () => undefined,
            getSource: () => undefined,
            getLayer: () => undefined,
            addSource: drawn,
            addLayer: drawn,
        });
        return {
            drawn,
            /** The context is back, with the style as it was when it went. */
            restore() {
                Object.assign(it.map, { getStyle, getSource, getLayer, addSource, addLayer });
                it.layer.install();
            },
        };
    }

    it('is what is followed now after the graphics context was away, not what a restored style brings', () => {
        const it = setup();
        const next = { ...COURSE, marks: [], credit: '© Other' };
        it.layer.set(COURSE);
        const away = lose(it);
        it.layer.set(next);
        expect(away.drawn).not.toHaveBeenCalled();
        away.restore();
        expect([it.ours(), it.opacity(), it.source()!.attribution]).toEqual([LAYERS, [1, 1, 1, 1], '© Other']);
        expect((it.source()!.data as { features: unknown[] }).features).toHaveLength(1);
    });

    it.each([
        ['while it was away', false],
        ['just before it went', true],
    ])('is gone after the graphics context was away, when following was stopped %s', (_, before) => {
        const it = setup();
        it.layer.set(COURSE);
        if (before) it.layer.set(null);
        const away = lose(it);
        if (!before) it.layer.set(null);
        away.restore();
        expect([it.ours(), it.source()]).toEqual([[], undefined]);
        vi.advanceTimersByTime(PANE_MS);
        expect(away.drawn).not.toHaveBeenCalled();
    });

    it('leaves nothing to do on a map that is gone', () => {
        const it = setup();
        it.layer.set(COURSE);
        it.layer.set(null);
        it.layer.dispose();
        it.map.getStyle = () => undefined as never;
        expect(() => vi.advanceTimersByTime(PANE_MS)).not.toThrow();
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('the words of a mark', () => {
    /** A round trip from its south side: the first leg goes east, the last comes from the west, both a little up. */
    const ROUND = [
        [10, 60],
        [10.02, 60.002],
        [10.02, 60.02],
        [9.98, 60.02],
        [9.98, 60.002],
        [10, 60],
    ];
    /** Which way is away from the line, as a side of the compass. */
    const away = (at: number[], ...way: number[][][]) => {
        const [east, north] = awayFrom(at, way as Course['way']);
        if (Math.hypot(east, north) < 1e-9) return 'nowhere';
        return Math.abs(north) >= Math.abs(east) ? (north > 0 ? 'north' : 'south') : east > 0 ? 'east' : 'west';
    };

    it('are away from the legs that are there: both of a round trip, else the one that begins or ends', () => {
        expect(away(ROUND[0]!, ROUND)).toBe('south');
        const north = [
            [10, 60],
            [10, 60.02],
        ];
        expect([away(north[0]!, north), away(north[1]!, north)]).toEqual(['south', 'north']);
        const east = [
            [10, 60],
            [10.02, 60.001],
        ];
        expect([away(east[0]!, east), away(east[1]!, east)]).toEqual(['west', 'east']);
        // A way through that ends where it nearly began has two legs there as well.
        expect(away(ROUND[0]!, [...ROUND.slice(0, -1), [9.9999, 60.0001]])).toBe('south');
    });

    it('are away from where the line has gone, not from its first few metres', () => {
        // A step to the south, and then north all the way.
        const turns = [
            [10, 60],
            [10, 59.9999],
            [10.0003, 60.01],
            [10, 60.02],
        ];
        expect(away(turns[0]!, turns)).toBe('south');
        // In pieces, as a preview's line may be.
        expect(away(turns[3]!, turns.slice(0, 2), turns.slice(2))).toBe('north');
    });

    it('have no side on a line of one place, and are drawn over it then', () => {
        expect(away([10, 60], [[10, 60]])).toBe('nowhere');
        expect(away([10, 60])).toBe('nowhere');
    });

    /** The words that are over their dot, all others being under it, and that both parts of the rule say so. */
    function above(it: ReturnType<typeof setup>) {
        const layout = it.specs.get(LAYERS[2]!)!.layout as Record<string, any>;
        const [, which, bottom, top] = layout['text-anchor'];
        expect([bottom, top]).toEqual(['bottom', 'top']);
        expect(layout['text-offset'][1]).toEqual(which);
        expect(layout['text-offset'][2][1][1]).toBeLessThan(0);
        expect(layout['text-offset'][3][1][1]).toBeGreaterThan(0);
        return which[2][1];
    }

    it('stand over or under the dot and centred on it, and go over where the map is turned', () => {
        const it = setup();
        it.layer.set(COURSE);
        // The line goes north-east from its start.
        expect(above(it)).toEqual(['Slutt']);
        expect(it.specs.get(LAYERS[2]!)!.layout).not.toHaveProperty('text-variable-anchor');
        const set = vi.spyOn(it.map, 'setLayoutProperty');
        it.layer.turned();
        expect(set).not.toHaveBeenCalled();

        // Walked with the way ahead up the screen, back towards the start: south is up.
        it.camera.bearing = 200;
        it.layer.turned();
        expect(above(it)).toEqual(['Start']);
        // On a style made again too.
        for (const id of LAYERS) it.map.removeLayer(id);
        it.map.removeSource('follow-course');
        it.layer.install();
        expect(above(it)).toEqual(['Start']);
    });

    it('do not go to and fro with a heading that shakes about the level', () => {
        const it = setup();
        const east = {
            ...COURSE,
            way: [
                [
                    [10, 60],
                    [10.02, 60],
                ],
            ],
            marks: [{ at: [10, 60], text: 'Start' }],
        };
        it.layer.set(east as unknown as Course);
        const was = above(it);
        const set = vi.spyOn(it.map, 'setLayoutProperty');
        for (const bearing of [5, -5, 8, 352]) {
            it.camera.bearing = bearing;
            it.layer.turned();
        }
        expect([above(it), set.mock.calls.length]).toEqual([was, 0]);
        it.camera.bearing = 90;
        it.layer.turned();
        const turned = above(it);
        it.camera.bearing = -90;
        it.layer.turned();
        expect([turned, above(it)]).toEqual([[], ['Start']]);
    });

    it('are one name at the first of two ends whose words would lie on one another, and two again from nearer', () => {
        const it = setup();
        const [start, end] = COURSE.marks;
        const named = () => {
            const field = (it.specs.get(LAYERS[2]!)!.layout as Record<string, any>)['text-field'];
            if (field[0] === 'get') return 'each its own';
            // Any mark but the two has its own words still.
            expect(field.at(-1)).toEqual(['get', 'text']);
            return [field[1][2], field[2], field[3][2], field[4]];
        };
        const apart = vi.spyOn(it.map, 'project');
        const show = (x: number, y: number) =>
            apart.mockImplementation((([lon]: [number, number]) =>
                lon === 10 ? { x: 100, y: 100 } : { x: 100 + x, y: 100 + y }) as never);
        // The end's words are over it and the start's under it: they meet where the end lies a little below the start.
        show(10, 28);
        it.layer.set({ ...COURSE, marks: [{ ...start!, near: 'Start og slutt' }, end!] });
        expect(named()).toEqual(['Start', 'Start og slutt', 'Slutt', '']);
        const set = vi.spyOn(it.map, 'setLayoutProperty');
        it.layer.turned();
        expect(set).not.toHaveBeenCalled();
        show(10, -28);
        it.layer.turned();
        expect(named()).toBe('each its own');
        show(60, 28);
        it.layer.turned();
        expect(named()).toBe('each its own');
        show(20, 30);
        it.layer.turned();
        expect(named()).toEqual(['Start', 'Start og slutt', 'Slutt', '']);
        // Ends with no name for both keep theirs.
        it.layer.set(COURSE);
        vi.advanceTimersByTime(PANE_MS);
        expect(named()).toBe('each its own');
    });

    it('have one name or two by what is drawn, not by the course that is on its way', () => {
        const it = setup();
        const [start, end] = COURSE.marks;
        const two = { ...COURSE, marks: [{ ...start!, near: 'Start og slutt' }, end!] };
        const text = () => (it.specs.get(LAYERS[2]!)!.layout as Record<string, any>)['text-field'][0];
        vi.spyOn(it.map, 'project').mockImplementation((() => ({ x: 100, y: 100 })) as never);
        // A loop has one mark. While it fades, the map comes to rest: the next course's second mark is not drawn yet.
        it.layer.set({ ...COURSE, marks: [{ at: [10, 60], text: 'Start og slutt' }] });
        it.layer.set(two);
        expect(() => it.layer.turned()).not.toThrow();
        expect(text()).toBe('get');
        vi.advanceTimersByTime(PANE_MS);
        const joined = text();
        // On its way out it stays as it was.
        const set = vi.spyOn(it.map, 'setLayoutProperty');
        it.layer.set(null);
        it.layer.turned();
        expect([set.mock.calls.length, text()]).toEqual([0, joined]);
    });

    it('do not flicker between one name and two where the ends lie just as far apart as that takes', () => {
        const it = setup();
        const [start, end] = COURSE.marks;
        let x = 0;
        vi.spyOn(it.map, 'project').mockImplementation((([lon]: [number, number]) =>
            lon === 10 ? { x: 100, y: 100 } : { x: 100 + x, y: 128 }) as never);
        it.layer.set({ ...COURSE, marks: [{ ...start!, near: 'Start og slutt' }, end!] });
        const text = () => (it.specs.get(LAYERS[2]!)!.layout as Record<string, any>)['text-field'][0];
        expect(text()).toBe('case');
        // "Start" and "Slutt" are 40 px wide each.
        for (x of [42, 38, 44, 39]) it.layer.turned();
        expect(text()).toBe('case');
        x = 60;
        it.layer.turned();
        expect(text()).toBe('get');
        x = 42;
        it.layer.turned();
        expect(text()).toBe('get');
    });

    it('are left alone while none is drawn', () => {
        const it = setup();
        it.camera.bearing = 180;
        expect(() => it.layer.turned()).not.toThrow();
        it.layer.set(COURSE);
        it.layer.set(null);
        vi.advanceTimersByTime(PANE_MS);
        it.camera.bearing = 0;
        expect(() => it.layer.turned()).not.toThrow();
    });
});

describe('the arrow', () => {
    it('points east, the same on both sides, with an edge the map can draw an outline from', () => {
        const { width, height, data } = arrowImage();
        const at = (x: number, y: number) => data[(y * width + x) * 4 + 3]!;
        const inside = (x: number, y: number) => at(x, y) >= 191;
        expect([inside(20, 20), inside(29, 20), inside(13, 11), inside(29, 11), inside(11, 20)]).toEqual([
            true,
            true,
            true,
            false,
            false,
        ]);
        for (let y = 1; y < height; y++) for (let x = 0; x < width; x++) expect(at(x, y)).toBe(at(x, height - y));
        // Clear of the picture's own edge, where an outline would be cut.
        for (let n = 0; n < width; n++) expect(Math.max(at(n, 0), at(0, n), at(width - 1, n))).toBeLessThan(120);
    });
});
