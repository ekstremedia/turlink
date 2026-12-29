// Match the server's corrected line to local originals without ever modifying or resending a fix.
import type { AccountApi } from './library';
import type { Store } from './store';
import type { Fix, LatLon, TripRecord } from './types';

interface Line {
    t: number[];
    lat: number[];
    lon: number[];
    starts: number[];
    seq: number[];
}

/** Queue positions disappear after sync. Match local fixes in order by their measured time and coordinates. */
function match(fixes: Fix[], line: Line, original?: Line) {
    const starts = new Set(line.starts);
    const removed: number[] = [];
    const gaps: number[] = [];
    const moved: Record<number, LatLon> = {};
    const measured = original ?? line;
    // Only tolerate old upload rounding when identifying originals. A change of any size can be a move.
    const tolerance = original ? 1e-7 : 0;
    let index = 0,
        source = 0;
    for (const fix of fixes) {
        if (fix.hidden) continue;
        if (original && index < line.t.length) {
            // A cut or a privacy deletion can leave holes in either set of sequence numbers.
            while (original.seq[source]! < line.seq[index]!) source++;
            if (original.seq[source] !== line.seq[index] || original.t[source] !== line.t[index]) return null;
        }
        if (
            index === line.t.length ||
            fix.t !== measured.t[source] ||
            Math.abs(fix.lat - measured.lat[source]!) > tolerance ||
            Math.abs(fix.lon - measured.lon[source]!) > tolerance
        ) {
            removed.push(fix.n);
            continue;
        }
        if (starts.has(index)) gaps.push(fix.n);
        if (original && (line.lat[index] !== original.lat[source] || line.lon[index] !== original.lon[source]))
            moved[fix.n] = { lat: line.lat[index]!, lon: line.lon[index]! };
        index++;
        source++;
    }
    return index === line.t.length ? { removed, gaps, ...(original ? { moved } : {}) } : null;
}

/** Apply the owner's corrected line as an overlay on the original recording. */
export async function followCorrection(
    store: Store,
    walk: TripRecord,
    api: Pick<AccountApi, 'seqTrack'>,
    current: () => boolean,
) {
    const reply = await api.seqTrack(walk.uuid);
    const summary = reply.body?.trip as
        | {
              uuid: string;
              name?: string;
              edit_version: number;
              started_at_ms: number;
              ended_at_ms: number;
              updated_at: string;
              totals: { distance_m: number; ascent_m?: number; duration_s?: number };
          }
        | undefined;
    const line = reply.body?.track as Line | undefined;
    if (!current() || reply.status !== 200 || !line || summary?.uuid !== walk.uuid || !summary.edit_version)
        throw new Error('walk unavailable');
    const fixes = await store.fixes(walk.uuid);
    let changes = match(fixes, line);
    // Ordinary cuts still need only one read. Moves need the old positions to identify their local originals.
    if (!changes && current()) {
        const before = await api.seqTrack(walk.uuid, 'original');
        const old = before.body?.trip as typeof summary | undefined;
        if (
            before.status !== 200 ||
            !current() ||
            old?.uuid !== walk.uuid ||
            old.edit_version !== summary.edit_version ||
            old.updated_at !== summary.updated_at ||
            !before.body?.track
        )
            throw new Error('walk changed');
        changes = match(fixes, line, before.body.track as Line);
    }
    const now = await store.trip(walk.uuid);
    if (!current() || now?.owner !== walk.owner || !changes || !now.endSent || now.running)
        throw new Error('walk changed');
    if ((now.cut?.version ?? 0) > summary.edit_version) return;
    await store.updateTrip(walk.uuid, {
        cut: {
            version: summary.edit_version,
            updated: summary.updated_at,
            ...changes,
            startedAtMs: summary.started_at_ms,
            endedAtMs: summary.ended_at_ms,
            distanceM: summary.totals.distance_m,
            ascentM: summary.totals.ascent_m,
            durationS: summary.totals.duration_s,
        },
        ...(summary.name ? { name: summary.name } : {}),
    });
}
