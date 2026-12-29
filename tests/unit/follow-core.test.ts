// Following a route through the real WebAssembly core (R27): the cases `crates/turlink-core/tests/follow.rs` writes
// (`tests/cases/follow.json`, the file the Android port copies), replayed through the page's own wrapper, so that what the page
// shows is the core's number and the web and the app are proved against one file. The module is the built one, never a stand-in.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { createRecordCore, packRoute, type RouteLines } from '../../resources/js/record/core';
import { core as compiled } from './support';

interface Step {
    arrived: boolean;
    back_on: boolean;
    went_off: boolean;
    just_arrived: boolean;
    lat: number;
    left_m: number;
    lon: number;
    off_route: boolean;
    offset_m: number;
}
interface Case {
    name: string;
    /** `[lat, lon]` places, as the Rust cases write them. */
    segments: Array<Array<[number, number]>>;
    fixes: Step[];
}
const cases: Case[] = JSON.parse(readFileSync('crates/turlink-core/tests/cases/follow.json', 'utf8')).follow;

/** The page holds routes as GeoJSON does: `[lon, lat]`. */
const asLines = (segments: Case['segments']): RouteLines =>
    segments.map((segment) => segment.map(([lat, lon]) => [lon, lat]));

describe('the cases the core wrote', () => {
    it('has the cases of R27: seven of the contract, four that a few metres of noise decide, two of a loop’s start and 40 of what else the head of follow.rs says', () => {
        expect(cases.map((one) => one.name)).toHaveLength(53);
    });

    for (const one of cases) {
        it(`${one.name}: every fix gives the core's numbers and events`, async () => {
            const core = await createRecordCore(compiled);
            const following = core.follow(asLines(one.segments))!;
            expect(following).not.toBeNull();
            one.fixes.forEach((expected, i) => {
                const status = following.fix(expected.lat, expected.lon)!;
                const at = `fix ${i}`;
                // The metres are the file's, to its tenth of a metre.
                expect(Math.abs(status.leftM - expected.left_m), `${at}: left`).toBeLessThan(0.06);
                expect(Math.abs(status.offsetM - expected.offset_m), `${at}: offset`).toBeLessThan(0.06);
                expect(status.offRoute, `${at}: off route`).toBe(expected.off_route);
                expect(status.wentOff, `${at}: went off`).toBe(expected.went_off);
                expect(status.backOn, `${at}: back on`).toBe(expected.back_on);
                expect(status.arrived, `${at}: arrived`).toBe(expected.arrived);
                expect(status.justArrived, `${at}: just arrived`).toBe(expected.just_arrived);
            });
        });
    }
});

describe('the wrapper', () => {
    const north = (steps: number): RouteLines => [
        Array.from({ length: steps + 1 }, (_, i) => [10, 60 + i * 0.001] as const),
    ];

    it('lays a route out as three little-endian doubles a place, a segment starting at its first', () => {
        const bytes = packRoute([
            [
                [10, 60],
                [10.1, 60.1],
            ],
            [[11, 61]],
        ]);
        const view = new DataView(bytes.buffer);
        expect(bytes.length).toBe(72);
        expect([view.getFloat64(0, true), view.getFloat64(8, true), view.getFloat64(16, true)]).toEqual([60, 10, 1]);
        expect(view.getFloat64(40, true)).toBe(0);
        expect(view.getFloat64(64, true)).toBe(1);
    });

    it('knows a route’s length and is none for a line with no length', async () => {
        const core = await createRecordCore(compiled);
        expect(core.follow(north(10))!.lengthM).toBeCloseTo(1111.95, 1);
        expect(core.follow([])).toBeNull();
        expect(core.follow([[[10, 60]]])).toBeNull();
    });

    it('refuses a route with no stretch of two places before touching the module: the route followed goes on', async () => {
        const core = await createRecordCore(compiled);
        const first = core.follow(north(10))!;
        expect(core.follow([[[10, 60]], [[10, 61]]])).toBeNull();
        expect(first.fix(60.003, 10)!.leftM).toBeCloseTo(7 * 111.195, 0);
    });

    it.each<[string, RouteLines]>([
        [
            'has no length',
            [
                [
                    [10, 61],
                    [10, 61],
                ],
            ],
        ],
        [
            'has a place that is no number',
            [
                [
                    [10, 61],
                    [10, NaN],
                    [10, 61.1],
                ],
            ],
        ],
    ])('goes on with the route followed when the next one %s, where the walker was on it', async (_what, broken) => {
        // Out and back over the same ground: what the follower remembers decides the distance left.
        const thereAndBack: RouteLines = [[...north(9)[0]!, ...north(8)[0]!.toReversed()]];
        const walk = async (interrupt: boolean) => {
            const core = await createRecordCore(compiled);
            const route = core.follow(thereAndBack)!;
            for (const lat of [60, 60.005, 60.009, 60.008]) route.fix(lat, 10);
            if (interrupt) expect(core.follow(broken)).toBeNull();
            expect(route.live()).toBe(true);
            return route.fix(60.005, 10);
        };
        const undisturbed = await walk(false);
        expect(undisturbed!.leftM).toBeCloseTo(5 * 111.195, 0);
        expect(await walk(true)).toEqual(undisturbed);
    });

    it('never gives the module a place that is not two numbers, and answers the next one', async () => {
        const core = await createRecordCore(compiled);
        const route = core.follow(north(10))!;
        for (const [lat, lon] of [
            [NaN, 10],
            [60, NaN],
            [Infinity, 10],
            [60, -Infinity],
        ] as const)
            expect(route.fix(lat, lon)).toBeNull();
        expect(route.live()).toBe(true);
        expect(route.fix(60.003, 10)!.leftM).toBeCloseTo(7 * 111.195, 0);
    });

    it('says that a route is over when the module has broken down under it, and starts no other', async () => {
        const core = await createRecordCore(compiled);
        const route = core.follow(north(10))!;
        // The nearest point to nowhere: a trap of the real module.
        expect(core.distanceToLine(north(10), { lat: NaN, lon: 10 })).toBeNull();
        expect(route.live()).toBe(false);
        expect(route.fix(60, 10)).toBeNull();
        expect(core.follow(north(10))).toBeNull();
    });

    it('follows one route at a time: the earlier one is over when another starts, and when it is stopped', async () => {
        const core = await createRecordCore(compiled);
        const first = core.follow(north(10))!;
        expect(first.fix(60.003, 10)!.leftM).toBeCloseTo(7 * 111.195, 0);
        const second = core.follow(north(20))!;
        expect([first.live(), second.live()]).toEqual([false, true]);
        expect(first.fix(60.003, 10)).toBeNull();
        expect(second.fix(60.003, 10)!.leftM).toBeCloseTo(17 * 111.195, 0);
        second.stop();
        expect(second.live()).toBe(false);
        expect(second.fix(60.003, 10)).toBeNull();
        // Stopping the one that is over changes nothing for the one that follows.
        const third = core.follow(north(10))!;
        first.stop();
        expect(third.fix(60.003, 10)).not.toBeNull();
    });

    it('measures a place to the nearest point of the line, not to its start', async () => {
        const core = await createRecordCore(compiled);
        // 0.0005 degree east at 60 N is 27.8 m; the place is 500 m up the line, and 500 m from its start.
        expect(core.distanceToLine(north(10), { lat: 60.0045, lon: 10.0005 })).toBeCloseTo(27.8, 0);
        expect(core.distanceToLine(north(0), { lat: 60, lon: 10 })).toBeNull();
    });
});
