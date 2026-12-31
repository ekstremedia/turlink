// The trips of the map page that the person did not just record: the ghosts of their other trips and the footprints at their
// starts (R41), the finder's groups (R39), the review a tap opens (R41), following a route (R27) and the heatmap (R30). The
// recorder and the upload are `record/controller.ts`'s; this joins what the SERVER knows about the account's trips
// (`trips/api.ts`) to what this DEVICE holds, and keeps one reactive `state` that the finder, the review, the bar of a followed
// route and the map draw from. Like the controller it knows nothing of the DOM: the requests, the core, the device's store, the
// position and the clock are handed in (`TripsDeps`), so a test drives every decision with plain fakes.
//
// Where a trip's line comes from, and why:
//   * a trip this DEVICE holds is read from the device's own originals (hidden fixes left out, as My tracks has always drawn
//     them): nothing is asked of the network for a walk the device made;
//   * any other trip of the account is read from the server, **through `/account`, which is the one policy that says who reads a
//     trip** (`TripPolicy`): this file has no other way to a trip. A trip a friend shared (the finder's "Shared with me") is
//     listed by `GET trips/shared` and read, when its review opens, by the same `GET trips/{uuid}`,
//     which answers the CUT trip for it.
// A view's ghosts are fetched when the view has settled (a pan or a zoom has stopped for `SETTLE_MS`), in a box larger than the
// view, and kept by `uuid`: a view inside a box asked for a minute ago asks nothing, so panning back (or a map that follows the
// person) costs no request. Nothing about other trips is asked while a walk is recorded (a box on the walker is a place). The box
// of the lines passes the hidden zones first (`TripsDeps.serverBox`). Heat always asks for a region, the same with a zone
// and without (`regionForServer`).
import { shallowReactive } from 'vue';
import type { RouteLines } from '../record/core';
import { tidyName } from '../record/format';
import { cutKey } from '../record/tracks';
import type { GeoFix } from '../record/types';
import { regionForServer } from '../record/zones';
import {
    isTooWide,
    parseGhosts,
    parseHeat,
    parseListed,
    parseSharedListed,
    type Ghost,
    type Lines,
    type TripMarker,
} from './api';
import { finderRows, ghostName } from './finder-rows';
import { createFollowing } from './following';
import { aroundBox, bboxText, heatFits, snapOut, widen, within, WORLD, type Box } from './geometry';
import { createPlay } from './play';
import { createReader, grant, nameOfDevice } from './reading';
import type { Review, ReviewTrip, SettledView, Trips, TripsDeps, TripsState } from './types';

/** How long the map must have stood still before the page asks the server about its view. */
export const SETTLE_MS = 350;
/** "Nearby" is this far from the position, to the nearest point of the line (R39). */
export const NEARBY_M = 10_000;
/** At most this many ghosts a request brings (the server's own default). */
const GHOSTS_PER_VIEW = 100;
/** A view's ghosts are asked for in a box this much of the view's size larger on every side. */
const VIEW_MARGIN = 0.5;
/** The same for the heat of a view, whose region is wider still (`regionForServer`). */
const HEAT_MARGIN = 0.25;
/**
 * The zoom only checks the size of the request. All zooms share the same geometry.
 */
const HEAT_FINEST_ZOOM = 13;
/** An answer is kept for a view this long (a trip made on another device in the meantime shows after it). */
const COVER_TTL_MS = 60_000;
/** Two zooms this close are the same one: over terrain a pan settles a few thousandths off where it began. */
const SAME_ZOOM = 0.05;
/** The boxes remembered as asked: panning back over a few places costs nothing. */
const COVERED_KEPT = 8;
/**
 * The finder's box round the position is sent on a grid this coarse, in degrees (5 km of latitude): never the person's own place.
 */
const NEARBY_GRID_DEG = 0.05;
/** The ghosts kept in all: the newest ones; a trip off the screen costs a request to bring back. */
const GHOSTS_KEPT = 300;
/** What a friend shared goes from the screen when nobody has confirmed it this long after a hint that it may have changed. */
const SHOWN_SHARED_MS = 2_000;
/** With nothing of a friend's to take away, the list has the time of any other request (`ME_TIMEOUT_MS`). */
const UNSHOWN_SHARED_MS = 15_000;
/** Trips of the device that the finder draws a picture of: each is a read of the store. */
const DEVICE_PICTURES = 30;

export function createTrips(deps: TripsDeps): Trips {
    const state = shallowReactive<TripsState>({
        ghosts: [],
        listed: [],
        shared: [],
        pictures: {},
        away: {},
        finder: 'idle',
        sharedUnread: false,
        review: null,
        follow: null,
        linksEnded: 0,
        followLost: 0,
        dropped: 0,
        followHidden: 0,
        heat: { status: 'off', trails: null },
    });

    let lastView: SettledView | null = null;
    let settle: ReturnType<typeof setTimeout> | undefined;
    let finderAsked = 0;
    /**
     * The account generation: `reset()` moves it on, and everything that waits for the network or the device checks it before it
     * writes, so that an answer for the account that went never shows under the one that came.
     */
    let epoch = 0;
    /**
     * The boxes the ghosts were asked for lately: a view inside one is not asked again (a map that follows the person moves at
     * every fix). `upTo`: the closest zoom the answer is enough for: any, unless it was cut off at its limit.
     */
    let coveredLines: Array<{ box: Box; at: number; upTo: number }> = [];
    /** Counts the stored lines replaced in place (`reread`), which the names in `tracksKey` do not tell. */
    let linesReplaced = 0;
    /** The last request and the walks already uploaded when it began. Its identity guards against stale replies. */
    let coveredHeat: { box: Box; friends: boolean; at: number; sent: Set<string> } | null = null;
    /** A walk held the question back. The map may no longer be moving when it ends. */
    let heatDue = false;
    /** A pan can replace the region while deletions are still queued. Remember them across requests. */
    let heatDeletes = new Set<string>();
    /** The last trips read for a review or a follow, by `uuid`, so that Follow after a review asks nothing again. */
    const loaded = new Map<string, ReviewTrip>();
    const versions = new Map<string, number>();
    const permissions = new Map<string, string>();
    let followingFriend: string | undefined;
    type Deadline = { until: number; timer: ReturnType<typeof setTimeout> };
    const expires = new Map<string, Deadline>();
    let listedRights = new Map<string, string>();
    let listedRevision: string | undefined;

    function deadline(uuid: string, until?: number) {
        clearTimeout(expires.get(uuid)?.timer);
        expires.delete(uuid);
        if (until === undefined) return;
        const left = until - Date.now();
        if (!(left > 0)) {
            forgetPreview(uuid);
            clearFriendHeat();
            return;
        }
        expires.set(uuid, { until, timer: setTimeout(() => deadline(uuid, until), Math.min(left, 2_000_000_000)) });
    }
    /** Overlapping list and detail reads may tighten the deadline. Only a later read may extend it. */
    function confirmDeadline(uuid: string, observed: Deadline | undefined, until?: number) {
        const active = expires.get(uuid);
        if (active && active !== observed && (until === undefined || until >= active.until)) return;
        deadline(uuid, until);
    }
    let sharedVersion = 0;
    /** `state.shared` is the server's whole last answer, and was not emptied since because nobody could confirm it. */
    let sharedKnown = false;
    /** Reads of that list on their way. One that was overtaken leaves it to the others to say what is missing. */
    let sharedReads = 0;
    let seenRequested = false;
    let reviewing: AbortController | undefined;
    let followingRead: { uuid: string; request: AbortController } | undefined;

    function evictShared(uuid: string) {
        deadline(uuid);
        permissions.delete(uuid);
        versions.set(uuid, (versions.get(uuid) ?? 0) + 1);
        loaded.delete(uuid);
        if (state.review?.uuid === uuid) closeReview();
        if (followingRead?.uuid === uuid) followingRead.request.abort();
        if (followsTrip(uuid)) takeAway();
    }

    /** What the page ends of itself, not a press: a friend's route that goes this way is said on the screen. */
    function takeAway() {
        const friends = followingFriend !== undefined;
        release();
        if (friends) state.followHidden++;
    }

    function forgetPreview(uuid: string) {
        evictShared(uuid);
        state.shared = state.shared.filter((row) => row.uuid !== uuid);
    }

    const { stopPlay, setProgress, togglePlay } = createPlay(state);
    const { loadFromDevice, loadFromServer } = createReader(
        deps,
        (uuid) => state.shared.find((row) => row.uuid === uuid)?.preview,
        forgetPreview,
    );
    const following = createFollowing({
        state,
        deps,
        epoch: () => epoch,
        closeReview,
        released: () => (followingFriend = undefined),
    });
    const { release, nextStart, isLast, take, stopFollow, walk } = following;

    const deviceTrip = (uuid: string) => deps.device.trips().find((trip) => trip.uuid === uuid && !trip.running);
    /**
     * The account's trips the server drew a line for that the device does not hold: those it holds are drawn from its originals.
     */
    const serverGhosts = () => {
        const held = new Set(deps.device.trips().map((trip) => trip.uuid));
        return state.ghosts.filter((ghost) => !held.has(ghost.uuid));
    };

    // --- The ghosts and the footprints --------------------------------------------------------------------------------------

    /** Keeps `found` with what is known, the newest first, at most `GHOSTS_KEPT` of them. */
    function remember(found: Ghost[]) {
        if (found.length === 0) return;
        const byUuid = new Map(state.ghosts.map((ghost) => [ghost.uuid, ghost]));
        for (const ghost of found) byUuid.set(ghost.uuid, ghost);
        state.ghosts = [...byUuid.values()].sort((a, b) => b.startedAtMs - a.startedAtMs).slice(0, GHOSTS_KEPT);
    }

    /** The server's last answer to a question for lines was none: what is nearby is not known. */
    let linesFailed = false;
    /**
     * Asks the server for the ghosts crossing `box`; the box that was asked (the page's rule for hidden zones may have widened
     * it) and whether the answer was as long as its limit, so that the box may hold more. `null` when nothing was asked or it
     * could not be had (`linesFailed` tells which).
     */
    async function askLines(box: Box, limit: number): Promise<{ box: Box; full: boolean } | null> {
        const mine = epoch;
        const sent = await deps.serverBox(box);
        if (!sent || mine !== epoch || deps.walking()) return null;
        const reply = await deps.api.lines({ bbox: bboxText(sent), limit });
        if (mine !== epoch) return null;
        linesFailed = reply.status !== 200;
        if (linesFailed) return null;
        const gone = await deps.discarded();
        if (mine !== epoch) return null;
        remember(parseGhosts(reply.body).filter((ghost) => !gone.has(ghost.uuid)));
        const features = reply.body?.features;
        return { box: sent, full: Array.isArray(features) && features.length >= limit };
    }

    /** Whether every trip of the account was in an answer lately, so that no view, nor what is nearby, has more to ask for. */
    const allLines = () =>
        coveredLines.some(
            ({ box, at, upTo }) => Date.now() - at < COVER_TTL_MS && upTo === Infinity && within(WORLD, box),
        );

    /** The newest trips anywhere, unless they are known. An answer that was not cut off is all of them, and covers every view. */
    async function askWorld() {
        if (allLines()) return;
        const asked = await askLines(WORLD, GHOSTS_PER_VIEW);
        if (asked && !asked.full) coveredLines = [{ box: asked.box, at: Date.now(), upTo: Infinity }];
    }

    /** Ghosts of a view are asked for with half a view more on every side, and not again while the view stays inside that. */
    async function refreshGhosts(view: SettledView, fresh: boolean) {
        if (deps.walking() || !deps.signedIn() || !deps.settings().tracks) return;
        const now = Date.now();
        coveredLines = coveredLines.filter((one) => now - one.at < COVER_TTL_MS);
        if (!fresh && coveredLines.some((one) => view.zoom <= one.upTo + SAME_ZOOM && within(view, one.box))) return;
        const asked = await askLines(widen(view, VIEW_MARGIN), GHOSTS_PER_VIEW);
        if (!asked) return;
        // A cut off answer says nothing of a closer view, which would get trips it left out. At its own zoom the same ones
        // come again, so a map that follows the person still asks only when it leaves the box.
        const upTo = asked.full ? view.zoom : Infinity;
        coveredLines = [...coveredLines.slice(-(COVERED_KEPT - 1)), { box: asked.box, at: Date.now(), upTo }];
    }

    // --- The heatmap --------------------------------------------------------------------------------------------------------

    function clearHeat() {
        coveredHeat = null;
        heatDue = false;
        if (state.heat.status !== 'off') state.heat = { status: 'off', trails: null };
    }

    async function refreshHeat(view: SettledView, fresh: boolean) {
        const { heat, heatFriends: friends } = deps.settings();
        if (!heat || !deps.signedIn()) return clearHeat();
        // A friend's trails must disappear even if a walk prevents us from fetching our own for now.
        if (!friends && coveredHeat?.friends) clearHeat();
        // A walk is private: no view is told to the server while one is recorded or paused.
        if (deps.walking()) {
            heatDue = true;
            return;
        }
        // Keep the entire visible ground, even at a steep pitch. Lower the zoom until its region fits 64 tiles (R30).
        const box = regionForServer(widen(view, HEAT_MARGIN));
        let z = Math.min(HEAT_FINEST_ZOOM, Math.max(0, Math.floor(view.zoom)));
        while (z > 0 && !heatFits(box, z)) z--;
        const held = coveredHeat;
        if (
            !fresh &&
            held &&
            (state.heat.status === 'loading' || state.heat.status === 'ready') &&
            held.friends === friends &&
            Date.now() - held.at < COVER_TTL_MS &&
            (within(view, held.box) || within(box, held.box))
        )
            return;
        const sent = new Set<string>();
        for (const trip of deps.device.trips()) if (trip.created && trip.endSent) sent.add(trip.uuid);
        const request = { box, friends, at: Date.now(), sent };
        coveredHeat = request;
        heatDue = false;
        // The trails that are drawn stay while the next are on the way: no flicker between two views.
        state.heat = { status: 'loading', trails: state.heat.trails };
        const reply = await deps.api.heat({ bbox: bboxText(box), z, friends });
        if (coveredHeat !== request) return;
        const trails = reply.status === 200 && parseHeat(reply.body);
        if (trails) {
            request.at = Date.now();
            state.heat = { status: 'ready', trails };
        } else {
            state.heat = { status: isTooWide(reply) ? 'too-wide' : 'failed', trails: null };
        }
    }

    function trackDelete(uuid: string) {
        // Either tab can finish a delete. One queued before page load can also finish before we ever see the queue.
        if (lastView && deps.settings().heat && deps.signedIn()) heatDeletes.add(uuid);
    }

    /**
     * A round of the upload is over. The heat shows every trip, so it is asked for again when a walk has reached the server or a
     * deleted one has left it, though the map stands still.
     */
    async function uploaded(waiting: readonly string[]) {
        if (!lastView || !deps.settings().heat || !deps.signedIn()) return;
        let removed = false;
        if (heatDeletes.size || waiting.length) {
            const pending = new Set(waiting);
            for (const uuid of heatDeletes) if (!pending.has(uuid)) removed = true;
            heatDeletes = pending;
        }
        const held = coveredHeat;
        // A walk whose points were all hidden is marked finished locally without ever being created on the server.
        if (
            heatDue ||
            removed ||
            (held && deps.device.trips().some((trip) => trip.created && trip.endSent && !held.sent.has(trip.uuid)))
        )
            await refreshHeat(lastView, true);
    }

    /** Refresh a changed layer immediately. Reuse the other answer even if a move is still settling. */
    async function ask(fresh: 'all' | 'tracks' | 'heat' | 'none') {
        clearTimeout(settle);
        if (lastView)
            await Promise.all([
                refreshGhosts(lastView, fresh === 'all' || fresh === 'tracks'),
                refreshHeat(lastView, fresh === 'all' || fresh === 'heat'),
            ]);
    }
    const refresh = (layer: 'all' | 'tracks' | 'heat' = 'all') => ask(layer);

    // --- The finder ---------------------------------------------------------------------------------------------------------

    /** The route of a trip as the core measures it: `[lon, lat]` segments. */
    const asRoute = (lines: Lines): RouteLines => lines;

    /** Which trips are within `NEARBY_M` of the position, by the nearest point of their lines (R39). */
    async function findNearby(asked: number) {
        const position = deps.position();
        if (!position) return;
        const core = await deps.core();
        if (!core || asked !== finderAsked) return;
        const away: Record<string, number> = {};
        const candidates = new Map<string, Lines>();
        for (const ghost of state.ghosts) candidates.set(ghost.uuid, ghost.lines);
        for (const [uuid, lines] of Object.entries(state.pictures)) candidates.set(uuid, lines);
        for (const [uuid, lines] of candidates) {
            const metres = core.distanceToLine(asRoute(lines), position);
            if (metres !== null && metres <= NEARBY_M) away[uuid] = metres;
        }
        state.away = away;
    }

    /**
     * The trips round `position`, whatever their age, unless all are known: a box of 10 km each way on a grid of 0.05 degree
     * (never the place itself), and none during a walk.
     */
    function askNearby(position: { lat: number; lon: number }): Promise<unknown> {
        if (deps.walking() || allLines()) return Promise.resolve(null);
        return askLines(snapOut(aroundBox(position, NEARBY_M), NEARBY_GRID_DEG), 200);
    }

    /** A failed check is not permission to retain a previous review, cached line or Follow route. */
    function recheck(trips: unknown[]) {
        const current = new Map(trips.map((row) => [(row as { uuid?: string })?.uuid, row]));
        const next = new Map<string, string>();
        for (const [uuid, row] of current) if (uuid && row) next.set(uuid, grant(row));
        for (const [uuid, previous] of new Map([...listedRights, ...permissions])) {
            if (next.get(uuid) !== previous) evictShared(uuid);
        }
        listedRights = next;
    }

    // A stream of hints can supersede every reply. Only a decision started after the latest hint can
    // release this deadline, including a Friends read that overtook the socket's request.
    let sharedDeadline:
        | { timer: ReturnType<typeof setTimeout>; until: number; current: () => boolean; shown: boolean }
        | undefined;
    // Finishing the recording must not strip a replacement badge read of its original obligation.
    let pendingFollow: string | undefined;
    /** Whether anything a friend shared is on the screen, or kept to be shown again. */
    const showsShared = () => state.shared.length > 0 || permissions.size > 0 || !!coveredHeat?.friends;
    function sharedHint(current: () => boolean) {
        if (!current()) return;
        if (deps.walking()) pendingFollow = followingFriend;
        sharedVersion++;
        // A deadline that had nothing to take away gives way to a new one: it must not cut a later read short.
        if (!sharedDeadline?.shown) return startSharedDeadline(current);
        // Replacing the subscriber for the same account changes the viewer guard, never the expiry.
        sharedDeadline.current = current;
        sharedExpired();
    }
    function startSharedDeadline(current: () => boolean) {
        clearTimeout(sharedDeadline?.timer);
        const shown = showsShared();
        const limit = shown ? SHOWN_SHARED_MS : UNSHOWN_SHARED_MS;
        const until = Date.now() + limit;
        const timer = setTimeout(() => {
            if (timer === sharedDeadline?.timer) retirePendingShared();
        }, limit);
        sharedDeadline = { timer, until, current, shown };
    }

    // A suspended browser can deliver a completed response before it dispatches an overdue timer.
    function sharedExpired() {
        if (!sharedDeadline || Date.now() < sharedDeadline.until) return false;
        retirePendingShared();
        return true;
    }

    function resumeSharedCheck(current: () => boolean) {
        if (!sharedDeadline || !current()) return;
        if (!sharedDeadline.current()) sharedVersion++;
        sharedDeadline.current = current;
        sharedExpired();
    }

    function retirePendingShared() {
        if (!sharedDeadline) return;
        if (sharedDeadline.current()) return loseShared();
        // Invalidate the old reply but leave the deadline for the same account's next check.
        // Changing accounts resets the model and clears it.
        sharedVersion++;
    }

    function settleShared() {
        clearTimeout(sharedDeadline?.timer);
        sharedDeadline = undefined;
        pendingFollow = undefined;
    }
    function concealShared(sessionOver = false) {
        settleShared();
        listedRevision = undefined;
        sharedVersion++;
        sharedKnown = false;
        seenRequested = false;
        recheck([]);
        // The route goes as it always does; a person who is logging out, or whose session ended, is not told of it, nor of
        // one taken before that and not said yet.
        if (sessionOver) {
            state.followHidden = 0;
            state.sharedUnread = false;
            state.dropped++;
        } else if (state.shared.length) state.sharedUnread = true;
        state.shared = [];
        clearFriendHeat();
    }

    /** Nobody could say what friends share now, also if nothing of it was listed: the finder says that it is missing. */
    function loseShared() {
        concealShared();
        state.sharedUnread = true;
    }

    function clearFriendHeat() {
        const { heat, heatFriends } = deps.settings();
        if (!heatFriends && !coveredHeat?.friends) return;
        clearHeat();
        // A recheck during a walk drops the old trails but cannot ask for replacements until recording ends.
        if (heat && deps.walking()) heatDue = true;
    }

    function reloadFriendHeat() {
        if (deps.settings().heatFriends && deps.settings().heat && lastView) void refreshHeat(lastView, true);
    }

    function matchesSharedFollow() {
        const uuid = followingFriend;
        return !!(
            uuid &&
            listedRevision &&
            listedRights.has(uuid) &&
            listedRights.get(uuid) === permissions.get(uuid) &&
            (expires.get(uuid)?.until ?? Infinity) > Date.now()
        );
    }

    async function refreshShared(current: () => boolean, revision?: Promise<string | undefined>) {
        if (!current() || !deps.signedIn()) return false;
        // Recording sends no trip or map request. Only the matching listed cut can survive an account check.
        if (deps.walking() || revision) {
            const uuid = followingFriend;
            if (!uuid || !revision || !matchesSharedFollow()) return concealShared();
            const observed = ++sharedVersion;
            seenRequested = false;
            clearFriendHeat();
            for (const key of new Set([...listedRights.keys(), ...permissions.keys()])) {
                if (key !== uuid) evictShared(key);
            }
            listedRights = new Map([[uuid, listedRights.get(uuid)!]]);
            const followed = state.shared.filter((row) => row.uuid === uuid);
            if (followed.length < state.shared.length) state.sharedUnread = true;
            state.shared = followed;
            sharedKnown = false;
            const latest = await revision;
            if (observed !== sharedVersion || !current() || sharedExpired()) return false;
            if (latest !== listedRevision || uuid !== followingFriend || !matchesSharedFollow()) return concealShared();
            return settleShared();
        }
        if (state.finder === 'idle' && permissions.size === 0) {
            settleShared();
            clearFriendHeat();
            return reloadFriendHeat();
        }
        return loadShared(false, current);
    }

    async function loadShared(
        explicit = true,
        current = () => true,
        retry = true,
    ): Promise<number | undefined | false> {
        // A finder opening or manual Friends refresh can start without a socket hint.
        const viewer = deps.sharedViewer?.() ?? current;
        if (!current() || !viewer()) return false;
        // Heat may have used a wider grant between two identical lists. Retire it on every check, and before the hint:
        // heat that is gone already gives the list no less time.
        clearFriendHeat();
        sharedHint(viewer);
        const observed = sharedVersion;
        const mine = epoch;
        if (explicit) seenRequested = true;
        const observedVersions = new Map(versions);
        const observedDeadlines = new Map(expires);
        const started = Date.now();
        sharedReads++;
        const reply = await deps.api.sharedTrips().finally(() => sharedReads--);
        if (mine !== epoch || observed !== sharedVersion || !current() || !viewer() || sharedExpired()) {
            // A hint without a read of its own overtook it. A later read that brings the list takes this back.
            if (mine === epoch && !sharedReads && !sharedKnown) state.sharedUnread = true;
            return false;
        }
        if (reply.status !== 200 || !Array.isArray(reply.body?.trips)) {
            loseShared();
            return reply.retryAfter ?? 0;
        }
        const deadlines = reply.body.expires_in_ms as Record<string, number> | undefined;
        if (
            'expires_in_ms' in reply.body &&
            (!deadlines ||
                typeof deadlines !== 'object' ||
                Array.isArray(deadlines) ||
                Object.values(deadlines).some(
                    (ms) => !Number.isSafeInteger(ms) || ms < 0 || !Number.isSafeInteger(started + ms),
                ))
        ) {
            loseShared();
            return;
        }
        // A local expiry can retire one route while a list for many others is in flight.
        const trips = reply.body.trips.filter((row) => {
            const uuid = row?.uuid;
            return observedVersions.get(uuid) === versions.get(uuid);
        });
        const rows = parseSharedListed({ ...reply.body, trips });
        // Even a partial list must enforce the deadlines of the rows it can display.
        const parsed = rows.length === trips.length ? null : new Set(rows.map((row) => row.uuid));
        settleShared();
        recheck(parsed ? trips.filter((row) => parsed.has(row?.uuid)) : trips);
        listedRevision = rows.length === reply.body.trips.length ? reply.sharedRevision : undefined;
        // A view change can also have started a heat read while the finder was waiting.
        clearFriendHeat();
        state.shared = rows;
        for (const uuid of listedRights.keys()) {
            const ms = deadlines?.[uuid];
            confirmDeadline(uuid, observedDeadlines.get(uuid), ms === undefined ? undefined : started + ms);
        }
        // One fresh list can recover a renewed or fallback grant. Never acknowledge a partial snapshot.
        if (state.shared.length !== reply.body.trips.length) {
            if (retry && !deps.walking() && deps.signedIn()) return loadShared(false, current, false);
            seenRequested = false;
            sharedKnown = false;
            state.sharedUnread = true;
            return;
        }
        sharedKnown = true;
        state.sharedUnread = false;
        reloadFriendHeat();
        const acknowledge = seenRequested;
        seenRequested = false;
        if (!acknowledge || !state.shared.some((trip) => trip.isNew)) return;
        const before = deps.badges?.();
        const through = reply.body.seen_through;
        if (
            'seen_through' in reply.body &&
            (typeof through !== 'number' || !Number.isSafeInteger(through) || through <= 0)
        )
            return;
        const seen = await deps.api.markSharedSeen(typeof through === 'number' ? through : undefined);
        if (mine === epoch && viewer() && seen.status === 204) deps.sharedSeen(before, typeof through === 'number');
    }

    /** Whether what is nearby was worked out for a position: the first fix after the finder opened does it if it was not. */
    let nearbyKnown = false;

    async function loadFinder(again = false) {
        const asked = ++finderAsked;
        state.finder = 'loading';
        // What was taken away while the finder was closed is being asked for now, and nobody has to press for it.
        if (!again) state.sharedUnread = false;
        const position = deps.position();
        nearbyKnown = position !== null;
        const online = deps.signedIn();
        const mine = epoch;
        const reads: Array<Promise<unknown>> = [];
        let unread = false;
        linesFailed = false;
        if (online) {
            reads.push(
                Promise.all([deps.api.list({}), deps.discarded()]).then(([reply, gone]) => {
                    if (mine !== epoch) return;
                    unread = reply.status !== 200;
                    if (unread) return;
                    state.listed = parseListed(reply.body).filter((trip) => !gone.has(trip.uuid));
                }),
                // The newest trips anywhere, for the rows' pictures; then, if there are more, the ones round the position.
                askWorld().then(() => (position && mine === epoch ? askNearby(position) : null)),
                loadShared(),
            );
        }
        const device = deps.device
            .trips()
            .filter((trip) => !trip.running)
            .slice(0, DEVICE_PICTURES);
        reads.push(
            Promise.all(device.map(async (trip) => [trip.uuid, await deps.device.lines(trip.uuid)] as const)).then(
                (pictures) => {
                    if (mine !== epoch) return;
                    state.pictures = Object.fromEntries(pictures.filter(([, lines]) => lines.length > 0));
                },
            ),
        );
        await Promise.all(reads);
        if (asked !== finderAsked) return;
        await findNearby(asked);
        if (asked !== finderAsked) return;
        state.finder = unread || linesFailed ? 'failed' : 'ready';
        // A row is pressed next, and its review is drawn with the core's numbers: on a phone the
        // first one waited a second for it.
        if (device.length || state.listed.length || state.shared.length) deps.coreAhead?.();
    }

    // --- One trip, for the review and for following -------------------------------------------------------------------------

    async function loadTrip(
        uuid: string,
        mine: number,
        version?: number,
        opening?: Review,
        stale?: AbortSignal,
    ): Promise<ReviewTrip | null> {
        const current = () =>
            mine === epoch &&
            versions.get(uuid) === version &&
            (!opening || state.review === opening) &&
            !stale?.aborted;
        const checked = listedRights;
        const hinted = sharedVersion;
        const observedDeadline = expires.get(uuid);
        // A walk cut or renamed since it was read (here, in another tab, or elsewhere) is read again.
        const kept = loaded.get(uuid);
        const known = deviceTrip(uuid);
        const same = (kept?.cut ?? '') === cutKey(known?.cut) && (!known || kept?.name === nameOfDevice(known, deps.t));
        if (kept && same) return kept;
        const core = await deps.core();
        if (!current()) return null;
        const held = deviceTrip(uuid);
        const trip = held
            ? await loadFromDevice(held, core)
            : deps.signedIn()
              ? await loadFromServer(uuid, core, stale)
              : null;
        // The account went while the trip was on its way: it is not the new account's, and is not kept.
        if (!current()) return null;
        if (!trip) {
            // A heat press can be the first look at a friend's walk, before the finder knows its grant.
            const shared = permissions.has(uuid) || listedRights.has(uuid);
            if (shared) forgetPreview(uuid);
            if (
                shared ||
                (coveredHeat?.friends &&
                    state.heat.trails?.some((trail) => trail.walks.some((walk) => walk.uuid === uuid)))
            )
                clearFriendHeat();
            return null;
        }
        if (trip.authorization) {
            // A temporary wider grant can come and go between two identical group lists.
            if (checked !== listedRights && listedRights.get(uuid) !== trip.authorization.grant) return null;
            // A replacement detail can arrive before the hint. Never relabel an older live Follow route. Read for a review
            // the route just ends; read for a press on Follow, the new one takes its place and there is nothing to say.
            if (followingFriend === uuid && permissions.get(uuid) !== trip.authorization.grant) {
                if (opening) takeAway();
                else release();
            }
            permissions.set(uuid, trip.authorization.grant);
            // It was read before the last hint, and is something to take away now if nobody confirms it.
            if (hinted !== sharedVersion && sharedDeadline && !sharedDeadline.shown)
                startSharedDeadline(sharedDeadline.current);
            confirmDeadline(uuid, observedDeadline, trip.authorization.until);
            if (!current()) return null;
        }
        // The last few only: a trip is a few hundred kilobytes of points at most.
        if (loaded.size >= 3) {
            const old = loaded.keys().next().value!;
            loaded.delete(old);
            if (old !== followingFriend && old !== state.review?.uuid) permissions.delete(old);
        }
        loaded.set(uuid, trip);
        return trip;
    }

    // --- The review ---------------------------------------------------------------------------------------------------------

    async function openReview(uuid: string, options?: { trim?: boolean; suggest?: boolean }) {
        if (deps.walking()) return;
        stopPlay();
        deps.closeFinder();
        state.review = { uuid, status: 'loading', trip: null, progress: 0, playing: false };
        const mine = epoch;
        const version = versions.get(uuid);
        // A reopened verified fixture must check today's right to offer replay. Following the
        // current review still uses its cached geometry like any other friend trip.
        reviewing?.abort();
        const opening = state.review;
        reviewing = state.shared.some((row) => row.uuid === uuid && row.preview) ? new AbortController() : undefined;
        if (reviewing || loaded.get(uuid)?.shared) loaded.delete(uuid);
        const trip = await loadTrip(uuid, mine, version, opening, reviewing?.signal);
        if (mine !== epoch || versions.get(uuid) !== version || state.review !== opening) return;
        reviewing = undefined;
        state.review = trip
            ? { uuid, status: 'ready', trip, progress: 0, playing: false }
            : { uuid, status: 'failed', trip: null, progress: 0, playing: false };
        if (options?.trim && trip && !trip.shared) setTrimming('loading', options.suggest);
    }

    function setTrimming(trimming?: Review['trimming'], suggest = state.review?.suggest) {
        if (state.review?.status !== 'ready') return;
        stopPlay();
        // A trimmer closed and opened again from the menu starts with nothing taken.
        state.review = { ...state.review, trimming, suggest: trimming && suggest };
    }

    async function reread(uuid: string) {
        const mine = epoch;
        loaded.delete(uuid);
        // The server's line and trails of the trip are asked for again.
        coveredLines = [];
        coveredHeat = null;
        void refresh();
        if (deviceTrip(uuid)) {
            const lines = await deps.device.lines(uuid);
            if (mine !== epoch) return;
            state.pictures = { ...state.pictures, [uuid]: lines };
        }
        if (state.review?.uuid !== uuid && !state.ghosts.some((ghost) => ghost.uuid === uuid)) return;
        const trip = await loadTrip(uuid, mine, versions.get(uuid));
        // Unreadable just now: the line and the review stay as they were, and the next look reads them.
        if (mine !== epoch || !trip) return;
        // The stored line is replaced, not dropped: a view that reaches a hidden zone asks the server for none.
        linesReplaced++;
        state.ghosts = state.ghosts.map((ghost) => (ghost.uuid === uuid ? { ...ghost, lines: trip.segments } : ghost));
        if (state.review?.uuid !== uuid) return;
        stopPlay();
        state.review = { ...state.review, trip, progress: 0 };
    }

    function closeReview() {
        reviewing?.abort();
        reviewing = undefined;
        stopPlay();
        state.review = null;
    }

    // --- Following ----------------------------------------------------------------------------------------------------------

    /**
     * Whether the route followed is the trip `uuid`: a link or an outing with the same id is
     * something else, with rights of its own.
     */
    const followsTrip = (uuid: string) => state.follow?.source === 'trip' && state.follow.uuid === uuid;

    async function startFollow(uuid: string): Promise<boolean | undefined> {
        const mine = epoch;
        const asked = nextStart();
        const version = versions.get(uuid);
        followingRead?.request.abort();
        const read = state.shared.some((row) => row.uuid === uuid && row.preview)
            ? { uuid, request: new AbortController() }
            : undefined;
        followingRead = read;
        const trip = await loadTrip(uuid, mine, version, undefined, read?.request.signal);
        if (followingRead === read) followingRead = undefined;
        const core = await deps.core();
        if (mine !== epoch) return false;
        const current = versions.get(uuid) === version;
        // A friend's trip that is followed and now reads otherwise than the list says has no proven
        // right: it is not left running.
        if (!trip && current && followingFriend === uuid) takeAway();
        if (!isLast(asked)) return undefined;
        if (!trip || !current) return false;
        const taken = take(core, {
            source: 'trip',
            uuid,
            name: trip.name,
            onServer: trip.onServer,
            segments: trip.segments,
            facts: {
                distanceM: trip.distanceM,
                ascentM: trip.ascentM,
                durationS: trip.durationS,
                startedAtMs: trip.startedAtMs,
                heights: trip.samples.flatMap(({ ele }) => ele ?? []),
                notes: trip.shared?.owner ? [deps.t('map.review.shared_by', { name: trip.shared.owner })] : [],
            },
            ...(trip.shared ? { shared: true } : {}),
        });
        if (taken && trip.shared) followingFriend = uuid;
        return taken;
    }

    function fix(here: GeoFix) {
        walk(here);
        // The finder opened before the first fix: what is nearby is worked out now, once.
        if (state.finder === 'ready' && !nearbyKnown) {
            nearbyKnown = true;
            const asked = finderAsked;
            void (deps.signedIn() ? askNearby(here) : Promise.resolve()).then(() => findNearby(asked));
        }
    }

    // --- The trip's menu ----------------------------------------------------------------------------------------------------

    /** Changes what the screen and the caches say of a trip once a rename or a delete has been done. */
    function renamed(uuid: string, name: string) {
        state.ghosts = state.ghosts.map((ghost) => (ghost.uuid === uuid ? { ...ghost, name } : ghost));
        state.listed = state.listed.map((trip) => (trip.uuid === uuid ? { ...trip, name } : trip));
        const kept = loaded.get(uuid);
        if (kept) loaded.set(uuid, { ...kept, name });
        const review = state.review;
        if (review?.uuid === uuid && review.trip) state.review = { ...review, trip: { ...review.trip, name } };
        if (followsTrip(uuid)) state.follow = { ...state.follow!, name };
    }

    async function rename(uuid: string, typed: string) {
        const name = tidyName(typed);
        if (!name) return 'invalid' as const;
        const generation = epoch;
        const result = await deps.renameSaved(uuid, name);
        if (generation === epoch && result === 'ok') renamed(uuid, name);
        return result;
    }

    async function remove(uuid: string) {
        const generation = epoch;
        // Preserve the source of the reviewed walk while another tab owns the upload lock.
        const reviewed = state.review?.uuid === uuid ? state.review.trip?.onDevice : undefined;
        const result = await deps.deleteSaved(uuid, reviewed ?? (deviceTrip(uuid) ? true : undefined));
        if (result !== undefined) {
            // The cached review was read from a trip that is no longer that: reopening it reads afresh.
            if (result === 'changed') loaded.delete(uuid);
            return result;
        }
        if (generation !== epoch) return;
        trackDelete(uuid);
        state.ghosts = state.ghosts.filter((ghost) => ghost.uuid !== uuid);
        state.listed = state.listed.filter((trip) => trip.uuid !== uuid);
        state.pictures = Object.fromEntries(Object.entries(state.pictures).filter(([key]) => key !== uuid));
        loaded.delete(uuid);
        if (state.review?.uuid === uuid) closeReview();
        if (followsTrip(uuid)) release();
    }

    function reset() {
        clearTimeout(settle);
        settleShared();
        sharedVersion++;
        epoch++;
        finderAsked++;
        coveredLines = [];
        clearHeat();
        heatDeletes.clear();
        state.dropped++;
        closeReview();
        // An outing is nobody's, so that it went with the account has to be said.
        if (state.follow?.outing) state.followLost++;
        stopFollow();
        loaded.clear();
        followingRead?.request.abort();
        seenRequested = false;
        versions.clear();
        permissions.clear();
        listedRights.clear();
        listedRevision = undefined;
        for (const { timer } of expires.values()) clearTimeout(timer);
        expires.clear();
        state.ghosts = [];
        state.listed = [];
        state.shared = [];
        state.pictures = {};
        state.away = {};
        state.finder = 'idle';
        sharedKnown = false;
        state.sharedUnread = false;
        state.followHidden = 0;
    }

    return {
        state,
        tracksKey() {
            const own = deps.device.trackIds().map((uuid) => {
                const trip = deviceTrip(uuid);
                // A cut changes the line and not always the name.
                return `${uuid}=${trip ? nameOfDevice(trip, deps.t) : ''}:${cutKey(trip?.cut)}`;
            });
            const ghosts = serverGhosts().map((ghost) => `${ghost.uuid}=${ghost.name ?? ''}`);
            return own.length + ghosts.length === 0 ? '' : `${own.join(',')}|${ghosts.join(',')}|${linesReplaced}`;
        },
        async tracksView() {
            const mine = epoch;
            const lines: Lines = [];
            const owners: string[] = [];
            const markers: TripMarker[] = [];
            for (const uuid of deps.device.trackIds()) {
                const own = await deps.device.lines(uuid);
                if (mine !== epoch) return { lines: [], owners: [], markers: [] };
                lines.push(...own);
                owners.push(...own.map(() => uuid));
                const start = own[0]?.[0];
                const trip = deviceTrip(uuid);
                if (start && trip)
                    markers.push({ uuid, name: nameOfDevice(trip, deps.t), lon: start[0], lat: start[1] });
            }
            for (const ghost of serverGhosts()) {
                lines.push(...ghost.lines);
                owners.push(...ghost.lines.map(() => ghost.uuid));
                const start = ghost.lines[0]?.[0];
                if (start) {
                    markers.push({
                        uuid: ghost.uuid,
                        name: ghostName(ghost, state.listed, deps.t),
                        lon: start[0],
                        lat: start[1],
                    });
                }
            }
            return { lines, owners, markers };
        },
        viewSettled(view) {
            lastView = view;
            clearTimeout(settle);
            settle = setTimeout(() => void ask('none'), SETTLE_MS);
        },
        refresh,
        trackDelete,
        uploaded,
        loadFinder,
        finderRows: () => finderRows(state, deps),
        openReview,
        closeReview,
        setTrimming,
        forgetRead: (uuid) => void loaded.delete(uuid),
        reread,
        ...(import.meta.env.MODE === 'mark-map' && { forgetPreview }),
        sharedHint,
        resumeSharedCheck,
        retirePendingShared,
        checkingSharedFollow: () => !!followingFriend && (deps.walking() || pendingFollow === followingFriend),
        refreshShared,
        cancelSeen() {
            seenRequested = false;
        },
        concealShared,
        setProgress,
        togglePlay,
        startFollow,
        startFollowShared: following.startFollowShared,
        startFollowOuting: following.startFollowOuting,
        stopFollow,
        aimFollow: following.aimFollow,
        tellFollow: following.tellFollow,
        fix,
        rename,
        remove,
        exportDevice: (uuid) => deps.exportDevice(uuid),
        reset,
        // The page is going: no timer of the model may fire for it (the settle's, the play's) and nothing in flight may write.
        dispose: reset,
    };
}
