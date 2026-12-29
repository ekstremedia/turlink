// Friends and blocks as the web asks for them (`docs/app-api.md`, "Friends and blocks"): the friends page's state and the parts
// the share sheet reads. The requests go through the site's session (`/account/...`, `record/api.ts`), which are the very
// handlers of `/api`: this file has no rule of its own, it only reads what they answer.
//
// **One lookup, one refusal.** Asking for a friend and blocking are the same lookup by exact username. Every name that cannot be
// asked (unknown, one's own, one that blocked this account, one this account blocked, one that accepts no requests) answers the
// one `422` `api.error.friend_unavailable`, and the page shows that key's text as it is, never a reworded or a narrower one.
// Nothing here tells the reasons apart, and nothing here may: a `201` or a `200` is the only thing that says a name
// exists, and the server limits asking.
//
// Like the other models of the map page it knows nothing of the DOM: the requests are handed in (`FriendsApi`), so a test drives
// each outcome with plain fakes.
import { parseGrant, type Grant } from './live-walk';
import { shallowReactive } from 'vue';
import { invalidateReplay } from '../mark/access';
import type { Reply } from '../record/sync';
import { parseBlocks, parseFriendship, parseFriendships, type Blocked, type Friendship } from './friend-list';

export { parseBlocks, parseFriendships, type Blocked, type Friendship } from './friend-list';

/** What the friends page asks of the server. Each call answers a `Reply` and never throws (`record/api.ts`). */
export interface FriendsApi {
    /** `GET friends`: every friendship, pending and accepted, newest first. */
    friends(): Promise<Reply>;
    /** The viewer’s other list, read with friendships on open and after a conflict. */
    blocks(): Promise<Reply>;
    /**
     * `POST friends`: ask by exact username. `201` made (or accepted a request that was waiting), `200` what
     * exists, `422` the one refusal. A byline requires an absent relationship and a current public credit.
     */
    ask(username: string, byline?: string): Promise<Reply>;
    /** Only the observed peer, state and direction may be acted on. */
    accept(friendship: Friendship): Promise<Reply>;
    /** Decline, cancel or remove only the relationship shown on the row. */
    endFriendship(friendship: Friendship): Promise<Reply>;
    /** Block the observed peer only while its relationship and username still match. */
    block(friendship: Friendship): Promise<Reply>;
    /** Lift only this exact block of the named peer. */
    unblock(block: Blocked): Promise<Reply>;
}

/** What was just done, for the line that says it (a status the page speaks): which text, and about whom. */
export type FriendsNotice =
    | { kind: 'request_sent'; id: number; name: string }
    | {
          kind: 'now_friends' | 'already' | 'declined' | 'cancelled' | 'removed' | 'blocked' | 'unblocked';
          name: string;
      }
    | { kind: 'failed' | 'changed' | 'uncertain' | 'offline' | 'loading' }
    /** A press on a row that the server refused with a text key (the count, the lookup's one answer): said on the status line. */
    | { kind: 'refused'; key: string };

export interface FriendsState {
    friendships: Friendship[];
    blocks: Blocked[];
    /** A request is on its way: the buttons wait, so a double press is one request. */
    working: boolean;
    /** A failed reconciliation must be retried before another write. */
    needsRefresh: boolean;
    /** The relationship result is known, but the independent badge read failed. */
    badgesFailed: boolean;
    notice: FriendsNotice | null;
    /**
     * The key of the text the last ask or block was refused with (`api.error.friend_unavailable`, `account.error.*`), or `null`.
     */
    error: string | null;
}

/**
 * What a press ended in, for the page's focus: `refused` is the add form's own refusal (the field says it, and has the focus);
 * `failed` is anything else that did not go through, a row's refusal included (the status line says it); `signed-out` is a `401`,
 * which sends the person to sign in.
 */
export type Outcome = 'done' | 'refused' | 'failed' | 'signed-out' | 'busy';

export interface Friends {
    readonly state: FriendsState;
    /** Load both lists and any map counts without replaying an earlier write. */
    refresh(keepResult?: boolean): Promise<Outcome>;
    /** Begin reauthorization immediately on a crossed acceptance, before nonessential reads. */
    ask(username: string, accepted?: (grant?: Grant) => void): Promise<Outcome>;
    /** An exact request with the recording attached uses the same lock and recovery as a plain request. */
    offer(send: () => Promise<Reply>): Promise<Outcome>;
    accept(friendship: Friendship, accepted?: (grant?: Grant) => void): Promise<Outcome>;
    /** Declines, cancels or removes: the one verb, named by what the friendship is. */
    end(friendship: Friendship): Promise<Outcome>;
    /** Blocks the account of a row (a friend or a request): the username is the row's, so the lookup is the same one. */
    block(friendship: Friendship): Promise<Outcome>;
    unblock(block: Blocked): Promise<Outcome>;
}

/** The first text key of a `422` on `username`, else of the answer's `message`. */
function refusalKey(reply: Reply): string | null {
    const body = reply.body as { message?: unknown; errors?: { username?: unknown } } | undefined;
    const first = Array.isArray(body?.errors?.username) ? (body.errors.username as unknown[])[0] : undefined;
    if (typeof first === 'string') return first;
    return typeof body?.message === 'string' ? body.message : null;
}

/** One model per rendered viewer. A lost write is never replayed, even when the next read fails. */
export function createFriends({
    api,
    friendships,
    blocks,
    badges,
    changing,
    seenAgain,
}: {
    api: FriendsApi;
    friendships: Friendship[];
    blocks: Blocked[];
    /** The map refreshes both counts without marking any shared trips seen. */
    badges?: () => Promise<Reply>;
    /** Conceal private overlays until a relationship write settles, independently of later badge reads. */
    changing?: () => (() => void) | undefined;
    /**
     * `undefined` while the page is visible. While it is hidden: resolves when it is seen again, `false` when the
     * viewer is by then gone. What follows a write waits for it.
     */
    seenAgain?: () => Promise<boolean> | undefined;
}): Friends {
    const state = shallowReactive<FriendsState>({
        friendships,
        blocks,
        working: false,
        needsRefresh: false,
        badgesFailed: false,
        notice: null,
        error: null,
    });

    async function change(request: () => Promise<Reply>) {
        const release = changing?.();
        try {
            return await request();
        } finally {
            release?.();
        }
    }

    function unavailable(reply: Reply): Outcome {
        state.needsRefresh = true;
        const key = reply.status === 429 ? refusalKey(reply) : null;
        state.notice = key ? { kind: 'refused', key } : { kind: 'offline' };
        return reply.status === 401 ? 'signed-out' : 'failed';
    }

    async function read(): Promise<Outcome> {
        const [pairs, blocked] = await Promise.all([
            api.friends().then((reply) => {
                // Removal is authoritative even if the independent block list is slow or fails.
                if (reply.status === 200 && Array.isArray(reply.body?.friendships))
                    state.friendships = parseFriendships(reply.body.friendships);
                return reply;
            }),
            api.blocks(),
        ]);
        const refusal = [pairs, blocked].find((reply) => reply.status === 401);
        if (refusal) return unavailable(refusal);
        if (pairs.status !== 200 || !Array.isArray(pairs.body?.friendships)) return unavailable(pairs);
        if (blocked.status !== 200 || !Array.isArray(blocked.body?.blocks)) return unavailable(blocked);
        state.blocks = parseBlocks(blocked.body.blocks);
        state.needsRefresh = false;
        return 'done';
    }

    /** The read that resolves a write's result, once somebody can see it. */
    async function reconcile(): Promise<Outcome> {
        const wait = seenAgain?.();
        return wait && !(await wait) ? 'failed' : read();
    }

    /** Keep the write locked through the read that resolves its result. */
    async function run(request: () => Promise<Outcome>, refresh = false): Promise<Outcome> {
        if (state.working || (!refresh && state.needsRefresh)) return 'busy';
        state.working = true;
        state.notice = refresh ? { kind: 'loading' } : null;
        state.error = null;
        try {
            const outcome = await request();
            // The write's result is kept; its counts, and the reads of whoever asked for it, wait as well.
            const wait = refresh || outcome === 'signed-out' ? undefined : seenAgain?.();
            if (wait && !(await wait)) return outcome;
            if (outcome === 'done' || state.notice?.kind === 'changed' || state.notice?.kind === 'uncertain') {
                if (badges) {
                    const reply = await badges();
                    if (reply.status === 401) return 'signed-out';
                    state.badgesFailed = reply.status !== 200;
                }
                if (refresh) state.notice = null;
            }
            return outcome;
        } finally {
            state.working = false;
        }
    }

    /** Only the field's own refusal marks it invalid. A stale row requires another choice. */
    async function failure(reply: Reply, from: 'field' | 'row' = 'row'): Promise<Outcome> {
        if (reply.status === 401) return 'signed-out';
        const key = reply.status === 422 || reply.status === 429 ? refusalKey(reply) : null;
        if (key && from === 'field') {
            state.error = key;
            return 'refused';
        }
        if (key) state.notice = { kind: 'refused', key };
        else {
            // A failed read has its own temporary warning. Keep the write's outcome for the first successful retry.
            const notice: FriendsNotice = { kind: reply.status === 412 ? 'changed' : 'uncertain' };
            const result = await reconcile();
            if (result !== 'done') {
                queuedResult = { notice, error: null };
                return result;
            }
            state.notice = notice;
        }
        return 'failed';
    }

    let queuedResult: Pick<FriendsState, 'notice' | 'error'> | null = null;
    const without = (id: number) => state.friendships.filter((friendship) => friendship.id !== id);

    return {
        state,
        async refresh(keepResult = false) {
            // An automatic read queued behind a write must not replace the only announcement of its result.
            if (keepResult && !queuedResult && !state.working)
                queuedResult = { notice: state.notice, error: state.error };
            const result = await run(read, true);
            if (queuedResult && result === 'done') {
                state.notice = queuedResult.notice;
                state.error = queuedResult.error;
                queuedResult = null;
            }
            return result;
        },

        offer: (send) =>
            run(async () => {
                const reply = await send();
                if (reply.status !== 201) return failure(reply, 'field');
                const result = await reconcile();
                if (result !== 'done') {
                    queuedResult = { notice: { kind: 'uncertain' }, error: null };
                    return result;
                }
                const row = state.friendships.find((pair) => pair.id === reply.body?.friendship_id);
                if (!row) {
                    state.notice = { kind: 'uncertain' };
                    return 'failed';
                }
                state.notice =
                    row.state === 'accepted'
                        ? { kind: 'now_friends', name: row.name }
                        : { kind: 'request_sent', id: row.id, name: row.name };
                return 'done';
            }),

        ask: (username, onAccepted) =>
            run(async () => {
                const reply = await api.ask(username);
                const friendship =
                    reply.status === 200 || reply.status === 201 ? parseFriendship(reply.body?.friendship) : null;
                if (!friendship) return failure(reply, 'field');
                const others = without(friendship.id);
                state.friendships = [friendship, ...others];
                if (friendship.state === 'accepted' && reply.status === 201)
                    onAccepted?.(parseGrant(reply.body?.live_offer, friendship.id));
                // A username can have been reused. Only a fresh list can distinguish a rename from a replacement.
                if (
                    others.some((row) => row.username === friendship.username) ||
                    state.blocks.some((row) => row.username === friendship.username)
                ) {
                    const refreshed = await reconcile();
                    // The request succeeded even if a list is unavailable. Keep its notice and refresh counts;
                    // needsRefresh still locks the ambiguous rows until the next successful read.
                    if (refreshed === 'signed-out') return refreshed;
                }
                // Asking someone who had asked this account makes them friends at once (`201` and accepted); a request or a
                // friend that was there already is a `200`.
                state.notice =
                    friendship.state === 'accepted'
                        ? { kind: reply.status === 201 ? 'now_friends' : 'already', name: friendship.name }
                        : { kind: 'request_sent', id: friendship.id, name: friendship.name };
                return 'done';
            }),

        accept: (friendship, onAccepted) =>
            run(async () => {
                const reply = await api.accept(friendship);
                const accepted = reply.status === 200 ? parseFriendship(reply.body?.friendship) : null;
                if (!accepted) return failure(reply);
                state.friendships = state.friendships.map((one) => (one.id === accepted.id ? accepted : one));
                if (accepted.id === friendship.id && accepted.state === 'accepted')
                    onAccepted?.(parseGrant(reply.body?.live_offer, accepted.id));
                state.notice = { kind: 'now_friends', name: accepted.name };
                return 'done';
            }),

        end: (friendship) =>
            run(async () => {
                if (
                    import.meta.env.MODE === 'mark-map' &&
                    friendship.username === 'mark_skog' &&
                    friendship.state === 'accepted'
                )
                    invalidateReplay();
                const reply = await change(() => api.endFriendship(friendship));
                if (reply.status !== 204) return failure(reply);
                state.friendships = without(friendship.id);
                const kind =
                    friendship.state === 'accepted'
                        ? 'removed'
                        : friendship.direction === 'incoming'
                          ? 'declined'
                          : 'cancelled';
                state.notice = { kind, name: friendship.name };
                return 'done';
            }),

        block: (friendship) =>
            run(async () => {
                if (
                    import.meta.env.MODE === 'mark-map' &&
                    friendship.username === 'mark_skog' &&
                    friendship.state === 'accepted'
                )
                    invalidateReplay();
                const reply = await change(() => api.block(friendship));
                const made =
                    reply.status === 200 || reply.status === 201 ? parseBlocks([reply.body?.block])[0] : undefined;
                if (!made) return failure(reply);
                // The block ended the friendship and the requests between the two (both ways): they are not here any more.
                state.friendships = state.friendships.filter((one) => one.username !== made.username);
                state.blocks = [made, ...state.blocks.filter((one) => one.id !== made.id)];
                state.notice = { kind: 'blocked', name: made.name };
                return 'done';
            }),

        unblock: (block) =>
            run(async () => {
                const reply = await api.unblock(block);
                if (reply.status !== 204) return failure(reply);
                state.blocks = state.blocks.filter((one) => one.id !== block.id);
                state.notice = { kind: 'unblocked', name: block.name };
                return 'done';
            }),
    };
}
