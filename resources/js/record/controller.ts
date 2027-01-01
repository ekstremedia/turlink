// The map page's brain: what the buttons do, in what order, and what the screen is told. It joins the recorder, the upload,
// the device's store, the account and the settings (each tested on its own) and holds the one reactive `state` the
// components draw. It knows nothing of the DOM or the network: the position, the store, the wake lock, the tab lock, the
// requests, downloads and the page's own navigation are handed in (`ControllerDeps`), so the decisions below are plain
// functions of that and a test drives each of them.
//
// The decisions (`docs/map-screen.md`):
//   * record: needs the position not refused, the core loaded (the ruler and the GPX writer), and, for a guest with three
//     finished trips, the warning first (R9a); the first recording of a device offers a hidden zone (R20);
//   * stop: ends the walk and, for an account, sends what is left at once;
//   * pause and continue (R13): one press, the walk's own phase says which; Finish only OPENS a dialog, and nothing of the walk
//     changes until the person answers it (the walk goes on recording behind it); Save ends it with the name typed, Discard
//     (after its one confirmation, a step of the same dialog) throws it away on the device and, where the server may hold
//     the trip, queues its delete (`discards.ts`, sent by the upload);
//   * the walk's numbers (`numbers`): status, running time, distance, ascent so far (the core's), height, profile;
//   * a sign-in, and the end of a guest's walk under an account, asks once about each trip whether to move it (R10a); the same
//     question covers the guest's favourite marked routes, also alone, the ones saved since this account was last asked;
//   * logout: ends a walk in progress, sends for up to ten seconds, ends the session, keeps the account's walks locked (R23);
//   * what the upload finds out (a deleted account, a sign-in needed, a walk kept as new) becomes a note (R24);
//   * whose walks the screen shows and where they go: only an account CONFIRMED by this page load's `/account/me` is sent for
//     (`uploadMode`); until it answers the page records locally and asks again on its beat (`checkAccount`). The confirmation
//     holds only while the browser still remembers the same account: another tab may log out and log in as someone else, and
//     this page then drops to unconfirmed before its next round, list or batch (`verifyAccount`, fails closed), and a walk it
//     was recording for the old account is stopped and left locked to it (R23).
//
// What can be told apart has a file of its own, made here and lent what it needs: `preferences.ts` (the settings),
// `hidden-zones.ts`, `finishing.ts` (the Finish dialog), `numbers.ts` (the walk's numbers), `device-tracks.ts` (My tracks),
// `saved-trips.ts` (a trip's menu) and `adoption.ts` (a sign-in's question). What stays is the walk's start, whose the
// page is, and what the page asks when.
import { BROWSER_MAP } from '../map-address';
import { reactive } from 'vue';
import { forgetMapView } from '../map/forget-view';
import { invalidateReplay } from '../mark/access';
import { createTrips } from '../trips/model';
import { forgetWarnings } from '../warnings/forget';
import { forgetWeather } from '../weather/forget';
import { offersUpload, type Discovered } from './account';
import { createAdoption } from './adoption';
import { mayFetchAhead } from './ahead';
import type { Controller, ControllerDeps, ControllerState } from './controller-types';
import type { RecordCore } from './core';
import { createDeviceTracks } from './device-tracks';
import { discardWithdrawals, pendingDiscards } from './discards';
import { createFinishing } from './finishing';
import { dateName } from './format';
import { createHiddenZones } from './hidden-zones';
import { forgetGuestFavourites, guestLimitReached, makeRoomForGuest, refreshTrips } from './library';
import { createNumbers } from './numbers';
import { concealPrivateMap, displayRefused } from './observer';
import { createPreferences } from './preferences';
import { createRecorder, walkToRecover } from './recorder';
import { createSavedTrips } from './saved-trips';
import { deviceUpload, retainedStops, uploadFence, uploadsOnce } from './store';
import { editPrivacy } from './dispatch';
import { createSync } from './sync';
import type { TrimDeps } from './trim-save';
import { DEFAULT_SETTINGS, GUEST, accountOwner, type Owner, type TripRecord, type UploadMode } from './types';
import { readBadges } from './update-retry';
import { createWithdrawals } from './withdrawals';
import { boxForServer, insideAnyZone } from './zones';

/** The screen's parts know the controller by these; they are asked for here, where it is made. */
export type * from './controller-types';

/** Seconds of upload a logout waits for (R23: the contract's choice). */
const LOGOUT_BOUND_MS = 10_000;
/** A guest keeps this many trips in the list. */
const GUEST_LIST = 3;

export function createController(deps: ControllerDeps): Controller {
    /** A walk's name on this screen: the server's once it has one, else its date in the page's language (R16). */
    const nameOf = (trip: TripRecord) =>
        trip.typedName ?? trip.name ?? dateName(trip.startedAtMs, trip.utcOffsetS, deps.t);
    let core: RecordCore | null = null;
    let displayStop: (() => void) | null = null;
    let disposed = false;
    /** The trip the guest-limit dialog is about: the oldest, which goes if the person continues. */
    let oldest: TripRecord | null = null;
    /** Record was pressed while the device was still being read (`init`), which then answers it: whose press (`person`). */
    let pressedEarly: number | null = null;

    const state = reactive<ControllerState>({
        ready: false,
        account: deps.discovered,
        recorder: {
            phase: 'idle',
            trip: null,
            distanceM: 0,
            line: [],
            heights: [],
            times: [],
            last: null,
            still: false,
            reminder: false,
        },
        sync: { status: 'idle', waiting: 0 },
        settings: { ...DEFAULT_SETTINGS, ...deps.settings },
        satelliteAccess: 'disabled',
        viewOverlay: {},
        zones: [],
        trips: [],
        permission: 'unknown',
        refusals: 0,
        position: null,
        positionLost: false,
        locate: 'off',
        dialog: null,
        panel: 'none',
        placing: null,
        cleaning: null,
        sharing: { uuid: null, failures: 0 },
        notes: {
            keptAsNew: false,
            accountDeleted: deps.discovered.kind === 'deleted',
            signin: false,
            logoutFailed: false,
            core: false,
            otherTab: false,
            accountChanged: false,
            exportFailed: false,
            saved: null,
            cleaned: null,
            removedAll: false,
            discarded: false,
            discardWaiting: false,
            finishFailed: false,
            unmoved: null,
        },
    }) as ControllerState;

    const preferences = createPreferences({ state, deps, leftLive: () => void sync.zonesChanged() });
    const { reconcileUpload } = preferences;

    const owner = (): Owner => state.account.owner;
    /** The browser still remembers the account this page took for its own. Another tab may have changed it since. */
    const stillRemembered = () => {
        const id = deps.remembered();
        return id !== null && accountOwner(id) === state.account.owner;
    };
    /** `/account/me` confirmed an account for this page, and no other tab has changed the account since. */
    const confirmed = () => state.account.kind === 'account' && stillRemembered();
    // Refusal headers arrive before the observer has drained possible deletion notices.
    const signedIn = () => confirmed() && !displayRefused(state.account, deps.generation?.() ?? 0);
    // Nothing leaves the device for an account this page load's `/account/me` has not confirmed: walks held for the remembered
    // account (or for no one) are the device's until the server says whose this browser is now.
    function uploadMode(uuid?: string): UploadMode {
        if (!confirmed()) return 'never';
        const mode = state.settings.upload;
        if (!uuid || mode === 'live') return mode;
        const trip = state.trips.find((row) => row.uuid === uuid && row.owner === owner());
        const device = preferences.uploadDecision.value;
        return trip && device && deps.storedMode?.() === mode && uploadsOnce(trip, mode, device) ? 'live' : mode;
    }

    async function ensureCore(): Promise<RecordCore | null> {
        if (core && !core.broken()) return core;
        // Taken back while it is tried, so that a press that fails again is answered again, also after the note was closed.
        state.notes.core = false;
        try {
            core = await deps.core();
            state.notes.core = false;
        } catch {
            state.notes.core = true;
        }
        return core;
    }

    const distance = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
        if (!core) throw new Error('the core is not loaded');
        return core.distance(a, b);
    };

    const recorder = createRecorder({
        store: deps.store,
        geo: deps.geo,
        wake: deps.wake,
        lock: deps.lock,
        now: deps.now,
        uuid: deps.uuid,
        distance,
        settings: () => state.settings,
        zonesAvailable: deps.zonesAvailable,
        owner,
        ownerVersion: () => ownerVersion,
        utcOffsetS: deps.utcOffsetS,
        lang: deps.lang,
    });

    const sync = createSync({
        store: deps.store,
        api: deps.api,
        now: deps.now,
        steady: deps.steady,
        owner,
        mode: () => (deps.zonesAvailable === false ? 'never' : uploadMode()),
        storedMode: deps.storedMode,
        // A discarded walk's delete is not held by the upload mode, only by an account this page confirmed.
        accountConfirmed: confirmed,
        uuid: deps.uuid,
        lock: deps.syncLock,
        recording: (uuid) =>
            recorder.state.trip?.uuid === uuid &&
            (recorder.state.phase === 'recording' || recorder.state.phase === 'paused'),
        // A forced stop conceals its walk while the stop marker is being written. Always pass through that guard.
        rekey: (from, to) => recorder.rekey(from, to),
        // The walk being recorded for the deleted account stops first, or its next fix would make the walk again.
        beforeDelete: (deleted) => recorder.discard(deleted),
        // The last gate before every batch: the account is still the one the walk belongs to, and the zones as stored now.
        gate: async (walkOwner, zones) => {
            if (deps.zonesAvailable === false || !confirmed() || state.account.owner !== walkOwner) return null;
            if (zones.length === 0) return () => false;
            // The ruler is the core's: without it nothing can be told to be outside a zone, so nothing is sent.
            if (!(await ensureCore())) return null;
            return (place) => insideAnyZone(zones, place, distance);
        },
        onEvent(event) {
            if (event.type === 'kept-as-new') state.notes.keptAsNew = true;
            else if (event.type === 'finished') {
                // A reconnect may also finish older recordings in the same round.
                const saved = state.notes.saved;
                if (saved?.uuid === event.uuid && signedIn()) saved.walk = event.walk;
            } else if (event.type === 'signin-needed') {
                state.notes.signin = true;
                // The hint is stale, and the account remembered under it with it.
                if (deps.clearExpired) deps.clearExpired();
                else deps.clearHint();
            } else if (event.type === 'account-deleted') {
                if (event.owner !== owner() || !stillRemembered()) return;
                deps.clearHint();
                void accountFound({ kind: 'deleted', owner: GUEST });
            } else if (event.type === 'failed') void reloadTrips();
            else if (event.type === 'discarded') trips.trackDelete(event.uuid);
            // The server no longer has an ended walk: the list of trips carries the tombstone that takes it off this device.
            else if (event.type === 'gone') void refreshServerTrips();
        },
    });

    // Returning the hint to its original value is not proof that the session still belongs to the same walker.
    let verifyingWalk = false;
    /** During cross-tab verification keep the feed running, but show and control only the current owner's walk. */
    function concealed() {
        const walk = recorder.state.trip;
        return !!walk && walk.owner !== GUEST && (verifyingWalk || walk.owner !== owner() || !stillRemembered());
    }

    function displayRecording() {
        if (!recorder.state.trip) verifyingWalk = false;
        if (concealed()) {
            // Preserve leave protection and suppress a second Record button without publishing the former owner's fixes.
            state.recorder = {
                phase: recorder.state.phase,
                trip: null,
                distanceM: 0,
                line: [],
                heights: [],
                times: [],
                last: null,
                still: false,
                reminder: false,
            };
            const kind = state.dialog?.kind;
            if (kind === 'still' || kind === 'resume' || kind === 'finish' || kind === 'paused-reminder')
                state.dialog = null;
            return;
        }
        state.recorder = recorder.state;
        if (recorder.state.error === 'denied') refused();
        if (recorder.state.still && !state.dialog) state.dialog = { kind: 'still' };
        // A pause (or anything else that ends the question) takes the question away: it is not
        // asked of a walk that is not moving.
        else if (!recorder.state.still && state.dialog?.kind === 'still') state.dialog = null;
        showReminder();
    }
    recorder.subscribe(displayRecording);
    /** The pause reminder is shown when nothing else is asked; until then it waits (the recorder holds it). */
    function showReminder() {
        if (!concealed() && recorder.state.reminder && recorder.state.phase === 'paused' && !state.dialog) {
            state.dialog = { kind: 'paused-reminder' };
            // Only now is it given: written down as shown, so that one hidden behind another
            // question is still due after a reload.
            recorder.reminded();
        }
    }
    sync.subscribe(() => void (state.sync = sync.state));

    // A slow device read may finish after an account change, even after the original account signed back in.
    let ownerVersion = 0;
    /**
     * Counts the changes from one person to another: what somebody pressed is answered only while this is the same. It is
     * `ownerVersion` but for one change. After a login the page starts as a guest nobody has confirmed, and the answer that
     * names the account is about the person who is already there: their press of Record goes on under the account.
     */
    let person = 0;
    const ownTracks = createDeviceTracks({ state, store: deps.store, owner, ownerVersion: () => ownerVersion });

    async function reloadTrips() {
        const version = ownerVersion;
        const trips = await deps.store.trips(owner());
        if (version !== ownerVersion || (verifyingWalk && recorder.state.trip?.owner === owner())) return;
        state.trips =
            owner() === GUEST
                ? trips
                      .filter((trip) => trip.running)
                      .concat(trips.filter((trip) => !trip.running).slice(0, GUEST_LIST))
                : trips;
    }

    const zones = createHiddenZones({
        state,
        deps,
        recorder,
        sync,
        ensureCore,
        distance,
        owner,
        ownerVersion: () => ownerVersion,
        confirmed,
        reloadTrips,
    });
    const { reloadZones, zonesNow } = zones;

    /** A press after a refusal has made the browser ask anew: another refusal is the answer to that press. */
    let askedAnew = false;
    /** The browser will not say where this is, so the map follows nobody. */
    function refused() {
        if (askedAnew) state.refusals++;
        askedAnew = false;
        state.permission = 'denied';
        state.locate = 'off';
    }
    /**
     * Whether a press may go on after a refusal. The note over the map says how to allow the position and to press again, so the
     * browser is asked anew; while it still refuses, the press is answered and not only ignored. A question that was closed
     * without an answer, or a browser that cannot say, is `prompt`: then only the watch can tell, which asks the person again.
     */
    async function allowedSince() {
        const now = await deps.geo.permission();
        if (now === 'denied') {
            state.refusals++;
            return false;
        }
        askedAnew = now === 'prompt';
        state.permission = now;
        return true;
    }

    /** The position dot's own watch: started once, when the position is first wanted. */
    function showPosition() {
        if (displayStop || disposed) return;
        displayStop = deps.geo.watch(
            (fix) => {
                recorder.hear(fix);
                state.position = fix;
                state.permission = 'granted';
                askedAnew = false;
                state.positionLost = false;
                trips.fix(fix);
            },
            (code) => {
                state.positionLost = true;
                if (code !== 'denied') return;
                refused();
                // The browser has ended the watch: a position that is allowed later needs a new one.
                displayStop?.();
                displayStop = null;
            },
        );
    }

    /** From the press on Log out until it failed, or the page is gone: a walk started meanwhile would be cut short. */
    let leaving: false | 'ending' | 'left' = false;
    let starting: ReturnType<typeof recorder.start> | undefined;
    /** A late account answer may already have a walk of its own. Let it take the tab lock before a new start. */
    let finding: Promise<void> | undefined;

    /** Asked for as a walk starts or comes back, so that one saved with no network is judged too (`suggestTrim`, R45). */
    const fetchTrimCode = () => {
        if (owner() !== GUEST) void import('./trim').catch(() => {});
    };

    /** A legacy or guest-only offer said nothing about account uploads. Keep asking until the combined offer is answered. */
    function needsRecordingOffer(previous: unknown): boolean {
        return offersUpload(state.account) ? previous !== 'upload' : !previous && !state.zones.length;
    }

    async function begin() {
        if (leaving) return;
        fetchTrimCode();
        state.notes.saved = null;
        state.notes.discarded = false;
        state.notes.finishFailed = false;
        state.notes.otherTab = false;
        // The finder closes when a walk starts (R39), and so does the review: Record trip in it begins here (R41).
        if (state.panel === 'finder') state.panel = 'none';
        trips.closeReview();
        const [startedBy, startedAs] = [person, owner()];
        const start = async () => {
            if (finding) await finding;
            if (startedBy !== person || leaving || disposed) return 'busy';
            return (starting = recorder.start());
        };
        let result = await start();
        // The account was confirmed while the start waited for the tab's lock or the store. Nothing had begun, so it begins now.
        if (result === 'busy' && startedBy === person && startedAs !== owner() && !leaving) result = await start();
        if (result === 'other-tab') state.notes.otherTab = true;
        await reloadTrips();
    }

    /** Whether the session ended, and the page is on its way out. */
    async function leave(): Promise<boolean> {
        if (state.account.kind !== 'account') return false;
        state.notes.logoutFailed = false;
        const viewer = state.account.me.user.id;
        const version = ownerVersion;
        const generation = deps.generation?.();
        const current = () => version === ownerVersion && confirmed() && generation === deps.generation?.();
        if (import.meta.env.MODE === 'mark-map') invalidateReplay();
        // A walk that is just starting is ended below, like any other. Its own failure is told where it was asked for.
        await starting?.catch(() => {});
        if (!current() || !canLogout()) return false;
        if (recorder.state.phase !== 'idle') {
            // Commit locally first. The bounded flush below is logout’s only upload, even for an active walk.
            const target = walkGuard();
            if (!target) return false;
            finishing.value = target;
            try {
                await recorder.stop();
            } catch {
                // Failed storage leaves the recorder running with its error visible. Logout remains retryable.
                return false;
            } finally {
                if (finishing.value === target) finishing.value = null;
            }
            if (!current() || state.recorder.phase !== 'idle') return false;
        }
        // Bounded: what does not go up in ten seconds stays queued, locked to the account, and goes at its next sign-in.
        await Promise.race([sync.flush(), deps.sleep(LOGOUT_BOUND_MS)]);
        if (!current() || state.recorder.phase !== 'idle') return false;
        const reply = await deps.api.logout(viewer);
        if (!current()) return false;
        if (reply.status === 412) {
            await controller.accountMismatch();
            return false;
        }
        if (reply.status !== 204 && reply.status !== 401) {
            state.notes.logoutFailed = true;
            return false;
        }
        // The same document gets no storage event and navigation itself can stall.
        concealPrivateMap(controller);
        deps.clearHint();
        deps.navigate(BROWSER_MAP);
        return true;
    }

    /** Ends are the same however they were asked for: keep what was saved, and send it if there is an account. */
    async function ended(trip: TripRecord | null) {
        if (trip && trip.owner !== owner() && trip.owner !== GUEST) return;
        if (trip) {
            state.notes.saved = { uuid: trip.uuid, name: nameOf(trip), local: uploadMode(trip.uuid) === 'never' };
            void suggestTrim(trip);
        }
        // The questions about the walk that just ended go with it.
        const kind = state.dialog?.kind;
        if (kind === 'still' || kind === 'resume' || kind === 'finish' || kind === 'paused-reminder')
            state.dialog = null;
        await reloadTrips();
        // Somebody signed in during a guest's walk: nothing else would show them that it is still the guest's.
        if (trip?.owner === GUEST) await offerAdoption();
        await syncNow();
    }

    /**
     * Looks at a walk just saved for a drive or a long standstill at its end (R45). It is judged on what the server will hold,
     * never a hidden fix, by the trimmer's own code, never fetched with the page. The save waits for none of it.
     */
    async function suggestTrim(trip: TripRecord) {
        // A guest's walk, or one that is never sent, cannot be cut.
        if (trip.owner === GUEST || uploadMode(trip.uuid) === 'never') return;
        try {
            const [{ openTrimmer }, fixes] = await Promise.all([import('./trim'), deps.store.fixes(trip.uuid)]);
            const sent = fixes.flatMap((fix, i) =>
                fix.hidden ? [] : [{ ...fix, gap: fix.gap || fix.uploadBreak || fixes[i - 1]?.hidden }],
            );
            const { toReason } = (await openTrimmer(sent)).suggested;
            if (toReason && state.notes.saved?.uuid === trip.uuid) state.notes.saved.endsIn = toReason;
        } catch {
            // Nothing is said of what cannot be told: "Trim turen" is still in the trip's menu.
        }
    }

    async function syncNow() {
        await verifyAccount();
        if (deps.storedMode) await reconcileUpload();
        // Unconfirmed: nothing is sent, and the question is asked again (at most one is on its way at a time).
        if (state.account.kind === 'offline') void checkAccount();
        preferences.flush();
        await sync.tick();
        await reloadTrips();
        // The server's name for the walk just saved replaces the date it was shown under (a typed name is never replaced).
        const saved = state.notes.saved;
        const found = saved && state.trips.find((trip) => trip.uuid === saved.uuid);
        if (saved && found) saved.name = nameOf(found);
        // The delete of a discarded walk is waiting for the server, or it is done.
        const version = ownerVersion;
        const waiting = await pendingDiscards(deps.store, owner());
        if (version !== ownerVersion) return;
        state.notes.discardWaiting = waiting.length > 0;
        void trips.uploaded(waiting);
    }

    let checking = false;
    /** Asks `/account/me` again while the answer is missing; what it finds is `accountFound`'s. */
    async function checkAccount() {
        if (!deps.rediscover || checking) return;
        checking = true;
        try {
            await accountFound(await deps.rediscover());
        } finally {
            checking = false;
        }
    }

    /**
     * Makes `next` the page's account. A walk being recorded belongs to the owner it began under, and only to that one: when
     * the server then names another owner (a late `/me` for someone else, a plain 401, another tab's log in) the walk is
     * stopped, kept under its owner and locked there, and the screen is reset (R23). The recording would otherwise go on under
     * the old owner while the screen and the upload are another account's. An unconfirmed page (`offline`) only guesses its
     * owner, and a login page opened in another tab must not end a walk the same account is still taking: it waits for the
     * answer. A guest's walk is nobody's account's: a slow `/me` that confirms an account does not end it (it sends nothing while
     * it is the guest's, and the question of R10a comes once it has ended).
     */
    async function setAccount(next: Discovered) {
        const walk = recorder.state.trip;
        let saving: Promise<boolean> | undefined;
        if (
            next.kind !== 'offline' &&
            recorder.state.phase !== 'idle' &&
            walk &&
            walk.owner !== GUEST &&
            walk.owner !== next.owner
        ) {
            saving = recorder.lockWalk();
            const kind = state.dialog?.kind;
            if (kind === 'still' || kind === 'resume' || kind === 'finish' || kind === 'paused-reminder')
                state.dialog = null;
        }
        // Another account's trips are not this one's: what the server said of the old account's goes with it.
        let pressAgain = false;
        if (next.owner !== state.account.owner) {
            ownerVersion++;
            const samePerson =
                state.account.kind === 'offline' && state.account.owner === GUEST && next.kind === 'account';
            if (!samePerson) person++;
            // An account has no limit to ask about, so the press that met the guest's is answered anew.
            pressAgain = samePerson && state.dialog?.kind === 'guest-limit';
            finish.forgetDiscard();
            // A guest's walk can continue after sign-in. A confirmation from the old viewer cannot.
            if (state.dialog?.kind === 'finish' && state.dialog.step === 'discard')
                state.dialog = { kind: 'finish', step: 'form' };
            if (
                state.dialog?.kind === 'adopt' ||
                state.dialog?.kind === 'guest-limit' ||
                (state.dialog?.kind === 'zone-offer' && !samePerson)
            )
                state.dialog = null;
            state.trips = [];
            state.notes.saved = null;
            state.notes.finishFailed = false;
            state.notes.discardWaiting = false;
            state.notes.logoutFailed = false;
            state.notes.unmoved = null;
            state.cleaning = null;
            state.sharing.uuid = null;
            ownTracks.forget();
            trips.reset();
        }
        if (next.kind !== 'offline') verifyingWalk = false;
        else if (walk && walk.owner !== GUEST && walk.owner !== next.owner) verifyingWalk = true;
        state.account = next;
        preferences.adopt(next);
        displayRecording();
        if (!concealed() && recorder.state.phase === 'resume' && !state.dialog)
            state.dialog = { kind: 'resume', minutes: recorder.state.gapMinutes ?? 0 };
        if (pressAgain) void controller.pressRecord();
        if (saving && (await saving)) state.notes.accountChanged = true;
    }

    /**
     * Another tab may have logged out, or in as someone else: the page drops to unconfirmed when the browser no longer remembers
     * the account this page confirmed or started with offline, and asks `/account/me` again. Called before every round and list,
     * and when the `storage` event says the remembered account changed. Fails closed: with no remembered
     * account the page is a guest's.
     */
    async function verifyAccount() {
        if (owner() === GUEST || stillRemembered()) return;
        const id = deps.remembered();
        await setAccount({ kind: 'offline', owner: id === null ? GUEST : accountOwner(id), me: null });
        await reloadTrips();
        void checkAccount();
    }

    /** A remembered walk at startup, or one that only belongs to the account we have just discovered. */
    async function recoverWalk() {
        const version = ownerVersion;
        if (recorder.state.phase !== 'idle' || !(await ensureCore()) || version !== ownerVersion || disposed || leaving)
            return;
        fetchTrimCode();
        const found = await recorder.recover();
        if (version !== ownerVersion || disposed) return;
        if (found === 'ask') state.dialog = { kind: 'resume', minutes: recorder.state.gapMinutes ?? 0 };
        if (found === 'other-tab') state.notes.otherTab = true;
        // A walk found paused asks nothing, except for the reminder it is due (once, also across a closed page).
        if (found === 'paused') controller.tick();
    }

    async function accountFound(found: Discovered) {
        // Still no answer, or the same account again: nothing to change.
        if (found.kind === 'offline') return;
        // Back can show a page that was left: its account is asked for again, and then it is a page like any other.
        if (leaving === 'left') leaving = false;
        const read = async () => {
            await setAccount(found);
            if (found.kind === 'deleted') state.notes.accountDeleted = true;
            await reloadTrips();
            // At startup only the guest's walks may have been visible. Never replace one already in progress.
            if (found.owner === owner() && signedIn() && state.trips.some((trip) => trip.running)) await recoverWalk();
        };
        const reading = (finding = read());
        try {
            await reading;
        } finally {
            if (finding === reading) finding = undefined;
        }
        if (found.kind !== 'account' || owner() !== found.owner) return;
        await offerAdoption();
        void refreshServerTrips();
        await syncNow();
    }

    const { offerAdoption, answerAdopt } = createAdoption({
        state,
        store: deps.store,
        controller: () => controller,
        owner,
        ownerVersion: () => ownerVersion,
        confirmed,
        reloadTrips,
        syncNow,
    });

    async function refreshServerTrips() {
        await verifyAccount();
        if (state.account.kind !== 'account') return;
        // A list read for this account says nothing of another's walks: it is asked again before anything is removed.
        const mine = owner();
        await refreshTrips(deps.store, deps.api, mine, () => confirmed() && owner() === mine, ruler);
        await reloadTrips();
    }

    async function stopAndSend() {
        if (concealed() || ending()) return;
        await ended(await recorder.stop());
    }

    const finish = createFinishing({
        state,
        deps,
        recorder,
        sync,
        ensureCore,
        ownerVersion: () => ownerVersion,
        concealed,
        ended,
        offerAdoption,
        rememberStop: (uuid, deadline, proven) => withdrawals.rememberStop(uuid, deadline, proven),
        reloadTrips,
        syncNow,
    });
    const { walkGuard, walking, finishing, ending } = finish;

    /** Pin the exception to the current account, walk and upload choice. Never lend Live to other queued walks. */
    async function uploadThisWalk(uuid: string): Promise<boolean> {
        const target = walkGuard();
        const mode = state.settings.upload;
        const fence = uploadFence();
        if (!target || target.uuid !== uuid || mode === 'live' || fence === undefined) return false;
        const current = () =>
            target.current() &&
            target.owner === owner() &&
            signedIn() &&
            walking() &&
            !ending() &&
            !leaving &&
            !disposed &&
            deps.zonesAvailable &&
            deps.syncLock &&
            !deps.syncLock.localOnly &&
            deps.storedMode?.() === mode &&
            state.settings.upload === mode &&
            uploadFence() === fence;
        if (!current()) return false;
        try {
            const initial = await deviceUpload(deps.store);
            const uploadOnce = { owner: target.owner, uuid, mode, version: initial.version, fence } as const;
            const saved = await sync.exclusive(() =>
                editPrivacy(async () => {
                    const device = await deviceUpload(deps.store);
                    if (!current() || !uploadsOnce({ owner: target.owner, uuid, uploadOnce }, mode, device))
                        return false;
                    let accepted = false;
                    await deps.store.updateTrip(uuid, (trip) => {
                        if (!current() || !trip.running || trip.failed || trip.owner !== target.owner) return {};
                        accepted = true;
                        return { uploadOnce };
                    });
                    return accepted;
                }),
            );
            if (!saved || !current()) return false;
            await reconcileUpload();
            await reloadTrips();
            if (!current() || uploadMode(uuid) !== 'live') return false;
            void syncNow().catch(() => {});
            return true;
        } catch {
            return false;
        }
    }
    const canLogout = () =>
        confirmed() &&
        !finishing.value &&
        !state.recorder.stopping &&
        (state.recorder.phase === 'idle' || (state.recorder.trip !== null && !concealed()));
    const { renameSaved, deleteSaved, exportTrip } = createSavedTrips({
        state,
        deps,
        sync,
        ensureCore,
        owner,
        ownerVersion: () => ownerVersion,
        confirmed,
        signedIn,
        forgetTrack: ownTracks.forget,
        rememberStop: (uuid, deadline, proven) => withdrawals.rememberStop(uuid, deadline, proven),
        reloadTrips,
        syncNow,
    });

    // Signing back in as the same account replaces this generation without resetting the trip model.
    function sharedViewer() {
        const account = state.account;
        const generation = deps.generation?.();
        return () => state.account === account && confirmed() && generation === deps.generation?.();
    }

    /** The core's ruler for the zones, when they must be measured (`followCut`). */
    const ruler = async () => ((await ensureCore()) ? distance : null);
    const trimDeps: TrimDeps = { store: deps.store, api: deps.api, owner, ruler };

    /** A trip's ends were cut: the walks of this device and the trip in review are read again. */
    async function trimmed(uuid: string) {
        await reloadTrips().catch(() => {});
        await trips.reread(uuid);
    }

    const trips = createTrips({
        sharedViewer,
        api: deps.api,
        // The server cleared its count of new shared trips: the menu's badge for them goes (the friends' requests stay,
        // they are not "seen" by a list).
        badges: () => (state.account.kind === 'account' ? state.account.me.badges : null),
        sharedSeen(before, bounded) {
            if (state.account.kind === 'account') {
                // Replace the object even at zero. A badge read already in flight predates this acknowledgement.
                const account = state.account;
                const { me } = account;
                if (bounded || me.badges !== before) {
                    // A newer count must survive until a read made after both operations can replace it.
                    if (controller.refreshBadges) void controller.refreshBadges();
                    else {
                        const current = sharedViewer();
                        const { revision } = readBadges(
                            me,
                            (check) => deps.api.me(check),
                            current,
                            trips.checkingSharedFollow(),
                        );
                        if (revision) {
                            trips.sharedHint(current);
                            void trips.refreshShared(current, revision);
                        }
                    }
                    return;
                }
                me.badges = { ...me.badges, shared_trips: 0 };
            }
        },
        core: ensureCore,
        coreAhead: () => void (mayFetchAhead() && deps.core().catch(() => {})),
        signedIn,
        walking: () => recorder.state.phase !== 'idle',
        position: () => state.position,
        // Plain arithmetic, not the core: looking at the map must not fetch the WebAssembly module (`ensureCore`'s promise).
        async serverBox(box) {
            const known = await zonesNow();
            return known && boxForServer(known, box);
        },
        discarded: async () => new Set(await pendingDiscards(deps.store, owner())),
        watchShare: deps.watchShare,
        wantPosition() {
            if (state.permission !== 'denied') showPosition();
        },
        settings: () => state.settings,
        device: {
            trips: () => state.trips,
            trackIds: () => ownTracks.trackIds(),
            lines: (uuid) => ownTracks.trackOf(uuid),
            fixes: (uuid) => deps.store.fixes(uuid),
        },
        closeFinder() {
            if (state.panel === 'finder') state.panel = 'none';
        },
        renameSaved,
        deleteSaved,
        exportDevice: (uuid) => exportTrip(uuid),
        t: deps.t,
    });

    async function withdrawalPending(uuid: string) {
        // Temporary storage cannot attest to the absence of the durable owner's queue.
        if (deps.zonesAvailable === false || !confirmed()) return;
        const mine = owner();
        const [trip, discards, stops] = await Promise.all([
            deps.store.trip(uuid),
            pendingDiscards(deps.store, mine),
            retainedStops(deps.store, mine),
        ]);
        if (!confirmed() || owner() !== mine || (trip && trip.owner !== mine)) return;
        // The marker commits before the discarded trip is removed.
        return discards.includes(uuid) || !!stops?.has(uuid) || !!trip?.publication?.stopping;
    }
    const withdrawals = createWithdrawals(state, confirmed, withdrawalPending, async () => {
        const mine = owner();
        // A failed queue read must not conceal independent Stop evidence.
        const [deadlines, stops] = await Promise.all([
            discardWithdrawals(deps.store, mine)
                .then(async (held) => {
                    // Older clients can acknowledge a plain UUID without its companion.
                    if (held.size) {
                        const queued = new Set(await pendingDiscards(deps.store, mine));
                        for (const uuid of held.keys()) if (!queued.has(uuid)) held.delete(uuid);
                    }
                    return held;
                })
                .catch(() => new Map<string, number | null>()),
            retainedStops(deps.store, mine).catch(() => undefined),
        ]);
        for (const [uuid, target] of stops ?? []) deadlines.set(uuid, target.withdrawalUntil);
        return deadlines;
    });
    const controller: Controller = {
        state,
        recorder,
        sync,
        trips,
        shares: deps.api,
        zonesNow,
        signIn: () => (stillRemembered() ? `${state.account.owner}:${deps.generation?.() ?? 0}` : null),
        trimming: { ...trimDeps, changed: trimmed },
        async stopRecoveredSharing() {
            const walk = state.recorder.trip;
            if (!walk || !confirmed() || walk.owner !== owner() || state.live) return;
            // Only the durable fence warrants a pending notice. Read it while the
            // upload lock is still busy, and reload again when withdrawal settles.
            const account = state.account;
            const result = await sync
                .stopSharing(walk.uuid, (deadline) => {
                    if (state.account === account) withdrawals.rememberStop(walk.uuid, deadline, true);
                })
                .catch(() => null);
            if (account !== state.account) return;
            if (result?.status === 204 || result?.status === 404) withdrawals.forgetStop(walk.uuid);
            await reloadTrips().catch(() => {});
        },
        withdrawals,
        withdrawalPending,
        uploadMode,
        uploadThisWalk,
        async prepareWalk(uuid, current) {
            const target = walkGuard();
            if (!target || target.uuid !== uuid) return;
            await sync.prepareWalk(
                uuid,
                () => target.current() && !ending() && !leaving && !disposed && signedIn() && current(),
            );
            await reloadTrips();
        },

        // A walk is this tab's (recorded, paused or being recovered), another tab's by the recorder's lock, or one of the
        // present owner's or a guest's still stored as running or paused, also one that nothing has picked up. Until the
        // device has been read, and when it cannot be, that no walk is being taken is not known.
        async gateState() {
            let known = state.ready;
            let walking = false;
            try {
                walking = !!(await walkToRecover(deps.store, owner()));
                // The lock after the read, and the recorder after that: a walk may have begun while the device was read.
                walking = (await deps.lock.held()) || walking;
            } catch {
                known = false;
            }
            if (walking || recorder.state.phase !== 'idle') return { recording: true };
            return { recording: known ? false : null };
        },

        async init() {
            if (deps.storedMode) await reconcileUpload();
            await reloadZones();
            state.permission = await deps.geo.permission();
            if (state.permission === 'granted') showPosition();

            if (await walkToRecover(deps.store, owner())) await recoverWalk();
            await offerAdoption();
            await reloadTrips();
            state.ready = true;
            if (pressedEarly === person) void controller.pressRecord();
        },

        async pressRecord() {
            // The device is still being read (a recovered walk, the zones): a press now would start a second recording. It is
            // kept, not dropped: a person on a slow phone would walk off with nothing recorded.
            if (!state.ready) return void (pressedEarly = person);
            if (leaving) return;
            if (recorder.state.phase !== 'idle' || state.dialog) return;
            const pressedBy = person;
            if (state.permission === 'denied' && (!(await allowedSince()) || pressedBy !== person)) return;
            if (!(await ensureCore()) || pressedBy !== person) return;
            if (owner() === GUEST && (await guestLimitReached(deps.store))) {
                oldest =
                    (await deps.store.trips(GUEST))
                        .filter((trip) => !trip.running)
                        .sort((a, b) => a.startedAtMs - b.startedAtMs)[0] ?? null;
                if (pressedBy !== person) return;
                // The account may have been confirmed while the walks were counted: it has no limit.
                if (owner() === GUEST) {
                    state.dialog = { kind: 'guest-limit', name: oldest ? nameOf(oldest) : '' };
                    return;
                }
            }
            const offered = await deps.store.meta('zone-offered');
            if (pressedBy !== person) return;
            if (needsRecordingOffer(offered)) {
                state.dialog = { kind: 'zone-offer' };
                return;
            }
            await begin();
        },

        async stop() {
            await stopAndSend();
        },

        async pressPause() {
            if (concealed() || ending()) return;
            if (state.dialog && state.dialog.kind !== 'still' && state.dialog.kind !== 'paused-reminder') return;
            if (recorder.state.phase === 'recording') await recorder.pause();
            else if (recorder.state.phase === 'paused') {
                // The reminder is answered by going on: it is not shown again for this pause.
                recorder.dismissReminder();
                if (state.dialog?.kind === 'paused-reminder') state.dialog = null;
                await recorder.continue();
            }
        },

        openFinish: finish.openFinish,
        closeFinish: finish.closeFinish,
        requestDiscard: finish.requestDiscard,
        confirmDiscard: finish.confirmDiscard,
        saveFinish: finish.saveFinish,
        downloadWalk: finish.downloadWalk,

        walkName() {
            const walk = state.recorder.trip;
            return walk ? dateName(walk.startedAtMs, walk.utcOffsetS, deps.t) : '';
        },

        async answerPausedReminder(answer) {
            if (concealed() || ending()) return;
            recorder.dismissReminder();
            state.dialog = null;
            if (answer === 'continue') await recorder.continue();
            else if (walking()) state.dialog = { kind: 'finish', step: 'form' };
        },

        tick() {
            recorder.tick();
            showReminder();
        },

        numbers: createNumbers({
            state,
            recorder,
            now: deps.now,
            core: () => core,
            reloadCore: () => void ensureCore(),
        }),

        async answerZoneOffer(answer) {
            if (state.dialog?.kind !== 'zone-offer') return;
            const answeredBy = person;
            await deps.store.putMeta('zone-offered', offersUpload(state.account) ? 'upload' : true);
            if (answeredBy !== person) return;
            state.dialog = null;
            if (answer === 'add') state.panel = 'settings';
            else await begin();
        },

        async answerGuestLimit(answer) {
            if (state.dialog?.kind !== 'guest-limit') return;
            const version = ownerVersion;
            if (answer === 'export') {
                if (oldest) await exportTrip(oldest.uuid);
            } else if (answer === 'signin') {
                deps.navigate('/logg-inn');
            } else {
                await makeRoomForGuest(deps.store);
                if (version !== ownerVersion) return;
                state.dialog = null;
                await reloadTrips();
                // The zone offer comes after the limit, as it would have without it.
                const offered = await deps.store.meta('zone-offered');
                if (version !== ownerVersion) return;
                if (needsRecordingOffer(offered)) state.dialog = { kind: 'zone-offer' };
                else await begin();
            }
        },

        answerAdopt,

        async answerStill(answer) {
            if (concealed() || ending()) return;
            state.dialog = null;
            if (answer === 'continue') recorder.stillContinue();
            // The end cuts the queue and sets where the upload goes on: not while a batch is on its way (`Sync.exclusive`).
            else {
                const target = walkGuard();
                if (!target) return;
                const trip = await sync.exclusive(async () => (target.current() ? recorder.stillStop() : null));
                if (!target.sameViewer()) await offerAdoption();
                else if (trip) await ended(trip);
            }
        },

        async answerResume(answer) {
            if (concealed() || ending()) return;
            state.dialog = null;
            if (answer === 'continue') await recorder.resume();
            else await ended(await recorder.stopFromResume());
        },

        pressLocate() {
            if (state.permission === 'denied')
                return void allowedSince().then((now) => {
                    if (now) controller.pressLocate();
                });
            showPosition();
            state.locate = 'follow';
        },

        releaseFollow() {
            if (state.locate === 'follow') state.locate = 'released';
        },

        setViewOverlay: preferences.setViewOverlay,
        setSetting: preferences.setSetting,
        showTracks: preferences.showTracks,

        startPlacing: zones.startPlacing,
        setPlacingRadius: zones.setPlacingRadius,
        cancelPlacing: zones.cancelPlacing,
        confirmPlacing: zones.confirmPlacing,
        addZone: zones.addZone,
        resizeZone: zones.resizeZone,
        removeZone: zones.removeZone,
        cleanZone: zones.removeFromServer,
        zonesChanged: zones.zonesChanged,

        // The `storage` events of the other tabs (`session.ts`): what they changed is read again from where it is kept.
        async settingsChanged() {
            await reconcileUpload();
            await sync.zonesChanged();
            await reloadTrips();
        },
        lockDeleted(deleted) {
            if (state.account.owner !== deleted) return;
            state.dialog = null;
            void setAccount({ kind: 'offline', owner: GUEST, me: null });
        },
        async accountMismatch() {
            if (state.account.kind === 'account' && stillRemembered()) (deps.forgetViewer ?? deps.clearHint)();
            const walk = recorder.state.trip;
            const saving = walk && walk.owner !== GUEST ? recorder.lockWalk() : null;
            if (saving) state.dialog = null;
            await setAccount({ kind: 'offline', owner: GUEST, me: null });
            if (saving && (await saving)) state.notes.accountChanged = true;
            await checkAccount();
        },
        async accountChanged() {
            await verifyAccount();
            await reloadTrips();
        },

        exportTrip,

        tracks: ownTracks.tracks,
        trackIds: ownTracks.trackIds,
        trackOf: ownTracks.trackOf,
        syncNow,

        refreshServerTrips,
        accountFound,
        dispose: () => {
            disposed = true;
            // A run over the uploaded trips ends too: this page no longer hears that a zone is changed or an account left.
            state.cleaning = null;
            displayStop?.();
            void recorder.suspend();
            withdrawals.dispose();
            trips.dispose();
        },

        canLogout,
        async logout() {
            if (leaving || !canLogout()) return;
            leaving = 'ending';
            try {
                // After a logout the navigation is on its way, and would interrupt a new walk.
                leaving = (await leave()) && 'left';
            } catch (error) {
                leaving = false;
                throw error;
            }
        },

        async requestRemoveAll() {
            if (concealed() || ending()) return;
            state.dialog = { kind: 'remove-all' };
        },

        async confirmRemoveAll() {
            if (concealed() || ending()) return;
            if (recorder.state.phase !== 'idle') await recorder.stop();
            await deps.store.removeAll();
            forgetMapView();
            forgetGuestFavourites();
            // Before the zones are read again below, which makes the weather look again.
            forgetWeather();
            ownTracks.forget();
            trips.reset();
            // After the walk and the followed route are gone, so that nothing writes the copy again.
            await forgetWarnings();
            preferences.startOver();
            state.dialog = null;
            state.notes.saved = null;
            await reloadZones();
            await reloadTrips();
            state.notes.removedAll = true;
        },

        closeDialog() {
            // Escape is one step back in the finish dialog, and the reminder's close keeps the walk paused.
            if (state.dialog?.kind === 'finish') return finish.closeFinish();
            if (state.dialog?.kind === 'paused-reminder') recorder.dismissReminder();
            state.dialog = null;
        },

        openPanel(panel) {
            state.panel = panel;
        },

        askShare(uuid) {
            state.sharing.uuid = uuid;
        },
        closeShare() {
            state.sharing.uuid = null;
        },
        shareFailed() {
            state.sharing.uuid = null;
            state.sharing.failures++;
        },
    };
    return controller;
}
