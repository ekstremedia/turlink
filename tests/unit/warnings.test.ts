// The warnings below the screen (R52): what is asked of our server, and what is kept and shown as time and the network go.
// The answers are made up, in the shape of `docs/app-api.md`, "Warnings"; the areas are squares. The pure rules (reading
// the answers, the days, the areas a place is in) are `warnings-cases.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { warnedAlong } from '../../resources/js/warnings/applies';
import { createWarnings, EVERY_MS, STALE_MS, type Shown } from '../../resources/js/warnings/client';
import { tellsNone } from '../../resources/js/warnings/model';
import { now as readBy } from '../../resources/js/warnings/now';
import { answerList, areaWarning, NOW, outlines, shapes } from './warnings-support';

describe('what is asked', () => {
    let asked: Array<{ url: string; init: RequestInit }>;
    let shown: Shown[];
    let hash = 'aaa';
    let listFails = false;
    let gone: string[] = [];
    let flood: ReturnType<typeof areaWarning>[] = [];
    let landslide: ReturnType<typeof areaWarning>[] = [];

    beforeEach(() => {
        vi.useFakeTimers({ now: Date.parse(NOW), toFake: ['Date', 'setInterval', 'clearInterval'] });
        asked = [];
        shown = [];
        hash = 'aaa';
        listFails = false;
        gone = [];
        flood = [];
        landslide = [];
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            asked.push({ url, init });
            if (url === '/api/warnings') {
                if (listFails) throw new TypeError('offline');
                return Response.json(answerList(hash, flood, landslide));
            }
            const wanted = url.slice('/api/warnings/shapes/'.length);
            if (gone.includes(wanted)) return new Response(null, { status: 404 });
            if (wanted === 'f10d') return Response.json(outlines([1, 10, 60]));
            if (wanted === '511de') return Response.json(outlines([2, 12, 60]));
            return Response.json(shapes());
        });
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    const client = (language: 'nb' | 'en' = 'nb') => createWarnings((next) => shown.push(next), language);
    const addresses = () => asked.map((one) => one.url);
    /** Lets the answers on their way arrive. */
    const settle = () => vi.advanceTimersByTimeAsync(0);
    const later = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(ms);
        await settle();
    };

    it('is the same everywhere: the list and its shapes, with no place, cookie or referrer', async () => {
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.areas).toBe(true));
        expect(addresses()).toEqual(['/api/warnings', '/api/warnings/shapes/aaa']);
        for (const { init } of asked)
            expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'same-origin' });
        expect(shown.at(-1)!.avalanche).toMatchObject({ state: 'ok', fetched: NOW });

        // Every five minutes the list again, and the shapes that are here are not.
        await later(EVERY_MS);
        expect(addresses()).toEqual(['/api/warnings', '/api/warnings/shapes/aaa', '/api/warnings']);
        warnings.stop();
        await later(EVERY_MS * 2);
        expect(asked).toHaveLength(3);
    });

    it('reads the list past the cache after shapes that are gone, and takes the hash it names', async () => {
        gone = ['aaa'];
        const warnings = client();
        const next = globalThis.fetch as unknown as (url: string, init: RequestInit) => Promise<Response>;
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (url === '/api/warnings' && init.cache === 'no-cache') hash = 'bbb';
            return next(url, init);
        });
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.areas).toBe(true));
        expect(addresses()).toEqual([
            '/api/warnings',
            '/api/warnings/shapes/aaa',
            '/api/warnings',
            '/api/warnings/shapes/bbb',
        ]);
        expect(asked[2]!.init.cache).toBe('no-cache');
        warnings.stop();
    });

    it.each([
        ['the same hash again', ['aaa'], false, 3],
        ['a second failure', ['aaa', 'bbb'], true, 4],
    ])('stops after %s, and does not ask for those shapes again', async (_, without, renamed, requests) => {
        gone = without;
        const next = globalThis.fetch as unknown as (url: string, init: RequestInit) => Promise<Response>;
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (renamed && init.cache === 'no-cache') hash = 'bbb';
            return next(url, init);
        });
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.pending).toBe(false));
        // The list is there, the areas are not: said, never an empty map.
        expect(shown.at(-1)!.avalanche).toMatchObject({ state: 'ok', areas: false, shapes: null });
        expect(asked).toHaveLength(requests);

        await later(EVERY_MS);
        expect(asked).toHaveLength(requests + 1);
        expect(addresses().at(-1)).toBe('/api/warnings');
        warnings.stop();
    });

    it('keeps the list it has as old when the next cannot be had, until its days run out', async () => {
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.areas).toBe(true));

        listFails = true;
        await later(EVERY_MS);
        expect(shown.at(-1)!.avalanche).toMatchObject({ state: 'old', fetched: NOW, areas: true });
        expect(shown.at(-1)!.avalanche.days).toHaveLength(2);

        // The first day ends at 23:00 UTC, the second a day later.
        vi.setSystemTime(Date.parse('2026-12-24T23:30:00Z'));
        await later(60_000);
        expect(shown.at(-1)!.avalanche.days.map((day) => day.date)).toEqual(['2026-12-25']);
        vi.setSystemTime(Date.parse('2026-12-26T00:00:00Z'));
        await later(60_000);
        expect(shown.at(-1)!.avalanche).toEqual({
            state: 'unavailable',
            days: [],
            shapes: null,
            areas: false,
            pending: false,
        });
        warnings.stop();
    });

    it('says not available when the first list cannot be had', async () => {
        listFails = true;
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.state).toBe('unavailable'));
        expect(shown.at(-1)).toMatchObject({ flood: { state: 'unavailable' }, landslide: { state: 'unavailable' } });
        expect(addresses()).toEqual(['/api/warnings']);
        warnings.stop();
    });

    it('tells the list before its shapes are here, and that they are on their way', async () => {
        const answer = globalThis.fetch;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
            url === '/api/warnings' ? answer(url, init) : new Promise<Response>(() => {}),
        );
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown).toHaveLength(1));
        expect(shown[0]!.avalanche).toMatchObject({ state: 'ok', areas: false, pending: true });
        expect(shown[0]!.avalanche.days).toHaveLength(2);
        warnings.stop();
    });

    it('asks again, when the network is back, for shapes that failed with no 404', async () => {
        const answer = globalThis.fetch;
        let down = true;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
            if (down && url !== '/api/warnings') {
                asked.push({ url, init });
                return Promise.reject(new TypeError('offline'));
            }
            return answer(url, init);
        });
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche).toMatchObject({ areas: false, pending: false }));
        down = false;
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.areas).toBe(true));
        expect(addresses().filter((url) => url.endsWith('/aaa'))).toHaveLength(2);
        warnings.stop();
    });

    it('does not take a second failure that is no 404 for shapes that are gone', async () => {
        const answer = globalThis.fetch;
        let status = 503;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
            if (init.cache === 'no-cache') hash = 'bbb';
            if (url.endsWith('/bbb') && status !== 200) {
                asked.push({ url, init });
                return Promise.resolve(new Response(null, { status }));
            }
            return answer(url, init);
        });
        gone = ['aaa'];
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche).toMatchObject({ areas: false, pending: false }));
        status = 200;
        await later(EVERY_MS);
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.areas).toBe(true));
        warnings.stop();
    });

    it('moves the day before it asks anything, when the page is seen again and when the layer is switched on', async () => {
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.areas).toBe(true));

        /** What is shown, and the moment it is read by, as the next request leaves; the answer never comes. */
        const atRequest: Array<{ now: number; days: string[] }> = [];
        vi.stubGlobal('fetch', () => {
            atRequest.push({ now: readBy.value, days: shown.at(-1)!.avalanche.days.map((day) => day.date) });
            return new Promise<Response>(() => {});
        });
        // Asleep over midnight in Norway: no tick has come.
        const morning = Date.parse('2026-12-24T23:30:00Z');
        vi.setSystemTime(morning);
        document.dispatchEvent(new Event('visibilitychange'));
        expect(atRequest).toEqual([{ now: morning, days: ['2026-12-25'] }]);

        warnings.stop();
        const next = client();
        vi.setSystemTime(morning + 60_000);
        next.start();
        expect(readBy.value).toBe(morning + 60_000);
        next.stop();
    });

    it('asks for the warnings in NVE’s language, and takes a failure as not available', async () => {
        vi.stubGlobal('fetch', async (url: string) => {
            asked.push({ url, init: {} });
            return new Response(null, { status: 503 });
        });
        const unavailable = { state: 'unavailable', warnings: [] };
        await expect(client('en').texts('avalanche')).resolves.toEqual(unavailable);
        await expect(client().texts('flood')).resolves.toEqual(unavailable);
        expect(addresses()).toEqual(['/api/warnings/texts/avalanche/en', '/api/warnings/texts/flood/nb']);
    });

    it('asks for each source’s shapes, and draws one though another’s are not to be had', async () => {
        flood = [areaWarning(1, 3)];
        landslide = [areaWarning(2)];
        gone = ['511de'];
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.landslide.pending).toBe(false));
        await vi.waitFor(() => expect(shown.at(-1)?.flood.areas).toBe(true));
        expect(addresses().sort()).toEqual([
            '/api/warnings',
            '/api/warnings',
            '/api/warnings/shapes/511de',
            '/api/warnings/shapes/aaa',
            '/api/warnings/shapes/f10d',
        ]);
        // The warning is there without its area.
        expect(shown.at(-1)!.landslide).toMatchObject({ state: 'ok', areas: false, shapes: null });
        expect(shown.at(-1)!.landslide.warnings).toHaveLength(1);
        warnings.stop();
    });

    it('reads the list past the cache once when two sources’ shapes are gone', async () => {
        flood = [areaWarning(1)];
        gone = ['aaa', 'f10d'];
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)).toMatchObject({ flood: { pending: false, areas: false } }));
        await vi.waitFor(() => expect(shown.at(-1)).toMatchObject({ avalanche: { pending: false, areas: false } }));
        expect(asked.filter((one) => one.init.cache === 'no-cache')).toHaveLength(1);
        warnings.stop();
    });

    it('does not show an old empty flood list as no warnings', async () => {
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.flood.state).toBe('ok'));
        expect(shown.at(-1)!.flood.warnings).toEqual([]);

        // The next list cannot be had: what was empty then says nothing of now.
        listFails = true;
        await later(EVERY_MS);
        expect(shown.at(-1)!.flood).toMatchObject({ state: 'unavailable', pending: false });
        warnings.stop();

        // Switched off for a long while: nothing is said of the old list until the new one is here.
        listFails = false;
        const next = client();
        next.start();
        await vi.waitFor(() => expect(shown.at(-1)?.flood.state).toBe('ok'));
        next.stop();
        vi.setSystemTime(Date.now() + STALE_MS + 60_000);
        vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
        next.start();
        expect(shown.at(-1)!.flood).toMatchObject({ state: 'unavailable', pending: true });
        next.stop();
    });

    it('keeps an old flood warning as old, and says an `old` empty source is not available', async () => {
        flood = [areaWarning(1)];
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.flood.areas).toBe(true));
        listFails = true;
        await later(EVERY_MS);
        expect(shown.at(-1)!.flood).toMatchObject({ state: 'old', areas: true });
        expect(shown.at(-1)!.flood.warnings).toHaveLength(1);
        // Run out: the old list has nothing left to say.
        vi.setSystemTime(Date.parse('2026-12-25T07:00:00Z'));
        await later(60_000);
        expect(shown.at(-1)!.flood.state).toBe('unavailable');
        warnings.stop();
    });

    it('takes a list that has not been read again for long as old, empty or not, until the next is here', async () => {
        flood = [areaWarning(1)];
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.flood.areas).toBe(true));
        await vi.waitFor(() => expect(shown.at(-1)?.avalanche.areas).toBe(true));
        expect(shown.at(-1)).toMatchObject({ avalanche: { state: 'ok' }, flood: { state: 'ok' } });
        warnings.stop();

        // A phone that slept: the refetch is on its way and has not answered.
        vi.setSystemTime(Date.now() + STALE_MS + 60_000);
        vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
        warnings.start();
        const woken = shown.at(-1)!;
        expect(woken.avalanche).toMatchObject({ state: 'old', fetched: NOW, areas: true });
        expect(woken.flood).toMatchObject({ state: 'old', areas: true });
        expect(woken.flood.warnings).toHaveLength(1);
        // The empty list is not said to be anything.
        expect(woken.landslide).toMatchObject({ state: 'unavailable', pending: true });
        // Neither "no flood warning" nor "no warnings along the route" can be said of these.
        const far: Array<Array<[number, number]>> = [
            [
                [20, 70],
                [21, 70],
            ],
        ];
        expect(tellsNone(woken.flood, '2026-12-24')).toBe(false);
        expect(warnedAlong(woken, far, Date.now()).flood.untold).toHaveLength(3);
        warnings.stop();
    });

    it('says a warning’s areas are on their way while the outlines held are of another set', async () => {
        flood = [areaWarning(1, 3)];
        const answer = globalThis.fetch;
        let renamed = false;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
            if (url === '/api/warnings') {
                const next = answerList(hash, flood, landslide);
                if (renamed) next.sources.flood.shapes = 'f10e';
                return Promise.resolve(Response.json(next));
            }
            return url.endsWith('/f10e') ? new Promise<Response>(() => {}) : answer(url, init);
        });
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.flood.areas).toBe(true));

        // The same warning number with a new set of outlines: its area may have grown.
        renamed = true;
        await later(EVERY_MS);
        expect(shown.at(-1)!.flood).toMatchObject({ state: 'ok', pending: true });
        expect(shown.at(-1)!.flood.shapes?.features.map((feature) => feature.id)).toEqual([1]);
        warnings.stop();
    });

    it('keeps a warning’s outline while a new set is on its way, and not after it failed', async () => {
        flood = [areaWarning(1, 3)];
        const answer = globalThis.fetch;
        let fail: (() => void) | undefined;
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (url === '/api/warnings') {
                const next = answerList(hash, flood, landslide);
                if (flood.length > 1) next.sources.flood.shapes = 'f10e';
                return Response.json(next);
            }
            if (!url.endsWith('/f10e')) return answer(url, init);
            return new Promise<Response>((resolve) => (fail = () => resolve(new Response(null, { status: 503 }))));
        });
        const warnings = client();
        warnings.start();
        await vi.waitFor(() => expect(shown.at(-1)?.flood.areas).toBe(true));
        const ids = () => shown.at(-1)!.flood.shapes?.features.map((feature) => feature.id);

        // A second warning, whose outlines are on their way: the first stays where it was.
        flood = [areaWarning(1, 3), areaWarning(3, 4)];
        await later(EVERY_MS);
        expect(shown.at(-1)!.flood).toMatchObject({ areas: false, pending: true });
        expect(ids()).toEqual([1]);

        // They failed: the outlines of another set are not this one's, and both count everywhere.
        fail!();
        await later(0);
        expect(shown.at(-1)!.flood).toMatchObject({ areas: false, pending: false, shapes: null });
        warnings.stop();
    });
});
