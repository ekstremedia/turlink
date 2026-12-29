/** Run a single synthetic GPS walk through the verified Mark account. */
import { randomBytes } from 'node:crypto';
import {
    inspectMarkTrack,
    reserveMarkWalk,
    uploadMarkTrack,
    validMarkHash,
    validMarkProgress,
} from './mark-history.mjs';
import { markLiveEpoch, requestMarkLive, shareMarkLive, stopMarkLive, validMarkLive } from './mark-live.mjs';
import { markReservationPattern } from './mark-peer.mjs';
import { defaultMarkRoute, markRouteNames, openMarkWalkRoute } from './mark-route.mjs';
import { LocalSessionError, markUsername } from './session.mjs';

const pace = 1.4; // Millimetres per millisecond.
const tick = 5_000;
const stride = tick * pace;
const maxLegs = 32;
const walkName = 'Simulated Mark walk';

/** Available actions and route IDs for the CLI and MCP. */
export const activeWalkActions = [
    'routes',
    'status',
    'start',
    'advance',
    'pause',
    'resume',
    'finish',
    'recover',
    'abandon',
    'stop-sharing',
];
/** Configured waypoints and names for the bundled example routes. */
export const activeWalkRoutes = Object.keys(markRouteNames);

/** A saved walk may be on an example that has been removed since. It can be shown and abandoned, not walked on. */
const savedRoutePattern = /^[a-z]{1,32}$/;

const fail = (reason) => new LocalSessionError(reason);

const integer = (value, lower, upper = Number.MAX_SAFE_INTEGER) =>
    Number.isSafeInteger(value) && value >= lower && value <= upper;
const percent = (value, high = 100) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= high;
const distanceAt = (length, amount) => Math.round((length * amount) / 100);
const timeAt = (leg, mm) => leg.at + Math.round((mm - leg.from) / pace);

/** Reject unsupported inputs before accessing a workspace or opening a session. */
export function activeWalkOptions(action, input) {
    if (!activeWalkActions.includes(action))
        throw fail('Choose routes, status, start, advance, pause, resume, finish, recover, abandon or stop-sharing.');
    if (
        Object.keys(input).some(
            (key) =>
                !(
                    action === 'start'
                        ? ['route', 'atPercent']
                        : action === 'advance'
                          ? ['toPercent']
                          : ['abandon', 'stop-sharing'].includes(action)
                            ? ['tripId']
                            : []
                ).includes(key),
        )
    )
        throw fail(
            'Start accepts route and atPercent, advance accepts toPercent, and abandon and stop-sharing require tripId.',
        );
    if (action === 'start') {
        const { route = defaultMarkRoute, atPercent = 50 } = input;
        if (!activeWalkRoutes.includes(route) || !percent(atPercent, 99))
            throw fail('Choose a named route and an atPercent between 0 and 99.');
        return { route, atPercent };
    }
    if (action === 'advance') {
        const { toPercent = 100 } = input;
        if (!percent(toPercent)) throw fail('Choose a toPercent between 0 and 100.');
        return { toPercent };
    }
    if (['abandon', 'stop-sharing'].includes(action)) {
        if (typeof input.tripId !== 'string' || !markReservationPattern.test(input.tripId))
            throw fail('Pass the exact tripId shown in status.');
        return { tripId: input.tripId };
    }
    return {};
}

/** Discover route keys without disclosing waypoint geometry or touching the app. */
export function activeWalkCatalog() {
    return {
        simulated: true,
        username: markUsername,
        routes: activeWalkRoutes,
        defaultRoute: defaultMarkRoute,
        defaultAtPercent: 50,
    };
}

/** Validate the active-walk sibling separately from the three finished fixture reservations. */
export function validActiveWalk(walk, validUuid, fixtures) {
    if (walk === undefined) return true;
    if (
        !walk ||
        !validUuid(walk.uuid) ||
        Object.values(fixtures).some(({ uuid, replacing }) => uuid === walk.uuid || replacing?.uuid === walk.uuid) ||
        typeof walk.route !== 'string' ||
        !savedRoutePattern.test(walk.route) ||
        !validMarkHash(walk.routeHash) ||
        !integer(walk.lengthMm, 600_000, 12_000_000) ||
        !percent(walk.atPercent, 99) ||
        !['walking', 'paused', 'finishing', 'finished'].includes(walk.state) ||
        (walk.conflict !== undefined && !['route', 'missing', 'trip'].includes(walk.conflict)) ||
        (walk.finishBy !== undefined && !integer(walk.finishBy, 1, Number.MAX_SAFE_INTEGER)) ||
        !integer(walk.nextSeq, 0, 2300) ||
        !validMarkProgress(walk, validUuid) ||
        (walk.panelStopped !== undefined && walk.panelStopped !== true) ||
        !validMarkLive(walk) ||
        walk.replacing !== undefined ||
        (walk.nextSeq > 0 && !validMarkHash(walk.generation)) ||
        (['uploading', 'finishing'].includes(walk.phase) && !validMarkHash(walk.revision)) ||
        !Array.isArray(walk.legs) ||
        !integer(walk.legs.length, 2, maxLegs)
    )
        return false;
    const [seed] = walk.legs;
    return (
        walk.legs.every((leg, i) => {
            const previous = walk.legs[i - 1];
            return (
                leg &&
                integer(leg.from, 0, walk.lengthMm) &&
                integer(leg.through, leg.from, walk.lengthMm) &&
                integer(leg.at, 1) &&
                (i === 0
                    ? leg.from === 0
                    : leg.from === previous.through && leg.at >= timeAt(previous, previous.through)) &&
                (i < 2 || leg.at > timeAt(previous, previous.through)) &&
                (i === 0 || leg.through === walk.lengthMm || (leg.through - leg.from) % stride === 0)
            );
        }) &&
        seed.through === distanceAt(walk.lengthMm, walk.atPercent) &&
        walk.nextSeq <= pointCount(walk) &&
        (walk.pendingThrough ?? 0) <= pointCount(walk) &&
        (walk.phase !== 'finished' || walk.nextSeq === pointCount(walk)) &&
        (walk.phase === 'finished') === (walk.state === 'finished') &&
        (walk.phase !== 'finishing' || walk.state === 'finishing')
    );
}

function fixPosition(walk, seq) {
    let remaining = seq;
    for (const [index, leg] of walk.legs.entries()) {
        const skipsAnchor = index > 0;
        const count = Math.ceil((leg.through - leg.from) / stride) + Number(!skipsAnchor);
        if (remaining < count) {
            const mm = Math.min(leg.through, leg.from + (remaining + Number(skipsAnchor)) * stride);
            return { leg, mm, newSegment: index > 1 && remaining === 0 };
        }
        remaining -= count;
    }
}

function trackSource(walk, route) {
    const length = pointCount(walk);
    function at(index) {
        const seq = index < 0 ? length + index : index;
        const fix = fixPosition(walk, seq);
        if (!fix) return undefined;
        const { leg, mm, newSegment } = fix;
        return {
            seq,
            t: timeAt(leg, mm),
            ...route.at(mm),
            ele: Number((85 + 10 * Math.sin(mm / 175_000)).toFixed(2)),
            ...(newSegment && { new_segment: true }),
        };
    }
    return {
        length,
        at,
        slice: (from, to) => Array.from({ length: Math.min(to, length) - from }, (_, i) => at(from + i)),
    };
}

function reserve(route, key, atPercent, now) {
    const mm = distanceAt(route.lengthMm, atPercent);
    return {
        ...reserveMarkWalk(new Date(now).toISOString()),
        liveSecret: randomBytes(32).toString('base64url'),
        route: key,
        routeHash: route.hash,
        lengthMm: route.lengthMm,
        atPercent,
        state: 'walking',
        legs: [
            { from: 0, through: mm, at: now - Math.round(mm / pace) },
            { from: mm, through: mm, at: now },
        ],
    };
}

function pointCount(walk) {
    return 1 + walk.legs.reduce((count, leg) => count + Math.ceil((leg.through - leg.from) / stride), 0);
}

/** The starting point that is `minutes` of walking into a named route, as a percent `start` takes. */
export function atPercentAfter(route, minutes) {
    const { lengthMm } = openMarkWalkRoute(route);
    return Math.min(99, Number(((minutes * 60_000 * pace * 100) / lengthMm).toFixed(2)));
}

/** What is said about the saved walk: progress and state, never a coordinate or a secret. */
export function activeWalkView(walk) {
    if (!walk) return { status: 'idle', next: 'Call mark_walk start to place Mark partway along a route.' };
    const leg = walk.legs.at(-1);
    const dueAt = leg.through < walk.lengthMm ? timeAt(leg, Math.min(leg.through + stride, walk.lengthMm)) : undefined;
    const progress = (mm) => Number(((100 * mm) / walk.lengthMm).toFixed(2));
    const pending = walk.nextSeq !== pointCount(walk) || walk.state === 'finishing';
    return {
        status: walk.conflict ? 'conflict' : walk.state,
        route: walk.route,
        tripId: walk.uuid,
        acknowledgedFixes: walk.nextSeq,
        progressPercent: walk.nextSeq > 0 ? progress(fixPosition(walk, walk.nextSeq - 1).mm) : 0,
        pending,
        ...(walk.live && {
            liveSharing: walk.live.stopping
                ? 'stopping'
                : walk.live.resolved
                  ? 'resolved'
                  : walk.live.friendshipId || walk.live.friends
                    ? 'saved'
                    : 'unverified',
            ...(!walk.live.stopping && walk.live.resolved && { after: walk.live.resolved }),
            liveNext: walk.live.stopping
                ? 'Retry stop-sharing with this tripId to verify withdrawal.'
                : walk.live.resolved
                  ? 'Only a fresh reoffer-live with this after value can replace the ended decision.'
                  : 'This local record does not verify current access. Retry the original live action or use stop-sharing with this tripId.',
        }),
        ...(pending && { intendedProgressPercent: progress(leg.through) }),
        ...(walk.conflict && { conflict: walk.conflict }),
        ...(!pending &&
            !walk.conflict &&
            walk.state === 'walking' &&
            dueAt !== undefined && { nextDueAt: new Date(dueAt).toISOString() }),
        next: walk.conflict
            ? 'Restore the route or trip and call mark_walk recover. To withdraw the original walk’s live access and clear the reservation, call abandon with its exact tripId.'
            : pending && walk.state !== 'finishing'
              ? 'Retry the interrupted walk action to verify the saved fixes before moving on.'
              : {
                    walking:
                        'Call mark_walk advance when the next fix is due, pause to leave a gap, or finish to end the trip.',
                    paused: 'Call mark_walk resume to continue with a new segment, or finish to end the trip here.',
                    finishing: 'Call mark_walk finish to verify or retry the pending finish.',
                    finished: 'Open the finished trip as Mark, or call mark_walk start for a new trip.',
                }[walk.state],
    };
}

async function sync(walk, route, request, save, cached, liveEpoch) {
    const points = trackSource(walk, route);
    const metrics = { pointsSent: 0 };
    const finish = walk.state === 'finishing';
    const saveProgress = () => {
        if (walk.phase === 'finished') {
            walk.state = 'finished';
            delete walk.live;
            delete walk.liveSecret;
        }
        save();
    };
    const outcome = await uploadMarkTrack(request, walk, points, walkName, saveProgress, metrics, {
        finish,
        cached,
        liveSecret: walk.liveSecret,
        liveEpoch,
    });
    if (!['uploaded', 'finished'].includes(outcome))
        await markConflict(walk, outcome === 'missing' ? 'missing' : 'trip', request, save);
}

async function markConflict(walk, reason, request, save) {
    walk.conflict = reason;
    save();
    await stopMarkLive(walk, request, save, { conflict: true });
    return activeWalkView(walk);
}

async function pinnedRoute(walk, request, save) {
    if (!activeWalkRoutes.includes(walk.route)) return;
    // Only a successful read can establish that the route's geometry changed.
    try {
        const route = openMarkWalkRoute(walk.route);
        if (route.hash === walk.routeHash && route.lengthMm === walk.lengthMm) return route;
    } catch (error) {
        if (walk.live && !walk.live.resolved) await stopMarkLive(walk, request, save, { conflict: true });
        throw error;
    }
}

async function recoverWalk(walk, route, request, save, fenceCreation = false) {
    if (!route) return markConflict(walk, 'route', request, save);
    const { outcome, ...observed } = await inspectMarkTrack(request, walk, trackSource(walk, route), walkName);
    if (outcome === 'open') {
        Object.assign(walk, observed, { phase: 'uploading' });
        delete walk.pendingThrough;
    } else if (outcome === 'finished') {
        walk.state = 'finished';
        walk.phase = 'finished';
        delete walk.revision;
        delete walk.live;
        delete walk.liveSecret;
    } else if (outcome !== 'missing' || walk.nextSeq !== 0 || ![undefined, 'creating'].includes(walk.phase)) {
        return markConflict(walk, outcome === 'missing' ? 'missing' : 'trip', request, save);
    }
    if (fenceCreation) await stopMarkLive(walk, request, save, { conflict: true });
    delete walk.conflict;
    delete walk.conflictFence;
    save();
    return activeWalkView(walk);
}

async function abandonWalk(entry, walk, route, request, save) {
    if (route) {
        const { outcome } = await inspectMarkTrack(request, walk, trackSource(walk, route), walkName);
        if (!['missing', 'edited'].includes(outcome))
            throw fail('This reservation still matches the trip. Recover it or finish it normally.');
    } else {
        // The route conflict still needs a verified response for this exact owner's trip.
        const { status, data } = await request('/account/trips/' + walk.uuid + '/unshared');
        if (
            status !== 404 &&
            (status !== 200 ||
                data?.trip?.uuid !== walk.uuid ||
                data.trip.access !== 'owner' ||
                !validMarkHash(data.revision) ||
                typeof data.has_shares !== 'boolean')
        )
            throw fail('Could not verify the saved trip. Restore the route or retry with the current app.');
    }
    if (walk.liveSecret) await stopMarkLive(walk, request, save, { abandon: true });
    delete entry.walk;
    save();
    return { ...activeWalkView(), abandonedTripId: walk.uuid };
}

/** Confirm the exact acknowledged synthetic prefix before requesting access for one peer. */
export async function offerActiveWalk(entry, tripId, peer, request, save, after, sending) {
    await verifyPrefix(entry.walk, tripId, request, save);
    return requestMarkLive(entry.walk, peer, request, save, after, sending);
}

/** The DEV panel shares a fully acknowledged walk with all current friends until explicitly stopped. */
export async function sharePanelWalk(entry, friends, request, save) {
    const walk = entry.walk;
    const live = walk.live;
    if (!friends.length || walk.panelStopped || live?.stopping || live?.resolved) return;
    // A pending invitation has its own consent receipt. Never displace it with an automatic grant.
    if (live && !live.friends && !friends.includes(live.friendshipId)) return;
    const shared = new Set(live?.friends ?? [live?.friendshipId]);
    if (friends.every((id) => shared.has(id))) return;
    await verifyPrefix(walk, walk.uuid, request, save);
    await shareMarkLive(walk, friends, request, save);
}

async function verifyPrefix(walk, tripId, request, save) {
    if (
        walk?.uuid !== tripId ||
        walk.conflict ||
        !walk.liveSecret ||
        !['walking', 'paused'].includes(walk.state) ||
        walk.phase !== 'uploading' ||
        walk.pendingThrough !== undefined ||
        walk.nextSeq !== pointCount(walk)
    )
        throw fail('Only a walking or paused walk with all its positions stored can be offered.');
    const route = await pinnedRoute(walk, request, save);
    if (!route) {
        await markConflict(walk, 'route', request, save);
        throw fail('The saved route changed. Restore it and recover the walk before making an offer.');
    }
    const observed = await inspectMarkTrack(request, walk, trackSource(walk, route), walkName);
    if (
        observed.outcome !== 'open' ||
        observed.generation !== walk.generation ||
        observed.revision !== walk.revision ||
        observed.nextSeq !== walk.nextSeq
    ) {
        await markConflict(walk, observed.outcome === 'missing' ? 'missing' : 'trip', request, save);
        throw fail('The acknowledged trip prefix changed. Recover the exact walk before making an offer.');
    }
}

function availableProgress(walk, toPercent, now) {
    const leg = walk.legs.at(-1);
    const capacity = Math.max(0, now - leg.at) * pace;
    const target = Math.min(walk.lengthMm, distanceAt(walk.lengthMm, toPercent));
    if (target === walk.lengthMm && timeAt(leg, walk.lengthMm) <= now) return target;
    const possible = Math.min(target - leg.from, capacity);
    return Math.max(leg.through, leg.from + Math.floor(possible / stride) * stride);
}

/** Run one bounded operation. The caller verifies the account and holds the state lock. */
export async function runActiveWalk(action, options, entry, request, save, { now = Date.now(), by } = {}) {
    let walk = entry.walk;
    if (action === 'status') return activeWalkView(walk);
    if (action !== 'start' && !walk) throw fail('Start a walk before controlling it.');
    if (['abandon', 'stop-sharing'].includes(action)) {
        if (walk.uuid !== options.tripId)
            throw fail('The saved trip differs from the requested tripId. Recheck status.');
        if (action === 'stop-sharing') {
            // Even an empty Stop must win over a friend arriving on the next step.
            walk.panelStopped = true;
            save();
            const stopped = await stopMarkLive(walk, request, save, { by });
            return { ...activeWalkView(walk), stopped };
        }
        if (walk.state === 'finished') throw fail('The walk is already finished. Start a new one when ready.');
        return abandonWalk(entry, walk, await pinnedRoute(walk, request, save), request, save);
    }
    if (walk?.conflict) {
        // Only the original intact empty creation can recover its lost generation before withdrawal.
        if (action === 'recover' && walk.liveSecret && !walk.generation && walk.phase === 'creating')
            return recoverWalk(walk, await pinnedRoute(walk, request, save), request, save, true);
        await stopMarkLive(walk, request, save, { conflict: true });
        if (action === 'recover') return recoverWalk(walk, await pinnedRoute(walk, request, save), request, save);
        return activeWalkView(walk);
    }
    if (action === 'recover' && walk.state !== 'finished')
        return recoverWalk(walk, await pinnedRoute(walk, request, save), request, save);
    // A `finish` that found it finished ended nothing.
    if (walk?.state === 'finished' && action !== 'start')
        return { ...activeWalkView(walk), ...(action === 'finish' && { unchanged: true }) };
    if (action === 'start' && (!walk || walk.state === 'finished')) {
        const route = openMarkWalkRoute(options.route);
        walk = reserve(route, options.route, options.atPercent, now);
        entry.walk = walk;
        save();
        await sync(walk, route, request, save, false);
        return activeWalkView(walk);
    }
    if (action === 'start' && (walk.route !== options.route || walk.atPercent !== options.atPercent))
        throw fail('Mark already has an active walk. Finish it before starting a different one.');
    if (walk.state === 'finishing' && action !== 'finish')
        throw fail('Finish the pending walk before issuing another control.');
    const leg = walk.legs.at(-1);
    const through =
        action === 'advance' && walk.state === 'walking' ? availableProgress(walk, options.toPercent, now) : undefined;
    const finishing = action === 'finish' || through === walk.lengthMm;
    // Persist withdrawal before a lost lease response or prefix reconciliation can interrupt completion.
    if (finishing && walk.state !== 'finishing' && walk.liveSecret && walk.generation)
        await stopMarkLive(walk, request, save);
    const route = await pinnedRoute(walk, request, save);
    if (!route) return markConflict(walk, 'route', request, save);
    // Confirm the stored prefix after a pause or an uncertain write before changing the timeline.
    if (
        walk.state !== 'finishing' &&
        ((action === 'resume' && walk.state === 'paused') ||
            walk.phase !== 'uploading' ||
            walk.pendingThrough !== undefined ||
            walk.nextSeq !== pointCount(walk))
    ) {
        const uploadEpoch = finishing ? undefined : await markLiveEpoch(walk, request, save, false);
        await sync(walk, route, request, save, false, uploadEpoch);
    }
    if (walk.conflict) return activeWalkView(walk);

    const liveEpoch = finishing ? undefined : await markLiveEpoch(walk, request, save);
    if (action === 'finish') {
        // Whoever's press began the end keeps it, whoever completes it: the log is owed it once it is confirmed.
        if (walk.state !== 'finishing' || !walk.finishBy) walk.finishBy = by;
        walk.state = 'finishing';
        save();
        await sync(walk, route, request, save, true);
    } else if (action === 'pause' && walk.state === 'walking') {
        walk.state = 'paused';
        save();
    } else if (action === 'resume' && walk.state === 'paused') {
        if (walk.legs.length >= maxLegs && (walk.legs.length < 3 || leg.through !== leg.from))
            throw fail('This walk reached its pause limit. Finish it and start a new one.');
        const anchor = {
            from: leg.through,
            through: leg.through,
            at: Math.max(now, timeAt(leg, leg.through) + 1),
        };
        if (walk.legs.length > 2 && leg.through === leg.from) walk.legs.pop();
        walk.legs.push(anchor);
        walk.state = 'walking';
        save();
    } else if (action === 'advance' && walk.state === 'walking') {
        if (through !== leg.through) {
            leg.through = through;
            if (through === walk.lengthMm) walk.state = 'finishing';
            save();
            await sync(walk, route, request, save, true, walk.state === 'finishing' ? undefined : liveEpoch);
        }
    }
    return activeWalkView(walk);
}
