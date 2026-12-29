// "My tracks" draws the owner's trips of this device (R41). What is drawn is a cut line: a fix inside a hidden zone is left out
// (a glance at the map must not show where the person's home is), a break in a walk is a break in the line, and a
// long walk is thinned so that thirty of them stay light to draw.
import { describe, expect, it } from 'vite-plus/test';
import { TRACK_MAX_POINTS, trackLines } from '../../resources/js/record/tracks';
import type { Fix } from '../../resources/js/record/types';

const fix = (n: number, extra: Partial<Fix> = {}): Fix => ({
    n,
    t: 1_797_588_000_000 + n * 5000,
    lat: 60 + n * 0.0001,
    lon: 10 + n * 0.0001,
    hidden: false,
    ...extra,
});
const walk = (count: number, extra: (n: number) => Partial<Fix> = () => ({})) =>
    Array.from({ length: count }, (_, n) => fix(n, extra(n)));

describe('the lines of My tracks', () => {
    it('is one line of [lon, lat] points for an unbroken walk', () => {
        const lines = trackLines(walk(3));
        expect(lines).toEqual([
            [
                [10, 60],
                [10.0001, 60.0001],
                [10.0002, 60.0002],
            ],
        ]);
    });

    it('leaves out a fix inside a hidden zone and breaks the line there', () => {
        const lines = trackLines(walk(7, (n) => ({ hidden: n === 3 || n === 4 })));
        expect(lines).toHaveLength(2);
        expect(lines[0]).toHaveLength(3);
        expect(lines[1]).toHaveLength(2);
        // Not one point of the hidden stretch is anywhere in what is drawn.
        const drawn = JSON.stringify(lines);
        expect(drawn).not.toContain(String(fix(3).lat));
        expect(drawn).not.toContain(String(fix(4).lat));
    });

    it('breaks the line at a gap (a restart, a pause) and does not join the two sides', () => {
        const lines = trackLines(walk(6, (n) => ({ gap: n === 3 })));
        expect(lines.map((line) => line.length)).toEqual([3, 3]);
    });

    it('drops a stretch of a single point: a line needs two', () => {
        expect(trackLines(walk(1))).toEqual([]);
        expect(trackLines(walk(5, (n) => ({ hidden: n === 1 || n === 3 })))).toEqual([]);
    });

    it('thins a long line to at most the limit and keeps its first and last point', () => {
        const long = walk(5000);
        const [line] = trackLines(long);
        expect(line!.length).toBe(TRACK_MAX_POINTS);
        expect(line![0]).toEqual([long[0]!.lon, long[0]!.lat]);
        expect(line!.at(-1)).toEqual([long.at(-1)!.lon, long.at(-1)!.lat]);
    });

    it('keeps a line that is not over the limit as it is', () => {
        expect(trackLines(walk(TRACK_MAX_POINTS))[0]).toHaveLength(TRACK_MAX_POINTS);
    });
});
