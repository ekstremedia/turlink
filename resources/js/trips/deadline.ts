// When a share ends, by the device's own clock: the server says how long is left (`X-Share-Remaining-Ms`), never a time of day,
// so that a phone whose clock is wrong is right too. An absent header means an unlimited share (`Infinity` here). A present but
// invalid duration expires immediately.

/** Accept only the server’s nonnegative decimal milliseconds and a safe absolute deadline. */
export function shareDeadline(start: number, value: string) {
    const until = start + Number(value);
    return /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(until) ? until : 0;
}

/** The end of the one share a page shows or a walk follows: the latest the server said of it. */
export interface ShareClock {
    /**
     * The share reads until `until` (`Infinity`: for ever; `0`: it reads no more), as the server answered a question asked at
     * `asked`. It replaces what was known, longer or shorter, unless that is the answer to a later question. With nothing said it
     * only looks at the time again: a page that slept is shown before its timers have noticed.
     */
    hear(until?: number, asked?: number): void;
    /** Forgets it: `over` is not called any more. */
    stop(): void;
}

/** A clock that calls `over` once, when the share ends. */
export function createShareClock(over: () => void): ShareClock {
    let end = Infinity;
    let heard = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function hear(until = end, asked = heard) {
        if (stopped || asked < heard) return;
        end = until;
        heard = asked;
        clearTimeout(timer);
        const left = end - Date.now();
        if (left <= 0) {
            stop();
            over();
        }
        // A browser's timer holds no more than 24 days.
        else if (left < Infinity) timer = setTimeout(hear, Math.min(left, 2_000_000_000));
    }

    function stop() {
        stopped = true;
        clearTimeout(timer);
    }

    return { hear, stop };
}
