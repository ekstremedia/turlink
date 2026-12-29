// The upload (R11, R19, R24 and the numbering of `docs/app-api.md`): batches of the queue in numbered order, the
// backoff, every refusal and what each makes the device do, and the order that ends a trip. The server is `fakeServer()`,
// which keeps the contract's numbering, so a test can say "the reply was lost" and see that nothing is stored twice.
import { accountDeadline, clearAccountUpdates } from '../../resources/js/record/update-retry';
import { createAccountApi } from '../../resources/js/record/api';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
    BATCH_SIZE,
    CADENCE_MS,
    backoffSeconds,
    createSync,
    type TripApi,
    type SyncEvent,
    type SyncLock,
} from '../../resources/js/record/sync';
import { queueDiscard, pendingDiscards } from '../../resources/js/record/discards';
import { cutUnsent } from '../../resources/js/record/library';
import {
    cooldown,
    memoryStore,
    retainedStops,
    ownerKey,
    permitKey,
    pendingStopKey,
    stopKey,
    uploadFence,
    type Store,
} from '../../resources/js/record/store';
import {
    GUEST,
    accountOwner,
    type Owner,
    type QueueEntry,
    type TripRecord,
    type UploadMode,
} from '../../resources/js/record/types';
import type { Reply } from '../../resources/js/record/sync';
import { T0, fakeServer, haversine } from './record-support';

const ME = accountOwner(7);

/**
 * The Web Lock of two tabs, as a test can have it: one holder at a time; a caller that does not want to wait is told no.
 * `held` counts the rounds that ran.
 */
function sharedLock(): SyncLock & { ran: number } {
    let chain: Promise<void> = Promise.resolve();
    /** Callers holding the lock or waiting for it, as the browser counts them the moment a request is made. */
    let asked = 0;
    const lock = {
        ran: 0,
        reserve: () => {},
        holder: async () => 'local' as const,
        async run<T>(work: () => Promise<T>, { wait }: { wait: boolean }) {
            if (asked > 0 && !wait) return undefined;
            asked++;
            const before = chain;
            let release!: () => void;
            chain = new Promise<void>((resolve) => (release = resolve));
            await before;
            lock.ran++;
            try {
                return await work();
            } finally {
                asked--;
                release();
            }
        },
    };
    return lock;
}

function setup({
    owner = ME,
    mode = 'live' as UploadMode,
    lock,
    store = memoryStore(),
    deleting,
    confirmed,
}: {
    owner?: Owner;
    mode?: UploadMode;
    lock?: SyncLock;
    store?: Store;
    deleting?: (owner: Owner) => Promise<void>;
    /** Whether the account is the one this page confirmed (the page's own answer); without it the upload mode says. */
    confirmed?: () => boolean;
} = {}) {
    const server = fakeServer();
    let now = T0;
    let wallOffset = 0;
    let who: Owner = owner;
    let how: UploadMode = mode;
    let uuids = 0;
    const events: SyncEvent[] = [];
    /** What a test does inside a request, to be in the middle of a batch. */
    const hooks = {
        storedMode: undefined as UploadMode | undefined,
        beforePoints: null as null | (() => Promise<void>),
        /** Answers a batch with a refusal when it says so: a refusal that belongs to a point, not to the n-th request. */
        refuse: null as null | ((points: Array<{ seq: number; lat: number }>) => Reply | null),
        /** The server stores the next batch and the reply is lost on the way back (the network drops it). */
        loseReply: false,
        /** The last gate: which places lie inside a hidden zone as the stored zones say now; `null` says it cannot be told. */
        gate: undefined as undefined | (() => Promise<((place: { lat: number; lon: number }) => boolean) | null>),
        /** What happens while a trip's delete is on its way: another tab changes the account, say. */
        duringRemove: null as null | (() => void),
    };
    const api: TripApi = {
        ...server.api,
        deleteTrip: async (...args: Parameters<typeof server.api.deleteTrip>) => {
            hooks.duringRemove?.();
            return server.api.deleteTrip(...args);
        },
        points: async (...args: Parameters<typeof server.api.points>) => {
            await hooks.beforePoints?.();
            const refused = hooks.refuse?.(args[1]);
            if (refused) return refused;
            const answered = await server.api.points(...args);
            if (!hooks.loseReply) return answered;
            hooks.loseReply = false;
            return { status: 0 };
        },
    };
    const make = () =>
        createSync({
            store,
            api,
            now: () => now + wallOffset,
            steady: () => now,
            owner: () => who,
            mode: () => how,
            storedMode: () => hooks.storedMode ?? how,
            uuid: () => `11111111-1111-4111-8111-${String(++uuids).padStart(12, '0')}`,
            onEvent: (event) => events.push(event),
            lock,
            beforeDelete: deleting,
            accountConfirmed: confirmed,
            gate: () => (hooks.gate ? hooks.gate() : Promise.resolve(() => false)),
        });
    const sync = make();

    /** A walk with `count` queued points, five seconds apart from `T0 + offset`, as the recorder leaves it. */
    async function seed(uuid: string, count: number, extra: Partial<TripRecord> = {}) {
        const trip: TripRecord = {
            uuid,
            owner: ME,
            startedAtMs: T0,
            running: false,
            endedAtMs: T0 + count * 5000,
            utcOffsetS: 3600,
            lang: 'nb',
            nextN: count,
            lastFixMs: T0 + count * 5000,
            distanceM: 0,
            runMs: 0,
            created: false,
            nextSeq: 0,
            endSent: false,
            pendingDeletes: [],
            ...extra,
        };
        await store.putTrip(trip);
        for (let i = 0; i < count; i++) {
            const entry: QueueEntry = { n: i, point: { t: T0 + i * 5000, lat: 60 + i / 1e5, lon: 10 } };
            await store.queueAppend(uuid, entry);
        }
        return trip;
    }

    return {
        store,
        server,
        api,
        sync,
        /** Another tab of the browser: its own sync over the same store, server and lock. */
        another: make,
        hooks,
        events,
        seed,
        clock: (seconds: number) => void (now = T0 + seconds * 1000),
        advance: (seconds: number) => void (now += seconds * 1000),
        setBack: (seconds: number) => void (wallOffset -= seconds * 1000),
        at: () => now + wallOffset,
        signInAs: (other: Owner) => void (who = other),
        mode: (next: UploadMode) => void (how = next),
        trip: async (uuid: string) => (await store.trip(uuid))!,
    };
}

describe('when anything is sent', () => {
    it('sends nothing for a guest, whatever the settings: the queue waits for a sign-in', async () => {
        const it = setup({ owner: GUEST });
        await it.seed('a', 3, { owner: GUEST });
        await it.sync.tick();

        expect(it.server.calls).toEqual([]);
        expect(await it.store.queueLength('a')).toBe(3);
        expect(it.sync.state.waiting).toBe(3);
    });

    it('sends nothing when the person chose never', async () => {
        const it = setup({ mode: 'never' });
        await it.seed('a', 3);
        await it.sync.tick();
        expect(it.server.calls).toEqual([]);
    });

    it('sends only the signed-in account’s walks, never another’s or a guest’s on the same device (R23)', async () => {
        const it = setup();
        await it.seed('mine', 2);
        await it.seed('theirs', 2, { owner: accountOwner(8) });
        await it.seed('guest', 2, { owner: GUEST });
        await it.sync.tick();

        expect([...new Set(it.server.calls.map((call) => call.uuid))]).toEqual(['mine']);
    });

    it('keeps the owner’s finish numbers in memory and drops them if the account changed during the request', async () => {
        const walk = { distance_m: 915, moving_s: 570, steps: null, ascent_m: 52, active_kcal: 34 };
        const it = setup();
        await it.seed('one', 3);
        it.server.refuse({ status: 200, body: { walk } }, 'end');
        await it.sync.tick();
        expect(it.events).toEqual([{ type: 'finished', uuid: 'one', walk }]);
        expect(await it.trip('one')).not.toHaveProperty('walk');

        await it.seed('two', 3);
        it.api.end = async () => {
            it.signInAs(accountOwner(8));
            return { status: 200, body: { walk } };
        };
        await it.sync.tick();
        expect(it.events).toHaveLength(1);
    });

    it('sends a walk that is still being recorded only every 15 seconds, and not before its first 15', async () => {
        const it = setup();
        await it.seed('a', 3, { running: true, endedAtMs: undefined });

        it.clock(14);
        await it.sync.tick();
        expect(it.server.calls).toEqual([]);

        it.clock(15);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points']);
        expect(CADENCE_MS).toBe(15_000);

        // Two more points come; nothing goes until 15 seconds after that send.
        await it.store.queueAppend('a', { n: 3, point: { t: T0 + 15_000, lat: 60, lon: 10 } });
        it.clock(29);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points']);
        it.clock(30);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points', 'points']);
    });

    it('sends at once when 500 are waiting, without the 15 seconds', async () => {
        const it = setup();
        await it.seed('a', 499, { running: true, endedAtMs: undefined });
        it.clock(1);
        await it.sync.tick();
        expect(it.server.calls).toEqual([]);

        await it.store.queueAppend('a', { n: 499, point: { t: T0 + 2000, lat: 60, lon: 10 } });
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points']);
    });

    it('never ends a walk that is still being recorded', async () => {
        const it = setup();
        await it.seed('a', 3, { running: true, endedAtMs: undefined });
        it.clock(60);
        await it.sync.tick();
        expect(it.server.kinds()).not.toContain('end');
    });

    it('sends nothing of a running walk in the after mode, and all of it once it has ended', async () => {
        const it = setup({ mode: 'after' });
        await it.seed('a', 3, { running: true, endedAtMs: undefined });
        it.clock(60);
        await it.sync.tick();
        expect(it.server.calls).toEqual([]);

        await it.store.putTrip({ ...(await it.trip('a')), running: false, endedAtMs: T0 + 61_000 });
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points', 'end']);
    });

    it('sends an ended walk at once in the live mode, with no wait', async () => {
        const it = setup();
        await it.seed('a', 3);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points', 'end']);
    });

    it('runs one tick at a time: a second call while one is running joins it', async () => {
        const it = setup();
        await it.seed('a', 3);
        await Promise.all([it.sync.tick(), it.sync.tick()]);
        expect(it.server.kinds()).toEqual(['put', 'points', 'end']);
    });
});

describe('numbering and ending (R19)', () => {
    it('creates the trip with the time of its first queued point and sends the points numbered from 0', async () => {
        const it = setup();
        await it.seed('a', 3, { startedAtMs: T0 - 99_000, utcOffsetS: 7200 });
        // The first original was in a zone: the queue begins at the second.
        await it.store.queueRemove('a', [0]);
        await it.sync.tick();

        expect(it.server.calls[0]).toEqual({
            kind: 'put',
            uuid: 'a',
            body: { started_at_ms: T0 + 5000, activity: 'walking', utc_offset_s: 7200 },
        });
        const points = it.server.calls[1]!.body as Array<{ seq: number; t: number }>;
        expect(points.map((point) => point.seq)).toEqual([0, 1]);
        expect(points[0]!.t).toBe(T0 + 5000);
    });

    it('sends the contract’s point and nothing of the device’s own bookkeeping', async () => {
        const it = setup();
        await it.seed('a', 1);
        await it.store.queueAppend('a', {
            n: 5,
            point: { t: T0 + 9000, lat: 60.5, lon: 10.5, ele: 800, h_acc: 4, new_segment: true },
        });
        await it.sync.tick();

        const points = it.server.calls[1]!.body as Array<Record<string, unknown>>;
        expect(points[1]).toEqual({
            seq: 1,
            t: T0 + 9000,
            lat: 60.5,
            lon: 10.5,
            ele: 800,
            h_acc: 4,
            new_segment: true,
        });
    });

    it('sends the batches of at most 500, in order, with no hole in the numbers', async () => {
        const it = setup();
        await it.seed('a', 1200);
        await it.sync.tick();

        const batches = it.server.calls
            .filter((call) => call.kind === 'points')
            .map((call) => call.body as Array<{ seq: number }>);
        expect(batches.map((batch) => [batch[0]!.seq, batch.at(-1)!.seq])).toEqual([
            [0, 499],
            [500, 999],
            [1000, 1199],
        ]);
        expect(BATCH_SIZE).toBe(500);
        expect(it.server.trips.get('a')!.stored).toHaveLength(1200);
    });

    it('sends every point before the PATCH that ends the trip, and ends it with the time of the last point sent', async () => {
        const it = setup();
        await it.seed('a', 1200, { endedAtMs: T0 + 9_999_000 });
        await it.sync.tick();

        expect(it.server.kinds()).toEqual(['put', 'points', 'points', 'points', 'end']);
        expect(it.server.calls.at(-1)!.body).toEqual({ ended_at_ms: T0 + 1199 * 5000, lang: 'nb' });
        expect(it.server.trips.get('a')!.endedAtMs).toBe(T0 + 1199 * 5000);
    });

    it('records that the trip is created, how far it has got, and that it ended; then lets go of the queue', async () => {
        const it = setup();
        await it.seed('a', 3);
        await it.sync.tick();

        expect(await it.trip('a')).toMatchObject({ created: true, nextSeq: 3, endSent: true });
        expect(await it.store.queueLength('a')).toBe(0);

        it.advance(600);
        await it.sync.tick();
        expect(it.server.calls).toHaveLength(3);
    });

    it('creates no trip when nothing was ever queued: every fix was inside a zone', async () => {
        const it = setup();
        await it.seed('a', 0);
        await it.sync.tick();

        expect(it.server.calls).toEqual([]);
        expect(await it.trip('a')).toMatchObject({ created: false, endSent: true });
    });

    it('goes on from where the server says it is after a repeated PUT (an interrupted adoption)', async () => {
        const it = setup();
        await it.seed('a', 5);
        it.server.have('a', 3);
        // The device does not know: it PUTs, hears next_seq 3, and sends only what the server lacks.
        await it.sync.tick();

        expect(it.server.calls[1]!.body).toEqual([
            expect.objectContaining({ seq: 3 }),
            expect.objectContaining({ seq: 4 }),
        ]);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3, 4]);
    });

    it('sends the stretch to delete first, then the rest, then the end (R14)', async () => {
        const it = setup();
        await it.seed('a', 9, { created: true, nextSeq: 110, endedAtMs: T0 + 40_000, pendingDeletes: [[9, 109]] });
        it.server.have('a', 110);
        await it.sync.tick();

        expect(it.server.kinds()).toEqual(['delete', 'end']);
        expect(it.server.calls[0]!.body).toBe('9-109');
        expect((await it.trip('a')).pendingDeletes).toEqual([]);
    });

    it('keeps the stretch to delete when the request fails, and sends it again', async () => {
        const it = setup();
        await it.seed('a', 9, { created: true, nextSeq: 110, endedAtMs: T0 + 40_000, pendingDeletes: [[9, 109]] });
        it.server.have('a', 110);
        it.server.refuse({ status: 0 }, 'delete');
        await it.sync.tick();
        expect((await it.trip('a')).pendingDeletes).toEqual([[9, 109]]);
        expect(it.server.kinds()).toEqual(['delete']);

        it.advance(15);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['delete', 'delete', 'end']);
    });

    it('sends the deletes in requests of at most 100 pairs', async () => {
        const it = setup();
        const pairs: Array<[number, number]> = Array.from({ length: 230 }, (_, i) => [i * 10, i * 10 + 3]);
        await it.seed('a', 0, { created: true, nextSeq: 2300, pendingDeletes: pairs });
        it.server.have('a', 2300);
        await it.sync.tick();

        const sent = it.server.calls
            .filter((call) => call.kind === 'delete')
            .map((call) => (call.body as string).split(',').length);
        expect(sent).toEqual([100, 100, 30]);
    });
});

describe('the backoff and the refusals', () => {
    it('is min(300, 15 x 2^(n-1)) seconds after the n-th failure in a row', () => {
        expect([1, 2, 3, 4, 5, 6, 7, 20].map(backoffSeconds)).toEqual([15, 30, 60, 120, 240, 300, 300, 300]);
    });

    it.each([0, 503, 403, 429])('keeps the wait after a %i when the clock is put back', async (status) => {
        const h = setup();
        await h.seed('a', 3);
        h.server.refuse({ status, retryAfter: 15 }, 'points');
        await h.sync.tick();
        h.setBack(3600);
        h.advance(14);
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['put', 'points']);
        expect(h.sync.state.retryAtMs).toBe(h.at() + 1000);
        h.advance(1);
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['put', 'points', 'points', 'end']);
    });

    it('keeps a points-only throttle through a backward clock change', async () => {
        const h = setup();
        await h.seed('a', 3);
        h.server.refuse({ status: 429, retryAfter: 15, routeLimited: true }, 'points');
        await h.sync.tick();
        h.setBack(3600);
        h.advance(14);
        await h.sync.flush();
        expect(h.server.kinds()).toEqual(['put', 'points']);
        h.advance(1);
        await h.sync.tick();
        expect((await h.trip('a')).endSent).toBe(true);
    });

    it('does not lose a longer account wait from a second tab after a backward clock change', async () => {
        vi.useFakeTimers();
        try {
            accountDeadline(7, 15);
            vi.setSystemTime(Date.now() - 3_600_000);
            const extended = Date.now() + 45_000;
            localStorage.setItem('turlink-wait-7', String(extended));
            localStorage.setItem('turlink-wait-7:' + extended, '1');
            await vi.advanceTimersByTimeAsync(15_000);
            expect(accountDeadline(7)).toBe(extended);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(accountDeadline(7)).toBe(0);
        } finally {
            clearAccountUpdates(7);
            vi.useRealTimers();
        }
    });

    it('honours the account wait learned by another request through a backward clock change', async () => {
        vi.useFakeTimers();
        try {
            const h = setup();
            await h.seed('a', 3);
            accountDeadline(7, 15);
            await h.sync.tick();
            vi.setSystemTime(Date.now() - 3_600_000);
            await vi.advanceTimersByTimeAsync(14_000);
            await h.sync.tick();
            expect(h.server.calls).toHaveLength(0);
            await vi.advanceTimersByTimeAsync(1000);
            await h.sync.tick();
            expect((await h.trip('a')).endSent).toBe(true);
        } finally {
            clearAccountUpdates(7);
            vi.useRealTimers();
        }
    });

    it('keeps sending a running walk every fifteen seconds when the clock is put back', async () => {
        const h = setup();
        await h.seed('a', 3, { running: true, endedAtMs: undefined });
        for (let i = 0; i < 2; i++) {
            await h.sync.tick();
            h.setBack(3600);
            h.advance(14);
            await h.sync.tick();
            expect((await h.trip('a')).nextSeq).toBe(i ? 3 : 0);
            h.advance(1);
            await h.sync.tick();
            expect((await h.trip('a')).nextSeq).toBe(3 + i);
            await h.store.queueAppend('a', { n: 3 + i, point: { t: T0 + 15_000, lat: 60, lon: 10 } });
        }
    });

    it('waits that long after a lost reply, then sends the same points again: nothing is stored twice', async () => {
        const it = setup();
        await it.seed('a', 3);
        // The server stores the batch, but the reply never comes: the second request is the same one, answered accepted 0.
        const api = it.server.api;
        const original = api.points.bind(api);
        api.points = async (uuid, points) => {
            await original(uuid, points);
            api.points = original;
            return { status: 0 };
        };
        await it.sync.tick();
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
        expect(it.sync.state.status).toBe('waiting');
        expect(it.sync.state.retryAtMs).toBe(T0 + 15_000);

        it.clock(14);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points']);

        it.clock(15);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points', 'points', 'end']);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
        expect(await it.trip('a')).toMatchObject({ nextSeq: 3, endSent: true });
    });

    it('doubles the wait for each failure in a row, to five minutes, and starts over after a success', async () => {
        const it = setup();
        await it.seed('a', 3);
        const waits: number[] = [];
        for (let i = 0; i < 8; i++) {
            it.server.refuse({ status: 502 });
            const before = it.at();
            await it.sync.tick();
            waits.push((it.sync.state.retryAtMs! - before) / 1000);
            it.advance(301); // past the wait, so the next tick is allowed to try
        }
        expect(waits).toEqual([15, 30, 60, 120, 240, 300, 300, 300]);

        // A success, and the next failure is the first in a row again.
        await it.sync.tick();
        expect(await it.trip('a')).toMatchObject({ endSent: true });
        await it.seed('b', 3, { startedAtMs: it.at() });
        it.server.refuse({ status: 0 });
        const before = it.at();
        await it.sync.tick();
        expect(it.sync.state.retryAtMs).toBe(before + 15_000);
    });

    it('reads Retry-After on a 429 and keeps the count of failures as it was', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 429, body: { message: 'account.error.throttled' }, retryAfter: 40 });
        await it.sync.tick();
        expect(it.sync.state.retryAtMs).toBe(T0 + 40_000);
        expect(it.sync.state.status).toBe('waiting');

        it.clock(39);
        await it.sync.tick();
        expect(it.server.calls).toHaveLength(1);

        // The next failure is the first in a row, not the second.
        it.clock(40);
        it.server.refuse({ status: 0 });
        await it.sync.tick();
        expect(it.sync.state.retryAtMs).toBe(T0 + 40_000 + 15_000);
    });

    it('waits a minute on a 429 that names no time', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 429, body: { message: 'account.error.throttled' } });
        await it.sync.tick();
        expect(it.sync.state.retryAtMs).toBe(T0 + 60_000);
    });

    it('treats a 5xx like a lost reply', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 503 });
        await it.sync.tick();
        expect(it.sync.state.status).toBe('waiting');
        expect(it.sync.state.retryAtMs).toBe(T0 + 15_000);
    });

    it('flush sends now, through the wait and the 15 seconds (logout, R23)', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 0 });
        await it.sync.tick();
        expect(it.server.calls).toHaveLength(1);

        await it.sync.flush();
        expect(await it.trip('a')).toMatchObject({ endSent: true });
    });
});

describe('a long queue on a slow connection', () => {
    /** The sizes of the batches as they were tried. One of more than `most` points runs out of time before it has arrived. */
    function slow(it: Pick<ReturnType<typeof setup>, 'api'>, most: number, status = 0) {
        const tried: number[] = [];
        const send = it.api.points.bind(it.api);
        it.api.points = async (...args) => {
            tried.push(args[1].length);
            return args[1].length > most ? { status } : send(...args);
        };
        return tried;
    }

    it('gets there: a batch that ran out of time is followed by one half as large', async () => {
        const it = setup();
        await it.seed('a', 1300);
        const tried = slow(it, 200);
        for (let minute = 0; minute < 60 && !(await it.trip('a')).endSent; minute++) {
            it.advance(60);
            await it.sync.tick();
        }
        expect(await it.trip('a')).toMatchObject({ nextSeq: 1300, endSent: true });
        expect(it.server.trips.get('a')!.stored).toEqual(Array.from({ length: 1300 }, (_, i) => i));
        expect(tried.slice(0, 4)).toEqual([500, 250, 125, 250]);
    });

    it('goes down to 50 points and no further, and grows again after each success', async () => {
        const it = setup();
        await it.seed('a', 2000);
        const tried = slow(it, 0);
        for (let i = 0; i < 6; i++) {
            it.advance(301);
            await it.sync.tick();
        }
        expect(tried).toEqual([500, 250, 125, 63, 50, 50]);

        tried.length = 0;
        it.api.points = it.server.api.points.bind(it.server.api);
        const again = slow(it, 500);
        it.advance(301);
        await it.sync.tick();
        expect(again).toEqual([50, 100, 200, 400, 500, 500, 250]);
    });

    it('asks what the server has before it sends less, so that a late batch cannot take the numbers', async () => {
        const it = setup();
        await it.seed('a', 600);
        const tried = slow(it, 300);
        // The whole batch arrives after the device gave up on it.
        const late = it.api.points.bind(it.api);
        it.api.points = async (...args) => {
            const reply = await late(...args);
            if (args[1].length === 500) await it.server.api.points(...args);
            return reply;
        };
        await it.sync.tick();
        expect((await it.trip('a')).nextSeq).toBe(0);
        it.advance(16);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'points', 'put', 'points', 'end']);
        expect(tried).toEqual([500, 100]);
        expect(it.server.trips.get('a')!.stored).toHaveLength(600);
    });

    it('keeps the doubt when that question gets no answer either', async () => {
        const it = setup();
        await it.seed('a', 600);
        const tried = slow(it, 300);
        await it.sync.tick();
        it.server.refuse({ status: 0 }, 'put');
        it.advance(16);
        await it.sync.tick();
        expect(await it.trip('a')).toMatchObject({ nextSeq: 0, maybeSentTo: 500 });
        it.advance(31);
        await it.sync.tick();
        expect(tried).toEqual([500, 250, 350]);
        it.advance(61);
        await it.sync.tick();
        expect(await it.trip('a')).toMatchObject({ nextSeq: 600, endSent: true });
    });

    it.each([503, 429])('sends as much as before after a %i, which says nothing of the size', async (status) => {
        const it = setup();
        await it.seed('a', 600);
        const tried = slow(it, 300, status);
        await it.sync.tick();
        it.advance(61);
        await it.sync.tick();
        expect(tried).toEqual([500, 500]);
    });
});

describe('a plain 401 and a deleted account (R24)', () => {
    it('stops, keeps everything, asks for a sign-in once, and sends nothing until the person has signed in again', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 401, body: { message: 'api.error.unauthenticated' } });
        await it.sync.tick();

        expect(it.sync.state.status).toBe('signin');
        expect(it.events).toEqual([{ type: 'signin-needed' }]);
        expect(await it.store.queueLength('a')).toBe(3);
        expect(await it.store.trip('a')).toBeDefined();

        it.advance(1000);
        await it.sync.tick();
        await it.sync.flush();
        expect(it.server.calls).toHaveLength(1);
        expect(it.events).toHaveLength(1);

        // A new page load (a new sign-in is one: `/account/me` is asked first) sends it.
        await it.another().tick();
        expect(await it.trip('a')).toMatchObject({ endSent: true });
    });

    it('keeps a walk through a ban and sends it after the unban: a ban is the plain 401', async () => {
        const it = setup();
        await it.seed('a', 3);
        // Banned: the page that was open, and one loaded while the account is still closed.
        it.server.refuse({ status: 401, body: { message: 'api.error.unauthenticated' } });
        await it.sync.tick();
        it.server.refuse({ status: 401, body: { message: 'api.error.unauthenticated' } });
        await it.another().tick();

        expect(await it.store.queueLength('a')).toBe(3);
        expect(await it.store.trip('a')).toBeDefined();

        await it.another().tick();
        expect(await it.trip('a')).toMatchObject({ endSent: true });
        expect(await it.store.queueLength('a')).toBe(0);
    });

    it('removes everything held for the account when it was deleted, and for no other', async () => {
        const it = setup();
        await it.seed('a', 3);
        await it.seed('b', 3, { owner: accountOwner(8) });
        await it.seed('c', 3, { owner: GUEST });
        it.server.refuse({ status: 401, body: { message: 'api.error.account_deleted' } });
        await it.sync.tick();

        expect(await it.store.trips(ME)).toEqual([]);
        expect(await it.store.queueLength('a')).toBe(0);
        expect(await it.store.trips(accountOwner(8))).toHaveLength(1);
        expect(await it.store.trips(GUEST)).toHaveLength(1);
        expect(it.events).toEqual([{ type: 'account-deleted', owner: ME }]);
    });

    it('lets the page stop the recording of the deleted account first, so that nothing is written back after the removal', async () => {
        const order: string[] = [];
        const it = setup({
            deleting: async (owner) => {
                order.push(`stopped ${owner}`);
                order.push(`walks still there: ${(await it.store.trips(owner)).length}`);
            },
        });
        await it.seed('a', 3);
        it.server.refuse({ status: 401, body: { message: 'api.error.account_deleted' } });
        await it.sync.tick();

        expect(order).toEqual([`stopped ${ME}`, 'walks still there: 1']);
        expect(await it.store.trips(ME)).toEqual([]);
    });
});

describe('the numbering goes wrong', () => {
    it.each(['put', 'points'] as const)(
        'restores the normal cadence when %s confirms a lost first batch',
        async (kind) => {
            const h = setup();
            await h.seed('a', 1, { running: true, created: kind === 'points', putSent: true, pendingStart: true });
            h.server.have('a', 1);
            if (kind === 'points') h.server.refuse({ status: 409, body: { next_seq: 1 } }, 'points');
            await h.sync.tick();
            expect((await h.trip('a')).nextSeq).toBe(1);
            expect((await h.trip('a')).pendingStart).toBeUndefined();
            await h.store.queueAppend('a', { n: 1, point: { t: h.at(), lat: 61, lon: 10 } });
            await h.sync.tick();
            expect(h.server.kinds()).toEqual([kind]);
        },
    );

    it('starts again from the point the server wants after a 409, in the same round', async () => {
        const it = setup();
        await it.seed('a', 7, { created: true, nextSeq: 5 });
        // The device believes 5 are in; the server holds 2 (the reply to an earlier batch was for a different state).
        it.server.have('a', 2);
        await it.sync.tick();

        const sent = it.server.calls
            .filter((call) => call.kind === 'points')
            .map((call) => (call.body as Array<{ seq: number }>)[0]!.seq);
        expect(sent).toEqual([5, 2]);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3, 4, 5, 6]);
    });

    it('drops the one point a 422 names, numbers the rest from next_seq again, and sends them', async () => {
        const it = setup();
        await it.seed('a', 5);
        it.server.refuse(
            {
                status: 422,
                body: { message: 'api.error.out_of_range', errors: { 'points.2.lat': ['api.error.out_of_range'] } },
            },
            'points',
        );
        await it.sync.tick();

        expect(await it.store.queueLength('a')).toBe(0);
        const second = it.server.calls.filter((call) => call.kind === 'points')[1]!.body as Array<{
            seq: number;
            t: number;
        }>;
        expect(second.map((point) => point.seq)).toEqual([0, 1, 2, 3]);
        // Point 2 (the third, five seconds x 2 in) is the one that is gone.
        expect(second.map((point) => point.t)).toEqual([T0, T0 + 5000, T0 + 15_000, T0 + 20_000]);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3]);
    });

    it('drops every point a 422 names, however many, whatever their fields', async () => {
        const it = setup();
        await it.seed('a', 6);
        it.server.refuse(
            {
                status: 422,
                body: {
                    message: 'api.error.required',
                    errors: {
                        'points.0.t': ['api.error.required'],
                        'points.3.lon': ['api.error.out_of_range'],
                        'points.3.lat': ['api.error.out_of_range'],
                    },
                },
            },
            'points',
        );
        await it.sync.tick();

        const second = it.server.calls.filter((call) => call.kind === 'points')[1]!.body as Array<{ t: number }>;
        expect(second.map((point) => point.t)).toEqual([T0 + 5000, T0 + 10_000, T0 + 20_000, T0 + 25_000]);
    });

    it('counts a bad point from where the batch began, not from the start of the queue', async () => {
        const it = setup();
        await it.seed('a', 600);
        // The first batch (500) goes through; the second names its own point 1, which is the queue's position 501.
        it.server.refuse(
            {
                status: 422,
                body: { message: 'api.error.out_of_range', errors: { 'points.1.lat': ['api.error.out_of_range'] } },
            },
            'points',
            1,
        );
        await it.sync.tick();

        expect(await it.store.queueLength('a')).toBe(0); // sent and ended: purged
        const batches = it.server.calls
            .filter((call) => call.kind === 'points')
            .map((call) => call.body as Array<{ seq: number; t: number }>);
        expect(batches.map((batch) => [batch[0]!.seq, batch.length])).toEqual([
            [0, 500],
            [500, 100],
            [500, 99],
        ]);
        // Point 501 (t = 501 x 5 s) is the one that never went up.
        expect(batches[2]!.map((point) => point.t)).not.toContain(T0 + 501 * 5000);
        expect(it.server.trips.get('a')!.stored).toHaveLength(599);
    });

    it('drops nothing for a numbering key, reads next_seq again and sends from it', async () => {
        const it = setup();
        await it.seed('a', 4);
        it.server.refuse(
            { status: 422, body: { message: 'api.error.invalid', errors: { 'points.2.seq': ['api.error.invalid'] } } },
            'points',
        );
        await it.sync.tick();

        expect(it.server.kinds()).toEqual(['put', 'points', 'put', 'points', 'end']);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3]);
    });

    it('drops nothing for a key that names the batch', async () => {
        const it = setup();
        await it.seed('a', 4);
        it.server.refuse(
            {
                status: 422,
                body: { message: 'api.error.out_of_range', errors: { points: ['api.error.out_of_range'] } },
            },
            'points',
        );
        await it.sync.tick();
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3]);
    });

    it('never gives a walk up for numbering: it drops nothing, waits as for a 5xx and sends again, however often the server refuses', async () => {
        const it = setup();
        await it.seed('a', 4);
        // A walk that comes after it in the round: its numbering is fine, and it must not wait behind the first.
        await it.seed('b', 3, { startedAtMs: T0 + 1000 });
        // The first three are mended by asking again (`PUT`); the fourth in a row makes this walk wait.
        for (let i = 0; i < 4; i++) {
            it.server.refuse(
                {
                    status: 422,
                    body: { message: 'api.error.invalid', errors: { 'points.1.seq': ['api.error.invalid'] } },
                },
                'points',
            );
        }
        await it.sync.tick();

        expect((await it.trip('a')).failed).toBeUndefined();
        expect(await it.store.queueLength('a')).toBe(4);
        expect(it.events).toEqual([]);
        expect(it.sync.state.status).toBe('waiting');
        // The second walk went up whole and ended in the same round.
        expect(it.server.trips.get('b')!.stored).toEqual([0, 1, 2]);
        expect(await it.trip('b')).toMatchObject({ endSent: true });

        // The server comes round (its refusals ran out): after the wait, the same four points go up, numbered 0 to 3.
        it.advance(15 + 1);
        await it.sync.tick();
        expect(it.server.trips.get('a')!.stored.length).toBeGreaterThan(0);
        expect(await it.trip('a')).toMatchObject({ endSent: true });
    });

    it('does not give up on a walk the server keeps answering 409 for either: it waits and goes on from next_seq later', async () => {
        const it = setup();
        await it.seed('a', 3);
        await it.seed('b', 3, { startedAtMs: T0 + 1000 });
        // Six in a row: the walk's own five tries to go on from next_seq, and the one that makes it wait.
        for (let i = 0; i < 6; i++)
            it.server.refuse({ status: 409, body: { message: 'api.error.trip_seq_gap', next_seq: 0 } }, 'points');
        await it.sync.tick();

        expect((await it.trip('a')).failed).toBeUndefined();
        expect(it.sync.state.status).toBe('waiting');
        expect(await it.store.queueLength('a')).toBe(3);
        // The walk behind it is not held up by it.
        expect(it.server.trips.get('b')!.stored).toEqual([0, 1, 2]);
    });

    it('leaves a walk it is waiting for alone until its own wait is over, and does not count that wait against the others', async () => {
        const it = setup();
        await it.seed('a', 3);
        await it.seed('b', 3, { startedAtMs: T0 + 1000 });
        for (let i = 0; i < 6; i++)
            it.server.refuse({ status: 409, body: { message: 'api.error.trip_seq_gap', next_seq: 0 } }, 'points');
        await it.sync.tick();
        const calls = it.server.calls.length;

        it.advance(5);
        await it.sync.tick();
        expect(it.server.calls).toHaveLength(calls);
        expect(it.sync.state.retryAtMs).toBe(T0 + 15_000);

        it.advance(11);
        await it.sync.tick();
        expect(it.server.calls.length).toBeGreaterThan(calls);
    });
});

describe('a trip the server does not have any more (R24)', () => {
    it('does not rekey a running record when a stop marker arrives during the 404', async () => {
        const h = setup();
        await h.seed('a', 3, { running: true, endedAtMs: undefined, created: true, nextSeq: 1 });
        h.server.delete('a');
        h.hooks.beforePoints = async () => h.store.putMeta(ownerKey('stop-a', ME), T0);
        h.clock(15);
        await h.sync.tick();
        expect(h.events).toEqual([]);
        expect(h.server.kinds()).toEqual(['points']);
        expect(await h.store.trip('a')).toMatchObject({ running: true, nextSeq: 1 });
        expect(await h.store.queueLength('a')).toBe(3);
    });

    it('keeps a walk that is still being recorded as a new trip with a new uuid when the server answers 404, and sends it whole', async () => {
        const it = setup();
        await it.seed('a', 3, { running: true, endedAtMs: undefined, created: true, nextSeq: 1 });
        it.server.have('a', 1);
        it.server.delete('a');
        it.clock(15);
        await it.sync.tick();

        const kept = (await it.store.trips(ME))[0]!;
        expect(kept.uuid).not.toBe('a');
        expect(await it.store.trip('a')).toBeUndefined();
        expect(it.events).toEqual([{ type: 'kept-as-new', from: 'a', to: kept.uuid }]);
        // And it went up whole under the new uuid, in the same round.
        expect(it.server.trips.get(kept.uuid)!.stored).toEqual([0, 1, 2]);
        expect(kept).toMatchObject({ running: true, created: true });
    });

    it('does the same when the first PUT of a walk being recorded is a 404', async () => {
        const it = setup();
        await it.seed('a', 2, { running: true, endedAtMs: undefined });
        it.server.delete('a');
        it.clock(15);
        await it.sync.tick();

        const kept = (await it.store.trips(ME))[0]!;
        expect(kept.uuid).not.toBe('a');
        expect(it.server.trips.get(kept.uuid)!.stored).toEqual([0, 1]);
    });

    it('does NOT send an ended walk again when the server answers 404: it was deleted on purpose, and the list of trips takes it away', async () => {
        const it = setup();
        await it.seed('a', 3, { created: true, nextSeq: 1 });
        it.server.have('a', 1);
        it.server.delete('a');
        await it.sync.tick();

        // Still on this device under its own uuid, marked, and told to the screen; no new trip was made anywhere.
        expect(await it.trip('a')).toMatchObject({ failed: 'gone', created: true });
        expect(await it.store.trips(ME)).toHaveLength(1);
        expect(it.events).toEqual([{ type: 'gone', uuid: 'a' }]);
        expect([...it.server.trips.keys()].filter((uuid) => uuid !== 'a')).toEqual([]);
        // And it is not tried again.
        const calls = it.server.calls.length;
        it.advance(600);
        await it.sync.tick();
        expect(it.server.calls).toHaveLength(calls);
    });

    it('does the same when the 404 comes for the end of an ended walk, and when the first PUT of one is a 404', async () => {
        const it = setup();
        await it.seed('a', 2);
        await it.seed('b', 2, { startedAtMs: T0 + 1000, created: true, nextSeq: 2 });
        it.server.have('b', 2);
        it.server.delete('a');
        it.server.delete('b');
        await it.sync.tick();

        expect((await it.trip('a')).failed).toBe('gone');
        expect((await it.trip('b')).failed).toBe('gone');
        expect(it.events.map((event) => event.type)).toEqual(['gone', 'gone']);
    });

    it('decides by the walk as it is when the 404 arrives, not as it was when the round began', async () => {
        const it = setup();
        await it.seed('a', 3, { running: true, endedAtMs: undefined, created: true, nextSeq: 1 });
        it.server.have('a', 1);
        it.server.delete('a');
        it.clock(15);
        // The person stops the walk while the batch is on its way.
        it.hooks.beforePoints = async () => void (await it.store.updateTrip('a', { running: false, endedAtMs: T0 }));
        await it.sync.tick();

        expect(await it.store.trips(ME)).toHaveLength(1);
        expect((await it.trip('a')).failed).toBe('gone');
        expect(it.events).toEqual([{ type: 'gone', uuid: 'a' }]);
    });
});

describe('a walk the server will not take', () => {
    it('is marked as rejected on a 403 or another 4xx for the PUT, and the sync does not try it again', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse(
            {
                status: 422,
                body: { message: 'api.error.out_of_range', errors: { started_at_ms: ['api.error.out_of_range'] } },
            },
            'put',
        );
        await it.sync.tick();

        expect((await it.trip('a')).failed).toBe('rejected');
        expect(it.events).toEqual([{ type: 'failed', uuid: 'a' }]);
        it.advance(600);
        await it.sync.tick();
        expect(it.server.calls).toHaveLength(1);
    });

    it('is marked as rejected on a 4xx for the PATCH that ends it, too', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 403, body: { message: 'api.error.forbidden' } }, 'end');
        await it.sync.tick();

        expect((await it.trip('a')).failed).toBe('rejected');
        expect(it.events).toEqual([{ type: 'failed', uuid: 'a' }]);
    });

    it('goes on with the next walk after one that failed', async () => {
        const it = setup();
        await it.seed('a', 3);
        await it.seed('b', 3, { startedAtMs: T0 + 1000 });
        it.server.refuse({ status: 403, body: { message: 'api.error.forbidden' } }, 'put');
        await it.sync.tick();
        expect(it.server.trips.get('b')!.stored).toEqual([0, 1, 2]);
    });
});

describe('a 4xx that is not a refusal of the trip itself (docs/app-api.md: only the PUT and the PATCH reject)', () => {
    it.each([400, 403, 413, 418])(
        'on a batch of points (%i) makes this walk wait as for a 5xx, and never marks it refused',
        async (status) => {
            const it = setup();
            await it.seed('a', 3);
            await it.seed('b', 3, { startedAtMs: T0 + 1000 });
            it.server.refuse({ status, body: { message: 'api.error.invalid' } }, 'points');
            await it.sync.tick();

            expect((await it.trip('a')).failed).toBeUndefined();
            expect(it.events).toEqual([]);
            expect(await it.store.queueLength('a')).toBe(3);
            // Only this walk waits: the next one went up.
            expect(it.server.trips.get('b')!.stored).toEqual([0, 1, 2]);
            // And it is sent again once its wait is over.
            it.advance(15 + 1);
            await it.sync.tick();
            expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
            expect(await it.trip('a')).toMatchObject({ endSent: true });
        },
    );

    it('on the delete of a stretch makes the walk wait, keeps the stretch to delete, and sends it again', async () => {
        const it = setup();
        await it.seed('a', 3, { created: true, nextSeq: 3, pendingDeletes: [[1, 2]] });
        it.server.have('a', 3);
        it.server.refuse({ status: 400, body: { message: 'api.error.invalid' } }, 'delete');
        await it.sync.tick();

        expect((await it.trip('a')).failed).toBeUndefined();
        expect((await it.trip('a')).pendingDeletes).toEqual([[1, 2]]);
        expect(it.events).toEqual([]);

        it.advance(15 + 1);
        await it.sync.tick();
        expect((await it.trip('a')).pendingDeletes).toEqual([]);
        expect(it.server.trips.get('a')!.deleted).toEqual([[1, 2]]);
    });

    it('on a 422 that names no key at all makes the walk wait, and does not mark it refused', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 422, body: { message: 'api.error.invalid' } }, 'points');
        await it.sync.tick();

        expect((await it.trip('a')).failed).toBeUndefined();
        expect(it.events).toEqual([]);
        expect(it.sync.state.status).toBe('waiting');

        it.advance(15 + 1);
        await it.sync.tick();
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
    });

    it('still marks the walk refused on a 4xx of the PUT, and never on a 401 or a 404 (their own rules)', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 400, body: { message: 'api.error.invalid' } }, 'put');
        await it.sync.tick();
        expect((await it.trip('a')).failed).toBe('rejected');
    });
});

describe('the last gate: nothing inside a hidden zone is sent (R19)', () => {
    /** The walk's places are a degree apart, so a zone at one of them covers it alone. */
    async function walkOfDegrees(it: ReturnType<typeof setup>, uuid: string, lats: number[], extra = {}) {
        await it.seed(uuid, 0, extra);
        for (const [n, lat] of lats.entries())
            await it.store.queueAppend(uuid, { n, point: { t: T0 + n * 5000, lat, lon: 10 } });
    }
    const sentLats = (it: ReturnType<typeof setup>) =>
        it.server.calls
            .filter((call) => call.kind === 'points')
            .flatMap((call) => (call.body as Array<{ lat: number }>).map((point) => point.lat));

    it('takes out of the batch the points that lie in a zone stored since they were queued, and marks the break', async () => {
        const it = setup();
        await walkOfDegrees(it, 'a', [60, 61, 62, 63, 64]);
        it.hooks.gate = async () => (place) => place.lat === 61 || place.lat === 62;
        await it.sync.tick();

        expect(sentLats(it)).toEqual([60, 63, 64]);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
        const batch = it.server.calls.find((call) => call.kind === 'points')!.body as Array<{
            new_segment?: boolean;
        }>;
        expect(batch.map((point) => point.new_segment === true)).toEqual([false, true, false]);
        expect(await it.trip('a')).toMatchObject({ endSent: true });
    });

    it('cuts the first point too: the trip is created with the time of the first point that may go', async () => {
        const it = setup();
        await walkOfDegrees(it, 'a', [60, 61, 62]);
        it.hooks.gate = async () => (place) => place.lat === 60;
        await it.sync.tick();

        const put = it.server.calls.find((call) => call.kind === 'put')!.body as { started_at_ms: number };
        expect(put.started_at_ms).toBe(T0 + 5000);
        expect(sentLats(it)).toEqual([61, 62]);
        expect(
            (it.server.calls.find((call) => call.kind === 'points')!.body as Array<{ new_segment?: boolean }>)[0]!
                .new_segment,
        ).toBeUndefined();
    });

    it('cuts a point of a later batch as well, not only the first', async () => {
        const it = setup();
        await walkOfDegrees(
            it,
            'a',
            Array.from({ length: 620 }, (_, i) => 10 + i / 100),
        );
        const inside = 10 + 550 / 100;
        it.hooks.gate = async () => (place) => place.lat === inside;
        await it.sync.tick();

        expect(sentLats(it)).toHaveLength(619);
        expect(sentLats(it)).not.toContain(inside);
    });

    it('sends nothing when the zones cannot be read (the ruler is not there): the walk waits and nothing is marked', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.hooks.gate = async () => null;
        await it.sync.tick();

        expect(it.server.calls).toEqual([]);
        expect((await it.trip('a')).failed).toBeUndefined();
        expect(await it.store.queueLength('a')).toBe(3);
        // It is not a failure: the next beat tries again, with no wait.
        it.hooks.gate = undefined;
        await it.sync.tick();
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
    });

    it('leaves the queue of a walk with nothing in a zone exactly as it was', async () => {
        const it = setup();
        await it.seed('a', 4);
        it.hooks.gate = async () => () => false;
        await it.sync.tick();

        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3]);
    });
});

describe('a reply that was lost, and a zone made before it is known whether the server has the points (R21)', () => {
    /** A zone covers one place alone: the places are a degree apart. */
    const zoneAt = (lat: number) => ({
        id: 1,
        lat,
        lon: 10,
        radius: 100,
        shift: { bearing: 0, fraction: 0.3 },
    });
    const queueLats = async (it: ReturnType<typeof setup>, uuid: string, lats: number[], from = 0) => {
        for (const [i, lat] of lats.entries())
            await it.store.queueAppend(uuid, { n: from + i, point: { t: T0 + (from + i) * 5000, lat, lon: 10 } });
    };
    const lastBatch = (it: ReturnType<typeof setup>) =>
        it.server.calls.filter((call) => call.kind === 'points').at(-1)!.body as Array<{
            seq: number;
            lat: number;
            t: number;
        }>;

    it('does not cut what the server may hold already: the points after the cut keep their numbers and are not lost', async () => {
        const it = setup();
        await it.seed('a', 0, { running: true, endedAtMs: undefined });
        await queueLats(it, 'a', [60, 61, 62, 63, 64, 65]);
        it.hooks.loseReply = true;
        it.clock(15);
        await it.sync.tick();
        // The server stored the six; the device did not hear.
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3, 4, 5]);
        expect((await it.trip('a')).nextSeq).toBe(0);

        // Two more points come, and a zone is made at one the server holds.
        await queueLats(it, 'a', [66, 67], 6);
        await cutUnsent(it.store, zoneAt(62), haversine);
        it.advance(60);
        await it.sync.tick();

        // Every point after the sixth is stored, in its place.
        const sent = lastBatch(it);
        expect(sent.find((point) => point.seq === 6)!.lat).toBe(66);
        expect(sent.find((point) => point.seq === 7)!.lat).toBe(67);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    it('keeps the doubt through a refusal that says nothing of where the server stands (a 429, a 401), and the zone cut still leaves the batch alone', async () => {
        const it = setup();
        await it.seed('a', 0, { running: true, endedAtMs: undefined });
        await queueLats(it, 'a', [60, 61, 62, 63, 64, 65]);
        it.hooks.loseReply = true;
        it.clock(15);
        await it.sync.tick();
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3, 4, 5]);
        expect((await it.trip('a')).maybeSentTo).toBe(6);

        // The next try is turned away with a 429: it did not tell where the server stands, so the doubt stays.
        it.server.refuse({ status: 429, retryAfter: 20 }, 'points');
        it.advance(60);
        await it.sync.tick();
        expect((await it.trip('a')).maybeSentTo).toBe(6);

        // A zone is made now, at a point the server holds: the cut must still leave the six alone.
        await queueLats(it, 'a', [66, 67], 6);
        await cutUnsent(it.store, zoneAt(62), haversine);
        it.advance(60);
        await it.sync.tick();

        const sent = lastBatch(it);
        expect(sent.find((point) => point.seq === 6)!.lat).toBe(66);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    it('never lowers the doubt: a longer batch in doubt stays when a shorter one is tried after it', async () => {
        const it = setup();
        await it.seed('a', 0, { running: true, endedAtMs: undefined });
        await queueLats(it, 'a', [60, 61, 62, 63, 64, 65]);
        await it.store.putTrip({ ...(await it.trip('a')), created: true, maybeSentTo: 6 });
        // A batch of one is sent now (a 5xx leaves it in doubt again); the earlier doubt of six is still the larger.
        await it.store.queueCut('a', 0, (entry) => entry.n >= 1);
        it.server.refuse({ status: 503 }, 'points');
        it.clock(15);
        await it.sync.tick();

        expect((await it.trip('a')).maybeSentTo).toBe(6);
    });

    it('fences a shortened walk before deletion and finds the last visible point inside an earlier gap', async () => {
        const h = setup();
        await h.seed('a', 4, {
            created: true,
            putSent: true,
            nextSeq: 4,
            maybeSentTo: 12,
            truncatedUpload: true,
            hiddenRanges: [
                [1, 2],
                [3, 5],
                [7, 8],
            ],
            pendingDeletes: [[4, 11]],
        });
        h.server.refuse({ status: 200, body: { trip: { next_seq: 11 }, upload_epoch: 2 } }, 'put');
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['put', 'delete', 'end']);
        expect(h.server.trips.get('a')?.endedAtMs).toBe(T0);
    });

    it.each([
        { status: 422 },
        { status: 201, body: { trip: { next_seq: 0 }, upload_epoch: 1 } },
        { status: 200, body: { trip: { next_seq: 3 }, upload_epoch: 1 } },
    ])('keeps uncertain points retryable after an inconsistent checkpoint %j', async (reply) => {
        const h = setup();
        await h.seed('a', 3, { created: true, putSent: true, maybeSentTo: 2 });
        h.hooks.gate = async () => () => true;
        h.server.refuse(reply, 'put');
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['put']);
        const trip = await h.trip('a');
        expect(trip.failed).toBeUndefined();
        expect(trip.maybeSentTo).toBe(2);
    });

    it('fences a rejected point inside the doubt before renumbering a later fix', async () => {
        const h = setup();
        await h.seed('a', 3);
        h.server.refuse({ status: 0 }, 'points');
        await h.sync.tick();
        h.advance(60);
        h.server.refuse({ status: 422, body: { errors: { 'points.1.lat': ['bad'] } } }, 'points');
        h.server.refuse({ status: 422, body: { errors: { 'points.1.lat': ['bad'] } } }, 'points');
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['put', 'points', 'points', 'put', 'points', 'points', 'end']);
        expect(lastBatch(h).map((point) => point.t)).toEqual([T0, T0 + 10_000]);
    });

    it('retains the cut and its end time across a lost delete response', async () => {
        const h = setup();
        await h.seed('a', 0, { created: true, putSent: true, maybeSentTo: 2 });
        await queueLats(h, 'a', [60, 61]);
        h.hooks.gate = async () => (place) => place.lat === 61;
        h.server.refuse({ status: 200, body: { trip: { next_seq: 2 }, upload_epoch: 1 } }, 'put');
        h.server.refuse({ status: 0 }, 'delete');
        await h.sync.tick();
        expect((await h.trip('a')).pendingDeletes).toEqual([[1, 1]]);
        h.advance(60);
        await h.another().tick();
        expect(h.server.kinds()).toEqual(['put', 'delete', 'delete', 'end']);
        expect(h.server.trips.get('a')?.endedAtMs).toBe(T0);
    });

    it('defers the cut when an older server cannot guarantee the order of pending uploads', async () => {
        const h = setup();
        await h.seed('a', 0, { created: true, putSent: true, maybeSentTo: 3 });
        await queueLats(h, 'a', [60, 61, 62]);
        h.hooks.gate = async () => (place) => place.lat === 61;
        h.server.refuse({ status: 200, body: { trip: { next_seq: 0 } } }, 'put');
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['put']);
        expect(await h.store.queueLength('a')).toBe(3);
        expect((await h.trip('a')).maybeSentTo).toBe(3);
    });

    it('deletes a newly confirmed hidden point before ending and never sends its time', async () => {
        const h = setup();
        await h.seed('a', 0, { created: true, putSent: true, maybeSentTo: 2 });
        await queueLats(h, 'a', [60, 61]);
        h.hooks.gate = async () => (place) => place.lat === 61;
        h.server.refuse({ status: 200, body: { trip: { next_seq: 2 }, upload_epoch: 1 } }, 'put');
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['put', 'delete', 'end']);
        expect(h.server.calls[1]?.body).toBe('1-1');
        expect(h.server.trips.get('a')?.endedAtMs).toBe(T0);
    });

    it('discards an empty trip created before a zone removed every queued point', async () => {
        const h = setup();
        await h.seed('a', 2, { created: true, putSent: true });
        h.hooks.gate = async () => () => true;
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['remove']);
        expect(await h.trip('a')).toMatchObject({ created: false, endSent: true });
    });

    it('still sends nothing inside the zone when the batch was lost on the way: the server is asked first, then the cut is made', async () => {
        const it = setup();
        await it.seed('a', 0, { running: true, endedAtMs: undefined });
        await queueLats(it, 'a', [60, 61, 62, 63]);
        it.server.refuse({ status: 0 }, 'points'); // the request never arrived
        it.clock(15);
        await it.sync.tick();
        expect(it.server.trips.get('a')!.stored).toEqual([]);

        await cutUnsent(it.store, zoneAt(62), haversine);
        it.hooks.gate = async () => (place) => place.lat === 62;
        it.advance(60);
        await it.sync.tick();

        // The server is asked where it stands (a repeated PUT) before the queue is cut, so that the numbers are right.
        expect(it.server.kinds()).toEqual(['put', 'points', 'put', 'points']);
        expect(lastBatch(it).map((point) => point.lat)).toEqual([60, 61, 63]);
        expect(it.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
    });
});

describe('what the screen reads', () => {
    it('counts the points waiting, over the walks of the signed-in account', async () => {
        const it = setup();
        await it.seed('a', 3, { created: true, nextSeq: 1 });
        await it.seed('b', 4, { running: true, endedAtMs: undefined });
        await it.sync.refresh();
        expect(it.sync.state.waiting).toBe(2 + 4);
    });

    it('says it is sending, then idle', async () => {
        const it = setup();
        await it.seed('a', 3);
        const seen: string[] = [];
        it.sync.subscribe(() => seen.push(it.sync.state.status));
        await it.sync.tick();
        expect(seen).toContain('sending');
        expect(it.sync.state.status).toBe('idle');
        expect(it.sync.state.waiting).toBe(0);
    });
});

describe('the record of a walk is written by changing fields, never by writing it whole again', () => {
    /**
     * A round whose read of the walk's record is held at a gate after the batch is answered, and what another writer does
     * meanwhile: the interleaving of "read the record, change a field, write it all back", which an atomic change does not have.
     */
    async function roundInterrupted(it: ReturnType<typeof setup>, meanwhile: () => Promise<unknown>) {
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        const read = it.store.trip.bind(it.store);
        let hold = false;
        it.store.trip = async (uuid) => {
            const found = await read(uuid);
            if (hold) await gate;
            return found;
        };
        it.hooks.beforePoints = async () => void (hold = true);
        const round = it.sync.tick();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await meanwhile();
        open();
        await round;
    }

    it('keeps what the recorder wrote while a batch was on its way (the distance and the last fix are not lost)', async () => {
        const it = setup();
        await it.seed('a', 3, { running: true, endedAtMs: undefined, distanceM: 10 });
        it.clock(15);

        await roundInterrupted(it, () =>
            it.store.updateTrip('a', { distanceM: 500, nextN: 4, lastFixMs: T0 + 20_000 }),
        );

        expect(await it.trip('a')).toMatchObject({
            created: true,
            nextSeq: 3,
            distanceM: 500,
            nextN: 4,
            lastFixMs: T0 + 20_000,
        });
    });

    it('does not make a walk running again that was ended while the round was reading it', async () => {
        const it = setup();
        await it.seed('a', 3, { running: true, endedAtMs: undefined });
        it.clock(15);

        // Stop is pressed while the batch is in flight: the walk ends, and the answer comes after.
        await roundInterrupted(it, () => it.store.updateTrip('a', { running: false, endedAtMs: T0 + 15_000 }));

        expect(await it.trip('a')).toMatchObject({ running: false, endedAtMs: T0 + 15_000, nextSeq: 3 });
    });

    it('does not bring back a walk that was deleted while a batch was on its way', async () => {
        const it = setup();
        await it.seed('a', 3, { running: true, endedAtMs: undefined });
        it.clock(15);

        await roundInterrupted(it, () => it.store.deleteTrip('a'));

        expect(await it.store.trip('a')).toBeUndefined();
        expect(await it.store.trips(ME)).toEqual([]);
    });
});

describe('the server’s name for a trip (R16)', () => {
    it('is kept on the walk when the end is answered', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.name('a', 'Tur til toppen');
        await it.sync.tick();

        expect(await it.trip('a')).toMatchObject({ endSent: true, name: 'Tur til toppen' });
    });

    it('leaves the walk unnamed when the server gave no name', async () => {
        const it = setup();
        await it.seed('a', 3);
        await it.sync.tick();

        expect((await it.trip('a')).name).toBeUndefined();
    });
});

describe('the name the person typed (R16, R37)', () => {
    it('goes with the end in the same request, and the server’s answer does not replace it on the device', async () => {
        const it = setup();
        await it.seed('a', 3, { typedName: 'Tur til toppen' });
        it.server.name('a', 'Besseggen 18. des.');
        await it.sync.tick();

        const end = it.server.calls.find((call) => call.kind === 'end');
        expect(end!.body).toEqual({ ended_at_ms: T0 + 10_000, lang: 'nb', name: 'Tur til toppen' });
        expect(await it.trip('a')).toMatchObject({ typedName: 'Tur til toppen', name: 'Tur til toppen' });
    });

    it('is not sent when none was typed: the end says the end and the language only', async () => {
        const it = setup();
        await it.seed('a', 3);
        await it.sync.tick();

        const end = it.server.calls.find((call) => call.kind === 'end');
        expect(end!.body).toEqual({ ended_at_ms: T0 + 10_000, lang: 'nb' });
    });
});

describe('the PUT that may have made the trip (R13: a discard deletes where the server may hold it)', () => {
    it('is written down before the request goes, so a reply that is lost still says the server may hold the trip', async () => {
        const it = setup();
        await it.seed('a', 3);
        it.server.refuse({ status: 0 }, 'put');
        await it.sync.tick();

        expect(await it.trip('a')).toMatchObject({ putSent: true, created: false });
    });

    it('is not written for a walk that never got as far as a request', async () => {
        const it = setup({ mode: 'after' });
        await it.seed('a', 3, { running: true, endedAtMs: undefined });
        await it.sync.tick();

        expect((await it.trip('a')).putSent).toBeUndefined();
    });

    it('is the new trip’s own after a walk was kept as a new trip: the old uuid is gone on the server, and nothing was sent for the new one', async () => {
        const it = setup();
        await it.seed('a', 3, { running: true, endedAtMs: undefined, created: true, putSent: true, nextSeq: 0 });
        it.server.delete('a');
        // The gate lets the first batch go (it is answered 404) and stops the second try, before the new trip's PUT.
        let gates = 0;
        it.hooks.gate = async () => (++gates === 1 ? () => false : null);
        it.clock(20);
        await it.sync.tick();

        const kept = (await it.store.trips(ME))[0]!;
        expect(kept.uuid).not.toBe('a');
        expect(kept).toMatchObject({ created: false, putSent: false });
    });
});

describe('a discarded walk’s delete (R13)', () => {
    it('sends the trip’s delete, and it is done at a 204', async () => {
        const it = setup();
        await queueDiscard(it.store, ME, 'a');
        await it.sync.tick();

        expect(it.server.kinds()).toEqual(['remove']);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
        expect(it.events).toEqual([{ type: 'discarded', uuid: 'a' }]);
    });

    it('is done at a 404 too: the trip is gone already, which is what the person asked for', async () => {
        const it = setup();
        it.server.delete('a');
        await queueDiscard(it.store, ME, 'a');
        await it.sync.tick();

        expect(it.server.kinds()).toEqual(['remove']);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
        expect(it.events).toEqual([{ type: 'discarded', uuid: 'a' }]);
    });

    it('is retried like a batch: it waits 15 seconds after the first failure, 30 after the second, and then it goes', async () => {
        const it = setup();
        await queueDiscard(it.store, ME, 'a');
        it.server.refuse({ status: 0 }, 'remove');
        it.server.refuse({ status: 503 }, 'remove');

        await it.sync.tick();
        expect(it.sync.state).toMatchObject({ status: 'waiting', retryAtMs: T0 + 15_000 });
        expect(await pendingDiscards(it.store, ME)).toEqual(['a']);

        it.clock(14);
        await it.sync.tick();
        expect(it.server.calls).toHaveLength(1);
        it.clock(15);
        await it.sync.tick();
        expect(it.sync.state.retryAtMs).toBe(T0 + 15_000 + 30_000);

        it.clock(45);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['remove', 'remove', 'remove']);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
    });

    it('survives a reload: the entry is in the store, and another sync over it sends it', async () => {
        const it = setup();
        await queueDiscard(it.store, ME, 'a');
        await it.another().tick();

        expect(it.server.kinds()).toEqual(['remove']);
    });

    it('waits for a sign-in on a plain 401 and keeps the entry', async () => {
        const it = setup();
        await queueDiscard(it.store, ME, 'a');
        it.server.refuse({ status: 401, body: { message: 'api.error.unauthenticated' } }, 'remove');
        await it.sync.tick();

        expect(it.events).toEqual([{ type: 'signin-needed' }]);
        expect(await pendingDiscards(it.store, ME)).toEqual(['a']);
    });

    it('waits out any other refusal for that walk alone, and the others go on', async () => {
        const it = setup();
        await queueDiscard(it.store, ME, 'a');
        await queueDiscard(it.store, ME, 'b');
        it.server.refuse({ status: 403 }, 'remove');
        await it.sync.tick();

        // `a` waits and `b` was sent in the same round.
        expect(await pendingDiscards(it.store, ME)).toEqual(['a']);
        expect(it.server.calls.map((call) => call.uuid)).toEqual(['a', 'b']);
        expect(it.events).toEqual([{ type: 'discarded', uuid: 'b' }]);
    });

    it('is sent before anything else, and the walk is taken off the device first: its unsent fixes are never sent', async () => {
        const it = setup();
        // The walk was discarded and the page closed before the local delete was done: the entry is the commit.
        await it.seed('a', 3, { running: true, endedAtMs: undefined });
        await it.seed('b', 2);
        await queueDiscard(it.store, ME, 'a');
        it.clock(60);
        await it.sync.tick();

        expect(it.server.kinds()).toEqual(['remove', 'put', 'points', 'end']);
        expect(it.server.calls.map((call) => call.uuid)).toEqual(['a', 'b', 'b', 'b']);
        expect(await it.store.trip('a')).toBeUndefined();
        expect(await it.store.queueLength('a')).toBe(0);
    });

    it('is sent although the person chose never to upload, once the account is confirmed: the upload mode is for recording', async () => {
        const it = setup({ mode: 'never', confirmed: () => true });
        await queueDiscard(it.store, ME, 'a');
        await it.seed('b', 2);
        await it.sync.tick();

        // Only the delete: the walk `b` is held by the upload mode.
        expect(it.server.kinds()).toEqual(['remove']);
    });

    it('is not sent for a guest, or while the account is not confirmed, and is kept', async () => {
        const it = setup({ mode: 'never' });
        await queueDiscard(it.store, ME, 'a');
        await it.sync.tick();
        expect(it.server.calls).toEqual([]);
        expect(await pendingDiscards(it.store, ME)).toEqual(['a']);

        it.signInAs(GUEST);
        await it.sync.tick();
        expect(it.server.calls).toEqual([]);
    });

    it('is only the signed-in account’s: another account’s entry is not sent', async () => {
        const it = setup();
        await queueDiscard(it.store, accountOwner(8), 'theirs');
        await queueDiscard(it.store, ME, 'mine');
        await it.sync.tick();

        expect(it.server.calls.map((call) => call.uuid)).toEqual(['mine']);
        expect(await pendingDiscards(it.store, accountOwner(8))).toEqual(['theirs']);
    });

    it('is not settled by an answer that belongs to another account: a 404 under account B keeps A’s entry', async () => {
        const it = setup();
        await queueDiscard(it.store, ME, 'a');
        await queueDiscard(it.store, ME, 'b');
        // Another tab signs in as someone else while the delete is on its way; the server knows no `a` for them (404).
        it.hooks.duringRemove = () => it.signInAs(accountOwner(8));
        await it.sync.tick();

        expect(it.server.calls.map((call) => call.uuid)).toEqual(['a']);
        expect(await pendingDiscards(it.store, ME)).toEqual(['a', 'b']);
        expect(await pendingDiscards(it.store, accountOwner(8))).toEqual([]);
    });

    it('does not go on to the next entry once the account is no longer the confirmed one', async () => {
        let confirmed = true;
        const it = setup({ confirmed: () => confirmed });
        await queueDiscard(it.store, ME, 'a');
        await queueDiscard(it.store, ME, 'b');
        it.hooks.duringRemove = () => void (confirmed = false);
        await it.sync.tick();

        expect(it.server.calls.map((call) => call.uuid)).toEqual(['a']);
        expect(await pendingDiscards(it.store, ME)).toEqual(['a', 'b']);
    });

    it('checks the account before each delete, not only at the start of the round', async () => {
        const it = setup();
        await queueDiscard(it.store, ME, 'a');
        await queueDiscard(it.store, ME, 'b');
        // The account changes while the walk `a` is being taken off the device, before its request is made.
        const remove = it.store.deleteTrip.bind(it.store);
        it.store.deleteTrip = async (uuid) => {
            await remove(uuid);
            it.signInAs(accountOwner(8));
        };
        await it.sync.tick();

        expect(it.server.calls).toEqual([]);
        expect(await pendingDiscards(it.store, ME)).toEqual(['a', 'b']);
    });

    it('goes with the account when its data is removed, and counts once per walk however often it is asked', async () => {
        const it = setup();
        await queueDiscard(it.store, ME, 'a');
        await queueDiscard(it.store, ME, 'a');
        expect(await pendingDiscards(it.store, ME)).toEqual(['a']);
        await it.store.removeOwner(ME);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
    });
});

describe('two tabs of one browser (a Web Lock)', () => {
    /** The server refuses the batch that has point 1 of `seed`'s walk in it, naming it, whoever sends it. */
    const refusesPointOne = (points: Array<{ seq: number; lat: number }>): Reply | null => {
        const at = points.findIndex((point) => point.lat === 60 + 1 / 1e5);
        return at === -1
            ? null
            : {
                  status: 422,
                  body: { message: 'api.error.invalid', errors: { [`points.${at}.lat`]: ['api.error.invalid'] } },
              };
    };

    it('drop a bad point once: the second tab does not take the valid point that moved into its place', async () => {
        const lock = sharedLock();
        const first = setup({ lock });
        const second = first.another();
        await first.seed('a', 4);
        first.hooks.refuse = refusesPointOne;

        await Promise.all([first.sync.tick(), second.tick()]);

        expect(first.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
        expect(lock.ran).toBe(1);
    });

    it('without the lock, both tabs would have dropped it (the failure the lock prevents)', async () => {
        const first = setup();
        const second = first.another();
        await first.seed('a', 4);
        first.hooks.refuse = refusesPointOne;

        await Promise.all([first.sync.tick(), second.tick()]);

        // Four points, one of them bad: three should have gone up; the second tab took a valid one with it.
        expect(first.server.trips.get('a')!.stored).toEqual([0, 1]);
    });

    it('make one new trip for a walk the server lost, not two', async () => {
        const lock = sharedLock();
        const first = setup({ lock });
        const second = first.another();
        await first.seed('a', 3, { running: true, endedAtMs: undefined, created: true, nextSeq: 1 });
        first.server.have('a', 1);
        first.server.delete('a');
        first.clock(15);

        await Promise.all([first.sync.tick(), second.tick()]);

        expect(first.events.filter((event) => event.type === 'kept-as-new')).toHaveLength(1);
        expect(await first.store.trips(ME)).toHaveLength(1);
    });

    it('wait for the other tab when they must (a logout flush), and do not queue up when they need not (a tick)', async () => {
        const lock = sharedLock();
        const first = setup({ lock });
        const second = first.another();
        await first.seed('a', 3);
        let release!: () => void;
        first.hooks.beforePoints = () => new Promise<void>((resolve) => (release = resolve));

        const sending = first.sync.tick();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await second.tick();
        expect(lock.ran).toBe(1);

        const flushed = second.flush();
        release();
        await Promise.all([sending, flushed]);
        expect(lock.ran).toBe(2);
        expect(await first.trip('a')).toMatchObject({ endSent: true });
    });

    it('never reject: a store that fails makes the round wait, as a lost network does', async () => {
        const store = memoryStore();
        const it = setup({ store });
        await it.seed('a', 3);
        const real = store.updateTrip.bind(store);
        let failing = true;
        store.updateTrip = async (...args) => {
            if (failing) throw new Error('the browser refused the write');
            return real(...args);
        };

        await expect(it.sync.tick()).resolves.toBeUndefined();
        expect(it.sync.state.status).toBe('waiting');

        failing = false;
        it.advance(16);
        await it.sync.tick();
        expect(await it.trip('a')).toMatchObject({ endSent: true });
    });
});

describe('two tabs of a browser without Web Locks', () => {
    /** What `createSyncLock` answers there: nothing keeps the other tab out. */
    const localOnly: SyncLock = { localOnly: true, run: (work) => work() };
    const add = async (store: Store, lats: number[], from: number) => {
        for (const [i, lat] of lats.entries())
            await store.queueAppend('a', { n: from + i, point: { t: T0 + (from + i) * 5000, lat, lon: 10 } });
    };
    /** Two points more, and a zone over a point the server already holds: cutting it would renumber the two. */
    async function goesOnAfterZone(it: ReturnType<typeof setup>, held: number[], inside: number) {
        const { store } = it;
        await add(store, [80, 81], held.length);
        const shift = { bearing: 0, fraction: 0.3 };
        await cutUnsent(store, { id: 1, lat: inside, lon: 10, radius: 100, shift }, haversine);
        it.advance(60);
        await it.sync.tick();
        const sent = it.server.calls.filter((call) => call.kind === 'points').at(-1)!.body as QueueEntry['point'][];
        expect(sent.slice(-2)).toMatchObject([
            { seq: held.length, lat: 80 },
            { seq: held.length + 1, lat: 81 },
        ]);
        expect(it.server.trips.get('a')!.nextSeq).toBe(held.length + 2);
    }

    it('a cancelled send does not settle the same batch of the other tab, whose reply was lost', async () => {
        const first = setup({ lock: localOnly });
        const second = setup({ lock: localOnly, store: first.store });
        await first.seed('a', 0, { running: true, endedAtMs: undefined, created: true, putSent: true });
        await add(first.store, [60, 61, 62], 0);
        first.clock(15);
        second.clock(15);
        first.hooks.loseReply = true;
        // Both tabs have written the same bound before the second is told to stop sending.
        const write = first.store.updateTrip.bind(first.store);
        let marked = 0;
        first.store.updateTrip = async (uuid, patch) => {
            const saved = await write(uuid, patch);
            if (typeof patch !== 'function' && patch.maybeSentTo === 3 && ++marked === 2) second.mode('never');
            return saved;
        };
        await Promise.all([first.sync.tick(), second.sync.tick()]);
        expect(marked).toBe(2);
        expect(second.server.calls).toEqual([]);
        expect(first.server.trips.get('a')!.stored).toEqual([0, 1, 2]);
        expect((await first.trip('a')).maybeSentTo).toBe(3);
        await goesOnAfterZone(first, [60, 61, 62], 61);
    });

    it('a 200 does not settle a longer batch of the other tab, whose reply was lost', async () => {
        const it = setup({ lock: localOnly });
        const second = it.another();
        await it.seed('a', 0, { running: true, endedAtMs: undefined, created: true, putSent: true });
        await add(it.store, [60, 61, 62], 0);
        it.clock(15);
        const send = it.api.points.bind(it.api);
        it.api.points = async (...args) => {
            it.api.points = send;
            const answer = await send(...args);
            // While this answer travels, the walk goes on and the other tab sends all of it.
            await add(it.store, [63, 64], 3);
            it.hooks.loseReply = true;
            await second.tick();
            it.mode('never');
            return answer;
        };
        await it.sync.tick();
        it.mode('live');
        expect(it.server.trips.get('a')!.nextSeq).toBe(5);
        expect(await it.trip('a')).toMatchObject({ nextSeq: 3, maybeSentTo: 5 });
        await goesOnAfterZone(it, [60, 61, 62, 63, 64], 64);
    });

    it('a 200 that arrives after the other tab’s longer one leaves in doubt what that one confirmed', async () => {
        const it = setup({ lock: localOnly });
        const second = it.another();
        await it.seed('a', 0, { running: true, endedAtMs: undefined, created: true, putSent: true });
        await add(it.store, [60, 61, 62], 0);
        it.clock(15);
        const send = it.api.points.bind(it.api);
        it.api.points = async (...args) => {
            it.api.points = send;
            const answer = await send(...args);
            await add(it.store, [63, 64], 3);
            await second.tick();
            expect((await it.trip('a')).nextSeq).toBe(5);
            it.mode('never');
            return answer;
        };
        await it.sync.tick();
        it.mode('live');
        expect(await it.trip('a')).toMatchObject({ nextSeq: 3, maybeSentTo: 5 });
        await goesOnAfterZone(it, [60, 61, 62, 63, 64], 64);
    });

    it.each([true, false])('stops between two batches at a throttle the other tab met (%s)', async (lockless) => {
        const lock = lockless ? localOnly : sharedLock();
        const it = setup({ lock });
        const other = setup({ lock: localOnly, store: it.store });
        await it.seed('a', BATCH_SIZE + 1);
        other.hooks.refuse = () => ({ status: 429, retryAfter: 90, routeLimited: true });
        const read = vi.spyOn(it.store, 'meta');
        const reads = () => read.mock.calls.filter(([key]) => key === ownerKey('points-retry', ME)).length;
        it.hooks.beforePoints = async () => {
            it.hooks.beforePoints = null;
            if (lockless) await other.sync.tick();
            read.mockClear();
        };
        await it.sync.tick();
        // Under a Web Lock no other tab sends meanwhile, and the stored wait is read once in a round.
        expect(it.server.kinds().filter((kind) => kind === 'points')).toHaveLength(lockless ? 1 : 2);
        expect(reads()).toBe(lockless ? 1 : 0);
        if (!lockless) return;
        expect(it.sync.state).toMatchObject({ status: 'waiting', retryAtMs: it.at() + 90_000 });
        expect((await it.trip('a')).nextSeq).toBe(BATCH_SIZE);
        it.advance(91);
        await it.sync.tick();
        expect(await it.trip('a')).toMatchObject({ nextSeq: BATCH_SIZE + 1, endSent: true });
    });

    it('settles a doubt that is longer than any one batch, as another tab can leave it', async () => {
        const it = setup({ lock: localOnly });
        await it.seed('a', 1600, { created: true, putSent: true, nextSeq: 400, maybeSentTo: 1500 });
        it.server.have('a', 1500);
        await it.sync.tick();
        expect(await it.trip('a')).toMatchObject({ nextSeq: 1600, endSent: true });
        expect(it.server.trips.get('a')!.nextSeq).toBe(1600);
    });

    it('a 200 for all that was in doubt settles it', async () => {
        const it = setup({ lock: localOnly });
        await it.seed('a', 3, { running: true, created: true, maybeSentTo: 3 });
        it.clock(15);
        await it.sync.tick();
        expect(await it.trip('a')).toMatchObject({ nextSeq: 3 });
        expect((await it.trip('a')).maybeSentTo).toBeUndefined();
    });
});

describe('work that must not meet a batch in flight (exclusive)', () => {
    it('waits for the round that is running, and holds the next one off until it is done', async () => {
        const it = setup();
        await it.seed('a', 3);
        const log: string[] = [];
        let release!: () => void;
        it.hooks.beforePoints = () => new Promise<void>((resolve) => (release = resolve));

        const sending = it.sync.tick().then(() => log.push('round ended'));
        await new Promise((resolve) => setTimeout(resolve, 0));
        const worked = it.sync.exclusive(async () => {
            log.push('work');
            // A tick during the work joins it: nothing is sent while it runs.
            await it.sync.tick();
            return 42;
        });
        release();
        expect(await worked).toBe(42);
        await sending;

        expect(log).toEqual(['round ended', 'work']);
        expect(it.server.kinds().filter((kind) => kind === 'points')).toHaveLength(1);
    });

    it('is done under the Web Lock when there is one', async () => {
        const lock = sharedLock();
        const it = setup({ lock });
        await it.sync.exclusive(async () => {});
        expect(lock.ran).toBe(1);
    });
});

describe('a request the network never answers', () => {
    /** The page's own client over a network that accepts the connection and says nothing, or only the headers. */
    const stalled = (status?: number) =>
        createAccountApi({
            token: () => null,
            fetch: ((_url: string, init: RequestInit) =>
                new Promise<Response>((resolve, reject) => {
                    const lost = new DOMException('aborted', 'AbortError');
                    if (status === undefined) init.signal?.addEventListener('abort', () => reject(lost));
                    else
                        resolve(
                            new Response(
                                new ReadableStream({
                                    start: (body) => init.signal?.addEventListener('abort', () => body.error(lost)),
                                }),
                                { status },
                            ),
                        );
                })) as unknown as typeof fetch,
        });

    it.each(['put', 'end', 'deletePoints', 'deleteTrip'] as const)(
        'lets go of the device’s own work (a zone, a discard) when a %s stalls',
        async (kind) => {
            const it = setup({ lock: sharedLock() });
            await it.seed('a', 3, {
                ...(kind === 'put' ? {} : { created: true, putSent: true }),
                ...(kind === 'end' ? { nextSeq: 3 } : {}),
                ...(kind === 'deletePoints' ? { pendingDeletes: [[0, 1]] } : {}),
            });
            if (kind === 'deleteTrip') await queueDiscard(it.store, ME, 'gone');
            it.api[kind] = stalled()[kind] as never;
            vi.useFakeTimers();
            try {
                const round = it.sync.tick();
                const work = vi.fn(async () => {});
                void it.sync.exclusive(work);
                await vi.advanceTimersByTimeAsync(14_999);
                expect(work).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(1);
                await round;
                expect(work).toHaveBeenCalledOnce();
                // As after any lost reply: everything is kept and tried again.
                expect(it.sync.state.status).toBe('waiting');
                expect(await it.store.queueLength('a')).toBe(3);
                expect((await it.trip('a')).failed).toBeUndefined();
                expect(await pendingDiscards(it.store, ME)).toEqual(kind === 'deleteTrip' ? ['gone'] : []);
            } finally {
                vi.useRealTimers();
            }
        },
    );

    it.each([
        ['put', 200],
        ['points', 200],
        ['points', 409],
    ] as const)('keeps the numbering and the doubt when only the headers of a %s %i came', async (kind, status) => {
        const it = setup();
        // Two points confirmed, and a longer batch in doubt after a lost reply.
        const doubt = { created: kind === 'points', putSent: true, nextSeq: 2, maybeSentTo: 6 };
        await it.seed('a', 6, doubt);
        it.api[kind] = stalled(status)[kind] as never;
        vi.useFakeTimers();
        try {
            const round = it.sync.tick();
            await vi.advanceTimersByTimeAsync(15_000);
            await round;
            expect(await it.trip('a')).toMatchObject(doubt);
            expect(it.sync.state.status).toBe('waiting');
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('live recorder provenance', () => {
    const audience = { epoch: 0, version: 'v', generation: 'row' };
    const decision = { mode: 'selected' as const, friends: [7] };
    async function source(once?: 'never' | 'after', count = 5) {
        const lock = sharedLock();
        const it = setup({ lock, mode: once, confirmed: once ? () => true : undefined });
        const calls: Array<{ action: string; body: unknown }> = [];
        const state = { online: true, uncertain: false, epoch: 0, pulse: 0, leaseMs: 60_000 };
        it.api.live = async (_, action, body) => {
            calls.push({ action, body });
            if (!state.online) return { status: 0 };
            if (action === 'stop') return { status: (body as { epoch: number }).epoch === state.epoch ? 204 : 412 };
            // Each renewal raises the pulse, so that a repeated one does nothing (`renew` in `live_walk.rs`).
            if (action === 'lease' && (body as { pulse: number }).pulse !== state.pulse++) {
                state.pulse--;
                return { status: 412 };
            }
            if (action === 'replace' || action === 'request') {
                if (state.uncertain) return { status: 0 };
                state.epoch++;
            }
            return {
                status: 200,
                body: {
                    ...audience,
                    epoch: state.epoch,
                    active: true,
                    pulse: state.pulse,
                    server_ms: it.at(),
                    source_until_ms: it.at() + state.leaseMs,
                    grant_until_ms: it.at() + 8 * 3600_000,
                    ...(action === 'replace'
                        ? { consent_epoch: state.epoch, audience: [{ id: 7, state: 'accepted' }] }
                        : {}),
                },
            };
        };
        it.api.put = async (uuid, body) => {
            expect(body.live_secret).toMatch(/^[a-zA-Z0-9_-]{43}$/);
            expect((await it.trip(uuid)).device?.secret).toBe(body.live_secret);
            const reply = await it.server.api.put(uuid, body);
            const revision = it.server.trips.get(uuid)?.nextSeq ? 'ack' : 'empty';
            return { ...reply, body: { ...reply.body, generation: 'row', revision } };
        };
        const send = it.api.points.bind(it.api);
        it.api.points = async (uuid, points, origin) => {
            calls.push({ action: 'points', body: origin });
            const reply = await send(uuid, points, origin);
            return { ...reply, body: { ...reply.body, revision: 'ack' } };
        };
        await it.seed('walk', count, { running: true });
        if (once) {
            await it.store.putMeta('upload-decision', { mode: once, version: 'original' });
            await it.store.updateTrip('walk', {
                uploadOnce: { owner: ME, uuid: 'walk', mode: once, version: 'original', fence: uploadFence()! },
            });
        }
        it.clock(30);
        await it.sync.tick();
        if (count) expect(calls[0]!.body).toMatchObject({ live_revision: 'empty' });
        return { ...it, calls, state, lock };
    }

    it.each([undefined, 'never', 'after'] as const)(
        'prepares a private empty walk on demand (%s) then shares only eligible fixes',
        async (mode) => {
            const h = await source(mode, 0);
            expect(h.server.trips.size).toBe(0);
            await h.sync.prepareWalk('walk', () => true);
            expect(h.server.trips.get('walk')?.startedAtMs).toBe(h.at());
            expect(h.calls).toEqual([]);
            expect((await h.trip('walk')).device?.confirmed).toBe(0);
            expect((await h.sync.shareWalk('walk', audience, decision)).status).toBe(200);
            expect(h.calls[0]?.body).toMatchObject({ next_seq: 0, eligible: '-' });
            h.hooks.gate =
                async () =>
                ({ lat }) =>
                    lat < 61;
            await h.store.queueAppend('walk', { n: 0, point: { t: h.at(), lat: 60, lon: 10 } });
            h.advance(1);
            await h.store.queueAppend('walk', { n: 1, point: { t: h.at(), lat: 61, lon: 10 } });
            await h.sync.tick();
            expect(h.calls.at(-1)?.body).toMatchObject({ start_at_first_point: true, live_epoch: 1 });
            expect(h.server.trips.get('walk')?.stored).toHaveLength(1);
            expect((await h.trip('walk')).nextSeq).toBe(1);
        },
    );

    it('reuses the device if a lost PUT is followed by a zone cut and an empty retry', async () => {
        const h = await source(undefined, 0);
        const device = { secret: 'a'.repeat(43), confirmed: 0 };
        await h.store.updateTrip('walk', { putSent: true, device });
        await h.sync.prepareWalk('walk', () => true);
        expect(await h.trip('walk')).toMatchObject({ created: true, pendingStart: true, device });
    });

    it('keeps a hidden-only recording on the device and retries removing its empty account record', async () => {
        const h = await source(undefined, 0);
        await h.sync.prepareWalk('walk', () => true);
        await h.store.appendFix('walk', { n: 0, t: h.at(), lat: 60, lon: 10, hidden: true });
        await h.store.updateTrip('walk', { running: false, nextN: 1, endedAtMs: h.at() });
        h.server.refuse({ status: 503 }, 'remove');
        await h.sync.tick();
        expect(await h.trip('walk')).toMatchObject({ created: false, endSent: false });
        h.advance(16);
        await h.sync.tick();
        expect(h.server.kinds()).toEqual(['put', 'remove', 'remove']);
        expect(h.server.trips.size).toBe(0);
        expect(await h.store.fixes('walk')).toHaveLength(1);
        expect(await h.trip('walk')).toMatchObject({ created: false, putSent: false, endSent: true });
    });

    it('refuses preparation for another account, a withdrawn choice, a blocked zone check and a cancelled request', async () => {
        const h = await source(undefined, 0);
        await h.sync.prepareWalk('walk', () => false);
        h.signInAs('a8');
        await h.sync.prepareWalk('walk', () => true);
        h.signInAs(ME);
        h.mode('after');
        await h.sync.prepareWalk('walk', () => true);
        h.mode('live');
        h.hooks.gate = async () => null;
        await h.sync.prepareWalk('walk', () => true);
        expect(h.server.trips.size).toBe(0);
        expect((await h.trip('walk')).putSent).toBeFalsy();
    });

    it.each(['never', 'after'] as const)(
        'requires a separate audience and revokes a %s exception on a new preference revision',
        async (mode) => {
            const h = await source(mode);
            expect(h.calls.map((call) => call.action)).toEqual(['points']);
            expect((await h.sync.shareWalk('walk', audience, decision)).status).toBe(200);
            h.advance(21);
            await h.another().tick();
            expect(h.calls.at(-1)?.action).toBe('lease');
            await h.store.putMeta('upload-decision', { mode, version: 'replacement' });
            await h.sync.zonesChanged();
            expect(h.calls.at(-1)?.action).toBe('stop');
            expect((await h.trip('walk')).publication).toBeUndefined();
        },
    );

    it('reads the walk list once to select exceptions and once to recount the queue after sending', async () => {
        const h = await source('never');
        await h.store.queueAppend('walk', { n: 5, point: { t: h.at(), lat: 61, lon: 10 } });
        const reads = vi.spyOn(h.store, 'trips');
        h.advance(21);
        await h.sync.tick();
        expect(h.server.trips.get('walk')?.stored).toHaveLength(6);
        expect(reads).toHaveBeenCalledTimes(2);
    });

    it('rechecks audience demand after the upload lock and the last device read', async () => {
        const it = await source();
        let current = true;
        const queued = it.sync.audience('walk', () => current);
        current = false;
        await queued;
        current = true;
        const read = it.store.meta.bind(it.store);
        it.store.meta = async (key) => {
            const answer = await read(key);
            if (key === ownerKey('live-retry', ME)) current = false;
            return answer as never;
        };
        await it.sync.audience('walk', () => current);
        expect(it.calls.map((call) => call.action)).toEqual(['points']);
        await it.sync.audience('walk');
        expect(it.calls.at(-1)?.action).toBe('audience');
    });

    it('keeps the observed version and confirmed friends while waiting for the lock', async () => {
        const it = await source();
        const observed = { ...audience };
        const chosen: { mode: 'selected' | 'all'; friends: number[] } = { ...decision, friends: [7] };
        const pending = it.sync.shareWalk('walk', observed, chosen);
        observed.version = 'another';
        chosen.mode = 'all';
        chosen.friends[0] = 8;
        const result = await pending;
        expect(it.calls[1]?.body).toMatchObject({ ...decision, version: audience.version });
        expect(result.status).toBe(200);
    });

    it('publishes only confirmed route edges outside the current zones and never stores the line or viewer codes', async () => {
        const it = await source();
        await it.store.putZone({ id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 0, fraction: 0.5 } });
        const route: [number, number][][] = [
            [
                [8, 60],
                [9, 60],
                [11, 60],
                [12, 60],
            ],
        ];
        const public_short_code = 'x_-' + 'Y'.repeat(19);
        const public_code = 'a'.repeat(64);
        const published = {
            ...audience,
            active: true,
            epoch: 1,
            consent_epoch: 1,
            audience: [],
            public_mask: 1,
            public_has_route: true,
        };
        it.api.live = async (_, action, body) => {
            it.calls.push({ action, body });
            return {
                status: 200,
                body: action === 'publish' ? { ...published, public_short_code, public_code } : published,
            };
        };
        const request = it.sync.shareWalk('walk', audience, { public_mask: 1, route });
        route[0][0][0] = 4;
        expect((await request).status).toBe(200);
        const body = it.calls.at(-1)?.body;
        expect(body).toMatchObject({ public_mask: 1, public_route: '[[[8,60],[9,60]],[[11,60],[12,60]]]' });
        expect(body).not.toHaveProperty('route');
        const saved = JSON.stringify(await it.trip('walk'));
        for (const secret of [public_short_code, public_code, '[8,60]']) expect(saved).not.toContain(secret);
        it.advance(21);
        await it.sync.tick();
        expect(it.calls.at(-1)).toMatchObject({ action: 'lease', body: { public_mask: 1 } });
        expect(it.calls.at(-1)?.body).not.toHaveProperty('public_route');
    });

    it.each([
        ['legacy', { public_code: 'e'.repeat(64) }, 200],
        ['short', { public_short_code: 'v'.repeat(22) }, 200],
        ['malformed short', { public_short_code: 'bad', public_code: 'e'.repeat(64) }, 412],
        ['unsolicited plan', { public_short_code: 'v'.repeat(22), public_has_route: true }, 412],
    ] as const)('checks a %s receipt and publishes no route without consent', async (_, receipt, status) => {
        const it = await source();
        it.api.live = async (_, action, body) => {
            it.calls.push({ action, body });
            return {
                status: 200,
                body: {
                    ...audience,
                    active: true,
                    epoch: 1,
                    consent_epoch: 1,
                    audience: [],
                    public_mask: 1,
                    ...receipt,
                },
            };
        };
        const reply = await it.sync.shareWalk('walk', audience, { public_mask: 1 });
        expect(reply.status).toBe(status);
        expect(it.calls.at(-1)).toMatchObject({ action: 'publish', body: { public_mask: 1 } });
        expect(it.calls.at(-1)?.body).not.toHaveProperty('route');
        expect(it.calls.at(-1)?.body).not.toHaveProperty('public_route');
    });

    it('refuses a fully hidden plan before sending any public request', async () => {
        const it = await source();
        await it.store.putZone({ id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 0, fraction: 0.5 } });
        const reply = await it.sync.shareWalk('walk', audience, {
            public_mask: 1,
            route: [
                [
                    [10, 60],
                    [10, 60.0001],
                ],
            ],
        });
        expect(reply.status).toBe(412);
        expect(it.calls.map((c) => c.action)).toEqual(['points']);
        expect((await it.trip('walk')).publication).toBeUndefined();
    });

    it('sends only the username and operation confirmed before the lock', async () => {
        const it = await source();
        const offer = { username: 'walker', operation: 'first' };
        const pending = it.sync.shareWalk('walk', audience, offer);
        offer.username = 'another';
        offer.operation = 'second';
        await pending;
        expect(it.calls[1]).toMatchObject({
            action: 'request',
            body: { username: 'walker', operation: 'first', confirmation: 'first' },
        });
    });

    it('a Stop that fenced no publication cannot withdraw a later confirmation', async () => {
        const it = await source();
        const other = it.another();
        const exclusive = other.exclusive.bind(other);
        other.exclusive = async (work) => {
            expect((await it.trip('walk')).cancelledConsent).toBeTruthy();
            expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(200);
            return exclusive(work);
        };
        expect((await other.stopSharing('walk')).status).toBe(412);
        expect((await it.trip('walk')).publication?.stopping).toBe(false);
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace']);
    });

    it('a delayed Stop leaves the permit of a share confirmed after it', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        const forget = it.store.deleteMeta.bind(it.store);
        let resume!: () => void;
        const paused = new Promise<void>((resolve) => (resume = resolve));
        // The other tab has written its Stop and is about to clear the permit it saw.
        const cleanup = vi.spyOn(it.store, 'deleteMeta').mockImplementationOnce(async (...args) => {
            await paused;
            return forget(...args);
        });
        const late = it.another().stopSharing('walk');
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
        expect((await it.sync.stopSharing('walk')).status).toBe(204);
        const observed = { ...audience, epoch: it.state.epoch };
        expect((await it.sync.shareWalk('walk', observed, decision)).status).toBe(200);
        const { permit } = (await it.trip('walk')).publication!;
        resume();
        expect((await late).status).toBe(412);
        expect(await it.store.meta(permitKey('walk'))).toBe(permit);
        // The newer share is renewed on the next beat, not withdrawn.
        it.advance(21);
        await it.sync.tick();
        expect(it.calls.at(-1)?.action).toBe('lease');
        expect((await it.trip('walk')).publication?.stopping).toBe(false);
    });

    it('binds a delayed Stop to the exact decision even if a newer grant reused the epoch', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        const other = it.another();
        const exclusive = other.exclusive.bind(other);
        other.exclusive = async (work) => {
            const held = (await it.trip('walk')).publication!;
            await it.store.updateTrip('walk', {
                publication: { ...held, authority: 'new', confirmation: 'new', stopping: false },
            });
            return exclusive(work);
        };
        expect((await other.stopSharing('walk')).status).toBe(412);
        expect((await it.trip('walk')).publication?.confirmation).toBe('new');
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace']);
    });

    it.each(['account', 'mode', 'newer'])(
        'restores only this unsent batch after an early %s change',
        async (change) => {
            const it = await source();
            await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
            if (change === 'mode') await it.store.updateTrip('walk', { maybeSentTo: 5 });
            const write = it.store.updateTrip.bind(it.store);
            it.store.updateTrip = async (uuid, patch) => {
                const saved = await write(uuid, patch);
                if (typeof patch !== 'function' && patch.maybeSentTo === 6) {
                    if (change === 'account') it.signInAs(accountOwner(8));
                    else it.mode('never');
                    if (change === 'newer') await write(uuid, { maybeSentTo: 9 });
                }
                return saved;
            };
            await it.sync.flush();
            expect(it.calls.map((c) => c.action)).toEqual(['points']);
            expect((await it.trip('walk')).maybeSentTo).toBe(
                change === 'account' ? undefined : change === 'mode' ? 5 : 9,
            );
        },
    );

    it('rechecks the account deadline when GPS backoff expires during renewal', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.seed('older', 1, { running: true, startedAtMs: T0 - 1000 });
        it.advance(12);
        it.hooks.refuse = () => ({ status: 0 });
        await it.sync.flush();
        expect((await it.trip('older')).nextSeq).toBe(0);
        it.hooks.refuse = null;
        it.advance(10);
        const send = it.api.live!.bind(it.api);
        const lease = vi.fn(async () => {
            it.advance(6);
            return { status: 429, retryAfter: 60 };
        });
        it.api.live = (...args) => (args[1] === 'lease' ? lease() : send(...args));
        await it.sync.tick();
        expect(lease).toHaveBeenCalledOnce();
        expect((await it.trip('older')).nextSeq).toBe(0);
        expect(it.sync.state.retryAtMs).toBe(it.at() + 60_000);
        // The renewal goes first, so a wait that it is given again would hold the older walk too.
        it.api.live = send;
        it.advance(61);
        await it.sync.tick();
        expect((await it.trip('older')).nextSeq).toBe(1);
    });

    it('holds a discard when withdrawing a live walk starts an account cooldown', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await queueDiscard(it.store, ME, 'another');
        it.hooks.storedMode = 'never';
        const send = it.api.live!.bind(it.api);
        const stop = vi.fn(async () => ({ status: 429, retryAfter: 60 }));
        it.api.live = (...args) => (args[1] === 'stop' ? stop() : send(...args));
        await it.sync.flush();
        expect(stop).toHaveBeenCalledOnce();
        expect(it.server.kinds()).not.toContain('remove');
        expect(await pendingDiscards(it.store, ME)).toEqual(['another']);
        it.api.live = send;
        it.advance(61);
        await it.sync.flush();
        expect(it.server.kinds()).toContain('remove');
    });

    it('confirms only eligible contiguous spans and renews a paused source without an upload', async () => {
        const it = await source();
        it.hooks.gate =
            async () =>
            ({ lat }) =>
                lat === 60 || lat === 60.00002;
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(200);
        expect(it.calls[1]!.body).toMatchObject({
            eligible: '1-1,3-4',
            next_seq: 5,
            revision: 'ack',
            generation: 'row',
        });
        expect(JSON.stringify(it.calls[1])).not.toContain('60.000');
        await it.store.updateTrip('walk', { pausedAtMs: it.at() });
        it.advance(21);
        await it.another().tick();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'audience', 'lease']);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        await it.sync.tick();
        expect(it.calls.at(-1)!.body).toMatchObject({ live_revision: 'ack', live_epoch: 1 });
    });

    it('refuses an unreadable zone list, and a prefix in doubt until the same batch has settled it', async () => {
        const it = await source();
        it.hooks.gate = async () => null;
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(412);
        it.hooks.gate = undefined;
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.hooks.loseReply = true;
        await it.sync.flush();
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(412);
        await it.sync.flush();
        expect((await it.trip('walk')).nextSeq).toBe(6);
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'points', 'points']);
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(200);
    });

    it('refuses a prefix that the server counts otherwise, even after ordinary numbering recovers', async () => {
        const it = await source();
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.server.refuse({ status: 409, body: { next_seq: 4 } }, 'points');
        await it.sync.flush();
        expect((await it.trip('walk')).nextSeq).toBe(6);
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(412);
    });

    it('stops before reconnect uploads after a resize in another tab, preserving stored points', async () => {
        const it = await source();
        const zone = { id: 1, lat: 60, lon: 10, radius: 100, shift: { bearing: 0, fraction: 0.5 } };
        await it.store.putZone(zone);
        await it.sync.shareWalk('walk', audience, decision);
        it.state.online = false;
        await it.store.putZone({ ...zone, radius: 500 });
        await it.another().zonesChanged();
        expect((await it.trip('walk')).publication?.stopping).toBe(true);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.state.online = true;
        await it.sync.flush();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop', 'stop', 'points']);
        expect(it.calls.at(-1)!.body).not.toHaveProperty('live_epoch');
        expect(await it.store.queueLength('walk')).toBe(6);
        expect((await it.trip('walk')).publication).toBeUndefined();
    });

    it('keeps an offline stop and fences the previous epoch after an uncertain replacement', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.state.uncertain = true;
        await it.sync.shareWalk('walk', { ...audience, epoch: 1 }, decision);
        it.state.online = false;
        expect((await it.sync.stopSharing('walk')).status).toBe(0);
        expect((await it.trip('walk')).publication?.stopping).toBe(true);
        it.state.online = true;
        await it.another().tick();
        expect(it.calls.slice(-2).map((c) => c.body)).toEqual([
            { epoch: 2, generation: 'row', confirmation: expect.any(String) },
            { epoch: 1, generation: 'row' },
        ]);
        expect((await it.trip('walk')).publication).toBeUndefined();
    });

    it('never dispatches an ordinary or live fix if a zone changed while persisting the upload intent', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        const write = it.store.updateTrip.bind(it.store);
        it.store.updateTrip = async (uuid, patch) => {
            const saved = await write(uuid, patch);
            if (typeof patch !== 'function' && patch.maybeSentTo === 6) {
                await it.store.putZone({ id: 1, lat: 61, lon: 10, radius: 500, shift: { bearing: 0, fraction: 0.5 } });
                it.hooks.gate =
                    async () =>
                    ({ lat }) =>
                        lat === 61;
            }
            return saved;
        };
        await it.sync.flush();
        await it.sync.flush();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop']);
        expect((await it.trip('walk')).maybeSentTo).toBeUndefined();
        expect(await it.store.queueLength('walk')).toBe(5);
    });

    it.each(['points', 'points retry', 'lease', 'lease retry'])(
        'refuses %s when a second tab commits a zone during the last holder check',
        async (action) => {
            const it = await source();
            await it.sync.shareWalk('walk', audience, decision);
            const points = action.startsWith('points');
            const retry = action.endsWith('retry');
            let change = false;
            let sent = false;
            it.lock.holder = async () => {
                if (change) {
                    change = false;
                    await it.store.putZone({
                        id: 1,
                        lat: 61,
                        lon: 10,
                        radius: 500,
                        shift: { bearing: 0, fraction: 0.5 },
                    });
                }
                return 'local';
            };
            const write = it.store.updateTrip.bind(it.store);
            it.store.updateTrip = async (uuid, patch) => {
                const saved = await write(uuid, patch);
                if (
                    !retry &&
                    typeof patch !== 'function' &&
                    (points ? patch.maybeSentTo === 6 : !Object.keys(patch).length)
                )
                    change = true;
                return saved;
            };
            const dispatch = async (check?: () => Promise<boolean>) => {
                change = retry;
                sent = !retry || (await check!());
                return { status: 0 };
            };
            const live = it.api.live!.bind(it.api);
            it.api.live = (...args) => (args[1] === 'lease' ? dispatch(args[3]) : live(...args));
            it.api.points = (...args) => dispatch(args[3]);
            if (points) await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
            else it.advance(21);
            await it.sync.flush();
            expect(await it.store.zones()).toHaveLength(1);
            expect(sent).toBe(false);
        },
    );

    it('missed legacy zone signals still stop publication, even without a new revision', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.store.zones = async () => [{ id: 3, lat: 60, lon: 10, radius: 400, shift: { bearing: 0, fraction: 0.5 } }];
        await it.another().tick();
        expect(it.calls.at(-1)?.action).toBe('stop');
        expect((await it.trip('walk')).publication).toBeUndefined();
    });

    it('records Stop before an upload unlocks and fences the following batch', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        for (let i = 5; i < 506; i++)
            await it.store.queueAppend('walk', { n: i, point: { t: it.at(), lat: 61, lon: 10 } });
        let stop!: Promise<Reply>;
        let fenced = false;
        it.hooks.beforePoints = async () => {
            it.hooks.beforePoints = null;
            stop = it.another().stopSharing('walk');
            await new Promise((resolve) => setTimeout(resolve, 0));
            fenced = (await it.trip('walk')).publication?.stopping === true;
        };
        await it.sync.flush();
        expect((await stop).status).toBe(204);
        expect(fenced).toBe(true);
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'points', 'stop']);
        expect((await it.trip('walk')).nextSeq).toBe(505);
    });

    it('reconciles a partial withdrawal without revoking a newer confirmation', async () => {
        for (const replacement of [false, true]) {
            const it = await source();
            await it.sync.shareWalk('walk', audience, decision);
            it.state.epoch = 2;
            const send = it.api.live!.bind(it.api);
            it.api.live = async (...args) => {
                const reply = await send(...args);
                if (args[1] === 'audience')
                    reply.body = { ...reply.body, consent_epoch: replacement ? 2 : 1, audience: [{ id: 7 }] };
                return reply;
            };
            const result = await it.sync.stopSharing('walk');
            expect(it.calls.map((c) => c.action)).toEqual([
                'points',
                'replace',
                'stop',
                'audience',
                ...(replacement ? [] : ['stop']),
            ]);
            expect(result.status).toBe(replacement ? 412 : 204);
            expect((await it.trip('walk')).publication?.stopping).toBe(replacement ? true : undefined);
        }
    });

    it('lets the owner stop sharing after a refused upload and a backward clock change', async () => {
        const h = await source();
        await h.sync.shareWalk('walk', audience, decision);
        await h.store.queueAppend('walk', { n: 5, point: { t: h.at(), lat: 61, lon: 10 } });
        h.server.refuse({ status: 429, retryAfter: 15 }, 'points');
        await h.sync.flush();
        h.setBack(3600);
        h.advance(14);
        expect((await h.sync.stopSharing('walk')).status).toBe(429);
        h.advance(1);
        expect((await h.sync.stopSharing('walk')).status).toBe(204);
    });

    it('honours a throttled renewal across tabs and keeps withdrawal pending', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        const send = it.api.live!.bind(it.api);
        it.api.live = async (...args) => {
            const reply = await send(...args);
            return args[1] === 'lease' ? { status: 429, retryAfter: 70 } : reply;
        };
        it.advance(21);
        await it.another().tick();
        expect((await it.another().audience('walk')).status).toBe(429);
        expect((await it.sync.stopSharing('walk')).status).toBe(429);
        expect((await it.trip('walk')).publication?.stopping).toBe(true);
        it.advance(69);
        await it.another().tick();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'audience', 'lease']);
        it.advance(2);
        await it.another().tick();
        expect(it.calls.at(-1)?.action).toBe('stop');
    });

    describe('on a connection that comes and goes', () => {
        afterEach(() => void vi.restoreAllMocks());

        /**
         * A walk shared live in a page that stays open. `beats` is the page's own clock, a round every five seconds. `lost`
         * says which requests get no answer (or `status`), `late` which are carried out with the answer lost on the way back.
         */
        async function shared() {
            let steady = 5_000_000;
            vi.spyOn(performance, 'now').mockImplementation(() => steady);
            const h = await source();
            const net = { lost: [] as string[], late: [] as string[], status: 0 };
            const live = h.api.live!.bind(h.api);
            const points = h.api.points.bind(h.api);
            let leasedUntil = 0;
            h.api.live = async (...args) => {
                const [, action, body] = args;
                // A lease that has run out is not renewed (`renew` in `live_walk.rs`).
                const tooLate = action === 'lease' && steady >= leasedUntil;
                if (net.lost.includes(action) || tooLate) {
                    h.calls.push({ action, body });
                    return { status: net.lost.includes(action) ? net.status : 412 };
                }
                const reply = await live(...args);
                if (action !== 'audience' && reply.status === 200) leasedUntil = steady + h.state.leaseMs;
                // The server names the epoch of the last confirmation in every answer.
                if (reply.body) reply.body.consent_epoch = h.state.epoch;
                return net.late.includes(action) ? { status: 0 } : reply;
            };
            h.api.points = async (...args) => {
                if (net.lost.includes('points')) {
                    h.calls.push({ action: 'points', body: args[2] });
                    return { status: net.status };
                }
                const reply = await points(...args);
                return net.late.includes('points') ? { status: 0 } : reply;
            };
            expect((await h.sync.shareWalk('walk', audience, decision)).status).toBe(200);
            h.calls.length = 0;
            const beats = async (seconds: number) => {
                for (let i = 0; i < seconds; i += 5) {
                    steady += 5000;
                    h.advance(5);
                    await h.sync.tick();
                }
            };
            const fix = async () => {
                const n = await h.store.queueLength('walk');
                await h.store.queueAppend('walk', { n, point: { t: h.at(), lat: 61, lon: 10 } });
            };
            return {
                ...h,
                net,
                beats,
                fix,
                steadily: (ms: number) => void (steady += ms),
                actions: () => h.calls.map((call) => call.action),
                publication: async () => (await h.trip('walk')).publication,
            };
        }
        const everything = ['audience', 'lease', 'stop', 'points'];

        it.each([
            ['audience', 0],
            ['audience', 502],
            ['lease', 0],
            ['lease', 503],
        ] as const)(
            'keeps the share when a renewal’s %s gets %i, and renews at the next beat',
            async (action, status) => {
                const h = await shared();
                h.net.lost = [action];
                h.net.status = status;
                await h.beats(20);
                expect(h.actions()).toContain(action);
                h.net.lost = [];
                h.calls.length = 0;
                await h.beats(5);
                expect(h.actions()).toEqual(['audience', 'lease']);
                expect(await h.publication()).toMatchObject({ epoch: 1, stopping: false });
                // Nothing happened that the walker should hear of.
                expect((await h.trip('walk')).sharingEnded).toBeUndefined();
            },
        );

        it('keeps the share when the server renewed it and the answer was lost', async () => {
            const h = await shared();
            h.net.late = ['lease'];
            await h.beats(20);
            expect(h.state.pulse).toBe(1);
            h.net.late = [];
            await h.beats(5);
            expect(h.state.pulse).toBe(2);
            expect(h.actions()).not.toContain('stop');
        });

        it.each([false, true])(
            'keeps the share when a late renewal arrives before its repeat (the look after the 412 lost: %s)',
            async (lost) => {
                const h = await shared();
                const send = h.api.live!.bind(h.api);
                let looks = 0;
                h.api.live = async (...args) => {
                    // The renewal whose answer never came is carried out between the look and the repeat.
                    if (args[1] === 'lease' && !h.state.pulse) h.state.pulse++;
                    if (args[1] === 'audience' && ++looks === 2 && lost) return { status: 0 };
                    return send(...args);
                };
                await h.beats(20);
                expect(h.actions().at(-1)).toBe(lost ? 'lease' : 'audience');
                await h.beats(5);
                expect(h.actions().at(-1)).toBe('lease');
                expect(h.actions()).not.toContain('stop');
                expect(await h.publication()).toMatchObject({ stopping: false });
            },
        );

        it('sends no position while the audience is not confirmed, and sends it when it is', async () => {
            const h = await shared();
            h.net.lost = ['audience'];
            await h.beats(15);
            await h.fix();
            await h.beats(25);
            expect(h.actions()).not.toContain('points');
            h.net.lost = [];
            h.calls.length = 0;
            await h.beats(5);
            expect(h.actions()).toEqual(['audience', 'lease', 'points']);
            expect(h.calls.at(-1)!.body).toMatchObject({ live_epoch: 1 });
        });

        it('ends the share when no renewal got through before the lease was over, and tells the walker', async () => {
            const h = await shared();
            h.net.lost = everything;
            await h.beats(55);
            expect(await h.publication()).toMatchObject({ stopping: false });
            expect((await h.trip('walk')).sharingEnded).toBeUndefined();
            await h.beats(5);
            expect(await h.publication()).toMatchObject({ stopping: true });
            expect((await h.trip('walk')).sharingEnded).toBe(true);

            // With the network back the share is withdrawn first. What waited goes to the walker's account alone.
            await h.fix();
            h.net.lost = [];
            h.calls.length = 0;
            await h.beats(20);
            expect(h.actions()).toEqual(['stop', 'points']);
            expect(h.calls.at(-1)!.body).not.toHaveProperty('live_epoch');
            expect(await h.publication()).toBeUndefined();
            expect((await h.trip('walk')).sharingEnded).toBe(true);

            // Sharing again, by the walker's own choice, is what ends the notice.
            const again = await h.sync.shareWalk('walk', { ...audience, epoch: 1 }, decision);
            expect(again.status).toBe(200);
            expect((await h.trip('walk')).sharingEnded).toBeUndefined();
        });

        it('never holds a lease longer than the server gave it', async () => {
            const h = await shared();
            h.state.leaseMs = 30_000;
            await h.beats(20);
            expect(h.actions().at(-1)).toBe('lease');
            h.net.lost = everything;
            await h.beats(25);
            expect(await h.publication()).toMatchObject({ stopping: false });
            await h.beats(5);
            expect(await h.publication()).toMatchObject({ stopping: true });
        });

        it.each([-3600, 3600])('is renewed on time when the wall clock jumps %i s', async (jump) => {
            const h = await shared();
            h.advance(jump);
            await h.beats(20);
            expect(h.actions()).toContain('lease');
            h.net.lost = everything;
            await h.beats(35);
            expect(await h.publication()).toMatchObject({ stopping: false });
        });

        it('Stop is fenced at once while a renewal hangs, and is the next request that goes', async () => {
            const h = await shared();
            const send = h.api.live!.bind(h.api);
            let lose!: (reply: Reply) => void;
            h.api.live = (...args) =>
                args[1] === 'audience' ? new Promise((resolve) => (lose = resolve)) : send(...args);
            await h.beats(15);
            await h.fix();
            const round = h.beats(5);
            await vi.waitFor(() => expect(lose).toBeDefined());
            const stop = h.sync.stopSharing('walk');
            await vi.waitFor(async () => expect((await h.publication())?.stopping).toBe(true));
            lose({ status: 0 });
            await round;
            expect((await stop).status).toBe(204);
            expect(h.actions()[0]).toBe('stop');
            expect(h.actions()).not.toContain('lease');
            expect(h.calls.filter((call) => (call.body as { live_epoch?: number })?.live_epoch)).toEqual([]);
            expect(await h.publication()).toBeUndefined();
            // The walker did this. There is nothing to tell.
            expect((await h.trip('walk')).sharingEnded).toBeUndefined();
        });

        it('ends the share, and asks nothing more, when the account changes while a renewal is lost', async () => {
            const h = await shared();
            const send = h.api.live!.bind(h.api);
            h.api.live = async (...args) => {
                if (args[1] !== 'audience') return send(...args);
                h.signInAs(accountOwner(8));
                return { status: 0 };
            };
            await h.beats(30);
            expect(h.actions()).toEqual([]);
            expect(await h.publication()).toMatchObject({ stopping: true });
            h.signInAs(ME);
            await h.beats(5);
            expect(h.actions()).toEqual(['stop']);
        });

        it('ends the share at once when a hidden zone changed while a renewal was lost', async () => {
            const h = await shared();
            const send = h.api.live!.bind(h.api);
            h.api.live = async (...args) => {
                if (args[1] !== 'audience') return send(...args);
                await h.store.putZone({
                    id: 1,
                    lat: 60,
                    lon: 10,
                    radius: 200,
                    shift: { bearing: 0, fraction: 0.5 },
                });
                return { status: 0 };
            };
            await h.beats(20);
            expect(h.actions()).toEqual(['stop']);
            expect((await h.trip('walk')).sharingEnded).toBe(true);
        });

        it('tells the walker when nobody may follow any more, but not when the walk is finished', async () => {
            const h = await shared();
            const send = h.api.live!.bind(h.api);
            h.api.live = async (...args) => {
                const reply = await send(...args);
                return args[1] === 'audience' ? { ...reply, body: { ...reply.body, active: false } } : reply;
            };
            await h.beats(20);
            expect((await h.trip('walk')).sharingEnded).toBe(true);

            const done = await shared();
            await done.store.updateTrip('walk', { running: false, endedAtMs: done.at() });
            await done.beats(5);
            expect(done.actions()).toContain('stop');
            expect((await done.trip('walk')).sharingEnded).toBeUndefined();
        });

        it.each([
            [0, true],
            [422, undefined],
        ])('tells the walker when a change of who may follow gets %i: %s', async (status, told) => {
            const h = await shared();
            h.net.lost = ['replace'];
            h.net.status = status;
            const again = { ...audience, epoch: 1 };
            expect((await h.sync.shareWalk('walk', again, { mode: 'selected', friends: [7, 8] })).status).toBe(status);
            // Nobody knows who may follow after a lost answer, so nobody may. A refusal leaves the share as it was.
            expect((await h.trip('walk')).sharingEnded).toBe(told);
            expect((await h.publication())!.stopping).toBe(!!told);
            await h.beats(20);
            expect(h.actions().includes('stop')).toBe(!!told);
            expect((await h.trip('walk')).sharingEnded).toBe(told);
        });

        it('sends a batch in doubt again in time for the renewal that waits for it', async () => {
            const h = await shared();
            await h.beats(10);
            await h.fix();
            // Half a minute without coverage. The ordinary wait after two lost batches alone would outlast the lease.
            h.net.lost = everything;
            await h.beats(35);
            expect(h.actions()).toContain('points');
            h.net.lost = [];
            h.calls.length = 0;
            await h.beats(5);
            expect(h.actions()).toEqual(['points', 'audience', 'lease']);
            await h.beats(40);
            expect(await h.publication()).toMatchObject({ stopping: false });
            expect((await h.trip('walk')).nextSeq).toBe(6);
        });

        it('does not lengthen the wait of other walks by what it repeats for a renewal', async () => {
            const h = await shared();
            await h.beats(10);
            await h.fix();
            h.net.lost = everything;
            await h.beats(40);
            expect(h.sync.state.retryAtMs! - h.at()).toBeLessThanOrEqual(30_000);
        });

        it('waits out a throttle of the points before it repeats a batch for a renewal', async () => {
            const h = await shared();
            await h.beats(10);
            await h.fix();
            h.net.lost = ['points'];
            await h.beats(5);
            expect(h.actions()).toEqual(['points']);
            h.net.status = 429;
            const send = h.api.points.bind(h.api);
            h.api.points = async (...args) => ({ ...(await send(...args)), routeLimited: true, retryAfter: 20 });
            await h.beats(5);
            h.calls.length = 0;
            await h.beats(15);
            expect(h.actions()).toEqual([]);
        });

        it('goes on when a batch was stored and its answer lost: the same batch settles it, with nothing added', async () => {
            const h = await shared();
            await h.beats(10);
            await h.fix();
            h.net.late = ['points'];
            await h.beats(5);
            expect(h.server.trips.get('walk')!.stored).toHaveLength(6);
            h.net.late = [];
            await h.fix();
            const sent: number[] = [];
            const send = h.api.points.bind(h.api);
            h.api.points = (...args) => (sent.push(args[1].length), send(...args));
            await h.beats(25);
            expect(sent).toEqual([1, 1]);
            expect(h.actions()).not.toContain('stop');
            expect(h.actions()).toContain('lease');
            expect(h.server.trips.get('walk')!.stored).toHaveLength(7);
            expect((await h.trip('walk')).device).toMatchObject({ confirmed: 7, revision: 'ack' });
        });

        it.each([false, true])(
            'sends less after a batch that ran out of time, and the walk stays shared (it had arrived: %s)',
            async (arrived) => {
                const h = await shared();
                for (let i = 0; i < 1300; i++) await h.fix();
                const send = h.api.points.bind(h.api);
                const tried: number[] = [];
                h.api.points = async (...args) => {
                    tried.push(args[1].length);
                    if (args[1].length <= 200) return send(...args);
                    // The device gives up after fifteen seconds (`record/api.ts`).
                    h.steadily(15_000);
                    h.advance(15);
                    if (arrived) await send(...args);
                    return { status: 0 };
                };
                await h.beats(300);
                expect((await h.trip('walk')).nextSeq).toBe(1305);
                expect(h.server.trips.get('walk')!.stored).toHaveLength(1305);
                expect(Math.max(...tried.slice(1))).toBeLessThan(500);
                expect(h.actions()).not.toContain('stop');
                expect(await h.publication()).toMatchObject({ epoch: 1, stopping: false });
                expect((await h.trip('walk')).device).toMatchObject({ confirmed: 1305, revision: 'ack' });
                const batches = h.calls.filter((call) => call.action === 'points');
                expect(batches.every((call) => (call.body as { live_epoch?: number }).live_epoch === 1)).toBe(true);
            },
        );

        it('takes no proof from an answer that counts neither all of the batch nor nothing of it', async () => {
            const h = await shared();
            for (let i = 0; i < 100; i++) await h.fix();
            h.net.lost = ['points'];
            await h.beats(5);
            h.net.lost = [];
            h.server.have('walk', 40);
            await h.beats(20);
            expect((await h.trip('walk')).nextSeq).toBe(105);
            expect(h.actions()).toContain('stop');
            expect((await h.trip('walk')).sharingEnded).toBe(true);
        });

        it.each([
            ['a hidden zone changed', true],
            ['the walker pressed Stop', undefined],
        ])('says that the share ended if %s while a new choice was on its way: %s', async (why, told) => {
            const h = await shared();
            const send = h.api.live!.bind(h.api);
            let stop: Promise<Reply> | undefined;
            h.api.live = async (...args) => {
                const reply = await send(...args);
                if (args[1] !== 'replace') return reply;
                if (told)
                    await h.store.putZone({
                        id: 1,
                        lat: 60,
                        lon: 10,
                        radius: 200,
                        shift: { bearing: 0, fraction: 0.5 },
                    });
                else {
                    stop = h.sync.stopSharing('walk');
                    await vi.waitFor(async () => expect((await h.publication())?.preparing).toBe(false));
                }
                return reply;
            };
            const again = { ...audience, epoch: 1 };
            expect((await h.sync.shareWalk('walk', again, { mode: 'selected', friends: [7] })).status).toBe(412);
            await stop;
            expect(h.actions()).toContain('stop');
            expect(await h.publication()).toBeUndefined();
            expect((await h.trip('walk')).sharingEnded).toBe(told);
        });

        it('tells the walker when the trip was deleted elsewhere and the walk goes on as a new one', async () => {
            const h = await shared();
            await h.beats(10);
            await h.fix();
            h.server.refuse({ status: 404 }, 'points');
            await h.beats(5);
            expect(h.events.map((event) => event.type)).toEqual(['kept-as-new']);
            const [walk] = await h.store.trips(ME);
            expect(walk!.uuid).not.toBe('walk');
            expect(walk!.publication).toBeUndefined();
            expect(walk!.sharingEnded).toBe(true);
        });

        it.each([7.5, 10])(
            'finishes older walks and deletes when each request takes %i seconds and a shared walk keeps growing',
            async (seconds) => {
                const h = await shared();
                await h.seed('older', 800, { startedAtMs: T0 - 1, endedAtMs: T0 });
                await queueDiscard(h.store, ME, 'discarded');
                const delay = () => {
                    h.steadily(seconds * 1000);
                    h.advance(seconds);
                };
                h.hooks.duringRemove = delay;
                const live = h.api.live!.bind(h.api);
                const points = h.api.points.bind(h.api);
                h.api.live = async (...args) => {
                    delay();
                    return live(...args);
                };
                h.api.points = async (...args) => {
                    delay();
                    return points(...args);
                };
                h.api.put = async (...args) => {
                    delay();
                    return h.server.api.put(...args);
                };
                h.api.end = async (...args) => {
                    delay();
                    return h.server.api.end(...args);
                };
                h.steadily(20_000);
                h.advance(20);
                for (let i = 0; i < 6; i++) {
                    await h.fix();
                    await h.beats(5);
                }
                expect(await pendingDiscards(h.store, ME)).toEqual([]);
                expect((await h.trip('older')).endSent).toBe(true);
                expect((await h.trip('walk')).nextSeq).toBe(11);
                expect(h.actions()).not.toContain('stop');
                expect(await h.publication()).toMatchObject({ stopping: false });
            },
        );

        it.each([
            [1, 5000],
            [15, 40],
        ])('is renewed in time while %i older walks of %i points go up on a slow connection', async (walks, points) => {
            const h = await shared();
            for (let i = 0; i < walks; i++) await h.seed(`older ${i}`, points, { startedAtMs: T0 - 1, endedAtMs: T0 });
            // The older walks have no credential of their own. Each batch takes twelve seconds to send.
            h.api.put = h.server.api.put.bind(h.server.api);
            const send = h.api.points.bind(h.api);
            h.api.points = async (...args) => {
                h.steadily(12_000);
                h.advance(12);
                return send(...args);
            };
            await h.beats(150);
            expect(h.actions()).not.toContain('stop');
            expect(await h.publication()).toMatchObject({ stopping: false });
            for (let i = 0; i < walks; i++) expect(await h.trip(`older ${i}`)).toMatchObject({ endSent: true });
        });

        it('sends the older walks too while the server refuses a Stop', async () => {
            const h = await shared();
            await h.seed('older', 1200, { startedAtMs: T0 - 1, endedAtMs: T0 });
            h.api.put = h.server.api.put.bind(h.server.api);
            const send = h.api.live!.bind(h.api);
            h.api.live = async (...args) => (args[1] === 'stop' ? { status: 412 } : send(...args));
            await h.sync.stopSharing('walk');
            await h.beats(30);
            expect((await h.publication())?.stopping).toBe(true);
            expect(await h.trip('older')).toMatchObject({ endSent: true });
        });

        it('a Stop does not wait for the rest of an older walk’s long queue', async () => {
            const h = await shared();
            await h.seed('older', 5000, { startedAtMs: T0 - 1, endedAtMs: T0 });
            h.api.put = h.server.api.put.bind(h.server.api);
            const send = h.api.points.bind(h.api);
            let stop: Promise<Reply> | undefined;
            h.api.points = async (...args) => {
                stop ??= h.sync.stopSharing('walk');
                await vi.waitFor(async () => expect((await h.publication())?.stopping).toBe(true));
                return send(...args);
            };
            await h.beats(5);
            expect((await stop!).status).toBe(204);
            expect(h.actions()).toEqual(['points', 'stop']);
            expect((await h.trip('walk')).sharingEnded).toBeUndefined();
        });

        it('holds the lease that the server names after a friend request, which its receipt does not', async () => {
            const h = await shared();
            const send = h.api.live!.bind(h.api);
            h.api.live = async (...args) => {
                const reply = await send(...args);
                // The server answers the friendship and nothing else (`request` in `live_walks.rs`).
                if (args[1] === 'request') return { status: 201, body: { friendship_id: 8 } };
                if (args[1] === 'audience') reply.body!.audience = [{ id: 8, state: 'pending' }];
                return reply;
            };
            h.state.leaseMs = 30_000;
            const asked = { username: 'synthetic', operation: '00000000-0000-4000-8000-000000000001' };
            expect((await h.sync.shareWalk('walk', { ...audience, epoch: 1 }, asked)).status).toBe(201);
            h.net.lost = everything;
            await h.beats(25);
            expect(await h.publication()).toMatchObject({ epoch: 2, stopping: false });
            await h.beats(5);
            expect(await h.publication()).toMatchObject({ epoch: 2, stopping: true });
        });

        it('asks for a sign-in, and sends nothing more, when a batch that goes again finds the session gone', async () => {
            const h = await shared();
            await h.beats(10);
            await h.fix();
            h.net.lost = everything;
            await h.beats(5);
            h.net.status = 401;
            h.calls.length = 0;
            await h.beats(5);
            expect(h.actions()).toEqual(['points']);
            expect(h.sync.state.status).toBe('signin');
        });

        /** Each batch takes eight seconds, and the phone records a position every other second or so meanwhile. */
        const slowly = (h: Awaited<ReturnType<typeof source>>, during: () => void) => {
            const send = h.api.points.bind(h.api);
            let sent = 0;
            h.api.points = async (...args) => {
                h.advance(8);
                during();
                // A turn that never ends is cut off here, so that the test can say so.
                for (let i = 0; i < 3 && sent < 40; i++) {
                    const n = await h.store.queueLength('walk');
                    await h.store.queueAppend('walk', { n, point: { t: h.at(), lat: 61, lon: 10 } });
                }
                sent++;
                return send(...args);
            };
            return () => sent;
        };

        it('starts a share while the walk grows faster than it can be sent', async () => {
            const h = await source();
            await h.store.queueAppend('walk', { n: 5, point: { t: h.at(), lat: 61, lon: 10 } });
            let share: Promise<Reply> | undefined;
            const sent = slowly(h, () => void (share ??= h.sync.shareWalk('walk', audience, decision)));
            h.advance(20);
            await h.sync.tick();
            expect((await share!).status).toBe(200);
            expect(sent()).toBe(1);
        });

        it.each([false, true])('ends a turn of a walk that grows meanwhile, also at a log out (%s)', async (flush) => {
            const h = await source();
            await h.store.queueAppend('walk', { n: 5, point: { t: h.at(), lat: 61, lon: 10 } });
            const sent = slowly(h, () => {});
            h.advance(20);
            await (flush ? h.sync.flush() : h.sync.tick());
            expect(sent()).toBe(1);
            // What came meanwhile goes in the next turn.
            h.advance(20);
            await h.sync.tick();
            expect((await h.trip('walk')).nextSeq).toBe(9);
        });

        it('lets go of an older walk’s long queue for work that waits, and goes on with it afterwards', async () => {
            const h = await source();
            await h.seed('older', 5000, { startedAtMs: T0 - 1, endedAtMs: T0 });
            h.api.put = h.server.api.put.bind(h.server.api);
            let done: Promise<number> | undefined;
            const sent = slowly(h, () => void (done ??= h.sync.exclusive(async () => sent())));
            h.advance(20);
            await h.sync.tick();
            expect(await done!).toBeLessThanOrEqual(2);
            for (let i = 0; i < 40; i++) {
                h.advance(5);
                await h.sync.tick();
            }
            expect(await h.trip('older')).toMatchObject({ endSent: true });
        });

        it('renews between the batches of a long queue on a slow connection', async () => {
            const h = await shared();
            for (let i = 0; i < 1800; i++) await h.fix();
            const send = h.api.points.bind(h.api);
            // Each batch takes twelve seconds to send.
            h.api.points = async (...args) => {
                h.steadily(12_000);
                h.advance(12);
                return send(...args);
            };
            await h.beats(5);
            expect((await h.trip('walk')).nextSeq).toBe(1805);
            expect(h.actions()).toEqual(['points', 'points', 'audience', 'lease', 'points', 'points']);
        });
    });

    it('checks the persisted mode even when a tab misses the settings signal', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.hooks.storedMode = 'after';
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.advance(21);
        await it.sync.tick();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop']);
    });

    it('checks actual v1 zones again after a CSRF refresh, before dispatch and renewal', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.advance(21);
        const send = it.api.live!.bind(it.api);
        let allowed = true;
        it.api.live = async (...args) => {
            if (args[1] === 'lease') {
                it.store.zones = async () => [
                    { id: 3, lat: 60, lon: 10, radius: 400, shift: { bearing: 0, fraction: 0.5 } },
                ];
                allowed = await args[3]!();
                return { status: 0 };
            }
            return send(...args);
        };
        await it.another().tick();
        expect(allowed).toBe(false);
        expect(it.calls.at(-1)?.action).toBe('stop');
    });

    it('an unreadable zone store cannot grant or renew', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.store.zones = async () => {
            throw new Error('device unavailable');
        };
        it.advance(21);
        await it.another().tick();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop']);
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(412);
    });

    it('a damaged stored zone stops live sharing and prevents a new grant', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.store.zones = async () => [
            { id: 3, lat: Number.NaN, lon: 10, radius: 400, shift: { bearing: 0, fraction: 0.5 } },
        ];
        it.advance(21);
        await it.another().tick();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop']);
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(412);
    });

    it('never retries a GPS dispatch after a missed change of upload mode', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        let allowed = true;
        it.api.points = async (_uuid, _points, _origin, retry) => {
            it.hooks.storedMode = 'after';
            allowed = await retry!();
            return { status: 0 };
        };
        await it.sync.flush();
        expect(allowed).toBe(false);
        await it.another().tick();
        expect(it.calls.at(-1)?.action).toBe('stop');
        expect((await it.trip('walk')).nextSeq).toBe(5);
    });

    it('Stop cannot be overwritten by a delayed lease response', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        const send = it.api.live!.bind(it.api);
        let stop!: Promise<Reply>;
        it.api.live = async (...args) => {
            if (args[1] === 'lease') {
                stop = it.another().stopSharing('walk');
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
            return send(...args);
        };
        it.advance(21);
        await it.another().tick();
        expect((await stop).status).toBe(204);
        expect((await it.trip('walk')).publication).toBeUndefined();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'audience', 'lease', 'stop']);
    });

    it('sends Stop despite a failed trip write and persists the fence across reloads', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        const write = it.store.updateTrip.bind(it.store);
        it.store.updateTrip = async () => {
            throw new Error('quota');
        };
        it.state.online = false;
        expect((await it.sync.stopSharing('walk')).status).toBe(0);
        expect(it.calls.at(-1)?.action).toBe('stop');
        it.store.updateTrip = write;
        it.state.online = true;
        it.advance(21);
        await it.another().tick();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop', 'stop']);
        expect((await it.trip('walk')).publication).toBeUndefined();
    });

    it.each(['device', 'fallback'])(
        'an interrupted recording marker in %s forbids confirmation, lease and GPS',
        async (kind) => {
            const it = await source();
            await it.sync.shareWalk('walk', audience, decision);
            if (kind === 'device') await it.store.putMeta(pendingStopKey(await it.trip('walk')), it.at());
            else localStorage.setItem(stopKey('walk'), '1');
            try {
                await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
                it.advance(21);
                await it.another().tick();
                expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop']);
                expect((await it.sync.shareWalk('walk', { ...audience, epoch: 1 }, decision)).status).toBe(412);
            } finally {
                localStorage.removeItem(stopKey('walk'));
            }
        },
    );

    it('renewal after a partial withdrawal keeps the remaining audience', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.state.epoch = 2;
        const send = it.api.live!.bind(it.api);
        it.api.live = async (...args) => {
            const reply = await send(...args);
            if (reply.body) reply.body.consent_epoch = 1;
            return reply;
        };
        it.advance(21);
        await it.another().tick();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'audience', 'lease']);
        expect(it.calls.at(-1)!.body).toMatchObject({ epoch: 2 });
    });

    it('preserves the audience if a viewer is removed between inspection and renewal', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        const send = it.api.live!.bind(it.api);
        it.api.live = async (...args) => {
            const reply = await send(...args);
            if (args[1] === 'lease' && it.state.epoch === 1) {
                it.state.epoch++;
                return { status: 412 };
            }
            if (reply.body) reply.body.consent_epoch = 1;
            return reply;
        };
        it.advance(21);
        await it.another().tick();
        it.advance(5);
        await it.another().tick();
        expect(it.calls.map((c) => c.action)).not.toContain('stop');
        expect(it.calls.at(-1)!.body).toMatchObject({ epoch: 2 });
    });

    it.each(['account', 'lookup'])('localizes a live invitation refused by the %s wait', async (scope) => {
        const it = await source();
        if (scope === 'account') localStorage.setItem('turlink-wait-7', String(Date.now() + 60000));
        else await it.store.putMeta(ownerKey('live-lookup-retry', ME), it.at() + 60000);
        try {
            const reply = await it.sync.shareWalk('walk', audience, {
                username: 'peer',
                operation: crypto.randomUUID(),
            });
            expect(reply).toMatchObject({ status: 429, body: { message: 'account.error.throttled' } });
            expect(it.calls.map((c) => c.action)).toEqual(['points']);
        } finally {
            clearAccountUpdates(7);
        }
    });

    it('a throttled username lookup cannot prevent renewal or immediate Stop', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        const send = it.api.live!.bind(it.api);
        it.api.live = async (...args) =>
            args[1] === 'request' ? { status: 429, retryAfter: 3600, routeLimited: true } : send(...args);
        expect(
            (
                await it.sync.shareWalk(
                    'walk',
                    { ...audience, epoch: 1 },
                    { username: 'peer', operation: crypto.randomUUID() },
                )
            ).status,
        ).toBe(429);
        it.advance(21);
        await it.another().tick();
        expect(it.calls.at(-1)?.action).toBe('lease');
        expect((await it.sync.stopSharing('walk')).status).toBe(204);
    });

    it('never replaces the active local consent using a stale audience', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.state.uncertain = true;
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(412);
        expect((await it.sync.shareWalk('walk', { ...audience, epoch: 1, version: 'stale' }, decision)).status).toBe(
            412,
        );
        expect((await it.trip('walk')).publication?.stopping).toBe(false);
        expect(it.calls.filter((c) => c.action === 'replace')).toHaveLength(1);
    });

    it('Stop from another tab during the first range scan cancels the confirmation', async () => {
        const it = await source();
        let stop!: Promise<Reply>;
        it.hooks.gate = async () => {
            stop = it.another().stopSharing('walk');
            await new Promise((resolve) => setTimeout(resolve, 0));
            return () => false;
        };
        const result = await it.sync.shareWalk('walk', audience, decision);
        expect(result.status).toBe(412);
        expect((await stop).status).toBe(204);
        expect(it.calls.map((c) => c.action)).toEqual(['points']);
        expect((await it.trip('walk')).publication).toBeUndefined();
        it.hooks.gate = undefined;
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(200);
    });

    it('a queued confirmation cannot outlive a completed Stop in another tab', async () => {
        const it = await source();
        let release!: () => void;
        const block = it.sync.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        await vi.waitFor(() => expect(release).toBeDefined());
        const queued = it.sync.shareWalk('walk', audience, decision);
        const stop = it.another().stopSharing('walk');
        await new Promise((resolve) => setTimeout(resolve, 0));
        release();
        await block;
        expect((await stop).status).toBe(204);
        expect((await queued).status).toBe(412);
        expect(it.calls.map((c) => c.action)).toEqual(['points']);
    });

    it.each([undefined, 7])(
        'restores only the previous upload uncertainty after the last point is rejected (%s)',
        async (prior) => {
            const it = await source();
            await it.sync.shareWalk('walk', audience, decision);
            await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
            if (prior) {
                await it.store.updateTrip('walk', { maybeSentTo: prior });
                // Neither the rejected retry nor a lost checkpoint can settle the original upload.
                it.server.refuse({ status: 0 }, 'put');
            }
            it.hooks.refuse = () => ({ status: 422, body: { errors: { 'points.0.lat': ['bad'] } } });
            await it.sync.flush();
            expect((await it.trip('walk')).maybeSentTo).toBe(prior);
            it.advance(21);
            await it.sync.tick();
            expect(it.calls.at(-1)?.action).toBe(prior ? 'points' : 'lease');
        },
    );

    it.each([0, 429])(
        'retries pending Stop during GPS network backoff but honours account throttle (%s)',
        async (status) => {
            const it = await source();
            await it.sync.shareWalk('walk', audience, decision);
            await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
            it.hooks.refuse = () => ({ status, retryAfter: 30 });
            await it.sync.flush();
            it.state.online = false;
            expect((await it.sync.stopSharing('walk')).status).toBe(status);
            it.state.online = true;
            it.advance(2);
            await it.sync.tick();
            expect(it.calls.filter((c) => c.action === 'stop')).toHaveLength(status === 0 ? 2 : 0);
            expect((await it.trip('walk')).publication?.stopping).toBe(status === 0 ? undefined : true);
            expect((await it.trip('walk')).nextSeq).toBe(5);
        },
    );

    it('an account throttle received after switching to Never still defers withdrawal', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.hooks.refuse = () => {
            it.mode('never');
            return { status: 429, retryAfter: 75 };
        };
        await it.sync.flush();
        expect((await it.another().stopSharing('walk')).status).toBe(429);
        expect(it.calls.map((call) => call.action)).toEqual(['points', 'replace', 'points']);
    });

    it('stops an ended publication while the GPS retry is still waiting', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.hooks.refuse = () => ({ status: 0 });
        await it.sync.flush();
        await it.store.updateTrip('walk', { running: false, endedAtMs: it.at() });
        await it.sync.tick();
        expect(it.calls.at(-1)?.action).toBe('stop');
        expect((await it.trip('walk')).publication).toBeUndefined();
    });

    it('refuses a confirmation if a zone disappeared while it waited for the upload lock', async () => {
        const it = await source();
        await it.store.putZone({ id: 1, lat: 60, lon: 10, radius: 200, shift: { bearing: 0, fraction: 0.5 } });
        let release!: () => void;
        const held = it.sync.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        await vi.waitFor(() => expect(release).toBeDefined());
        const result = it.sync.shareWalk('walk', audience, decision);
        await it.store.deleteZone(1);
        release();
        await held;
        expect((await result).status).toBe(412);
        expect(it.calls.map((call) => call.action)).toEqual(['points']);
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(200);
    });

    it.each(['zone', 'mode'])(
        'refuses to carry previous viewers into an offer after a missed %s edit',
        async (kind) => {
            const it = await source();
            const zone = { id: 1, lat: 60, lon: 10, radius: 300, shift: { bearing: 0, fraction: 0.5 } };
            await it.store.putZone(zone);
            await it.sync.shareWalk('walk', audience, decision);
            if (kind === 'zone') await it.store.deleteZone(1);
            else await it.store.putMeta('upload-decision', { mode: 'live', version: 'returned' });
            const offered = await it.sync.shareWalk(
                'walk',
                { ...audience, epoch: 1 },
                { username: 'peer', operation: crypto.randomUUID() },
            );
            expect(offered.status).toBe(412);
            expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop']);
            expect((await it.trip('walk')).publication).toBeUndefined();
        },
    );
    it('a durable discard with failed local deletion forbids a renewal or a fresh grant', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await queueDiscard(it.store, ME, 'walk');
        it.advance(21);
        await it.another().zonesChanged();
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace', 'stop']);
        expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(412);
    });
    it('rechecks Never on a finish retry and leaves the walk queued', async () => {
        const it = await source();
        await it.store.updateTrip('walk', { running: false, typedName: 'Synthetic', endedAtMs: it.at() });
        let resend = true;
        it.api.end = async (_uuid, _body, retry) => {
            await it.store.putMeta('upload-decision', { mode: 'never', version: 'new' });
            resend = (await retry?.()) ?? true;
            return { status: resend ? 200 : 0 };
        };
        await it.sync.flush();
        expect(resend).toBe(false);
        expect((await it.trip('walk')).endSent).toBe(false);
    });

    it('keeps Retry-After for withdrawal even if the cooldown cannot be stored', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.store.putMeta = async () => {
            throw new Error('read-only');
        };
        const stop = vi.fn(async () => ({ status: 429, retryAfter: 90 }));
        it.api.live = stop;
        expect(await it.sync.stopSharing('walk')).toMatchObject({ status: 429, retryAfter: 90 });
        it.advance(30);
        await it.sync.flush();
        expect(await it.sync.stopSharing('walk')).toMatchObject({ status: 429, retryAfter: 60 });
        expect(stop).toHaveBeenCalledOnce();
        it.advance(61);
        await it.sync.stopSharing('walk');
        expect(stop).toHaveBeenCalledTimes(2);
    });

    it.each([undefined, 6])('restores only prior uncertainty %s on cancelled CSRF resend', async (prior) => {
        const it = await source();
        await it.store.updateTrip('walk', { maybeSentTo: prior });
        for (const n of [5, 6]) await it.store.queueAppend('walk', { n, point: { t: it.at(), lat: 61, lon: 10 } });
        it.api.points = async () => ({ status: 0, retryCancelled: true });
        await it.sync.flush();
        expect((await it.trip('walk')).maybeSentTo).toBe(prior);
        if (prior !== undefined) return;
        it.hooks.gate =
            async () =>
            ({ lat }) =>
                lat === 61;
        await it.sync.flush();
        expect((await it.trip('walk')).device?.confirmed).toBe(5);
        expect(await it.store.queueLength('walk')).toBe(5);
    });

    it.each([undefined, { id: 8, state: 'accepted' }, { id: 7, state: 'pending' }])(
        'keeps the prior withdrawal guard for unreadable or mismatched replacement %j',
        async (row) => {
            const it = await source();
            await it.sync.shareWalk('walk', audience, decision);
            const send = it.api.live!.bind(it.api);
            it.api.live = async (...args) => {
                const result = await send(...args);
                if (args[1] === 'replace')
                    result.body = row ? { ...result.body, consent_epoch: 2, audience: [row] } : undefined;
                return result;
            };
            expect((await it.sync.shareWalk('walk', { ...audience, epoch: 1 }, decision)).status).toBe(412);
            expect((await it.trip('walk')).publication).toMatchObject({ epoch: 2, priorEpoch: 1, stopping: true });
            await it.sync.flush();
            expect(it.calls.at(-1)).toMatchObject({
                action: 'stop',
                body: { epoch: 2, confirmation: expect.any(String) },
            });
        },
    );

    it('renews the same walk during a definitive points-route cooldown', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.hooks.refuse = () => ({ status: 429, routeLimited: true, retryAfter: 90 });
        await it.sync.flush();
        expect(it.sync.state.retryAtMs).toBe(it.at() + 90000);
        it.advance(21);
        await it.sync.tick();
        expect(it.calls.map((call) => call.action)).toEqual(['points', 'replace', 'points', 'audience', 'lease']);
        expect((await it.trip('walk')).maybeSentTo).toBeUndefined();
        expect((await it.trip('walk')).nextSeq).toBe(5);
    });

    it.each(['lease', 'stop'])('reaches a later walk’s %s during an older walk’s points cooldown', async (action) => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.seed('older', 1, { running: true, startedAtMs: T0 - 1000 });
        if (action === 'stop') {
            it.state.online = false;
            await it.sync.stopSharing('walk');
            it.state.online = true;
        }
        it.calls.length = 0;
        it.hooks.refuse = () => ({ status: 429, routeLimited: true, retryAfter: 90 });
        if (action === 'stop') it.advance(21);
        await it.sync.flush();
        expect(it.calls.filter((call) => call.action === action)).toHaveLength(action === 'stop' ? 1 : 0);
        it.hooks.refuse = null;
        it.advance(21);
        await it.sync.tick();
        await it.sync.flush();
        expect(it.calls.filter((call) => call.action === action)).toHaveLength(1);
        expect(it.calls.filter((call) => call.action === 'points')).toHaveLength(1);
        expect((await it.trip('older')).nextSeq).toBe(0);
        expect(it.sync.state.retryAtMs).toBe(it.at() + 69000);
    });

    it('renews a paused walk while a different GPS route is throttled', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.seed('other', 1, { running: true });
        it.server.refuse({ status: 429, routeLimited: true, retryAfter: 90 }, 'put');
        await it.sync.flush();
        expect(it.sync.state.retryAtMs).toBe(it.at() + 90000);
        it.advance(21);
        await it.sync.tick();
        expect(it.calls.at(-1)?.action).toBe('lease');
    });
    it.each([undefined, 6])('blocks a new GPS upload without changing older uncertainty (%s)', async (prior) => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        await it.store.updateTrip('walk', { maybeSentTo: prior });
        localStorage.setItem('turlink-wait-7', String(Date.now() + 15000));
        try {
            await it.sync.flush();
            expect(it.calls.map((c) => c.action)).toEqual(['points', 'replace']);
            expect((await it.trip('walk')).maybeSentTo).toBe(prior);
            expect((await it.trip('walk')).nextSeq).toBe(5);
            expect(it.sync.state.status).toBe('waiting');
        } finally {
            clearAccountUpdates(7);
        }
    });
    it('applies another tab’s shared account cooldown to owner publication requests', async () => {
        const it = await source();
        localStorage.setItem('turlink-wait-7', String(Date.now() + 15000));
        try {
            expect((await it.sync.audience('walk')).status).toBe(429);
            expect((await it.sync.shareWalk('walk', audience, decision)).status).toBe(429);
            expect(it.calls.map((call) => call.action)).toEqual(['points']);
        } finally {
            clearAccountUpdates(7);
        }
    });
    it('a publication account cooldown also blocks ordinary GPS across tabs and forced rounds', async () => {
        const it = await source();
        it.api.live = async () => ({ status: 429, retryAfter: 75 });
        expect((await it.sync.audience('walk')).status).toBe(429);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        await it.another().flush();
        expect((await it.trip('walk')).nextSeq).toBe(5);
        it.advance(76);
        await it.sync.flush();
        expect((await it.trip('walk')).nextSeq).toBe(6);
    });

    it('honours a lease account throttle before the next walk in the same round', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.seed('other', 1, { running: true, startedAtMs: it.at() });
        it.advance(21);
        const send = it.api.live!.bind(it.api);
        it.api.live = async (...args) => (args[1] === 'lease' ? { status: 429, retryAfter: 60 } : send(...args));
        await it.sync.flush();
        expect((await it.trip('other')).nextSeq).toBe(0);
    });

    it('requires a successful device write before issuing another lease', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.store.updateTrip = async () => {
            throw new Error('full');
        };
        it.advance(21);
        await it.another().tick();
        expect(it.calls.map((c) => c.action)).not.toContain('lease');
        expect(it.calls.at(-1)?.action).toBe('stop');
    });

    it('a points-only throttle does not defer Stop', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.hooks.refuse = () => ({ status: 429, retryAfter: 60, routeLimited: true });
        await it.sync.flush();
        expect((await it.sync.stopSharing('walk')).status).toBe(204);
        expect(it.calls.at(-1)?.action).toBe('stop');
    });

    it('reconnecting sends ordinary GPS immediately after repeated unsuccessful withdrawals', async () => {
        const it = await source();
        await it.sync.shareWalk('walk', audience, decision);
        it.state.online = false;
        await it.sync.stopSharing('walk');
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        it.advance(21);
        for (let i = 0; i < 7; i++) await it.sync.tick();
        it.state.online = true;
        await it.sync.tick();
        expect(it.calls.slice(-2).map((c) => c.action)).toEqual(['stop', 'points']);
        expect((await it.trip('walk')).nextSeq).toBe(6);
    });

    it('reuses the offer operation on a retry but does not publish a withdrawn receipt', async () => {
        const it = await source();
        const offer = { username: 'peer', operation: crypto.randomUUID() };
        const send = it.api.live!.bind(it.api);
        const confirmations: unknown[] = [];
        it.api.live = async (...args) => {
            if (args[1] === 'request') {
                confirmations.push((args[2] as { confirmation: string }).confirmation);
                if (confirmations.length === 1) {
                    it.state.epoch = 1;
                    return { status: 0 }; // Committed, then the response was lost.
                }
                return { status: 201, body: { friendship_id: 12 } };
            }
            if (args[1] === 'audience')
                return { status: 200, body: { ...audience, epoch: 2, consent_epoch: 1, active: false, audience: [] } };
            return send(...args);
        };
        expect((await it.sync.shareWalk('walk', audience, offer)).status).toBe(0);
        expect((await it.sync.stopSharing('walk')).status).toBe(204);
        expect((await it.sync.shareWalk('walk', audience, offer)).status).toBe(412);
        expect(confirmations).toEqual([offer.operation, offer.operation]);
        expect((await it.trip('walk')).publication).toBeUndefined();
    });

    it('confirms an offer only after the current audience includes its exact friendship', async () => {
        const it = await source();
        const offer = { username: 'peer', operation: crypto.randomUUID() };
        const send = it.api.live!.bind(it.api);
        it.api.live = async (...args) => {
            const result = await send(...args);
            if (args[1] === 'request') return { status: 201, body: { friendship_id: 12 } };
            if (args[1] === 'audience')
                return {
                    status: 200,
                    body: { ...result.body, consent_epoch: 1, audience: [{ id: 12, state: 'pending' }] },
                };
            return result;
        };
        expect((await it.sync.shareWalk('walk', audience, offer)).status).toBe(201);
        expect(it.calls.map((c) => c.action)).toEqual(['points', 'request', 'audience']);
        expect((await it.trip('walk')).publication).toMatchObject({
            epoch: 1,
            stopping: false,
            confirmation: offer.operation,
        });
    });

    it.each(['missing receipt', 'declined with another viewer'])(
        'keeps the attempted offer fenced after 201 and %s',
        async (cause) => {
            const it = await source();
            const previous = cause.startsWith('declined');
            if (previous) await it.sync.shareWalk('walk', audience, decision);
            const attempt = it.state.epoch + 1;
            const send = it.api.live!.bind(it.api);
            const offer = { username: 'peer', operation: crypto.randomUUID() };
            it.api.live = async (...args) => {
                const result = await send(...args);
                if (args[1] === 'request')
                    return previous ? { status: 201, body: { friendship_id: 12 } } : { status: 201 };
                if (args[1] === 'audience' && it.state.epoch === attempt)
                    return {
                        status: 200,
                        body: { ...result.body, consent_epoch: attempt, audience: [{ id: previous ? 7 : 12 }] },
                    };
                return result;
            };
            expect((await it.sync.shareWalk('walk', { ...audience, epoch: attempt - 1 }, offer)).status).toBe(412);
            expect((await it.trip('walk')).publication).toMatchObject({
                stopping: true,
                preparing: false,
                epoch: attempt,
                confirmation: offer.operation,
            });
            expect((await it.sync.stopSharing('walk')).status).toBe(204);
            expect(it.calls.at(-1)).toMatchObject({
                action: 'stop',
                body: { epoch: attempt, confirmation: offer.operation },
            });
            expect((await it.trip('walk')).publication).toBeUndefined();
        },
    );

    it('recovers an interrupted withdrawal before first publication without suppressing ordinary GPS', async () => {
        const it = await source();
        await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
        localStorage.setItem(stopKey('walk') + ':sharing', '1');
        try {
            it.advance(21);
            await it.another().tick();
            expect((await it.trip('walk')).nextSeq).toBe(6);
            expect(localStorage.getItem(stopKey('walk') + ':sharing')).toBeNull();
        } finally {
            localStorage.removeItem(stopKey('walk') + ':sharing');
        }
    });

    it('returns the inspected audience when the same predicted epoch has a competing nonce', async () => {
        const it = await source();
        it.state.uncertain = true;
        await it.sync.shareWalk('walk', audience, decision);
        const replacement = { ...audience, epoch: 1, consent_epoch: 1, active: true, audience: [{ id: 7 }] };
        it.api.live = async (_, action) =>
            action === 'audience' ? { status: 200, body: replacement } : { status: 412 };
        expect(await it.sync.stopSharing('walk')).toMatchObject({ status: 412, body: replacement });
        expect((await it.trip('walk')).publication?.stopping).toBe(true);
    });

    it.each([
        [0, false],
        [429, false],
        [429, true],
    ] as const)(
        'retries erased Stops independently of ordinary backoff (%s, route limited %s)',
        async (status, routeLimited) => {
            const it = await source();
            await it.sync.shareWalk('walk', audience, decision);
            await it.store.queueAppend('walk', { n: 5, point: { t: it.at(), lat: 61, lon: 10 } });
            it.hooks.refuse = () => ({ status, routeLimited, retryAfter: 300 });
            await it.sync.flush();
            it.state.online = false;
            await it.sync.stopSharing('walk');
            await it.store.removeAll();
            it.state.online = true;
            it.advance(2);
            await it.sync.tick();
            const held = status === 429 && !routeLimited;
            expect(it.calls.filter((c) => c.action === 'stop')).toHaveLength(held ? 0 : 2);
            expect((await retainedStops(it.store, ME))?.has('walk') ?? false).toBe(held);
        },
    );

    it('does not drop an erased Stop on a wall jump until a full monotonic horizon has elapsed', async () => {
        vi.useFakeTimers();
        try {
            const it = setup();
            const target = { generation: 'old', epoch: 1, withdrawalUntil: Date.now() + 120000 };
            await it.store.putMeta(ownerKey('discards:stops', ME), new Map([['erased', target]]));
            const live = vi.fn(async () => ({ status: 0 }));
            it.api.live = live;
            vi.setSystemTime(Date.now() + 300000);
            await it.sync.tick();
            expect(live).toHaveBeenCalledOnce();
            expect((await retainedStops(it.store, ME))?.has('erased')).toBe(true);
            await vi.advanceTimersByTimeAsync(120000);
            await it.sync.tick();
            expect(await retainedStops(it.store, ME)).toBeUndefined();
        } finally {
            vi.useRealTimers();
        }
    });

    it('isolates failed Stop settlement, preserving per-target retry pacing and independent work', async () => {
        const it = setup();
        const target = { generation: 'old', epoch: 1, withdrawalUntil: null };
        const key = ownerKey('discards:stops', ME);
        await it.store.putMeta(key, new Map([['erased', target]]));
        it.store.settleStop = vi.fn(async () => {
            throw new Error('read only');
        });
        const stop = vi.fn();
        it.api.live = async (_, action, body) => {
            if (action === 'stop') {
                stop(body);
                return { status: 412 };
            }
            return { status: 200, body: { generation: 'new', epoch: 2, audience: [{ id: 7 }] } };
        };
        await it.seed('upload', 1);
        await queueDiscard(it.store, ME, 'delete');
        for (let i = 0; i < 12; i++) {
            it.advance(5);
            await it.sync.tick();
        }
        expect(stop).toHaveBeenCalledOnce();
        expect((await it.trip('upload')).endSent).toBe(true);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
        expect((await retainedStops(it.store, ME))?.get('erased')).toEqual(target);
        it.signInAs(accountOwner(8));
        await it.sync.tick();
        it.signInAs(ME);
        await it.sync.tick();
        expect(stop).toHaveBeenCalledOnce();
        await it.store.putMeta(key, new Map([['erased', { ...target, generation: 'other' }]]));
        await it.sync.tick();
        expect(stop).toHaveBeenCalledTimes(2);
        expect(stop).toHaveBeenLastCalledWith({ generation: 'other', epoch: 1 });
    });

    it.each(['flush', 'tick'] as const)(
        'keeps the points throttle with its owner across switches during %s',
        async (run) => {
            const it = setup();
            const other = accountOwner(8);
            await it.seed('a', 1);
            await it.seed('b', 1, { owner: other });
            it.hooks.refuse = () => ({ status: 429, retryAfter: 90, routeLimited: true });
            await it.sync.tick();
            it.hooks.refuse = null;
            it.signInAs(other);
            await it.sync[run]();
            expect((await it.trip('b')).nextSeq).toBe(1);
            it.signInAs(ME);
            await it.sync.flush();
            expect((await it.trip('a')).nextSeq).toBe(0);
            it.advance(90);
            await it.sync.flush();
            expect((await it.trip('a')).nextSeq).toBe(1);
        },
    );

    it.each(['device', 'failed write'])(
        'shares only the same owner’s points wait across sync instances (%s)',
        async (stage) => {
            const it = setup({ lock: sharedLock() });
            await it.seed('a', 1);
            const other = accountOwner(8);
            await it.seed('b', 1, { owner: other });
            it.hooks.refuse = () => {
                if (stage === 'failed write') vi.spyOn(it.store, 'putMeta').mockRejectedValueOnce(new Error('full'));
                return { status: 429, routeLimited: true, retryAfter: 90 };
            };
            await it.sync.flush();
            it.hooks.refuse = null;
            const next = it.another();
            it.signInAs(other);
            await next.flush();
            expect((await it.trip('b')).nextSeq).toBe(1);
            it.signInAs(ME);
            it.advance(89);
            await next.flush();
            expect((await it.trip('a')).nextSeq).toBe(0);
            expect(next.state.retryAtMs).toBe(it.at() + 1000);
            it.advance(1);
            await next.flush();
            expect((await it.trip('a')).nextSeq).toBe(1);
        },
    );

    it.each(['switch', 'failed write'])('retains the captured GPS wait even during an in-flight %s', async (stage) => {
        const it = setup();
        await it.seed('a', 1);
        const other = accountOwner(8);
        await it.seed('b', 1, { owner: other });
        it.hooks.refuse = () => {
            if (stage === 'failed write') vi.spyOn(it.store, 'updateTrip').mockRejectedValueOnce(new Error('full'));
            it.signInAs(other);
            return { status: 429, retryAfter: 90, routeLimited: true };
        };
        await it.sync.flush();
        it.hooks.refuse = null;
        await it.sync.flush();
        expect((await it.trip('b')).nextSeq).toBe(1);
        it.signInAs(ME);
        await it.sync.flush();
        expect((await it.trip('a')).nextSeq).toBe(0);
        it.advance(90);
        await it.sync.flush();
        expect((await it.trip('a')).nextSeq).toBe(1);
    });

    describe('a throttle that arrives after its account was deleted', () => {
        // The page still shows the account: `removeOwner` ends before the viewer is replaced.
        it.each([
            [true, 'a write'],
            [true, 'a failed write'],
            [false, 'a write'],
            [false, 'a failed write'],
        ])('leaves no wait behind (route limited %s, %s)', async (routeLimited, write) => {
            const it = setup();
            await it.seed('a', 1);
            it.hooks.beforePoints = () => it.store.removeOwner(ME);
            it.hooks.refuse = () => {
                if (write === 'a failed write') vi.spyOn(it.store, 'putMeta').mockRejectedValueOnce(new Error('full'));
                return { status: 429, retryAfter: 90, routeLimited };
            };
            await it.sync.tick();
            for (const name of ['points-retry', 'live-retry'])
                expect(await cooldown(it.store, ownerKey(name, ME))).toBe(0);
        });

        it.each([true, false])('leaves none from a sharing request either (route limited %s)', async (routeLimited) => {
            const it = await source();
            it.api.live = async () => {
                await it.store.removeOwner(ME);
                return { status: 429, retryAfter: 90, routeLimited };
            };
            await it.sync.audience('walk');
            for (const name of ['live-lookup-retry', 'live-retry'])
                expect(await cooldown(it.store, ownerKey(name, ME))).toBe(0);
        });

        it('still keeps a wait of a round that began after it', async () => {
            const it = setup();
            await it.store.removeOwner(ME);
            await it.seed('a', 1);
            it.hooks.refuse = () => ({ status: 429, retryAfter: 90, routeLimited: true });
            await it.sync.tick();
            expect(await cooldown(it.store, ownerKey('points-retry', ME))).toBe(it.at() + 90_000);
        });
    });

    it('sends a discarded live walk’s DELETE on the next beat during a points-only wait', async () => {
        const it = setup();
        await it.seed('a', 1);
        it.hooks.refuse = () => ({ status: 429, retryAfter: 90, routeLimited: true });
        await it.sync.tick();
        it.hooks.refuse = null;
        await queueDiscard(it.store, ME, 'discarded', undefined, null);
        await it.sync.tick();
        expect(it.server.kinds()).toEqual(['put', 'remove']);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
        expect((await it.trip('a')).nextSeq).toBe(0);
    });

    it('keeps a longer points throttle independent of a shorter account wait on erased Stop', async () => {
        const it = setup();
        await it.seed('upload', 1);
        it.hooks.refuse = () => ({ status: 429, retryAfter: 300, routeLimited: true });
        await it.sync.tick();
        it.hooks.refuse = null;
        await it.store.putMeta(
            ownerKey('discards:stops', ME),
            new Map([['erased', { generation: 'old', epoch: 1, withdrawalUntil: null }]]),
        );
        const live = vi
            .fn(async (): Promise<Reply> => ({ status: 204 }))
            .mockResolvedValueOnce({ status: 429, retryAfter: 10 });
        it.api.live = live;
        it.advance(1);
        await it.sync.tick();
        it.advance(11);
        await it.sync.tick();
        expect(live).toHaveBeenCalledTimes(2);
        expect((await it.trip('upload')).nextSeq).toBe(0);
        await it.sync.flush();
        expect((await it.trip('upload')).nextSeq).toBe(0);
        it.advance(288);
        await it.sync.tick();
        expect((await it.trip('upload')).endSent).toBe(true);
    });

    it('backs off an unresolved erased Stop across reload without targeting replacement consent', async () => {
        const it = await source();
        const target = { generation: 'old', epoch: 1, withdrawalUntil: null };
        await it.store.putMeta(ownerKey('discards:stops', ME), new Map([['erased', target]]));
        const stop = vi.fn();
        it.api.live = async (_, action, body) => {
            if (action === 'audience')
                return { status: 200, body: { generation: 'old', epoch: 2, consent_epoch: 2, audience: [{ id: 3 }] } };
            if (action === 'stop') stop(body);
            return { status: 412 };
        };
        for (let i = 0; i < 12; i++) {
            it.advance(5);
            await it.another().tick();
        }
        expect(stop.mock.calls).toEqual([[{ generation: 'old', epoch: 1 }]]);
        expect((await retainedStops(it.store, ME))?.get('erased')).toMatchObject(target);
        it.advance(300);
        await it.another().tick();
        expect(stop).toHaveBeenCalledTimes(2);
        expect(stop).toHaveBeenLastCalledWith({ generation: 'old', epoch: 1 });
    });

    it('bounds a stalled publication import under the lock and discards its late completion', async () => {
        const original = await vi.importActual<typeof import('../../resources/js/record/publication')>(
            '../../resources/js/record/publication',
        );
        let release!: () => void;
        const waiting = new Promise<typeof original>((done) => (release = () => done(original)));
        const load = vi.fn(() => waiting);
        vi.doMock('../../resources/js/record/publication', load);
        vi.useFakeTimers();
        try {
            const it = setup({ lock: sharedLock() });
            const live = vi.fn(async () => ({ status: 204 }));
            it.api.live = live;
            const target = { generation: 'old', epoch: 1, withdrawalUntil: null };
            await it.store.putMeta(ownerKey('discards:stops', ME), new Map([['erased', target]]));
            await queueDiscard(it.store, ME, 'delete');
            await it.seed('legacy', 2);
            await it.seed('ordinary', 3, { running: true });
            it.clock(30);
            const finished = vi.fn();
            const sending = it.sync.tick().then(finished);
            await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
            await vi.advanceTimersByTimeAsync(5000);
            expect(finished).toHaveBeenCalledOnce();
            release();
            await sending;
            await vi.advanceTimersByTimeAsync(1);
            expect(live).not.toHaveBeenCalled();
            expect((await retainedStops(it.store, ME))?.has('erased')).toBe(true);
            expect(await pendingDiscards(it.store, ME)).toEqual([]);
            expect((await it.trip('legacy')).endSent).toBe(true);
            expect((await it.trip('ordinary')).nextSeq).toBe(3);
        } finally {
            release();
            vi.useRealTimers();
            vi.doUnmock('../../resources/js/record/publication');
        }
    });

    it('waits for the recorder credential on the first one-walk PUT, but still uploads a saved walk', async () => {
        const h = setup({ lock: sharedLock(), mode: 'never', confirmed: () => true });
        h.api.live = async () => ({ status: 0 });
        for (const uuid of ['walking', 'saved']) {
            await h.seed(uuid, 2, {
                running: uuid === 'walking',
                uploadOnce: { owner: ME, uuid, mode: 'never', fence: uploadFence()! },
            });
        }
        vi.doMock('../../resources/js/record/publication', () => {
            throw new Error('chunk unavailable');
        });
        try {
            await h.sync.tick();
            expect((await h.trip('saved')).endSent).toBe(true);
            expect(h.server.calls.every((call) => call.uuid === 'saved')).toBe(true);
            expect((await h.trip('walking')).putSent).toBeUndefined();
        } finally {
            vi.doUnmock('../../resources/js/record/publication');
        }
        await h.another().tick();
        const put = h.server.calls.find((call) => call.uuid === 'walking' && call.kind === 'put');
        expect(put?.body).toMatchObject({ live_secret: expect.any(String) });
    });

    it('keeps legacy and ordinary GPS working when the optional publication chunk fails', async () => {
        vi.doMock('../../resources/js/record/publication', () => {
            throw new Error('chunk unavailable');
        });
        try {
            const it = setup({ lock: sharedLock() });
            it.api.live = async () => ({ status: 0 });
            await it.seed('legacy', 2, { created: false });
            await it.seed('ordinary', 3, { running: true });
            await queueDiscard(it.store, ME, 'delete');
            const target = { generation: 'old', epoch: 1, withdrawalUntil: null };
            await it.store.putMeta(ownerKey('discards:stops', ME), new Map([['erased', target]]));
            it.clock(30);
            await it.sync.tick();
            expect((await retainedStops(it.store, ME))?.get('erased')).toEqual(target);
            expect(await pendingDiscards(it.store, ME)).toEqual([]);
            expect((await it.trip('legacy')).endSent).toBe(true);
            expect((await it.trip('ordinary')).nextSeq).toBe(3);
            expect((await it.trip('ordinary')).device).toBeUndefined();
        } finally {
            vi.doUnmock('../../resources/js/record/publication');
        }
    });
});
