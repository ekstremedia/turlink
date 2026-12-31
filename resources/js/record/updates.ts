// Private Pusher protocol subset. The only application message is a hint to re-read authorized HTTP state.
import { watch } from 'vue';
import { accountGeneration, rememberedAccountId } from '../account';
import type { RouteHint } from '../routes/decided';
import { createAccountApi, type UpdatesApi } from './api';
import type { Controller } from './controller';
import { displayRefused, observeSession } from './observer';
import type { Reply } from './sync';
import {
    accountBudget,
    accountDeadline,
    admit,
    loadUpdates,
    readBadges,
    retryUpdate,
    type Fresh,
} from './update-retry';

/** Tell the parts of the page that show this route (`onRouteDecided`). */
const routeDecided = (detail: RouteHint) => window.dispatchEvent(new CustomEvent('turlink:route', { detail }));

type Reconcile = (fresh: Fresh) => Promise<void>;

/** How often to refresh visible lists and counts where the server has no socket. */
const COUNTS_MS = 60_000;

/** Private map refreshes never load a closed Friends panel or mark the finder seen. */
export function watchMap(
    ctl: Controller,
    createLive?: typeof import('../trips/live-friends').createLiveFriends,
    loadLive?: () => Promise<typeof import('../trips/live-friends')>,
) {
    const account = ctl.state.account;
    if (account.kind !== 'account') return () => {};
    const id = account.me.user.id;
    const generation = accountGeneration();
    const current = () =>
        ctl.state.account === account && accountGeneration() === generation && rememberedAccountId() === id;
    ctl.trips?.resumeSharedCheck?.(current);
    const api = createAccountApi({ observe: () => observeSession(ctl) });
    const reserveReads = accountBudget(id);
    let connected = false;
    let polled = false;
    let hinted = false;
    const allowed = () => current() && !displayRefused(account, generation);
    let live = createLive?.(ctl, api, allowed, id, reserveReads);
    if (live) ctl.state.live = live;
    // A missing map chunk must never delay the account subscriber or its ordinary badges.
    const unload =
        loadLive &&
        loadUpdates(
            allowed,
            loadLive,
            (module) => {
                live = module.createLiveFriends(ctl, api, allowed, id, reserveReads);
                live.state.connected = connected;
                if (polled) live.signal('off');
                ctl.state.live = live;
                delete ctl.state.liveUnavailable;
                return () => {};
            },
            () => {
                ctl.state.liveUnavailable = true;
            },
        );
    // A public site has no socket to hint at a new request or trip, so the counts are read again by themselves. Not during
    // a walk, which asks for nothing but its own.
    let counting: ReturnType<typeof setInterval> | undefined;
    let counted = Date.now();
    let asking = false;
    let left = false;
    const countAgain = async () => {
        const wanted = () => !left && allowed() && !document.hidden && ctl.state.recorder.phase === 'idle';
        // One that waits for its turn, or for the server's "too many requests", stands for those that come after it.
        if (asking || !wanted()) return;
        asking = true;
        counted = Date.now();
        const fresh: Fresh = Object.assign(wanted, {
            reserve: reserveReads,
            remaining: () => accountDeadline(id) - Date.now(),
        });
        if (ctl.state.openRoute) routeDecided({ id: ctl.state.openRoute, polled: true });
        try {
            if (await admit(fresh)) await readBadges(account.me, () => api.me(), fresh).counts;
        } finally {
            asking = false;
        }
    };
    const seen = () => {
        if (polled && Date.now() - counted >= COUNTS_MS) void countAgain();
    };
    document.addEventListener('visibilitychange', seen);
    const close = listen(
        api,
        allowed,
        async (fresh) => {
            // Visibility and online recovery can start a check without a socket frame.
            if (!hinted) ctl.trips?.sharedHint?.(current);
            hinted = false;
            const { counts, revision } = readBadges(
                account.me,
                (check) => api.me(check),
                fresh,
                ctl.trips?.checkingSharedFollow?.(),
            );
            window.dispatchEvent(new Event('turlink:shares'));
            await Promise.all([
                counts,
                live?.reconcile(),
                ctl.refreshFriends?.(fresh),
                retryUpdate(
                    fresh,
                    async () => {
                        const wait = await ctl.trips?.refreshShared(fresh, revision);
                        if (wait === false) return;
                        return wait;
                    },
                    1,
                    () => 2,
                ),
            ]);
        },
        {
            signal(event) {
                if (event === 'off') {
                    polled = true;
                    counting ??= setInterval(() => void countAgain(), COUNTS_MS);
                    return live?.signal(event);
                }
                connected = event !== 'lost';
                hinted = connected;
                // A newer check may belong to the Friends panel. Only this viewer’s socket can retire it.
                if (connected) ctl.trips?.sharedHint?.(current);
                else if (current()) ctl.trips?.retirePendingShared?.();
                live?.signal(event);
                if (event === 'lost') window.dispatchEvent(new Event('turlink:move-map'));
            },
            throttle: (seconds) => live?.throttle(seconds),
            // Badges, list and selected trail. Include both lists and activity when Friends is mounted.
            cost: () =>
                2 +
                (live?.needsDetail() ? 1 : 0) +
                (ctl.friendsReadCost?.() ?? 0) +
                (ctl.state.sharing?.uuid ? 3 : 0) +
                (ctl.trips?.state?.finder && ctl.trips.state.finder !== 'idle' ? 1 : 0) +
                (ctl.state.settings?.heat && ctl.state.settings.heatFriends ? 1 : 0),
            viewer: id,
            reserveReads,
            route: () => ctl.state.openRoute,
        },
    );
    return () => {
        left = true;
        close();
        clearInterval(counting);
        document.removeEventListener('visibilitychange', seen);
        unload?.();
        live?.dispose();
        if (live && ctl.state.live === live) delete ctl.state.live;
    };
}

/** How long after the first hint of another channel it is looked into: the answers of several sessions arrive together. */
const HINT_MS = 250;

/** What only some listeners need. */
interface ListenOptions {
    /** Refresh the profile count, standalone Friends or the open trip share sheet without a socket. */
    pollLists?: boolean;
    /** Hears of the socket itself: it was lost, it joined the channel, a hint arrived, or the server has none. */
    signal?: (event: 'lost' | 'joined' | 'changed' | 'off') => void;
    /** Hears how many seconds the server asked the whole account to wait. */
    throttle?: (seconds: number) => void;
    /** How many requests one `reconcile` makes. All of them are reserved before it starts. */
    cost?: () => number;
    /** The account whose allowance and waits this listener shares with the other pages and tabs. */
    viewer?: number;
    /** The allowance to take from, when the caller already has the account's. */
    reserveReads?: ReturnType<typeof accountBudget>;
    /** The public route that is open, whose decisions are heard on a channel of its own. */
    route?: () => string | undefined;
}

/** One document, one confirmed account generation. Reconcile after subscribing to cover the handshake race. */
export function listen(
    api: UpdatesApi,
    current: () => boolean,
    reconcile: Reconcile,
    {
        signal,
        throttle,
        pollLists,
        cost = () => 3,
        viewer,
        reserveReads = accountBudget(viewer),
        route,
    }: ListenOptions = {},
) {
    let disposed = false;
    let suspended = false;
    let disabled = false;
    let polling: ReturnType<typeof setInterval> | undefined;
    let missed = false;
    let parked = false;
    let joined = false;
    let attempt = 0;
    let retry = 0;
    let throttledUntil = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let checkScope = false;
    let hinting: ReturnType<typeof setTimeout> | undefined;
    let hinted = '';
    let socket: WebSocket | undefined;
    let scope: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    let reading: number | undefined;
    let booked = 0;
    let admittedAt = 0;
    let socketId = '';
    /** The route whose channel this socket has asked for. A refusal leaves it here, so that it is not asked for again. */
    let followed: string | undefined;
    let decided: string | undefined;
    function reserve() {
        const count = cost() - booked;
        if (count <= 0) return;
        const finish = (at: number) => {
            admittedAt = Math.max(admittedAt, at);
            booked += count;
        };
        const due = reserveReads(count);
        if (typeof due === 'number') finish(due);
        else return due.then(finish);
    }
    const active = () => !disposed && !suspended && current();

    const remainingWait = () => Math.max(throttledUntil, accountDeadline(viewer)) - Date.now();
    const admission = (owns: () => boolean) =>
        admit(Object.assign(() => owns() && !document.hidden, { reserve: reserveReads, remaining: remainingWait }));

    // A recovery inside a grant never waits for its place: the socket reconnects, and waits there.
    const spare = async () => (await reserveReads(1)) <= Date.now();

    // A newer hint supersedes an individual read retry. Keep one refresh behind the longest account cooldown.
    function delayed(discover = false) {
        const remaining = Math.max(remainingWait(), admittedAt - Date.now());
        if (remaining <= 0) return false;
        if (!scope && !disabled) return true; // The reconnect timer will reconcile on subscription.
        revision++;
        checkScope ||= discover;
        clearTimeout(pending);
        pending = setTimeout(() => {
            const check = checkScope;
            checkScope = false;
            if (check) void recover(new Event('online'));
            else void changed();
        }, remaining);
        return true;
    }

    async function changed() {
        revision++;
        const connection = attempt;
        if (reading === connection || !active() || document.hidden) return;
        missed = false;
        reading = connection;
        try {
            while (active() && !document.hidden && connection === attempt && !delayed()) {
                const lock = reserve();
                if (lock) await lock;
                if (!active() || document.hidden || connection !== attempt || delayed()) break;
                if (booked < cost()) continue;
                booked = admittedAt = 0;
                clearTimeout(pending);
                const version = revision;
                await reconcile(
                    Object.assign(
                        () => active() && !document.hidden && connection === attempt && revision === version,
                        {
                            remaining: remainingWait,
                            reserve: reserveReads,
                        },
                    ),
                );
                if (revision === version) break;
            }
        } finally {
            if (reading === connection) reading = undefined;
        }
    }

    /** Join the open route's channel and leave the one before it. The account's own channel never waits for it. */
    async function followRoute() {
        const wanted = route?.();
        const stream = socket;
        if (!joined || !stream || document.hidden || followed === wanted) return;
        if (followed) {
            stream.send(
                JSON.stringify({ event: 'pusher:unsubscribe', data: { channel: 'private-routes.' + followed } }),
            );
        }
        followed = wanted;
        if (!wanted) return;
        const version = attempt;
        const owns = () => version === attempt && active() && followed === wanted;
        const channel = 'private-routes.' + wanted;
        const eligible = Object.assign(() => owns() && !document.hidden, { spare });
        const grant = (await admission(owns)) ? await api.authorize(channel, socketId, eligible) : undefined;
        if (!owns()) return;
        const auth = grant?.body?.auth;
        // The next hint, route or look at the page tries again.
        if (grant?.status !== 200 || typeof auth !== 'string') return void (followed = undefined);
        stream.send(JSON.stringify({ event: 'pusher:subscribe', data: { channel, auth } }));
    }

    /** One that comes while nobody looks is told when somebody does. */
    function tellRoute(id = decided) {
        decided = document.hidden ? id : undefined;
        if (id && !document.hidden && id === route?.()) routeDecided({ id });
    }

    function reset() {
        followed = undefined;
        if (joined) {
            revision++;
            signal?.('lost');
        }
        joined = false;
        attempt++;
        clearTimeout(timer);
        clearTimeout(pending);
        checkScope = false;
        clearTimeout(hinting);
        hinting = undefined;
        socket?.close();
        socket = undefined;
        scope = undefined;
    }

    function reconnect(wait = 0, routeLimited = false) {
        reset();
        if (!active()) return;
        if (wait > 0) {
            if (!routeLimited) {
                accountDeadline(viewer, wait);
                throttle?.(wait);
            }
            throttledUntil = Math.max(throttledUntil, Date.now() + wait * 1000);
        }
        const backoff = Math.min(30_000, 500 * 2 ** Math.min(retry++, 6));
        timer = setTimeout(connect, Math.max(wait * 1000, backoff * (0.5 + Math.random() / 2)));
    }

    async function connect(discovered?: Reply) {
        if (!active()) return;
        if (document.hidden) {
            parked = true;
            return;
        }
        const remaining = remainingWait();
        if (remaining > 0) {
            timer = setTimeout(connect, remaining);
            return;
        }
        parked = false;
        const version = ++attempt;
        const owns = () => version === attempt && active();
        if (!discovered && !(await admission(owns))) return;
        const answer = discovered ?? (await api.updates());
        if (!owns()) return;
        if (answer.status === 204) {
            disabled = true;
            signal?.('off');
            // The map has its own narrower reads. Never supersede a running read or its wait for Retry-After.
            if (pollLists) {
                polling ??= setInterval(() => {
                    if (document.hidden || navigator.onLine === false) missed = true;
                    else if (reading === undefined && active()) void changed();
                }, COUNTS_MS);
            }
            return;
        }
        const channel = answer.body?.channel;
        if (answer.status !== 200 || typeof channel !== 'string' || !/^private-updates\.[a-f0-9]{64}$/.test(channel))
            return reconnect(answer.retryAfter, answer.routeLimited);
        let stream: WebSocket;
        try {
            stream = new WebSocket(new URL('/updates', location.href));
        } catch {
            return reconnect();
        }
        socket = stream;
        scope = channel;

        const watchdog = () => {
            clearTimeout(timer);
            // The broker pings every 60 seconds. Detect a silent network even if the browser never reports close.
            timer = setTimeout(reconnect, joined ? 75_000 : 20_000);
        };
        watchdog();
        stream.onclose = () => {
            if (owns()) reconnect();
        };
        stream.onmessage = async ({ data }) => {
            if (!owns()) return;
            try {
                const frame = JSON.parse(data);
                if (frame.event === 'pusher:connection_established') {
                    const { socket_id } = JSON.parse(frame.data);
                    socketId = socket_id;
                    if (!(await admission(owns))) return;
                    const eligible = Object.assign(() => owns() && !document.hidden, { spare });
                    const grant = await api.authorize(channel, socket_id, eligible);
                    if (!owns()) return;
                    const auth = grant.body?.auth;
                    if (grant.status !== 200 || typeof auth !== 'string')
                        return reconnect(grant.retryAfter, grant.routeLimited);
                    stream.send(JSON.stringify({ event: 'pusher:subscribe', data: { channel, auth } }));
                } else if (frame.event === 'pusher:ping') {
                    stream.send(JSON.stringify({ event: 'pusher:pong' }));
                } else if (frame.event === 'pusher_internal:subscription_succeeded' && frame.channel === channel) {
                    joined = true;
                    signal?.('joined');
                    retry = 0;
                    void changed();
                    void followRoute();
                } else if (followed && frame.channel === 'private-routes.' + followed) {
                    // Joining tells too: something may have been decided since the route was opened. A refusal, as on a
                    // site that allows one channel only, costs nothing but these hints.
                    if (frame.event === 'changed' || frame.event === 'pusher_internal:subscription_succeeded')
                        tellRoute(followed);
                } else if (joined && frame.channel === channel && frame.event === 'changed') {
                    signal?.('changed');
                    void changed();
                    void followRoute();
                } else if (frame.event === 'pusher:error' || frame.event === 'pusher:subscription_error') {
                    return reconnect();
                }
                watchdog();
            } catch {
                reconnect();
            }
        };
    }

    // The browser's cookie can create a new session for the same account while the old socket is healthy.
    const recover = async (event: Event) => {
        if (!active()) return;
        if (event.type === 'visibilitychange' && document.hidden) {
            if (!joined && !disabled) {
                parked = true;
                reset();
            }
            return;
        }
        if (event.type === 'visibilitychange') {
            tellRoute();
            void followRoute();
        }
        if (parked && !document.hidden) {
            parked = false;
            void connect();
            return;
        }
        if (disabled && event.type === 'visibilitychange' && (!missed || navigator.onLine === false)) return;
        if (event instanceof CustomEvent) {
            const { scope: hint, wait } = event.detail;
            if (wait > 0) {
                accountDeadline(viewer, wait);
                throttledUntil = Math.max(throttledUntil, Date.now() + wait * 1000);
            }
            if (!scope || !hint) return;
            // Several sessions at once answer with several channels: look once, a moment after the first hint, at
            // whichever came last. The timer is not started again, so a stream of hints cannot put the look off.
            hinted = hint;
            if (!scope.endsWith(hint)) hinting ??= setTimeout(followHint, HINT_MS);
            return;
        }
        await lookAgain(event.type);
    };
    const followHint = () => {
        hinting = undefined;
        if (active() && scope && !scope.endsWith(hinted)) void lookAgain('turlink:check-updates');
    };
    /** Asks which channel is the account's now, moves to it if it changed, and otherwise reads what may have been missed. */
    const lookAgain = async (type: string) => {
        if (document.hidden || delayed(true)) return;
        const version = attempt;
        if (scope) {
            if (!(await admission(() => active() && !document.hidden && version === attempt))) return;
            const answer = await api.updates();
            if (!active() || version !== attempt) return;
            if (answer.status !== 200 || answer.body?.channel !== scope) {
                if (answer.status === 200 || answer.status === 204) {
                    reset();
                    void connect(answer);
                } else {
                    reconnect(answer.retryAfter, answer.routeLimited);
                    if (answer.status === 429 || answer.retryAfter) return;
                }
            }
        }
        if (type !== 'turlink:check-updates') void changed();
    };
    const hide = () => {
        suspended = true;
        revision++;
        reset();
    };
    const show = () => {
        if (!suspended) return;
        suspended = false;
        if (disabled) void changed();
        else void connect();
    };
    document.addEventListener('visibilitychange', recover);
    window.addEventListener('online', recover);
    window.addEventListener('turlink:check-updates', recover);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    const unfollow = route && watch(route, () => void followRoute());
    void connect();
    return () => {
        disposed = true;
        unfollow?.();
        clearInterval(polling);
        reset();
        document.removeEventListener('visibilitychange', recover);
        window.removeEventListener('online', recover);
        window.removeEventListener('turlink:check-updates', recover);
        window.removeEventListener('pagehide', hide);
        window.removeEventListener('pageshow', show);
    };
}
