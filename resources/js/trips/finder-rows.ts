// The rows of the finder, from what the device holds and what the server has listed. Nothing is asked for here.
import type { I18n } from '../i18n';
import { dateName } from '../record/format';
import type { Ghost, ListedTrip } from './api';
import { nameOfDevice, startOf } from './reading';
import type { FinderGroups, FinderRow, TripsDeps, TripsState } from './types';

/** The name a ghost is drawn and listed under: its own, or its date at the offset the account's list has for it (else UTC). */
export function ghostName(ghost: Ghost, listed: readonly ListedTrip[], t: I18n['t']): string {
    if (ghost.name) return ghost.name;
    const offsetS = listed.find((trip) => trip.uuid === ghost.uuid)?.utcOffsetS ?? 0;
    return dateName(ghost.startedAtMs, offsetS, t);
}

/** The finder's groups (R39): what this device holds, then what the server lists, then an older trip that is near, each once. */
export function finderRows(state: TripsState, deps: Pick<TripsDeps, 'device' | 'position' | 't'>): FinderGroups {
    const device = deps.device.trips();
    const known = new Set<string>();
    const rows: FinderRow[] = [];
    for (const trip of device) {
        known.add(trip.uuid);
        rows.push({
            uuid: trip.uuid,
            name: trip.running ? deps.t('map.trips.recording') : nameOfDevice(trip, deps.t),
            startedAtMs: startOf(trip),
            distanceM: trip.cut?.distanceM ?? trip.distanceM,
            lines: state.pictures[trip.uuid] ?? null,
            state: trip.running ? 'recording' : 'done',
            openable: !trip.running,
            awayM: state.away[trip.uuid] ?? null,
            owner: null,
            heardAtMs: null,
        });
    }
    const lineOf = new Map(state.ghosts.map((ghost) => [ghost.uuid, ghost.lines]));
    for (const trip of state.listed) {
        if (known.has(trip.uuid)) continue;
        known.add(trip.uuid);
        // A quiet one is not said to be recorded: it may be paused, forgotten or on a phone that is off.
        const open =
            trip.quietSinceMs === null ? deps.t('map.trips.recording_elsewhere') : deps.t('map.trips.unfinished');
        rows.push({
            uuid: trip.uuid,
            name: trip.running ? open : (trip.name ?? dateName(trip.startedAtMs, trip.utcOffsetS, deps.t)),
            startedAtMs: trip.startedAtMs,
            distanceM: trip.distanceM,
            lines: lineOf.get(trip.uuid) ?? null,
            state: trip.running ? 'recording' : 'done',
            openable: !trip.running,
            awayM: state.away[trip.uuid] ?? null,
            owner: null,
            heardAtMs: trip.quietSinceMs,
        });
    }
    // A trip near the position that the list did not reach (older than its first page) is a row as well.
    for (const ghost of state.ghosts) {
        if (known.has(ghost.uuid) || state.away[ghost.uuid] === undefined) continue;
        rows.push({
            uuid: ghost.uuid,
            name: ghostName(ghost, state.listed, deps.t),
            startedAtMs: ghost.startedAtMs,
            distanceM: ghost.distanceM,
            lines: ghost.lines,
            state: 'done',
            openable: true,
            awayM: state.away[ghost.uuid] ?? null,
            owner: null,
            heardAtMs: null,
        });
    }
    const nearby = rows.filter((row) => row.awayM !== null).sort((a, b) => a.awayM! - b.awayM!);
    const mine = rows.filter((row) => row.awayM === null).sort((a, b) => b.startedAtMs! - a.startedAtMs!);
    // What friends shared with this account, with the sharer's name for its "place" (R39). It is never "nearby": a friend's trip
    // has no line here (that comes with the review, cut as the share says), so there is nothing to measure a distance to. Its
    // row has a drawing of the cut route, too coarse to be measured from or drawn on the map.
    const shared: FinderRow[] = state.shared.map((trip) => ({
        uuid: trip.uuid,
        name:
            trip.name ?? (trip.startedAtMs === null ? trip.owner : dateName(trip.startedAtMs, trip.utcOffsetS, deps.t)),
        startedAtMs: trip.startedAtMs,
        distanceM: trip.distanceM,
        lines: null,
        picture: trip.picture,
        state: 'done',
        openable: trip.startedAtMs !== null,
        awayM: null,
        owner: trip.owner,
        heardAtMs: null,
    }));
    return { nearby, mine, shared, hasPosition: deps.position() !== null };
}
