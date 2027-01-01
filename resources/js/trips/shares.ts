// The share sheet's state: the shares of one trip as the server lists them, a link made with what the form says, shares made with
// friends, changed and withdrawn (`docs/app-api.md`, "Sharing"; the web asks through `/account`, the site's session, the same
// handlers as `/api`).
//
// A link works for anyone with the address and no account, hides the first and last `hide_ends_m` metres of the trip (the server
// cuts them, the page never sees them), may allow the GPX, and may end on its own. **Withdrawing one kills it at once** (the
// server asks the share table on every read). A share with friends has the same two settings and no end: it is made for chosen
// friends (`friend`, one share each, which sharing again replaces) or for every friend, now and later (`all_friends`, one per
// trip). The friends to choose from are the accepted friendships of `GET friends`; one that has since ended is the server's `422`
// `api.error.not_friends`, which the sheet says in its own words.
//
// Like the other models of the page it knows nothing of the DOM: the requests are handed in (`ShareApi`), so a test drives each
// outcome with plain fakes.
import { shallowReactive } from 'vue';
import type { Reply } from '../record/sync';
import { acceptedFriends, type Friendship } from './friend-list';

/** What the sheet asks of the server. Each call answers a `Reply` and never throws (`record/api.ts`). */
export interface ShareApi {
    /** `GET trips/{uuid}/shares`: the live shares, newest first. */
    shares(uuid: string): Promise<Reply>;
    /** `POST trips/{uuid}/shares`. */
    makeShare(uuid: string, body: ShareRequest): Promise<Reply>;
    /** `PATCH trips/{uuid}/shares/{id}`: a share's hidden ends and GPX (a link's expiry too, which the sheet does not change). */
    changeShare(
        uuid: string,
        id: string,
        body: { hide_ends_m: number; gpx: boolean; expected_hide_ends_m?: number; expected_gpx?: boolean },
    ): Promise<Reply>;
    /** `DELETE trips/{uuid}/shares/{id}`: `204` withdrawn, `404` already gone. */
    withdrawShare(uuid: string, id: string): Promise<Reply>;
    /** `GET me`: the account's settings, which are the form's defaults. */
    me(): Promise<Reply>;
    /** `GET friends`: the friends to choose from. */
    friends(): Promise<Reply>;
}

/** The body of a share the sheet makes. */
export type ShareRequest =
    | {
          kind: 'link';
          hide_ends_m: number;
          gpx: boolean;
          /** `null` is "never". */
          expires_in_days: number | null;
      }
    | { kind: 'friend'; expected_grants?: string; friends: number[]; hide_ends_m: number; gpx: boolean }
    | { kind: 'all_friends'; expected_grants?: string; hide_ends_m: number; gpx: boolean };

export type ShareKind = 'link' | 'friend' | 'all_friends';

export interface Share {
    id: string;
    kind: ShareKind;
    /** A link's code and address (the address is built from the server's `APP_URL`). */
    code?: string;
    url?: string;
    hideEndsM: number;
    gpx: boolean;
    /** `null`: it never expires (and a friend's share has none). */
    expiresAt: string | null;
    /** The friend of a `friend` share, with the friendship's number. */
    friend?: { id: number; name: string; username: string };
}

/** The hidden ends the screens offer, in metres (the contract: "0, 200, 500 and 1000"). */
export const HIDE_CHOICES = [0, 200, 500, 1000];
/** How long a link may live, in days, or `null` for "never". */
export const EXPIRY_CHOICES: Array<number | null> = [1, 7, 30, 90, 365, null];

/** What the form starts from: the account's settings (`share_hide_ends_m`, `share_gpx`, `share_link_days`). */
export interface ShareDefaults {
    hideEndsM: number;
    gpx: boolean;
    days: number | null;
}

/** The contract's own defaults, for an account whose settings cannot be read. */
const CONTRACT_DEFAULTS: ShareDefaults = { hideEndsM: 200, gpx: false, days: 30 };

/** What the sheet tells the person after something was done; the text is the sheet's (`share.sheet.*`). */
export type ShareNotice =
    | 'uncertain'
    | 'made'
    | 'withdrawn'
    | 'failed'
    | 'not_withdrawn'
    | 'too_many'
    | 'running'
    | 'friends_made'
    | 'changed'
    | 'not_friends'
    // The friend part's own words for what a link's texts would get wrong ("The link could not be
    // made", "The link is withdrawn").
    | 'friend_withdrawn'
    | 'friend_not_made'
    | 'friend_not_changed'
    | 'friend_not_withdrawn';

export interface SharesState {
    status: 'idle' | 'loading' | 'ready' | 'failed';
    /** The links, newest first. */
    links: Share[];
    /** The shares with friends, newest first. */
    friends: Share[];
    /**
     * The accepted friends to choose from; `null` when they could not be read (the form is then not
     * offered, and the sheet says so).
     */
    candidates: Friendship[] | null;
    defaults: ShareDefaults;
    /** A share is being made, changed or withdrawn: the buttons wait. */
    working: boolean;
    notice: ShareNotice | null;
}

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * The shares of a list or a make, as the sheet uses them: one that cannot be used (no `id`, no address for a link) is left out.
 */
export function parseShares(body: unknown): Share[] {
    const list = (body as { shares?: unknown } | null)?.shares;
    if (!Array.isArray(list)) return [];
    const shares: Share[] = [];
    for (const item of list) {
        const raw = (item ?? {}) as Record<string, unknown>;
        const { kind } = raw;
        if (!isText(raw.id) || !isNumber(raw.hide_ends_m) || typeof raw.gpx !== 'boolean') continue;
        if (kind !== 'link' && kind !== 'friend' && kind !== 'all_friends') continue;
        if (kind === 'link' && (!isText(raw.code) || !isText(raw.url))) continue;
        const friend = raw.friend as { id?: unknown; name?: unknown; username?: unknown } | undefined;
        shares.push({
            id: raw.id,
            kind,
            ...(kind === 'link' ? { code: raw.code as string, url: raw.url as string } : {}),
            hideEndsM: raw.hide_ends_m,
            gpx: raw.gpx,
            expiresAt: isText(raw.expires_at) ? raw.expires_at : null,
            ...(kind === 'friend' && isNumber(friend?.id) && isText(friend?.name) && isText(friend?.username)
                ? { friend: { id: friend.id, name: friend.name, username: friend.username } }
                : {}),
        });
    }
    return shares;
}

/** Only a complete account response can replace the verified defaults of the open sheet. */
function defaultsOf(reply: Reply): ShareDefaults | null {
    if (reply.status !== 200) return null;
    const settings = reply.body?.settings as Record<string, unknown> | undefined;
    if (!settings) return null;
    const { share_hide_ends_m: hideEndsM, share_gpx: gpx, share_link_days: days } = settings;
    if (
        !isNumber(hideEndsM) ||
        !Number.isInteger(hideEndsM) ||
        hideEndsM < 0 ||
        hideEndsM > 2000 ||
        typeof gpx !== 'boolean'
    )
        return null;
    // Absent in an answer is "never" (docs/app-api.md).
    if (days !== undefined && (!isNumber(days) || !Number.isInteger(days) || days < 1 || days > 365)) return null;
    return { hideEndsM, gpx, days: days ?? null };
}

/** What the person chose for friends: the settings, and whom. */
export interface FriendsForm {
    /** Every friend now and later, or the friendships (`Friendship.id`) in `friends`. */
    who: 'every' | 'chosen';
    friends: number[];
    hideEndsM: number;
    gpx: boolean;
}

/** Match the exact rows targeted by the form, including the case where none existed yet. */
export function observedGrants(rows: Share[], who: FriendsForm['who'], picked: number[]) {
    return (
        rows
            .filter((row) =>
                who === 'every' ? row.kind === 'all_friends' : row.friend && picked.includes(row.friend.id),
            )
            .map((row) => [row.id, row.hideEndsM, row.gpx].join(':'))
            .sort()
            .join(',') || 'none'
    );
}

export interface Shares {
    readonly state: SharesState;
    load(passive?: boolean): Promise<void>;
    /**
     * Makes a link; the link, or `null` when none was made (the notice says why, and a second call while
     * one is on its way asks nothing).
     */
    make(form: ShareDefaults): Promise<Share | null>;
    /**
     * Shares with chosen friends or with every friend: whether it was made (the notice says why not).
     * Sharing again replaces a share.
     */
    makeForFriends(form: FriendsForm): Promise<boolean>;
    /** Changes a share's hidden ends and GPX: whether it was changed. A friend's share keeps its id. */
    change(id: string, form: { hideEndsM: number; gpx: boolean }): Promise<boolean>;
    /** Withdraws a link or a share with friends. */
    withdraw(id: string): Promise<void>;
    /** Retire all pending replies and clear the lists before reopening, possibly for a different walk. */
    reset(nextUuid?: string): void;
}

export function createShares({ api, uuid }: { api: ShareApi; uuid: string }): Shares {
    const state = shallowReactive<SharesState>({
        status: 'idle',
        links: [],
        friends: [],
        candidates: null,
        defaults: CONTRACT_DEFAULTS,
        working: false,
        notice: null,
    });
    /** Moves on with `reset`: an answer that arrives after it is about a sheet that was closed. */
    let epoch = 0;

    let revision = 0;
    let defaultsKnown = false;
    let checking = false;
    let pending = false;
    let stale = false;
    async function load(passive = false) {
        if (passive && state.working) {
            pending = true;
            return;
        }
        const mine = epoch;
        const version = ++revision;
        checking = true;
        if (!passive) {
            state.status = 'loading';
            state.notice = null;
        }
        const [list, account, friends] = await Promise.all([
            api.shares(uuid),
            passive && defaultsKnown ? null : api.me(),
            api.friends(),
        ]);
        if (mine !== epoch || version !== revision) return;
        checking = false;
        if (list.status !== 200 || !Array.isArray(list.body?.shares)) {
            state.status = 'failed';
            state.candidates = null;
            state.friends = [];
            state.links = [];
        } else {
            const shares = parseShares(list.body);
            state.links = shares.filter((share) => share.kind === 'link');
            state.friends = shares.filter((share) => share.kind !== 'link');
            const defaults = account && defaultsOf(account);
            if (defaults) {
                state.defaults = defaults;
                defaultsKnown = true;
            }
            state.candidates = acceptedFriends(friends);
            state.status = 'ready';
        }
        if (pending) {
            pending = false;
            void load(true);
        }
    }

    /**
     * What a refused or failed request says: a trip still being recorded, a friend who is none any more, the count, or else
     * `failed` (the words of the thing that was being done: a link, or a share with friends).
     */
    function refused(reply: Reply, failed: ShareNotice = 'failed'): ShareNotice {
        if (reply.status === 404 || reply.status === 412) stale = true;
        if (reply.status === 0 || reply.status >= 500 || (reply.status >= 200 && reply.status < 300))
            return 'uncertain';
        const message = (reply.body as { message?: unknown } | undefined)?.message;
        const errors = (reply.body as { errors?: Record<string, unknown> } | undefined)?.errors ?? {};
        if (reply.status === 422 && message === 'api.error.trip_running') return 'running';
        // `friends.0` and the like: a friendship that is not an accepted one (ended since the sheet was opened).
        if (
            reply.status === 422 &&
            (message === 'api.error.not_friends' ||
                Object.values(errors).some((keys) => Array.isArray(keys) && keys.includes('api.error.not_friends')))
        )
            return 'not_friends';
        return reply.status === 429 ? 'too_many' : failed;
    }

    /** Runs one request that changes the shares: the buttons wait, and an answer for a sheet that was closed is dropped. */
    async function work<T>(failed: T, run: (mine: number) => Promise<T>): Promise<T> {
        if (state.working) return failed;
        const mine = epoch;
        revision++;
        if (checking) {
            pending = true;
            checking = false;
        }
        stale = false;
        state.working = true;
        state.notice = null;
        try {
            return await run(mine);
        } finally {
            // Ask again before another choice when a write may have committed or its targets changed.
            if (mine === epoch && (stale || state.notice === 'uncertain' || state.notice === 'not_friends')) {
                const notice = state.notice;
                pending = false;
                await load();
                if (mine === epoch) state.notice = notice;
            }
            if (mine === epoch) {
                state.working = false;
                if (pending) {
                    pending = false;
                    void load(true);
                }
            }
        }
    }

    /**
     * Puts the shares of a make into the friends' list: one that was there is replaced where it stands
     * (same id), the rest come first.
     */
    function takeFriendShares(made: Share[]) {
        const byId = new Map(made.map((share) => [share.id, share]));
        const known = new Set(state.friends.map((share) => share.id));
        state.friends = [
            ...made.filter((share) => !known.has(share.id)),
            ...state.friends.map((share) => byId.get(share.id) ?? share),
        ];
    }

    return {
        state,
        load,

        make: (form) =>
            work<Share | null>(null, async (mine) => {
                const reply = await api.makeShare(uuid, {
                    kind: 'link',
                    hide_ends_m: form.hideEndsM,
                    gpx: form.gpx,
                    expires_in_days: form.days,
                });
                if (mine !== epoch) return null;
                const made =
                    reply.status === 201 ? parseShares(reply.body).find((share) => share.kind === 'link') : undefined;
                if (!made) {
                    state.notice = refused(reply);
                    return null;
                }
                state.links = [made, ...state.links];
                state.notice = 'made';
                return made;
            }),

        makeForFriends: (form) =>
            work(false, async (mine) => {
                const body: ShareRequest =
                    form.who === 'every'
                        ? { kind: 'all_friends', hide_ends_m: form.hideEndsM, gpx: form.gpx }
                        : { kind: 'friend', friends: form.friends, hide_ends_m: form.hideEndsM, gpx: form.gpx };
                body.expected_grants = observedGrants(state.friends, form.who, form.friends);
                const reply = await api.makeShare(uuid, body);
                if (mine !== epoch) return false;
                const made =
                    reply.status === 201 ? parseShares(reply.body).filter((share) => share.kind !== 'link') : [];
                if (made.length === 0) {
                    state.notice = refused(reply, 'friend_not_made');
                    return false;
                }
                takeFriendShares(made);
                state.notice = 'friends_made';
                return true;
            }),

        change: (id, form) =>
            work(false, async (mine) => {
                const observed = state.friends.find((row) => row.id === id);
                if (!observed) return false;
                const reply = await api.changeShare(uuid, id, {
                    hide_ends_m: form.hideEndsM,
                    gpx: form.gpx,
                    expected_hide_ends_m: observed.hideEndsM,
                    expected_gpx: observed.gpx,
                });
                if (mine !== epoch) return false;
                const changed = reply.status === 200 ? parseShares({ shares: [reply.body?.share] })[0] : undefined;
                if (!changed) {
                    state.notice = refused(reply, 'friend_not_changed');
                    return false;
                }
                state.friends = state.friends.map((share) => (share.id === changed.id ? changed : share));
                state.links = state.links.map((share) => (share.id === changed.id ? changed : share));
                state.notice = 'changed';
                return true;
            }),

        withdraw: (id) =>
            // A share that is not in the lists is none of this sheet's: nothing is asked.
            ![...state.links, ...state.friends].some((share) => share.id === id)
                ? Promise.resolve()
                : work(undefined, async (mine) => {
                      // Which words: a link's or a friend share's, by what the share is (before the lists change).
                      const ofFriends = state.friends.some((share) => share.id === id);
                      const reply = await api.withdrawShare(uuid, id);
                      if (mine !== epoch) return;
                      if (reply.status === 404) stale = true;
                      // A `404` is a share that is already gone, which is what was asked for.
                      if (reply.status === 204 || reply.status === 404) {
                          state.links = state.links.filter((share) => share.id !== id);
                          state.friends = state.friends.filter((share) => share.id !== id);
                          state.notice = ofFriends ? 'friend_withdrawn' : 'withdrawn';
                      } else {
                          state.notice = refused(reply, ofFriends ? 'friend_not_withdrawn' : 'not_withdrawn');
                      }
                  }),

        reset(nextUuid = uuid) {
            uuid = nextUuid;
            defaultsKnown = false;
            state.defaults = CONTRACT_DEFAULTS;
            checking = false;
            pending = false;
            epoch++;
            state.status = 'idle';
            state.links = [];
            state.friends = [];
            state.candidates = null;
            state.working = false;
            state.notice = null;
        },
    };
}
