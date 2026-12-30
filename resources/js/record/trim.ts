// Trimming a track with the WebAssembly core (`turlink_core::trim`, `tl_trim_start`, `tl_trim_measure`): which ends are worth
// cutting, and what a cut keeps and loses.
//
// A module apart from `record/core.ts`, which `/kart` loads up front: only what trims imports this one, so it travels
// with the trimmer (`components/TrimStrip.vue`) when that is asked for. Each track gets an instance of the module of
// its own, so that its memory goes with it, and nothing leaves the device.
import type { LatLon } from './types';

/** One fix of a track to trim; a recorded `Fix` fits as it is. An unknown value is left out or `null`. */
export interface TrimFix extends LatLon {
    /** UTC milliseconds. A track without times is measured, and offered no cut. */
    t?: number | null;
    /** Metres above mean sea level. */
    ele?: number | null;
    /** Metres per second, as the device measured it. */
    speed?: number | null;
    /** The first fix after a break: it is not joined to the one before. */
    gap?: boolean;
}

/** The numbers of a stretch of a track, counted as the saved trip's are: nothing across a break. */
export interface TrimNumbers {
    distanceM: number;
    durationS: number | null;
    ascentM: number | null;
}

/** What cutting a track at two fixes keeps and what each end loses. */
export interface TrimMeasure {
    kept: TrimNumbers;
    lostStart: TrimNumbers;
    lostEnd: TrimNumbers;
}

/** The cuts worth offering, as indices of the fixes that become the new first and last one (they are kept). */
export interface TrimSuggestion {
    /** The new first fix: a drive lies before it. */
    from: number | null;
    /** The new last fix. */
    to: number | null;
    /** What lies after `to`; `null` with it. */
    toReason: 'drive' | 'standstill' | null;
}

/** A track held by the module, ready to be cut. */
export interface Trimmer {
    suggested: TrimSuggestion;
    /**
     * The numbers of keeping the fixes `from..=to`, cheap enough to ask at every step of a dragged handle; `null` when `to`
     * is before `from` or past the last fix, or the module is not trusted. Never throws.
     */
    measure(from: number, to: number): TrimMeasure | null;
}

/** What the module exports for trimming (`crates/turlink-wasm/src/lib.rs`). */
interface TrimExports {
    memory: WebAssembly.Memory;
    tl_alloc(length: number): number;
    tl_trim_start(pointer: number, length: number): number;
    tl_trim_measure(from: number, to: number): number;
}

/** Bytes a fix takes in `tl_trim_start`'s input: six little-endian doubles. */
const TRIM_FIX_BYTES = 48;

/** The input of `tl_trim_start`: each fix as `lat, lon, ele, t, speed` (NaN for unknown) and 1 when it follows a break. */
export function packTrimFixes(fixes: readonly TrimFix[]): Uint8Array {
    const bytes = new Uint8Array(fixes.length * TRIM_FIX_BYTES);
    const view = new DataView(bytes.buffer);
    fixes.forEach((fix, i) => {
        const values = [fix.lat, fix.lon, fix.ele ?? NaN, fix.t ?? NaN, fix.speed ?? NaN, fix.gap ? 1 : 0];
        values.forEach((value, k) => view.setFloat64(i * TRIM_FIX_BYTES + k * 8, value, true));
    });
    return bytes;
}

/** Hands a track to a fresh instance of the module. Rejects for no fixes, or a module that cannot trim. */
export async function createTrimmer(module: WebAssembly.Module, fixes: readonly TrimFix[]): Promise<Trimmer> {
    const exports = (await WebAssembly.instantiate(module, {})).exports;
    if (
        !(exports.memory instanceof WebAssembly.Memory) ||
        !['tl_alloc', 'tl_trim_start', 'tl_trim_measure'].every((name) => typeof exports[name] === 'function')
    ) {
        throw new Error('the core has no trimming functions');
    }
    const core = exports as unknown as TrimExports;
    const bytes = packTrimFixes(fixes);
    // `>>> 0`: a pointer of the 32-bit module arrives signed and must never be negative.
    const pointer = core.tl_alloc(bytes.length) >>> 0;
    new Uint8Array(core.memory.buffer, pointer, bytes.length).set(bytes);
    const answer = core.tl_trim_start(pointer, bytes.length) >>> 0;
    if (answer === 0) throw new Error('there is no track to trim');
    const [from, to, why] = new Float64Array(core.memory.buffer, answer, 3);
    const known = (value: number) => (Number.isNaN(value) ? null : value);
    /** A trap leaves the instance's memory in an unknown state: nothing more is asked of it. */
    let trapped = false;

    return {
        suggested: {
            from: known(from!),
            to: known(to!),
            toReason: why === 1 ? 'drive' : why === 2 ? 'standstill' : null,
        },
        measure(from, to) {
            if (trapped) return null;
            try {
                const answer = core.tl_trim_measure(from, to) >>> 0;
                if (answer === 0) return null;
                const numbers = new Float64Array(core.memory.buffer, answer, 9);
                const at = (i: number): TrimNumbers => ({
                    distanceM: numbers[i]!,
                    durationS: known(numbers[i + 1]!),
                    ascentM: known(numbers[i + 2]!),
                });
                return { kept: at(0), lostStart: at(3), lostEnd: at(6) };
            } catch {
                trapped = true;
                return null;
            }
        },
    };
}

/** `createTrimmer` with the page's core, fetched by whoever needs it first: the recording, or the first track trimmed. */
export async function openTrimmer(
    fixes: readonly TrimFix[],
    url?: string,
    fetchBytes: typeof fetch = fetch,
): Promise<Trimmer> {
    // Imported when asked for: a static import would put the module's name in the chunk that imports this one.
    const [{ keptCore }, built] = await Promise.all([import('../gpx/core'), url ? null : import('../gpx/core-url')]);
    return createTrimmer(await keptCore(url ?? built!.coreUrl, fetchBytes), fixes);
}
