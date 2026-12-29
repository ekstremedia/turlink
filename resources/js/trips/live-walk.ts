// Parse only the authorized display contract. The exact fix stays separate from simplified geometry.
import { nearestLongitude, type Lines } from '../map/frame';
import type { LiveFriends } from './live-friends';

interface Chunk {
    join: boolean;
    segments: Lines;
}

/** Request start in both clocks. Sleep and a clock rollback must both consume the lease. */
export const startRead = () => ({ wall: Date.now(), mono: performance.now() });
type Start = ReturnType<typeof startRead>;
/** Charge the full request time even when the device clock jumps or pauses. */
export const elapsed = (start: Start) => Math.max(0, Date.now() - start.wall, performance.now() - start.mono);

/**
 * The server lists at most this many walks (`LiveWalk::live`, `src/models/live_walk.rs`). A full
 * list may lack one that is shared.
 */
export const LIVE_LIST_LIMIT = 100;

/** The list and a selected snapshot carry the same authorization and exact measured position. */
export interface LiveWalk {
    uuid: string;
    source: string;
    friendship_id: number;
    username: string;
    name: string;
    epoch: number;
    projection_version: number;
    position: { lon: number; lat: number; t: number } | null;
    server_ms: number;
    valid_until_ms: number;
    start: Start;
}

/** Only immutable authorization keys cross the one-use navigation boundary. */
export type Grant = Pick<LiveWalk, 'uuid' | 'source' | 'epoch' | 'friendship_id'>;
/** Never keep a location or mutable username in a queued camera action. */
export function grantOf({ uuid, source, epoch, friendship_id }: Grant): Grant {
    return { uuid, source, epoch, friendship_id };
}

/** Chunks are retained only for the one selected source so a single tail can be replaced. */
export interface Trail {
    walk: LiveWalk;
    chunks: Chunk[];
    lines: Lines;
}

/** Milliseconds until the earlier of either server deadline and the viewer lease. */
export function remaining(walk: LiveWalk) {
    return walk.valid_until_ms - walk.server_ms - elapsed(walk.start);
}

/** Markers and the shortcuts in Friends must lose access to a walk together. */
export function visibleWalks(model: Pick<LiveFriends, 'state' | 'allowed'>): LiveWalk[] {
    const { state } = model;
    if (state.rendererFailed || state.concealed || !model.allowed()) return [];
    return state.walks.filter((walk) => !state.hidden.has(walk.source) && remaining(walk) > 0);
}

/** The badge and shortcuts count each friendship with a visible fix once, even for identical names. */
export function friendPositions(model: Pick<LiveFriends, 'state' | 'allowed'>) {
    const sources = new Map<number, string>();
    for (const walk of visibleWalks(model)) {
        if (walk.position) sources.set(walk.friendship_id, walk.source);
    }
    return sources;
}

/** Age in seconds of the last measured location, independent of the time of delivery. */
export function fixAge(walk: LiveWalk) {
    return walk.position
        ? Math.floor((Math.max(0, walk.server_ms - walk.position.t) + elapsed(walk.start)) / 1000)
        : null;
}

const validId = (value: number) => Number.isSafeInteger(value) && value > 0;
const validPoint = (lon: number, lat: number) =>
    Number.isFinite(lon) && Math.abs(lon) <= 180 && Number.isFinite(lat) && Math.abs(lat) <= 90;
const uuid = (value: string) =>
    typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);

/** The acceptance response covers exactly one active offer. Ignore legacy or ambiguous responses. */
export function parseGrant(raw: unknown, friendship: number): Grant | undefined {
    const grant = raw as Grant;
    if (
        grant &&
        grant.friendship_id === friendship &&
        validId(friendship) &&
        uuid(grant.uuid) &&
        uuid(grant.source) &&
        validId(grant.epoch)
    )
        return grantOf(grant);
}

/** Reject an incomplete or already expired answer before retaining any location. */
export function parseWalk(raw: unknown, start: Start): LiveWalk | null {
    const walk = listedWalk(raw, start);
    return walk && remaining(walk) > 0 ? walk : null;
}

/** Validate the wire fields separately so one timed-out marker can be dropped from a batch. */
export function listedWalk(raw: unknown, start: Start): LiveWalk | null {
    const row = raw as LiveWalk;
    if (
        !row ||
        !uuid(row.uuid) ||
        !uuid(row.source) ||
        !validId(row.epoch) ||
        !validId(row.friendship_id) ||
        !validId(row.projection_version) ||
        typeof row.name !== 'string' ||
        typeof row.username !== 'string' ||
        !validId(row.server_ms) ||
        !validId(row.valid_until_ms) ||
        row.valid_until_ms - row.server_ms > 30_000
    )
        return null;
    const fix = row.position;
    if (
        fix !== null &&
        (!fix || !validPoint(fix.lon, fix.lat) || !Number.isSafeInteger(fix.t) || fix.t > row.server_ms)
    )
        return null;
    return { ...row, start };
}

/** A viewer's Hide choice belongs to the walk even if its owner revises the audience. */
export function sameWalk(a: Grant, b: Grant) {
    return a.uuid === b.uuid && a.source === b.source && a.friendship_id === b.friendship_id;
}

/** Display and camera authorization must also match the exact audience epoch. */
export function sameGrant(a: Grant, b: Grant) {
    return sameWalk(a, b) && a.epoch === b.epoch;
}

/** Keep every hidden or paused gap, including gaps at chunk boundaries. */
export function readTrail(raw: unknown, start: Start, listed: LiveWalk, prior?: Trail): Trail | null {
    const walk = parseWalk(raw, start);
    if (!walk || !sameGrant(walk, listed) || walk.projection_version < listed.projection_version) return null;
    const { reset, replace_last, chunks } = raw as { reset: boolean; replace_last: boolean; chunks: Chunk[] };
    if (typeof reset !== 'boolean' || typeof replace_last !== 'boolean' || !Array.isArray(chunks)) return null;
    const parts: Chunk[] = [];
    if (!reset) {
        if (!prior || !sameGrant(walk, prior.walk)) return null;
        const step = walk.projection_version - prior.walk.projection_version;
        if (step === 0 && !chunks.length && !replace_last) return { ...prior, walk };
        if (step !== 1 || (replace_last && !prior.chunks.length)) return null;
        parts.push(...prior.chunks);
        if (replace_last) parts.pop();
    } else if (replace_last) return null;
    const lines: Lines = [];
    for (const chunk of chunks) {
        if (!chunk || typeof chunk.join !== 'boolean' || !Array.isArray(chunk.segments) || !chunk.segments.length)
            return null;
        for (const segment of chunk.segments) {
            if (
                !Array.isArray(segment) ||
                !segment.length ||
                !segment.every((point) => Array.isArray(point) && point.length === 2 && validPoint(point[0], point[1]))
            )
                return null;
        }
        parts.push(chunk);
    }
    for (const chunk of parts) {
        for (const [i, segment] of chunk.segments.entries()) {
            if (!i && chunk.join) {
                const tail = lines.at(-1);
                if (!tail) return null;
                tail.push(...segment);
            } else lines.push([...segment]);
        }
    }
    // Work back from the exact fix. Keep every pause separate, but in the same copy of the world.
    let anchor = walk.position?.lon;
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        for (let j = line.length - 1; j >= 0; j--) {
            const [lon, lat] = line[j]!;
            anchor = nearestLongitude(lon, anchor ?? lon);
            if (anchor !== lon) line[j] = [anchor, lat];
        }
    }
    return { walk, chunks: parts, lines };
}
