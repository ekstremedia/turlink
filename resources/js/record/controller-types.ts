// What the map page's controller is made of: what the page hands it (`ControllerDeps`), what the screen reads (`ControllerState`)
// and what a press may ask of it (`Controller`). `controller.ts` decides.
import type { I18n } from '../i18n';
import type { GateState } from '../routes/gate';
import type { watchShare } from '../trips/share-watch';
import type { ShareApi } from '../trips/shares';
import type { Trips } from '../trips/types';
import type { Discovered } from './account';
import type { AccountClient, FavouriteApi, RouteApi } from './api';
import type { RecordCore } from './core';
import type { ProfileState } from './format';
import type { AskedFavourites, Cleaned } from './library';
import type { UnsentChoices } from './map-choices';
import type { Geo, Recorder, RecorderState } from './recorder';
import type { Store } from './store';
import type { Reply, Sync, SyncLock, SyncState } from './sync';
import type { TrimDeps } from './trim-save';
import type { GeoFix, Owner, Settings, TripRecord, UploadMode, WalkSummary, Zone } from './types';
import type { Fresh } from './update-retry';
import type { createWithdrawals } from './withdrawals';

/** The place and the permission, shared by the position dot and the recorder. */
export interface SharedGeo extends Geo {
    /** The permission as the browser says it without asking: `prompt` when it would ask. */
    permission(): Promise<'granted' | 'denied' | 'prompt'>;
}

/** Everything the controller needs from the page. */
export interface ControllerDeps {
    store: Store;
    api: AccountClient & RouteApi;
    discovered: Discovered;
    /**
     * Asks `/account/me` again (the page's `createDiscovery().discover`); only used while the account is `offline`. Without it
     * the page stays as it was found.
     */
    rediscover?(): Promise<Discovered>;
    /** The page's texts, for a walk's date name. */
    t: I18n['t'];
    /** Loads the WebAssembly core (rejects when it cannot). */
    core(): Promise<RecordCore>;
    geo: SharedGeo;
    /** Asks whether the link of a followed route still reads, while the page is visible (`trips/share-watch.ts`). */
    watchShare: typeof watchShare;
    wake: { acquire(): Promise<void>; release(): void };
    /** The recorder's, and `held`: whether any tab has it now, which tells the route catalogue's gate of another's walk. */
    lock: { acquire(): Promise<boolean>; release(): void; held(): Promise<boolean> };
    /** The browser's lock for the upload across tabs (`createSyncLock`); without it a round is the page's own. */
    syncLock?: SyncLock;
    // Properties and not methods: they are handed on by reference (`now: deps.now`), which a method would lose `this` on.
    now: () => number;
    steady?: () => number;
    uuid: () => string;
    /** Numbers in [0, 1): a zone's shift is drawn from it. */
    random: () => number;
    settings: Settings;
    saveSettings(settings: Settings): void;
    /** The layers panel's choices the account has not been told of yet (`record/map-choices.ts`). */
    unsentChoices: UnsentChoices;
    /** Re-read preferences even when the browser drops another tab's signal. */
    storedMode?(this: void): UploadMode;
    /** False for the temporary memory fallback when the device zones are unavailable. */
    zonesAvailable?: boolean;
    lang: () => string;
    utcOffsetS: () => number;
    /**
     * The id of the account the browser remembers as signed in (`localStorage`, shared by every tab: `rememberedAccountId`), or
     * `null`. Read before every round, list and batch: when it is not the account this page confirmed, another tab changed it.
     */
    remembered: () => number | null;
    /** Another tab may sign out and back into the same account during a logout upload. */
    generation?: () => number;
    /** A replaced cookie invalidates the remembered owner, while leaving the hint for fresh discovery. */
    forgetViewer?: () => void;
    /** Tells the other tabs of this browser that the hidden zones changed (they read them again). Carries no zone. */
    announceZones?: () => void;
    clearHint(): void;
    /** Local replay may distinguish an expired session from an explicit logout. */
    clearExpired?(): void;
    /** A page of the site, by its address without the language prefix (`/logg-inn`): the page adds the prefix. */
    navigate(path: string): void;
    download(name: string, bytes: Uint8Array): void;
    /** A timer, for the bound on the upload at logout. */
    sleep(ms: number): Promise<void>;
}

/** What is asked of the person, if anything: one question at a time. */
export type Dialog =
    | { kind: 'guest-limit'; name: string }
    | { kind: 'zone-offer' }
    /** The question of a sign-in: `count` of the guest's trips (maybe none) and, where there are any, its favourites. */
    | { kind: 'adopt'; count: number; favourites?: AskedFavourites }
    | { kind: 'still' }
    | { kind: 'resume'; minutes: number }
    | { kind: 'remove-all' }
    /**
     * Finish (R13, R37): `form` is the name, Save, Download and Discard; `discard` is the one confirmation, with `where` the walk
     * is deleted from (`account` once the server may hold the trip).
     */
    | { kind: 'finish'; step: 'form' }
    | { kind: 'finish'; step: 'discard'; where: 'device' | 'account' }
    /** The one reminder after 30 minutes of pause (R13). */
    | { kind: 'paused-reminder' };

/** What the bar, the walk's sheet and the finish dialog show of a walk while there is one (R36). */
export interface Numbers {
    /** `waiting` is a recording that has no fix yet. */
    status: 'waiting' | 'recording' | 'paused';
    /** Running time without the pauses. */
    timeMs: number;
    /** The whole walk's distance, hidden stretches included (the person's own numbers). */
    distanceM: number;
    /** The ascent so far, from the core (the number the saved trip has for the same fixes); `null` when it has none. */
    ascentM: number | null;
    /** The height of the latest fix; `null` when that fix has none. */
    heightM: number | null;
    /** `waiting` until two fixes have a height, then at most 300 samples (R36). */
    profile: ProfileState;
    /** How many fixes the walk has: Save needs two. */
    fixes: number;
}

/** What `saveFinish` did. */
export type SaveResult = 'saved' | 'too-short' | 'failed' | 'busy';

/** What the screen shows besides its controls. */
export interface Notes {
    keptAsNew: boolean;
    accountDeleted: boolean;
    /** A plain 401: the upload waits for a sign-in. */
    signin: boolean;
    /** Logout failed and the same viewer can try again. */
    logoutFailed: boolean;
    /** The core would not load: record is refused until it does. */
    core: boolean;
    /** Another tab of this browser is recording. */
    otherTab: boolean;
    /** The account changed during a recording: the walk was stopped and left locked to the account that took it (R23). */
    accountChanged: boolean;
    exportFailed: boolean;
    /**
     * The walk that was just saved, until the next one starts; its name becomes the server's when the end is answered.
     * `endsIn` is set when it ends in a drive or a long standstill, until the offer to cut that off is taken (R45).
     */
    saved: { uuid: string; name: string; local: boolean; walk?: WalkSummary; endsIn?: 'drive' | 'standstill' } | null;
    /**
     * How many trips a zone cleaning touched, how far through them it came, and why it stopped early (`changed`: the zone was
     * removed or resized meanwhile).
     */
    cleaned: { count: number; looked: number; total: number; stopped?: Cleaned['stopped'] | 'changed' } | null;
    /** Everything has been removed from this device since the settings were opened. */
    removedAll: boolean;
    /** A walk was discarded and nothing has started since (R13). */
    discarded: boolean;
    /** The yes to the guest's favourites did not move them: the account's list is full, or it failed. Asked again. */
    unmoved: 'full' | 'failed' | null;
    /** The server's delete of a discarded walk has not been answered yet (offline, or refused for now). */
    discardWaiting: boolean;
    /** Save or Discard could not commit. The walk stays available for another attempt (R37). */
    finishFailed: boolean;
}

/** The map layer and detail switches that a `/kart` view link can override without touching saved settings. */
export type MapOverlay = Partial<Pick<Settings, 'layer' | 'contours' | 'huts' | 'peaks'>>;

export interface ControllerState {
    /** Signed-in map only, never included in persisted settings or trip records. */
    live?: import('../trips/live-friends').LiveFriends;
    /** The signed-in model or its bootstrap exhausted the lazy import attempts. */
    liveUnavailable?: boolean;
    /** The public route on show in the finder, whose decisions the page listens for (`record/updates.ts`). */
    openRoute?: string;
    ready: boolean;
    account: Discovered;
    recorder: RecorderState;
    sync: SyncState;
    settings: Settings;
    /** Access to third-party imagery, independent of any account or view-link layer preference. */
    satelliteAccess: 'disabled' | 'off' | 'allowed';
    /**
     * Layer and detail overrides from an opened `/kart` view link: kept beside `settings` so they are never written to
     * `localStorage` or the account, and survive `choices.adopt`. Pressing a switch saves that one setting and clears
     * only that key from the overlay.
     */
    viewOverlay: MapOverlay;
    zones: Zone[];
    /** The owner's walks on this device, the newest first; a guest's are the last three. */
    trips: TripRecord[];
    permission: 'unknown' | 'granted' | 'denied' | 'prompt';
    /** How many presses needed the position while the browser refused it: the screen answers each in the toast. */
    refusals: number;
    position: GeoFix | null;
    /** The device has said since the last fix that it cannot tell where it is: `position` is where it was. */
    positionLost: boolean;
    locate: 'off' | 'follow' | 'released';
    dialog: Dialog | null;
    /** The finder (Find routes) or the settings; one at a time. */
    panel: 'none' | 'settings' | 'finder';
    /** A hidden zone being placed on the map: the settings are closed to show it, and the radius is what the circle shows. */
    placing: { radius: number } | null;
    /** The zone that is being removed from uploaded trips, and how many trips are gone through; `total` is 0 until it is known. */
    cleaning: { id: number; looked: number; total: number } | null;
    /**
     * The share sheet the review asked for: the trip's uuid, or null. The screen asks (`askShare`) and the PAGE brings the sheet
     * (`pages/Map.vue`, `ShareHost.vue`: its code and texts are fetched only then); `failures` counts the times it could not, and
     * the screen says each in the toast.
     */
    sharing: { uuid: string | null; failures: number };
    notes: Notes;
}

export interface Controller {
    readonly state: ControllerState;
    readonly recorder: Recorder;
    readonly sync: Sync;
    /** The account's other trips: ghosts, the finder's groups, the review, following and the heatmap (`trips/model.ts`). */
    readonly trips: Trips;
    /**
     * What the share sheet of the review asks of the account (the same client the rest of the screen uses, so that a
     * test's fake is the sheet's too).
     */
    readonly shares: ShareApi & FavouriteApi & RouteApi;
    /** What the route catalogue's gate reads, as it is now (`routes/discovery.ts`). */
    gateState(): Promise<GateState>;
    /**
     * The browser's sign-in as far as it is the page's account: the same text until that account is signed out or another one
     * in, in any tab, and `null` once the browser remembers someone else. Something kept to be said later is said under it.
     */
    signIn(): string | null;
    /** What the trimmer needs of the device and the account (`record/trim-save.ts`, which travels with the trimmer). */
    readonly trimming: TrimDeps & { changed(uuid: string): Promise<void> };
    init(): Promise<void>;
    /** The device choice, or the effective choice for this walk. A guest always gets `never`. */
    uploadMode(uuid?: string): UploadMode;
    /** Authorize this account's current walk to upload without changing the device setting or sharing it. */
    uploadThisWalk(uuid: string): Promise<boolean>;
    /** A direct Share request can register this walk before the first shareable fix. */
    prepareWalk(uuid: string, current: () => boolean): Promise<void>;
    pressRecord(): Promise<void>;
    stop(): Promise<void>;
    /** The pause button: pauses a recording walk and continues a paused one. Not held by the permission (R13). */
    pressPause(): Promise<void>;
    /** The Finish button: opens the dialog and changes nothing else. Not while another question is up, nor with no walk. */
    openFinish(): void;
    /** Back: from the confirmation to the dialog, from the dialog out. */
    closeFinish(): void;
    /** The Discard button of the dialog: asks the one confirmation. */
    requestDiscard(): Promise<void>;
    /** The confirmation's Discard: deletes the walk here and, where the server may hold it, there (offline too). */
    confirmDiscard(): Promise<void>;
    /** Save: ends the walk with `typed` as its name (tidied; empty is none). Not with fewer than two fixes. */
    saveFinish(typed: string): Promise<SaveResult>;
    /** Download GPX in the dialog: the device's original fixes, hidden ones too, and nothing is ended. */
    downloadWalk(typed: string): Promise<void>;
    /** The name the trip gets without one (its day, as the device writes it): the field's placeholder. Empty with no walk. */
    walkName(): string;
    answerPausedReminder(answer: 'continue' | 'finish'): Promise<void>;
    /** The page's beat: looks at the wall clock for the pause reminder and shows it when nothing else is asked. */
    tick(): void;
    /** The walk's numbers at `now`, or `null` while there is no walk. */
    numbers(now?: number): Numbers | null;
    answerZoneOffer(answer: 'add' | 'skip'): Promise<void>;
    answerGuestLimit(answer: 'export' | 'signin' | 'continue'): Promise<void>;
    answerAdopt(yes: boolean): Promise<void>;
    answerStill(answer: 'stop' | 'continue'): Promise<void>;
    answerResume(answer: 'stop' | 'continue'): Promise<void>;
    pressLocate(): void;
    /** A pan, rotate or pinch of the map: follow ends. */
    releaseFollow(): void;
    /** The person chose: kept on the device, and a choice of the layers panel on the account too. */
    setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void;
    /** Applies a `/kart` view link's layer and detail choices beside `state.settings` without saving them. */
    setViewOverlay(overlay: MapOverlay): void;
    /** Shows My tracks for as long as the page lives, whatever the person chose: what they chose stays what is kept. */
    showTracks(): void;
    /** Starts placing a zone: the settings close so that the map shows. */
    startPlacing(): void;
    setPlacingRadius(radius: number): void;
    cancelPlacing(): void;
    /** Makes the zone at `place` with the radius chosen, and goes back to the settings. */
    confirmPlacing(place: { lat: number; lon: number }): Promise<Zone | undefined>;
    addZone(place: { lat: number; lon: number; radius: number; name?: string }): Promise<Zone | undefined>;
    resizeZone(id: number, radius: number): Promise<Zone | undefined>;
    removeZone(id: number): Promise<void>;
    /** "Remove this area from trips already uploaded". It takes minutes where there are many: `state.cleaning` tells how far. */
    cleanZone(id: number): Promise<void>;
    exportTrip(uuid: string): Promise<void>;
    /**
     * The lines of My tracks (R41): the owner's finished trips on this device, without the fixes flagged hidden
     * (`record/tracks.ts`). The lines of each trip are read once and kept by its `uuid` (a finished trip's fixes do not change),
     * so a round of the upload that changes nothing reads nothing.
     */
    tracks(): Promise<Array<Array<[number, number]>>>;
    /** The `uuid`s `tracks()` draws, newest first: what the map compares to know whether its lines are still right. */
    trackIds(): string[];
    /** One finished trip's lines (the same read as `tracks()`): the saved trip's, which a fit frames (R37). */
    trackOf(uuid: string): Promise<Array<Array<[number, number]>>>;
    /**
     * The hidden zones as stored now, before the server is told anything about a place on the map (R19), or `null` where they
     * cannot be read: then nothing is told.
     */
    zonesNow(): Promise<readonly Zone[] | null>;
    /** Sends what is due, and reads the list of trips again. */
    syncNow(): Promise<void>;
    /** Reads the account's list of trips (deleted elsewhere leave this device). */
    refreshServerTrips(): Promise<void>;
    /**
     * An answer of `/account/me` that came after the page had gone on without it (or from a retry): the account is now known, and
     * the walks are shown and sent for it, or a deleted account's are gone.
     */
    accountFound(found: Discovered): Promise<void>;
    /** Give a current account refusal to this session's account discovery. */
    refused?(message: string, viewer: number, generation: number): Promise<void>;
    /**
     * The page is going: the position is no longer asked for, the trips' timers stop and nothing in flight writes. A walk being
     * recorded stays in the store as running (`Recorder.suspend`); its end is `stop`, a person's choice.
     */
    dispose(): void;
    /** Another tab changed the zones (a `storage` event): they are read again, so that a recording here is cut by them. */
    zonesChanged(): Promise<void>;
    /** Another tab changed the upload preference. */
    settingsChanged(): Promise<void>;
    /**
     * Another tab changed the remembered account (a `storage` event): this page drops to unconfirmed if it is no longer its own.
     */
    accountChanged(): Promise<void>;
    /** A guarded read proved the browser's cookie no longer belongs to the displayed account. */
    accountMismatch(): Promise<void>;
    /** Lock previously displayed device data as soon as its owner's deletion is proven, before cleanup can stall. */
    lockDeleted(deleted: Owner): void;
    /** The lazy Friends view supplies a guarded read while its viewer remains mounted. */
    refreshBadges?: () => Promise<Reply>;
    /** The lazy panel re-reads only while open. Superseded activity must never replace more recent rows. */
    refreshFriends?: (fresh: Fresh) => Promise<void>;
    /** Number of list and expanded activity reads needed by the next passive refresh. */
    friendsReadCost?: () => number;
    /** A pending Stop remains visible independently of the optional live map. */
    readonly withdrawals: ReturnType<typeof createWithdrawals>;
    /** Fence the recovered owner's walk even before the optional live controls load. */
    stopRecoveredSharing(): Promise<void>;
    /** Check if a discarded walk still awaits its server-side deletion after losing the local trip row. */
    withdrawalPending(uuid: string): Promise<boolean | undefined>;
    /** Logout may end only a visible walk with no pending Save or Discard. */
    canLogout(): boolean;
    /** End the walk and send queued changes before signing out. */
    logout(): Promise<void>;
    requestRemoveAll(): Promise<void>;
    confirmRemoveAll(): Promise<void>;
    closeDialog(): void;
    openPanel(panel: ControllerState['panel']): void;
    /** The review's "Share": the page is asked for the share sheet of this trip (`state.sharing`). */
    askShare(uuid: string): void;
    /** The sheet was closed: no question is open. */
    closeShare(): void;
    /** The sheet could not be brought (offline): the question is withdrawn and counted, for the screen to say. */
    shareFailed(): void;
}
