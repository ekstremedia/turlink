// The recorder as the screen drives it (R11 to R19): a state machine over a position feed, with the
// clock, the feed, the store, the wake lock and the tab lock handed in, so that no browser is needed. Every walk here is
// synthetic, `fixAt(seconds, metres north, metres east)` from a made-up start.
import { describe, expect, it, vi } from 'vite-plus/test';
import { cutUnsent } from '../../resources/js/record/library';
import { createRecorder, runningMs, type Recorder, type RecorderDeps } from '../../resources/js/record/recorder';
import { discardWithdrawals, pendingDiscards, queueDiscard } from '../../resources/js/record/discards';
import { memoryStore } from '../../resources/js/record/store';
import {
    DEFAULT_SETTINGS,
    GUEST,
    accountOwner,
    type GeoFix,
    type Owner,
    type Settings,
    type TripRecord,
    type Zone,
} from '../../resources/js/record/types';
import { cutCircle } from '../../resources/js/record/zones';
import { START, T0, fixAt, haversine } from './record-support';

/** A recorder over a store and a feed the test controls. */
function setup({
    owner = GUEST,
    settings = {},
    zones = [] as Zone[],
    locked = false,
}: { owner?: Owner; settings?: Partial<Settings>; zones?: Zone[]; locked?: boolean } = {}) {
    const store = memoryStore();
    store.zones = async () => zones;
    let now = T0;
    let watching = 0;
    type Handlers = { fix(fix: GeoFix): void; error(code: 'denied' | 'unavailable'): void };
    let handlers: Handlers | null = null;
    /** The callbacks of the latest feed even after it was stopped: a browser may still deliver a fix it had in flight. */
    let latest: Handlers | null = null as Handlers | null;
    let watches = 0;
    const wake = { held: 0, released: 0 };
    const lock = { held: false };
    let uuids = 0;
    let who = owner;
    let stopWatching: (() => void) | null = null;

    const deps: RecorderDeps = {
        store,
        geo: {
            watch(onFix, onError) {
                watching++;
                watches++;
                handlers = latest = { fix: onFix, error: onError };
                stopWatching = () => {
                    if (!handlers) return;
                    watching--;
                    handlers = null;
                };
                return stopWatching;
            },
        },
        wake: { acquire: async () => void wake.held++, release: () => void wake.released++ },
        lock: {
            acquire: async () => {
                if (locked || lock.held) return false;
                return (lock.held = true);
            },
            release: () => void (lock.held = false),
        },
        now: () => now,
        uuid: () => `00000000-0000-4000-8000-${String(++uuids).padStart(12, '0')}`,
        distance: haversine,
        settings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
        owner: () => who,
        utcOffsetS: () => 3600,
        lang: () => 'nb',
    };
    const recorder = createRecorder(deps);
    return {
        recorder,
        store,
        wake,
        lock,
        watching: () => watching,
        /** How many times the feed was started: asking the browser for the position again is a new watch. */
        watches: () => watches,
        currentFeed: () => latest!,
        /** A fix the browser delivers after the feed was stopped (one it had in flight): it must not be kept. */
        async late(fix: GeoFix, target: Recorder = recorder) {
            latest!.fix(fix);
            await target.idle();
        },
        clock: (seconds: number) => void (now = T0 + seconds * 1000),
        /** A fix arrives, and the recorder has written it by the time the test goes on. */
        async feed(fix: GeoFix, target: Recorder = recorder) {
            now = Math.max(now, fix.t);
            handlers!.fix(fix);
            await target.idle();
        },
        /** The page is closed: the feed ends and the tab's lock goes with it. The store stays, as the browser's does. */
        closePage() {
            stopWatching?.();
            lock.held = false;
        },
        /** The feed fails. */
        fail: (code: 'denied' | 'unavailable') => handlers!.error(code),
        /** A second recorder over the same store, as a reloaded page makes. */
        again: (): Recorder => createRecorder(deps),
        /** Another person is signed in on this device now. */
        signInAs: (other: Owner) => void (who = other),
        trip: async (): Promise<TripRecord> => (await store.trips(owner))[0]!,
    };
}

/** Walks `count` fixes five seconds apart and 7 m apart northwards, from `from` seconds. */
async function walk(it: ReturnType<typeof setup>, count: number, from = 0) {
    for (let i = 0; i < count; i++) await it.feed(fixAt(from + i * 5, i * 7));
}

describe('starting', () => {
    it('a future reading cannot set the first upload time or poison subsequent sampling', async () => {
        const it = setup();
        await it.recorder.start();
        await it.late(fixAt(86000, 5000));
        await it.late(fixAt(0, 0));
        const trip = await it.trip();
        expect((await it.store.queueLast(trip.uuid))?.point.t).toBe(T0);
        it.clock(10);
        await it.late(fixAt(87000, 10000));
        await it.late(fixAt(10, 10));
        expect((await it.store.queueLast(trip.uuid))?.point.t).toBe(T0 + 10000);
    });

    it('rejects a delayed sample captured before this recording even on the current feed', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0));
        await it.recorder.stop();
        it.clock(60);
        await it.recorder.start();
        const uuid = it.recorder.state.trip!.uuid;
        await it.feed(fixAt(59, 10));
        expect((await it.store.trip(uuid))!.nextN).toBe(0);
        expect(await it.store.queueLength(uuid)).toBe(0);
        await it.feed(fixAt(60, 15));
        expect((await it.store.queueLast(uuid))!.point.t).toBe(T0 + 60000);
    });

    it('makes a running trip for the owner, asks for the position and keeps the screen on', async () => {
        const it = setup({ owner: accountOwner(7) });
        const started = await it.recorder.start();

        expect(started).toBe('started');
        expect(it.recorder.state.phase).toBe('recording');
        expect(it.watching()).toBe(1);
        expect(it.wake.held).toBe(1);
        const trip = await it.trip();
        expect(trip).toMatchObject({
            owner: accountOwner(7),
            running: true,
            startedAtMs: T0,
            utcOffsetS: 3600,
            lang: 'nb',
            created: false,
            nextSeq: 0,
            endSent: false,
        });
        expect(it.recorder.state.trip?.uuid).toBe(trip.uuid);
    });

    it('does not hold the screen when the person has switched that off', async () => {
        const it = setup({ settings: { screen: false } });
        await it.recorder.start();
        expect(it.wake.held).toBe(0);
    });

    it('does not start a second recording over the first', async () => {
        const it = setup();
        await it.recorder.start();
        expect(await it.recorder.start()).toBe('busy');
        expect(it.watching()).toBe(1);
        expect(await it.store.trips(GUEST)).toHaveLength(1);
    });

    it('does not record in two tabs: the tab that does not hold the lock says so and records nothing', async () => {
        const it = setup({ locked: true });
        expect(await it.recorder.start()).toBe('other-tab');
        expect(it.recorder.state.phase).toBe('idle');
        expect(it.watching()).toBe(0);
        expect(await it.store.trips(GUEST)).toEqual([]);
    });
});

describe('a device whose clock is behind the time of the fixes', () => {
    /** `count` fixes five seconds and 7 m apart, each stamped `behind` seconds ahead of the clock and delivered 0.3 s late. */
    async function walkBehind(it: ReturnType<typeof setup>, behind: number, count: number, from = 0) {
        for (let i = 0; i < count; i++) {
            it.clock(from + i * 5 + 0.3);
            await it.late(fixAt(from + i * 5 + behind, i * 7));
        }
    }

    it.each([2, 60, 9 * 60])(
        'records the whole walk when it is %i s behind, at the times the fixes carry',
        async (behind) => {
            const it = setup();
            await it.recorder.start();
            await walkBehind(it, behind, 10);

            const { uuid, nextN } = await it.trip();
            expect(nextN).toBe(10);
            expect(it.recorder.state.distanceM).toBeCloseTo(63, 0);
            expect(it.recorder.state.error).toBeUndefined();
            const queued = await it.store.queueRange(uuid, 0, 100);
            expect(queued.map(({ point }) => point.t)).toEqual(
                Array.from({ length: 10 }, (_, i) => T0 + (i * 5 + behind) * 1000),
            );
        },
    );

    it('draws one line when the clock is so little behind that only some fixes are ahead of it', async () => {
        const it = setup();
        await it.recorder.start();
        // The clock is 0.5 s behind: a fix that takes 0.7 s to come is not ahead of it, one that takes 0.3 s is.
        for (let i = 0; i < 10; i++) {
            it.clock(i * 5 + (i % 2 ? 0.3 : 0.7));
            await it.late(fixAt(i * 5 + 0.5, i * 7));
        }
        const points = await it.store.queueRange((await it.trip()).uuid, 0, 100);
        expect(points).toHaveLength(10);
        expect(points.filter(({ point }) => point.new_segment)).toEqual([]);
    });

    it('still refuses a fix from before Continue, or from before the next start', async () => {
        const it = setup();
        await it.recorder.start();
        await walkBehind(it, 180, 3);
        await it.recorder.pause();
        it.clock(600);
        await it.recorder.continue();
        // Taken a minute before the press by its own time. The clock alone would call it two minutes too new.
        it.clock(601);
        await it.late(fixAt(600 - 60 + 180, 900));
        expect((await it.trip()).nextN).toBe(3);
        it.clock(602);
        await it.late(fixAt(601 + 180, 905));
        expect((await it.trip()).nextN).toBe(4);

        await it.recorder.stop();
        it.clock(700);
        await it.recorder.start();
        const { uuid } = it.recorder.state.trip!;
        it.clock(701);
        await it.late(fixAt(700 - 30 + 180, 1000));
        expect(await it.store.fixes(uuid)).toEqual([]);
        it.clock(702);
        await it.late(fixAt(701 + 180, 1005));
        expect(await it.store.fixes(uuid)).toHaveLength(1);
    });

    it.each([-0.3, 0.2])(
        'goes on after Continue when the clock was put right during the pause, with fixes %f s ahead of it',
        async (lead) => {
            const it = setup();
            await it.recorder.start();
            await walkBehind(it, 180, 3);
            await it.recorder.pause();
            // The network's time has come. It is never exact, and nothing was read meanwhile that could tell.
            it.clock(600 + 180);
            await it.recorder.continue();
            for (let i = 1; i <= 12; i++) {
                it.clock(780 + i * 5);
                await it.late(fixAt(780 + i * 5 + lead, 900 + i * 7));
            }
            // The first of them could be one from before the press. The next shows that the clock and the fixes agree.
            expect((await it.trip()).nextN).toBe(3 + 11);
            expect(it.recorder.state.error).toBeUndefined();
        },
    );

    it('refuses what the browser held back during the pause, also when it comes too late to be ahead of the clock', async () => {
        const it = setup();
        await it.recorder.start();
        await walkBehind(it, 30, 3);
        await it.recorder.pause();
        it.clock(600);
        await it.recorder.continue();
        // Twenty readings from the pause, a second apart, all at once: some are ahead of the clock and some are not.
        for (let i = 0; i < 20; i++) {
            it.clock(615 + i / 100);
            await it.late(fixAt(600 - 20 + i + 30, 900));
        }
        expect((await it.trip()).nextN).toBe(3);
        it.clock(616);
        await it.late(fixAt(616 - 0.3 + 30, 905));
        expect((await it.trip()).nextN).toBe(4);
    });

    it('refuses a fix from before the first Record too, when the map has had a reading that tells how far it is behind', async () => {
        const it = setup();
        it.recorder.hear(fixAt(180 - 0.3, 0));
        // One that is off by days says nothing about the clock.
        it.recorder.hear(fixAt(3 * 86_400, 0));
        it.clock(60);
        await it.recorder.start();
        it.clock(61);
        await it.late(fixAt(60 - 30 + 180, 0));
        expect((await it.trip()).nextN).toBe(0);
        it.clock(62);
        await it.late(fixAt(61 + 180, 5));
        expect((await it.trip()).nextN).toBe(1);
    });

    it('says that the clock is wrong when it is too far behind to believe, and records once it is put right', async () => {
        const it = setup();
        await it.recorder.start();
        await walkBehind(it, 3600, 9);
        // One odd reading, or a few, is not a clock.
        expect(it.recorder.state.error).toBeUndefined();
        await walkBehind(it, 3600, 5, 45);
        expect(it.recorder.state.error).toBe('clock');
        expect(it.recorder.state.phase).toBe('recording');
        expect((await it.trip()).nextN).toBe(0);

        it.clock(3700);
        await it.late(fixAt(3699.5, 100));
        expect(it.recorder.state.error).toBeUndefined();
        expect((await it.trip()).nextN).toBe(1);
    });

    it('says so too when it is ahead, so that every fix looks older than the start', async () => {
        const it = setup();
        it.clock(3600);
        await it.recorder.start();
        for (let i = 0; i < 12; i++) {
            it.clock(3600 + i * 5 + 0.3);
            await it.late(fixAt(i * 5, i * 7));
        }
        expect(it.recorder.state.error).toBe('clock');
    });

    it('counts the running time and the gap after a reload by the clock, not by the later time of the last fix', async () => {
        const it = setup();
        await it.recorder.start();
        await walkBehind(it, 300, 10); // the last at 45.3 s on the clock
        it.closePage();
        it.clock(45.3 + 31 * 60);
        const second = it.again();
        expect(await second.recover()).toBe('ask');
        expect(second.state.gapMinutes).toBe(31);
        // The first fix started the clock at 0.3 s.
        expect(runningMs(second.state.trip!, T0 + 9_999_999)).toBe(45_000);
        const ended = await second.stopFromResume();
        expect(ended!.runMs).toBe(45_000);
    });

    it('does not count time that has not been when a walk is found again whose record lagged behind its last fix', async () => {
        const it = setup();
        await it.recorder.start();
        await walkBehind(it, 300, 2);
        const { uuid } = await it.trip();
        // The page closed between writing the third fix and writing that it was there.
        await it.store.appendFix(uuid, { n: 2, ...fixAt(310, 14), hidden: false });
        it.closePage();
        it.clock(20.3);
        const second = it.again();
        await second.recover();
        expect(second.state.trip!.nextN).toBe(3);
        expect(second.state.trip!.runMs).toBeLessThanOrEqual(20_000);
    });

    it('ends a forgotten recording with the running time up to where the movement ended', async () => {
        const it = setup();
        await it.recorder.start();
        await walkBehind(it, 300, 10);
        for (let i = 0; i < 400; i++) {
            it.clock(50 + i * 5 + 0.3);
            await it.late(fixAt(50 + i * 5 + 300, 63 + (i % 2)));
        }
        expect(it.recorder.state.still).toBe(true);
        const ended = await it.recorder.stillStop();
        // The anchor is fix 8, taken at 40 s: as for a device with the right time.
        expect(ended!.runMs).toBe(40_000);
    });

    it('counts no time that has not been when the end of a forgotten recording could not be written', async () => {
        const it = setup();
        await it.recorder.start();
        await walkBehind(it, 300, 10);
        for (let i = 0; i < 400; i++) {
            it.clock(50 + i * 5 + 0.3);
            await it.late(fixAt(50 + i * 5 + 300, 63 + (i % 2)));
        }
        // The stretch is dropped, and then the device is full.
        const update = it.store.updateTrip.bind(it.store);
        let writes = 0;
        it.store.updateTrip = async (...args) => {
            if (++writes === 2) throw new Error('full');
            return update(...args);
        };
        await expect(it.recorder.stillStop()).rejects.toThrow('full');
        it.closePage();
        it.clock(3 * 3600);
        const second = it.again();
        expect(await second.recover()).toBe('ask');
        expect(second.state.trip!.runMs).toBe(40_000);
    });
});

describe('a fix', () => {
    it('is written to the originals and queued before the next is taken (R11), and counted and drawn', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);

        const trip = await it.trip();
        expect((await it.store.fixes(trip.uuid)).map((fix) => fix.n)).toEqual([0, 1, 2]);
        const queued = await it.store.queueRange(trip.uuid, 0, 10);
        expect(queued.map((entry) => entry.n)).toEqual([0, 1, 2]);
        expect(queued[1]!.point).toMatchObject({ t: T0 + 5000, h_acc: 5 });
        expect(queued.some((entry) => entry.point.new_segment)).toBe(false);
        expect(trip.nextN).toBe(3);
        expect(trip.lastFixMs).toBe(T0 + 10_000);
        expect(it.recorder.state.distanceM).toBeCloseTo(14, 0);
        expect(it.recorder.state.line).toHaveLength(1);
        expect(it.recorder.state.line[0]).toHaveLength(3);
    });

    it('is dropped before it is stored or drawn when it is worse than 150 m, and kept at exactly 150 (R18)', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0, 0, { h_acc: 150.1 }));
        await it.feed(fixAt(5, 0, 0, { h_acc: 150 }));
        await it.feed(fixAt(10, 7, 0, { h_acc: 999 }));

        const trip = await it.trip();
        expect((await it.store.fixes(trip.uuid)).map((fix) => fix.n)).toEqual([0]);
        expect(await it.store.queueLength(trip.uuid)).toBe(1);
        expect(it.recorder.state.line[0]).toHaveLength(1);
    });

    it('keeps a fix that has no accuracy at all', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed({ ...fixAt(0, 0), h_acc: undefined });
        expect(await it.store.queueLength((await it.trip()).uuid)).toBe(1);
    });

    it('is taken at most once in the interval the person chose, and a fix going back in time is ignored (R18)', async () => {
        for (const [interval, kept] of [
            [5, 4],
            [10, 2],
            [2, 10],
        ] as const) {
            const it = setup({ settings: { interval } });
            await it.recorder.start();
            // One a second for 20 seconds: the GPS gives them more often than the person asked.
            for (let seconds = 0; seconds < 20; seconds++) await it.feed(fixAt(seconds, seconds));
            await it.feed(fixAt(3, 3)); // late and old
            expect(await it.store.queueLength((await it.trip()).uuid), `interval ${interval}`).toBe(kept);
        }
    });

    it('keeps the height, accuracies, speed and heading the browser gave, and nothing else', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0, 0, { ele: 803.5, v_acc: 8, speed: 1.3, bearing: 91 }));

        const [entry] = await it.store.queueRange((await it.trip()).uuid, 0, 1);
        expect(entry!.point).toEqual({
            t: T0,
            lat: START.lat,
            lon: START.lon,
            ele: 803.5,
            h_acc: 5,
            v_acc: 8,
            speed: 1.3,
            bearing: 91,
        });
    });
});

describe('hidden zones (R19)', () => {
    /** A zone around the walk's start: the first fixes are inside it. */
    const home: Zone = { id: 1, lat: START.lat, lon: START.lon, radius: 100, shift: { bearing: 0, fraction: 0.3 } };

    it.each(['hidden', 'unavailable'])(
        'preserves an intervening %s break even when the interval skips the sample',
        async (cause) => {
            const it = setup({ zones: [home] });
            await it.recorder.start();
            await it.feed(fixAt(0, 500));
            if (cause === 'hidden') await it.feed(fixAt(2, 0));
            else it.fail('unavailable');
            await it.feed(fixAt(3, 400));
            await it.feed(fixAt(5, -500));
            await it.feed(fixAt(10, -510));
            const queued = await it.store.queueRange((await it.trip()).uuid, 0, 10);
            expect(queued.map((e) => e.point.new_segment ?? false)).toEqual([false, true, false]);
        },
    );

    it.each(['queueLast', 'appendFix'] as const)(
        'keeps a hidden break when %s fails before capture',
        async (method) => {
            const it = setup({ zones: [home] });
            await it.recorder.start();
            await it.feed(fixAt(0, 500));
            vi.spyOn(it.store, method).mockRejectedValueOnce(new Error('storage'));
            await it.feed(fixAt(5, 0));
            vi.spyOn(it.store, 'appendFix').mockRejectedValueOnce(new Error('still unavailable'));
            await it.feed(fixAt(10, -500));
            await it.feed(fixAt(15, -510));
            await it.feed(fixAt(20, -520));
            const uuid = (await it.trip()).uuid;
            expect((await it.store.queueRange(uuid, 0, 10)).map((e) => !!e.point.new_segment)).toEqual([
                false,
                true,
                false,
            ]);
            expect((await it.store.fixes(uuid))[1]?.uploadBreak).toBe(true);
        },
    );

    it('breaks the upload after a future sample inside a hidden zone', async () => {
        const it = setup({ zones: [home] });
        await it.recorder.start();
        await it.feed(fixAt(0, 500));
        await it.late(fixAt(3600, 0));
        await it.feed(fixAt(5, -500));
        expect((await it.store.queueLast((await it.trip()).uuid))?.point.new_segment).toBe(true);
    });

    it('repairs an unqueued original after an unsampled hidden gap without joining the sides', async () => {
        const it = setup({ zones: [home] });
        await it.recorder.start();
        await it.feed(fixAt(0, 500));
        await it.feed(fixAt(2, 0));
        const mend = failQueueingOf(it, 1);
        await it.feed(fixAt(5, -500));
        it.closePage();
        mend();
        const next = it.again();
        it.clock(10);
        await next.recover();
        expect((await it.store.queueLast((await it.trip()).uuid))?.point.new_segment).toBe(true);
    });

    it('cuts a fix inside before anything is queued: the original stays, the queue never has it', async () => {
        const it = setup({ zones: [home] });
        await it.recorder.start();
        await it.feed(fixAt(0, 0));
        await it.feed(fixAt(5, 20));

        const trip = await it.trip();
        const originals = await it.store.fixes(trip.uuid);
        expect(originals.map((fix) => fix.hidden)).toEqual([true, true]);
        expect(await it.store.queueLength(trip.uuid)).toBe(0);
        // The person's own strip and line still show the whole walk.
        expect(it.recorder.state.line[0]).toHaveLength(2);
        expect(it.recorder.state.distanceM).toBeCloseTo(20, 0);
    });

    it('starts a new segment at the first fix after leaving, and not at the very first fix of the upload', async () => {
        const it = setup({ zones: [home] });
        await it.recorder.start();
        await it.feed(fixAt(0, 0)); // inside
        await it.feed(fixAt(5, 20)); // inside
        await it.feed(fixAt(10, 400)); // out: the upload's first point, no mark
        await it.feed(fixAt(15, 410)); // out
        await it.feed(fixAt(20, 40)); // back inside (never queued)
        await it.feed(fixAt(25, 600)); // out again: a break

        const queued = await it.store.queueRange((await it.trip()).uuid, 0, 10);
        expect(queued.map((entry) => entry.n)).toEqual([2, 3, 5]);
        expect(queued.map((entry) => entry.point.new_segment ?? false)).toEqual([false, false, true]);
    });

    it('reads the zones at each fix: one added mid-walk cuts the fixes that follow', async () => {
        const zones: Zone[] = [];
        const it = setup({ zones });
        await it.recorder.start();
        await it.feed(fixAt(0, 0));
        zones.push(home);
        await it.feed(fixAt(5, 5));

        const trip = await it.trip();
        expect((await it.store.fixes(trip.uuid)).map((fix) => fix.hidden)).toEqual([false, true]);
        expect(await it.store.queueLength(trip.uuid)).toBe(1);
    });

    it('cuts a fix on the shifted edge and not one beyond it', async () => {
        const cut = cutCircle(home);
        const it = setup({ zones: [home] });
        await it.recorder.start();
        // 129 m and 131 m north of the cut centre: the cut circle is 130 m wide.
        const edge = (metres: number): GeoFix => ({
            t: T0,
            lat: cut.lat + metres / 111_195,
            lon: cut.lon,
            h_acc: 5,
        });
        await it.feed(edge(129));
        await it.feed({ ...edge(131), t: T0 + 5000 });

        const originals = await it.store.fixes((await it.trip()).uuid);
        expect(originals.map((fix) => fix.hidden)).toEqual([true, false]);
    });
});

describe('stopping', () => {
    it('ends the trip, lets the feed, the screen and the lock go, and keeps the walk', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 4);
        it.clock(30);
        const ended = await it.recorder.stop();

        expect(ended).toMatchObject({ running: false, endedAtMs: T0 + 30_000, distanceM: expect.any(Number) });
        expect(it.recorder.state.phase).toBe('idle');
        expect(it.watching()).toBe(0);
        expect(it.wake.released).toBe(1);
        expect(it.lock.held).toBe(false);
        expect((await it.trip()).running).toBe(false);
        expect(await it.store.fixes(ended!.uuid)).toHaveLength(4);
        expect(it.recorder.state.line).toEqual([]);
    });

    it('keeps nothing of a walk that never had a fix', async () => {
        const it = setup();
        await it.recorder.start();
        expect(await it.recorder.stop()).toBeNull();
        expect(await it.store.trips(GUEST)).toEqual([]);
    });

    it('writes the last fix before it ends, even if the press came while one was being written', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0));
        // A fix and the press in the same instant: the fix is not lost.
        it.clock(5);
        void it.feed(fixAt(5, 7));
        const ended = await it.recorder.stop();

        expect(await it.store.fixes(ended!.uuid)).toHaveLength(2);
    });
});

describe('a walk that is kept as a new trip (R24)', () => {
    it('goes on under the new uuid: the fixes after it are written to the new trip, and the old one is gone', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);
        const old = (await it.trip()).uuid;

        await it.recorder.rekey(old, 'new-uuid');
        await it.feed(fixAt(15, 21));

        expect(it.recorder.state.trip?.uuid).toBe('new-uuid');
        expect(await it.store.trip(old)).toBeUndefined();
        expect((await it.store.trip('new-uuid'))!.nextN).toBe(4);
        expect(await it.store.fixes('new-uuid')).toHaveLength(4);
        expect(await it.store.queueLength('new-uuid')).toBe(4);
    });

    it('leaves a walk that is not the one being recorded to the store alone', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 2);
        await it.recorder.rekey('somebody-else', 'x');
        expect(it.recorder.state.trip?.uuid).toBe((await it.trip()).uuid);
    });
});

describe('the position is refused or lost', () => {
    it('retries a failed empty link cleanup before GPS can restart after a denial', async () => {
        const owner = accountOwner(7);
        const h = setup({ owner });
        await h.recorder.start();
        const { uuid } = await h.trip();
        await h.store.updateTrip(uuid, { putSent: true });
        vi.spyOn(h.store, 'enqueueDiscard').mockRejectedValueOnce(new Error('busy'));
        h.fail('denied');
        await h.recorder.idle();
        expect(h.recorder.state.phase).toBe('idle');
        expect(h.recorder.state.error).toBe('storage');
        expect(await h.again().recover()).toBe('none');
        expect(h.watches()).toBe(1);
        expect(await pendingDiscards(h.store, owner)).toEqual([uuid]);
    });

    it.each(['denied', 'stop', 'changed account'] as const)(
        'retires a live link created before the first fix on %s',
        async (reason) => {
            const owner = accountOwner(7);
            const h = setup({ owner });
            await h.recorder.start();
            const { uuid } = await h.trip();
            // Sync updated the durable walk while the recorder was waiting for GPS.
            await h.store.updateTrip(uuid, {
                putSent: true,
                created: true,
                publication: {
                    generation: 'g',
                    epoch: 1,
                    stopping: false,
                    preparing: true,
                    permit: 'p',
                    authority: 'a',
                    fence: 'f',
                    renewAt: 0,
                },
            });
            if (reason === 'denied') {
                h.fail('denied');
                await h.recorder.idle();
                expect(h.recorder.state.error).toBe('denied');
            } else if (reason === 'stop') {
                expect(await h.recorder.stop()).toBeNull();
            } else {
                h.signInAs(accountOwner(8));
                await h.recorder.lockWalk();
            }
            expect(h.recorder.state.phase).toBe('idle');
            expect(await h.store.trip(uuid)).toBeUndefined();
            expect(await pendingDiscards(h.store, owner)).toEqual([uuid]);
            expect(await discardWithdrawals(h.store, owner)).toEqual(new Map([[uuid, null]]));
            expect(await pendingDiscards(h.store, accountOwner(8))).toEqual([]);
        },
    );

    it('goes back to idle with nothing kept when permission is denied before any fix (R17)', async () => {
        const it = setup();
        await it.recorder.start();
        it.fail('denied');
        await it.recorder.idle();

        expect(it.recorder.state.phase).toBe('idle');
        expect(it.recorder.state.error).toBe('denied');
        expect(it.watching()).toBe(0);
        expect(await it.store.trips(GUEST)).toEqual([]);
    });

    it('goes on recording when the position is only unavailable for a while, and says so until the next fix', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0));
        it.fail('unavailable');
        await it.recorder.idle();
        expect(it.recorder.state.phase).toBe('recording');
        expect(it.recorder.state.error).toBe('unavailable');

        await it.feed(fixAt(5, 7));
        expect(it.recorder.state.error).toBeUndefined();
    });

    it('pauses the walk, keeping what it has, and says so, when permission is taken away mid-walk (R13)', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0));
        it.fail('denied');
        await it.recorder.idle();

        expect(it.recorder.state.error).toBe('denied');
        expect(it.recorder.state.phase).toBe('paused');
        expect(await it.store.queueLength((await it.trip()).uuid)).toBe(1);
        expect(it.watching()).toBe(0);
        // The walk is open and holds the tab: it is a pause like the person's own.
        expect((await it.trip()).running).toBe(true);
        expect(it.lock.held).toBe(true);
    });
});

describe('a forgotten recording (R14)', () => {
    /** An hour of standing still after ten fixes of walking: the prompt comes 30 minutes in. */
    async function forgotten() {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 10); // fixes 0 to 9, the last at 45 s and 63 m
        for (let i = 0; i < 400; i++) await it.feed(fixAt(50 + i * 5, 63 + (i % 2)));
        return it;
    }

    it('asks once after 30 minutes within 50 m, and never stops by itself', async () => {
        const it = await forgotten();

        expect(it.recorder.state.still).toBe(true);
        expect(it.recorder.state.phase).toBe('recording');
        expect(it.watching()).toBe(1);
    });

    it('does not ask again after "continue", for the same stretch', async () => {
        const it = await forgotten();
        it.recorder.stillContinue();
        expect(it.recorder.state.still).toBe(false);

        await it.feed(fixAt(50 + 400 * 5, 63));
        expect(it.recorder.state.still).toBe(false);
    });

    it('ends the trip where the movement ended, and drops the stretch from the originals and the queue', async () => {
        const it = await forgotten();
        const trip = await it.trip();
        const ended = await it.recorder.stillStop();

        // The anchor is fix 8, at 40 s: the last fix that was more than 50 m from the stretch (fix 9 is 7 m beyond it).
        expect(ended).toMatchObject({ running: false, endedAtMs: T0 + 40_000 });
        expect((await it.store.fixes(trip.uuid)).map((fix) => fix.n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
        expect(await it.store.queueLength(trip.uuid)).toBe(9);
        expect(ended!.distanceM).toBeCloseTo(56, 0);
        expect(it.recorder.state.phase).toBe('idle');
        expect(it.watching()).toBe(0);
    });

    it('tells the sync which sent points to delete, as a stretch of seq, when part of it was already uploaded', async () => {
        const it = await forgotten();
        const trip = await it.trip();
        // The sync has sent 110 points: seq 0 to 109 are on the server.
        await it.store.putTrip({ ...(await it.store.trip(trip.uuid))!, created: true, nextSeq: 110 });
        await it.recorder.stillStop();

        const after = (await it.store.trip(trip.uuid))!;
        expect(after.pendingDeletes).toEqual([[9, 109]]);
        // The numbering restarts from where the server really is: nothing is sent after the end.
        expect(after.nextSeq).toBe(9);
    });

    it('deletes up to where the server may be too, when a reply was lost: the batch in doubt is on the server and not in `nextSeq`', async () => {
        const it = await forgotten();
        const trip = await it.trip();
        // The device heard of 100 points, and a batch up to 130 was sent whose reply was lost.
        await it.store.putTrip({
            ...(await it.store.trip(trip.uuid))!,
            created: true,
            nextSeq: 100,
            maybeSentTo: 130,
        });
        await it.recorder.stillStop();

        const after = (await it.store.trip(trip.uuid))!;
        expect(after.pendingDeletes).toEqual([[9, 129]]);
        expect(after.nextSeq).toBe(9);
        // An earlier request may still arrive. The checkpoint has to come before the deletion.
        expect(after.maybeSentTo).toBe(130);
        expect(after.truncatedUpload).toBe(true);
    });

    it('asks again only after the person has moved on and stood still again', async () => {
        const it = await forgotten();
        it.recorder.stillContinue();
        const t = 50 + 401 * 5;
        await it.feed(fixAt(t, 800)); // walked on
        expect(it.recorder.state.still).toBe(false);
        for (let i = 0; i < 400; i++) await it.feed(fixAt(t + 5 + i * 5, 800 + (i % 2)));

        expect(it.recorder.state.still).toBe(true);
    });
});

describe('after a reload (R15)', () => {
    /** A recording of ten fixes, whose page was then closed: the recorder is made again over the same store. */
    async function reloaded(gapSeconds: number) {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 10); // the last fix at 45 s
        it.closePage();
        const second = it.again();
        it.clock(45 + gapSeconds);
        return { it, second, recovery: await second.recover() };
    }

    it('continues a recording that was left running, from the store, with its line and its numbers', async () => {
        const { it, second, recovery } = await reloaded(20);

        expect(recovery).toBe('resumed');
        expect(second.state.phase).toBe('recording');
        expect(second.state.trip?.uuid).toBe((await it.trip()).uuid);
        expect(second.state.distanceM).toBeCloseTo(63, 0);
        expect(second.state.line[0]).toHaveLength(10);
        expect(it.watching()).toBe(1);
    });

    it('breaks the track at the first fix after the gap, in the line and in the upload, and counts no distance across it', async () => {
        const { it, second } = await reloaded(20);
        await it.feed(fixAt(70, 5000), second); // far away: the page was closed while the person went on

        const trip = await it.trip();
        const queued = await it.store.queueRange(trip.uuid, 0, 20);
        expect(queued.at(-1)!.point.new_segment).toBe(true);
        expect(queued.slice(0, -1).some((entry) => entry.point.new_segment)).toBe(false);
        const originals = await it.store.fixes(trip.uuid);
        expect(originals.at(-1)!.gap).toBe(true);
        expect(second.state.line).toHaveLength(2);
        expect(second.state.distanceM).toBeCloseTo(63, 0);
    });

    it('asks first when the gap is more than 30 minutes, and records nothing meanwhile', async () => {
        const { it, second, recovery } = await reloaded(31 * 60);

        expect(recovery).toBe('ask');
        expect(second.state.phase).toBe('resume');
        expect(second.state.gapMinutes).toBe(31);
        expect(it.watching()).toBe(0);
        // The question is "continue, or stop and save": continuing goes on with a break.
        await second.resume();
        expect(second.state.phase).toBe('recording');
        expect(it.watching()).toBe(1);
    });

    it('stops and saves at the last fix when the person answers stop', async () => {
        const { it, second } = await reloaded(31 * 60);
        const ended = await second.stopFromResume();

        expect(ended).toMatchObject({ running: false, endedAtMs: T0 + 45_000 });
        expect(second.state.phase).toBe('idle');
        expect(it.watching()).toBe(0);
    });

    it('is exactly 30 minutes: not yet a question', async () => {
        const { recovery } = await reloaded(30 * 60);
        expect(recovery).toBe('resumed');
    });

    it('finds nothing to recover when the walk had ended, or for another owner: a guest never sees an account\u2019s walk (R23)', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3);
        await it.recorder.stop();
        expect(await it.again().recover()).toBe('none');

        await it.recorder.start();
        await walk(it, 3, 100);
        it.closePage();
        it.signInAs(GUEST);
        const guest = it.again();
        expect(await guest.recover()).toBe('none');
        expect(guest.state.phase).toBe('idle');
        expect(it.watching()).toBe(0);
    });

    it('leaves a recording another tab holds alone', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3);
        // The tab that is recording still holds the lock; a second tab opens the page.
        const second = it.again();

        expect(await second.recover()).toBe('other-tab');
        expect(second.state.phase).toBe('idle');
    });
});

describe('a page that goes without being unloaded (R15, R34)', () => {
    it('lets the feed, the screen and the tab’s lock go, and the next page picks the walk up', async () => {
        const it = setup({ owner: accountOwner(1), settings: { screen: true } });
        await it.recorder.start();
        await walk(it, 3);

        await it.recorder.suspend();
        expect(it.watching()).toBe(0);
        expect(it.wake.released).toBe(1);
        expect(it.lock.held).toBe(false);
        expect(await it.trip()).toMatchObject({ running: true, nextN: 3 });

        it.clock(30);
        const next = it.again();
        expect(await next.recover()).toBe('resumed');
        expect(next.state.line[0]).toHaveLength(3);
    });

    it('writes the fix that had arrived before it lets the lock go', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 2);
        const heldAtWrite: boolean[] = [];
        const write = it.store.appendFix.bind(it.store);
        it.store.appendFix = async (...fix) => {
            heldAtWrite.push(it.lock.held);
            return write(...fix);
        };

        it.clock(10);
        it.currentFeed().fix(fixAt(10, 14));
        await it.recorder.suspend();

        expect(heldAtWrite).toEqual([true]);
        expect(await it.trip()).toMatchObject({ nextN: 3 });
        expect(it.lock.held).toBe(false);
    });

    it('starts no feed and keeps no lock when the page went while a walk was being picked up', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);
        it.closePage();

        const next = it.again();
        const recovering = next.recover();
        await next.suspend();
        await recovering;

        expect(it.watching()).toBe(0);
        expect(it.lock.held).toBe(false);
        expect(await it.trip()).toMatchObject({ running: true });
    });
});

/**
 * The store refuses the queueing of one original (the disk is full, the browser is busy): the first write, the original's,
 * has been made. Gives back what makes the store well again (the reloaded page's browser is not full).
 */
function failQueueingOf(it: ReturnType<typeof setup>, n: number) {
    const real = it.store.queueAppend.bind(it.store);
    it.store.queueAppend = async (uuid, entry) => {
        if (entry.n === n) throw new Error('the browser refused the write');
        return real(uuid, entry);
    };
    return () => void (it.store.queueAppend = real);
}

describe('a write that fails after the original was written', () => {
    it('does not let the next fix take the number of the original it could not queue', async () => {
        const it = setup();
        await it.recorder.start();
        failQueueingOf(it, 0);
        await it.feed(fixAt(0, 0));
        expect(it.recorder.state.error).toBe('storage');

        await it.feed(fixAt(5, 70));

        const trip = await it.trip();
        const originals = await it.store.fixes(trip.uuid);
        expect(originals.map((fix) => fix.n)).toEqual([0, 1]);
        expect(originals[0]!.lat).toBeCloseTo(fixAt(0, 0).lat, 9);
        expect(originals[1]!.lat).toBeCloseTo(fixAt(5, 70).lat, 9);
        expect(trip.nextN).toBe(2);
    });
});

describe('a recovered walk whose last original was never queued (R15, R19)', () => {
    it('queues it with the break it had to make: it came after a stretch inside a zone', async () => {
        const home: Zone = { id: 1, lat: START.lat, lon: START.lon, radius: 100, shift: { bearing: 0, fraction: 0.3 } };
        const it = setup({ owner: accountOwner(1), zones: [home] });
        await it.recorder.start();
        await it.feed(fixAt(0, 500)); // outside, queued
        await it.feed(fixAt(5, 0)); // inside the zone: kept, not queued
        const mend = failQueueingOf(it, 2);
        await it.feed(fixAt(10, 500)); // outside again; its queueing is lost to the crash
        it.closePage();
        mend();

        const second = it.again();
        it.clock(15);
        await second.recover();

        const trip = await it.trip();
        const queued = await it.store.queueRange(trip.uuid, 0, 10);
        expect(queued.map((entry) => entry.n)).toEqual([0, 2]);
        expect(queued[1]!.point.new_segment).toBe(true);
    });

    it('queues it with the break it had to make: it came after a reload', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3);
        it.closePage();
        const second = it.again();
        it.clock(30);
        await second.recover();
        const mend = failQueueingOf(it, 3);
        await it.feed(fixAt(30, 5000), second); // the first fix after the reload: a gap, and its queueing is lost
        it.closePage();
        mend();

        const third = it.again();
        it.clock(40);
        await third.recover();

        const queued = await it.store.queueRange((await it.trip()).uuid, 0, 10);
        expect(queued.at(-1)!.n).toBe(3);
        expect(queued.at(-1)!.point.new_segment).toBe(true);
    });

    it('queues the first fix of a walk with no break: there is nothing before it to break from', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        const mend = failQueueingOf(it, 0);
        await it.feed(fixAt(0, 0));
        it.closePage();
        mend();

        const second = it.again();
        await second.recover();

        const queued = await it.store.queueRange((await it.trip()).uuid, 0, 10);
        expect(queued).toHaveLength(1);
        expect(queued[0]!.point.new_segment).toBeUndefined();
    });
});

describe('the walk of a deleted account', () => {
    it('is stopped and dropped, with the fix in flight, so that nothing is written back after the account’s data is removed', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 2);
        const uuid = (await it.trip()).uuid;
        const inFlight = it.feed(fixAt(10, 14));

        await it.recorder.discard(accountOwner(1));
        await inFlight;

        expect(it.recorder.state.phase).toBe('idle');
        expect(await it.store.trip(uuid)).toBeUndefined();
        expect(await it.store.fixes(uuid)).toEqual([]);
        expect(await it.store.queueLength(uuid)).toBe(0);
        expect(it.watching()).toBe(0);
        expect(it.lock.held).toBe(false);
    });

    it('leaves the walk of another owner alone', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 2);

        await it.recorder.discard(accountOwner(2));

        expect(it.recorder.state.phase).toBe('recording');
        expect(await it.store.trips(accountOwner(1))).toHaveLength(1);
    });

    it('does not make the walk again when a fix arrives after it was dropped', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 2);
        const uuid = (await it.trip()).uuid;
        await it.store.deleteTrip(uuid);
        await it.feed(fixAt(10, 14));

        expect(await it.store.trip(uuid)).toBeUndefined();
    });
});

describe('a zone that cuts the queue under a recording (R21)', () => {
    const home: Zone = { id: 1, lat: START.lat, lon: START.lon, radius: 100, shift: { bearing: 0, fraction: 0.3 } };

    it('is not undone by a reload: the last original is not hidden, but it lies in the zone, and is not queued again', async () => {
        const zones: Zone[] = [];
        const it = setup({ owner: accountOwner(1), zones });
        await it.recorder.start();
        await it.feed(fixAt(0, 1000));
        await it.feed(fixAt(5, 0)); // at home, before the zone: queued, original `hidden: false`
        zones.push(home);
        await cutUnsent(it.store, home, haversine); // the zone is made while recording: the queue is cut, the originals stay
        const uuid = (await it.trip()).uuid;
        expect((await it.store.queueRange(uuid, 0, 10)).map((entry) => entry.n)).toEqual([0]);
        it.closePage();

        const second = it.again();
        it.clock(10);
        await second.recover();

        expect((await it.store.queueRange(uuid, 0, 10)).map((entry) => entry.n)).toEqual([0]);
        expect((await it.store.fixes(uuid)).map((fix) => fix.hidden)).toEqual([false, false]);
    });

    it('still queues the last original after a reload when it lies outside every zone: the crash it mends is not a cut', async () => {
        const it = setup({ owner: accountOwner(1), zones: [home] });
        await it.recorder.start();
        await it.feed(fixAt(0, 1000));
        const mend = failQueueingOf(it, 1);
        await it.feed(fixAt(5, 1010)); // outside the zone; its queueing is lost to the crash
        it.closePage();
        mend();

        const second = it.again();
        it.clock(10);
        await second.recover();

        expect((await it.store.queueRange((await it.trip()).uuid, 0, 10)).map((entry) => entry.n)).toEqual([0, 1]);
    });

    it('marks the last original queued again after a reload as a new segment when a cut took the point before it', async () => {
        const zones: Zone[] = [];
        const it = setup({ owner: accountOwner(1), zones });
        await it.recorder.start();
        await it.feed(fixAt(0, 1000));
        await it.feed(fixAt(5, 20)); // inside the zone-to-be, queued
        const mend = failQueueingOf(it, 2);
        await it.feed(fixAt(10, 1200)); // outside; its queueing is lost to the crash
        mend();
        zones.push(home);
        await cutUnsent(it.store, home, haversine); // the queue is [0] now: fix 2 does not follow fix 0
        it.closePage();

        const second = it.again();
        it.clock(15);
        await second.recover();

        const queued = await it.store.queueRange((await it.trip()).uuid, 0, 10);
        expect(queued.map((entry) => entry.n)).toEqual([0, 2]);
        expect(queued.map((entry) => entry.point.new_segment ?? false)).toEqual([false, true]);
    });

    it('marks the first fix outside after a cut that took the tail of the walk as the start of a new segment', async () => {
        const zones: Zone[] = [];
        const it = setup({ owner: accountOwner(1), zones });
        await it.recorder.start();
        await it.feed(fixAt(0, 1000));
        await it.feed(fixAt(5, 20)); // inside the zone-to-be, queued
        await it.feed(fixAt(10, 25)); // the same
        zones.push(home);
        await cutUnsent(it.store, home, haversine); // the queue ends at fix 0 now, while the last original is fix 2

        await it.feed(fixAt(15, 1200)); // out again: not a continuation of the point before the cut

        const queued = await it.store.queueRange((await it.trip()).uuid, 0, 10);
        expect(queued.map((entry) => entry.n)).toEqual([0, 3]);
        expect(queued.map((entry) => entry.point.new_segment ?? false)).toEqual([false, true]);
    });

    it('does not mark a break after a cut that left nothing before the next point', async () => {
        const zones: Zone[] = [];
        const it = setup({ owner: accountOwner(1), zones });
        await it.recorder.start();
        await it.feed(fixAt(0, 20));
        zones.push(home);
        await cutUnsent(it.store, home, haversine); // the queue is empty now

        await it.feed(fixAt(5, 1000));

        const queued = await it.store.queueRange((await it.trip()).uuid, 0, 10);
        expect(queued.map((entry) => entry.n)).toEqual([1]);
        expect(queued[0]!.point.new_segment).toBeUndefined();
    });
});

describe('pause and continue (R13)', () => {
    it('stops the feed and the screen, keeps the tab, ends nothing on the server and stores the pause with the walk', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3);
        it.clock(30);
        await it.recorder.pause();

        expect(it.recorder.state.phase).toBe('paused');
        expect(it.watching()).toBe(0);
        expect(it.wake.released).toBe(1);
        // A paused walk is still the tab's: a second tab cannot start another.
        expect(it.lock.held).toBe(true);
        const trip = await it.trip();
        expect(trip).toMatchObject({ running: true, pausedAtMs: T0 + 30_000, runMs: 30_000 });
        expect(trip.clockFromMs).toBeUndefined();
        expect(trip.endedAtMs).toBeUndefined();
        expect(it.recorder.state.trip).toMatchObject({ pausedAtMs: T0 + 30_000 });
    });

    it('does not pause a walk that is not recording, and does not start a second recording over a paused one', async () => {
        const it = setup();
        await it.recorder.pause();
        expect(it.recorder.state.phase).toBe('idle');

        await it.recorder.start();
        await it.recorder.pause();
        expect(await it.recorder.start()).toBe('busy');
        await it.recorder.pause(); // a second press does nothing
        expect(it.recorder.state.phase).toBe('paused');
        expect(await it.store.trips(GUEST)).toHaveLength(1);
    });

    it('keeps the fix that arrived before the press and drops one that arrives after it, whatever its time', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0));
        it.clock(30);
        // This one was handed over before the press and is being written when the press comes: it is kept.
        void it.feed(fixAt(5, 7));
        await it.recorder.pause();
        // These come after it: one stamped before the press, one after. Neither is kept.
        await it.late(fixAt(20, 14));
        await it.late(fixAt(60, 21));

        const trip = await it.trip();
        expect(await it.store.fixes(trip.uuid)).toHaveLength(2);
        expect(await it.store.queueLength(trip.uuid)).toBe(2);
        expect(it.recorder.state.line[0]).toHaveLength(2);
    });

    it('drops a fix the browser delivers while the press is still waiting for the fix being written, whatever it is stamped', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0));
        // The write of the next fix is held, as a slow disk would: Pause has to wait for it.
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const append = it.store.appendFix.bind(it.store);
        it.store.appendFix = async (...args) => {
            await held;
            return append(...args);
        };
        it.clock(30);
        void it.late(fixAt(5, 7)); // handed over before the press
        const pressing = it.recorder.pause();
        // The phase is still `recording` here: only the press itself says this one comes too late.
        expect(it.recorder.state.phase).toBe('recording');
        void it.late(fixAt(40, 14)); // after the press, and stamped after the press as well
        void it.late(fixAt(10, 21)); // after the press, stamped before it
        release();
        await pressing;
        await it.recorder.idle();

        const trip = await it.trip();
        expect(await it.store.fixes(trip.uuid)).toHaveLength(2);
        expect(await it.store.queueLength(trip.uuid)).toBe(2);
        expect(it.recorder.state.phase).toBe('paused');
        expect(it.recorder.state.line[0]).toHaveLength(2);
    });

    it('starts a new segment at Continue: the stretch between is neither drawn, counted nor joined in the upload', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3); // 0, 7 and 14 m
        it.clock(30);
        await it.recorder.pause();
        it.clock(300);
        await it.recorder.continue();

        expect(it.recorder.state.phase).toBe('recording');
        expect(it.watching()).toBe(1);
        expect(it.wake.held).toBe(2);
        await it.feed(fixAt(200, 2500)); // delayed sample captured during the pause
        await it.feed(fixAt(305, 5000)); // far away: the person was carried
        await it.feed(fixAt(310, 5007));

        const trip = await it.trip();
        const queued = await it.store.queueRange(trip.uuid, 0, 20);
        expect(queued.map((entry) => entry.point.new_segment)).toEqual([
            undefined,
            undefined,
            undefined,
            true,
            undefined,
        ]);
        expect((await it.store.fixes(trip.uuid)).map((fix) => fix.gap)).toEqual([
            undefined,
            undefined,
            undefined,
            true,
            undefined,
        ]);
        expect(it.recorder.state.line).toHaveLength(2);
        expect(it.recorder.state.line[1]).toHaveLength(2);
        // 14 m before the pause and 7 m after it: nothing for the 5 km between.
        expect(it.recorder.state.distanceM).toBeCloseTo(21, 0);
        expect(trip.distanceM).toBeCloseTo(21, 0);
        expect(trip.pausedAtMs).toBeUndefined();
    });

    it('marks no break for a pause before the first fix: the first point of a trip needs none', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await it.recorder.pause();
        await it.recorder.continue();
        await walk(it, 2);

        const trip = await it.trip();
        expect((await it.store.queueRange(trip.uuid, 0, 5)).some((entry) => entry.point.new_segment)).toBe(false);
        expect(it.recorder.state.line).toHaveLength(1);
    });

    it('keeps the heights of the walk by segment, a fix with no height as null, for the ascent', async () => {
        const it = setup();
        await it.recorder.start();
        await it.feed(fixAt(0, 0, 0, { ele: 100 }));
        await it.feed(fixAt(5, 7));
        await it.feed(fixAt(10, 14, 0, { ele: 104 }));
        await it.recorder.pause();
        await it.recorder.continue();
        await it.feed(fixAt(300, 5000, 0, { ele: 200 }));

        expect(it.recorder.state.heights).toEqual([[100, null, 104], [200]]);
        // The same after a reload, from the originals.
        it.closePage();
        const second = it.again();
        await second.recover();
        expect(second.state.heights).toEqual([[100, null, 104], [200]]);
    });

    it('refuses nothing that is not a walk: Continue with no pause does nothing', async () => {
        const it = setup();
        await it.recorder.start();
        await it.recorder.continue();
        expect(it.recorder.state.phase).toBe('recording');
        expect(it.watches()).toBe(1);
    });
});

describe('the running time (R13, R36)', () => {
    it('starts at the first kept fix and at each Continue, and stops at each pause', async () => {
        const it = setup();
        await it.recorder.start();
        const now = (seconds: number) => runningMs(it.recorder.state.trip!, T0 + seconds * 1000);
        // Waiting for GPS is not counted.
        it.clock(20);
        expect(now(20)).toBe(0);
        await it.feed(fixAt(20, 0));
        expect(now(50)).toBe(30_000);

        it.clock(50);
        await it.recorder.pause();
        expect(now(500)).toBe(30_000);

        it.clock(500);
        await it.recorder.continue();
        expect(now(560)).toBe(90_000);

        it.clock(560);
        const ended = await it.recorder.stop();
        expect(ended).toMatchObject({ runMs: 90_000 });
        expect(runningMs(ended!, T0 + 9_000_000)).toBe(90_000);
    });

    it('does not start at Continue while no fix has been kept: waiting for GPS is still not counted', async () => {
        const it = setup();
        await it.recorder.start();
        it.clock(5);
        await it.recorder.pause();
        it.clock(100);
        await it.recorder.continue();
        expect(runningMs(it.recorder.state.trip!, T0 + 200_000)).toBe(0);
        it.clock(110);
        await it.feed(fixAt(110, 0));
        expect(runningMs(it.recorder.state.trip!, T0 + 140_000)).toBe(30_000);
    });

    it('is the time up to the last fix for a recording found again, and runs again from the moment it goes on', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 10); // the first fix at the start, the last 45 s later
        it.closePage();
        const second = it.again();
        it.clock(65);
        expect(await second.recover()).toBe('resumed');

        expect(runningMs(second.state.trip!, T0 + 65_000)).toBe(45_000);
        expect(runningMs(second.state.trip!, T0 + 95_000)).toBe(75_000);
    });

    it('stands still while the question after a long gap is asked, and a stop there keeps the time up to the last fix', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 10);
        it.closePage();
        const second = it.again();
        it.clock(45 + 40 * 60);
        expect(await second.recover()).toBe('ask');

        expect(runningMs(second.state.trip!, T0 + 99_999_999)).toBe(45_000);
        const ended = await second.stopFromResume();
        expect(ended).toMatchObject({ runMs: 45_000, endedAtMs: T0 + 45_000 });
    });
});

describe('a paused walk after a reload (R13)', () => {
    /** Ten fixes, a pause at 60 s, a page that was closed, and a recorder made again 40 minutes later (past R15's 30). */
    async function pausedAndReloaded() {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 10);
        it.clock(60);
        await it.recorder.pause();
        it.closePage();
        const second = it.again();
        it.clock(60 + 40 * 60);
        return { it, second, recovery: await second.recover() };
    }

    it('comes back paused, asks nothing, records nothing, keeps the tab lock and the numbers', async () => {
        const { it, second, recovery } = await pausedAndReloaded();

        expect(recovery).toBe('paused');
        expect(second.state.phase).toBe('paused');
        expect(second.state.gapMinutes).toBeUndefined();
        expect(it.watching()).toBe(0);
        expect(it.lock.held).toBe(true);
        expect(second.state.distanceM).toBeCloseTo(63, 0);
        expect(second.state.line[0]).toHaveLength(10);
        expect(runningMs(second.state.trip!, T0 + 99_999_999)).toBe(60_000);
        expect(second.state.trip?.pausedAtMs).toBe(T0 + 60_000);
    });

    it('records only at Continue, and the first fix after it begins a new segment', async () => {
        const { it, second } = await pausedAndReloaded();
        // Nothing is listening: no feed is started until Continue.
        expect(it.watching()).toBe(0);
        expect(await it.store.fixes(second.state.trip!.uuid)).toHaveLength(10);

        await second.continue();
        expect(second.state.phase).toBe('recording');
        expect(it.watching()).toBe(1);
        await it.feed(fixAt(3010, 9000), second);
        expect(second.state.line).toHaveLength(2);
        expect(second.state.distanceM).toBeCloseTo(63, 0);
        const queued = await it.store.queueRange(second.state.trip!.uuid, 0, 20);
        expect(queued.at(-1)!.point.new_segment).toBe(true);
    });

    it('leaves a paused walk another tab holds alone', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3);
        await it.recorder.pause();
        // The tab was not closed: its lock is held. Another recorder over the same store is the second tab.
        const other = it.again();
        expect(await other.recover()).toBe('other-tab');
        expect(other.state.phase).toBe('idle');
    });

    it('is a pause even for a walk whose page was killed mid-pause, and ends with Save from there', async () => {
        const { second } = await pausedAndReloaded();
        const ended = await second.stop();
        expect(ended).toMatchObject({ running: false, endedAtMs: T0 + 60_000, runMs: 60_000 });
        expect(second.state.phase).toBe('idle');
    });
});

describe('the reminder after 30 minutes of pause (R13)', () => {
    async function pausedAt(seconds: number) {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3);
        it.clock(seconds);
        await it.recorder.pause();
        return it;
    }

    it('comes once, 30 minutes after the pause on the wall clock, and not again until the next pause', async () => {
        const it = await pausedAt(10);
        it.clock(10 + 30 * 60 - 1);
        it.recorder.tick();
        expect(it.recorder.state.reminder).toBe(false);

        it.clock(10 + 30 * 60);
        it.recorder.tick();
        await it.recorder.idle();
        expect(it.recorder.state.reminder).toBe(true);
        // It changes nothing by itself.
        expect(it.recorder.state.phase).toBe('paused');

        it.recorder.dismissReminder();
        expect(it.recorder.state.reminder).toBe(false);
        it.clock(10 + 90 * 60);
        it.recorder.tick();
        await it.recorder.idle();
        expect(it.recorder.state.reminder).toBe(false);

        // The next pause may remind again.
        await it.recorder.continue();
        it.clock(10 + 100 * 60);
        await it.recorder.pause();
        it.clock(10 + 130 * 60);
        it.recorder.tick();
        await it.recorder.idle();
        expect(it.recorder.state.reminder).toBe(true);
    });

    it('is shown at once for a walk found paused more than 30 minutes after its pause, across a closed page, and only once', async () => {
        const it = await pausedAt(10);
        it.closePage();
        const second = it.again();
        it.clock(10 + 31 * 60);
        expect(await second.recover()).toBe('paused');
        second.tick();
        await second.idle();
        expect(second.state.reminder).toBe(true);
        // Raised is not given: it is written down only when the page says it showed it.
        expect((await it.trip()).pauseReminded).toBe(false);

        // The page was closed before the person saw it (another question was in the way): it is due again.
        it.closePage();
        const hidden = it.again();
        await hidden.recover();
        hidden.tick();
        expect(hidden.state.reminder).toBe(true);

        hidden.reminded();
        await hidden.idle();
        expect((await it.trip()).pauseReminded).toBe(true);

        // The page is closed again and opened later: the reminder was given.
        it.closePage();
        const third = it.again();
        it.clock(10 + 200 * 60);
        await third.recover();
        third.tick();
        await third.idle();
        expect(third.state.reminder).toBe(false);
    });

    it('is written down as given when it is dismissed too, and `reminded` is nothing for a walk that is not paused', async () => {
        const it = await pausedAt(10);
        it.clock(10 + 31 * 60);
        it.recorder.tick();
        it.recorder.dismissReminder();
        await it.recorder.idle();
        expect((await it.trip()).pauseReminded).toBe(true);

        const recording = setup({ owner: accountOwner(1) });
        await recording.recorder.start();
        await walk(recording, 3);
        recording.recorder.reminded();
        await recording.recorder.idle();
        expect((await recording.trip()).pauseReminded).toBeUndefined();
    });

    it('is not given while recording, and not after Continue', async () => {
        const it = await pausedAt(10);
        await it.recorder.continue();
        it.clock(10 + 60 * 60);
        it.recorder.tick();
        await it.recorder.idle();
        expect(it.recorder.state.reminder).toBe(false);
    });

    it('goes when the walk goes on or ends with it open', async () => {
        const it = await pausedAt(10);
        it.clock(10 + 31 * 60);
        it.recorder.tick();
        expect(it.recorder.state.reminder).toBe(true);
        await it.recorder.continue();
        expect(it.recorder.state.reminder).toBe(false);
    });
});

describe('"Still recording?" does not run while paused (R14, R13)', () => {
    it('is closed by the pause, and its window begins empty at Continue', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 10);
        // Standing still for 16 minutes, then the person pauses: thirty minutes with the pause left out would be 36.
        for (let i = 0; i < 200; i++) await it.feed(fixAt(50 + i * 5, 63 + (i % 2)));
        expect(it.recorder.state.still).toBe(false);
        it.clock(1050);
        await it.recorder.pause();
        it.clock(2000);
        await it.recorder.continue();
        // 20 more minutes in the same place: 36 minutes of standing still across the pause, but only 20 since Continue.
        for (let i = 0; i < 240; i++) await it.feed(fixAt(2000 + i * 5, 63 + (i % 2)));
        expect(it.recorder.state.still).toBe(false);
        // Thirty minutes after Continue it asks, as it would after a fresh start.
        for (let i = 240; i < 362; i++) await it.feed(fixAt(2000 + i * 5, 63 + (i % 2)));
        expect(it.recorder.state.still).toBe(true);
    });

    it('takes the open question away when the person pauses', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 10);
        for (let i = 0; i < 400; i++) await it.feed(fixAt(50 + i * 5, 63 + (i % 2)));
        expect(it.recorder.state.still).toBe(true);
        await it.recorder.pause();
        expect(it.recorder.state.still).toBe(false);
    });
});

describe('the position is lost while a walk has fixes (R13)', () => {
    it('Continue asks the browser again, and a refusal pauses the walk again', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);
        it.fail('denied');
        await it.recorder.idle();
        expect(it.recorder.state.phase).toBe('paused');
        expect(it.watches()).toBe(1);

        await it.recorder.continue();
        expect(it.watches()).toBe(2);
        expect(it.recorder.state.phase).toBe('recording');
        expect(it.recorder.state.error).toBeUndefined();
        it.fail('denied');
        await it.recorder.idle();
        expect(it.recorder.state.phase).toBe('paused');
        expect(it.recorder.state.error).toBe('denied');
    });

    it('goes on recording when the browser says yes again', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);
        it.fail('denied');
        await it.recorder.idle();
        await it.recorder.continue();
        await it.feed(fixAt(300, 9000));

        expect(it.recorder.state.phase).toBe('recording');
        expect(it.recorder.state.line).toHaveLength(2);
        expect(it.recorder.state.error).toBeUndefined();
    });
});

describe('saving from a pause, with a name (R13, R16, R37)', () => {
    it('ends a paused walk at the moment of the pause, with the running time up to it, and lets the tab go', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);
        it.clock(30);
        await it.recorder.pause();
        it.clock(900);
        const ended = await it.recorder.stop();

        expect(ended).toMatchObject({ running: false, endedAtMs: T0 + 30_000, runMs: 30_000 });
        expect(ended!.pausedAtMs).toBeUndefined();
        expect(it.recorder.state.phase).toBe('idle');
        expect(it.lock.held).toBe(false);
        // The screen was let go at the pause and is not let go twice.
        expect(it.wake.released).toBe(1);
    });

    it('keeps the name that was typed, with the end, and only that', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);
        const ended = await it.recorder.stop({ name: 'Tur til toppen' });

        expect(ended).toMatchObject({ typedName: 'Tur til toppen' });
        expect((await it.trip()).typedName).toBe('Tur til toppen');
        // No name typed: none is made up.
        const other = setup();
        await other.recorder.start();
        await walk(other, 3);
        expect((await other.recorder.stop())!.typedName).toBeUndefined();
    });

    it('does not end the walk when the end cannot be written: the walk goes on, the screen is not let go', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);
        const update = it.store.updateTrip.bind(it.store);
        it.store.updateTrip = async () => {
            throw new Error('the storage is full');
        };
        await expect(it.recorder.stop({ name: 'x' })).rejects.toThrow('full');
        expect(it.recorder.state.phase).toBe('recording');
        expect(it.watching()).toBe(1);
        expect(it.lock.held).toBe(true);

        it.store.updateTrip = update;
        expect(await it.recorder.stop({ name: 'x' })).toMatchObject({ running: false });
    });
});

describe('discarding a walk (R13)', () => {
    it('keeps receiving fixes if the person backs out before local deletion starts', async () => {
        const h = setup();
        await h.recorder.start();
        await walk(h, 3);
        const uuid = h.recorder.state.trip!.uuid;
        expect(await h.recorder.discardWalk(() => false)).toBeNull();
        expect(h.watching()).toBe(1);
        expect(h.lock.held).toBe(true);
        await h.feed(fixAt(300, 5000));
        expect(await h.store.fixes(uuid)).toHaveLength(4);
    });

    it('deletes the trip, its originals and its queue, lets everything go and gives the record back', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3);
        const uuid = it.recorder.state.trip!.uuid;
        await it.store.updateTrip(uuid, { created: true, putSent: true });

        const gone = await it.recorder.discardWalk();

        // The record as the store held it, so that the caller sees whether the server may hold the trip.
        expect(gone).toMatchObject({ uuid, created: true, putSent: true });
        expect(it.recorder.state.phase).toBe('idle');
        expect(await it.store.trips(accountOwner(1))).toEqual([]);
        expect(await it.store.fixes(uuid)).toEqual([]);
        expect(await it.store.queueLength(uuid)).toBe(0);
        expect(it.watching()).toBe(0);
        expect(it.wake.released).toBe(1);
        expect(it.lock.held).toBe(false);
    });

    it('does the same from a pause, and a fix that was on its way is written and goes with the rest', async () => {
        const it = setup();
        await it.recorder.start();
        await walk(it, 3);
        await it.recorder.pause();
        await it.recorder.continue();
        void it.feed(fixAt(300, 5000));
        const gone = await it.recorder.discardWalk();

        expect(await it.store.fixes(gone!.uuid)).toEqual([]);
        expect(await it.store.queueLength(gone!.uuid)).toBe(0);
        expect(await it.store.trips(GUEST)).toEqual([]);
        // And nothing is made again by a fix that comes later.
        await it.late(fixAt(310, 5007));
        expect(await it.store.trips(GUEST)).toEqual([]);
    });

    it('lets everything go and says so when the store cannot delete the walk: the screen is not left with a walk it threw away', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 3);
        const uuid = it.recorder.state.trip!.uuid;
        it.store.deleteTrip = async () => {
            throw new Error('the storage is gone');
        };

        const gone = await it.recorder.discardWalk();

        expect(gone).toMatchObject({ uuid });
        expect(it.recorder.state.phase).toBe('idle');
        expect(it.recorder.state.error).toBe('storage');
        expect(it.watching()).toBe(0);
        expect(it.wake.released).toBe(1);
        expect(it.lock.held).toBe(false);
        // And a fix that comes later makes nothing.
        await it.late(fixAt(100, 50));
        expect(it.recorder.state.phase).toBe('idle');
    });

    it('is nothing when there is no walk', async () => {
        const it = setup();
        expect(await it.recorder.discardWalk()).toBeNull();
    });
});

describe('"Still recording?" after a reload (R14)', () => {
    it('is asked at the first fix after a reload when the walk had stood still for half an hour already', async () => {
        const it = setup({ owner: accountOwner(1) });
        await it.recorder.start();
        await walk(it, 10);
        for (let i = 0; i < 400; i++) await it.feed(fixAt(50 + i * 5, 63 + (i % 2)));
        expect(it.recorder.state.still).toBe(true);
        it.closePage();

        const second = it.again();
        it.clock(50 + 400 * 5 + 10);
        await second.recover();
        expect(second.state.still).toBe(false);
        await it.feed(fixAt(50 + 400 * 5 + 10, 63), second);

        expect(second.state.still).toBe(true);
    });
});

describe('locking an account walk after a confirmed session change', () => {
    it('keeps the first durable original even when the metadata write failed', async () => {
        const h = setup({ owner: accountOwner(7) });
        await h.recorder.start();
        const uuid = h.recorder.state.trip!.uuid;
        const update = h.store.updateTrip.bind(h.store);
        h.store.updateTrip = async () => {
            throw new Error('storage full');
        };
        await walk(h, 1);
        expect(await h.store.fixes(uuid)).toHaveLength(1);
        h.store.updateTrip = update;
        await h.recorder.lockWalk();
        expect(await h.store.fixes(uuid)).toHaveLength(1);
        expect(await h.trip()).toMatchObject({ owner: accountOwner(7), running: false, nextN: 1 });
        expect(h.lock.held).toBe(false);
    });
    it('removes an empty start that was overtaken by a change of owner', async () => {
        const h = setup({ owner: accountOwner(7) });
        const put = h.store.putTrip.bind(h.store);
        h.store.putTrip = async (trip) => {
            await put(trip);
            h.signInAs(accountOwner(8));
        };
        expect(await h.recorder.start()).toBe('busy');
        expect(await h.store.trips(accountOwner(7))).toEqual([]);
        expect(h.lock.held).toBe(false);
    });
});

it('retries a failed account stop before a quick return can start the GPS', async () => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    await walk(h, 2);
    const update = h.store.updateTrip.bind(h.store);
    h.store.updateTrip = async () => {
        throw new Error('busy');
    };
    h.clock(15);
    await h.recorder.lockWalk();
    expect(h.watching()).toBe(0);
    h.closePage();
    h.store.updateTrip = update;
    h.clock(20);
    const other = h.again();
    expect(await other.recover()).toBe('none');
    expect(h.watching()).toBe(0);
    expect(await h.trip()).toMatchObject({ running: false, endedAtMs: T0 + 15000 });
    expect(await h.store.fixes((await h.trip()).uuid)).toHaveLength(2);
});

it('keeps GPS quiet when storing the interrupted end and its metadata both fail', async () => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    await walk(h, 2);
    const uuid = h.recorder.state.trip!.uuid;
    const update = h.store.updateTrip.bind(h.store);
    const meta = h.store.putMeta.bind(h.store);
    try {
        h.store.updateTrip = async () => {
            throw new Error('busy');
        };
        h.store.putMeta = async () => {
            throw new Error('busy');
        };
        await h.recorder.lockWalk();
        h.closePage();
        expect(await h.again().recover()).toBe('none');
        expect(h.watching()).toBe(0);
        expect(await h.store.fixes(uuid)).toHaveLength(2);
        h.store.updateTrip = update;
        h.store.putMeta = meta;
        expect(await h.again().recover()).toBe('none');
        expect(await h.trip()).toMatchObject({ running: false });
        expect(h.watching()).toBe(0);
    } finally {
        localStorage.clear();
    }
});

it.each(['lock', 'delete'] as const)('conceals and retires a walk after a failed rekey on %s', async (action) => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    await walk(h, 2);
    const uuid = h.recorder.state.trip!.uuid;
    h.store.rekey = async () => {
        throw new Error('busy');
    };
    await expect(h.recorder.rekey(uuid, 'retry')).rejects.toThrow('busy');
    const pending = action === 'lock' ? h.recorder.lockWalk() : h.recorder.discard(accountOwner(7));
    expect(h.recorder.state.trip).toBeNull();
    await pending;
    expect(h.recorder.state.trip).toBeNull();
    expect(h.watching()).toBe(0);
    expect(h.lock.held).toBe(false);
    if (action === 'lock') expect(await h.trip()).toMatchObject({ running: false });
    else expect(await h.store.trip(uuid)).toBeUndefined();
    await h.recorder.start();
    await walk(h, 1, 5);
    expect(h.recorder.state.trip?.nextN).toBe(1);
});

it('keeps an interrupted start from ever resuming GPS when its initial cleanup failed', async () => {
    const h = setup({ owner: accountOwner(7) });
    const put = h.store.putTrip.bind(h.store);
    h.store.putTrip = async (trip) => {
        await put(trip);
        h.signInAs(accountOwner(8));
    };
    vi.spyOn(h.store, 'enqueueDiscard').mockRejectedValueOnce(new Error('busy'));
    expect(await h.recorder.start()).toBe('busy');
    expect(h.lock.held).toBe(false);
    expect(await h.store.trips(accountOwner(7))).toHaveLength(1);
    h.signInAs(accountOwner(7));
    expect(await h.again().recover()).toBe('none');
    expect(h.watches()).toBe(0);
    expect(await h.store.trips(accountOwner(7))).toEqual([]);
});

it('removes the fallback stop after recovering an empty interrupted walk', async () => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    const key = 'turlink-stop-' + h.recorder.state.trip!.uuid;
    h.closePage();
    localStorage.setItem(key, '1');
    try {
        expect(await h.again().recover()).toBe('none');
        expect(localStorage.getItem(key)).toBeNull();
        expect(await h.store.trips(accountOwner(7))).toEqual([]);
    } finally {
        localStorage.clear();
    }
});

it('drains a failing permission pause before locking the recording', async () => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    await walk(h, 2);
    const update = h.store.updateTrip.bind(h.store);
    h.store.updateTrip = async () => {
        h.store.updateTrip = update;
        throw new Error('busy');
    };
    h.fail('denied');
    await h.recorder.lockWalk();
    expect(h.recorder.state.trip).toBeNull();
    expect(h.watching()).toBe(0);
    expect(await h.trip()).toMatchObject({ running: false });
});

it('does not show the old owner’s line or restart GPS if the owner changed during recovery', async () => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    await walk(h, 2);
    h.closePage();
    const fixes = h.store.fixes.bind(h.store);
    h.store.fixes = async (uuid) => {
        h.signInAs(accountOwner(8));
        return fixes(uuid);
    };
    const other = h.again();
    const exposed: boolean[] = [];
    other.subscribe(() => exposed.push(other.state.trip !== null));
    expect(await other.recover()).toBe('none');
    expect(exposed).not.toContain(true);
    expect(h.lock.held).toBe(false);
    expect(h.watching()).toBe(0);
});

it('ignores the retired watch when GPS delivers a late fix during the next owner’s walk', async () => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    const old = h.currentFeed();
    await h.recorder.lockWalk();
    h.signInAs(accountOwner(8));
    await h.recorder.start();
    old.fix(fixAt(0, 0));
    old.error('denied');
    await h.recorder.idle();
    expect(h.recorder.state.trip?.nextN).toBe(0);
    expect(h.recorder.state.phase).toBe('recording');
});

it('a proven deletion waits for a pending forced stop before erasing the owner and fallback markers', async () => {
    const owner = accountOwner(7);
    const h = setup({ owner });
    await h.recorder.start();
    await walk(h, 2);
    const key = 'turlink-stop-' + h.recorder.state.trip!.uuid;
    let finish!: () => void;
    let writing!: () => void;
    const started = new Promise<void>((resolve) => (writing = resolve));
    h.store.updateTrip = async () => {
        writing();
        await new Promise<void>((resolve) => (finish = resolve));
        throw new Error('busy');
    };
    h.store.putMeta = async () => {
        throw new Error('busy');
    };
    const saving = h.recorder.lockWalk();
    await started;
    const removing = h.recorder.discard(owner).then(() => h.store.removeOwner(owner));
    await Promise.resolve();
    finish();
    try {
        await Promise.all([saving, removing]);
        expect(await h.store.trips(owner)).toEqual([]);
        expect(localStorage.getItem(key)).toBeNull();
    } finally {
        localStorage.clear();
    }
});

it.each([false, true])(
    'never restarts a discarded walk after its local deletion failed, marker read fails = %s',
    async (failed) => {
        const h = setup({ owner: accountOwner(7) });
        await h.recorder.start();
        await walk(h, 2);
        const uuid = h.recorder.state.trip!.uuid;
        await queueDiscard(h.store, accountOwner(7), uuid);
        vi.spyOn(h.store, 'deleteTrip').mockRejectedValueOnce(new Error('busy'));
        await h.recorder.discardWalk();
        expect(await h.store.trip(uuid)).toMatchObject({ running: true });
        if (failed) {
            const read = h.store.meta.bind(h.store);
            h.store.meta = async <T>(key: string) => {
                if (key === 'discards:a7') throw new Error('busy');
                return read<T>(key);
            };
        }
        const recovered = h.again();
        expect(await recovered.recover()).toBe('none');
        expect(h.watching()).toBe(0);
        expect(h.lock.held).toBe(false);
        if (failed) expect(recovered.state.error).toBe('storage');
        else expect(await h.store.trip(uuid)).toBeUndefined();
    },
);

it.each(['continue', 'recover', 'pause'] as const)(
    'preserves a durable fix after a metadata failure and %s',
    async (action) => {
        const h = setup({ owner: accountOwner(7) });
        await h.recorder.start();
        const uuid = h.recorder.state.trip!.uuid;
        await h.feed(fixAt(0, 0));
        vi.spyOn(h.store, 'updateTrip').mockRejectedValueOnce(new Error('busy'));
        await h.feed(fixAt(5, 7));
        let active = h.recorder;
        if (action === 'recover') {
            h.closePage();
            active = h.again();
            await active.recover();
        } else if (action === 'pause') {
            await active.pause();
            await active.continue();
        }
        await h.feed(fixAt(10, 14), active);
        expect((await h.store.fixes(uuid)).map((fix) => fix.n)).toEqual([0, 1, 2]);
        expect((await h.store.queueRange(uuid, 0, 4)).map((fix) => fix.n)).toEqual([0, 1, 2]);
        await active.lockWalk();
        expect(await h.store.trip(uuid)).toMatchObject({ nextN: 3, running: false });
    },
);

it('does not recover an obsolete running record after another tab committed its deletion', async () => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    await walk(h, 2);
    h.closePage();
    const list = h.store.trips.bind(h.store);
    h.store.trips = async (owner) => {
        const found = await list(owner);
        await h.store.deleteTrip(found[0]!.uuid);
        return found;
    };
    expect(await h.again().recover()).toBe('none');
    expect(h.lock.held).toBe(false);
    expect(h.watching()).toBe(0);
});

it('releases the recording lock without GPS if repairing a lagging summary fails again', async () => {
    const h = setup({ owner: accountOwner(7) });
    await h.recorder.start();
    vi.spyOn(h.store, 'updateTrip').mockRejectedValue(new Error('busy'));
    await walk(h, 2);
    h.closePage();
    const other = h.again();
    expect(await other.recover()).toBe('none');
    expect(other.state.error).toBe('storage');
    expect(h.lock.held).toBe(false);
    expect(h.watching()).toBe(0);
});
