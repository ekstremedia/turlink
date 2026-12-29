// What the menu of a saved trip does (R41): a new name, a delete and the device's own GPX. The device may hold the trip, or the
// server, or both, and each is told in the order that loses nothing.
import type { ControllerDeps, ControllerState } from './controller-types';
import type { RecordCore } from './core';
import { discardWhere, queueDiscard } from './discards';
import { isoDay } from './format';
import type { Sync } from './sync';
import { GUEST, type Owner } from './types';

/** What the controller lends it. */
interface Host {
    state: ControllerState;
    deps: ControllerDeps;
    sync: Sync;
    ensureCore: () => Promise<RecordCore | null>;
    owner: () => Owner;
    /** Moves on when the page's owner does: an answer for the one that went changes nothing. */
    ownerVersion: () => number;
    confirmed: () => boolean;
    signedIn: () => boolean;
    /** The device's line of the trip is read again at the next look. */
    forgetTrack: (uuid: string) => void;
    /** The live position of a deleted trip is withdrawn: the notice of it stays until the server has said so. */
    rememberStop: (uuid: string, deadline: number | null, proven: boolean) => void;
    reloadTrips: () => Promise<void>;
    syncNow: () => Promise<void>;
}

export function createSavedTrips(host: Host) {
    const { state, deps, sync, ensureCore, owner, confirmed, signedIn } = host;
    const { forgetTrack, rememberStop, reloadTrips, syncNow } = host;

    /**
     * A saved trip's name changed (the trip menu's rename). The server is asked first, where it holds the trip; what the
     * device holds is then named too, as the person's own name, until the server has a later one (R16).
     */
    async function renameSaved(uuid: string, name: string): Promise<'ok' | 'invalid' | 'gone' | 'failed'> {
        const version = host.ownerVersion();
        const generation = deps.generation?.();
        const current = () => version === host.ownerVersion() && generation === deps.generation?.();
        // Finish can still be sending the previous name. Read what it settled before deciding where to rename.
        return sync.exclusive(async () => {
            const held = await deps.store.trip(uuid);
            if (!current() || (held && held.owner !== owner()) || held?.running) return 'failed';
            // A trip the device never sent (a guest's, or one still waiting) is only here: the name travels with the end later.
            if (confirmed() && (!held || held.created)) {
                const reply = await deps.api.rename(uuid, name);
                if (!current()) return 'failed';
                if (reply.status === 404) return 'gone';
                if (reply.status === 422) return 'invalid';
                if (reply.status !== 200) return 'failed';
                // Nothing would take the name of a sent trip to the server later.
            } else if (!held || held.endSent) return 'failed';
            if (held) {
                await deps.store.updateTrip(uuid, { typedName: name });
                await reloadTrips();
            }
            return 'ok';
        });
    }

    /**
     * A saved trip deleted by the person (the trip menu's delete): gone from this device at once, and from the account and
     * every device by the server's delete, which is kept like a discarded walk's (`discards.ts`) and sent until it is answered.
     */
    async function deleteSaved(uuid: string, onDevice?: boolean): Promise<void | false | 'storage' | 'changed'> {
        const version = host.ownerVersion();
        const generation = deps.generation?.();
        const mine = owner();
        const account = state.account;
        const valid = () =>
            state.account === account &&
            version === host.ownerVersion() &&
            generation === deps.generation?.() &&
            (mine === GUEST || signedIn()) &&
            owner() === mine;
        if (!valid()) return false;
        // The upload lock keeps an in-flight batch ahead of this decision. The store
        // rechecks its target and commits both sides of a saved delete together.
        const done = await sync
            .exclusive(async () => {
                const held = await deps.store.trip(uuid);
                if (!valid() || (held && held.owner !== mine) || held?.running) return false;
                if (onDevice !== undefined && onDevice !== !!held) return false;
                if (!held || discardWhere(held) === 'account' || held.publication) {
                    if (mine === GUEST) return false;
                    // The temporary store cannot rule out a device original or keep the delete across reloads.
                    if (deps.zonesAvailable === false) return 'storage' as const;
                    return queueDiscard(deps.store, mine, uuid, valid, undefined, held ? 'saved' : false);
                }
                // A concurrent first upload would also require a server delete.
                return (
                    (await deps.store.deleteTrip(
                        uuid,
                        (trip) =>
                            valid() &&
                            trip.owner === mine &&
                            !trip.running &&
                            discardWhere(trip) === 'device' &&
                            !trip.publication,
                    )) !== false
                );
            })
            .catch(() => 'storage' as const);
        if (done === 'storage') return done;
        if (!done) {
            // Refused although the viewer is still verified: the saved trip is not the one that was reviewed. What the
            // device holds now is read again, so that a new review starts from it.
            if (!valid()) return false;
            forgetTrack(uuid);
            await reloadTrips().catch(() => {});
            return 'changed';
        }
        // A later refusal or failed refresh cannot undo a durable deletion.
        if (version !== host.ownerVersion()) return;
        if (typeof done === 'object') rememberStop(uuid, done.withdrawalUntil, true);
        forgetTrack(uuid);
        state.trips = state.trips.filter((trip) => trip.uuid !== uuid);
        if (valid()) syncNow().catch(() => {});
    }

    async function exportTrip(uuid: string) {
        const version = host.ownerVersion();
        const trip = await deps.store.trip(uuid);
        const loaded = await ensureCore();
        if (!trip || !loaded || trip.owner !== owner() || version !== host.ownerVersion()) return;
        const name = isoDay(trip);
        const fixes = await deps.store.fixes(uuid);
        if (version !== host.ownerVersion()) return;
        const bytes = loaded.gpx(name, fixes);
        if (!bytes) {
            state.notes.exportFailed = true;
            return;
        }
        state.notes.exportFailed = false;
        deps.download(`turlink-${name}.gpx`, bytes);
    }

    return { renameSaved, deleteSaved, exportTrip };
}
