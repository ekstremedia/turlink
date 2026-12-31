// Which of My tracks' lines a press on the map lands on (R41): the nearest within a finger's reach, in screen pixels.
import { describe, expect, it } from 'vite-plus/test';
import { boxAhead, TRACK_HIT_PX, trackAt } from '../../resources/js/map/track-hit';

/** A flat screen: a place `[lon, lat]` is `lon * 10` px right and `lat * 10` px down, so the tests can say pixels. */
const project = ([lon, lat]: [number, number]) => ({ x: lon * 10, y: lat * 10 });

describe('the line a press lands on', () => {
    const lines: Array<Array<[number, number]>> = [
        [
            [0, 0],
            [10, 0],
        ],
        [
            [0, 5],
            [10, 5],
            [10, 9],
        ],
    ];
    const owners = ['a', 'b'];

    it('is the trip whose line passes within reach of the press', () => {
        expect(trackAt(lines, owners, { x: 50, y: TRACK_HIT_PX - 1 }, project)).toBe('a');
        // The second line's corner and its second stretch count too, not only the first stretch.
        expect(trackAt(lines, owners, { x: 100, y: 90 }, project)).toBe('b');
    });

    it('collects each walk just once, even on a colour boundary and beside a visit', () => {
        const hits = new Set<string>();
        trackAt([...lines, lines[0]!, [[5, 0]]], ['a', 'b', 'a', 'dot'], { x: 50, y: 0 }, project, { hits });
        expect([...hits]).toEqual(['a', 'dot']);
    });

    it('is the nearest of two lines that are both within reach', () => {
        const near: Array<Array<[number, number]>> = [
            [
                [0, 0],
                [10, 0],
            ],
            [
                [0, 1],
                [10, 1],
            ],
        ];
        expect(trackAt(near, owners, { x: 50, y: 7 }, project)).toBe('b');
        expect(trackAt(near, owners, { x: 50, y: 3 }, project)).toBe('a');
    });

    it('is none for a press beyond reach, for no lines, and for a line with no owner', () => {
        expect(trackAt(lines, owners, { x: 50, y: 30 }, project)).toBeNull();
        expect(trackAt([], [], { x: 0, y: 0 }, project)).toBeNull();
        expect(trackAt(lines, ['a'], { x: 50, y: 50 }, project)).toBeNull();
    });

    it('measures to the end of a stretch, not to the line it lies on', () => {
        // Far beyond the end of the first line along its own direction, so the end point is what is nearest.
        expect(trackAt([lines[0]!], ['a'], { x: 100 + TRACK_HIT_PX + 5, y: 0 }, project)).toBeNull();
        expect(trackAt([lines[0]!], ['a'], { x: 100 + TRACK_HIT_PX - 1, y: 0 }, project)).toBe('a');
    });

    it('takes a line of one place as a point', () => {
        expect(trackAt([[[3, 3]]], ['a'], { x: 30, y: 30 }, project)).toBe('a');
    });
});

describe('the line in front', () => {
    const two: Array<Array<[number, number]>> = [
        [
            [0, 0],
            [10, 0],
        ],
        [
            [0, 0.5],
            [10, 0.5],
        ],
    ];

    it('stays until another is clearly nearer, so that two walks along one path do not take turns', () => {
        // 1 and 4 px away: `b` is 3 px farther, which is clearly; at 2 and 3 px it is not.
        expect(trackAt(two, ['a', 'b'], { x: 50, y: 1 }, project, { keep: 'b' })).toBe('a');
        expect(trackAt(two, ['a', 'b'], { x: 50, y: 2 }, project, { keep: 'b' })).toBe('b');
        expect(trackAt(two, ['a', 'b'], { x: 50, y: 2 }, project)).toBe('a');
    });

    it('does not keep what is out of reach or gone', () => {
        expect(trackAt(two, ['a', 'b'], { x: 50, y: 60 }, project, { keep: 'b' })).toBeNull();
        expect(trackAt(two, ['a', 'b'], { x: 50, y: 1 }, project, { keep: 'gone' })).toBe('a');
    });
});

describe('a line of many places, of which only those within reach are put on the screen', () => {
    // 2,000 places a tenth of a pixel apart along a degree grid of 10 px: 200 units long.
    const long: Array<[number, number]> = Array.from({ length: 2000 }, (_, i) => [i * 0.01, 0]);
    const near = { west: 9, south: -2, east: 11, north: 2, stepLon: 0.2, stepLat: 0.2 };

    it('answers as with every place, having projected few of them', () => {
        let projected = 0;
        const counted = (place: [number, number]) => (projected++, project(place));
        expect(trackAt([long], ['a'], { x: 100, y: 10 }, counted, { near })).toBe('a');
        expect(projected).toBeLessThan(40);
        expect(trackAt([long], ['a'], { x: 100, y: 10 }, project)).toBe('a');
        expect(trackAt([long], ['a'], { x: 100, y: 40 }, counted, { near })).toBeNull();
    });

    it('has its boxes made ahead a few lines at a time, and answers the same', () => {
        const lines = Array.from({ length: 5 }, (_, n) => long.map(([lon]): [number, number] => [lon, n * 10]));
        // With no time at all nothing is made, and it says where to go on from.
        expect(boxAhead(lines, 0, 0)).toBe(0);
        expect(boxAhead(lines, 2, 1000)).toBe(5);
        expect(trackAt(lines, ['a', 'b', 'c', 'd', 'e'], { x: 100, y: 0 }, project, { near })).toBe('a');
    });

    it('projects nothing of a line that is nowhere near', () => {
        let projected = 0;
        const away = long.map(([lon]): [number, number] => [lon, 80]);
        expect(
            trackAt([away], ['a'], { x: 100, y: 10 }, (place) => (projected++, project(place)), { near }),
        ).toBeNull();
        expect(projected).toBe(0);
    });

    it('takes the stretch that crosses what is within reach with both its places outside it, and a lone place', () => {
        const across: Array<[number, number]> = [
            [0, 0],
            [100, 0],
        ];
        expect(trackAt([across], ['a'], { x: 100, y: 0 }, project, { near })).toBe('a');
        expect(trackAt([[[10, 0]]], ['a'], { x: 100, y: 0 }, project, { near })).toBe('a');
    });
});
