// The words of recording, shared by the recorder, the store, the upload queue and the screen: plain data, no behaviour.
//
// Everything a walk leaves on this device is one of these. The originals (`Fix`, every fix the GPS gave) and the
// upload queue (`QueueEntry`, the same fixes after the hidden zones cut them) are two tables on purpose: the queue
// never reads the originals (`docs/map-screen.md`, R19), so a zone cannot be bypassed by a bug in the sync.

/** A place on the earth in degrees (WGS 84). */
export interface LatLon {
    lat: number;
    lon: number;
}

/** Metres between two places. The page passes the core's (`record/core.ts`, WebAssembly); a test passes its own. */
export type Metres = (from: LatLon, to: LatLon) => number;

/** Whose a walk is: `guest` (nobody was signed in) or `a<id>` (an account's number): R23's lock. */
export type Owner = string;

export const GUEST: Owner = 'guest';

/** The owner of the account `id`. */
export const accountOwner = (id: number): Owner => `a${id}`;

/** One fix as the browser's Geolocation API gave it, kept as the contract's point keys (`docs/app-api.md`, "One point"). */
export interface GeoFix extends LatLon {
    /** When the fix was taken, UTC milliseconds. */
    t: number;
    /** Metres above mean sea level: the browser's `altitude` is, so it is kept where it is there. */
    ele?: number;
    h_acc?: number;
    v_acc?: number;
    /** Metres per second. */
    speed?: number;
    /** Degrees from north, 0 up to but not 360. */
    bearing?: number;
}

/** An original: a fix and where it stands in its walk. `n` counts from 0 over every fix of the walk, hidden ones included. */
export interface Fix extends GeoFix {
    n: number;
    /** Inside a hidden zone (R19): kept here, never queued. */
    hidden: boolean;
    /** The first fix after a break (a restart, R15): a break in the original and in the upload. */
    gap?: boolean;
    /** An unsampled hidden position breaks the upload even when the local line continues. */
    uploadBreak?: boolean;
}

/** What is sent for one fix: the contract's point without its `seq`, which is the entry's place in the queue. */
export interface WirePoint extends GeoFix {
    new_segment?: true;
}

/**
 * A fix after the zones cut, waiting for the server (or, for a guest, for the day they sign in).
 * `n` is the original it came from.
 */
export interface QueueEntry {
    n: number;
    point: WirePoint;
}

/**
 * Why the upload leaves a walk alone: `rejected` (the server will not take the trip: the screen says so) or `gone` (the server
 * deleted it, and the list of trips takes it away from this device: nothing to say).
 */
export type UploadFailure = 'rejected' | 'gone';

/** The first and the last fix that are kept of a saved walk, by `Fix.n`; an end left out is not cut. */
export interface CutFixes {
    /** A correction can remove an interior span, and a later undo can put it back. */
    version?: number;
    updated?: string;
    removed?: number[];
    gaps?: number[];
    /** Corrected coordinates by local fix number. Never overwrite the measured originals. */
    moved?: Record<number, LatLon>;
    fromN?: number;
    toN?: number;
}

/**
 * What was cut off a sent walk ("Trim turen"), here or in another browser (`followCut` in `library.ts`): the fixes outside it
 * are left out of this device's line and numbers, and stay among the originals. The times and numbers are the server's.
 */
export interface Cut extends CutFixes {
    startedAtMs: number;
    endedAtMs: number;
    distanceM?: number;
    ascentM?: number;
    durationS?: number;
}

/** The owner's walking totals from the server, separate from the recording kept on this device. */
export interface WalkSummary {
    distance_m: number;
    moving_s: number;
    steps: number | null;
    ascent_m: number | null;
    active_kcal: number | null;
}

/** A walk on this device. */
export interface TripRecord {
    cut?: Cut;
    /** This walk may upload during recording until the device's upload preference changes. No audience is implied. */
    uploadOnce?: { owner: Owner; uuid: string; mode: 'never' | 'after'; version?: string; fence: string | null };
    /** Private recorder state lives only with this walk in the device store. */
    device?: import('./publication').Device;
    /** Epoch to renew, or to withdraw before the next upload. */
    publication?: import('./publication').Publication;
    /** An explicit Stop cancels decisions queued before any publication existed. */
    cancelledConsent?: string;
    /** The live share of this walk ended without the person's Stop: the map says so until the walk is shared again. */
    sharingEnded?: true;
    uuid: string;
    owner: Owner;
    startedAtMs: number;
    /** Set when the walk has ended (the stop button, or where the movement ended). */
    endedAtMs?: number;
    running: boolean;
    utcOffsetS: number;
    /** The language the end request names, so the server names the trip in it. */
    lang: string;
    /** The server's name once it has one; a guest's trip is named by the date alone, made here. */
    name?: string;
    /** The number the next fix will have (`Fix.n`). */
    nextN: number;
    /** The time of the latest fix, by the device's clock and never after it: for the gap after a reload (R15). */
    lastFixMs: number;
    /** The whole walk's distance in metres, hidden stretches included (the number the bar shows, R36). */
    distanceM: number;
    // The running time and the pause (R13). The time is `runMs` plus, while the clock runs, the time since `clockFromMs`
    // (`runningMs` in `recorder.ts`), so a reload or a pause that lasts for days changes nothing:
    /**
     * The running time in milliseconds up to `clockFromMs`, or all of it while the clock is stopped. Waiting
     * for GPS and pauses are not in it.
     */
    runMs: number;
    /**
     * When the clock last started (the first kept fix, a Continue); none while it is stopped (waiting for GPS,
     * paused, asking after a long gap).
     */
    clockFromMs?: number;
    /** While the walk is paused, the moment of the press on the wall clock. Its presence is what "paused" means on the device. */
    pausedAtMs?: number;
    /** The 30-minute reminder of this pause was given (once for each pause, also across a closed page). */
    pauseReminded?: boolean;
    /**
     * The name the person gave the walk on this device (R37). It goes with the end, and the server never replaces it by itself.
     * A later name from the server, one the person gave elsewhere, takes its place (`followName` in `library.ts`).
     */
    typedName?: string;
    // What the sync has done with it:
    /**
     * The `PUT` that makes the trip on the server was sent, whether or not its answer came: the server may hold the trip, so a
     * discard (R13) must delete it there too. `created` is only "answered".
     */
    putSent?: boolean;
    /** Shared before a fix was available. The first visible point will set the account's start time. */
    pendingStart?: boolean;
    /** The server has this trip (a `PUT` was answered). */
    created: boolean;
    /** The number the server wants next; the queue's entries before it are sent. */
    nextSeq: number;
    /**
     * The end of the batch that was sent and not answered (a lost reply, a 5xx): the server may already hold the points before
     * it, so `nextSeq` may be behind the server's. A zone cut leaves the queue below it alone, or the numbers after the cut would
     * fall under the server's `next_seq` and be ignored. Cleared by any answer that says where the server stands.
     */
    maybeSentTo?: number;
    /** A checkpoint that prevents an outstanding batch from reusing numbers after a zone cut. */
    uploadEpoch?: number;
    /** Accepted ranges removed after a lost reply. A later still-stop may land in any of these gaps. */
    hiddenRanges?: Array<[number, number]>;
    /** A still-stop shortened an uncertain batch. Block delayed writes before deleting its tail. */
    truncatedUpload?: boolean;
    /** The `PATCH` that ends the trip was answered. */
    endSent: boolean;
    /** Stretches of `seq` to delete on the server before anything else (R14, the stretch after the movement ended). */
    pendingDeletes: Array<[number, number]>;
    /** The server refused this trip for good; the sync leaves it alone. */
    failed?: UploadFailure;
}

/** A hidden zone (R19, R20). Never sent anywhere. */
export interface Zone extends LatLon {
    id: number;
    name?: string;
    /** The circle the person drew, 100 to 1000 m. */
    radius: number;
    /**
     * The random shift fixed when the zone was made: a direction (degrees from north) and a length as a FRACTION of the
     * radius, 0.3 to 0.6 (R20). A fraction and not metres, so that a zone resized from 100 m to 1 km keeps its bearing and
     * its place in that range instead of a shift a tenth as long.
     */
    shift: { bearing: number; fraction: number };
}

/** When the device uploads (R25). */
export type UploadMode = 'live' | 'after' | 'never';

/** The settings that stay on this device (R25; the browser has no mobile-data switch and no optional sensors). */
export interface Settings {
    upload: UploadMode;
    /** Seconds between two kept fixes: 10, 5 or 2. */
    interval: 10 | 5 | 2;
    /** Keep the screen on while recording (the wake lock). */
    screen: boolean;
    layer: 'outdoor' | 'satellite';
    /** Public routes from the catalogue and walkers, separate from My tracks (R35). */
    routes: boolean;
    heat: boolean;
    heatFriends: boolean;
    /** My tracks: the owner's trips of this device drawn on the map (R41). On by default. */
    tracks: boolean;
    /**
     * The details a person can take off the map (R35): contour lines, huts and peaks. On by default,
     * as a map for walking has them.
     */
    contours: boolean;
    huts: boolean;
    peaks: boolean;
    /** NVE's avalanche warnings as a layer of the map (R52). Off until pressed on. */
    avalanche: boolean;
    /** NVE's flood and landslide warnings, a layer each (R52). Off until pressed on. */
    flood: boolean;
    landslide: boolean;
    /** Buttons on the map for moving and turning it (`MapPad.vue`). Off until asked for, and this device's alone. */
    pad: boolean;
    /** The person has pressed OK on Satellite's credits (R42): they start as the button from then on. */
    creditsRead: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
    upload: 'live',
    interval: 5,
    screen: true,
    layer: 'outdoor',
    routes: true,
    heat: false,
    heatFriends: false,
    tracks: true,
    contours: true,
    huts: true,
    peaks: true,
    avalanche: false,
    flood: false,
    landslide: false,
    pad: false,
    creditsRead: false,
};

/** What the account says about itself (`GET me`, `docs/app-api.md`). */
export interface Me {
    /** Only the signed-in web account can offer a link into moderation. */
    admin?: boolean;
    user: { id: number; name: string; username: string; email: string };
    settings: {
        share_hide_ends_m: number;
        share_gpx: boolean;
        share_link_days?: number;
        accept_friend_requests: boolean;
        /** What was chosen in the layers panel, only what was (`record/map-choices.ts`). */
        map?: Record<string, unknown>;
    };
    badges: { friend_requests: number; shared_trips: number; pending_reviews?: number };
    server_time: string;
}

/** The map needs both counts. A truncated response cannot safely replace a confirmed viewer. */
export function validBadges(value: Me['badges'] | undefined): value is Me['badges'] {
    return (
        !!value &&
        Number.isSafeInteger(value.friend_requests) &&
        value.friend_requests >= 0 &&
        Number.isSafeInteger(value.shared_trips) &&
        value.shared_trips >= 0 &&
        (value.pending_reviews === undefined ||
            (Number.isSafeInteger(value.pending_reviews) && value.pending_reviews >= 0))
    );
}
