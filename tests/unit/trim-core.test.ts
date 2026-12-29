// Trimming through the real WebAssembly core: the cases `crates/turlink-core/tests/trim.rs` writes (`tests/cases/trim.json`,
// the file the Android port copies), replayed through the page's own wrapper, so that what the trimmer offers and shows is the
// core's answer and the web and the app are proved against one file. The module is the built one, never a stand-in.
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vite-plus/test';
import { recordCore } from '../../resources/js/record/core';
import { createTrimmer, openTrimmer, packTrimFixes, type TrimFix } from '../../resources/js/record/trim';
import { core as compiled } from './support';

/** `[lat, lon, ele_m, time_ms, speed_ms, new_segment]`. */
type Point = [number, number, number | null, number | null, number | null, number];
interface Numbers {
    distance_m: number;
    duration_s: number | null;
    ascent_m: number | null;
}
interface Case {
    name: string;
    suggest: { from: number | null; to: number | null; to_reason: string | null };
    measure: Array<{ from: number; to: number; kept: Numbers; lost_start: Numbers; lost_end: Numbers }>;
    points: Point[];
}
const cases: Case[] = JSON.parse(readFileSync('crates/turlink-core/tests/cases/trim.json', 'utf8')).trim;

const fixesOf = (one: Case): TrimFix[] =>
    one.points.map(([lat, lon, ele, t, speed, gap]) => ({ lat, lon, ele, t, speed, gap: gap === 1 }));

const walking = () => fixesOf(cases.find((one) => one.name === 'walk then drive')!);

describe('the cases the core wrote', () => {
    it('has the walks a cut must get right', () => {
        expect(cases.map((one) => one.name)).toEqual(
            expect.arrayContaining([
                'walk then drive',
                'drive then walk',
                'a ferry in the middle',
                'GPS jumps out and back',
                'a long stop at the end',
                'no times',
            ]),
        );
    });

    it.each(cases.map((one) => [one.name, one] as const))(
        'offers the cuts and counts the numbers through the module: %s',
        async (_name, one) => {
            const trimmer = await createTrimmer(compiled, fixesOf(one));

            expect(trimmer.suggested).toEqual({
                from: one.suggest.from,
                to: one.suggest.to,
                toReason: one.suggest.to_reason,
            });
            for (const expected of one.measure) {
                const measured = trimmer.measure(expected.from, expected.to)!;
                for (const [actual, wanted] of [
                    [measured.kept, expected.kept],
                    [measured.lostStart, expected.lost_start],
                    [measured.lostEnd, expected.lost_end],
                ] as const) {
                    expect(Math.abs(actual.distanceM - wanted.distance_m)).toBeLessThan(0.1);
                    expect(actual.durationS).toBe(wanted.duration_s);
                    expect(actual.ascentM).toBe(wanted.ascent_m);
                }
            }
        },
    );
});

describe('the wrapper', () => {
    it('lays a fix out as the module reads it: six little-endian doubles, NaN for what is unknown', () => {
        const bytes = packTrimFixes([
            { lat: 60, lon: 10 },
            { lat: 60.1, lon: 10.1, ele: 800, t: 5000, speed: 1.5, gap: true },
        ]);
        const view = new DataView(bytes.buffer);
        const fix = (i: number) => Array.from({ length: 6 }, (_, k) => view.getFloat64(i * 48 + k * 8, true));

        expect(bytes.length).toBe(96);
        expect(fix(0)).toEqual([60, 10, NaN, NaN, NaN, 0]);
        expect(fix(1)).toEqual([60.1, 10.1, 800, 5000, 1.5, 1]);
    });

    it('keeps each track in an instance of its own', async () => {
        const first = await createTrimmer(compiled, walking());
        const second = await createTrimmer(compiled, walking().slice(0, 5));

        expect(first.measure(0, 18)!.kept.durationS).toBe(180);
        expect(second.measure(0, 18)).toBeNull();
        expect(second.measure(0, 4)!.kept.durationS).toBe(40);
    });

    it('is nothing for a range that is none, and for no fixes there is no trimmer', async () => {
        const trimmer = await createTrimmer(compiled, walking());

        expect(trimmer.measure(3, 2)).toBeNull();
        expect(trimmer.measure(0, 19)).toBeNull();
        expect(trimmer.measure(-1, 3)).toBeNull();
        await expect(createTrimmer(compiled, [])).rejects.toThrow(/no track/);
    });

    it('refuses a module that cannot trim', async () => {
        const empty = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
        await expect(createTrimmer(empty, walking())).rejects.toThrow(/no trimming/);
    });

    it('gives nothing after a trap, and is not asked again', async () => {
        const real = await WebAssembly.instantiate(compiled, {});
        let calls = 0;
        const trap = () => {
            calls++;
            throw new WebAssembly.RuntimeError('unreachable');
        };
        const instantiate = vi
            .spyOn(WebAssembly, 'instantiate')
            .mockResolvedValueOnce({ exports: { ...real.exports, tl_trim_measure: trap } } as never);
        try {
            const trimmer = await createTrimmer(compiled, walking());

            expect(trimmer.measure(0, 5)).toBeNull();
            expect(trimmer.measure(0, 5)).toBeNull();
            expect(calls).toBe(1);
        } finally {
            instantiate.mockRestore();
        }
    });

    it('fetches the module itself, and a fetch that fails is the caller’s to try again', async () => {
        const bytes = await readFile('resources/wasm/turlink_core.wasm');
        const working = (async () => new Response(bytes)) as unknown as typeof fetch;
        const failing = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;

        await expect(openTrimmer(walking(), '/x.wasm', failing)).rejects.toThrow('offline');
        expect((await openTrimmer(walking(), '/x.wasm', working)).suggested.to).toBe(12);
    });

    it('shares the page’s one compiled module with the recording, and keeps no failed load', async () => {
        const bytes = await readFile('resources/wasm/turlink_core.wasm');
        const working = vi.fn(async () => new Response(bytes));
        const offline = vi.fn(() => Promise.reject(new Error('offline')));
        const load = (fetchBytes: unknown) => openTrimmer(walking(), '/page.wasm', fetchBytes as typeof fetch);

        await expect(load(offline)).rejects.toThrow('offline');
        await recordCore('/page.wasm', working as unknown as typeof fetch);
        offline.mockClear();
        const [first, second] = [await load(offline), await load(offline)];

        expect(working).toHaveBeenCalledTimes(1);
        expect(offline).not.toHaveBeenCalled();
        // One module, but each track an instance of its own.
        expect(second).not.toBe(first);
        expect(second.suggested.to).toBe(12);
    });
});
