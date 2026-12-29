// The map page's one session: opens the device's store, finds out whose page this is, and joins the controller to the
// browser (the position, the wake lock, the tab lock, downloads, the page's own navigation) and to time (the upload's
// rhythm). Everything with a decision in it is in the modules this joins; what is here is plumbing, and the real
// browser runs it in `tests/browser/record.spec.ts`.
import {
    ACCOUNT_STORAGE_KEYS,
    accountGeneration,
    rememberAccount,
    rememberAccountId,
    rememberedAccountId,
} from '../account';
import { localPreview } from '../mark/access';
import { readPreviewTrip } from '../mark/read';
import { isExpiredGeneration, observeSession } from './observer';
import type { I18n } from '../i18n';
import { createDiscovery, type Discovered } from './account';
import { createAccountApi } from './api';
import { createSharedGeo, createSyncLock, createTabLock, createWakeLock } from './browser';
import { createController, type Controller } from './controller';
import { loadSettings, saveSettings, SETTINGS_KEY, unsentChoices } from './settings';
import { idbStore, memoryStore } from './store';
import { GUEST, accountOwner, type Owner } from './types';
import { loadUpdates } from './update-retry';

/** How often the upload is asked whether anything is due; the upload itself decides by its own cadence (15 s). */
const TICK_MS = 5_000;

/**
 * The `localStorage` key a tab writes to tell the other tabs that the hidden zones changed: the browser then sends them a
 * `storage` event. The value is only a changing number, never a zone: where a zone lies stays in IndexedDB.
 */
const ZONES_SIGNAL = 'turlink-zones-changed';

function announceZones() {
    try {
        localStorage.setItem(ZONES_SIGNAL, `${Date.now()}-${Math.random()}`);
    } catch {
        // No storage: the other tabs are not told, and the upload's last gate still reads the stored zones before every batch.
    }
}

export interface Session {
    controller: Controller;
    /** `memory` when the browser refused IndexedDB: the walk is kept only while the page is open, and the screen says so. */
    storage: 'device' | 'memory';
    /**
     * Resolves when the controller has read the device and `/account/me` has been asked (or given up on for now); rejects when
     * the device could not be read. The screen is up before it: a press of Record is answered when `state.ready` is
     * set, and a slow server never holds the page back.
     */
    started: Promise<void>;
    dispose(): void;
}

/** A file offered for download, through a link that is made, pressed and taken away. */
function download(name: string, bytes: Uint8Array) {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/gpx+xml' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    // After the browser has taken the click.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function openSession({
    lang,
    t,
    navigate,
}: {
    lang: () => string;
    t: I18n['t'];
    /** Goes to a page of the site; `path` is without the language prefix. */
    navigate: (path: string) => void;
}): Promise<Session> {
    let storage: Session['storage'] = 'device';
    const store = await idbStore().catch(() => {
        storage = 'memory';
        const temporary = memoryStore();
        return {
            ...temporary,
            async removeOwner(owner: Owner) {
                // A temporary outage cannot consume the only deletion notice. Discovery retries this
                // owner until both stores clear.
                const results = await Promise.allSettled([
                    temporary.removeOwner(owner),
                    idbStore().then((device) => device.removeOwner(owner)),
                ]);
                for (const result of results) if (result.status === 'rejected') throw result.reason;
            },
        };
    });
    const hint = () => document.documentElement.dataset.account !== undefined;
    /** The controller does not exist yet when the first answer is read; what needs it goes through here. */
    let controller: Controller | null = null;
    const clearExpired = () => rememberAccount(false, 'expired');
    const api = createAccountApi({
        observe: () => (controller ? observeSession(controller) : undefined),
    });
    /** The controller has read the device (a walk left running is picked up): what a deleted account's removal waits for. */
    let initialised: Promise<void> = Promise.resolve();
    const discovery = createDiscovery({
        hint,
        clearHint: () => rememberAccount(false),
        clearExpired,
        isExpiredGeneration,
        remembered: { get: rememberedAccountId, set: rememberAccountId, generation: accountGeneration },
        // A confirmed /me (the share sheet or a retry) still needs a viewer guard. Only discovery may switch accounts.
        api: createAccountApi({ deletionOwner: rememberedAccountId }),
        store,
        // The walk being recorded for a deleted account stops before its data goes: after the device has been read, so that a
        // walk being picked up meanwhile is the one that is stopped (the question itself does not wait for the device).
        beforeRemove: async (owner) => {
            await initialised.catch(() => {});
            controller?.lockDeleted(owner);
            await controller?.recorder.discard(owner);
            unsentChoices.set(owner, {});
        },
        // An answer that came after the page had gone on without it (and after the device was read, as the first answer is).
        onLate: (found) => void initialised.catch(() => {}).then(() => controller?.accountFound(found)),
    });
    // The page does not wait for the server: until `/account/me` answers it is the remembered account's (or a guest's), and
    // nothing is sent. The answer is asked for below, before anything else is sent to the account.
    const remembered = hint() ? rememberedAccountId() : null;
    const provisional: Discovered = hint()
        ? { kind: 'offline', owner: remembered === null ? GUEST : accountOwner(remembered), me: null }
        : { kind: 'guest', owner: GUEST };

    controller = createController({
        store,
        api,
        discovered: provisional,
        rediscover: () => discovery.discover(),
        t,
        // Fetched when a walk or a follow starts, never with the page. `recordCore` asks for the other two itself: they are named
        // here so that the three come at once, and pressing Record waits for one round of the network before the module's own.
        core: () =>
            Promise.all([import('./core'), import('../gpx/core'), import('../gpx/core-url')]).then(([{ recordCore }]) =>
                recordCore(),
            ),
        geo: createSharedGeo(),
        // Loaded when the route of a link is followed, never with the page.
        watchShare: (code, clock, options) =>
            loadUpdates(
                () => true,
                () => import('../trips/followed-link'),
                (link) => link.watchShare(code, clock, options),
            ),
        wake: createWakeLock(),
        lock: createTabLock(),
        syncLock: createSyncLock(),
        now: () => Date.now(),
        uuid: () => crypto.randomUUID(),
        random: () => Math.random(),
        settings: loadSettings(),
        // Storage availability limits dispatch independently of the persisted user preference.
        storedMode: () => loadSettings().upload,
        zonesAvailable: storage === 'device',
        saveSettings,
        unsentChoices,
        lang,
        // `getTimezoneOffset` is minutes behind UTC; the trip's offset is seconds ahead of it.
        utcOffsetS: () => -new Date().getTimezoneOffset() * 60,
        remembered: rememberedAccountId,
        generation: accountGeneration,
        forgetViewer: () => rememberAccountId(null),
        announceZones,
        clearExpired,
        clearHint: () => rememberAccount(false),
        navigate,
        download,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    const live = controller;
    if (import.meta.env.MODE === 'mark-map' && localPreview(location.origin)) {
        const original = api.trip.bind(api);
        api.trip = (uuid, maxPoints, stale) =>
            live.trips.state.shared.some((row) => row.uuid === uuid && row.preview)
                ? readPreviewTrip(live, uuid, stale, maxPoints)
                : original(uuid, maxPoints);
    }
    const viewer = () => (live.state.account.kind === 'account' ? live.state.account.me.user.id : null);
    live.refused = async (message, id, generation) => {
        if (viewer() !== id && !(viewer() === null && isExpiredGeneration(generation))) return;
        const found = await discovery.refused?.(message, generation, id).catch(() => null);
        if (
            found === null &&
            (viewer() === id || viewer() === null) &&
            rememberedAccountId() === null &&
            accountGeneration() === generation + 1
        ) {
            // A failed store cleanup stays queued in discovery. Keep the old viewer locked out while retrying.
            await live.accountMismatch();
            return;
        }
        // Clearing the hint advances the generation once. A further change belongs to another login.
        if (
            found &&
            found.kind !== 'offline' &&
            (viewer() === id || viewer() === null) &&
            rememberedAccountId() === null &&
            accountGeneration() === generation + 1
        ) {
            live.state.notes.signin = found.kind === 'guest';
            await live.accountFound(found);
        }
    };
    // The first request of the page to anything behind the session (the deleted account's signal is consumed by it) goes out at
    // once, not behind the reading of the device: a slow store or a core that is still loading must not hold the answer back.
    // What the answer changes waits for the device (`accountFound` below, and `beforeRemove` above).
    const asked = discovery.discover();
    initialised = live.init();
    const started = (async () => {
        await initialised;
        await live.accountFound(await asked);
    })();
    // Not awaited here: a caller that does not look at `started` must not get an unhandled rejection.
    started.catch(() => {});

    // The beat also looks at the wall clock for the pause reminder (R13), which no fix and no press would otherwise wake.
    const tick = () => {
        live.tick();
        void discovery.retryCleanup().then((found) => {
            if (found && !hint()) void live.accountFound(found);
        });
        void live.syncNow();
    };
    const timer = setInterval(tick, TICK_MS);
    // A network that comes back, or a page that is shown again, should not wait for the next beat.
    const shown = () => document.visibilityState === 'visible' && tick();
    // Another tab of this browser changed the account (a log out, a log in) or the hidden zones: this one reads them again.
    const changed = (event: StorageEvent) => {
        if (event.key === null || ACCOUNT_STORAGE_KEYS.includes(event.key)) void live.accountChanged();
        if (event.key === null || event.key === SETTINGS_KEY) void live.settingsChanged();
        if (event.key === null || event.key === ZONES_SIGNAL) void live.zonesChanged();
    };
    window.addEventListener('online', tick);
    window.addEventListener('turlink-upload-restored', tick);
    window.addEventListener('storage', changed);
    document.addEventListener('visibilitychange', shown);

    return {
        controller: live,
        storage,
        started,
        dispose() {
            live.dispose();
            clearInterval(timer);
            window.removeEventListener('online', tick);
            window.removeEventListener('turlink-upload-restored', tick);
            window.removeEventListener('storage', changed);
            document.removeEventListener('visibilitychange', shown);
        },
    };
}
