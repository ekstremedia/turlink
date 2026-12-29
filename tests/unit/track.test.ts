// What `track.ts` offers the page: whether there are heights, the point nearest a distance, the buffers to
// transfer. The numbers themselves are the core's and are tested against the manifest in `core.test.ts`;
// here is the shape the page relies on, read by the real core.
import { describe, expect, it } from 'vite-plus/test';
import { hasHeights, nearestPoint, transferables } from '../../resources/js/gpx/track';
import { builtTrack, fixtureTrack, trackOf } from './support';

describe('what the core leaves unknown', () => {
    it('keeps a missing height in the middle as NaN and does not count across it', async () => {
        const track = await trackOf([
            [
                [8, 61, 100],
                [8.001, 61, null],
                [8.002, 61, 110],
            ],
        ]);

        expect(Number.isNaN(track.ele[1]!)).toBe(true);
        expect(track.totals!.highestM).toBe(110);
        expect(track.totals!.lowestM).toBe(100);
        // A point without a height is skipped, not a break: 100 to 110 is one climb of 10 m.
        expect(track.totals!.ascentM).toBe(10);
    });

    it('says whether a track has heights from its highest point', async () => {
        expect(hasHeights(await fixtureTrack('loop'))).toBe(true);
        expect(hasHeights(await fixtureTrack('no-heights'))).toBe(false);
        // A file of waypoints only has no totals at all.
        expect(hasHeights(await fixtureTrack('waypoints-only'))).toBe(false);
    });
});

describe('a gap between segments', () => {
    it('adds no distance, and the track says where it breaks', async () => {
        const track = await fixtureTrack('two-segments');

        expect(track.starts).toEqual([0, 150]);
        expect(track.distance[150]).toBe(track.distance[149]);
        // The jump over the gap is 2.5 km; it is not in the total.
        expect(track.totals!.distanceM).toBeLessThan(2000);
    });

    it('restarts the ascent reference in the next segment', async () => {
        // Each segment on its own climbs 10 m; the drop between them (200 to 100) is not a descent.
        const track = await trackOf([
            [
                [8, 61, 190],
                [8.001, 61, 200],
            ],
            [
                [8.01, 61, 100],
                [8.011, 61, 110],
            ],
        ]);

        expect([track.totals!.ascentM, track.totals!.descentM]).toEqual([20, 0]);
    });
});

describe('nearestPoint', () => {
    it('finds the point nearest a distance and clamps to the ends', () => {
        const track = builtTrack([[{ at: 0 }, { at: 100 }, { at: 200 }]]);

        expect(nearestPoint(track, -50)).toBe(0);
        expect(nearestPoint(track, 0)).toBe(0);
        expect(nearestPoint(track, 51)).toBe(1);
        expect(nearestPoint(track, 149)).toBe(1);
        expect(nearestPoint(track, 151)).toBe(2);
        expect(nearestPoint(track, 1e9)).toBe(2);
    });

    it('takes the first of two points at the same distance (a gap)', async () => {
        const gapped = await fixtureTrack('two-segments');

        expect(nearestPoint(gapped, gapped.distance[149]!)).toBe(149);
    });
});

describe('transferables', () => {
    it('lists the four columns every track has, so a worker moves them without copying', async () => {
        const track = await fixtureTrack('no-times');

        // No times: no speed column, and no sensors.
        expect(transferables(track)).toHaveLength(4);
    });

    it('adds a column for speed, for each sensor, and for each planned route beside the track', async () => {
        const track = await fixtureTrack('sensors-v1');
        const withRoute = {
            ...track,
            routes: [{ name: null, distanceM: 1, lonlat: new Float64Array([8, 61, 8.1, 61.1]) }],
        };

        // The heights to draw are a column of their own beside the recorded ones (R48).
        expect(transferables(track)).toHaveLength(9);
        expect(transferables(withRoute)).toHaveLength(10);
        expect(new Set(transferables(withRoute)).size).toBe(10);
    });
});
