// The bookkeeping of the tile cache: which ranges of the map's archives are in it, how big each is, and when each
// was last used, so that the oldest-used go first when the cache is over its cap. No storage and no clock in here: the
// worker (`tiles.ts`) keeps the bodies in the Cache API and passes in the time, so a test can use a cap of a few
// hundred bytes and see what the 100 MB of the real one does.

/** What is known of one cached range. */
interface Entry {
    /** Bytes counted against the cap: the body plus a fixed allowance for the cache's own record of it. */
    size: number;
    /** When it was last written or read, in any steadily growing number (milliseconds). */
    used: number;
}

/**
 * Where eviction stops, as a share of the cap. Going to the cap exactly would sort every entry again at the very next
 * write; going below it makes one sort pay for many writes.
 */
const LOW_WATER = 0.9;

/**
 * What the tile cache holds, by range: each one's size and when it was last used, the total, and which to drop to get
 * back under the cap. It only counts; the bytes are in the Cache API, and `tiles.ts` keeps the two in step.
 */
export class TileIndex {
    private readonly entries = new Map<string, Entry>();
    private bytes = 0;

    constructor(readonly cap: number) {}

    /** Bytes counted so far. */
    get total(): number {
        return this.bytes;
    }

    /** How many ranges. */
    get size(): number {
        return this.entries.size;
    }

    has(key: string): boolean {
        return this.entries.has(key);
    }

    keys(): IterableIterator<string> {
        return this.entries.keys();
    }

    /** Marks `key` as used at `now`. Unknown keys are ignored. */
    touch(key: string, now: number): void {
        const entry = this.entries.get(key);
        if (entry) entry.used = now;
    }

    delete(key: string): boolean {
        const entry = this.entries.get(key);
        if (!entry) return false;
        this.entries.delete(key);
        this.bytes -= entry.size;
        return true;
    }

    /**
     * Records `key` as written at `now`, replacing an entry under the same key, and makes room: the least recently used
     * entries (never `key` itself) are dropped until the total is at 90 % of the cap. `evicted` are the keys the caller
     * must delete from the cache; `kept` is false when `size` alone is more than the cap and nothing was recorded.
     */
    add(key: string, size: number, now: number): { kept: boolean; evicted: string[] } {
        if (size > this.cap) return { kept: false, evicted: [] };
        this.delete(key);
        this.entries.set(key, { size, used: now });
        this.bytes += size;
        if (this.bytes <= this.cap) return { kept: true, evicted: [] };

        // Map order is insertion order, which breaks a tie between two equal times (the sort is stable).
        const oldest = [...this.entries].filter(([other]) => other !== key).sort((a, b) => a[1].used - b[1].used);
        const evicted: string[] = [];
        for (const [other] of oldest) {
            if (this.bytes <= this.cap * LOW_WATER) break;
            this.delete(other);
            evicted.push(other);
        }
        return { kept: true, evicted };
    }

    /** `[key, size, used]` for each entry, oldest written first: what `parse` reads back. */
    toJSON(): Array<[string, number, number]> {
        return [...this.entries].map(([key, { size, used }]) => [key, size, used]);
    }

    /** An index from what `toJSON` wrote, or null when the text is not one (damaged, or from another program). */
    static parse(text: string, cap: number): TileIndex | null {
        let list: unknown;
        try {
            list = JSON.parse(text);
        } catch {
            return null;
        }
        if (!Array.isArray(list)) return null;
        const index = new TileIndex(cap);
        for (const item of list as unknown[]) {
            if (!Array.isArray(item) || item.length !== 3) return null;
            const [key, size, used] = item as unknown[];
            if (typeof key !== 'string' || index.entries.has(key)) return null;
            if (typeof size !== 'number' || !(size >= 0) || typeof used !== 'number') return null;
            index.entries.set(key, { size, used });
            index.bytes += size;
        }
        return index;
    }
}
