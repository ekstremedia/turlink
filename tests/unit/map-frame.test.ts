// What a fit of the live map frames (R38, R37): the one choice that decides the bounds, apart from the map.
import { describe, expect, it } from 'vite-plus/test';
import { framePlaces } from '../../resources/js/map/frame';

const walk: Array<Array<[number, number]>> = [
    [
        [8.3, 61.5],
        [8.31, 61.51],
    ],
];
const tracks: Array<Array<[number, number]>> = [
    [
        [9, 60],
        [9.1, 60.1],
    ],
    [
        [10, 59],
        [10.1, 59.1],
    ],
];
const review: Array<Array<[number, number]>> = [
    [
        [7, 62],
        [7.1, 62.1],
    ],
];
const route: Array<Array<[number, number]>> = [
    [
        [6, 58],
        [6.1, 58.1],
    ],
];
const position = { lon: 8.4, lat: 61.4 };

describe('framePlaces', () => {
    it('is the walk while there is one, and nothing else', () => {
        expect(framePlaces({ walk, tracks, position })).toEqual(walk.flat());
    });

    // Fit is only drawn in the review and while a route is followed, and framed all the other tracks there.
    it('is the trip in review alone, and not the other tracks', () => {
        expect(framePlaces({ walk: [], review, tracks, position })).toEqual(review.flat());
        expect(framePlaces({ walk, review, tracks, position }), 'a walk comes first').toEqual(walk.flat());
    });

    it('is the route being followed with the position, in place of the tracks', () => {
        expect(framePlaces({ walk: [], route, tracks, position })).toEqual([...route.flat(), [8.4, 61.4]]);
        expect(framePlaces({ walk: [], route: null, review: null, tracks, position })).toEqual([
            ...tracks.flat(),
            [8.4, 61.4],
        ]);
    });

    it('is every track shown with the position when there is no walk', () => {
        expect(framePlaces({ walk: [], tracks, position })).toEqual([...tracks.flat(), [8.4, 61.4]]);
    });

    it('is the position alone with no walk and no tracks, and empty with nothing at all', () => {
        expect(framePlaces({ walk: [], tracks: [], position })).toEqual([[8.4, 61.4]]);
        expect(framePlaces({ walk: [], tracks: [], position: null })).toEqual([]);
    });

    it('is only the lines asked for (the trip just saved) when they are given, not the other tracks, the walk or the position', () => {
        const saved = [tracks[1]!];
        expect(framePlaces({ walk: [], tracks, position, only: saved })).toEqual(tracks[1]);
        expect(framePlaces({ walk, tracks, position, only: saved })).toEqual(tracks[1]);
    });

    it('falls back to the usual frame when the lines asked for are empty', () => {
        expect(framePlaces({ walk: [], tracks, position, only: [] })).toEqual([...tracks.flat(), [8.4, 61.4]]);
    });
});
