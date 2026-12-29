// The page's one fetch of the map's style (resources/js/gpx/map-style.ts): once per page load, shared by
// every trip, and a failure is not kept.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fetchStyle, forgetStyle, STYLE_URL } from '../../resources/js/gpx/map-style';
import { fetchStyle as fetchLiveStyle } from '../../resources/js/map/live-map';
import { STYLE_MS } from '../../resources/js/map/retry';

beforeEach(forgetStyle);
afterEach(() => vi.unstubAllGlobals());

describe('fetchStyle', () => {
    it('asks for the style once, however many trips ask, and gives each the same object', async () => {
        const fetched = vi.fn(async () => Response.json({ version: 8, layers: [] }));
        vi.stubGlobal('fetch', fetched);

        const [first, second] = await Promise.all([fetchStyle(), fetchStyle()]);
        const later = await fetchStyle();

        expect(fetched.mock.calls).toEqual([
            [
                STYLE_URL,
                {
                    credentials: 'omit',
                    referrerPolicy: 'no-referrer',
                    redirect: 'error',
                    signal: expect.any(AbortSignal),
                },
            ],
        ]);
        expect(second).toBe(first);
        expect(later).toBe(first);
    });

    it('does not keep a failure: the next trip asks again', async () => {
        const fetched = vi
            .fn()
            .mockResolvedValueOnce(new Response('', { status: 503 }))
            .mockResolvedValueOnce(Response.json({ version: 8 }));
        vi.stubGlobal('fetch', fetched);

        await expect(fetchStyle()).rejects.toThrow('503');
        await expect(fetchStyle()).resolves.toEqual({ version: 8 });

        expect(fetched).toHaveBeenCalledTimes(2);
    });

    it('does not keep a network failure either', async () => {
        const fetched = vi
            .fn()
            .mockRejectedValueOnce(new TypeError('offline'))
            .mockResolvedValueOnce(Response.json({ version: 8 }));
        vi.stubGlobal('fetch', fetched);

        await expect(fetchStyle()).rejects.toThrow('offline');
        await expect(fetchStyle()).resolves.toEqual({ version: 8 });
    });

    // Coverage that goes with the connection open: the request says nothing, and every later try would wait for it.
    it.each([
        ['of the trips', () => fetchStyle()],
        ['of /map', () => fetchLiveStyle('outdoor')],
    ])('gives up a request %s that hangs, so that the next can be made', async (_which, ask) => {
        const limit = new AbortController();
        const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
        const hangs = (_url: string, init: RequestInit) =>
            new Promise<Response>((_, reject) =>
                init.signal!.addEventListener('abort', () => reject(init.signal!.reason)),
            );
        vi.stubGlobal('fetch', hangs);
        const first = ask();
        expect(timeout).toHaveBeenCalledWith(STYLE_MS);
        limit.abort(new DOMException('', 'TimeoutError'));
        await expect(first).rejects.toThrow(DOMException);
        timeout.mockRestore();

        vi.stubGlobal('fetch', async () => Response.json({ version: 8 }));
        await expect(ask()).resolves.toEqual({ version: 8 });
    });
});
