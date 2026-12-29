// The recorder's three conversations with the browser itself, kept thin so that everything with a decision in it is
// somewhere a test can reach without one:
//
//   * the position: ONE `watchPosition` shared by the position dot and the recorder, started by the first who wants it and
//     ended with the last. A recorder joining after a reading asks for a fresh one (`createSharedGeo`);
//   * the screen wake lock, taken while recording and taken again when the page is shown after being hidden, which is when
//     the browser drops it (`createWakeLock`);
//   * a Web Lock that lets one tab of this browser record at a time (`createTabLock`), and another that lets one send at a
//     time (`createSyncLock`).
//
// What each makes of what the browser says is tested in `tests/unit/browser-adapters.test.ts`; the browsers' own behaviour
// by the Playwright recording spec.
import type { SharedGeo } from './controller';
import type { SyncLock } from './sync';
import { editPrivacy, PRIVACY_LOCK } from './dispatch';
import type { GeoFix } from './types';

/** A reading as the contract's fix: only what the device gave (`null` and `NaN` are not values). */
export function fixFrom(position: GeolocationPosition): GeoFix {
    const { latitude, longitude, accuracy, altitude, altitudeAccuracy, heading, speed } = position.coords;
    const fix: GeoFix = { t: position.timestamp, lat: latitude, lon: longitude };
    const given = (value: number | null): value is number => value !== null && Number.isFinite(value);
    if (given(accuracy)) fix.h_acc = accuracy;
    if (given(altitude)) fix.ele = altitude;
    if (given(altitudeAccuracy)) fix.v_acc = altitudeAccuracy;
    if (given(heading)) fix.bearing = heading;
    if (given(speed)) fix.speed = speed;
    return fix;
}

/** The longest the browser may wait for a reading before it calls it a timeout: a walk may be a long way from a sky. */
const positionOptions = { enableHighAccuracy: true, maximumAge: 0, timeout: 30_000 };

export function createSharedGeo({
    geolocation = typeof navigator === 'undefined' ? undefined : navigator.geolocation,
    permissions = typeof navigator === 'undefined' ? undefined : navigator.permissions,
}: { geolocation?: Geolocation; permissions?: Permissions } = {}): SharedGeo {
    const listeners = new Set<{ fix(fix: GeoFix): void; error(code: 'denied' | 'unavailable'): void }>();
    let id: number | null = null;
    let lastReading: number | undefined;

    // Browsers can deliver callbacks from a cleared watch after a new viewer has subscribed.
    let generation = 0;
    function stop() {
        if (id === null) return;
        generation++;
        geolocation!.clearWatch(id);
        id = null;
        lastReading = undefined;
    }

    /** A denial retires the entire watch. Continue must be able to ask for permission again. */
    function denied() {
        stop();
        [...listeners].forEach((listener) => listener.error('denied'));
    }

    function start() {
        const active = generation;
        id = geolocation!.watchPosition(
            (position) => {
                if (active !== generation) return;
                const fix = fixFrom(position);
                lastReading = fix.t;
                listeners.forEach((listener) => listener.fix(fix));
            },
            (error) => {
                if (active !== generation) return;
                // 1 is PERMISSION_DENIED; a missing position (2) or a slow one (3) may pass.
                if (error.code === 1) denied();
                else [...listeners].forEach((listener) => listener.error('unavailable'));
            },
            positionOptions,
        );
    }

    return {
        watch(onFix, onError, source) {
            if (!geolocation) {
                onError('unavailable');
                return () => {};
            }
            const listener = { fix: onFix, error: onError };
            listeners.add(listener);
            if (id === null) start();
            else if (source === 'recorder' && lastReading !== undefined) {
                // A stationary watch may stay silent after the map got its dot. Never reuse that old position.
                const active = generation;
                const current = () => active === generation && listeners.has(listener);
                geolocation.getCurrentPosition(
                    (position) => {
                        if (current() && position.timestamp > lastReading!) onFix(fixFrom(position));
                    },
                    (error) => {
                        // A slow one-shot must not interrupt the continuing watch.
                        if (current() && error.code === 1) denied();
                    },
                    positionOptions,
                );
            }
            return () => {
                listeners.delete(listener);
                if (listeners.size === 0) stop();
            };
        },
        async permission() {
            try {
                const status = await permissions?.query({ name: 'geolocation' });
                return status?.state === 'granted' || status?.state === 'denied' ? status.state : 'prompt';
            } catch {
                // A browser that does not know the permission by this name: it will ask when it is needed.
                return 'prompt';
            }
        },
    };
}

export function createWakeLock({
    wakeLock = typeof navigator === 'undefined' ? undefined : navigator.wakeLock,
}: { wakeLock?: WakeLock } = {}): { acquire(): Promise<void>; release(): void } {
    let sentinel: WakeLockSentinel | null = null;
    let wanted = false;

    async function take() {
        try {
            sentinel = (await wakeLock?.request('screen')) ?? null;
        } catch {
            // Refused (low battery, a policy): the walk records all the same, the screen may go dark.
            sentinel = null;
        }
    }
    // The browser drops the lock when the page is hidden; a page that is shown again takes it back while it is wanted.
    const back = () => {
        if (wanted && document.visibilityState === 'visible') void take();
    };

    return {
        async acquire() {
            wanted = true;
            document.addEventListener('visibilitychange', back);
            await take();
        },
        release() {
            wanted = false;
            document.removeEventListener('visibilitychange', back);
            void sentinel?.release().catch(() => {});
            sentinel = null;
        },
    };
}

// A fresh name for every decision. A stolen callback can still run, but
// the old shared lock can never stand for another explicit confirmation.
const liveName = (uuid?: string, authority?: string) => 'turlink-live-' + (uuid ? uuid + ':' + (authority ?? '') : '');

/** Cancel even a first confirmation waiting for sync, without writing device storage. */
export async function revokeLive(uuid?: string, authority?: string) {
    try {
        const locks = navigator.locks;
        if (!locks) return;
        const prefix = liveName(uuid, authority);
        const { held, pending } = await locks.query();
        await Promise.all(
            [...(held ?? []), ...(pending ?? [])]
                .filter((lock) => lock.mode === 'shared' && lock.name?.startsWith(prefix))
                .map((lock) => locks.request(lock.name!, { steal: true }, () => {})),
        );
    } catch {
        // A browser without lock inspection cannot establish publication authority.
    }
}

/** The Web Lock that one tab at a time sends under: one per browser profile and origin. */
const SYNC_LOCK = 'turlink-sync';

const UPLOADER = 'turlink-uploader';
const UPLOAD_PERMIT = 'turlink-upload-permit';
const UPLOAD_EDIT = 'turlink-upload-edit';
const UPLOAD_WAKE = 'turlink-upload-wake';

// A surviving document's presence without a permit fences even a newly opened
// tab. A storage event alone could be missed while this document is suspended.
let registered: Promise<boolean> | undefined;
let editNumber = 0;
let client: string | undefined;
let permit: (() => void) | undefined;
const liveGrants = new Set<string>();

const holders = async () => (await navigator.locks.query()).held ?? [];
const steal = (name: string) => navigator.locks.request(name, { steal: true }, () => {});
const hasPermit = (lock: LockInfo) => lock.name === UPLOAD_PERMIT && lock.mode === 'shared';

/** Keep the shared lock until the document closes or an explicit choice steals it. */
function hold(name: string, stolen?: () => void) {
    return new Promise<() => void>((resolve, reject) => {
        let release: (() => void) | undefined;
        void navigator.locks
            .request(name, { mode: 'shared' }, () => {
                return new Promise<void>((done) => {
                    release = () => {
                        if (permit === release) permit = undefined;
                        done();
                    };
                    if (name === UPLOAD_PERMIT) permit = release;
                    resolve(release);
                });
            })
            .catch((error) => {
                release?.();
                if (release) stolen?.();
                else reject(error);
            });
    });
}

// An intervening Never can steal permission while this document is joining.
// Require the donor again before releasing the short privacy lock.
async function adopt() {
    const permits = (await holders()).filter(hasPermit);
    if (!permits.length) return;
    if (!permits.some((lock) => lock.clientId === client)) {
        const release = await hold(UPLOAD_PERMIT);
        const latest = await holders().catch(() => []);
        if (!latest.some((lock) => hasPermit(lock) && lock.clientId === permits[0]!.clientId)) return release();
    }
    // Live can replace After while a peer already holds an ordinary upload permit.
    window.dispatchEvent(new Event('turlink-upload-restored'));
}

function listenForRecovery(): Promise<() => void> {
    return hold(UPLOAD_WAKE, () => {
        void listenForRecovery().catch(() => {});
        void editPrivacy(adopt).catch(() => {});
    });
}

async function registerUploader() {
    const held = await holders();
    client = held.find((lock) => lock.name === PRIVACY_LOCK)?.clientId;
    if (!client) return false;
    await hold(UPLOADER);
    await listenForRecovery();
    if (!held.some((lock) => lock.name === UPLOADER)) await hold(UPLOAD_PERMIT);
    else await adopt();
    return true;
}

/** Wait briefly for active peers to take their own permits. Suspended tabs may miss this handoff. */
async function handoff() {
    await steal(UPLOAD_WAKE);
    for (let attempt = 0; attempt < 20; attempt++) {
        // A permit is provisional until adopt has rechecked its donor under the privacy lock.
        const ready = await navigator.locks.request(PRIVACY_LOCK, { ifAvailable: true }, async (lock) => {
            if (!lock) return false;
            const held = await holders();
            const permitted = new Set(held.filter(hasPermit).map((entry) => entry.clientId));
            return (
                !permitted.has(client) ||
                held.every((entry) => entry.name !== UPLOADER || permitted.has(entry.clientId))
            );
        });
        if (ready) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

/** Revoke immediately, even if the settings document closes while its write is queued.
 * Only the most recent durable choice can authorize a new shared permit. */
export async function uploadDecision(restrict: boolean, durable: boolean, save: () => Promise<void>) {
    if (!navigator.locks) return save();
    const number = ++editNumber;
    const current = async () =>
        (await holders()).some((lock) => lock.name === UPLOAD_EDIT && lock.clientId === client) &&
        number === editNumber;
    const revoked = restrict ? steal(UPLOAD_PERMIT) : undefined;
    await navigator.locks.request(UPLOAD_EDIT, { steal: true }, async () => {
        await revoked;
        const restored = await editPrivacy(async () => {
            if (!(await current())) return false;
            await save();
            if (!durable || !(await current())) return false;
            if ((await holders()).some((lock) => hasPermit(lock) && lock.clientId === client)) return true;
            const release = await hold(UPLOAD_PERMIT);
            if (await current().catch(() => false)) return true;
            release();
            return false;
        });
        if (restored) await handoff();
    });
}

/** Verify the current permit even when a stolen callback has yet to run. */
export async function uploadsAllowed() {
    if (!registered) return true;
    try {
        return (await registered) && (await holders()).some((lock) => hasPermit(lock) && lock.clientId === client);
    } catch {
        return false;
    }
}

/** Synchronous check for a theft delivered during the final IndexedDB read. */
export const stillPermitted = (uuid?: string, authority?: string) =>
    !registered || (!!permit && (!uuid || liveGrants.has(liveName(uuid, authority))));

/**
 * The lock of the upload across the tabs of this browser (`sync.ts`, `SyncLock`): two tabs that are told the same thing by the
 * server must not both act on it. A round that need not wait is skipped when another tab holds the lock (it is sending); one that
 * must (the logout's) waits its turn. A browser with no Web Locks (the page's own `running` still keeps one round at a time
 * here) just does the work.
 */
export function createSyncLock({
    locks = typeof navigator === 'undefined' ? undefined : navigator.locks,
}: { locks?: LockManager } = {}): SyncLock {
    if (locks && locks === navigator.locks) registered ??= editPrivacy(registerUploader).catch(() => false);
    return {
        localOnly: !locks,
        reserve(uuid, authority) {
            // Start immediately, before joining the sync queue. The document
            // retains this lock until cancellation or the end of its lifetime.
            const name = liveName(uuid, authority);
            let release: (() => void) | undefined;
            void locks
                ?.request(name, { mode: 'shared', ifAvailable: true }, (lock) => {
                    if (!lock) return;
                    liveGrants.add(name);
                    return new Promise<void>((resolve) => (release = resolve));
                })
                .catch(() => {
                    liveGrants.delete(name);
                    release?.();
                });
        },
        async holder(uuid, authority) {
            if (!locks || !authority) return;
            const { held } = await locks.query().catch(() => ({ held: [] }));
            const client = held?.find(
                (lock) => lock.name === liveName(uuid, authority) && lock.mode === 'shared',
            )?.clientId;
            if (!client || !held?.some((lock) => lock.name === TAB_LOCK && lock.clientId === client)) return;
            return held.some((lock) => lock.name === SYNC_LOCK && lock.clientId === client) ? 'local' : 'other';
        },
        async run<T>(work: () => Promise<T>, { wait }: { wait: boolean }): Promise<T | undefined> {
            if (!locks) return work();
            return locks.request(SYNC_LOCK, wait ? {} : { ifAvailable: true }, async (lock) =>
                lock ? await work() : undefined,
            );
        },
    };
}

/** The Web Lock's name: one per browser profile and origin. */
const TAB_LOCK = 'turlink-recording';

export function createTabLock({
    locks = typeof navigator === 'undefined' ? undefined : navigator.locks,
}: { locks?: LockManager } = {}): { acquire(): Promise<boolean>; release(): void; held(): Promise<boolean> } {
    let letGo: (() => void) | null = null;

    return {
        acquire() {
            if (!locks) return Promise.resolve(true);
            return new Promise<boolean>((resolve) => {
                // `ifAvailable`: another tab holding it is an answer now, not a wait. The lock is held until `release`.
                void locks.request(TAB_LOCK, { ifAvailable: true }, (lock) => {
                    if (!lock) {
                        resolve(false);
                        return undefined;
                    }
                    resolve(true);
                    return new Promise<void>((done) => (letGo = done));
                });
            });
        },
        release() {
            letGo?.();
            letGo = null;
        },
        async held() {
            const all = await locks?.query();
            return !!all?.held?.some((lock) => lock.name === TAB_LOCK);
        },
    };
}
