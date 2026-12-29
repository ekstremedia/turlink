// Whose the map page is. The page is one document for everyone (cacheable, no session, no cookie), so the account is found in
// the browser: `GET /account/me`, and only when the `turlink-account` hint says this device has someone signed in. A guest
// makes no account request at all.
//
// This is also the first request of a browser to anything behind the session, which is where the server hands over a
// deleted account's signal (`401 api.error.account_deleted`, consumed by the first request that carries the old credentials),
// so it is made before any other (`docs/app-api.md`, "Delete the account").
//
// The privacy rules of one browser that more than one person signs in on (`docs/map-screen.md`, "Whose walks the page shows"):
//   * the device remembers ONE account id, the one `/account/me` last confirmed under the present hint (`remembered`: it dies
//     with the hint, at every logout and every plain 401, and a login or registration page forgets it);
//   * an answer that has not come (no network, a slow one, a throttle) leaves the page UNCONFIRMED: it shows the walks of the
//     remembered account only, or a guest's when there is none, and it sends nothing at all (the controller's `uploadMode`);
//   * the answer comes later, from a retry or from the slow request itself, and only then does the upload start.
import type { Store } from './store';
import type { Reply } from './sync';
import { GUEST, accountOwner, validBadges, type Me, type Owner } from './types';

export type Discovered =
    /** Nobody is signed in. */
    | { kind: 'guest'; owner: Owner }
    | { kind: 'account'; owner: Owner; me: Me }
    /**
     * The hint is set but the server has not answered (no network, throttled, down, slow): the remembered account, or the guest.
     */
    | { kind: 'offline'; owner: Owner; me: null }
    /** The account was deleted: everything held for it is gone. */
    | { kind: 'deleted'; owner: Owner };

/** A pending sign-in can be confirmed mid-press, so explain the upload choice before either account can record. */
export function offersUpload(account: Discovered): boolean {
    return account.kind === 'account' || account.kind === 'offline';
}

/** The id of the account `/account/me` last confirmed under the present hint; `null` when there is none, or no hint. */
export interface Remembered {
    get(): number | null;
    set(id: number | null): void;
    /**
     * A number that every login and logout in any tab of this browser makes bigger. An answer is only trusted when it is
     * the same before the request goes out and after it has come: the id and the hint alone cannot tell "logged out and in
     * as someone else" from "nothing happened".
     */
    generation(): number;
}

export interface DiscoveryDeps {
    /** Whether `turlink-account` is set. */
    hint: () => boolean;
    /** Removes the hint (`rememberAccount(false)`), and with it the remembered id. */
    clearHint: () => void;
    /** Distinguish a concurrent session expiry from a real login or logout. */
    clearExpired?: () => void;
    isExpiredGeneration?: (generation: number) => boolean;
    remembered: Remembered;
    api: { me(): Promise<Reply> };
    store: Store;
    /** How long the first answer is waited for; the page records locally and asks again meanwhile. Default 4 s. */
    timeoutMs?: number;
    /** A timer. */
    sleep?: (ms: number) => Promise<void>;
    /**
     * Stops what is being recorded for `owner` before its data is removed (the account was deleted), so that a fix written after
     * the removal does not make the walk again.
     */
    beforeRemove?: (owner: Owner) => Promise<void>;
    /** An answer that came after the wait was over (and was not a failure again): the page acts on it as on a retry's. */
    onLate?: (found: Discovered) => void;
}

export interface Discovery {
    /**
     * Finds out whose the page is. Waits at most `timeoutMs` for the server, and falls back to `offline`. A request that is
     * still on its way is never doubled: asking again meanwhile answers `offline` at once, and the late answer is `onLate`'s.
     */
    discover(): Promise<Discovered>;
    /** Retry a proven owner's failed cleanup even when the map no longer has a viewer to rediscover. */
    retryCleanup(): Promise<Discovered | null>;
    /** An account request may receive the session's one deleted-account signal before the next sync. */
    refused?(message: string, generation: number, id: number): Promise<Discovered>;
}

export function createDiscovery(deps: DiscoveryDeps): Discovery {
    const { hint, clearHint, remembered, api, store } = deps;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let pending: Promise<Discovered> | null = null;
    // The server only sends this signal once. Keep the captured owner available for a retry on the next beat.
    let cleanup: { owner: Owner; expired?: number } | null = null;
    let removing = false;
    async function removeDeleted(job: NonNullable<typeof cleanup>): Promise<Discovered> {
        if (removing) return offline();
        removing = true;
        try {
            cleanup = job;
            await deps.beforeRemove?.(job.owner);
            if (job.expired !== undefined && !deps.isExpiredGeneration?.(job.expired)) {
                cleanup = null;
                return offline();
            }
            await store.removeOwner(job.owner);
            cleanup = null;
            return { kind: 'deleted', owner: GUEST };
        } finally {
            removing = false;
        }
    }

    const offline = (): Discovered => {
        const id = remembered.get();
        return { kind: 'offline', owner: id === null ? GUEST : accountOwner(id), me: null };
    };

    /**
     * What the server's answer means for this device. An answer for a session that another tab has since logged out of (or in
     * over) is the old person's: it confirms nothing, clears nothing and removes nothing, and the page stays unconfirmed.
     */
    async function interpret(reply: Reply, generation: number, captured: number | null): Promise<Discovered> {
        const deleted = reply.status === 401 && reply.body?.message === 'api.error.account_deleted';
        const changed = remembered.generation() !== generation;
        // Only a proven plain 401 for this exact generation can have consumed the old hint.
        if (changed && !(deleted && captured !== null && deps.isExpiredGeneration?.(generation))) return offline();
        if (reply.status === 200 && reply.body) {
            const me = reply.body as unknown as Me;
            if (!Number.isSafeInteger(me.user?.id) || me.user.id < 1 || !validBadges(me.badges)) return offline();
            remembered.set(me.user.id);
            return { kind: 'account', owner: accountOwner(me.user.id), me };
        }
        if (reply.status === 401) {
            // Read before the hint goes: the id lives only as long as the hint does.
            const id = deps.isExpiredGeneration ? captured : remembered.get();
            if (!changed) {
                if (deps.isExpiredGeneration && id !== remembered.get()) return offline();
                if (!deleted && deps.clearExpired) deps.clearExpired();
                else clearHint();
                remembered.set(null);
            }
            if (deleted) {
                // The 401 does not say which account; only the one this browser last confirmed under this hint goes.
                if (id !== null)
                    return removeDeleted({ owner: accountOwner(id), expired: changed ? generation : undefined });
                return { kind: 'deleted', owner: GUEST };
            }
            // Signed out elsewhere or the session ran out: the walks held for the account stay, locked to it (R23).
            return { kind: 'guest', owner: GUEST };
        }
        return offline();
    }

    return {
        ...(deps.isExpiredGeneration && {
            refused: (message: string, generation: number, id: number) =>
                interpret({ status: 401, body: { message } }, generation, id),
        }),
        async retryCleanup() {
            if (!cleanup || removing) return null;
            const found = await removeDeleted(cleanup).catch(offline);
            return found.kind === 'deleted' && !hint() ? found : null;
        },
        async discover() {
            if (cleanup !== null) {
                const found = await removeDeleted(cleanup).catch(offline);
                if (!hint() || found.kind === 'offline') return found;
            }
            if (!hint()) {
                // No hint means nobody is remembered: whoever signs in next is not the one the id was kept for.
                remembered.set(null);
                return { kind: 'guest', owner: GUEST };
            }
            if (pending) return offline();

            // A store that fails while the answer is read is no answer either: the page stays unconfirmed.
            const generation = remembered.generation();
            const captured = deps.isExpiredGeneration ? remembered.get() : null;
            const asked = api
                .me()
                .then((reply) => interpret(reply, generation, captured))
                .catch(offline);
            pending = asked;
            const first = await Promise.race([asked, sleep(deps.timeoutMs ?? 4_000).then(() => null)]);
            if (first !== null) {
                pending = null;
                return first;
            }
            void asked.then((late) => {
                pending = null;
                if (late.kind !== 'offline') deps.onLate?.(late);
            });
            return offline();
        },
    };
}
