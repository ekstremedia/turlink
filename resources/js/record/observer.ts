// Only one request receives a deleted account's notice. Coordinate all map reads and writes in the same generation.
import { ACCOUNT_STORAGE_KEYS, accountGeneration, expiredKey, rememberedAccountId } from '../account';
import type { Controller } from './controller';
import { accountOwner } from './types';

/** The server reports a deletion only once. Retry for that exact owner if IndexedDB is busy. */
export async function removeDeleted(id: number) {
    try {
        const { idbStore } = await import('./store');
        await (await idbStore()).removeOwner(accountOwner(id));
    } catch {
        setTimeout(() => void removeDeleted(id), 5000);
    }
}

// The live module may still be loading at refusal time. Pin the refusal to the captured account instance.
const refusedAccounts = new WeakMap<object, number>();
const previews = new WeakMap<Controller, () => void>();

/** The optional replay must stop in the same turn as any refusal for its map session. */
export function observePreview(ctl: Controller, stop: () => void) {
    previews.set(ctl, stop);
    return () => {
        if (previews.get(ctl) === stop) previews.delete(ctl);
    };
}

const forgetting = new WeakMap<object, () => void>();

/** A part that comes on demand says how to drop what it holds of the account (the favourites, `routes/favourites.ts`). */
export function onConcealed(ctl: object, forget: () => void) {
    forgetting.set(ctl, forget);
}

/**
 * Clear every private map layer synchronously, before awaiting refusal details or navigation. Only for a session that is
 * over: a log out, a refusal or a deleted account.
 */
export function concealPrivateMap(ctl: Controller) {
    ctl.state.live?.denySession();
    previews.get(ctl)?.();
    ctl.trips?.concealShared?.(true);
    forgetting.get(ctl)?.();
}

/** The private display must close on the first refusal, before deletion coordination completes. */
export function displayRefused(account: object, generation: number) {
    return refusedAccounts.get(account) === generation;
}

/** Only a plain refusal may retire the captured generation while a deletion notice is on its way. */
export function isExpiredGeneration(generation: number) {
    try {
        return (
            accountGeneration() === generation + 1 &&
            localStorage.getItem(expiredKey) === String(generation) &&
            ACCOUNT_STORAGE_KEYS.every((key) => localStorage.getItem(key) === null)
        );
    } catch {
        return false;
    }
}

const drainMs = 15_000;
const pending = new Map<number, Set<Promise<boolean>>>();

/**
 * Only a plain 401 waits for concurrent session requests. A deletion takes precedence over
 * clearing the viewer's hint, whichever of the concurrent reads and writes received it.
 */
export function observeSession(ctl: Controller) {
    const id = ctl.state.account.kind === 'account' ? ctl.state.account.me.user.id : null;
    if (id === null || id !== rememberedAccountId() || !ctl.refused) return;
    const generation = accountGeneration();
    const current = () =>
        ctl.state.account.kind === 'account' &&
        ctl.state.account.me.user.id === id &&
        rememberedAccountId() === id &&
        accountGeneration() === generation;
    const refused = (message: string) => ctl.refused!(message, id, generation);
    const account = ctl.state.account;
    return observeViewer(
        id,
        generation,
        current,
        refused,
        () => void ctl.accountMismatch(),
        refused,
        () => {
            if (!current() || ctl.state.account !== account) return;
            refusedAccounts.set(account, generation);
            concealPrivateMap(ctl);
        },
    );
}

/** The standalone Friends page has the same one-shot deletion notice as the map, without a recorder. */
export function observeViewer(
    id: number,
    generation: number,
    current: () => boolean,
    deleted: (message: string) => Promise<void>,
    mismatch?: () => void,
    expired?: (message: string) => Promise<void>,
    denied?: () => void,
) {
    const requests = pending.get(generation) ?? new Set<Promise<boolean>>();
    pending.set(generation, requests);
    let resolve!: (deleted: boolean) => void;
    const result = new Promise<boolean>((done) => (resolve = done));
    requests.add(result);
    function finish(deleted = false) {
        clearTimeout(timeout);
        if (!requests.delete(result)) return;
        resolve(deleted);
        if (!requests.size) pending.delete(generation);
    }
    const timeout = setTimeout(finish, drainMs);
    return {
        id,
        current,
        mismatch,
        ...(denied ? { denied } : {}),
        finish,
        async refused(message: unknown) {
            if (message === 'api.error.account_deleted') {
                // Shared lists, lines and CSRF refreshes have no deletion handler of their own.
                // Deliver this response before telling concurrent plain refusals to stand down.
                if (current() || isExpiredGeneration(generation)) {
                    await deleted(message);
                    finish(true);
                }
                return false;
            }
            // Leave the set before waiting, so two plain 401s cannot wait for each other.
            finish();
            if ((await Promise.all(requests)).includes(true) || !current()) return false;
            // Every observed map request can be the first to discover expiry, even a background lines read.
            if (!expired) return true;
            await expired(typeof message === 'string' ? message : 'api.error.unauthenticated');
            return false;
        },
    };
}
