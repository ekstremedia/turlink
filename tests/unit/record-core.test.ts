// The recorder's two calls into the real WebAssembly core: one ruler for the strip, the zone and the server's total, and the
// GPX file of a walk's originals. The module is the built one (`tests/unit/support.ts`), never a stand-in.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';
import { createRecordCore, packFixes, recordCore } from '../../resources/js/record/core';
import { profileSamples, wholeMetres } from '../../resources/js/record/format';
import type { Fix } from '../../resources/js/record/types';
import { T0, haversine } from './record-support';
import { core as compiled, read } from './support';

const original = (n: number, extra: Partial<Fix> = {}): Fix => ({
    n,
    t: T0 + n * 5000,
    lat: 60.1 + n / 1e4,
    lon: 10.2,
    hidden: false,
    ...extra,
});

describe('the ruler', () => {
    it('is the same ruler the saved trip is added up with: within a millimetre of the haversine on the core’s sphere', async () => {
        const core = await createRecordCore(compiled);
        for (const [a, b] of [
            [
                { lat: 60.1, lon: 10.2 },
                { lat: 60.2, lon: 10.2 },
            ],
            [
                { lat: 60.1, lon: 10.2 },
                { lat: 60.1, lon: 10.3 },
            ],
            [
                { lat: 0, lon: 0 },
                { lat: 0, lon: 1 },
            ],
            [
                { lat: 59.9, lon: 10.7 },
                { lat: 69.6, lon: 18.9 },
            ],
        ]) {
            expect(core.distance(a!, b!)).toBeCloseTo(haversine(a!, b!), 3);
        }
    });

    it('is zero for the same place and the same both ways', async () => {
        const core = await createRecordCore(compiled);
        const a = { lat: 60.1, lon: 10.2 };
        const b = { lat: 60.15, lon: 10.25 };
        expect(core.distance(a, a)).toBe(0);
        expect(core.distance(a, b)).toBeCloseTo(core.distance(b, a), 9);
    });
});

describe('the GPX file of a walk’s originals', () => {
    it('lays the fixes out as the module reads them: the name, then 40 bytes a fix, little-endian', () => {
        const { bytes, nameLength } = packFixes('Tur', [original(0, { ele: 800 }), original(1, { gap: true })]);
        const view = new DataView(bytes.buffer);

        expect(nameLength).toBe(3);
        expect(bytes.length).toBe(3 + 80);
        expect(new TextDecoder().decode(bytes.slice(0, 3))).toBe('Tur');
        expect(view.getFloat64(3, true)).toBeCloseTo(60.1, 9);
        expect(view.getFloat64(11, true)).toBeCloseTo(10.2, 9);
        expect(view.getFloat64(19, true)).toBe(800);
        expect(view.getFloat64(27, true)).toBe(T0);
        expect(view.getFloat64(35, true)).toBe(0);
        // The second: no height is NaN, a restart is a new segment.
        expect(Number.isNaN(view.getFloat64(3 + 40 + 16, true))).toBe(true);
        expect(view.getFloat64(3 + 40 + 32, true)).toBe(1);
    });

    it('counts a name by its bytes, not its letters', () => {
        expect(packFixes('Tur til Ørnetuva', []).nameLength).toBe(17);
        expect(packFixes(null, []).nameLength).toBe(0);
    });

    it('writes a GPX file the core reads back: the name, the points, the times and the break', async () => {
        const core = await createRecordCore(compiled);
        const bytes = core.gpx('Tur & tind', [
            original(0, { ele: 800 }),
            original(1, { ele: 802 }),
            original(2, { ele: 805, gap: true }),
            original(3, { ele: 807 }),
        ])!;
        const text = new TextDecoder().decode(bytes);

        expect(text).toContain('<name>Tur &amp; tind</name>');
        expect(text.match(/<trkseg>/g)).toHaveLength(2);
        expect(text.match(/<trkpt /g)).toHaveLength(4);
        expect(text).toContain('<ele>805</ele>');
        expect(text).toContain('<time>2026-12-18T10:00:00Z</time>');
        const parsed = await read(text);
        expect(parsed.ok && parsed.track.pointCount).toBe(4);
    });

    it('writes every original, the ones a hidden zone cut too: the file is the person’s own', async () => {
        const core = await createRecordCore(compiled);
        const text = new TextDecoder().decode(
            core.gpx(null, [original(0, { hidden: true }), original(1), original(2, { hidden: true })])!,
        );
        expect(text.match(/<trkpt /g)).toHaveLength(3);
        expect(text).not.toContain('<name>');
    });

    it('gives nothing for a walk with no fix, and can be asked again afterwards', async () => {
        const core = await createRecordCore(compiled);
        expect(core.gpx(null, [])).toBeNull();
        expect(core.gpx(null, [original(0), original(1)])).not.toBeNull();
    });
});

/** A case's times as the module takes them: milliseconds. */
const millis = (times: Array<Array<number | null>>) =>
    times.map((run) => run.map((s) => (s === null ? null : s * 1000)));

/**
 * The cases `crates/turlink-core/tests/ascent.rs` writes (R36): the contract's table, which the Android port is proven against
 * as well, and the profile's sampling rule. Read from the file the cargo test keeps, so a change there reaches this test.
 */
const cases = JSON.parse(readFileSync('crates/turlink-core/tests/cases/ascent.json', 'utf8')) as {
    ascent: Array<{
        name: string;
        segments: Array<Array<number | null>>;
        times_s: Array<Array<number | null>>;
        smooth: Array<Array<number | null>>;
        ascent_m: number | null;
        shown: string | null;
    }>;
    profile: Array<{ n: number; taken: number[] }>;
};

describe('the ascent so far (R36)', () => {
    it('has the contract’s twenty-four cases and the profile’s sizes', () => {
        expect(cases.ascent).toHaveLength(24);
        expect(cases.profile.map((one) => one.n)).toContain(1000);
    });

    it.each(cases.ascent.map((one) => [one.name, one] as const))(
        'is the core’s number through the module: %s',
        async (_name, one) => {
            const core = await createRecordCore(compiled);
            const ascent = core.ascent(one.segments, millis(one.times_s));

            if (one.ascent_m === null) expect(ascent).toBeNull();
            else expect(ascent).toBeCloseTo(one.ascent_m, 9);
            // And what the screen writes of it, whole metres half up, is the case's `shown`.
            expect(ascent === null ? null : String(wholeMetres(ascent))).toBe(one.shown);
            expect(core.smoothHeights(one.segments, millis(one.times_s))).toEqual(one.smooth);
        },
    );

    it('is the same for the walk so far as the saved trip’s total is for the same fixes', async () => {
        // The saved trip's number is computed by the core's `compute_stats`; the case file's `ascent_m` is proven against
        // it in the cargo test, and the module's answer here is proven against the file: the three agree.
        const core = await createRecordCore(compiled);
        const walk: Array<Array<number | null>> = [
            [100, 104, 109, 111],
            [300, 296],
            [null, 400, 410],
        ];
        const written = core.gpx(
            null,
            walk.flatMap((segment, s) =>
                segment.map((ele, i) => ({
                    n: 0,
                    t: T0,
                    lat: 60 + (s * 10 + i) / 1e4,
                    lon: 10,
                    hidden: false,
                    ...(ele === null ? {} : { ele }),
                    ...(i === 0 && s > 0 ? { gap: true } : {}),
                })),
            ),
        )!;
        const parsed = await read(written);
        const times = walk.map((segment) => segment.map(() => T0));
        expect(parsed.ok && parsed.track.totals?.ascentM).toBeCloseTo(core.ascent(walk, times)!, 9);
    });

    // The same line and the same numbers as the server's test (`tests/community/ascent.rs`).
    it.each(['drawn', 'recorded'] as const)(
        'is the climb the server stores for a %s route, one way and there and back',
        async (kind) => {
            const line = JSON.parse(readFileSync('tests/fixtures/route-ascent.json', 'utf8')) as {
                step_ms: number;
                heights: number[];
                ascent_m: Record<typeof kind, { one_way: number; return_same_way: number }>;
            };
            const core = await createRecordCore(compiled);
            const times = kind === 'recorded' ? [line.heights.map((_, i) => T0 + i * line.step_ms)] : undefined;
            expect(core.ascent([line.heights], times)).toBeCloseTo(line.ascent_m[kind].one_way, 9);
            expect(core.ascent([line.heights], times, true)).toBeCloseTo(line.ascent_m[kind].return_same_way, 9);
        },
    );

    it('is nothing for no fixes, and never throws', async () => {
        const core = await createRecordCore(compiled);
        expect(core.ascent([])).toBeNull();
        expect(core.ascent([[]])).toBeNull();
        expect(core.ascent([[null, null]])).toBeNull();
    });

    it('takes the numbers a height can be written as: a height that is not a number is no height', async () => {
        const core = await createRecordCore(compiled);
        expect(core.ascent([[100, Number.NaN, undefined as unknown as number, 104]])).toBeCloseTo(4, 9);
    });
});

describe('the profile’s samples (R36)', () => {
    it.each(cases.profile.map((one) => [one.n, one] as const))(
        'takes the samples the cases say for %i of them',
        (n, one) => {
            const heights = Array.from({ length: n }, (_, i) => i);
            // The samples are the heights themselves, here their own numbers, so what is taken shows.
            expect(profileSamples(heights)).toEqual(one.taken);
        },
    );

    it('is the heights as they are when there are few, and never more than 300', () => {
        expect(profileSamples([])).toEqual([]);
        expect(profileSamples([5, 7])).toEqual([5, 7]);
        expect(profileSamples(Array.from({ length: 5000 }, (_, i) => i))).toHaveLength(300);
    });
});

describe('a core that traps while writing a file', () => {
    it('gives no file, and is not asked for one again; the ruler still measures', async () => {
        const real = await WebAssembly.instantiate(compiled, {});
        let calls = 0;
        const trap = () => {
            calls++;
            throw new WebAssembly.RuntimeError('unreachable');
        };
        const instantiate = vi
            .spyOn(WebAssembly, 'instantiate')
            .mockResolvedValueOnce({ exports: { ...real.exports, tl_recorded_gpx: trap } } as never);
        try {
            const core = await createRecordCore(compiled);

            expect(core.gpx(null, [original(0)])).toBeNull();
            expect(core.gpx(null, [original(0)])).toBeNull();
            expect(calls).toBe(1);
            expect(core.distance({ lat: 0, lon: 0 }, { lat: 0, lon: 1 })).toBeGreaterThan(111_000);
        } finally {
            instantiate.mockRestore();
        }
    });
});

describe('a core that traps while counting the ascent', () => {
    it('gives a dash, is not asked again, and leaves the ruler and the file alone', async () => {
        const real = await WebAssembly.instantiate(compiled, {});
        let calls = 0;
        const trap = () => {
            calls++;
            throw new WebAssembly.RuntimeError('unreachable');
        };
        const instantiate = vi
            .spyOn(WebAssembly, 'instantiate')
            .mockResolvedValueOnce({ exports: { ...real.exports, tl_ascent: trap } } as never);
        try {
            const core = await createRecordCore(compiled);

            expect(core.ascent([[100, 110]])).toBeNull();
            expect(core.ascent([[100, 110]])).toBeNull();
            expect(calls).toBe(1);
            expect(core.distance({ lat: 0, lon: 0 }, { lat: 0, lon: 1 })).toBeGreaterThan(111_000);
        } finally {
            instantiate.mockRestore();
        }
    });
});

describe('loading it', () => {
    it('refuses a module that is not the core this page was built for', async () => {
        const empty = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
        await expect(createRecordCore(empty)).rejects.toThrow(/no distance/);
    });

    it('does not keep a failed load: the next press tries again', async () => {
        const failing = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
        await expect(recordCore('/x.wasm', failing)).rejects.toThrow('offline');
        const bytes = await (await import('node:fs/promises')).readFile('resources/wasm/turlink_core.wasm');
        const working = (async () => new Response(bytes)) as unknown as typeof fetch;
        const loaded = await recordCore('/x.wasm', working);
        expect(loaded.distance({ lat: 0, lon: 0 }, { lat: 0, lon: 1 })).toBeGreaterThan(111_000);
        // And a second call is the same instance, with no new fetch.
        expect(await recordCore('/x.wasm', failing)).toBe(loaded);

        // One that has broken down is let go of: whoever asks next gets another, made of the module that is here already.
        const line = [[[10, 60], [10, 60.01]]] as never; // prettier-ignore
        expect(loaded.broken()).toBe(false);
        expect(loaded.distanceToLine(line, { lat: NaN, lon: 10 })).toBeNull();
        expect([loaded.broken(), loaded.follow(line)]).toEqual([true, null]);
        const [next, beside] = await Promise.all([recordCore('/x.wasm', failing), recordCore('/x.wasm', failing)]);
        expect(next).not.toBe(loaded);
        expect(beside).toBe(next);
        expect(next.follow(line)!.lengthM).toBeCloseTo(1111.95, 1);
    });
});
