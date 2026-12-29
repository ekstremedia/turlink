// The long geometry of `warnings/applies.ts` (R52), where a line and a ring are boxed in runs: every run is looked at.
// The area is a made-up square (`warnings-support.ts`): 10 to 11 degrees east, 60 to 61 north. The rest of what a line
// and a route run into is `warnings-cases.test.ts`.
import { describe, expect, it } from 'vite-plus/test';
import { crosses } from '../../resources/js/warnings/applies';
import { square } from './warnings-support';

type Line = Array<[number, number]>;
const area = square(1, 'Square', 10, 60);
const meets = (line: Line, of = area) => crosses(of, [line]);

describe('whether a long line or a long ring runs into an area', () => {
    it('finds the one segment of a long line that does, wherever in it that is', () => {
        const outside = Array.from({ length: 200 }, (_, at): [number, number] => [9, 59 + at / 1000]);
        expect(meets(outside)).toBe(false);
        for (const at of [1, 32, 33, 64, 150, 199]) {
            const line = outside.map((point, i): [number, number] => (i === at ? [10.5, 60.5] : point));
            expect(meets(line), `point ${at}`).toBe(true);
        }
    });

    it('finds any one edge of a long ring, its holes’ too', () => {
        // Far more edges than are boxed together (32), so that an edge in any run of them is looked at.
        const circle = (radius: number): Line =>
            Array.from({ length: 201 }, (_, at) => {
                const angle = (2 * Math.PI * (at % 200)) / 200;
                return [10 + radius * Math.cos(angle), 60 + radius * Math.sin(angle)];
            });
        const ring = circle(0.5);
        const hole = circle(0.25);
        const round = square(3, 'Round', 10, 60);
        round.geometry.coordinates = [[ring, hole]];
        /** A short line along the radius at the middle of edge `at`, from `from` to `to` of the radius. */
        const across = (at: number, from: number, to: number): Line => {
            const angle = (2 * Math.PI * (at + 0.5)) / 200;
            return [from, to].map((radius) => [10 + radius * Math.cos(angle), 60 + radius * Math.sin(angle)]);
        };
        for (let at = 0; at < 200; at++) {
            expect(meets(across(at, 0.49, 0.51), round), `ring ${at}`).toBe(true);
            expect(meets(across(at, 0.24, 0.26), round), `hole ${at}`).toBe(true);
            expect(meets(across(at, 0.51, 0.53), round), `outside ${at}`).toBe(false);
            expect(meets(across(at, 0.22, 0.24), round), `in the hole ${at}`).toBe(false);
        }
        // Long lines that meet no edge: in the area between the two rings, in the hole, and outside.
        const around = (radius: number) => circle(radius).slice(0, 150);
        expect([0.4, 0.1, 0.7].map((radius) => meets(around(radius), round))).toEqual([true, false, false]);
    });
});
