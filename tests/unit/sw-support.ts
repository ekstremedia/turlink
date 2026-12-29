// What the service worker's tests share: an in-memory `CacheStorage` that behaves like the browser's where it matters
// (a 206 cannot be put, a body is read once, a lookup is by address), and a stand-in server for a PMTiles archive.
import type { Caches } from '../../resources/js/sw/handlers';
import type { CacheLike } from '../../resources/js/sw/tiles';

const addressOf = (key: string | Request) => (typeof key === 'string' ? key : key.url);

/** One cache: what it holds is the address, the status, the headers and the body. */
class MemoryCache implements CacheLike {
    readonly entries = new Map<string, { status: number; headers: [string, string][]; body: ArrayBuffer }>();

    async match(key: string | Request) {
        const found = this.entries.get(addressOf(key));
        return found ? new Response(found.body, { status: found.status, headers: found.headers }) : undefined;
    }

    async put(key: string | Request, response: Response) {
        // The real Cache API refuses these two, and a worker that relied on them would work only in a test.
        if (response.status === 206) throw new TypeError('Cache.put cannot store a 206');
        if (response.bodyUsed) throw new TypeError('the body was already read');
        this.entries.set(addressOf(key), {
            status: response.status,
            headers: [...response.headers],
            body: await response.arrayBuffer(),
        });
    }

    async delete(key: string | Request) {
        return this.entries.delete(addressOf(key));
    }

    async keys() {
        return [...this.entries.keys()].map((url) => ({ url }));
    }
}

export class MemoryCaches implements Caches {
    readonly all = new Map<string, MemoryCache>();

    async open(name: string) {
        if (!this.all.has(name)) this.all.set(name, new MemoryCache());
        return this.all.get(name)!;
    }

    async delete(name: string) {
        return this.all.delete(name);
    }

    async keys() {
        return [...this.all.keys()];
    }

    async match(request: string) {
        for (const cache of this.all.values()) {
            const found = await cache.match(request);
            if (found) return found;
        }
        return undefined;
    }

    /** The addresses held by the cache called `name`; empty when there is none. */
    held(name: string): string[] {
        return [...(this.all.get(name)?.entries.keys() ?? [])];
    }
}

/**
 * A server of one archive: answers `Range: bytes=a-b` as the app's file service does (206, `Content-Range`, `ETag`), counts
 * what it was asked and can be made to fail, as the network does offline.
 */
export function archiveServer(size = 10_000, etag = '"v1"') {
    const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 7 + 3) % 251);
    const asked: string[] = [];
    const state = { offline: false, status: 206 };
    return {
        bytes,
        asked,
        state,
        fetch: async (request: Request) => {
            asked.push(`${request.url} ${request.headers.get('range') ?? ''}`);
            if (state.offline) throw new TypeError('Failed to fetch');
            const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get('range') ?? '');
            if (!range) return new Response(bytes, { status: 200, headers: { etag } });
            const start = Number(range[1]);
            const end = Math.min(Number(range[2]), size - 1);
            return new Response(bytes.slice(start, end + 1), {
                status: state.status,
                headers: {
                    'content-range': `bytes ${start}-${end}/${size}`,
                    'content-type': 'application/octet-stream',
                    etag,
                    'accept-ranges': 'bytes',
                },
            });
        },
    };
}

export const ORIGIN = 'http://localhost:8149';
export const ARCHIVE = 'basemap-2026-12.pmtiles';

/** A plain GET of `range` of the archive, as the PMTiles reader sends it. */
export const tileRequest = (range: string, archive = ARCHIVE) =>
    new Request(`${ORIGIN}/tiles/${archive}`, { headers: { range } });
