// What the device does with the walks it holds, besides recording and uploading them:
//
//   * the guest limit (R9a): a guest keeps their last three trips, and is warned before the fourth;
//   * a sign-in (R10a): the guest's trips can be moved into the account, and each account is asked once about each trip;
//     the guest's favourite marked routes are asked about in the same question, the ones saved since it was last asked;
//   * trips deleted elsewhere (R24): the account's list says which trips went, and they leave this browser
//     with everything held for them, the originals included;
//   * a zone added later (R21): the stretches of every uploaded trip that lie inside the cut circle are found
//     from the server's own points and deleted by `seq`. The zone itself is never sent: the requests hold numbers only.
//
// All of it reads and writes the device's store and asks the account through the small `AccountApi`, so a test needs no network.
import { shallowRef } from 'vue';
import type { Reply } from './sync';
import type { Store } from './store';
import { ownerKey } from './store';
import { GUEST, type Metres, type Owner, type TripRecord, type Zone } from './types';
import { checkedCut, insideAnyZone, insideCut, stretchesInside } from './zones';

/** A guest keeps this many finished trips on the device (R9a). */
export const GUEST_LIMIT = 3;

/** Pairs of `seq` a `DELETE .../points?ranges=` takes at most. */
const RANGES_PER_REQUEST = 100;

/** The three requests the library makes, besides the upload's (`api.ts` makes them over `/account`). */
export interface AccountApi {
    /** `GET trips?limit=100`, with `since` and `cursor` when given. */
    list(query: { since?: string; cursor?: string }): Promise<Reply>;
    /** Ordered samples with their seq. Cleanup includes every previous location of a moved sample. */
    seqTrack(uuid: string, source?: 'original' | 'cleanup'): Promise<Reply>;
    deletePoints(uuid: string, ranges: string, revision?: boolean): Promise<Reply>;
}

const finished = (trip: TripRecord) => !trip.running;

/** The guest's finished trips, the oldest first. */
async function guestTrips(store: Store): Promise<TripRecord[]> {
    return (await store.trips(GUEST)).filter(finished).sort((a, b) => a.startedAtMs - b.startedAtMs);
}

/** Whether the next recording needs the warning: three finished guest trips are on the device already. */
export async function guestLimitReached(store: Store): Promise<boolean> {
    return (await guestTrips(store)).length >= GUEST_LIMIT;
}

/** "Continue and delete the oldest": leaves room for one more, which is to say two. */
export async function makeRoomForGuest(store: Store): Promise<void> {
    const trips = await guestTrips(store);
    for (const trip of trips.slice(0, Math.max(0, trips.length - (GUEST_LIMIT - 1)))) await store.deleteTrip(trip.uuid);
}

/**
 * The guest's finished trips that this account has not said no to, which are the ones to ask it about. What was declined is
 * remembered by trip: `adopt-asked`, the note of earlier versions, told only that a question had come, and hid every trip after it.
 */
export async function tripsToAdopt(store: Store, owner: Owner): Promise<string[]> {
    const declined = (await store.meta<string[]>(ownerKey('adopt-declined', owner))) ?? [];
    return (await guestTrips(store)).map((trip) => trip.uuid).filter((uuid) => !declined.includes(uuid));
}

/** Moves the trips the account was asked about; they go up like any trip. One that was removed since stays removed. */
export async function adopt(store: Store, owner: Owner, uuids: string[]): Promise<void> {
    for (const uuid of uuids)
        await store.updateTrip(uuid, (trip) => (trip.owner === GUEST && finished(trip) ? { owner } : {}));
}

/** The account said no to these: it is not asked about them again. Trips that are gone from the device leave the list. */
export async function declineAdopt(store: Store, owner: Owner, uuids: string[]): Promise<void> {
    const key = ownerKey('adopt-declined', owner);
    const declined = [...((await store.meta<string[]>(key)) ?? []), ...uuids];
    const held = (await guestTrips(store)).map((trip) => trip.uuid);
    await store.putMeta(
        key,
        held.filter((uuid) => declined.includes(uuid)),
    );
}

/** Where this browser keeps a guest's favourite marked routes, newest first: `routes/favourites.ts` writes them. */
export const GUEST_FAVOURITES = 'turlink-favourites';

/** The guest favourites a sign-in asks about: the ids to move, and when the newest of them was saved. */
export interface AskedFavourites {
    ids: string[];
    until: string;
}

/**
 * The guest favourites to ask this account about, or `null`: those not known to be gone and saved after the newest one it
 * was asked about, so that a no is not repeated and a later favourite is asked about. Read here without the favourites'
 * model, which comes only with the answer.
 */
export async function favouritesToAsk(store: Store, owner: Owner): Promise<AskedFavourites | null> {
    const since = (await store.meta<string>(ownerKey('favourites-asked', owner))) ?? '';
    const ids: string[] = [];
    let until = since;
    try {
        type Kept = { id?: unknown; saved_at?: unknown; gone?: unknown } | null;
        for (const entry of JSON.parse(localStorage.getItem(GUEST_FAVOURITES) ?? '[]') as Kept[]) {
            const at = entry?.saved_at;
            if (typeof entry?.id !== 'string' || typeof at !== 'string' || entry.gone || at <= since) continue;
            ids.push(entry.id);
            if (at > until) until = at;
        }
    } catch {
        // No storage, or something else under the key: there is nothing to ask about.
        return null;
    }
    // The server takes 500 at a time, which is also all a guest can save.
    return ids.length ? { ids: ids.slice(0, 500), until } : null;
}

/** Grows when this page removed the guest's favourites, which no `storage` event tells its own page of. */
export const guestForgotten = shallowRef(0);

/** "Remove everything from this device" takes the guest's favourites too. An account's are on the server. */
export function forgetGuestFavourites(): void {
    try {
        localStorage.removeItem(GUEST_FAVOURITES);
    } catch {
        // No storage: there are none in it.
    }
    guestForgotten.value++;
}

/** The ruler the zones are measured with, or `null` where it cannot be had (the core's: loaded only when it is needed). */
export type Ruler = () => Promise<Metres | null>;

/**
 * Where the `server_time` of the last list that was read whole is kept. Earlier versions kept it as `lastSync` and passed over
 * names: without that mark the whole list is read once more, and what was renamed meanwhile is caught up with.
 */
export const LAST_LIST = 'lastList';

/**
 * Gives this device's copy of a sent walk the name the server has for it (R16): the name typed here went with the end, so the
 * server's is the later word. `walk` is the copy from before the server was asked. One that was named again since is newer than
 * the answer and stays, and the next answer settles it.
 */
export async function followName(store: Store, walk: TripRecord, summary: unknown): Promise<void> {
    const { name } = (summary ?? {}) as { name?: unknown };
    if (!walk.endSent || typeof name !== 'string' || !name || name === (walk.typedName ?? walk.name)) return;
    await store.updateTrip(walk.uuid, (now) =>
        now.typedName === walk.typedName && now.name === walk.name ? { name, typedName: undefined } : {},
    );
}

/**
 * Brings this device's copy of a sent walk in step with the server's summary of it. A cut ("Trim turen"), made here or
 * anywhere else, moves the start later or the end earlier, and nothing else does; the fixes outside a moved end are marked
 * cut and the numbers are the summary's. An end that did not move is left alone, and a mark once made stays. Says whether
 * anything was marked; throws where that cannot be told (there are zones and no ruler to measure them with).
 */
export async function followCut(store: Store, walk: TripRecord, summary: unknown, ruler: Ruler): Promise<boolean> {
    const {
        started_at_ms: from,
        ended_at_ms: to,
        totals,
    } = (summary ?? {}) as {
        started_at_ms?: unknown;
        ended_at_ms?: unknown;
        totals?: Record<string, unknown>;
    };
    if (walk.running || !walk.endSent || typeof from !== 'number' || typeof to !== 'number') return false;
    // An answer older than the mark already made says nothing new.
    if (walk.cut && (from < walk.cut.startedAtMs || to > walk.cut.endedAtMs)) return false;
    const fixes = await store.fixes(walk.uuid);
    // What the server was given: the fixes that were not hidden. Its first and last times are this copy's two ends.
    const sent = fixes.filter((fix) => !fix.hidden);
    if (sent.length === 0) return false;
    let startMoved = from > sent[0]!.t;
    let endMoved = to < sent[sent.length - 1]!.t;
    if (!startMoved && !endMoved) return false;
    // A zone made before the walk was sent took its points out of the queue and left the originals. It explains a moved end
    // only where the server's time is that of the first (last) fix outside the zones: a time inside one, the server held.
    const zones = await store.zones();
    if (zones.length) {
        const metres = await ruler();
        if (!metres) throw new Error('the zones cannot be measured');
        const outside = sent.filter((fix) => !insideAnyZone(zones, fix, metres));
        startMoved &&= from !== outside[0]?.t;
        endMoved &&= to !== outside.at(-1)?.t;
    }
    // A zone added since a mark may explain the same time: the mark stays.
    const fromN = startMoved ? fixes.find((fix) => fix.t >= from)?.n : walk.cut?.fromN;
    const toN = endMoved ? fixes.findLast((fix) => fix.t <= to)?.n : walk.cut?.toN;
    if (fromN === undefined && toN === undefined) return false;
    const number = (value: unknown) => (typeof value === 'number' ? value : undefined);
    const cut = {
        fromN,
        toN,
        startedAtMs: from,
        endedAtMs: to,
        distanceM: number(totals?.distance_m),
        ascentM: number(totals?.ascent_m),
        durationS: number(totals?.duration_s),
    };
    // Every list names a cut walk again: nothing is written, or read again, while it says the same.
    if (JSON.stringify(cut) === JSON.stringify(walk.cut)) return false;
    await store.updateTrip(walk.uuid, { cut });
    return true;
}

/** What `refreshTrips` did. `status` is the answer's, or 0 for the network; `removed` is only what was taken away. */
export interface Refreshed {
    status: number;
    removed: string[];
}

/**
 * Reads the account's trip list the way a second device follows it (`docs/app-api.md`, "My trips"): with the `server_time` of
 * the last first page as `since`, and trips this account deleted since come back as tombstones. Without a `since`, or when the
 * server says `full`, the device pages through all of it and removes every synced trip that is not there. A walk being
 * recorded, or one the server was never told of, is never removed by this.
 *
 * A walk with fixes the server never got is never removed either (a deleted trip is no reason to lose walking): it is
 * marked `gone`, stays with its originals and its GPX, and the screen says so. A walk the upload already marked `gone`
 * (its `404`) is removed here once nothing of it is unsent, whether or not the list still names it: the tombstone may
 * be older than `since`, and the `404` was the proof.
 *
 * `confirmed` is asked after the list was read and before anything is removed: the account may have changed in another tab
 * meanwhile, and a list read as one account says nothing of the walks of another.
 *
 * A walk the list names whose ends were cut since (here or elsewhere) is marked so on this device (`followCut`), and one that
 * was renamed has its new name (`followName`).
 */
export async function refreshTrips(
    store: Store,
    api: AccountApi,
    owner: Owner,
    confirmed: () => boolean = () => true,
    ruler: Ruler = async () => null,
): Promise<Refreshed> {
    const since = await store.meta<string>(ownerKey(LAST_LIST, owner));
    const before = new Map((await store.trips(owner)).map((trip) => [trip.uuid, trip]));
    /** The trips the list named, with the summaries it gave of them. */
    const present = new Map<string, unknown>();
    const deleted = new Set<string>();
    let full = false;
    let serverTime: string | undefined;

    let cursor: string | undefined;
    for (let page = 0; ; page++) {
        if (!confirmed()) return { status: 0, removed: [] };
        const reply = await api.list({ ...(page === 0 && since ? { since } : {}), ...(cursor ? { cursor } : {}) });
        if (reply.status !== 200 || !reply.body) return { status: reply.status, removed: [] };
        const body = reply.body as {
            trips?: Array<{ uuid: string }>;
            deleted?: Array<{ uuid: string }>;
            full?: boolean;
            server_time?: string;
            next_cursor?: string;
        };
        if (page === 0) {
            full = body.full === true || !since;
            serverTime = body.server_time;
        }
        body.trips?.forEach((trip) => present.set(trip.uuid, trip));
        // `deleted` is the first page only.
        if (page === 0) body.deleted?.forEach((one) => deleted.add(one.uuid));
        cursor = body.next_cursor;
        if (!cursor) break;
    }

    if (!confirmed()) return { status: 0, removed: [] };

    const removed: string[] = [];
    /** A walk whose name or cut could not be followed: `since` stays where it is, so that the next list names it again. */
    let unjudged = false;
    for (const trip of await store.trips(owner)) {
        if (trip.running) continue;
        const summary = present.get(trip.uuid);
        // One walk that cannot be judged must not stop the rest of the list.
        if (summary && trip.created) {
            await followName(store, before.get(trip.uuid) ?? trip, summary).catch(() => (unjudged = true));
            const { edit_version, updated_at } = summary as { edit_version?: number; updated_at?: string };
            if (edit_version && trip.endSent) {
                if (trip.cut?.version !== edit_version || trip.cut.updated !== updated_at)
                    await import('./corrections')
                        .then((m) => m.followCorrection(store, trip, api, confirmed))
                        .catch(() => (unjudged = true));
            } else await followCut(store, trip, summary, ruler).catch(() => (unjudged = true));
        }
        const listedGone = trip.created && (deleted.has(trip.uuid) || (full && !present.has(trip.uuid)));
        if (!listedGone && trip.failed === 'gone' && present.has(trip.uuid)) {
            // The list has it after all (the 404 was a restore, a mistake of a proxy): it is no longer gone, and goes up again.
            await store.updateTrip(trip.uuid, { failed: undefined });
            continue;
        }
        if (!listedGone && trip.failed !== 'gone') continue;
        if ((await store.queueLength(trip.uuid)) > trip.nextSeq) {
            // Unsent fixes: the walk stays, and `gone` is what tells the screen and keeps the upload away from it.
            if (trip.failed !== 'gone') await store.updateTrip(trip.uuid, { failed: 'gone' });
            continue;
        }
        await store.deleteTrip(trip.uuid);
        removed.push(trip.uuid);
    }
    if (serverTime && !unjudged) await store.putMeta(ownerKey(LAST_LIST, owner), serverTime);
    return { status: 200, removed };
}

/**
 * A zone added (or widened) reaches the points that are queued and NOT YET SENT, in every walk on this browser (a guest's, an
 * account's, one that was recorded before the zone and uploads only now: "after" or "never" switched on later, an offline
 * backlog, a guest's trips adopted at sign-in, the walk being recorded). Each unsent entry (from the trip's `next_seq` on) that
 * lies inside the cut circle is taken out of the queue, and the first entry kept after a removed run begins a new segment, so
 * the server learns a break and nothing else. The originals stay: the person's own line and export are the whole walk.
 * What was sent already is `cleanZone`'s, which asks the server. The queue is numbered by position, so it closes up by itself and
 * has no hole when it is sent (`docs/app-api.md`, "Send points"). Says how many entries went.
 *
 * The caller holds the sync off while this runs (`Sync.exclusive`) and has the recorder idle, so that no batch is on its way with
 * the entries that go and no fix is queued between the zone being saved and this reading the queue.
 *
 * "Not yet sent" starts at the later of the device's `nextSeq` and `maybeSentTo`: after a lost reply the server may hold points
 * the device does not know of, and cutting below them would move later points under the server's `next_seq`, where they are
 * ignored. Entries in that doubt stay, and the sync's last gate cuts them when it has asked the server where it stands.
 */
export async function cutUnsent(store: Store, zone: Zone, distance: Metres): Promise<number> {
    // A damaged zone pauses dispatch. It cannot tell us which entries to discard.
    if (!checkedCut(zone)) return 0;
    let removed = 0;
    for (const trip of await store.allTrips()) {
        if (trip.endSent) continue;
        const from = Math.max(trip.nextSeq, trip.maybeSentTo ?? 0);
        removed += await store.queueCut(trip.uuid, from, (entry) => insideCut(zone, entry.point, distance));
    }
    return removed;
}

/** What `cleanZone` did. */
export interface Cleaned {
    /** Trips of the account that it is done with, out of `total`. Before the list has come nothing is known of how many. */
    trips: number;
    total: number;
    /** Trips that had a stretch to delete. */
    cleaned: number;
    /** Why it stopped before the end, if it did: it can be run again. */
    stopped?: 'rate-limited' | 'signin' | 'failed';
}

/** Every trip of the account, newest first, by paging the list through `answer`, which waits where the server says so. */
async function allTrips(
    api: AccountApi,
    answer: (ask: () => Promise<Reply>) => Promise<Reply>,
): Promise<{ uuids: string[]; corrected: Set<string> } | { stopped: NonNullable<Cleaned['stopped']> }> {
    const uuids: string[] = [];
    const corrected = new Set<string>();
    let cursor: string | undefined;
    do {
        const query = cursor ? { cursor } : {};
        const reply = await answer(() => api.list(query));
        if (reply.status !== 200 || !reply.body) return { stopped: stoppedBy(reply) };
        const body = reply.body as { trips?: Array<{ uuid: string; edit_version?: number }>; next_cursor?: string };
        body.trips?.forEach((trip) => {
            uuids.push(trip.uuid);
            if (trip.edit_version) corrected.add(trip.uuid);
        });
        cursor = body.next_cursor;
    } while (cursor);
    return { uuids, corrected };
}

const stoppedBy = (reply: Reply): NonNullable<Cleaned['stopped']> =>
    reply.status === 429 ? 'rate-limited' : reply.status === 401 ? 'signin' : 'failed';

/** This many waits in a row without another answer than `429`, and the cleaning gives up (R21). */
const MAX_WAITS = 5;
/** The wait after a `429` that does not say how long. */
const DEFAULT_WAIT_S = 60;
/** Once refused, one trip is read in this time: the account's requests are shared with the upload of a walk in progress. */
const PACE_MS = 1000;

/**
 * "Remove from uploaded trips" (R21): finds, for every trip of the account, the points inside the zone's cut circle from the
 * server's own copy (a trip recorded on another device has no originals here) and deletes those stretches by `seq`. The
 * zone never leaves the device; the requests hold numbers.
 *
 * An account can have more trips than the server answers for in a minute. At a `429` it waits as long as the server says and
 * repeats the same request. It ends early at a `401`, a failure, or when `current` says no, and tells how far it came.
 */
export async function cleanZone(
    api: AccountApi,
    zone: Zone,
    distance: Metres,
    {
        current = () => true,
        remove = api.deletePoints.bind(api),
        sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        progress,
    }: {
        /** Asked before every request: whether the account and the zone are still those it was begun for. */
        current?: () => boolean;
        /** Deletes the stretches. A lock it takes is given back with its answer, so it is not held during a wait. */
        remove?: AccountApi['deletePoints'];
        sleep?: (ms: number) => Promise<void>;
        progress?: (trips: number, total: number) => void;
    } = {},
): Promise<Cleaned> {
    // A damaged zone cannot say what lies inside it.
    if (!checkedCut(zone)) return { trips: 0, total: 0, cleaned: 0, stopped: 'failed' };
    let refused = false;
    /** The answer to one request, after the waits it takes. */
    async function answer(ask: () => Promise<Reply>): Promise<Reply> {
        for (let waits = 0; ; waits++) {
            if (!current()) return { status: 401 };
            const reply = await ask();
            if (reply.status !== 429 || waits === MAX_WAITS) return reply;
            refused = true;
            await sleep((reply.retryAfter ?? DEFAULT_WAIT_S) * 1000);
        }
    }

    const found = await allTrips(api, answer);
    if ('stopped' in found) return { trips: 0, total: 0, cleaned: 0, stopped: found.stopped };

    const total = found.uuids.length;
    let trips = 0;
    let cleaned = 0;
    const stop = (reply: Reply): Cleaned => ({ trips, total, cleaned, stopped: stoppedBy(reply) });
    for (const uuid of found.uuids) {
        progress?.(trips, total);
        if (refused) await sleep(PACE_MS);
        const corrected = found.corrected.has(uuid);
        let read = await answer(() => api.seqTrack(uuid, corrected ? 'cleanup' : undefined));
        // The first edit can land after the list read. Reserve throttled history reads for edited trips.
        if (
            !corrected &&
            read.status === 200 &&
            (read.body?.trip as { edit_version?: number } | undefined)?.edit_version
        )
            read = await answer(() => api.seqTrack(uuid, 'cleanup'));
        // A `404`, here or to a delete, is a trip that is gone since the list was read: nothing is left to clean in it.
        if (read.status !== 404) {
            const track = read.body?.track as { seq: number[]; lat: number[]; lon: number[] } | undefined;
            if (read.status !== 200 || !track) return stop(read);
            const ranges = stretchesInside(track, zone, distance);
            if (!ranges) return { trips, total, cleaned, stopped: 'failed' };
            for (let at = 0; at < ranges.length; at += RANGES_PER_REQUEST) {
                const chunk = ranges.slice(at, at + RANGES_PER_REQUEST);
                const reply = await answer(() => remove(uuid, chunk.map(([from, to]) => `${from}-${to}`).join(',')));
                if (reply.status === 404) break;
                if (reply.status !== 200) return stop(reply);
            }
            if (ranges.length > 0) cleaned++;
        }
        trips++;
    }
    return { trips, total, cleaned, stopped: undefined };
}
