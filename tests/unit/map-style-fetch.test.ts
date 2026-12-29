// The page's one fetch of the map's style (resources/js/gpx/map-style.ts): once per page load, shared by
// every trip, and a failure is not kept.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fetchStyle, forgetStyle, STYLE_URL } from '../../resources/js/gpx/map-style';

beforeEach(forgetStyle);
afterEach(() => vi.unstubAllGlobals());

describe('fetchStyle', () => {
    it('asks for the style once, however many trips ask, and gives each the same object', async () => {
        const fetched = vi.fn(async () => Response.json({ version: 8, layers: [] }));
        vi.stubGlobal('fetch', fetched);

        const [first, second] = await Promise.all([fetchStyle(), fetchStyle()]);
        const later = await fetchStyle();

        expect(fetched.mock.calls).toEqual([
            [STYLE_URL, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' }],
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
});
