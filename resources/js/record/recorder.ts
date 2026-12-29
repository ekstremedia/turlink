// The recorder: a walk, fix by fix (R11 to R19 of `docs/map-screen.md`). A state machine over
// a position feed, with everything it touches handed in (the clock, the feed, the store, the wake lock, the tab lock, the
// measure of metres, the settings, the zones), so that a test drives it without a browser and the page gives it the real ones.
//
// What it promises:
//   * a fix is in IndexedDB before the next one is taken (fixes are handled one at a time, in order), so a crash or a closed
//     tab loses at most the fix in flight;
//   * a fix worse than 150 m is dropped before anything sees it, and fixes come no faster than the person's interval (R18);
//   * a fix inside a hidden zone is kept as an original for the person's own line and export, and is NEVER queued: the queue
//     is the only thing the upload reads (R19);
//   * after a break (a zone, a reload, a pause) the next queued point says `new_segment`, and no distance is counted across it;
//   * one tab records one walk (a Web Lock held while recording OR paused), and a recording left running is found again after
//     a reload, asking first when more than 30 minutes have passed (R15);
//   * a recording left alone is asked about once and never stopped by itself (R14, `still.ts`), and not while it is paused;
//   * a walk is in one of three states, idle, recording and paused (R13; `resume` is the question after a long gap). Pause
//     stops the position feed, the screen lock and the clock and drops every fix that arrives after the press; Continue starts
//     a new segment; a paused walk comes back paused after a reload and records nothing until Continue; a pause that lasts
//     30 minutes is reminded of once (`tick`). Finish is not here: the page asks the person first, and then calls `stop` (Save)
//     or `discardWalk`.
//
// The upload is not here: it reads the queue and the trip record (`sync.ts`).
import { pendingDiscards, queueDiscard } from './discards';
import { stillStep, type Still } from './still';
import { clearStop, pendingStopKey, stopKey, type Store } from './store';
import {
    GUEST,
    type Fix,
    type GeoFix,
    type Metres,
    type Owner,
    type QueueEntry,
    type Settings,
    type TripRecord,
    type WirePoint,
} from './types';
import { insideAnyZone } from './zones';

/** A fix worse than this is dropped (R18, the app's rule too). */
const MAX_H_ACC_M = 150;
/** More than this since the last fix of a recording found after a reload, and the person is asked first (R15). */
const RESUME_ASK_AFTER_MS = 30 * 60_000;
/**
 * A fix may be this far ahead of the device's clock (R18). Chrome on Android gives a GPS fix the satellites' time, and a phone
 * without a network can be behind it. More is a clock, or a fix, that says nothing about when the person was there.
 */
const MAX_AHEAD_MS = 10 * 60_000;
/** After this many fixes in a row that were refused for their time, the person is told that the clock is wrong. */
const TELL_CLOCK_AFTER = 10;
/** A walk paused for this long gets one reminder (R13). */
const PAUSE_REMIND_AFTER_MS = 30 * 60_000;

/**
 * The running time of a walk at `now` (R13, R36): what was counted before the clock last started, and the time since. The
 * clock is stopped while the walk waits for its first fix, is paused, or is being asked about after a long gap.
 */
export function runningMs(trip: TripRecord, now: number): number {
    // Records made before the running time existed have none.
    const before = trip.runMs ?? 0;
    return before + (trip.clockFromMs === undefined ? 0 : Math.max(0, now - trip.clockFromMs));
}

/** The position feed. A recorder joining the map needs a new reading even when standing still. */
export interface Geo {
    watch(
        onFix: (fix: GeoFix) => void,
        onError: (code: 'denied' | 'unavailable') => void,
        source?: 'recorder',
    ): () => void;
}

/** What the recorder needs from the page. */
export interface RecorderDeps {
    store: Store;
    geo: Geo;
    /** The screen wake lock: `acquire` may fail quietly (the browser refuses it, or has none). */
    wake: { acquire(): Promise<void>; release(): void };
    /** One tab records at a time. `acquire` says whether this tab got it. */
    lock: { acquire(): Promise<boolean>; release(): void };
    now(): number;
    uuid(): string;
    distance: Metres;
    settings(): Settings;
    /** A temporary store cannot certify that a fix is outside the device's zones. */
    zonesAvailable?: boolean;
    /** Whose walk this is: read when a walk starts or is looked for. */
    owner(): Owner;
    /** Reject a delayed start or recovery even if the first account has already returned. */
    ownerVersion?(): number;
    utcOffsetS(): number;
    lang(): string;
}

/** Where the recorder is, for the screen. */
export interface RecorderState {
    /**
     * `paused` is the person's pause (or a lost permission); `resume` is the question after a long gap:
     * continue, or stop and save (R15).
     */
    phase: 'idle' | 'recording' | 'paused' | 'resume';
    /** An owner change conceals the walk immediately. Protect the page until the device write finishes. */
    stopping?: boolean;
    trip: TripRecord | null;
    /** The whole walk's distance in metres, hidden stretches included. */
    distanceM: number;
    /** The walk's line as `[lon, lat]` segments, hidden stretches included: the person's own map. */
    line: Array<Array<[number, number]>>;
    /**
     * The height of every fix of the line, in the same segments and order (`null` for a fix with no height): what the ascent
     * and the height profile are made from (R36).
     */
    heights: Array<Array<number | null>>;
    /** The time of each of those fixes, in epoch milliseconds: the heights are smoothed by them (R48). */
    times: number[][];
    /** The latest fix that was kept. */
    last: GeoFix | null;
    /** `clock`: the device's clock is so wrong that no fix can be placed in the walk. It ends with the next fix kept. */
    error?: 'denied' | 'unavailable' | 'clock' | 'storage';
    /** The "Still recording?" question is up (R14). */
    still: boolean;
    /** The reminder after 30 minutes of pause is up (R13). */
    reminder: boolean;
    /** Whole minutes since the last fix, while `phase` is `resume`. */
    gapMinutes?: number;
}

export interface Recorder {
    readonly state: RecorderState;
    /** Calls back after every change of `state`. Returns what ends the subscription. */
    subscribe(listener: () => void): () => void;
    start(): Promise<'started' | 'busy' | 'other-tab'>;
    /**
     * Pauses the walk (R13): the feed, the screen lock and the clock stop, a fix that arrives after the press is dropped, and
     * the walk stays open (and the tab's). The fix being written when the press comes is written first.
     */
    pause(): Promise<void>;
    /** Goes on after a pause: the position is asked for again, and the first fix kept starts a new segment. */
    continue(): Promise<void>;
    /**
     * Ends the walk now (Save, R13), with the name the person typed if any (stored as typed, never replaced). A paused walk ends
     * at the moment of the pause. `null` when it never had a fix, and nothing is kept. Rejects, the walk still going, when the
     * end cannot be written.
     */
    stop(options?: { name?: string }): Promise<TripRecord | null>;
    /**
     * Throws the walk away (Discard, R13): the feed ends, the fix being written is written and then goes with the rest, and
     * the trip, its originals and its queue are deleted. Gives back the record as the store held it (whether the server may
     * hold the trip is in it), or `null` for no walk or cancellation. For a device-only discard, pass the last check
     * before deletion. Without it, the deletion is already committed and the feed must end even on storage failure.
     */
    discardWalk(commit?: () => boolean): Promise<TripRecord | null>;
    /**
     * A reading of the map's own dot, whether or not a walk is taken: it tells how far the clock is behind the fixes, so that
     * one from before the next press is known as such. Nothing of it is kept.
     */
    hear(fix: GeoFix): void;
    /** Resolves when every fix that has arrived is written. */
    idle(): Promise<void>;
    /** Looks for a walk this owner left running or paused, and picks it up. */
    recover(): Promise<'none' | 'resumed' | 'paused' | 'ask' | 'other-tab'>;
    /**
     * Looks at the wall clock: a paused walk that has been paused for 30 minutes gets its one reminder (`state.reminder`). The
     * page calls it on its beat; a walk found paused long ago shows it at once.
     */
    tick(): void;
    /** The page showed the reminder: only now is it written down as given, so that a hidden one is still due after a reload. */
    reminded(): void;
    /** The reminder was answered or closed: it is not shown again for this pause. */
    dismissReminder(): void;
    /**
     * Moves a walk to another uuid. The sync does it when the server no longer has the trip (R24); for the walk being recorded
     * it goes through here so that it happens between two fixes, and the recorder writes the next one to the new uuid.
     */
    rekey(from: string, to: string): Promise<boolean>;
    /**
     * Stops the walk being recorded for `owner` and throws it away, the fix being written included: the account was deleted
     * (R24), and a fix written after its data was removed would make the walk again. Another owner's walk is left alone.
     */
    discard(owner: Owner): Promise<void>;
    /** Immediately hide and end a walk whose owner's cookie was replaced. A failed save stays on the device. */
    lockWalk(): Promise<boolean>;
    /**
     * The page goes without being unloaded (Back within the site): as after a reload, the feed, the screen and the tab's lock go
     * and the walk stays in the store as running, for the next page to pick up (`recover`). This recorder never records again.
     * Resolves when what had arrived is written and the lock is free.
     */
    suspend(): Promise<void>;
    /** Answer "continue" to the question after a long gap. */
    resume(): Promise<void>;
    /** Answer "stop" to the question after a long gap: the walk ends at its last fix. */
    stopFromResume(): Promise<TripRecord | null>;
    /** Answer "continue" to "Still recording?". */
    stillContinue(): void;
    /** Answer "stop" to "Still recording?": the walk ends where the movement ended, and the stretch after it is dropped. */
    stillStop(): Promise<TripRecord | null>;
}

/** The point the contract sends for a fix: only the keys the fix has. */
function wirePoint(fix: GeoFix, newSegment: boolean): WirePoint {
    const point: WirePoint = { t: fix.t, lat: fix.lat, lon: fix.lon };
    for (const key of ['ele', 'h_acc', 'v_acc', 'speed', 'bearing'] as const) {
        if (fix[key] !== undefined) point[key] = fix[key];
    }
    if (newSegment) point.new_segment = true;
    return point;
}

const geoFix = (fix: Fix): GeoFix => {
    const { n: _n, hidden: _hidden, gap: _gap, uploadBreak: _uploadBreak, ...rest } = fix;
    return rest;
};

/**
 * The walk a page finds still being recorded: the owner's own, and else a guest's. Whoever signs in during a walk goes on
 * with it as the guest's (R10a), and the page that opens after that must find it too.
 */
export async function walkToRecover(store: Store, owner: Owner): Promise<TripRecord | undefined> {
    const running = async (of: Owner) => (await store.trips(of)).find((trip) => trip.running);
    return (await running(owner)) ?? (owner === GUEST ? undefined : running(GUEST));
}

export function createRecorder(deps: RecorderDeps): Recorder {
    const listeners = new Set<() => void>();
    let state: RecorderState = idleState();
    let stopWatching: (() => void) | null = null;
    let wakeHeld = false;
    /** Fixes are written one at a time, in the order they arrived. */
    let tail: Promise<void> = Promise.resolve();
    // The walk in progress, as the next fix needs it:
    let lastKept: Fix | null = null;
    let rule: Still | null = null;
    /** The next fix follows a break of the recording (a reload, a pause): it starts a new segment. */
    let afterGap = false;
    let pendingBreak = false;
    /** How far the latest reading was ahead of the device's clock as it came: the least that the clock is behind. */
    let ahead = 0;
    // The browser can deliver a retired watch's callbacks even after a different owner started a new watch.
    let feed = 0;
    let starting = false;
    let locked = false;
    /** The page has gone (`suspend`): what was still under way starts no feed and keeps no lock. */
    let gone = false;

    /** Serialize changes, reporting the original error to the caller without poisoning later fixes or owner cleanup. */
    function enqueue<T>(work: () => Promise<T>): Promise<T> {
        const operation = tail.then(work);
        tail = operation.then(
            () => undefined,
            () => change({ error: 'storage' }),
        );
        return operation;
    }

    function sameOwner(owner: Owner) {
        const version = deps.ownerVersion?.();
        return () => owner === deps.owner() && version === deps.ownerVersion?.();
    }

    function idleState(): RecorderState {
        return {
            phase: 'idle',
            trip: null,
            distanceM: 0,
            line: [],
            heights: [],
            times: [],
            last: null,
            still: false,
            reminder: false,
        };
    }

    function change(next: Partial<RecorderState>) {
        state = { ...state, ...next };
        listeners.forEach((listener) => listener());
    }

    function reset() {
        lastKept = null;
        rule = null;
        afterGap = false;
        pendingBreak = false;
        change({ ...idleState(), error: state.error });
    }

    /** Whether a reading is not too far ahead of the clock to believe; `ahead` follows those that are not. */
    function hear({ t }: GeoFix) {
        const lead = t - deps.now();
        if (!(lead <= MAX_AHEAD_MS)) return false;
        ahead = Math.max(0, lead);
        return true;
    }

    /**
     * Tells the fixes taken after this moment, the press, from those before it: a continuous map watch may deliver a sample
     * captured during the previous pause. The press has a time by the clock and, where that is behind, a later one by the
     * fixes. A fix between the two is from before the press, unless the clock was put right since. Then the next fix is as much
     * later as the clock is, while readings that were held back come all at once.
     */
    function sincePress() {
        const pressed = deps.now();
        let from = pressed + ahead;
        let doubted: { t: number; at: number } | null = null;
        return ({ t }: GeoFix) => {
            if (t >= from) return true;
            if (!(t >= pressed)) return false;
            const at = deps.now();
            const inStep = doubted !== null && t > doubted.t && at - doubted.at >= (t - doubted.t) / 2;
            if (inStep) from = pressed;
            doubted = { t, at };
            return inStep;
        };
    }

    /** Starts the feed for `trip`. The caller holds the tab's lock, which `release` gives back. */
    function begin(trip: TripRecord) {
        if (locked || gone) return;
        const active = ++feed;
        const isNew = sincePress();
        let refused = 0;
        stopWatching = deps.geo.watch(
            (fix) => {
                if (active !== feed) return;
                if (!hear(fix) || !isNew(fix)) {
                    // A bad clock cannot advance sampling or prove an uninterrupted public segment.
                    const tell = ++refused >= TELL_CLOCK_AFTER;
                    void enqueue(async () => {
                        if (active !== feed) return;
                        pendingBreak = true;
                        if (tell) change({ error: 'clock' });
                    });
                    return;
                }
                refused = 0;
                // Begin the device read at receipt. A queued write or a missed tab signal
                // must not let a subsequent zone removal expose this original.
                const hidden = hiddenAtCapture(fix);
                void enqueue(() => take(fix, hidden));
            },
            (code) => {
                if (active === feed) void enqueue(() => lose(code));
            },
            'recorder',
        );
        if (deps.settings().screen) {
            wakeHeld = true;
            void deps.wake.acquire().catch(() => {});
        }
        change({ phase: 'recording', trip, error: undefined, reminder: false });
    }

    /** Lets the feed and the screen go; the tab's lock stays (a paused walk is still the tab's). */
    function quiet() {
        feed++;
        stopWatching?.();
        stopWatching = null;
        if (wakeHeld) deps.wake.release();
        wakeHeld = false;
    }

    /** Takes the tab's lock, unless the page went while it was asked for. */
    async function acquire() {
        if (gone || !(await deps.lock.acquire())) return false;
        if (gone) deps.lock.release();
        return !gone;
    }

    /** Lets the feed, the screen and the tab's lock go. */
    function release() {
        quiet();
        deps.lock.release();
    }

    /**
     * Pauses the walk at `at`: the feed and the screen go, the running time up to `at` is stored with the moment of the pause,
     * and the 30-minute reminder starts counting. Does not wait for the fix being written: the person's press waits for it
     * (`pause`), a lost permission is already in the line of fixes.
     */
    async function enterPause(at: number, error?: 'denied') {
        quiet();
        const held = state.trip!;
        const updated = await deps.store.updateTrip(held.uuid, {
            ...progress(held),
            runMs: runningMs(held, at),
            clockFromMs: undefined,
            pausedAtMs: at,
            pauseReminded: false,
        });
        // The "Still recording?" question and the reminder belong to a recording: a pause takes them away.
        change({ phase: 'paused', trip: updated ?? held, still: false, reminder: false, ...(error ? { error } : {}) });
    }

    /** Retire any pre-GPS link in the same transaction that checks for originals and removes the empty walk. */
    function dropEmpty(held: TripRecord) {
        return queueDiscard(deps.store, held.owner, held.uuid, undefined, undefined, 'empty');
    }

    /**
     * The feed failed. Permission refused or taken away ends the feed for good: a walk with no fix yet is dropped, one with fixes
     * is paused (R13) and Continue asks the browser again. "Unavailable" is a gap the feed may close.
     */
    async function lose(code: 'denied' | 'unavailable') {
        if (state.phase !== 'recording') return;
        if (code === 'denied') {
            // Nothing was recorded: nothing is kept, and the person is back where they were.
            if (state.trip?.nextN === 0) {
                quiet();
                const held = state.trip;
                try {
                    if (await dropEmpty(held)) {
                        release();
                        reset();
                        change({ error: 'denied' });
                        return;
                    }
                } catch {
                    return deferStop(held, deps.now());
                }
            }
            await enterPause(deps.now(), 'denied');
            return;
        }
        afterGap = true;
        change({ error: code });
    }

    /** A durable original advances these fields together even if updating the summary failed. */
    function progress({ nextN, lastFixMs, distanceM }: TripRecord) {
        return { nextN, lastFixMs, distanceM };
    }

    async function hiddenAtCapture(fix: GeoFix) {
        if (deps.zonesAvailable === false) return true;
        try {
            return insideAnyZone(await deps.store.zones(), fix, deps.distance);
        } catch {
            return true;
        }
    }

    async function take(fix: GeoFix, eligibility: Promise<boolean>) {
        const trip = state.trip;
        if (!trip || state.phase !== 'recording') return;
        // The map can keep the native watch alive between walks and deliver a buffered reading to the new feed.
        if (!Number.isFinite(fix.t) || fix.t < trip.startedAtMs) return;
        const hidden = await eligibility;
        // Thinning or a failed queue read/write can lose every hidden original.
        // Keep the break until a visible successor records it durably.
        pendingBreak ||= hidden;
        if (
            (fix.h_acc !== undefined && fix.h_acc > MAX_H_ACC_M) ||
            (lastKept && fix.t - lastKept.t < deps.settings().interval * 1000)
        )
            return;

        const gap = afterGap && lastKept !== null;
        const original: Fix = {
            n: trip.nextN,
            ...fix,
            hidden,
            ...(gap ? { gap: true } : {}),
            ...(pendingBreak && !hidden ? { uploadBreak: true } : {}),
        };
        // A break shows in the upload only after something was queued: the first point of a track is not a continuation. The
        // queue's own tail is read, not remembered: a zone made meanwhile (here or in another tab) may have cut the points
        // before this one, and a point that does not follow the queue's tail does not continue its line.
        const tail = await deps.store.queueLast(trip.uuid);
        const breaks =
            tail !== undefined && (pendingBreak || gap || (lastKept?.hidden ?? false) || tail.n !== lastKept?.n);

        await deps.store.appendFix(trip.uuid, original);
        // The original is written, so its number is spent whatever happens to its queueing: the next fix must not take it
        // (it would be written over the original) and the record moves on below even when the queueing failed.
        let refused: unknown = null;
        if (!hidden) {
            try {
                await deps.store.queueAppend(trip.uuid, { n: original.n, point: wirePoint(fix, breaks) });
            } catch (error) {
                refused = error;
            }
        }
        const stepM = lastKept && !gap ? deps.distance(lastKept, fix) : 0;
        // The upload changes its own fields of the same record meanwhile (`created`, `nextSeq`) and the end may come: only the
        // fields of this fix are changed, in one step. A walk that is gone (dropped with its account) is not made again.
        // The first fix kept starts the clock: waiting for the position is not running time (R13).
        const patch = {
            nextN: original.n + 1,
            lastFixMs: Math.min(fix.t, deps.now()),
            distanceM: trip.distanceM + stepM,
            clockFromMs: trip.clockFromMs ?? deps.now(),
        };
        const updated = await deps.store.updateTrip(trip.uuid, patch).catch((error) => {
            // The next fix, pause or stop repairs the summary. Never spend this durable sequence number a second time.
            refused = error;
            return { ...trip, ...patch };
        });
        if (!updated) {
            await deps.store.deleteTrip(trip.uuid);
            return;
        }
        const distanceM = updated.distanceM;

        const step = stillStep(rule, original, deps.distance);
        rule = step.state;
        lastKept = original;
        afterGap = false;
        pendingBreak = hidden;

        const line = state.line.map((segment) => segment.slice());
        const heights = state.heights.map((segment) => segment.slice());
        const times = state.times.map((segment) => segment.slice());
        if (gap || line.length === 0) {
            line.push([]);
            heights.push([]);
            times.push([]);
        }
        line[line.length - 1]!.push([fix.lon, fix.lat]);
        heights[heights.length - 1]!.push(fix.ele ?? null);
        times[times.length - 1]!.push(fix.t);
        change({
            trip: updated,
            distanceM,
            line,
            heights,
            times,
            last: fix,
            error: undefined,
            still: state.still || step.prompt,
        });
        if (refused) throw refused;
    }

    /** Complete a lagging summary from originals already committed before a reload. */
    function recoveredProgress(trip: TripRecord, originals: Fix[]) {
        const last = originals.at(-1);
        if (!last || last.n < trip.nextN) return trip;
        let distanceM = trip.distanceM;
        for (let i = Math.max(1, trip.nextN); i < originals.length; i++) {
            if (!originals[i]!.gap) distanceM += deps.distance(originals[i - 1]!, originals[i]!);
        }
        return { ...trip, nextN: last.n + 1, lastFixMs: Math.min(last.t, deps.now()), distanceM };
    }

    /** Loads a walk's originals into the state the next fix reads. */
    async function load(trip: TripRecord) {
        const originals = await deps.store.fixes(trip.uuid);
        // A crash between writing an original and queueing it: the original is the truth, the queue catches up.
        const tailOf = originals.at(-1);
        const queuedLast = await deps.store.queueLast(trip.uuid);
        // Only a fix outside every zone as they are NOW: a zone made after the write cut the entry from the queue and left the
        // original `hidden: false`, and queueing it again would send the point the person cut (R21).
        if (tailOf && !tailOf.hidden && (queuedLast?.n ?? -1) < tailOf.n && !(await hiddenAtCapture(tailOf))) {
            // With the break the fix would have had (as in `take`): after a hidden stretch, a gap, or a cut that took the point
            // before it (the queue's tail is not that point), and only when something is queued before it.
            const before = originals.at(-2);
            const breaks =
                queuedLast !== undefined &&
                (tailOf.uploadBreak === true ||
                    tailOf.gap === true ||
                    before?.hidden === true ||
                    queuedLast.n !== before?.n);
            const entry: QueueEntry = { n: tailOf.n, point: wirePoint(tailOf, breaks) };
            await deps.store.queueAppend(trip.uuid, entry);
        }
        lastKept = tailOf ?? null;
        rule = null;
        const line: Array<Array<[number, number]>> = [];
        const heights: Array<Array<number | null>> = [];
        const times: number[][] = [];
        for (const fix of originals) {
            if (fix.gap || line.length === 0) {
                line.push([]);
                heights.push([]);
                times.push([]);
            }
            line[line.length - 1]!.push([fix.lon, fix.lat]);
            heights[heights.length - 1]!.push(fix.ele ?? null);
            times[times.length - 1]!.push(fix.t);
            rule = stillStep(rule, fix, deps.distance).state;
        }
        // The question was asked (or not) in the page that closed: asking at the first fix again is better than never, so the
        // replay's own "asked" is not kept (R14).
        if (rule) rule = { ...rule, prompted: false };
        let next = recoveredProgress(trip, originals);
        // A recording found again: its clock ran to the last fix, and stops there until the walk goes on (R13). A paused walk's
        // clock stopped at the pause already.
        if (trip.pausedAtMs === undefined && trip.clockFromMs !== undefined) {
            const folded = {
                runMs: runningMs(trip, Math.max(trip.clockFromMs, next.lastFixMs)),
                clockFromMs: undefined,
            };
            await deps.store.updateTrip(trip.uuid, { ...progress(next), ...folded });
            next = { ...next, ...folded };
        } else if (next !== trip) await deps.store.updateTrip(trip.uuid, progress(next));
        // Recovery must not publish originals until the caller has rechecked the owner after the final write.
        return {
            trip: next,
            distanceM: next.distanceM,
            line,
            heights,
            times,
            last: tailOf ? geoFix(tailOf) : null,
            still: false,
            reminder: false,
        };
    }

    /** The clock starts now for a walk that goes on, when it has a fix to count from (else the first fix starts it). */
    async function startClock(trip: TripRecord): Promise<TripRecord> {
        if (trip.nextN === 0) return trip;
        const clock = { clockFromMs: deps.now() };
        await deps.store.updateTrip(trip.uuid, clock);
        return { ...trip, ...clock };
    }

    /** A failed metadata update may leave a durable original ahead of nextN. Only an empty store permits deletion. */
    async function finishRecorded(held: TripRecord, endedAtMs: number, name?: string): Promise<TripRecord | null> {
        if (!held.nextN) {
            const last = (await dropEmpty(held)) ? undefined : (await deps.store.fixes(held.uuid)).at(-1);
            if (!last) {
                release();
                reset();
                return null;
            }
            held = { ...held, nextN: last.n + 1, lastFixMs: Math.min(last.t, deps.now()) };
        }
        return finish(endedAtMs, name, held);
    }

    /** Remember an involuntary stop independently of the trip update. A quick return must never restart its feed. */
    async function deferStop(trip: TripRecord, end: number) {
        try {
            await deps.store.putMeta(pendingStopKey(trip), end);
        } catch {
            // The failing update may be a full IndexedDB transaction. Keep a last-resort marker in this browser.
            try {
                localStorage.setItem(stopKey(trip.uuid), '1');
            } catch {
                /* Both stores refused the write. */
            }
        }
        release();
        reset();
        change({ error: 'storage' });
    }

    async function interrupt(trip: TripRecord, end: number) {
        try {
            const saved = await finishRecorded(trip, end);
            return saved !== null;
        } catch {
            await deferStop(trip, end);
            return null;
        }
    }

    /** Ends the walk at `endedAtMs` and gives it back. */
    async function finish(endedAtMs: number, name?: string, held = state.trip!): Promise<TripRecord> {
        // End and durable fix progress belong to the recorder. The upload's own fields stay untouched.
        const ended = await deps.store.updateTrip(held.uuid, {
            ...progress(held),
            running: false,
            endedAtMs,
            // The running time up to where the walk ended, and no clock after it.
            runMs: runningMs(held, endedAtMs),
            clockFromMs: undefined,
            pausedAtMs: undefined,
            pauseReminded: undefined,
            ...(name ? { typedName: name } : {}),
        });
        release();
        reset();
        return ended ?? { ...held, running: false, endedAtMs, ...(name ? { typedName: name } : {}) };
    }

    /** Writes down that this pause's reminder was shown. */
    function markReminded() {
        const trip = state.trip;
        if (state.phase !== 'paused' || !trip || trip.pauseReminded) return;
        change({ trip: { ...trip, pauseReminded: true } });
        void enqueue(async () => void (await deps.store.updateTrip(trip.uuid, { pauseReminded: true })));
    }

    /** Only a committed server marker or account erasure can stop GPS before the local delete succeeds. */
    async function drop(commit?: () => boolean): Promise<TripRecord | null> {
        if (state.phase === 'idle' || !state.trip) return null;
        if (!commit) quiet();
        return enqueue(async () => {
            if (!state.trip) return null;
            let record = state.trip;
            let failed = false;
            try {
                record = (await deps.store.trip(record.uuid)) ?? record;
                if (commit && !commit()) return null;
                await deps.store.deleteTrip(record.uuid);
            } catch (error) {
                // A device-only failure keeps the walk and feed available for retry. Never report it as discarded.
                if (commit) throw error;
                failed = true;
            }
            release();
            reset();
            if (failed) change({ error: 'storage' });
            return record;
        });
    }

    return {
        get state() {
            return locked ? { ...idleState(), stopping: true } : state;
        },
        async lockWalk() {
            if (locked || !state.trip) return false;
            // The last fix and the end can still be writing. No more fixes or display of the old owner's walk.
            locked = true;
            quiet();
            listeners.forEach((listener) => listener());
            try {
                return await enqueue(async () => {
                    const trip = state.trip;
                    if (!trip) return false;
                    const end = state.phase === 'resume' ? trip.lastFixMs : (trip.pausedAtMs ?? deps.now());
                    return (await interrupt(trip, end)) === true;
                });
            } finally {
                locked = false;
                listeners.forEach((listener) => listener());
            }
        },
        hear: (fix) => void hear(fix),
        subscribe(listener) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        idle: () => tail,

        rekey(from, to) {
            if (locked) return Promise.resolve(false);
            return enqueue(async () => {
                if (locked || !(await deps.store.rekey(from, to))) return false;
                if (state.trip?.uuid === from) change({ trip: { ...state.trip, uuid: to } });
                return true;
            });
        },

        async start() {
            if (locked || state.phase !== 'idle') return 'busy';
            const now = deps.now();
            const trip: TripRecord = {
                uuid: deps.uuid(),
                owner: deps.owner(),
                startedAtMs: now,
                running: true,
                utcOffsetS: deps.utcOffsetS(),
                lang: deps.lang(),
                nextN: 0,
                lastFixMs: now,
                distanceM: 0,
                runMs: 0,
                created: false,
                nextSeq: 0,
                endSent: false,
                pendingDeletes: [],
            };
            // A second press while the lock is being asked for must not start a second walk.
            if (starting) return 'busy';
            starting = true;
            const current = sameOwner(trip.owner);
            try {
                if (!(await acquire())) return 'other-tab';
                if (!current()) {
                    deps.lock.release();
                    return 'busy';
                }
                try {
                    await deps.store.putTrip(trip);
                } catch (error) {
                    deps.lock.release();
                    throw error;
                }
                if (!current()) {
                    // If deletion fails, recovery must also know that this empty walk was never meant to run.
                    await interrupt(trip, now);
                    return 'busy';
                }
            } finally {
                starting = false;
            }
            lastKept = null;
            rule = null;
            afterGap = false;
            pendingBreak = false;
            begin(trip);
            return 'started';
        },

        async pause() {
            if (locked || state.phase !== 'recording') return;
            const at = deps.now();
            // From the press on nothing the browser delivers is taken; what it delivered before is written first.
            quiet();
            await enqueue(async () => {
                // A lost permission may have paused the walk while the last fix was being written.
                if (state.phase === 'recording') await enterPause(at);
            });
        },

        async continue() {
            if (locked || state.phase !== 'paused' || !state.trip) return;
            const held = state.trip;
            const clock = held.nextN > 0 ? { clockFromMs: deps.now() } : {};
            const updated = await deps.store.updateTrip(held.uuid, {
                pausedAtMs: undefined,
                pauseReminded: undefined,
                ...clock,
            });
            // A walk that is gone from the store (its account was deleted) is not taken up again.
            if (!updated || state.trip?.uuid !== held.uuid || locked) return;
            // The first fix after a pause starts a new segment, is not measured from the last one before it, and the
            // "Still recording?" window begins empty (R13, R14).
            afterGap = true;
            rule = null;
            begin({ ...held, ...clock, pausedAtMs: undefined, pauseReminded: undefined });
        },

        async stop(options = {}) {
            if (locked || (state.phase !== 'recording' && state.phase !== 'paused')) return null;
            return enqueue(async () => {
                const trip = state.trip;
                if (!trip) return null;
                // A paused walk ends at the moment of its pause: the time since is not walking.
                return finishRecorded(trip, trip.pausedAtMs ?? deps.now(), options.name);
            });
        },

        discardWalk: drop,

        async discard(owner) {
            // An earlier lock may still be writing a final fix or stop marker. The account erase must run last.
            if (locked) return tail;
            if (state.phase === 'idle' || state.trip?.owner !== owner) return;
            locked = true;
            listeners.forEach((listener) => listener());
            try {
                await drop();
            } finally {
                locked = false;
                listeners.forEach((listener) => listener());
            }
        },

        async recover() {
            if (locked || state.phase !== 'idle') return 'none';
            const current = sameOwner(deps.owner());
            const candidate = await walkToRecover(deps.store, deps.owner());
            if (!candidate || !current()) return 'none';
            if (!(await acquire())) return 'other-tab';
            try {
                // Another tab may have completed a discard while this one was waiting for the lock.
                const discards = await pendingDiscards(deps.store, candidate.owner);
                const running = await deps.store.trip(candidate.uuid);
                if (!running?.running || running.owner !== candidate.owner || !current()) {
                    release();
                    return 'none';
                }
                const key = pendingStopKey(running);
                if (discards.includes(running.uuid)) {
                    await deps.store.deleteTrip(running.uuid);
                    release();
                    return 'none';
                }
                const fallback = localStorage.getItem(stopKey(running.uuid)) === '1' ? running.lastFixMs : null;
                const pending = (await deps.store.meta<number>(key)) ?? fallback;
                if (pending !== null) {
                    const held = recoveredProgress(running, await deps.store.fixes(running.uuid));
                    const saved = await interrupt(held, Math.max(pending, held.lastFixMs));
                    if (saved !== null) {
                        await deps.store.deleteMeta(key).catch(() => change({ error: 'storage' }));
                        clearStop(running.uuid);
                    }
                    return 'none';
                }
                if (!current()) {
                    release();
                    return 'none';
                }
                const loaded = await load(running);
                const { trip } = loaded;
                const gap = deps.now() - trip.lastFixMs;
                const resume = trip.pausedAtMs === undefined && gap <= RESUME_ASK_AFTER_MS;
                const started = current() && resume ? await startClock(trip) : trip;
                if (!current()) {
                    await interrupt(trip, trip.pausedAtMs ?? trip.lastFixMs);
                    return 'none';
                }
                change(loaded);
                afterGap = true;
                if (trip.pausedAtMs !== undefined) {
                    // Asks nothing and records nothing: only Continue records (R13). The tab's lock stays held.
                    change({ phase: 'paused', error: undefined });
                    return 'paused';
                }
                if (gap > RESUME_ASK_AFTER_MS) {
                    // The lock stays held while the person decides: no other tab records this walk meanwhile.
                    change({ phase: 'resume', gapMinutes: Math.floor(gap / 60_000) });
                    return 'ask';
                }
                begin(started);
                return 'resumed';
            } catch {
                // Unreadable markers and failed repairs both prevent GPS from restarting. Another attempt can take the lock.
                release();
                reset();
                change({ error: 'storage' });
                return 'none';
            }
        },

        async suspend() {
            gone = true;
            quiet();
            await tail;
            deps.lock.release();
        },

        async resume() {
            if (locked || state.phase !== 'resume') return;
            const trip = await startClock(state.trip!);
            if (locked || state.trip?.uuid !== trip.uuid) return;
            change({ gapMinutes: undefined });
            begin(trip);
        },

        async stopFromResume() {
            if (locked || state.phase !== 'resume' || !state.trip) return null;
            const trip = state.trip;
            return enqueue(() => finishRecorded(trip, trip.lastFixMs));
        },

        tick() {
            const trip = state.trip;
            if (state.phase !== 'paused' || !trip || trip.pausedAtMs === undefined) return;
            if (trip.pauseReminded || state.reminder) return;
            if (deps.now() - trip.pausedAtMs < PAUSE_REMIND_AFTER_MS) return;
            // Raised only: it is "given" (once for each pause, also across a closed page) when the page says it showed it
            // (`reminded`), so that one hidden behind another question, on a page that is then closed, is still due.
            change({ reminder: true });
        },

        reminded: markReminded,

        dismissReminder() {
            if (!state.reminder) return;
            // A reminder that is closed has been seen.
            markReminded();
            change({ reminder: false });
        },

        stillContinue() {
            change({ still: false });
        },

        async stillStop() {
            if (locked || state.phase !== 'recording' || !rule) return null;
            return enqueue(async () => {
                if (!state.trip || !rule) return null;
                const { uuid } = state.trip;
                const anchor = rule.anchor;
                // The running time is counted by the device's clock, which the anchor's own time can be ahead of.
                const end = anchor.t - ahead;
                await deps.store.dropFixesAfter(uuid, anchor.n);
                const { first, removed } = await deps.store.queueDropAfter(uuid, anchor.n);
                const originals = await deps.store.fixes(uuid);
                let distanceM = 0;
                originals.forEach((fix, i) => {
                    if (i > 0 && !fix.gap) distanceM += deps.distance(originals[i - 1]!, fix);
                });
                // The record as it is now, in one step: the upload's `nextSeq` is read here, not before the queue was cut. (The
                // page does this while no round of the upload is running: `Sync.exclusive`.) Points of the stretch that are
                // already on the server are deleted there, by seq, before anything else is sent.
                // After a lost reply the server may hold more than `nextSeq` says (`maybeSentTo`): the delete reaches as far as
                // that. The uploader blocks any late batch before it deletes that tail.
                const updated = await deps.store.updateTrip(uuid, (trip) => {
                    const sentTo = Math.max(trip.nextSeq, trip.maybeSentTo ?? 0);
                    return {
                        nextN: anchor.n + 1,
                        lastFixMs: end,
                        distanceM,
                        nextSeq: Math.min(trip.nextSeq, first),
                        truncatedUpload: trip.maybeSentTo !== undefined && first < trip.maybeSentTo,
                        pendingDeletes:
                            removed > 0 && trip.created && first < sentTo
                                ? [...trip.pendingDeletes, [first, sentTo - 1]]
                                : trip.pendingDeletes,
                    };
                });
                if (updated) change({ trip: updated });
                return finish(end);
            });
        },
    };
}
