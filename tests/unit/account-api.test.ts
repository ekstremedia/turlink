// The page's requests to its own account (`/account`, the same handlers as `/api` behind the site's session): what each one
// sends, how a CSRF refusal is mended, and that a lost network is a status of 0 and never a throw.
import { clearAccountUpdates } from '../../resources/js/record/update-retry';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { ME_TIMEOUT_MS, createAccountApi } from '../../resources/js/record/api';

interface Seen {
    url: string;
    init: RequestInit;
}

/** A fetch that answers the scripted responses in order and remembers what it was asked. */
function scripted(...answers: Array<Response | Error>) {
    const seen: Seen[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        const next = answers.shift() ?? new Response('{}', { status: 200 });
        if (next instanceof Error) throw next;
        return next;
    }) as unknown as typeof fetch;
    return { fetcher, seen };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const headersOf = (seen: Seen) => new Headers(seen.init.headers);

describe('what each request sends', () => {
    it('binds route plans and suggestions to the active viewer, with no browser caching', async () => {
        const { fetcher, seen } = scripted(json({ plans: [] }), json({}, 412));
        const viewer = { id: 42, current: vi.fn(() => true), mismatch: vi.fn(), refused: vi.fn() };
        const api = createAccountApi({ fetch: fetcher, viewer, token: () => null });
        await api.routes('GET', 'route-plans');
        expect((await api.routes('PUT', 'contributed-routes/id', { revision: 1 })).status).toBe(412);
        expect(viewer.mismatch).not.toHaveBeenCalled();
        viewer.current.mockReturnValue(false);
        expect((await api.routes('POST', 'route-plans', {})).status).toBe(0);
        expect(seen.map((r) => r.url)).toEqual(['/account/route-plans', '/account/contributed-routes/id']);
        for (const req of seen) {
            expect(req.init).toMatchObject({ cache: 'no-store', redirect: 'error', credentials: 'same-origin' });
            expect(headersOf(req).get('X-Expected-Account')).toBe('42');
        }
    });

    it('requests a generic shared revision only on the opted-in account read', async () => {
        const field = 'X-Shared-Revision';
        const revision = 'd'.repeat(64);
        const approved = () => json({}, 200, { [field]: revision });
        const { fetcher, seen } = scripted(approved(), json({}), approved(), json({}, 200, { [field]: 'bad' }));
        const api = createAccountApi({ fetch: fetcher });
        expect((await api.sharedTrips()).sharedRevision).toBe(revision);
        await api.me();
        expect((await api.me(true)).sharedRevision).toBe(revision);
        expect((await api.me(true)).sharedRevision).toBeUndefined();
        expect(seen.map((request) => headersOf(request).get(field))).toEqual([null, null, '1', '1']);
        expect(seen[2]!.url).toBe('/account/me');
        expect(seen[2]!.init.body).toBeUndefined();
    });

    it('requests only private live lists and the selected walk with an optional version cursor', async () => {
        const { fetcher, seen } = scripted();
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        await api.liveWalks();
        await api.liveWalk('walk');
        await api.liveWalk('walk', { source: 'alias', epoch: 7, projection_version: 9 });
        expect(seen.map((row) => row.url)).toEqual([
            '/account/live',
            '/account/live/walk',
            '/account/live/walk/changes?source=alias&epoch=7&since=9',
        ]);
        for (const { init } of seen)
            expect(init).toMatchObject({
                method: 'GET',
                cache: 'no-store',
                credentials: 'same-origin',
                redirect: 'error',
            });
    });

    it('puts a trip, with JSON both ways and the same origin’s cookies', async () => {
        const { fetcher, seen } = scripted(json({ trip: { next_seq: 0 } }, 201));
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        const reply = await api.put('abc', { started_at_ms: 5, activity: 'walking', utc_offset_s: 3600 });

        expect(reply).toEqual({ status: 201, body: { trip: { next_seq: 0 } } });
        expect(seen[0]!.url).toBe('/account/trips/abc');
        expect(seen[0]!.init.method).toBe('PUT');
        expect(seen[0]!.init.credentials).toBe('same-origin');
        expect(headersOf(seen[0]!).get('Accept')).toBe('application/json');
        expect(headersOf(seen[0]!).get('Content-Type')).toBe('application/json');
        expect(JSON.parse(seen[0]!.init.body as string)).toEqual({
            started_at_ms: 5,
            activity: 'walking',
            utc_offset_s: 3600,
        });
    });

    it('posts the points as {points}, patches the end, and deletes ranges in the query', async () => {
        const { fetcher, seen } = scripted();
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        await api.points('abc', [{ seq: 0, t: 1, lat: 60, lon: 10 }]);
        await api.end('abc', { ended_at_ms: 9, lang: 'nb' });
        await api.deletePoints('abc', '10-42,60-61');

        expect(seen.map(({ url, init }) => [init.method, url])).toEqual([
            ['POST', '/account/trips/abc/points'],
            ['PATCH', '/account/trips/abc'],
            ['DELETE', '/account/trips/abc/points?ranges=10-42%2C60-61'],
        ]);
        expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ points: [{ seq: 0, t: 1, lat: 60, lon: 10 }] });
        expect(JSON.parse(seen[1]!.init.body as string)).toEqual({ ended_at_ms: 9, lang: 'nb' });
        expect(seen[2]!.init.body).toBeUndefined();
    });

    it('sends a typed name in the same PATCH as the end, and deletes a whole trip with no body (a discarded walk)', async () => {
        const { fetcher, seen } = scripted(json({}), new Response(null, { status: 204 }));
        const api = createAccountApi({ fetch: fetcher, token: () => 'tok' });
        await api.end('abc', { ended_at_ms: 9, lang: 'nb', name: 'Tur til toppen' });
        const reply = await api.deleteTrip('a b');

        expect(JSON.parse(seen[0]!.init.body as string)).toEqual({
            ended_at_ms: 9,
            lang: 'nb',
            name: 'Tur til toppen',
        });
        expect(reply).toEqual({ status: 204 });
        expect(seen[1]!.init.method).toBe('DELETE');
        expect(seen[1]!.url).toBe('/account/trips/a%20b');
        expect(seen[1]!.init.body).toBeUndefined();
        expect(headersOf(seen[1]!).get('X-XSRF-TOKEN')).toBe('tok');
    });

    it('reads the list with a limit, the last time and the cursor, and the points of a trip as seq', async () => {
        const { fetcher, seen } = scripted();
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        await api.list({});
        await api.list({ since: '2026-12-18T10:00:00.000Z', cursor: 'next' });
        await api.seqTrack('abc');
        await api.seqTrack('abc', 'original');
        await api.seqTrack('abc', 'cleanup');

        expect(seen.map(({ url }) => url)).toEqual([
            '/account/trips?limit=100',
            '/account/trips?limit=100&since=2026-12-18T10%3A00%3A00.000Z&cursor=next',
            '/account/trips/abc?fields=seq',
            '/account/trips/abc/corrections?original=1',
            '/account/trips/abc/corrections?cleanup=1',
        ]);
        expect(seen[0]!.init.body).toBeUndefined();
        expect(headersOf(seen[0]!).get('Content-Type')).toBeNull();
    });

    it('lists, makes and withdraws the shares of a trip through /account, with the token on the writes', async () => {
        const { fetcher, seen } = scripted(
            json({ shares: [] }),
            json({ shares: [] }, 201),
            new Response(null, { status: 204 }),
        );
        const api = createAccountApi({ fetch: fetcher, token: () => 'tok' });
        await api.shares('a b');
        await api.makeShare('a b', { kind: 'link', hide_ends_m: 200, gpx: false, expires_in_days: null });
        const withdrawn = await api.withdrawShare('a b', 'sh/1');

        expect(seen.map(({ url, init }) => [init.method, url])).toEqual([
            ['GET', '/account/trips/a%20b/shares'],
            ['POST', '/account/trips/a%20b/shares'],
            ['DELETE', '/account/trips/a%20b/shares/sh%2F1'],
        ]);
        expect(JSON.parse(seen[1]!.init.body as string)).toEqual({
            kind: 'link',
            hide_ends_m: 200,
            gpx: false,
            expires_in_days: null,
        });
        expect(headersOf(seen[0]!).get('X-XSRF-TOKEN')).toBeNull();
        expect(headersOf(seen[1]!).get('X-XSRF-TOKEN')).toBe('tok');
        expect(headersOf(seen[2]!).get('X-XSRF-TOKEN')).toBe('tok');
        expect(withdrawn).toEqual({ status: 204 });
    });

    it('changes a share with a PATCH of its two settings, and reads and marks what friends shared, with the token on the writes', async () => {
        const { fetcher, seen } = scripted(
            json({ share: {} }),
            json({ trips: [] }),
            new Response(null, { status: 204 }),
        );
        const api = createAccountApi({ fetch: fetcher, token: () => 'tok' });
        await api.changeShare('a b', 'sh/1', { hide_ends_m: 500, gpx: true });
        await api.sharedTrips();
        const seenReply = await api.markSharedSeen();

        expect(seen.map(({ url, init }) => [init.method, url])).toEqual([
            ['PATCH', '/account/trips/a%20b/shares/sh%2F1'],
            ['GET', '/account/trips/shared?limit=100&unseen_first=1'],
            ['POST', '/account/trips/shared/seen'],
        ]);
        expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ hide_ends_m: 500, gpx: true });
        expect(headersOf(seen[1]!).get('X-XSRF-TOKEN')).toBeNull();
        expect(headersOf(seen[2]!).get('X-XSRF-TOKEN')).toBe('tok');
        expect(seenReply).toEqual({ status: 204 });
    });

    it('asks, accepts, ends and blocks through /account with the token and the username as the body, and reads the friends', async () => {
        const { fetcher, seen } = scripted(
            json({ friendships: [] }),
            json({ friendship: {} }, 201),
            json({ friendship: {} }),
            new Response(null, { status: 204 }),
            json({ block: {} }, 201),
            new Response(null, { status: 204 }),
        );
        const api = createAccountApi({ fetch: fetcher, token: () => 'tok' });
        await api.friends();
        await api.ask('nina');
        const row = { id: 21, username: 'nina', name: 'Nina', state: 'pending', direction: 'incoming' } as const;
        await api.accept(row);
        await api.endFriendship(row);
        await api.block(row);
        await api.unblock({ ...row, id: 5 });

        expect(seen.map(({ url, init }) => [init.method, url])).toEqual([
            ['GET', '/account/friends'],
            ['POST', '/account/friends'],
            ['POST', '/account/friends/21/conditional/accept'],
            ['DELETE', '/account/friends/21/conditional'],
            ['POST', '/account/blocks/conditional'],
            ['DELETE', '/account/blocks/5/conditional'],
        ]);
        expect(JSON.parse(seen[1]!.init.body as string)).toEqual({ username: 'nina' });
        expect(JSON.parse(seen[2]!.init.body as string)).toEqual({ username: 'nina' });
        expect(JSON.parse(seen[3]!.init.body as string)).toEqual({ username: 'nina', action: 'decline' });
        expect(JSON.parse(seen[4]!.init.body as string)).toEqual({
            username: 'nina',
            expected: { id: 21, state: 'pending', direction: 'incoming' },
        });
        expect(JSON.parse(seen[5]!.init.body as string)).toEqual({ username: 'nina' });
        expect(headersOf(seen[0]!).get('X-XSRF-TOKEN')).toBeNull();
        for (const call of seen.slice(1)) expect(headersOf(call).get('X-XSRF-TOKEN')).toBe('tok');
    });

    it("reads a code's trip from the account-free route, thinned, with the code as one path segment", async () => {
        const { fetcher, seen } = scripted(json({ trip: {}, track: {} }));
        await createAccountApi({ fetch: fetcher, token: () => null }).shared('Code/../1', 2000);

        expect(seen[0]!.url).toBe('/api/shared/Code%2F..%2F1?max_points=2000');
        expect(seen[0]!.init.method).toBe('GET');
    });

    it('sends no cookie with a code\'s read ("No token, no cookie": a signed-in visitor reads what anyone does), and the rest of the account\'s own routes do', async () => {
        const { fetcher, seen } = scripted(json({ trip: {}, track: {} }));
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        await api.shared('Code1', 2000);
        await api.trip('abc', 2000);

        expect(seen[0]!.init.credentials).toBe('omit');
        expect(seen[1]!.init.credentials).toBe('same-origin');
    });

    it('asks who is signed in', async () => {
        const { fetcher, seen } = scripted(json({ user: { id: 7 } }));
        const reply = await createAccountApi({ fetch: fetcher, token: () => null }).me();
        expect(seen[0]!.url).toBe('/account/me');
        expect(reply.status).toBe(200);
    });
});

describe('the answers', () => {
    it('takes a lost network for a status of 0, and an answer that is not JSON for no body', async () => {
        const { fetcher } = scripted(new TypeError('Failed to fetch'), new Response('<html>', { status: 502 }));
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        expect(await api.me()).toEqual({ status: 0 });
        expect(await api.me()).toEqual({ status: 502 });
    });

    it('reads Retry-After in seconds', async () => {
        const { fetcher } = scripted(json({ message: 'account.error.throttled' }, 429, { 'Retry-After': '42' }));
        expect(await createAccountApi({ fetch: fetcher, token: () => null }).me()).toEqual({
            status: 429,
            body: { message: 'account.error.throttled' },
            retryAfter: 42,
        });
    });

    it('does not read a Retry-After that is not a number', async () => {
        const { fetcher } = scripted(json({}, 429, { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' }));
        expect((await createAccountApi({ fetch: fetcher, token: () => null }).me()).retryAfter).toBeUndefined();
    });
});

describe('a request that never answers (the account question must not hang for good)', () => {
    afterEach(() => vi.useRealTimers());

    /** A fetch that answers nothing and gives up, as a browser's does, when its signal is aborted. */
    function stalled() {
        const signals: Array<AbortSignal | null | undefined> = [];
        const fetcher = ((_url: string, init: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
                signals.push(init.signal);
                init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            })) as unknown as typeof fetch;
        return { fetcher, signals };
    }

    it('bounds all three share writes on the map', async () => {
        vi.useFakeTimers();
        const { fetcher, signals } = stalled();
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        const pending = Promise.all([
            api.makeShare('trip', { kind: 'all_friends', hide_ends_m: 500, gpx: false }),
            api.changeShare('trip', 'share', { hide_ends_m: 500, gpx: false }),
            api.withdrawShare('trip', 'share'),
        ]);
        await vi.advanceTimersByTimeAsync(ME_TIMEOUT_MS);
        expect(signals.map((signal) => signal?.aborted)).toEqual([true, true, true]);
        expect(await pending).toEqual([{ status: 0 }, { status: 0 }, { status: 0 }]);
    });
    it.each(['1000', 'NaN', 'Infinity', '1e7', '-9', '500.5', '9007199254740991', ''])(
        'applies only canonical share durations to preview and account reads (%s)',
        async (duration) => {
            const { readPreviewTrip } = await import('../../resources/js/mark/read');
            vi.useFakeTimers();
            const start = Date.now();
            localStorage.setItem('turlink-account', '1');
            localStorage.setItem('turlink-account-id', '7');
            const ctl = {
                state: { account: { kind: 'account', me: { user: { id: 7 } } } },
                refused: vi.fn(),
            } as unknown as Parameters<typeof readPreviewTrip>[0];
            vi.stubGlobal('fetch', async () => {
                vi.setSystemTime(start + 300);
                return Response.json({ trip: {} }, { headers: { 'X-Share-Remaining-Ms': duration } });
            });
            try {
                const until = duration === '1000' ? start + 1000 : 0;
                expect((await readPreviewTrip(ctl, 'trip')).shareUntil).toBe(until);
                vi.setSystemTime(start);
                expect((await createAccountApi({ token: () => null }).trip('trip')).shareUntil).toBe(until);
            } finally {
                localStorage.clear();
                vi.unstubAllGlobals();
            }
        },
    );
    it('bounds both picker reads on the map even without a standalone viewer', async () => {
        vi.useFakeTimers();
        const { fetcher, signals } = stalled();
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        const pending = Promise.all([api.shares('synthetic'), api.friends()]);
        await vi.advanceTimersByTimeAsync(ME_TIMEOUT_MS);
        expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
        expect(await pending).toEqual([{ status: 0 }, { status: 0 }]);
    });
    const walk = '11111111-1111-4111-8111-111111111111';
    type Client = ReturnType<typeof createAccountApi>;
    it.each<[string, number, (api: Client) => Promise<unknown>]>([
        ['put', 15, (api) => api.put(walk, { started_at_ms: 1, activity: 'walking', utc_offset_s: 0 })],
        ['points', 15, (api) => api.points(walk, [])],
        ['end', 15, (api) => api.end(walk, { ended_at_ms: 2, lang: 'nb' })],
        ['deletePoints', 15, (api) => api.deletePoints(walk, '1-2')],
        ['deleteTrip', 15, (api) => api.deleteTrip(walk)],
        ['rename', 15, (api) => api.rename(walk, 'Synthetic')],
        ['blocks', 15, (api) => api.blocks()],
        ['activity', 15, (api) => api.activity()],
        ['logout', 15, (api) => api.logout(7)],
        ['saveMapChoices', 15, (api) => api.saveMapChoices({ paths: true })],
        ['list', 60, (api) => api.list({})],
        ['seqTrack', 60, (api) => api.seqTrack(walk)],
        ['trip', 60, (api) => api.trip(walk)],
        ['lines', 60, (api) => api.lines({ bbox: '1,2,3,4' })],
        ['heat', 60, (api) => api.heat({ bbox: '1,2,3,4', z: 12, friends: false })],
        ['shared', 60, (api) => api.shared('synthetic', 100)],
    ])('gives up on a stalled %s after %i seconds, as a lost network', async (_name, seconds, ask) => {
        vi.useFakeTimers();
        const { fetcher, signals } = stalled();
        const settled = vi.fn();
        void ask(createAccountApi({ fetch: fetcher, token: () => null })).then(settled);
        await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
        expect(signals[0]?.aborted).toBe(false);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledExactlyOnceWith({ status: 0 });
        expect(vi.getTimerCount()).toBe(0);
    });

    /** Headers that arrive, and a body that stops half way until the request is aborted. */
    const halfAnswered = (status: number, headers: Record<string, string> = {}) =>
        (async (_url: string, init: RequestInit) =>
            new Response(
                new ReadableStream({
                    start(body) {
                        body.enqueue(new TextEncoder().encode('{"trip":{"next'));
                        init.signal?.addEventListener('abort', () => body.error(new DOMException('', 'AbortError')));
                    },
                }),
                { status, headers },
            )) as unknown as typeof fetch;

    it.each([
        [200, { status: 0 }],
        [201, { status: 0 }],
        [409, { status: 0 }],
        // The headers say all there is to a throttle: forgetting it would send again too soon.
        [429, { status: 429, retryAfter: 90 }],
    ])('a %i whose body never comes is a lost reply, unless its headers settle it', async (status, expected) => {
        vi.useFakeTimers();
        const headers = status === 429 ? { 'Retry-After': '90' } : undefined;
        const api = createAccountApi({ fetch: halfAnswered(status, headers), token: () => null });
        const settled = vi.fn();
        void api.put(walk, { started_at_ms: 1, activity: 'walking', utc_offset_s: 0 }).then(settled);
        await vi.advanceTimersByTimeAsync(15_000);
        expect(settled).toHaveBeenCalledExactlyOnceWith(expected);
    });

    it('gives up on `/account/me` after its own timeout, and calls it a lost network so that the next ask can go out', async () => {
        vi.useFakeTimers();
        const { fetcher, signals } = stalled();
        const asked = createAccountApi({ fetch: fetcher, token: () => null }).me();
        expect(signals).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(ME_TIMEOUT_MS - 1);
        expect(signals[0]!.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(await asked).toEqual({ status: 0 });
    });

    // A press waits for the read that settles it, and every press behind it too; the finder's own read is a list's.
    it.each([
        ['the read that settles a press', true, ME_TIMEOUT_MS],
        ['the list of favourites', false, 60_000],
    ])('gives up on %s after its own limit', async (_, brief, limit) => {
        vi.useFakeTimers();
        const { fetcher, signals } = stalled();
        const asked = createAccountApi({ fetch: fetcher, token: () => null }).favourites('GET', undefined, brief);

        await vi.advanceTimersByTimeAsync(limit - 1);
        expect(signals[0]!.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(await asked).toEqual({ status: 0 });
    });

    it('does not cut an answer that comes in time, and leaves no timer running behind it', async () => {
        vi.useFakeTimers();
        const { fetcher } = scripted(json({ user: { id: 7 } }));
        const reply = await createAccountApi({ fetch: fetcher, token: () => null }).me();

        expect(reply.status).toBe(200);
        expect(vi.getTimerCount()).toBe(0);
    });
});

describe('the CSRF token (a write needs it, or Sec-Fetch-Site: same-origin)', () => {
    it('sends the token from the cookie on a write and not on a read', async () => {
        const { fetcher, seen } = scripted();
        const api = createAccountApi({ fetch: fetcher, token: () => 'tok en' });
        await api.me();
        await api.end('abc', { ended_at_ms: 1, lang: 'nb' });

        expect(headersOf(seen[0]!).get('X-XSRF-TOKEN')).toBeNull();
        expect(headersOf(seen[1]!).get('X-XSRF-TOKEN')).toBe('tok en');
    });

    it('sends no token header when there is no cookie: the browser’s Sec-Fetch-Site is enough', async () => {
        const { fetcher, seen } = scripted();
        await createAccountApi({ fetch: fetcher, token: () => null }).end('abc', { ended_at_ms: 1, lang: 'nb' });
        expect(headersOf(seen[0]!).has('X-XSRF-TOKEN')).toBe(false);
    });

    it('stops a queued GPS or consent retry when a zone edit wins the token refresh', async () => {
        for (const action of ['points', 'request', 'replace', 'lease'] as const) {
            const { fetcher, seen } = scripted(
                json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }),
                json({ user: { id: 7 } }),
            );
            const api = createAccountApi({ fetch: fetcher, token: () => 'old' });
            const permitted = vi.fn(async () => false);
            const proof = { live_secret: 'private-device-proof', live_revision: 'previous', live_epoch: 1 };
            const reply =
                action === 'points'
                    ? await api.points('walk', [{ seq: 0, lat: 60, lon: 10, t: 10 }], proof, permitted)
                    : await api.live!('walk', action, proof, permitted);
            expect(reply.status).toBe(0);
            expect(reply.retryCancelled).toBe(true);
            expect(permitted).toHaveBeenCalledOnce();
            expect(seen).toHaveLength(2);
            expect(seen[0]!.url).not.toContain(proof.live_secret);
            expect(seen[1]!.url).toBe('/account/me');
        }
    });

    it.each(['check', 'transaction', 'network'])('distinguishes a failed %s during GPS retry', async (failure) => {
        const { fetcher, seen } = scripted(
            json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }),
            json({ user: { id: 7 } }),
            new Error('offline'),
        );
        const api = createAccountApi({ fetch: fetcher });
        const gate = Object.assign(
            async () => {
                if (failure === 'check') throw new Error('unavailable');
                return true;
            },
            failure === 'transaction'
                ? {
                      submit: async () => {
                          throw new Error('aborted');
                      },
                  }
                : {},
        );
        const reply = await api.points('walk', [{ seq: 0, lat: 60, lon: 10, t: 10 }], undefined, gate);
        expect(reply.status).toBe(0);
        expect(reply.retryCancelled).toBe(failure === 'network' ? undefined : true);
        expect(seen).toHaveLength(failure === 'network' ? 3 : 2);
    });

    it('withholds the typed name and finish time when Never wins CSRF recovery', async () => {
        const { fetcher, seen } = scripted(
            json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }),
            json({ user: { id: 7 } }),
        );
        const api = createAccountApi({ fetch: fetcher });
        const sent = await api.end('walk', { ended_at_ms: 123, lang: 'nb', name: 'Synthetic' }, async () => false);
        expect(seen.map((request) => request.init.method)).toEqual(['PATCH', 'GET']);
        expect(sent).toMatchObject({ status: 0, retryCancelled: true });
    });

    it('cannot switch the guarded account while waiting for the retry gate', async () => {
        const { fetcher, seen } = scripted(
            json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }),
            json({ user: { id: 7 } }),
            json({}),
        );
        let generation = 1;
        const api = createAccountApi({
            fetch: fetcher,
            observe: () => {
                const captured = generation;
                return {
                    id: 7,
                    current: () => captured === generation,
                    finish: vi.fn(),
                    refused: vi.fn(),
                    mismatch: vi.fn(),
                };
            },
        });
        const result = await api.points('walk', [], undefined, async () => {
            generation++;
            return true;
        });
        expect(result.status).toBe(0);
        expect(seen).toHaveLength(2);
    });

    it('mends a token mismatch once: reads /account/me for a fresh token, and sends the write again', async () => {
        let token = 'old';
        const { fetcher, seen } = scripted(
            json({ message: 'csrf' }, 403, { 'X-CSRF-Error': 'token-mismatch' }),
            json({ user: {} }),
            json({ trip: {} }),
        );
        const api = createAccountApi({
            fetch: ((url: string, init: RequestInit) => {
                if (url === '/account/me') token = 'new';
                return fetcher(url, init);
            }) as typeof fetch,
            token: () => token,
        });
        const reply = await api.end('abc', { ended_at_ms: 1, lang: 'nb' });

        expect(reply.status).toBe(200);
        expect(seen.map(({ url }) => url)).toEqual(['/account/trips/abc', '/account/me', '/account/trips/abc']);
        expect(headersOf(seen[2]!).get('X-XSRF-TOKEN')).toBe('new');
    });

    it('does not try again a second time, and leaves other 403s alone', async () => {
        const mismatch = () => json({}, 403, { 'X-CSRF-Error': 'token-mismatch' });
        const { fetcher, seen } = scripted(mismatch(), json({}), mismatch());
        expect(
            (await createAccountApi({ fetch: fetcher, token: () => 'x' }).end('a', { ended_at_ms: 1, lang: 'nb' }))
                .status,
        ).toBe(403);
        expect(seen).toHaveLength(3);

        const other = scripted(json({ message: 'api.error.forbidden' }, 403));
        await createAccountApi({ fetch: other.fetcher, token: () => 'x' }).end('a', { ended_at_ms: 1, lang: 'nb' });
        expect(other.seen).toHaveLength(1);
    });
});

describe('logging out', () => {
    it('posts to /logout without following the redirect, and calls an opaque redirect a success', async () => {
        const seen: Seen[] = [];
        const redirect = {
            type: 'opaqueredirect',
            status: 0,
            ok: false,
            headers: new Headers(),
        } as unknown as Response;
        const api = createAccountApi({
            fetch: (async (url: string, init: RequestInit) => {
                seen.push({ url, init });
                return redirect;
            }) as unknown as typeof fetch,
            token: () => 'tok',
        });
        const reply = await api.logout();

        expect(reply.status).toBe(204);
        expect(seen[0]!.url).toBe('/logout');
        expect(seen[0]!.init.method).toBe('POST');
        expect(seen[0]!.init.redirect).toBe('manual');
        expect(headersOf(seen[0]!).get('X-XSRF-TOKEN')).toBe('tok');
    });

    it('pins a map logout to its initiating viewer and passes a cookie mismatch back', async () => {
        const { fetcher, seen } = scripted(json({}, 412, { 'X-Account-Mismatch': '1' }));
        const api = createAccountApi({ fetch: fetcher, token: () => null });
        expect((await api.logout(7)).status).toBe(412);
        expect(headersOf(seen[0]!).get('X-Expected-Account')).toBe('7');
    });

    it('calls an Inertia 409 location a success, and a network failure a failure', async () => {
        const location = scripted(new Response('', { status: 409, headers: { 'X-Inertia-Location': '/' } }));
        expect((await createAccountApi({ fetch: location.fetcher, token: () => null }).logout()).status).toBe(204);

        const lost = scripted(new TypeError('x'));
        expect((await createAccountApi({ fetch: lost.fetcher, token: () => null }).logout()).status).toBe(0);
    });
});

describe('a DEV map write cannot borrow a new viewer’s CSRF refresh', () => {
    afterEach(() => localStorage.clear());
    for (const scenario of [
        'same viewer',
        'unconfirmed',
        'before refresh',
        'before resend',
        'different viewer',
        'missing viewer',
        '404',
        '204',
    ]) {
        it('binds the discard retry to the original account and generation: ' + scenario, async () => {
            const { observeSession } = await import('../../resources/js/record/observer');
            localStorage.setItem('turlink-account', '1');
            localStorage.setItem('turlink-account-id', '7');
            const ctl = {
                state: { account: { kind: 'account', me: { user: { id: 7 } } } },
                refused: vi.fn(),
                accountMismatch: vi.fn(),
            } as unknown as Parameters<typeof observeSession>[0];
            const sent: string[] = [];
            const guards: (string | null)[] = [];
            const api = createAccountApi({
                observe: () => (scenario === 'unconfirmed' ? undefined : observeSession(ctl)),
                fetch: async (url, init) => {
                    guards.push(new Headers(init?.headers).get('X-Expected-Account'));
                    sent.push(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
                    if (sent.length === 1) {
                        if (scenario === 'before refresh') localStorage.setItem('turlink-account-generation', '1');
                        return json({}, 403, { 'X-CSRF-Error': 'token-mismatch' });
                    }
                    if (sent.length === 2) {
                        if (scenario === 'before resend') localStorage.setItem('turlink-account-generation', '1');
                        if (scenario === '404' || scenario === '204')
                            return new Response(null, { status: Number(scenario) });
                        if (scenario === 'missing viewer') return json({});
                        return json({ user: { id: scenario === 'different viewer' ? 8 : 7 } });
                    }
                    return new Response(null, { status: 204 });
                },
            });
            const reply = await api.deleteTrip('discard');
            const retry = scenario === 'same viewer';
            expect(reply.status).toBe(retry ? 204 : 0);
            expect(guards).toEqual(sent.map(() => '7'));
            expect(sent).toEqual(
                scenario === 'unconfirmed'
                    ? []
                    : [
                          '/account/trips/discard',
                          ...(['unconfirmed', 'before refresh'].includes(scenario) ? [] : ['/account/me']),
                          ...(retry ? ['/account/trips/discard'] : []),
                      ],
            );
        });
    }
});

describe('requests bound to the Friends viewer', () => {
    const mismatch = () => json({}, 403, { 'X-CSRF-Error': 'token-mismatch' });
    function view(...replies: Response[]) {
        const { fetcher, seen } = scripted(...replies);
        const viewer = { id: 7, current: vi.fn(() => true), refused: vi.fn(async () => {}), mismatch: vi.fn() };
        return { viewer, seen, api: createAccountApi({ viewer, fetch: fetcher }) };
    }

    it('guards initial dispatch, drops a stale answer and skips CSRF work after a generation change', async () => {
        for (const response of [json({ friendship: { id: 3 } }, 201), mismatch()]) {
            const { api, viewer, seen } = view(response);
            const pending = api.ask('nina');
            viewer.current.mockReturnValue(false);
            expect(await pending).toEqual({ status: 0 });
            expect(await api.ask('nina')).toEqual({ status: 0 });
            expect(seen).toHaveLength(1);
        }
    });

    it('keeps the rendered account on both lists, the write, the refresh and its one retry', async () => {
        const { api, seen } = view(json({}), json({}), mismatch(), json({ user: { id: 7 } }), json({}, 201));
        await api.friends();
        await api.blocks();
        expect((await api.ask('nina')).status).toBe(201);
        expect(seen.map(({ url }) => url)).toEqual([
            '/account/friends',
            '/account/blocks',
            '/account/friends',
            '/account/me',
            '/account/friends',
        ]);
        expect(seen.every((request) => headersOf(request).get('X-Expected-Account') === '7')).toBe(true);
    });

    it('retires a mismatched view and never retries as the replacement account', async () => {
        for (const response of [json({}, 412), json({ user: { id: 8 } })]) {
            const { api, seen, viewer } = view(mismatch(), response);
            expect(await api.ask('nina')).toEqual({ status: 0 });
            expect(viewer.mismatch).toHaveBeenCalledOnce();
            expect(seen).toHaveLength(2);
        }
    });

    it('delivers the one deleted-account refusal even from CSRF recovery', async () => {
        const { api, seen, viewer } = view(mismatch(), json({ message: 'api.error.account_deleted' }, 401));
        expect((await api.ask('nina')).status).toBe(401);
        expect(viewer.refused).toHaveBeenCalledExactlyOnceWith('api.error.account_deleted');
        expect(seen).toHaveLength(2);
    });
});

it('distinguishes a write refused for its viewer from a change to the observed row', async () => {
    const { fetcher } = scripted(json({}, 412), json({}, 412, { 'X-Account-Mismatch': '1' }));
    const viewer = { id: 7, current: () => true, refused: vi.fn(), mismatch: vi.fn() };
    const api = createAccountApi({ fetch: fetcher, viewer });
    expect((await api.ask('peer')).status).toBe(412);
    expect(viewer.mismatch).not.toHaveBeenCalled();
    expect((await api.ask('peer')).status).toBe(0);
    expect(viewer.mismatch).toHaveBeenCalledOnce();
});

it('asks for deletion evidence on map discovery and keeps an unobserved upload from erasing another owner', async () => {
    const { fetcher, seen } = scripted(json({ user: { id: 8 } }), json({ message: 'api.error.account_deleted' }, 401));
    const api = createAccountApi({ deletionOwner: () => 7, fetch: fetcher });
    expect((await api.me()).body?.user).toEqual({ id: 8 });
    expect((await api.deleteTrip('discard')).status).toBe(0);
    for (const request of seen) {
        expect(headersOf(request).get('X-Deletion-Owner')).toBe('7');
        expect(headersOf(request).get('X-Expected-Account')).toBeNull();
    }
});

it('retires a confirmed map session when the server refuses a guarded upload under a replacement cookie', async () => {
    const { observeSession } = await import('../../resources/js/record/observer');
    localStorage.setItem('turlink-account', '1');
    localStorage.setItem('turlink-account-id', '7');
    const ctl = {
        state: { account: { kind: 'account', me: { user: { id: 7 } } } },
        refused: vi.fn(),
        accountMismatch: vi.fn(),
    };
    try {
        const { fetcher, seen } = scripted(json({ user: { id: 7 } }), json({}, 412, { 'X-Account-Mismatch': '1' }));
        const api = createAccountApi({
            observe: () => observeSession(ctl as unknown as Parameters<typeof observeSession>[0]),
            fetch: fetcher,
        });
        // The share sheet reads /me through the confirmed map client. Only initial discovery may find a different viewer.
        expect((await api.me()).status).toBe(200);
        expect(headersOf(seen[0]!).get('X-Expected-Account')).toBe('7');
        expect(await api.put('walk', { started_at_ms: 123, activity: 'walking', utc_offset_s: 0 })).toEqual({
            status: 0,
        });
        expect(headersOf(seen[1]!).get('X-Expected-Account')).toBe('7');
        expect(ctl.accountMismatch).toHaveBeenCalledOnce();
        expect(seen).toHaveLength(2);
    } finally {
        localStorage.clear();
    }
});

it('delivers a current ordinary map expiry once before any caller can treat it as a trip refusal', async () => {
    const { observeSession } = await import('../../resources/js/record/observer');
    localStorage.setItem('turlink-account', '1');
    localStorage.setItem('turlink-account-id', '7');
    const ctl = { state: { account: { kind: 'account', me: { user: { id: 7 } } } }, refused: vi.fn(async () => {}) };
    try {
        const { fetcher } = scripted(json({ message: 'api.error.unauthenticated' }, 401));
        const api = createAccountApi({
            fetch: fetcher,
            observe: () => observeSession(ctl as unknown as Parameters<typeof observeSession>[0]),
        });
        const reply = await api.lines({ bbox: '0,0,1,1' });
        expect(ctl.refused).toHaveBeenCalledExactlyOnceWith('api.error.unauthenticated', 7, 0);
        expect(reply.status).toBe(0);
    } finally {
        localStorage.clear();
    }
});

it.each([{}, { user: {} }, { user: { id: '8' } }, { user: { id: null } }])(
    'treats an invalid Friends viewer as a failed read %j',
    async (body) => {
        const { fetcher } = scripted(json(body));
        const viewer = { id: 7, current: () => true, mismatch: vi.fn(), refused: vi.fn() };
        const answer = await createAccountApi({ viewer, fetch: fetcher }).me();
        expect(viewer.mismatch).not.toHaveBeenCalled();
        expect(answer.status).toBe(0);
    },
);

it('preserves throttling from a CSRF recovery without retrying or suspending unrelated reads on a lookup cooldown', async () => {
    const refusal = (limit: string) =>
        json({ message: 'account.error.throttled' }, 429, { 'Retry-After': '800', 'X-RateLimit-Limit': limit });
    const { fetcher, seen } = scripted(
        refusal('20'),
        json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }),
        refusal('120'),
    );
    const viewer = { id: 7, current: () => true, refused: vi.fn(), mismatch: vi.fn() };
    const client = createAccountApi({ viewer, fetch: fetcher });
    const waits: number[] = [];
    const observe = (event: Event) => {
        if ((event as CustomEvent).detail?.wait) waits.push((event as CustomEvent).detail.wait);
    };
    window.addEventListener('turlink:check-updates', observe);
    try {
        await client.ask('anna');
        expect.soft(waits).toEqual([]);
        expect(await client.ask('anna')).toMatchObject({
            status: 429,
            retryAfter: 800,
            body: { message: 'account.error.throttled' },
        });
        expect(waits).toEqual([800]);
        expect(seen).toHaveLength(3);
    } finally {
        clearAccountUpdates(7);
        window.removeEventListener('turlink:check-updates', observe);
    }
});

it('keeps only the points route deadline from a stale GPS reply', async () => {
    let current = true;
    const viewer = { id: 7, current: () => current, refused: vi.fn(), mismatch: vi.fn() };
    const api = createAccountApi({
        viewer,
        fetch: async () => {
            current = false;
            return json({ private: 'ignored' }, 429, { 'Retry-After': '90', 'X-RateLimit-Limit': '60' });
        },
    });
    expect(await api.points('walk', [])).toEqual({ status: 429, routeLimited: true, retryAfter: 90 });
});

it('distinguishes friend lookup and GPS cooldowns from a general account throttle for live requests', async () => {
    const refusal = (limit: string) => json({}, 429, { 'Retry-After': '800', 'X-RateLimit-Limit': limit });
    const { fetcher } = scripted(
        refusal('20'),
        refusal('120'),
        refusal('60'),
        refusal('120'),
        refusal('60'),
        refusal('30'),
    );
    const api = createAccountApi({ fetch: fetcher });
    expect((await api.live!('walk', 'request', {})).routeLimited).toBe(true);
    expect((await api.live!('walk', 'request', {})).routeLimited).toBeUndefined();
    expect((await api.points('walk', [])).routeLimited).toBe(true);
    expect((await api.points('walk', [])).routeLimited).toBeUndefined();
    expect(
        (await api.put('walk', { started_at_ms: 1, activity: 'walking', utc_offset_s: 0, live_secret: 'test' }))
            .routeLimited,
    ).toBe(true);
    expect((await api.deletePoints('walk', '0-1', true)).routeLimited).toBe(true);
});

it('conceals the same viewer on 401 headers before a slow response body or concurrent deletion drains', async () => {
    const { observeSession } = await import('../../resources/js/record/observer');
    localStorage.setItem('turlink-account', '1');
    localStorage.setItem('turlink-account-id', '7');
    const denySession = vi.fn();
    const ctl = {
        state: { account: { kind: 'account', me: { user: { id: 7 } } }, live: { denySession } },
        trips: { concealShared: vi.fn() },
        refused: vi.fn(async () => {}),
    };
    try {
        let release!: () => void;
        const late = new Promise<void>((done) => (release = done));
        const refusal = json({ message: 'api.error.unauthenticated' }, 401);
        const text = refusal.text.bind(refusal);
        refusal.text = async () => {
            await late;
            return text();
        };
        let deleted!: (value: Response) => void;
        const pending = new Promise<Response>((done) => (deleted = done));
        let first = true;
        const api = createAccountApi({
            fetch: async () => {
                if (first) {
                    first = false;
                    return pending;
                }
                return refusal;
            },
            observe: () => observeSession(ctl as unknown as Parameters<typeof observeSession>[0]),
        });
        const other = api.me(),
            waiting = api.liveWalks();
        await vi.waitFor(() => expect(denySession).toHaveBeenCalledOnce());
        expect(ctl.trips.concealShared).toHaveBeenCalledOnce();
        expect(ctl.refused).not.toHaveBeenCalled();
        release();
        await Promise.resolve();
        deleted(json({ message: 'api.error.account_deleted' }, 401));
        await Promise.all([other, waiting]);
        expect(ctl.refused).toHaveBeenCalledExactlyOnceWith('api.error.account_deleted', 7, 0);
    } finally {
        localStorage.clear();
    }
});

it('returns live detail denial headers without reading a stalled error body', async () => {
    const response = json({}, 404);
    const body = vi.spyOn(response, 'text').mockImplementation(() => new Promise(() => {}));
    const api = createAccountApi({ fetch: async () => response });
    const result = vi.fn();
    void api.liveWalk('walk').then(result);
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith({ status: 404 }), { timeout: 150 });
    expect(body).not.toHaveBeenCalled();
});

it('drains a refused map request after its body outlives the request deadline', async () => {
    const { observeSession } = await import('../../resources/js/record/observer');
    localStorage.setItem('turlink-account', '1');
    localStorage.setItem('turlink-account-id', '7');
    vi.useFakeTimers();
    try {
        const ctl = {
            state: { account: { kind: 'account', me: { user: { id: 7 } } }, live: { denySession: vi.fn() } },
            refused: vi.fn(async () => {}),
        };
        const reply = json({}, 401);
        reply.text = async () => new Promise(() => {});
        const api = createAccountApi({
            fetch: async () => reply,
            observe: () => observeSession(ctl as unknown as Parameters<typeof observeSession>[0]),
        });
        void api.liveWalks();
        await vi.advanceTimersByTimeAsync(15001);
        expect(ctl.state.live.denySession).toHaveBeenCalledOnce();
        expect(ctl.refused).toHaveBeenCalledOnce();
    } finally {
        localStorage.clear();
        vi.useRealTimers();
    }
});

it.each([false, true])('guards live GPS at the last HTTP dispatch including a CSRF resend (%s)', async (resend) => {
    const key = 'turlink-wait-7';
    const viewer = { id: 7, current: () => true, refused: vi.fn(), mismatch: vi.fn() };
    const { fetcher, seen } = scripted(
        json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }),
        json({ user: { id: 7 } }),
        json({}),
    );
    const hold = () => localStorage.setItem(key, String(Date.now() + 15000));
    const api = createAccountApi({ fetch: fetcher, viewer });
    try {
        if (!resend) hold();
        const reply = await api.points(
            'walk',
            [{ seq: 0, lat: 60, lon: 10, t: 10 }],
            { live_secret: 'proof', live_revision: 'r', live_epoch: 1 },
            async () => {
                hold();
                return true;
            },
        );
        expect(reply).toMatchObject({ status: 429, retryCancelled: true });
        expect(seen).toHaveLength(resend ? 2 : 0);
    } finally {
        clearAccountUpdates(viewer.id);
    }
});

it('checks a parallel account wait before the next activity page and queued refresh', async () => {
    const viewer = { id: 7, current: () => true, refused: vi.fn(), mismatch: vi.fn() };
    const { fetcher, seen } = scripted(json({ items: [] }), json({ items: [] }), json({ items: [] }));
    const api = createAccountApi({ fetch: fetcher, viewer });
    try {
        expect((await api.activity()).status).toBe(200);
        localStorage.setItem('turlink-wait-7', String(Date.now() + 15000));
        expect((await api.friends()).status).toBe(429);
        expect((await api.blocks()).status).toBe(429);
        expect((await api.sharedTrips()).status).toBe(429);
        expect((await api.activity(7)).status).toBe(429);
        expect((await api.activity()).status).toBe(429);
        expect(seen).toHaveLength(1);
    } finally {
        clearAccountUpdates(viewer.id);
    }
});

it.each([false, true])('respects the account deadline on Friends writes (CSRF resend %s)', async (resend) => {
    const viewer = { id: 7, current: () => true, refused: vi.fn(), mismatch: vi.fn() };
    const pair = { id: 3, username: 'mari', name: 'Mari', direction: 'incoming', state: 'pending' } as const;
    const { fetcher, seen } = scripted(json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }), json({ user: { id: 7 } }));
    const hold = () => localStorage.setItem('turlink-wait-7', String(Date.now() + 30000));
    const api = createAccountApi({
        viewer,
        fetch: async (...args) => {
            const response = await fetcher(...args);
            if (seen.length === 2) hold();
            return response;
        },
    });
    try {
        if (!resend) hold();
        expect(await api.accept(pair)).toMatchObject({ status: 429, body: { message: 'account.error.throttled' } });
        expect((await api.ask(pair.username)).status).toBe(429);
        expect((await api.endFriendship(pair)).status).toBe(429);
        expect((await api.block(pair)).status).toBe(429);
        expect((await api.unblock(pair)).status).toBe(429);
        expect((await api.readActivity(7)).status).toBe(429);
        expect(seen).toHaveLength(resend ? 2 : 0);
    } finally {
        clearAccountUpdates(viewer.id);
    }
});

it.each(['cooldown', 'retired', 'active'])('rechecks socket authorization after the CSRF read (%s)', async (stage) => {
    const viewer = { id: 7, current: () => true, refused: vi.fn(), mismatch: vi.fn() };
    const { fetcher, seen } = scripted(json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }), json({ user: { id: 7 } }));
    let eligible = true;
    const api = createAccountApi({
        viewer,
        fetch: async (...args) => {
            const response = await fetcher(...args);
            if (seen.length === 2) {
                if (stage === 'cooldown') localStorage.setItem('turlink-wait-7', String(Date.now() + 30000));
                if (stage === 'retired') eligible = false;
            }
            return response;
        },
    });
    try {
        const reply = await api.authorize('private-updates', '1.2', () => eligible);
        expect(reply.status).toBe(stage === 'active' ? 200 : stage === 'cooldown' ? 429 : 0);
        expect(seen.map((r) => r.url)).toEqual([
            '/account/updates/auth',
            '/account/me',
            ...(stage === 'active' ? ['/account/updates/auth'] : []),
        ]);
    } finally {
        clearAccountUpdates(viewer.id);
    }
});

it('rechecks an account wait before each recorder write, including the CSRF read', async () => {
    const viewer = { id: 7, current: () => true, refused: vi.fn(), mismatch: vi.fn() };
    const { fetcher, seen } = scripted(json({}, 403, { 'X-CSRF-Error': 'token-mismatch' }), json({ user: { id: 7 } }));
    const api = createAccountApi({
        viewer,
        fetch: async (...args) => {
            const response = await fetcher(...args);
            localStorage.setItem('turlink-wait-7', String(Date.now() + 30000));
            return response;
        },
    });
    try {
        const result = await api.points('walk', [{ seq: 0, lat: 60, lon: 10, t: 10 }], undefined, async () => true);
        expect(result).toMatchObject({ status: 429, retryCancelled: true });
        expect(seen.map((r) => r.url)).toEqual(['/account/trips/walk/points']);
        expect((await api.put('walk', { started_at_ms: 1, activity: 'walking', utc_offset_s: 0 })).status).toBe(429);
        expect((await api.end('walk', { ended_at_ms: 2, lang: 'en' })).status).toBe(429);
        expect((await api.deletePoints('walk', '1-2')).status).toBe(429);
        expect((await api.deleteTrip('walk')).status).toBe(429);
        expect(seen).toHaveLength(1);
    } finally {
        clearAccountUpdates(7);
    }
});
