// The deletes that follow a Discard (R13; R24: delete means everywhere). Discarding a walk removes it from the device at
// once; where the server may hold the trip (its `PUT` was sent, answered or not) the trip's own delete must reach it too, and the
// network may be gone. The delete is an entry of its own, the trip's `uuid`, kept in the device's store until the
// server answers `204` or `404`: the upload sends it like a batch (`sync.ts`: the same backoff, the same refusals), also after a
// reload, and nothing of the walk is sent meanwhile or after (its queue went with it).
//
// The entries are the owner's: a list under `discards:<owner>` in `meta`, so that `Store.removeOwner` takes them with the account
// (a deleted account has nothing left to delete) and a sign-in as another account never sends them.
import type { DiscardResult, DiscardTarget, Store } from './store';
import { DISCARDS, ownerKey, discardNoticesKey as notices } from './store';
import { GUEST, type Owner, type TripRecord } from './types';

// Preserve the UUID list that older clients and dispatch guards use. Under the
// same upload lock, commit pending Stop deadlines in a companion meta record.
const key = (owner: Owner) => ownerKey(DISCARDS, owner);

/** A missing companion represents a legacy queue with no known withdrawal deadlines. */
export async function discardWithdrawals(store: Store, owner: Owner) {
    return (await store.meta<Map<string, number | null>>(notices(owner))) ?? new Map<string, number | null>();
}

/** The trips this owner discarded whose delete the server has not answered yet, oldest first. */
export async function pendingDiscards(store: Store, owner: Owner): Promise<string[]> {
    return (await store.meta<string[]>(key(owner))) ?? [];
}

/** A refusal leaves the walk alone. Success includes any saved walk’s durable withdrawal notice. */
export async function queueDiscard(
    store: Store,
    owner: Owner,
    uuid: string,
    current = () => true,
    deadline?: number | null,
    target?: DiscardTarget,
): Promise<DiscardResult> {
    return store.enqueueDiscard(owner, uuid, current, deadline, target);
}

/** The server answered: the entry is done. */
export async function settleDiscard(store: Store, owner: Owner, uuid: string): Promise<void> {
    return store.settleDiscard(owner, uuid);
}

/**
 * Where a discarded walk is deleted from, read from the store as it is now: `account` once the server may hold the trip (its
 * `PUT` was sent, answered or not); a guest's walk never leaves the device.
 */
export function discardWhere(held: TripRecord): 'device' | 'account' {
    return held.owner !== GUEST && (held.created || held.putSent) ? 'account' : 'device';
}
