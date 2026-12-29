// Saving a cut of a finished trip ("Trim turen") (`docs/app-api.md`, "Cut the ends off a trip"). Loaded with the trimmer,
// never with the map page.
//
// The trimmer works on the SERVER's track, whose `seq` numbers name the cut. This device's copy of the walk, when it has one,
// is not told what was asked: it follows the server's summary of the trip (`followCut` in `library.ts`), from the answer here,
// from the track read after a lost answer, or from the next list of trips. So a cut made in another browser reaches it too.
import { parseTrip, type ServerTrip } from '../trips/api';
import { followCut, followName, type Ruler } from './library';
import type { Store } from './store';
import type { Reply } from './sync';
import type { TrimFix } from './trim';
import type { Owner } from './types';

/** The two requests of the trimmer (`api.ts` makes them over `/account`). */
export interface TrimApi {
    /** `GET trips/{uuid}?fields=seq,speed`: the whole track, never thinned. */
    trimTrack(uuid: string): Promise<Reply>;
    /** `POST trips/{uuid}/trim`: the first and the last `seq` to keep, `null` for an end that is left. */
    trim(uuid: string, ends: { from_seq: number | null; to_seq: number | null }): Promise<Reply>;
}

export interface TrimDeps {
    store: Store;
    api: TrimApi;
    owner(): Owner;
    ruler: Ruler;
}

/** A trip as the server holds it: its points as the trimmer takes them, their numbers, and its summary. */
export interface ServerTrack {
    fixes: Array<TrimFix & { t: number }>;
    seq: number[];
    trip: ServerTrip;
    /** The summary as the server sent it, which this device's copy follows. */
    summary: unknown;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** The server's track of the account's own ended trip, or `null` when it cannot be had. */
export async function readTrack(deps: TrimDeps, uuid: string): Promise<ServerTrack | null> {
    const reply = await deps.api.trimTrack(uuid);
    const trip = reply.status === 200 ? parseTrip(reply.body) : null;
    if (!trip || trip.access !== 'owner' || trip.endedAtMs === null) return null;
    const { t, seq, speed } = reply.body!.track as { t?: unknown; seq?: unknown; speed?: unknown };
    const { lat, lon, ele, starts } = trip.track;
    if (!Array.isArray(t) || !Array.isArray(seq) || t.length !== lat.length || seq.length !== lat.length) return null;
    if (lat.length < 2 || !t.every(isNumber) || !seq.every(isNumber)) return null;
    const breaks = new Set(starts);
    const fixes = lat.map((latitude, i) => ({
        lat: latitude,
        lon: lon[i]!,
        ele: ele[i],
        t: t[i] as number,
        speed: Array.isArray(speed) && isNumber(speed[i]) ? speed[i] : null,
        gap: breaks.has(i),
    }));
    return { fixes, seq, trip, summary: reply.body!.trip };
}

/** The `seq` numbers of the trimmer's two ends (indices into the track); `null` stays `null`, an end that is left. */
export function cutSeqs(track: ServerTrack, from: number | null, to: number | null) {
    return { fromSeq: from === null ? null : track.seq[from]!, toSeq: to === null ? null : track.seq[to]! };
}

/** Whether nothing outside the two ends is left on the server: the cut was made. */
export function isCut({ fromSeq, toSeq }: ReturnType<typeof cutSeqs>, seq: readonly number[]): boolean {
    return (fromSeq === null || seq[0]! >= fromSeq) && (toSeq === null || seq[seq.length - 1]! <= toSeq);
}

/** Brings this device's copy, when it has one, in step with a summary of the server; says whether it marked anything. */
export async function followServer(deps: TrimDeps, uuid: string, summary: unknown): Promise<boolean> {
    const walk = await deps.store.trip(uuid);
    if (walk?.owner !== deps.owner()) return false;
    // An automatic name is made anew for what is left of the trip.
    await followName(deps.store, walk, summary);
    return followCut(deps.store, walk, summary, deps.ruler);
}

/**
 * Cuts the trip on the server, and marks this device's copy of it when it has one. `refused` is an answer that changed
 * nothing; `unknown` is no answer, so the trip may or may not be cut.
 */
export async function saveCut(
    deps: TrimDeps,
    uuid: string,
    track: ServerTrack,
    from: number | null,
    to: number | null,
): Promise<'saved' | 'refused' | 'unknown'> {
    const walk = await deps.store.trip(uuid);
    // A walk with points still to send is not cut: the queue would not know of it.
    if (walk && (walk.owner !== deps.owner() || walk.running || !walk.endSent)) return 'refused';
    const { fromSeq, toSeq } = cutSeqs(track, from, to);
    const reply = await deps.api.trim(uuid, { from_seq: fromSeq, to_seq: toSeq });
    if (reply.status === 200) {
        // Should the mark not be written, the next list of trips brings it: the cut moved the trip's `updated_at`.
        await followServer(deps, uuid, reply.body?.trip).catch(() => {});
        return 'saved';
    }
    return reply.status < 400 || reply.status >= 500 ? 'unknown' : 'refused';
}
