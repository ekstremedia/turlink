// Following a route (R27): a trip of one's own or a friend's, the trip a share link reads, or a public outing or route. The route
// is something to look at and not a task: the core says how far off it they are, what of it they have walked and how far each end
// is, whichever way they go, and nothing is told of it unless they have asked. This keeps that, and that only the last start
// takes a route's place. Who may read a friend's trip is the model's, which hands a trip over with `take`. A marked route that
// branches is followed as its lines: it has no ends, and so no goal and no arrows.
import type { Following, FollowStatus, GoalChoice, LinesStatus, RecordCore } from '../record/core';
import { dateName, profileSamples } from '../record/format';
import type { GeoFix } from '../record/types';
import { parseTrip } from './api';
import { createShareClock, type ShareClock } from './deadline';
import { drawnLines, drawnRoute, type DrawnRoute } from './drawn';
import { pointsOf, ROUTE_POINTS, segmentsOf, smoothTrack } from './reading';
import type { Follow, FollowableOuting, TripsDeps, TripsState } from './types';

/** A share code: 22 letters and digits (`docs/app-api.md`, "A share"). Nothing else is asked of `/api/shared`. */
const SHARE_CODE = /^[A-Za-z0-9]{22}$/;
/** What is drawn along the route is drawn again once the walk has gone so far on: each time costs the map a new line. */
const REDRAWN_M = 5;

/** What the model lends it. */
interface Host {
    state: TripsState;
    deps: TripsDeps;
    /** The account generation: an answer for the account that went is not followed under the one that came. */
    epoch: () => number;
    closeReview: () => void;
    /** Whatever was followed is not any more. */
    released: () => void;
}

export function createFollowing({ state, deps, epoch, closeReview, released }: Host) {
    let following: Following<FollowStatus | LinesStatus> | null = null;
    /** What is drawn along it, and the walk at the last drawing: the metres walked of it, and where the arrows began. */
    let drawn: { route: Pick<DrawnRoute, 'walked'> & Partial<DrawnRoute>; walkedM: number; fromM: number } | null =
        null;
    /**
     * The number of the last start. Every start and every Stop takes the next one, and a start commits only while its own is the
     * last: an answer that comes late never takes the place of what was pressed after it. A route that ends by itself takes none,
     * because that says nothing of the one the person is waiting for.
     */
    let starting = 0;
    /** Tells the start that waits that it is not the last any more. */
    let overtake: (() => void) | undefined;
    /** The link whose route is followed: its end, and the questions about it. Nothing for any other route. */
    let link: { clock: ShareClock; unwatch(): void } | undefined;

    /**
     * Ends the route that is followed, and not a start that is on its way: that is another route,
     * which only the person calls off.
     */
    function release() {
        link?.unwatch();
        link?.clock.stop();
        link = undefined;
        following?.stop();
        following = null;
        drawn = null;
        released();
        state.follow = null;
    }

    /** The next start's number, or Stop's. */
    function nextStart() {
        overtake?.();
        overtake = undefined;
        return ++starting;
    }

    function stopFollow() {
        nextStart();
        release();
    }

    /**
     * A core that has broken down answers no fix again: the bar goes and the screen says so, rather
     * than an old number that stays.
     */
    function endIfLost() {
        if (!following || following.live()) return;
        release();
        state.followLost++;
    }

    /** What the core says of the walk, for the screen: nothing is told that was not asked for (`tell`). */
    function hear(status: FollowStatus | LinesStatus) {
        const follow = state.follow!;
        const { awayM, nearest, off, goal: toGoal, strayed, returned } = status;
        const { alongM, toStartM, toEndM } = status;
        const along = alongM === null ? null : { alongM, toStartM, toEndM };
        const reached = toGoal?.reached ?? false;
        const next: Follow = { ...follow, seen: { awayM, nearest, off, along }, toGoal };
        if (follow.tell && strayed) next.strays++;
        if (follow.tell && returned) next.returns++;
        // A goal goes by itself where it is reached, and what it had turned on with it.
        if (reached) Object.assign(next, { goal: null, toGoal: null, tell: false, reached: follow.reached + 1 });
        draw(next, status);
        state.follow = next;
    }

    /** What is drawn along the route, where there is more of it than was drawn last. */
    function draw(next: Follow, { alongM, nearest }: FollowStatus | LinesStatus, anew = false) {
        const stretches = following!.walked();
        const walkedM = stretches.reduce((sum, [from, to]) => sum + to.alongM - from.alongM, 0);
        if (walkedM - drawn!.walkedM >= REDRAWN_M) {
            drawn!.walkedM = walkedM;
            next.walked = drawn!.route.walked(stretches);
        }
        if (!next.toGoal || alongM === null) {
            if (next.towards.length) next.towards = [];
        } else if (anew || !next.towards.length || Math.abs(alongM - drawn!.fromM) >= REDRAWN_M) {
            drawn!.fromM = alongM;
            next.towards = drawn!.route.towards!({ alongM, ...nearest }, next.toGoal);
        }
    }

    /** Chooses a goal, or none. Whoever has one wants to know that they leave the route, and whoever takes it away does not. */
    function aimFollow(goal: GoalChoice | null) {
        const follow = state.follow;
        if (!following || !follow?.way) return;
        const status = following.aim(goal);
        const kind = typeof goal === 'object' && goal ? 'place' : goal;
        const next: Follow = { ...follow, goal: kind, toGoal: status?.goal ?? null, tell: goal !== null };
        if (status) draw(next, status, true);
        state.follow = next;
        endIfLost();
    }

    function tellFollow(on: boolean) {
        if (state.follow) state.follow = { ...state.follow, tell: on };
    }

    /** The next place of the walker. */
    function walk(here: GeoFix) {
        const status = following?.fix(here.lat, here.lon);
        if (status && state.follow) hear(status);
        endIfLost();
    }

    /**
     * The one place where another route takes the place of the one that is followed. There is no `await` in it, so nothing can be
     * stopped, withdrawn or pressed between the core's answer and what is shown. The core keeps the route it has when it refuses
     * the new one, and then the page does too. Everything that can refuse a start is looked at by the caller, just before.
     */
    function commit(
        core: RecordCore | null,
        next: Pick<Follow, 'source' | 'uuid' | 'name' | 'segments' | 'outing' | 'shared' | 'onServer' | 'facts'>,
        { line, lengths }: Pick<FollowableOuting, 'line' | 'lengths'> = { line: next.segments },
    ): boolean {
        const route = lengths ? core?.followLines(line) : core?.follow(line);
        if (!route) {
            endIfLost();
            return false;
        }
        release();
        following = route;
        const { lengthM, closed } = route;
        const shape = { closed, returns: next.outing?.returns ?? false };
        const drawing = lengths ? drawnLines(next.segments, lengths) : drawnRoute(next.segments, lengthM, shape);
        drawn = { route: drawing, walkedM: 0, fromM: 0 };
        closeReview();
        state.follow = {
            ...next,
            way: lengths ? null : { lengthM, closed },
            seen: null,
            walked: [],
            goal: null,
            toGoal: null,
            towards: [],
            tell: false,
            strays: 0,
            returns: 0,
            reached: 0,
        };
        deps.wantPosition();
        const here = deps.position();
        if (here) walk(here);
        // Only a lost core leaves none.
        return following !== null;
    }

    /**
     * Follows `next` in place of what is followed. `false` when it cannot be; `undefined` when the route before was lost with the
     * core, which is said already and is the more to be told of the two.
     */
    function take(
        core: RecordCore | null,
        next: Pick<Follow, 'source' | 'uuid' | 'name' | 'segments' | 'shared' | 'onServer' | 'facts'>,
    ) {
        const lost = state.followLost;
        return commit(core, next) || (state.followLost === lost ? false : undefined);
    }

    /**
     * "Walk the same trip" (the page of a share code, `/t/{code}`): follows the trip a code reads. It is **the cut trip**
     * `GET /api/shared/{code}` answers with, never more (the hidden ends are cut on the server), asked for with no account: a
     * guest walks it too. A text that is not a code is not asked about.
     */
    async function startFollowShared(code: string): Promise<boolean | undefined> {
        if (!SHARE_CODE.test(code)) return false;
        const mine = epoch();
        const asked = nextStart();
        const core = await deps.core();
        const askedAt = Date.now();
        const reply = await deps.api.shared(code, ROUTE_POINTS);
        const until = reply.shareUntil ?? Infinity;
        // The same link may be followed already. What is heard of it holds for that route whatever becomes of this start: a link
        // that reads no more ends it. A server that fails, or no network, says nothing of the right.
        if (link && state.follow?.uuid === code) {
            if (reply.status === 404) link.clock.hear(0, Infinity);
            if (reply.status === 200) link.clock.hear(until, askedAt);
        }
        if (mine !== epoch()) return false;
        if (asked !== starting) return undefined;
        const trip = reply.status === 200 && until > Date.now() ? parseTrip(reply.body) : null;
        if (!trip) return false;
        const name = trip.name ?? dateName(trip.startedAtMs, 0, deps.t);
        const points = pointsOf(trip);
        const { distanceM, ascentM, durationS, startedAtMs } = trip;
        const heights = profileSamples(smoothTrack(points, core)).flatMap((ele) => ele ?? []);
        const taken = take(core, {
            source: 'link',
            uuid: code,
            name,
            segments: segmentsOf(points),
            facts: { distanceM, ascentM, durationS, startedAtMs, heights },
        });
        if (!taken) return taken;
        // The link can be withdrawn while its route is followed, or given another end.
        const clock = createShareClock(() => {
            release();
            state.linksEnded++;
        });
        link = { clock, unwatch: deps.watchShare(code, clock, { resting: deps.walking }) };
        clock.hear(until, askedAt);
        return true;
    }

    async function startFollowOuting(
        read: (core: RecordCore) => Promise<FollowableOuting | null>,
        wanted: () => boolean,
    ): Promise<'followed' | 'failed' | 'dropped'> {
        const asked = nextStart();
        // An account that changes takes a number too (`reset`).
        const dropped = () => asked !== starting || deps.walking() || !wanted();
        const ready = async () => {
            const core = await deps.core();
            if (!core || dropped()) return null;
            // A reader that throws (its code could not be fetched) has no line to follow either.
            const found = await read(core).catch(() => null);
            return found && { core, found };
        };
        // One that is overtaken answers at once, not when its line has come: its button is ready
        // again, and the line can be stopped.
        const come = await Promise.race([ready(), new Promise<null>((done) => (overtake = () => done(null)))]);
        if (dropped()) return 'dropped';
        if (!come) return 'failed';
        const { core, found } = come;
        // The whole line goes to the core and is not kept here: Stop lets go of it, and following again asks for it again.
        const { line, lengths, name, segments, facts, ...outing } = found;
        const next = { source: 'outing' as const, uuid: outing.id, name, segments, facts, outing };
        if (!commit(core, next, { line, lengths })) return 'failed';
        deps.closeFinder();
        return 'followed';
    }

    return {
        release,
        nextStart,
        /** Whether nothing has been started or stopped since this start. */
        isLast: (asked: number) => asked === starting,
        take,
        stopFollow,
        startFollowShared,
        startFollowOuting,
        aimFollow,
        tellFollow,
        walk,
    };
}
