// Finding the part of the trip under a pointer, in metres: the nearest point and the nearest leg, within a
// tolerance, never across a break, and the same answer at any latitude.
import { describe, expect, it } from 'vite-plus/test';
import {
    metresPerPixel,
    nearestAmong,
    nearestLeg,
    nearestVertex,
    offsetPlace,
    placeOnLeg,
} from '../../resources/js/gpx/hit';
import { trackOf } from './support';

/** Degrees of latitude in a metre (the module's own approximation). */
const DEGREE_PER_M = 1 / 111_320;

/** Three points a hundred metres apart due north, from (8.8, 61.5). */
const line = () =>
    trackOf([
        [
            [8.8, 61.5, 100],
            [8.8, 61.5 + 100 * DEGREE_PER_M, 100],
            [8.8, 61.5 + 200 * DEGREE_PER_M, 100],
        ],
    ]);

describe('nearestVertex', () => {
    it('finds the point under the pointer, and how far off it is', async () => {
        const track = await line();

        const near = nearestVertex(track, 8.8, 61.5 + 98 * DEGREE_PER_M, 10)!;

        expect(near.index).toBe(1);
        expect(near.metres).toBeCloseTo(2, 1);
    });

    it('finds nothing farther than the tolerance, and the point just inside it', async () => {
        const track = await line();

        expect(nearestVertex(track, 8.8, 61.5 + 50 * DEGREE_PER_M, 40)).toBeNull();
        expect(nearestVertex(track, 8.8, 61.5 + 50 * DEGREE_PER_M, 51)!.index).toBe(0);
    });

    it('measures east-west in metres too, whatever the latitude', async () => {
        // At 61.5 N a degree of longitude is about 53 km: 0.001 degree is 53 m, not 111 m.
        const track = await trackOf([
            [
                [8.8, 61.5, 0],
                [8.801, 61.5, 0],
            ],
        ]);

        const near = nearestVertex(track, 8.8, 61.5, 100)!;
        expect(near.index).toBe(0);
        // Halfway between the two, 26.5 m from each: in reach of 30 m but not of 20 m.
        expect(nearestVertex(track, 8.8005, 61.5, 20)).toBeNull();
        expect(nearestVertex(track, 8.8005, 61.5, 30)!.metres).toBeCloseTo(26.5, 0);
    });

    it('takes the earlier of two points at one place, such as the two passes of an out-and-back', async () => {
        const track = await trackOf([
            [
                [8.8, 61.5, 0],
                [8.8, 61.501, 0],
                [8.8, 61.5, 0],
            ],
        ]);

        expect(nearestVertex(track, 8.8, 61.5, 5)!.index).toBe(0);
    });
});

describe('nearestAmong', () => {
    it('looks only at the points it is given', async () => {
        const track = await line();

        expect(nearestAmong(track, [2], 8.8, 61.5, 500)!.index).toBe(2);
        expect(nearestAmong(track, [], 8.8, 61.5, 500)).toBeNull();
        expect(nearestAmong(track, [0, 1, 2], 8.8, 61.5 + 190 * DEGREE_PER_M, 500)!.index).toBe(2);
    });
});

describe('nearestLeg', () => {
    it('finds the leg under the pointer and where along it, in the middle and at the ends', async () => {
        const track = await line();

        const middle = nearestLeg(track, 8.8, 61.5 + 150 * DEGREE_PER_M, 10)!;
        expect(middle.index).toBe(1);
        expect(middle.along).toBeCloseTo(0.5, 2);
        expect(middle.metres).toBeCloseTo(0, 1);

        // Beside the line: the foot of the perpendicular, 5 m away.
        const beside = nearestLeg(track, 8.8 + 0.0001, 61.5 + 25 * DEGREE_PER_M, 10)!;
        expect(beside.index).toBe(0);
        expect(beside.along).toBeCloseTo(0.25, 2);
        expect(beside.metres).toBeCloseTo(5.3, 0);

        // Past the end of the line: the end, not an extension of it.
        const past = nearestLeg(track, 8.8, 61.5 + 205 * DEGREE_PER_M, 10)!;
        expect(past.index).toBe(1);
        expect(past.along).toBe(1);
    });

    it('finds nothing outside the tolerance', async () => {
        const track = await line();

        expect(nearestLeg(track, 8.8 + 0.001, 61.5 + 50 * DEGREE_PER_M, 10)).toBeNull();
    });

    it('finds no leg in the gap between two segments', async () => {
        const track = await trackOf([
            [
                [8.8, 61.5, 0],
                [8.8, 61.501, 0],
            ],
            [
                [8.8, 61.502, 0],
                [8.8, 61.503, 0],
            ],
        ]);
        const middleOfGap = 61.5015;

        expect(nearestLeg(track, 8.8, middleOfGap, 20)).toBeNull();
        // Next to the second segment's own leg it is found, with the index of that leg.
        expect(nearestLeg(track, 8.8, 61.5025, 20)!.index).toBe(2);
    });

    it('is quick enough for a hundred thousand points', async () => {
        const points: Array<[number, number, number]> = Array.from({ length: 100_000 }, (_, i) => [
            8.8 + (i % 1000) * 1e-5,
            61.5 + Math.floor(i / 1000) * 1e-4,
            0,
        ]);
        const track = await trackOf([points]);

        // A click scans the whole track twice. The quickest of ten counts, since a busy machine can hold up any one.
        const took = Array.from({ length: 10 }, () => {
            const started = performance.now();
            nearestVertex(track, 8.8, 61.5, 5);
            nearestLeg(track, 8.8, 61.5, 5);
            return performance.now() - started;
        });
        expect(Math.min(...took)).toBeLessThan(50);
    });
});

describe('the helpers', () => {
    it('puts a point a fraction of the way along a leg', async () => {
        const track = await line();

        const place = placeOnLeg(track, 0, 0.25);

        expect(place.lon).toBe(8.8);
        expect(place.lat).toBeCloseTo(61.5 + 25 * DEGREE_PER_M, 9);
    });

    it('offsets a place by metres east and north, east metres being longer in degrees the farther north', () => {
        const here = offsetPlace(8.8, 61.5, 53, 0);
        const equator = offsetPlace(8.8, 0, 53, 0);

        expect(here.lat).toBe(61.5);
        expect(here.lon - 8.8).toBeGreaterThan(equator.lon - 8.8);
        // And it is the inverse of how the scan measures.
        expect(
            nearestVertex({ ...fake(8.8, 61.5), pointCount: 1 } as never, here.lon, here.lat, 60)!.metres,
        ).toBeCloseTo(53, 0);
        expect(offsetPlace(8.8, 61.5, 0, 10).lat).toBeCloseTo(61.5 + 10 * DEGREE_PER_M, 9);
    });

    it('says how wide a pixel is: half as wide at each zoom, and narrower toward the poles', () => {
        expect(metresPerPixel(15, 0) / metresPerPixel(16, 0)).toBeCloseTo(2, 9);
        expect(metresPerPixel(16, 60)).toBeCloseTo(metresPerPixel(16, 0) / 2, 3);
        expect(metresPerPixel(16, 61.5)).toBeCloseTo(0.57, 2);
    });
});

/** The columns of a one-point track at (lon, lat), enough for the scan. */
function fake(lon: number, lat: number) {
    return { lon: Float64Array.of(lon), lat: Float64Array.of(lat), starts: [0] };
}
