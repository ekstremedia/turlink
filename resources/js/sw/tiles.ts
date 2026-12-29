// The tile cache: the byte ranges of the map's PMTiles archives the visitor has looked at, kept on the device so that the
// map works again without a network, up to 100 MB, the least recently used going first.
//
// WHY RANGES AND NOT URLS. A PMTiles reader asks one archive file for many small `Range: bytes=a-b` pieces: a header, a
// few directories, then one range per tile. The Cache API refuses to `put` a 206 and has no notion of a range, so each
// piece is stored as a plain 200 under a synthetic address of its own (`/__tiles__/<archive>/<a>-<b>`, never fetched
// from anywhere) and answered again as the 206 it was, with the `Content-Range` and `ETag` the server sent. The reader
// asks for the same ranges again when it needs the same tile, because the archive's layout does not change: the ranges
// are the keys. Only archives whose name carries a version (`basemap-2026-12.pmtiles`) are cached, the rule
// `src/http/middleware/tile_cache.rs` uses for "immutable for a year": a name that may be replaced in place would give
// a stale tile for ever. Anything else (an open range, a conditional request, another status) goes to the network
// untouched.
//
// BOOKKEEPING. `TileIndex` (tile-index.ts) holds each range's size and last use. It is written to the same cache as one
// more entry (`/__tiles__/index`), at most once per `PERSIST_AFTER_MS` while tiles are read or written, because the
// worker is stopped by the browser whenever it is idle and an in-memory index would be lost. A worker that wakes up
// reads the index and compares it with the cache's own list of entries: what the index does not know is deleted (it was
// written in the seconds before the worker stopped) and what the cache no longer has is forgotten. An index that cannot
// be read means nothing can be counted, so the cache is emptied: it is a cache. The cap is enforced on every write.
import { TILE_CAP_BYTES, TILES_CACHE } from './names';
import { TileIndex } from './tile-index';

/** The part of a `Cache` this file uses. */
export interface CacheLike {
    match(key: string): Promise<Response | undefined>;
    put(key: string, response: Response): Promise<void>;
    delete(key: string): Promise<boolean>;
    keys(): Promise<ReadonlyArray<{ url: string }>>;
}

/** The part of `CacheStorage` this file uses. */
export interface CacheStorageLike {
    open(name: string): Promise<CacheLike>;
    delete(name: string): Promise<boolean>;
}

/** A closed byte range of an archive, both ends included, as in `Range: bytes=start-end`. */
export interface ByteRange {
    start: number;
    end: number;
}

/** What the tile cache needs from the outside, so a test can give it a clock, a network and a cache of its own. */
export interface TileCacheDeps {
    storage: CacheStorageLike;
    /** `location.origin`: the synthetic addresses are on it, so `cache.keys()` of this cache lists only ours. */
    origin: string;
    fetch: (request: Request) => Promise<Response>;
    now: () => number;
    cap?: number;
    /** How long a change to the index waits for others before it is written. */
    persistAfterMs?: number;
    /** Resolves after `ms`; a test passes one that resolves at once. */
    sleep?: (ms: number) => Promise<void>;
    /** Called when the cache goes from empty to holding a tile, so the page can offer to remove it. */
    onFirstTile?: () => void;
}

/**
 * What a range costs beyond its body: the cache's own record of it (address, headers). Measured in Chromium with
 * `navigator.storage.estimate()` over 1,500 entries each of 0, 1 KB and 16 KB bodies and the six replayed headers:
 * 385 to 390 bytes an entry, whatever the body. 400 keeps the cap honest: the 100 MB is what the device stores, not
 * what the bodies add up to (with 1 KB ranges an overhead of 300 would let the cache grow to about 107 MB).
 */
export const ENTRY_OVERHEAD = 400;

/**
 * The biggest range kept. A tile is a few kilobytes; a bigger piece (a whole directory of a huge archive) is not worth the room.
 */
export const MAX_RANGE_BYTES = 2 * 1024 * 1024;

/** How long after a change the index is written to the cache, at most once in that time (the worker may stop at any moment). */
const PERSIST_AFTER_MS = 5000;

const PREFIX = '/__tiles__/';
const INDEX_PATH = `${PREFIX}index`;

/** The headers of a range worth replaying. `Content-Length` is set from the body, so it cannot disagree with it. */
const REPLAYED = ['content-range', 'content-type', 'etag', 'last-modified', 'cache-control', 'accept-ranges'];

/** `bytes=a-b` with both ends, nothing else (no `-n`, no `a-`, no list of ranges); null for anything but. */
export function parseRange(header: string | null): ByteRange | null {
    const found = header ? /^bytes=(\d{1,15})-(\d{1,15})$/.exec(header.trim()) : null;
    if (!found) return null;
    const range = { start: Number(found[1]), end: Number(found[2]) };
    return range.end >= range.start ? range : null;
}

/** `bytes a-b/total` of a 206, or null. */
export function parseContentRange(header: string | null): (ByteRange & { total: number | null }) | null {
    const found = header ? /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15}|\*)$/.exec(header.trim()) : null;
    if (!found) return null;
    return { start: Number(found[1]), end: Number(found[2]), total: found[3] === '*' ? null : Number(found[3]) };
}

/**
 * The tile cache of one worker: `serve` answers a range from the copy kept or from the network and keeps what the
 * network gave, `clear` empties it, `kept` and `total` say what it holds. `deps` hands it the browser's `caches`, `fetch`
 * and clock, so a test can run it on memory.
 */
export function createTileCache(deps: TileCacheDeps) {
    const cap = deps.cap ?? TILE_CAP_BYTES;
    const persistAfter = deps.persistAfterMs ?? PERSIST_AFTER_MS;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const addressOf = (key: string) => `${deps.origin}${PREFIX}${key}`;
    const keyOf = (address: string) => address.slice(deps.origin.length + PREFIX.length);
    const indexAddress = `${deps.origin}${INDEX_PATH}`;

    // A rejected open or load is forgotten at once, so that the next request tries again instead of failing for the life
    // of this worker (a storage that was blocked for a moment is not blocked for good).
    let opened: Promise<CacheLike> | null = null;
    const open = () =>
        (opened ??= deps.storage.open(TILES_CACHE).catch((error: unknown) => {
            opened = null;
            throw error;
        }));
    let loading: Promise<TileIndex> | null = null;
    let pending: Promise<void> | null = null;

    /** The index as the cache says it is: read once per wake-up, then reconciled with the entries that are really there. */
    async function load(): Promise<TileIndex> {
        const cache = await open();
        const stored = await cache.match(indexAddress);
        const parsed = stored ? TileIndex.parse(await stored.text(), cap) : null;
        const addresses = (await cache.keys()).map((request) => request.url).filter((url) => url !== indexAddress);
        if (!parsed) {
            await Promise.all(addresses.map((address) => cache.delete(address)));
            return new TileIndex(cap);
        }
        const present = new Set(addresses.map(keyOf));
        for (const key of parsed.keys()) if (!present.has(key)) parsed.delete(key);
        await Promise.all(
            addresses.filter((address) => !parsed.has(keyOf(address))).map((address) => cache.delete(address)),
        );
        return parsed;
    }
    const ready = () =>
        (loading ??= load().catch((error: unknown) => {
            loading = null;
            throw error;
        }));

    /** Writes the index once the changes of the next few seconds are in. Resolves when it is written (or could not be). */
    function persistSoon(): Promise<void> {
        pending ??= sleep(persistAfter)
            .then(async () => {
                pending = null;
                const [index, cache] = await Promise.all([ready(), open()]);
                await cache.put(
                    indexAddress,
                    new Response(JSON.stringify(index), { headers: { 'content-type': 'application/json' } }),
                );
            })
            .catch(() => {
                pending = null;
            });
        return pending;
    }

    /** The range as the server answered it, from the copy kept. */
    const replay = (kept: Response) =>
        new Response(kept.body, { status: 206, statusText: 'Partial Content', headers: kept.headers });

    async function store(key: string, wanted: ByteRange, response: Response): Promise<void> {
        const got = parseContentRange(response.headers.get('content-range'));
        // A server that answers another piece than the one asked for is not one whose answers can be replayed.
        if (!got || got.start !== wanted.start || got.end > wanted.end) return;
        const length = got.end - got.start + 1;
        if (length > MAX_RANGE_BYTES) return;
        const body = await response.arrayBuffer();
        // Cut short on the way (the page navigated away, the network dropped): keeping it would replay a damaged range.
        if (body.byteLength !== length) return;

        const headers = new Headers();
        for (const name of REPLAYED) {
            const value = response.headers.get(name);
            if (value !== null) headers.set(name, value);
        }
        headers.set('content-length', String(length));

        const [index, cache] = await Promise.all([ready(), open()]);
        try {
            await cache.put(addressOf(key), new Response(body, { status: 200, headers }));
        } catch {
            // The device is out of room: the map goes on without this range kept.
            return;
        }
        const empty = index.size === 0;
        const { kept, evicted } = index.add(key, length + ENTRY_OVERHEAD, deps.now());
        if (!kept) await cache.delete(addressOf(key));
        await Promise.all(evicted.map((old) => cache.delete(addressOf(old))));
        if (kept && empty) deps.onFirstTile?.();
        await persistSoon();
    }

    return {
        /**
         * Answers `request` (a plain GET with `range` of the archive `archive`) from the copy kept or from the network. `done`
         * resolves when what there was to keep is kept: the worker passes it to `waitUntil`, so it is not stopped halfway.
         */
        async serve(
            request: Request,
            archive: string,
            range: ByteRange,
        ): Promise<{ response: Response; done: Promise<void> }> {
            const key = `${archive}/${range.start}-${range.end}`;
            let index: TileIndex;
            let kept: Response | undefined;
            try {
                const [loaded, cache] = await Promise.all([ready(), open()]);
                index = loaded;
                kept = await cache.match(addressOf(key));
            } catch {
                // A cache that cannot be read is no reason to fail a request the network can answer.
                return { response: await deps.fetch(request), done: Promise.resolve() };
            }
            if (kept) {
                index.touch(key, deps.now());
                return { response: replay(kept), done: persistSoon() };
            }
            // Listed but not there (deleted by another worker, or the device cleared it): forget it.
            index.delete(key);
            const response = await deps.fetch(request);
            if (response.status !== 206) return { response, done: Promise.resolve() };
            return { response, done: store(key, range, response.clone()).catch(() => {}) };
        },

        /**
         * Deletes every range and starts the index again. Safe to call while ranges are being kept: what
         * they write goes to the new cache.
         */
        async clear(): Promise<void> {
            opened = null;
            loading = Promise.resolve(new TileIndex(cap));
            await deps.storage.delete(TILES_CACHE);
        },

        /** Whether any range is kept. */
        async kept(): Promise<boolean> {
            return (await ready()).size > 0;
        },

        /** Bytes counted against the cap, for the page's own measuring and the tests. */
        async total(): Promise<number> {
            return (await ready()).total;
        },

        /** Resolves when the index has been written (the tests wait for it). */
        settle: () => pending ?? Promise.resolve(),
    };
}
