// One question to our own server about one cell, and what is kept of its answer: the request, when the cell may be asked
// about again, what a failure holds back and how long an old answer is shown.
//
// What may be asked at all is not decided here. The gate (`client.ts`) says which cell, is asked once more before a
// request leaves, and hears of every time that comes. A request carries no cookie, no referrer and only that cell.
import type { Zone } from '../record/types';

/** How long the map must have stayed on a new cell: a run of flicks asks once. */
export const SETTLE_MS = 400;
/** After this long a request is given up. */
export const TIMEOUT_MS = 10_000;
/** The wait after a failure, and before an old forecast is asked about again. */
export const RETRY_MS = 5 * 60_000;
/** The longest a timer is set for. One past 2^31 ms fires at once, and a client's clock can be weeks behind. */
const LONGEST_WAIT_MS = 60 * 60_000;

/** What is particular to one of the questions. */
export interface Kind<A> {
    /** The address that asks about `key`, the cell as a query. */
    address: (key: string) => string;
    /** The body as an answer, or `null` when it is not one. */
    parse: (body: unknown) => A | null;
    /** How long past `expires` an answer is shown. */
    keptFor: number;
    /** When the cell of an answer may be asked about again. */
    again: (answer: A, now: number) => number;
    /** The next time that what is shown of an answer changes by itself, before it expires. */
    changes?: (answer: A, now: number) => number;
}

/** An answer as it is held: `old` where no newer one was to be had. */
export interface Held<A> {
    answer: A;
    old: boolean;
}

/** What the gate answers a question with. */
export interface Gate {
    // Properties and not methods: they are called without the object.
    /** The hidden zones as stored now, or `null` where they cannot be read. */
    zones: () => Promise<readonly Zone[] | null>;
    /** Whether nothing may be asked for `cell`, with the zones as just read (`memory.ts`). */
    holds: (zones: readonly Zone[], cell: string) => boolean;
    /** A request about `cell` is leaving. */
    told: (cell: string) => void;
    /** What was about to leave may not any more: the gate looks again. */
    refused: () => unknown;
    /** A time has come: what is shown changes, or the cell may be asked about again. */
    due: () => void;
}

/** A request that waits to leave (`sent` false) or for its answer. */
interface Asking {
    key: string;
    abort: AbortController;
    sent: boolean;
}

/**
 * Until when nothing may be asked of one route, after a `429` or a `404` (`Infinity`). The server counts by route, so
 * every question to the same one is given the same.
 */
export interface Hold {
    until: number;
}

/**
 * One question. `changed` hears what is held for a key, `null` for nothing; `renewing` while a newer answer is on its way
 * to being asked for.
 */
export function createQuestion<A extends { expires: string; stale?: boolean }>(
    kind: Kind<A>,
    gate: Gate,
    changed: (key: string, held: Held<A> | null, renewing: boolean) => void,
    hold: Hold = { until: 0 },
) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asking: Asking | undefined;
    /** Since when the map has stood on the key that waits to leave: looking there again does not start the wait over. */
    let settling: { key: string; since: number } | undefined;
    /** The last answer, and when its key may be asked about again. */
    let kept: { key: string; answer: A; again: number } | undefined;
    /** The keys that failed, and until when they are left alone. */
    const failed = new Map<string, number>();

    function drop() {
        asking?.abort.abort();
        asking = undefined;
    }

    const tooOld = (answer: A, now: number) => now >= Date.parse(answer.expires) + kind.keptFor;

    /**
     * Shows what is held for `key`, and comes back when that changes by itself, when it expires or gets too old, or at
     * `again`. An answer past its expiry is old, except for the moment a newer one is `renewing` it.
     */
    function present(key: string, again: number, renewing = false) {
        const now = Date.now();
        const entry = kept?.key === key ? kept : undefined;
        const answer = entry && !tooOld(entry.answer, now) ? entry.answer : null;
        let changes = Infinity;
        if (answer) {
            const expires = Date.parse(answer.expires);
            const expired = now >= expires;
            const old = !!answer.stale || failed.has(key) || (expired && !renewing);
            changed(key, { answer, old }, renewing);
            changes = Math.min(kind.changes?.(answer, now) ?? Infinity, expired ? expires + kind.keptFor : expires);
        } else {
            changed(key, null, renewing);
        }
        const at = Math.min(changes, again);
        clearTimeout(timer);
        if (Number.isFinite(at)) {
            const wait = Math.min(LONGEST_WAIT_MS, Math.max(1000, at - now));
            timer = setTimeout(gate.due, wait);
        }
    }

    async function ask(key: string, cell: string) {
        const abort = new AbortController();
        const mine: Asking = { key, abort, sent: false };
        asking = mine;
        if (settling?.key !== key) settling = { key, since: Date.now() };
        const rest = settling.since + SETTLE_MS - Date.now();
        await new Promise((resolve) => setTimeout(resolve, rest));
        if (asking !== mine) return;
        // The zones may have changed while it waited, with nothing to say so: it leaves only if they are as they were.
        const known = await gate.zones();
        if (asking !== mine) return;
        if (!known || gate.holds(known, cell)) {
            asking = undefined;
            await gate.refused();
            return;
        }
        // Another question to the route may have been told to wait while this one did.
        if (Date.now() < hold.until) {
            asking = undefined;
            present(key, hold.until);
            return;
        }
        mine.sent = true;
        settling = undefined;
        gate.told(cell);
        const limit = setTimeout(() => abort.abort(), TIMEOUT_MS);
        let status = 0;
        let retryAfter = 0;
        let answer: A | null = null;
        try {
            const response = await fetch(kind.address(key), {
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                mode: 'same-origin',
                headers: { Accept: 'application/json' },
                signal: abort.signal,
            });
            status = response.status;
            retryAfter = Number(response.headers.get('Retry-After')) || 0;
            if (response.ok) answer = kind.parse(await response.json());
        } catch {
            // Offline, given up or not JSON: a failure like any other.
        }
        clearTimeout(limit);
        // A newer place, or a map no longer in use, took this question back.
        if (asking !== mine) return;
        asking = undefined;
        const now = Date.now();
        let again: number;
        if (answer) {
            again = kind.again(answer, now);
            failed.delete(key);
            kept = { key, answer, again };
        } else {
            if (status === 429) hold.until = Math.max(hold.until, now + Math.max(RETRY_MS, retryAfter * 1000));
            again = status === 404 ? Infinity : Math.max(hold.until, now + RETRY_MS);
            if (status === 404) hold.until = Infinity;
            failed.set(key, again);
            if (kept?.key === key) kept.again = again;
        }
        present(key, again);
    }

    function stop() {
        clearTimeout(timer);
        drop();
    }

    return {
        /**
         * A new look begins: no timer of the last one runs on, and what has not left waits for it. With the map out of
         * use (`inUse` false), everything on its way is taken back.
         */
        halt(inUse: boolean) {
            clearTimeout(timer);
            if (!inUse || !asking?.sent) drop();
            if (!inUse) settling = undefined;
        },
        /**
         * The gate found the cell `key` allowed to be shown; `holding`, that nothing may be asked about it, at an expiry
         * either.
         */
        async consider(key: string, cell: string, holding: boolean) {
            // A request that has already left for this cell is waited for, whatever has changed since. What is shown of
            // the cell meanwhile is shown again.
            if (asking?.key === key) {
                if (kept?.key === key) present(key, Infinity, true);
                return;
            }
            drop();
            // What the device has for a held cell stays while it lasts.
            if (holding) return present(key, Infinity);
            if (kept?.key === key && Date.now() < kept.again) return present(key, kept.again);
            const wait = Math.max(hold.until, failed.get(key) ?? 0);
            if (Date.now() < wait) return present(key, wait);
            // While the newer one is fetched: what is kept of this cell, as it is now. Another cell's answer stays for that
            // moment, unless it has been kept too long.
            if (kept && (kept.key === key || tooOld(kept.answer, Date.now()))) present(key, Infinity, true);
            await ask(key, cell);
        },
        /** Takes back what waits or is on its way. */
        drop,
        /** Nothing more is asked and no timer runs. */
        stop,
        /** "Remove everything from this device": the answers and the failures say where the map looked. */
        forget() {
            stop();
            settling = kept = undefined;
            failed.clear();
        },
    };
}
