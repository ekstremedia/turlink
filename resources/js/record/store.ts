// What a walk leaves on this device, in the browser's own IndexedDB (R11: local first). Five kinds of record:
//
//   * `trips`: one per walk, with whose it is (`Owner`: a guest, or an account by number) and how far the upload has got;
//   * `fixes`: the ORIGINALS, every fix the GPS gave, hidden-zone ones included, key `[trip, n]`. Only the device's own export
//     and the screen's line read them; the upload never does (R19);
//   * `queue`: the same fixes AFTER the hidden zones cut them, key `[trip, q]`, in the order they will be numbered 0, 1, 2 …
//     for the server. An entry's `seq` is its position in the queue: dropping a point renumbers the rest by itself;
//   * `zones`: the hidden zones, with their random shifts. They exist nowhere else and are never sent;
//   * `meta`: small answers the device keeps (the settings, "asked once" flags, the last `server_time` of the trip list).
//
// Two stores with one interface: `idbStore` over the browser's IndexedDB, and `memoryStore`, which the recorder's and the
// sync's tests use (and the page falls back to when the browser refuses storage, so a walk can still be recorded and
// exported in that session; it is then lost with the page, and the screen says so). `tests/unit/record-store.test.ts` runs
// every case against both, the IndexedDB one over `fake-indexeddb`, so that they cannot drift apart. Everything a person
// owns is kept under their `Owner`, and a read for one owner never returns another's (R23: "invisible to a guest or
// another account").
import { revokeLive, stillPermitted, uploadDecision, uploadsAllowed } from './browser';
import { editPrivacy } from './dispatch';
import type { Publication } from './publication';
import { clearAccountUpdates } from './update-retry';
import { checkedCut } from './zones';
import type { Fix, Owner, QueueEntry, TripRecord, UploadMode, Zone } from './types';

/** True requires a local walk, false an absent one. Saved and empty walks are removed in the transaction. */
export type DiscardTarget = boolean | 'saved' | 'empty';

/** A committed saved deletion carries the exact Stop deadline if the remote walk was shared. */
export type DiscardResult = boolean | { withdrawalUntil: number | null };

/** The records of this device. Every method resolves when the write is durable (the transaction is complete). */
export interface Store {
    /** Run the synchronous start inside the device snapshot transaction, if available. */
    atDispatch?<T>(key: string, start: () => T, live?: TripRecord): Promise<T | undefined>;
    /** The owner's walks, the newest first. Another owner's are not there. */
    trips(owner: Owner): Promise<TripRecord[]>;
    /** Every walk of every owner: only the zone cut, which reaches every walk on the browser, reads it. */
    allTrips(): Promise<TripRecord[]>;
    trip(uuid: string): Promise<TripRecord | undefined>;
    putTrip(trip: TripRecord): Promise<void>;
    /**
     * Changes some fields of a walk's record in one step: the record is read, `patch` applied and written back without anything
     * else getting between (one IndexedDB transaction). The recorder, the sync and the zone cut each own different fields of
     * the same record, and a read-then-write of the whole record by one of them could write the others' old values back.
     * `patch` is the fields, or a function of the record as it is now (it must not wait). Nothing is written, and `undefined`
     * is the answer, when the walk is gone or the supplied privacy snapshot has changed. A checkpoint compares
     * the zones and saves its deletions in the same transaction.
     */
    updateTrip(
        uuid: string,
        patch: Partial<TripRecord> | ((trip: TripRecord) => Partial<TripRecord>),
        privacyKey?: string,
    ): Promise<TripRecord | undefined>;
    /** A saved delete checks the current walk and session in the same transaction as its originals and queue. */
    deleteTrip(uuid: string, current?: (trip: TripRecord) => boolean): Promise<void | false>;
    appendFix(uuid: string, fix: Fix): Promise<void>;
    /** Every original of the walk in the order it was taken. */
    fixes(uuid: string): Promise<Fix[]>;
    /** Takes away the originals after number `n` (the stretch of standing still, R14). */
    dropFixesAfter(uuid: string, n: number): Promise<void>;
    queueAppend(uuid: string, entry: QueueEntry): Promise<void>;
    /** `limit` entries from position `from` (an entry's `seq`). */
    queueRange(uuid: string, from: number, limit: number): Promise<QueueEntry[]>;
    queueLength(uuid: string): Promise<number>;
    /** The last entry of the queue, or `undefined`: read from the end, never by walking the whole queue. */
    queueLast(uuid: string): Promise<QueueEntry | undefined>;
    /** Takes away the entries at these positions: the rest close up, which is the renumbering. */
    queueRemove(uuid: string, positions: number[]): Promise<void>;
    /**
     * Takes away, from position `from` on, every entry `doomed` says yes to (a hidden zone added after they were queued), in
     * one step so that no point is queued between the reading and the removal. The first entry kept after a removed run says
     * `new_segment` (the server learns a break and nothing else), unless nothing stands before it. Says how many went.
     */
    queueCut(uuid: string, from: number, doomed: (entry: QueueEntry) => boolean): Promise<number>;
    /**
     * Takes away every entry that came from an original after number `n`; says where the first of them stood and how many went.
     */
    queueDropAfter(uuid: string, n: number): Promise<{ first: number; removed: number }>;
    /** Takes the whole queue away: the walk is sent and ended. */
    queuePurge(uuid: string): Promise<void>;
    /** Move a walk with its originals and queue (R24). A missing walk or a pending stop keeps the old UUID. */
    rekey(from: string, to: string): Promise<boolean>;
    zones(): Promise<Zone[]>;
    putZone(zone: Zone): Promise<void>;
    deleteZone(id: number): Promise<void>;
    meta<T>(key: string): Promise<T | undefined>;
    putMeta(key: string, value: unknown): Promise<void>;
    /** Read the target and both queue records atomically, rechecking consent immediately before commit. */
    enqueueDiscard(
        owner: Owner,
        uuid: string,
        current: () => boolean,
        deadline?: number | null,
        target?: DiscardTarget,
    ): Promise<DiscardResult>;
    /** With `seen`, only while that is still the answer: read and deleted in one step. */
    deleteMeta(key: string, seen?: string): Promise<void>;
    /** Acknowledgment reads and updates the owner's queue and deadlines in the same transaction as each other. */
    settleDiscard(owner: Owner, uuid: string): Promise<void>;
    /** Reschedule this exact conditional withdrawal or retire it after acknowledgment or expiry. */
    settleStop(owner: Owner, uuid: string, target: RetainedStop, retryAt?: number): Promise<void>;
    /** Everything this device holds for an owner: walks, originals, queues, and the owner's own meta (`<key>:<owner>`). */
    removeOwner(owner: Owner): Promise<void>;
    /** Erase walks, credentials, zones and settings. Outstanding remote deletes and Stops survive. */
    removeAll(): Promise<void>;
}

/** The meta key of an owner's value: `lastList:a42`. `removeOwner` removes these. */
export const ownerKey = (name: string, owner: Owner) => `${name}:${owner}`;

// A failed device write cannot shorten the server's Retry-After for the open page.
const failedCooldowns = new WeakMap<Store, Map<string, number>>();

/** Include deadlines that could not be persisted while this device was read-only. */
export async function cooldown(store: Store, key: string) {
    const stored = await store.meta<number>(key);
    return Math.max(stored ?? 0, failedCooldowns.get(store)?.get(key) ?? 0);
}

// How often this page began to erase an owner. An ordinary account switch leaves it alone.
const erasures = new Map<Owner, number>();
/** Taken before a request goes, so that its late refusal can be told from one of an account that is still there. */
export const erased = (owner: Owner) => erasures.get(owner) ?? 0;
const beginErasure = (owner: Owner) => void erasures.set(owner, erased(owner) + 1);

/** Preserve a refusal even when the storage transaction itself fails, but never for an owner erased `since` the request. */
export async function rememberCooldown(store: Store, name: string, owner: Owner, until: number, since: number) {
    const key = ownerKey(name, owner);
    if (erased(owner) !== since) return;
    try {
        await store.putMeta(key, until);
        failedCooldowns.get(store)?.delete(key);
    } catch {
        if (erased(owner) !== since) return;
        const pending = failedCooldowns.get(store) ?? new Map<string, number>();
        pending.set(key, until);
        failedCooldowns.set(store, pending);
    }
}

/**
 * The name of the entries that outlive `removeAll`: the trips an account's person discarded and the server has not yet been told
 * of (`discards.ts`). The queue and its withdrawal deadlines belong to the confirmed account only. "Remove everything from this
 * device" is about what the device holds of walks, and must not turn a discard that is still on its way into a trip that stays.
 * `removeOwner` still takes them: a deleted account has nothing left to delete.
 */
export const DISCARDS = 'discards';
/** The owner’s pending deadlines accompany the old queue of UUID strings. */
export const discardNoticesKey = (owner: Owner) => ownerKey(DISCARDS + ':withdrawals', owner);

function enqueue(
    owner: Owner,
    uuid: string,
    current: () => boolean,
    deadline: number | null | undefined,
    target: DiscardTarget | undefined,
    trip: TripRecord | undefined,
    queue: string[] = [],
    deadlines: Map<string, number | null> = new Map(),
    put: (key: string, value: unknown) => void,
) {
    if ((trip && trip.owner !== owner) || (typeof target === 'boolean' && target !== !!trip)) return false;
    if (target === 'saved' || target === 'empty') {
        if (!trip || trip.running !== (target === 'empty')) return false;
        if (target === 'empty' && (trip.nextN || trip.nextSeq || trip.maybeSentTo)) return false;
        // The recording tab's copy may predate a PUT that prepared a link while waiting for GPS.
        if (owner === 'guest' || !(trip.created || trip.putSent || trip.publication))
            return target === 'empty' && current();
        deadline = trip.publication && withdrawalDeadline(trip.publication);
    }
    if (!current()) return false;
    if (!queue.includes(uuid)) put(ownerKey(DISCARDS, owner), [...queue, uuid]);
    if (deadline !== undefined && !deadlines.has(uuid)) {
        deadlines.set(uuid, deadline);
        put(discardNoticesKey(owner), deadlines);
    }
    const withdrawalUntil = deadlines.get(uuid);
    return target === 'saved' && withdrawalUntil !== undefined ? { withdrawalUntil } : true;
}

// Never carry a queue read across owner deletion. Both stores invoke this
// synchronously while they exclusively own the same metadata as removeOwner.
function settle(
    owner: Owner,
    uuid: string,
    queue: string[] | undefined,
    deadlines: Map<string, number | null> | undefined,
    put: (key: string, value: unknown) => void,
    drop: (key: string) => void,
) {
    if (!queue?.includes(uuid)) return;
    const key = ownerKey(DISCARDS, owner);
    const notices = discardNoticesKey(owner);
    const left = queue.filter((one) => one !== uuid);
    if (!left.length) {
        drop(key);
        drop(notices);
        return;
    }
    put(key, left);
    if (deadlines?.delete(uuid)) {
        if (deadlines.size) put(notices, deadlines);
        else drop(notices);
    }
}
const keptByRemoveAll = (key: unknown) =>
    typeof key === 'string' &&
    (key.startsWith(`${DISCARDS}:`) || key.startsWith('live-retry:') || key.startsWith('points-retry:'));

function clearDeletedOwner(store: Store, owner: Owner) {
    for (const key of failedCooldowns.get(store)?.keys() ?? []) {
        if (key.endsWith(':' + owner)) failedCooldowns.get(store)?.delete(key);
    }
    if (!/^a[1-9][0-9]*$/.test(owner)) return;
    const id = Number(owner.slice(1));
    if (!Number.isSafeInteger(id)) return;
    // A refused cleanup is retried for this proven owner. Still erase every
    // other accessible store before reporting that failure.
    let failed: unknown;
    try {
        clearAccountUpdates(id);
    } catch (error) {
        failed = error;
    }
    if (typeof localStorage === 'undefined') {
        if (failed) throw failed;
        return;
    }
    const prefix = 'turlink-stop-notices-' + id;
    localStorage.removeItem(prefix);
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const key = localStorage.key(i);
        if (key?.startsWith(prefix + ':')) localStorage.removeItem(key);
    }
    if (failed) throw failed;
}

/** Recovery and rekey check the same owner-scoped marker before treating a walk as running. */
export const pendingStopKey = (trip: TripRecord) => ownerKey('stop-' + trip.uuid, trip.owner);

/** A separate grant can still be deleted when quota prevents replacing the trip. */
export const permitKey = (uuid: string) => 'live-permit-' + uuid;

const STOP_PREFIX = 'turlink-stop-';
/** The last resort when IndexedDB cannot record an interrupted walk's end. */
export const stopKey = (uuid: string) => STOP_PREFIX + uuid;

// Capture these before joining the Web Lock. A queued confirmation can start
// after Stop has already completed and removed its pending marker.
const consentKey = (uuid?: string) => (uuid ? stopKey(uuid) + ':consent' : STOP_PREFIX + 'upload-mode');
const UPLOAD_DECISION = 'upload-decision';

/** Start the shared write before joining the upload lock. A rapid return to Live
 * changes the version again and cannot restore a cancelled decision. */
export function recordUploadMode(store: Store, mode: UploadMode, remember?: (version: string | null) => void) {
    const cancelled = mode === 'live' ? undefined : cancelConsent();
    return uploadDecision(mode !== 'live', !!store.atDispatch, async () => {
        const version = crypto.randomUUID();
        try {
            await store.putMeta(UPLOAD_DECISION, { mode, version });
        } catch (error) {
            // Read the superseded version before releasing the edit lock. Missing is distinct from unreadable.
            if (remember) remember((await store.meta<{ version: string }>(UPLOAD_DECISION))?.version ?? null);
            throw error;
        }
        remember?.(version);
    }).finally(() => cancelled);
}

/** Web Storage and IndexedDB are independent. A restriction in either wins. */
export async function deviceUpload(store: Store): Promise<{ mode: UploadMode; version?: string }> {
    if (!(await uploadsAllowed())) return { mode: 'never' };
    return (await store.meta<{ mode: UploadMode; version: string }>(UPLOAD_DECISION)) ?? { mode: 'live' };
}

/** A preference edit cancels a walk exception immediately, even while the durable write is waiting.
 * Stopping an audience changes only its own key. Saving the walk still needs to send its end. */
export function uploadFence() {
    try {
        return localStorage.getItem(consentKey());
    } catch {
        return undefined;
    }
}

/** Check the same walk at each device read and again synchronously at dispatch. Older installations
 * have no recorded revision. A versionless Never, however, means that the browser lost its permit. */
export function uploadsOnce(
    trip: Pick<TripRecord, 'uuid' | 'owner' | 'uploadOnce'>,
    mode: UploadMode,
    device?: Awaited<ReturnType<typeof deviceUpload>>,
): boolean {
    const once = trip.uploadOnce;
    return !!(
        once &&
        once.uuid === trip.uuid &&
        once.owner === trip.owner &&
        once.mode === mode &&
        once.fence !== undefined &&
        once.fence === uploadFence() &&
        (!device ||
            (once.version === device.version && (device.version ? device.mode === mode : device.mode === 'live')))
    );
}

/** A mode change cancels every prior confirmation. An explicit Stop targets one walk. */
export function cancelConsent(uuid?: string) {
    const value = crypto.randomUUID();
    try {
        localStorage.setItem(consentKey(uuid), value);
    } catch {
        // IndexedDB records the same decision independently in every tab.
    }
    return revokeLive(uuid);
}

/** Local only. Without reliable cross-tab cancellation a new grant is unsafe. */
export function consentVersion(uuid: string) {
    try {
        return JSON.stringify([localStorage.getItem(consentKey()), localStorage.getItem(consentKey(uuid))]);
    } catch {
        return undefined;
    }
}

/** A dispatched renewal can consume one existing 60s lease before it establishes one more. */
export const MAX_WITHDRAWAL_MS = 120_000;

/** A new consent in flight has no proven start time. Only positive reconciliation may clear it. */
export function withdrawalDeadline(publication: NonNullable<TripRecord['publication']>) {
    if (publication.withdrawalUntil !== undefined) return publication.withdrawalUntil;
    if (publication.preparing || publication.priorEpoch !== undefined) return null;
    return Date.now() + MAX_WITHDRAWAL_MS;
}

/** The only publication data needed to withdraw after erasing the walk. */
export type RetainedStop = Pick<
    Publication,
    'epoch' | 'generation' | 'priorEpoch' | 'priorConsent' | 'confirmation'
> & { withdrawalUntil: number | null; retryAt?: number };
type Stops = Map<string, RetainedStop>;
const stopsKey = (owner: Owner) => ownerKey(DISCARDS + ':stops', owner);

/** Device erasure drops GPS, credentials and permissions, leaving only conditional Stop targets. */
export async function retainedStops(store: Store, owner: Owner) {
    return await store.meta<Stops>(stopsKey(owner));
}
function retainStops(trips: Iterable<TripRecord>) {
    const byOwner = new Map<Owner, Stops>();
    for (const { owner, uuid, publication } of trips) {
        if (!publication || owner === 'guest') continue;
        const { generation, epoch, priorEpoch, priorConsent, confirmation } = publication;
        const withdrawalUntil = withdrawalDeadline(publication);
        const stops = byOwner.get(owner) ?? new Map<string, RetainedStop>();
        stops.set(uuid, {
            generation,
            epoch,
            withdrawalUntil,
            ...(priorEpoch !== undefined ? { priorEpoch, priorConsent, confirmation } : {}),
        });
        byOwner.set(owner, stops);
    }
    return byOwner;
}
function settleStop(stops: Stops | undefined, uuid: string, target: RetainedStop, retryAt?: number) {
    const current = stops?.get(uuid);
    if (
        !current ||
        current.epoch !== target.epoch ||
        current.generation !== target.generation ||
        current.confirmation !== target.confirmation
    )
        return false;
    if (retryAt === undefined) return stops!.delete(uuid);
    current.retryAt = Math.max(current.retryAt ?? 0, retryAt);
    return true;
}

const withdrawing = new Set<string>();
const withdrawalKey = (uuid: string) => stopKey(uuid) + ':sharing';

/** Fence dispatch synchronously. A failed trip write leaves the browser fallback
 * in force across reloads and an in-memory fence if both device stores refused.
 * `lapsed` is a share that ends without the person's Stop: a walk still being recorded remembers it, to say so. */
export async function fenceWithdrawal(store: Store, uuid: string, owner: Owner, epoch?: number, lapsed = false) {
    withdrawing.add(uuid);
    try {
        localStorage.setItem(withdrawalKey(uuid), '1');
    } catch {
        /* Keep the memory fence. */
    }
    let held: TripRecord | undefined;
    try {
        // IndexedDB is shared even if localStorage writes fail. Rotate the guard
        // in the same transaction as the stop, including before the first offer.
        const cancelledConsent = crypto.randomUUID();
        held = await store.updateTrip(uuid, (trip) => {
            if (trip.owner !== owner || (epoch !== undefined && trip.publication?.epoch !== epoch)) return {};
            return trip.publication
                ? {
                      cancelledConsent,
                      ...(!lapsed
                          ? { sharingEnded: undefined }
                          : trip.running && !trip.publication.stopping
                            ? { sharingEnded: true as const }
                            : {}),
                      publication: {
                          ...trip.publication,
                          stopping: true,
                          preparing: false,
                          withdrawalUntil: withdrawalDeadline(trip.publication),
                      },
                  }
                : { cancelledConsent };
        });
        if (held?.cancelledConsent === cancelledConsent) clearWithdrawal(uuid);
    } catch {
        held = await store.trip(uuid);
    }
    if (held?.owner === owner && held.publication && (epoch === undefined || held.publication.epoch === epoch))
        // Another tab may have retired this publication meanwhile and shared again: that permit is not this Stop's.
        await store.deleteMeta(permitKey(uuid), held.publication.permit).catch(() => {
            // With no writable storage, no tab may renew the lease.
        });
    return held;
}

/** The durable trip has taken over, or its publication has been retired. */
export function clearWithdrawal(uuid: string) {
    withdrawing.delete(uuid);
    try {
        localStorage.removeItem(withdrawalKey(uuid));
    } catch {
        /* Storage remains unavailable. */
    }
}

/** Under the upload lock, a crash before writing a first Stop can leave just
 * the fallback marker. Persist its cancellation before ordinary GPS resumes. */
export async function recoverWithdrawal(store: Store, trip: TripRecord) {
    if (trip.publication || !trip.running) return;
    try {
        if (withdrawing.has(trip.uuid) || localStorage.getItem(withdrawalKey(trip.uuid)) === '1')
            await fenceWithdrawal(store, trip.uuid, trip.owner);
    } catch {
        // interrupted() keeps dispatch closed until storage recovers.
    }
}

/** Neither a pending interruption nor an uncommitted withdrawal can publish another fix. */
export async function interrupted(store: Store, trip: TripRecord) {
    if (!trip.running) return false;
    try {
        return (
            (await store.meta(pendingStopKey(trip))) !== undefined ||
            (!!trip.publication &&
                (!trip.publication.permit ||
                    (await store.meta(permitKey(trip.uuid))) !== trip.publication.permit ||
                    (await store.meta<string[]>(ownerKey(DISCARDS, trip.owner)))?.includes(trip.uuid) === true)) ||
            withdrawing.has(trip.uuid) ||
            localStorage.getItem(stopKey(trip.uuid)) === '1' ||
            localStorage.getItem(withdrawalKey(trip.uuid)) === '1'
        );
    } catch {
        return true;
    }
}

/** Remove the browser fallback only after the device transaction committed. With no UUID, erase all such markers. */
export function clearStop(uuid?: string) {
    try {
        if (uuid !== undefined) {
            clearWithdrawal(uuid);
            localStorage.removeItem(consentKey(uuid));
            return localStorage.removeItem(stopKey(uuid));
        }
        withdrawing.clear();
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const key = localStorage.key(i);
            if (key?.startsWith(STOP_PREFIX) && !key.startsWith(STOP_PREFIX + 'notices-')) localStorage.removeItem(key);
        }
    } catch {
        /* No running walk remains, even if localStorage is unavailable. */
    }
}

/** The entry as it is sent after a stretch before it was cut: it begins a new segment. */
// A rejected tail has no successor until the next append. Its original fix number still leaves a gap.
const afterRemoval = (last: QueueEntry | undefined, entry: QueueEntry) =>
    last && last.n + 1 < entry.n ? withBreak(entry) : entry;
const withBreak = (entry: QueueEntry): QueueEntry => ({ ...entry, point: { ...entry.point, new_segment: true } });

// ---------------------------------------------------------------------------------------------------------------------
// In memory

/** Changes atomically with every device zone edit, even if the tab signal is lost. */
export const ZONE_REVISION = 'zone-revision';

function snapshotKey(revision: string | undefined, zones: Zone[], upload?: { mode: UploadMode; version?: string }) {
    return JSON.stringify([revision, zones, upload?.version, upload?.mode ?? 'live']);
}

/** Capture the gate and comparison together. Older tabs can still edit the zones
 * without changing the revision. Only a digest is kept with consent. */
export async function zoneSnapshot(store: Store) {
    const [revision, zones, upload] = await Promise.all([
        store.meta<string>(ZONE_REVISION),
        store.zones(),
        deviceUpload(store),
    ]);
    // Treat a damaged zone like a failed read. Preserve the queue and suspend live publication until repaired.
    if (!zones.every(checkedCut)) throw new Error('Invalid hidden zone');
    return { zones, upload, key: snapshotKey(revision, zones, upload) };
}

// Stop can commit after the last Web Lock query, even with localStorage disabled.
// A preparing confirmation is deliberately marked stopping until its receipt arrives.
function sameConsent(expected: TripRecord, current: TripRecord | undefined, permit: unknown) {
    const grant = expected.publication;
    const now = current?.publication;
    return !!(
        grant &&
        now &&
        current?.running &&
        current.owner === expected.owner &&
        current.cancelledConsent === expected.cancelledConsent &&
        grant.permit &&
        grant.permit === permit &&
        now.permit === permit &&
        now.authority === grant.authority &&
        now.generation === grant.generation &&
        now.epoch === grant.epoch &&
        now.confirmation === grant.confirmation &&
        now.fence === grant.fence &&
        now.zones === grant.zones &&
        now.preparing === grant.preparing &&
        (grant.preparing ? now.stopping && !!now.confirmation : !now.stopping)
    );
}

/** A store that keeps everything in the page. */
export function memoryStore(): Store {
    let trips = new Map<string, TripRecord>();
    let fixes = new Map<string, Fix[]>();
    let queues = new Map<string, QueueEntry[]>();
    let zones = new Map<number, Zone>();
    let meta = new Map<string, unknown>();
    // A record is stored as a copy, as IndexedDB would: a caller that edits what it read changes nothing until it writes.
    const copy = <T>(value: T): T => structuredClone(value);

    function deleteWalk(uuid: string) {
        trips.delete(uuid);
        meta.delete(permitKey(uuid));
        fixes.delete(uuid);
        queues.delete(uuid);
        clearStop(uuid);
    }

    const store: Store = {
        async trips(owner) {
            return [...trips.values()]
                .filter((trip) => trip.owner === owner)
                .sort((a, b) => b.startedAtMs - a.startedAtMs)
                .map(copy);
        },
        async allTrips() {
            return [...trips.values()].map(copy);
        },
        async trip(uuid) {
            const found = trips.get(uuid);
            return found && copy(found);
        },
        async putTrip(trip) {
            trips.set(trip.uuid, copy(trip));
        },
        async updateTrip(uuid, patch, privacyKey) {
            if (privacyKey !== undefined) {
                const current = snapshotKey(
                    meta.get(ZONE_REVISION) as string | undefined,
                    [...zones.values()].sort((a, b) => a.id - b.id),
                    meta.get(UPLOAD_DECISION) as Awaited<ReturnType<typeof deviceUpload>> | undefined,
                );
                if (current !== privacyKey) return;
            }
            const found = trips.get(uuid);
            if (!found) return undefined;
            const next: TripRecord = { ...found, ...(typeof patch === 'function' ? patch(copy(found)) : patch) };
            trips.set(uuid, copy(next));
            return copy(next);
        },
        async deleteTrip(uuid, current) {
            const held = trips.get(uuid);
            if (current && (!held || !current(copy(held)))) return false;
            deleteWalk(uuid);
        },
        async appendFix(uuid, fix) {
            // As the IndexedDB table behaves: the key is the number, so a number written twice is written over, and the
            // originals read back in the order of their numbers.
            const list = (fixes.get(uuid) ?? []).filter((one) => one.n !== fix.n);
            list.push(copy(fix));
            fixes.set(
                uuid,
                list.sort((a, b) => a.n - b.n),
            );
        },
        async fixes(uuid) {
            return (fixes.get(uuid) ?? []).map(copy);
        },
        async dropFixesAfter(uuid, n) {
            fixes.set(
                uuid,
                (fixes.get(uuid) ?? []).filter((fix) => fix.n <= n),
            );
        },
        async queueAppend(uuid, entry) {
            const list = queues.get(uuid) ?? [];
            list.push(copy(afterRemoval(list.at(-1), entry)));
            queues.set(uuid, list);
        },
        async queueRange(uuid, from, limit) {
            return (queues.get(uuid) ?? []).slice(from, from + limit).map(copy);
        },
        async queueLength(uuid) {
            return (queues.get(uuid) ?? []).length;
        },
        async queueLast(uuid) {
            const last = (queues.get(uuid) ?? []).at(-1);
            return last && copy(last);
        },
        async queueRemove(uuid, positions) {
            const gone = new Set(positions);
            let boundary = false;
            queues.set(
                uuid,
                (queues.get(uuid) ?? []).flatMap((entry, position) => {
                    if (gone.has(position)) {
                        boundary = true;
                        return [];
                    }
                    const kept = boundary ? withBreak(entry) : entry;
                    boundary = false;
                    return [kept];
                }),
            );
        },
        async queueCut(uuid, from, doomed) {
            const kept: QueueEntry[] = [];
            let removed = 0;
            let afterRun = false;
            (queues.get(uuid) ?? []).forEach((entry, position) => {
                if (position >= from && doomed(copy(entry))) {
                    removed++;
                    afterRun = true;
                    return;
                }
                kept.push(afterRun && kept.length > 0 ? withBreak(entry) : entry);
                afterRun = false;
            });
            if (removed > 0) queues.set(uuid, kept);
            return removed;
        },
        async queueDropAfter(uuid, n) {
            const list = queues.get(uuid) ?? [];
            const first = list.findIndex((entry) => entry.n > n);
            if (first === -1) return { first: list.length, removed: 0 };
            const trip = trips.get(uuid);
            if (trip?.device && first < trip.device.confirmed) trips.set(uuid, { ...trip, device: undefined });
            queues.set(
                uuid,
                list.filter((entry) => entry.n <= n),
            );
            return { first, removed: list.length - first };
        },
        async queuePurge(uuid) {
            queues.delete(uuid);
        },
        async rekey(from, to) {
            const trip = trips.get(from);
            if (!trip || meta.has(pendingStopKey(trip)) || localStorage.getItem(stopKey(from)) === '1') return false;
            trips.delete(from);
            meta.delete(permitKey(from));
            trips.set(to, { ...trip, uuid: to });
            for (const table of [fixes, queues] as Array<Map<string, unknown[]>>) {
                const rows = table.get(from);
                table.delete(from);
                if (rows) table.set(to, rows);
            }
            return true;
        },
        async zones() {
            return [...zones.values()].sort((a, b) => a.id - b.id).map(copy);
        },
        async putZone(zone) {
            zones.set(zone.id, copy(zone));
            meta.set(ZONE_REVISION, crypto.randomUUID());
        },
        async deleteZone(id) {
            zones.delete(id);
            meta.set(ZONE_REVISION, crypto.randomUUID());
        },
        async meta<T>(key: string) {
            return meta.has(key) ? (copy(meta.get(key)) as T) : undefined;
        },
        async putMeta(key, value) {
            meta.set(key, copy(value));
        },
        async enqueueDiscard(owner, uuid, current, deadline, target) {
            if (target === 'empty' && (fixes.get(uuid)?.length || queues.get(uuid)?.length)) return false;
            const writes = new Map<string, unknown>();
            const committed = enqueue(
                owner,
                uuid,
                current,
                deadline,
                target,
                trips.get(uuid),
                meta.get(ownerKey(DISCARDS, owner)) as string[] | undefined,
                copy(meta.get(discardNoticesKey(owner))) as Map<string, number | null> | undefined,
                (key, value) => writes.set(key, copy(value)),
            );
            // All potentially throwing copies are staged before changing either table.
            for (const [key, value] of writes) meta.set(key, value);
            if (committed && (target === 'saved' || target === 'empty')) deleteWalk(uuid);
            return committed;
        },
        async deleteMeta(key, seen) {
            if (seen === undefined || meta.get(key) === seen) meta.delete(key);
        },
        async settleDiscard(owner, uuid) {
            settle(
                owner,
                uuid,
                meta.get(ownerKey(DISCARDS, owner)) as string[] | undefined,
                meta.get(discardNoticesKey(owner)) as Map<string, number | null> | undefined,
                (key, value) => meta.set(key, value),
                (key) => meta.delete(key),
            );
        },
        async settleStop(owner, uuid, target, retryAt) {
            const key = stopsKey(owner);
            const stops = meta.get(key) as Stops | undefined;
            if (settleStop(stops, uuid, target, retryAt) && !stops!.size) meta.delete(key);
        },
        async removeOwner(owner) {
            beginErasure(owner);
            for (const trip of [...trips.values()].filter((one) => one.owner === owner))
                await store.deleteTrip(trip.uuid);
            for (const key of [...meta.keys()].filter((key) => key.endsWith(`:${owner}`))) meta.delete(key);
            clearDeletedOwner(store, owner);
        },
        async removeAll() {
            for (const [owner, entries] of retainStops(trips.values())) {
                const key = stopsKey(owner);
                meta.set(key, new Map([...((meta.get(key) as Stops) ?? []), ...entries]));
            }
            // IndexedDB may only be temporarily unavailable. Its walks still need their own stop markers.
            for (const uuid of trips.keys()) clearStop(uuid);
            trips = new Map();
            fixes = new Map();
            queues = new Map();
            zones = new Map();
            meta = new Map([...meta].filter(([key]) => keptByRemoveAll(key)));
        },
    };
    return store;
}

// ---------------------------------------------------------------------------------------------------------------------
// In IndexedDB

const DATABASE = 'turlink-record';
const VERSION = 1;

/** A request's answer, as a promise. */
const answer = <T>(request: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });

/**
 * The store over the browser's IndexedDB. Rejects with the browser's own error (full, refused, blocked):
 * the caller decides what to say.
 */
export function idbStore(factory: IDBFactory = indexedDB): Promise<Store> {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(DATABASE, VERSION);
        request.onupgradeneeded = () => {
            const database = request.result;
            database.createObjectStore('trips', { keyPath: 'uuid' }).createIndex('owner', 'owner');
            database.createObjectStore('fixes');
            database.createObjectStore('queue');
            database.createObjectStore('zones', { keyPath: 'id' });
            database.createObjectStore('meta');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
        request.onblocked = () => reject(new Error('the database is held open by another tab'));
    }).then((database) => {
        // Another tab that deletes or upgrades the database must not be kept waiting by this one.
        database.onversionchange = () => database.close();

        /** Runs `work` in one transaction over `names` and resolves when it is complete (durable), with what `work` returned. */
        function transact<T>(
            names: string[],
            work: (
                stores: Record<string, IDBObjectStore>,
                authorize: (last: IDBRequest, current: () => boolean, refused: T) => void,
            ) => Promise<T> | T,
        ): Promise<T> {
            return new Promise<T>((resolve, reject) => {
                const transaction = database.transaction(names, 'readwrite');
                const stores = Object.fromEntries(names.map((name) => [name, transaction.objectStore(name)]));
                let result: T;
                transaction.oncomplete = () => resolve(result);
                transaction.onerror = () => reject(transaction.error);
                transaction.onabort = () => reject(transaction.error);
                // A synchronous failure while enqueueing the second write must
                // also abort the first. IndexedDB can still commit it otherwise.
                const fail = (error: unknown) => {
                    reject(error);
                    transaction.abort();
                };
                // The last success callback can still roll back the whole deletion.
                // Wait for the abort event before reporting a known refusal.
                const authorize = (last: IDBRequest, current: () => boolean, refused: T) => {
                    last.addEventListener('success', () => {
                        if (current()) return;
                        transaction.onabort = () => resolve(refused);
                        transaction.abort();
                    });
                };
                try {
                    Promise.resolve(work(stores, authorize)).then((value) => (result = value), fail);
                } catch (error) {
                    fail(error);
                }
            });
        }

        /** The key range of every record of one walk in `fixes` or `queue` (`[uuid, number]` keys). */
        const walk = (uuid: string) => IDBKeyRange.bound([uuid, -Infinity], [uuid, Infinity]);

        /** Visits the walk's records in key order; `visit` returns true to stop. */
        function each(
            store: IDBObjectStore,
            uuid: string,
            visit: (cursor: IDBCursorWithValue, position: number) => boolean | void,
        ) {
            return new Promise<void>((resolve, reject) => {
                const request = store.openCursor(walk(uuid));
                let position = 0;
                request.onerror = () => reject(request.error);
                request.onsuccess = () => {
                    const cursor = request.result;
                    if (!cursor || visit(cursor, position++)) return resolve();
                    cursor.continue();
                };
            });
        }

        const deleteWalk = (stores: Record<string, IDBObjectStore>, uuid: string) => {
            stores.trips!.delete(uuid);
            stores.meta!.delete(permitKey(uuid));
            stores.fixes!.delete(walk(uuid));
            return stores.queue!.delete(walk(uuid));
        };

        const read = <T>(name: string, work: (store: IDBObjectStore) => IDBRequest<T>) =>
            answer(work(database.transaction(name).objectStore(name)));

        const store: Store = {
            async atDispatch<T>(key: string, start: () => T, live?: TripRecord) {
                if (!(await uploadsAllowed())) return;
                // Older writers do not take the Web Lock or advance the revision.
                // The last request's callback still excludes every writer of these stores.
                return new Promise<T | undefined>((resolve, reject) => {
                    const transaction = database.transaction(live ? ['zones', 'meta', 'trips'] : ['zones', 'meta']);
                    transaction.onabort = () => resolve(undefined);
                    const meta = transaction.objectStore('meta');
                    const revision = meta.get(ZONE_REVISION);
                    const upload = meta.get(UPLOAD_DECISION);
                    const trip = live && transaction.objectStore('trips').get(live.uuid);
                    const permit = live && meta.get(permitKey(live.uuid));
                    const pending = live && meta.get(pendingStopKey(live));
                    const discards = live && meta.get(ownerKey(DISCARDS, live.owner));
                    const zones = transaction.objectStore('zones').getAll();
                    zones.onsuccess = () => {
                        try {
                            const latest = snapshotKey(revision.result, zones.result, upload.result);
                            if (
                                live &&
                                (pending?.result !== undefined ||
                                    discards?.result?.includes(live.uuid) ||
                                    !sameConsent(live, trip?.result, permit?.result))
                            )
                                return resolve(undefined);
                            resolve(
                                key === latest && stillPermitted(live?.uuid, live?.publication?.authority)
                                    ? start()
                                    : undefined,
                            );
                        } catch (error) {
                            reject(error);
                        }
                    };
                });
            },
            async trips(owner) {
                const found = await read('trips', (trips) => trips.index('owner').getAll(owner));
                return (found as TripRecord[]).sort((a, b) => b.startedAtMs - a.startedAtMs);
            },
            allTrips: () => read('trips', (trips) => trips.getAll()) as Promise<TripRecord[]>,
            trip: (uuid) => read('trips', (trips) => trips.get(uuid)) as Promise<TripRecord | undefined>,
            putTrip: (trip) => transact(['trips'], ({ trips }) => void trips!.put(trip)),
            updateTrip: (uuid, patch, privacyKey) =>
                transact(
                    privacyKey === undefined ? ['trips'] : ['trips', 'meta', 'zones'],
                    async ({ trips, meta, zones }) => {
                        if (privacyKey !== undefined) {
                            const [revision, saved, upload] = await Promise.all([
                                answer(meta!.get(ZONE_REVISION)),
                                answer(zones!.getAll()),
                                answer(meta!.get(UPLOAD_DECISION)),
                            ]);
                            if (snapshotKey(revision, saved, upload) !== privacyKey) return undefined;
                        }
                        const found = (await answer(trips!.get(uuid))) as TripRecord | undefined;
                        if (!found) return undefined;
                        const next: TripRecord = { ...found, ...(typeof patch === 'function' ? patch(found) : patch) };
                        trips!.put(next);
                        return next;
                    },
                ),
            async deleteTrip(uuid, current) {
                const removed = await transact<boolean>(
                    ['trips', 'fixes', 'queue', 'meta'],
                    async (stores, authorize) => {
                        if (!current) {
                            deleteWalk(stores, uuid);
                            return true;
                        }
                        const held = await answer<TripRecord>(stores.trips!.get(uuid));
                        if (!held) return false;
                        authorize(deleteWalk(stores, uuid), () => current(held), false);
                        return true;
                    },
                );
                if (!removed) return false;
                clearStop(uuid);
            },
            appendFix: (uuid, fix) => transact(['fixes'], ({ fixes }) => void fixes!.put(fix, [uuid, fix.n])),
            fixes: (uuid) => read('fixes', (fixes) => fixes.getAll(walk(uuid))) as Promise<Fix[]>,
            dropFixesAfter: (uuid, n) =>
                transact(
                    ['fixes'],
                    ({ fixes }) => void fixes!.delete(IDBKeyRange.bound([uuid, n + 1], [uuid, Infinity])),
                ),
            queueAppend: (uuid, entry) =>
                transact(['queue'], async ({ queue }) => {
                    const last = await answer(queue!.openCursor(walk(uuid), 'prev'));
                    const key = last ? (last.key as [string, number])[1] : -1;
                    queue!.put(afterRemoval(last?.value, entry), [uuid, key + 1]);
                }),
            queueRange: (uuid, from, limit) =>
                new Promise<QueueEntry[]>((resolve, reject) => {
                    // The keys have holes where an entry was removed, so a position is found by skipping, not by a key: one
                    // `advance` to the first entry wanted, then `limit` entries, and no walk over what was sent already.
                    const request = database.transaction('queue').objectStore('queue').openCursor(walk(uuid));
                    const found: QueueEntry[] = [];
                    let skipped = from === 0;
                    request.onerror = () => reject(request.error);
                    request.onsuccess = () => {
                        const cursor = request.result;
                        if (!cursor) return resolve(found);
                        if (!skipped) {
                            skipped = true;
                            return cursor.advance(from);
                        }
                        found.push(cursor.value as QueueEntry);
                        if (found.length >= limit) return resolve(found);
                        cursor.continue();
                    };
                }),
            queueLength: (uuid) => read('queue', (queue) => queue.count(walk(uuid))),
            async queueLast(uuid) {
                const request = database.transaction('queue').objectStore('queue').openCursor(walk(uuid), 'prev');
                const cursor = await answer(request);
                return cursor ? (cursor.value as QueueEntry) : undefined;
            },
            queueRemove: (uuid, positions) =>
                transact(['queue'], ({ queue }) => {
                    const gone = new Set(positions);
                    let boundary = false;
                    return each(queue!, uuid, (cursor, position) => {
                        if (gone.has(position)) {
                            boundary = true;
                            cursor.delete();
                        } else if (boundary) {
                            cursor.update(withBreak(cursor.value));
                            boundary = false;
                        }
                    });
                }),
            queueCut: (uuid, from, doomed) =>
                transact(['queue'], async ({ queue }) => {
                    let removed = 0;
                    let kept = 0;
                    let afterRun = false;
                    await each(queue!, uuid, (cursor, position) => {
                        const entry = cursor.value as QueueEntry;
                        if (position >= from && doomed(entry)) {
                            removed++;
                            afterRun = true;
                            cursor.delete();
                            return;
                        }
                        if (afterRun && kept > 0) cursor.update(withBreak(entry));
                        afterRun = false;
                        kept++;
                    });
                    return removed;
                }),
            queueDropAfter: (uuid, n) =>
                transact(['queue', 'trips'], async ({ queue, trips }) => {
                    let first = -1;
                    let removed = 0;
                    let total = 0;
                    await each(queue!, uuid, (cursor, position) => {
                        total = position + 1;
                        if ((cursor.value as QueueEntry).n <= n) return;
                        if (first === -1) first = position;
                        removed++;
                        cursor.delete();
                    });
                    // A crash after this trim can refill the same positions with different fixes.
                    // Revoke provenance in the same transaction, before those numbers can be reused.
                    const trip = (await answer(trips!.get(uuid))) as TripRecord | undefined;
                    if (trip?.device && first >= 0 && first < trip.device.confirmed)
                        trips!.put({ ...trip, device: undefined });
                    return { first: first === -1 ? total : first, removed };
                }),
            queuePurge: (uuid) => transact(['queue'], ({ queue }) => void queue!.delete(walk(uuid))),
            rekey: (from, to) =>
                transact(['trips', 'fixes', 'queue', 'meta'], async (stores) => {
                    const trip = (await answer(stores.trips!.get(from))) as TripRecord | undefined;
                    // Check in the move transaction. Recovery still needs the original UUID after an interrupted stop.
                    if (
                        !trip ||
                        (await answer(stores.meta!.get(pendingStopKey(trip)))) !== undefined ||
                        localStorage.getItem(stopKey(from)) === '1'
                    )
                        return false;
                    stores.trips!.delete(from);
                    stores.meta!.delete(permitKey(from));
                    stores.trips!.put({ ...trip, uuid: to });
                    for (const name of ['fixes', 'queue']) {
                        await each(stores[name]!, from, (cursor) => {
                            stores[name]!.put(cursor.value, [to, (cursor.key as [string, number])[1]]);
                            cursor.delete();
                        });
                    }
                    return true;
                }),
            zones: async () => ((await read('zones', (zones) => zones.getAll())) as Zone[]).sort((a, b) => a.id - b.id),
            putZone: (zone) =>
                editPrivacy(() =>
                    transact(['zones', 'meta'], ({ zones, meta }) => {
                        zones!.put(zone);
                        meta!.put(crypto.randomUUID(), ZONE_REVISION);
                    }),
                ),
            deleteZone: (id) =>
                editPrivacy(() =>
                    transact(['zones', 'meta'], ({ zones, meta }) => {
                        zones!.delete(id);
                        meta!.put(crypto.randomUUID(), ZONE_REVISION);
                    }),
                ),
            meta: (key) => read('meta', (meta) => meta.get(key)) as Promise<never>,
            putMeta: (key, value) => transact(['meta'], ({ meta }) => void meta!.put(value, key)),
            async enqueueDiscard(owner, uuid, current, deadline, target) {
                const remove = target === 'saved' || target === 'empty';
                const names = remove ? ['meta', 'trips', 'fixes', 'queue'] : ['meta', 'trips'];
                const committed = await transact<DiscardResult>(names, async (stores, authorize) => {
                    const { meta, trips } = stores;
                    const [trip, queue, deadlines, originals, points] = await Promise.all([
                        answer(trips!.get(uuid)),
                        answer(meta!.get(ownerKey(DISCARDS, owner))),
                        remove || deadline !== undefined ? answer(meta!.get(discardNoticesKey(owner))) : undefined,
                        target === 'empty' ? answer(stores.fixes!.count(walk(uuid))) : undefined,
                        target === 'empty' ? answer(stores.queue!.count(walk(uuid))) : undefined,
                    ]);
                    // An original can be durable even if the recorder's progress update failed.
                    if (originals || points) return false;
                    let last: IDBRequest | undefined;
                    const result = enqueue(
                        owner,
                        uuid,
                        current,
                        deadline,
                        target,
                        trip,
                        queue,
                        deadlines,
                        (key, value) => {
                            last = meta!.put(value, key);
                        },
                    );
                    if (result && remove) last = deleteWalk(stores, uuid);
                    // A running recorder consumes its confirmation once, inside enqueue.
                    if (last && (remove || target === false)) authorize(last, current, false);
                    return result;
                });
                if (committed && remove) clearStop(uuid);
                return committed;
            },
            deleteMeta: (key, seen) =>
                transact(['meta'], async ({ meta }) => {
                    if (seen === undefined || (await answer(meta!.get(key))) === seen) meta!.delete(key);
                }),
            settleDiscard: (owner, uuid) =>
                transact(['meta'], async ({ meta }) => {
                    const [queue, deadlines] = await Promise.all([
                        answer(meta!.get(ownerKey(DISCARDS, owner))),
                        answer(meta!.get(discardNoticesKey(owner))),
                    ]);
                    settle(
                        owner,
                        uuid,
                        queue,
                        deadlines,
                        (key, value) => meta!.put(value, key),
                        (key) => meta!.delete(key),
                    );
                }),
            settleStop: (owner, uuid, target, retryAt) =>
                transact(['meta'], async ({ meta }) => {
                    const key = stopsKey(owner);
                    const stops = await answer<Stops>(meta!.get(key));
                    if (!settleStop(stops, uuid, target, retryAt)) return;
                    if (stops.size) meta!.put(stops, key);
                    else meta!.delete(key);
                }),
            async removeOwner(owner) {
                // Before the transaction is queued: what is written from here on would outlive it.
                beginErasure(owner);
                try {
                    const removed = await transact(['trips', 'fixes', 'queue', 'meta'], async (stores) => {
                        const uuids = await answer(stores.trips!.index('owner').getAllKeys(owner));
                        for (const uuid of uuids) deleteWalk(stores, uuid as string);
                        const keys = await answer(stores.meta!.getAllKeys());
                        for (const key of keys)
                            if (typeof key === 'string' && key.endsWith(`:${owner}`)) stores.meta!.delete(key);
                        return uuids;
                    });
                    for (const uuid of removed) clearStop(uuid as string);
                } finally {
                    clearDeletedOwner(store, owner);
                }
            },
            async removeAll() {
                await transact(['trips', 'fixes', 'queue', 'zones', 'meta'], async (stores) => {
                    const held = retainStops(await answer(stores.trips!.getAll()));
                    for (const [owner, entries] of held) {
                        const key = stopsKey(owner);
                        const previous = await answer<Stops>(stores.meta!.get(key));
                        stores.meta!.put(new Map([...(previous ?? []), ...entries]), key);
                    }
                    for (const [name, one] of Object.entries(stores)) if (name !== 'meta') one.clear();
                    for (const key of await answer(stores.meta!.getAllKeys()))
                        if (!keptByRemoveAll(key)) stores.meta!.delete(key);
                });
                clearStop();
            },
        };
        return store;
    });
}
