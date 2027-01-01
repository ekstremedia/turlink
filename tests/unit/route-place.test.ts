// Where a walker is on a planned route, for the words beside the map of a live walk (`trips/route-place.ts`).
import { describe, expect, it } from 'vite-plus/test';
import { placeOnRoute } from '../../resources/js/trips/route-place';
import type { XY } from '../../resources/js/trips/public-walk';

/** A way straight north, a kilometre and some long. */
const OUT: XY[] = [
    [10, 60],
    [10, 60.005],
    [10, 60.01],
];

describe('a place on a planned route', () => {
    it('is told along it, and how far from it when it is off', () => {
        const on = placeOnRoute([OUT], [10.0002, 60.0025])!;
        expect(on.awayM).toBe(0);
        expect(on.alongM! / on.lengthM).toBeCloseTo(0.25, 2);
        expect(on.lengthM).toBeCloseTo(1112, 0);
        const off = placeOnRoute([OUT], [10.01, 60.0025])!;
        expect(off.awayM).toBeCloseTo(556, 0);
        expect(off.alongM).toBeNull();
    });

    it('is not told along a route that comes by twice, and there is nothing to tell of none', () => {
        const back = [...OUT, ...OUT.toReversed()];
        expect(placeOnRoute([back], [10, 60.0025])).toMatchObject({ awayM: 0, alongM: null });
        // At the turn both are one place.
        expect(placeOnRoute([back], [10, 60.01])!.alongM).not.toBeNull();
        expect(placeOnRoute([], [10, 60])).toBeNull();
        expect(placeOnRoute([[[10, 60]]], [10, 60])).toBeNull();
    });
});
