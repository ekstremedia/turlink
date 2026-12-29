// What the device keeps and who can see it (R19, R23). BOTH stores are held to the interface's rules here, the same cases for
// each: the in-memory one that stands in for IndexedDB in every other recording test, and `idbStore` over `fake-indexeddb`
// (a complete IndexedDB in plain JavaScript, Apache-2.0, a dev dependency only). Owners are invisible to each other, the
// queue's positions are the `seq`s and close up when a point goes, an original and the queue are two tables, a walk's record
// is changed by field in one step, and "remove everything" is everything. A real browser's IndexedDB, a reload and a recovery
// are `tests/browser/record.spec.ts`.
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { queueDiscard, pendingDiscards, discardWithdrawals, settleDiscard } from '../../resources/js/record/discards';
import { accountBudget, accountDeadline } from '../../resources/js/record/update-retry';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
    cooldown,
    erased,
    fenceWithdrawal,
    idbStore,
    memoryStore,
    ownerKey,
    permitKey,
    rememberCooldown,
    retainedStops,
    type Store,
    zoneSnapshot,
    ZONE_REVISION,
} from '../../resources/js/record/store';
import {
    GUEST,
    accountOwner,
    type Fix,
    type QueueEntry,
    type TripRecord,
    type Zone,
} from '../../resources/js/record/types';
import { T0, fakeServer } from './record-support';
import { createSync } from '../../resources/js/record/sync';

// `idbStore` reads the key ranges from the page's globals, as the browser has them.
Object.assign(globalThis, { IDBKeyRange });

const trip = (uuid: string, owner = GUEST, startedAtMs = T0): TripRecord => ({
    uuid,
    owner,
    startedAtMs,
    running: false,
    utcOffsetS: 3600,
    lang: 'nb',
    nextN: 0,
    lastFixMs: startedAtMs,
    distanceM: 0,
    runMs: 0,
    created: false,
    nextSeq: 0,
    endSent: false,
    pendingDeletes: [],
});
const fix = (n: number, hidden = false): Fix => ({ n, t: T0 + n * 5000, lat: 60 + n / 1e4, lon: 10, hidden });
const entry = (n: number): QueueEntry => ({ n, point: { t: T0 + n * 5000, lat: 60 + n / 1e4, lon: 10 } });
const zone: Zone = { id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 90, fraction: 0.4 } };

/** A queue of `n`s, in this order, as the recorder would have appended them. */
async function queued(store: Store, uuid: string, ns: number[]) {
    for (const n of ns) await store.queueAppend(uuid, entry(n));
}
const numbers = async (store: Store, uuid: string) => (await store.queueRange(uuid, 0, 1000)).map((one) => one.n);

const stores: Array<[string, () => Promise<Store>]> = [
    ['the in-memory store', async () => memoryStore()],
    ['the IndexedDB store (fake-indexeddb)', () => idbStore(new IDBFactory())],
];

it('requires the exact live grant and cancellation at the point of dispatch', async () => {
    const store = await idbStore(new IDBFactory());
    const publication = {
        epoch: 1,
        generation: 'g',
        fence: 'f',
        permit: 'p',
        authority: 'a',
        renewAt: 20,
        stopping: false,
        confirmation: 'c',
    };
    const held = { ...trip('a', accountOwner(7)), running: true, publication };
    await store.putTrip(held);
    await store.putMeta(permitKey('a'), 'p');
    const snapshot = await zoneSnapshot(store);
    const submit = () => store.atDispatch!(snapshot.key, () => true, held);
    expect(await submit()).toBe(true);
    for (const changed of [
        { epoch: 2 },
        { generation: 'new' },
        { authority: 'new' },
        { stopping: true },
        { confirmation: 'new' },
        { permit: 'new' },
    ]) {
        await store.putTrip({ ...held, publication: { ...publication, ...changed } });
        expect(await submit()).toBeUndefined();
    }
    for (const changed of [{ cancelledConsent: 'stopped' }, { owner: accountOwner(8) }, { running: false }]) {
        await store.putTrip({ ...held, ...changed });
        expect(await submit()).toBeUndefined();
    }
    await store.putTrip(held);
    await store.deleteMeta(permitKey('a'));
    expect(await submit()).toBeUndefined();
    expect(await store.atDispatch!(snapshot.key, () => true)).toBe(true);
    const before = Date.now();
    await fenceWithdrawal(store, held.uuid, held.owner);
    const deadline = (await store.trip(held.uuid))!.publication!.withdrawalUntil!;
    expect(deadline).toBeGreaterThanOrEqual(before + 120000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 120000);
    await store.updateTrip(held.uuid, {
        publication: { ...publication, stopping: true, withdrawalUntil: deadline - 5000 },
    });
    await fenceWithdrawal(store, held.uuid, held.owner);
    expect((await store.trip(held.uuid))!.publication!.withdrawalUntil).toBe(deadline - 5000);
    await store.updateTrip(held.uuid, {
        publication: { ...publication, stopping: true, preparing: true, priorEpoch: 0 },
    });
    await fenceWithdrawal(store, held.uuid, held.owner);
    expect((await store.trip(held.uuid))!.publication!.withdrawalUntil).toBeNull();
});

it.each(['device', 'saved', 'remote'])('refuses a %s delete at the final abortable IndexedDB write', async (target) => {
    const store = await idbStore(new IDBFactory());
    const owner = accountOwner(7);
    const local = target !== 'remote';
    if (local) {
        await store.putTrip({ ...trip('saved', owner), created: target === 'saved' });
        await store.appendFix('saved', fix(0));
        await store.queueAppend('saved', entry(0));
    }
    let allowed = true;
    const current = () => allowed;
    const remove = Reflect.get(IDBObjectStore.prototype, 'delete');
    const put = Reflect.get(IDBObjectStore.prototype, 'put');
    const deleting = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
        this: IDBObjectStore,
        key,
    ) {
        const request = remove.call(this, key);
        if (this.name === 'queue')
            request.addEventListener('success', () => {
                allowed = false;
            });
        return request;
    });
    const writing = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value,
        key,
    ) {
        const request = put.call(this, value, key);
        if (!local && key === ownerKey('discards', owner))
            request.addEventListener('success', () => {
                allowed = false;
            });
        return request;
    });
    try {
        const result =
            target === 'device'
                ? await store.deleteTrip('saved', current)
                : await store.enqueueDiscard(owner, 'saved', current, undefined, local ? 'saved' : false);
        expect(allowed).toBe(false);
        expect(result).toBe(false);
        expect(await pendingDiscards(store, owner)).toEqual([]);
        expect((await discardWithdrawals(store, owner)).size).toBe(0);
        expect(!!(await store.trip('saved'))).toBe(local);
        expect(await store.fixes('saved')).toHaveLength(local ? 1 : 0);
        expect(await store.queueLength('saved')).toBe(local ? 1 : 0);
        const server = fakeServer();
        const sync = createSync({
            store,
            api: server.api,
            owner: () => owner,
            mode: () => 'never',
            accountConfirmed: () => true,
            now: () => T0,
            uuid: () => 'new',
        });
        await sync.flush();
        expect(server.kinds()).toEqual([]);
        expect(await store.fixes('saved')).toHaveLength(local ? 1 : 0);
    } finally {
        deleting.mockRestore();
        writing.mockRestore();
    }
});

it('consumes the running recorder confirmation once', async () => {
    const store = await idbStore(new IDBFactory());
    const owner = accountOwner(7);
    await store.putTrip({ ...trip('running', owner), running: true });
    const current = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    expect(await queueDiscard(store, owner, 'running', current, undefined, true)).toBe(true);
    expect(current).toHaveBeenCalledOnce();
    expect(await pendingDiscards(store, owner)).toEqual(['running']);
    expect(await store.trip('running')).toBeDefined();
});

it('rolls back the whole saved deletion when IndexedDB aborts after the last queued write', async () => {
    const store = await idbStore(new IDBFactory());
    const owner = accountOwner(7);
    await store.putTrip({
        ...trip('saved', owner),
        created: true,
        publication: {
            generation: 'g',
            epoch: 1,
            stopping: true,
            withdrawalUntil: null,
            permit: 'p',
            authority: 'a',
            fence: 'f',
            renewAt: 0,
        },
    });
    await store.appendFix('saved', fix(0));
    await store.queueAppend('saved', entry(0));
    await store.putMeta(permitKey('saved'), 'permit');
    await queueDiscard(store, owner, 'old', undefined, null);
    localStorage.setItem('turlink-stop-saved', '1');
    const remove = Reflect.get(IDBObjectStore.prototype, 'delete');
    const abort = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, key) {
        const request = remove.call(this, key);
        if (this.name === 'queue') request.onsuccess = () => this.transaction.abort();
        return request;
    });
    try {
        await expect(store.enqueueDiscard(owner, 'saved', () => true, undefined, 'saved')).rejects.toBeDefined();
        expect(await store.trip('saved')).toBeDefined();
        expect(await store.fixes('saved')).toEqual([fix(0)]);
        expect(await store.queueLength('saved')).toBe(1);
        expect(await store.meta(permitKey('saved'))).toBe('permit');
        expect(await pendingDiscards(store, owner)).toEqual(['old']);
        expect(await discardWithdrawals(store, owner)).toEqual(new Map([['old', null]]));
        expect(localStorage.getItem('turlink-stop-saved')).toBe('1');
    } finally {
        abort.mockRestore();
        localStorage.removeItem('turlink-stop-saved');
    }
});

describe.each(stores)('%s', (_name, open) => {
    describe('trips and their owners (R23)', () => {
        it('clears fallback stops only for erased walks', async () => {
            const store = await open();
            await store.putTrip(trip('a', accountOwner(7)));
            await store.putTrip(trip('b', accountOwner(8)));
            try {
                for (const key of ['turlink-stop-a', 'turlink-stop-b', 'turlink-theme']) localStorage.setItem(key, '1');
                await store.removeOwner(accountOwner(7));
                expect(localStorage.getItem('turlink-stop-a')).toBeNull();
                expect(localStorage.getItem('turlink-stop-b')).toBe('1');
                await store.removeAll();
                expect(localStorage.getItem('turlink-stop-b')).toBeNull();
                expect(localStorage.getItem('turlink-theme')).toBe('1');
            } finally {
                localStorage.clear();
            }
        });

        it('lists only the owner’s walks, the newest first, and a guest never sees an account’s', async () => {
            const store = await open();
            await store.putTrip(trip('a', GUEST, T0));
            await store.putTrip(trip('b', GUEST, T0 + 1000));
            await store.putTrip(trip('c', accountOwner(7), T0 + 2000));

            expect((await store.trips(GUEST)).map((one) => one.uuid)).toEqual(['b', 'a']);
            expect((await store.trips(accountOwner(7))).map((one) => one.uuid)).toEqual(['c']);
            expect(await store.trips(accountOwner(8))).toEqual([]);
        });

        it('lists every walk of every owner for the one thing that reaches all of them', async () => {
            const store = await open();
            await store.putTrip(trip('a', GUEST));
            await store.putTrip(trip('b', accountOwner(7)));
            await store.putTrip(trip('c', accountOwner(8)));

            expect((await store.allTrips()).map((one) => one.uuid).sort()).toEqual(['a', 'b', 'c']);
        });

        it('hands out copies: a record changed in memory is not changed until it is written', async () => {
            const store = await open();
            await store.putTrip(trip('a'));
            const read = (await store.trip('a'))!;
            read.name = 'changed';

            expect((await store.trip('a'))!.name).toBeUndefined();
        });

        it('takes a walk with its originals and its queue when it is deleted, and only that walk', async () => {
            const store = await open();
            await store.putTrip(trip('a'));
            await store.putTrip(trip('b'));
            await store.appendFix('a', fix(0));
            await store.queueAppend('a', entry(0));
            await store.appendFix('b', fix(0));
            await store.queueAppend('b', entry(0));

            expect(await store.deleteTrip('a', () => false)).toBe(false);
            expect(await store.fixes('a')).toHaveLength(1);
            expect(await store.queueLength('a')).toBe(1);
            await store.deleteTrip('a', (trip) => trip.uuid === 'a');

            expect(await store.trip('a')).toBeUndefined();
            expect(await store.fixes('a')).toEqual([]);
            expect(await store.queueLength('a')).toBe(0);
            expect(await store.fixes('b')).toHaveLength(1);
            expect(await store.queueLength('b')).toBe(1);
        });
    });

    describe('a walk’s record is changed by field, in one step (`updateTrip`)', () => {
        it('does not settle an uncertain upload against zones that changed before the write', async () => {
            const store = await open();
            await store.putTrip({ ...trip('a'), maybeSentTo: 3 });
            const stale = await zoneSnapshot(store);
            await store.putZone(zone);
            const update = { nextSeq: 3, maybeSentTo: undefined };
            expect(await store.updateTrip('a', update, stale.key)).toBeUndefined();
            expect(await store.trip('a')).toMatchObject({ nextSeq: 0, maybeSentTo: 3 });
            expect(await store.updateTrip('a', update, (await zoneSnapshot(store)).key)).toMatchObject(update);
        });

        it('changes the fields it is given and nothing else, and answers the record as written', async () => {
            const store = await open();
            await store.putTrip({ ...trip('a'), distanceM: 40, nextSeq: 3 });

            const written = await store.updateTrip('a', { running: true, lastFixMs: T0 + 9 });

            expect(written).toMatchObject({ uuid: 'a', running: true, lastFixMs: T0 + 9, distanceM: 40, nextSeq: 3 });
            expect(await store.trip('a')).toEqual(written);
        });

        it('takes a function of the record as it is now, for a change that depends on what is there', async () => {
            const store = await open();
            await store.putTrip({ ...trip('a'), distanceM: 40 });

            await store.updateTrip('a', (held) => ({ distanceM: held.distanceM + 2.5 }));
            await store.updateTrip('a', (held) => ({ distanceM: held.distanceM + 2.5 }));

            expect((await store.trip('a'))!.distanceM).toBe(45);
        });

        it('writes nothing and answers undefined when the walk is gone: a deleted walk is not made again', async () => {
            const store = await open();
            await store.putTrip(trip('a'));
            await store.putMeta(permitKey('a'), 'consent');
            await store.deleteTrip('a');

            expect(await store.meta(permitKey('a'))).toBeUndefined();
            expect(await store.updateTrip('a', { running: true })).toBeUndefined();
            expect(await store.trip('a')).toBeUndefined();
            expect(await store.allTrips()).toEqual([]);
        });

        it('loses neither of two writers’ fields when both change the record at once', async () => {
            const store = await open();
            await store.putTrip(trip('a'));

            // The recorder's fields and the upload's, in the same moment: neither writes the other's old values back.
            await Promise.all([
                store.updateTrip('a', { distanceM: 500, nextN: 4 }),
                store.updateTrip('a', { created: true, nextSeq: 3 }),
                store.updateTrip('a', { running: true }),
            ]);

            expect(await store.trip('a')).toMatchObject({
                distanceM: 500,
                nextN: 4,
                created: true,
                nextSeq: 3,
                running: true,
            });
        });
    });

    describe('the originals and the queue are two tables (R19)', () => {
        it('keeps a hidden original and queues nothing for it', async () => {
            const store = await open();
            await store.putTrip(trip('a'));
            await store.appendFix('a', fix(0, true));
            await store.appendFix('a', fix(1));
            await store.queueAppend('a', entry(1));

            expect((await store.fixes('a')).map((one) => one.hidden)).toEqual([true, false]);
            expect(await store.queueRange('a', 0, 10)).toEqual([entry(1)]);
        });

        it('keeps the originals in the order they were taken, one walk apart from another', async () => {
            const store = await open();
            for (const n of [2, 0, 1]) await store.appendFix('a', fix(n));
            await store.appendFix('b', fix(0));

            expect((await store.fixes('a')).map((one) => one.n)).toEqual([0, 1, 2]);
        });

        it('writes a number taken twice over the first (the key is the number), as the browser’s table does', async () => {
            const store = await open();
            await store.appendFix('a', fix(0));
            await store.appendFix('a', { ...fix(0), lat: 61 });

            expect((await store.fixes('a')).map((one) => one.lat)).toEqual([61]);
        });

        it('drops the originals after a number, and the queue entries that came from them, saying where the first stood', async () => {
            const store = await open();
            await store.putTrip(trip('a'));
            for (const n of [0, 1, 2, 3, 4]) await store.appendFix('a', fix(n));
            await queued(store, 'a', [0, 1, 3, 4]); // fix 2 was in a zone

            await store.dropFixesAfter('a', 2);
            const dropped = await store.queueDropAfter('a', 2);

            expect((await store.fixes('a')).map((one) => one.n)).toEqual([0, 1, 2]);
            expect(dropped).toEqual({ first: 2, removed: 2 });
            expect(await numbers(store, 'a')).toEqual([0, 1]);
            // Nothing after the number: nothing goes, and "first" is the end.
            expect(await store.queueDropAfter('a', 9)).toEqual({ first: 2, removed: 0 });
        });

        it('drops after a number from a queue with holes in its keys, and leaves another walk’s queue alone', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2, 3, 4, 5]);
            await queued(store, 'b', [0, 1, 2, 3, 4, 5]);
            await store.queueRemove('a', [1]);

            expect(await store.queueDropAfter('a', 3)).toEqual({ first: 3, removed: 2 });
            expect(await numbers(store, 'a')).toEqual([0, 2, 3]);
            expect(await numbers(store, 'b')).toEqual([0, 1, 2, 3, 4, 5]);
        });
    });

    describe('the queue is numbered by position', () => {
        it('invalidates recorder proof within the same operation as an acknowledged queue trim', async () => {
            const store = await open();
            await store.putTrip({
                ...trip('a', accountOwner(1)),
                running: true,
                nextSeq: 3,
                device: { confirmed: 3, secret: 'synthetic', generation: 'row', revision: 'r' },
            });
            await queued(store, 'a', [0, 1, 2]);
            await store.queueDropAfter('a', 1);
            await store.queueAppend('a', entry(5));
            expect((await store.trip('a'))?.device).toBeUndefined();
        });

        it('reads a range by position, and closes up when a point is removed', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2, 3, 4, 5]);

            expect((await store.queueRange('a', 2, 3)).map((one) => one.n)).toEqual([2, 3, 4]);
            expect((await store.queueRange('a', 4, 500)).map((one) => one.n)).toEqual([4, 5]);
            expect(await store.queueRange('a', 6, 10)).toEqual([]);
            expect(await store.queueLength('a')).toBe(6);

            // Point 3 is refused: the ones after it are numbered again, with no hole.
            await store.queueRemove('a', [3]);
            expect(await numbers(store, 'a')).toEqual([0, 1, 2, 4, 5]);
            expect((await store.queueRange('a', 3, 1))[0]!.n).toBe(4);
            expect((await store.queueRange('a', 3, 1))[0]!.point.new_segment).toBe(true);
        });

        it('carries a rejected segment boundary over a run of rejected fixes', async () => {
            const store = await open();
            await queued(store, 'a', [0]);
            const paused = entry(1);
            paused.point.new_segment = true;
            await store.queueAppend('a', paused);
            await queued(store, 'a', [2, 3, 4]);
            await store.queueRemove('a', [1, 2]);
            expect((await store.queueRange('a', 0, 3)).map((e) => e.point.new_segment)).toEqual([
                undefined,
                true,
                undefined,
            ]);
            await store.queueRemove('a', [1, 2]);
            await store.queueAppend('a', entry(5));
            expect((await store.queueLast('a'))?.point.new_segment).toBe(true);
        });

        it('removes several positions at once, the first and the last included', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2, 3, 4, 5]);

            await store.queueRemove('a', [0, 2, 5]);

            expect(await numbers(store, 'a')).toEqual([1, 3, 4]);
            expect(await store.queueLength('a')).toBe(3);
        });

        it('keeps appending after a removal: the next point is numbered after the last one that is left', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2]);
            await store.queueRemove('a', [2]);
            await store.queueAppend('a', entry(3));

            expect(await numbers(store, 'a')).toEqual([0, 1, 3]);
            expect((await store.queueRange('a', 2, 1))[0]!.n).toBe(3);
        });

        it('reads the last entry from the end, and none from an empty queue', async () => {
            const store = await open();
            expect(await store.queueLast('a')).toBeUndefined();
            await queued(store, 'a', [0, 1, 2]);
            await queued(store, 'b', [7]);

            expect((await store.queueLast('a'))!.n).toBe(2);
            await store.queueRemove('a', [2]);
            expect((await store.queueLast('a'))!.n).toBe(1);
        });

        it('empties the queue when the walk is sent, and only that walk’s', async () => {
            const store = await open();
            await queued(store, 'a', [0]);
            await queued(store, 'b', [0]);
            await store.queuePurge('a');
            expect(await store.queueLength('a')).toBe(0);
            expect(await store.queueLength('b')).toBe(1);
        });
    });

    describe('a hidden zone added later cuts what is queued and not yet sent (`queueCut`)', () => {
        const odd = (one: QueueEntry) => one.n % 2 === 1;

        it('removes the entries it is told to from a position on, and says how many', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2, 3, 4, 5]);

            // Position 0 to 1 are sent already (from = 2): 3 and 5 go, 1 stays because it was sent.
            expect(await store.queueCut('a', 2, odd)).toBe(2);
            expect(await numbers(store, 'a')).toEqual([0, 1, 2, 4]);
        });

        it('makes the first entry kept after a removed run begin a new segment, and no other', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2, 4, 5, 6]);

            await store.queueCut('a', 0, (one) => one.n === 1 || one.n === 2 || one.n === 5);

            const left = await store.queueRange('a', 0, 10);
            expect(left.map((one) => [one.n, one.point.new_segment === true])).toEqual([
                [0, false],
                [4, true],
                [6, true],
            ]);
        });

        it('makes no break where nothing stands before the first entry kept', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2, 3]);

            await store.queueCut('a', 0, (one) => one.n < 2);

            expect((await store.queueRange('a', 0, 10)).map((one) => one.point.new_segment)).toEqual([
                undefined,
                undefined,
            ]);
        });

        it('breaks after a run of entries that were sent: the entry before the run is kept', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2, 3]);

            // Entries 0 and 1 are sent; 2 is inside the zone; 3 follows it.
            await store.queueCut('a', 2, (one) => one.n === 2);

            expect((await store.queueRange('a', 0, 10)).map((one) => [one.n, one.point.new_segment === true])).toEqual([
                [0, false],
                [1, false],
                [3, true],
            ]);
        });

        it('does nothing to another walk, and nothing when nothing is inside', async () => {
            const store = await open();
            await queued(store, 'a', [0, 1, 2]);
            await queued(store, 'b', [0, 1, 2]);

            expect(await store.queueCut('a', 0, () => false)).toBe(0);
            await store.queueCut('a', 0, odd);

            expect(await numbers(store, 'b')).toEqual([0, 1, 2]);
        });
    });

    describe('a walk moved to a new uuid (R24: kept as a new trip)', () => {
        it.each(['device', 'fallback'])('keeps a walk under the UUID of its %s stop marker', async (marker) => {
            const store = await open();
            const owner = accountOwner(4);
            await store.putTrip({ ...trip('old', owner), running: true });
            await store.appendFix('old', fix(0));
            await queued(store, 'old', [0]);
            if (marker === 'device') await store.putMeta(ownerKey('stop-old', owner), T0);
            else localStorage.setItem('turlink-stop-old', '1');
            try {
                await store.rekey('old', 'new');
                expect(await store.trip('new')).toBeUndefined();
                expect(await store.fixes('old')).toHaveLength(1);
                expect(await numbers(store, 'old')).toEqual([0]);
            } finally {
                localStorage.removeItem('turlink-stop-old');
            }
        });

        it('moves the walk with its originals and queue, to the same positions', async () => {
            const store = await open();
            await store.putTrip(trip('old'));
            await store.appendFix('old', fix(0));
            await store.appendFix('old', fix(1));
            await queued(store, 'old', [0, 1, 2]);
            await store.queueRemove('old', [1]);
            await store.putMeta(permitKey('old'), 'consent');

            await store.rekey('old', 'new');
            expect(await store.meta(permitKey('old'))).toBeUndefined();
            expect(await store.meta(permitKey('new'))).toBeUndefined();

            expect(await store.trip('old')).toBeUndefined();
            expect((await store.trip('new'))!.uuid).toBe('new');
            expect(await store.fixes('new')).toHaveLength(2);
            expect(await numbers(store, 'new')).toEqual([0, 2]);
            expect(await store.queueLength('old')).toBe(0);
            expect(await store.fixes('old')).toEqual([]);
            expect((await store.queueRange('new', 1, 1))[0]!.n).toBe(2);
        });

        it('keeps the walk’s owner and its record, only the uuid changes', async () => {
            const store = await open();
            await store.putTrip({ ...trip('old', accountOwner(4)), created: true, nextSeq: 5 });

            await store.rekey('old', 'new');

            expect(await store.trip('new')).toMatchObject({ owner: accountOwner(4), created: true, nextSeq: 5 });
            expect((await store.trips(accountOwner(4))).map((one) => one.uuid)).toEqual(['new']);
        });

        it('has nothing to move for a walk that is not there, and does not make one', async () => {
            const store = await open();
            await store.rekey('nobody', 'else');
            expect(await store.trip('else')).toBeUndefined();
            expect(await store.allTrips()).toEqual([]);
        });

        it('does not lose a walk that is moved onto a uuid whose records are being read at the same time', async () => {
            const store = await open();
            await store.putTrip(trip('old'));
            await queued(store, 'old', [0, 1, 2, 3, 4]);

            await Promise.all([store.rekey('old', 'new'), store.queueLength('old')]);

            expect(await numbers(store, 'new')).toEqual([0, 1, 2, 3, 4]);
        });
    });

    describe('zones, settings and what is removed', () => {
        it('keeps zones in the order they were made and forgets one on request', async () => {
            const store = await open();
            await store.putZone({ ...zone, id: 2 });
            await store.putZone(zone);
            expect((await store.zones()).map((one) => one.id)).toEqual([1, 2]);
            await store.deleteZone(1);
            expect((await store.zones()).map((one) => one.id)).toEqual([2]);
        });

        it('keeps a zone’s shift as a fraction of the radius and a bearing, and writes a resized zone over the old one', async () => {
            const store = await open();
            await store.putZone(zone);
            const first = await store.meta(ZONE_REVISION);
            expect(first).toBeTruthy();
            await store.putZone({ ...zone, radius: 800 });
            expect(await store.meta(ZONE_REVISION)).not.toBe(first);

            const [kept] = await store.zones();
            expect(kept).toMatchObject({ radius: 800, shift: { bearing: 90, fraction: 0.4 } });
            expect(await store.zones()).toHaveLength(1);
        });

        it('keeps small answers by key and forgets one on request', async () => {
            const store = await open();
            await store.putMeta('a', { x: 1 });
            expect(await store.meta('a')).toEqual({ x: 1 });
            await store.deleteMeta('a');
            expect(await store.meta('a')).toBeUndefined();
        });

        it('removes one owner’s walks and that owner’s meta, and nothing else', async () => {
            const store = await open();
            await store.putTrip(trip('mine', accountOwner(1)));
            await store.putTrip(trip('theirs', accountOwner(2)));
            await store.putTrip(trip('guest'));
            await store.appendFix('mine', fix(0));
            await store.queueAppend('mine', entry(0));
            await store.appendFix('theirs', fix(0));
            await store.queueAppend('theirs', entry(0));
            await store.putMeta(ownerKey('lastSync', accountOwner(1)), 'x');
            await store.putMeta(ownerKey('lastSync', accountOwner(2)), 'y');
            await store.putMeta('settings', { upload: 'live' });
            await store.putZone(zone);

            await store.removeOwner(accountOwner(1));

            expect(await store.trips(accountOwner(1))).toEqual([]);
            expect(await store.fixes('mine')).toEqual([]);
            expect(await store.queueLength('mine')).toBe(0);
            expect(await store.meta(ownerKey('lastSync', accountOwner(1)))).toBeUndefined();
            expect(await store.meta(ownerKey('lastSync', accountOwner(2)))).toBe('y');
            expect(await store.trips(accountOwner(2))).toHaveLength(1);
            expect(await store.fixes('theirs')).toHaveLength(1);
            expect(await store.queueLength('theirs')).toBe(1);
            expect(await store.trips(GUEST)).toHaveLength(1);
            expect(await store.zones()).toHaveLength(1);
            expect(await store.meta('settings')).toEqual({ upload: 'live' });
        });

        it('removes the guest’s data only with the guest, not an account’s whose number looks like it', async () => {
            const store = await open();
            await store.putTrip(trip('guest'));
            await store.putTrip(trip('acct', accountOwner(1)));

            await store.removeOwner(GUEST);

            expect(await store.trips(GUEST)).toEqual([]);
            expect(await store.trips(accountOwner(1))).toHaveLength(1);
        });

        it('removes everything of everyone, zones and settings too', async () => {
            const store = await open();
            await store.putTrip(trip('a'));
            await store.putTrip(trip('b', accountOwner(3)));
            await store.appendFix('a', fix(0));
            await store.queueAppend('b', entry(0));
            await store.putZone(zone);
            await store.putMeta('settings', 1);

            await store.removeAll();

            expect(await store.trips(GUEST)).toEqual([]);
            expect(await store.trips(accountOwner(3))).toEqual([]);
            expect(await store.fixes('a')).toEqual([]);
            expect(await store.queueLength('b')).toBe(0);
            expect(await store.zones()).toEqual([]);
            expect(await store.meta('settings')).toBeUndefined();
        });

        it('keeps the deletes of discarded walks (`discards:<owner>`): only trip uuids, the server still has to hear them', async () => {
            const store = await open();
            await store.putMeta(ownerKey('discards', accountOwner(3)), ['u1', 'u2']);
            await store.putMeta(ownerKey('lastSync', accountOwner(3)), 'T');
            await store.putMeta('settings', 1);

            await store.removeAll();

            expect(await store.meta(ownerKey('discards', accountOwner(3)))).toEqual(['u1', 'u2']);
            expect(await store.meta(ownerKey('lastSync', accountOwner(3)))).toBeUndefined();
            expect(await store.meta('settings')).toBeUndefined();
        });

        it('retains the legacy UUID queue and settles each live notice atomically with its own delete', async () => {
            const store = await open();
            const owner = accountOwner(12);
            const key = ownerKey('discards', owner);
            await store.putMeta(key, ['legacy']);
            const deadline = Date.now() + 32000;
            await queueDiscard(store, owner, 'later', undefined, deadline);
            await queueDiscard(store, owner, 'unknown', undefined, null);
            await queueDiscard(store, owner, 'later', undefined, deadline + 20000);
            await store.removeAll();
            expect(await store.meta(key)).toEqual(['legacy', 'later', 'unknown']);
            expect([...(await discardWithdrawals(store, owner))]).toEqual([
                ['later', deadline],
                ['unknown', null],
            ]);
            await settleDiscard(store, owner, 'later');
            expect(await pendingDiscards(store, owner)).toEqual(['legacy', 'unknown']);
            expect([...(await discardWithdrawals(store, owner))]).toEqual([['unknown', null]]);
            await store.removeOwner(owner);
            expect((await discardWithdrawals(store, owner)).size).toBe(0);
        });
        it('requires the original discard target and rechecks the exact owner at commit', async () => {
            const store = await open();
            const owner = accountOwner(73);
            await store.putTrip(trip('other', accountOwner(74)));
            expect(await queueDiscard(store, owner, 'missing', () => true, null, true)).toBe(false);
            expect(await queueDiscard(store, owner, 'other', () => true, null, true)).toBe(false);
            expect(await queueDiscard(store, owner, 'remote', () => false, null, false)).toBe(false);
            expect(await pendingDiscards(store, owner)).toEqual([]);
            expect(await queueDiscard(store, owner, 'remote', () => true, undefined, false)).toBe(true);
            expect(await pendingDiscards(store, owner)).toEqual(['remote']);
        });
        it('device erasure keeps only conditional Stop fields and rejects a stale acknowledgment', async () => {
            const store = await open();
            const owner = accountOwner(59);
            const publication = {
                epoch: 4,
                generation: 'source',
                authority: 'authority',
                permit: 'permit',
                fence: 'fence',
                zones: 'zones',
                renewAt: 100,
                stopping: true,
                withdrawalUntil: null,
                priorEpoch: 3,
                priorConsent: 2,
                confirmation: 'consent',
            };
            await store.putTrip({ ...trip('walk', owner), publication, device: { secret: 'secret', confirmed: 12 } });
            await store.putTrip({
                ...trip('elapsed', owner),
                publication: { ...publication, withdrawalUntil: Date.now() - 1 },
            });
            await store.putTrip({ ...trip('other', accountOwner(60)), publication });
            const until = Date.now() + 30000;
            await store.putMeta(ownerKey('live-retry', owner), until);
            await store.putMeta(ownerKey('points-retry', owner), until);
            await store.removeAll();
            await store.removeAll();
            const entries = await retainedStops(store, owner);
            expect(await store.meta(ownerKey('live-retry', owner))).toBe(until);
            expect(await store.meta(ownerKey('points-retry', owner))).toBe(until);
            // A wall deadline from another document cannot prove that a lease elapsed.
            expect(entries?.size).toBe(2);
            expect(entries?.has('elapsed')).toBe(true);
            const target = entries!.get('walk')!;
            expect(target).toStrictEqual({
                epoch: 4,
                generation: 'source',
                priorEpoch: 3,
                priorConsent: 2,
                confirmation: 'consent',
                withdrawalUntil: null,
            });
            await store.settleStop(owner, 'walk', target, until);
            expect((await retainedStops(store, owner))?.get('walk')?.retryAt).toBe(until);
            await store.settleStop(owner, 'walk', { ...target, epoch: 3 });
            await store.settleStop(owner, 'walk', { ...target, confirmation: 'another' });
            expect((await retainedStops(store, owner))?.has('walk')).toBe(true);
            await store.removeOwner(owner);
            expect(await retainedStops(store, owner)).toBeUndefined();
            expect(await store.meta(ownerKey('live-retry', owner))).toBeUndefined();
            expect(await store.meta(ownerKey('points-retry', owner))).toBeUndefined();
            expect((await retainedStops(store, accountOwner(60)))?.has('other')).toBe(true);
        });
        it('commits a saved walk and its withdrawal with the legacy UUID list only for the verified target', async () => {
            const store = await open();
            const owner = accountOwner(7);
            await store.putMeta(ownerKey('discards', owner), ['old']);
            const held = { ...trip('saved', owner), putSent: true };
            await store.putTrip(held);
            await store.appendFix('saved', fix(0));
            await store.queueAppend('saved', entry(0));
            const commit = (current = true) => store.enqueueDiscard(owner, 'saved', () => current, undefined, 'saved');
            expect(await commit(false)).toBe(false);
            for (const changed of [{ running: true }, { owner: accountOwner(8) }, { putSent: false }]) {
                await store.putTrip({ ...held, ...changed });
                expect(await commit()).toBe(false);
            }
            expect(await pendingDiscards(store, owner)).toEqual(['old']);
            expect(await store.fixes('saved')).toHaveLength(1);
            expect(await store.queueLength('saved')).toBe(1);
            await store.putTrip({
                ...held,
                publication: {
                    generation: 'g',
                    epoch: 1,
                    stopping: true,
                    withdrawalUntil: null,
                    permit: 'p',
                    authority: 'a',
                    fence: 'f',
                    renewAt: 0,
                },
            });
            expect(await commit()).toEqual({ withdrawalUntil: null });
            expect(await pendingDiscards(store, owner)).toEqual(['old', 'saved']);
            expect(await discardWithdrawals(store, owner)).toEqual(new Map([['saved', null]]));
            expect(await store.trip('saved')).toBeUndefined();
            expect(await store.fixes('saved')).toEqual([]);
            expect(await store.queueLength('saved')).toBe(0);
            expect(await commit()).toBe(false);
        });

        it('drops an empty recording atomically, queuing a remote delete only if its creation may have arrived', async () => {
            const store = await open();
            const owner = accountOwner(7);
            const drop = (uuid: string) => store.enqueueDiscard(owner, uuid, () => true, undefined, 'empty');
            const held = { ...trip('pending', owner), running: true, putSent: true };
            await store.putTrip(held);
            await store.putTrip({ ...held, uuid: 'local', putSent: false });
            expect(await drop('local')).toBe(true);
            expect(await store.trip('local')).toBeUndefined();
            expect(await pendingDiscards(store, owner)).toEqual([]);
            expect(await drop('pending')).toBe(true);
            expect(await store.trip('pending')).toBeUndefined();
            expect(await pendingDiscards(store, owner)).toEqual(['pending']);

            await store.putTrip({ ...held, uuid: 'other', owner: accountOwner(8) });
            await store.putTrip({ ...held, uuid: 'saved', running: false });
            await store.putTrip({ ...held, uuid: 'recorded' });
            // IndexedDB can have a durable hidden original ahead of the recorder's metadata.
            await store.appendFix('recorded', fix(0, true));
            for (const uuid of ['other', 'saved', 'recorded']) {
                expect(await drop(uuid)).toBe(false);
                expect(await store.trip(uuid)).toBeDefined();
            }
            expect(await store.fixes('recorded')).toHaveLength(1);
            expect(await pendingDiscards(store, owner)).toEqual(['pending']);
        });

        it('cannot recreate a deleted owner’s queue during discard enqueue', async () => {
            const store = await open();
            const owner = accountOwner(45);
            await queueDiscard(store, owner, 'old', undefined, null);
            await queueDiscard(store, accountOwner(46), 'other');
            await Promise.all([queueDiscard(store, owner, 'new', undefined, null), store.removeOwner(owner)]);
            expect(await pendingDiscards(store, owner)).toEqual([]);
            expect((await discardWithdrawals(store, owner)).size).toBe(0);
            expect(await pendingDiscards(store, accountOwner(46))).toEqual(['other']);
        });
        it('cannot restore a surviving UUID or its deadline after account removal races settlement', async () => {
            const store = await open();
            const owner = accountOwner(42);
            await queueDiscard(store, owner, 'first', undefined, null);
            await queueDiscard(store, owner, 'second', undefined, null);
            await queueDiscard(store, accountOwner(43), 'other', undefined, null);
            await Promise.all([settleDiscard(store, owner, 'first'), store.removeOwner(owner)]);
            expect(await pendingDiscards(store, owner)).toEqual([]);
            expect((await discardWithdrawals(store, owner)).size).toBe(0);
            expect(await pendingDiscards(store, accountOwner(43))).toEqual(['other']);
        });
        it('rolls back the UUID queue when a companion write throws synchronously', async () => {
            const store = await open();
            const key = ownerKey('discards', accountOwner(14));
            await expect(
                queueDiscard(store, accountOwner(14), 'walk', undefined, (() => null) as unknown as number),
            ).rejects.toBeDefined();
            expect(await store.meta(key)).toBeUndefined();
        });
        it('deletes only the proven owner’s notice and pacing keys, including in-memory debt', async () => {
            const store = await open();
            const id = 9503;
            const keys = ['turlink-stop-notices-', 'turlink-refresh-', 'turlink-wait-'];
            for (const key of keys) {
                localStorage.setItem(key + id, '1');
                localStorage.setItem(key + id + '0', 'other');
            }
            localStorage.setItem('turlink-stop-notices-' + id + ':walk', 'null');
            const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
                throw new Error('full');
            });
            const budget = accountBudget(id);
            try {
                await budget(24);
                accountDeadline(id, 60);
                await store.removeOwner(accountOwner(id));
                expect(accountDeadline(id)).toBe(0);
                expect(localStorage.getItem('turlink-stop-notices-' + id + ':walk')).toBeNull();
                expect(await budget(24)).toBe(0);
                expect(await accountBudget(id)(1)).toBeLessThan(Date.now());
                for (const key of keys) {
                    expect(localStorage.getItem(key + id)).toBeNull();
                    expect(localStorage.getItem(key + id + '0')).toBe('other');
                }
            } finally {
                save.mockRestore();
                for (const key of keys) {
                    localStorage.removeItem(key + id);
                    localStorage.removeItem(key + id + '0');
                }
            }
        });
        it('forgets an answer only while it is the one that was seen', async () => {
            const store = await open();
            await store.putMeta(permitKey('a'), 'newer');
            await store.deleteMeta(permitKey('a'), 'older');
            expect(await store.meta(permitKey('a'))).toBe('newer');
            await store.deleteMeta(permitKey('a'), 'newer');
            expect(await store.meta(permitKey('a'))).toBeUndefined();
        });
        it('keeps no wait written while its owner is being erased, and keeps another owner’s', async () => {
            const store = await open();
            const [owner, other] = [accountOwner(9504), accountOwner(9505)];
            const [since, theirs] = [erased(owner), erased(other)];
            const removing = store.removeOwner(owner);
            await rememberCooldown(store, 'points-retry', owner, T0, since);
            await rememberCooldown(store, 'points-retry', other, T0, theirs);
            await removing;
            expect(await cooldown(store, ownerKey('points-retry', owner))).toBe(0);
            expect(await cooldown(store, ownerKey('points-retry', other))).toBe(T0);
            // A refusal met after the erasure belongs to whoever holds the id then.
            await rememberCooldown(store, 'points-retry', owner, T0, erased(owner));
            expect(await cooldown(store, ownerKey('points-retry', owner))).toBe(T0);
        });
        it('takes them with an account that was removed (nothing is left to delete for a deleted account)', async () => {
            const store = await open();
            await store.putMeta(ownerKey('discards', accountOwner(3)), ['u1']);
            await store.removeOwner(accountOwner(3));
            expect(await store.meta(ownerKey('discards', accountOwner(3)))).toBeUndefined();
        });
    });

    describe('a long queue', () => {
        // 1200 appends, each its own IndexedDB transaction: slower than Vitest's 5 s default on a busy machine.
        it('is read in batches by position without losing or repeating an entry', async () => {
            const store = await open();
            const all = Array.from({ length: 1200 }, (_, n) => n);
            await Promise.all(all.slice(0, 1).map((n) => store.queueAppend('a', entry(n))));
            for (const n of all.slice(1)) await store.queueAppend('a', entry(n));

            const read: number[] = [];
            for (let from = 0; from < 1200; from += 500) {
                read.push(...(await store.queueRange('a', from, 500)).map((one) => one.n));
            }

            expect(read).toEqual(all);
        }, 30_000);
    });
});

it('erasing a fallback memory store keeps the persistent device’s pending stop until that device is erased', async () => {
    const device = await idbStore(new IDBFactory());
    const memory = memoryStore();
    await device.putTrip({ ...trip('device', accountOwner(7)), running: true });
    await memory.putTrip(trip('memory', accountOwner(8)));
    try {
        for (const key of ['turlink-stop-device', 'turlink-stop-memory', 'turlink-stop-orphan'])
            localStorage.setItem(key, '1');
        await memory.removeAll();
        expect(localStorage.getItem('turlink-stop-memory')).toBeNull();
        expect(localStorage.getItem('turlink-stop-device')).toBe('1');
        expect(localStorage.getItem('turlink-stop-orphan')).toBe('1');
        await device.removeAll();
        expect(localStorage.getItem('turlink-stop-device')).toBeNull();
        expect(localStorage.getItem('turlink-stop-orphan')).toBeNull();
    } finally {
        localStorage.clear();
    }
});
