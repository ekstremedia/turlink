// The lines of My tracks that this device holds (R41): the owner's finished trips, without the fixes flagged hidden.
import type { ControllerState } from './controller-types';
import type { Store } from './store';
import { cutKey, trackLines, uncut } from './tracks';
import type { Owner } from './types';

/** My tracks draws at most this many of the owner's newest trips (`tracks()`). */
const TRACKS_MAX = 30;

/** What the controller lends it. */
interface Host {
    state: ControllerState;
    store: Store;
    owner: () => Owner;
    /** Moves on when the page's owner does: lines read for the one that went are dropped. */
    ownerVersion: () => number;
}

export function createDeviceTracks(host: Host) {
    /** The lines of each finished trip, read once: they change only when its ends are cut, here or in another tab. */
    const kept = new Map<string, { cut: string; lines: Array<Array<[number, number]>> }>();

    async function tracks() {
        // The newest few: a guest has three, an account's own as many as the device holds, and each is a read of the store.
        const version = host.ownerVersion();
        const shown = trackIds();
        // Deleting from a Map while iterating it is allowed: what is no longer shown is forgotten.
        for (const uuid of kept.keys()) if (!shown.includes(uuid)) kept.delete(uuid);
        const lines: Array<Array<[number, number]>> = [];
        for (const uuid of shown) {
            lines.push(...(await trackOf(uuid)));
            if (version !== host.ownerVersion()) return [];
        }
        return lines;
    }

    function trackIds() {
        return host.state.trips
            .filter((trip) => !trip.running)
            .slice(0, TRACKS_MAX)
            .map((trip) => trip.uuid);
    }

    async function trackOf(uuid: string) {
        const walk = host.state.trips.find((trip) => trip.uuid === uuid && trip.owner === host.owner());
        if (!walk) return [];
        const version = host.ownerVersion();
        const cut = cutKey(walk.cut);
        const known = kept.get(uuid);
        if (known?.cut === cut) return known.lines;
        const lines = trackLines(uncut(await host.store.fixes(uuid), walk.cut));
        if (version !== host.ownerVersion()) return [];
        kept.set(uuid, { cut, lines });
        return lines;
    }

    return {
        tracks,
        trackIds,
        trackOf,
        /** The next look reads the trip again; all of them without a `uuid`. */
        forget: (uuid?: string) => void (uuid === undefined ? kept.clear() : kept.delete(uuid)),
    };
}
