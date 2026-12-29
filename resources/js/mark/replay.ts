// The DEV replay has only the points this viewer may read. Time and distance never run across a segment break.
import { nearestLongitude } from '../map/frame';
import type { Metres } from '../record/types';
import type { Lines } from '../trips/api';

/** The permission on one row of Shared with me. */
export interface Selection {
    uuid: string;
    start: number;
    end: number;
    gpx: boolean;
}

/** Only an explicit, nonempty friend cut from the simulated account is eligible. */
export function selection(value: unknown): Selection | undefined {
    const trip = value as {
        uuid?: unknown;
        owner?: { username?: unknown };
        access?: unknown;
        gpx?: unknown;
        cut?: { empty?: unknown; start_m?: unknown; end_m?: unknown };
    };
    const start = trip?.cut?.start_m;
    const end = trip?.cut?.end_m;
    if (
        typeof trip?.uuid !== 'string' ||
        !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(trip.uuid) ||
        trip.access !== 'friend' ||
        trip.owner?.username !== 'mark_skog' ||
        typeof trip.gpx !== 'boolean' ||
        trip.cut?.empty !== false ||
        typeof start !== 'number' ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        typeof end !== 'number' ||
        !Number.isSafeInteger(end) ||
        end < 0
    )
        return;
    return { uuid: trip.uuid, start, end, gpx: trip.gpx };
}

/** Compare the whole grant, including a permission that changed without moving the line. */
export function sameCut(selected: Selection, current?: Selection) {
    return (
        current?.uuid === selected.uuid &&
        current.start === selected.start &&
        current.end === selected.end &&
        current.gpx === selected.gpx
    );
}

type Place = [number, number];

/** The pick, all ground already covered, and the last simulated minute. */
export interface Frame {
    pick: Place;
    /** Unchanged between chunks of 128 fixes, and through every reversal. */
    trail: Lines;
    /** The short extension beyond the last completed chunk. */
    head: Lines;
    tail: Lines;
}

// Check authorization and array bounds before touching individual coordinates.
function snapshot(body: unknown, selected: Selection) {
    const { trip, track, mark_preview } = (body ?? {}) as {
        mark_preview?: unknown;
        trip?: { ended_at_ms?: number; next_seq?: unknown };
        track?: { count: number; lon: number[]; lat: number[]; t: number[]; starts: number[] };
    };
    const permit = selection(trip);
    if (
        mark_preview !== true ||
        !sameCut(selected, permit) ||
        !Number.isSafeInteger(trip?.ended_at_ms) ||
        trip?.next_seq !== undefined ||
        !track
    )
        return;
    const { count, lon, lat, t, starts } = track;
    if (
        !Number.isInteger(count) ||
        count < 2 ||
        count > 2300 ||
        ![lon, lat, t].every((list) => Array.isArray(list) && list.length === count) ||
        !Array.isArray(starts) ||
        !starts.every((i, j) => Number.isInteger(i) && i > (starts[j - 1] ?? 0) && i < count)
    )
        return;
    return track;
}

/** Validate the full access snapshot and prepare a distance-based start and a timestamp-based clock. */
export function replay(body: unknown, selected: Selection, metres: Metres) {
    const track = snapshot(body, selected);
    if (!track) return;
    const { count, lon, lat, t, starts } = track;
    const breaks = new Set(starts);
    const points: Place[] = [];
    const distance = [0];
    for (let i = 0; i < count; i++) {
        if (
            !Number.isFinite(lon[i]) ||
            Math.abs(lon[i]) > 180 ||
            !Number.isFinite(lat[i]) ||
            Math.abs(lat[i]) > 90 ||
            !Number.isSafeInteger(t[i]) ||
            (i && t[i] <= t[i - 1])
        )
            return;
        // Draw the nearest copy of the world. A segment crossing 180° is still a short walk.
        const longitude = i && !breaks.has(i) ? nearestLongitude(lon[i], points[i - 1][0]) : lon[i];
        points.push([longitude, lat[i]]);
        if (i)
            distance.push(
                distance[i - 1] +
                    (breaks.has(i) ? 0 : metres({ lon: lon[i - 1], lat: lat[i - 1] }, { lon: lon[i], lat: lat[i] })),
            );
    }
    const half = distance[count - 1] / 2;
    if (!Number.isFinite(half) || half <= 0) return;
    const right = distance.findIndex((d) => d >= half);
    const ratio = (half - distance[right - 1]) / (distance[right] - distance[right - 1]);
    const time = t.map((when) => when - t[0]);
    const midpoint = time[right - 1] + ratio * (time[right] - time[right - 1]);
    const duration = time[count - 1];
    const segments = [0, ...starts].map((from, i) => ({ from, to: (starts[i] ?? count) - 1 }));

    // Within a break the pick waits at the last fix. It never interpolates a line over the gap.
    function at(ms: number) {
        let lo = 0,
            hi = count;
        while (hi - lo > 1) {
            const mid = Math.floor((lo + hi) / 2);
            if (time[mid] <= ms) lo = mid;
            else hi = mid;
        }
        let pick = points[lo];
        if (time[lo] < ms && hi < count && !breaks.has(hi)) {
            const part = (ms - time[lo]) / (time[hi] - time[lo]);
            pick = [points[lo][0] + part * (points[hi][0] - points[lo][0]), lat[lo] + part * (lat[hi] - lat[lo])];
        }
        return { index: lo, pick };
    }

    function between(start: number, end: number): Lines {
        const first = at(start),
            last = at(end);
        const lines: Lines = [];
        for (const { from, to } of segments) {
            if (time[to] <= start || time[from] >= end) continue;
            const line = points.slice(Math.max(from, first.index + 1), Math.min(to, last.index) + 1);
            if (from <= first.index) line.unshift(first.pick);
            if (to > last.index && time[last.index] < end) line.push(last.pick);
            if (line.length > 1) lines.push(line);
        }
        return lines;
    }

    let frozen = -1;
    let trail: Lines = [];
    // A reversal retraces the same ground. The union of the last minute is one interval on that path.
    function frame(elapsed: number): Frame {
        const now = midpoint + elapsed;
        const phase = now % (2 * duration);
        const current = Math.min(phase, 2 * duration - phase);
        const since = Math.max(0, now - 60_000);
        const prior = since % (2 * duration);
        const before = Math.min(prior, 2 * duration - prior);
        const passes = (turn: number) =>
            Math.ceil((since - turn) / (2 * duration)) <= Math.floor((now - turn) / (2 * duration));
        const recent = between(
            passes(0) ? 0 : Math.min(before, current),
            passes(duration) ? duration : Math.max(before, current),
        );
        // Send the first half once, then fold each completed chunk into it. On the return journey
        // the entire line stays untouched. Only the short extension and the tail move each tick.
        const end = Math.min(now, duration);
        if (
            frozen < 0 ||
            end < frozen ||
            (end === duration && frozen < end) ||
            at(end).index - at(frozen).index >= 128
        ) {
            frozen = end;
            trail = between(0, end);
        }
        return { pick: at(current).pick, trail, head: frozen === end ? [] : between(frozen, end), tail: recent };
    }
    // Renewals compare the authoritative arrays directly. No second route, distance fold or JSON copy.
    function matches(body: unknown) {
        const next = snapshot(body, selected);
        if (!next || next.count !== count || next.starts.length !== starts.length) return false;
        for (let i = 0; i < count; i++)
            if (next.lon[i] !== lon[i] || next.lat[i] !== lat[i] || next.t[i] !== t[i]) return false;
        return starts.every((index, i) => next.starts[i] === index);
    }
    return { frame, matches };
}
