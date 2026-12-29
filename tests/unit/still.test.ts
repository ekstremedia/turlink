// The forgotten-recording rule (R14): one "Still recording?" after 30 minutes within 50 m, once for each
// stretch of standing still, and the place where the movement ended is the place the trip ends if the person says stop.
import { describe, expect, it } from 'vite-plus/test';
import { STILL_AFTER_MS, STILL_RADIUS_M, stillStep, type Still } from '../../resources/js/record/still';
import { fixAt, haversine } from './record-support';

const MINUTE = 60;

/** Feeds a list of `[seconds, metres north]` fixes, numbered in order, and says at which of them the prompt came. */
function run(fixes: Array<[number, number]>, distance = haversine) {
    let state: Still | null = null;
    const prompts: number[] = [];
    fixes.forEach(([seconds, metres], n) => {
        const fix = { n, ...fixAt(seconds, metres) };
        const step = stillStep(state, fix, distance);
        state = step.state;
        if (step.prompt) prompts.push(n);
    });
    return { state: state as Still | null, prompts };
}

describe('the forgotten recording', () => {
    it('is the 30 minutes and the 50 metres of the contract', () => {
        expect(STILL_AFTER_MS).toBe(30 * 60_000);
        expect(STILL_RADIUS_M).toBe(50);
    });

    it('asks once after 30 minutes within 50 m of where the movement ended', () => {
        const fixes: Array<[number, number]> = [
            [0, 0],
            [5, 100], // the last of the walking
            ...Array.from({ length: 400 }, (_, i): [number, number] => [10 + i * 5, 100 + (i % 3)]),
        ];
        const { prompts, state } = run(fixes);

        expect(prompts).toHaveLength(1);
        // The anchor is the last fix of the movement: fix 1, the one the trip would end at.
        expect(state!.anchor.n).toBe(1);
        // The prompt comes at the first fix 30 minutes after it (5 s + 30 min = 1805 s: fix 361 is at 1810 s).
        expect(fixes[prompts[0]!]![0] - fixes[1]![0]).toBeGreaterThanOrEqual(30 * MINUTE);
        expect(fixes[prompts[0]! - 1]![0] - fixes[1]![0]).toBeLessThan(30 * MINUTE);
    });

    it('does not ask at 29 minutes 55 seconds, and does at 30 minutes exactly', () => {
        expect(
            run([
                [0, 0],
                [30 * MINUTE - 5, 10],
            ]).prompts,
        ).toEqual([]);
        expect(
            run([
                [0, 0],
                [30 * MINUTE, 10],
            ]).prompts,
        ).toEqual([1]);
    });

    it('counts a fix exactly 50 m away as still, and a hair more as moving on', () => {
        // The measure is handed in, so that the edge can be hit exactly.
        const away = (metres: number) => () => metres;
        // Fix 0 is the anchor; fix 1 is 50 m from it (still), fix 2 at 30 minutes is still within 50 m: the prompt comes.
        expect(
            run(
                [
                    [0, 0],
                    [10 * MINUTE, 0],
                    [30 * MINUTE, 0],
                ],
                away(50),
            ).prompts,
        ).toEqual([2]);
        // 50.001 m is a move: every fix is a new anchor and nothing is ever asked.
        const moved = run(
            [
                [0, 0],
                [10 * MINUTE, 0],
                [30 * MINUTE, 0],
            ],
            away(50.001),
        );
        expect(moved.prompts).toEqual([]);
        expect(moved.state!.anchor.n).toBe(2);
    });

    it('asks only once for a stretch, and again after the person has moved on and stood still again', () => {
        const still = (from: number, metres: number): Array<[number, number]> =>
            Array.from({ length: 8 }, (_, i): [number, number] => [from + i * 5 * MINUTE, metres]);
        // Standing 40 minutes (8 fixes), walking 1 km, standing 40 minutes more.
        const fixes = [...still(0, 0), ...still(40 * MINUTE, 1000)];
        const { prompts } = run(fixes);

        expect(prompts).toHaveLength(2);
        expect(prompts[0]).toBeLessThan(8);
        expect(prompts[1]).toBeGreaterThanOrEqual(8);
    });

    it('is quiet while the person keeps moving, however long the walk', () => {
        const walking = Array.from({ length: 1000 }, (_, i): [number, number] => [i * 10, i * 15]);
        expect(run(walking).prompts).toEqual([]);
    });

    it('starts from nothing: the first fix is the anchor', () => {
        const { state } = run([[0, 0]]);
        expect(state!.anchor.n).toBe(0);
        expect(state!.prompted).toBe(false);
    });
});
