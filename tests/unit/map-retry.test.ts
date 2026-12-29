// When a part of a map that did not come is asked for again (`resources/js/map/retry.ts`): the waits, the network that comes
// back, the page nobody looks at, and that one part never has two clocks.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createRetry, type Retry } from '../../resources/js/map/retry';

let hidden = false;
const show = (shown: boolean) => {
    hidden = !shown;
    document.dispatchEvent(new Event('visibilitychange'));
};
const online = () => window.dispatchEvent(new Event('online'));

let again: ReturnType<typeof vi.fn<() => void>>;
let retry: Retry;

beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    again = vi.fn();
    retry = createRetry(again);
});
afterEach(() => {
    retry.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('something that did not come', () => {
    it('is asked for again after 5, 15 and 45 seconds, and then every minute', () => {
        const asked: number[] = [];
        const from = Date.now();
        again.mockImplementation(() => {
            asked.push((Date.now() - from) / 1000);
            retry.failed();
        });
        retry.failed();
        vi.advanceTimersByTime(4 * 60_000);
        expect(asked).toEqual([5, 20, 65, 125, 185]);
    });

    it('has one clock, however many pieces were lost', () => {
        for (let i = 0; i < 40; i++) retry.failed();
        vi.advanceTimersByTime(5_000);
        expect(again).toHaveBeenCalledTimes(1);
        // The answer to the try is not here yet: nothing more is asked for.
        vi.advanceTimersByTime(10 * 60_000);
        expect(again).toHaveBeenCalledTimes(1);
    });

    it('is asked for at once when the network is back, and the waits begin anew', () => {
        again.mockImplementation(() => retry.failed());
        retry.failed();
        vi.advanceTimersByTime(20_000);
        expect(again).toHaveBeenCalledTimes(2);

        online();
        expect(again).toHaveBeenCalledTimes(3);
        vi.advanceTimersByTime(5_000);
        expect(again).toHaveBeenCalledTimes(4);
    });

    it('is asked for within five seconds when something says that the network works, and not later for hearing it often', () => {
        again.mockImplementation(() => retry.failed());
        retry.failed();
        vi.advanceTimersByTime(65_000);
        expect(again).toHaveBeenCalledTimes(3);

        retry.soon();
        vi.advanceTimersByTime(4_000);
        retry.soon();
        vi.advanceTimersByTime(1_000);
        expect(again).toHaveBeenCalledTimes(4);
    });

    // The readings of a live link come every five seconds, also while its map cannot be had at all.
    it('is asked for early once a minute at most, whatever comes beside it', () => {
        const asked: number[] = [];
        again.mockImplementation(() => {
            asked.push(performance.now());
            retry.failed();
        });
        retry.failed();
        for (let second = 0; second < 10 * 60; second += 5) {
            vi.advanceTimersByTime(5_000);
            retry.soon();
        }
        // The clock alone makes twelve in ten minutes.
        expect(asked.length).toBeGreaterThan(12);
        expect(asked.length).toBeLessThanOrEqual(12 + 10);
        const inOneMinute = asked.map((from) => asked.filter((at) => at >= from && at < from + 60_000).length);
        expect(Math.max(...inOneMinute.slice(4))).toBeLessThanOrEqual(2);
    });

    it('does not wait longer when the device’s clock is set back', () => {
        retry.failed(true);
        vi.setSystemTime(Date.now() - 3_600_000);
        online();
        vi.advanceTimersByTime(60_000);
        expect(again).toHaveBeenCalledTimes(1);
    });

    it('waits a minute when the server said there were too many requests', () => {
        retry.failed();
        retry.failed(true);
        retry.soon();
        vi.advanceTimersByTime(59_999);
        expect(again).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(again).toHaveBeenCalledTimes(1);
    });
});

describe('a page nobody looks at', () => {
    it('asks for nothing until it is shown, and then once', () => {
        retry.failed();
        show(false);
        vi.advanceTimersByTime(10 * 60_000);
        online();
        expect(again).not.toHaveBeenCalled();

        show(true);
        expect(again).toHaveBeenCalledTimes(1);
        show(false);
        show(true);
        expect(again).toHaveBeenCalledTimes(1);
    });

    it('is not what a returned network does about a limit: the server’s minute stands, looked at or not', () => {
        retry.failed(true);
        vi.advanceTimersByTime(30_000);
        online();
        show(false);
        online();
        show(true);
        vi.advanceTimersByTime(29_999);
        expect(again).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(again).toHaveBeenCalledTimes(1);
    });

    it('that is shown before the wait is over waits it out', () => {
        retry.failed();
        show(false);
        show(true);
        expect(again).not.toHaveBeenCalled();
        vi.advanceTimersByTime(5_000);
        expect(again).toHaveBeenCalledTimes(1);
    });
});

describe('nothing is asked for', () => {
    it('when nothing is missing', () => {
        online();
        retry.soon();
        show(false);
        show(true);
        vi.advanceTimersByTime(10 * 60_000);
        expect(again).not.toHaveBeenCalled();
    });

    it('once it has come, and the next loss waits five seconds again', () => {
        retry.failed();
        vi.advanceTimersByTime(5_000);
        retry.failed();
        retry.done();
        online();
        vi.advanceTimersByTime(10 * 60_000);
        expect(again).toHaveBeenCalledTimes(1);

        retry.failed();
        vi.advanceTimersByTime(5_000);
        expect(again).toHaveBeenCalledTimes(2);
    });

    it('when the map it was for is gone', () => {
        retry.failed();
        retry.dispose();
        retry.failed();
        online();
        show(false);
        show(true);
        vi.advanceTimersByTime(10 * 60_000);
        expect(again).not.toHaveBeenCalled();
    });
});
