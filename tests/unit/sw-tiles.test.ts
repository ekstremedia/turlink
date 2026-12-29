// The tile cache: a range of a PMTiles archive that was fetched once is answered from the device afterwards, byte for byte
// and with the headers the server sent; the cache keeps to its cap and drops the oldest used; and what it must not keep
// (an open range, a conditional request, a wrong answer) it does not.
import { beforeEach, describe, expect, it } from 'vite-plus/test';
import { TILES_CACHE } from '../../resources/js/sw/names';
import {
    ENTRY_OVERHEAD,
    MAX_RANGE_BYTES,
    createTileCache,
    parseContentRange,
    parseRange,
} from '../../resources/js/sw/tiles';
import { ARCHIVE, MemoryCaches, ORIGIN, archiveServer, tileRequest } from './sw-support';

let caches: MemoryCaches;
let server: ReturnType<typeof archiveServer>;
let clock = 0;

/** A cache over the stand-ins; `cap` is small in the tests that fill it. */
function makeCache(options: { cap?: number; onFirstTile?: () => void } = {}) {
    return createTileCache({
        storage: caches,
        origin: ORIGIN,
        fetch: server.fetch,
        now: () => ++clock,
        sleep: async () => {},
        ...options,
    });
}

/** Asks for `bytes=a-b` and waits until what there was to keep is kept. */
async function get(cache: ReturnType<typeof makeCache>, a: number, b: number, archive = ARCHIVE) {
    const { response, done } = await cache.serve(tileRequest(`bytes=${a}-${b}`, archive), archive, {
        start: a,
        end: b,
    });
    const body = new Uint8Array(await response.arrayBuffer());
    await done;
    return { response, body };
}

beforeEach(() => {
    caches = new MemoryCaches();
    server = archiveServer();
    clock = 0;
});

describe('reading a range header', () => {
    it('takes a closed range and nothing else', () => {
        expect(parseRange('bytes=0-16383')).toEqual({ start: 0, end: 16383 });
        for (const header of [
            null,
            '',
            'bytes=5-',
            'bytes=-5',
            'bytes=0-1,5-9',
            'items=0-1',
            'bytes=9-3',
            'bytes=a-b',
        ]) {
            expect(parseRange(header), String(header)).toBeNull();
        }
    });

    it('reads what the server says it sent', () => {
        expect(parseContentRange('bytes 10-19/100')).toEqual({ start: 10, end: 19, total: 100 });
        expect(parseContentRange('bytes 10-19/*')).toEqual({ start: 10, end: 19, total: null });
        expect(parseContentRange('bytes */100')).toBeNull();
        expect(parseContentRange(null)).toBeNull();
    });
});

describe('a range fetched once', () => {
    it('is answered the second time from the device, as the same 206 with the same bytes and headers', async () => {
        const cache = makeCache();
        const first = await get(cache, 100, 199);
        expect(first.response.status).toBe(206);
        expect(server.asked).toHaveLength(1);

        const second = await get(cache, 100, 199);
        expect(server.asked, 'the second answer must not ask the network').toHaveLength(1);
        expect(second.response.status).toBe(206);
        expect(second.response.headers.get('content-range')).toBe('bytes 100-199/10000');
        expect(second.response.headers.get('content-length')).toBe('100');
        expect(second.response.headers.get('etag')).toBe('"v1"');
        expect(second.response.headers.get('content-type')).toBe('application/octet-stream');
        expect(second.body).toEqual(first.body);
        expect(second.body).toEqual(server.bytes.slice(100, 200));
    });

    it('is answered without a network at all (offline)', async () => {
        const cache = makeCache();
        await get(cache, 0, 16383);
        server.state.offline = true;

        const { response, body } = await get(cache, 0, 16383);
        expect(response.status).toBe(206);
        // The archive is 10,000 bytes: the server's answer was cut at its end, and the replay says the same.
        expect(response.headers.get('content-range')).toBe('bytes 0-9999/10000');
        expect(body).toEqual(server.bytes);
    });

    it('is a different range from one that overlaps it: each range asked for is kept as it was asked for', async () => {
        const cache = makeCache();
        await get(cache, 0, 99);
        await get(cache, 50, 149);
        expect(server.asked).toHaveLength(2);
        expect((await get(cache, 50, 149)).body).toEqual(server.bytes.slice(50, 150));
        expect(server.asked).toHaveLength(2);
    });

    it('is keyed by the archive: the same range of another archive is not the first one', async () => {
        const cache = makeCache();
        await get(cache, 0, 99);
        await get(cache, 0, 99, 'terrain-2026-12.pmtiles');
        expect(server.asked).toHaveLength(2);
    });

    it('fails like the network when it is neither kept nor reachable', async () => {
        const cache = makeCache();
        server.state.offline = true;
        await expect(get(cache, 0, 99)).rejects.toThrow('Failed to fetch');
    });
});

describe('what is not kept', () => {
    it('a status that is not a 206: the answer is passed on and nothing is stored', async () => {
        const cache = makeCache();
        server.state.status = 200;
        const { response } = await get(cache, 0, 99);
        expect(response.status).toBe(200);
        expect(await cache.kept()).toBe(false);
        expect(caches.held(TILES_CACHE)).toEqual([]);
    });

    it('a range the server answered with another piece than the one asked for', async () => {
        const wrong = async () =>
            new Response(new Uint8Array(100), { status: 206, headers: { 'content-range': 'bytes 5-104/10000' } });
        const other = createTileCache({
            storage: caches,
            origin: ORIGIN,
            fetch: wrong,
            now: () => 1,
            sleep: async () => {},
        });
        const { done } = await other.serve(tileRequest('bytes=0-99'), ARCHIVE, { start: 0, end: 99 });
        await done;
        expect(await other.kept()).toBe(false);
    });

    it('a body that was cut short on its way', async () => {
        const short = async () =>
            new Response(new Uint8Array(40), { status: 206, headers: { 'content-range': 'bytes 0-99/10000' } });
        const cache = createTileCache({
            storage: caches,
            origin: ORIGIN,
            fetch: short,
            now: () => 1,
            sleep: async () => {},
        });
        const { response, done } = await cache.serve(tileRequest('bytes=0-99'), ARCHIVE, { start: 0, end: 99 });
        await response.arrayBuffer();
        await done;
        expect(await cache.kept()).toBe(false);
    });

    it('a range bigger than the most one entry may take', async () => {
        const big = archiveServer(MAX_RANGE_BYTES + 10);
        const cache = createTileCache({
            storage: caches,
            origin: ORIGIN,
            fetch: big.fetch,
            now: () => 1,
            sleep: async () => {},
        });
        const { response, done } = await cache.serve(tileRequest(`bytes=0-${MAX_RANGE_BYTES}`), ARCHIVE, {
            start: 0,
            end: MAX_RANGE_BYTES,
        });
        expect((await response.arrayBuffer()).byteLength).toBe(MAX_RANGE_BYTES + 1);
        await done;
        expect(await cache.kept()).toBe(false);
    });
});

describe('the cap', () => {
    it('is kept to on every write, and the entry written last is always there', async () => {
        const cap = 5 * (100 + ENTRY_OVERHEAD);
        const cache = makeCache({ cap });
        for (let i = 0; i < 40; i++) {
            await get(cache, i * 100, i * 100 + 99);
            expect(await cache.total()).toBeLessThanOrEqual(cap);
        }
        expect(await cache.kept()).toBe(true);
        // The last range is still kept: asked again it does not reach the network.
        const before = server.asked.length;
        await get(cache, 39 * 100, 39 * 100 + 99);
        expect(server.asked.length).toBe(before);
    });

    it('drops the range that was used least recently, and what was looked at again stays', async () => {
        const cap = 5 * (100 + ENTRY_OVERHEAD);
        const cache = makeCache({ cap });
        for (let i = 0; i < 4; i++) await get(cache, i * 100, i * 100 + 99);
        // Range 0 is the oldest written, but it is looked at again, so range 1 is now the oldest used.
        await get(cache, 0, 99);
        await get(cache, 400, 499); // the fifth: the cache is full, nothing goes yet
        await get(cache, 500, 599); // the sixth: over the cap

        const before = server.asked.length;
        await get(cache, 0, 99);
        expect(server.asked.length, 'range 0 was used last, so it stays').toBe(before);
        await get(cache, 100, 199);
        expect(server.asked.length, 'range 1 was the oldest used, so it went').toBe(before + 1);
    });

    it('deletes what it drops from the cache, so the bytes really are freed', async () => {
        const cap = 3 * (100 + ENTRY_OVERHEAD);
        const cache = makeCache({ cap });
        for (let i = 0; i < 12; i++) await get(cache, i * 100, i * 100 + 99);
        await cache.settle();
        const entries = caches.held(TILES_CACHE).filter((address) => !address.endsWith('/index'));
        expect(entries.length).toBeLessThanOrEqual(3);
        expect(entries.length).toBe((await cache.total()) / (100 + ENTRY_OVERHEAD));
    });
});

describe('a worker that wakes up', () => {
    it('finds the ranges the earlier one kept, from the index it wrote', async () => {
        const first = makeCache();
        await get(first, 0, 99);
        await get(first, 100, 199);
        await first.settle();

        const second = makeCache();
        expect(await second.kept()).toBe(true);
        expect(await second.total()).toBe(2 * (100 + ENTRY_OVERHEAD));
        const before = server.asked.length;
        await get(second, 100, 199);
        expect(server.asked.length).toBe(before);
    });

    it('forgets what the cache has lost and deletes what the index never heard of', async () => {
        const first = makeCache();
        await get(first, 0, 99);
        await get(first, 100, 199);
        await first.settle();
        const cache = await caches.open(TILES_CACHE);
        // Lost: the device cleared one entry. Unknown: the worker stopped before it wrote the index for this one.
        await cache.delete(`${ORIGIN}/__tiles__/${ARCHIVE}/0-99`);
        await cache.put(`${ORIGIN}/__tiles__/${ARCHIVE}/200-299`, new Response('x'));

        const second = makeCache();
        expect(await second.total()).toBe(100 + ENTRY_OVERHEAD);
        expect(caches.held(TILES_CACHE).sort()).toEqual(
            [`${ORIGIN}/__tiles__/${ARCHIVE}/100-199`, `${ORIGIN}/__tiles__/index`].sort(),
        );
    });

    it('starts from nothing when the index cannot be read, rather than keep what it cannot count', async () => {
        const first = makeCache();
        await get(first, 0, 99);
        await first.settle();
        const cache = await caches.open(TILES_CACHE);
        await cache.put(`${ORIGIN}/__tiles__/index`, new Response('not json'));

        const second = makeCache();
        expect(await second.kept()).toBe(false);
        expect(caches.held(TILES_CACHE)).toEqual([`${ORIGIN}/__tiles__/index`]);
    });
});

describe('removing it', () => {
    it('deletes every range and starts counting from zero', async () => {
        const cache = makeCache();
        await get(cache, 0, 99);
        await cache.settle();
        expect(await cache.kept()).toBe(true);

        await cache.clear();
        expect(caches.all.has(TILES_CACHE)).toBe(false);
        expect(await cache.kept()).toBe(false);
        expect(await cache.total()).toBe(0);

        // What is fetched afterwards is kept again, in a cache made anew.
        await get(cache, 0, 99);
        expect(await cache.kept()).toBe(true);
    });

    it('does not bring the old ranges back with an index written after it', async () => {
        const cache = makeCache();
        await get(cache, 0, 99);
        await cache.clear();
        await cache.settle();
        const fresh = makeCache();
        expect(await fresh.kept()).toBe(false);
    });
});

describe('a cache that fails', () => {
    /** Storage whose `open` fails while `state.failing`, as a blocked or full device does for a moment. */
    function flaky() {
        const state = { failing: true, opens: 0 };
        const storage = {
            open: (name: string) => {
                state.opens++;
                return state.failing ? Promise.reject(new Error('blocked')) : caches.open(name);
            },
            delete: (name: string) => caches.delete(name),
        };
        return { state, storage };
    }

    it('answers from the network, and tries the cache again with the next request instead of failing for good', async () => {
        const { state, storage } = flaky();
        const cache = createTileCache({
            storage,
            origin: ORIGIN,
            fetch: server.fetch,
            now: () => ++clock,
            sleep: async () => {},
        });

        const first = await get(cache, 0, 99);
        expect(first.response.status).toBe(206);
        expect(first.body).toEqual(server.bytes.slice(0, 100));
        expect(await cache.kept().catch(() => 'rejected')).toBe('rejected');

        state.failing = false;
        await get(cache, 0, 99);
        expect(await cache.kept()).toBe(true);
        server.state.offline = true;
        expect((await get(cache, 0, 99)).response.status).toBe(206);
    });

    it('does not keep a rejected load of the index for the life of the worker', async () => {
        const failing = { keys: true };
        const storage = {
            open: async (name: string) => {
                const real = await caches.open(name);
                return new Proxy(real, {
                    get: (target, key) => {
                        if (key === 'keys' && failing.keys) return () => Promise.reject(new Error('cannot list'));
                        const value = Reflect.get(target, key);
                        return typeof value === 'function' ? value.bind(target) : value;
                    },
                });
            },
            delete: (name: string) => caches.delete(name),
        };
        const cache = createTileCache({
            storage,
            origin: ORIGIN,
            fetch: server.fetch,
            now: () => ++clock,
            sleep: async () => {},
        });

        expect((await get(cache, 0, 99)).response.status).toBe(206);
        expect(await cache.kept().catch(() => 'rejected')).toBe('rejected');

        failing.keys = false;
        await get(cache, 0, 99);
        expect(await cache.kept()).toBe(true);
    });
});

describe('the first tile', () => {
    it('is announced once, when the cache goes from empty to holding something', async () => {
        let told = 0;
        const cache = makeCache({ onFirstTile: () => void told++ });
        await get(cache, 0, 99);
        await get(cache, 100, 199);
        expect(told).toBe(1);
        await cache.clear();
        await get(cache, 0, 99);
        expect(told).toBe(2);
    });
});
