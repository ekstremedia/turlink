// Whether a link still reads while its trip is on the screen: the clock that holds the share's end (`trips/deadline.ts`) and the
// questions a visible page asks once a minute (`trips/share-watch.ts`). The server, the page's visibility and the time are the test's.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { createShareClock, type ShareClock } from '../../resources/js/trips/deadline';
import { STATUS_MS, watchShare } from '../../resources/js/trips/share-watch';

const NOW = 1_800_000_000_000;
const CODE = 'ExampleCode0000000000x';

beforeEach(() => vi.useFakeTimers({ now: NOW }));
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('the end of a share', () => {
    const started = (until?: number) => {
        const over = vi.fn();
        const clock = createShareClock(over);
        if (until !== undefined) clock.hear(until, NOW);
        return { over, clock };
    };

    it('replaces a longer end with a shorter one, and a shorter with a longer: one timer, the latest', () => {
        const { over, clock } = started(NOW + 10_000);
        clock.hear(NOW + 3_000, NOW + 1);
        expect(vi.getTimerCount()).toBe(1);
        vi.advanceTimersByTime(2_000);
        clock.hear(NOW + 8_000, NOW + 2_000);
        expect(vi.getTimerCount()).toBe(1);

        vi.advanceTimersByTime(5_999);
        expect(over).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(over).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(60_000);
        expect(over).toHaveBeenCalledTimes(1);
    });

    it('lets go of the timer when the link never ends, and is over at once when it reads no more', () => {
        const { over, clock } = started(NOW + 10_000);
        clock.hear(Infinity, NOW + 1);
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(3_600_000);
        expect(over).not.toHaveBeenCalled();

        clock.hear(0, Date.now());
        expect(over).toHaveBeenCalledTimes(1);
    });

    it('keeps the answer to the later question when an earlier one arrives after it', () => {
        const { over, clock } = started();
        clock.hear(NOW + 5_000, NOW + 100);
        clock.hear(Infinity, NOW);
        vi.advanceTimersByTime(5_000);
        expect(over).toHaveBeenCalledTimes(1);
    });

    it('holds an end that is further away than a timer can wait', () => {
        const { over } = started(NOW + 3_000_000_000);
        vi.advanceTimersByTime(2_999_999_999);
        expect(over).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(over).toHaveBeenCalledTimes(1);
    });

    it('sees at a look that the end went by while the device slept and no timer ran', () => {
        const { over, clock } = started(NOW + 10_000);
        vi.setSystemTime(NOW + 10_000);
        expect(over).not.toHaveBeenCalled();
        clock.hear();
        expect(over).toHaveBeenCalledTimes(1);
    });

    it('leaves nothing behind once it is stopped', () => {
        const { over, clock } = started(NOW + 10_000);
        clock.stop();
        expect(vi.getTimerCount()).toBe(0);
        clock.hear(0, NOW + 1);
        expect(over).not.toHaveBeenCalled();
    });
});

describe('the questions of an open page', () => {
    let visible: DocumentVisibilityState;
    let answer: (init: RequestInit) => Promise<Response>;
    const asked: Array<{ url: string; init: RequestInit; at: number }> = [];
    let heard: Array<[number | undefined, number | undefined]>;
    let clock: ShareClock;
    let stop: () => void;

    const status = (code: number, headers?: Record<string, string>) => async () =>
        new Response(null, { status: code, headers });
    const show = (state: DocumentVisibilityState) => {
        visible = state;
        document.dispatchEvent(new Event('visibilitychange'));
    };
    const pageEvent = (type: string, persisted: boolean) =>
        window.dispatchEvent(Object.assign(new Event(type), { persisted }));
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    const watching = (options?: Parameters<typeof watchShare>[2]) => (stop = watchShare(CODE, clock, options));

    beforeEach(() => {
        visible = 'visible';
        asked.length = 0;
        heard = [];
        answer = status(204);
        clock = { hear: (until, at) => void heard.push([until, at]), stop: () => {} };
        vi.spyOn(document, 'hidden', 'get').mockImplementation(() => visible === 'hidden');
        vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
            asked.push({ url, init, at: Date.now() - NOW });
            return answer(init);
        });
    });
    afterEach(() => stop());

    it('are asked every minute, with no cookie and past every cache', async () => {
        watching();
        await pass(STATUS_MS - 1);
        expect(asked).toEqual([]);
        await pass(1 + 2 * STATUS_MS);

        expect(asked.map(({ at }) => at)).toEqual([60_000, 120_000, 180_000]);
        expect(asked[0]!.url).toBe(`/api/shared/${CODE}/status`);
        expect(asked[0]!.init).toMatchObject({ credentials: 'omit', cache: 'no-store' });
    });

    it.each([
        ['how long is left, counted from the question', 204, { 'X-Share-Remaining-Ms': '5000' }, NOW + 5_000, NOW],
        ['that it never ends', 204, undefined, Infinity, NOW],
        ['a time that is no time, which ends it', 204, { 'X-Share-Remaining-Ms': '5 s' }, 0, NOW],
        ['that it reads no more, which is final', 404, undefined, 0, Infinity],
    ])('hear %s', async (_what, code, headers, until, at) => {
        answer = async () => {
            // The answer takes its time: what is left is counted from when it was asked for.
            await new Promise((done) => setTimeout(done, 2_000));
            return status(code, headers as Record<string, string> | undefined)();
        };
        watching({ atOnce: true });
        await pass(2_000);
        expect(heard).toEqual([[until, at]]);
    });

    it('believe a link that reads no more though the device’s clock was set back since the last answer', async () => {
        const over = vi.fn();
        clock = createShareClock(over);
        watching({ atOnce: true });
        await pass(0);
        vi.setSystemTime(NOW - 3_600_000);
        answer = status(404);
        await pass(STATUS_MS);
        expect(over).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['no network', () => Promise.reject(new TypeError('offline'))],
        ['a server error', status(500)],
        ['a proxy’s error', status(502)],
        ['too many questions', status(429, { 'Retry-After': '1' })],
        ['the sign-in page of a Wi-Fi', async () => new Response('<html>', { status: 200 })],
    ])('change nothing and come no sooner after %s', async (_what, reply) => {
        answer = reply;
        watching({ atOnce: true });
        await pass(2 * STATUS_MS);
        expect(heard).toEqual([]);
        expect(asked.map(({ at }) => at)).toEqual([0, 60_000, 120_000]);
    });

    it('give up on an answer that never comes when the next one is due, so that there are never two', async () => {
        answer = (init) =>
            new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
        watching({ atOnce: true });
        await pass(STATUS_MS - 1);
        expect(asked).toHaveLength(1);
        expect(asked[0]!.init.signal!.aborted).toBe(false);
        await pass(1);
        expect(asked).toHaveLength(2);
        expect(asked[0]!.init.signal!.aborted).toBe(true);
        expect(asked[1]!.init.signal!.aborted).toBe(false);
        expect(heard).toEqual([]);
    });

    it('say nothing when a walk began before the answer came: its route stays', async () => {
        let resting = false;
        answer = async () => {
            resting = true;
            return new Response(null, { status: 404 });
        };
        watching({ atOnce: true, resting: () => resting });
        await pass(0);
        expect(asked).toHaveLength(1);
        expect(heard).toEqual([]);
    });

    it('stop while the page is hidden, and one is asked at once when it is shown again', async () => {
        watching();
        show('hidden');
        await pass(10 * STATUS_MS);
        expect(asked).toEqual([]);

        show('visible');
        expect(asked).toHaveLength(1);
        // The time is looked at first: the page may have slept past the end, with no network to say so.
        expect(heard).toEqual([[undefined, undefined]]);
        await pass(STATUS_MS);
        expect(asked).toHaveLength(2);
    });

    it('wait for the page to be shown when it was opened in the background', async () => {
        visible = 'hidden';
        watching({ atOnce: true });
        await pass(2 * STATUS_MS);
        expect(asked).toEqual([]);
        show('visible');
        expect(asked).toHaveLength(1);
    });

    it('take back the one on its way when the page is hidden: its answer is old when the page is shown', async () => {
        let arrive: (response: Response) => void = () => {};
        answer = () => new Promise((resolve) => (arrive = resolve));
        watching({ atOnce: true });
        const old = arrive;
        show('hidden');
        expect(asked[0]!.init.signal!.aborted).toBe(true);
        show('visible');
        expect(asked).toHaveLength(2);

        heard.length = 0;
        old(new Response(null, { status: 204 }));
        await pass(0);
        expect(heard).toEqual([]);
        arrive(new Response(null, { status: 404 }));
        await pass(0);
        expect(heard).toEqual([[0, Infinity]]);
    });

    it('are one, not two, when the browser takes the page back from its Back/Forward cache', async () => {
        watching();
        pageEvent('pagehide', true);
        await pass(5 * STATUS_MS);
        expect(asked).toEqual([]);

        answer = () => new Promise(() => {});
        pageEvent('pageshow', true);
        show('visible');
        expect(asked).toHaveLength(1);
    });

    it('do not count the first showing of a page as a return', () => {
        watching();
        pageEvent('pageshow', false);
        expect(asked).toEqual([]);
    });

    it('are not asked while the page rests, shown again or not, and go on within the minute after', async () => {
        let resting = true;
        watching({ resting: () => resting });
        await pass(3 * STATUS_MS);
        show('hidden');
        show('visible');
        await pass(3 * STATUS_MS);
        expect(asked).toEqual([]);

        resting = false;
        await pass(STATUS_MS);
        expect(asked).toHaveLength(1);
    });

    it('end for good, with no timer and no listener left, also when the answer itself is what ends them', async () => {
        answer = status(404);
        clock = { hear: () => stop(), stop: () => {} };
        watching({ atOnce: true });
        await pass(0);
        expect(vi.getTimerCount()).toBe(0);
        show('visible');
        pageEvent('pageshow', true);
        await pass(5 * STATUS_MS);
        expect(asked).toHaveLength(1);
    });

    it('ask nothing when a look at the time is what ends them', async () => {
        clock = { hear: () => stop(), stop: () => {} };
        watching();
        show('visible');
        await pass(5 * STATUS_MS);
        expect(asked).toEqual([]);
        expect(vi.getTimerCount()).toBe(0);
    });
});
