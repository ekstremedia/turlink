// The upload (R11, R19, R24; the trip contract of `docs/app-api.md`, "Trips"). It reads the queue the recorder
// leaves (`store.ts`: fixes after the hidden zones cut them) and sends it to the account in numbered batches:
//
//   PUT trips/{uuid}  ->  POST trips/{uuid}/points (500 at a time, `seq` = place in the queue)  ->  PATCH trips/{uuid} (end)
//
// in that order, and every point before the end. A point's `seq` is its position in the queue, so dropping a point the server
// refused renumbers the rest by itself, and a batch that is sent twice is harmless (the server ignores a `seq` below its
// `next_seq`). The queue keeps the points that were sent until the end has been accepted: a `409` with the server's `next_seq`
// then means "go on from there" and the device still has what to send.
//
// What each refusal does (one place, `refused`):
//   * the network, a 5xx      wait `min(300, 15 x 2^(n-1))` s after the n-th failure in a row, then the same again; the whole
//                             round waits, for the network is the same for every walk. After a batch that got no answer the
//                             next one is half as large, so that a long queue gets through a slow connection;
//   * 429                     wait `Retry-After` seconds (a minute when it says none); the count of failures is left as it was;
//   * 401                     stop and ask for a sign-in; everything stays, and nothing is sent until the page is loaded again
//                             (a new sign-in is a new page load: `record/account.ts` asks `/account/me` before anything goes);
//   * 401 account_deleted     remove everything the device holds for the account (R24), the walk being recorded first;
//   * 404                     the server does not have the trip. A walk still being RECORDED is kept under a new uuid and sent
//                             whole (R11); an ENDED one is left alone, for the list of trips to take away (R24: it was
//                             deleted on purpose, and sending it again would bring it back). It is only taken away when
//                             nothing of it is unsent: a walk with unsent fixes stays on the device, with a note (`library.ts`);
//   * 409 trip_seq_gap        go on from the `next_seq` the answer names;
//   * 422 `points.N.field`    that point is bad for good: drop it, number the rest again;
//   * 422 any other key       a numbering bug: drop nothing, read `next_seq` again (a repeated `PUT` answers it), send on; when
//                             that does not mend it, THIS WALK waits as for a 5xx and the round goes on with the next: the walk
//                             is never given up for numbering, and never holds the walks behind it;
//   * a 4xx of the PUT or      the server will not take this walk (`docs/app-api.md`, "Send points"): mark it rejected, leave it
//     the PATCH                alone, go on with the next, and the screen says the walk cannot be
//                              uploaded (the GPX is still there);
//   * any other 4xx           (of a batch of points, of a delete of a stretch): not a refusal of the trip itself, so this walk
//                             waits as for a 5xx, alone, and nothing is marked.
//
// The last gate: before every batch the stored hidden zones are read again and each point about to go is checked against them
// (`deps.gate`). The recorder and the zone cut keep points out of the queue already, but this is the one place every upload
// passes, so a zone made in another tab, a cut that raced a fix or a bug upstream still cannot send a point inside one: it is
// taken out of the queue here, as a zone made later would have (`store.queueCut`). When the gate cannot be had, nothing is sent.
//
// A guest sends nothing. Under "never" only an explicit exception for one signed-in recording permits an upload.
// A page that has not yet had `/account/me` answer sends nothing either (`controller.ts`: the mode is `never` until then).
//
// A discarded walk's delete (R13, `discards.ts`) goes first in every round, before any batch: `DELETE trips/{uuid}` for each trip
// the person discarded that the server may hold, retried with the same backoff and refusals until it answers `204` or `404`, both
// of which are done. The walk is taken off the device first (it normally is already), so nothing of it is ever sent after a
// discard. It needs the account the page confirmed, and not the upload mode: the mode is for recording, a delete is an answer the
// person gave.
//
// Every write to the trip's record is `store.updateTrip` (one step, only the sync's own fields), so a fix the recorder takes or
// an end it makes meanwhile is never written over. One round at a time in this page (`running`), and one in the browser at a
// time through the Web Lock `lock` (a second tab's round waits or is skipped), so that two tabs that get the same answer do
// not each act on it.
import { revokeLive } from './browser';
import { accountDeadline, observedDeadlines } from './update-retry';
import { dispatch, guard } from './dispatch';
import { pendingDiscards, settleDiscard } from './discards';
import type { Audience, Decision, LiveAction } from './publication';
import {
    cancelConsent,
    clearWithdrawal,
    consentVersion,
    cooldown,
    deviceUpload,
    erased,
    fenceWithdrawal,
    MAX_WITHDRAWAL_MS,
    interrupted,
    ownerKey,
    recoverWithdrawal,
    retainedStops,
    rememberCooldown,
    uploadsOnce,
    zoneSnapshot,
    type Store,
} from './store';
import {
    GUEST,
    type LatLon,
    type Owner,
    type QueueEntry,
    type TripRecord,
    type UploadMode,
    type WalkSummary,
    type WirePoint,
    type Zone,
} from './types';

/** A running walk is sent about this often (R11). */
export const CADENCE_MS = 15_000;
/** A batch has at most this many points (the contract's limit). */
export const BATCH_SIZE = 500;
/** A batch is never made smaller than this on a slow connection. */
const SMALLEST_BATCH = 50;
/** This many waiting, and a running walk is sent without waiting for the cadence. */
const SEND_AT_WAITING = BATCH_SIZE;
/** After this many tries in a row at mending the numbering the walk waits, as after a failure. It is never given up for it. */
const NUMBERING_TRIES = 3;
/** A `429` that names no time. */
const DEFAULT_RETRY_AFTER_S = 60;
/** A Stop that the server or this device's storage did not take is tried again after this. */
const STOP_RETRY_MS = 15_000;
/**
 * After a `412` the wait is longer. `withdraw` has then read the state again and found no share that this Stop fits, so asking
 * again soon would give the same answer.
 */
const STOP_REFUSED_RETRY_MS = 300_000;
/** At most this many pairs in one `DELETE .../points?ranges=` (the contract's limit). */
const RANGES_PER_REQUEST = 100;

/** The seconds to wait after the n-th failure in a row: 15, 30, 60, 120, 240, then 300. */
export const backoffSeconds = (failures: number) => Math.min(300, 15 * 2 ** (failures - 1));

/** An answer, or the lack of one: `status` 0 is "the network failed". */
export interface Reply {
    status: number;
    body?: Record<string, unknown>;
    /** Seconds, from a `Retry-After` header. */
    retryAfter?: number;
    /** Only this route was throttled. It cannot delay withdrawal or renewal. */
    routeLimited?: boolean;
    /** CSRF rejected the write and no replacement was dispatched. */
    retryCancelled?: boolean;
    /** Latest local time the authorized cut may stay on screen. */
    shareUntil?: number;
    /** Web-only snapshot of all currently authorized finished shares. */
    sharedRevision?: string;
}

/** The trip requests the upload makes (`api.ts` makes them over `/account`). */
export interface TripApi {
    put(
        uuid: string,
        body: {
            started_at_ms: number;
            activity: 'walking';
            utc_offset_s: number;
            live_secret?: string;
            fence_upload?: true;
        },
        retry?: () => Promise<boolean>,
    ): Promise<Reply>;
    points(
        uuid: string,
        points: Array<WirePoint & { seq: number }>,
        origin?:
            | {
                  live_secret: string;
                  live_revision: string;
                  live_epoch?: number;
                  start_at_first_point?: true;
                  upload_epoch?: number;
              }
            | { start_at_first_point?: true; upload_epoch?: number },
        retry?: () => Promise<boolean>,
    ): Promise<Reply>;
    /** Only the signed-in web recorder can present a source proof. */
    live?(uuid: string, action: LiveAction, body?: unknown, retry?: () => Promise<boolean>): Promise<Reply>;
    /** The end of the trip; `name` is only a name the person typed (the server never replaces it). */
    end(
        uuid: string,
        body: { ended_at_ms: number; lang: string; name?: string },
        retry?: () => Promise<boolean>,
    ): Promise<Reply>;
    /** `ranges` is the contract's `10-42,60-61`. */
    deletePoints(uuid: string, ranges: string, revision?: boolean): Promise<Reply>;
    /** `DELETE trips/{uuid}`: the whole trip, for a walk the person discarded. `204`, or `404` when it is gone already. */
    deleteTrip(uuid: string): Promise<Reply>;
}

/** What the screen is told happened. */
export type SyncEvent =
    | { type: 'signin-needed' }
    | { type: 'account-deleted'; owner: Owner }
    | { type: 'kept-as-new'; from: string; to: string }
    /** The owner’s totals from the end reply, for the map that just saved this walk. */
    | { type: 'finished'; uuid: string; walk: WalkSummary }
    /** The server will not take this walk (a refusal of the trip itself). */
    | { type: 'failed'; uuid: string }
    /** The server confirmed a queued delete, possibly one left by an earlier page. */
    | { type: 'discarded'; uuid: string }
    /** The server does not have this ended walk any more: the list of trips takes it away (R24). */
    | { type: 'gone'; uuid: string };

/**
 * One at a time across the tabs of the browser (a Web Lock). `run` does `work` when it holds the lock. With `wait: false` it
 * answers `undefined` and does nothing when another tab holds it: that tab is sending already.
 */
export interface SyncLock {
    /** A page-local fallback is insufficient for a live confirmation. */
    localOnly?: boolean;
    /** Claim a document-bound authority before joining the upload lock. */
    reserve?(uuid: string, authority: string): void;
    /** Under sync, prove this decision still belongs to the recording document. */
    holder?(uuid: string, authority: string): Promise<'local' | 'other' | undefined>;
    run<T>(work: () => Promise<T>, options: { wait: boolean }): Promise<T | undefined>;
}

/** What the screen reads. */
export interface SyncState {
    /** `waiting` is a pause after a failure; `signin` is a stop until the person signs in. */
    status: 'idle' | 'sending' | 'waiting' | 'signin';
    /** Points that are queued and not yet on the server, over the owner's walks. */
    waiting: number;
    /** When the pause ends, UTC milliseconds. */
    retryAtMs?: number;
}

export interface SyncDeps {
    store: Store;
    api: TripApi;
    now(): number;
    /** Elapsed milliseconds in this page. The browser uses performance.now(). */
    steady?: () => number;
    /** The signed-in account, or the guest. */
    owner(): Owner;
    mode(): UploadMode;
    /** Effective device preference, also read at dispatch when a storage event was missed. */
    storedMode?(): UploadMode;
    /**
     * Whether the signed-in account is the one this page confirmed (`/account/me`, still the browser's): the gate of a discarded
     * walk's delete, which is not held by the upload mode. Without it the mode says (`never` is not confirmed).
     */
    accountConfirmed?(): boolean;
    uuid(): string;
    /**
     * Gives a walk another uuid. The page passes the recorder's when the walk is being recorded, so that the recorder follows.
     */
    rekey?(from: string, to: string): Promise<boolean>;
    onEvent?(event: SyncEvent): void;
    /** Across the tabs of the browser: the page passes a Web Lock, a test its own. Without it a round is not shared. */
    lock?: SyncLock;
    /** This document's active recording or intentional pause, including the exact walk. */
    recording?(uuid: string): boolean;
    /** Awaited before the deleted account's walks are removed: the page stops the recording that belongs to it. */
    beforeDelete?(owner: Owner): Promise<void>;
    /**
     * The last gate, asked before every batch for a walk of `owner`: whether a place lies inside a hidden zone, by the zones as
     * they are stored now. `null` says it cannot be told (the account is no longer the one confirmed for this walk, the ruler is
     * not loaded): nothing is sent, and nothing is marked. Without it no gate is made, which only a test of the numbering does.
     */
    gate?(owner: Owner, zones: Zone[]): Promise<Hidden | null>;
}

/** Whether a place is inside a hidden zone. */
export type Hidden = (place: LatLon) => boolean;

export interface Sync {
    /** Prepare only the current walk for an audience check. Never grants access. */
    prepareWalk(uuid: string, current: () => boolean): Promise<void>;
    /** Confirm eligibility under the upload lock after the owner has seen the audience. */
    shareWalk(uuid: string, observed: Audience, decision: Decision): Promise<Reply>;
    /** Persist a withdrawal before attempting the network. */
    stopSharing(uuid: string, fenced?: (deadline: number | null) => void): Promise<Reply>;
    /** Inspect the audience without disclosing the private recorder credential. */
    audience(uuid: string, current?: () => boolean): Promise<Reply>;
    /** Check local publication fences without starting an ordinary upload. */
    zonesChanged(): Promise<void>;
    readonly state: SyncState;
    subscribe(listener: () => void): () => void;
    /** Sends what is due now. At most one runs at a time; a second call joins the first. Never rejects. */
    tick(): Promise<void>;
    /** Sends everything now, through the pause and the cadence (logout, `docs/map-screen.md` R23). */
    flush(): Promise<void>;
    /** Counts what is waiting without sending. */
    refresh(): Promise<void>;
    /**
     * Does `work` while no round runs here or in another tab, and starts none meanwhile: the changes that must not meet a
     * batch in flight (a stretch of standing still cut off, a hidden zone cut out of what is not yet sent).
     */
    exclusive<T>(work: () => Promise<T>): Promise<T>;
}

/** How one walk's turn went. */
type Turn = 'done' | 'stop';

/** What a refusal makes the sender do. */
type Next = 'stop' | 'skip' | 'again';

const num = (value: unknown, otherwise = 0) => (typeof value === 'number' ? value : otherwise);

/** The walk was deleted (the person, a logout, a deleted account) while a round was working on it: the round leaves it. */
class Gone extends Error {}

/** A stale tab or failed write must never silently enable a more permissive upload mode. */
export function restrictiveMode(local: UploadMode, stored: UploadMode) {
    return local === 'never' || stored === 'never'
        ? 'never'
        : local === 'after' || stored === 'after'
          ? 'after'
          : 'live';
}

export function createSync(deps: SyncDeps): Sync {
    /** Only the named walk can override the preference. Keep the raw device snapshot for dispatch checks. */
    function mode(
        trip: Pick<TripRecord, 'owner' | 'uuid' | 'uploadOnce'>,
        device?: Awaited<ReturnType<typeof deviceUpload>>,
    ) {
        const local = deps.mode();
        const stored = deps.storedMode?.() ?? 'live';
        if (
            trip.uploadOnce &&
            local === stored &&
            deps.accountConfirmed?.() &&
            deps.owner() === trip.owner &&
            deps.lock &&
            !deps.lock.localOnly &&
            uploadsOnce(trip, local, device)
        )
            return 'live';
        return restrictiveMode(restrictiveMode(local, stored), device?.mode ?? 'live');
    }
    // A failed optional chunk cannot strand a legacy upload. An active publication
    // still requires its own verification and must wait for the code to return.
    let retryImport = 0;
    async function publication() {
        if (performance.now() < retryImport) return;
        // One stalled chunk may hold the shared upload lock only briefly. A late
        // import cannot resume an operation after the lock has been released.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 3000);
        });
        const module = await Promise.race([import('./publication').catch(() => null), timeout]);
        clearTimeout(timer);
        if (module) return module.publisher(deps, mode, observe);
        retryImport = performance.now() + 5000;
    }
    const unavailable: Reply = { status: 0 };
    // Waits in this page run by elapsed time. Only the screen and another page need a wall-clock deadline.
    const steady = deps.steady ?? (() => performance.now());
    const observe = observedDeadlines<string>(steady);
    const wallTime = (until: number) => (until > 0 ? deps.now() + Math.ceil(until - steady()) : 0);
    const sharedWait = (owner: Owner) => accountDeadline(Number(owner.slice(1))) - Date.now();
    const storedDelay = async (key: string) => observe(key, await cooldown(deps.store, key), deps.now());
    const accountDelay = (owner: Owner) => (owner === GUEST ? 0 : storedDelay(ownerKey('live-retry', owner)));
    // The shared browser deadline uses wall time. Project it onto the recorder clock only for scheduling.
    const sharedDelay = (owner: Owner) => {
        const wait = sharedWait(owner);
        return wait > 0 ? deps.now() + wait : 0;
    };
    const listeners = new Set<() => void>();
    let state: SyncState = { status: 'idle', waiting: 0 };
    /** The round (or exclusive work) in progress here, which a second call joins or waits for. It never rejects. */
    let running: Promise<void> | null = null;
    let failures = 0;
    /** The wait after lost replies, which the first good answer ends. */
    let networkUntil = 0;
    /** The wait that the server asked for (429). */
    let blockedUntil = 0;
    /** How many points the next batch may have: half of one that ran out of time, and twice as many after each that arrived. */
    let batchSize = BATCH_SIZE;
    let needsSignIn = false;
    /** The owner's erasures as the round began: a throttle that outlives the account is not written down. */
    let since = 0;
    /** `exclusive` work is being done. */
    let holding = false;
    /** How much `exclusive` work waits for its turn. */
    let wanted = 0;
    /** When each walk was last tried: the cadence. */
    const lastTry = new Map<string, number>();
    /** A walk that waits on its own (a numbering that does not mend, a refusal that is not the trip's): failures and the end. */
    const walkWaits = new Map<string, { failures: number; until: number }>();

    function change(next: Partial<SyncState>) {
        state = { ...state, ...next };
        listeners.forEach((listener) => listener());
    }

    /**
     * Changes the sync's own fields of the walk's record, in one step (`store.updateTrip`); throws `Gone` when it is not there.
     */
    const patch = async (uuid: string, fields: Parameters<Store['updateTrip']>[1]): Promise<TripRecord> => {
        const trip = await deps.store.updateTrip(uuid, fields);
        if (!trip) throw new Gone(uuid);
        return trip;
    };

    /** Waits as for a lost reply: `min(300, 15 x 2^(n-1))` seconds after the n-th failure in a row, then sends again. */
    function backOff(): 'stop' {
        // A batch that goes again inside the wait, for a live share, is not one more failure in a row.
        if (networkUntil <= steady()) {
            failures++;
            networkUntil = steady() + backoffSeconds(failures) * 1000;
        }
        change({ status: 'waiting', retryAtMs: wallTime(Math.max(networkUntil, blockedUntil)) });
        return 'stop';
    }

    /** The server answered well: the network is up, and this walk's own wait is over. */
    function answered(uuid: string) {
        failures = 0;
        networkUntil = 0;
        walkWaits.delete(uuid);
    }

    /**
     * The walk belongs to the account that is confirmed and sending now: another tab may have changed it since the round began.
     */
    const forThisAccount = (trip: Pick<TripRecord, 'owner' | 'uuid' | 'uploadOnce'>) =>
        deps.owner() === trip.owner && mode(trip) !== 'never';
    /** The account the page confirmed, whatever the upload mode says: a discard's delete may go when nothing else does. */
    const confirmedAccount = () => (deps.accountConfirmed ? deps.accountConfirmed() : deps.mode() !== 'never');

    /** The same wait for ONE walk, with its own count: the round goes on with the walks behind it. */
    function backOffWalk(uuid: string): Turn {
        const failures = (walkWaits.get(uuid)?.failures ?? 0) + 1;
        walkWaits.set(uuid, { failures, until: steady() + backoffSeconds(failures) * 1000 });
        return 'done';
    }

    async function countWaiting(): Promise<number> {
        let waiting = 0;
        for (const trip of await deps.store.trips(deps.owner())) {
            if (trip.failed || trip.endSent) continue;
            waiting += Math.max(0, (await deps.store.queueLength(trip.uuid)) - trip.nextSeq);
        }
        return waiting;
    }

    /** One refusal, and what to do about it. `trip` is the walk it was for, `request` the one that was refused. */
    async function refused(
        reply: Reply,
        trip: Pick<TripRecord, 'uuid' | 'owner'>,
        request: 'put' | 'points' | 'delete' | 'end' | 'discard',
    ): Promise<Next> {
        const { status } = reply;
        // Switching to Never while the request was in flight cannot cancel an account throttle.
        if (status === 429) {
            const delay = (reply.retryAfter ?? DEFAULT_RETRY_AFTER_S) * 1000;
            const until = deps.now() + delay;
            if (!reply.routeLimited || request === 'points') {
                const key = ownerKey(reply.routeLimited ? 'points-retry' : 'live-retry', trip.owner);
                observe(key, until, deps.now());
            }
            // This sync survives sign-in changes, including one during the request.
            if (reply.routeLimited && request === 'points') {
                await rememberCooldown(deps.store, 'points-retry', trip.owner, until, since);
                if (deps.owner() !== trip.owner) return 'stop';
                change({ status: 'waiting', retryAtMs: until });
                return 'skip';
            }
            if (deps.owner() !== trip.owner) return 'stop';
            blockedUntil = Math.max(blockedUntil, steady() + delay);
            change({ status: 'waiting', retryAtMs: wallTime(blockedUntil) });
            if (!reply.routeLimited) await rememberCooldown(deps.store, 'live-retry', trip.owner, until, since);
            return 'stop';
        }
        // The account changed under the request (another tab): the answer is another account's, and says nothing of this walk.
        if (request === 'discard' ? deps.owner() !== trip.owner || !confirmedAccount() : !forThisAccount(trip))
            return 'stop';
        if (status === 0 || status >= 500) return backOff();
        if (status === 401) {
            if (reply.body?.message === 'api.error.account_deleted') {
                const owner = deps.owner();
                // The walk being recorded for this account stops first: a fix written after the
                // removal would make the walk again.
                await deps.beforeDelete?.(owner);
                await deps.store.removeOwner(owner);
                deps.onEvent?.({ type: 'account-deleted', owner });
            } else {
                needsSignIn = true;
                change({ status: 'signin' });
                deps.onEvent?.({ type: 'signin-needed' });
            }
            return 'stop';
        }
        if (status === 404) {
            // Deleted elsewhere. A walk still being recorded goes on as a new trip (R11); one that ended was deleted on purpose
            // (R24), and sending it again would bring it back: it stays out of the upload until the list of trips,
            // which carries the tombstone, takes it away. Decided on the walk as it is now, not as the round found it.
            if ((await deps.store.trip(trip.uuid))?.running) return 'again';
            await patch(trip.uuid, { failed: 'gone' });
            deps.onEvent?.({ type: 'gone', uuid: trip.uuid });
            return 'skip';
        }
        // Only a 4xx of the PUT or the PATCH is a refusal of the trip itself: the server will not take this walk, and will not
        // take it later either. Any other (a batch, a delete of a stretch) may be a bug on one side and is waited out.
        if (request === 'put' || request === 'end') {
            await patch(trip.uuid, { failed: 'rejected' });
            deps.onEvent?.({ type: 'failed', uuid: trip.uuid });
        } else backOffWalk(trip.uuid);
        return 'skip';
    }

    /** The walk was deleted elsewhere (or never was this account's): it goes on as a new trip with a new uuid (R24). */
    async function keepAsNew(trip: TripRecord): Promise<TripRecord> {
        const to = deps.uuid();
        const moved = await (deps.rekey ? deps.rekey(trip.uuid, to) : deps.store.rekey(trip.uuid, to));
        if (!moved) throw new Gone(trip.uuid);
        deps.onEvent?.({ type: 'kept-as-new', from: trip.uuid, to });
        return patch(to, ({ publication: live }) => ({
            // Nobody may follow the new trip before the walker says so, and the walker is told.
            ...(live && !live.stopping ? { sharingEnded: true as const } : {}),
            created: false,
            // The new uuid was not sent anywhere yet: the server holds nothing under it.
            putSent: false,
            pendingStart: undefined,
            uploadOnce: undefined,
            device: undefined,
            publication: undefined,
            nextSeq: 0,
            uploadEpoch: undefined,
            hiddenRanges: undefined,
            truncatedUpload: undefined,
            maybeSentTo: undefined,
            endSent: false,
            pendingDeletes: [],
            failed: undefined,
        }));
    }

    /** Which points of a batch a `422` names (positions in the batch), and whether it also names the numbering. */
    function named(body: Reply['body']) {
        const points = new Set<number>();
        let numbering = false;
        for (const key of Object.keys((body?.errors as Record<string, unknown>) ?? {})) {
            const match = /^points\.(\d+)\.(.+)$/.exec(key);
            if (match && match[2] !== 'seq') points.add(Number(match[1]));
            else numbering = true;
        }
        return { points, numbering };
    }

    /** Sends one walk as far as it may go now. */
    async function sendTrip(first: TripRecord, force: boolean, kept = false, prepare?: () => boolean): Promise<Turn> {
        let trip = first;
        if (!trip.running && trip.endSent && !trip.publication) return 'done';
        const { uuid } = trip;
        await recoverWithdrawal(deps.store, trip);
        const creating = trip.running && !trip.putSent && deps.api.live && deps.lock && !deps.lock.localOnly;
        const live = trip.publication || trip.device || creating ? await publication() : undefined;
        if (prepare && (!live || !prepare())) return 'done';
        // Only the first PUT can bind the recorder credential. Wait for it when uploading to enable sharing.
        if (creating && trip.uploadOnce && !live && deps.mode() !== 'live') return 'done';
        /** Nothing is sent for a walk that is shared live before its audience is confirmed. Returns how the turn ends if not. */
        const confirmShare = async (): Promise<Turn | undefined> => {
            if (!live) return 'done';
            if (await live.check(trip)) {
                trip = (await deps.store.trip(uuid)) ?? trip;
                return;
            }
            const until = Math.max(await accountDelay(trip.owner), sharedDelay(trip.owner));
            if (until <= deps.now()) return 'done';
            change({ status: 'waiting', retryAtMs: until });
            return 'stop';
        };
        const unconfirmed = trip.publication && (await confirmShare());
        if (unconfirmed) return unconfirmed;
        const preference = mode(trip, await deviceUpload(deps.store));
        if (
            preference === 'never' ||
            (trip.running && (preference !== 'live' || (await interrupted(deps.store, trip))))
        )
            return 'done';
        const waiting = (await deps.store.queueLength(uuid)) - trip.nextSeq;

        // A walk that is waiting on its own (not the network's wait: the others went on) is left until its time, but a logout's
        // flush tries it once more.
        const wait = walkWaits.get(uuid);
        if (!force && wait && wait.until > steady()) return 'done';
        if (!forThisAccount(trip)) return 'stop';

        if (trip.running && !force && !prepare) {
            if (mode(trip) !== 'live' || (waiting <= 0 && !trip.pendingDeletes.length)) return 'done';
            // Count a walk's age once. Even one that started before the clock was put back gets its first turn.
            const since = lastTry.get(uuid) ?? steady() - Math.max(0, deps.now() - trip.startedAtMs);
            lastTry.set(uuid, since);
            // A person waiting to share needs the first allowed point now. Retry deadlines still apply.
            if (
                !repeatsForShare(trip, live) &&
                !trip.pendingStart &&
                !trip.pendingDeletes.length &&
                !(trip.uploadOnce && !trip.putSent) &&
                waiting < SEND_AT_WAITING &&
                steady() - since < CADENCE_MS
            )
                return 'done';
        }
        if (!trip.running && trip.endSent) return 'done';
        if (trip.running && !prepare && waiting <= 0 && trip.pendingDeletes.length === 0) return 'done';
        lastTry.set(uuid, steady());

        const giveUp = async (): Promise<Turn> => {
            await patch(trip.uuid, { failed: 'rejected' });
            deps.onEvent?.({ type: 'failed', uuid: trip.uuid });
            return 'done';
        };
        /** Handles a refusal of `request` in this turn. A 404 starts the walk again under a new uuid, once. */
        const handle = async (reply: Reply, request: 'put' | 'points' | 'delete' | 'end'): Promise<Turn> => {
            const next = await refused(reply, trip, request);
            if (next === 'again') return kept ? giveUp() : sendTrip(await keepAsNew(trip), true, true);
            return next === 'stop' ? 'stop' : 'done';
        };
        const ok = () => {
            answered(uuid);
            progress = sharedWalks.includes(uuid) ? 'shared' : 'ordinary';
        };

        // Keep each deletion durable until acknowledged, including an uncertain batch caught by a zone change.
        const deletePending = async (): Promise<Turn | undefined> => {
            while (trip.pendingDeletes.length > 0) {
                const chunk = trip.pendingDeletes.slice(0, RANGES_PER_REQUEST);
                if (!forThisAccount(trip)) return 'stop';
                const reply = await deps.api.deletePoints(uuid, chunk.map(([from, to]) => `${from}-${to}`).join(','));
                if (reply.status !== 200) return handle(reply, 'delete');
                ok();
                trip = await patch(uuid, { pendingDeletes: trip.pendingDeletes.slice(chunk.length) });
            }
        };
        const paused = trip.truncatedUpload ? undefined : await deletePending();
        if (paused) return paused;

        // 2. Create the trip with the time of its first queued point, then send the queue in batches.
        let numbering = 0;
        let gaps = 0;
        let reread = !!trip.truncatedUpload;
        // The upload lock serializes points across tabs, so one read before the first batch is enough. Without Web Locks another
        // tab can be throttled between two batches.
        let pointsUntil: number | undefined;
        // A walk that is being recorded grows while it is sent. On a slow connection its turn would never end, and Share, Finish
        // and the other walks wait for that: what comes meanwhile goes in the next turn.
        const queued = trip.running ? await deps.store.queueLength(uuid) : Infinity;
        const left = async () => Math.min(await deps.store.queueLength(uuid), queued) > trip.nextSeq;
        while (reread || (prepare && !trip.created) || (await left())) {
            const doubt = (trip.maybeSentTo ?? 0) - trip.nextSeq;
            // A batch in doubt that is too large for the connection cannot just be followed by a smaller one: it may still arrive.
            // The server is asked what it has, which also keeps that batch out, and what is left goes in smaller ones.
            if (doubt > batchSize) reread = true;
            // A walk that is or can be shared live proves that every point came from here. A batch without an answer therefore
            // goes again exactly as it was: with more in it, nobody could say which of the two the server has.
            const exactly = doubt > 0 && (reread || (trip.running && trip.device));
            const entries = await deps.store.queueRange(uuid, trip.nextSeq, exactly ? doubt : batchSize);
            if (!reread && !entries.length && (!prepare || trip.created)) break;

            // The last gate: nothing inside a zone as stored NOW goes up, whatever put it in the queue.
            const { zones, key, upload } = await zoneSnapshot(deps.store);
            const allowed = mode(trip, upload);
            if (allowed === 'never' || (trip.running && allowed !== 'live')) return 'done';
            const hidden = deps.gate ? await deps.gate(trip.owner, zones) : () => false;
            if (hidden === null) return 'stop';
            const doomed = (entry: QueueEntry) => hidden(entry.point);
            if (entries.some(doomed)) {
                // Cutting renumbers what follows. When the server may hold points the device does not know of (a reply was lost),
                // a number below its `next_seq` is ignored and the point that took it is lost: it is asked where it stands first.
                if (trip.maybeSentTo !== undefined) reread = true;
                else {
                    await deps.store.queueCut(uuid, trip.nextSeq, doomed);
                    continue;
                }
            }

            if (!trip.created || reread) {
                if (!force && (await othersWait(uuid))) return 'stop';
                // A read alone can run ahead of the batch whose reply went missing.
                const fence = trip.maybeSentTo !== undefined;
                const firstPoint = trip.nextSeq ? (await deps.store.queueRange(uuid, 0, 1))[0] : entries[0];
                if (!firstPoint && !prepare && !fence) return 'done';
                // Written down before the request goes: a reply that is lost still leaves the server holding the trip, and a
                // Discard (R13) must then delete it there.
                if (!trip.putSent) {
                    trip = await patch(uuid, {
                        putSent: true,
                        pendingStart: !firstPoint || undefined,
                        ...(trip.running && live && deps.api.live && deps.lock && !deps.lock.localOnly
                            ? { device: live.newDevice() }
                            : {}),
                    });
                } else if (!firstPoint && !trip.pendingStart) {
                    // A zone edit can empty the queue after a lost PUT. Keep the original device credential.
                    trip = await patch(uuid, { pendingStart: true });
                }
                const current = () =>
                    (!prepare || prepare()) && forThisAccount(trip) && (!trip.running || mode(trip, upload) === 'live');
                const permitted = guard(
                    deps.store,
                    key,
                    async () =>
                        !(await interrupted(deps.store, trip)) &&
                        key === (await zoneSnapshot(deps.store)).key &&
                        current(),
                    current,
                );
                const reply = await dispatch(permitted, () =>
                    deps.api.put(
                        uuid,
                        {
                            // The request time reveals no earlier time spent inside a hidden zone.
                            started_at_ms: fence ? deps.now() : (firstPoint?.point.t ?? deps.now()),
                            activity: 'walking',
                            ...(fence ? { fence_upload: true } : {}),
                            utc_offset_s: trip.utcOffsetS,
                            ...(trip.device ? { live_secret: trip.device.secret } : {}),
                        },
                        permitted,
                    ),
                );
                if (!reply) return 'stop';
                if (reply.status !== 200 && reply.status !== 201) return handle(reply, fence ? 'points' : 'put');
                ok();
                reread = false;
                let serverNext = num((reply.body?.trip as Record<string, unknown> | undefined)?.next_seq);
                let uploadEpoch = trip.uploadEpoch;
                const pendingDeletes: TripRecord['pendingDeletes'] = [];
                if (fence) {
                    const epoch = num(reply.body?.upload_epoch);
                    const next = (reply.body?.trip as Record<string, unknown> | undefined)?.next_seq;
                    if (
                        reply.status !== 200 ||
                        !Number.isSafeInteger(epoch) ||
                        epoch <= (uploadEpoch ?? 0) ||
                        !Number.isSafeInteger(next) ||
                        serverNext < trip.nextSeq ||
                        serverNext > trip.maybeSentTo! ||
                        (!trip.truncatedUpload && serverNext > trip.nextSeq + entries.length)
                    )
                        return backOffWalk(uuid);
                    uploadEpoch = epoch;
                    // A still-stop already scheduled the removed tail for deletion, including any late arrivals.
                    if (trip.truncatedUpload) serverNext = Math.min(serverNext, trip.nextSeq + entries.length);
                    // Sequence numbers the server already accepted must never be assigned to another point.
                    // Keep the local originals. Remember the last visible point even if DELETE has to be retried.
                    for (let seq = trip.nextSeq; seq < serverNext; seq++) {
                        if (!doomed(entries[seq - trip.nextSeq]!)) continue;
                        const prior = pendingDeletes.at(-1);
                        if (prior && prior[1] + 1 === seq) prior[1] = seq;
                        else pendingDeletes.push([seq, seq]);
                    }
                }
                const checkpoint = await deps.store.updateTrip(
                    uuid,
                    {
                        created: true,
                        nextSeq: serverNext,
                        pendingStart: serverNext ? undefined : trip.pendingStart || fence || undefined,
                        maybeSentTo: undefined,
                        uploadEpoch,
                        truncatedUpload: undefined,
                        hiddenRanges: pendingDeletes.length
                            ? [...(trip.hiddenRanges ?? []), ...pendingDeletes]
                            : trip.hiddenRanges,
                        pendingDeletes: [...trip.pendingDeletes, ...pendingDeletes],
                        device:
                            pendingDeletes.length || trip.pendingDeletes.length
                                ? undefined
                                : live?.acknowledge(trip, reply),
                    },
                    fence ? key : undefined,
                );
                if (!checkpoint) return 'done';
                trip = checkpoint;
                const stopped = await deletePending();
                if (stopped) return stopped;
                continue;
            }
            // A long queue on a slow connection must not outlast the lease it is shown under, nor that of another walk.
            if (trip.maybeSentTo === undefined && live?.due(trip)) {
                const ended = await confirmShare();
                if (ended) return ended;
            }
            if (!force && (await othersWait(uuid))) return 'stop';
            // A forced flush can skip local backoff, but must respect the points route's Retry-After.
            if (pointsUntil === undefined || deps.lock?.localOnly)
                pointsUntil = await storedDelay(ownerKey('points-retry', trip.owner));
            if (pointsUntil > deps.now()) {
                change({ status: 'waiting', retryAtMs: pointsUntil });
                // Later walks may still need to renew a lease or deliver an offline Stop.
                return 'done';
            }
            // Until the answer comes the server may hold these points: a zone cut leaves them alone (`library.ts`, `cutUnsent`).
            // The larger doubt stays: a shorter batch tried after a lost longer one does not settle the longer.
            const { maybeSentTo: prior, owner, nextSeq } = trip;
            const attempted = Math.max(prior ?? 0, nextSeq + entries.length);
            trip = await patch(uuid, { maybeSentTo: attempted });
            // Roll back only our own marker. A later write may have settled or extended it. Without Web Locks another tab can
            // have written the very same one for a batch of its own, so it stays.
            const restore = () =>
                patch(uuid, (now) =>
                    !deps.lock?.localOnly &&
                    now.owner === owner &&
                    now.nextSeq === nextSeq &&
                    now.maybeSentTo === attempted
                        ? { maybeSentTo: prior }
                        : {},
                );
            if (!forThisAccount(trip)) {
                await restore();
                return 'stop';
            }
            const origin = await live?.origin(trip, key);
            const current = () =>
                forThisAccount(trip) &&
                sharedWait(owner) <= 0 &&
                (!trip.running || mode(trip, upload) === 'live') &&
                (!origin?.live_epoch ||
                    (deps.recording?.(uuid) !== false && trip.publication?.fence === consentVersion(uuid)));
            const permitted = guard(
                deps.store,
                key,
                async () => {
                    const authority = trip.publication?.authority;
                    if (origin?.live_epoch && (!authority || (await deps.lock?.holder?.(uuid, authority)) !== 'local'))
                        return false;
                    const [now, snapshot, blocked] = await Promise.all([
                        deps.store.trip(uuid),
                        zoneSnapshot(deps.store),
                        interrupted(deps.store, trip),
                    ]).catch(() => []);
                    return !!(
                        now &&
                        now.owner === trip.owner &&
                        !blocked &&
                        !now.publication?.stopping &&
                        (!origin?.live_epoch ||
                            (now.running &&
                                now.publication?.epoch === origin.live_epoch &&
                                now.publication.fence === consentVersion(uuid) &&
                                now.publication.authority === authority &&
                                (await deps.lock?.holder?.(uuid, now.publication.authority)) === 'local' &&
                                deps.recording?.(uuid) !== false)) &&
                        key === snapshot?.key &&
                        current()
                    );
                },
                current,
                origin?.live_epoch ? trip : undefined,
            );
            const reply =
                trip.publication && !origin?.live_epoch
                    ? undefined
                    : await dispatch(permitted, () =>
                          deps.api.points(
                              uuid,
                              entries.map((entry, i) => ({ seq: trip.nextSeq + i, ...entry.point })),
                              trip.pendingStart || trip.uploadEpoch
                                  ? {
                                        ...origin,
                                        ...(trip.pendingStart ? { start_at_first_point: true } : {}),
                                        ...(trip.uploadEpoch ? { upload_epoch: trip.uploadEpoch } : {}),
                                    }
                                  : origin,
                              permitted,
                          ),
                      );
            if (!reply) {
                // No request left this tab. Keep any earlier uncertainty and repeat the last gate on the next round.
                await restore();
                const wait = sharedWait(owner);
                if (wait > 0) {
                    change({ status: 'waiting', retryAtMs: deps.now() + wait });
                    return 'stop';
                }
                return 'done';
            }
            if (reply.status === 0 && !reply.retryCancelled)
                batchSize = Math.max(SMALLEST_BATCH, Math.ceil(entries.length / 2));
            if (reply.status === 200) {
                ok();
                batchSize = Math.min(BATCH_SIZE, batchSize * 2);
                const next = num(reply.body?.next_seq, trip.nextSeq + entries.length);
                const device = live?.acknowledge(trip, reply, entries.length);
                trip = await patch(uuid, (now) => {
                    // Without Web Locks another tab may have sent, or confirmed, more than this answer knows of.
                    const doubt = deps.lock?.localOnly ? Math.max(now.nextSeq, now.maybeSentTo ?? 0) : 0;
                    return {
                        nextSeq: next,
                        device,
                        pendingStart: next ? undefined : now.pendingStart,
                        maybeSentTo: doubt > next ? doubt : undefined,
                    };
                });
                continue;
            }
            // The route refused this batch before ingest. A previous lost reply is still unresolved.
            if (reply.status === 429 && reply.routeLimited) {
                // The wait belongs to the dispatch owner even if restoring the local marker fails.
                const result = await handle(reply, 'points');
                await restore();
                return result;
            }
            if (reply.retryCancelled) trip = await restore();
            if (reply.status === 409 && ++gaps <= NUMBERING_TRIES + 2) {
                if (reply.body?.upload_epoch !== undefined) {
                    reread = true;
                    continue;
                }
                const next = num(reply.body?.next_seq);
                trip = await patch(uuid, {
                    nextSeq: next,
                    pendingStart: next ? undefined : trip.pendingStart,
                    maybeSentTo: undefined,
                    device: undefined,
                });
                continue;
            }
            // A numbering that does not mend is a bug on one side, never a reason to lose the walk:
            // this walk waits and asks again.
            if (reply.status === 409) return backOffWalk(uuid);
            if (reply.status === 422) {
                const { points, numbering: renumber } = named(reply.body);
                if (points.size > 0) {
                    // A validation refusal settles this attempt only, including a rejected last point.
                    trip = await restore();
                    // Never renumber inside a batch whose earlier reply was lost.
                    if (prior !== undefined && [...points].some((index) => nextSeq + index < prior)) {
                        reread = true;
                        continue;
                    }
                    await deps.store.queueRemove(
                        uuid,
                        [...points].map((index) => trip.nextSeq + index),
                    );
                    continue;
                }
                if (renumber && ++numbering <= NUMBERING_TRIES) {
                    reread = true;
                    continue;
                }
                // Drop nothing: the contract's 422 for a number or a batch is a numbering bug (`docs/app-api.md`), and a 422 that
                // names nothing is no refusal of the trip either. The walk waits, alone.
                return backOffWalk(uuid);
            }
            return handle(reply, 'points');
        }

        // 3. End it last, with the time of the last point that went up (R19).
        if (!trip.running && !trip.endSent && (await deps.store.queueLength(uuid)) <= trip.nextSeq) {
            if (!force && (await othersWait(uuid))) return 'stop';
            // A stop at the last movement can put the end inside an earlier deleted stretch.
            let visibleEnd = trip.nextSeq;
            for (const [from, to] of (trip.hiddenRanges ?? []).toReversed()) {
                if (visibleEnd > to + 1) break;
                if (visibleEnd > from) visibleEnd = from;
            }
            if ((trip.putSent || trip.created) && !visibleEnd && !trip.maybeSentTo) {
                // Only hidden fixes were recorded. Keep the originals on the device and remove the empty reservation.
                // Detach it before deletion so a refresh seeing the tombstone cannot remove those originals.
                await patch(uuid, { created: false });
                if (!confirmedAccount() || !forThisAccount(trip)) return 'stop';
                const reply = await deps.api.deleteTrip(uuid);
                if (reply.status !== 204 && reply.status !== 404) {
                    return (await refused(reply, trip, 'discard')) === 'stop' ? 'stop' : 'done';
                }
                await patch(uuid, {
                    endSent: true,
                    putSent: false,
                    pendingStart: undefined,
                    device: undefined,
                    publication: undefined,
                });
                return 'done';
            }
            if (!trip.created) {
                await patch(uuid, { endSent: true });
                return 'done';
            }
            const last =
                visibleEnd < trip.nextSeq
                    ? (await deps.store.queueRange(uuid, visibleEnd - 1, 1))[0]
                    : await deps.store.queueLast(uuid);
            if (!last) return backOffWalk(uuid);
            // A name the person typed travels with the end, in the same request: the server keeps it (R16, R37).
            const snapshot = await zoneSnapshot(deps.store);
            const permitted = guard(
                deps.store,
                snapshot.key,
                async () => mode(trip, await deviceUpload(deps.store)) !== 'never' && forThisAccount(trip),
                () => mode(trip, snapshot.upload) !== 'never' && forThisAccount(trip),
            );
            const reply = await dispatch(permitted, () =>
                deps.api.end(
                    uuid,
                    {
                        ended_at_ms: last.point.t,
                        lang: trip.lang,
                        ...(trip.typedName ? { name: trip.typedName } : {}),
                    },
                    permitted,
                ),
            );
            if (!reply) return 'stop';
            if (reply.status !== 200) return handle(reply, 'end');
            ok();
            // The server's name for the trip (R16): the device shows the answer.
            const name = (reply.body?.trip as { name?: unknown } | undefined)?.name;
            await patch(uuid, {
                endSent: true,
                device: undefined,
                publication: undefined,
                ...(typeof name === 'string' && name ? { name } : {}),
            });
            await deps.store.queuePurge(uuid);
            const walk = reply.body?.walk as WalkSummary | undefined;
            if (walk && forThisAccount(trip)) deps.onEvent?.({ type: 'finished', uuid, walk });
        }
        return 'done';
    }

    /**
     * The deletes of the walks the person discarded (R13), oldest first: each walk goes off the device first, then its trip's
     * delete is sent; `204` and `404` are done. A refusal is waited out like a batch's, and a network that fails or a sign-in
     * that is needed stops the round (`stop`), as it would for any walk.
     */
    async function sendDiscards(owner: Owner, force: boolean): Promise<Turn> {
        // Another tab may change the account at any moment: an entry is the owner's, and a delete is sent, and an answer
        // believed, only while the account is still that owner's and confirmed. A `404` under another
        // account says nothing of this trip.
        const still = () => deps.owner() === owner && confirmedAccount();
        for (const uuid of await pendingDiscards(deps.store, owner)) {
            if (!still()) return 'stop';
            const wait = walkWaits.get(uuid);
            if (!force && wait && wait.until > steady()) continue;
            // Nothing of a discarded walk is ever sent: its queue goes before the delete does (it already went with the walk).
            await deps.store.deleteTrip(uuid);
            if (!still()) return 'stop';
            const reply = await deps.api.deleteTrip(uuid);
            if (!still()) return 'stop';
            if ((reply.status >= 200 && reply.status < 300) || reply.status === 404) {
                answered(uuid);
                await settleDiscard(deps.store, owner, uuid);
                if (still()) deps.onEvent?.({ type: 'discarded', uuid });
                continue;
            }
            if ((await refused(reply, { uuid, owner }, 'discard')) === 'stop') return 'stop';
        }
        return 'done';
    }

    // A retained target survives a reload, its monotonic observation does not.
    // Restart the full horizon on first sight and keep retry debt even if a write fails.
    const targets = new Map<string, { owner: Owner; until: number; retryAt: number }>();
    async function retryStops(owner: Owner) {
        const stops = await retainedStops(deps.store, owner);
        const seen = new Set<string>();
        for (const [uuid, target] of stops ?? []) {
            if (owner !== deps.owner() || !confirmedAccount()) return false;
            const { generation, epoch, priorEpoch, priorConsent, confirmation, withdrawalUntil } = target;
            const key = JSON.stringify([
                owner,
                uuid,
                generation,
                epoch,
                priorEpoch,
                priorConsent,
                confirmation,
                withdrawalUntil,
            ]);
            seen.add(key);
            let clock = targets.get(key);
            if (!clock) {
                clock = {
                    owner,
                    until: withdrawalUntil === null ? Infinity : performance.now() + MAX_WITHDRAWAL_MS,
                    retryAt: 0,
                };
                targets.set(key, clock);
            }
            let retryAt: number | undefined;
            if (performance.now() < clock.until) {
                if (Math.max(target.retryAt ?? 0, clock.retryAt) > deps.now()) continue;
                const live = deps.api.live && (await publication());
                if (!live) continue;
                // Check only the account deadline. Points and ordinary network
                // backoff must leave the confirmed owner's Stop available.
                const result = await live.withdraw({ owner, uuid }, target);
                if (owner !== deps.owner() || !confirmedAccount()) return false;
                if (result.status === 401 || result.status === 429) {
                    await refused(result, { owner, uuid }, 'discard');
                    return false;
                }
                if (result.status !== 204 && result.status !== 404)
                    retryAt = deps.now() + (result.status === 412 ? STOP_REFUSED_RETRY_MS : STOP_RETRY_MS);
            }
            try {
                await deps.store.settleStop(owner, uuid, target, retryAt);
                if (retryAt === undefined) targets.delete(key);
            } catch {
                // This target remains fenced. Independent deletes and GPS may proceed.
                clock.retryAt = retryAt ?? deps.now() + STOP_RETRY_MS;
            }
        }
        for (const [key, target] of targets) if (target.owner === owner && !seen.has(key)) targets.delete(key);
        return true;
    }

    /**
     * A live share is renewed only when the server is known to have every batch. One that got no answer therefore goes again at
     * each beat once the renewal is due, for the wait after a lost connection can be longer than the lease.
     */
    const repeatsForShare = (trip: TripRecord, live?: Awaited<ReturnType<typeof publication>>) =>
        trip.maybeSentTo !== undefined && !!live?.due(trip);

    /** The walks shared live as this round began. A new share waits for the lock that the round holds. */
    let sharedWalks: string[] = [];
    /** Which part of this round has already had an upload acknowledged. Shared walks go first. */
    let progress: 'shared' | 'ordinary' | undefined;
    /**
     * Yield to Share or Finish after a request. On a slow connection a shared walk can need renewal again by
     * the time its own points arrive. Give the older walks one request before yielding to that renewal or to
     * a Stop that the server keeps refusing. Count the create and end too, since each can take as long as a batch.
     */
    async function othersWait(uuid: string) {
        if (!progress || holding) return false;
        if (wanted) return true;
        if (progress === 'shared' && !sharedWalks.includes(uuid)) return false;
        for (const other of sharedWalks) {
            const trip = other === uuid ? undefined : await deps.store.trip(other);
            if (trip?.publication && (trip.publication.stopping || (await publication())?.due(trip))) return true;
        }
        return false;
    }

    /** One walk's turn. A walk that went away under it (deleted, or moved by another tab) is left. */
    async function turn(trip: TripRecord, force: boolean): Promise<Turn> {
        try {
            return await sendTrip(trip, force);
        } catch (error) {
            // Anything else is the store's.
            if (!(error instanceof Gone)) throw error;
            return 'done';
        }
    }

    /** One round over the owner's walks, one that is shared live first and then the oldest. The caller holds the lock. */
    async function round(force: boolean) {
        const owner = deps.owner();
        since = erased(owner);
        sharedWalks = [];
        progress = undefined;
        if (needsSignIn) return change({ status: 'signin', waiting: await countWaiting() });
        // A saved walk can be erased locally while its Stop is still pending.
        // Only the confirmed owner can retry. Never mode still allows withdrawal.
        if (owner !== GUEST && confirmedAccount() && !(await retryStops(owner))) return;
        const device = owner !== GUEST && confirmedAccount() ? await deviceUpload(deps.store) : undefined;
        const ordinary =
            device && device.mode !== 'never' && deps.mode() !== 'never' && deps.storedMode?.() !== 'never';
        const exceptions = !ordinary && device ? await deps.store.trips(owner) : [];
        const uploads = ordinary || exceptions.some((trip) => !trip.endSent && mode(trip, device) === 'live');
        const discards = owner !== GUEST && confirmedAccount() && (await pendingDiscards(deps.store, owner)).length > 0;
        // Ordinary network backoff does not postpone a withdrawal. Publication
        // enforces the account Retry-After independently, including across tabs.
        const accountWait = Math.max(await accountDelay(owner), sharedDelay(owner));
        const paused = () => (force ? 0 : wallTime(Math.max(blockedUntil, networkUntil)));
        let waitUntil = Math.max(accountWait, paused());
        if ((!uploads || waitUntil > deps.now()) && owner !== GUEST && confirmedAccount()) {
            const throttled = Math.max(accountWait, force ? 0 : wallTime(blockedUntil)) > deps.now();
            for (const trip of ordinary ? await deps.store.trips(owner) : exceptions) {
                if (!trip.publication) continue;
                const live = await publication();
                if (uploads && !throttled && repeatsForShare(trip, live)) await turn(trip, false);
                else await live?.check(trip);
                if (needsSignIn) return;
            }
            // Renewal or withdrawal may just have started an account-wide cooldown, and an answer ends the network's wait.
            if (uploads || discards) waitUntil = Math.max(paused(), await accountDelay(owner), sharedDelay(owner));
        }
        if (!uploads && !discards) return change({ status: 'idle', waiting: await countWaiting() });
        if (waitUntil > deps.now()) return change({ status: 'waiting', retryAtMs: waitUntil });

        change({ status: 'sending', retryAtMs: undefined });
        const stopped = discards && (await sendDiscards(owner, force)) === 'stop';
        // A discard can remove a walk from the list we just read. Otherwise reuse it under this round's lock.
        const candidates = ordinary || discards ? undefined : exceptions;
        const trips = (stopped || !uploads ? [] : (candidates ?? (await deps.store.trips(owner))))
            .filter((trip) => !trip.failed && (ordinary || trip.publication || mode(trip, device) === 'live'))
            .sort((a, b) => Number(!a.publication) - Number(!b.publication) || a.startedAtMs - b.startedAtMs);
        sharedWalks = trips.filter((trip) => trip.publication).map((trip) => trip.uuid);
        for (const trip of trips) if ((await turn(trip, force)) === 'stop') break;
        const waiting = await countWaiting();
        // A stop sets its own status. Otherwise the round ended well, unless a walk is waiting on its
        // own: that is shown as a pause.
        const ends = [...walkWaits.values()].map((one) => one.until).filter((until) => until > steady());
        change({
            waiting,
            ...(state.status !== 'sending'
                ? {}
                : ends.length > 0
                  ? { status: 'waiting' as const, retryAtMs: wallTime(Math.min(...ends)) }
                  : { status: 'idle' as const }),
        });
    }

    /** A round under the browser's lock; a store that fails is a pause like a lost network, never a rejection. */
    async function run(force: boolean) {
        try {
            const worked = async () => (await round(force), true);
            // `undefined` is another tab holding the lock: it is sending, and what this tab would add is a second voice on
            // the same walk, so this round is skipped.
            await (deps.lock ? deps.lock.run(worked, { wait: force }) : worked());
        } catch {
            backOff();
        }
    }

    /** Makes `job` the thing that is running here until it ends, whatever it ends with. */
    function occupy(job: Promise<unknown>): Promise<void> {
        const mine = job.then(
            () => undefined,
            () => undefined,
        );
        running = mine;
        void mine.then(() => void (running === mine && (running = null)));
        return mine;
    }

    return {
        prepareWalk(uuid, current) {
            return this.exclusive(async () => {
                const owner = deps.owner();
                const active = () =>
                    current() && deps.owner() === owner && confirmedAccount() && deps.recording?.(uuid) !== false;
                if (owner === GUEST || !active() || needsSignIn || !deps.api.live || !deps.lock || deps.lock.localOnly)
                    return;
                since = erased(owner);
                const wait = Math.max(
                    wallTime(Math.max(blockedUntil, networkUntil)),
                    await accountDelay(owner),
                    sharedDelay(owner),
                );
                if (wait > deps.now()) return;
                const trip = await deps.store.trip(uuid);
                if (
                    !trip?.running ||
                    trip.owner !== owner ||
                    trip.failed ||
                    trip.publication ||
                    trip.created ||
                    !active()
                )
                    return;
                await sendTrip(trip, false, false, active);
            });
        },
        shareWalk(uuid, observed, decision) {
            // The sheet may change while the recording tab waits for the sync lock.
            const confirmed = { ...observed };
            const choice: Decision =
                'username' in decision
                    ? { username: decision.username, operation: decision.operation }
                    : 'public_mask' in decision
                      ? {
                            public_mask: decision.public_mask,
                            route: decision.public_mask
                                ? decision.route?.map((line) => line.map(([lon, lat]) => [lon, lat]))
                                : undefined,
                        }
                      : { mode: decision.mode, friends: [...decision.friends] };
            const fence = consentVersion(uuid);
            const authority = crypto.randomUUID();
            deps.lock?.reserve?.(uuid, authority);
            const initial = Promise.all([deps.store.trip(uuid), zoneSnapshot(deps.store)]).catch(() => undefined);
            return this.exclusive(async () => {
                const [trip, snapshot] = (await initial) ?? [];
                let accepted = false;
                try {
                    if (
                        !trip ||
                        !snapshot ||
                        mode(trip, snapshot.upload) !== 'live' ||
                        (await deps.lock?.holder?.(uuid, authority)) !== 'local' ||
                        deps.recording?.(uuid) === false
                    )
                        return { status: 412 };
                    const live = await publication();
                    if (!live) return unavailable;
                    const result = await live.consent(
                        uuid,
                        confirmed,
                        choice,
                        authority,
                        fence,
                        trip.cancelledConsent,
                        snapshot.key,
                    );
                    accepted = result.status === 200 || result.status === 201;
                    if (accepted && trip.publication?.authority) await revokeLive(uuid, trip.publication.authority);
                    return result;
                } finally {
                    if (!accepted) await revokeLive(uuid, authority);
                }
            });
        },
        async stopSharing(uuid, notifyFence) {
            // A delayed response must not buy another batch or lease before Stop wins the Web Lock.
            const owner = deps.owner();
            const [, fenced] = await Promise.all([cancelConsent(uuid), fenceWithdrawal(deps.store, uuid, owner)]);
            // The durable state distinguishes a preflight over an established grant from a
            // staged confirmation whose start is still unknown, even while the upload lock is busy.
            if (
                fenced?.owner === owner &&
                fenced.publication?.stopping &&
                fenced.publication.withdrawalUntil !== undefined
            )
                notifyFence?.(fenced.publication.withdrawalUntil);
            return this.exclusive(async () => {
                const trip = await deps.store.trip(uuid);
                if (!trip?.publication) clearWithdrawal(uuid);
                if (!trip || trip.owner !== deps.owner() || trip.owner !== owner) return { status: 412 };
                if (!trip.publication) return { status: 204 };
                // Absence is an observation too. A later explicit choice is outside this Stop.
                const observed = fenced?.publication;
                if (
                    !observed ||
                    observed.epoch !== trip.publication.epoch ||
                    observed.generation !== trip.publication.generation ||
                    observed.authority !== trip.publication.authority ||
                    observed.confirmation !== trip.publication.confirmation ||
                    observed.permit !== trip.publication.permit
                )
                    return { status: 412 };
                return (await publication())?.stop(trip) ?? unavailable;
            });
        },
        audience(uuid, current) {
            return this.exclusive(async () => {
                if (current && !current()) return unavailable;
                const trip = await deps.store.trip(uuid);
                if (!trip || trip.owner !== deps.owner() || !confirmedAccount() || !deps.api.live)
                    return { status: 412 };
                return (await publication())?.audience(trip, current) ?? unavailable;
            });
        },
        zonesChanged() {
            return this.exclusive(async () => {
                for (const trip of await deps.store.trips(deps.owner()))
                    if (trip.publication) await (await publication())?.check(trip);
            });
        },
        get state() {
            return state;
        },
        subscribe(listener) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        tick() {
            // Work that holds the sync off is the caller's own: a beat that comes meanwhile has nothing to wait for.
            if (holding) return Promise.resolve();
            return running ?? occupy(run(false));
        },
        async flush() {
            await running;
            return occupy(run(true));
        },
        async refresh() {
            change({ waiting: await countWaiting() });
        },
        exclusive<T>(work: () => Promise<T>): Promise<T> {
            const before = running;
            wanted++;
            const held = async () => {
                holding = true;
                try {
                    return await work();
                } finally {
                    holding = false;
                }
            };
            const job = (async () => {
                await before;
                // Its turn has come here. Another tab may still hold the lock, and no round begins in this one meanwhile.
                wanted--;
                return deps.lock ? ((await deps.lock.run(held, { wait: true })) as T) : held();
            })();
            void occupy(job);
            return job;
        },
    };
}
