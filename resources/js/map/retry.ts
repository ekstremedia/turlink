// When a part of a map that did not come is asked for again: its code, its style, its tiles. At once when the network is
// back, and after 5, 15, 45 and then every 60 seconds, because a phone in the mountains often counts as connected all the time
// and says nothing when its signal returns. A page that nobody looks at asks for nothing: what fell due is asked for when it
// is shown. What is asked for, and whether it came, is the caller's.

/** The wait after each try that failed; the last is repeated. */
const WAITS_MS = [5_000, 15_000, 45_000, 60_000];
/** How long a server that said "too many requests" is left alone. The answers that say so carry no other time (PMTiles). */
const LIMIT_MS = 60_000;
/** How long one try may take. A connection that hangs says nothing, and would stand in the way of every later try. */
export const TRY_MS = 15_000;
/** The same for a style and the scripts fetched beside it on a slow line. */
export const STYLE_MS = 30_000;

/**
 * Give up a read in time for the next try, even when the read ignores cancellation. Only race the data or code,
 * never the creation of a map itself: that would leave two maps when a late answer came.
 */
export async function inTime<T>(read: Promise<T>, ms = STYLE_MS, stop?: AbortController): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            const error = new DOMException('Map request timed out', 'TimeoutError');
            reject(error);
            stop?.abort(error);
        }, ms);
    });
    try {
        return await Promise.race([read, late]);
    } finally {
        clearTimeout(timer);
    }
}

/** The clock of one map's missing parts. */
export interface Retry {
    /** It did not come: it is asked for again when it is time. `limited`: the server said there were too many requests. */
    failed(limited?: boolean): void;
    /**
     * The network seems to work: what is missing is asked for within five seconds. It shortens one wait a minute at most, since
     * it may be said every few seconds beside something that cannot be had at all.
     */
    soon(): void;
    /** Nothing is missing any more. */
    done(): void;
    /** The map is gone. */
    dispose(): void;
}

/** Calls `again` when what is missing is to be asked for. Each call is answered with `failed` or `done`. */
export function createRetry(again: () => void): Retry {
    let missing = false;
    let waits = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** When the timer rings. By the page's own clock, as the others here: the time of day may be set back. */
    let at = 0;
    /** No try before this, after a limit. */
    let limitedUntil = 0;
    /** No wait is shortened before this. */
    let hintedUntil = 0;
    /** The time came while nobody looked. */
    let overdue = false;
    let gone = false;

    function wait(ms: number) {
        clearTimeout(timer);
        const now = performance.now();
        const left = Math.max(ms, limitedUntil - now);
        at = now + left;
        timer = setTimeout(ask, left);
    }

    function ask() {
        clearTimeout(timer);
        timer = undefined;
        overdue = document.hidden;
        if (!overdue) again();
    }

    function online() {
        if (!missing) return;
        waits = 0;
        // The connection has nothing to do with a limit.
        if (performance.now() < limitedUntil) wait(0);
        else ask();
    }

    function shown() {
        if (overdue && !document.hidden) ask();
    }

    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', shown);

    function done() {
        missing = overdue = false;
        waits = 0;
        clearTimeout(timer);
        timer = undefined;
    }

    return {
        failed(limited = false) {
            if (gone) return;
            missing = true;
            if (limited) limitedUntil = performance.now() + LIMIT_MS;
            if (limited || (timer === undefined && !overdue)) wait(WAITS_MS[Math.min(waits++, WAITS_MS.length - 1)]!);
        },
        soon() {
            const now = performance.now();
            if (timer === undefined || at - now <= WAITS_MS[0]! || now < hintedUntil) return;
            hintedUntil = now + WAITS_MS.at(-1)!;
            wait(WAITS_MS[0]!);
        },
        done,
        dispose() {
            gone = true;
            done();
            window.removeEventListener('online', online);
            document.removeEventListener('visibilitychange', shown);
        },
    };
}
