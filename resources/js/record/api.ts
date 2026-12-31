// The page's requests to its own account. `/account` is the very handlers of `/api` behind the site's session instead of a
// token (`docs/app-api.md`, "Two mounts, one set of handlers"): it answers JSON and never a redirect, its refusals are text
// keys, and a write needs the CSRF token or the browser's `Sec-Fetch-Site: same-origin`.
//
// Every call answers a `Reply` and never throws: a lost network is `status: 0`, which is what the upload's backoff reads.
// The statuses are the contract's (401, 404, 409, 422, 429 ...); what each means is the caller's business (`sync.ts`).
import { shareDeadline } from '../trips/deadline';
import { invalidateReplay, localPreview } from '../mark/access';
import { dispatch } from './dispatch';
import { accountDeadline, throttled } from './update-retry';
import type { observeSession } from './observer';
import type { BrowseApi, SharedApi } from '../trips/api';
import type { FriendsApi } from '../trips/friends';
import type { ShareApi } from '../trips/shares';
import type { AccountApi } from './library';
import type { Reply, TripApi } from './sync';
import type { TrimApi } from './trim-save';

/** The XSRF cookie's value, which the next write sends back as a header (the framework's double-submit). */
function xsrfCookie(): string | null {
    const match = /(?:^|;\s*)XSRF-TOKEN=([^;]+)/.exec(typeof document === 'undefined' ? '' : document.cookie);
    return match ? decodeURIComponent(match[1]!) : null;
}

/** Whether a request may still go, and `spare`: whether a further one finds a free place in the shared allowance now. */
type Eligible = (() => boolean) & { spare?: () => Promise<boolean> };

/** What only some requests need. */
interface RequestOptions {
    /** The request is itself part of mending a stale CSRF token, so another mismatch is final. */
    retried?: boolean;
    timeoutMs?: number;
    credentials?: RequestCredentials;
    /** `revision` asks for the revision of the shared trips. A number is the `seen_through` of the list the person has seen. */
    sharedHeader?: number | 'revision';
    /** Asked before a write goes again after a new CSRF token: what it carries may no longer be sent. */
    retry?: () => Promise<boolean>;
    eligible?: Eligible;
}

/** The current session chooses the only channel for which it can obtain a socket grant. */
export interface UpdatesApi {
    /** Discover this session's opaque channel, or 204 when private updates are disabled. */
    updates(): Promise<Reply>;
    /** Obtain a CSRF-protected grant bound to this exact channel and broker socket ID. */
    authorize(channel: string, socket: string, eligible: Eligible): Promise<Reply>;
}

/** Activity is private to the signed-in browser and independent of the two map counts. */
export interface ActivityApi {
    /** Read a page of currently visible activity, newest first and before the cursor when supplied. */
    activity(before?: number): Promise<Reply>;
    /** Acknowledge one visible activity item for the current viewer. */
    readActivity(id: number): Promise<Reply>;
}

/** Preview and submit the current account's fixed DEV invitation. */
export interface FriendInvitationApi {
    /** Read the localized preview and status, or send it after the viewer confirms. */
    friendInvitation(locale: string, send?: boolean): Promise<Reply>;
}

/** Only the signed-in map reads current walk positions or selected trail changes. */
export interface LiveApi {
    /** Authorize the entire visible set with one account request. */
    liveWalks(): Promise<Reply>;
    /** Only the selected walk needs its line and an optional previous projection cursor. */
    liveWalk(uuid: string, cursor?: { source: string; epoch: number; projection_version: number }): Promise<Reply>;
}

/** The account's favourite routes (`docs/app-api.md`, "Favourite routes"). */
export interface FavouriteApi {
    /**
     * `GET /account/favourites`, `PUT` or `DELETE` of the one under an id, or `POST` of many ids, the newest first.
     * A `brief` `GET` has a press waiting for it, and gets a write's limit instead of a list's.
     */
    favourites(method: 'GET' | 'PUT' | 'DELETE' | 'POST', of?: string | string[], brief?: boolean): Promise<Reply>;
}

/** Owner-only reads for a review, under the same viewer fence as the share picker. */
export interface ReviewApi {
    review(
        method: 'GET' | 'PATCH' | 'PUT' | 'DELETE' | 'POST',
        uuid: string,
        part:
            | ''
            | '/corrections'
            | '/corrections?editor=1'
            | '/corrections?original=1'
            | `?preview_m=${number}`
            | `/places/${string}`,
        body?: unknown,
    ): Promise<Reply>;
}

/** The owner’s private route library, submissions and public route feedback. */
export interface RouteApi {
    routes(
        method: 'GET' | 'POST' | 'PUT' | 'DELETE',
        path:
            | 'route-plans'
            | `route-plans/${string}`
            | 'routes-in-review'
            | `routes-in-review/${string}`
            | 'contributed-routes'
            | 'contributed-routes?for_submission=1'
            | `contributed-routes/${string}`
            | `route-photos/${string}`
            | 'route-reports/photos'
            | 'route-reports',
        body?: unknown,
        retry?: () => Promise<boolean>,
    ): Promise<Reply>;
}

export interface AccountClient
    extends TripApi, AccountApi, BrowseApi, SharedApi, ShareApi, FriendsApi, TrimApi, FavouriteApi {
    /** `GET /account/me`: who is signed in, or a `401`. */
    me(checkShared?: boolean): Promise<Reply>;
    /** `PATCH /account/me` with what was pressed in the layers panel, and nothing else of the account. */
    saveMapChoices(choices: Record<string, unknown>): Promise<Reply>;
    /** The map pins logout to the viewer who chose it. A redirect or Inertia location is reported as 204. */
    logout(viewer?: number): Promise<Reply>;
}

/**
 * How long a write or a small read is waited for in all, `/account/me` among them. The upload keeps the browser's sync lock
 * while it waits, and the discovery never asks twice at a time (`record/account.ts`): a fetch that stalls for good blocks both.
 */
export const ME_TIMEOUT_MS = 15_000;
/** A whole track or a list can be megabytes on a weak network. */
const TRACK_TIMEOUT_MS = 60_000;

export function createAccountApi({
    fetch: send = fetch,
    token = xsrfCookie,
    observe,
    deletionOwner,
    viewer,
}: {
    fetch?: typeof fetch;
    token?: () => string | null;
    /** Discovery may legitimately find a different account, but only a proven owner may lose local originals. */
    deletionOwner?: () => number | null;
    observe?: () => ReturnType<typeof observeSession>;
    /** A Friends view stays bound to the viewer whose data it rendered, including during CSRF recovery. */
    viewer?: { id: number; current(): boolean; mismatch(): void; refused(message: unknown): Promise<void> };
} = {}): RouteApi & ReviewApi & AccountClient & UpdatesApi & ActivityApi & FriendInvitationApi & LiveApi {
    /**
     * One request. A write carries the CSRF token when there is one; a token mismatch is mended once. `timeoutMs` ends a request
     * that has not answered in full by then as a lost network (`status: 0`).
     */
    async function request(
        method: string,
        url: string,
        body?: unknown,
        {
            retried = false,
            timeoutMs = ME_TIMEOUT_MS,
            credentials = 'same-origin',
            sharedHeader,
            retry,
            eligible,
        }: RequestOptions = {},
    ): Promise<Reply> {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (viewer) {
            if (!viewer.current()) return { status: 0 };
            headers['X-Expected-Account'] = String(viewer.id);
        }
        if (sharedHeader === 'revision') headers['X-Shared-Revision'] = '1';
        else if (sharedHeader !== undefined) headers['X-Seen-Through'] = String(sharedHeader);
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const csrf = method === 'GET' ? null : token();
        if (csrf) headers['X-XSRF-TOKEN'] = csrf;

        // A timer of our own (not `AbortSignal.timeout`) so that it is one a test can drive.
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), timeoutMs);
        const discovery = deletionOwner && !viewer && url === '/account/me' && !retried;
        const session = credentials === 'same-origin' ? observe?.() : undefined;
        try {
            // Only discovery can accept a different signed-in account. Every map operation, including the
            // internal CSRF refresh and the resend, must run as the confirmed owner or stay on the device.
            if (!viewer && credentials === 'same-origin') {
                if (discovery) headers['X-Deletion-Owner'] = String(deletionOwner() ?? 0);
                if (!discovery && (observe || deletionOwner)) {
                    if (!session?.current()) return { status: 0 };
                    headers['X-Expected-Account'] = String(session.id);
                }
            }
            const started = Date.now();
            if (eligible && !eligible()) return { status: 0 };
            // Include a CSRF resend and the standalone Friends handoff in the final account check.
            const gps = method === 'POST' && url.endsWith('/points');
            if (
                /^\/account\/(friends|blocks|activity|live|updates\/auth)\b/.test(url) ||
                (method === 'GET' &&
                    (/^\/account\/trips\/(shared|heat)\?/.test(url) || (url === '/account/me' && !discovery))) ||
                (url.startsWith('/account/trips/') && (method !== 'GET' || url.includes('/live')))
            ) {
                const wait = accountDeadline(session?.id ?? viewer?.id) - started;
                if (wait > 0) return gps ? { ...throttled(wait), retryCancelled: true } : throttled(wait);
            }
            let response: Response;
            try {
                response = await send(url, {
                    ...(/^\/account\/(live|route-plans|contributed-routes|route-reports|route-photos)\b/.test(url)
                        ? ({ cache: 'no-store', redirect: 'error' } as const)
                        : {}),
                    method,
                    headers,
                    credentials,
                    signal: abort.signal,
                    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                });
            } catch {
                return { status: 0 };
            }
            const limit = response.headers.get('X-RateLimit-Limit');
            const wait = Number(response.headers.get('Retry-After'));
            if (wait > 0 && (!limit || limit === '120') && (session?.current() || viewer?.current()))
                accountDeadline(session?.id ?? viewer?.id, wait);
            if (response.status === 401) session?.denied?.();
            else session?.finish();
            if (response.status === 412 && response.headers.get('X-Account-Mismatch') === '1') {
                if (viewer?.current()) viewer.mismatch();
                else if (!viewer && session?.current()) session.mismatch?.();
                return { status: 0 };
            }
            if (
                method !== 'GET' &&
                response.status === 403 &&
                response.headers.get('X-CSRF-Error') === 'token-mismatch' &&
                !retried
            ) {
                // The rejected request never reached ingest. Report this only until a resend actually starts.
                const cancelled: Reply = { status: 0, ...(retry ? { retryCancelled: true } : {}) };
                // The token the page holds is stale: reading `/account/me` sets a fresh cookie, and the write goes again.
                const guarded =
                    !viewer && (observe || (import.meta.env.MODE === 'mark-map' && localPreview(location.origin)));
                if (viewer && !viewer.current()) return cancelled;
                if (guarded && !session?.current()) return cancelled;
                // The caller took a place for the first request only.
                const full = async () => eligible?.spare && !(await eligible.spare());
                if ((await full()) || (eligible && !eligible())) return cancelled;
                const refreshed = await request('GET', '/account/me', undefined, { retried: true });
                if (refreshed.status === 429 && (viewer?.current() || session?.current()))
                    return { ...cancelled, ...refreshed };
                const user = refreshed.body?.user as { id?: unknown } | undefined;
                if (viewer && (refreshed.status !== 200 || user?.id !== viewer.id || !viewer.current()))
                    return { ...cancelled, status: refreshed.status === 401 ? 401 : 0 };
                // A refusal of /me is never the outcome of the original write. In particular a
                // refresh 404 must not acknowledge a queued DELETE or let a new viewer retry it.
                if (guarded && (!session?.current() || refreshed.status !== 200 || user?.id !== session.id))
                    return cancelled;
                // A zone or account may have changed while the CSRF token was refreshed.
                const resend = async () => {
                    if (await full()) return cancelled;
                    if ((viewer && !viewer.current()) || (guarded && !session?.current())) return cancelled;
                    return request(method, url, body, {
                        retried: true,
                        timeoutMs,
                        credentials,
                        sharedHeader,
                        eligible,
                    });
                };
                return retry ? ((await dispatch(retry, resend)) ?? cancelled) : resend();
            }
            const reply: Reply = { status: response.status };
            // Every trip route has a lower cap than the shared account bucket.
            if (response.status === 429 && limit && limit !== '120') reply.routeLimited = true;
            if (response.headers.get('Retry-After') && Number.isFinite(wait)) reply.retryAfter = wait;
            // The uploading walk owns the route wait even after a viewer switch.
            // Return only pacing metadata before reading any private response.
            if (gps && reply.routeLimited) {
                void response.body?.cancel().catch(() => {});
                return reply;
            }
            const revision = response.headers.get('X-Shared-Revision');
            if (revision && /^[a-f0-9]{64}$/.test(revision)) reply.sharedRevision = revision;
            const remaining = response.headers.get('X-Share-Remaining-Ms');
            if (remaining !== null) reply.shareUntil = shareDeadline(started, remaining);
            // A live denial is authoritative at the headers. Waiting for a proxy's stalled
            // error body would keep the list marker visible. A 401 still carries the deletion notice.
            const denied = url.startsWith('/account/live') && response.status !== 200 && response.status !== 401;
            if (denied) void response.body?.cancel().catch(() => {});
            const bodyText = denied ? '' : response.text().catch(() => null);
            // The one deletion notice is worth waiting for, but a stalled body cannot
            // suppress a known refusal forever.
            let deadline: ReturnType<typeof setTimeout> | undefined;
            const text =
                response.status === 401 && session
                    ? await Promise.race([
                          bodyText,
                          new Promise<null>((done) => {
                              deadline = setTimeout(
                                  () => done(null),
                                  Math.max(0, ME_TIMEOUT_MS - (Date.now() - started)),
                              );
                          }),
                      ])
                    : await bodyText;
            clearTimeout(deadline);
            // Half an answer is a lost reply: a 200 without its `next_seq` would start the numbering over. The headers settle a
            // sign-in and a throttle.
            if (text === null && response.status !== 401 && response.status !== 429) return { status: 0 };
            try {
                if (text) reply.body = JSON.parse(text);
            } catch {
                // Not JSON (a proxy's page): the status says what happened.
            }
            if (session && response.status === 401 && !(await session.refused(reply.body?.message).catch(() => false)))
                return { status: 0 };
            if (session && !session.current()) return { status: 0 };
            if ((viewer || session) && url === '/account/me' && reply.status === 200) {
                const id = (reply.body?.user as { id?: number } | undefined)?.id;
                if (!id || !Number.isSafeInteger(id) || id < 1) return { status: 0 };
                if (!discovery && id !== (viewer?.id ?? session?.id)) {
                    if (viewer?.current()) viewer.mismatch();
                    else if (!viewer) session?.mismatch?.();
                    return { status: 0 };
                }
            }
            if (viewer) {
                if (!viewer.current()) return { status: 0 };
                // A guarded write can fail either the session or the row precondition. Only the latter needs a list read.
                if (reply.status === 412 && method === 'GET') {
                    viewer.mismatch();
                    return { status: 0 };
                }
                if (reply.status === 401) await viewer.refused(reply.body?.message);
            }
            // Even a validation refusal can renew a remembered session. The socket owns discovery and grant retries.
            if ((session || viewer) && !url.startsWith('/account/updates')) {
                const scope = response.headers.get('X-Update-Scope');
                // A route bucket (e.g. the 20/hour username lookup) cannot suspend unrelated account reads.
                const accountWait = limit && limit !== '120' ? undefined : reply.retryAfter;
                if (scope || accountWait) {
                    window.dispatchEvent(
                        new CustomEvent('turlink:check-updates', { detail: { scope, wait: accountWait } }),
                    );
                }
            }
            return reply;
        } finally {
            session?.finish();
            clearTimeout(timer);
        }
    }

    const trip = (uuid: string) => `/account/trips/${encodeURIComponent(uuid)}`;
    /** Reads a whole track or a list. */
    const track = (url: string, credentials?: RequestCredentials) =>
        request('GET', url, undefined, { timeoutMs: TRACK_TIMEOUT_MS, credentials });

    return {
        routes: (method, path, body, retry) =>
            request(method, '/account/' + path, body, { timeoutMs: TRACK_TIMEOUT_MS, retry }),
        friendInvitation: (locale, send = false) =>
            request(send ? 'POST' : 'GET', `/account/friend-invitation/${encodeURIComponent(locale)}`),
        updates: () => request('GET', '/account/updates'),
        authorize: (channel_name, socket_id, eligible) =>
            request('POST', '/account/updates/auth', { channel_name, socket_id }, { eligible }),
        me: (checkShared = false) =>
            request('GET', '/account/me', undefined, { sharedHeader: checkShared ? 'revision' : undefined }),
        saveMapChoices: (map) => request('PATCH', '/account/me', { settings: { map } }),
        put: (uuid, body, retry) =>
            request('PUT', trip(uuid) + (body.live_secret ? '?revision=1' : ''), body, { retry }),
        points: (uuid, points, origin, retry) =>
            request('POST', `${trip(uuid)}/points`, { points, ...origin }, { retry }),
        liveWalks: () => request('GET', '/account/live'),
        liveWalk(uuid, cursor) {
            const suffix = cursor
                ? '/changes?' +
                  new URLSearchParams({
                      source: cursor.source,
                      epoch: String(cursor.epoch),
                      since: String(cursor.projection_version),
                  })
                : '';
            return request('GET', '/account/live/' + encodeURIComponent(uuid) + suffix);
        },
        live(uuid, action, body, retry) {
            const [method, path] = (
                {
                    audience: ['GET', ''],
                    replace: ['PUT', ''],
                    publish: ['PUT', '/public'],
                    request: ['POST', '/requests'],
                    stop: ['DELETE', ''],
                    lease: ['POST', '/lease'],
                } as const
            )[action];
            return request(method, `${trip(uuid)}/live${path}`, body, { retry });
        },
        end: (uuid, body, retry) => request('PATCH', trip(uuid), body, { retry }),
        deletePoints: (uuid, ranges, revision) =>
            request(
                'DELETE',
                `${trip(uuid)}/points?ranges=${encodeURIComponent(ranges)}` + (revision ? '&revision=1' : ''),
            ),
        deleteTrip: (uuid) => request('DELETE', trip(uuid)),
        list({ since, cursor }) {
            const query = new URLSearchParams({ limit: '100' });
            if (since) query.set('since', since);
            if (cursor) query.set('cursor', cursor);
            return track(`/account/trips?${query}`);
        },
        seqTrack: (uuid, source) => track(trip(uuid) + (source ? `/corrections?${source}=1` : '?fields=seq')),
        trimTrack: (uuid) => track(`${trip(uuid)}?fields=seq,speed`),
        trim: (uuid, ends) => request('POST', `${trip(uuid)}/trim`, ends),
        lines({ bbox, limit }) {
            const query = new URLSearchParams({ bbox });
            if (limit) query.set('limit', String(limit));
            return track(`/account/trips/lines?${query}`);
        },
        heat: ({ bbox, z, friends }) =>
            track(
                `/account/trips/heat?${new URLSearchParams({ bbox, z: String(z), lines: '1', friends: friends ? '1' : '0' })}`,
            ),
        review: (method, uuid, part, data) => request(method, trip(uuid) + part, data),
        trip: (uuid, maxPoints) =>
            track(maxPoints === undefined ? trip(uuid) : `${trip(uuid)}?max_points=${maxPoints}`),
        // A code's read is outside the session (`/api/shared`: no token, no cookie), so it carries no cookie either: a signed-in
        // visitor reads what anyone with the code does (`docs/app-api.md`, "By link or view code").
        shared: (code, maxPoints) => track(`/api/shared/${encodeURIComponent(code)}?max_points=${maxPoints}`, 'omit'),
        favourites: (method, of, brief) =>
            typeof of === 'string'
                ? request(method, `/account/favourites/${encodeURIComponent(of)}`)
                : of
                  ? request(method, '/account/favourites', { ids: of })
                  : brief
                    ? request('GET', '/account/favourites')
                    : track('/account/favourites'),
        rename: (uuid, name) => request('PATCH', trip(uuid), { name }),
        shares: (uuid) => request('GET', `${trip(uuid)}/shares`),
        makeShare: (uuid, body) => request('POST', `${trip(uuid)}/shares`, body),
        withdrawShare(uuid, id) {
            if (import.meta.env.MODE === 'mark-map') invalidateReplay(uuid);
            return request('DELETE', `${trip(uuid)}/shares/${encodeURIComponent(id)}`);
        },
        changeShare(uuid, id, body) {
            if (import.meta.env.MODE === 'mark-map') invalidateReplay(uuid);
            return request('PATCH', `${trip(uuid)}/shares/${encodeURIComponent(id)}`, body);
        },
        // What friends shared with this account: read through the same policy as every trip (the cut trip), and the page that
        // opens the list tells the server it was seen, which clears the menu's badge.
        // Unseen first: the finder shows this one page, and only what is on it can be seen.
        sharedTrips: () => request('GET', '/account/trips/shared?limit=100&unseen_first=1'),
        markSharedSeen: (through) =>
            request('POST', '/account/trips/shared/seen', undefined, { sharedHeader: through }),
        activity: (before) => request('GET', '/account/activity' + (before ? '?before=' + before : '')),
        readActivity: (id) => request('POST', '/account/activity/' + id + '/read'),
        friends: () => request('GET', '/account/friends'),
        blocks: () => request('GET', '/account/blocks'),
        ask: (username, byline) =>
            byline === undefined
                ? request('POST', '/account/friends', { username })
                : request('POST', '/account/friends/conditional', { username, byline }),
        accept: ({ id, username }) => request('POST', `/account/friends/${id}/conditional/accept`, { username }),
        endFriendship: ({ id, username, state, direction }) =>
            request('DELETE', `/account/friends/${id}/conditional`, {
                username,
                action: state === 'accepted' ? 'remove' : direction === 'incoming' ? 'decline' : 'cancel',
            }),
        block: ({ id, username, state, direction }) =>
            request('POST', '/account/blocks/conditional', { username, expected: { id, state, direction } }),
        unblock: ({ id, username }) => request('DELETE', `/account/blocks/${id}/conditional`, { username }),
        async logout(expected) {
            const headers: Record<string, string> = { Accept: 'application/json' };
            if (expected !== undefined) headers['X-Expected-Account'] = String(expected);
            const csrf = token();
            if (csrf) headers['X-XSRF-TOKEN'] = csrf;
            const abort = new AbortController();
            const timer = setTimeout(() => abort.abort(), ME_TIMEOUT_MS);
            try {
                // The site answers a redirect (or an Inertia location): neither is followed, both mean "logged out".
                const response = await send('/logout', {
                    method: 'POST',
                    headers,
                    credentials: 'same-origin',
                    redirect: 'manual',
                    signal: abort.signal,
                });
                const done =
                    response.type === 'opaqueredirect' ||
                    response.status === 409 ||
                    (response.status >= 200 && response.status < 400);
                return done ? { status: 204 } : { status: response.status };
            } catch {
                return { status: 0 };
            } finally {
                clearTimeout(timer);
            }
        },
    };
}
