// The GPX picker may read only this viewer's finished, never-uploaded walks and only their visible fixes.
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { rememberAccount } from '../../resources/js/account';
import { deviceWalks } from '../../resources/js/gpx/device-walks';
import { DISCARDS, idbStore, ownerKey, type Store } from '../../resources/js/record/store';
import { accountOwner, GUEST, type TripRecord } from '../../resources/js/record/types';
import { core, trackFromGpx } from './support';

vi.mock('../../resources/js/record/core', async (original) => {
    const actual = await original<typeof import('../../resources/js/record/core')>();
    return { ...actual, recordCore: () => actual.createRecordCore(core) };
});

const startedAtMs = Date.UTC(2026, 0, 1);
const owner = accountOwner(5);
const point = (n: number) => ({ t: startedAtMs + n * 5000, lat: 60, lon: 10 + n / 100, ele: 100 + n });

async function saved(store: Store, uuid: string, fields: Partial<TripRecord> = {}) {
    await store.putTrip({
        uuid,
        owner,
        name: 'Walk',
        startedAtMs,
        endedAtMs: startedAtMs + 35000,
        running: false,
        utcOffsetS: 3600,
        lang: 'nb',
        nextN: 8,
        lastFixMs: startedAtMs + 35000,
        distanceM: 400,
        runMs: 35000,
        created: false,
        nextSeq: 0,
        endSent: false,
        pendingDeletes: [],
        ...fields,
    });
    for (let n = 0; n < 8; n++) {
        await store.appendFix(uuid, { n, ...point(n), hidden: n === 2 });
        if (n !== 2)
            await store.queueAppend(uuid, { n, point: { ...point(n), ...(n === 5 ? { new_segment: true } : {}) } });
    }
}

describe('recordings kept only on this device', () => {
    beforeEach(() => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('no requests')));
    });
    afterEach(() => {
        expect(fetch).not.toHaveBeenCalled();
        vi.unstubAllGlobals();
    });

    it('does not make a recorder database while looking for walks', async () => {
        expect(await deviceWalks(null)).toEqual([]);
        expect(await indexedDB.databases()).toEqual([]);
        const databases = indexedDB.databases.bind(indexedDB);
        Object.defineProperty(indexedDB, 'databases', { value: undefined });
        expect(await deviceWalks(5)).toEqual([]);
        expect(await databases()).toEqual([]);
    });

    it('lists only the confirmed owner, excludes pending discards and never offers a stale original', async () => {
        const store = await idbStore();
        await saved(store, 'guest', { owner: GUEST });
        await saved(store, 'mine', { typedName: 'My name' });
        await saved(store, 'other', { owner: accountOwner(7) });
        await saved(store, 'running', { running: true });
        await saved(store, 'unfinished', { endedAtMs: undefined });
        await saved(store, 'upload', { putSent: true });
        await saved(store, 'sent', { created: true, endSent: true });
        await saved(store, 'gone', { failed: 'gone' });
        await saved(store, 'corrected', { cut: { startedAtMs, endedAtMs: startedAtMs + 1000, version: 1 } });
        await saved(store, 'discarded');
        await store.putMeta(ownerKey(DISCARDS, owner), ['discarded']);
        await saved(store, 'all-private');
        await store.queuePurge('all-private');
        expect((await deviceWalks(null)).map((walk) => walk.uuid)).toEqual(['guest']);
        expect(await deviceWalks(5)).toMatchObject([{ uuid: 'mine', name: 'My name', startedAtMs, utcOffsetS: 3600 }]);
        expect(await deviceWalks(0)).toEqual([]);
    });

    it('preserves times, heights, hidden-zone breaks and pauses and rechecks zones before a copy', async () => {
        const store = await idbStore();
        await saved(store, 'mine');
        const [walk] = await deviceWalks(5);
        expect(await walk!.preview()).toEqual([
            [
                [10, 60],
                [10.01, 60],
            ],
            [
                [10.03, 60],
                [10.04, 60],
            ],
            [
                [10.05, 60],
                [10.06, 60],
                [10.07, 60],
            ],
        ]);
        await store.putZone({ id: 1, lat: 60, lon: 10.06, radius: 100, shift: { bearing: 90, fraction: 0.3 } });
        const file = await walk!.file('My walk & café');
        expect(file.name).toBe('My walk & café.gpx');
        const text = await file.text();
        const track = await trackFromGpx(text);
        expect(track.title).toBe('My walk & café');
        expect([...track.lon]).toEqual([10, 10.01, 10.03, 10.04, 10.05, 10.07]);
        expect([...track.ele]).toEqual([100, 101, 103, 104, 105, 107]);
        expect(track.starts).toEqual([0, 2, 4, 5]);
        expect(text).toContain('<time>2026-01-01T00:00:00Z</time>');
        expect(await store.queueLength('mine')).toBe(7);
        expect(await store.fixes('mine')).toHaveLength(8);
    });

    it('rechecks ownership and sync status after listing and refuses an empty queue without reading originals', async () => {
        const store = await idbStore();
        await saved(store, 'mine');
        const [walk] = await deviceWalks(5);
        await store.updateTrip('mine', { owner: GUEST });
        await expect(walk!.preview()).rejects.toThrow();
        await store.updateTrip('mine', { owner, created: true });
        await expect(walk!.file('Test')).rejects.toThrow();
        await store.updateTrip('mine', { created: false });
        await store.queuePurge('mine');
        await expect(walk!.file('Test')).rejects.toThrow();
    });

    it('finds local walks without database enumeration and retires the old selection after logout', async () => {
        const store = await idbStore();
        await saved(store, 'mine');
        Object.defineProperty(indexedDB, 'databases', { value: undefined });
        rememberAccount(true);
        const [walk] = await deviceWalks(5);
        rememberAccount(false);
        await expect(walk!.preview()).rejects.toThrow();
        await expect(walk!.file('Test')).rejects.toThrow();
    });
});
