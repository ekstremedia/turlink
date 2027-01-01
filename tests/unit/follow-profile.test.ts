// A public path on synthetic Terrarium tiles. The real height reader runs, but the map and network never start.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { TERRAIN_MAXZOOM } from '../../resources/js/map/style';
import type { FetchTile } from '../../resources/js/map/terrain-heights';
import { terrainProfile } from '../../resources/js/routes/follow-profile';
import { placeAlong, profileLine } from '../../resources/js/routes/profile-line';
import type { Lines } from '../../resources/js/trips/api';

const fetchTile = vi.fn<FetchTile>();
const here = () => false;
/** Heights rise from 0 to 100 m across the middle half of each two-pixel tile. */
const slope = { width: 2, height: 2, data: [128, 0, 0, 255, 128, 100, 0, 255, 128, 0, 0, 255, 128, 100, 0, 255] };
const point = (column: number): [number, number] => [(column * 360) / 2 ** TERRAIN_MAXZOOM - 180, 60];
const path = (width = 0.5): Lines => [[point(2100.25), point(2100.25 + width)]];

beforeEach(() => {
    fetchTile.mockReset().mockResolvedValue(slope);
});

describe('placeAlong', () => {
    const lines: Lines = [
        [
            [0, 0],
            [0, 1],
        ],
        // The way to the next line is no part of the route, and one without a length has no place on it.
        [
            [5, 5],
            [5, 5],
        ],
        [
            [1, 0],
            [1, 3],
        ],
    ];

    it('goes along the lines one after another', () => {
        const at = (share: number) => placeAlong(lines, share, false)!.map((value) => Number(value.toFixed(6)));
        expect([0, 0.125, 0.25, 0.625, 1].map(at)).toEqual([
            [0, 0],
            [0, 0.5],
            [0, 1],
            [1, 1.5],
            [1, 3],
        ]);
    });

    it('turns half way where the route returns the same way', () => {
        const at = (share: number) => placeAlong(lines, share, true)!.map((value) => Number(value.toFixed(6)));
        expect(at(0.5)).toEqual([1, 3]);
        expect(at(0.25)).toEqual(at(0.75));
        expect(at(1)).toEqual([0, 0]);
    });

    it('has no place on a route without a length', () => {
        expect(placeAlong([[[1, 1]]], 0.5, false)).toBeNull();
    });
});

describe('profileLine', () => {
    it('locates the pointer by metres along both arms of a bend, independent of vertex spacing', () => {
        // At 60° north the eastward arm is a quarter of the walk.
        const path = profileLine([
            [10, 60],
            [10.02, 60],
            [10.02, 60.03],
        ])!;
        expect(path.length).toBeCloseTo(4447.8, 1);
        expect(path.at(0.125)[0]).toBeCloseTo(10.01, 8);
        expect(path.at(0.125)[1]).toBe(60);
        expect(path.at(0.5)[0]).toBe(10.02);
        expect(path.at(0.5)[1]).toBeCloseTo(60.01, 8);
    });

    it('handles stops at the start, at an exact sample distance and at the end', () => {
        const path = profileLine([
            [0, 0],
            [0, 0],
            [1, 0],
            [1, 0],
            [1, 0],
            [1, 1],
            [1, 1],
        ])!;
        expect(path.at(0)).toEqual([0, 0]);
        expect(path.at(0.5)).toEqual([1, 0]);
        expect(path.at(0.75)).toEqual([1, 0.5]);
        expect(path.at(1)).toEqual([1, 1]);
        expect(path.at(-0.1)).toEqual([0, 0]);
        expect(path.at(1.1)).toEqual([1, 1]);
    });

    it('refuses unusable coordinates, no distance and a path across the date line', () => {
        const invalid: Lines = [
            [],
            [[1, 1]],
            [
                [1, 1],
                [1, 1],
            ],
            [
                [NaN, 0],
                [0, 0],
            ],
            [
                [0, 0],
                [0, Infinity],
            ],
            [
                [0, 0],
                [0, 91],
            ],
            [
                [181, 0],
                [179, 0],
            ],
            [
                [179, 0],
                [-179, 0],
            ],
        ];
        for (const line of invalid) expect(profileLine(line)).toBeNull();
    });
});

describe('terrainProfile', () => {
    it('samples by distance, including both ends, independent of duplicate and unevenly spaced vertices', async () => {
        const line = [point(2100.25), point(2100.25), point(2100.26), point(2100.75), point(2100.75)];
        const heights = await terrainProfile([line], false, here, fetchTile);
        expect(heights.length).toBeGreaterThan(10);
        expect(heights[0]).toBe(0);
        expect(heights.at(-1)).toBe(100);
        heights.forEach((height, i) => expect(height).toBeCloseTo((i * 100) / (heights.length - 1), 0));
        expect(fetchTile).toHaveBeenCalledTimes(1);
    });

    it('includes the way back once, without a second read or a duplicated turn', async () => {
        const heights = await terrainProfile(path(), true, here, fetchTile);
        expect(heights).toEqual(heights.toReversed());
        expect(heights.filter((value) => value === 100)).toHaveLength(1);
        expect(heights.length).toBeLessThanOrEqual(129);
        expect(fetchTile).toHaveBeenCalledTimes(1);
    });

    it('keeps repeated visits to a tile in their places on a winding route', async () => {
        fetchTile.mockImplementation(async (_, x) => ({ width: 1, height: 1, data: [128, x - 2100, 0, 255] }));
        const route = [point(2100.5), point(2102.5), point(2100.5), point(2101.5)];
        const heights = await terrainProfile([route], false, here, fetchTile);
        expect(heights.filter((height, i) => height !== heights[i - 1])).toEqual([0, 1, 2, 1, 0, 1]);
        expect(fetchTile).toHaveBeenCalledTimes(3);
    });

    it('reads at most two of eight tiles at once and keeps their heights in walking order', async () => {
        let active = 0;
        let peak = 0;
        fetchTile.mockImplementation(async (_, x) => {
            peak = Math.max(peak, ++active);
            await Promise.resolve();
            active--;
            return { width: 1, height: 1, data: [128, x - 2100, 0, 255] };
        });
        const heights = await terrainProfile(path(7.5), false, here, fetchTile);
        expect(heights).toHaveLength(129);
        expect([...new Set(heights)]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(fetchTile).toHaveBeenCalledTimes(8);
        expect(peak).toBeLessThanOrEqual(2);
    });

    it('declines a ninth tile, gaps, unusable paths or a cancelled press without a read', async () => {
        const invalid: Lines[] = [path(8), [], [[]], path(0), [...path(), ...path(1)], [[point(NaN), point(1)]]];
        for (const segments of invalid) {
            expect(await terrainProfile(segments, false, here, fetchTile)).toEqual([]);
        }
        expect(await terrainProfile(path(), false, () => true, fetchTile)).toEqual([]);
        expect(fetchTile).not.toHaveBeenCalled();
    });

    it('drops the whole profile on missing terrain or a failed request, and can retry', async () => {
        fetchTile.mockResolvedValueOnce(slope).mockResolvedValueOnce(null);
        expect(await terrainProfile(path(2), false, here, fetchTile)).toEqual([]);
        fetchTile.mockRejectedValueOnce(new Error('offline'));
        expect(await terrainProfile(path(), false, here, fetchTile)).toEqual([]);
        expect((await terrainProfile(path(), false, here, fetchTile)).at(-1)).toBe(100);
    });

    it.each([0.5, 6])('discards even the last batch when the sheet closes (%s tiles across)', async (width) => {
        let closed = false;
        fetchTile.mockImplementation(async () => {
            await Promise.resolve();
            closed = true;
            return slope;
        });
        expect(await terrainProfile(path(width), false, () => closed, fetchTile)).toEqual([]);
        expect(fetchTile.mock.calls.length).toBeGreaterThan(0);
        expect(fetchTile.mock.calls.length).toBeLessThanOrEqual(2);
    });
});
