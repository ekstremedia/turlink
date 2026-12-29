// A route that is followed as the lines it is made of, through the real WebAssembly core (R27, "A route that branches"): the cases
// `crates/turlink-core/tests/ways.rs` writes (`tests/cases/ways.json`, the file the Android port copies), replayed through the
// page's own wrapper. The module is the built one.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { createRecordCore, type RouteLines } from '../../resources/js/record/core';
import { core as compiled } from './support';

interface Case {
    name: string;
    /** `[lat, lon]` places, as the Rust cases write them. */
    lines: Array<Array<[number, number]>>;
    length_m: number;
    steps: Array<{
        fix: [number, number];
        says: { off: boolean; strayed: boolean; returned: boolean; away_m: number; nearest: [number, number] };
    }>;
    /** The number of a line, and from where to where along it. */
    walked: Array<[number, number, number]>;
}
const cases: Case[] = JSON.parse(readFileSync('crates/turlink-core/tests/cases/ways.json', 'utf8')).ways;

/** The page holds routes as GeoJSON does: `[lon, lat]`. */
const asLines = (lines: Case['lines']): RouteLines => lines.map((line) => line.map(([lat, lon]) => [lon, lat]));
/** As the file has it, to a thousandth of a metre. */
const near = (got: number, wanted: number, what: string) =>
    expect(Math.abs(got - wanted), `${what}: ${got}, not ${wanted}`).toBeLessThan(0.002);

describe('the cases the core wrote', () => {
    it('has them all', () => expect(cases).toHaveLength(16));

    for (const one of cases) {
        it(one.name, async () => {
            const following = (await createRecordCore(compiled)).followLines(asLines(one.lines))!;
            near(following.lengthM, one.length_m, 'all the lines together');
            one.steps.forEach(({ fix, says }, i) => {
                const seen = following.fix(...fix)!;
                const at = `fix ${i}`;
                near(seen.awayM, says.away_m, `${at}, away`);
                const { off, strayed, returned } = says;
                expect(seen, at).toMatchObject({ off, strayed, returned });
                expect(seen.nearest.lat, at).toBeCloseTo(says.nearest[0], 6);
                expect(seen.nearest.lon, at).toBeCloseTo(says.nearest[1], 6);
            });
            const walked = following.walked();
            expect(walked.map(([from, to]) => [from.line, to.line])).toEqual(one.walked.map(([line]) => [line, line]));
            walked.forEach(([from, to], i) => {
                near(from.alongM, one.walked[i]![1], `walked ${i}, from`);
                near(to.alongM, one.walked[i]![2], `walked ${i}, to`);
            });
        });
    }
});

describe('the wrapper', () => {
    /** 222 m north from 60 N, and 222 m east from where that ends. */
    const branches: RouteLines = [
        [
            [10, 60],
            [10, 60.002],
        ],
        [
            [10, 60.002],
            [10.004, 60.002],
        ],
    ];

    it('has nothing of ends, of a way along the route or of a goal, and never a number that is none', async () => {
        const following = (await createRecordCore(compiled)).followLines(branches)!;
        expect(following.closed).toBe(false);
        expect(following.aim('end')).toBeNull();
        const seen = following.fix(60.001, 10)!;
        expect(seen).toEqual({
            awayM: expect.closeTo(0, 3),
            nearest: { lat: expect.closeTo(60.001, 6), lon: expect.closeTo(10, 6) },
            off: false,
            strayed: false,
            returned: false,
            stretches: 0,
            alongM: null,
            leftM: null,
            toStartM: null,
            toEndM: null,
            goal: null,
        });
        expect(following.aim({ lat: 60.002, lon: 10 })).toBeNull();
        expect(following.fix(60.0015, 10)!.goal).toBeNull();
    });

    it('says of a stretch which line it is on, and where on the ground it begins and ends', async () => {
        const following = (await createRecordCore(compiled)).followLines(branches)!;
        following.fix(60.001, 10);
        expect(following.fix(60.002, 10.001)!.stretches).toBe(2);
        expect(following.walked()).toEqual([
            [
                { line: 0, alongM: expect.closeTo(111.195, 2), lat: expect.closeTo(60.001, 6), lon: 10 },
                { line: 0, alongM: expect.closeTo(222.39, 2), lat: expect.closeTo(60.002, 6), lon: 10 },
            ],
            [
                { line: 1, alongM: 0, lat: 60.002, lon: 10 },
                { line: 1, alongM: expect.closeTo(55.59, 1), lat: 60.002, lon: expect.closeTo(10.001, 6) },
            ],
        ]);
    });

    // The list of what has been walked grows with the walk, and at the 74th stretch here it takes more memory than the module has. That
    // memory is then a new buffer and the old one is empty: whoever took hold of it before the call lost the route in the middle of the walk.
    it('is followed to the end of a long walk, when the list of what has been walked makes the memory grow', async () => {
        // 111 lines of 111 m, end to end to the north, and a fix every 28 m.
        const lines: RouteLines = Array.from({ length: 111 }, (_, line) =>
            [0, 1, 2, 3].map((i): [number, number] => [10, 60 + (line + i / 3) * 0.001]),
        );
        const following = (await createRecordCore(compiled)).followLines(lines)!;
        for (let i = 0; i <= 444; i++) {
            const { stretches } = following.fix(60 + i * 0.00025, 10)!;
            expect(following.walked(), `fix ${i}`).toHaveLength(stretches);
            expect(following.live(), `fix ${i}`).toBe(true);
        }
        expect(following.walked()).toHaveLength(111);
    });

    it('refuses a line of no places, which the module would not see and count the next ones without', async () => {
        const core = await createRecordCore(compiled);
        const first = core.followLines(branches)!;
        expect(core.followLines([branches[0]!, [], branches[1]!])).toBeNull();
        expect(core.followLines([])).toBeNull();
        expect(core.followLines([[[10, 60]]])).toBeNull();
        expect(first.live()).toBe(true);
        expect(first.fix(60.001, 10)!.awayM).toBeCloseTo(0, 3);
    });

    it('is one route at a time with a route of one line: the last start is the one that is followed', async () => {
        const core = await createRecordCore(compiled);
        const lines = core.followLines(branches)!;
        const line = core.follow([branches[0]!])!;
        expect(lines.live()).toBe(false);
        expect(lines.fix(60.001, 10)).toBeNull();
        expect(line.fix(60.0005, 10)!.toEndM).toBeCloseTo(166.8, 0);
        expect(line.fix(60.001, 10)!.stretches).toBe(1);
        expect(line.walked()[0]!.map((end) => end.line)).toEqual([0, 0]);
        const again = core.followLines(branches)!;
        expect(line.live()).toBe(false);
        again.stop();
        expect(again.fix(60.001, 10)).toBeNull();
        expect(again.walked()).toEqual([]);
    });
});
