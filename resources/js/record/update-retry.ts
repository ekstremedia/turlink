// Passive reads and the lazy socket can fail while a browser comes back online.
import type { Reply } from './sync';
import { validBadges, type Me } from './types';

/**
 * Persist deadlines as UTC for other pages. Once this page knows a deadline, a backward clock change cannot
 * lengthen the remaining wait. A new stamp from another tab starts a new observation.
 */
export function observedDeadlines<Key>(steady = () => performance.now()) {
    const observations = new Map<Key, { stamp: number; until: number }>();
    return (key: Key, stamp: number, now: number) => {
        if (!stamp) {
            observations.delete(key);
            return 0;
        }
        const tick = steady();
        const seen = observations.get(key);
        if (seen?.stamp !== stamp) {
            observations.set(key, { stamp, until: tick + Math.max(0, stamp - now) });
            return stamp;
        }
        return Math.min(stamp, now + Math.max(0, Math.ceil(seen.until - tick)));
    };
}

// Storage-denied pages still share one balance and server deadline across their subscribers.
const unpaid = new Map<number, number>();
const waits = new Map<number, { stamp: number; observe: ReturnType<typeof observedDeadlines<number>> }>();
const checked = new Map<number, { stamp: number; count: number; until: number }>();

const generations = new Map<number, number>();

/** Retire reservations and waits only after this account's deletion was proven. */
export function clearAccountUpdates(viewer: number) {
    generations.set(viewer, (generations.get(viewer) ?? 0) + 1);
    unpaid.delete(viewer);
    waits.delete(viewer);
    checked.delete(viewer);
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem('turlink-wait-' + viewer);
    localStorage.removeItem('turlink-refresh-' + viewer);
    const prefix = 'turlink-wait-' + viewer + ':';
    for (let i = localStorage.length - 1; i >= 0; i--) {
        const name = localStorage.key(i);
        if (name?.startsWith(prefix)) localStorage.removeItem(name);
    }
}

/** A local wait gives the same recovery message as the server's throttle. */
export function throttled(waitMs: number): Reply {
    return { status: 429, retryAfter: Math.ceil(waitMs / 1000), body: { message: 'account.error.throttled' } };
}

/** Read or extend an account-wide server cooldown. Route-specific retry limits stay local. */
export function accountDeadline(viewer?: number, seconds = 0) {
    if (!viewer) return 0;
    const key = 'turlink-wait-' + viewer;
    const now = Date.now();
    const held = waits.get(viewer);
    let observe = held?.observe;
    let longest = 0;
    let until = 0;
    // A later refusal from another tab can have an earlier date after a clock change. Compare time left.
    function consider(stamp: number) {
        if (!Number.isSafeInteger(stamp) || stamp <= now) return false;
        observe ??= observedDeadlines<number>();
        const end = observe(stamp, stamp, now);
        if (end <= now) return false;
        if (end > until) {
            longest = stamp;
            until = end;
        }
        return true;
    }
    if (held) consider(held.stamp);
    if (seconds > 0) consider(now + Math.ceil(seconds * 1000));
    try {
        const stamp = Number(localStorage.getItem(key));
        const previous = checked.get(viewer);
        if (Number.isSafeInteger(stamp) && stamp > 0) {
            const active = consider(stamp);
            // A competing tab can replace the legacy timestamp with a shorter one.
            // Recheck the independent deadlines when any changes or the longest runs out.
            if (
                previous?.stamp !== stamp ||
                previous.count !== localStorage.length ||
                (previous.until && !consider(previous.until))
            ) {
                const prefix = key + ':';
                for (let i = localStorage.length - 1; i >= 0; i--) {
                    const name = localStorage.key(i);
                    if (name?.startsWith(prefix) && !consider(Number(name.slice(prefix.length))))
                        localStorage.removeItem(name);
                }
                checked.set(viewer, { stamp, count: localStorage.length, until: longest });
            }
            if (!active && !until) localStorage.removeItem(key);
        }
        if (until && seconds > 0) {
            localStorage.setItem(key, String(longest));
            localStorage.setItem(key + ':' + longest, '1');
        }
    } catch {
        /* The in-memory maximum still protects this document. */
    }
    if (observe && until) waits.set(viewer, { stamp: longest, observe });
    else waits.delete(viewer);
    return until;
}

/** Reserve automatic reads for this viewer. Only a timestamp crosses tabs, never a network lock. */
export function accountBudget(viewer?: number) {
    const key = viewer ? 'turlink-refresh-' + viewer : undefined;
    const generation = viewer && generations.get(viewer);
    let local = 0;
    let interval = 800;
    return (count: number) => {
        const charge = () => {
            if (viewer && generation !== generations.get(viewer)) return 0;
            const now = Date.now();
            // Account in requests so that a quota failure changes refill speed without
            // issuing another burst. Include debt borrowed even on the first failed write.
            let debt = Math.max(0, (local - now) / interval, viewer ? ((unpaid.get(viewer) ?? 0) - now) / 2400 : 0);
            interval = 800;
            if (key) {
                try {
                    const stored = Number(localStorage.getItem(key));
                    if (Number.isSafeInteger(stored) && stored - now < 120_000)
                        debt = Math.max(debt, (stored - now) / 800);
                    localStorage.setItem(key, String(Math.ceil(now + (debt + count) * interval)));
                } catch {
                    interval = 2400;
                }
            }
            local = now + (debt + count) * interval;
            if (viewer) {
                if (interval === 2400) unpaid.set(viewer, local);
                else unpaid.delete(viewer);
            }
            return Math.ceil(local - 24 * interval);
        };
        if (key && navigator.locks?.request) return navigator.locks.request(key, charge).catch(() => charge());
        return charge();
    };
}

/** Wait outside the request lock. Recheck identity and any newer cooldown before dispatch. */
export async function admit(fresh: Fresh, count = 1) {
    if (!fresh()) return false;
    const at = (await fresh.reserve?.(count)) ?? 0;
    while (fresh()) {
        const left = Math.max(at - Date.now(), fresh.remaining?.() ?? 0);
        if (left <= 0) return true;
        await new Promise((done) => setTimeout(done, left));
    }
    return false;
}

/** An automatic retry observes the latest deadline, including throttles learned by other requests. */
export type Fresh = (() => boolean) & { remaining?: () => number; reserve?: ReturnType<typeof accountBudget> };

/** A failed attempt returns its Retry-After seconds (zero if unspecified). A newer hint supersedes the retry. */
export async function retryUpdate(
    current: Fresh,
    attempt: () => Promise<void | number>,
    delay = 1,
    cost: () => number = () => 1,
): Promise<void> {
    if (!current()) return;
    const blocked = current.remaining?.() ?? 0;
    if (blocked > 0) {
        setTimeout(() => void retryUpdate(current, attempt, delay, cost), blocked);
        return;
    }
    if (delay > 1 && current.reserve && !(await admit(current, cost()))) return;
    const wait = await attempt();
    if (wait === undefined || !current() || delay > 2) return;
    // A retry must not hold up a later invalidation or keep a polling loop alive.
    setTimeout(() => void retryUpdate(current, attempt, delay * 2, cost), Math.max(wait, delay) * 1000);
}

/** Try the lazy chunk three times. After an outage only a recovery signal starts another burst. */
export function loadUpdates<T>(
    current: () => boolean,
    load: () => Promise<T>,
    start: (module: T) => () => void,
    unavailable?: () => void,
) {
    let gone = false;
    let stop: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const active = () => !gone && current();

    function detach() {
        document.removeEventListener('visibilitychange', recover);
        window.removeEventListener('online', recover);
        window.removeEventListener('turlink:check-updates', recover);
    }
    function recover(event: Event) {
        // Scope hints from ordinary account traffic must never turn into import polling.
        if (
            event instanceof CustomEvent ||
            (event.type === 'visibilitychange' && document.visibilityState !== 'visible')
        )
            return;
        detach();
        void run();
    }
    async function run(attempt = 0) {
        if (!active()) return;
        // A stalled import cannot be cancelled. Its late completion belongs only
        // to this attempt and must not replace a recovered subscriber.
        const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 15_000);
        });
        const module = await Promise.race([load().catch(() => null), timeout]);
        clearTimeout(timer);
        if (!active()) return;
        if (module) stop = start(module);
        else if (attempt < 2) timer = setTimeout(() => void run(attempt + 1), (attempt + 1) * 1000);
        else {
            unavailable?.();
            document.addEventListener('visibilitychange', recover);
            window.addEventListener('online', recover);
            window.addEventListener('turlink:check-updates', recover);
        }
    }
    void run();
    return () => {
        if (gone) return;
        gone = true;
        clearTimeout(timer);
        detach();
        stop?.();
    };
}

/** Re-read both authoritative counts when a socket hint or a competing finder acknowledgement invalidates them. */
export function readBadges(
    me: Me,
    read: (checkShared: boolean) => Promise<Reply>,
    fresh: () => boolean,
    checkShared = false,
) {
    let verified: string | undefined;
    const counts = retryUpdate(fresh, async () => {
        // A finder acknowledgement can replace the badge object before Friends ever mounts.
        for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt && !(await admit(fresh))) return;
            const before = me.badges;
            const answer = await read(checkShared);
            const { status, body, retryAfter } = answer;
            if (!fresh()) return;
            const reply = body as unknown as Me | undefined;
            if (status !== 200 || reply?.user?.id !== me.user.id || !validBadges(reply.badges)) return retryAfter ?? 0;
            if (me.badges !== before) continue;
            me.badges = reply.badges;
            verified = answer.sharedRevision;
            return;
        }
        return 0;
    });
    // A failed read can schedule a retry and resolve. Only this successful same-viewer reply counts.
    return { counts, revision: checkShared ? counts.then(() => verified) : undefined };
}
