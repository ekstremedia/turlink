// All corrections refer to the full recording's original order, including stationary points with identical positions.
import type { ServerTrack } from '../../trips/server-trip';
import type { LatLon } from '../../record/types';

/** Inclusive indices in the saved revision and whether the next surviving fix starts a segment. */
export type Span = [number, number, boolean];

/** A coordinate override never replaces the time or sensors measured at that index. */
export interface MovedPoint extends LatLon {
    index: number;
}

/** Translate a handle on the current preview to its index in the original revision. */
export function savedIndex(visible: number, spans: Span[]): number {
    let index = visible;
    for (const [first, last] of spans) {
        if (first > index) break;
        index += last - first + 1;
    }
    return index;
}

/** Drop coordinates as soon as the owner removes the corresponding sample from the draft. */
export function survivingMoves(moves: MovedPoint[], ranges: string): MovedPoint[] {
    if (!moves.length) return moves;
    const cuts = ranges.split(',').map((range) => range.split('-').map(Number));
    return moves.filter(({ index }) => !cuts.some(([first, last]) => first! <= index && index <= last!));
}

/** Collect the old cuts and the new selection in one pass. No coordinates or times leave the browser. */
export function removeFrom(
    count: number,
    spans: Span[],
    picked: number[] | { first: number; last: number; keep: boolean },
): string | null {
    if (
        !Array.isArray(picked) &&
        (!Number.isInteger(picked.first) ||
            !Number.isInteger(picked.last) ||
            picked.first < 0 ||
            picked.last < picked.first)
    )
        return null;
    const selected = Array.isArray(picked) ? new Set(picked) : null;
    if (selected?.size === 0) return null;
    function remove(index: number) {
        if (Array.isArray(picked)) return selected!.delete(index);
        return (index >= picked.first && index <= picked.last) !== picked.keep;
    }
    const ranges: string[] = [];
    let visible = 0,
        next = 0,
        first = -1,
        remaining = 0;
    for (let i = 0; i <= count; i++) {
        const cut = spans[next];
        if (cut && i === cut[0]) {
            if (first < 0) first = i;
            i = cut[1];
            next++;
        } else if (i < count && remove(visible++)) {
            if (first < 0) first = i;
        } else {
            if (i < count) remaining++;
            if (first < 0) continue;
            ranges.push(`${first}-${i - 1}`);
            first = -1;
        }
    }
    if (!Array.isArray(picked) && picked.last >= visible) return null;
    return selected?.size || remaining < 2 || remaining === visible ? null : ranges.join(',');
}

/** The preview must describe exactly the ranges that Save will send, with one gap decision per range. */
export function previewOf(value: unknown, ranges: string, original: number): { spans: Span[]; count: number } | null {
    const { spans, count } = (value ?? {}) as { spans?: unknown; count?: unknown };
    const cuts = ranges.split(',');
    if (!Array.isArray(spans) || spans.length !== cuts.length) return null;
    let left = original;
    for (const [i, span] of spans.entries()) {
        if (!Array.isArray(span) || span.length !== 3) return null;
        const [first, last, gap] = span;
        if (
            !Number.isInteger(first) ||
            !Number.isInteger(last) ||
            typeof gap !== 'boolean' ||
            cuts[i] !== `${first}-${last}`
        )
            return null;
        left -= last - first + 1;
    }
    return count === left && left >= 2 ? { spans, count } : null;
}

/** Project the preview back into the shared GPX reader, preserving every original boundary and server-defined gap. */
export function keptTrack(line: ServerTrack, spans: Span[], moves: MovedPoint[] = []): ServerTrack {
    if (!spans.length && !moves.length) return line;
    const moved = new Map(moves.map((p) => [p.index, p]));
    const kept: ServerTrack = { starts: [], lat: [], lon: [], ele: [], t: [], count: 0 };
    const breaks = new Set(line.starts);
    let next = 0,
        gap = false;
    for (let i = 0; i < line.count; i++) {
        const cut = spans[next];
        if (cut && i === cut[0]) {
            gap = cut[2];
            i = cut[1];
            next++;
            continue;
        }
        if (kept.count && (gap || breaks.has(i))) kept.starts.push(kept.count);
        gap = false;
        const point = moved.get(i);
        kept.lat.push(point?.lat ?? line.lat[i]!);
        kept.lon.push(point?.lon ?? line.lon[i]!);
        kept.ele.push(line.ele[i]!);
        kept.t.push(line.t[i]!);
        kept.count++;
    }
    return kept;
}
