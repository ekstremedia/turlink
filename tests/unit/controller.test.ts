// The map page's decisions (`docs/map-screen.md`): what pressing record does for a guest at the limit or at a first
// recording, what the first sign-in asks, what logging out does with a walk in progress, and how the screen learns of what
// the upload found out. Everything the browser gives (the position, the store, the network, downloads, the page's own
// navigation) is handed in, so each case is a few lines.
import { heatAnswer } from './browse-fakes';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createController, type ControllerDeps } from '../../resources/js/record/controller';
import type { Discovered } from '../../resources/js/record/account';
import { createRecordCore } from '../../resources/js/record/core';
import { observeSession } from '../../resources/js/record/observer';
import { favouritesOf } from '../../resources/js/routes/favourites';
import { accountGeneration, rememberAccount, rememberAccountId } from '../../resources/js/account';
import { pendingDiscards, queueDiscard, settleDiscard } from '../../resources/js/record/discards';
import { numbersText } from '../../resources/js/record/format';
import { memoryStore, ownerKey } from '../../resources/js/record/store';
import type { Reply } from '../../resources/js/record/sync';
import {
    DEFAULT_SETTINGS,
    GUEST,
    accountOwner,
    type GeoFix,
    type Settings,
    type Zone,
} from '../../resources/js/record/types';
import { cutCircle } from '../../resources/js/record/zones';
import { browseNothing, followsNothing, friendsNothing, sharesNothing } from './browse-fakes';
import {
    START,
    T0,
    fakeChoices,
    fakeServer,
    fixAt,
    haversine,
    memoryUnsent,
    nbText,
    tripRecord,
} from './record-support';
import { core as compiled } from './support';

const ME = accountOwner(7);
const ACCOUNT: Discovered = {
    kind: 'account',
    owner: ME,
    me: {
        user: { id: 7, name: 'Kari', username: 'kari', email: 'kari@example.test' },
        settings: { share_hide_ends_m: 200, share_gpx: true, accept_friend_requests: true },
        badges: { friend_requests: 2, shared_trips: 3 },
        server_time: '2026-12-18T10:00:00.000Z',
    },
};
const GUESTLY: Discovered = { kind: 'guest', owner: GUEST };

function setup({
    discovered = GUESTLY,
    settings = {} as Partial<Settings>,
    permission = 'granted' as 'granted' | 'denied' | 'prompt',
    /** The page's own core (the built WebAssembly module) instead of the stand-in: for the numbers that come from it. */
    real = false,
} = {}) {
    const store = memoryStore();
    const server = fakeServer();
    let now = T0;
    let feed: { fix(fix: GeoFix): void; error(code: 'denied' | 'unavailable'): void } | null = null;
    const log = {
        navigated: [] as string[],
        downloads: [] as Array<{ name: string; text: string }>,
        logouts: 0,
        saved: [] as Settings[],
        cleared: 0,
        /** How often the page was told to tell the other tabs that the zones changed. */
        announced: 0,
        listed: 0,
    };
    // The account id the browser remembers (`localStorage`, shared by every tab): what `/account/me` last confirmed, as the page
    // found it. Another tab changes it with `remember`, and a hint that is cleared takes it along.
    let remembered: number | null = discovered.owner === GUEST ? null : idOf(discovered.owner);
    let uuids = 0;
    const unsent = memoryUnsent();
    const chosen = fakeChoices();
    const api = {
        // Delegating, so that a test can replace a method of `server.api` after the controller was made.
        put: (...args: Parameters<typeof server.api.put>) => server.api.put(...args),
        points: (...args: Parameters<typeof server.api.points>) => server.api.points(...args),
        end: (...args: Parameters<typeof server.api.end>) => server.api.end(...args),
        deletePoints: (...args: Parameters<typeof server.api.deletePoints>) => server.api.deletePoints(...args),
        deleteTrip: (...args: Parameters<typeof server.api.deleteTrip>) => server.api.deleteTrip(...args),
        me: async (): Promise<Reply> => ({ status: 200 }),
        list: async (): Promise<Reply> => (
            log.listed++,
            { status: 200, body: { trips: [], full: true, server_time: 'T' } }
        ),
        seqTrack: async (): Promise<Reply> => ({ status: 404 }),
        trimTrack: async (): Promise<Reply> => ({ status: 404 }),
        trim: async (): Promise<Reply> => ({ status: 404 }),
        saveMapChoices: (choices: Record<string, unknown>) => chosen.save(choices),
        logout: async (): Promise<Reply> => (log.logouts++, { status: 204 }),
        routes: async (): Promise<Reply> => ({ status: 200, body: { routes: [] } }),
        ...browseNothing,
        ...sharesNothing,
        ...friendsNothing,
    };
    const deps: ControllerDeps = {
        store,
        api,
        discovered,
        t: nbText,
        core: async () =>
            real
                ? createRecordCore(compiled)
                : {
                      ...followsNothing,
                      distance: haversine,
                      ascent: () => null,
                      smoothHeights: () => null,
                      gpx: (name, fixes) => new TextEncoder().encode(`GPX ${name ?? '-'} ${fixes.length}`),
                  },
        geo: {
            watch(onFix, onError) {
                feed = { fix: onFix, error: onError };
                return () => void (feed = null);
            },
            permission: async () => permission,
        },
        watchShare: () => () => {},
        wake: { acquire: async () => {}, release: () => {} },
        lock: { acquire: async () => true, release: () => {}, held: async () => false },
        now: () => now,
        steady: () => now,
        uuid: () => `22222222-2222-4222-8222-${String(++uuids).padStart(12, '0')}`,
        random: () => 0.5,
        settings: { ...DEFAULT_SETTINGS, ...settings },
        saveSettings: (next) => void log.saved.push(next),
        unsentChoices: unsent,
        lang: () => 'nb',
        utcOffsetS: () => 3600,
        remembered: () => remembered,
        announceZones: () => void log.announced++,
        // As the page does: the id dies with the hint.
        clearHint: () => {
            log.cleared++;
            remembered = null;
        },
        navigate: (path) => void log.navigated.push(path),
        download: (name, bytes) => void log.downloads.push({ name, text: new TextDecoder().decode(bytes) }),
        // A timer that never fires, so that a test decides when "ten seconds" have passed.
        sleep: () => new Promise<void>(() => {}),
    };
    return {
        deps,
        store,
        server,
        chosen,
        log,
        ctl: createController(deps),
        clock: (seconds: number) => void (now = T0 + seconds * 1000),
        fix: async (fix: GeoFix, ctl: { recorder: { idle(): Promise<void> } }) => (
            (now = Math.max(now, fix.t)),
            feed!.fix(fix),
            ctl.recorder.idle()
        ),
        /** A fix whose own time says nothing about the device's clock, which stays where `clock` put it. */
        stamped: async (fix: GeoFix, ctl: { recorder: { idle(): Promise<void> } }) => (
            feed!.fix(fix),
            ctl.recorder.idle()
        ),
        denied: () => feed!.error('denied'),
        unavailable: () => feed!.error('unavailable'),
        /** Another tab (or `/account/me` in this one) made `id` the remembered account; `null` is a logout. */
        remember: (id: number | null) => void (remembered = id),
    };
}

/** The account number in an owner (`a7`). */
function idOf(owner: string): number {
    return Number(owner.slice(1));
}

async function guestTrips(store: ReturnType<typeof memoryStore>, count: number) {
    for (let i = 0; i < count; i++) {
        await store.putTrip(tripRecord(`g${i}`, GUEST, { startedAtMs: T0 - (count - i) * 86_400_000, nextN: 3 }));
        await store.appendFix(`g${i}`, { n: 0, t: T0, lat: START.lat, lon: START.lon, hidden: false });
    }
}

describe('starting', () => {
    it('starts a recording, loads the core first, and keeps the walk for the signed-in owner', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.ctl.init();
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.pressRecord();

        expect(it.ctl.recorder.state.phase).toBe('recording');
        expect(it.ctl.recorder.state.trip?.owner).toBe(ME);
        expect(it.ctl.state.recorder.phase).toBe('recording');
    });

    // The button is on the screen before the device has been read, which takes a moment on a slow phone. A press then was
    // dropped without a word.
    it('keeps a press that comes while the device is still being read, and starts once', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        const reading = it.ctl.init();
        await it.ctl.pressRecord();
        await it.ctl.pressRecord();
        expect(it.ctl.state.ready).toBe(false);
        expect(it.ctl.recorder.state.phase).toBe('idle');

        await reading;
        await vi.waitFor(() => expect(it.ctl.recorder.state.phase).toBe('recording'));

        expect((await it.store.trips(ME)).length).toBe(1);
        // It is one press: the walk that is ended is not followed by another.
        await it.ctl.stop();
        expect(it.ctl.recorder.state.phase).toBe('idle');
    });

    // The login page forgets the remembered id, so the first map after a login starts as a guest nobody has confirmed. The
    // answer that names the account is about the same person, and their press must not be lost to it.
    describe('while the page does not know yet who is signed in', () => {
        const UNCONFIRMED: Discovered = { kind: 'offline', owner: GUEST, me: null };
        /** The page with its core held back until `load`. */
        async function waiting(discovered: Discovered = UNCONFIRMED, offered = true) {
            const it = setup({ discovered });
            if (offered) await it.store.putMeta('zone-offered', 'upload');
            const module = await it.deps.core();
            let load = () => {};
            const loaded = new Promise<void>((done) => (load = done));
            it.deps.core = () => loaded.then(() => module);
            return { ...it, ctl: createController(it.deps), load };
        }
        const settled = () => new Promise((done) => setTimeout(done, 5));

        it.each([2, 35])(
            'finds the signed-in walk after a late account answer and a %i minute gap',
            async (minutes) => {
                const h = setup({ discovered: UNCONFIRMED });
                const at = T0 - minutes * 60_000;
                await h.store.putTrip(
                    tripRecord('mine', ME, {
                        running: true,
                        startedAtMs: at,
                        lastFixMs: at,
                        nextN: 1,
                        endedAtMs: undefined,
                    }),
                );
                await h.store.appendFix('mine', { n: 0, t: at, ...START, hidden: false });
                await h.ctl.init();
                expect(h.ctl.recorder.state.phase).toBe('idle');

                h.remember(7);
                await h.ctl.accountFound(ACCOUNT);
                expect(h.ctl.recorder.state.trip?.uuid).toBe('mine');
                expect(h.ctl.recorder.state.phase).toBe(minutes > 30 ? 'resume' : 'recording');
                expect(h.ctl.state.dialog).toEqual(minutes > 30 ? { kind: 'resume', minutes } : null);
            },
        );

        it('does not start a second walk when the account appears while Record waits for the core', async () => {
            const h = await waiting();
            await h.store.putTrip(tripRecord('mine', ME, { running: true, endedAtMs: undefined }));
            await h.ctl.init();
            const press = h.ctl.pressRecord();
            h.remember(7);
            const discovering = h.ctl.accountFound(ACCOUNT);
            await settled();
            h.load();
            await Promise.all([press, discovering]);
            expect(h.ctl.recorder.state.trip?.uuid).toBe('mine');
            expect((await h.store.trips(ME)).map((trip) => trip.uuid)).toEqual(['mine']);
        });

        it('leaves the walk alone if the account signs out while recovery waits for the core', async () => {
            const h = await waiting();
            await h.store.putTrip(tripRecord('mine', ME, { running: true, endedAtMs: undefined }));
            await h.ctl.init();
            h.remember(7);
            const discovering = h.ctl.accountFound(ACCOUNT);
            await settled();
            h.remember(null);
            await h.ctl.accountFound(GUESTLY);
            h.load();
            await discovering;
            expect(h.ctl.recorder.state.phase).toBe('idle');
            expect(h.ctl.state.trips).toEqual([]);
            expect((await h.store.trip('mine'))?.running).toBe(true);
        });

        it('keeps an early press when the account is confirmed during the start, and records under that account', async () => {
            const it = await waiting();
            const reading = it.ctl.init();
            await it.ctl.pressRecord();
            await reading;
            it.remember(7);
            await it.ctl.accountFound(ACCOUNT);
            expect(it.ctl.recorder.state.phase).toBe('idle');

            it.load();
            await vi.waitFor(() => expect(it.ctl.recorder.state.phase).toBe('recording'));

            expect(it.ctl.recorder.state.trip?.owner).toBe(ME);
            expect(await it.store.trips(GUEST)).toEqual([]);
        });

        it('starts one walk for two presses that waited for the same answer', async () => {
            const it = await waiting();
            await it.ctl.init();
            const presses = [it.ctl.pressRecord(), it.ctl.pressRecord()];
            it.remember(7);
            await it.ctl.accountFound(ACCOUNT);
            it.load();
            await Promise.all(presses);

            expect(it.ctl.recorder.state.phase).toBe('recording');
            expect((await it.store.trips(ME)).length).toBe(1);
        });

        it('starts the walk when the account is confirmed while the tab lock is being asked for', async () => {
            const it = await waiting();
            let grant = (_held: boolean) => {};
            const acquire = vi.fn(() => new Promise<boolean>((done) => (grant = done)));
            it.deps.lock.acquire = acquire;
            it.load();
            await it.ctl.init();
            const press = it.ctl.pressRecord();
            await vi.waitFor(() => expect(acquire).toHaveBeenCalled());
            it.remember(7);
            await it.ctl.accountFound(ACCOUNT);
            it.deps.lock.acquire = async () => true;
            grant(true);
            await press;

            expect(it.ctl.recorder.state.phase).toBe('recording');
            expect(it.ctl.recorder.state.trip?.owner).toBe(ME);
            expect(await it.store.trips(GUEST)).toEqual([]);
        });

        it('leaves the zone offer open when the account is confirmed, and its answer starts the walk', async () => {
            const it = await waiting(UNCONFIRMED, false);
            await it.ctl.init();
            const press = it.ctl.pressRecord();
            it.load();
            await press;
            expect(it.ctl.state.dialog).toEqual({ kind: 'zone-offer' });
            it.remember(7);
            await it.ctl.accountFound(ACCOUNT);
            expect(it.ctl.state.dialog).toEqual({ kind: 'zone-offer' });

            await it.ctl.answerZoneOffer('skip');

            expect(it.ctl.recorder.state.trip?.owner).toBe(ME);
        });

        it('starts the walk when the account is confirmed over the question of the guest limit', async () => {
            const it = await waiting();
            await guestTrips(it.store, 5);
            await it.ctl.init();
            const press = it.ctl.pressRecord();
            it.load();
            await press;
            expect(it.ctl.state.dialog?.kind).toBe('guest-limit');

            it.remember(7);
            await it.ctl.accountFound(ACCOUNT);
            await vi.waitFor(() => expect(it.ctl.recorder.state.phase).toBe('recording'));

            // No walk of the guest's went to make room for it: an account has no such limit.
            expect((await it.store.trips(GUEST)).length).toBe(5);
            expect(it.ctl.recorder.state.trip?.owner).toBe(ME);
        });

        it('drops a press made as one account when another turns out to be signed in', async () => {
            const it = await waiting({ kind: 'offline', owner: accountOwner(8), me: null });
            await it.ctl.init();
            const press = it.ctl.pressRecord();
            it.remember(7);
            await it.ctl.accountFound(ACCOUNT);
            it.load();
            await press;
            await settled();

            expect(it.ctl.recorder.state.phase).toBe('idle');
            expect(it.ctl.state.dialog).toBeNull();
        });

        it('drops an early press when the account changed before the device was read', async () => {
            const it = await waiting({ kind: 'offline', owner: accountOwner(8), me: null });
            const reading = it.ctl.init();
            await it.ctl.pressRecord();
            it.remember(7);
            const found = it.ctl.accountFound(ACCOUNT);
            await reading;
            await found;
            it.load();
            await settled();

            expect(it.ctl.state.ready).toBe(true);
            expect(it.ctl.recorder.state.phase).toBe('idle');
        });
    });

    it('starts no second walk for a press made before an interrupted one was found', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        const left = { startedAtMs: T0 - 7_200_000, lastFixMs: T0 - 7_200_000, endedAtMs: undefined };
        await it.store.putTrip(tripRecord('r', ME, { running: true, nextN: 1, ...left }));
        await it.store.appendFix('r', { n: 0, t: T0 - 7_200_000, lat: START.lat, lon: START.lon, hidden: false });
        const reading = it.ctl.init();
        await it.ctl.pressRecord();

        await reading;
        await new Promise((done) => setTimeout(done));

        expect(it.ctl.state.dialog?.kind).toBe('resume');
        expect((await it.store.trips(ME)).map((trip) => trip.uuid)).toEqual(['r']);
    });

    it('does not start without permission, and says so', async () => {
        const it = setup({ permission: 'denied' });
        await it.ctl.init();
        await it.ctl.pressRecord();

        expect(it.ctl.recorder.state.phase).toBe('idle');
        expect(it.ctl.state.permission).toBe('denied');
        expect(it.ctl.state.refusals).toBe(1);
        expect(it.ctl.state.dialog).toBeNull();
    });

    it('starts at the next press once the person has allowed the position in the browser', async () => {
        const it = setup({ permission: 'denied' });
        await it.ctl.init();
        it.deps.geo.permission = async () => 'granted';
        await it.ctl.pressRecord();

        expect(it.ctl.state.permission).toBe('granted');
        expect(it.ctl.state.refusals).toBe(0);
        // The first walk asks about a hidden zone, as it would have done.
        expect(it.ctl.state.dialog?.kind ?? it.ctl.recorder.state.phase).not.toBe('idle');
    });

    it('goes on at the next press after a question that was closed without an answer', async () => {
        const it = setup({ permission: 'prompt' });
        await it.ctl.init();
        it.ctl.pressLocate();
        it.denied();
        await it.ctl.pressRecord();

        expect(it.ctl.state.permission).toBe('prompt');
        expect(it.ctl.state.refusals).toBe(0);
        expect(it.ctl.state.dialog?.kind ?? it.ctl.recorder.state.phase).not.toBe('idle');
    });

    it('says the core could not be loaded and does not start when the module will not come', async () => {
        const it = setup();
        it.deps.core = async () => {
            throw new Error('offline');
        };
        const ctl = createController(it.deps);
        await ctl.init();
        await ctl.pressRecord();

        expect(ctl.state.notes.core).toBe(true);
        expect(ctl.recorder.state.phase).toBe('idle');
        // And the next press tries again.
        const noHeights = { ascent: () => null, smoothHeights: () => null };
        it.deps.core = async () => ({ ...followsNothing, distance: haversine, ...noHeights, gpx: () => null });
        await ctl.pressRecord();
        expect(ctl.state.notes.core).toBe(false);
    });

    it('takes another core once the one it has is broken: the next fix has its ascent again', async () => {
        const it = setup();
        const world = { broken: false, made: 0 };
        it.deps.core = async () => {
            const mine = ++world.made;
            return {
                ...followsNothing,
                distance: haversine,
                broken: () => mine === 1 && world.broken,
                ascent: () => (mine === 1 && world.broken ? null : mine),
                smoothHeights: () => null,
                gpx: () => null,
            };
        };
        const ctl = createController(it.deps);
        await ctl.init();
        await it.store.putMeta('zone-offered', 'upload');
        await ctl.pressRecord();
        const ascent = async (n: number) => {
            await it.fix(fixAt(n * 5, n * 7, 0, { ele: 100 + n }), ctl);
            const { ascentM } = ctl.numbers()!;
            await vi.waitFor(() => expect(world.made).toBe(world.broken ? 2 : 1));
            return ascentM;
        };
        expect(await ascent(1)).toBe(1);
        world.broken = true;
        expect([await ascent(2), await ascent(3), world.made]).toEqual([null, 2, 2]);
    });
});

describe('the first recording offers a hidden zone (R20)', () => {
    it('does not treat an old zone or the previous guest notice as an account upload choice', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', true);
        await it.store.putZone({
            id: 1,
            lat: START.lat,
            lon: START.lon,
            radius: 200,
            shift: { bearing: 0, fraction: 0.3 },
        });
        await it.ctl.init();
        await it.ctl.pressRecord();
        expect(it.ctl.state.dialog).toEqual({ kind: 'zone-offer' });
        await it.ctl.answerZoneOffer('add');
        expect(it.ctl.recorder.state.phase).toBe('idle');
        expect(it.ctl.state.panel).toBe('settings');
        expect(await it.store.meta('zone-offered')).toBe('upload');
    });

    it('asks once: skipping starts the walk and is remembered; adding opens the zone editor and starts nothing yet', async () => {
        const it = setup();
        await it.ctl.init();
        await it.ctl.pressRecord();
        expect(it.ctl.state.dialog).toEqual({ kind: 'zone-offer' });
        expect(it.ctl.recorder.state.phase).toBe('idle');

        await it.ctl.answerZoneOffer('skip');
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.recorder.state.phase).toBe('recording');
        await it.ctl.stop();
        expect(await it.store.meta('zone-offered')).toBe(true);

        await it.ctl.pressRecord();
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.recorder.state.phase).toBe('recording');
    });

    it('opens the settings on the zones when the person adds one, and does not ask again', async () => {
        const it = setup();
        await it.ctl.init();
        await it.ctl.pressRecord();
        await it.ctl.answerZoneOffer('add');

        expect(it.ctl.state.panel).toBe('settings');
        expect(it.ctl.recorder.state.phase).toBe('idle');
        await it.ctl.pressRecord();
        expect(it.ctl.recorder.state.phase).toBe('recording');
    });

    it('does not offer it to someone who already has a zone', async () => {
        const it = setup();
        await it.store.putZone({
            id: 1,
            lat: START.lat,
            lon: START.lon,
            radius: 200,
            shift: { bearing: 0, fraction: 0.3 },
        });
        await it.ctl.init();
        await it.ctl.pressRecord();
        expect(it.ctl.recorder.state.phase).toBe('recording');
    });
});

describe('the guest limit (R9a)', () => {
    async function atLimit() {
        const it = setup();
        await it.store.putMeta('zone-offered', 'upload');
        await guestTrips(it.store, 3);
        await it.ctl.init();
        await it.ctl.pressRecord();
        return it;
    }

    it('warns before the 4th trip, names the oldest, and starts nothing', async () => {
        const it = await atLimit();
        expect(it.ctl.state.dialog).toMatchObject({ kind: 'guest-limit' });
        expect(it.ctl.state.dialog).toHaveProperty('name');
        expect(it.ctl.recorder.state.phase).toBe('idle');
        expect(await it.store.trips(GUEST)).toHaveLength(3);
    });

    it('lets the person export the oldest first, and keeps asking', async () => {
        const it = await atLimit();
        await it.ctl.answerGuestLimit('export');

        expect(it.log.downloads).toHaveLength(1);
        expect(it.log.downloads[0]!.text).toContain('GPX');
        expect(it.ctl.state.dialog).toMatchObject({ kind: 'guest-limit' });
    });

    it('goes to the sign-in page when the person would rather sign in', async () => {
        const it = await atLimit();
        await it.ctl.answerGuestLimit('signin');
        expect(it.log.navigated).toEqual(['/logg-inn']);
    });

    it('deletes the oldest and records when the person continues', async () => {
        const it = await atLimit();
        await it.ctl.answerGuestLimit('continue');

        expect(await it.store.trip('g0')).toBeUndefined();
        expect((await it.store.trips(GUEST)).filter((trip) => trip.running)).toHaveLength(1);
        expect(it.ctl.recorder.state.phase).toBe('recording');
        expect(it.ctl.state.dialog).toBeNull();
    });

    it('does not apply to an account: its trips go to the server', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        for (let i = 0; i < 5; i++) await it.store.putTrip(tripRecord(`m${i}`, ME));
        await it.ctl.init();
        await it.ctl.pressRecord();
        expect(it.ctl.recorder.state.phase).toBe('recording');
    });
});

describe('stopping', () => {
    it('keeps a guest’s walk on the device only, and says so', async () => {
        const it = setup();
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        await it.fix(fixAt(0, 0), it.ctl);
        await it.fix(fixAt(5, 7), it.ctl);
        await it.ctl.stop();

        expect(it.ctl.state.notes.saved).toMatchObject({ local: true });
        expect(it.ctl.state.recorder.phase).toBe('idle');
        expect(it.server.calls).toEqual([]);
        expect(await it.store.trips(GUEST)).toHaveLength(1);
    });

    it('sends an account’s walk at once: every point, then the end', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        await it.fix(fixAt(0, 0), it.ctl);
        await it.fix(fixAt(5, 7), it.ctl);
        await it.ctl.stop();

        expect(it.server.kinds()).toEqual(['put', 'points', 'end']);
        expect(it.ctl.state.notes.saved).toMatchObject({ local: false });
    });
});

/** A walk that is being recorded: the zone offer skipped, the device read, the button pressed. */
async function recording(options: Parameters<typeof setup>[0] = {}) {
    const it = setup(options);
    await it.store.putMeta('zone-offered', 'upload');
    await it.ctl.init();
    await it.ctl.pressRecord();
    return it;
}

/** `count` fixes five seconds apart and 7 m apart northwards, from `from` seconds (each is written when this returns). */
async function walkOn(
    it: Awaited<ReturnType<typeof recording>>,
    count: number,
    from = 0,
    extra = (_i: number) => ({}),
) {
    for (let i = 0; i < count; i++) await it.fix(fixAt(from + i * 5, i * 7, 0, extra(i)), it.ctl);
}

describe('a phone whose clock is behind the time of its fixes', () => {
    it('counts, saves and sends the whole walk, with the times of the fixes', async () => {
        const it = await recording({ discovered: ACCOUNT });
        for (let i = 0; i < 4; i++) {
            it.clock(i * 5 + 0.3);
            await it.stamped(fixAt(i * 5 + 5, i * 7), it.ctl);
        }
        expect(it.ctl.numbers()).toMatchObject({ status: 'recording', fixes: 4, timeMs: 15_000 });
        expect(it.ctl.numbers()!.distanceM).toBeCloseTo(21, 0);

        it.ctl.openFinish();
        expect(await it.ctl.saveFinish('')).toBe('saved');

        const { uuid } = it.ctl.state.trips[0]!;
        expect(it.server.kinds()).toEqual(['put', 'points', 'end']);
        expect(it.server.calls[0]!.body).toMatchObject({ started_at_ms: T0 + 5_000 });
        expect((it.server.calls[1]!.body as Array<{ t: number }>).map(({ t }) => t - T0)).toEqual([
            5_000, 10_000, 15_000, 20_000,
        ]);
        expect(it.server.trips.get(uuid)).toMatchObject({ endedAtMs: T0 + 20_000 });
    });

    it('keeps out a fix from before the press, which the map’s own dot has shown the clock to be behind', async () => {
        const it = setup();
        await it.ctl.init();
        await it.store.putMeta('zone-offered', true);
        it.clock(0.3);
        await it.stamped(fixAt(60, 0), it.ctl);
        it.clock(30);
        await it.ctl.pressRecord();
        it.clock(31);
        await it.stamped(fixAt(30 - 10 + 60, 0), it.ctl);
        expect(it.ctl.numbers()).toMatchObject({ status: 'waiting', fixes: 0 });
        it.clock(32);
        await it.stamped(fixAt(31.7 + 60, 5), it.ctl);
        expect(it.ctl.numbers()).toMatchObject({ status: 'recording', fixes: 1 });
    });
});

describe('pause and continue (R13)', () => {
    it('Pause stops the walk where it is and Continue records again; the status says which', async () => {
        const it = await recording();
        expect(it.ctl.numbers()!.status).toBe('waiting');
        await walkOn(it, 3);
        expect(it.ctl.numbers()!.status).toBe('recording');

        await it.ctl.pressPause();
        expect(it.ctl.state.recorder.phase).toBe('paused');
        expect(it.ctl.numbers()!.status).toBe('paused');

        await it.ctl.pressPause();
        expect(it.ctl.state.recorder.phase).toBe('recording');
        expect(it.ctl.numbers()!.status).toBe('recording');
    });

    it('is a pause with no fixes too, and the status is paused, not waiting', async () => {
        const it = await recording();
        await it.ctl.pressPause();
        expect(it.ctl.numbers()!.status).toBe('paused');
    });

    it('does not start a recording over a paused one', async () => {
        const it = await recording();
        await walkOn(it, 2);
        await it.ctl.pressPause();
        await it.ctl.pressRecord();
        expect(it.ctl.state.recorder.phase).toBe('paused');
        expect(await it.store.trips(GUEST)).toHaveLength(1);
    });

    it('keeps the tab lock while paused, so a second tab cannot start another walk', async () => {
        const it = await recording();
        const released = vi.spyOn(it.deps.lock, 'release');
        await walkOn(it, 2);
        await it.ctl.pressPause();
        expect(released).not.toHaveBeenCalled();
        await it.ctl.stop();
        expect(released).toHaveBeenCalled();
    });

    it('is paused by a permission taken away, says so, and Continue asks the browser again even though the note says denied', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.denied();
        await it.ctl.recorder.idle();

        expect(it.ctl.state.recorder.phase).toBe('paused');
        expect(it.ctl.state.permission).toBe('denied');
        await it.ctl.pressPause();
        expect(it.ctl.state.recorder.phase).toBe('recording');
    });

    it('uploads a paused walk’s points as the upload mode says: the trip stays open on the server (no end)', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        await it.ctl.pressPause();
        it.clock(60);
        await it.ctl.syncNow();

        expect(it.server.kinds()).toEqual(['put', 'points']);
        expect(it.server.kinds()).not.toContain('end');
    });

    it('closes the "Still recording?" question when the person pauses, and asks nothing while paused', async () => {
        const it = await recording();
        await walkOn(it, 10);
        for (let i = 0; i < 400; i++) await it.fix(fixAt(50 + i * 5, 63 + (i % 2)), it.ctl);
        expect(it.ctl.state.dialog).toEqual({ kind: 'still' });

        await it.ctl.pressPause();
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.state.recorder.still).toBe(false);
    });
});

describe('the walk’s numbers (R36)', () => {
    it('has no numbers while there is no walk', async () => {
        const it = setup();
        await it.ctl.init();
        expect(it.ctl.numbers()).toBeNull();
    });

    it('gives time without the pauses, the whole walk’s distance, the height of the latest fix and the ascent so far from the core', async () => {
        const it = await recording({ real: true });
        // 100, 104 and 109 m: three fixes 7 m apart, the clock started at the first.
        await it.fix(fixAt(0, 0, 0, { ele: 100 }), it.ctl);
        await it.fix(fixAt(5, 7, 0, { ele: 104 }), it.ctl);
        await it.fix(fixAt(10, 14, 0, { ele: 109 }), it.ctl);
        it.clock(30);

        const numbers = it.ctl.numbers(T0 + 30_000)!;
        expect(numbers).toMatchObject({ status: 'recording', timeMs: 30_000, heightM: 109, fixes: 3 });
        expect(numbers.distanceM).toBeCloseTo(14, 0);
        // The median of three is 104, then 100 to 109: 9 m, counted in steps of 3 m from 100: 100, 104 (4), 109 (5).
        expect(numbers.ascentM).toBeCloseTo(9, 9);

        await it.ctl.pressPause();
        expect(it.ctl.numbers(T0 + 9_999_999)!.timeMs).toBe(30_000);
    });

    it('works the ascent out once for each fix, not at every draw', async () => {
        const it = setup();
        const ascent = vi.fn(() => 5);
        const heights = { ascent, smoothHeights: () => null };
        it.deps.core = async () => ({ ...followsNothing, distance: haversine, ...heights, gpx: () => null });
        await it.store.putMeta('zone-offered', 'upload');
        const { ctl } = it;
        await ctl.init();
        await ctl.pressRecord();
        await it.fix(fixAt(0, 0, 0, { ele: 100 }), ctl);
        await it.fix(fixAt(5, 7, 0, { ele: 110 }), ctl);

        for (let i = 0; i < 5; i++) expect(ctl.numbers()!.ascentM).toBe(5);
        expect(ascent).toHaveBeenCalledTimes(1);
        await it.fix(fixAt(10, 14, 0, { ele: 112 }), ctl);
        ctl.numbers();
        expect(ascent).toHaveBeenCalledTimes(2);
    });

    it('counts each segment alone: the stretch between a pause and Continue adds no ascent and no distance', async () => {
        const it = await recording({ real: true });
        await it.fix(fixAt(0, 0, 0, { ele: 100 }), it.ctl);
        await it.fix(fixAt(5, 7, 0, { ele: 110 }), it.ctl);
        await it.ctl.pressPause();
        await it.ctl.pressPause();
        await it.fix(fixAt(300, 9000, 0, { ele: 500 }), it.ctl);
        await it.fix(fixAt(305, 9007, 0, { ele: 505 }), it.ctl);

        const numbers = it.ctl.numbers()!;
        expect(numbers.ascentM).toBeCloseTo(15, 9);
        expect(numbers.distanceM).toBeCloseTo(14, 0);
    });

    it('is a dash (null) for the height and the ascent where the device gave none, and waits for elevation', async () => {
        const it = await recording({ real: true });
        await walkOn(it, 3);
        const numbers = it.ctl.numbers()!;

        expect(numbers.heightM).toBeNull();
        expect(numbers.ascentM).toBeNull();
        expect(numbers.profile).toEqual({ state: 'waiting' });
    });

    it('draws the profile once two fixes have a height: the fixes with one, in order, at most 300 of them', async () => {
        const it = await recording({ real: true });
        await it.fix(fixAt(0, 0, 0, { ele: 100 }), it.ctl);
        expect(it.ctl.numbers()!.profile).toEqual({ state: 'waiting' });
        await it.fix(fixAt(5, 7), it.ctl); // no height: not a sample
        await it.fix(fixAt(10, 14, 0, { ele: 103 }), it.ctl);

        expect(it.ctl.numbers()!.profile).toEqual({ state: 'drawn', samples: [100, 103] });
        // The latest fix has none: the height is a dash, though the walk has heights.
        await it.fix(fixAt(15, 21), it.ctl);
        expect(it.ctl.numbers()!.heightM).toBeNull();
    });

    // R48, as the server stores it: by the fixes' times a bump of three fixes is gone, where a line without times keeps it.
    it('smooths the heights by the fixes’ times: the ascent, the profile and the height are what the server will store', async () => {
        const it = await recording({ real: true });
        const heights = [100, 100, 100, 100, 100, 140, 140, 140, 100, 100, 100, 100, 160];
        for (const [i, ele] of heights.entries()) await it.fix(fixAt(i * 5, i * 7, 0, { ele }), it.ctl);

        const numbers = it.ctl.numbers()!;
        expect(numbers.ascentM).toBe(0);
        // The latest fix read 160 m: the height shown is the smoothed one, and so is every sample of the profile.
        expect(numbers.heightM).toBe(100);
        expect(numbers.profile).toEqual({ state: 'drawn', samples: heights.map(() => 100) });
    });

    it('keeps smoothing by time after the page was opened again in the middle of the walk', async () => {
        const it = await recording({ real: true });
        const heights = [100, 100, 100, 100, 100, 140, 140, 140, 100, 100, 100];
        for (const [i, ele] of heights.entries()) await it.fix(fixAt(i * 5, i * 7, 0, { ele }), it.ctl);

        const again = createController(it.deps);
        await again.init();
        await vi.waitFor(() => expect(again.numbers()).not.toBeNull());

        expect(again.numbers()).toMatchObject({ ascentM: 0, heightM: 100 });
    });

    it('takes the hidden stretches in: the numbers are the whole walk’s (R19)', async () => {
        const it = await recording();
        await it.store.putZone(zoneAtStart());
        await it.ctl.zonesChanged();
        await walkOn(it, 3);

        expect(it.ctl.numbers()!.distanceM).toBeCloseTo(14, 0);
        expect(it.ctl.numbers()!.fixes).toBe(3);
        expect(await it.store.queueLength(it.ctl.recorder.state.trip!.uuid)).toBe(0);
    });

    it('says what the texts of the profile and the numbers are in the language’s way of writing them', async () => {
        const it = await recording({ real: true });
        await it.fix(fixAt(0, 0, 0, { ele: 100.4 }), it.ctl);
        await it.fix(fixAt(5, 1500, 0, { ele: 121 }), it.ctl);
        it.clock(3_725);

        const numbers = it.ctl.numbers(T0 + 3_725_000)!;
        const nbNumber = (value: number, options?: Intl.NumberFormatOptions) =>
            new Intl.NumberFormat('nb-NO', options).format(value);
        expect(numbersText(numbers, nbNumber)).toEqual({
            time: '01:02:05',
            distance: '1,50\u00a0km',
            ascent: '21\u00a0m',
            height: '121\u00a0m',
        });
    });
});

/** A hidden zone at the walk's start, as the zone editor would make it. */
function zoneAtStart(): Zone {
    return { id: 1, lat: START.lat, lon: START.lon, radius: 1000, shift: { bearing: 0, fraction: 0.3 } };
}

describe('Finish (R13, R37)', () => {
    it('only opens the dialog: the walk goes on recording behind it and the numbers are live', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.ctl.openFinish();

        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
        expect(it.ctl.state.recorder.phase).toBe('recording');
        await it.fix(fixAt(15, 21), it.ctl);
        expect(it.ctl.numbers()!.fixes).toBe(4);
        expect(it.ctl.state.recorder.trip?.running).toBe(true);
        expect(it.server.calls).toEqual([]);
    });

    it('leaves a paused walk paused', async () => {
        const it = await recording();
        await walkOn(it, 3);
        await it.ctl.pressPause();
        it.ctl.openFinish();

        expect(it.ctl.state.dialog).toMatchObject({ kind: 'finish' });
        expect(it.ctl.state.recorder.phase).toBe('paused');
    });

    it('is not opened over another question, nor when there is no walk', async () => {
        const idle = setup();
        await idle.ctl.init();
        idle.ctl.openFinish();
        expect(idle.ctl.state.dialog).toBeNull();

        const it = await recording();
        it.ctl.openFinish();
        it.ctl.openFinish();
        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
    });

    it('is closed by Back, its close button and Escape (the dialog’s own close) with nothing changed', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.ctl.openFinish();
        it.ctl.closeFinish();
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.state.recorder.phase).toBe('recording');
        expect((await it.store.trips(GUEST))[0]!.running).toBe(true);

        it.ctl.openFinish();
        it.ctl.closeDialog();
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.state.recorder.phase).toBe('recording');
    });

    it('with fewer than two fixes cannot be saved: nothing ends, and Discard and Back are what is left', async () => {
        const it = await recording();
        await walkOn(it, 1);
        it.ctl.openFinish();

        expect(it.ctl.numbers()!.fixes).toBe(1);
        expect(await it.ctl.saveFinish('Tur')).toBe('too-short');
        expect(it.ctl.state.recorder.phase).toBe('recording');
        expect(it.ctl.state.dialog).toMatchObject({ kind: 'finish' });
        expect((await it.store.trips(GUEST))[0]!.running).toBe(true);
    });

    it('Save ends the trip as stop did and shows what was saved', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.clock(20);
        it.ctl.openFinish();
        expect(await it.ctl.saveFinish('')).toBe('saved');

        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.state.recorder.phase).toBe('idle');
        expect(it.ctl.state.notes.saved).toMatchObject({ local: true, name: '18. des.' });
        const [saved] = await it.store.trips(GUEST);
        expect(saved).toMatchObject({ running: false, endedAtMs: T0 + 20_000, runMs: 20_000 });
        expect(saved!.typedName).toBeUndefined();
    });

    it('sends a typed name with the end, in the same PATCH, tidied: control characters out, ends trimmed, at most 120 characters', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.ctl.openFinish();
        const typed = `  Tur\u0007til\ntoppen ${'å'.repeat(200)}  `;
        await it.ctl.saveFinish(typed);

        const end = it.server.calls.find((call) => call.kind === 'end')!;
        const name = (end.body as { name: string }).name;
        expect(name.startsWith('Tur til toppen å')).toBe(true);
        expect(Array.from(name)).toHaveLength(120);
        expect(name).not.toMatch(/\p{Cc}/u);
        // The saved note shows the person's name, and it is the walk's name on the device from then on.
        expect(it.ctl.state.notes.saved!.name).toBe(name);
        expect((await it.store.trips(ME))[0]!.typedName).toBe(name);
    });

    it('sends no name when the field was left empty, so the server names the trip (R16)', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.ctl.openFinish();
        await it.ctl.saveFinish('   ');

        const end = it.server.calls.find((call) => call.kind === 'end')!;
        expect(end.body).not.toHaveProperty('name');
    });

    it('keeps a guest’s typed name as typed', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.ctl.openFinish();
        await it.ctl.saveFinish('Rundt vannet');

        expect(it.ctl.state.notes.saved).toMatchObject({ name: 'Rundt vannet', local: true });
        expect((await it.store.trips(GUEST))[0]!.typedName).toBe('Rundt vannet');
    });

    it('stays in the dialog, with the walk going on, when the end cannot be written; Download still works', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.ctl.openFinish();
        const update = it.store.updateTrip.bind(it.store);
        it.store.updateTrip = async () => {
            throw new Error('the storage is full');
        };

        expect(await it.ctl.saveFinish('Tur')).toBe('failed');
        expect(it.ctl.state.notes.finishFailed).toBe(true);
        expect(it.ctl.state.dialog).toMatchObject({ kind: 'finish' });
        expect(it.ctl.state.recorder.phase).toBe('recording');
        await it.ctl.downloadWalk('Tur');
        expect(it.log.downloads).toHaveLength(1);

        it.store.updateTrip = update;
        expect(await it.ctl.saveFinish('Tur')).toBe('saved');
        expect(it.ctl.state.notes.finishFailed).toBe(false);
    });

    it('Download GPX is the device’s original, hidden fixes included, named after the typed name or the day, and ends nothing', async () => {
        const it = await recording();
        await it.store.putZone(zoneAtStart());
        await it.ctl.zonesChanged();
        await walkOn(it, 3);
        it.ctl.openFinish();

        await it.ctl.downloadWalk('Tur til: toppen');
        await it.ctl.downloadWalk('');
        expect(it.log.downloads.map((one) => one.name)).toEqual([
            'turlink-Tur-til-toppen.gpx',
            'turlink-2026-12-18.gpx',
        ]);
        // Every original is in the file (the stand-in writes how many), the hidden ones too.
        expect(it.log.downloads[0]!.text).toBe('GPX Tur til: toppen 3');
        expect(it.ctl.state.recorder.phase).toBe('recording');
        expect(it.ctl.state.dialog).toMatchObject({ kind: 'finish' });
    });

    it('offers the name the trip gets otherwise as the placeholder: the day, as the device makes it', async () => {
        const it = await recording();
        expect(it.ctl.walkName()).toBe('18. des.');
        const none = setup();
        await none.ctl.init();
        expect(none.ctl.walkName()).toBe('');
    });
});

describe('Discard (R13)', () => {
    /** A finish dialog over a walk with three fixes, at the confirmation. */
    async function atConfirmation(options: Parameters<typeof setup>[0] = {}) {
        const it = await recording(options);
        await walkOn(it, 3);
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        return it;
    }

    it('honours Back during the recorder’s final read of a device-only walk', async () => {
        const h = await atConfirmation({ discovered: ACCOUNT });
        const uuid = h.ctl.recorder.state.trip!.uuid;
        const read = h.store.trip.bind(h.store);
        let release!: () => void;
        vi.spyOn(h.store, 'trip')
            .mockImplementationOnce(read)
            .mockImplementationOnce(async (id) => {
                await new Promise<void>((resolve) => (release = resolve));
                return read(id);
            });
        const pending = h.ctl.confirmDiscard();
        await vi.waitFor(() => expect(release).toBeDefined());
        h.ctl.closeFinish();
        release();
        await pending;
        expect(h.ctl.recorder.state.phase).toBe('recording');
        expect(h.ctl.state.notes.discarded).toBe(false);
        expect(await h.store.fixes(uuid)).toHaveLength(3);
        expect(h.server.calls).toEqual([]);
    });

    it('keeps a failed device discard retryable without uploading an unsent account walk', async () => {
        const h = await atConfirmation({ discovered: ACCOUNT });
        const uuid = h.ctl.recorder.state.trip!.uuid;
        h.clock(20); // These points are ready for upload if Discard incorrectly runs sync.
        vi.spyOn(h.store, 'deleteTrip').mockRejectedValueOnce(new Error('busy'));
        await h.ctl.confirmDiscard();
        expect(h.server.calls).toEqual([]);
        expect(h.ctl.state.notes).toMatchObject({ discarded: false, finishFailed: true });
        expect(h.ctl.recorder.state.phase).toBe('recording');
        expect(await h.store.fixes(uuid)).toHaveLength(3);
        await h.ctl.confirmDiscard();
        expect(h.ctl.state.notes).toMatchObject({ discarded: true, finishFailed: false });
        expect(await h.store.fixes(uuid)).toEqual([]);
        expect(h.server.calls).toEqual([]);
    });

    it('requires a new discard choice after the same account signs back in', async () => {
        const h = await atConfirmation({ discovered: ACCOUNT });
        const uuid = h.ctl.recorder.state.trip!.uuid;
        let generation = 1;
        h.deps.generation = () => generation;
        h.ctl.closeFinish();
        await h.ctl.requestDiscard();
        generation++;
        await h.ctl.confirmDiscard();
        expect(h.ctl.recorder.state.trip?.uuid).toBe(uuid);
        expect(h.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
        await h.ctl.requestDiscard();
        await h.ctl.confirmDiscard();
        expect(h.ctl.state.notes.discarded).toBe(true);
    });

    it('asks once: the confirmation is a step of the dialog, and Back goes to the dialog, not out of it', async () => {
        const it = await atConfirmation();
        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'discard', where: 'device' });
        expect(it.ctl.state.recorder.phase).toBe('recording');

        it.ctl.closeFinish();
        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
        // Escape is the same one step back, then out.
        await it.ctl.requestDiscard();
        it.ctl.closeDialog();
        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
        it.ctl.closeDialog();
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.state.recorder.phase).toBe('recording');
    });

    it.each(['closeFinish', 'closeDialog'] as const)(
        'a discard marker that commits after %s still stops the exact walk before the next upload',
        async (close) => {
            const h = await recording({ discovered: ACCOUNT });
            await walkOn(h, 3);
            h.clock(20);
            await h.ctl.syncNow();
            h.ctl.openFinish();
            await h.ctl.requestDiscard();
            expect(h.ctl.state.dialog).toMatchObject({ where: 'account' });
            const uuid = h.ctl.recorder.state.trip!.uuid;
            const put = h.store.enqueueDiscard.bind(h.store);
            let resume!: () => void;
            h.store.enqueueDiscard = async (owner, uuid, current, ...rest) => {
                if (!current()) return false;
                await new Promise<void>((resolve) => (resume = resolve));
                return put(owner, uuid, () => true, ...rest);
            };
            const pending = h.ctl.confirmDiscard();
            await vi.waitFor(() => expect(resume).toBeDefined());
            h.ctl[close]();
            resume();
            await pending;
            h.clock(120);
            await h.ctl.syncNow();
            expect(h.ctl.recorder.state.phase).toBe('idle');
            expect(h.ctl.state.dialog).toBeNull();
            expect(await h.store.trip(uuid)).toBeUndefined();
            expect(await h.store.fixes(uuid)).toEqual([]);
            expect(await pendingDiscards(h.store, ME)).toEqual([]);
            expect(h.server.kinds()).toEqual(['put', 'points', 'remove']);
        },
    );

    it('cancels a discard closed before its marker write begins', async () => {
        const h = await recording({ discovered: ACCOUNT });
        await walkOn(h, 3);
        h.clock(20);
        await h.ctl.syncNow();
        h.ctl.openFinish();
        await h.ctl.requestDiscard();
        const enqueue = h.store.enqueueDiscard.bind(h.store);
        let resume!: () => void;
        h.store.enqueueDiscard = async (...args) => {
            await new Promise<void>((resolve) => (resume = resolve));
            return enqueue(...args);
        };
        const pending = h.ctl.confirmDiscard();
        await vi.waitFor(() => expect(resume).toBeDefined());
        h.ctl.closeDialog();
        expect(h.ctl.canLogout()).toBe(true);
        resume();
        await pending;
        h.store.enqueueDiscard = enqueue;
        expect(await pendingDiscards(h.store, ME)).toEqual([]);
        expect(h.ctl.recorder.state.phase).toBe('recording');
    });

    it('retires a guest discard prompt on late sign-in and allows a fresh choice for that walk', async () => {
        const h = await atConfirmation();
        h.remember(7);
        await h.ctl.accountFound(ACCOUNT);
        expect(h.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
        await h.ctl.confirmDiscard();
        expect(h.ctl.recorder.state.trip?.owner).toBe(GUEST);
        await h.ctl.requestDiscard();
        await h.ctl.confirmDiscard();
        expect(h.ctl.recorder.state.phase).toBe('idle');
        expect(await h.store.trips(GUEST)).toEqual([]);
        expect(h.server.calls).toEqual([]);
    });

    async function slowDiscard() {
        const h = await recording({ discovered: ACCOUNT });
        await walkOn(h, 3);
        h.clock(20);
        await h.ctl.syncNow();
        h.ctl.openFinish();
        await h.ctl.requestDiscard();
        const put = h.store.enqueueDiscard.bind(h.store);
        let commit!: () => void;
        let fail!: () => void;
        h.store.enqueueDiscard = async (owner, uuid, current, ...rest) => {
            if (!current()) return false;
            await new Promise<void>((resolve, reject) => {
                commit = resolve;
                fail = () => reject(new Error('busy'));
            });
            return put(owner, uuid, () => true, ...rest);
        };
        const pending = h.ctl.confirmDiscard();
        await vi.waitFor(() => expect(commit).toBeDefined());
        return { h, pending, commit, fail, put };
    }

    it('never saves a walk that is already committing a discard after Back', async () => {
        const { h, pending, commit } = await slowDiscard();
        h.ctl.closeFinish();
        const save = h.ctl.saveFinish('Already discarded');
        await h.ctl.recorder.idle();
        commit();
        await pending;
        expect(await save).toBe('busy');
        expect(h.ctl.state.notes.saved).toBeNull();
        expect(h.ctl.state.notes.discarded).toBe(true);
        expect(h.server.kinds()).toEqual(['put', 'points', 'remove']);
    });

    it.each([0, 1, 2])('keeps a failed discard retryable after %i steps back', async (steps) => {
        const { h, pending, fail, put } = await slowDiscard();
        for (let i = 0; i < steps; i++) h.ctl.closeDialog();
        fail();
        await pending;
        expect(h.ctl.recorder.state.phase).toBe('recording');
        expect(h.ctl.state.notes.finishFailed).toBe(true);
        expect(await pendingDiscards(h.store, ME)).toEqual([]);
        h.store.enqueueDiscard = put;
        h.ctl.openFinish();
        await h.ctl.requestDiscard();
        await h.ctl.confirmDiscard();
        expect(h.ctl.recorder.state.phase).toBe('idle');
        expect(h.ctl.state.notes.finishFailed).toBe(false);
    });
    it('releases a cancelled Discard before a stalled upload returns and ignores its queued work', async () => {
        const h = await atConfirmation({ discovered: ACCOUNT });
        const uuid = h.ctl.recorder.state.trip!.uuid;
        let release!: () => void;
        const holding = h.ctl.sync.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        await vi.waitFor(() => expect(release).toBeDefined());
        const pending = h.ctl.confirmDiscard();
        h.ctl.closeFinish();
        h.ctl.closeFinish();
        expect(h.ctl.canLogout()).toBe(true);
        await h.ctl.pressPause();
        expect(h.ctl.state.recorder.phase).toBe('paused');
        h.ctl.openFinish();
        const save = h.ctl.saveFinish('Keep the walk');
        await vi.waitFor(async () =>
            expect(await h.store.trip(uuid)).toMatchObject({ running: false, typedName: 'Keep the walk' }),
        );
        release();
        await Promise.all([holding, pending, save]);
        expect(await h.store.fixes(uuid)).toHaveLength(3);
        expect(await pendingDiscards(h.store, ME)).toEqual([]);
        expect(h.server.kinds()).not.toContain('remove');
    });

    it('takes several presses on a waiting Discard as one, also when it fails', async () => {
        const h = await atConfirmation({ discovered: ACCOUNT });
        const uuid = h.ctl.recorder.state.trip!.uuid;
        let release!: () => void;
        const holding = h.ctl.sync.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        await vi.waitFor(() => expect(release).toBeDefined());
        const failing = [vi.spyOn(h.store, 'deleteTrip'), vi.spyOn(h.store, 'enqueueDiscard')];
        for (const write of failing) write.mockRejectedValueOnce(new Error('busy'));
        const presses = [h.ctl.confirmDiscard(), h.ctl.confirmDiscard(), h.ctl.confirmDiscard()];
        release();
        await Promise.all([holding, ...presses]);
        expect(h.ctl.state.notes.finishFailed).toBe(true);
        expect(h.ctl.recorder.state.trip?.uuid).toBe(uuid);
        expect(await h.store.fixes(uuid)).toHaveLength(3);
        // A press after the refusal was shown is a new decision.
        for (const write of failing) write.mockRestore();
        await h.ctl.confirmDiscard();
        expect(h.ctl.state.recorder.phase).toBe('idle');
        expect(h.ctl.state.notes.discarded).toBe(true);
    });

    it('a discard waiting on the upload cannot discard a new account’s walk', async () => {
        const h = await atConfirmation({ discovered: ACCOUNT });
        const old = h.ctl.recorder.state.trip!;
        let release!: () => void;
        const holding = h.ctl.sync.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        await vi.waitFor(() => expect(release).toBeDefined());
        const pending = h.ctl.confirmDiscard();
        h.remember(8);
        const changed = h.ctl.accountFound(accountOf(8));
        await vi.waitFor(async () => expect(await h.store.trip(old.uuid)).toMatchObject({ running: false }));
        await h.ctl.pressRecord();
        const next = h.ctl.recorder.state.trip!;
        expect(next.owner).toBe(accountOwner(8));
        await walkOn(h, 2, (next.startedAtMs - T0) / 1000);
        release();
        await Promise.all([holding, pending, changed]);
        expect(h.ctl.recorder.state.trip?.uuid).toBe(next.uuid);
        expect(await h.store.fixes(next.uuid)).toHaveLength(2);
        expect(h.ctl.state.notes.discarded).toBe(false);
        expect(await pendingDiscards(h.store, accountOwner(8))).toEqual([]);
    });

    it('does not apply a confirmation to a replacement UUID with the same destination', async () => {
        const h = await atConfirmation({ discovered: ACCOUNT });
        const old = h.ctl.recorder.state.trip!;
        await h.ctl.recorder.rekey(old.uuid, 'replacement');
        await h.ctl.confirmDiscard();
        expect(h.ctl.recorder.state.trip?.uuid).toBe('replacement');
        expect(await h.store.fixes('replacement')).toHaveLength(3);
        expect(h.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
    });

    it('deletes a walk the server never heard of on the device alone, and sends nothing', async () => {
        const it = await atConfirmation();
        await it.ctl.confirmDiscard();

        expect(it.ctl.state.recorder.phase).toBe('idle');
        expect(it.ctl.state.dialog).toBeNull();
        expect(await it.store.trips(GUEST)).toEqual([]);
        expect(it.ctl.state.notes).toMatchObject({ discarded: true, discardWaiting: false, saved: null });
        expect(it.server.calls).toEqual([]);
        expect(it.ctl.state.trips).toEqual([]);
    });

    it('says where the walk goes: the account too once the server may hold the trip', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.clock(20);
        await it.ctl.syncNow(); // the PUT and the points go; the walk is still being recorded
        it.ctl.openFinish();
        await it.ctl.requestDiscard();

        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'discard', where: 'account' });
    });

    it('asks again when the answer to "where" changed while the question was up: the person confirms what is true', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'discard', where: 'device' });

        // The upload reached the server meanwhile: the trip is there now.
        it.clock(20);
        await it.ctl.syncNow();
        await it.ctl.confirmDiscard();
        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'discard', where: 'account' });
        expect(it.ctl.state.recorder.phase).toBe('recording');
        expect(await it.store.trips(ME)).toHaveLength(1);
        expect(it.server.kinds()).not.toContain('remove');

        await it.ctl.confirmDiscard();
        expect(it.ctl.state.recorder.phase).toBe('idle');
        expect(it.server.kinds()).toContain('remove');
    });

    it('deletes the trip on the device and the server, and nothing of the walk is sent afterwards', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.clock(20);
        await it.ctl.syncNow();
        const uuid = it.ctl.state.recorder.trip!.uuid;
        // Fixes after the last batch: unsent when the walk is discarded.
        await it.fix(fixAt(20, 21), it.ctl);
        await it.fix(fixAt(25, 28), it.ctl);
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        await it.ctl.confirmDiscard();

        expect(it.server.kinds()).toEqual(['put', 'points', 'remove']);
        expect(it.server.trips.has(uuid)).toBe(false);
        expect(await it.store.trips(ME)).toEqual([]);
        expect(await it.store.fixes(uuid)).toEqual([]);
        expect(await it.store.queueLength(uuid)).toBe(0);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
        expect(it.ctl.state.notes).toMatchObject({ discarded: true, discardWaiting: false });
        // Later rounds have nothing to send for it.
        it.clock(120);
        await it.ctl.syncNow();
        expect(it.server.kinds()).toEqual(['put', 'points', 'remove']);
    });

    it('is the person’s own deletion: a walk with fixes the server never got is deleted, not kept as R24 would keep it', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.clock(20);
        await it.ctl.syncNow();
        await it.fix(fixAt(20, 21), it.ctl);
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        await it.ctl.confirmDiscard();

        expect(await it.store.trips(ME)).toEqual([]);
        expect(it.ctl.state.trips).toEqual([]);
    });

    it('still deletes there when the answer to the PUT was lost: the server may hold the trip', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.server.refuse({ status: 0 }, 'put');
        it.clock(20);
        await it.ctl.syncNow();
        expect(await it.store.trips(ME)).toMatchObject([{ created: false, putSent: true }]);

        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        expect(it.ctl.state.dialog).toMatchObject({ step: 'discard', where: 'account' });
        // The network was down a moment ago (the backoff has run out): the delete goes, not another PUT.
        it.clock(20 + 16);
        await it.ctl.confirmDiscard();
        expect(it.server.kinds()).toContain('remove');
    });

    it('recovers another tab’s discarded notices on refresh after a failed companion read', async () => {
        const h = setup({ discovered: ACCOUNT });
        await h.ctl.init();
        const other = createController(h.deps);
        await other.init();
        const get = h.store.meta.bind(h.store);
        let fail = true;
        h.store.meta = async <T>(key: string) => {
            if (fail && key === ownerKey('discards:withdrawals', ME)) throw new Error('busy');
            return get<T>(key);
        };
        try {
            await queueDiscard({ ...h.store, meta: get }, ME, 'late', undefined, null);
            h.server.refuse({ status: 0 }, 'remove');
            await other.syncNow();
            expect(other.withdrawals.withdrawing).toBe(false);
            fail = false;
            await other.syncNow();
            await vi.waitFor(() => expect(other.withdrawals.withdrawing).toBe(true));
            fail = true;
            await other.syncNow();
            expect(other.withdrawals.withdrawing).toBe(true);
            fail = false;
            await settleDiscard(h.store, ME, 'late');
            await other.syncNow();
            await vi.waitFor(() => expect(other.withdrawals.withdrawing).toBe(false));
        } finally {
            h.ctl.dispose();
            other.dispose();
            localStorage.clear();
        }
    });
    it('an interrupted removal cannot overrule an already committed discard notice', async () => {
        const h = setup({ discovered: ACCOUNT });
        const pub = {
            generation: 'a'.repeat(64),
            epoch: 1,
            permit: 'permit',
            authority: 'authority',
            fence: 'fence',
            renewAt: Date.now(),
            stopping: false,
        };
        await h.store.putTrip(tripRecord('cut', ME, { publication: pub, running: false }));
        await queueDiscard(h.store, ME, 'cut', undefined, null);
        const again = createController(h.deps);
        try {
            await again.init();
            expect(await again.withdrawalPending('cut')).toBe(true);
            await vi.waitFor(() => expect(again.withdrawals.withdrawing).toBe(true));
        } finally {
            h.ctl.dispose();
            again.dispose();
            localStorage.clear();
        }
    });
    it.each([false, true])(
        'retries a saved offline Stop after removing device data (ambiguous %s)',
        async (ambiguous) => {
            const h = await recording({ discovered: ACCOUNT });
            await walkOn(h, 3);
            h.clock(20);
            await h.ctl.syncNow();
            const uuid = h.ctl.recorder.state.trip!.uuid;
            const generation = 'f'.repeat(64);
            const publication = {
                generation,
                epoch: 2,
                permit: 'permit',
                authority: 'authority',
                fence: 'fence',
                renewAt: Date.now(),
                stopping: false,
                ...(ambiguous ? { confirmation: 'decision', priorEpoch: 1, priorConsent: 1 } : {}),
            };
            await h.store.updateTrip(uuid, { publication });
            const live = vi.fn(async (_uuid: string, _action: string, _body?: unknown): Promise<Reply> => ({
                status: 0,
            }));
            h.deps.api.live = live;
            await h.ctl.stopRecoveredSharing();
            h.ctl.openFinish();
            await h.ctl.saveFinish('Private');
            expect(h.ctl.withdrawals.withdrawing).toBe(true);
            await h.ctl.requestRemoveAll();
            await h.ctl.confirmRemoveAll();
            expect(await h.store.trips(ME)).toEqual([]);
            expect(await h.store.fixes(uuid)).toEqual([]);
            expect(await h.store.queueLength(uuid)).toBe(0);
            expect(await pendingDiscards(h.store, ME)).toEqual([]);
            h.ctl.dispose();
            localStorage.clear();
            const again = createController({ ...h.deps, settings: { ...h.deps.settings, upload: 'never' } });
            try {
                await again.init();
                await vi.waitFor(() => expect(again.withdrawals.withdrawing).toBe(true));
                live.mockClear();
                live.mockResolvedValue({ status: 204 });
                h.clock(200);
                await again.syncNow();
                expect(live.mock.calls.map(([id, action, body]) => [id, action, body])).toEqual([
                    [uuid, 'stop', { generation, epoch: 2, ...(ambiguous ? { confirmation: 'decision' } : {}) }],
                ]);
                expect(h.server.kinds()).not.toContain('remove');
                await vi.waitFor(() => expect(again.withdrawals.withdrawing).toBe(false));
                await again.syncNow();
                expect(live).toHaveBeenCalledOnce();
            } finally {
                again.dispose();
                localStorage.clear();
            }
        },
    );
    it('keeps the original and its queue if the live discard cannot be persisted', async () => {
        const h = await recording({ discovered: ACCOUNT });
        await walkOn(h, 3);
        h.clock(20);
        await h.ctl.syncNow();
        const uuid = h.ctl.recorder.state.trip!.uuid;
        const deadline = null;
        const publication = {
            generation: 'a'.repeat(64),
            epoch: 1,
            permit: 'permit',
            authority: 'authority',
            fence: 'fence',
            renewAt: Date.now(),
            stopping: true,
            withdrawalUntil: deadline,
        };
        await h.store.updateTrip(uuid, { publication });

        h.ctl.openFinish();
        await h.ctl.requestDiscard();
        h.store.enqueueDiscard = async (_, __, current) => {
            if (!current()) return false;
            throw new Error('full');
        };
        await h.ctl.confirmDiscard();
        expect(h.ctl.state.notes.finishFailed).toBe(true);
        expect(h.ctl.state.recorder.phase).toBe('recording');
        expect((await h.store.fixes(uuid)).length).toBeGreaterThan(0);
        expect(await pendingDiscards(h.store, ME)).toEqual([]);
        h.ctl.dispose();
    });
    it.each([false, true])(
        'reloads discarded notices even if localStorage was lost (uncertain %s)',
        async (uncertain) => {
            const h = await recording({ discovered: ACCOUNT });
            await walkOn(h, 3);
            h.clock(20);
            await h.ctl.syncNow();
            const uuid = h.ctl.recorder.state.trip!.uuid;
            const deadline = uncertain ? null : Date.now() + 110000;
            const publication = {
                generation: 'a'.repeat(64),
                epoch: 1,
                permit: 'permit',
                authority: 'authority',
                fence: 'fence',
                renewAt: Date.now(),
                stopping: true,
                withdrawalUntil: deadline,
            };
            await h.store.updateTrip(uuid, { publication });
            h.server.refuse({ status: 0 }, 'remove');
            h.ctl.openFinish();
            await h.ctl.requestDiscard();
            await h.ctl.confirmDiscard();
            expect(await pendingDiscards(h.store, ME)).toEqual([uuid]);
            h.ctl.dispose();
            localStorage.clear();
            const again = createController(h.deps);
            try {
                await again.init();
                await vi.waitFor(() => expect(again.withdrawals.withdrawing).toBe(true));
                h.clock(80);
                await again.syncNow();
                await vi.waitFor(() => expect(again.withdrawals.withdrawing).toBe(false));
            } finally {
                again.dispose();
            }
        },
    );
    it('works offline: the delete is queued, the walk is gone here at once, and it is sent when the network is back', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.clock(20);
        await it.ctl.syncNow();
        const uuid = it.ctl.state.recorder.trip!.uuid;
        it.server.refuse({ status: 0 }, 'remove');
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        await it.ctl.confirmDiscard();

        expect(await it.store.trips(ME)).toEqual([]);
        expect(await pendingDiscards(it.store, ME)).toEqual([uuid]);
        expect(await it.ctl.withdrawalPending(uuid)).toBe(true);
        expect(it.ctl.state.notes).toMatchObject({ discarded: true, discardWaiting: true });

        // A reload does not lose it: a new controller over the same store sends it when the backoff is over.
        const again = createController(it.deps);
        await again.init();
        it.clock(20 + 15);
        await again.syncNow();
        expect(it.server.kinds().filter((kind) => kind === 'remove')).toHaveLength(2);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
        expect(await again.withdrawalPending(uuid)).toBe(false);
        it.deps.zonesAvailable = false;
        expect(await again.withdrawalPending(uuid)).toBeUndefined();
        expect(it.server.trips.has(uuid)).toBe(false);
    });

    it('is still sent after "Remove everything from this device": the entry holds only a uuid and survives it', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.clock(20);
        await it.ctl.syncNow();
        const uuid = it.ctl.state.recorder.trip!.uuid;
        it.server.refuse({ status: 0 }, 'remove');
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        await it.ctl.confirmDiscard();
        expect(await pendingDiscards(it.store, ME)).toEqual([uuid]);

        await it.ctl.requestRemoveAll();
        await it.ctl.confirmRemoveAll();
        expect(await pendingDiscards(it.store, ME)).toEqual([uuid]);

        it.clock(20 + 15);
        await it.ctl.syncNow();
        expect(it.server.trips.has(uuid)).toBe(false);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
    });

    it('clears the waiting note once the retry has gone through', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.clock(20);
        await it.ctl.syncNow();
        it.server.refuse({ status: 503 }, 'remove');
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        await it.ctl.confirmDiscard();
        expect(it.ctl.state.notes.discardWaiting).toBe(true);

        it.clock(20 + 15);
        await it.ctl.syncNow();
        expect(it.ctl.state.notes.discardWaiting).toBe(false);
    });

    it('discards a paused walk the same way', async () => {
        const it = await recording();
        await walkOn(it, 3);
        await it.ctl.pressPause();
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        await it.ctl.confirmDiscard();

        expect(it.ctl.state.recorder.phase).toBe('idle');
        expect(await it.store.trips(GUEST)).toEqual([]);
    });

    it('a walk with fewer than two fixes can be discarded too', async () => {
        const it = await recording();
        await walkOn(it, 1);
        it.ctl.openFinish();
        await it.ctl.requestDiscard();
        await it.ctl.confirmDiscard();
        expect(await it.store.trips(GUEST)).toEqual([]);
    });

    it('needs the dialog and its confirmation: nothing is deleted by a press that skipped the question', async () => {
        const it = await recording();
        await walkOn(it, 3);
        await it.ctl.confirmDiscard();
        expect(it.ctl.state.recorder.phase).toBe('recording');
        it.ctl.openFinish();
        await it.ctl.confirmDiscard();
        expect(it.ctl.state.recorder.phase).toBe('recording');
        expect(await it.store.trips(GUEST)).toHaveLength(1);
    });

    it('shows no toast and no note for the next walk: they belong to the one that was discarded', async () => {
        const it = await atConfirmation();
        await it.ctl.confirmDiscard();
        expect(it.ctl.state.notes.discarded).toBe(true);
        await it.ctl.pressRecord();
        expect(it.ctl.state.notes.discarded).toBe(false);
    });
});

describe('the reminder after 30 minutes of pause (R13)', () => {
    async function pausedFor(minutes: number) {
        const it = await recording();
        await walkOn(it, 3);
        it.clock(10);
        await it.ctl.pressPause();
        it.clock(10 + minutes * 60);
        it.ctl.tick();
        return it;
    }

    it('is a dialog with two answers, once, 30 minutes after the pause', async () => {
        const early = await pausedFor(29);
        expect(early.ctl.state.dialog).toBeNull();
        const it = await pausedFor(30);
        expect(it.ctl.state.dialog).toEqual({ kind: 'paused-reminder' });
        expect(it.ctl.state.recorder.phase).toBe('paused');
    });

    it('is closed by Escape and the walk stays paused, and it does not come again for this pause', async () => {
        const it = await pausedFor(31);
        it.ctl.closeDialog();
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.state.recorder.phase).toBe('paused');
        it.clock(10 + 120 * 60);
        it.ctl.tick();
        expect(it.ctl.state.dialog).toBeNull();
    });

    it('Continue goes on recording and Finish opens the finish dialog, still paused', async () => {
        const goes = await pausedFor(31);
        await goes.ctl.answerPausedReminder('continue');
        expect(goes.ctl.state.dialog).toBeNull();
        expect(goes.ctl.state.recorder.phase).toBe('recording');

        const ends = await pausedFor(31);
        await ends.ctl.answerPausedReminder('finish');
        expect(ends.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
        expect(ends.ctl.state.recorder.phase).toBe('paused');
    });

    it('waits behind another question and comes when it is closed', async () => {
        const it = await recording();
        await walkOn(it, 3);
        await it.ctl.pressPause();
        it.ctl.openFinish();
        it.clock(40 * 60);
        it.ctl.tick();
        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });

        it.ctl.closeFinish();
        it.ctl.tick();
        expect(it.ctl.state.dialog).toEqual({ kind: 'paused-reminder' });
    });

    it('is not written down as given while another question hides it: a reload then still shows it', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.clock(10);
        await it.ctl.pressPause();
        it.ctl.openFinish();
        it.clock(10 + 40 * 60);
        it.ctl.tick();
        await it.ctl.recorder.idle();
        expect(it.ctl.state.dialog).toEqual({ kind: 'finish', step: 'form' });
        expect((await it.store.trips(GUEST))[0]!.pauseReminded).toBe(false);

        // The page is closed with the question still up, and opened again: the reminder was never seen.
        const reloaded = createController(it.deps);
        await reloaded.init();
        expect(reloaded.state.dialog).toEqual({ kind: 'paused-reminder' });
        await reloaded.recorder.idle();
        expect((await it.store.trips(GUEST))[0]!.pauseReminded).toBe(true);
    });

    it('is shown at once for a walk found paused long ago after a reload, and not a second time', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.clock(10);
        await it.ctl.pressPause();
        it.clock(10 + 3 * 3600);

        const reloaded = createController(it.deps);
        await reloaded.init();
        expect(reloaded.state.recorder.phase).toBe('paused');
        expect(reloaded.state.dialog).toEqual({ kind: 'paused-reminder' });

        reloaded.closeDialog();
        await reloaded.recorder.idle();
        const third = createController(it.deps);
        await third.init();
        expect(third.state.recorder.phase).toBe('paused');
        expect(third.state.dialog).toBeNull();
    });

    it('comes back paused after a reload, asks nothing else, and records only at Continue', async () => {
        const it = await recording();
        await walkOn(it, 3);
        it.clock(10);
        await it.ctl.pressPause();
        it.clock(60);

        const reloaded = createController(it.deps);
        await reloaded.init();
        expect(reloaded.state.recorder.phase).toBe('paused');
        expect(reloaded.state.dialog).toBeNull();
        expect(reloaded.numbers(T0 + 9_999_999)!.status).toBe('paused');
        await reloaded.pressPause();
        expect(reloaded.state.recorder.phase).toBe('recording');
    });
});

describe('the first sign-in (R10a)', () => {
    it('asks once whether to move the device’s guest trips, and yes moves them to the account', async () => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 2);
        await it.ctl.init();

        expect(it.ctl.state.dialog).toEqual({ kind: 'adopt', count: 2 });
        await it.ctl.answerAdopt(true);
        expect(it.ctl.state.dialog).toBeNull();
        expect((await it.store.trips(ME)).map((trip) => trip.uuid).sort()).toEqual(['g0', 'g1']);
    });

    it('no changes nothing and is not asked again', async () => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 2);
        await it.ctl.init();
        await it.ctl.answerAdopt(false);

        expect(await it.store.trips(GUEST)).toHaveLength(2);
        const again = createController(it.deps);
        await again.init();
        expect(again.state.dialog).toBeNull();
    });

    it.each([
        ['yes', true],
        ['no', false],
    ])('asks about a trip recorded signed out after an earlier %s, and about that one only', async (_, yes) => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 1);
        await it.ctl.init();
        await it.ctl.answerAdopt(yes);

        // The login ended, a walk was recorded as a guest, and the same account signs in again.
        const later = tripRecord('later', GUEST, { startedAtMs: T0 + 86_400_000, endedAtMs: T0 + 90_000_000 });
        await it.store.putTrip(later);
        const again = createController(it.deps);
        await again.init();
        expect(again.state.dialog).toEqual({ kind: 'adopt', count: 1 });
        await again.answerAdopt(true);
        expect((await it.store.trip('later'))!.owner).toBe(ME);
        // What was said no to stays with the guest.
        expect((await it.store.trip('g0'))!.owner).toBe(yes ? ME : GUEST);
    });

    it('remembers every no: a later no does not bring the earlier trips back', async () => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 1);
        await it.ctl.init();
        await it.ctl.answerAdopt(false);
        await it.store.putTrip(tripRecord('later', GUEST));
        const second = createController(it.deps);
        await second.init();
        await second.answerAdopt(false);

        const third = createController(it.deps);
        await third.init();
        expect(third.state.dialog).toBeNull();
        expect(await it.store.trips(GUEST)).toHaveLength(2);
    });

    it('asks once more where an earlier version only wrote down that it had asked', async () => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 2);
        await it.store.putMeta(ownerKey('adopt-asked', ME), true);
        await it.ctl.init();
        expect(it.ctl.state.dialog).toEqual({ kind: 'adopt', count: 2 });
        await it.ctl.answerAdopt(false);

        const again = createController(it.deps);
        await again.init();
        expect(again.state.dialog).toBeNull();
    });

    it('takes a no for the account that gave it only', async () => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 1);
        await it.ctl.init();
        await it.ctl.answerAdopt(false);

        it.remember(8);
        const other = createController({ ...it.deps, discovered: accountOf(8) });
        await other.init();
        expect(other.state.dialog).toEqual({ kind: 'adopt', count: 1 });
    });

    it('moves what it asked about: not a walk that ended since, nor one that is gone', async () => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 2);
        await it.ctl.init();
        // Another tab, open since before the sign-in, removes a trip and ends a walk while the question is up.
        await it.store.deleteTrip('g0');
        await it.store.putTrip(tripRecord('since', GUEST));
        await it.ctl.answerAdopt(true);

        expect((await it.store.trips(ME)).map((trip) => trip.uuid)).toEqual(['g1']);
        expect((await it.store.trips(GUEST)).map((trip) => trip.uuid)).toEqual(['since']);
    });

    it('asks again when the device could not move the trips', async () => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 1);
        await it.ctl.init();
        const update = vi.spyOn(it.store, 'updateTrip').mockRejectedValueOnce(new Error('full'));
        await it.ctl.answerAdopt(true).catch(() => {});
        update.mockRestore();
        expect((await it.store.trip('g0'))!.owner).toBe(GUEST);

        const again = createController(it.deps);
        await again.init();
        expect(again.state.dialog).toEqual({ kind: 'adopt', count: 1 });
    });

    it('is not asked of a guest, or when there is nothing to move', async () => {
        const guest = setup();
        await guestTrips(guest.store, 2);
        await guest.ctl.init();
        expect(guest.ctl.state.dialog).toBeNull();

        const empty = setup({ discovered: ACCOUNT });
        await empty.ctl.init();
        expect(empty.ctl.state.dialog).toBeNull();
    });
});

describe('what the upload found out reaches the screen', () => {
    it('says a walk was kept as a new trip, when it was still being recorded', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(
            tripRecord('a', ME, { created: true, nextSeq: 0, nextN: 1, running: true, endedAtMs: undefined }),
        );
        await it.store.appendFix('a', { n: 0, t: T0, lat: 60, lon: 10, hidden: false });
        await it.store.queueAppend('a', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
        it.server.delete('a');
        await it.ctl.init();
        // A walk being recorded is sent at the upload's cadence (15 s).
        it.clock(15);
        await it.ctl.syncNow();

        expect(it.ctl.state.notes.keptAsNew).toBe(true);
    });

    it('does not send an ended walk again as a new trip when the server deleted it, and the list of trips takes it away when nothing of it is unsent', async () => {
        const it = setup({ discovered: ACCOUNT });
        // Every point is on the server already; only the end was refused with a 404.
        await it.store.putTrip(tripRecord('a', ME, { created: true, nextSeq: 1, nextN: 1 }));
        await it.store.queueAppend('a', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
        it.server.delete('a');
        await it.ctl.init();
        await it.ctl.syncNow();

        expect(it.ctl.state.notes.keptAsNew).toBe(false);
        expect(it.server.trips.size).toBe(0);
        // The server's list (stubbed) does not hold it any more: it leaves this device (R24).
        await it.ctl.refreshServerTrips();
        expect(await it.store.trip('a')).toBeUndefined();
        expect(it.ctl.state.trips).toEqual([]);
    });

    it('NEVER deletes a walk with unsent fixes because the server answered 404: it stays, unsent, marked, with its GPX (R24)', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(tripRecord('a', ME, { created: true, nextSeq: 0, nextN: 1 }));
        await it.store.appendFix('a', { n: 0, t: T0, lat: 60, lon: 10, hidden: false });
        await it.store.queueAppend('a', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
        it.server.delete('a');
        await it.ctl.init();
        await it.ctl.syncNow();
        await it.ctl.refreshServerTrips();
        await it.ctl.refreshServerTrips();

        expect(await it.store.trip('a')).toMatchObject({ failed: 'gone', nextSeq: 0 });
        expect(await it.store.queueLength('a')).toBe(1);
        expect(it.ctl.state.trips.map((trip) => trip.uuid)).toEqual(['a']);
        // Not sent again, as a new trip or as itself, and the GPX of its originals is still there.
        expect(it.server.trips.size).toBe(0);
        await it.ctl.exportTrip('a');
        expect(it.log.downloads).toHaveLength(1);
    });

    it('asks for a sign-in on a plain 401 and keeps everything', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(tripRecord('a', ME, { nextN: 3 }));
        await it.store.queueAppend('a', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
        it.server.refuse({ status: 401, body: { message: 'api.error.unauthenticated' } });
        await it.ctl.init();
        await it.ctl.syncNow();

        expect(it.ctl.state.notes.signin).toBe(true);
        expect(await it.store.trip('a')).toBeDefined();
    });

    it('says the account was deleted, and has removed what the device held for it', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(tripRecord('a', ME, { nextN: 3 }));
        await it.store.queueAppend('a', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
        it.server.refuse({ status: 401, body: { message: 'api.error.account_deleted' } });
        await it.ctl.init();
        await it.ctl.syncNow();

        expect(it.ctl.state.notes.accountDeleted).toBe(true);
        expect(await it.store.trips(ME)).toEqual([]);
        expect(it.log.cleared).toBe(1);
    });

    it('drops a shared review and its matching Follow when the recorder upload receives the deletion', async () => {
        const it = setup({ discovered: ACCOUNT, real: true });
        await it.store.putTrip(tripRecord('a', ME, { nextN: 3 }));
        await it.store.queueAppend('a', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
        it.deps.api.trip = async () => ({
            status: 200,
            body: {
                trip: { uuid: 'shared', access: 'friend', name: 'Walk', started_at_ms: T0 },
                track: { lon: [10, 10], lat: [60, 60.01], ele: [0, 1], starts: [0] },
            },
        });
        await it.ctl.init();
        expect(await it.ctl.trips.startFollow('shared')).toBe(true);
        await it.ctl.trips.openReview('shared');
        expect(it.ctl.trips.state.review?.status).toBe('ready');
        it.server.refuse({ status: 401, body: { message: 'api.error.account_deleted' } });
        await it.ctl.syncNow();
        expect(it.ctl.state.notes.accountDeleted).toBe(true);
        expect(it.ctl.trips.state.review).toBeNull();
        expect(it.ctl.trips.state.follow).toBeNull();
    });

    it('says the account was deleted at once when it was found out on arrival', async () => {
        const it = setup({ discovered: { kind: 'deleted', owner: GUEST } });
        await it.ctl.init();
        expect(it.ctl.state.notes.accountDeleted).toBe(true);
    });
});

describe('logging out', () => {
    it('sends what is queued for at most ten seconds, then logs out, and keeps the account’s walks locked to it', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(tripRecord('a', ME, { nextN: 3 }));
        await it.store.queueAppend('a', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
        await it.ctl.init();
        const denySession = vi.fn();
        Object.assign(it.ctl.state, { live: { denySession } });
        const conceal = vi.spyOn(it.ctl.trips, 'concealShared');
        await it.ctl.logout();
        expect(conceal).toHaveBeenCalledOnce();
        expect(denySession).toHaveBeenCalledOnce();

        expect(it.server.kinds()).toEqual(['put', 'points', 'end']);
        expect(it.log.logouts).toBe(1);
        expect(it.log.cleared).toBe(1);
        expect(it.log.navigated).toEqual(['/kart/']);
        expect((await it.store.trips(ME)).map((trip) => trip.uuid)).toEqual(['a']);
    });

    it.each(['flush', 'request'])('starts no walk while the logout waits for its %s', async (waiting) => {
        const h = setup({ discovered: ACCOUNT });
        await h.ctl.init();
        await h.store.putMeta('zone-offered', 'upload');
        let release!: (reply: Reply) => void;
        const held = new Promise<Reply>((resolve) => (release = resolve));
        const flush = vi.spyOn(h.ctl.sync, 'flush');
        if (waiting === 'flush') flush.mockImplementationOnce(async () => void (await held));
        const logout = vi.fn(() => held);
        h.deps.api.logout = logout;
        const leaving = h.ctl.logout();
        await vi.waitFor(() => expect(waiting === 'flush' ? flush : logout).toHaveBeenCalledOnce());
        await h.ctl.pressRecord();
        h.ctl.state.dialog = { kind: 'zone-offer' };
        await h.ctl.answerZoneOffer('skip');
        expect(h.ctl.state.recorder.phase).toBe('idle');
        expect(await h.store.allTrips()).toEqual([]);
        // A second press on Log out adds nothing to the first.
        await h.ctl.logout();
        // The logout failed: the person is still here, and Record works again.
        release({ status: 0 });
        await leaving;
        expect(logout).toHaveBeenCalledOnce();
        expect(h.ctl.state.notes.logoutFailed).toBe(true);
        await h.ctl.pressRecord();
        expect(h.ctl.state.recorder.phase).toBe('recording');
    });

    it('starts no walk on the page a finished logout is about to leave', async () => {
        const h = setup({ discovered: ACCOUNT });
        await h.ctl.init();
        await h.store.putMeta('zone-offered', 'upload');
        await h.ctl.logout();
        expect(h.log.navigated).toEqual(['/kart/']);
        await h.ctl.pressRecord();
        expect(h.ctl.state.recorder.phase).toBe('idle');
        expect(await h.store.allTrips()).toEqual([]);
        // Back can bring the page out of the browser's cache. Once its account is answered again, Record works.
        await h.ctl.accountFound(GUESTLY);
        await h.ctl.pressRecord();
        expect(h.ctl.state.recorder.phase).toBe('recording');
    });

    it.each(['started', 'failed'])('waits for a start that is under way (%s), and ends that walk', async (outcome) => {
        const h = setup({ discovered: ACCOUNT });
        let acquired!: (free: boolean) => void;
        const acquire = vi.fn(() => new Promise<boolean>((resolve) => (acquired = resolve)));
        h.deps.lock.acquire = acquire;
        await h.ctl.init();
        await h.store.putMeta('zone-offered', 'upload');
        const failing = outcome === 'failed';
        if (failing) vi.spyOn(h.store, 'putTrip').mockRejectedValueOnce(new Error('full'));
        const start = h.ctl.pressRecord().catch((error: Error) => error.message);
        await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
        const leaving = h.ctl.logout();
        await new Promise((resolve) => setTimeout(resolve));
        expect(h.log.logouts).toBe(0);
        acquired(true);
        expect(await start).toBe(failing ? 'full' : undefined);
        await leaving;
        expect(h.log.logouts).toBe(1);
        expect(h.ctl.state.recorder.phase).toBe('idle');
        expect((await h.store.allTrips()).filter((trip) => trip.running)).toEqual([]);
    });

    it('counts the active walk’s upload in the single ten-second logout budget', async () => {
        const h = await recording({ discovered: ACCOUNT });
        await walkOn(h, 2);
        const send = vi.fn(() => new Promise<Reply>(() => {}));
        h.server.api.put = send;
        let expire!: () => void;
        const timer = vi.fn((_ms: number) => new Promise<void>((resolve) => (expire = resolve)));
        h.deps.sleep = timer;
        const leaving = h.ctl.logout();
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        expect(timer).toHaveBeenCalledExactlyOnceWith(10_000);
        expect(h.log.logouts).toBe(0);
        expect(await h.store.trips(ME)).toMatchObject([{ running: false, nextN: 2 }]);
        expire();
        await leaving;
        expect(h.log.logouts).toBe(1);
        expect(h.log.navigated).toEqual(['/kart/']);
    });

    it.each(['before dispatch', 'before reply'])(
        'does not clear a replacement viewer when logout changes account %s',
        async (phase) => {
            const h = setup({ discovered: ACCOUNT });
            await h.ctl.init();
            const logout = vi.fn(async (_viewer?: number) => {
                h.remember(8);
                return { status: 204 };
            });
            h.deps.api.logout = logout;
            if (phase === 'before dispatch')
                vi.spyOn(h.ctl.sync, 'flush').mockImplementationOnce(async () => h.remember(8));
            await h.ctl.logout();
            expect(logout.mock.calls).toEqual(phase === 'before dispatch' ? [] : [[7]]);
            expect(h.deps.remembered()).toBe(8);
            expect(h.log.cleared).toBe(0);
            expect(h.log.navigated).toEqual([]);
        },
    );

    it('keeps a fresh session for the same account when a delayed logout resolves', async () => {
        const h = setup({ discovered: ACCOUNT });
        let generation = 0;
        h.deps.generation = () => generation;
        h.deps.api.logout = async () => {
            generation++;
            return { status: 204 };
        };
        await h.ctl.init();
        await h.ctl.logout();
        expect(h.log.cleared).toBe(0);
        expect(h.log.navigated).toEqual([]);
    });

    it('does not send logout for an unconfirmed map viewer', async () => {
        const h = setup({ discovered: { kind: 'offline', owner: ME, me: null } });
        await h.ctl.init();
        expect(h.ctl.canLogout()).toBe(false);
        await h.ctl.logout();
        expect(h.log.logouts).toBe(0);
    });

    it('logs out even when the upload does not finish in time', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(tripRecord('a', ME, { nextN: 3 }));
        await it.store.queueAppend('a', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
        it.server.api.put = () => new Promise<Reply>(() => {}); // never answers
        it.deps.sleep = async () => {}; // and the ten seconds are over at once
        await it.ctl.init();
        await it.ctl.logout();

        expect(it.log.logouts).toBe(1);
    });

    it('ends a recording in progress first, so that nothing is left running for an account that is gone from the page', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        await it.fix(fixAt(0, 0), it.ctl);
        await it.ctl.logout();

        expect(it.ctl.recorder.state.phase).toBe('idle');
        expect((await it.store.trips(ME))[0]!.running).toBe(false);
    });
});

describe('hidden zones', () => {
    const at = (lat = START.lat, lon = START.lon) => ({ lat, lon });

    it('are made with their shift drawn once and kept on the device', async () => {
        const it = setup();
        await it.ctl.init();
        const zone = (await it.ctl.addZone({ ...at(), radius: 300 }))!;
        expect(zone.shift.bearing).toBe(180);
        expect(zone.shift.fraction).toBeCloseTo(0.45, 9);
        expect(await it.store.zones()).toEqual([zone]);
    });

    it('keep the shift’s bearing and its FRACTION of the radius across a resize, so the shift is R20’s 0.3 to 0.6 of the new radius', async () => {
        const it = setup();
        await it.ctl.init();
        const zone = (await it.ctl.addZone({ ...at(), radius: 100 }))!;
        const before = cutCircle(zone);
        expect(haversine(zone, before)).toBeCloseTo(0.45 * 100, 0);

        const resized = (await it.ctl.resizeZone(zone.id, 1000))!;

        expect(resized.radius).toBe(1000);
        expect(resized.shift).toEqual(zone.shift);
        // The cut circle's centre is still 0.45 of the radius from the true centre, in the same direction: 450 m, not 45 m.
        const after = cutCircle(resized);
        expect(haversine(resized, after)).toBeCloseTo(450, 0);
        expect(after.radius).toBeCloseTo(1450, 9);
        expect(it.ctl.state.zones).toHaveLength(1);
        expect(await it.store.zones()).toEqual([resized]);
    });

    it('keep the radius between 100 m and 1 km', async () => {
        const it = setup();
        await it.ctl.init();
        const zone = (await it.ctl.addZone({ ...at(), radius: 5000 }))!;
        expect(zone.radius).toBe(1000);
        expect((await it.ctl.resizeZone(zone.id, 10))!.radius).toBe(100);
    });

    it('cut the fixes of the next recording', async () => {
        const it = setup();
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.addZone({ ...at(), radius: 300 });
        await it.ctl.pressRecord();
        await it.fix(fixAt(0, 10), it.ctl);
        await it.fix(fixAt(5, 2000), it.ctl);

        const trip = it.ctl.recorder.state.trip!;
        expect((await it.store.fixes(trip.uuid)).map((fix) => fix.hidden)).toEqual([true, false]);
        expect(await it.store.queueLength(trip.uuid)).toBe(1);
    });

    it('are placed from the map: the editor opens on the settings, closes them to show the map, and a place makes the zone', async () => {
        const it = setup();
        await it.ctl.init();
        it.ctl.openPanel('settings');
        it.ctl.startPlacing();

        expect(it.ctl.state.panel).toBe('none');
        expect(it.ctl.state.placing).toEqual({ radius: 300 });
        it.ctl.setPlacingRadius(5000);
        expect(it.ctl.state.placing).toEqual({ radius: 1000 });
        it.ctl.setPlacingRadius(20);
        expect(it.ctl.state.placing).toEqual({ radius: 100 });
        it.ctl.setPlacingRadius(450);

        const zone = (await it.ctl.confirmPlacing({ lat: START.lat, lon: START.lon }))!;
        expect(zone.radius).toBe(450);
        expect(it.ctl.state.placing).toBeNull();
        expect(it.ctl.state.zones).toHaveLength(1);
        // And back where the person was: the settings, now with the zone in them.
        expect(it.ctl.state.panel).toBe('settings');
    });

    it('are not made when the person cancels the placing', async () => {
        const it = setup();
        await it.ctl.init();
        it.ctl.startPlacing();
        it.ctl.cancelPlacing();
        expect(it.ctl.state.placing).toBeNull();
        expect(it.ctl.state.zones).toEqual([]);
        expect(it.ctl.state.panel).toBe('settings');
    });

    it('can be removed; removing uploads nothing and sends nothing', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.ctl.init();
        const zone = (await it.ctl.addZone({ ...at(), radius: 300 }))!;
        await it.ctl.removeZone(zone.id);

        expect(it.ctl.state.zones).toEqual([]);
        expect(it.server.calls).toEqual([]);
    });
});

describe('what the route catalogue’s gate reads (`gateState`)', () => {
    const stored: Zone = { id: 1, lat: 1, lon: 1, radius: 100, shift: { bearing: 0, fraction: 0.3 } };

    it('cannot say that no walk is on before the device has been read, and asks no hidden zone', async () => {
        const it = setup();
        await it.store.putZone(stored);
        const zones = vi.spyOn(it.store, 'zones');
        expect(await it.ctl.gateState()).toEqual({ recording: null });

        await it.ctl.init();
        zones.mockClear();
        expect(await it.ctl.gateState()).toEqual({ recording: false });
        expect(zones).not.toHaveBeenCalled();
    });

    it('can say it in a browser that keeps nothing: there the walks are the page’s own', async () => {
        const unavailable = setup();
        unavailable.deps.zonesAvailable = false;
        await unavailable.ctl.init();
        expect(await unavailable.ctl.gateState()).toEqual({ recording: false });
    });

    it('says a walk is on while this tab records or pauses one', async () => {
        const it = await recording();
        expect((await it.ctl.gateState()).recording).toBe(true);
        await it.ctl.pressPause();
        expect(it.ctl.state.recorder.phase).toBe('paused');
        expect((await it.ctl.gateState()).recording).toBe(true);
    });

    it('says a walk is on when it began while the device was read', async () => {
        const it = setup();
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        let answer!: () => void;
        const trips = it.store.trips.bind(it.store);
        const read = vi.spyOn(it.store, 'trips').mockImplementationOnce(async (owner) => {
            const before = await trips(owner);
            await new Promise<void>((done) => (answer = done));
            return before;
        });
        const asked = it.ctl.gateState();
        await vi.waitFor(() => expect(answer).toBeDefined());
        expect(read).toHaveBeenCalled();

        await it.ctl.pressRecord();
        answer();

        expect((await asked).recording).toBe(true);
    });

    it('says a walk is on for one of the present owner stored as running or paused, though nothing picked it up', async () => {
        const it = setup();
        await it.ctl.init();
        const stored = tripRecord('g', GUEST, { running: true });
        await it.store.putTrip(stored);
        expect(it.ctl.state.recorder.phase).toBe('idle');
        expect((await it.ctl.gateState()).recording).toBe(true);
        await it.store.putTrip({ ...stored, pausedAtMs: T0 });
        expect((await it.ctl.gateState()).recording).toBe(true);
        await it.store.putTrip({ ...stored, running: false });
        expect((await it.ctl.gateState()).recording).toBe(false);
    });

    it('does not count another owner’s stored walk', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.ctl.init();
        await it.store.putTrip(tripRecord('o', accountOwner(8), { running: true }));
        expect((await it.ctl.gateState()).recording).toBe(false);
        // A guest's walk goes on under whoever signs in, so that one is a walk being taken.
        await it.store.putTrip(tripRecord('g', GUEST, { running: true }));
        expect((await it.ctl.gateState()).recording).toBe(true);
    });

    it.each([true, false])(
        'counts the stored walk after late sign-in whether this tab can recover it or not (%s)',
        async (available) => {
            const it = setup();
            await it.store.putTrip(tripRecord('m', ME, { running: true }));
            await it.ctl.init();
            expect((await it.ctl.gateState()).recording).toBe(false);

            it.deps.lock.acquire = async () => available;
            it.remember(7);
            await it.ctl.accountFound(ACCOUNT);

            expect(it.ctl.state.recorder.phase).toBe(available ? 'recording' : 'idle');
            expect(it.ctl.state.notes.otherTab).toBe(!available);
            expect((await it.ctl.gateState()).recording).toBe(true);
        },
    );

    it('cannot say when the stored walks cannot be read', async () => {
        const it = setup();
        await it.ctl.init();
        vi.spyOn(it.store, 'trips').mockRejectedValue(new Error('the database is gone'));
        expect(await it.ctl.gateState()).toEqual({ recording: null });
    });

    it('sees another tab’s walk that took the lock while the device was read', async () => {
        const it = setup();
        await it.ctl.init();
        let taken = false;
        it.deps.lock.held = async () => taken;
        let answer!: () => void;
        const read = vi
            .spyOn(it.store, 'trips')
            .mockImplementationOnce(() => new Promise((done) => (answer = () => done([]))));
        const asked = it.ctl.gateState();
        await vi.waitFor(() => expect(read).toHaveBeenCalled());

        taken = true;
        answer();

        expect((await asked).recording).toBe(true);
    });

    it('says a walk is on when another tab holds the recorder’s lock', async () => {
        const it = setup();
        await it.ctl.init();
        it.deps.lock.held = async () => true;
        expect((await it.ctl.gateState()).recording).toBe(true);
        it.deps.lock.held = async () => false;
        expect((await it.ctl.gateState()).recording).toBe(false);
        it.deps.lock.held = async () => {
            throw new Error('no lock manager');
        };
        expect(await it.ctl.gateState()).toEqual({ recording: null });
    });
});

describe('everything on this device', () => {
    it('is removed with its own confirmation: walks, zones and settings of every owner', async () => {
        const it = setup({ discovered: ACCOUNT });
        await guestTrips(it.store, 1);
        await it.store.putTrip(tripRecord('m', ME));
        await it.store.putZone({ id: 1, lat: 1, lon: 1, radius: 100, shift: { bearing: 0, fraction: 0.3 } });
        await it.ctl.init();
        // The copy of the warnings kept through a walk (`warnings/kept.ts`).
        const forget = vi.fn(async () => true);
        vi.stubGlobal('caches', { delete: forget });

        await it.ctl.requestRemoveAll();
        expect(it.ctl.state.dialog).toEqual({ kind: 'remove-all' });
        expect(await it.store.trips(ME)).toHaveLength(1);
        expect(forget).not.toHaveBeenCalled();

        await it.ctl.confirmRemoveAll();
        expect(forget).toHaveBeenCalledWith('turlink-warnings');
        vi.unstubAllGlobals();
        expect(await it.store.trips(ME)).toEqual([]);
        expect(await it.store.trips(GUEST)).toEqual([]);
        expect(await it.store.zones()).toEqual([]);
        expect(it.ctl.state.zones).toEqual([]);
        expect(it.ctl.state.dialog).toBeNull();
    });

    it('is not removed when the person declines', async () => {
        const it = setup();
        await guestTrips(it.store, 1);
        await it.ctl.init();
        await it.ctl.requestRemoveAll();
        it.ctl.closeDialog();
        expect(await it.store.trips(GUEST)).toHaveLength(1);
    });
});

describe('the trips on the device', () => {
    it('are the owner’s, the newest first, with a guest’s kept to the last three', async () => {
        const it = setup();
        await guestTrips(it.store, 2);
        await it.ctl.init();
        expect(it.ctl.state.trips.map((trip) => trip.uuid)).toEqual(['g1', 'g0']);
    });

    it('can be exported whole: every original, the ones a zone cut too, under a name from the date', async () => {
        const it = setup();
        await guestTrips(it.store, 1);
        await it.store.appendFix('g0', { n: 1, t: T0 + 1, lat: START.lat, lon: START.lon, hidden: true });
        await it.ctl.init();
        await it.ctl.exportTrip('g0');

        expect(it.log.downloads).toHaveLength(1);
        expect(it.log.downloads[0]!.name).toMatch(/^turlink-\d{4}-\d{2}-\d{2}\.gpx$/);
        expect(it.log.downloads[0]!.text).toContain(' 2');
    });
});

describe('upload this walk only', () => {
    async function recording(mode: 'never' | 'after' = 'never', account: Discovered = ACCOUNT) {
        const h = setup({ discovered: account, settings: { upload: mode } });
        h.deps.storedMode = () => mode;
        h.deps.zonesAvailable = true;
        h.deps.syncLock = { run: async (work) => work(), reserve: () => {}, holder: async () => 'local' };
        const ctl = createController(h.deps);
        await h.store.putMeta('zone-offered', 'upload');
        await ctl.init();
        await ctl.pressRecord();
        const uuid = ctl.state.recorder.trip!.uuid;
        return { ...h, ctl, uuid };
    }

    it.each(['never', 'after'] as const)(
        'leaves %s in place for the next recording and sends the allowed walk through Save',
        async (mode) => {
            const h = await recording(mode);
            const { ctl, uuid } = h;
            await h.fix(fixAt(1, 100), ctl);
            await ctl.pressPause();
            expect(await ctl.uploadThisWalk(uuid)).toBe(true);
            expect(ctl.uploadMode(uuid)).toBe('live');
            expect(ctl.uploadMode()).toBe(mode);
            expect(h.log.saved).toEqual([]);
            await vi.waitFor(() => expect(sentLats(h)).toHaveLength(1));
            expect((await h.store.trip(uuid))?.publication).toBeUndefined();
            await ctl.pressPause();
            await h.fix(fixAt(8, 180), ctl);
            await ctl.stop();
            expect(sentLats(h)).toHaveLength(2);
            expect((await h.store.trip(uuid))?.endSent).toBe(true);
            expect(ctl.state.notes.saved?.local).toBe(false);
            expect(await ctl.uploadThisWalk(uuid)).toBe(false);
            await ctl.pressRecord();
            expect(ctl.uploadMode(ctl.state.recorder.trip!.uuid)).toBe(mode);
            await h.fix(fixAt(20, 220), ctl);
            await ctl.sync.flush();
            expect(h.server.calls.every((call) => call.uuid === uuid)).toBe(true);
        },
    );

    it('requires a fresh choice when the server deletes the recording and the device gives it a new UUID', async () => {
        const h = await recording();
        h.server.delete(h.uuid);
        await h.fix(fixAt(1, 100), h.ctl);
        expect(await h.ctl.uploadThisWalk(h.uuid)).toBe(true);
        await vi.waitFor(() => expect(h.ctl.state.notes.keptAsNew).toBe(true));
        await h.ctl.syncNow();
        const kept = h.ctl.state.recorder.trip!.uuid;
        expect(kept).not.toBe(h.uuid);
        expect((await h.store.trip(kept))?.uploadOnce).toBeUndefined();
        expect(h.ctl.uploadMode(kept)).toBe('never');
        expect(h.server.calls.map((call) => call.uuid)).toEqual([h.uuid]);
        expect(await h.ctl.uploadThisWalk(kept)).toBe(true);
        await vi.waitFor(() => expect(h.server.trips.get(kept)?.stored).toEqual([0]));
    });

    it('rechecks queued points against hidden zones and leaves an older Never walk alone', async () => {
        const h = await recording();
        await unsentWalk(h, 'old', ME);
        await h.fix(fixAt(1, 10), h.ctl);
        await h.fix(fixAt(8, 900), h.ctl);
        await h.store.putZone({
            id: 1,
            lat: START.lat,
            lon: START.lon,
            radius: 200,
            shift: { bearing: 0, fraction: 0.5 },
        });
        expect(await h.ctl.uploadThisWalk(h.uuid)).toBe(true);
        await vi.waitFor(() => expect(sentLats(h)).toEqual([fixAt(8, 900).lat]));
        await h.ctl.sync.flush();
        expect(h.server.calls.every((call) => call.uuid === h.uuid)).toBe(true);
    });

    it('cancels a queued confirmation when the account changes before the lock arrives', async () => {
        const h = await recording();
        let release!: () => void;
        const holding = h.ctl.sync.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        await vi.waitFor(() => expect(release).toBeDefined());
        const request = h.ctl.uploadThisWalk(h.uuid);
        h.remember(8);
        release();
        await holding;
        expect(await request).toBe(false);
        expect((await h.store.trip(h.uuid))?.uploadOnce).toBeUndefined();
    });

    it('waits for a first point and the account cooldown, then honors a later device decision', async () => {
        const h = await recording();
        await h.store.putMeta(ownerKey('live-retry', ME), T0 + 60_000);
        expect(await h.ctl.uploadThisWalk(h.uuid)).toBe(true);
        await h.fix(fixAt(1, 100), h.ctl);
        await h.ctl.syncNow();
        expect(h.server.calls).toEqual([]);
        await h.store.deleteMeta(ownerKey('live-retry', ME));
        await h.ctl.syncNow();
        expect(sentLats(h)).toHaveLength(1);
        h.ctl.setSetting('upload', 'never');
        expect(h.ctl.uploadMode(h.uuid)).toBe('never');
        await h.fix(fixAt(8, 200), h.ctl);
        await h.ctl.sync.flush();
        expect(sentLats(h)).toHaveLength(1);
    });

    it('requires the exact active walk, a confirmed account, durable storage and a shared lock', async () => {
        const guest = await recording('never', GUESTLY);
        expect(await guest.ctl.uploadThisWalk(guest.uuid)).toBe(false);
        const h = await recording();
        expect(await h.ctl.uploadThisWalk('other')).toBe(false);
        h.deps.zonesAvailable = false;
        expect(await h.ctl.uploadThisWalk(h.uuid)).toBe(false);
        h.deps.zonesAvailable = true;
        h.deps.syncLock!.localOnly = true;
        expect(await h.ctl.uploadThisWalk(h.uuid)).toBe(false);
        h.deps.syncLock!.localOnly = false;
        h.remember(8);
        expect(await h.ctl.uploadThisWalk(h.uuid)).toBe(false);
        expect(h.server.calls).toEqual([]);
    });
});

describe('settings', () => {
    it('leaving live while the lock is held cancels consent even if live is promptly restored', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.syncLock = { run: async (work) => work(), reserve: () => {}, holder: async () => 'local' };
        const calls: string[] = [];
        it.deps.api.live = async (_, action) => {
            calls.push(action);
            return action === 'stop'
                ? { status: 204 }
                : {
                      status: 200,
                      body: {
                          generation: 'g',
                          version: 'new',
                          epoch: 1,
                          consent_epoch: 1,
                          active: true,
                          audience: [{ id: 7, state: 'accepted' }],
                      },
                  };
        };
        it.deps.uuid = () => 'walk';
        const ctl = createController(it.deps);
        await it.store.putMeta('zone-offered', 'upload');
        await ctl.init();
        await ctl.pressRecord();
        const device = { secret: 's', confirmed: 0, generation: 'g', revision: 'r' };
        await it.store.updateTrip('walk', { device });
        // Another interrupted walk's durable running bit is not a live recorder.
        await it.store.putTrip(tripRecord('old', ME, { running: true, device }));
        expect(
            (
                await ctl.sync.shareWalk(
                    'old',
                    { generation: 'g', epoch: 0, version: 'v' },
                    { mode: 'selected', friends: [7] },
                )
            ).status,
        ).toBe(412);
        const result = await ctl.sync.shareWalk(
            'walk',
            { generation: 'g', epoch: 0, version: 'v' },
            { mode: 'selected', friends: [7] },
        );
        expect(result.status).toBe(200);
        let release!: () => void;
        const holding = ctl.sync.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        await vi.waitFor(() => expect(release).toBeDefined());
        ctl.setSetting('upload', 'never');
        ctl.setSetting('upload', 'live');
        release();
        await holding;
        await ctl.sync.exclusive(async () => {});
        expect(calls).toEqual(['replace', 'stop']);
        expect((await it.store.trip('walk'))?.publication).toBeUndefined();
    });

    it.each([
        ['live', 'never'],
        ['never', 'live'],
    ] as const)(
        'an unrelated edit in memory preserves the saved preference despite a stale %s',
        async (local, stored) => {
            const it = setup({ discovered: ACCOUNT, settings: { upload: local } });
            it.deps.zonesAvailable = false;
            it.deps.storedMode = () => stored;
            const ctl = createController(it.deps);
            await ctl.init();
            ctl.setSetting('interval', 2);
            expect(it.log.saved.at(-1)?.upload).toBe(stored);
        },
    );

    it.each(['never', 'after'] as const)('a failed %s write holds another tab off live GPS', async (mode) => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.storedMode = () => 'live';
        const other = createController(it.deps);
        await it.ctl.init();
        await other.init();
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.pressRecord();
        await it.fix(fixAt(0, 100), it.ctl);
        other.setSetting('upload', mode);
        await it.ctl.sync.flush();
        expect(it.server.calls).toEqual([]);
        await it.ctl.stop();
        await it.ctl.sync.flush();
        expect(sentLats(it)).toHaveLength(mode === 'never' ? 0 : 1);
    });

    it.each(['never', 'after'] as const)('recovers an unsaved %s only after a newer committed choice', async (mode) => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.storedMode = () => 'live';
        const ctl = createController(it.deps);
        await ctl.init();
        const choose = (version: string) => it.store.putMeta('upload-decision', { mode: 'live', version });
        await choose('old');
        const write = it.store.putMeta.bind(it.store);
        it.store.putMeta = async (key, value) => {
            if (key === 'upload-decision' && (value as { mode: string }).mode !== 'live') throw new Error('full');
            return write(key, value);
        };
        ctl.setSetting('upload', mode);
        await ctl.syncNow();
        expect(ctl.uploadMode()).toBe(mode);
        await choose('new');
        await ctl.syncNow();
        expect(ctl.uploadMode()).toBe('live');
        ctl.setSetting('upload', 'never');
        await ctl.settingsChanged();
        await ctl.syncNow();
        expect(ctl.uploadMode()).toBe('never');
    });

    it('loads the committed device restriction and follows recovery without a local edit', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.storedMode = () => 'live';
        await it.store.putMeta('upload-decision', { mode: 'after', version: 'first' });
        const ctl = createController(it.deps);
        await ctl.init();
        expect(ctl.uploadMode()).toBe('after');
        await it.store.putMeta('upload-decision', { mode: 'live', version: 'second' });
        await ctl.syncNow();
        expect(ctl.uploadMode()).toBe('live');
        await it.store.putMeta('upload-decision', { mode: 'never', version: 'third' });
        await ctl.settingsChanged();
        expect(ctl.uploadMode()).toBe('never');
    });

    it('recovers a missed After to Live transition in a tab with no unsaved preference', async () => {
        const it = setup({ discovered: ACCOUNT, settings: { upload: 'after' } });
        let stored: 'after' | 'live' = 'after';
        it.deps.storedMode = () => stored;
        const ctl = createController(it.deps);
        await ctl.init();
        expect(ctl.uploadMode()).toBe('after');
        stored = 'live';
        await it.store.putMeta('upload-decision', { mode: 'live', version: 'new' });
        await ctl.syncNow();
        expect(ctl.uploadMode()).toBe('live');
    });

    it('never treats a stale read started during a pending Never as a later recovery', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.storedMode = () => 'live';
        const ctl = createController(it.deps);
        await ctl.init();
        await it.store.putMeta('upload-decision', { mode: 'live', version: 'old' });
        const write = it.store.putMeta.bind(it.store);
        const read = it.store.meta.bind(it.store);
        let commit!: () => void;
        const held = new Promise<void>((resolve) => (commit = resolve));
        it.store.putMeta = async (key, value) => {
            if (key === 'upload-decision') await held;
            return write(key, value);
        };
        it.store.meta = async <T>(key: string) => {
            const result = await read<T>(key);
            if (key === 'upload-decision') {
                commit();
                await vi.waitFor(async () => expect(await read(key)).toMatchObject({ mode: 'never' }));
            }
            return result;
        };
        ctl.setSetting('upload', 'never');
        await ctl.settingsChanged();
        commit();
        expect(ctl.uploadMode()).toBe('never');
    });

    it('honours a newer device After when localStorage still says Live', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.storedMode = () => 'live';
        const ctl = createController(it.deps);
        await ctl.init();
        ctl.setSetting('upload', 'never');
        await ctl.syncNow();
        expect(ctl.uploadMode()).toBe('never');
        await it.store.putMeta('upload-decision', { mode: 'after', version: 'next' });
        await ctl.settingsChanged();
        expect(ctl.uploadMode()).toBe('after');
        await it.store.putMeta('upload-decision', { mode: 'live', version: 'again' });
        await ctl.syncNow();
        expect(ctl.uploadMode()).toBe('live');
    });

    it('keeps a local Never after a failed preference write and unrelated settings edit', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.storedMode = () => 'live';
        const ctl = createController(it.deps);
        await ctl.init();
        ctl.setSetting('upload', 'never');
        ctl.setSetting('interval', 2);
        await ctl.settingsChanged();
        expect(ctl.uploadMode()).toBe('never');
        expect(it.log.saved.at(-1)?.upload).toBe('never');
    });

    describe('a restriction another tab made, seen here and then lifted there', () => {
        /** This tab has read After from the device while `localStorage` says Live; the other tab then commits Live. */
        async function lifted() {
            const it = setup({ discovered: ACCOUNT });
            const local = { ...DEFAULT_SETTINGS };
            it.deps.storedMode = () => local.upload;
            it.deps.saveSettings = (next) => void Object.assign(local, next);
            await it.store.putMeta('upload-decision', { mode: 'after', version: 'first' });
            const ctl = createController(it.deps);
            await ctl.init();
            expect(ctl.uploadMode()).toBe('after');
            const lift = () => it.store.putMeta('upload-decision', { mode: 'live', version: 'second' });
            return { ...it, ctl, local, lift };
        }

        it('is not written back by an unrelated edit made before the new choice was read', async () => {
            const it = await lifted();
            await it.lift();
            it.ctl.setSetting('interval', 2);
            expect(it.local).toMatchObject({ interval: 2, upload: 'live' });
            await it.ctl.settingsChanged();
            expect(it.ctl.uploadMode()).toBe('live');
        });

        it('still holds this tab’s uploads back until it is lifted, whatever else is edited', async () => {
            const it = await lifted();
            await it.store.putMeta('zone-offered', 'upload');
            await it.ctl.pressRecord();
            await it.fix(fixAt(0, 100), it.ctl);
            it.ctl.setSetting('interval', 2);
            expect(it.ctl.uploadMode()).toBe('after');
            await it.ctl.syncNow();
            expect(it.ctl.uploadMode()).toBe('after');
            expect(it.server.calls).toEqual([]);
            // The sync asks the device itself, so a screen that has not read the choice yet sends no sooner.
            it.ctl.state.settings.upload = 'live';
            await it.ctl.sync.flush();
            expect(it.server.calls).toEqual([]);
        });

        it('gives way to a choice made here', async () => {
            const it = await lifted();
            it.ctl.setSetting('upload', 'never');
            it.ctl.setSetting('interval', 2);
            expect(it.local).toMatchObject({ interval: 2, upload: 'never' });
            await it.ctl.settingsChanged();
            expect(it.ctl.uploadMode()).toBe('never');
        });
    });

    it('are changed one at a time, saved, and read by the recorder at once', async () => {
        const it = setup();
        await it.ctl.init();
        it.ctl.setSetting('interval', 2);
        it.ctl.setSetting('upload', 'after');

        expect(it.ctl.state.settings).toMatchObject({ interval: 2, upload: 'after' });
        expect(it.log.saved.at(-1)).toMatchObject({ interval: 2, upload: 'after' });
    });

    it('make a guest’s upload "never", whatever was chosen: nothing goes to the server', async () => {
        const it = setup({ settings: { upload: 'live' } });
        await it.ctl.init();
        expect(it.ctl.uploadMode()).toBe('never');
    });
});

describe('the forgotten recording and the resumed one (R14, R15)', () => {
    it('shows the "Still recording?" question when the recorder asks, and stop ends where the movement ended', async () => {
        const it = setup();
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        for (let i = 0; i < 10; i++) await it.fix(fixAt(i * 5, i * 70), it.ctl);
        for (let i = 0; i < 400; i++) await it.fix(fixAt(60 + i * 5, 630 + (i % 2)), it.ctl);

        expect(it.ctl.state.dialog).toEqual({ kind: 'still' });
        await it.ctl.answerStill('stop');
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.recorder.state.phase).toBe('idle');
    });

    it('answers "continue" by closing the question and going on', async () => {
        const it = setup();
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        for (let i = 0; i < 400; i++) await it.fix(fixAt(i * 5, i % 2), it.ctl);
        expect(it.ctl.state.dialog).toEqual({ kind: 'still' });
        await it.ctl.answerStill('continue');
        expect(it.ctl.state.dialog).toBeNull();
        expect(it.ctl.recorder.state.phase).toBe('recording');
    });

    it('picks up a recording left running when the page loads, and asks first after a long gap', async () => {
        const first = setup();
        await first.store.putMeta('zone-offered', 'upload');
        await first.ctl.init();
        await first.ctl.pressRecord();
        await first.fix(fixAt(0, 0), first.ctl);
        await first.fix(fixAt(5, 7), first.ctl);

        // The page was closed: a new controller over the same store, 45 minutes later.
        first.clock(45 * 60);
        first.deps.lock.release();
        const second = createController(first.deps);
        await second.init();

        expect(second.state.dialog).toEqual({ kind: 'resume', minutes: 44 });
        await second.answerResume('continue');
        expect(second.recorder.state.phase).toBe('recording');
        expect(second.state.dialog).toBeNull();
    });
});

describe('the position', () => {
    it('is shown at once when permission was given before, and not asked for otherwise', async () => {
        const granted = setup({ permission: 'granted' });
        await granted.ctl.init();
        expect(granted.ctl.state.permission).toBe('granted');
        await granted.fix(fixAt(0, 0), granted.ctl);
        expect(granted.ctl.state.position).toMatchObject({ lat: START.lat });

        const prompt = setup({ permission: 'prompt' });
        await prompt.ctl.init();
        expect(prompt.ctl.state.permission).toBe('prompt');
        expect(prompt.ctl.state.position).toBeNull();
    });

    it('is asked for at the first press of locate, which turns follow on', async () => {
        const it = setup({ permission: 'prompt' });
        await it.ctl.init();
        it.ctl.pressLocate();
        expect(it.ctl.state.locate).toBe('follow');
        await it.fix(fixAt(0, 0), it.ctl);
        expect(it.ctl.state.permission).toBe('granted');
        expect(it.ctl.state.position).not.toBeNull();
    });

    it('is released by a pan, and a press goes back to follow', async () => {
        const it = setup();
        await it.ctl.init();
        it.ctl.pressLocate();
        it.ctl.releaseFollow();
        expect(it.ctl.state.locate).toBe('released');
        it.ctl.pressLocate();
        expect(it.ctl.state.locate).toBe('follow');
    });

    it('says that the position is lost from an error to the next fix, and keeps the last one', async () => {
        const it = setup();
        await it.ctl.init();
        it.ctl.pressLocate();
        const here = fixAt(1, 0);
        await it.fix(here, it.ctl);
        expect([it.ctl.state.positionLost, it.ctl.state.position]).toEqual([false, here]);
        it.unavailable();
        expect([it.ctl.state.positionLost, it.ctl.state.position]).toEqual([true, here]);
        await it.fix(fixAt(2, 0), it.ctl);
        expect(it.ctl.state.positionLost).toBe(false);
    });

    it('shows the permission note when the browser refuses', async () => {
        const it = setup({ permission: 'prompt' });
        await it.ctl.init();
        it.ctl.pressLocate();
        it.denied();
        expect(it.ctl.state.permission).toBe('denied');
        expect(it.ctl.state.refusals).toBe(0);
    });

    it('asks the browser again at each press after a question that was closed, and answers a new refusal', async () => {
        const it = setup({ permission: 'prompt' });
        const watch = vi.spyOn(it.deps.geo, 'watch');
        await it.ctl.init();
        it.ctl.pressLocate();
        it.denied();
        expect(it.ctl.state.refusals).toBe(0);

        it.ctl.pressLocate();
        await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
        it.denied();
        // The press was heard by nobody else: the note stood there all along.
        expect(it.ctl.state.refusals).toBe(1);
        expect(it.ctl.state.locate).toBe('off');

        it.ctl.pressLocate();
        await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(3));
        await it.fix(fixAt(0, 0), it.ctl);
        expect(it.ctl.state).toMatchObject({ permission: 'granted', locate: 'follow', refusals: 1 });
    });

    it('follows nobody while the browser refuses, answers the press, and follows once it is allowed', async () => {
        const it = setup({ permission: 'prompt' });
        await it.ctl.init();
        it.ctl.pressLocate();
        it.denied();
        expect(it.ctl.state.locate).toBe('off');

        it.deps.geo.permission = async () => 'denied';
        it.ctl.pressLocate();
        await vi.waitFor(() => expect(it.ctl.state.refusals).toBe(1));
        expect(it.ctl.state.locate).toBe('off');

        it.deps.geo.permission = async () => 'granted';
        it.ctl.pressLocate();
        await vi.waitFor(() => expect(it.ctl.state.locate).toBe('follow'));
        await it.fix(fixAt(0, 0), it.ctl);
        expect(it.ctl.state.position).not.toBeNull();
    });
});

type Harness = ReturnType<typeof setup>;

/** Every latitude the server was sent in a batch, in order: what left the device. */
const sentLats = (it: Harness) =>
    it.server.calls
        .filter((call) => call.kind === 'points')
        .flatMap((call) => (call.body as Array<{ lat: number }>).map((point) => point.lat));

/** The account `/account/me` names, for an id. */
const accountOf = (id: number): Discovered => ({
    ...ACCOUNT,
    owner: accountOwner(id),
    me: {
        ...(ACCOUNT.kind === 'account' ? ACCOUNT.me : (undefined as never)),
        user: { id, name: 'N', username: 'n', email: 'n@example.test' },
    },
});

/** A walk on the device that is ended and not sent: three points, each its own place. */
async function unsentWalk(it: Harness, uuid: string, owner: ReturnType<typeof accountOwner>) {
    await it.store.putTrip(tripRecord(uuid, owner, { nextN: 3 }));
    for (let n = 0; n < 3; n++) {
        await it.store.queueAppend(uuid, { n, point: { t: T0 + n * 5000, lat: 61 + n / 1000, lon: 10 } });
    }
}

describe('whose walks the screen shows and sends while the server has not said who is signed in (R23)', () => {
    /** The page's second ask: what `/account/me` answers the next time it is asked. */
    function asking(it: Harness, answers: Array<Discovered | Promise<Discovered>>) {
        const log = { asked: 0 };
        it.deps.rediscover = async () => {
            log.asked++;
            const found = (await answers.shift()) ?? { kind: 'offline', owner: GUEST, me: null };
            // As the discovery does when `/account/me` answers: the id is remembered, or forgotten with the hint.
            if (found.kind === 'account') it.remember(found.me.user.id);
            else if (found.kind !== 'offline') it.remember(null);
            return found;
        };
        return { ctl: createController(it.deps), log };
    }

    it('A signs out and B signs in on one browser, /me fails: B is shown nothing of A’s and nothing of A’s is sent', async () => {
        // Nobody is remembered (A's logout and B's login page forgot it): the screen is a guest's, whatever else is stored.
        const it = setup({ discovered: { kind: 'offline', owner: GUEST, me: null } });
        await unsentWalk(it, 'of-a', accountOwner(1));
        const { ctl } = asking(it, []);
        await ctl.init();
        it.clock(60);
        await ctl.syncNow();
        await ctl.sync.flush();

        expect(ctl.state.trips).toEqual([]);
        expect(ctl.uploadMode()).toBe('never');
        expect(it.server.calls).toEqual([]);
        expect(await it.store.trips(accountOwner(1))).toHaveLength(1);
    });

    it('shows the remembered account’s own walks while unconfirmed, and still sends none of them', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: accountOwner(1), me: null } });
        await unsentWalk(it, 'of-a', accountOwner(1));
        const { ctl } = asking(it, []);
        await ctl.init();
        it.clock(60);
        await ctl.syncNow();
        await ctl.sync.flush();

        expect(ctl.state.trips.map((trip) => trip.uuid)).toEqual(['of-a']);
        expect(ctl.uploadMode()).toBe('never');
        expect(it.server.calls).toEqual([]);
    });

    it('sends the walks of the account the server then confirms, from the retry on its beat', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: accountOwner(1), me: null } });
        await unsentWalk(it, 'of-a', accountOwner(1));
        const { ctl, log } = asking(it, [accountOf(1)]);
        await ctl.init();
        it.clock(60);
        await ctl.syncNow();
        await vi.waitFor(() => expect(it.server.trips.get('of-a')?.stored).toEqual([0, 1, 2]));

        expect(log.asked).toBe(1);
        expect(ctl.state.account.kind).toBe('account');
        expect(ctl.uploadMode()).toBe('live');
    });

    it('shows and sends B’s walks, never A’s, when the server says the browser is B’s', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: accountOwner(1), me: null } });
        await unsentWalk(it, 'of-a', accountOwner(1));
        await unsentWalk(it, 'of-b', accountOwner(2));
        const { ctl } = asking(it, [accountOf(2)]);
        await ctl.init();
        it.clock(60);
        await ctl.syncNow();
        await vi.waitFor(() => expect(it.server.trips.has('of-b')).toBe(true));

        expect(ctl.state.trips.map((trip) => trip.uuid)).toEqual(['of-b']);
        expect(it.server.trips.has('of-a')).toBe(false);
        expect(await it.store.trips(accountOwner(1))).toHaveLength(1);
    });

    it('goes back to a guest’s screen on a plain 401 and keeps the account’s walks locked', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: accountOwner(1), me: null } });
        await unsentWalk(it, 'of-a', accountOwner(1));
        const { ctl } = asking(it, [{ kind: 'guest', owner: GUEST }]);
        await ctl.init();
        await ctl.syncNow();
        await vi.waitFor(() => expect(ctl.state.account.kind).toBe('guest'));

        expect(ctl.state.trips).toEqual([]);
        expect(it.server.calls).toEqual([]);
        expect(await it.store.trips(accountOwner(1))).toHaveLength(1);
    });

    it('says the account was deleted when that is what the late answer is, and shows nothing of it', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: accountOwner(1), me: null } });
        const { ctl } = asking(it, []);
        await ctl.init();
        await ctl.accountFound({ kind: 'deleted', owner: GUEST });

        expect(ctl.state.notes.accountDeleted).toBe(true);
        expect(ctl.state.account.kind).toBe('deleted');
        expect(ctl.uploadMode()).toBe('never');
    });

    it('does not ask twice at once: every beat of a hanging /me is the same question', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: accountOwner(1), me: null } });
        const { ctl, log } = asking(it, [new Promise<Discovered>(() => {})]);
        await ctl.init();
        for (let i = 0; i < 5; i++) await ctl.syncNow();

        expect(log.asked).toBe(1);
    });

    it('records at once when /me hangs, keeps the walk on the device, sends nothing, and sends it when the answer comes', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: accountOwner(1), me: null } });
        let answer!: (found: Discovered) => void;
        const { ctl } = asking(it, [new Promise<Discovered>((resolve) => (answer = resolve))]);
        await it.store.putMeta('zone-offered', 'upload');
        await ctl.init();
        expect(ctl.state.ready).toBe(true);
        await ctl.pressRecord();
        for (let i = 0; i < 4; i++) await it.fix(fixAt(i * 5, i * 20), ctl);
        it.clock(60);
        await ctl.stop();
        await ctl.syncNow();

        expect(ctl.state.recorder.phase).toBe('idle');
        expect(ctl.state.trips).toHaveLength(1);
        expect(it.server.calls).toEqual([]);

        answer(accountOf(1));
        await vi.waitFor(() => expect(it.server.trips.size).toBe(1));
        expect([...it.server.trips.values()][0]!.stored).toEqual([0, 1, 2, 3]);
    });

    it('does not take a press of record before the device has been read', async () => {
        const it = setup();
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.pressRecord();
        expect(it.ctl.recorder.state.phase).toBe('idle');
    });
});

describe('a hidden zone added later reaches what is queued and not yet sent (R21)', () => {
    // `random() = 0.5` makes the shift 0.45 of the radius towards 180 degrees: for a 200 m zone at START the cut circle is
    // 290 m wide and centred 90 m south of it, so START is inside and a place 1 km north is far outside.
    const HOME = { lat: START.lat, lon: START.lon, radius: 200 };
    const walkedPast = [fixAt(0, 1000), fixAt(5, 0), fixAt(10, 2), fixAt(15, 1000), fixAt(20, 1010)];

    async function recordPast(it: Harness, ctl = it.ctl) {
        await it.store.putMeta('zone-offered', 'upload');
        await ctl.init();
        await ctl.pressRecord();
        for (const fix of walkedPast) await it.fix(fix, ctl);
    }

    /** What went to the server holds neither point at home. */
    function expectNoneAtHome(it: Harness) {
        const lats = sentLats(it);
        expect(lats).toHaveLength(3);
        // Home is within a metre or two of START; the other places are a kilometre (0.009 degrees) away.
        expect(lats.some((lat) => Math.abs(lat - START.lat) < 0.001)).toBe(false);
    }

    it('reaches a walk whose upload was switched on only after the zone was made ("never", then "after")', async () => {
        const it = setup({ discovered: ACCOUNT, settings: { upload: 'never' } });
        await recordPast(it);
        await it.ctl.stop();
        await it.ctl.addZone(HOME);
        it.ctl.setSetting('upload', 'after');
        it.clock(60);
        await it.ctl.syncNow();

        expectNoneAtHome(it);
        const points = it.server.calls.find((call) => call.kind === 'points')!.body as Array<{ new_segment?: boolean }>;
        // The first point kept after the two that were cut begins a new segment: the server learns a break, nothing else.
        expect(points.map((point) => point.new_segment === true)).toEqual([false, true, false]);
    });

    it('refuses temporary zone edits instead of claiming protection in other tabs', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.zonesAvailable = false;
        const ctl = createController(it.deps);
        await ctl.init();
        ctl.startPlacing();
        expect(await ctl.confirmPlacing(HOME)).toBeUndefined();
        expect(await ctl.addZone(HOME)).toBeUndefined();
        await ctl.removeZone(1);
        expect(await it.store.zones()).toEqual([]);
        expect(it.log.announced).toBe(0);
    });

    it('keeps recording locally when the device zone database was unavailable at startup', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.zonesAvailable = false;
        const ctl = createController(it.deps);
        await recordPast(it, ctl);
        it.clock(60);
        await ctl.sync.flush();
        expect(ctl.recorder.state.trip?.nextN).toBe(5);
        expect(it.server.calls).toEqual([]);
        expect(
            (
                await ctl.sync.shareWalk(
                    ctl.recorder.state.trip!.uuid,
                    { epoch: 0, version: 'v', generation: 'g' },
                    { mode: 'all', friends: [] },
                )
            ).status,
        ).toBe(412);
    });

    it.each([true, false])(
        'acknowledges a zone cleanup revision only for the same proven prefix (%s)',
        async (matches) => {
            const it = setup({ discovered: ACCOUNT });
            await it.ctl.init();
            const zone = await it.ctl.addZone(HOME);
            const device = { generation: 'row', revision: 'before', confirmed: 2, secret: 'synthetic' };
            await it.store.putTrip(tripRecord('walk', ME, { running: true, nextSeq: 2, device }));
            it.deps.api.list = async () => ({ status: 200, body: { trips: [{ uuid: 'walk' }] } });
            it.deps.api.seqTrack = async () => ({
                status: 200,
                body: { track: { lat: [START.lat], lon: [START.lon], seq: [0] } },
            });
            it.deps.api.deletePoints = async (_uuid, _ranges, ack) => {
                expect(ack).toBe(true);
                return {
                    status: 200,
                    body: {
                        next_seq: 2,
                        generation: 'row',
                        previous_revision: matches ? 'before' : 'foreign',
                        revision: 'after',
                    },
                };
            };
            await it.ctl.cleanZone(zone!.id);
            expect((await it.store.trip('walk'))?.device?.revision).toBe(matches ? 'after' : 'before');
        },
    );

    describe('"Remove this area from trips already uploaded" while the server asks for patience', () => {
        /** An account with `count` trips that all start at home, and a server that refuses the first `refusals` deletes. */
        async function homes(count: number, refusals: number) {
            const it = setup({ discovered: ACCOUNT });
            await it.ctl.init();
            const zone = (await it.ctl.addZone(HOME))!;
            const wakes: Array<() => void> = [];
            it.deps.sleep = () => new Promise((resolve) => void wakes.push(resolve));
            const trips = Array.from({ length: count }, (_, i) => ({ uuid: `t${i}` }));
            it.deps.api.list = async () => ({ status: 200, body: { trips } });
            it.deps.api.seqTrack = async () => ({
                status: 200,
                body: { track: { lat: [START.lat], lon: [START.lon], seq: [0] } },
            });
            const deleted: string[] = [];
            let left = refusals;
            it.deps.api.deletePoints = async (uuid) => {
                if (left-- > 0) return { status: 429, retryAfter: 2 };
                deleted.push(uuid);
                return { status: 200 };
            };
            const waiting = () => vi.waitFor(() => expect(wakes).toHaveLength(1));
            return { ...it, zone, deleted, wakes, waiting, wake: () => wakes.shift()!() };
        }

        it('shows how far it is, lets the upload go on meanwhile, and says when it is done', async () => {
            const it = await homes(2, 1);
            const cleaning = it.ctl.cleanZone(it.zone.id);
            await it.waiting();
            expect(it.ctl.state.cleaning).toEqual({ id: it.zone.id, looked: 0, total: 2 });
            expect(it.ctl.state.notes.cleaned).toBeNull();

            // The wait is outside the upload's lock: a walk is sent while the cleaning waits.
            await it.store.putTrip(tripRecord('walk', ME));
            await it.store.queueAppend('walk', { n: 0, point: { t: T0, lat: 61, lon: 11 } });
            await it.ctl.sync.flush();
            expect(it.server.kinds()).toEqual(['put', 'points', 'end']);

            it.wake();
            // One trip a second from here on.
            await it.waiting();
            expect(it.ctl.state.cleaning).toMatchObject({ looked: 1, total: 2 });
            it.wake();
            await cleaning;
            expect(it.deleted).toEqual(['t0', 't1']);
            expect(it.ctl.state.cleaning).toBeNull();
            expect(it.ctl.state.notes.cleaned).toEqual({ count: 2, looked: 2, total: 2, stopped: undefined });
        });

        it('is one run at a time, whatever is pressed', async () => {
            const it = await homes(1, 1);
            const list = vi.spyOn(it.deps.api, 'list');
            const cleaning = it.ctl.cleanZone(it.zone.id);
            await it.waiting();
            await it.ctl.cleanZone(it.zone.id);
            expect(list).toHaveBeenCalledTimes(1);
            it.wake();
            await cleaning;
            expect(it.deleted).toEqual(['t0']);
            // And a new one when it is over.
            await it.ctl.cleanZone(it.zone.id);
            expect(list).toHaveBeenCalledTimes(2);
        });

        it.each(['removed', 'made smaller'])('deletes nothing more once the zone is %s', async (how) => {
            const it = await homes(2, 1);
            const cleaning = it.ctl.cleanZone(it.zone.id);
            await it.waiting();
            if (how === 'removed') await it.ctl.removeZone(it.zone.id);
            else await it.ctl.resizeZone(it.zone.id, 150);
            it.wake();
            await cleaning;
            expect(it.deleted).toEqual([]);
            expect(it.ctl.state.cleaning).toBeNull();
            // How far it came is said, and never that it is done.
            expect(it.ctl.state.notes.cleaned).toEqual({ count: 0, looked: 0, total: 2, stopped: 'changed' });
        });

        it('deletes nothing for a zone that was removed while the upload had the lock', async () => {
            const it = await homes(1, 0);
            let give!: () => void;
            const upload = it.ctl.sync.exclusive(() => new Promise<void>((resolve) => (give = resolve)));
            const cleaning = it.ctl.cleanZone(it.zone.id);
            await vi.waitFor(() => expect(it.ctl.state.cleaning).toMatchObject({ total: 1 }));
            await it.store.deleteZone(it.zone.id);
            it.ctl.state.zones = [];
            give();
            await Promise.all([upload, cleaning]);
            expect(it.deleted).toEqual([]);
            expect(it.ctl.state.notes.cleaned).toMatchObject({ stopped: 'changed' });
        });

        it('ends with the account it was for, and leaves the next one’s alone', async () => {
            const it = await homes(2, 2);
            const cleaning = it.ctl.cleanZone(it.zone.id);
            await it.waiting();
            it.remember(8);
            await it.ctl.accountFound(accountOf(8));
            expect(it.ctl.state.cleaning).toBeNull();

            const next = it.ctl.cleanZone(it.zone.id);
            await vi.waitFor(() => expect(it.wakes).toHaveLength(2));
            it.wake();
            await cleaning;
            expect(it.deleted).toEqual([]);
            expect(it.ctl.state.notes.cleaned).toBeNull();
            expect(it.ctl.state.cleaning).toMatchObject({ looked: 0, total: 2 });
            it.wake();
            await it.waiting();
            it.wake();
            await next;
            expect(it.deleted).toEqual(['t0', 't1']);
            expect(it.ctl.state.notes.cleaned).toMatchObject({ count: 2, looked: 2, total: 2 });
        });

        it('asks and deletes nothing more once the page is left: it no longer hears that a zone is removed', async () => {
            const it = await homes(2, 1);
            const read = vi.spyOn(it.deps.api, 'seqTrack');
            const cleaning = it.ctl.cleanZone(it.zone.id);
            await it.waiting();
            it.ctl.dispose();
            it.wake();
            await Promise.race([cleaning, it.waiting()]);
            expect(it.wakes).toHaveLength(0);
            expect(it.deleted).toEqual([]);
            expect(read).toHaveBeenCalledTimes(1);
        });

        it('deletes nothing for a zone that the device no longer has, though this page was not told', async () => {
            const it = await homes(2, 1);
            const cleaning = it.ctl.cleanZone(it.zone.id);
            await it.waiting();
            // Another tab removed it while this page slept: no `storage` event reaches a page that is kept in memory.
            await it.store.deleteZone(it.zone.id);
            it.wake();
            await cleaning;
            expect(it.deleted).toEqual([]);
            expect(it.ctl.state.notes.cleaned).toEqual({ count: 0, looked: 0, total: 2, stopped: 'changed' });
        });

        it('says how far it came when the device cannot be read', async () => {
            const it = await homes(2, 0);
            const read = it.store.trip.bind(it.store);
            it.store.trip = async (uuid) => {
                if (uuid === 't1') throw new Error('storage');
                return read(uuid);
            };
            await it.ctl.cleanZone(it.zone.id);
            expect(it.deleted).toEqual(['t0']);
            expect(it.ctl.state.cleaning).toBeNull();
            expect(it.ctl.state.notes.cleaned).toEqual({ count: 1, looked: 1, total: 2, stopped: 'failed' });
        });

        it('says how far it came when the server goes on refusing', async () => {
            const it = await homes(3, Infinity);
            const cleaning = it.ctl.cleanZone(it.zone.id);
            for (let i = 0; i < 5; i++) {
                await it.waiting();
                it.wake();
            }
            await cleaning;
            expect(it.ctl.state.notes.cleaned).toEqual({ count: 0, looked: 0, total: 3, stopped: 'rate-limited' });
        });
    });

    it('reaches an offline backlog that has not got through yet', async () => {
        const it = setup({ discovered: ACCOUNT });
        // The network is down for the first request: the whole walk waits in the queue.
        it.server.refuse({ status: 0 }, 'put');
        await recordPast(it);
        await it.ctl.stop();
        expect(it.server.kinds()).toEqual(['put']);

        await it.ctl.addZone(HOME);
        it.clock(60);
        await it.ctl.sync.flush();

        expectNoneAtHome(it);
    });

    it('reaches the trips a guest recorded, which are adopted at the first sign-in', async () => {
        const it = setup();
        await recordPast(it);
        await it.ctl.stop();
        await it.ctl.addZone(HOME);

        // Signing in: the page learns the account (`/account/me` remembers it), asks whether to move the guest's walks, and the
        // person says yes.
        it.remember(7);
        await it.ctl.accountFound(ACCOUNT);
        expect(it.ctl.state.dialog).toMatchObject({ kind: 'adopt' });
        await it.ctl.answerAdopt(true);
        it.clock(60);
        await it.ctl.sync.flush();

        expectNoneAtHome(it);
    });

    it('reaches the walk that is being recorded, and the fixes after the zone are cut by it as they come', async () => {
        const it = setup({ discovered: ACCOUNT });
        await recordPast(it);
        await it.ctl.addZone(HOME);
        // Back home: this fix is cut as it is taken.
        await it.fix(fixAt(25, 1), it.ctl);
        await it.fix(fixAt(30, 1000), it.ctl);
        await it.ctl.stop();
        it.clock(120);
        await it.ctl.sync.flush();

        const lats = sentLats(it);
        expect(lats).toHaveLength(4);
        expect(lats.some((lat) => Math.abs(lat - START.lat) < 0.001)).toBe(false);
    });

    it('keeps every original: the person’s own line and GPX hold the whole walk', async () => {
        const it = setup({ discovered: ACCOUNT, settings: { upload: 'never' } });
        await recordPast(it);
        await it.ctl.stop();
        const uuid = (await it.store.trips(ME))[0]!.uuid;
        await it.ctl.addZone(HOME);

        expect(await it.store.fixes(uuid)).toHaveLength(5);
        expect(await it.store.queueLength(uuid)).toBe(3);
    });

    it('makes no zone when the core cannot be loaded: the ruler is needed to cut', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.core = async () => {
            throw new Error('offline');
        };
        const ctl = createController(it.deps);
        await ctl.init();

        expect(await ctl.addZone(HOME)).toBeUndefined();
        expect(await it.store.zones()).toEqual([]);
        expect(ctl.state.notes.core).toBe(true);
    });
});

describe('the end of a forgotten recording while the upload is busy (R14)', () => {
    it('waits for the batch that is on its way, so that every point sent after the stretch is deleted from the server', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        for (let i = 0; i < 10; i++) await it.fix(fixAt(i * 5, i * 70), it.ctl);
        for (let i = 0; i < 400; i++) await it.fix(fixAt(60 + i * 5, 630 + (i % 2)), it.ctl);
        expect(it.ctl.state.dialog).toEqual({ kind: 'still' });

        // A batch is on its way (the whole queue) when the person answers "stop".
        const tripApi = it.server.api;
        const real = tripApi.points.bind(tripApi);
        let entered!: () => void;
        const inFlight = new Promise<void>((resolve) => (entered = resolve));
        let open!: () => void;
        const gate = new Promise<void>((resolve) => (open = resolve));
        it.server.api.points = async (...args) => (entered(), await gate, real(...args));
        it.clock(2200);
        const round = it.ctl.syncNow();
        await inFlight;
        const stopping = it.ctl.answerStill('stop');
        open();
        await Promise.all([round, stopping]);
        tripApi.points = real;
        it.clock(2300);
        await it.ctl.sync.flush();

        const [server] = [...it.server.trips.values()];
        // Only the walk is on the server, and not the 400 points of standing still the batch carried: they were deleted again.
        expect(server!.stored.length).toBeLessThan(20);
        expect(server!.stored).toEqual(Array.from({ length: server!.stored.length }, (_, i) => i));
        expect(server!.deleted).toHaveLength(1);
        // The trip ends at its last point (R19).
        expect(server!.endedAtMs).toBe(T0 + (server!.stored.length - 1) * 5000);
    });
});

describe('the name of a walk', () => {
    it('is its day in the page’s language for a guest, and the server’s name for an account once the end is answered', async () => {
        const guest = setup();
        await guest.store.putMeta('zone-offered', 'upload');
        await guest.ctl.init();
        await guest.ctl.pressRecord();
        await guest.fix(fixAt(0, 0), guest.ctl);
        await guest.ctl.stop();
        expect(guest.ctl.state.notes.saved).toMatchObject({ name: '18. des.', local: true });

        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        it.server.name('22222222-2222-4222-8222-000000000001', 'Storetoppen 18. des.');
        await it.ctl.sync.tick();
        await it.fix(fixAt(0, 0), it.ctl);
        await it.ctl.stop();

        expect(it.ctl.state.notes.saved).toMatchObject({ name: 'Storetoppen 18. des.', local: false });
        expect(it.ctl.state.trips[0]!.name).toBe('Storetoppen 18. des.');
    });
});

describe('an account deleted while its walk is being recorded (R24)', () => {
    it('stops and drops the walk, and nothing is written for the deleted account afterwards', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        await it.fix(fixAt(0, 0), it.ctl);
        await it.fix(fixAt(5, 10), it.ctl);
        it.server.refuse({ status: 401, body: { message: 'api.error.account_deleted' } });
        it.clock(20);
        await it.ctl.syncNow();

        expect(it.ctl.state.notes.accountDeleted).toBe(true);
        expect(it.ctl.recorder.state.phase).toBe('idle');
        expect(await it.store.allTrips()).toEqual([]);
        expect(it.log.cleared).toBeGreaterThan(0);
    });
});

describe('another tab changes the account while this one is confirmed (R23, R24)', () => {
    it('stops sending before the next round: nothing of A’s goes out under B’s cookie, and the page is unconfirmed again', async () => {
        const it = setup({ discovered: ACCOUNT });
        await unsentWalk(it, 'of-a', ME);
        await it.ctl.init();
        // Tab 2: A logged out and B logged in, and `/account/me` there remembered B.
        it.remember(8);
        it.clock(60);
        await it.ctl.syncNow();
        await it.ctl.sync.flush();

        expect(it.server.calls).toEqual([]);
        expect(it.ctl.state.account).toMatchObject({ kind: 'offline', owner: accountOwner(8) });
        expect(it.ctl.uploadMode()).toBe('never');
        // The screen shows what the remembered account holds, which is none of A's; A's walk is on the device, locked.
        expect(it.ctl.state.trips).toEqual([]);
        expect(await it.store.trips(ME)).toHaveLength(1);
    });

    it('is a pause even for a round that starts without the page’s beat: the mode itself says never', async () => {
        const it = setup({ discovered: ACCOUNT });
        await unsentWalk(it, 'of-a', ME);
        await it.ctl.init();
        it.remember(null); // A logged out in the other tab
        expect(it.ctl.uploadMode()).toBe('never');
        await it.ctl.sync.flush();

        expect(it.server.calls).toEqual([]);
        expect((await it.store.trip('of-a'))!.failed).toBeUndefined();
    });

    it('learns of it at once from the storage event, without waiting for a beat', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.ctl.init();
        it.remember(8);
        await it.ctl.accountChanged();

        expect(it.ctl.state.account.kind).toBe('offline');
        expect(it.ctl.state.account.owner).toBe(accountOwner(8));
    });

    it('does nothing when the remembered account is still its own', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.ctl.init();
        await it.ctl.accountChanged();

        expect(it.ctl.state.account.kind).toBe('account');
        expect(it.ctl.uploadMode()).toBe('live');
    });

    it('checks ownership again after writing the queued upload marker', async () => {
        const h = setup({ discovered: ACCOUNT });
        await unsentWalk(h, 'of-a', ME);
        await h.ctl.init();
        const update = h.store.updateTrip.bind(h.store);
        h.store.updateTrip = async (...args) => {
            const trip = await update(...args);
            if (trip?.putSent) h.remember(8);
            return trip;
        };
        await h.ctl.sync.flush();
        expect(h.server.trips.has('of-a')).toBe(false);
        expect((await h.store.trip('of-a'))?.created).toBe(false);
    });
    it('does not send between two batches once the account has changed: the next batch stays on the device', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(tripRecord('big', ME, { nextN: 1200 }));
        for (let n = 0; n < 1200; n++)
            await it.store.queueAppend('big', { n, point: { t: T0 + n * 5000, lat: 61 + n / 100_000, lon: 10 } });
        await it.ctl.init();
        it.deps.api.points = async (...args) => {
            const reply = await it.server.api.points(...args);
            it.remember(8); // the other tab acts while the first batch is on its way
            return reply;
        };
        await it.ctl.sync.flush();

        expect(it.server.calls.filter((call) => call.kind === 'points')).toHaveLength(1);
        expect(it.server.trips.get('big')!.stored).toHaveLength(500);
        expect((await it.store.trip('big'))!.failed).toBeUndefined();
    });

    it('does not read the trip list as the old account, and does not take its walks away because of B’s list', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(tripRecord('synced', ME, { created: true, endSent: true }));
        await it.ctl.init();
        it.remember(8);
        await it.ctl.refreshServerTrips();

        expect(it.log.listed).toBe(0);
        expect(await it.store.trip('synced')).toBeDefined();
    });

    it('does not take a walk away when the account changed while the list was on its way', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putTrip(tripRecord('synced', ME, { created: true, endSent: true }));
        await it.ctl.init();
        it.deps.api.list = async () => {
            it.remember(8);
            return { status: 200, body: { trips: [], full: true, server_time: 'T' } };
        };
        await it.ctl.refreshServerTrips();

        expect(await it.store.trip('synced')).toBeDefined();
    });

    it('goes on for B when the server then confirms B, and sends none of A’s', async () => {
        const it = setup({ discovered: ACCOUNT });
        await unsentWalk(it, 'of-a', ME);
        await unsentWalk(it, 'of-b', accountOwner(8));
        it.deps.rediscover = async () => accountOf(8);
        const ctl = createController(it.deps);
        await ctl.init();
        it.remember(8);
        it.clock(60);
        await ctl.syncNow();

        await vi.waitFor(() => expect(it.server.trips.has('of-b')).toBe(true));
        expect(it.server.trips.has('of-a')).toBe(false);
    });
});

describe('the account changes while a walk is being recorded (R23)', () => {
    async function recordingAs(discovered: Discovered, ask?: Discovered) {
        const it = setup({ discovered });
        const ctl = createController({ ...it.deps, ...(ask ? { rediscover: async () => ask } : {}) });
        await it.store.putMeta('zone-offered', 'upload');
        await ctl.init();
        await ctl.pressRecord();
        await it.fix(fixAt(0, 0), ctl);
        await it.fix(fixAt(5, 20), ctl);
        return { it, ctl };
    }

    /** The walk was ended, is still its owner’s and nobody else’s, and the screen is back to idle. */
    async function expectStoppedAndLocked(it: Harness, ctl: ReturnType<typeof createController>, owner: string) {
        expect(ctl.recorder.state.phase).toBe('idle');
        expect(ctl.state.recorder.phase).toBe('idle');
        const walks = await it.store.allTrips();
        expect(walks).toHaveLength(1);
        expect(walks[0]).toMatchObject({ owner, running: false });
        expect(it.server.calls).toEqual([]);
        expect(ctl.state.notes.accountChanged).toBe(true);
    }

    it('stops a walk for the old owner when a late /me names another account, and keeps it under its owner', async () => {
        const { it, ctl } = await recordingAs({ kind: 'offline', owner: accountOwner(1), me: null });
        it.remember(2);
        await ctl.accountFound(accountOf(2));

        await expectStoppedAndLocked(it, ctl, accountOwner(1));
        // The screen is B’s now: nothing of A’s is on it.
        expect(ctl.state.trips).toEqual([]);
        expect(ctl.state.account.owner).toBe(accountOwner(2));
    });

    it('stops it on a plain 401 too: the account is a guest now, and the walk stays locked to the account', async () => {
        const { it, ctl } = await recordingAs({ kind: 'offline', owner: accountOwner(1), me: null });
        it.remember(null);
        await ctl.accountFound({ kind: 'guest', owner: GUEST });

        await expectStoppedAndLocked(it, ctl, accountOwner(1));
        expect(ctl.state.trips).toEqual([]);
    });

    it('stops it when another tab changed the account of a confirmed page and the server then names the other account', async () => {
        const it = setup({ discovered: ACCOUNT });
        const ctl = createController({
            ...it.deps,
            rediscover: async () => (it.remember(8), accountOf(8)),
        });
        await it.store.putMeta('zone-offered', 'upload');
        await ctl.init();
        await ctl.pressRecord();
        await it.fix(fixAt(0, 0), ctl);
        it.remember(8);
        await ctl.accountChanged();

        // Visibility is revoked immediately. The saved-walk note waits for the durable stop.
        await vi.waitFor(() => expect(ctl.state.notes.accountChanged).toBe(true));
        await expectStoppedAndLocked(it, ctl, ME);
        expect(ctl.state.account).toMatchObject({ kind: 'account', owner: accountOwner(8) });
    });

    it('goes on recording when another tab only forgot the account (a login page) and the server then names the same one', async () => {
        const it = setup({ discovered: ACCOUNT });
        const ctl = createController({
            ...it.deps,
            rediscover: async () => (it.remember(7), ACCOUNT),
        });
        await it.store.putMeta('zone-offered', 'upload');
        await ctl.init();
        await ctl.pressRecord();
        await it.fix(fixAt(0, 0), ctl);
        it.remember(null);
        await ctl.accountChanged();

        await vi.waitFor(() => expect(ctl.state.account.kind).toBe('account'));
        expect(ctl.recorder.state.phase).toBe('recording');
        expect(ctl.state.notes.accountChanged).toBe(false);
        expect(ctl.uploadMode()).toBe('live');
    });

    it('closes the question of a long gap, or of standing still, that belonged to the walk', async () => {
        const { it, ctl } = await recordingAs({ kind: 'offline', owner: accountOwner(1), me: null });
        ctl.state.dialog = { kind: 'still' };
        it.remember(2);
        await ctl.accountFound(accountOf(2));

        expect(ctl.state.dialog).toBeNull();
    });

    it('does not stop a guest’s walk when a slow /me confirms an account: it goes on as the guest’s and sends nothing', async () => {
        const { it, ctl } = await recordingAs({ kind: 'guest', owner: GUEST });
        it.remember(7);
        await ctl.accountFound(ACCOUNT);

        expect(ctl.recorder.state.phase).toBe('recording');
        expect(ctl.state.notes.accountChanged).toBe(false);
        await it.fix(fixAt(10, 40), ctl);
        expect(ctl.recorder.state.trip).toMatchObject({ owner: GUEST, nextN: 3 });
        await ctl.syncNow();
        expect(it.server.calls).toEqual([]);
    });

    describe('a guest’s walk (R10a, R15)', () => {
        /** A guest signs in during a walk, as the page finds out after the login: nobody was confirmed when it began. */
        async function guestSignsIn(before = 0) {
            const { it, ctl } = await recordingAs({ kind: 'offline', owner: GUEST, me: null });
            await guestTrips(it.store, before);
            it.remember(7);
            await ctl.accountFound(ACCOUNT);
            await it.fix(fixAt(10, 40), ctl);
            return { it, ctl, walk: ctl.recorder.state.trip!.uuid };
        }
        /** The same browser after a reload, with the account it remembers now. */
        const reloaded = (it: Harness, discovered: Discovered = ACCOUNT) =>
            createController({ ...it.deps, discovered });

        it('is asked about when it ends under an account, and a yes sends it', async () => {
            const { it, ctl, walk } = await guestSignsIn();
            // Not while the walk goes on.
            expect(ctl.state.dialog).toBeNull();
            ctl.openFinish();
            expect(await ctl.saveFinish('')).toBe('saved');
            expect(it.server.calls).toEqual([]);
            expect(ctl.state.dialog).toEqual({ kind: 'adopt', count: 1 });

            await ctl.answerAdopt(true);
            expect((await it.store.trip(walk))!.owner).toBe(ME);
            expect(ctl.state.trips.map((trip) => trip.uuid)).toEqual([walk]);
            expect(it.server.kinds()).toEqual(['put', 'points', 'end']);
        });

        it('is asked about also when the account was asked about the others during it', async () => {
            const { it, ctl, walk } = await guestSignsIn(1);
            expect(ctl.state.dialog).toEqual({ kind: 'adopt', count: 1 });
            await ctl.answerAdopt(false);
            await ctl.stop();

            expect(ctl.state.dialog).toEqual({ kind: 'adopt', count: 1 });
            await ctl.answerAdopt(true);
            expect((await it.store.trip(walk))!.owner).toBe(ME);
            expect((await it.store.trip('g0'))!.owner).toBe(GUEST);
        });

        it('is asked about without waiting for an upload that does not answer', async () => {
            const { it, ctl } = await guestSignsIn();
            await it.store.putTrip(tripRecord('mine', ME));
            await it.store.queueAppend('mine', { n: 0, point: { t: T0, lat: 60, lon: 10 } });
            it.deps.api.put = () => new Promise(() => {});
            void ctl.stop();
            await vi.waitFor(() => expect(ctl.state.dialog).toEqual({ kind: 'adopt', count: 1 }));
        });

        it('that ends while nobody is confirmed is asked about once the server has said who it is', async () => {
            const { it, ctl } = await recordingAs({ kind: 'offline', owner: GUEST, me: null });
            await ctl.stop();
            expect(ctl.state.dialog).toBeNull();
            it.remember(7);
            await ctl.accountFound(ACCOUNT);
            expect(ctl.state.dialog).toEqual({ kind: 'adopt', count: 1 });
        });

        it('that a “still recording?” ended while the account was found is asked about too', async () => {
            const { it, ctl } = await recordingAs({ kind: 'offline', owner: GUEST, me: null });
            for (let i = 2; i < 400; i++) await it.fix(fixAt(i * 5, 20 + (i % 2)), ctl);
            expect(ctl.state.dialog).toEqual({ kind: 'still' });
            const update = it.store.updateTrip.bind(it.store);
            let write!: () => void;
            vi.spyOn(it.store, 'updateTrip').mockImplementationOnce(async (...args) => {
                await new Promise<void>((resolve) => (write = resolve));
                return update(...args);
            });
            const stopping = ctl.answerStill('stop');
            await vi.waitFor(() => expect(write).toBeDefined());
            it.remember(7);
            await ctl.accountFound(ACCOUNT);
            write();
            await stopping;
            expect(ctl.state.dialog).toEqual({ kind: 'adopt', count: 1 });
        });

        it('that was discarded asks nothing', async () => {
            const { it, ctl } = await guestSignsIn();
            ctl.openFinish();
            await ctl.requestDiscard();
            await ctl.confirmDiscard();
            expect(ctl.state.dialog).toBeNull();
            expect(await it.store.allTrips()).toEqual([]);
        });

        it.each([
            ['confirmed', ACCOUNT],
            ['not confirmed yet', { kind: 'offline', owner: ME, me: null } as Discovered],
        ])('goes on when the page is loaded anew under the account, %s', async (_, discovered) => {
            const { it, ctl, walk } = await guestSignsIn();
            await ctl.recorder.suspend();
            it.clock(60);
            const next = reloaded(it, discovered);
            expect(await next.gateState()).toEqual({ recording: true });
            await next.init();
            expect(next.recorder.state).toMatchObject({ phase: 'recording', trip: { uuid: walk, owner: GUEST } });
            await it.fix(fixAt(65, 60), next);
            expect((await it.store.trip(walk))!.nextN).toBe(4);

            await next.accountFound(ACCOUNT);
            expect(next.recorder.state.phase).toBe('recording');
            await next.stop();
            expect(next.state.dialog).toEqual({ kind: 'adopt', count: 1 });
        });

        it('left for longer than half an hour is asked about first, and then whether to move it', async () => {
            const { it, ctl, walk } = await guestSignsIn();
            await ctl.recorder.suspend();
            it.clock(3600);
            const next = reloaded(it);
            await next.init();
            expect(next.state.dialog).toMatchObject({ kind: 'resume' });
            await next.answerResume('stop');
            expect(await it.store.trip(walk)).toMatchObject({ owner: GUEST, running: false });
            expect(next.state.dialog).toEqual({ kind: 'adopt', count: 1 });
        });

        it('is left alone while another tab records it', async () => {
            const { it, walk } = await guestSignsIn();
            const next = reloaded({
                ...it,
                deps: { ...it.deps, lock: { ...it.deps.lock, acquire: async () => false } },
            });
            await next.init();
            expect(next.recorder.state.phase).toBe('idle');
            expect(next.state.notes.otherTab).toBe(true);
            expect((await it.store.trip(walk))!.running).toBe(true);
        });

        it('waits for the account’s own walk, and nobody picks up another account’s', async () => {
            const { it, ctl, walk } = await guestSignsIn();
            await ctl.recorder.suspend();
            const running = { running: true, endedAtMs: undefined, lastFixMs: T0 + 10_000 };
            await it.store.putTrip(tripRecord('mine', ME, running));
            await it.store.putTrip(tripRecord('theirs', accountOwner(8), running));
            const next = reloaded(it);
            await next.init();
            expect(next.recorder.state.trip!.uuid).toBe('mine');
            await next.recorder.suspend();

            await it.store.deleteTrip('mine');
            await it.store.deleteTrip(walk);
            const last = reloaded(it);
            expect(await last.gateState()).toMatchObject({ recording: null });
            await last.init();
            expect(last.recorder.state.phase).toBe('idle');
        });
    });

    it('goes on recording when the account the server names is the walk’s own', async () => {
        const { it, ctl } = await recordingAs({ kind: 'offline', owner: accountOwner(1), me: null });
        await ctl.accountFound(accountOf(1));

        expect(ctl.recorder.state.phase).toBe('recording');
        expect(ctl.state.notes.accountChanged).toBe(false);
        await it.fix(fixAt(10, 40), ctl);
        expect(ctl.recorder.state.trip?.nextN).toBe(3);
    });
});

describe('a hidden zone made in another tab (R19, R21)', () => {
    // `random() = 0.5`-style zone: START is inside, a place 1 km north is far outside.
    const HOME: Zone = {
        id: 1,
        lat: START.lat,
        lon: START.lon,
        radius: 200,
        shift: { bearing: 180, fraction: 0.45 },
    };

    async function recording() {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        await it.fix(fixAt(0, 1000), it.ctl);
        return it;
    }

    it('is read again by the tab that is recording, and the fixes after it are cut by it', async () => {
        const it = await recording();
        // Tab 2 saved the zone and cut the queue it could see.
        await it.store.putZone(HOME);
        await it.ctl.zonesChanged();
        await it.fix(fixAt(5, 1), it.ctl);
        await it.fix(fixAt(10, 1000), it.ctl);

        const uuid = it.ctl.recorder.state.trip!.uuid;
        expect((await it.store.fixes(uuid)).map((fix) => fix.hidden)).toEqual([false, true, false]);
        expect(await it.store.queueLength(uuid)).toBe(2);
        expect(it.ctl.state.zones.map((zone) => zone.id)).toEqual([1]);
    });

    it('is forgotten again when the other tab removes it', async () => {
        const it = await recording();
        await it.store.putZone(HOME);
        await it.ctl.zonesChanged();
        await it.store.deleteZone(1);
        await it.ctl.zonesChanged();
        await it.fix(fixAt(5, 1), it.ctl);

        expect((await it.store.fixes(it.ctl.recorder.state.trip!.uuid)).map((fix) => fix.hidden)).toEqual([
            false,
            false,
        ]);
    });

    it.each(['stored', 'unreadable'])('never queues a home fix after a missed zone signal (%s)', async (kind) => {
        const it = await recording();
        const uuid = it.ctl.recorder.state.trip!.uuid;
        await it.store.putZone(HOME);
        const zones = it.store.zones.bind(it.store);
        if (kind === 'unreadable')
            it.store.zones = async () => {
                throw new Error('unavailable');
            };
        await it.fix(fixAt(5, 1), it.ctl);
        it.store.zones = zones;
        await it.store.deleteZone(1);
        await it.fix(fixAt(10, 1000), it.ctl);
        expect((await it.store.fixes(uuid)).map((fix) => fix.hidden)).toEqual([false, true, false]);
        expect((await it.store.queueRange(uuid, 0, 5)).map((entry) => entry.n)).toEqual([0, 2]);
        await it.ctl.sync.flush();
        expect(sentLats(it)).toHaveLength(2);
    });

    it('is enforced by the last gate even when this tab was never told: nothing at home leaves the device', async () => {
        const it = await recording();
        await it.store.putZone(HOME); // saved by the other tab without an announcement
        await it.fix(fixAt(5, 1), it.ctl);
        await it.fix(fixAt(10, 2), it.ctl);
        await it.fix(fixAt(15, 1000), it.ctl);
        await it.ctl.stop();
        it.clock(120);
        await it.ctl.sync.flush();

        const lats = sentLats(it);
        expect(lats).toHaveLength(2);
        expect(lats.some((lat) => Math.abs(lat - START.lat) < 0.001)).toBe(false);
        const batch = it.server.calls.find((call) => call.kind === 'points')!.body as Array<{ new_segment?: boolean }>;
        expect(batch.map((point) => point.new_segment === true)).toEqual([false, true]);
    });

    it('sends nothing while zones are stored and the ruler cannot be had: it cannot be told what is inside them', async () => {
        const it = setup({ discovered: ACCOUNT });
        await unsentWalk(it, 'of-a', ME);
        await it.store.putZone(HOME);
        it.deps.core = async () => {
            throw new Error('offline');
        };
        const ctl = createController(it.deps);
        await ctl.init();
        await ctl.sync.flush();

        expect(it.server.calls).toEqual([]);
        expect(ctl.state.notes.core).toBe(true);
        expect((await it.store.trip('of-a'))!.failed).toBeUndefined();
    });

    it('pauses uploads without losing queued points until a damaged zone is repaired', async () => {
        const it = setup({ discovered: ACCOUNT });
        await unsentWalk(it, 'of-a', ME);
        await it.store.putZone({ ...HOME, lat: 91 });
        await it.ctl.init();
        await it.ctl.sync.flush();
        expect(it.server.calls).toEqual([]);
        expect(await it.store.queueLength('of-a')).toBe(3);
        await it.store.putZone({ ...HOME, lat: 30 });
        await it.ctl.zonesChanged();
        await it.ctl.sync.flush();
        expect(it.server.trips.get('of-a')!.stored).toEqual([0, 1, 2]);
    });

    it('needs no ruler when there are no zones', async () => {
        const it = setup({ discovered: ACCOUNT });
        await unsentWalk(it, 'of-a', ME);
        it.deps.core = async () => {
            throw new Error('offline');
        };
        const ctl = createController(it.deps);
        await ctl.init();
        await ctl.sync.flush();

        expect(it.server.trips.get('of-a')!.stored).toEqual([0, 1, 2]);
    });

    it('is announced when a zone is made, resized or removed here, so that the other tabs read the zones again', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.ctl.init();
        const zone = (await it.ctl.addZone({ lat: START.lat, lon: START.lon, radius: 200 }))!;
        expect(it.log.announced).toBe(1);
        await it.ctl.resizeZone(zone.id, 300);
        expect(it.log.announced).toBe(2);
        await it.ctl.removeZone(zone.id);
        expect(it.log.announced).toBe(3);
    });
});

describe('the zone cut after a lost reply (R21)', () => {
    it('removes the newly hidden point while keeping the numbers of later points', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        await it.ctl.init();
        await it.ctl.pressRecord();
        // 300 m apart, so that a zone over one of them covers it alone.
        for (let i = 0; i < 6; i++) await it.fix(fixAt(i * 5, 1000 + i * 300), it.ctl);
        // The batch reaches the server and its reply is lost.
        it.deps.api.points = async (...args) => (await it.server.api.points(...args), { status: 0 });
        it.clock(15);
        await it.ctl.syncNow();
        it.deps.api.points = (...args) => it.server.api.points(...args);
        expect(it.server.trips.get(it.ctl.recorder.state.trip!.uuid)!.stored).toEqual([0, 1, 2, 3, 4, 5]);

        // Two more points, then a zone over one of the six the server holds.
        await it.fix(fixAt(30, 2800), it.ctl);
        await it.fix(fixAt(35, 3100), it.ctl);
        await it.ctl.addZone({ lat: START.lat + 1600 / 111_195, lon: START.lon, radius: 100 });
        await it.ctl.stop();
        it.clock(200);
        await it.ctl.sync.flush();

        // The checkpoint confirms that the server already holds point 2 inside the new zone.
        const uuid = (await it.store.allTrips())[0]!.uuid;
        const saved = it.server.trips.get(uuid)!;
        expect(saved.deleted).toEqual([[2, 2]]);
        expect(saved.stored).toEqual([0, 1, 3, 4, 5, 6, 7]);
    });
});

describe('a saved trip’s menu (R31)', () => {
    async function saved(it: ReturnType<typeof setup>, owner: string, uuid: string, extra = {}) {
        await it.store.putTrip(tripRecord(uuid, owner as typeof ME, { nextN: 1, ...extra }));
        await it.ctl.init();
    }

    it('retires a pending heat reply when the first sync finishes a delete queued before page load', async () => {
        const it = setup({ discovered: ACCOUNT, settings: { heat: true, tracks: false } });
        await queueDiscard(it.store, ME, 'earlier');
        await it.ctl.init();
        let release!: (value: Reply) => void;
        const heat = vi
            .spyOn(it.deps.api, 'heat')
            .mockImplementationOnce(() => new Promise((done) => (release = done)));
        it.ctl.trips.viewSettled({ west: 10, south: 60, east: 10.2, north: 60.2, zoom: 12 });
        const earlier = it.ctl.trips.refresh();
        expect(heat).toHaveBeenCalledTimes(1);
        await it.ctl.syncNow();
        expect(it.server.kinds()).toEqual(['remove']);
        release({ status: 200, body: heatAnswer(1, [[10, 60]]) });
        await earlier;
        await it.ctl.syncNow();
        expect(heat).toHaveBeenCalledTimes(2);
        expect(it.ctl.trips.state.heat.trails?.map((trail) => trail.parts[0]!.n)).toEqual([]);
    });

    it('refreshes the heat of a stationary map once when the upload of a saved walk finishes', async () => {
        const it = setup({ discovered: ACCOUNT, settings: { heat: true, tracks: false } });
        const heat = vi.spyOn(it.deps.api, 'heat');
        await saved(it, ME, 'saved');
        await it.store.queueAppend('saved', { n: 0, point: { t: T0, ...START } });
        it.ctl.trips.viewSettled({ west: 10, south: 60, east: 10.2, north: 60.2, zoom: 12 });
        await it.ctl.trips.refresh();
        expect(heat).toHaveBeenCalledTimes(1);
        await it.ctl.syncNow();
        expect(it.server.kinds()).toContain('end');
        expect(heat).toHaveBeenCalledTimes(2);
        await it.ctl.syncNow();
        expect(heat).toHaveBeenCalledTimes(2);
    });

    it('renames a trip the server holds there first, then names it on the device as the person’s own', async () => {
        const it = setup({ discovered: ACCOUNT });
        const sent: Array<[string, string]> = [];
        it.deps.api.rename = async (uuid, name) => (sent.push([uuid, name]), { status: 200 });
        await saved(it, ME, 't1', { created: true });
        expect(await it.ctl.trips.rename('t1', ' Kveldstur ')).toBe('ok');
        expect(sent).toEqual([['t1', 'Kveldstur']]);
        expect((await it.store.trip('t1'))!.typedName).toBe('Kveldstur');
        expect(it.ctl.state.trips.find((trip) => trip.uuid === 't1')!.typedName).toBe('Kveldstur');
    });

    it('keeps the newer name when the trip is renamed while Finish is on its way', async () => {
        const h = await recording({ discovered: ACCOUNT });
        await walkOn(h, 3);
        const { uuid } = h.ctl.recorder.state.trip!;
        const end = h.server.api.end.bind(h.server.api);
        const sent = Promise.withResolvers<void>();
        const deliver = Promise.withResolvers<void>();
        h.server.api.end = async (...args) => {
            sent.resolve();
            await deliver.promise;
            return end(...args);
        };
        h.deps.api.rename = async (id, name) => {
            h.server.trips.get(id)!.typedName = name;
            return { status: 200 };
        };

        h.ctl.openFinish();
        const saving = h.ctl.saveFinish('Før');
        await sent.promise;
        const renaming = h.ctl.trips.rename(uuid, 'Etter');
        // Give the second request time to overtake the first if the sender lets it.
        await new Promise((done) => setTimeout(done));
        deliver.resolve();
        expect(await saving).toBe('saved');
        expect(await renaming).toBe('ok');
        expect(h.server.trips.get(uuid)?.typedName).toBe('Etter');
        expect(h.ctl.trips.finderRows().mine[0]?.name).toBe('Etter');
    });

    it('shows the name a sent trip was given elsewhere, in the list and on the map, and not the one typed at Finish', async () => {
        const it = await recording({ discovered: ACCOUNT });
        await walkOn(it, 3);
        it.ctl.openFinish();
        expect(await it.ctl.saveFinish('Kveldstur')).toBe('saved');
        const { uuid } = it.ctl.state.trips[0]!;
        expect(it.server.trips.get(uuid)).toMatchObject({ typedName: 'Kveldstur' });
        const names = (ctl: typeof it.ctl) => ctl.trips.finderRows().mine.map((row) => row.name);

        const trip = { uuid, name: 'Rundt vannet', started_at_ms: T0, ended_at_ms: T0 + 10_000, totals: {} };
        it.deps.api.list = async () => ({ status: 0 });
        const offline = createController(it.deps);
        await offline.init();
        await offline.refreshServerTrips();
        expect(names(offline)).toEqual(['Kveldstur']);

        it.deps.api.list = async () => ({ status: 200, body: { trips: [trip], full: true, server_time: 'T' } });
        const again = createController(it.deps);
        await again.init();
        await again.refreshServerTrips();
        expect(names(again)).toEqual(['Rundt vannet']);
        expect(again.trips.tracksKey()).toContain('Rundt vannet');
    });

    it('does not say that a sent trip was renamed when the account is not confirmed: nothing would send the name', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: ME, me: null } });
        const asked = vi.fn(async () => ({ status: 200 }));
        it.deps.api.rename = asked;
        await saved(it, ME, 't1', { created: true, endSent: true, name: 'Før' });
        expect(await it.ctl.trips.rename('t1', 'Etter')).toBe('failed');
        expect((await it.store.trip('t1'))!.typedName).toBeUndefined();
        // One whose end is still to be sent takes the name with it.
        await it.store.putTrip(tripRecord('t2', ME, { created: true }));
        expect(await it.ctl.trips.rename('t2', 'Etter')).toBe('ok');
        expect((await it.store.trip('t2'))!.typedName).toBe('Etter');
        expect(asked).not.toHaveBeenCalled();
    });

    it('keeps the old name when the server says the trip is gone, is refused or is unreachable', async () => {
        const it = setup({ discovered: ACCOUNT });
        await saved(it, ME, 't1', { created: true, name: 'Før' });
        for (const [status, answer] of [
            [404, 'gone'],
            [422, 'invalid'],
            [0, 'failed'],
            [500, 'failed'],
        ] as const) {
            it.deps.api.rename = async () => ({ status });
            expect(await it.ctl.trips.rename('t1', 'Etter')).toBe(answer);
            expect((await it.store.trip('t1'))!.typedName).toBeUndefined();
        }
    });

    it('names a trip the server does not hold yet only on the device, asking nothing, and a name with nothing in it is not one', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.deps.api.rename = async () => {
            throw new Error('the server must not be asked');
        };
        await saved(it, ME, 't1');
        expect(await it.ctl.trips.rename('t1', 'Min tur')).toBe('ok');
        expect((await it.store.trip('t1'))!.typedName).toBe('Min tur');
        expect(await it.ctl.trips.rename('t1', ' \n ')).toBe('invalid');
    });

    it('does not rename or delete the walk being recorded', async () => {
        const it = setup({ discovered: ACCOUNT });
        await saved(it, ME, 't1', { running: true, created: true });
        expect(await it.ctl.trips.rename('t1', 'Nytt')).toBe('failed');
        await it.ctl.trips.remove('t1');
        expect(await it.store.trip('t1')).toBeDefined();
    });

    it.each(['admission', 'commit'])('rejects a saved delete during session refusal drain at %s', async (stage) => {
        const it = setup({ discovered: structuredClone(ACCOUNT) });
        rememberAccount(true);
        rememberAccountId(7);
        it.deps.generation = accountGeneration;
        it.ctl.refused = vi.fn(async () => {});
        await saved(it, ME, 't1', { created: true });
        await it.store.appendFix('t1', { n: 0, t: T0, ...START, hidden: false });
        const session = observeSession(it.ctl)!;
        try {
            const enqueue = it.store.enqueueDiscard.bind(it.store);
            const commit = vi.fn<typeof enqueue>(async (...args) => {
                session.denied!();
                return enqueue(...args);
            });
            it.store.enqueueDiscard = commit;
            if (stage === 'admission') session.denied!();
            await it.ctl.trips.remove('t1');
            expect(commit).toHaveBeenCalledTimes(stage === 'admission' ? 0 : 1);
            expect(await it.store.fixes('t1')).toHaveLength(1);
            expect(await pendingDiscards(it.store, ME)).toEqual([]);
            expect(it.ctl.state.account.kind).toBe('account');
        } finally {
            session.finish();
            it.ctl.dispose();
            localStorage.clear();
        }
    });

    it.each(['refused', 'failed', 'committed'])(
        'reports the durable saved deletion result and sends only an accepted delete (%s)',
        async (stage) => {
            const h = setup({ discovered: structuredClone(ACCOUNT), settings: { upload: 'never' } });
            rememberAccount(true);
            rememberAccountId(7);
            h.deps.generation = accountGeneration;
            h.ctl.refused = vi.fn(async () => {});
            // Reconfirmation may refresh the full server list. Keep the saved walk in that list.
            h.deps.api.list = async () => ({ status: 200, body: { trips: [{ uuid: 'saved' }], full: true } });
            await saved(h, ME, 'saved', { created: true });
            await h.store.appendFix('saved', { n: 0, t: T0, ...START, hidden: false });
            const session = observeSession(h.ctl)!;
            try {
                const enqueue = h.store.enqueueDiscard.bind(h.store);
                h.store.enqueueDiscard = async (...args) => {
                    if (stage === 'failed') throw new Error('transaction aborted');
                    if (stage === 'refused') session.denied!();
                    const result = await enqueue(...args);
                    // The old controller attempted another guarded delete here.
                    if (stage === 'committed') session.denied!();
                    return result;
                };
                const committed = stage === 'committed';
                expect(await h.ctl.trips.remove('saved')).toBe(
                    committed ? undefined : stage === 'failed' ? 'storage' : false,
                );
                expect(await h.store.fixes('saved')).toHaveLength(committed ? 0 : 1);
                expect(await pendingDiscards(h.store, ME)).toEqual(committed ? ['saved'] : []);
                session.finish();
                await h.ctl.accountFound(structuredClone(ACCOUNT));
                await h.ctl.sync.flush();
                expect(h.server.kinds().filter((kind) => kind === 'remove')).toHaveLength(committed ? 1 : 0);
                expect(await pendingDiscards(h.store, ME)).toEqual([]);
                expect(await h.store.fixes('saved')).toHaveLength(committed ? 0 : 1);
            } finally {
                session.finish();
                h.ctl.dispose();
                localStorage.clear();
            }
        },
    );

    it.each(['admission', 'transaction', 'generation'])(
        'protects the only device copy of an account walk at %s',
        async (stage) => {
            const h = setup({ discovered: structuredClone(ACCOUNT), settings: { upload: 'never' } });
            rememberAccount(true);
            rememberAccountId(7);
            h.deps.generation = accountGeneration;
            h.ctl.refused = vi.fn(async () => {});
            await saved(h, ME, 'local');
            await h.store.appendFix('local', { n: 0, t: T0, ...START, hidden: false });
            const session = observeSession(h.ctl)!;
            try {
                const remove = h.store.deleteTrip.bind(h.store);
                const commit = vi.fn<typeof remove>(async (...args) => {
                    if (stage === 'transaction') session.denied!();
                    if (stage === 'generation') {
                        rememberAccount(false);
                        rememberAccount(true);
                        rememberAccountId(7);
                    }
                    return remove(...args);
                });
                h.store.deleteTrip = commit;
                if (stage === 'admission') session.denied!();
                await h.ctl.trips.remove('local');
                expect(commit).toHaveBeenCalledTimes(stage === 'admission' ? 0 : 1);
                expect(await h.store.fixes('local')).toHaveLength(1);
                expect(await pendingDiscards(h.store, ME)).toEqual([]);
                expect(h.ctl.state.trips.map((t) => t.uuid)).toEqual(['local']);
            } finally {
                session.finish();
                h.ctl.dispose();
                localStorage.clear();
            }
        },
    );

    it.each([false, true])(
        'requires persistent storage for a server-only delete (device available %s)',
        async (available) => {
            const h = setup({ discovered: ACCOUNT });
            h.deps.zonesAvailable = available;
            h.deps.api.trip = async () => ({
                status: 200,
                body: {
                    trip: { uuid: 'saved', access: 'owner', name: 'Walk', started_at_ms: T0 },
                    track: { lon: [10, 10], lat: [60, 60.01], ele: [0, 1], starts: [0] },
                },
            });
            await h.ctl.init();
            await h.ctl.trips.openReview('saved');
            const review = h.ctl.trips.state.review;
            expect(review?.trip).toMatchObject({ onDevice: false, onServer: true });
            const enqueue = vi.spyOn(h.store, 'enqueueDiscard');
            expect(await h.ctl.trips.remove('saved')).toBe(available ? undefined : 'storage');
            await h.ctl.sync.flush();
            expect(h.ctl.trips.state.review).toBe(available ? null : review);
            expect(enqueue).toHaveBeenCalledTimes(available ? 1 : 0);
            expect(h.server.kinds().filter((kind) => kind === 'remove')).toHaveLength(available ? 1 : 0);
            expect(await pendingDiscards(h.store, ME)).toEqual([]);
        },
    );

    it('never converts a vanished device review into a server-only delete while waiting for the upload lock', async () => {
        const h = setup({ discovered: ACCOUNT });
        await saved(h, ME, 'saved', { created: true });
        await h.ctl.trips.openReview('saved');
        expect(h.ctl.trips.state.review?.trip?.onDevice).toBe(true);
        const held = h.ctl.sync.exclusive(async () => {
            await h.store.deleteTrip('saved');
            h.ctl.state.trips = [];
        });
        const deleting = h.ctl.trips.remove('saved');
        await held;
        // The viewer is verified: the refusal is the changed trip's, not a request to log in again.
        expect(await deleting).toBe('changed');
        await h.ctl.sync.flush();
        expect(await pendingDiscards(h.store, ME)).toEqual([]);
        expect(h.server.kinds()).not.toContain('remove');
        expect(h.ctl.trips.state.review?.trip?.onDevice).toBe(true);
    });

    it('reports the committed saved withdrawal immediately even if the next device read fails', async () => {
        const h = setup({ discovered: structuredClone(ACCOUNT), settings: { upload: 'never' } });
        await saved(h, ME, 'saved', { created: true });
        await h.store.updateTrip('saved', {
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
        vi.spyOn(h.store, 'trips').mockRejectedValue(new Error('read failed'));
        vi.spyOn(h.store, 'meta').mockRejectedValue(new Error('read failed'));
        try {
            expect(await h.ctl.trips.remove('saved')).toBeUndefined();
            expect(h.ctl.withdrawals.withdrawing).toBe(true);
            expect(h.ctl.state.trips).toEqual([]);
        } finally {
            h.ctl.dispose();
            localStorage.clear();
        }
    });

    it('keeps saved GPS and pending Stop until the device owner can be verified', async () => {
        const it = setup({ discovered: { kind: 'offline', owner: ME, me: null } });
        const publication = { generation: 'a', epoch: 1, stopping: true, withdrawalUntil: null };
        await saved(it, ME, 't1', { created: true, publication });
        await it.store.appendFix('t1', { n: 0, t: T0, ...START, hidden: false });
        await it.ctl.trips.remove('t1');
        expect((await it.store.trip('t1'))?.publication).toEqual(publication);
        expect(await it.store.fixes('t1')).toHaveLength(1);
        expect(it.ctl.state.trips.map((t) => t.uuid)).toEqual(['t1']);
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
    });

    it('deletes a trip the server holds from the device at once and keeps the delete until the server has answered it', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.server.refuse({ status: 0 }, 'remove');
        await saved(it, ME, 't1', { created: true });
        await it.ctl.trips.remove('t1');
        expect(await it.store.trip('t1')).toBeUndefined();
        expect(it.ctl.state.trips.find((trip) => trip.uuid === 't1')).toBeUndefined();
        expect(await pendingDiscards(it.store, ME)).toEqual(['t1']);
    });

    it('does the delete while the upload is not mid-round: a round that is running finishes first (finding 5)', async () => {
        const it = setup({ discovered: ACCOUNT });
        await saved(it, ME, 't1', { created: true });
        // Work that holds the sync off, as a round of the upload does: the delete must wait for it.
        let release: () => void = () => {};
        const holding = it.ctl.sync.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
        const deleting = it.ctl.trips.remove('t1');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(await it.store.trip('t1')).toBeDefined();
        expect(await pendingDiscards(it.store, ME)).toEqual([]);
        release();
        await holding;
        await deleting;
        expect(await it.store.trip('t1')).toBeUndefined();
        expect(await pendingDiscards(it.store, ME)).toEqual(['t1']);
    });

    it('keeps both deletes when two trips are deleted at once: the list of deletes is read and written one at a time (finding 5)', async () => {
        const it = setup({ discovered: ACCOUNT });
        it.server.refuse({ status: 0 }, 'remove');
        await saved(it, ME, 'a', { created: true });
        await it.store.putTrip(tripRecord('b', ME, { nextN: 1, created: true }));
        await it.ctl.init();
        await Promise.all([it.ctl.trips.remove('a'), it.ctl.trips.remove('b')]);
        expect((await pendingDiscards(it.store, ME)).sort()).toEqual(['a', 'b']);
    });

    it('does not let a delete that fails to send be an unhandled rejection', async () => {
        const it = setup({ discovered: ACCOUNT });
        await saved(it, ME, 't1', { created: true });
        const lost: unknown[] = [];
        const catcher = (reason: unknown) => void lost.push(reason);
        process.on('unhandledRejection', catcher);
        try {
            // The delete's own read of the trips is the first; the upload that follows it reads them again, and that read fails.
            const real = it.store.trips.bind(it.store);
            let reads = 0;
            it.store.trips = async (owner) => {
                if (++reads > 1) throw new Error('the device could not be read');
                return real(owner);
            };
            await it.ctl.trips.remove('t1');
            await new Promise((resolve) => setTimeout(resolve, 50));
        } finally {
            process.off('unhandledRejection', catcher);
        }
        expect(lost).toEqual([]);
    });

    it('deletes a guest’s trip from the device only: there is no server to tell', async () => {
        const it = setup({ discovered: GUESTLY });
        await saved(it, GUEST, 'g1');
        await it.ctl.trips.remove('g1');
        expect(await it.store.trip('g1')).toBeUndefined();
        expect(it.server.kinds()).toEqual([]);
    });

    it('forgets what the server said when the owner of the page changes, and when everything is removed from the device', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.ctl.init();
        it.deps.api.lines = async () => ({
            status: 200,
            body: {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        properties: { uuid: 's', name: null, started_at_ms: T0, distance_m: 1 },
                        geometry: {
                            type: 'MultiLineString',
                            coordinates: [
                                [
                                    [10, 60],
                                    [10.1, 60.1],
                                ],
                            ],
                        },
                    },
                ],
            },
        });
        it.ctl.trips.viewSettled({ west: 10, south: 60, east: 10.2, north: 60.2, zoom: 12 });
        await it.ctl.trips.refresh();
        expect(it.ctl.trips.state.ghosts).toHaveLength(1);
        await it.ctl.requestRemoveAll();
        await it.ctl.confirmRemoveAll();
        expect(it.ctl.trips.state.ghosts).toEqual([]);
    });

    it('lets go of the trips’ timers when the page is disposed (finding 15)', async () => {
        vi.useFakeTimers();
        try {
            const it = setup({ discovered: ACCOUNT });
            await it.ctl.init();
            const before = vi.getTimerCount();
            it.ctl.trips.viewSettled({ west: 10, south: 60, east: 10.2, north: 60.2, zoom: 12 });
            expect(vi.getTimerCount()).toBe(before + 1);
            it.ctl.dispose();
            expect(vi.getTimerCount()).toBe(before);
        } finally {
            vi.useRealTimers();
        }
    });

    it('stops asking for the position when the page is disposed, with the dot on and with a walk recorded', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        const watched = new Set<object>();
        const { geo } = it.deps;
        const watch = geo.watch.bind(geo);
        geo.watch = (...on) => {
            const stop = watch(...on);
            const one = {};
            watched.add(one);
            return () => {
                watched.delete(one);
                stop();
            };
        };
        await it.ctl.init();
        await it.ctl.pressRecord();
        expect(watched.size).toBeGreaterThan(0);

        it.ctl.dispose();
        await it.ctl.recorder.idle();

        expect(watched.size).toBe(0);
        expect((await it.store.trips(ME))[0]).toMatchObject({ running: true });
    });

    it('closes the review when a walk begins', async () => {
        const it = setup({ discovered: ACCOUNT });
        await it.store.putMeta('zone-offered', 'upload');
        await saved(it, ME, 't1', { created: true });
        await it.store.appendFix('t1', { n: 0, ...fixAt(0, 0), hidden: false });
        await it.ctl.trips.openReview('t1');
        expect(it.ctl.trips.state.review).not.toBeNull();
        await it.ctl.pressRecord();
        expect(it.ctl.trips.state.review).toBeNull();
    });
});

// The review's "Share" asks the PAGE for the sheet (`pages/Map.vue` brings it on demand, `components/map/ShareHost.vue`): the
// screen and the page meet in the controller's state, which is all that must hold here.
describe('the share sheet asked for from the review', () => {
    it('is not asked for until someone asks, and asks for one trip at a time', () => {
        const it = setup({ discovered: ACCOUNT });
        expect(it.ctl.state.sharing).toEqual({ uuid: null, failures: 0 });

        it.ctl.askShare('t1');
        expect(it.ctl.state.sharing.uuid).toBe('t1');
        it.ctl.askShare('t2');
        expect(it.ctl.state.sharing.uuid).toBe('t2');

        it.ctl.closeShare();
        expect(it.ctl.state.sharing).toEqual({ uuid: null, failures: 0 });
    });

    it('counts a sheet that could not be brought, so that the screen says so once for each, and withdraws the question', () => {
        const it = setup({ discovered: ACCOUNT });
        it.ctl.askShare('t1');

        it.ctl.shareFailed();
        expect(it.ctl.state.sharing).toEqual({ uuid: null, failures: 1 });
        it.ctl.askShare('t1');
        it.ctl.shareFailed();
        expect(it.ctl.state.sharing.failures).toBe(2);
    });
});

describe('a Friends read discovers a replaced cookie', () => {
    it('immediately retires local trips, review and outstanding device reads even if discovery stalls', async () => {
        const { ctl, store, deps } = setup({ discovered: ACCOUNT });
        await store.putTrip(tripRecord('old', ME, { nextN: 2 }));
        await store.appendFix('old', { n: 0, t: T0, ...START, hidden: false });
        await ctl.init();
        await ctl.trips.openReview('old');
        expect(ctl.trips.state.review?.trip?.onDevice).toBe(true);
        const previous = await store.trips(ME);
        const fixes = await store.fixes('old');
        let answerList!: () => void;
        let answerTrack!: () => void;
        vi.spyOn(store, 'trips').mockImplementationOnce(
            () => new Promise((resolve) => (answerList = () => resolve(previous))),
        );
        vi.spyOn(store, 'fixes').mockImplementationOnce(
            () => new Promise((resolve) => (answerTrack = () => resolve(fixes))),
        );
        const read = ctl.accountChanged();
        const track = ctl.trackOf('old');
        await vi.waitFor(() => expect(answerList).toBeDefined());
        deps.rediscover = () => new Promise(() => {});
        void ctl.accountMismatch();
        expect(ctl.trackIds()).toEqual([]);
        expect(ctl.trips.state.review).toBeNull();
        answerList();
        answerTrack();
        await read;
        expect(await track).toEqual([]);
        expect(await ctl.trackOf('old')).toEqual([]);
        expect(ctl.state.trips).toEqual([]);
    });
});

it.each([false, true])(
    'locks a running walk on a proven cookie mismatch before rediscovery, paused = %s',
    async (paused) => {
        const h = setup({ discovered: ACCOUNT });
        const { ctl, store, deps } = h;
        await ctl.init();
        await store.putMeta('zone-offered', 'upload');
        await ctl.pressRecord();
        await h.fix(fixAt(0, 0), ctl);
        await h.fix(fixAt(5, 7), ctl);
        if (paused) await ctl.pressPause();
        ctl.openFinish();
        deps.rediscover = () => new Promise(() => {});
        void ctl.accountMismatch();
        expect(ctl.state.recorder.line).toEqual([]);
        expect(ctl.numbers()).toBeNull();
        expect(ctl.state.dialog).toBeNull();
        expect(deps.remembered()).toBeNull();
        await ctl.downloadWalk('');
        await ctl.requestDiscard();
        await ctl.confirmDiscard();
        expect(h.log.downloads).toHaveLength(0);
        await vi.waitFor(() => expect(ctl.recorder.state.phase).toBe('idle'));
        const [kept] = await store.trips(ME);
        expect(kept).toMatchObject({ running: false, nextN: 2 });
        expect(await store.fixes(kept!.uuid)).toHaveLength(2);
    },
);

it('a plain expiry locks a durable first fix even when its metadata was not saved', async () => {
    const h = setup({ discovered: ACCOUNT });
    await h.store.putMeta('zone-offered', 'upload');
    await h.ctl.init();
    await h.ctl.pressRecord();
    const uuid = h.ctl.recorder.state.trip!.uuid;
    vi.spyOn(h.store, 'updateTrip').mockRejectedValueOnce(new Error('busy'));
    await h.fix(fixAt(0, 0), h.ctl);
    expect(await h.store.fixes(uuid)).toHaveLength(1);
    await h.ctl.accountFound({ kind: 'guest', owner: GUEST });
    expect(await h.store.fixes(uuid)).toHaveLength(1);
    expect(await h.store.trip(uuid)).toMatchObject({ running: false, nextN: 1, owner: ME });
});

describe('the first sign-in and the guest’s favourites (R10a)', () => {
    const uuid = (n: number) => `0d6f0d0e-7a43-4a2c-9a39-${String(n).padStart(12, '0')}`;
    const at = (n: number) => `2026-12-${10 + n}T08:00:00.000Z`;
    /** A guest's favourite number `n`, saved on a later day than those below it. */
    const favourite = (n: number, more: object = {}) => ({
        id: uuid(n),
        saved_at: at(n),
        result: {
            kind: 'route',
            id: uuid(n),
            label: 'named',
            name: `Runde ${n}`,
            activity: 'walking',
            special_types: [],
            grade_state: 'graded',
            shape: 'line',
            sections: 1,
            length_m: 640,
            bounds: [10.06, 60, 10.12, 60.02],
            follow: false,
        },
        ...more,
    });
    const keep = (...numbers: number[]) =>
        localStorage.setItem('turlink-favourites', JSON.stringify(numbers.map((n) => favourite(n))));
    const kept = () =>
        (JSON.parse(localStorage.getItem('turlink-favourites') ?? '[]') as Array<{ id: string; gone?: boolean }>).map(
            ({ id, gone }) => (gone ? `${id} gone` : id),
        );
    const moved: Reply = { status: 200, body: { gone: [] } };

    /** A signed-in page whose account answers `replies` in turn to what is asked of its favourites. */
    function signedIn(...replies: Array<Reply | Promise<Reply>>) {
        const h = setup({ discovered: ACCOUNT });
        const asked: Array<[string, unknown]> = [];
        h.deps.api.favourites = async (method, of) => {
            asked.push([method, of]);
            return replies.shift() ?? { status: 0 };
        };
        return { ...h, asked };
    }
    const held = () => {
        let give!: (reply: Reply) => void;
        const reply = new Promise<Reply>((resolve) => (give = resolve));
        return { reply, give };
    };
    afterEach(() => localStorage.clear());

    it('asks also when there are only favourites, and yes moves them, newest first', async () => {
        keep(2, 1);
        const h = signedIn(moved);
        await h.ctl.init();
        expect(h.ctl.state.dialog).toEqual({
            kind: 'adopt',
            count: 0,
            favourites: { ids: [uuid(2), uuid(1)], until: at(2) },
        });
        await h.ctl.answerAdopt(true);

        expect(h.asked).toEqual([['POST', [uuid(2), uuid(1)]]]);
        expect(kept()).toEqual([]);
        expect(h.ctl.state.notes.unmoved).toBeNull();
        expect(await h.store.meta(ownerKey('favourites-asked', ME))).toBe(at(2));
    });

    it('leaves those the catalogue no longer has with the guest, marked as gone, and does not ask about them again', async () => {
        keep(2, 1);
        const h = signedIn({ status: 200, body: { gone: [uuid(1)] } });
        await h.ctl.init();
        await h.ctl.answerAdopt(true);

        expect(kept()).toEqual([`${uuid(1)} gone`]);
        const again = createController(h.deps);
        await again.init();
        expect(again.state.dialog).toBeNull();
    });

    it('moves both, and the trips as before', async () => {
        keep(1);
        const h = signedIn(moved);
        await guestTrips(h.store, 2);
        await h.ctl.init();
        expect(h.ctl.state.dialog).toMatchObject({ count: 2, favourites: { ids: [uuid(1)] } });
        await h.ctl.answerAdopt(true);

        expect(await h.store.trips(ME)).toHaveLength(2);
        expect(kept()).toEqual([]);
    });

    it('asks only about the favourites where the trips were answered before, and leaves those trips', async () => {
        keep(1);
        const h = signedIn(moved);
        await guestTrips(h.store, 2);
        await h.store.putMeta(ownerKey('adopt-declined', ME), ['g0', 'g1']);
        await h.ctl.init();
        expect(h.ctl.state.dialog).toMatchObject({ count: 0, favourites: { ids: [uuid(1)] } });
        await h.ctl.answerAdopt(true);

        expect(await h.store.trips(GUEST)).toHaveLength(2);
        expect(await h.store.trips(ME)).toHaveLength(0);
        expect(kept()).toEqual([]);
    });

    it('no leaves everything and is not repeated; a later favourite is asked about alone', async () => {
        keep(2, 1);
        const h = signedIn(moved);
        await h.ctl.init();
        await h.ctl.answerAdopt(false);
        expect(h.asked).toEqual([]);
        expect(kept()).toEqual([uuid(2), uuid(1)]);
        const again = createController(h.deps);
        await again.init();
        expect(again.state.dialog).toBeNull();

        keep(3, 2, 1);
        const later = createController(h.deps);
        await later.init();
        expect(later.state.dialog).toMatchObject({ favourites: { ids: [uuid(3)], until: at(3) } });
        await later.answerAdopt(true);
        expect(h.asked).toEqual([['POST', [uuid(3)]]]);
        expect(kept()).toEqual([uuid(2), uuid(1)]);
    });

    it.each([
        ['no network', { status: 0 }, 'failed'],
        ['a closed catalogue', { status: 503, body: { message: 'api.error.catalogue_unavailable' } }, 'failed'],
        ['a full list', { status: 422, body: { message: 'api.error.favourites_full' } }, 'full'],
        ['an answer that is not the server’s', { status: 200 }, 'failed'],
        ['another refusal of the request', { status: 422, body: { message: 'api.error.out_of_range' } }, 'failed'],
    ])('removes nothing after %s, says so, and asks again', async (_, reply, why) => {
        keep(1);
        const h = signedIn(reply as Reply);
        await guestTrips(h.store, 1);
        await h.ctl.init();
        await h.ctl.answerAdopt(true);

        expect(kept()).toEqual([uuid(1)]);
        expect(h.ctl.state.notes.unmoved).toBe(why);
        expect(await h.store.meta(ownerKey('favourites-asked', ME))).toBeUndefined();
        // The trips went all the same.
        expect(await h.store.trips(ME)).toHaveLength(1);
        const again = createController(h.deps);
        await again.init();
        expect(again.state.dialog).toEqual({ kind: 'adopt', count: 0, favourites: { ids: [uuid(1)], until: at(1) } });
    });

    it('sends nothing for an account that was signed out between the yes and the request', async () => {
        keep(1);
        const h = signedIn(moved);
        await h.ctl.init();
        const answer = h.ctl.answerAdopt(true);
        // Another tab signs in as someone else before the favourites' model has come.
        h.remember(8);
        await answer;

        expect(h.asked).toEqual([]);
        expect(kept()).toEqual([uuid(1)]);
        // That it was not moved is nothing to tell the next one.
        expect(h.ctl.state.notes.unmoved).toBeNull();
    });

    it('says nothing to the next account when the account changes while they are on their way', async () => {
        keep(1);
        const answer = held();
        const h = signedIn(answer.reply);
        await h.ctl.init();
        const moving = h.ctl.answerAdopt(true);
        await vi.waitFor(() => expect(h.asked).toHaveLength(1));
        h.deps.rediscover = async () => {
            h.remember(8);
            return accountOf(8);
        };
        await h.ctl.accountMismatch();
        // The next account is asked for itself: nothing of the yes is its.
        expect(h.ctl.state.dialog).toMatchObject({ kind: 'adopt', favourites: { ids: [uuid(1)] } });
        answer.give({ status: 0 });
        await moving;

        expect(h.asked).toHaveLength(1);
        expect(kept()).toEqual([uuid(1)]);
        expect(h.ctl.state.notes.unmoved).toBeNull();
        expect(await h.store.meta(ownerKey('favourites-asked', accountOwner(8)))).toBeUndefined();
    });

    it('never moves the mark back, as a no in a tab that was asked earlier would', async () => {
        keep(1);
        const h = signedIn();
        await h.ctl.init();
        // Another tab has asked about a later one meanwhile.
        await h.store.putMeta(ownerKey('favourites-asked', ME), at(3));
        await h.ctl.answerAdopt(false);

        expect(await h.store.meta(ownerKey('favourites-asked', ME))).toBe(at(3));
    });

    it('keeps a no to the combined question for both, and leaves both with the guest', async () => {
        keep(1);
        const h = signedIn();
        await guestTrips(h.store, 1);
        await h.ctl.init();
        await h.ctl.answerAdopt(false);

        expect(h.asked).toEqual([]);
        expect(await h.store.meta(ownerKey('adopt-declined', ME))).toEqual(['g0']);
        expect(await h.store.meta(ownerKey('favourites-asked', ME))).toBe(at(1));
        expect(await h.store.trips(GUEST)).toHaveLength(1);
        expect(await h.store.trips(ME)).toHaveLength(0);
        expect(kept()).toEqual([uuid(1)]);
        const again = createController(h.deps);
        await again.init();
        expect(again.state.dialog).toBeNull();
    });

    it('asks a guest with both about the trips alone while a walk is recorded', async () => {
        keep(1);
        const h = signedIn();
        await guestTrips(h.store, 1);
        h.deps.lock.held = async () => true;
        await h.ctl.init();

        expect(h.ctl.state.dialog).toEqual({ kind: 'adopt', count: 1 });
    });

    it('does not ask a guest, and nothing is asked about favourites while a walk is recorded', async () => {
        keep(1);
        const guest = setup();
        await guest.ctl.init();
        expect(guest.ctl.state.dialog).toBeNull();

        const h = signedIn(moved);
        h.deps.lock.held = async () => true;
        await h.ctl.init();
        expect(h.ctl.state.dialog).toBeNull();
    });

    it('does not send them while another tab records, and asks again', async () => {
        keep(1);
        const h = signedIn(moved);
        await h.ctl.init();
        h.deps.lock.held = async () => true;
        await h.ctl.answerAdopt(true);

        expect(h.asked).toEqual([]);
        expect(kept()).toEqual([uuid(1)]);
        expect(await h.store.meta(ownerKey('favourites-asked', ME))).toBeUndefined();
    });

    it('drops the account’s list from memory at once on a log out', async () => {
        const h = signedIn({ status: 200, body: { favourites: [favourite(1)] } });
        await h.ctl.init();
        const favourites = favouritesOf(h.ctl);
        await favourites.load();
        expect(favourites.list()).toHaveLength(1);
        await h.ctl.logout();
        expect(h.log.navigated).toEqual(['/kart/']);
        // Even were the same account remembered again before the page is gone.
        h.remember(7);
        expect(favourites.list()).toBeNull();
    });

    it('"Remove everything" removes the guest’s, and asks nothing of the account’s', async () => {
        const h = signedIn();
        await h.ctl.init();
        keep(1);
        await h.ctl.confirmRemoveAll();

        expect(localStorage.getItem('turlink-favourites')).toBeNull();
        expect(h.asked).toEqual([]);
    });
});

it('a switched account cannot inherit a pending adoption prompt or its answer', async () => {
    const h = setup({ discovered: ACCOUNT });
    await guestTrips(h.store, 1);
    await h.store.putMeta(ownerKey('adopt-declined', accountOwner(8)), ['g0']);
    await h.ctl.init();
    expect(h.ctl.state.dialog?.kind).toBe('adopt');
    h.deps.rediscover = async () => {
        h.remember(8);
        return accountOf(8);
    };
    await h.ctl.accountMismatch();
    expect(h.ctl.state.dialog).toBeNull();
    await h.ctl.answerAdopt(true);
    expect(await h.store.trips(GUEST)).toHaveLength(1);
    expect(await h.store.trips(accountOwner(8))).toHaveLength(0);
});

it.each(['record', 'clean'])(
    'retires a pending %s when the owner changes during the lazy core load',
    async (action) => {
        const h = setup({ discovered: ACCOUNT });
        await h.store.putZone(zoneAtStart());
        await h.ctl.init();
        const original = h.deps.core.bind(h.deps);
        let proceed!: () => void;
        h.deps.core = async () => {
            await new Promise<void>((resolve) => (proceed = resolve));
            return original();
        };
        const pending = action === 'record' ? h.ctl.pressRecord() : h.ctl.cleanZone(zoneAtStart().id);
        await h.ctl.accountMismatch();
        proceed();
        await pending;
        expect(h.ctl.state.recorder.phase).toBe('idle');
        expect(h.log.listed).toBe(0);
    },
);

it('a queued deletion cannot remove another owner’s originals after losing the session', async () => {
    const h = setup({ discovered: ACCOUNT });
    await h.store.putTrip(tripRecord('mine', ME));
    await h.ctl.init();
    let release!: () => void;
    const read = h.store.trip.bind(h.store);
    vi.spyOn(h.store, 'trip').mockImplementationOnce(async (uuid) => {
        await new Promise<void>((resolve) => (release = resolve));
        return read(uuid);
    });
    const pending = h.ctl.trips.remove('mine');
    await vi.waitFor(() => expect(release).toBeDefined());
    await h.ctl.accountMismatch();
    release();
    await pending;
    expect(await h.store.trip('mine')).toBeDefined();
});

it('conceals a provisional owner’s loaded originals while deleting them fails', async () => {
    const h = setup({ discovered: { kind: 'offline', owner: ME, me: null } });
    await h.store.putTrip(tripRecord('prior', ME, { nextN: 1 }));
    await h.store.appendFix('prior', { n: 0, t: T0, ...START, hidden: false });
    await h.ctl.init();
    expect(h.ctl.state.trips).toHaveLength(1);
    h.remember(null);
    h.ctl.lockDeleted(ME);
    await h.ctl.accountFound({ kind: 'offline', owner: GUEST, me: null });
    expect(h.ctl.state.trips).toEqual([]);
    await h.ctl.exportTrip('prior');
    expect(h.log.downloads).toEqual([]);
    expect(await h.ctl.trackOf('prior')).toEqual([]);
    expect(await h.store.fixes('prior')).toHaveLength(1);
});

it.each([false, true])(
    'conceals and guards an account walk during stalled rediscovery, paused = %s',
    async (paused) => {
        const h = await recording({ discovered: ACCOUNT });
        const { ctl } = h;
        await walkOn(h, 2);
        const uuid = ctl.recorder.state.trip!.uuid;
        if (paused) await ctl.pressPause();
        ctl.openFinish();
        await ctl.requestDiscard();
        h.deps.rediscover = () => new Promise(() => {});
        h.remember(8);
        await ctl.accountChanged();
        expect(ctl.state.recorder.line).toEqual([]);
        expect(ctl.state.recorder.trip).toBeNull();
        expect(ctl.numbers()).toBeNull();
        expect(ctl.walkName()).toBe('');
        expect(ctl.state.dialog).toBeNull();
        ctl.openFinish();
        await ctl.downloadWalk('');
        await ctl.requestDiscard();
        await ctl.confirmDiscard();
        await ctl.pressPause();
        await ctl.stop();
        expect(h.log.downloads).toEqual([]);
        expect(ctl.recorder.state.phase).toBe(paused ? 'paused' : 'recording');
        if (!paused) await h.fix(fixAt(10, 14), ctl);
        expect(ctl.state.recorder.line).toEqual([]);
        h.remember(7);
        await ctl.accountFound(ACCOUNT);
        expect(ctl.state.recorder.trip?.uuid).toBe(uuid);
        expect(ctl.numbers()?.fixes).toBe(paused ? 2 : 3);
    },
);

it('closes Finish after a guest save commits during sign-in without publishing the guest’s name, and asks about the walk', async () => {
    const h = await recording();
    await walkOn(h, 2);
    h.ctl.openFinish();
    const update = h.store.updateTrip.bind(h.store);
    let resume!: () => void;
    vi.spyOn(h.store, 'updateTrip').mockImplementationOnce(async (...args) => {
        await new Promise<void>((resolve) => (resume = resolve));
        return update(...args);
    });
    const save = h.ctl.saveFinish('Guest original');
    await vi.waitFor(() => expect(resume).toBeDefined());
    h.remember(7);
    await h.ctl.accountFound(ACCOUNT);
    resume();
    await save;
    expect(h.ctl.state.dialog).toEqual({ kind: 'adopt', count: 1 });
    expect(h.ctl.state.notes.saved).toBeNull();
    expect(h.ctl.recorder.state.phase).toBe('idle');
    expect(await h.store.trips(GUEST)).toMatchObject([{ running: false, typedName: 'Guest original' }]);
    expect(h.server.calls).toEqual([]);
});

it('hides a provisional walk on remembered owner drift while the same owner can resume without a GPS gap', async () => {
    const h = await recording({ discovered: { kind: 'offline', owner: ME, me: null } });
    await walkOn(h, 2);
    h.ctl.openFinish();
    h.deps.rediscover = () => new Promise(() => {});
    h.remember(8);
    await h.ctl.accountChanged();
    expect(h.ctl.state.recorder.trip).toBeNull();
    expect(h.ctl.state.dialog).toBeNull();
    expect(h.ctl.state.recorder.line).toEqual([]);
    expect(h.ctl.state.trips).toEqual([]);
    await h.ctl.downloadWalk('');
    await h.ctl.stop();
    expect(h.log.downloads).toEqual([]);
    await h.fix(fixAt(10, 14), h.ctl);
    h.remember(7);
    await h.ctl.accountChanged();
    expect(h.ctl.state.recorder.trip).toBeNull();
    expect(h.ctl.state.trips).toEqual([]);
    await h.ctl.accountFound(ACCOUNT);
    expect(h.ctl.numbers()?.fixes).toBe(3);
    expect(h.ctl.recorder.state.phase).toBe('recording');
});

it('keeps the session and recording available for retry when logout cannot save the walk', async () => {
    const h = await recording({ discovered: ACCOUNT });
    await walkOn(h, 2);
    vi.spyOn(h.store, 'updateTrip').mockRejectedValueOnce(new Error('full'));
    await h.ctl.logout();
    expect(h.ctl.state.recorder.phase).toBe('recording');
    expect(h.ctl.state.recorder.error).toBe('storage');
    expect(h.log.logouts).toBe(0);
    expect(h.log.navigated).toEqual([]);
    await h.ctl.logout();
    expect(h.log.logouts).toBe(1);
});

it('keeps the original UUID if a 404 arrives while a forced stop is still writing its marker', async () => {
    const h = await recording({ discovered: ACCOUNT });
    await walkOn(h, 2);
    const uuid = h.ctl.recorder.state.trip!.uuid;
    let release!: () => void;
    let stop!: Promise<boolean>;
    h.server.api.points = async () => {
        h.server.api.points = async () => ({ status: 404 });
        vi.spyOn(h.store, 'updateTrip').mockRejectedValueOnce(new Error('busy'));
        const put = h.store.putMeta.bind(h.store);
        let writing!: () => void;
        const started = new Promise<void>((resolve) => (writing = resolve));
        vi.spyOn(h.store, 'putMeta').mockImplementationOnce(async (...args) => {
            writing();
            await new Promise<void>((resolve) => (release = resolve));
            return put(...args);
        });
        stop = h.ctl.recorder.lockWalk();
        await started;
        return { status: 404 };
    };
    h.clock(20);
    await h.ctl.sync.flush();
    release();
    await stop;
    expect(h.ctl.state.notes.keptAsNew).toBe(false);
    expect(await h.store.fixes(uuid)).toHaveLength(2);
    expect(await h.ctl.recorder.recover()).toBe('none');
    expect(await h.store.trip(uuid)).toMatchObject({ running: false });
});

describe('the choices of the layers panel (R25a)', () => {
    const accountWith = (map?: Record<string, unknown>, id = 7): Discovered => ({
        kind: 'account',
        owner: accountOwner(id),
        me: {
            user: { id, name: 'Mari', username: 'mari', email: 'mari@example.com' },
            settings: {
                share_hide_ends_m: 200,
                share_gpx: false,
                accept_friend_requests: true,
                ...(map ? { map } : {}),
            },
            badges: { friend_requests: 0, shared_trips: 0 },
            server_time: 'T',
        },
    });
    const OFFLINE: Discovered = { kind: 'offline', owner: ME, me: null };
    const settle = () => new Promise((resolve) => setTimeout(resolve));

    it('stay on the device of a guest: nothing is sent, not even after a login', async () => {
        const it = setup({ discovered: { kind: 'guest', owner: GUEST } });
        it.ctl.setSetting('heat', true);
        it.ctl.setSetting('layer', 'satellite');
        await settle();
        expect(it.log.saved.at(-1)).toMatchObject({ heat: true, layer: 'satellite' });

        await it.ctl.accountFound(accountWith());
        await settle();
        expect(it.chosen.sent).toEqual([]);
        // The device still shows what was chosen on it.
        expect(it.ctl.state.settings).toMatchObject({ heat: true, layer: 'satellite' });
    });

    it('are kept on the device and sent to the account, every one of them, one key a press', async () => {
        const it = setup({ discovered: accountWith() });
        const presses = [
            ['layer', 'satellite', { layer: 'satellite' }],
            ['tracks', false, { tracks: false }],
            ['routes', false, { routes: false }],
            ['heat', true, { heat: true }],
            ['heatFriends', true, { heat_friends: true }],
            ['contours', false, { contours: false }],
            ['huts', false, { huts: false }],
            ['peaks', false, { peaks: false }],
            ['avalanche', true, { avalanche: true }],
        ] as const;
        for (const [name, value, sent] of presses) {
            it.ctl.setSetting(name, value);
            await settle();
            expect(it.log.saved.at(-1)?.[name]).toBe(value);
            expect(it.chosen.sent.at(-1)).toEqual(sent);
        }
        expect(it.chosen.sent).toHaveLength(presses.length);
    });

    it('are the only settings that leave the device', async () => {
        const it = setup({ discovered: accountWith() });
        it.ctl.setSetting('upload', 'never');
        it.ctl.setSetting('interval', 10);
        it.ctl.setSetting('screen', false);
        it.ctl.setSetting('creditsRead', true);
        await settle();
        expect(it.chosen.sent).toEqual([]);
    });

    it('come from the account to a new device, over its own, and are kept there', async () => {
        const it = setup({ discovered: OFFLINE, settings: { huts: false, heat: false } });
        await it.ctl.accountFound(accountWith({ heat: true, layer: 'satellite', heat_friends: true, routes: false }));
        const expected = {
            heat: true,
            layer: 'satellite',
            heatFriends: true,
            huts: false,
            contours: true,
            routes: false,
        };
        expect(it.ctl.state.settings).toMatchObject(expected);
        expect(it.log.saved.at(-1)).toMatchObject(expected);
        // Reading is not choosing: the device's own `huts` is not sent.
        await settle();
        expect(it.chosen.sent).toEqual([]);
    });

    it('leave a map or a value this page does not know alone', async () => {
        const it = setup({ discovered: OFFLINE });
        await it.ctl.accountFound(accountWith({ layer: 'topo', heat: 'yes', paths: true, snow: true, peaks: false }));
        expect(it.ctl.state.settings).toEqual({ ...DEFAULT_SETTINGS, peaks: false });
    });

    it('made without a network win over the account’s older ones, and are sent when it answers', async () => {
        const it = setup({ discovered: OFFLINE });
        it.ctl.setSetting('heat', true);
        await settle();
        expect(it.chosen.sent).toEqual([]);

        await it.ctl.accountFound(accountWith({ heat: false, huts: false }));
        await settle();
        expect(it.ctl.state.settings).toMatchObject({ heat: true, huts: false });
        expect(it.chosen.sent).toEqual([{ heat: true }]);
    });

    it('made before the page knew whose it is are the account’s it turns out to be, and nobody’s when it is a guest', async () => {
        const unknown: Discovered = { kind: 'offline', owner: GUEST, me: null };
        const account = setup({ discovered: unknown });
        account.ctl.setSetting('contours', false);
        await account.ctl.accountFound(accountWith({ contours: true }));
        await settle();
        expect(account.ctl.state.settings.contours).toBe(false);
        expect(account.chosen.sent).toEqual([{ contours: false }]);

        const guest = setup({ discovered: unknown });
        guest.ctl.setSetting('contours', false);
        await guest.ctl.accountFound({ kind: 'guest', owner: GUEST });
        await guest.ctl.accountFound(accountWith({ contours: true }));
        await settle();
        expect(guest.chosen.sent).toEqual([]);
    });

    it('that could not be sent are sent at the next beat, together', async () => {
        const it = setup({ discovered: accountWith() });
        for (const status of [0, 429, 500]) {
            it.chosen.status = status;
            it.ctl.setSetting('heat', true);
            await settle();
        }
        it.ctl.setSetting('huts', false);
        await settle();
        expect(it.chosen.map).toEqual({});

        it.chosen.status = 200;
        await it.ctl.syncNow();
        await settle();
        expect(it.chosen.map).toEqual({ heat: true, huts: false });
        const sent = it.chosen.sent.length;
        await it.ctl.syncNow();
        await settle();
        expect(it.chosen.sent).toHaveLength(sent);
    });

    it('that the server refuses are not asked for ever', async () => {
        const it = setup({ discovered: accountWith() });
        it.chosen.status = 422;
        it.ctl.setSetting('heat', true);
        await settle();
        await it.ctl.syncNow();
        await settle();
        expect(it.chosen.sent).toHaveLength(1);
        expect(it.ctl.state.settings.heat).toBe(true);
    });

    it('pressed again while one is on its way end as the last press', async () => {
        const it = setup({ discovered: accountWith() });
        const answers: Array<() => void> = [];
        const save = it.chosen.save;
        it.chosen.save = async (choices) => {
            const reply = save(choices);
            await new Promise<void>((resolve) => answers.push(resolve));
            return reply;
        };
        it.ctl.setSetting('heat', true);
        it.ctl.setSetting('heat', false);
        it.ctl.setSetting('huts', false);
        await settle();
        expect(it.chosen.sent).toEqual([{ heat: true }]);
        answers.shift()?.();
        await settle();
        expect(it.chosen.sent).toEqual([{ heat: true }, { heat: false, huts: false }]);
        answers.shift()?.();
        await settle();
        expect(it.chosen.map).toEqual({ heat: false, huts: false });
        expect(it.chosen.sent).toHaveLength(2);
    });

    it('of one account are not sent to the next one in the same browser', async () => {
        const it = setup({ discovered: accountWith() });
        it.chosen.status = 0;
        it.ctl.setSetting('heat', true);
        await settle();
        it.chosen.status = 200;
        it.chosen.sent.length = 0;
        await it.ctl.accountFound(accountWith({ heat: false }, 8));
        await settle();
        expect(it.chosen.sent).toEqual([]);
        expect(it.ctl.state.settings.heat).toBe(false);
    });

    it('are still the account’s after everything is removed from the device, and what waited is gone', async () => {
        const it = setup({ discovered: OFFLINE });
        await it.ctl.accountFound(accountWith({ layer: 'satellite' }));
        it.ctl.setSetting('peaks', false);
        await settle();
        it.chosen.status = 0;
        it.ctl.setSetting('heat', true);
        await settle();
        await it.ctl.confirmRemoveAll();
        expect(it.ctl.state.settings).toEqual({ ...DEFAULT_SETTINGS, layer: 'satellite', peaks: false });
        it.chosen.status = 200;
        await it.ctl.syncNow();
        await settle();
        expect(it.chosen.map).toEqual({ peaks: false });
    });

    it('are the person’s: a saved walk shows My tracks and changes neither the device’s choice nor the account’s', async () => {
        const it = setup({ discovered: accountWith(), settings: { tracks: false } });
        it.ctl.showTracks();
        expect(it.ctl.state.settings.tracks).toBe(true);
        // Another press writes the settings down: with the choice that was made, not with what is shown.
        it.ctl.setSetting('heat', true);
        await settle();
        expect(it.log.saved.at(-1)).toMatchObject({ heat: true, tracks: false });
        expect(it.chosen.sent).toEqual([{ heat: true }]);
        // A press on the switch is a choice again.
        it.ctl.setSetting('tracks', true);
        await settle();
        expect(it.log.saved.at(-1)?.tracks).toBe(true);
        expect(it.chosen.map).toEqual({ heat: true, tracks: true });
    });

    describe('a view link’s layer and detail overlay', () => {
        it('stays beside state.settings and is never persisted when an unrelated setting changes', async () => {
            const it = setup({ discovered: accountWith(), settings: { layer: 'outdoor', huts: true } });
            it.ctl.setViewOverlay({ layer: 'satellite', contours: false, huts: false, peaks: false });

            expect(it.ctl.state.viewOverlay).toEqual({
                layer: 'satellite',
                contours: false,
                huts: false,
                peaks: false,
            });
            expect(it.ctl.state.settings).toMatchObject({
                layer: 'outdoor',
                contours: true,
                huts: true,
                peaks: true,
            });
            expect(it.log.saved).toEqual([]);

            // Changing an unrelated setting writes only state.settings, never the overlay.
            it.ctl.setSetting('interval', 2);
            await settle();
            expect(it.log.saved.at(-1)).toMatchObject({
                interval: 2,
                layer: 'outdoor',
                contours: true,
                huts: true,
                peaks: true,
            });
            expect(it.chosen.sent).toEqual([]);
            expect(it.ctl.state.viewOverlay).toEqual({
                layer: 'satellite',
                contours: false,
                huts: false,
                peaks: false,
            });
        });

        it('survives account choices arriving late through choices.adopt', async () => {
            const it = setup({ discovered: OFFLINE, settings: { layer: 'outdoor' } });
            it.ctl.setViewOverlay({ layer: 'satellite', contours: false, huts: true, peaks: false });

            await it.ctl.accountFound(accountWith({ layer: 'outdoor', huts: false, peaks: true }));
            await settle();

            // Account choices update state.settings as usual, without touching or clearing the overlay.
            expect(it.ctl.state.settings).toMatchObject({ layer: 'outdoor', huts: false, peaks: true });
            expect(it.ctl.state.viewOverlay).toEqual({
                layer: 'satellite',
                contours: false,
                huts: true,
                peaks: false,
            });
            expect(it.chosen.sent).toEqual([]);
        });

        it('saves only the pressed switch and removes only that key from the overlay', async () => {
            const it = setup({ discovered: accountWith(), settings: { layer: 'outdoor', huts: true } });
            it.ctl.setViewOverlay({ layer: 'satellite', contours: false, huts: false, peaks: false });

            it.ctl.setSetting('contours', true);
            await settle();

            expect(it.ctl.state.settings).toMatchObject({ layer: 'outdoor', huts: true });
            expect(it.log.saved.at(-1)).toMatchObject({ layer: 'outdoor', contours: true, huts: true });
            expect(it.chosen.sent).toEqual([{ contours: true }]);
            expect(it.ctl.state.viewOverlay).toEqual({
                layer: 'satellite',
                huts: false,
                peaks: false,
            });

            // Pressing the layer switch saves that layer and removes only `layer` from the overlay.
            it.ctl.setSetting('layer', 'satellite');
            await settle();

            expect(it.ctl.state.settings.layer).toBe('satellite');
            expect(it.chosen.sent).toEqual([{ contours: true }, { layer: 'satellite' }]);
            expect(it.ctl.state.viewOverlay).toEqual({
                huts: false,
                peaks: false,
            });
        });
    });
});
