// The height profile's drawing (R36): the line spans the whole width, the lowest sample sits at 83 % of the box's height from the
// top and the highest at 13 %, the span is at least one metre so that a flat walk is a flat line, and the area under it closes
// along the bottom.
import { describe, expect, it } from 'vite-plus/test';
import { PROFILE_HEIGHT, PROFILE_WIDTH, profilePaths } from '../../resources/js/record/profile';

/** The points of an `M x y L x y …` path. */
const points = (path: string) =>
    [...path.matchAll(/[ML]([\d.-]+) ([\d.-]+)/g)].map((m) => [Number(m[1]), Number(m[2])] as const);

describe('the profile’s path', () => {
    it('spans the whole width, from the first sample to the last', () => {
        const drawn = points(profilePaths([100, 120, 110]).line);
        expect(drawn[0]![0]).toBe(0);
        expect(drawn.at(-1)![0]).toBe(PROFILE_WIDTH);
        expect(drawn).toHaveLength(3);
    });

    it('uses each published point’s distance along the route when available', () => {
        const drawn = points(profilePaths([100, 120, 110], [0, 0.25, 1]).line);
        expect(drawn[1]![0]).toBe(PROFILE_WIDTH / 4);
    });

    it('puts the lowest sample at 83 % of the height from the top and the highest at 13 %', () => {
        const drawn = points(profilePaths([100, 150, 125]).line);
        expect(drawn[0]![1]).toBeCloseTo(PROFILE_HEIGHT * 0.83, 6);
        expect(drawn[1]![1]).toBeCloseTo(PROFILE_HEIGHT * 0.13, 6);
        expect(drawn[2]![1]).toBeCloseTo(PROFILE_HEIGHT * 0.48, 6);
    });

    it('draws a flat walk as a flat line: the span is at least a metre', () => {
        const drawn = points(profilePaths([80, 80, 80]).line);
        expect(new Set(drawn.map(([, y]) => y)).size).toBe(1);
        // A span of half a metre is not stretched to the full height either.
        const wobble = points(profilePaths([80, 80.5]).line);
        expect(wobble[1]![1]).toBeGreaterThan(PROFILE_HEIGHT * 0.13);
    });

    it('closes the area down to the bottom edge and back to the start', () => {
        const { line, area } = profilePaths([10, 30]);
        expect(area.startsWith(line)).toBe(true);
        expect(area).toMatch(new RegExp(`L${PROFILE_WIDTH} ${PROFILE_HEIGHT}L0 ${PROFILE_HEIGHT}Z$`));
    });
});
