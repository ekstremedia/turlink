// When a move of the map is asked about (`routes/pace.ts`), with a clock of the test's own.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { APART_MS, createPace, SETTLE_MS } from '../../resources/js/routes/pace';

beforeEach(() => vi.useFakeTimers({ now: 0 }));
afterEach(() => vi.useRealTimers());

function paced() {
    const asked: number[] = [];
    const hold = { on: false };
    // As the finder does: what it asks has started.
    const pace: ReturnType<typeof createPace> = createPace({
        held: () => hold.on,
        ask: () => {
            asked.push(Date.now());
            pace.started();
        },
    });
    return { pace, asked, hold };
}

describe('a map at rest', () => {
    it('is looked at once it has rested', () => {
        const { pace, asked } = paced();
        pace.rested();
        vi.advanceTimersByTime(SETTLE_MS - 1);
        expect(asked).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(asked).toEqual([SETTLE_MS]);
        vi.advanceTimersByTime(10_000);
        expect(asked).toHaveLength(1);
    });

    it('that moves again at once starts the rest over, and is looked at once', () => {
        const { pace, asked } = paced();
        for (let move = 0; move < 5; move++) {
            pace.rested();
            vi.advanceTimersByTime(SETTLE_MS - 50);
        }
        vi.advanceTimersByTime(50);
        expect(asked).toEqual([4 * (SETTLE_MS - 50) + SETTLE_MS]);
    });

    it('over and over starts at most one search a second', () => {
        const { pace, asked } = paced();
        for (let move = 0; move < 20; move++) {
            pace.rested();
            vi.advanceTimersByTime(SETTLE_MS + 100);
        }
        vi.advanceTimersByTime(APART_MS);
        expect(asked.length).toBeGreaterThan(4);
        for (let turn = 1; turn < asked.length; turn++)
            expect(asked[turn]! - asked[turn - 1]!).toBeGreaterThanOrEqual(APART_MS);
    });

    it('is looked at a second after the search before it, and no sooner', () => {
        const { pace, asked } = paced();
        pace.started();
        vi.advanceTimersByTime(100);
        pace.rested();
        vi.advanceTimersByTime(APART_MS - 101);
        expect(asked).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(asked).toEqual([APART_MS]);
    });

    it('waits for a search that started after its rest was set', () => {
        const { pace, asked } = paced();
        pace.rested();
        vi.advanceTimersByTime(SETTLE_MS - 1);
        // A name's own wait was over first.
        pace.started();
        vi.advanceTimersByTime(1);
        expect(asked).toEqual([]);
        vi.advanceTimersByTime(APART_MS - 2);
        expect(asked).toEqual([]);
        vi.advanceTimersByTime(1);
        expect(asked).toEqual([SETTLE_MS - 1 + APART_MS]);
    });

    it('is not looked at while something holds it back, and is once that lets go', () => {
        const { pace, asked, hold } = paced();
        hold.on = true;
        pace.rested();
        vi.advanceTimersByTime(5000);
        expect(asked).toEqual([]);
        hold.on = false;
        pace.rested();
        vi.advanceTimersByTime(SETTLE_MS);
        expect(asked).toEqual([5000 + SETTLE_MS]);
    });

    it('that is forgotten is not looked at', () => {
        const { pace, asked } = paced();
        pace.rested();
        pace.forget();
        vi.advanceTimersByTime(5000);
        expect(asked).toEqual([]);
    });
});
