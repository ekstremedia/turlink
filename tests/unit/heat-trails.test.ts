// Synthetic heat cells on the server's Web Mercator grid. Only adjacent occupied cells may form a trail.
import { describe, expect, it } from 'vite-plus/test';
import type { HeatCells } from '../../resources/js/trips/api';
import { PLANE_M, latOf } from '../../resources/js/trips/geometry';
import { heatTrails, type HeatTrails } from '../../resources/js/trips/heat-trails';

type Visit = [x: number, y: number, count?: number];

/** Centres to five decimal places, as returned by GET trips/heat. */
function cells(visits: Visit[], cellM = 50): HeatCells {
    const result: HeatCells = { cellM, lon: [], lat: [], n: [] };
    for (const [x, y, n = 1] of visits) {
        const east = (Math.floor((PLANE_M * 0.53) / cellM) + x + 0.5) * cellM - PLANE_M / 2;
        const north = (Math.floor((PLANE_M * 0.72) / cellM) + y + 0.5) * cellM - PLANE_M / 2;
        result.lon.push(Number(((east * 360) / PLANE_M).toFixed(5)));
        result.lat.push(Number(latOf(north).toFixed(5)));
        result.n.push(n);
    }
    return result;
}

/** The coordinates of a strand, failing if the renderer would receive the wrong geometry. */
function line(feature: HeatTrails['features'][number]) {
    const { geometry } = feature;
    if (geometry.type !== 'LineString') throw new Error('Expected one continuous trail');
    return geometry.coordinates;
}

describe('heat trails', () => {
    it('keeps an empty view empty and isolated visits as points even at coarse zooms', () => {
        expect(heatTrails(cells([]))).toEqual({ type: 'FeatureCollection', features: [] });
        const input = cells(
            [
                [0, 0, 3],
                [2, 0, 12],
            ],
            3200,
        );
        const { features } = heatTrails(input);
        expect(features).toHaveLength(2);
        for (const [i, { geometry, properties }] of features.entries()) {
            expect(geometry.type).toBe('Point');
            expect(properties.n).toBe(input.n[i]);
            expect(geometry.coordinates[0]).toBeCloseTo(input.lon[i]!, 4);
            expect(geometry.coordinates[1]).toBeCloseTo(input.lat[i]!, 4);
        }
    });

    it('joins diagonal cells but leaves a missing cell empty', () => {
        const { features } = heatTrails(
            cells([
                [0, 0],
                [1, 1],
                [3, 3],
                [4, 4],
            ]),
        );
        expect(features).toHaveLength(2);
        for (const feature of features) expect(line(feature)).toHaveLength(2);
    });

    it('keeps all three short arms of a fork and joins them exactly once', () => {
        const input = cells([
            [0, 0],
            [1, 0],
            [-1, 0],
            [0, 1],
        ]);
        const { features } = heatTrails(input);
        expect(features).toHaveLength(3);
        const ends = features.flatMap(line);
        for (let i = 1; i < 4; i++) {
            expect(
                ends.filter(([x, y]) => Math.abs(x - input.lon[i]!) < 1e-5 && Math.abs(y - input.lat[i]!) < 1e-5),
            ).toHaveLength(1);
        }
        expect(new Set(ends.map(String)).size).toBe(4);
    });

    it('keeps both directions through a crossing without duplicating its edges', () => {
        const { features } = heatTrails(
            cells([
                [0, 0],
                [1, 0],
                [-1, 0],
                [0, -1],
                [0, 1],
            ]),
        );
        expect(features).toHaveLength(2);
        const [a, b] = features.map(line);
        expect(a).toHaveLength(2);
        expect(b).toHaveLength(2);
        const horizontal = (path: number[][]) => path[0]![1] === path[1]![1];
        expect(horizontal(a!)).not.toBe(horizontal(b!));
    });

    it('retains a neighbour along an edge for every cell it folds into a wider path', () => {
        const input = cells([
            [1, 0],
            [0, 1],
            [1, 1],
            [2, 1],
            [0, 2],
            [1, 2],
        ]);
        const points = heatTrails(input).features.flatMap(line);
        // The top-left cell may merge with a neighbour. It must not slide diagonally through a second cell.
        expect(points.some(([x, y]) => x <= input.lon[2]! + 1e-5 && y > input.lat[2]!)).toBe(true);
    });

    it('draws a ring with no fork or end once and closes it', () => {
        const { features } = heatTrails(
            cells([
                [0, 0],
                [1, 0],
                [2, 0],
                [2, 1],
                [2, 2],
                [1, 2],
                [0, 2],
                [0, 1],
            ]),
        );
        expect(features).toHaveLength(1);
        const loop = line(features[0]!);
        expect(loop.length).toBeGreaterThan(4);
        expect(loop[0]).toEqual(loop.at(-1));
        expect(new Set(loop.map(String)).size).toBe(loop.length - 1);
    });

    it('combines adjacent rows along the busier path and keeps the high colour at twelve trips', () => {
        const input = cells(Array.from({ length: 20 }, (_, i) => [i >> 1, i % 2, i % 2 ? 12 : 1]));
        const { features } = heatTrails(input);
        expect(features).toHaveLength(1);
        expect(features[0]!.properties.n).toBe(12);
        for (const point of line(features[0]!)) expect(point[1]).toBeCloseTo(input.lat[1]!, 4);
    });

    it('shares the cut between colours, ignoring a single missed cell on a busy stretch', () => {
        const input = cells(Array.from({ length: 16 }, (_, i) => [i, 0, i < 8 || i === 12 ? 1 : 4]));
        const { features } = heatTrails(input);
        expect(features.map((f) => f.properties.n)).toEqual([1, 4]);
        expect(line(features[0]!).at(-1)).toEqual(line(features[1]!)[0]);
    });

    it('keeps both ends of a straight 20,000-cell answer without expanding it into thousands of identical steps', () => {
        const input = cells(Array.from({ length: 20_000 }, (_, i) => [i, 0]));
        const { features } = heatTrails(input);
        expect(features).toHaveLength(1);
        const points = line(features[0]!);
        expect(points).toHaveLength(2);
        expect(points[0]![0]).toBeCloseTo(input.lon[0]!, 4);
        expect(points[1]![0]).toBeCloseTo(input.lon.at(-1)!, 4);
    });
});
