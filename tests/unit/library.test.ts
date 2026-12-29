// What the device does with the walks it holds besides recording them: the guest limit (R9a) and the first sign-in's
// question (R10a), the trips deleted elsewhere leaving this browser (R24), and the cleaning of uploaded trips when a hidden
// zone is added (R21). The server is a stub that answers what `docs/app-api.md` says.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
    GUEST_LIMIT,
    LAST_LIST,
    adopt,
    cleanZone,
    cutUnsent,
    declineAdopt,
    favouritesToAsk,
    forgetGuestFavourites,
    guestForgotten,
    guestLimitReached,
    makeRoomForGuest,
    refreshTrips,
    tripsToAdopt,
    type AccountApi,
} from '../../resources/js/record/library';
import type { Reply } from '../../resources/js/record/sync';
import { memoryStore, ownerKey, type Store } from '../../resources/js/record/store';
import { GUEST, accountOwner, type TripRecord, type Zone } from '../../resources/js/record/types';
import { uncut } from '../../resources/js/record/tracks';
import { nameOfDevice } from '../../resources/js/trips/reading';
import { cutCircle } from '../../resources/js/record/zones';
import { START, T0, haversine, tripRecord } from './record-support';

const ME = accountOwner(7);

/** A server that answers `GET trips` with these pages. */
function listing(
    pages: Array<Record<string, unknown>>,
    asked: Array<Record<string, string | undefined>> = [],
): AccountApi {
    let page = 0;
    return {
        list: async (query) => {
            asked.push(query);
            const body = pages[page++]!;
            return { status: 200, body };
        },
        seqTrack: async () => ({ status: 404 }),
        deletePoints: async () => ({ status: 404 }),
    };
}

describe('the guest limit (R9a)', () => {
    async function guestWith(
        count: number,
        extra: (store: ReturnType<typeof memoryStore>) => Promise<void> = async () => {},
    ) {
        const store = memoryStore();
        for (let i = 0; i < count; i++) {
            await store.putTrip(tripRecord(`g${i}`, GUEST, { startedAtMs: T0 + i * 1000, nextN: 5 }));
        }
        await extra(store);
        return store;
    }

    it('is three: the limit is reached with three finished trips, and not with two', async () => {
        expect(GUEST_LIMIT).toBe(3);
        expect(await guestLimitReached(await guestWith(2))).toBe(false);
        expect(await guestLimitReached(await guestWith(3))).toBe(true);
        expect(await guestLimitReached(await guestWith(5))).toBe(true);
    });

    it('does not count a walk being recorded, or an account’s trips', async () => {
        const store = await guestWith(2, async (one) => {
            await one.putTrip(tripRecord('now', GUEST, { running: true, endedAtMs: undefined }));
            await one.putTrip(tripRecord('mine', ME));
        });
        expect(await guestLimitReached(store)).toBe(false);
    });

    it('deletes the oldest to make room for the next, leaving two so that the new one is the third', async () => {
        const store = await guestWith(3);
        await store.appendFix('g0', { n: 0, t: T0, lat: 60, lon: 10, hidden: false });
        await makeRoomForGuest(store);

        expect((await store.trips(GUEST)).map((trip) => trip.uuid)).toEqual(['g2', 'g1']);
        expect(await store.fixes('g0')).toEqual([]);
    });

    it('deletes as many as it takes when there are more than the limit, and nothing when there is room', async () => {
        const store = await guestWith(5);
        await makeRoomForGuest(store);
        expect((await store.trips(GUEST)).map((trip) => trip.uuid)).toEqual(['g4', 'g3']);

        const roomy = await guestWith(2);
        await makeRoomForGuest(roomy);
        expect(await roomy.trips(GUEST)).toHaveLength(2);
    });
});

describe('a walk renamed elsewhere', () => {
    const shown = async (store: Store, uuid = 'w') => nameOfDevice((await store.trip(uuid))!, (key) => key);
    /** What `GET trips` says of a trip after `PATCH trips/{uuid}` or the editor's `details`: the same ends, another name. */
    const summary = (name: string | null, more = {}) => ({
        uuid: 'w',
        name,
        started_at_ms: T0,
        ended_at_ms: T0 + 15_000,
        updated_at: '2026-12-18T12:00:00.000Z',
        totals: { point_count: 4, distance_m: 120, duration_s: 15 },
        ...more,
    });
    /** A sent walk of four fixes, held under `names`. */
    async function held(names: Partial<TripRecord>) {
        const store = memoryStore();
        await store.putTrip(
            tripRecord('w', ME, {
                created: true,
                endSent: true,
                nextN: 4,
                nextSeq: 4,
                endedAtMs: T0 + 15_000,
                ...names,
            }),
        );
        for (let n = 0; n < 4; n++)
            await store.appendFix('w', { n, t: T0 + n * 5000, lat: 60, lon: 10 + n * 0.001, hidden: false });
        return store;
    }

    it.each([
        ['no name', {}],
        ['a name the server gave', { name: 'Tur' }],
        ['a name typed here', { typedName: 'Tur', name: 'Tur' }],
        ['a name typed here after it was sent', { typedName: 'Tur', name: 'Åsen' }],
    ])('has its new name here too, over %s, and the originals as they were', async (_, names) => {
        const store = await held(names);
        const before = await store.fixes('w');
        await refreshTrips(store, listing([{ trips: [summary('Rundt vannet')], server_time: 'T' }]), ME);
        expect(await shown(store)).toBe('Rundt vannet');
        expect(await store.fixes('w')).toEqual(before);
    });

    it('has it together with a corrected line and with a cut', async () => {
        const corrected = await held({ typedName: 'Tur', name: 'Tur' });
        const trip = summary('Rundt vannet', { edit_version: 1 });
        const api = listing([{ trips: [trip], server_time: 'T' }]);
        const at = [0, 1, 3];
        api.seqTrack = async () => ({
            status: 200,
            body: {
                trip,
                track: {
                    seq: at,
                    t: at.map((n) => T0 + n * 5000),
                    lat: at.map(() => 60),
                    lon: at.map((n) => 10 + n * 0.001),
                    starts: [],
                },
            },
        });
        await refreshTrips(corrected, api, ME);
        expect(await shown(corrected)).toBe('Rundt vannet');
        expect((await corrected.trip('w'))!.cut).toMatchObject({ version: 1, removed: [2] });

        const cut = await held({ typedName: 'Tur', name: 'Tur' });
        const shorter = summary('Rundt vannet', { ended_at_ms: T0 + 10_000 });
        await refreshTrips(cut, listing([{ trips: [shorter], server_time: 'T' }]), ME);
        expect(await shown(cut)).toBe('Rundt vannet');
        expect((await cut.trip('w'))!.cut).toMatchObject({ toN: 2 });
    });

    it('has it though its corrected line cannot be read now', async () => {
        const store = await held({ typedName: 'Tur' });
        const api = listing([{ trips: [summary('Rundt vannet', { edit_version: 1 })], server_time: 'T' }]);
        api.seqTrack = async () => ({ status: 0 });
        await refreshTrips(store, api, ME);
        expect(await shown(store)).toBe('Rundt vannet');
    });

    it('keeps the name typed here while its end is not sent, and the name it has when the server has none', async () => {
        const waiting = await held({ typedName: 'Min tur', endSent: false });
        await refreshTrips(waiting, listing([{ trips: [summary('Rundt vannet')], server_time: 'T' }]), ME);
        expect(await shown(waiting)).toBe('Min tur');

        for (const name of [null, '']) {
            const store = await held({ typedName: 'Min tur' });
            await refreshTrips(store, listing([{ trips: [summary(name)], server_time: 'T' }]), ME);
            expect(await shown(store)).toBe('Min tur');
        }
    });

    it('keeps a name given here while the list was on its way: the next list settles it', async () => {
        const store = await held({ name: 'Tur' });
        const pages = [
            { trips: [summary('Tur fra listen')], server_time: 'T1' },
            { trips: [summary('Navn herfra')], server_time: 'T2' },
        ];
        const asked: unknown[] = [];
        const api = listing(pages, asked as never);
        const list = api.list.bind(api);
        api.list = async (query) => {
            const reply = await list(query);
            if (asked.length === 1) await store.updateTrip('w', { typedName: 'Navn herfra' });
            return reply;
        };
        await refreshTrips(store, api, ME);
        expect(await shown(store)).toBe('Navn herfra');
        await refreshTrips(store, api, ME);
        expect(asked).toEqual([{}, { since: 'T1' }]);
        expect(await shown(store)).toBe('Navn herfra');
    });

    it('keeps what it has without a network, and after a refusal', async () => {
        for (const status of [0, 429, 500]) {
            const store = await held({ typedName: 'Tur' });
            const api = { ...listing([]), list: async () => ({ status }) };
            expect((await refreshTrips(store, api, ME)).status).toBe(status);
            expect(await shown(store)).toBe('Tur');
        }
    });

    it('reads the whole list once, for the names an earlier version passed over', async () => {
        const store = await held({ typedName: 'Tur' });
        await store.putMeta(ownerKey('lastSync', ME), '2026-12-18T10:00:00.000Z');
        const asked: Array<Record<string, string | undefined>> = [];
        const page = { trips: [summary('Rundt vannet')], full: true, server_time: '2026-12-18T11:00:00.000Z' };
        const api = listing([page, { trips: [], full: false, server_time: '2026-12-18T12:00:00.000Z' }], asked);
        await refreshTrips(store, api, ME);
        await refreshTrips(store, api, ME);
        expect(asked).toEqual([{}, { since: '2026-12-18T11:00:00.000Z' }]);
        expect(await shown(store)).toBe('Rundt vannet');
    });
});

describe('the guest’s trips at a sign-in (R10a)', () => {
    it('asks each account once about each finished trip', async () => {
        const store = memoryStore();
        expect(await tripsToAdopt(store, ME)).toEqual([]); // nothing to move
        await store.putTrip(tripRecord('g1', GUEST));
        await store.putTrip(tripRecord('now', GUEST, { running: true, endedAtMs: undefined }));
        expect(await tripsToAdopt(store, ME)).toEqual(['g1']);

        await declineAdopt(store, ME, ['g1']);
        expect(await tripsToAdopt(store, ME)).toEqual([]);
        expect(await tripsToAdopt(store, accountOwner(8))).toEqual(['g1']);

        await store.updateTrip('now', { running: false, endedAtMs: T0 });
        expect(await tripsToAdopt(store, ME)).toEqual(['now']);
    });

    it('reads the note of an earlier version, that it had asked, as not asked', async () => {
        const store = memoryStore();
        await store.putTrip(tripRecord('g', GUEST));
        await store.putMeta(ownerKey('adopt-asked', ME), true);
        expect(await tripsToAdopt(store, ME)).toEqual(['g']);
    });

    it('moves the trips asked about to the account, queue and all, so that they go up as any trip does', async () => {
        const store = memoryStore();
        for (const uuid of ['g1', 'g2', 'other']) await store.putTrip(tripRecord(uuid, GUEST));
        await store.putTrip(tripRecord('now', GUEST, { running: true, endedAtMs: undefined }));
        await store.putTrip(tripRecord('theirs', accountOwner(8)));
        await store.queueAppend('g1', { n: 0, point: { t: T0, lat: 60, lon: 10 } });

        await adopt(store, ME, ['g1', 'g2', 'now', 'theirs', 'gone']);

        expect((await store.trips(ME)).map((trip) => trip.uuid).sort()).toEqual(['g1', 'g2']);
        // What was not asked about, a walk that goes on, another account's and one that is gone are left as they are.
        expect((await store.trips(GUEST)).map((trip) => trip.uuid).sort()).toEqual(['now', 'other']);
        expect((await store.trips(accountOwner(8))).map((trip) => trip.uuid)).toEqual(['theirs']);
        expect(await store.trip('gone')).toBeUndefined();
        expect(await store.queueLength('g1')).toBe(1);
    });

    it('remembers a no by trip, for as long as the trip is on the device, and changes nothing else', async () => {
        const store = memoryStore();
        await store.putTrip(tripRecord('g1', GUEST));
        await declineAdopt(store, ME, ['g1']);
        await store.putTrip(tripRecord('g2', GUEST));
        await declineAdopt(store, ME, ['g2']);
        expect(await tripsToAdopt(store, ME)).toEqual([]);
        expect(await store.trips(GUEST)).toHaveLength(2);

        await store.deleteTrip('g1');
        await declineAdopt(store, ME, []);
        expect(await store.meta(ownerKey('adopt-declined', ME))).toEqual(['g2']);
    });
});

describe('the first sign-in’s question about the guest’s favourites', () => {
    const keep = (...entries: unknown[]) => localStorage.setItem('turlink-favourites', JSON.stringify(entries));
    const saved = (id: string, day: number, more: object = {}) => ({
        id,
        saved_at: `2026-12-${day}T08:00:00.000Z`,
        ...more,
    });
    afterEach(() => localStorage.clear());

    it('asks about those not known to be gone, newest first', async () => {
        const store = memoryStore();
        expect(await favouritesToAsk(store, ME)).toBeNull();
        keep(saved('c', 20), saved('b', 19, { gone: true }), saved('a', 18));
        expect(await favouritesToAsk(store, ME)).toEqual({ ids: ['c', 'a'], until: saved('c', 20).saved_at });
    });

    it('asks this account only about those saved after the newest it was asked about', async () => {
        const store = memoryStore();
        keep(saved('b', 20), saved('a', 18));
        await store.putMeta(ownerKey('favourites-asked', ME), saved('b', 20).saved_at);
        expect(await favouritesToAsk(store, ME)).toBeNull();
        keep(saved('c', 21), saved('b', 20), saved('a', 18));
        expect(await favouritesToAsk(store, ME)).toEqual({ ids: ['c'], until: saved('c', 21).saved_at });
        expect((await favouritesToAsk(store, accountOwner(8)))!.ids).toEqual(['c', 'b', 'a']);
    });

    it('asks nothing of a storage that holds something else', async () => {
        const store = memoryStore();
        for (const kept of ['not json', '{"id":"a"}', '[null,{"id":1},{"saved_at":"2026"}]']) {
            localStorage.setItem('turlink-favourites', kept);
            expect(await favouritesToAsk(store, ME)).toBeNull();
        }
    });

    it('takes at most the 500 the server takes at a time', async () => {
        keep(...Array.from({ length: 501 }, (_, n) => saved(`${n}`, 20)));
        expect((await favouritesToAsk(memoryStore(), ME))!.ids).toHaveLength(500);
    });

    it('removes them all with "Remove everything", and says so to this page', () => {
        keep(saved('a', 18));
        const before = guestForgotten.value;
        forgetGuestFavourites();
        expect(localStorage.getItem('turlink-favourites')).toBeNull();
        expect(guestForgotten.value).toBe(before + 1);
    });
});

describe('trips deleted elsewhere leave this browser (R24)', () => {
    async function device() {
        const store = memoryStore();
        // On the server, ended: a, b. Made here and never uploaded: fresh. Being recorded: live.
        await store.putTrip(tripRecord('a', ME, { created: true, endSent: true }));
        await store.putTrip(tripRecord('b', ME, { created: true, endSent: true }));
        await store.putTrip(tripRecord('fresh', ME));
        await store.putTrip(tripRecord('live', ME, { created: true, running: true, endedAtMs: undefined }));
        await store.appendFix('a', { n: 0, t: T0, lat: 60, lon: 10, hidden: false });
        return store;
    }

    it('asks for everything the first time, and removes the synced trips the list does not have', async () => {
        const store = await device();
        const asked: Array<Record<string, string | undefined>> = [];
        const result = await refreshTrips(
            store,
            listing([{ trips: [{ uuid: 'b' }], full: true, server_time: '2026-12-18T10:00:00.000Z' }], asked),
            ME,
        );

        expect(asked).toEqual([{}]);
        expect(result).toEqual({ status: 200, removed: ['a'] });
        expect((await store.trips(ME)).map((trip) => trip.uuid).sort()).toEqual(['b', 'fresh', 'live']);
        expect(await store.fixes('a')).toEqual([]);
        expect(await store.meta(ownerKey(LAST_LIST, ME))).toBe('2026-12-18T10:00:00.000Z');
    });

    it('asks since the last answer, and removes the trips the tombstones name, and no others', async () => {
        const store = await device();
        await store.putMeta(ownerKey(LAST_LIST, ME), '2026-12-18T10:00:00.000Z');
        const asked: Array<Record<string, string | undefined>> = [];
        const result = await refreshTrips(
            store,
            listing(
                [
                    {
                        trips: [],
                        deleted: [
                            { uuid: 'a', deleted_at: '2026-12-18T10:30:00.000Z' },
                            { uuid: 'unknown', deleted_at: '2026-12-18T10:31:00.000Z' },
                        ],
                        full: false,
                        server_time: '2026-12-18T11:00:00.000Z',
                    },
                ],
                asked,
            ),
            ME,
        );

        expect(asked).toEqual([{ since: '2026-12-18T10:00:00.000Z' }]);
        expect(result).toEqual({ status: 200, removed: ['a'] });
        expect((await store.trips(ME)).map((trip) => trip.uuid).sort()).toEqual(['b', 'fresh', 'live']);
        expect(await store.meta(ownerKey(LAST_LIST, ME))).toBe('2026-12-18T11:00:00.000Z');
    });

    it('never removes a walk being recorded or one the server has not been told of, even if it is named or missing', async () => {
        const store = await device();
        await store.putMeta(ownerKey(LAST_LIST, ME), 'EARLIER');
        await refreshTrips(
            store,
            listing([
                {
                    trips: [],
                    deleted: [
                        { uuid: 'live', deleted_at: 'x' },
                        { uuid: 'fresh', deleted_at: 'x' },
                    ],
                    full: false,
                    server_time: 'T',
                },
            ]),
            ME,
        );
        expect((await store.trips(ME)).map((trip) => trip.uuid).sort()).toEqual(['a', 'b', 'fresh', 'live']);
        const afterFull = await refreshTrips(store, listing([{ trips: [], full: true, server_time: 'T2' }]), ME);

        expect(afterFull.removed.sort()).toEqual(['a', 'b']);
        expect((await store.trips(ME)).map((trip) => trip.uuid).sort()).toEqual(['fresh', 'live']);
    });

    it('pages through everything before it decides what is missing, and keeps the first page’s time', async () => {
        const store = await device();
        const asked: Array<Record<string, string | undefined>> = [];
        const result = await refreshTrips(
            store,
            listing(
                [
                    { trips: [{ uuid: 'a' }], full: true, server_time: 'FIRST', next_cursor: 'c1' },
                    { trips: [{ uuid: 'b' }], full: true, server_time: 'SECOND' },
                ],
                asked,
            ),
            ME,
        );

        expect(asked).toEqual([{}, { cursor: 'c1' }]);
        expect(result.removed).toEqual([]);
        expect(await store.meta(ownerKey(LAST_LIST, ME))).toBe('FIRST');
    });

    /** An ended walk with `count` queued points, of which `sent` are on the server: `extra` changes the record. */
    async function endedWalk(
        store: ReturnType<typeof memoryStore>,
        uuid: string,
        count: number,
        sent: number,
        extra: Partial<Parameters<typeof tripRecord>[2]> = {},
    ) {
        await store.putTrip(tripRecord(uuid, ME, { created: sent > 0, nextSeq: sent, nextN: count, ...extra }));
        for (let n = 0; n < count; n++) {
            await store.appendFix(uuid, { n, t: T0 + n * 5000, lat: 60, lon: 10, hidden: false });
            await store.queueAppend(uuid, { n, point: { t: T0 + n * 5000, lat: 60, lon: 10 } });
        }
    }

    it('follows a correction and its undo without rewriting local originals', async () => {
        const store = memoryStore();
        await endedWalk(store, 'edit', 6, 6, { endSent: true });
        for (const version of [1, 2]) {
            const trip = {
                uuid: 'edit',
                edit_version: version,
                started_at_ms: T0,
                ended_at_ms: T0 + 25000,
                updated_at: String(version),
                totals: { distance_m: version * 10 },
            };
            const api = listing([{ trips: [trip], server_time: String(version) }]);
            const kept = version === 1 ? [0, 1, 4, 5] : [0, 1, 2, 3, 4, 5];
            api.seqTrack = async () => ({
                status: 200,
                body: {
                    trip,
                    track: {
                        t: kept.map((i) => T0 + i * 5000),
                        lat: kept.map(() => 60),
                        lon: kept.map(() => 10),
                        starts: version === 1 ? [2] : [],
                    },
                },
            });
            await refreshTrips(store, api, ME);
            const fixes = await store.fixes('edit');
            expect(fixes).toHaveLength(6);
            const shown = uncut(fixes, (await store.trip('edit'))?.cut);
            expect(shown.map((f) => f.n)).toEqual(kept);
            expect(!!shown[2]?.gap).toBe(version === 1);
        }
    });

    it.each([
        { stale: false, originalLon: 10, savedLon: 10.001 },
        { stale: true, originalLon: 10, savedLon: 10.001 },
        { stale: false, originalLon: 10, savedLon: 10.00000005 },
        // Older uploads may round coordinates. A difference already in the original is not a move.
        { stale: false, originalLon: 10.00000005, savedLon: 10.00000005 },
    ])(
        'matches moved points by the original time and sequence only within one version (%o)',
        async ({ stale, originalLon, savedLon }) => {
            const store = memoryStore();
            await endedWalk(store, 'edit', 4, 4, { endSent: true });
            const trip = {
                uuid: 'edit',
                edit_version: 1,
                started_at_ms: T0,
                ended_at_ms: T0 + 15000,
                updated_at: 'v1',
                totals: { distance_m: 180 },
            };
            const api = listing([{ trips: [trip], server_time: 'v1' }]);
            api.seqTrack = async (_, source) => {
                const original = source === 'original';
                const seq = original ? [0, 2, 3, 4] : [0, 3, 4];
                return {
                    status: 200,
                    body: {
                        trip: original && stale ? { ...trip, edit_version: 2 } : trip,
                        track: {
                            seq,
                            t: seq.map((i) => T0 + (i ? i - 1 : 0) * 5000),
                            lat: seq.map(() => 60),
                            lon: seq.map((n) => (n === 3 ? (original ? originalLon : savedLon) : 10)),
                            starts: original ? [] : [1],
                        },
                    },
                };
            };
            await refreshTrips(store, api, ME);
            const fixes = await store.fixes('edit');
            const cut = (await store.trip('edit'))?.cut;
            if (stale) expect(cut).toBeUndefined();
            else {
                const shown = uncut(fixes, cut);
                expect(shown.map((f) => f.n)).toEqual([0, 2, 3]);
                expect(shown[1]).toMatchObject({ gap: true, lat: 60, lon: originalLon === savedLon ? 10 : savedLon });
            }
            expect(fixes.map((f) => f.lon)).toEqual([10, 10, 10, 10]);
        },
    );

    it('never removes a walk with unsent fixes, even when the list says it was deleted: it stays, marked, with its originals', async () => {
        const store = memoryStore();
        await store.putMeta(ownerKey(LAST_LIST, ME), 'EARLIER');
        await endedWalk(store, 'unsent', 5, 2);
        await endedWalk(store, 'sent', 5, 5);
        const result = await refreshTrips(
            store,
            listing([{ trips: [], deleted: [{ uuid: 'unsent' }, { uuid: 'sent' }], full: false, server_time: 'T' }]),
            ME,
        );

        expect(result.removed).toEqual(['sent']);
        expect((await store.trip('unsent'))!.failed).toBe('gone');
        expect(await store.fixes('unsent')).toHaveLength(5);
        expect(await store.queueLength('unsent')).toBe(5);
    });

    it('does the same for a full list that no longer has the walk', async () => {
        const store = memoryStore();
        await endedWalk(store, 'unsent', 5, 2);
        const result = await refreshTrips(store, listing([{ trips: [], full: true, server_time: 'T' }]), ME);

        expect(result.removed).toEqual([]);
        expect((await store.trip('unsent'))!.failed).toBe('gone');
    });

    it('removes a walk the upload marked gone once nothing of it is unsent, though the list no longer names it (the tombstone was before `since`)', async () => {
        const store = memoryStore();
        await store.putMeta(ownerKey(LAST_LIST, ME), 'LATER');
        await endedWalk(store, 'gone', 3, 3, { failed: 'gone' });
        const result = await refreshTrips(
            store,
            listing([{ trips: [], deleted: [], full: false, server_time: 'T' }]),
            ME,
        );

        expect(result.removed).toEqual(['gone']);
        expect(await store.trip('gone')).toBeUndefined();
        expect(await store.fixes('gone')).toEqual([]);
    });

    it('clears `gone` of a walk the list names as present: the server has it, so it is no longer gone (nothing is removed)', async () => {
        const store = memoryStore();
        await store.putMeta(ownerKey(LAST_LIST, ME), 'LATER');
        await endedWalk(store, 'back', 3, 3, { failed: 'gone' });
        await endedWalk(store, 'back-unsent', 3, 1, { failed: 'gone' });
        const result = await refreshTrips(
            store,
            listing([
                { trips: [{ uuid: 'back' }, { uuid: 'back-unsent' }], deleted: [], full: false, server_time: 'T' },
            ]),
            ME,
        );

        expect(result.removed).toEqual([]);
        expect((await store.trip('back'))!.failed).toBeUndefined();
        expect((await store.trip('back-unsent'))!.failed).toBeUndefined();
        expect(await store.fixes('back')).toHaveLength(3);
    });

    it('does not clear `gone` when the list names the walk as present and deleted at once: the tombstone wins', async () => {
        const store = memoryStore();
        await store.putMeta(ownerKey(LAST_LIST, ME), 'LATER');
        await endedWalk(store, 'both', 3, 1, { failed: 'gone' });
        await refreshTrips(
            store,
            listing([{ trips: [{ uuid: 'both' }], deleted: [{ uuid: 'both' }], full: false, server_time: 'T' }]),
            ME,
        );

        expect((await store.trip('both'))!.failed).toBe('gone');
    });

    it('keeps a walk the upload marked gone while something of it is unsent, also when the server never had it (the first PUT was a 404)', async () => {
        const store = memoryStore();
        await store.putMeta(ownerKey(LAST_LIST, ME), 'LATER');
        await endedWalk(store, 'never-created', 3, 0, { failed: 'gone' });
        const result = await refreshTrips(
            store,
            listing([{ trips: [], deleted: [{ uuid: 'never-created' }], full: false, server_time: 'T' }]),
            ME,
        );

        expect(result.removed).toEqual([]);
        expect((await store.trip('never-created'))!.failed).toBe('gone');
    });

    it('removes nothing when the account is no longer the one the page confirmed by the time the list is read', async () => {
        const store = await device();
        const result = await refreshTrips(
            store,
            listing([{ trips: [], full: true, server_time: 'T' }]),
            ME,
            () => false,
        );

        expect(result).toEqual({ status: 0, removed: [] });
        expect(await store.trips(ME)).toHaveLength(4);
        expect(await store.meta(ownerKey(LAST_LIST, ME))).toBeUndefined();
    });

    it('removes nothing, and remembers nothing, when the answer is not a 200', async () => {
        const store = await device();
        for (const status of [0, 401, 429, 500]) {
            const result = await refreshTrips(
                store,
                {
                    list: async () => ({ status }),
                    seqTrack: async () => ({ status }),
                    deletePoints: async () => ({ status }),
                },
                ME,
            );
            expect(result).toEqual({ status, removed: [] });
        }
        expect(await store.trips(ME)).toHaveLength(4);
        expect(await store.meta(ownerKey(LAST_LIST, ME))).toBeUndefined();
    });
});

describe('cleaning uploaded trips of a new zone (R21)', () => {
    const zone: Zone = { id: 1, lat: START.lat, lon: START.lon, radius: 200, shift: { bearing: 0, fraction: 0.3 } };
    const cut = cutCircle(zone);
    const inside = (n: number) => ({ lat: cut.lat + n / 111_195, lon: cut.lon });
    const outside = (n: number) => ({ lat: cut.lat + (1000 + n) / 111_195, lon: cut.lon });

    /** A server with these tracks, as `GET trips/{uuid}?fields=seq` answers them. */
    function account(tracks: Record<string, Array<{ lat: number; lon: number }>>, refuse: Record<string, number> = {}) {
        const deleted: Array<[string, string]> = [];
        const api: AccountApi = {
            list: async () => ({
                status: 200,
                body: { trips: Object.keys(tracks).map((uuid) => ({ uuid })), full: true, server_time: 'T' },
            }),
            seqTrack: async (uuid) => ({
                status: 200,
                body: {
                    track: {
                        count: tracks[uuid]!.length,
                        seq: tracks[uuid]!.map((_, i) => i),
                        lat: tracks[uuid]!.map((point) => point.lat),
                        lon: tracks[uuid]!.map((point) => point.lon),
                    },
                },
            }),
            deletePoints: async (uuid, ranges) => {
                if (refuse[uuid]) return { status: refuse[uuid]!, retryAfter: 30 } as Reply;
                deleted.push([uuid, ranges]);
                return { status: 200, body: { deleted: 1 } };
            },
        };
        return { api, deleted };
    }

    it('does not delete anything when the zone or a distance is unusable', async () => {
        const { api, deleted } = account({ one: [inside(0), outside(0)] });
        expect((await cleanZone(api, { ...zone, radius: 2 }, haversine)).stopped).toBe('failed');
        expect((await cleanZone(api, zone, () => NaN)).stopped).toBe('failed');
        expect(deleted).toEqual([]);
    });

    it('asks for the points of every trip of the account and deletes the stretches inside the cut circle, by seq', async () => {
        const { api, deleted } = account({
            one: [outside(0), inside(0), inside(10), outside(1), outside(2), inside(20)],
            two: [outside(0), outside(1)],
            three: [inside(5), inside(6)],
        });
        const result = await cleanZone(api, zone, haversine);

        expect(deleted).toEqual([
            ['one', '1-2,5-5'],
            ['three', '0-1'],
        ]);
        expect(result).toEqual({ trips: 3, total: 3, cleaned: 2, stopped: undefined });
    });

    it.each([undefined, 1])(
        'checks previous positions even if the walk was edited after listing (version %s)',
        async (version) => {
            const { api, deleted } = account({});
            api.list = async () => ({ status: 200, body: { trips: [{ uuid: 'edit', edit_version: version }] } });
            api.seqTrack = async (uuid, source) => {
                expect(uuid).toBe('edit');
                if (!source)
                    return {
                        status: 200,
                        body: {
                            trip: { uuid, edit_version: 1 },
                            track: { seq: [2], lat: [outside(2).lat], lon: [outside(2).lon] },
                        },
                    };
                expect(source).toBe('cleanup');
                const points = [outside(1), inside(1), outside(2), outside(3)];
                return {
                    status: 200,
                    body: {
                        track: { seq: [1, 2, 2, 3], lat: points.map((p) => p.lat), lon: points.map((p) => p.lon) },
                    },
                };
            };
            await cleanZone(api, zone, haversine);
            expect(deleted).toEqual([['edit', '2-2']]);
        },
    );

    it('sends the zone nowhere: the requests hold seq and nothing of the circle', async () => {
        const { api, deleted } = account({ one: [inside(0)] });
        await cleanZone(api, zone, haversine);
        expect(JSON.stringify(deleted)).not.toContain(String(zone.lat).slice(0, 5));
        expect(JSON.stringify(deleted)).not.toContain(String(zone.radius));
    });

    it('sends at most 100 pairs in a request', async () => {
        // 230 stretches: an inside point between two outside ones, 230 times.
        const track = Array.from({ length: 230 }, (_, i) => [outside(i), inside(i)]).flat();
        const { api, deleted } = account({ one: track });
        await cleanZone(api, zone, haversine);

        expect(deleted.map(([, ranges]) => ranges.split(',').length)).toEqual([100, 100, 30]);
    });

    describe('when the server says that there were too many requests', () => {
        const busy = (retryAfter?: number): Reply => ({ status: 429, retryAfter });
        /** A sleep that takes no time and writes down how long it was asked for, in seconds. */
        function naps() {
            const waited: number[] = [];
            return { waited, sleep: async (ms: number) => void waited.push(ms / 1000) };
        }

        it('waits as long as it says and repeats the same request, and then reads one trip a second', async () => {
            const { api, deleted } = account({
                one: [inside(0)],
                two: [outside(0)],
                three: [inside(0)],
                four: [outside(0)],
            });
            const { waited, sleep } = naps();
            const refusals: Record<string, Reply[]> = {
                list: [busy(7)],
                'read two': [busy(2), busy(3)],
                'delete three': [busy()],
            };
            const asked: string[] = [];
            const limited = async (what: string, answer: () => Promise<Reply>) => {
                asked.push(what);
                return refusals[what]?.shift() ?? answer();
            };
            // The list is refused before anything is known, so the pace is slow from the first trip on.
            const result = await cleanZone(
                {
                    list: (query) => limited('list', () => api.list(query)),
                    seqTrack: (uuid) => limited(`read ${uuid}`, () => api.seqTrack(uuid)),
                    deletePoints: (uuid, ranges) => limited(`delete ${uuid}`, () => api.deletePoints(uuid, ranges)),
                },
                zone,
                haversine,
                { sleep },
            );
            expect(asked).toEqual([
                'list',
                'list',
                'read one',
                'delete one',
                'read two',
                'read two',
                'read two',
                'read three',
                'delete three',
                'delete three',
                'read four',
            ]);
            // A `429` that does not say how long is waited out for a minute.
            expect(waited).toEqual([7, 1, 1, 2, 3, 1, 60, 1]);
            expect(deleted.map(([uuid]) => uuid)).toEqual(['one', 'three']);
            expect(result).toEqual({ trips: 4, total: 4, cleaned: 2, stopped: undefined });
        });

        it('reads without a pause while nothing is refused', async () => {
            const { api } = account({ one: [inside(0)], two: [outside(0)] });
            const { waited, sleep } = naps();
            await cleanZone(api, zone, haversine, { sleep });
            expect(waited).toEqual([]);
        });

        it('stops after five waits without an answer, and says how far it came, so that it can be run again', async () => {
            const refuse: Record<string, number> = { two: 429 };
            const { api, deleted } = account({ one: [inside(0)], two: [inside(0)], three: [inside(0)] }, refuse);
            const { waited, sleep } = naps();
            const seen: Array<[number, number]> = [];
            const result = await cleanZone(api, zone, haversine, { sleep, progress: (...at) => seen.push(at) });

            expect(waited).toEqual([30, 30, 30, 30, 30]);
            expect(deleted.map(([uuid]) => uuid)).toEqual(['one']);
            expect(result).toEqual({ trips: 1, total: 3, cleaned: 1, stopped: 'rate-limited' });
            expect(seen).toEqual([
                [0, 3],
                [1, 3],
            ]);

            delete refuse.two;
            expect((await cleanZone(api, zone, haversine, { sleep })).stopped).toBeUndefined();
        });

        it('says that it could not begin when the list itself is refused for good', async () => {
            const { api } = account({ one: [inside(0)] });
            const { waited, sleep } = naps();
            const result = await cleanZone({ ...api, list: async () => busy(1) }, zone, haversine, { sleep });
            expect(waited).toHaveLength(5);
            expect(result).toEqual({ trips: 0, total: 0, cleaned: 0, stopped: 'rate-limited' });
        });

        it('waits out the read of an edited trip’s earlier positions too', async () => {
            const { api, deleted } = account({ edit: [outside(0)] });
            const { waited, sleep } = naps();
            const sources: Array<string | undefined> = [];
            api.seqTrack = async (uuid, source) => {
                sources.push(source);
                const at = source ? inside(0) : outside(0);
                if (sources.length === 2) return busy(4);
                return {
                    status: 200,
                    body: { trip: { uuid, edit_version: 1 }, track: { seq: [0], lat: [at.lat], lon: [at.lon] } },
                };
            };
            await cleanZone(api, zone, haversine, { sleep });
            expect(sources).toEqual([undefined, 'cleanup', 'cleanup']);
            expect(waited).toEqual([4]);
            expect(deleted).toEqual([['edit', '0-0']]);
        });

        it('asks nothing more when the account went, or the zone changed, during the wait', async () => {
            const { api, deleted } = account({ one: [inside(0)] }, { one: 429 });
            let current = true;
            const asked = vi.spyOn(api, 'deletePoints');
            const result = await cleanZone(api, zone, haversine, {
                current: () => current,
                sleep: async () => void (current = false),
            });
            expect(asked).toHaveBeenCalledTimes(1);
            expect(deleted).toEqual([]);
            expect(result).toMatchObject({ trips: 0, total: 1, cleaned: 0, stopped: 'signin' });
        });

        it('goes on with the others when a trip was deleted while it waited', async () => {
            const { api, deleted } = account({ one: [inside(0)], two: [inside(0)] }, { one: 404 });
            const { sleep } = naps();
            expect(await cleanZone(api, zone, haversine, { sleep })).toMatchObject({ trips: 2, stopped: undefined });
            expect(deleted.map(([uuid]) => uuid)).toEqual(['two']);
        });

        it('does not say that it is done after an answer it cannot read', async () => {
            const { api } = account({ one: [inside(0)] });
            expect(await cleanZone({ ...api, list: async () => ({ status: 200 }) }, zone, haversine)).toMatchObject({
                stopped: 'failed',
            });
            expect(await cleanZone({ ...api, seqTrack: async () => ({ status: 200 }) }, zone, haversine)).toMatchObject(
                {
                    trips: 0,
                    total: 1,
                    stopped: 'failed',
                },
            );
        });

        it.each([
            [0, 'failed'],
            [503, 'failed'],
            [401, 'signin'],
        ])('stops at a %i after a wait, as it does without one', async (status, stopped) => {
            const { api } = account({ one: [outside(0)], two: [outside(0)] });
            const { waited, sleep } = naps();
            const replies = [busy(1), { status }];
            const result = await cleanZone({ ...api, seqTrack: async () => replies.shift()! }, zone, haversine, {
                sleep,
            });
            expect(waited).toEqual([1]);
            expect(result).toEqual({ trips: 0, total: 2, cleaned: 0, stopped });
        });

        /**
         * The server's own limits (`Throttle` of laravel-rust 0.7: a bucket that gives one request back every `span / max`): 120
         * a minute for everything under `/account`, and 30 a minute for this delete on top of it.
         */
        function throttled(api: AccountApi, requestMs: number): AccountApi {
            const bucket = (max: number) => {
                const interval = 60_000 / max;
                let fullAt = 0;
                return (): Reply | null => {
                    const next = Math.max(fullAt, Date.now()) + interval;
                    const wait = next - (Date.now() + 60_000);
                    if (wait > 0) return busy(Math.ceil(wait / 1000));
                    fullAt = next;
                    return null;
                };
            };
            const [mount, deletes] = [bucket(120), bucket(30)];
            const answered = async (own: (() => Reply | null) | null, answer: () => Promise<Reply>) => {
                await new Promise((resolve) => setTimeout(resolve, requestMs));
                return mount() ?? own?.() ?? answer();
            };
            return {
                list: (query) => answered(null, () => api.list(query)),
                seqTrack: (uuid, source) => answered(null, () => api.seqTrack(uuid, source)),
                deletePoints: (uuid, ranges) => answered(deletes, () => api.deletePoints(uuid, ranges)),
            };
        }

        it.each([50, 150, 1000])(
            'reaches the oldest of 300 trips that start at home at one press, with %i ms for a request',
            async (requestMs) => {
                vi.useFakeTimers({ now: 1_800_000_000_000 });
                try {
                    const tracks = Object.fromEntries(
                        Array.from({ length: 300 }, (_, i) => [`trip-${i}`, [inside(0), outside(0)]]),
                    );
                    const { api, deleted } = account(tracks);
                    const work = cleanZone(throttled(api, requestMs), zone, haversine);
                    let done = false;
                    void work.then(() => (done = true));
                    for (let s = 0; !done && s < 3600; s++) await vi.advanceTimersByTimeAsync(1000);
                    expect(deleted).toHaveLength(300);
                    expect(await work).toEqual({ trips: 300, total: 300, cleaned: 300, stopped: undefined });
                } finally {
                    vi.useRealTimers();
                }
            },
        );
    });

    it('stops on a plain 401 as a sign-in is needed', async () => {
        const { api } = account({ one: [inside(0)] }, { one: 401 });
        expect((await cleanZone(api, zone, haversine)).stopped).toBe('signin');
    });

    it('reads the points from the server, not from this device: a trip recorded on another device is cleaned all the same', async () => {
        const { api, deleted } = account({ other: [inside(0)] });
        await cleanZone(api, zone, haversine);
        expect(deleted.map(([uuid]) => uuid)).toEqual(['other']);
    });
});

describe('a zone added when points are queued and not yet sent (R21)', () => {
    const zone: Zone = { id: 1, lat: START.lat, lon: START.lon, radius: 200, shift: { bearing: 0, fraction: 0.3 } };
    const cut = cutCircle(zone);
    /** Places in the zone's cut circle, and a long way outside it. */
    const inside = (n: number) => ({ lat: cut.lat + n / 111_195, lon: cut.lon });
    const outside = (n: number) => ({ lat: cut.lat + (1000 + n) / 111_195, lon: cut.lon });

    /** A walk whose queue holds `places` as points `0, 1, 2 …`; `sent` of them are on the server. */
    async function walkWith(
        store: ReturnType<typeof memoryStore>,
        uuid: string,
        owner: string,
        places: Array<{ lat: number; lon: number }>,
        extra: Parameters<typeof tripRecord>[2] = {},
    ) {
        await store.putTrip(tripRecord(uuid, owner, { nextN: places.length, ...extra }));
        for (const [n, place] of places.entries()) {
            await store.queueAppend(uuid, { n, point: { t: T0 + n * 5000, ...place } });
        }
    }
    const queued = async (store: ReturnType<typeof memoryStore>, uuid: string) =>
        (await store.queueRange(uuid, 0, 100)).map((entry) => ({ n: entry.n, segment: entry.point.new_segment }));

    it('resizing a zone with a damaged centre leaves the queue intact until it can be checked', async () => {
        const store = memoryStore();
        await walkWith(store, 'a', ME, [outside(0), inside(0), outside(1)]);
        const before = await queued(store, 'a');
        expect(await cutUnsent(store, { ...zone, lat: NaN }, haversine)).toBe(0);
        expect(await queued(store, 'a')).toEqual(before);
    });

    it('takes out the unsent points inside the cut circle, and the next point kept begins a new segment', async () => {
        const store = memoryStore();
        await walkWith(store, 'a', ME, [outside(0), inside(0), inside(10), outside(1), outside(2)]);

        const removed = await cutUnsent(store, zone, haversine);

        expect(removed).toBe(2);
        expect(await queued(store, 'a')).toEqual([
            { n: 0, segment: undefined },
            { n: 3, segment: true },
            { n: 4, segment: undefined },
        ]);
    });

    it('leaves what is already on the server to the cleaning of uploaded trips: only the queue from next_seq on is cut', async () => {
        const store = memoryStore();
        await walkWith(store, 'a', ME, [inside(0), outside(0), inside(5), outside(1)], { created: true, nextSeq: 2 });

        await cutUnsent(store, zone, haversine);

        // Point 0 is sent (position 0 and 1 are); point 2 was not, and goes; the point after the removed one begins a segment.
        expect(await queued(store, 'a')).toEqual([
            { n: 0, segment: undefined },
            { n: 1, segment: undefined },
            { n: 3, segment: true },
        ]);
    });

    it('does not mark a break where nothing stands before the first point kept', async () => {
        const store = memoryStore();
        await walkWith(store, 'a', ME, [inside(0), inside(5), outside(0), outside(1)]);

        await cutUnsent(store, zone, haversine);

        expect(await queued(store, 'a')).toEqual([
            { n: 2, segment: undefined },
            { n: 3, segment: undefined },
        ]);
    });

    it('cuts the walks of every owner on the browser, a guest’s included, and keeps every original', async () => {
        const store = memoryStore();
        await walkWith(store, 'mine', ME, [outside(0), inside(0), outside(1)]);
        await walkWith(store, 'theirs', accountOwner(8), [outside(0), inside(0), outside(1)]);
        await walkWith(store, 'guest', GUEST, [outside(0), inside(0), outside(1)]);
        for (const uuid of ['mine', 'theirs', 'guest']) {
            await store.appendFix(uuid, { n: 1, t: T0, ...inside(0), hidden: false });
        }

        await cutUnsent(store, zone, haversine);

        for (const uuid of ['mine', 'theirs', 'guest']) {
            expect((await queued(store, uuid)).map((entry) => entry.n)).toEqual([0, 2]);
            expect(await store.fixes(uuid)).toHaveLength(1);
        }
    });

    it('does nothing to a walk that was ended and sent, and to points outside the circle', async () => {
        const store = memoryStore();
        await walkWith(store, 'done', ME, [], { endSent: true });
        await walkWith(store, 'far', ME, [outside(0), outside(1)]);

        expect(await cutUnsent(store, zone, haversine)).toBe(0);
        expect(await queued(store, 'far')).toHaveLength(2);
    });

    it('keeps the queue numbered with no hole: the position of a point is its seq, after the cut', async () => {
        const store = memoryStore();
        await walkWith(store, 'a', ME, [outside(0), inside(0), outside(1), inside(3), outside(2)]);

        await cutUnsent(store, zone, haversine);

        expect(await store.queueLength('a')).toBe(3);
        expect((await store.queueRange('a', 1, 10)).map((entry) => entry.n)).toEqual([2, 4]);
    });
});
