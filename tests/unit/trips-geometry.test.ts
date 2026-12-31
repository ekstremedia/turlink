// The pure parts of the trips on the map: what the server's answers are read as (`trips/api.ts`) and where things go on a screen
// (`trips/geometry.ts`). Synthetic places only.
import { describe, expect, it } from 'vite-plus/test';
import { isTooWide, parseGhosts, parseHeat, parseListed, parseTrip } from '../../resources/js/trips/api';
import {
    aroundBox,
    bboxText,
    heatFits,
    latOf,
    planeY,
    PLANE_M,
    routePath,
    snapOut,
    widen,
    within,
} from '../../resources/js/trips/geometry';

describe('the answers of the server', () => {
    it('reads the ghosts of a lines answer and leaves out what is not a line', () => {
        const body = {
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    properties: { uuid: 'a', name: 'Rundt', started_at_ms: 5, distance_m: 1200 },
                    geometry: {
                        type: 'MultiLineString',
                        coordinates: [
                            [
                                [10, 60],
                                [10.1, 60.1],
                            ],
                            [[10, 60]],
                        ],
                    },
                },
                { type: 'Feature', properties: { uuid: 'b' }, geometry: { type: 'Point', coordinates: [1, 2] } },
                { type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: [] } },
                null,
            ],
        };
        expect(parseGhosts(body)).toEqual([
            {
                uuid: 'a',
                name: 'Rundt',
                startedAtMs: 5,
                distanceM: 1200,
                lines: [
                    [
                        [10, 60],
                        [10.1, 60.1],
                    ],
                ],
            },
        ]);
        expect(parseGhosts({})).toEqual([]);
        expect(parseGhosts(null)).toEqual([]);
    });

    it('refuses malformed heat without joining the points either side of a gap', () => {
        const walk = { uuid: 'a', started_at_ms: 1, distance_m: 32 };
        const good = {
            n: 1,
            line: [
                [10, 60],
                [11, 60],
            ],
        };
        expect(parseHeat({ trails: [] })).toEqual([]);
        for (const bad of [
            null,
            {},
            { walks: [], parts: [good] },
            { walks: [walk], parts: [] },
            { walks: [{}], parts: [good] },
            { walks: [walk], parts: [{ n: 1, line: [[10, 60], null, [11, 60]] }] },
            { walks: [walk], parts: [{ ...good, n: 0 }] },
        ])
            expect(parseHeat({ trails: [bad] })).toBeNull();
        expect(parseHeat(undefined)).toBeNull();
    });

    it('tells a view that was too wide from any other refusal', () => {
        expect(isTooWide({ status: 422, body: { errors: { bbox: ['api.error.out_of_range'] } } })).toBe(true);
        expect(isTooWide({ status: 422, body: { errors: { bbox: ['api.error.invalid'] } } })).toBe(false);
        expect(isTooWide({ status: 500, body: { errors: { bbox: ['api.error.out_of_range'] } } })).toBe(false);
        expect(isTooWide({ status: 422 })).toBe(false);
    });

    it('reads a trip with its heights and where its segments start, and refuses a track whose arrays differ', () => {
        const trip = parseTrip({
            trip: {
                uuid: 'a',
                name: null,
                started_at_ms: 7,
                ended_at_ms: 9,
                totals: { distance_m: 10, ascent_m: 2, duration_s: 4 },
            },
            track: { lon: [1, 2, 3], lat: [4, 5, 6], t: [7, 8], ele: [10, null], starts: [0, 2] },
        });
        expect(trip).toMatchObject({ uuid: 'a', name: null, distanceM: 10, ascentM: 2, durationS: 4, endedAtMs: 9 });
        expect(trip?.track).toEqual({
            lon: [1, 2, 3],
            lat: [4, 5, 6],
            t: [7, 8, null],
            ele: [10, null, null],
            starts: [0, 2],
        });
        expect(parseTrip({ trip: { uuid: 'a' }, track: { lon: [1], lat: [] } })).toBeNull();
        expect(parseTrip({ track: { lon: [], lat: [] } })).toBeNull();
    });

    it('reads the list, a trip with no end as being recorded', () => {
        const listed = parseListed({
            trips: [
                {
                    uuid: 'a',
                    name: 'X',
                    started_at_ms: 1,
                    ended_at_ms: 2,
                    utc_offset_s: 3600,
                    totals: { distance_m: 5 },
                },
                { uuid: 'b', started_at_ms: 3 },
                { uuid: 'c' },
            ],
        });
        expect(listed.map((trip) => [trip.uuid, trip.running, trip.distanceM, trip.name])).toEqual([
            ['a', false, 5, 'X'],
            ['b', true, null, null],
        ]);
    });
});

describe('the box of a heat request', () => {
    it('allows exactly 64 tiles and reduces detail for a wider region', () => {
        const region = { west: 0, south: 60, east: 0.703125, north: 60.1 };
        expect(heatFits(region, 15)).toBe(true);
        expect(heatFits({ ...region, east: region.east + 0.00001 }, 15)).toBe(false);
        expect(heatFits(region, 16)).toBe(false);
    });

    it('is written as the server reads it', () => {
        expect(bboxText({ west: 10, south: 59.5, east: 10.123456789, north: 60 })).toBe(
            '10.00000,59.50000,10.12346,60.00000',
        );
    });
});

describe('what is drawn', () => {
    it('projects heat rows from the equator and holds the poles to the edges of the plane', () => {
        expect(planeY(0)).toBeCloseTo(0, 6);
        expect(planeY(90)).toBeCloseTo(PLANE_M / 2, 5);
        expect(planeY(-90)).toBeCloseTo(-PLANE_M / 2, 5);
        for (const lat of [-80, -60, 0, 60, 80]) expect(latOf(planeY(lat))).toBeCloseTo(lat, 9);
    });

    it('draws a route inside its box, a move to each segment, and nothing for no line', () => {
        const path = routePath(
            [
                [
                    [10, 60],
                    [10.01, 60.01],
                ],
                [
                    [10.02, 60],
                    [10.03, 60.02],
                ],
            ],
            48,
            5,
        );
        expect(path.match(/M/g)).toHaveLength(2);
        const numbers = [...path.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
        expect(Math.min(...numbers)).toBeGreaterThanOrEqual(5 - 0.1);
        expect(Math.max(...numbers)).toBeLessThanOrEqual(43 + 0.1);
        expect(routePath([])).toBe('');
        expect(routePath([[[10, 60]]])).toBe('');
    });

    it('keeps the shape of a route: a line twice as long as it is tall is drawn so', () => {
        // At 60 degrees north a degree of longitude is half a degree of latitude on the ground.
        const path = routePath(
            [
                [
                    [10, 60],
                    [11, 60.5],
                ],
            ],
            48,
            5,
        );
        const [x1, y1, x2, y2] = [...path.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
        expect(Math.abs(x2! - x1!)).toBeCloseTo(Math.abs(y2! - y1!), 0);
    });

    it('asks for the box of a circle round a place, with a margin and never outside the world', () => {
        const box = aroundBox({ lat: 60, lon: 10 }, 10_000);
        expect(box.north - 60).toBeCloseTo((10_200 / 6_371_000) * (180 / Math.PI), 2);
        expect((box.east - box.west) / 2).toBeGreaterThan(box.north - 60);
        const pole = aroundBox({ lat: 89.9, lon: 179.9 }, 10_000);
        expect(pole.east).toBeLessThanOrEqual(180);
        expect(pole.north).toBeLessThanOrEqual(90);
    });

    it('holds a bbox to the world, so that a map panned over the antimeridian cannot be refused', () => {
        expect(bboxText({ west: 170, south: 59, east: 195, north: 61 })).toBe('170.00000,59.00000,180.00000,61.00000');
        expect(bboxText({ west: -190, south: -95, east: -170, north: 61 })).toBe(
            '-180.00000,-90.00000,-170.00000,61.00000',
        );
    });

    it('widens a box outward to a grid, and by a share of its own size', () => {
        expect(bboxText(snapOut({ west: 10.013, south: 60.07, east: 10.2, north: 60.1 }, 0.05))).toBe(
            '10.00000,60.05000,10.20000,60.10000',
        );
        expect(snapOut({ west: -179.99, south: -89.99, east: 179.99, north: 89.99 }, 0.25)).toEqual({
            west: -180,
            south: -90,
            east: 180,
            north: 90,
        });
        expect(bboxText(widen({ west: 10, south: 60, east: 10.2, north: 60.1 }, 0.5))).toBe(
            '9.90000,59.95000,10.30000,60.15000',
        );
    });

    it('reuses a heat region to its boundary and asks again beyond it', () => {
        const box = { west: 0, south: 0, east: 8, north: 4 };
        expect(within({ west: 1, south: 1, east: 7, north: 3 }, box)).toBe(true);
        expect(within({ west: -1, south: 1, east: 7, north: 3 }, box)).toBe(false);
        expect(within(box, box)).toBe(true);
        expect(within({ ...box, north: 4.001 }, box)).toBe(false);
    });

    it('says whether a heat box is within 64 tiles at a zoom', () => {
        expect(heatFits({ west: 0, south: 60, east: 11, north: 60.1 }, 11)).toBe(true);
        expect(heatFits({ west: 0, south: 60, east: 12, north: 60.1 }, 11)).toBe(false);
        expect(heatFits({ west: 0, south: 60, east: 0.1, north: 70 }, 11)).toBe(false);
    });
});
