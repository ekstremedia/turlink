// The gate of the route catalogue (`routes/gate.ts`; `docs/route-catalogue.md`, "What leaves the device"): which box of
// a map view may be sent, and why none is. The places are made up, at round numbers: most on the equator, where a
// degree east is as long as a degree north, so the limits can be hit exactly. No hidden zone is asked: the catalogue's
// routes are public.
import { describe, expect, it } from 'vite-plus/test';
import type { Box } from '../../resources/js/trips/geometry';
import { fitsSearch, gate, outward, type Gated } from '../../resources/js/routes/gate';

const free = (view: Box) => gate(view, { recording: false });
const sentOf = (gated: Gated): Box => {
    if (!('box' in gated)) throw new Error(`refused: ${gated.refused}`);
    const [west, south, east, north] = gated.box;
    return { west, south, east, north };
};
const holds = (outer: Box, inner: Box) =>
    outer.west <= inner.west && outer.south <= inner.south && outer.east >= inner.east && outer.north >= inner.north;
const view = (west: number, south: number, east: number, north: number): Box => ({ west, south, east, north });

/** The double next to `value`, below it (`-1`) or above it (`1`). */
function beside(value: number, way: -1 | 1): number {
    if (value === 0) return way * Number.MIN_VALUE;
    const double = new Float64Array([value]);
    const bits = new BigInt64Array(double.buffer);
    bits[0]! += value > 0 === way > 0 ? 1n : -1n;
    return double[0]!;
}

/** A view of about 4 km round a made-up place, off the grid on every side. */
const SMALL = view(10.06132, 60.00124, 10.13043, 60.01871);

describe('what stands before the view is looked at', () => {
    it('sends nothing while a walk is recorded, paused or recovered', () => {
        expect(gate(SMALL, { recording: true })).toEqual({ refused: 'recording' });
    });

    it('sends nothing while it cannot be told whether one is', () => {
        expect(gate(SMALL, { recording: null })).toEqual({ refused: 'unread' });
    });

    it.each([
        ['over the antimeridian, as the map gives it', view(179.9, 0, 180.1, 0.1)],
        ['over the antimeridian, its sides named by the world', view(179.9, 0, -179.9, 0.1)],
        ['past the western edge', view(-180.1, 0, -179.9, 0.1)],
        ['upside down', view(10, 60.1, 10.1, 60)],
        ['of no width', view(10, 60, 10, 60.1)],
        ['of no height', view(10, 60, 10.1, 60)],
        ['past the pole', view(10, 89.9, 10.1, 90.1)],
        ['with a corner that is not a number', view(Number.NaN, 60, 10.1, 60.1)],
        ['with a corner at infinity', view(10, 60, Number.POSITIVE_INFINITY, 60.1)],
    ])('refuses a view %s', (_name, box) => {
        expect(free(box)).toEqual({ refused: 'invalid' });
    });
});

describe('the box that is sent', () => {
    it('is the view widened outward to three decimals, west, south, east, north, whatever its size', () => {
        expect(free(SMALL)).toEqual({ box: [10.061, 60.001, 10.131, 60.019] });
        expect(free(view(-10.13043, -60.01871, -10.06132, -60.00124))).toEqual({
            box: [-10.131, -60.019, -10.061, -60.001],
        });
        expect(free(view(10.0001, 60.0001, 10.7499, 60.4999))).toEqual({ box: [10, 60, 10.75, 60.5] });
    });

    it('keeps an edge that lies on a grid line, and never writes 59.949999999 or shrinks', () => {
        for (let line = -60_000; line < 60_000; line += 7) {
            const [south, north] = [line / 1000, (line + 1) / 1000];
            expect(free(view(south, south, north, north))).toEqual({ box: [south, south, north, north] });
            // The very next double outside goes to the next line out, never in.
            const [under, over] = [beside(south, -1), beside(north, 1)];
            expect(free(view(under, under, over, over))).toEqual({
                box: [(line - 1) / 1000, (line - 1) / 1000, (line + 2) / 1000, (line + 2) / 1000],
            });
        }
        expect(JSON.stringify(free(view(9.9991, 59.9491, 9.9999, 59.9499)))).toBe('{"box":[9.999,59.949,10,59.95]}');
    });

    it('writes a zero without a sign', () => {
        // `toEqual` tells `-0` from `0`.
        expect(free(view(-0.0004, -0.0004, -0.0001, -0.0001))).toEqual({ box: [-0.001, -0.001, 0, 0] });
    });

    it('takes a box on two decimals, as the one round a position is, as it is', () => {
        const near = outward(view(8.12345, 61.54321, 8.49876, 61.72345), 100);
        expect(near).toEqual({ west: 8.12, south: 61.54, east: 8.5, north: 61.73 });
        expect(free(near)).toEqual({ box: [8.12, 61.54, 8.5, 61.73] });
        for (let line = -6000; line < 6000; line++) {
            const [a, b] = [line / 100, (line + 1) / 100];
            expect(free(view(a, a, b, b))).toEqual({ box: [a, a, b, b] });
        }
    });

    it('has no side over 200 km, measured as the server does: the width where the box is widest', () => {
        expect(free(view(0, 0, 0.1, 1.798))).toEqual({ box: [0, 0, 0.1, 1.798] });
        // 1.8 degrees of latitude are 200,151 m.
        expect(free(view(0, 0, 0.1, 1.8))).toEqual({ refused: 'too_wide' });
        expect(free(view(10, 60, 13.5, 60.5))).toEqual({ box: [10, 60, 13.5, 60.5] });
        // 3.6 degrees of longitude are 200,151 m on the southern side and 198.6 km at the middle.
        expect(free(view(10, 60, 13.6, 60.5))).toEqual({ refused: 'too_wide' });
        expect(free(view(10, -60.5, 13.6, -60))).toEqual({ refused: 'too_wide' });
    });

    it('is refused when the view fits and its rounding does not, and `fitsSearch` says so', () => {
        const tight = view(0, 0.0001, 0.1, 1.7986);
        expect(free(tight)).toEqual({ refused: 'too_wide' });
        expect(fitsSearch(tight)).toBe(false);
        expect(fitsSearch(view(0, 0, 0.1, 1.798))).toBe(true);
    });

    it('holds every view, and is never more than a thousandth of a degree wider on a side', () => {
        // A seeded series (mulberry32): the same views every run.
        let seed = 14;
        const random = () => {
            seed = (seed + 0x6d2b79f5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
        };
        for (let i = 0; i < 20_000; i++) {
            const west = (random() - 0.5) * 340;
            const south = (random() - 0.5) * 130;
            const box = view(west, south, west + 0.001 + random() * 0.4, south + 0.001 + random() * 0.4);
            const sent = sentOf(free(box));
            expect(holds(sent, box)).toBe(true);
            for (const side of ['west', 'south', 'east', 'north'] as const) {
                expect(Math.abs(sent[side] - box[side])).toBeLessThan(0.001);
                expect(Number(sent[side].toFixed(3))).toBe(sent[side]);
            }
        }
    });
});
