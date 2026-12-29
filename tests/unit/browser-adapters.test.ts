// The thin layer over the browser's own APIs (position, wake lock, tab lock): what a reading becomes, what an error means,
// and that one `watchPosition` serves everyone who wants the position. The browsers' real behaviour is exercised by
// `tests/browser/record.spec.ts` with a scripted geolocation; here the APIs are stand-ins.
import { describe, expect, it } from 'vite-plus/test';
import {
    fixFrom,
    createSharedGeo,
    createSyncLock,
    createWakeLock,
    createTabLock,
} from '../../resources/js/record/browser';
import type { GeoFix } from '../../resources/js/record/types';

const position = (coords: Partial<GeolocationCoordinates>, timestamp = 1_000) =>
    ({
        coords: {
            latitude: 60.1,
            longitude: 10.2,
            accuracy: 6,
            altitude: null,
            altitudeAccuracy: null,
            heading: null,
            speed: null,
            ...coords,
        },
        timestamp,
    }) as GeolocationPosition;

describe('a reading', () => {
    it('becomes the contract’s fix: time, place and what the device gave', () => {
        expect(fixFrom(position({ altitude: 803.5, altitudeAccuracy: 9, heading: 91, speed: 1.3 }, 5_000))).toEqual({
            t: 5_000,
            lat: 60.1,
            lon: 10.2,
            h_acc: 6,
            ele: 803.5,
            v_acc: 9,
            bearing: 91,
            speed: 1.3,
        });
    });

    it('leaves out what the device did not give: null and NaN are no value', () => {
        expect(fixFrom(position({ heading: NaN, speed: null, altitude: null }))).toEqual({
            t: 1_000,
            lat: 60.1,
            lon: 10.2,
            h_acc: 6,
        });
    });

    it('keeps a heading of 0 (north) and a speed of 0 (standing), which are values', () => {
        expect(fixFrom(position({ heading: 0, speed: 0 }))).toMatchObject({ bearing: 0, speed: 0 });
    });
});

/** A geolocation that records its watches and lets the test deliver readings and errors. */
function fakeGeolocation() {
    const watchers = new Map<
        number,
        { ok: PositionCallback; fail: PositionErrorCallback; options?: PositionOptions }
    >();
    let next = 1;
    return {
        watchers,
        api: {
            watchPosition(ok: PositionCallback, fail: PositionErrorCallback, options?: PositionOptions) {
                watchers.set(next, { ok, fail, options });
                return next++;
            },
            clearWatch: (id: number) => void watchers.delete(id),
        } as unknown as Geolocation,
        deliver: (reading: GeolocationPosition) => watchers.forEach((watcher) => watcher.ok(reading)),
        fail: (code: number) => watchers.forEach((watcher) => watcher.fail({ code } as GeolocationPositionError)),
    };
}

describe('the one watch the page shares', () => {
    it('requests a new fix when recording joins a stationary map, without replaying the dot', () => {
        const geo = fakeGeolocation();
        const requests: PositionCallback[] = [];
        geo.api.getCurrentPosition = (ok, _fail, options) => {
            expect(options).toEqual({ enableHighAccuracy: true, maximumAge: 0, timeout: 30_000 });
            requests.push(ok);
        };
        const shared = createSharedGeo({ geolocation: geo.api });
        const readings: GeoFix[] = [];
        shared.watch(
            () => {},
            () => {},
        );
        geo.deliver(position({}, 900));
        expect(requests).toHaveLength(0);
        shared.watch(
            (fix) => readings.push(fix),
            () => {},
            'recorder',
        );
        expect(readings).toEqual([]);
        expect(requests).toHaveLength(1);
        requests[0]!(position({}, 1_500));
        expect(readings).toEqual([fixFrom(position({}, 1_500))]);
        expect(geo.watchers.size).toBe(1);
    });

    it('ignores a late one-shot after Pause or after a newer watch reading', () => {
        const geo = fakeGeolocation();
        const requests: PositionCallback[] = [];
        geo.api.getCurrentPosition = (ok) => void requests.push(ok);
        const shared = createSharedGeo({ geolocation: geo.api });
        const readings: number[] = [];
        const record = () =>
            shared.watch(
                (fix) => readings.push(fix.t),
                () => {},
                'recorder',
            );
        shared.watch(
            () => {},
            () => {},
        );
        geo.deliver(position({}, 900));
        const pause = record();
        pause();
        record();
        requests[0]!(position({}, 1_200));
        geo.deliver(position({}, 1_600));
        requests[1]!(position({}, 1_500));
        expect(readings).toEqual([1_600]);
    });

    it('keeps watching after a one-shot timeout but retires the watch on permission denial', () => {
        const geo = fakeGeolocation();
        const failures: PositionErrorCallback[] = [];
        geo.api.getCurrentPosition = (_, fail) => void failures.push(fail!);
        const shared = createSharedGeo({ geolocation: geo.api });
        const errors: string[] = [];
        const record = () =>
            shared.watch(
                () => {},
                (code) => errors.push(code),
                'recorder',
            );
        const pause = record();
        shared.watch(
            () => {},
            () => {},
        );
        expect(failures).toHaveLength(0);
        geo.deliver(position({}));
        pause();
        const stop = record();
        failures[0]!({ code: 3 } as GeolocationPositionError);
        expect(geo.watchers.size).toBe(1);
        expect(errors).toEqual([]);
        stop();
        record();
        failures[1]!({ code: 1 } as GeolocationPositionError);
        expect(errors).toEqual(['denied']);
        expect(geo.watchers.size).toBe(0);
    });

    it('keeps the native capture time across recordings while the map remains subscribed', () => {
        const geo = fakeGeolocation();
        const shared = createSharedGeo({ geolocation: geo.api });
        const readings: number[] = [];
        shared.watch(
            () => {},
            () => {},
        );
        const watch = geo.watchers.get(1)!;
        const first = shared.watch(
            () => {},
            () => {},
        );
        first();
        shared.watch(
            (fix) => readings.push(fix.t),
            () => {},
        );
        expect(geo.watchers.get(1)).toBe(watch);
        watch.ok(position({}, 900));
        watch.ok(position({}, 1000));
        expect(readings).toEqual([900, 1000]);
    });

    it('ignores readings and denials from a retired native watch after another viewer starts one', () => {
        const geo = fakeGeolocation();
        const shared = createSharedGeo({ geolocation: geo.api });
        const stop = shared.watch(
            () => {},
            () => {},
        );
        const old = geo.watchers.get(1)!;
        stop();
        const readings: GeoFix[] = [];
        const errors: string[] = [];
        shared.watch(
            (fix) => readings.push(fix),
            (code) => errors.push(code),
        );
        old.ok(position({}));
        old.fail({ code: 1 } as GeolocationPositionError);
        expect(readings).toEqual([]);
        expect(errors).toEqual([]);
        geo.deliver(position({}, 2000));
        expect(readings).toHaveLength(1);
    });

    it('starts with the first listener, serves all of them from one watchPosition, and ends with the last', () => {
        const geo = fakeGeolocation();
        const shared = createSharedGeo({ geolocation: geo.api });
        const a: GeoFix[] = [];
        const b: GeoFix[] = [];

        const stopA = shared.watch(
            (fix) => a.push(fix),
            () => {},
        );
        expect(geo.watchers.size).toBe(1);
        const stopB = shared.watch(
            (fix) => b.push(fix),
            () => {},
        );
        expect(geo.watchers.size).toBe(1);

        geo.deliver(position({}, 2_000));
        expect(a).toHaveLength(1);
        expect(b).toHaveLength(1);

        stopA();
        geo.deliver(position({}, 3_000));
        expect(a).toHaveLength(1);
        expect(b).toHaveLength(2);

        stopB();
        expect(geo.watchers.size).toBe(0);
    });

    it('asks for the best position, never an old one, and waits as long as a walk may need', () => {
        const geo = fakeGeolocation();
        createSharedGeo({ geolocation: geo.api }).watch(
            () => {},
            () => {},
        );
        const { options } = [...geo.watchers.values()][0]!;
        expect(options).toMatchObject({ enableHighAccuracy: true, maximumAge: 0 });
        expect(options!.timeout).toBeGreaterThanOrEqual(20_000);
    });

    it('tells a refusal from a position that is only unavailable for now', () => {
        const geo = fakeGeolocation();
        const shared = createSharedGeo({ geolocation: geo.api });
        const errors: string[] = [];
        shared.watch(
            () => {},
            (code) => errors.push(code),
        );

        geo.fail(2); // POSITION_UNAVAILABLE
        geo.fail(3); // TIMEOUT
        geo.fail(1); // PERMISSION_DENIED, last: it ends the browser's watch, which then cannot say anything more
        expect(errors).toEqual(['unavailable', 'unavailable', 'denied']);
    });

    it('starts the watch again for a listener that comes after all had left', () => {
        const geo = fakeGeolocation();
        const shared = createSharedGeo({ geolocation: geo.api });
        shared.watch(
            () => {},
            () => {},
        )();
        expect(geo.watchers.size).toBe(0);
        shared.watch(
            () => {},
            () => {},
        );
        expect(geo.watchers.size).toBe(1);
    });

    it('asks the browser again after a refusal: the dead watch is cleared, and the next listener gets a new one (R13: Continue)', () => {
        const geo = fakeGeolocation();
        const shared = createSharedGeo({ geolocation: geo.api });
        const dot: GeoFix[] = [];
        const dotErrors: string[] = [];
        // The position dot's own listener stays through the whole refusal; the recorder's comes and goes.
        shared.watch(
            (fix) => dot.push(fix),
            (code) => dotErrors.push(code),
        );
        const stopRecorder = shared.watch(
            () => {},
            () => {},
        );
        const first = [...geo.watchers.keys()];
        expect(first).toHaveLength(1);

        geo.fail(1);
        stopRecorder();
        expect(dotErrors).toEqual(['denied']);
        // A watch the browser ended with PERMISSION_DENIED does not come back by itself: it is cleared.
        expect(geo.watchers.size).toBe(0);

        // Continue asks again: a new watchPosition, which the dot's listener is served by too.
        const recorded: GeoFix[] = [];
        shared.watch(
            (fix) => recorded.push(fix),
            () => {},
        );
        expect(geo.watchers.size).toBe(1);
        expect([...geo.watchers.keys()]).not.toEqual(first);
        geo.deliver(position({}, 9_000));
        expect(recorded).toHaveLength(1);
        expect(dot).toHaveLength(1);
    });

    it('does not end the watch for a position that is only unavailable or slow', () => {
        const geo = fakeGeolocation();
        const shared = createSharedGeo({ geolocation: geo.api });
        shared.watch(
            () => {},
            () => {},
        );
        geo.fail(2);
        geo.fail(3);
        expect(geo.watchers.size).toBe(1);
    });

    it('says a browser with no geolocation has no position: an error at once', () => {
        const shared = createSharedGeo({ geolocation: undefined });
        const errors: string[] = [];
        shared.watch(
            () => {},
            (code) => errors.push(code),
        );
        expect(errors).toEqual(['unavailable']);
    });

    it('reads the permission without asking, and calls what it cannot tell "prompt"', async () => {
        const geo = fakeGeolocation();
        const query = (state: string) =>
            ({ query: async () => ({ state, addEventListener() {} }) }) as unknown as Permissions;
        expect(await createSharedGeo({ geolocation: geo.api, permissions: query('granted') }).permission()).toBe(
            'granted',
        );
        expect(await createSharedGeo({ geolocation: geo.api, permissions: query('denied') }).permission()).toBe(
            'denied',
        );
        expect(await createSharedGeo({ geolocation: geo.api, permissions: query('prompt') }).permission()).toBe(
            'prompt',
        );
        expect(await createSharedGeo({ geolocation: geo.api, permissions: undefined }).permission()).toBe('prompt');
        const broken = {
            query: async () => Promise.reject(new TypeError('no such permission')),
        } as unknown as Permissions;
        expect(await createSharedGeo({ geolocation: geo.api, permissions: broken }).permission()).toBe('prompt');
    });
});

describe('the screen wake lock', () => {
    function fakeWake() {
        const held: Array<{ released: boolean; release(): Promise<void> }> = [];
        return {
            held,
            api: {
                request: async () => {
                    const lock = {
                        released: false,
                        release: async () => void (lock.released = true),
                        addEventListener() {},
                    };
                    held.push(lock);
                    return lock;
                },
            } as unknown as WakeLock,
        };
    }

    it('is taken, and given back', async () => {
        const wake = fakeWake();
        const lock = createWakeLock({ wakeLock: wake.api });
        await lock.acquire();
        expect(wake.held).toHaveLength(1);
        lock.release();
        expect(wake.held[0]!.released).toBe(true);
    });

    it('is not an error when the browser has none, or refuses it', async () => {
        await expect(createWakeLock({ wakeLock: undefined }).acquire()).resolves.toBeUndefined();
        const refusing = {
            request: async () => Promise.reject(new DOMException('no', 'NotAllowedError')),
        } as unknown as WakeLock;
        await expect(createWakeLock({ wakeLock: refusing }).acquire()).resolves.toBeUndefined();
    });
});

describe('the lock that keeps two tabs from recording one walk', () => {
    function fakeLocks() {
        const held = new Set<string>();
        return {
            held,
            api: {
                request: (
                    name: string,
                    options: { ifAvailable: boolean },
                    callback: (lock: object | null) => Promise<void>,
                ) => {
                    if (held.has(name)) return callback(null);
                    held.add(name);
                    return callback({}).finally(() => held.delete(name));
                },
                query: async () => ({ held: [...held].map((name) => ({ name })), pending: [] }),
            } as unknown as LockManager,
        };
    }

    it('is given to the first tab and refused to the second, until the first lets go', async () => {
        const locks = fakeLocks();
        const first = createTabLock({ locks: locks.api });
        const second = createTabLock({ locks: locks.api });

        expect(await first.acquire()).toBe(true);
        expect(await second.acquire()).toBe(false);
        first.release();
        await Promise.resolve();
        expect(await second.acquire()).toBe(true);
        second.release();
    });

    it('says whether any tab holds it, without taking it', async () => {
        const locks = fakeLocks();
        const [first, second] = [createTabLock({ locks: locks.api }), createTabLock({ locks: locks.api })];

        expect(await second.held()).toBe(false);
        await first.acquire();
        expect(await second.held()).toBe(true);
        expect(await first.held()).toBe(true);
        first.release();
        await Promise.resolve();
        expect(await second.held()).toBe(false);
    });

    it('is always given by a browser with no locks: one tab at a time cannot be told there', async () => {
        expect(await createTabLock({ locks: undefined }).acquire()).toBe(true);
        expect(await createTabLock({ locks: undefined }).held()).toBe(false);
    });
});

describe('the lock that keeps two tabs from sending at once', () => {
    /** A lock manager that grants one holder at a time and says "not available" to `ifAvailable` while it is held. */
    function manager() {
        let tail: Promise<void> = Promise.resolve();
        let holders = 0;
        const names: string[] = [];
        const api = {
            request: (name: string, options: { ifAvailable?: boolean }, callback: (lock: object | null) => unknown) => {
                names.push(name);
                if (options.ifAvailable && holders > 0) return Promise.resolve(callback(null));
                holders++;
                const before = tail;
                let done!: () => void;
                tail = new Promise<void>((resolve) => (done = resolve));
                return before.then(() => callback({})).finally(() => (holders--, done()));
            },
        } as unknown as LockManager;
        return { api, names };
    }

    it('does its work under one lock of the browser and gives what the work gave', async () => {
        const locks = manager();
        const lock = createSyncLock({ locks: locks.api });

        expect(await lock.run(async () => 'sent', { wait: true })).toBe('sent');
        expect(locks.names).toEqual(['turlink-sync']);
    });

    it('is skipped, with nothing done, when another tab holds it and this one need not wait', async () => {
        const locks = manager();
        const lock = createSyncLock({ locks: locks.api });
        let finish!: () => void;
        const other = lock.run(() => new Promise<string>((resolve) => (finish = () => resolve('first'))), {
            wait: true,
        });
        await Promise.resolve();
        let worked = false;

        const skipped = await lock.run(async () => ((worked = true), 'second'), { wait: false });

        expect(skipped).toBeUndefined();
        expect(worked).toBe(false);
        finish();
        expect(await other).toBe('first');
    });

    it('waits its turn when it must (a logout sends everything), and runs after the first', async () => {
        const locks = manager();
        const lock = createSyncLock({ locks: locks.api });
        const order: string[] = [];
        let finish!: () => void;
        const first = lock.run(
            () => new Promise<void>((resolve) => (finish = () => (order.push('first'), resolve()))),
            { wait: true },
        );
        await Promise.resolve();
        const second = lock.run(async () => void order.push('second'), { wait: true });
        finish();
        await Promise.all([first, second]);

        expect(order).toEqual(['first', 'second']);
    });

    it('just does the work in a browser with no locks: one tab at a time is then the page’s own rule', async () => {
        const lock = createSyncLock({ locks: undefined });
        expect(await lock.run(async () => 'sent', { wait: false })).toBe('sent');
    });
});
