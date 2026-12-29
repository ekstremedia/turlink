// Saving a cut (`record/trim-save.ts`) and how this device's copy follows the server's summary of a sent walk (`followCut`,
// `record/library.ts`): which originals stay when an end has moved, and that a walk nobody cut is never marked. Made up.
import { describe, expect, it } from 'vite-plus/test';
import { LAST_LIST, refreshTrips, type AccountApi } from '../../resources/js/record/library';
import { memoryStore, ownerKey } from '../../resources/js/record/store';
import type { Reply } from '../../resources/js/record/sync';
import { uncut } from '../../resources/js/record/tracks';
import { followServer, readTrack, saveCut, type TrimApi, type TrimDeps } from '../../resources/js/record/trim-save';
import { accountOwner, type Zone } from '../../resources/js/record/types';
import { T0, fixAt, haversine, tripRecord } from './record-support';

const OWNER = accountOwner(7);
/**
 * Twelve originals, 100 m and 10 s apart. 3 and 4 lie in a hidden zone and were never sent, so the server has ten points and
 * a fix's number is not its point's `seq`; a break stands before 8.
 */
const ORIGINALS = Array.from({ length: 12 }, (_, n) => ({
    n,
    ...fixAt(n * 10, n * 100),
    hidden: n === 3 || n === 4,
    gap: n === 8,
}));
const SENT = ORIGINALS.filter((fix) => !fix.hidden);
/** Cuts the fix it stands on and the next one: its circle is 143 m wide, 33 m beyond that fix. */
const zoneAt = (metres: number, bearing: number): Zone => ({
    id: metres,
    ...fixAt(0, metres),
    radius: 110,
    shift: { bearing, fraction: 0.3 },
});

/** A server that holds the points `from` to `to` of `points`, and answers `POST trim` with `status`. */
function server(points = SENT) {
    const held = { first: 0, last: points.length - 1, status: 200, asked: [] as unknown[] };
    const summary = () => ({
        uuid: 'w1',
        name: 'Morgentur',
        access: 'owner',
        started_at_ms: points[held.first]!.t,
        ended_at_ms: points[held.last]!.t,
        totals: { distance_m: (held.last - held.first) * 100, ascent_m: 4, duration_s: (held.last - held.first) * 10 },
    });
    const cut = (from: number | null, to: number | null) => {
        held.first = Math.max(held.first, from ?? 0);
        held.last = Math.min(held.last, to ?? held.last);
    };
    const api: TrimApi = {
        async trimTrack(): Promise<Reply> {
            const kept = points.slice(held.first, held.last + 1);
            return {
                status: held.status === 404 ? 404 : 200,
                body: {
                    trip: summary(),
                    track: {
                        t: kept.map((fix) => fix.t),
                        lat: kept.map((fix) => fix.lat),
                        lon: kept.map((fix) => fix.lon),
                        ele: kept.map(() => null),
                        speed: kept.map(() => 1.2),
                        seq: kept.map((_, i) => held.first + i),
                        starts: [0],
                    },
                },
            };
        },
        async trim(_uuid, ends): Promise<Reply> {
            held.asked.push(ends);
            if (held.status !== 200) return { status: held.status };
            cut(ends.from_seq, ends.to_seq);
            return { status: 200, body: { trip: summary() } };
        },
    };
    return { held, api, summary, cut };
}

async function setup({ extra = {} as Partial<ReturnType<typeof tripRecord>>, points = SENT } = {}) {
    const store = memoryStore();
    // Record was pressed before the first fix, and Stop after the last: neither time is the server's.
    const times = { startedAtMs: T0 - 5_000, endedAtMs: T0 + 115_000 };
    await store.putTrip(tripRecord('w1', OWNER, { nextN: 12, created: true, endSent: true, ...times, ...extra }));
    for (const fix of ORIGINALS) await store.appendFix('w1', fix);
    const made = server(points);
    const deps: TrimDeps = { store, api: made.api, owner: () => OWNER, ruler: async () => haversine };
    const track = () => readTrack(deps, 'w1').then((read) => read!);
    const kept = async () => {
        const trip = (await store.trip('w1'))!;
        return uncut(await store.fixes('w1'), trip.cut)
            .filter((fix) => !fix.hidden)
            .map((fix) => fix.n);
    };
    const marked = async () => (await store.trip('w1'))!.cut;
    return { store, deps, track, kept, marked, ...made };
}

describe('saving a cut', () => {
    it('marks the originals that stand at the server’s kept points, past hidden fixes, with its numbers', async () => {
        const { deps, held, store, track, kept, marked } = await setup();
        // Server points 3 and 7 are the originals 5 and 9.
        expect(await saveCut(deps, 'w1', await track(), 3, 7)).toBe('saved');
        expect(held.asked).toEqual([{ from_seq: 3, to_seq: 7 }]);
        expect(await marked()).toEqual({
            fromN: 5,
            toN: 9,
            startedAtMs: T0 + 50_000,
            endedAtMs: T0 + 90_000,
            distanceM: 400,
            ascentM: 4,
            durationS: 40,
        });
        expect(await kept()).toEqual([5, 6, 7, 8, 9]);
        expect(await store.fixes('w1')).toHaveLength(12);
    });

    it('marks only the end that moved, and a second cut adds to it', async () => {
        const { deps, held, track, kept, marked } = await setup();
        await saveCut(deps, 'w1', await track(), null, 8);
        expect(held.asked).toEqual([{ from_seq: null, to_seq: 8 }]);
        expect(await marked()).toMatchObject({ toN: 10 });
        expect((await marked())!.fromN).toBeUndefined();
        // The second look is at the shorter track: its own third point is `seq` 2.
        await saveCut(deps, 'w1', await track(), 2, null);
        expect(await kept()).toEqual([2, 5, 6, 7, 8, 9, 10]);
    });

    it('sends nothing for a walk with points still waiting, one still recorded or another account’s', async () => {
        for (const extra of [{ endSent: false }, { running: true }, { owner: accountOwner(8) }]) {
            const { deps, held, track } = await setup({ extra });
            expect(await saveCut(deps, 'w1', await track(), 3, null)).toBe('refused');
            expect(held.asked).toEqual([]);
        }
    });

    it('marks nothing on a refusal or a lost answer', async () => {
        for (const [status, outcome] of [
            [422, 'refused'],
            [429, 'refused'],
            [500, 'unknown'],
            [0, 'unknown'],
        ] as const) {
            const { deps, held, track, marked } = await setup();
            const read = await track();
            held.status = status;
            expect(await saveCut(deps, 'w1', read, 3, null), `${status}`).toBe(outcome);
            expect(await marked(), `${status}`).toBeUndefined();
        }
        const { deps, held } = await setup();
        held.status = 404;
        expect(await readTrack(deps, 'w1')).toBeNull();
    });
});

describe('a walk cut elsewhere', () => {
    it('is marked from the server’s summary, and an older summary takes nothing back', async () => {
        const { deps, summary, cut, kept, marked } = await setup();
        const whole = summary();
        cut(2, 7);
        expect(await followServer(deps, 'w1', summary())).toBe(true);
        expect(await kept()).toEqual([2, 5, 6, 7, 8, 9]);
        const first = await marked();
        expect(await followServer(deps, 'w1', whole)).toBe(false);
        expect(await marked()).toEqual(first);
    });

    it('takes the name the server has for what is left, also over one typed here', async () => {
        const { deps, store, summary, cut } = await setup();
        await store.updateTrip('w1', { typedName: 'Fjelltur', name: 'Fjelltur' });
        cut(2, 7);
        await followServer(deps, 'w1', summary());
        const walk = (await store.trip('w1'))!;
        expect(walk.typedName ?? walk.name).toBe('Morgentur');
    });

    it('is never marked for a walk nobody cut, however the record’s own times stand', async () => {
        const whole = await setup();
        expect(await followServer(whole.deps, 'w1', whole.summary())).toBe(false);
        expect(await whole.marked()).toBeUndefined();

        // A zone made before the upload took two points at each end out of the queue; the originals stayed.
        const points = SENT.slice(2, -2);
        const zoned = await setup({ points });
        await zoned.store.putZone(zoneAt(0, 180));
        await zoned.store.putZone(zoneAt(1100, 0));
        expect(await followServer(zoned.deps, 'w1', zoned.summary())).toBe(false);
        // Without the ruler it cannot be told, so nothing is marked.
        await expect(followServer({ ...zoned.deps, ruler: async () => null }, 'w1', zoned.summary())).rejects.toThrow();
        expect(await zoned.marked()).toBeUndefined();
        // A cut on top of the zones marks the end that was cut, and that end alone.
        zoned.cut(null, 3);
        expect(await followServer(zoned.deps, 'w1', zoned.summary())).toBe(true);
        expect((await zoned.marked())!.fromN).toBeUndefined();
        expect(await zoned.kept()).toEqual([0, 1, 2, 5, 6, 7]);
    });

    it('marks an end cut inside a zone added after the upload: the server held that point', async () => {
        const { deps, store, summary, cut, kept } = await setup();
        await store.putZone(zoneAt(1000, 0));
        // The zone lies over the last three points sent; the new end is the middle one.
        cut(null, 8);
        expect(await followServer(deps, 'w1', summary())).toBe(true);
        expect(await kept()).toEqual([0, 1, 2, 5, 6, 7, 8, 9, 10]);
    });

    it('keeps a mark when a zone added since explains the same end, and takes the new numbers', async () => {
        const { deps, store, summary, cut, marked } = await setup();
        cut(2, 7);
        await followServer(deps, 'w1', summary());
        await store.putZone(zoneAt(1050, 0));
        const totals = { distance_m: 450, ascent_m: 4, duration_s: 70 };
        expect(await followServer(deps, 'w1', { ...summary(), totals })).toBe(true);
        expect(await marked()).toMatchObject({ fromN: 2, toN: 9, distanceM: 450 });
    });

    it('does not stop the list at a walk it cannot judge, and asks for that walk again', async () => {
        const { deps, store, summary, cut } = await setup();
        await store.putZone(zoneAt(1100, 0));
        cut(2, null);
        await store.putTrip(tripRecord('w2', OWNER, { created: true, endSent: true }));
        const api = {
            list: async () => ({
                status: 200,
                body: { trips: [summary()], deleted: [{ uuid: 'w2' }], full: false, server_time: 'then' },
            }),
        } as unknown as AccountApi;
        const read = await refreshTrips(
            store,
            api,
            OWNER,
            () => true,
            async () => null,
        );
        expect(read.removed).toEqual(['w2']);
        expect(await store.meta(ownerKey(LAST_LIST, OWNER))).toBeUndefined();
        await refreshTrips(store, api, OWNER, () => true, deps.ruler);
        expect(await store.meta(ownerKey(LAST_LIST, OWNER))).toBe('then');
    });
});
