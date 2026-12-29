// The bookkeeping of the tile cache: what is in it, how much, and what goes first when it is full. Pure, so
// a small cap shows what the real 100 MB does.
import { describe, expect, it } from 'vite-plus/test';
import { TileIndex } from '../../resources/js/sw/tile-index';

describe('the tile index', () => {
    it('counts what is added and forgets what is deleted', () => {
        const index = new TileIndex(1000);
        index.add('a', 300, 1);
        index.add('b', 200, 2);
        expect(index.total).toBe(500);
        expect(index.has('a')).toBe(true);

        expect(index.delete('a')).toBe(true);
        expect(index.delete('a')).toBe(false);
        expect(index.total).toBe(200);
        expect(index.has('a')).toBe(false);
    });

    it('replaces an entry under the same key without counting it twice', () => {
        const index = new TileIndex(1000);
        index.add('a', 300, 1);
        index.add('a', 100, 2);
        expect(index.total).toBe(100);
        expect(index.size).toBe(1);
    });

    it('drops the least recently used entries first, until it is under the cap with room to spare', () => {
        const index = new TileIndex(1000);
        for (let i = 0; i < 10; i++) expect(index.add(`k${i}`, 100, i).evicted).toEqual([]);
        expect(index.total).toBe(1000);

        // One more entry over: it goes down to 90 % of the cap, not to the cap, so a full cache does not
        // sort its entries again at the very next write.
        const { evicted, kept } = index.add('new', 100, 10);
        expect(kept).toBe(true);
        expect(evicted).toEqual(['k0', 'k1']);
        expect(index.total).toBe(900);
        expect(index.has('new')).toBe(true);
    });

    it('counts a use as recent: an entry looked at is the last to go', () => {
        const index = new TileIndex(500);
        index.add('old', 100, 1);
        index.add('b', 100, 2);
        index.add('c', 100, 3);
        index.add('d', 100, 4);
        index.touch('old', 5);
        index.add('e', 100, 6);

        const { evicted } = index.add('f', 100, 7);
        expect(evicted).not.toContain('old');
        expect(evicted[0]).toBe('b');
        expect(index.has('old')).toBe(true);
    });

    it('never drops the entry that was just written, and refuses one bigger than the whole cache', () => {
        const index = new TileIndex(1000);
        index.add('a', 900, 1);
        const { evicted } = index.add('b', 900, 2);
        expect(evicted).toEqual(['a']);
        expect(index.has('b')).toBe(true);

        const refused = index.add('huge', 1001, 3);
        expect(refused).toEqual({ kept: false, evicted: [] });
        expect(index.has('huge')).toBe(false);
        expect(index.total).toBe(900);
    });

    it('never holds more than the cap, whatever is written', () => {
        const index = new TileIndex(10_000);
        let now = 0;
        for (let i = 0; i < 2000; i++) {
            index.add(`k${i}`, 50 + (i % 7) * 30, ++now);
            if (i % 5 === 0) index.touch(`k${Math.max(0, i - 40)}`, ++now);
            expect(index.total).toBeLessThanOrEqual(10_000);
        }
    });

    it('survives being written to JSON and read back, in the same order of use', () => {
        const index = new TileIndex(1000);
        index.add('a', 100, 1);
        index.add('b', 200, 2);
        index.touch('a', 3);

        const back = TileIndex.parse(JSON.stringify(index), 1000);
        expect(back).not.toBeNull();
        expect(back!.total).toBe(300);
        expect(JSON.parse(JSON.stringify(back))).toEqual(JSON.parse(JSON.stringify(index)));
    });

    it('does not read what is not an index', () => {
        for (const text of [
            '',
            'nope',
            '{}',
            '[1]',
            '[["a",1]]',
            '[["a","1",2]]',
            '[["a",-1,2]]',
            '[["a",1,2],["a",1,2]]',
        ]) {
            expect(TileIndex.parse(text, 1000), text).toBeNull();
        }
    });

    it('lists its keys', () => {
        const index = new TileIndex(1000);
        index.add('a', 1, 1);
        index.add('b', 1, 2);
        expect([...index.keys()].sort()).toEqual(['a', 'b']);
    });
});
