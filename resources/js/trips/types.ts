// What the trips of the map page are made of: what the page hands them (`TripsDeps`), what the screen reads (`TripsState`) and
// what it may ask for (`Trips`). `model.ts` puts them together.
import type { I18n } from '../i18n';
import type { FollowStatus, GoalChoice, RecordCore, ToGoal } from '../record/core';
import type { Reply } from '../record/sync';
import type { Fix, GeoFix, Settings, TripRecord } from '../record/types';
import type { ProfileSample } from '../routes/contract';
import type { BrowseApi, Ghost, HeatTrail, Lines, ListedTrip, SharedApi, SharedListed, TripMarker } from './api';
import type { Box } from './geometry';
import type { watchShare } from './share-watch';

/** The map's own box and zoom once it has settled. */
export interface SettledView extends Box {
    zoom: number;
}

/** What the page hands the trips (the controller builds it from its own parts). */
export interface TripsDeps {
    api: BrowseApi & SharedApi & { list(query: { since?: string; cursor?: string }): Promise<Reply> };
    /** The list of what friends shared was seen (the server cleared its count): the menu's badge for it goes too. */
    sharedSeen(before?: unknown, bounded?: boolean): void;
    /** Snapshot of the current badge object to detect another read during acknowledgement. */
    badges?(): unknown;
    /** The core, or `null` when it will not load: nothing follows without it, and "Nearby" is empty. */
    core(): Promise<RecordCore | null>;
    /** Fetches the core before it is needed, where that costs nobody anything; nothing is said when it does not come. */
    coreAhead?(): void;
    /** The account is confirmed for this page: `/account/trips/*` answers for it. */
    signedIn(): boolean;
    /** Capture viewer ownership independently of visibility, open panels and socket request freshness. */
    sharedViewer?(): () => boolean;
    /** Whether a walk is recorded or paused: no ghost is opened then (the walk is the picture). */
    walking: () => boolean;
    position(): GeoFix | null;
    /**
     * What the server may be asked about the lines in `box` (R19, `boxForServer`): a large box widened to a coarse grid, a small
     * one as it is, or `null` where it would tell the server where a hidden zone is. It fails closed.
     */
    serverBox(box: Box): Promise<Box | null>;
    /** The trips the person deleted whose delete the server has not answered yet: they are not shown again meanwhile. */
    discarded(): Promise<ReadonlySet<string>>;
    /** Keeps the clock of a followed link up to date while the page is visible and no walk is recorded. */
    watchShare: typeof watchShare;
    /** Starts the position's watch when it was not wanted before (following needs fixes). */
    wantPosition(): void;
    settings(): Settings;
    device: {
        trips(): TripRecord[];
        /** The `uuid`s of the finished trips My tracks draws from the device (the newest few). */
        trackIds(): string[];
        lines(uuid: string): Promise<Lines>;
        fixes(uuid: string): Promise<Fix[]>;
    };
    /** Closes the finder (a review opens over the map). */
    closeFinder(): void;
    /** What the screen does with a trip of the device and a trip of the server. */
    renameSaved(uuid: string, name: string): Promise<'ok' | 'invalid' | 'gone' | 'failed'>;
    deleteSaved(uuid: string, onDevice?: boolean): Promise<void | false | 'storage' | 'changed'>;
    exportDevice(uuid: string): Promise<void>;
    t: I18n['t'];
}

/** One place of the profile: where on the map, how high and how far along the trip. */
export interface Sample {
    at: [number, number];
    ele: number | null;
    alongM: number;
}

/** The numbers and the line of a trip in review, from the device or the server. */
export interface ReviewTrip {
    uuid: string;
    name: string;
    startedAtMs: number;
    /** The recorded end includes pauses. A walk still in progress has no end. */
    endedAtMs: number | null;
    /** Local clock offset where the walk started, in seconds east of UTC. */
    utcOffsetS: number;
    distanceM: number | null;
    ascentM: number | null;
    durationS: number | null;
    /** Every segment of the line, at most `ROUTE_POINTS` points in all: what is drawn and what is followed. */
    segments: Lines;
    /** At most 300 places along the line, in order (the profile's samples): where the handle's dot can be. */
    samples: Sample[];
    /** The device holds the walk: its GPX is the original, and a delete takes it off the device. */
    onDevice: boolean;
    /** The server may hold it: a rename and a delete go there too. (Not a friend's trip: that is the friend's.) */
    onServer: boolean;
    /** Still being recorded on another device: it has no end to cut yet. */
    running?: boolean;
    /** The cut of a walk of this device as it was read (`cutKey`); not set for one that is whole or the server's. */
    cut?: string;
    /**
     * A trip a friend shared: the sharer's name and whether the share allows the GPX. It is the **cut** trip that was read
     * (the policy cut it on the server), has no rename, delete, share or page of ours, and its GPX is the server's file or none.
     * `null` for the account's own trip.
     */
    shared: { owner: string; gpx: boolean } | null;
    /** Only the local, permission-checked review can offer simulated replay. */
    preview?: boolean;
    /** The server grant used for this cut, applied only after the read passes its generation check. */
    authorization?: { grant: string; until?: number };
}

export interface Review {
    uuid: string;
    status: 'loading' | 'ready' | 'failed';
    trip: ReviewTrip | null;
    /** 0 to 1 along the samples (the profile's horizontal axis). */
    progress: number;
    playing: boolean;
    /**
     * The review is the trimmer ("Trim turen"): `loading` while it is on its way, `shown` once it draws the cut itself (the
     * review's own line is then off the map), `saving` while the server is asked.
     */
    trimming?: 'loading' | 'shown' | 'saving';
    /** The trimmer opens with the suggestion for the end already taken (R45); nothing is saved by that. */
    suggest?: boolean;
}

/** A place the map names on a line that has a direction, with its words in the page's language ("Start", "Turn back here"). */
export interface CourseMark {
    at: [number, number];
    text: string;
    /**
     * What it is called where the next one is so close on the screen that their words would lie on one
     * another: that one then has none.
     */
    near?: string;
}

/** A public outing of the route catalogue, with the revision that was reviewed. It is nobody's trip. */
export interface Outing {
    id: string;
    revision: string;
    start: [number, number];
    marks: CourseMark[];
    /** It comes back the way it went out: `segments` is the way out alone. */
    returns?: boolean;
    /** Whose data it is, as the map's own credits show it while the line is drawn (`mapCredit` in `routes/credit.ts`). */
    credit: string;
}

/** Read-only facts retained for a single follow, never stored with the walk being recorded. */
export interface FollowFacts {
    distanceM?: number | null;
    ascentM?: number | null;
    durationS?: number | null;
    startedAtMs?: number;
    heights?: number[];
    /** The published route's own samples and text. No account or catalogue lookup is needed on the walk. */
    profile?: ProfileSample[];
    byline?: string;
    description?: string;
    places?: { label: string; note: string | null }[];
    /** What was changed in this version, in the walker's words. */
    changes?: string;
    /** The language of the walker's words, where it is known and not the page's. */
    lang?: string;
    /** For a network, the combined length of mapped stretches has a different label. */
    mapped?: string;
    /** Public attribution or a friend's permitted byline, in the page's language. */
    notes?: string[];
}

/** An outing to follow: the whole line, for the core alone, and a lighter one to draw. */
export interface FollowableOuting extends Outing {
    facts?: FollowFacts;
    name: string;
    line: Lines;
    /**
     * Of a route that branches or lies in loose parts: how long each line of `line` is. It is followed as its
     * lines, with no way through it.
     */
    lengths?: number[];
    /** Of one that comes back the same way, the way out alone. Of one that branches a line for each of `line`. */
    segments: Lines;
}

/** How far along the route somebody is, and how far it is along it to each end. */
export type Along = Pick<FollowStatus, 'alongM' | 'toStartM' | 'toEndM'>;

/**
 * What the last position says of the route: how far off it they are and where, and how far along it,
 * where there is a way through it.
 */
export type SeenRoute = Pick<FollowStatus, 'awayM' | 'nearest' | 'off'> & { along: Along | null };

/** A route being followed (R27). */
export interface Follow {
    /**
     * By what right it is followed: a trip of one's own or a friend's, a share link, or a public
     * outing. Each ends by its own rules.
     */
    source: 'trip' | 'link' | 'outing';
    /** A trip read on a friend's grant cannot be attached to our public walk. */
    shared?: boolean;
    /** Only our own account walk has a private album. A device-only UUID must stay on the device. */
    onServer?: boolean;
    /** The trip's `uuid`, the link's code or the outing's id: which of them `source` says. */
    uuid: string;
    name: string;
    /**
     * The route as it is drawn, in its own colour. The line that is followed is the core's alone (an
     * outing's has far more places).
     */
    segments: Lines;
    outing?: Outing;
    facts?: FollowFacts;
    /**
     * The one way through it, from its start to its end; `closed` where they are one place (a loop, an out-and-back). `null` for
     * a route that branches or lies in loose parts: it has no ends, no direction, no goal and no length to
     * go, and nothing says that it has.
     */
    way: { lengthM: number; closed: boolean } | null;
    /** `null` before the first position. */
    seen: SeenRoute | null;
    /** What of it has been walked, cut out of `segments`. Another array only when there is more of it to draw. */
    walked: Lines;
    /** The goal the person has chosen, if any: an end of the route, or a place on it. */
    goal: 'start' | 'end' | 'place' | null;
    /** How it stands with it; `null` without one, and before the first position. */
    toGoal: ToGoal | null;
    /** The way from the person to the goal along the route, for the arrows. */
    towards: Lines;
    /** "Tell me if I leave the route". Off until the person turns it on or chooses a goal. */
    tell: boolean;
    /** How many times it was told that the walker left the route and came back: a count, so that the same twice is told twice. */
    strays: number;
    returns: number;
    /** How many goals have been reached: each goes by itself. */
    reached: number;
}

export type HeatStatus = 'off' | 'loading' | 'ready' | 'too-wide' | 'failed';

/** What the screen reads. */
export interface TripsState {
    /** The account's trips the server drew a line for that the device does not hold, newest first. */
    ghosts: Ghost[];
    /** The account's own list (first page), for the finder's rows of trips this device does not hold. */
    listed: ListedTrip[];
    /**
     * What friends shared with this account, unseen first, then newest share first (the finder's "Shared with me").
     * Their lines come with the review.
     */
    shared: SharedListed[];
    /** The pictures of the device's own trips for the finder's rows. */
    pictures: Record<string, Lines>;
    /** How far each trip is from the position, in metres, for those within `NEARBY_M` (R39). */
    away: Record<string, number>;
    /** `failed`: the account's trips could not be read, so what is missing from the lists is not known. */
    finder: 'idle' | 'loading' | 'ready' | 'failed';
    /** What friends shared could not be read, or could not be confirmed in time: some or all of it is missing from `shared`. */
    sharedUnread: boolean;
    review: Review | null;
    follow: Follow | null;
    /** How many times a route ended because its link was withdrawn or ran out: the screen says each in the toast. */
    linksEnded: number;
    /** How many times a route ended that nobody ended and no right ran out for: the screen says each in the toast. */
    followLost: number;
    /** Goes up when all of it is taken away: the session is over, the account went, or everything was removed. */
    dropped: number;
    /**
     * How many times the page itself took a friend's route away, since it could not show it any more (the share was taken back
     * or changed, or nothing could be confirmed): the screen says each in the toast, without saying what the friend did.
     * Back to nothing when the session ends or the account changes: what had not been said yet is then not said.
     */
    followHidden: number;
    heat: { status: HeatStatus; trails: HeatTrail[] | null };
}

/** One row of the finder (R39). */
export interface FinderRow {
    uuid: string;
    name: string;
    startedAtMs: number | null;
    distanceM: number | null;
    lines: Lines | null;
    state: 'recording' | 'done';
    /** A trip being recorded cannot be reviewed. */
    openable: boolean;
    /** Metres from the position to the trip's nearest point, for a Nearby row. */
    awayM: number | null;
    /** When a trip on another device that is not ended was last heard from, once it has been quiet for long. */
    heardAtMs: number | null;
    /** A shared trip's route in a few points, for the row's drawing alone: it is never drawn on the map. */
    picture?: Lines | null;
    /** The sharer's name for a "Shared with me" row: the row's "place" (R39). `null` for every other row. */
    owner: string | null;
}

/** The finder's groups. A group with no rows is not drawn. */
export interface FinderGroups {
    nearby: FinderRow[];
    mine: FinderRow[];
    shared: FinderRow[];
    /** Whether there is a position to be near: "no routes nearby" is said only then. */
    hasPosition: boolean;
}

export interface Trips {
    readonly state: TripsState;
    /**
     * What My tracks draws (R41), as a key that changes when the lines, the footprints or a name do: the map is given new data
     * only then, so a round of the upload that changes nothing redraws nothing. `''` for nothing.
     */
    tracksKey(): string;
    /**
     * The lines of My tracks (the device's own trips, then the server's the device does not hold), the trip each belongs to
     * (`owners[i]` for `lines[i]`, for a press on a line) and the footprints at their starts.
     */
    tracksView(): Promise<{ lines: Lines; owners: string[]; markers: TripMarker[] }>;
    /** The map has settled on a view: asks the server for its ghosts and its heat, once the view has stood still. */
    viewSettled(view: SettledView): void;
    /** The switches changed (My tracks, the heatmap, the friends): asks again at once for the last view. */
    refresh(layer?: 'all' | 'tracks' | 'heat'): Promise<void>;
    /** Remember a queued or confirmed delete so this sync can refresh the heat once for all of them. */
    trackDelete(uuid: string): void;
    /** After an upload, refresh the heat if a walk was sent or one of the queued deletes was acknowledged. */
    uploaded(waiting: readonly string[]): Promise<void>;
    /**
     * The finder opened: reads the list, the pictures and what is nearby. `again`: it was open and "Try again" was pressed, so
     * what it says is missing stays said until it is there.
     */
    loadFinder(again?: boolean): Promise<void>;
    /** A list that arrives after the finder closes was never shown. */
    cancelSeen(): void;
    /** Invalidate older reads immediately without extending the first unresolved permission deadline. */
    sharedHint(current: () => boolean): void;
    /** Transfer an existing deadline before the replacement subscriber awaits its handshake. */
    resumeSharedCheck(current: () => boolean): void;
    /** Socket loss also invalidates a pending check started by Friends, without touching a settled route. */
    retirePendingShared(): void;
    /** Whether a recording Follow needs a permission decision, including when its baseline is missing. */
    checkingSharedFollow(): boolean;
    /** Recheck cached grants without acknowledging the list. False means superseded without a decision. */
    refreshShared(current: () => boolean, revision?: Promise<string | undefined>): Promise<number | void | false>;
    /**
     * Clears only private friend data, when disconnected or suspended. `sessionOver`: taken away because the account is
     * leaving, so nothing is said of a friend's followed route.
     */
    concealShared(sessionOver?: boolean): void;
    finderRows(): FinderGroups;
    /** `trim` opens it as the trimmer, for a trip the person may cut; `suggest` with the end's suggestion taken. */
    openReview(uuid: string, options?: { trim?: boolean; suggest?: boolean }): Promise<void>;
    closeReview(): void;
    /** Turns the open review into the trimmer and back; nothing is cut by it. */
    setTrimming(trimming?: Review['trimming']): void;
    /** What was read of a trip may no longer hold (a cut was not answered): the next look reads it again. */
    forgetRead(uuid: string): void;
    /** A trip was cut: its line and numbers are read again, in place when it is in review. */
    reread(uuid: string): Promise<void>;
    /** Forget a revoked replay cut and invalidate only its outstanding review and Follow reads. */
    forgetPreview?(uuid: string): void;
    /** The handle: moves the dot, and stops the play (a touch on the handle stops it). */
    setProgress(progress: number): void;
    togglePlay(): void;
    /**
     * Follows a trip in place of what is followed. `false` when it cannot be, and the route followed before goes on; `undefined`
     * when the person has pressed Stop or chosen another route meanwhile, or is told that the one before is
     * lost, so there is nothing to say.
     */
    startFollow(uuid: string): Promise<boolean | undefined>;
    /** "Walk the same trip": follows the cut trip a share code reads, with no account. It answers as `startFollow`. */
    startFollowShared(code: string): Promise<boolean | undefined>;
    /**
     * Follows a public outing. `read` fetches and checks its line, or resolves to `null` when it cannot be followed; `wanted`
     * says, as the last thing before the switch, whether the person still looks at the outing they pressed Follow on. `'dropped'`
     * is no failure: they went on to something else, a walk began or the account changed. Of Stop, another start and the account
     * it is told at once, whatever `read` is waiting for.
     */
    startFollowOuting(
        read: (core: RecordCore) => Promise<FollowableOuting | null>,
        wanted: () => boolean,
    ): Promise<'followed' | 'failed' | 'dropped'>;
    /** Stop: ends the route that is followed, and any start that is on its way. */
    stopFollow(): void;
    /** Chooses a goal on the route that is followed, or none. A goal turns "Tell me" on, and none turns it off. */
    aimFollow(goal: GoalChoice | null): void;
    /** "Tell me if I leave the route". */
    tellFollow(on: boolean): void;
    /** A fix of the position, for the route being followed. */
    fix(fix: GeoFix): void;
    rename(uuid: string, typed: string): Promise<'ok' | 'invalid' | 'gone' | 'failed'>;
    /** A deferred deletion leaves the review, follow and device originals intact. */
    remove(uuid: string): Promise<void | false | 'storage' | 'changed'>;
    /** The device's GPX of a reviewed trip; for a trip of the server the screen links to the file. */
    exportDevice(uuid: string): Promise<void>;
    /** The account changed (or went): nothing of the old one stays. */
    reset(): void;
    /** The page is going: the same, so that no timer fires and no answer in flight writes after it. */
    dispose(): void;
}
