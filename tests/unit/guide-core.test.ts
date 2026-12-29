// A route as something to look at, through the real WebAssembly core (R27): the cases `crates/turlink-core/tests/guide.rs` writes
// (`tests/cases/guide.json`, the file the Android port copies), replayed through the page's own wrapper. The module is the built one.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { createRecordCore, type FollowStatus, type GoalChoice } from '../../resources/js/record/core';
import { core as compiled } from './support';

interface Says {
    off: boolean;
    strayed: boolean;
    returned: boolean;
    away_m: number;
    nearest: [number, number];
    to_start_m: number;
    to_end_m: number;
    goal: { left_m: number; at_m: number; forwards: boolean; reached: boolean } | null;
}
interface Step {
    fix?: [number, number];
    press?: [number, number];
    aim?: 'start' | 'end' | 'none';
    says: Says | null;
}
interface Case {
    name: string;
    segments: Array<Array<[number, number]>>;
    closed: boolean;
    steps: Step[];
    walked: Array<[number, number]>;
}
const cases: Case[] = JSON.parse(readFileSync('crates/turlink-core/tests/cases/guide.json', 'utf8')).guide;

const start = async (segments: Case['segments']) => {
    const core = await createRecordCore(compiled);
    return core.follow(segments.map((segment) => segment.map(([lat, lon]) => [lon, lat] as const)))!;
};
/** As the file has it, to a thousandth of a metre. */
const near = (got: number, wanted: number, what: string) =>
    expect(Math.abs(got - wanted), `${what}: ${got}, not ${wanted}`).toBeLessThan(0.002);

describe('the cases the core wrote', () => {
    it('has them all', () => expect(cases).toHaveLength(15));

    for (const one of cases) {
        it(one.name, async () => {
            const following = await start(one.segments);
            expect(following.closed).toBe(one.closed);
            one.steps.forEach((step, i) => {
                const goal = (): GoalChoice | null => {
                    if (step.press) return { lat: step.press[0], lon: step.press[1] };
                    return step.aim === 'none' ? null : step.aim!;
                };
                const told: FollowStatus | null = step.fix ? following.fix(...step.fix) : following.aim(goal());
                const at = `step ${i}`;
                if (!step.says) return expect(told, at).toBeNull();
                near(told!.awayM, step.says.away_m, `${at}, away`);
                const { off, strayed, returned } = step.says;
                expect(told, at).toMatchObject({ off, strayed, returned });
                expect(told!.nearest.lat, at).toBeCloseTo(step.says.nearest[0], 6);
                expect(told!.nearest.lon, at).toBeCloseTo(step.says.nearest[1], 6);
                near(told!.toStartM, step.says.to_start_m, `${at}, to the start`);
                near(told!.toEndM, step.says.to_end_m, `${at}, to the end`);
                expect(told!.goal === null, `${at}: a goal`).toBe(step.says.goal === null);
                if (!step.says.goal) return;
                near(told!.goal!.leftM, step.says.goal.left_m, `${at}, to the goal`);
                near(told!.goal!.atM, step.says.goal.at_m, `${at}, the goal along the route`);
                expect(told!.goal!.forwards, at).toBe(step.says.goal.forwards);
                expect(told!.goal!.reached, at).toBe(step.says.goal.reached);
            });
            const walked = following.walked();
            expect(walked).toHaveLength(one.walked.length);
            walked.forEach((ends, i) =>
                ends.forEach(({ alongM }, end) => near(alongM, one.walked[i]![end]!, `walked ${i}`)),
            );
        });
    }
});

describe('the wrapper', () => {
    const line: Case['segments'] = [Array.from({ length: 11 }, (_, i) => [60 + i * 0.001, 10])];

    it('says nothing more of a route that another has taken the place of', async () => {
        const core = await createRecordCore(compiled);
        const route = line.map((segment) => segment.map(([lat, lon]) => [lon, lat] as const));
        const first = core.follow(route)!;
        first.fix(60.001, 10);
        first.fix(60.002, 10);
        core.follow(route);
        expect(first.aim('end')).toBeNull();
        expect(first.walked()).toEqual([]);
    });

    it('says where on the ground each walked stretch begins and ends', async () => {
        const following = await start(line);
        following.fix(60.003, 10);
        following.fix(60.002, 10);
        const walked = following.walked();
        expect(walked).toHaveLength(1);
        for (const [end, lat] of [
            [0, 60.002],
            [1, 60.003],
        ] as const) {
            expect(walked[0]![end].lat).toBeCloseTo(lat, 6);
            expect(walked[0]![end].lon).toBeCloseTo(10, 6);
        }
    });

    it('chooses a goal before there is a position, and has it at the first', async () => {
        const following = await start(line);
        expect(following.aim('end')).toBeNull();
        expect(following.fix(60.004, 10)!.goal!.leftM).toBeCloseTo(667.2, 0);
    });
});
