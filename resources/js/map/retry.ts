// When a part of a map that did not come is asked for again: its code, its style, its tiles. At once when the network is
// back, and after 5, 15, 45 and then every 60 seconds, because a phone in the mountains often counts as connected all the time
// and says nothing when its signal returns. A page that nobody looks at asks for nothing: what fell due is asked for when it
// is shown. What is asked for, and whether it came, is the caller's.

/** The wait after each try that failed; the last is repeated. */
const WAITS_MS = [5_000, 15_000, 45_000, 60_000];
/** How long a server that said "too many requests" is left alone. The answers that say so carry no other time (PMTiles). */
const LIMIT_MS = 60_000;

/** The clock of one map's missing parts. */
export interface Retry {
    /** It did not come: it is asked for again when it is time. `limited`: the server said there were too many requests. */
    failed(limited?: boolean): void;
    /** The network seems to work, or another part was lost: what is missing is asked for within five seconds. */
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
    /** When the timer rings. */
    let at = 0;
    /** No try before this, after a limit. */
    let limitedUntil = 0;
    /** The time came while nobody looked. */
    let overdue = false;
    let gone = false;

    function wait(ms: number) {
        clearTimeout(timer);
        at = Math.max(Date.now() + ms, limitedUntil);
        timer = setTimeout(ask, at - Date.now());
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
        if (Date.now() < limitedUntil) wait(0);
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
            if (limited) limitedUntil = Date.now() + LIMIT_MS;
            if (limited || (timer === undefined && !overdue)) wait(WAITS_MS[Math.min(waits++, WAITS_MS.length - 1)]!);
        },
        soon() {
            if (timer !== undefined && at - Date.now() > WAITS_MS[0]!) wait(WAITS_MS[0]!);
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
