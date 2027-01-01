// The signed-in map owns one short-lived viewer. Geometry never enters controller storage or Inertia props.
// The person's own walk, as the friends see it, is `live-sharing.ts`.
import { computed, markRaw, shallowReactive, watch } from 'vue';
import '../../css/live-friends.css';
import { drivingDirections } from '../map/directions';
import type { Controller } from '../record/controller';
import type { LiveApi } from '../record/api';
import { accountDeadline, admit } from '../record/update-retry';
import type { Reply } from '../record/sync';
import { takeFriend } from './live-handoff';
import { createSharing, type Owner } from './live-sharing';
import {
    friendPositions,
    grantOf,
    listedWalk,
    LIVE_LIST_LIMIT,
    type Grant,
    readTrail,
    remaining,
    sameGrant,
    sameWalk,
    startRead,
    type LiveWalk,
    type Trail,
    visibleWalks,
} from './live-walk';

const displayGrace = 350;
/** Where the server has no socket the page asks this often, as the apps do (`docs/app-api.md`). */
const POLL_MS = 10_000;

interface Intent {
    source: string;
    grant: Grant;
    complete: (ok: boolean) => void;
}

/** A friend's place, and the name on the map that is nearest to it. `null` for a name while the map has none to read. */
export interface FriendPlace {
    source: string;
    at: [number, number];
    near: { name: string; awayM: number } | null;
}

/** The panel and canvas share one account's authorization lifecycle. */
export type LiveFriends = ReturnType<typeof createLiveFriends>;

/** A single batched list authorizes every marker. The map loads one trail at a time. */
export function createLiveFriends(
    ctl: Controller,
    api: LiveApi,
    current: () => boolean,
    viewer: number,
    reserveReads: (count: number) => number | Promise<number> = () => 0,
) {
    const state = shallowReactive({
        walks: [] as LiveWalk[],
        hidden: new Map<string, Grant>(),
        trail: null as Trail | null,
        focused: undefined as Grant | undefined,
        profile: undefined as Grant | undefined,
        camera: null as Trail | null,
        connected: false,
        /** The server has no socket, as on a public site, so nothing hints at a change: the page asks by itself. */
        polled: false,
        /** Nobody can say that what the map shows of friends is still so. */
        get disconnected(): boolean {
            return this.polled ? this.failed : !this.connected;
        },
        rechecking: false,
        concealed: false,
        failed: false,
        rendererFailed: false,
        deferred: false,
        now: Date.now(),
        /** How many lists of walks have been answered: what the map shows after one is so, and not only for want of an answer. */
        answered: 0,
        /** Where the chosen friend is among the names on the map (`map/friends-overlay.ts`). */
        place: null as FriendPlace | null,
        owner: null as Owner | null,
        sharing: false,
        get stopping() {
            return ctl.withdrawals?.stopping ?? false;
        },
        working: false,
        ownerFailed: false,
        offline: !navigator.onLine,
    });
    const ownTrip = () => ctl.state.recorder.trip?.uuid;
    const available = () => current() && !disposed && !suspended && document.visibilityState !== 'hidden';
    const allowed = () => !holds && available() && ctl.state.recorder.phase === 'idle' && !state.offline;
    const positions = computed(() => friendPositions({ state, allowed }));
    const canShow = () =>
        allowed() &&
        !ctl.state.placing &&
        !ctl.trips.state.follow &&
        !ctl.trips.state.review &&
        ctl.state.panel === 'none' &&
        !ctl.state.dialog;
    const idle = () => canShow() && ctl.state.locate !== 'follow';
    let disposed = false;
    let suspended = false;
    let denied = false;
    let selected: Grant | undefined;
    let discoverPreview = true;
    let deferred: Grant | undefined;
    let acceptance: Grant | undefined;
    let observed: { version: number; accepted: Set<number> } | undefined;
    let ownerOpen = false;
    let holds = 0;
    let cameraVersion = 0;
    let intent: Intent | undefined;
    let mount: ((current: () => boolean) => Promise<void>) | undefined;
    let installation = 0;
    let mounting: Promise<void> | undefined;
    let revision = 0;
    let pending = false;
    let reading: Promise<void> | undefined;
    let until = 0;
    let renewal: ReturnType<typeof setTimeout> | undefined;
    let nextShort = 0;
    let shortCheck: ReturnType<typeof setTimeout> | undefined;
    let polling: ReturnType<typeof setTimeout> | undefined;
    let askedAt = -POLL_MS;
    /** The page hears of changes, by a socket or by asking. After a socket was lost it does not, until it joins again. */
    const followed = () => state.connected || state.polled;
    function retireShort() {
        clearTimeout(shortCheck);
        shortCheck = undefined;
    }
    let checkedExpired = false;
    let retries = 0;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let displayTimer: ReturnType<typeof setTimeout> | undefined;
    let clock: ReturnType<typeof setInterval> | undefined;
    function captureCamera() {
        const version = cameraVersion;
        const ready = idle();
        // An already busy map may offer a deferred Show, never a later automatic fit.
        return () => version === cameraVersion && (ready || !idle());
    }
    function cancelCamera() {
        cameraVersion++;
        intent?.complete(false);
        intent = undefined;
        state.camera = null;
    }

    function fitted(trail: Trail) {
        if (
            !intent ||
            state.camera !== trail ||
            !sameGrant(trail.walk, intent.grant) ||
            !idle() ||
            state.rechecking ||
            state.rendererFailed ||
            remaining(trail.walk) <= 0
        )
            return;
        intent.complete(true);
        intent = undefined;
        state.camera = null;
        state.focused = grantOf(trail.walk);
    }

    function rendererFailure() {
        if (disposed) return;
        installation++;
        state.rendererFailed = true;
        cancelCamera();
    }
    function retryRenderer() {
        if (!mount) return;
        state.rendererFailed = false;
        const version = ++installation;
        const current = () => !disposed && installation === version;
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(reject, 15_000);
        });
        mounting = Promise.race([mount(current), timeout])
            .catch(() => {
                if (current()) rendererFailure();
            })
            .finally(() => clearTimeout(timer));
        return mounting;
    }
    function renderer(install: (current: () => boolean) => Promise<void>) {
        mount = install;
        return retryRenderer();
    }

    function retireRenewal() {
        clearTimeout(renewal);
        renewal = undefined;
    }
    function scheduleRenewal(delay: number) {
        retireRenewal();
        renewal = setTimeout(() => {
            renewal = undefined;
            void automatic();
        }, delay);
    }
    // With the socket lost nothing else asks again after "too many requests": one read when the wait ends, and no second one
    // until a read has been answered or the page has been put away and taken up again.
    let afterWait: ReturnType<typeof setTimeout> | undefined;
    let askedAfterWait = false;
    function retireAfterWait() {
        clearTimeout(afterWait);
        afterWait = undefined;
    }
    function askAfterWait() {
        retireAfterWait();
        if (askedAfterWait) return;
        afterWait = setTimeout(() => {
            askedAfterWait = true;
            void automatic();
        }, limit() - Date.now());
    }
    function settleDisplay() {
        clearTimeout(displayTimer);
        displayTimer = undefined;
        state.concealed = false;
    }
    function clear() {
        retireShort();
        retireRenewal();
        clearTimeout(expiry);
        clearInterval(clock);
        clock = undefined;
        state.walks = [];
        state.rechecking = false;
        state.trail = null;
        state.camera = null;
        settleDisplay();
    }

    function suspend() {
        acceptance = undefined;
        dismiss();
        retireAutomatic();
        retireAfterWait();
        askedAfterWait = false;
        askedAt = -POLL_MS;
        revision++;
        pending = false;
        cancelCamera();
        clear();
    }

    const limit = () => Math.max(until, accountDeadline(viewer));
    function throttle(seconds: number) {
        if (!Number.isFinite(seconds) || seconds <= 0) return;
        until = Math.max(until, Date.now() + seconds * 1000);
    }
    function accountWait(event: Event) {
        if (event instanceof CustomEvent && event.detail?.wait) throttle(event.detail.wait);
    }

    let automaticVersion = 0;
    let autoTimer: ReturnType<typeof setTimeout> | undefined;
    function retireAutomatic() {
        automaticVersion++;
        clearTimeout(autoTimer);
        autoTimer = undefined;
    }
    // Socket reconciliation already reserved its whole batch. Timers and recovery reserve
    // the same list plus optional detail, or one owner read, without holding up gestures.
    async function automatic() {
        if (!available() || holds || state.offline || autoTimer) return;
        const uuid = ownTrip();
        if (!uuid && !allowed()) return;
        const serial = ++automaticVersion;
        const cost = () => (uuid ? 1 : intent || acceptance || deferred || selected ? 2 : 1);
        const count = cost();
        const due = reserveReads(count);
        const at = typeof due === 'number' ? due : await due;
        function run() {
            if (serial !== automaticVersion) return;
            autoTimer = undefined;
            if (!available() || holds || uuid !== ownTrip() || state.offline) return;
            const wait = Math.max(at, until, accountDeadline(viewer)) - Date.now();
            if (wait > 0) autoTimer = setTimeout(run, wait);
            else if (count < cost()) void automatic();
            else if (uuid) void sharing.inspect();
            else if (allowed()) void refresh();
        }
        run();
    }

    function arm(expiredInTransit = false, keepRenewal = false) {
        clearTimeout(expiry);
        if (!keepRenewal) retireRenewal();
        const valid = state.walks.filter((walk) => remaining(walk) > 0);
        const expired =
            expiredInTransit || state.walks.some((walk) => !valid.includes(walk) && !state.hidden.has(walk.source));
        if (valid.length !== state.walks.length) {
            const grant = intent?.grant;
            if (grant && state.walks.some((walk) => sameGrant(walk, grant) && remaining(walk) <= 0)) cancelCamera();
            state.walks = valid;
            if (state.trail && !valid.includes(state.trail.walk)) {
                state.trail = null;
                state.camera = null;
            }
        }
        // A source can renew silently after a short last lease. Drop its expired display
        // immediately and make one batched check, spaced even for sub-second responses.
        if (expired && followed() && allowed() && !state.rechecking && !shortCheck) {
            shortCheck = setTimeout(
                () => {
                    shortCheck = undefined;
                    nextShort = performance.now() + 3000;
                    void automatic();
                },
                Math.max(0, nextShort - performance.now()),
            );
        }
        if (!valid.length) {
            clearInterval(clock);
            clock = undefined;
            return;
        }
        expiry = setTimeout(() => arm(), Math.ceil(Math.min(...valid.map(remaining))));
        const visible = valid.filter((walk) => !state.hidden.has(walk.source));
        const left = Math.min(...visible.map(remaining));
        if (
            !renewal &&
            !expired &&
            !shortCheck &&
            state.connected &&
            !state.rechecking &&
            visible.length &&
            left > 10_000
        )
            scheduleRenewal(Math.ceil(left - 9000));
        if (!clock)
            clock = setInterval(() => {
                state.now = Date.now();
                if (!allowed() || state.walks.some((walk) => remaining(walk) <= 0)) armOrClear();
            }, 1000);
    }
    function armOrClear() {
        if (!allowed()) suspend();
        else arm();
    }

    function forgetHidden(grant: Grant) {
        const held = state.hidden.get(grant.source);
        if (!held || !sameGrant(held, grant)) return;
        const hidden = new Map(state.hidden);
        hidden.delete(grant.source);
        state.hidden = hidden;
    }

    function failure(reply?: Reply, detail?: Grant) {
        const choice = intent?.grant ?? acceptance;
        if (choice) {
            if (reply?.status === 403 || reply?.status === 404) {
                forgetHidden(choice);
                if (selected && sameGrant(choice, selected)) selected = undefined;
            } else if (!state.hidden.has(choice.source) && (acceptance || !selected || !sameGrant(choice, selected))) {
                // An off-page receipt may be the only way to authorize this walk again.
                deferred = choice;
                state.deferred = true;
            }
        }
        acceptance = undefined;
        const transient = reply?.status === 0 || (reply?.status ?? 0) >= 500;
        const again = transient && retries < 2 ? 1000 * 2 ** retries++ : 0;
        // A lost answer says nothing of the permission, which holds until its lease has run out (`arm`). A hint before it does.
        const kept = again > 0 && !detail && followed() && !state.rechecking;
        if (detail && reply?.status !== 401) {
            // The bulk read independently authorized every other marker.
            state.walks = state.walks.filter((walk) => !sameWalk(walk, detail));
            state.trail = null;
            settleDisplay();
            arm();
        } else if (!kept) clear();
        cancelCamera();
        state.failed = !kept;
        if (reply?.status === 429) throttle(reply.retryAfter ?? 60);
        const delay = Math.max(limit() - Date.now(), again);
        if (followed() && delay > 0) scheduleRenewal(delay);
        // A wait alone: no reply is a wait that stood before the read. A network or server error is never asked again.
        else if ((!reply || reply.status === 429) && limit() > Date.now()) askAfterWait();
    }

    // A queued read can retire a positive reply. A negative reply still retires the
    // exact marker that was present when it started, never a replacement authorization.
    function revoke(walk: LiveWalk, replacement?: LiveWalk | null) {
        if (!available() || !state.walks.includes(walk)) return;
        state.walks = state.walks.filter((row) => row !== walk);
        if (state.trail && sameGrant(state.trail.walk, walk)) state.trail = null;
        if (selected && sameGrant(selected, walk) && !(replacement && sameWalk(replacement, walk)))
            selected = undefined;
        if (intent && sameGrant(intent.grant, walk)) cancelCamera();
        if (acceptance && sameGrant(acceptance, walk)) acceptance = undefined;
        if (deferred && sameGrant(deferred, walk)) {
            deferred = undefined;
            state.deferred = false;
        }
        arm();
    }

    async function read(version: number) {
        const fresh = () => allowed() && revision === version;
        if (limit() > Date.now()) {
            until = limit();
            return failure();
        }
        const start = startRead();
        const displayed = state.walks;
        const list = await api.liveWalks();
        const rows = list.body?.walks;
        if (!fresh()) {
            if (list.status === 200 && Array.isArray(rows) && rows.length <= LIVE_LIST_LIMIT) {
                const authorized = rows.map((row) => listedWalk(row, start));
                for (const prior of displayed) {
                    // A full page can omit an authorized walker. An explicit replacement
                    // or an expired lease always retires that walk, even on a full page.
                    const match = authorized.find(
                        (walk) => walk && (walk.uuid === prior.uuid || walk.source === prior.source),
                    );
                    if (match ? !sameGrant(match, prior) || remaining(match) <= 0 : rows.length < LIVE_LIST_LIMIT)
                        revoke(prior, match);
                }
            } else if (list.status === 403 || list.status === 404) for (const prior of displayed) revoke(prior);
            return;
        }
        if (list.status !== 200 || !Array.isArray(rows) || rows.length > LIVE_LIST_LIMIT) return failure(list);
        // An expired row still identifies a hidden walk. Only absence or replacement
        // can retire that preference, and no expired geometry reaches the display.
        const returned = new Map<string, LiveWalk>();
        const trips = new Set<string>();
        const walks: LiveWalk[] = [];
        let expiredInTransit = false;
        for (const row of rows) {
            const walk = listedWalk(row, start);
            if (!walk || returned.has(walk.source) || trips.has(walk.uuid)) return failure();
            if (observed?.version === version && !observed.accepted.has(walk.friendship_id)) continue;
            returned.set(walk.source, walk);
            trips.add(walk.uuid);
            if (remaining(walk) <= 0) {
                if (!state.hidden.has(walk.source)) expiredInTransit = true;
                continue;
            }
            const held = state.walks.find((other) => other.source === walk.source);
            if (
                held &&
                (held.epoch > walk.epoch ||
                    (sameGrant(held, walk) && held.projection_version > walk.projection_version))
            )
                return failure();
            walks.push(walk);
        }
        if (state.hidden.size) {
            const hidden = new Map(state.hidden);
            for (const [source, choice] of hidden) {
                const current = returned.get(source);
                if (current && sameWalk(current, choice)) hidden.set(source, grantOf(current));
                else if (current || trips.has(choice.uuid) || rows.length < LIVE_LIST_LIMIT) hidden.delete(source);
            }
            state.hidden = hidden;
        }
        const request = intent;
        // Only an established selection can follow an audience edit. A pending fit,
        // acceptance or deferred choice is always pinned to the original grant.
        const pinned = request?.grant ?? acceptance ?? deferred;
        // Fresh discovery gives the newest visible walker a dimmed preview without framing the map.
        const preview =
            discoverPreview &&
            !state.deferred &&
            !pinned &&
            !selected &&
            walks.find((walk) => walk.position && !state.hidden.has(walk.source));
        const choice = pinned ?? selected ?? (preview ? grantOf(preview) : undefined);
        // Recenter owns a single exact fit, independently of the previously selected trail.
        const followSelection =
            !!selected && !acceptance && !deferred && (!request || sameGrant(selected, request.grant));
        const requested = !!request || !!(choice && !state.hidden.has(choice.source));
        const matches = (walk: LiveWalk) =>
            !!choice &&
            sameWalk(choice, walk) &&
            (choice.epoch === walk.epoch || (followSelection && walk.epoch > choice.epoch));
        const active = requested && walks.find(matches);
        const grant = active && followSelection ? grantOf(active) : choice;
        // A known receipt can be older than the bounded discovery page. Its own policy
        // read must authorize exactly that grant, even if the source has been replaced.
        const outside =
            grant &&
            !active &&
            rows.length === LIVE_LIST_LIMIT &&
            !returned.has(grant.source) &&
            !trips.has(grant.uuid) &&
            requested &&
            (observed?.version !== version || observed.accepted.has(grant.friendship_id));
        let next: Trail | null = null;
        if (grant && ((active && grant !== deferred) || outside)) {
            const held = state.trail;
            const prior = held && sameGrant(grant, held.walk) && remaining(held.walk) > 0 ? held : undefined;
            if (active && prior && prior.walk.projection_version === active.projection_version)
                next = { ...prior, walk: active };
            else {
                // Every marker in this list is already authorized independently of a slow selected detail.
                if (!displayTimer || !active || !prior) state.trail = null;
                state.walks = walks.filter((walk) => !state.hidden.has(walk.source));
                state.now = Date.now();
                state.rechecking = false;
                state.concealed = false;
                arm();
                if (!fresh()) return;
                // The discovery caller couldn't budget a detail before it knew there was a preview.
                if (
                    preview &&
                    !(await admit(
                        Object.assign(fresh, { reserve: reserveReads, remaining: () => limit() - Date.now() }),
                    ))
                )
                    return;
                if (limit() > Date.now()) return failure(undefined, grant);
                const at = startRead();
                const detail: Reply = await api.liveWalk(grant.uuid, prior?.walk).catch(() => ({ status: 0 }));
                const snapshot = detail.status === 200 ? listedWalk(detail.body, at) : null;
                if (!fresh()) {
                    if (
                        active &&
                        (detail.status === 404 ||
                            detail.status === 403 ||
                            (snapshot && (!sameGrant(grant, snapshot) || remaining(snapshot) <= 0)))
                    )
                        revoke(active, snapshot);
                    return;
                }
                // A relationship read can win the race with this detail. The other
                // authorized markers already have their own leases and renewal timer.
                if (observed?.version === version && !observed.accepted.has(grant.friendship_id)) return;
                if (state.hidden.has(grant.source) && (!request || request !== intent)) return;
                if (snapshot && remaining(snapshot) <= 0) expiredInTransit = true;
                // The audience can also change after discovery. Only a fresh full
                // snapshot can carry an established selection into the new epoch.
                const advanced =
                    snapshot && followSelection && sameWalk(grant, snapshot) && snapshot.epoch > grant.epoch;
                if (
                    detail.status === 404 ||
                    detail.status === 403 ||
                    (snapshot && (remaining(snapshot) <= 0 || (!advanced && !sameGrant(grant, snapshot))))
                ) {
                    if (snapshot && sameWalk(snapshot, grant) && state.hidden.has(grant.source))
                        state.hidden = new Map(state.hidden).set(grant.source, grantOf(snapshot));
                    else forgetHidden(grant);
                    if (active) walks.splice(walks.indexOf(active), 1);
                } else {
                    if (!snapshot) return failure(detail, grant);
                    next = readTrail(detail.body, at, advanced ? snapshot : active || snapshot, prior);
                    if (!next) return failure(undefined, grant);
                    if (active) walks[walks.indexOf(active)] = next.walk;
                    else walks.push(next.walk);
                }
            }
        }
        if (next && remaining(next.walk) <= 0) {
            next = null;
            expiredInTransit = true;
        }
        acceptance = undefined;
        retries = 0;
        retireAfterWait();
        askedAfterWait = false;
        if (next && request === intent && request) forgetHidden(request.grant);
        state.failed = false;
        state.now = Date.now();
        state.walks = walks.filter(
            (walk) =>
                !state.hidden.has(walk.source) &&
                remaining(walk) > 0 &&
                (observed?.version !== version || observed.accepted.has(walk.friendship_id)),
        );
        // A busy map keeps only the exact choice. It never draws the deferred line or
        // frames it until the viewer explicitly asks, even beyond the discovery page.
        if (deferred && grant === deferred) {
            next = null;
            if (!state.walks.some((walk) => sameGrant(walk, grant)) && !expiredInTransit) {
                deferred = undefined;
                state.deferred = false;
            }
        }
        state.trail = next;
        if (next) discoverPreview = false;
        state.rechecking = false;
        settleDisplay();
        const recheck = expiredInTransit && !checkedExpired && followed();
        checkedExpired = expiredInTransit;
        selected = next ? grantOf(next.walk) : recheck ? grant : undefined;
        if (request && request === intent) {
            if (next?.walk.position && sameGrant(next.walk, request.grant) && idle() && !state.rendererFailed)
                state.camera = next;
            else cancelCamera();
        }
        if (!walks.length && !recheck) {
            // A later walk gets its own preview. A hidden or temporarily expired walk still has a list entry.
            if (!rows.length && !request) {
                discoverPreview = true;
                dismiss();
            }
            clear();
        } else arm(recheck);
        if (!recheck) state.answered++;
    }

    // A later hint invalidates the in-flight answer immediately. Keep at most one follow-up read.
    function refresh() {
        if (!allowed()) {
            suspend();
            return Promise.resolve();
        }
        retireAutomatic();
        retireShort();
        revision++;
        pending = true;
        if (!reading)
            reading = (async () => {
                try {
                    while (pending && allowed()) {
                        pending = false;
                        askedAt = performance.now();
                        await read(revision);
                    }
                } finally {
                    // Release the slot in the same turn as the final pending check.
                    reading = undefined;
                    if (state.polled) poll();
                }
            })();
        return reading;
    }

    // Preserve the exact HTTP snapshot even when socket loss has cancelled camera authority.
    function snapshot(grant: Grant) {
        if (!allowed()) return defer(grant);
        selected = acceptance = grantOf(grant);
        deferred = undefined;
        state.deferred = false;
        return refresh();
    }

    async function defer(grant?: Grant) {
        if (!available()) return;
        if (grant) deferred = grantOf(grant);
        state.deferred = true;
        if (allowed()) await refresh();
    }

    async function show(target: { source: string; grant?: Grant }) {
        if (!canShow() || (target.grant && !idle())) {
            await defer(target.grant);
            return false;
        }
        const row =
            target.grant ??
            state.walks.find((walk) => walk.source === target.source && remaining(walk) > 0) ??
            state.hidden.get(target.source);
        if (!row || row.source !== target.source) return false;
        // Only an explicit panel action can take over the camera from the viewer's location.
        if (!target.grant) ctl.releaseFollow();
        discoverPreview = false;
        cancelCamera();
        let settle!: (ok: boolean) => void;
        const action = new Promise<boolean>((done) => (settle = done));
        const request: Intent = { source: target.source, grant: grantOf(row), complete: settle };
        state.deferred = false;
        deferred = undefined;
        intent = request;
        acceptance = target.grant ? request.grant : undefined;
        // A hint may retire a read while its replacement waits for capacity. Only a
        // completed fit closes the panel. Bound even a permanently unavailable style.
        const timeout = setTimeout(() => {
            if (intent === request) cancelCamera();
        }, 30_000);
        void refresh().then(() => {
            if (intent !== request) return;
            if (!allowed()) cancelCamera();
            else if (!mounting) rendererFailure();
        });
        try {
            return await action;
        } finally {
            clearTimeout(timeout);
        }
    }

    function dismiss() {
        state.profile = undefined;
        state.focused = undefined;
    }

    /** A panel follows newer fixes under the same grant. A replacement audience cannot inherit it. */
    function visibleFriend(grant: Grant) {
        return visibleWalks({ state, allowed }).find((walk) => walk.position && sameGrant(walk, grant));
    }
    const profile = computed(() => state.profile && visibleFriend(state.profile));
    // Nothing is shown while a hint waits for a slow answer. Only the answer can say that the walk is gone.
    const unwatchProfile = watch(
        () => !!state.profile && !state.concealed && !profile.value,
        (gone) => {
            if (gone) dismiss();
        },
        { flush: 'sync' },
    );

    function drive(grant: Grant) {
        // Re-read the lease on the click itself. Sleep can delay both the clock tick and the expiry timer.
        if (state.rechecking) return;
        const position = visibleFriend(grant)?.position;
        if (position) drivingDirections(position);
    }

    function pick(grant: Grant) {
        const walk = visibleFriend(grant);
        if (!walk) return;
        state.profile = grantOf(walk);
        state.focused = state.profile;
        if (!intent && !acceptance && !deferred && selected && sameGrant(selected, walk) && state.trail) return;
        discoverPreview = false;
        cancelCamera();
        acceptance = deferred = undefined;
        state.deferred = false;
        selected = grantOf(walk);
        revision++;
        void automatic();
    }

    function hide(source: string) {
        const row = state.walks.find((walk) => walk.source === source);
        if (!row) return;
        // Hiding is a local display choice. No other walk needs to be reauthorized.
        state.hidden = new Map(state.hidden).set(source, grantOf(row));
        state.walks = state.walks.filter((walk) => walk.source !== source);
        if (intent?.source === source) cancelCamera();
        if (acceptance?.source === source) acceptance = undefined;
        if (state.trail?.walk.source === source) state.trail = null;
        if (state.focused?.source === source) dismiss();
        if (selected?.source === source) selected = undefined;
        if (deferred?.source === source) {
            deferred = undefined;
            state.deferred = false;
        }
        arm(
            false,
            state.walks.some((walk) => !state.hidden.has(walk.source)),
        );
    }

    const sharing = createSharing({
        ctl,
        state,
        current,
        available,
        ownTrip,
        open: () => ownerOpen,
        limit,
        throttle,
        automatic,
        retireAutomatic,
    });

    function panel(open: boolean) {
        ownerOpen = open;
        if (!open) return;
        sharing.recheck();
        if (ownTrip()) void sharing.inspect();
        else if (!state.connected || !state.walks.length || state.failed) void refresh();
    }

    function relationships(ids: number[]) {
        // A list already in flight can carry a removed row even before its first marker exists.
        const accepted = new Set(ids);
        if (reading) observed = { version: revision, accepted };
        if (state.hidden.size)
            state.hidden = new Map([...state.hidden].filter(([, grant]) => accepted.has(grant.friendship_id)));
        if (deferred && !accepted.has(deferred.friendship_id)) {
            deferred = undefined;
            state.deferred = false;
        }
        if (selected && !accepted.has(selected.friendship_id)) selected = undefined;
        if (intent && !accepted.has(intent.grant.friendship_id)) cancelCamera();
        if (acceptance && !accepted.has(acceptance.friendship_id)) acceptance = undefined;
        if (state.trail && !accepted.has(state.trail.walk.friendship_id)) state.trail = null;
        // Retire the affected walk, leaving discovery and renewal intact for the others.
        const kept = state.walks.filter((walk) => accepted.has(walk.friendship_id));
        if (kept.length !== state.walks.length) {
            state.walks = kept;
            arm();
        }
    }

    function holdRelationship() {
        holds++;
        suspend();
        return () => {
            holds--;
            if (!available() || holds) return;
            if (ownTrip()) void sharing.inspect();
            else void refresh();
        };
    }

    /**
     * Asks again, and so on, whatever came of the last answer. `automatic` skips what must not be asked now. The pace is
     * counted from the question, so that a slow answer does not let the lease run out before the next.
     */
    function poll(delay = Math.max(0, askedAt + POLL_MS - performance.now())) {
        clearTimeout(polling);
        // An answer that was on its way when the map was left ends up here too.
        if (disposed) return;
        polling = setTimeout(() => {
            poll(POLL_MS);
            // An answer that is on its way, or a retry that is due, comes first. The person's own walk asks on its own.
            if (!reading && !renewal && !ownTrip()) void automatic();
        }, delay);
    }

    // Swap ordinary GPS updates without a blank frame. An unanswered hint can never extend this window.
    function signal(event: 'lost' | 'joined' | 'changed' | 'off') {
        if (event === 'off') {
            state.connected = false;
            state.polled = true;
            // The first look can have failed before it was known that no socket would mend it.
            return state.failed ? poll(0) : poll();
        }
        retireShort();
        retireAutomatic();
        retireAfterWait();
        if (event === 'lost') {
            state.connected = false;
            const receipt = acceptance;
            suspend();
            if (receipt) void snapshot(receipt);
            return;
        }
        revision++;
        pending = false;
        retireRenewal();
        state.rechecking = true;
        state.camera = null;
        state.connected = true;
        if (event === 'joined' || !state.walks.length) {
            state.concealed = true;
        } else if (!displayTimer && !state.concealed) {
            const trailLease = state.trail ? remaining(state.trail.walk) : Infinity;
            displayTimer = setTimeout(
                () => {
                    displayTimer = undefined;
                    if (state.rechecking) state.concealed = true;
                    state.trail = null;
                },
                Math.max(0, Math.min(displayGrace, trailLease)),
            );
        }
    }

    function reconcile() {
        if (!available() || holds) return;
        if (ownTrip()) {
            if (ownerOpen || state.sharing) void sharing.inspect();
            // A page that asks by itself keeps its own pace: this is not a hint.
        } else if (!state.polled) return refresh();
    }
    const unwatch = watch(
        [() => ctl.state.recorder.phase, ownTrip],
        ([phase, uuid], before) => {
            if (phase !== 'idle' && (!before?.[0] || before[0] === 'idle' || before[1] !== uuid)) {
                const receipt = before?.[0] ? acceptance : takeFriend(viewer);
                suspend();
                if (receipt) void defer(receipt);
            }
            if (uuid !== before?.[1]) {
                retireAutomatic();
                sharing.startOver();
            }
            if (phase === 'idle' && !uuid && (before?.[0] !== 'idle' || before?.[1])) {
                const grant = takeFriend(viewer);
                if (grant?.frame === false) void defer(grant);
                else if (grant) void show({ source: grant.source, grant });
                else void automatic();
            }
        },
        { immediate: true, flush: 'sync' },
    );
    const unwatchGate = watch(
        idle,
        (ready) => {
            if (!ready) cancelCamera();
        },
        { flush: 'sync' },
    );
    // After the watcher above, whose first run starts it over.
    const unwatchSharing = sharing.watch();
    function conceal() {
        suspended = true;
        sharing.conceal();
        suspend();
    }
    function restore() {
        if (denied) return;
        if (document.visibilityState === 'hidden') return conceal();
        suspended = false;
        sharing.recheck();
        state.offline = !navigator.onLine;
        if (ownTrip()) {
            if (state.stopping) void sharing.stop();
            else if (state.sharing || ownerOpen) void automatic();
        } else if (followed() || ownerOpen) void automatic();
    }
    function offline() {
        state.offline = true;
        sharing.conceal();
        suspend();
    }

    window.addEventListener('offline', offline);
    window.addEventListener('online', restore);
    window.addEventListener('turlink:check-updates', accountWait);
    window.addEventListener('pagehide', conceal);
    window.addEventListener('pageshow', restore);
    window.addEventListener('focus', sharing.checkOnFocus);
    document.addEventListener('visibilitychange', restore);
    return markRaw({
        state,
        get positions(): ReadonlyMap<number, string> {
            return positions.value;
        },
        get profile(): LiveWalk | undefined {
            return profile.value;
        },
        visibleFriend,
        drive,
        eligible: sharing.eligible,
        get checkingOwner() {
            return sharing.checkingOwner();
        },
        get uploadCandidate() {
            return sharing.uploadCandidate();
        },
        uploadThisWalk: sharing.uploadThisWalk,
        prepareWalk: sharing.prepareWalk,
        get prepareFailed() {
            return sharing.prepareFailed();
        },
        get waitingForUpload() {
            return sharing.waitingForUpload();
        },
        needsDetail: () => !!(intent || acceptance || deferred || selected),
        canShow,
        dismiss,
        pick,
        idle,
        denySession() {
            denied = true;
            conceal();
        },
        holdRelationship,
        relationships,
        captureCamera,
        defer,
        snapshot,
        fitted,
        renderer,
        retryRenderer,
        rendererFailure,
        allowed,
        refresh,
        panel,
        inspect: sharing.inspect,
        share: sharing.share,
        publicCode: sharing.publicCode,
        publicRoute: sharing.publicRoute,
        stop: sharing.stop,
        show,
        hide,
        signal,
        reconcile,
        throttle,
        cancelCamera,
        dispose() {
            disposed = true;
            clearTimeout(polling);
            unwatch();
            unwatchGate();
            unwatchProfile();
            unwatchSharing();
            conceal();
            sharing.retireTimers();
            window.removeEventListener('offline', offline);
            window.removeEventListener('online', restore);
            window.removeEventListener('turlink:check-updates', accountWait);
            window.removeEventListener('pagehide', conceal);
            window.removeEventListener('pageshow', restore);
            window.removeEventListener('focus', sharing.checkOnFocus);
            document.removeEventListener('visibilitychange', restore);
        },
    });
}
