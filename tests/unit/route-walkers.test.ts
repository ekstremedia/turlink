// A public line refresh has no link to the current map or account, even after a slow answer.
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { walkerLines } from '../../resources/js/routes/walkers';
import fixture from '../fixtures/api/walker-map.json';

afterEach(() => vi.unstubAllGlobals());
it('reads only approved line data without a viewport or cookies', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(fixture));
    vi.stubGlobal('fetch', fetch);
    const lines = await walkerLines(async () => true, new AbortController().signal);
    expect(lines[0]).toMatchObject({
        id: fixture.routes[0]!.id,
        length_m: 1250,
        walker: { line: fixture.routes[0]!.walker_path },
    });
    expect(fetch).toHaveBeenCalledWith(
        '/api/routes/walkers',
        expect.objectContaining({
            cache: 'no-store',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            redirect: 'error',
        }),
    );
});
it('refuses a recording on either side of the read, invalid lines and unavailable answers', async () => {
    const fetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json(fixture))
        .mockResolvedValueOnce(Response.json({ routes: [{}] }))
        .mockRejectedValue(new Error());
    vi.stubGlobal('fetch', fetch);
    const { signal } = new AbortController();
    expect(await walkerLines(async () => false, signal)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(await walkerLines(vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false), signal)).toEqual([]);
    expect(await walkerLines(async () => true, signal)).toEqual([]);
    expect(await walkerLines(async () => true, signal)).toEqual([]);
});
