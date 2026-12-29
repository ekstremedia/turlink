// The copy of the warnings that a device keeps through a walk (R52): one entry, replaced whole, so that its list, shapes and
// texts never come from two writes. It holds what our server answers and nothing else: NVE's and MET's public warnings, no
// position, route or zone. Storage that is absent, full or blocked leaves the warnings as they are without it.
//
// Cache Storage, not the recorder's IndexedDB: nothing here can reach the walks that are not sent yet, and the service
// worker's cleanup names its own caches only (`sw/names.ts`).
import { forgetWarnings, KEPT_CACHE } from './forget';
import type { Source } from './model';

export interface Kept {
    /** `GET /api/warnings` as it was answered. */
    list: unknown;
    /** When that answer came. */
    received: number;
    /** The sources' language of the texts, `nb` or `en`: the page that reads them may be in another. */
    language: 'nb' | 'en';
    shapes: Partial<Record<Source, { hash: string; shapes: unknown }>>;
    /** Each source's texts as answered, with the `fetched` of the list they were asked under. */
    texts: Partial<Record<Source, { list: string | undefined; body: unknown }>>;
}

/** The address the entry goes by. Nothing is ever asked of it. */
const ADDRESS = '/kept-warnings';

export async function readKept(): Promise<Kept | null> {
    try {
        const found = await (await caches.open(KEPT_CACHE)).match(ADDRESS);
        const kept = (await found?.json()) as Partial<Kept> | undefined;
        return kept && typeof kept.received === 'number' && kept.shapes && kept.texts ? (kept as Kept) : null;
    } catch {
        return null;
    }
}

export async function writeKept(kept: Kept) {
    try {
        const cache = await caches.open(KEPT_CACHE);
        await cache.put(
            ADDRESS,
            new Response(JSON.stringify(kept), { headers: { 'Content-Type': 'application/json' } }),
        );
    } catch {
        // An older copy is not left to stand in for this one.
        await forgetWarnings();
    }
}
