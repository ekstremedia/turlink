// The rows of the inspector's "Key points": which of start, highest point and finish a trip has, and where each is.
import { describe, expect, it } from 'vite-plus/test';
import { keyPlaces } from '../../resources/js/gpx/places';
import { builtTrack, fixtureTrack } from './support';

describe('keyPlaces', () => {
    it('gives the start, the highest point and the finish, each with its distance along the trip', () => {
        const track = builtTrack([
            [
                { at: 0, ele: 100 },
                { at: 500, ele: 300 },
                { at: 1500, ele: 900 },
                { at: 2500, ele: 400 },
                { at: 4000, ele: 200 },
            ],
        ]);

        expect(keyPlaces(track)).toEqual([
            { kind: 'start', index: 0, distanceM: 0 },
            { kind: 'peak', index: 2, distanceM: 1500 },
            { kind: 'finish', index: 4, distanceM: 4000 },
        ]);
    });

    it('counts across segments, as the track does', () => {
        const track = builtTrack([
            [
                { at: 0, ele: 100 },
                { at: 1000, ele: 200 },
            ],
            [
                { at: 1000, ele: 700 },
                { at: 2000, ele: 300 },
            ],
        ]);

        expect(keyPlaces(track).map((place) => [place.kind, place.index])).toEqual([
            ['start', 0],
            ['peak', 2],
            ['finish', 3],
        ]);
    });

    it('has no highest point, and never one at 0 m, when no point has a height', () => {
        const track = builtTrack([[{ at: 0 }, { at: 800 }, { at: 1600 }]]);

        expect(track.highestPoint).toBeNull();
        expect(keyPlaces(track).map((place) => place.kind)).toEqual(['start', 'finish']);
    });

    it('keeps the highest point when it is the start or the end', () => {
        const climb = builtTrack([
            [
                { at: 0, ele: 100 },
                { at: 1000, ele: 500 },
            ],
        ]);

        expect(keyPlaces(climb).map((place) => [place.kind, place.index])).toEqual([
            ['start', 0],
            ['peak', 1],
            ['finish', 1],
        ]);
    });

    it('has a start and no finish for a trip of one point', () => {
        const track = builtTrack([[{ at: 0, ele: 20 }]]);

        expect(keyPlaces(track).map((place) => place.kind)).toEqual(['start', 'peak']);
    });

    it('has no rows for a file with waypoints and no line', async () => {
        const track = await fixtureTrack('waypoints-only');

        expect(track.line).toBe('none');
        expect(keyPlaces(track)).toEqual([]);
    });

    it('names the point the core says is the highest, in a file read by the core', async () => {
        const track = await fixtureTrack('jotunheimen');
        const peak = keyPlaces(track).find((place) => place.kind === 'peak')!;

        expect(track.ele[peak.index]).toBe(Math.max(...track.ele.filter((height) => !Number.isNaN(height))));
        expect(peak.distanceM).toBe(track.distance[peak.index]);
    });
});
