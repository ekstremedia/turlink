// Read-only imports from the recorder. The picker loads this module only after confirming the viewer.
import { accountGeneration } from '../account';
import type { RecordCore } from '../record/core';
import { trackLines } from '../record/tracks';
import { accountOwner, GUEST, type Fix, type Owner, type TripRecord } from '../record/types';
import { insideAnyZone } from '../record/zones';
import type { Lines } from '../trips/api';

/** The list needs only the summary. The selected walk alone reads its line or produces a GPX file. */
export interface DeviceWalk {
    uuid: string;
    name: string | null;
    startedAtMs: number;
    utcOffsetS: number;
    distanceM: number | null;
    preview(): Promise<Lines>;
    file(name: string): Promise<File>;
}

// The recorder's idbStore creates its database on first use. A visitor to /rediger-kart might never have recorded.
async function hasRecordings(factory: IDBFactory) {
    const name = 'turlink-record';
    try {
        if (factory.databases) return (await factory.databases()).some((item) => item.name === name);
    } catch {
        // Older or restricted browsers may allow individual reads only.
    }
    return new Promise<boolean>((resolve) => {
        const request = factory.open(name);
        request.onupgradeneeded = () => request.transaction?.abort();
        request.onerror = request.onblocked = () => resolve(false);
        request.onsuccess = () => {
            request.result.close();
            resolve(true);
        };
    });
}

// A PUT without a reply can still have reached the account. Never revive its original as a second local walk.
function deviceOnly(trip: TripRecord, owner: Owner) {
    return (
        trip.owner === owner &&
        !trip.running &&
        Number.isFinite(trip.endedAtMs) &&
        trip.nextN > 0 &&
        !trip.created &&
        !trip.putSent &&
        !trip.endSent &&
        !trip.nextSeq &&
        !trip.maybeSentTo &&
        !trip.cut &&
        !trip.pendingDeletes.length &&
        trip.failed !== 'gone'
    );
}

const loadCore = async () => (await import('../record/core')).recordCore();

/** Finished walks of the confirmed viewer. Only an explicit guest response supplies null. */
export async function deviceWalks(id: number | null): Promise<DeviceWalk[]> {
    if (id !== null && (!Number.isSafeInteger(id) || id < 1)) return [];
    const generation = accountGeneration();
    const owner = id === null ? GUEST : accountOwner(id);
    const factory = globalThis.indexedDB;
    if (!factory || !(await hasRecordings(factory))) return [];
    const [{ idbStore }, { pendingDiscards }] = await Promise.all([
        import('../record/store'),
        import('../record/discards'),
    ]);
    const store = await idbStore(factory);
    const [trips, discarded] = await Promise.all([store.trips(owner), pendingDiscards(store, owner)]);
    const gone = new Set(discarded);
    const eligible = trips.filter((trip) => deviceOnly(trip, owner) && !gone.has(trip.uuid));
    const sizes = await Promise.all(eligible.map((trip) => store.queueLength(trip.uuid)));
    if (generation !== accountGeneration()) return [];

    async function check(uuid: string) {
        const [trip, removed] = await Promise.all([store.trip(uuid), pendingDiscards(store, owner)]);
        if (!trip || !deviceOnly(trip, owner) || removed.includes(uuid) || generation !== accountGeneration())
            throw new Error('recording changed');
        return trip;
    }

    async function visible(uuid: string, core?: RecordCore): Promise<Fix[]> {
        const current = await check(uuid);
        // The queue already excludes hidden fixes. Never fall back to originals, even after a failed upload.
        const entries = await store.queueRange(uuid, 0, current.nextN);
        let [zones] = await Promise.all([store.zones(), check(uuid)]);
        if (zones.length && !core) {
            // Loading the ruler may take a while. A new zone or sign-out in another tab must take effect.
            core = await loadCore();
            [zones] = await Promise.all([store.zones(), check(uuid)]);
        }
        const fixes: Fix[] = [];
        for (const { n, point } of entries) {
            if (core && insideAnyZone(zones, point, core.distance)) continue;
            const previous = fixes.at(-1);
            const gap = !!previous && (point.new_segment === true || n !== previous.n + 1);
            fixes.push({ n, ...point, hidden: false, gap });
        }
        return fixes;
    }

    return eligible.flatMap((trip, index) => {
        if (!sizes[index]) return [];
        const { uuid, startedAtMs, utcOffsetS } = trip;
        return [
            {
                uuid,
                startedAtMs,
                utcOffsetS,
                name: trip.typedName ?? trip.name ?? null,
                // The recorder's total includes private stretches. Do not label the visible line with that distance.
                distanceM: sizes[index] === trip.nextN ? trip.distanceM : null,
                preview: async () => trackLines(await visible(uuid)),
                async file(name: string) {
                    const core = await loadCore();
                    const fixes = await visible(uuid, core);
                    const bytes = fixes.length && core.gpx(name, fixes);
                    if (!bytes) throw new Error('no visible recording');
                    return new File([bytes as BlobPart], name + '.gpx', { type: 'application/gpx+xml' });
                },
            },
        ];
    });
}
