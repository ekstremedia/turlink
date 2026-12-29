// The hidden zones as the person makes them (R19 to R21): placed on the map, resized, removed, and cleaned out of what was sent.
// The rule of what a zone hides is `zones.ts`; this is what has to happen, and in which order, when one changes.
import { toRaw } from 'vue';
import { ZONES_EVENT } from '../weather/forget';
import type { Controller, ControllerDeps, ControllerState } from './controller-types';
import type { RecordCore } from './core';
import { cleanZone, cutUnsent } from './library';
import type { Recorder } from './recorder';
import type { Sync } from './sync';
import type { Owner, Zone } from './types';
import { clampRadius, newZone } from './zones';

/** What the controller lends it. */
interface Host {
    state: ControllerState;
    deps: ControllerDeps;
    recorder: Recorder;
    sync: Sync;
    ensureCore: () => Promise<RecordCore | null>;
    /** The core's ruler; it throws while the core is not loaded. */
    distance: RecordCore['distance'];
    owner: () => Owner;
    /** Moves on when the page's owner does: what was begun for the one that went is dropped. */
    ownerVersion: () => number;
    confirmed: () => boolean;
    reloadTrips: () => Promise<void>;
}

export function createHiddenZones(host: Host) {
    const { state, deps, recorder, sync, ensureCore, distance, confirmed, reloadTrips } = host;

    async function reloadZones() {
        window.dispatchEvent(new Event(ZONES_EVENT));
        state.zones = await deps.store.zones();
    }

    /**
     * A hidden zone made or resized reaches what is queued and not yet sent, for every owner on this browser (R21). The zone is
     * saved first, so that the fixes from now on are cut by it; the fix being written finishes, the upload is held off, and then
     * the queue is cut. The core must be there for the ruler: without it no zone is made.
     */
    async function saveZone(zone: Zone): Promise<boolean> {
        if (deps.zonesAvailable === false || !(await ensureCore())) return false;
        await deps.store.putZone(zone);
        await reloadZones();
        // The other tabs read the zones again now, and a tab that is recording cuts its fixes by this one from here on.
        deps.announceZones?.();
        await recorder.idle();
        await sync.zonesChanged();
        await sync.exclusive(() => cutUnsent(deps.store, zone, distance));
        await reloadTrips();
        return true;
    }

    // Read from the store every time: the page's list may not be read yet, or another tab changed the zones.
    async function zonesNow(): Promise<readonly Zone[] | null> {
        if (deps.zonesAvailable === false) return null;
        return deps.store.zones().catch(() => null);
    }

    function startPlacing() {
        state.panel = 'none';
        state.placing = { radius: 300 };
    }

    function setPlacingRadius(radius: number) {
        if (state.placing) state.placing = { radius: clampRadius(radius) };
    }

    function cancelPlacing() {
        state.placing = null;
        state.panel = 'settings';
    }

    async function confirmPlacing(place: { lat: number; lon: number }) {
        if (!state.placing) return undefined;
        const zone = await addZone({ ...place, radius: state.placing.radius });
        state.placing = null;
        state.panel = 'settings';
        return zone;
    }

    async function addZone({ lat, lon, radius, name }: Parameters<Controller['addZone']>[0]) {
        const id = Math.max(0, ...state.zones.map((zone) => zone.id)) + 1;
        const zone = newZone({ id, lat, lon, radius, name, random: deps.random });
        return (await saveZone(zone)) ? zone : undefined;
    }

    async function resizeZone(id: number, radius: number) {
        const found = state.zones.find((one) => one.id === id);
        if (!found) return undefined;
        // The store clones what it is given, and a reactive proxy cannot be cloned (IndexedDB refuses it): the plain record.
        // The shift is a fraction of the radius, so the cut circle follows the new size with the same bearing (R20).
        const resized: Zone = { ...toRaw(found), radius: clampRadius(radius) };
        return (await saveZone(resized)) ? resized : undefined;
    }

    async function removeZone(id: number) {
        if (deps.zonesAvailable === false) return;
        await deps.store.deleteZone(id);
        await reloadZones();
        deps.announceZones?.();
        await sync.zonesChanged();
    }

    /** Another tab changed the zones. */
    async function zonesChanged() {
        try {
            await reloadZones();
        } finally {
            await sync.zonesChanged();
        }
        await reloadTrips();
    }

    /**
     * "Remove this area from trips already uploaded", one zone at a time. Its waits for the server are outside the upload's lock,
     * so a walk in progress is sent meanwhile.
     */
    async function removeFromServer(id: number) {
        const zone = state.zones.find((one) => one.id === id);
        if (!zone || state.cleaning) return;
        state.notes.cleaned = null;
        state.cleaning = { id, looked: 0, total: 0 };
        // The state's own object: the next account can begin a run while this one is still in a wait.
        const run = state.cleaning;
        try {
            await clean(zone, run);
        } finally {
            if (state.cleaning === run) state.cleaning = null;
        }
    }

    async function clean(zone: Zone, run: NonNullable<ControllerState['cleaning']>) {
        const version = host.ownerVersion();
        const current = () => state.cleaning === run && version === host.ownerVersion() && confirmed();
        const before = JSON.stringify(zone);
        let changed = false;
        /** What is deleted does not come back: nothing more goes for a zone the person has removed or resized since. */
        const wanted = (zones: readonly Zone[] = state.zones) => {
            changed ||= !zones.some((one) => JSON.stringify(one) === before);
            return !changed && current();
        };
        if (!(await ensureCore()) || !current()) return;
        const remove = (uuid: string, ranges: string) =>
            sync.exclusive(async () => {
                // The stored zones too: a page that slept was not told what another tab did to them.
                const [trip, zones] = await Promise.all([deps.store.trip(uuid), deps.store.zones()]);
                if (!wanted(zones) || !wanted()) return { status: 401 };
                const reply = await deps.api.deletePoints(uuid, ranges, !!trip?.device);
                const revision = reply.body?.revision;
                if (current() && trip?.device && reply.status === 200 && typeof revision === 'string') {
                    // A verified deletion changes the revision without adding or renumbering fixes.
                    // Never promote an ambiguous prefix or a different writer's acknowledgement.
                    await deps.store.updateTrip(uuid, (held) => {
                        const device = held.device;
                        return device?.generation &&
                            device.revision &&
                            held.owner === host.owner() &&
                            held.maybeSentTo === undefined &&
                            device.generation === reply.body?.generation &&
                            device.revision === reply.body?.previous_revision &&
                            device.confirmed === held.nextSeq &&
                            held.nextSeq === reply.body?.next_seq
                            ? { device: { ...device, revision } }
                            : {};
                    });
                }
                return reply;
            });
        const result = await cleanZone(deps.api, zone, distance, {
            current: wanted,
            // The device failed: the run stops there and says how far it came, as for the server.
            remove: (uuid, ranges) => remove(uuid, ranges).catch(() => ({ status: 0 })),
            sleep: (ms) => deps.sleep(ms),
            progress: (looked, total) => Object.assign(run, { looked, total }),
        });
        if (!current()) return;
        state.notes.cleaned = {
            count: result.cleaned,
            looked: result.trips,
            total: result.total,
            stopped: result.stopped && changed ? 'changed' : result.stopped,
        };
    }

    return {
        reloadZones,
        zonesNow,
        startPlacing,
        setPlacingRadius,
        cancelPlacing,
        confirmPlacing,
        addZone,
        resizeZone,
        removeZone,
        zonesChanged,
        removeFromServer,
    };
}
