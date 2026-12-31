// What the map screen's component tests share: a controller over an in-memory store with the browser's side stood in for
// (a position that the test feeds, a download that is written down, a navigation that is recorded), and the live map faked
// so that no WebGL is needed. The real thing, in a real browser with a real IndexedDB, is `tests/browser/record.spec.ts`.
import { createController, type ControllerDeps } from '../../resources/js/record/controller';
import type { Discovered } from '../../resources/js/record/account';
import type { RecordCore } from '../../resources/js/record/core';
import { memoryStore } from '../../resources/js/record/store';
import type { Reply } from '../../resources/js/record/sync';
import { DEFAULT_SETTINGS, GUEST, accountOwner, type GeoFix, type Settings } from '../../resources/js/record/types';
import { watchShare } from '../../resources/js/trips/share-watch';
import { browseNothing, followsNothing, friendsNothing, sharesNothing } from '../unit/browse-fakes';
import { T0, fakeChoices, fakeServer, haversine, memoryUnsent, nbText } from '../unit/record-support';

export const GUEST_PAGE: Discovered = { kind: 'guest', owner: GUEST };

/** A signed-in account with `badge` things waiting for it (friend requests plus shared trips). */
export function accountWith(badge: number): Discovered {
    return {
        kind: 'account',
        owner: accountOwner(7),
        me: {
            user: { id: 7, name: 'Kari', username: 'kari', email: 'kari@example.test' },
            settings: { share_hide_ends_m: 200, share_gpx: true, accept_friend_requests: true },
            badges: { friend_requests: badge - Math.floor(badge / 2), shared_trips: Math.floor(badge / 2) },
            server_time: '2026-12-18T10:00:00.000Z',
        },
    };
}

type Follows = Pick<RecordCore, 'follow' | 'distanceToLine'> & Partial<RecordCore>;

export function setupMap({
    discovered = GUEST_PAGE,
    settings = {} as Partial<Settings>,
    permission = 'granted' as 'granted' | 'denied' | 'prompt',
    /** What the core does for following and for the distance to a line, when a test needs more than "nothing". */
    follows = followsNothing as Follows | (() => Follows),
    /** Who the server says this is, when the page asks again. */
    rediscover = undefined as ControllerDeps['rediscover'],
} = {}) {
    const store = memoryStore();
    const server = fakeServer();
    let now = T0;
    // The shared position serves everyone who watches it (the dot and the recorder), as the browser's one watch does.
    const listeners = new Set<{ fix(fix: GeoFix): void; error(code: 'denied' | 'unavailable'): void }>();
    const log = {
        navigated: [] as string[],
        downloads: [] as Array<{ name: string; text: string }>,
        saved: [] as Settings[],
        logouts: 0,
    };
    let uuids = 0;
    const unsent = memoryUnsent();
    const chosen = fakeChoices();
    const api = {
        put: (...args: Parameters<typeof server.api.put>) => server.api.put(...args),
        points: (...args: Parameters<typeof server.api.points>) => server.api.points(...args),
        end: (...args: Parameters<typeof server.api.end>) => server.api.end(...args),
        deletePoints: (...args: Parameters<typeof server.api.deletePoints>) => server.api.deletePoints(...args),
        deleteTrip: (...args: Parameters<typeof server.api.deleteTrip>) => server.api.deleteTrip(...args),
        me: async (): Promise<Reply> => ({ status: 200 }),
        list: async (): Promise<Reply> => ({ status: 200, body: { trips: [], full: true, server_time: 'T' } }),
        seqTrack: async (_uuid: string): Promise<Reply> => ({ status: 404 }),
        trimTrack: async (): Promise<Reply> => ({ status: 404 }),
        trim: async (): Promise<Reply> => ({ status: 404 }),
        saveMapChoices: (choices: Record<string, unknown>) => chosen.save(choices),
        logout: async (): Promise<Reply> => (log.logouts++, { status: 204 }),
        routes: async (): Promise<Reply> => ({ status: 200, body: { routes: [] } }),
        ...browseNothing,
        ...sharesNothing,
        ...friendsNothing,
    };
    const wakes: Array<() => void> = [];
    const deps: ControllerDeps = {
        store,
        api,
        discovered,
        rediscover,
        t: nbText,
        core: async () => ({
            ...followsNothing,
            // A function makes a new one for each instance of the module.
            ...(typeof follows === 'function' ? follows() : follows),
            distance: haversine,
            ascent: () => null,
            // A stand-in that smooths nothing: the heights as they are.
            smoothHeights: (segments) => segments.map((segment) => segment.map((height) => height ?? null)),
            gpx: (name, fixes) => new TextEncoder().encode(`GPX ${name ?? '-'} ${fixes.length}`),
        }),
        geo: {
            watch(onFix, onError) {
                const listener = { fix: onFix, error: onError };
                listeners.add(listener);
                return () => void listeners.delete(listener);
            },
            permission: async () => permission,
        },
        // The real one: it asks only for a followed link, and a test that follows one answers `fetch`.
        watchShare,
        wake: { acquire: async () => {}, release: () => {} },
        lock: { acquire: async () => true, release: () => {}, held: async () => false },
        now: () => now,
        // Advancing the walk also advances the elapsed time used for upload retries.
        steady: () => now - T0,
        uuid: () => `33333333-3333-4333-8333-${String(++uuids).padStart(12, '0')}`,
        random: () => 0.5,
        settings: { ...DEFAULT_SETTINGS, ...settings },
        saveSettings: (next) => void log.saved.push(next),
        unsentChoices: unsent,
        lang: () => 'nb',
        utcOffsetS: () => 3600,
        // The browser remembers the account the page was given, as `/account/me` would have left it.
        remembered: () => (discovered.owner === GUEST ? null : Number(discovered.owner.slice(1))),
        clearHint: () => {},
        navigate: (path) => void log.navigated.push(path),
        download: (name, bytes) => void log.downloads.push({ name, text: new TextDecoder().decode(bytes) }),
        // A timer that fires when the test says so (`wakes`), or never.
        sleep: () => new Promise<void>((wake) => void wakes.push(wake)),
    };
    return {
        store,
        server,
        chosen,
        log,
        ctl: createController(deps),
        remember: (id: number | null) => void (deps.remembered = () => id),
        /** Someone signed out or in since, in this tab or another (`accountGeneration`). */
        signedAgain: () => void (deps.generation = () => 1),
        /** The account client the controller uses: a test changes what `lines`, `heat`, `trip` and `rename` answer. */
        api,
        clock: (seconds: number) => void (now = T0 + seconds * 1000),
        /** Ends the waits that the page is in, oldest first. */
        wakes,
        /** Whether anyone is watching the position (nobody is until it is first wanted). */
        watching: () => listeners.size > 0,
        /** A reading from the device. */
        fix: (fix: GeoFix) => listeners.forEach((listener) => listener.fix(fix)),
        denied: () => listeners.forEach((listener) => listener.error('denied')),
        unavailable: () => listeners.forEach((listener) => listener.error('unavailable')),
    };
}
