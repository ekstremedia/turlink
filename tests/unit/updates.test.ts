// Drive the subscriber's clocks and delayed replies without introducing a network dependency.
import { reactive, watch } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { accountGeneration, rememberAccount, rememberAccountId, rememberedAccountId } from '../../resources/js/account';
import { watchRequests } from '../../resources/js/account/friend-requests';
import type { Controller } from '../../resources/js/record/controller';
import type { Reply } from '../../resources/js/record/sync';
import { createAccountApi } from '../../resources/js/record/api';
import { listen, watchMap } from '../../resources/js/record/updates';
import { onRouteDecided } from '../../resources/js/routes/decided';
import { createTrips } from '../../resources/js/trips/model';
import type { TripsDeps } from '../../resources/js/trips/types';
import { createLiveFriends } from '../../resources/js/trips/live-friends';
import {
    loadUpdates,
    accountBudget,
    accountDeadline,
    clearAccountUpdates,
} from '../../resources/js/record/update-retry';

const channel = 'private-updates.' + '1'.repeat(64);
const connected = 'pusher:connection_established';
const subscribed = 'pusher_internal:subscription_succeeded';
const streams: Stream[] = [];
class Stream {
    constructor() {
        streams.push(this);
    }
    send = vi.fn();
    close = vi.fn();
    onclose = () => {};
    onmessage = async (_event: { data: string }) => {};
    emit(event: string, scope = channel) {
        return this.onmessage({ data: JSON.stringify({ event, channel: scope, data: '{"socket_id":"1.2"}' }) });
    }
}
const api = () => ({
    updates: vi.fn(async () => ({ status: 200, body: { channel } })),
    authorize: vi.fn(async () => ({ status: 200, body: { auth: 'synthetic' } })),
});
let stop: () => void;
beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', Stream);
});
afterEach(() => {
    stop?.();
    rememberAccount(false);
    localStorage.removeItem('turlink-refresh-7');
    clearAccountUpdates(7);
    streams.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('coalesces invalidations during a read and rejects the superseded response', async () => {
    const applied: number[] = [];
    const reads: (() => void)[] = [];
    stop = listen(
        api(),
        () => true,
        async (fresh) => {
            const index = reads.length;
            await new Promise<void>((done) => reads.push(done));
            if (fresh()) applied.push(index);
        },
    );
    await vi.advanceTimersByTimeAsync(0);
    const socket = streams[0]!;
    await socket.emit(connected);
    await socket.emit('changed');
    expect(reads).toHaveLength(0);
    await socket.emit(subscribed);
    await socket.emit('changed', 'private-other');
    await socket.emit('changed');
    await socket.emit('changed');
    expect(reads).toHaveLength(1);
    reads[0]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(applied).toEqual([]);
    reads[1]!();
    await vi.advanceTimersByTimeAsync(0);
    expect(applied).toEqual([1]);
    await socket.emit('pusher:ping');
    expect(socket.send).toHaveBeenLastCalledWith('{"event":"pusher:pong"}');
});

it('a late subscription grant cannot attach to another viewer or an abandoned socket', async () => {
    const client = api();
    let current = true;
    let release!: () => void;
    client.authorize.mockImplementationOnce(async () => {
        await new Promise<void>((done) => (release = done));
        return { status: 200, body: { auth: 'late' } };
    });
    stop = listen(client, () => current, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const first = streams[0]!;
    const pending = first.emit(connected);
    await vi.advanceTimersByTimeAsync(0);
    expect(client.authorize).toHaveBeenCalledOnce();
    current = false;
    release();
    await pending;
    expect(first.send).not.toHaveBeenCalled();
    first.onclose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(streams).toHaveLength(1);
});

it('backs off on disconnect, keeps only one current subscriber and stops during page suspension', async () => {
    const refresh = vi.fn();
    stop = listen(api(), () => true, refresh);
    await vi.advanceTimersByTimeAsync(0);
    const first = streams[0]!;
    first.onclose();
    await vi.advanceTimersByTimeAsync(249);
    expect(streams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(251);
    expect(streams).toHaveLength(2);
    await first.emit(subscribed);
    expect(refresh).not.toHaveBeenCalled();
    await streams[1]!.emit(subscribed);
    expect(refresh).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('pagehide'));
    expect(streams[1]!.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(streams).toHaveLength(2);
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(0);
    expect(streams).toHaveLength(3);
});

describe('the open route', () => {
    const own = 'private-routes.';
    const sent = (socket: Stream) => socket.send.mock.calls.map(([frame]) => JSON.parse(frame));
    async function joined(open: { route?: string }, reconcile = vi.fn(async () => {})) {
        const client = api();
        stop = listen(client, () => true, reconcile, { route: () => open.route });
        await vi.advanceTimersByTimeAsync(0);
        const socket = streams[0]!;
        await socket.emit(connected);
        await socket.emit(subscribed);
        await vi.advanceTimersByTimeAsync(0);
        return { client, socket, reconcile };
    }
    const heard = vi.fn();
    let quiet: () => void;
    beforeEach(() => {
        heard.mockReset();
        quiet = onRouteDecided(heard);
    });
    afterEach(() => quiet());

    it('has a channel of its own on the same socket, which follows the route on show and reads nothing else', async () => {
        const open = reactive<{ route?: string }>({ route: 'one' });
        const { client, socket, reconcile } = await joined(open);
        expect(client.authorize).toHaveBeenLastCalledWith(own + 'one', '1.2', expect.any(Function));
        expect(sent(socket).at(-1)).toEqual({
            event: 'pusher:subscribe',
            data: { channel: own + 'one', auth: 'synthetic' },
        });
        const reads = reconcile.mock.calls.length;
        // What was decided while it joined is not lost.
        await socket.emit(subscribed, own + 'one');
        await socket.emit('changed', own + 'one');
        expect(heard.mock.calls).toEqual([[{ id: 'one' }], [{ id: 'one' }]]);
        expect(reconcile).toHaveBeenCalledTimes(reads);

        open.route = 'two';
        await vi.advanceTimersByTimeAsync(0);
        expect(
            sent(socket)
                .slice(-2)
                .map(({ event, data }) => [event, data.channel]),
        ).toEqual([
            ['pusher:unsubscribe', own + 'one'],
            ['pusher:subscribe', own + 'two'],
        ]);
        await socket.emit('changed', own + 'one');
        expect(heard).toHaveBeenCalledTimes(2);
        open.route = undefined;
        await vi.advanceTimersByTimeAsync(0);
        expect(sent(socket).at(-1)).toEqual({ event: 'pusher:unsubscribe', data: { channel: own + 'two' } });
        expect(streams).toHaveLength(1);
    });

    it('costs nothing but its own hints where the site allows one channel only', async () => {
        const { client, socket, reconcile } = await joined({ route: 'one' });
        await socket.emit('pusher:subscription_error', own + 'one');
        await socket.emit('changed');
        await vi.advanceTimersByTimeAsync(0);
        expect(socket.close).not.toHaveBeenCalled();
        expect(reconcile).toHaveBeenCalledTimes(2);
        // The account's own channel and the refused one: it is not asked for at every hint.
        expect(client.authorize).toHaveBeenCalledTimes(2);
    });

    it('is told of a decision that came in the background once somebody looks', async () => {
        const { socket } = await joined({ route: 'one' });
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        try {
            await socket.emit('changed', own + 'one');
            await socket.emit('changed', own + 'one');
            expect(heard).not.toHaveBeenCalled();
        } finally {
            hidden.mockRestore();
        }
        document.dispatchEvent(new Event('visibilitychange'));
        expect(heard).toHaveBeenCalledExactlyOnceWith({ id: 'one' });
    });
});

it('a disabled server gets one discovery and no socket, list polling or visibility reads', async () => {
    const updates = vi.fn(async () => ({ status: 204 }));
    const refresh = vi.fn();
    stop = listen({ updates, authorize: vi.fn() }, () => true, refresh);
    await vi.advanceTimersByTimeAsync(0);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(updates).toHaveBeenCalledOnce();
    expect(streams).toHaveLength(0);
    expect(refresh).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledOnce();
    expect(updates).toHaveBeenCalledOnce();
});

it('checks a remembered session on return and replaces its obsolete channel once', async () => {
    const client = api();
    const next = 'private-updates.' + '2'.repeat(64);
    stop = listen(client, () => true, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    const initial = streams[0]!;
    await initial.emit(subscribed);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.updates).toHaveBeenCalledTimes(2);
    expect(streams).toHaveLength(1);
    client.updates.mockResolvedValue({ status: 200, body: { channel: next } });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(initial.close).toHaveBeenCalledOnce();
    expect(streams).toHaveLength(2);
    await streams[1]!.emit(connected);
    expect(client.authorize).toHaveBeenCalledWith(next, '1.2', expect.any(Function));
});

it.each([
    // The shared allowance has 24 places at once: discovery and the grant take two, and what is spent elsewhere the rest.
    ['the account read', 22, ['/account/updates', '/account/updates/auth']],
    ['the resend', 21, ['/account/updates', '/account/updates/auth', '/account/me']],
    ['nothing', 20, ['/account/updates', '/account/updates/auth', '/account/me', '/account/updates/auth']],
])('a grant recovered from a stale token takes a place for every request: with %s refused', async (_, spent, sent) => {
    const calls: string[] = [];
    const fetcher = (async (url: string) => {
        calls.push(url);
        if (url === '/account/updates') return Response.json({ channel });
        if (url === '/account/me') return Response.json({ user: { id: 7 } });
        return calls.filter((one) => one === url).length === 1
            ? Response.json({}, { status: 403, headers: { 'X-CSRF-Error': 'token-mismatch' } })
            : Response.json({ auth: 'synthetic' });
    }) as unknown as typeof fetch;
    const viewer = { id: 7, current: () => true, refused: vi.fn(), mismatch: vi.fn() };
    const client = createAccountApi({ fetch: fetcher, viewer });
    stop = listen(client, () => true, vi.fn(), { viewer: 7 });
    await vi.advanceTimersByTimeAsync(0);
    await accountBudget(7)(spent);
    const socket = streams[0]!;
    await socket.emit(connected);
    expect(calls).toEqual(sent);
    const granted = sent.length === 4;
    expect(socket.send).toHaveBeenCalledTimes(granted ? 1 : 0);
    expect(socket.close).toHaveBeenCalledTimes(granted ? 0 : 1);
    if (granted) return expect(await accountBudget(7)(1)).toBe(Date.now() + 800);
    // The new socket waits its turn for discovery and grant, and is let in once places are free again.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(streams).toHaveLength(2);
    await streams[1]!.emit(connected);
    expect(streams[1]!.send).toHaveBeenCalledOnce();
});

function mapWithClosedPanel(me: () => Promise<Response>) {
    rememberAccount(true);
    rememberAccountId(7);
    const account = { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 1 } } };
    const ctl = { state: { account }, refused: vi.fn() } as unknown as Controller;
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => (url === '/account/updates' ? Response.json({ channel }) : me())),
    );
    stop = watchMap(ctl);
    return account.me;
}

const counts = (shared_trips = 0) => Response.json({ user: { id: 7 }, badges: { friend_requests: 1, shared_trips } });

it('refreshes only the visible profile’s request count without a socket and stops on leaving', async () => {
    rememberAccount(true);
    rememberAccountId(7);
    const show = vi.fn();
    const read = vi.fn(async (url: string) =>
        url === '/account/updates' ? new Response(null, { status: 204 }) : counts(),
    );
    vi.stubGlobal('fetch', read);
    stop = watchRequests(7, accountGeneration(), show);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(show).toHaveBeenCalledWith(1);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
        await vi.advanceTimersByTimeAsync(60_000);
        expect(show).toHaveBeenCalledOnce();
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(show).toHaveBeenCalledTimes(2);
        stop();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(read.mock.calls.map(([url]) => url)).toEqual(['/account/updates', '/account/me', '/account/me']);
    } finally {
        hidden.mockRestore();
    }
});

it('a finder acknowledgement during an unread map count does not lose the only incoming hint', async () => {
    let release!: () => void;
    const read = vi
        .fn(async () => counts())
        .mockImplementationOnce(async () => {
            await new Promise<void>((resolve) => (release = resolve));
            return counts(1);
        });
    const me = mapWithClosedPanel(read);
    await vi.advanceTimersByTimeAsync(0);
    await streams[0]!.emit(subscribed);
    me.badges = { friend_requests: 0, shared_trips: 0 };
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    expect(me.badges).toEqual({ friend_requests: 1, shared_trips: 0 });
});

it('retries a failed map read after Retry-After, then stops until the next recovery', async () => {
    const read = vi.fn(async () => new Response(null, { status: 429, headers: { 'Retry-After': '5' } }));
    const me = mapWithClosedPanel(read);
    await vi.advanceTimersByTimeAsync(0);
    await streams[0]!.emit(subscribed);
    await vi.advanceTimersByTimeAsync(4999);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30000);
    expect(read).toHaveBeenCalledTimes(3);
    read.mockResolvedValue(counts());
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(me.badges.friend_requests).toBe(1);
});

it('retries a failed lazy import and never starts a superseded viewer', async () => {
    const start = vi.fn();
    const load = vi.fn(async () => 'loaded').mockRejectedValueOnce(new Error('offline'));
    stop = loadUpdates(() => true, load, start);
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledWith('loaded');
    expect(load).toHaveBeenCalledTimes(2);
    let current = true;
    load.mockRejectedValueOnce(new Error('offline'));
    stop();
    stop = loadUpdates(() => current, load, start);
    current = false;
    await vi.advanceTimersByTimeAsync(10000);
    expect(start).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledTimes(3);
});

it('waits out a throttled scope recovery before making any more reads', async () => {
    const client = api();
    const updates = vi.fn<() => Promise<Reply>>(client.updates);
    const refresh = vi.fn();
    stop = listen({ ...client, updates }, () => true, refresh);
    await vi.advanceTimersByTimeAsync(0);
    await streams[0]!.emit(subscribed);
    updates.mockResolvedValueOnce({ status: 429, retryAfter: 7 });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(5999);
    expect(refresh).toHaveBeenCalledOnce();
    expect(updates).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await streams[1]!.emit(subscribed);
    expect(refresh).toHaveBeenCalledTimes(2);
});

it('one cooldown coalesces repeated hints, visibility and scope checks behind a throttled count', async () => {
    const read = vi
        .fn(async () => counts())
        .mockImplementationOnce(
            async () =>
                new Response(null, {
                    status: 429,
                    headers: { 'Retry-After': '5', 'X-Update-Scope': channel.slice(-24) },
                }),
        );
    const me = mapWithClosedPanel(read);
    await vi.advanceTimersByTimeAsync(0);
    const socket = streams[0]!;
    await socket.emit(subscribed);
    await vi.advanceTimersByTimeAsync(200);
    await socket.emit('changed');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await socket.emit('changed');
    await vi.advanceTimersByTimeAsync(4799);
    expect(read).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(2); // Initial discovery and the refused count only.
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(4); // One new discovery and one count after the deadline.
    expect(me.badges.friend_requests).toBe(1);
    await vi.advanceTimersByTimeAsync(20000);
    expect(read).toHaveBeenCalledTimes(2);
});

it('starts one fresh import burst after exhaustion and disposes all recovery listeners', async () => {
    const load = vi.fn(async () => 'loaded').mockRejectedValue(new Error('offline'));
    const close = vi.fn();
    const start = vi.fn(() => close);
    stop = loadUpdates(() => true, load, start);
    await vi.advanceTimersByTimeAsync(30000);
    expect(load).toHaveBeenCalledTimes(3);
    window.dispatchEvent(new Event('turlink:check-updates'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(30000);
    expect(load).toHaveBeenCalledTimes(6);
    load.mockResolvedValue('loaded');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledOnce();
    stop();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(10000);
    expect(load).toHaveBeenCalledTimes(7);
    expect(close).toHaveBeenCalledOnce();
});

it('rechecks a later account cooldown before a previously scheduled passive retry', async () => {
    const read = vi.fn(async () => counts()).mockResolvedValueOnce(new Response(null, { status: 503 }));
    mapWithClosedPanel(read);
    await vi.advanceTimersByTimeAsync(0);
    await streams[0]!.emit(subscribed);
    await vi.advanceTimersByTimeAsync(100);
    window.dispatchEvent(new CustomEvent('turlink:check-updates', { detail: { wait: 8 } }));
    await vi.advanceTimersByTimeAsync(7999);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
});

it('paces the entire open-panel reconciliation for staggered walkers while concealing every hint immediately', async () => {
    const batch = vi.fn(async () => {});
    const signal = vi.fn();
    stop = listen(api(), () => true, batch, { signal, cost: () => 7 });
    await vi.advanceTimersByTimeAsync(0);
    const socket = streams[0]!;
    await socket.emit(connected);
    await socket.emit(subscribed);
    await socket.emit('changed');
    expect(batch).toHaveBeenCalledTimes(2);
    for (let i = 0; i < 120; i++) {
        await vi.advanceTimersByTimeAsync(500);
        await socket.emit('changed');
    }
    expect(signal).toHaveBeenCalledTimes(122);
    expect(batch.mock.calls.length * 7).toBeLessThanOrEqual(99);
    const before = batch.mock.calls.length;
    await vi.advanceTimersByTimeAsync(7000);
    expect(batch.mock.calls.length).toBe(before + 1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(batch.mock.calls.length).toBe(before + 1);
});

it('reserves account capacity with two moving walkers and an expanded Friends panel', async () => {
    rememberAccount(true);
    rememberAccountId(7);
    let version = 1;
    // One reading of the clock: a fix later than `server_ms`, or a lease over 30 s from it, is refused.
    const walk = (id: number, at = Date.now()) => ({
        name: 'Synthetic',
        username: 'synthetic',
        epoch: 1,
        friendship_id: id,
        uuid: '00000000-1111-2222-3333-00000000000' + id,
        source: 'ffffffff-1111-2222-3333-00000000000' + id,
        projection_version: version,
        server_ms: at,
        valid_until_ms: at + 30000,
        position: { lon: 7, lat: 60, t: at },
    });
    const calls: string[] = [];
    const read = async (url: string) => {
        calls.push(url);
        if (url === '/account/updates') return Response.json({ channel });
        if (url === '/account/live') return Response.json({ walks: [walk(1), walk(2)] });
        if (url.startsWith('/account/live/')) {
            const asked = walk(url.includes(walk(1).uuid) ? 1 : 2);
            return Response.json({ ...asked, reset: true, replace_last: false, chunks: [] });
        }
        if (url === '/account/me') return counts();
        return Response.json({});
    };
    vi.stubGlobal('fetch', read);
    const ctl = {
        state: {
            account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
            recorder: { phase: 'idle' },
            panel: 'none',
            trips: [],
        },
        trips: { state: { finder: 'idle' }, refreshShared: async () => {}, concealShared: vi.fn() },
        releaseFollow: vi.fn(),
        refused: vi.fn(),
        friendsReadCost: () => 4,
        refreshFriends: async () => {
            await Promise.all(
                ['friends', 'blocks', 'activity', 'activity?before=20'].map((path) => read('/account/' + path)),
            );
        },
    } as unknown as Controller;
    stop = watchMap(ctl, createLiveFriends);
    const live = ctl.state.live!;
    watch(
        () => live.state.camera,
        (trail) => {
            if (trail) live.fitted(trail);
        },
        { flush: 'sync' },
    );
    await live.renderer(async () => {});
    await vi.advanceTimersByTimeAsync(0);
    const socket = streams[0]!;
    await socket.emit(subscribed);
    await vi.advanceTimersByTimeAsync(0);
    // Discovery previews the first visible walk with one read of its trail (`docs/map-screen.md`). Nobody asked for more.
    const preview = calls.filter((url) => url.startsWith('/account/live/'));
    expect(preview).toEqual(['/account/live/' + walk(1).uuid]);
    expect(await ctl.state.live!.show({ source: walk(2).source, grant: walk(2) })).toBe(true);
    for (let i = 0; i < 120; i++) {
        version++;
        await socket.emit('changed');
        await vi.advanceTimersByTimeAsync(500);
    }
    expect(calls.length).toBeLessThanOrEqual(105);
    expect(calls.filter((url) => url.startsWith('/account/live/')).length).toBeGreaterThan(8);
    expect(calls.filter((url) => url.includes(walk(1).uuid))).toEqual(preview);
    await vi.advanceTimersByTimeAsync(6000);
    expect(ctl.state.live!.state.trail?.walk.source).toBe(walk(2).source);
    expect(ctl.state.live!.state.trail?.walk.projection_version).toBe(version);
});

describe('friends on the map where the server has no socket (a public site answers 204)', () => {
    /** The map of a signed-in person, and a server that answers `reply` (or `live`) at once. */
    async function watching({ walking = true, late = false, socket = false } = {}) {
        rememberAccount(true);
        rememberAccountId(7);
        const calls: string[] = [];
        const refreshShared = vi.fn(async () => {});
        const site = { walking, socket, live: undefined as undefined | (() => Promise<Response>), shared: 0 };
        const at = Date.now();
        const walk = () => ({
            name: 'Synthetic',
            username: 'synthetic',
            epoch: 1,
            friendship_id: 1,
            uuid: '00000000-1111-2222-3333-000000000001',
            source: 'ffffffff-1111-2222-3333-000000000001',
            projection_version: 1 + Math.floor((Date.now() - at) / 5000),
            server_ms: Date.now(),
            valid_until_ms: Date.now() + 30000,
            position: { lon: 7, lat: 60, t: Date.now() },
        });
        vi.stubGlobal('fetch', async (url: string) => {
            calls.push(url);
            if (url === '/account/updates')
                return site.socket ? Response.json({ channel }) : new Response(null, { status: 204 });
            if (url === '/account/live' && site.live) return site.live();
            if (url === '/account/live') return Response.json({ walks: site.walking ? [walk()] : [] });
            if (url.startsWith('/account/live/'))
                return Response.json({ ...walk(), reset: true, replace_last: false, chunks: [] });
            return counts(site.shared);
        });
        const ctl = reactive({
            state: {
                account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
                recorder: { phase: 'idle' },
                panel: 'none',
                trips: [],
            },
            trips: { state: { finder: 'idle' }, refreshShared, concealShared: vi.fn() },
            releaseFollow: vi.fn(),
            refused: vi.fn(),
        }) as unknown as Controller;
        // The page loads the module on its own, so the server's 204 can come first.
        stop = late
            ? watchMap(ctl, undefined, async () => {
                  await new Promise((done) => setTimeout(done, 500));
                  return { createLiveFriends };
              })
            : watchMap(ctl, createLiveFriends);
        await vi.advanceTimersByTimeAsync(1000);
        const live = ctl.state.live!;
        const lists = () => calls.filter((url) => url === '/account/live').length;
        const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
        return { ctl, live, calls, site, lists, pass, walk, refreshShared };
    }
    function show(state: 'hidden' | 'visible') {
        Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
        Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
    }
    afterEach(() => {
        Reflect.deleteProperty(document, 'visibilityState');
        Reflect.deleteProperty(document, 'hidden');
    });

    it.each([false, true])('stay and move for as long as they walk (the module came late: %s)', async (late) => {
        const { live, lists, pass } = await watching({ late });
        expect(live.state.walks).toHaveLength(1);
        for (let i = 0; i < 12; i++) {
            const seen = live.state.walks[0]!.position!.t;
            await pass(10);
            expect(live.state.walks).toHaveLength(1);
            expect(live.state.walks[0]!.position!.t).toBeGreaterThan(seen);
            // It works as it should, so nothing says otherwise.
            expect(live.state.disconnected).toBe(false);
        }
        expect(lists()).toBe(13);
        expect(streams).toHaveLength(0);
    });

    it('come when they start to share, also long after the map was opened', async () => {
        const { live, site, pass } = await watching({ walking: false });
        await pass(300);
        expect(live.state.walks).toEqual([]);
        site.walking = true;
        await pass(10);
        expect(live.state.walks).toHaveLength(1);
        site.walking = false;
        await pass(10);
        expect(live.state.walks).toEqual([]);
    });

    it('are asked for at once when the server has closed its socket since', async () => {
        const { live, site, lists, pass } = await watching({ socket: true });
        await streams[0]!.emit(subscribed);
        await pass(1);
        expect(live.state.walks).toHaveLength(1);
        expect(live.state.polled).toBe(false);
        site.socket = false;
        window.dispatchEvent(new Event('online'));
        await pass(1);
        expect(live.state.polled).toBe(true);
        expect(live.state.walks).toHaveLength(1);
        expect(live.state.disconnected).toBe(false);
        const before = lists();
        await pass(60);
        expect(lists() - before).toBe(6);
        expect(live.state.walks).toHaveLength(1);
    });

    it('are not asked for at this pace where there is a socket, nor after it was lost', async () => {
        const { live, lists, pass } = await watching({ socket: true });
        await streams[0]!.emit(subscribed);
        await pass(1);
        const before = lists();
        await pass(15);
        expect(lists()).toBe(before);
        streams[0]!.onclose();
        await pass(1);
        expect(live.state.disconnected).toBe(true);
        expect(live.state.walks).toEqual([]);
        await pass(15);
        expect(lists()).toBe(before);
    });

    it('are not asked for while the tab is hidden, and are back with it', async () => {
        const { live, lists, pass } = await watching();
        show('hidden');
        const before = lists();
        await pass(120);
        expect(lists()).toBe(before);
        expect(live.state.walks).toEqual([]);
        show('visible');
        await pass(1);
        expect(live.state.walks).toHaveLength(1);
        await pass(60);
        expect(live.state.walks).toHaveLength(1);
    });

    it('are not asked for while the person records or is offline, and are back afterwards', async () => {
        const { ctl, live, lists, pass } = await watching();
        ctl.state.recorder.phase = 'recording';
        await pass(1);
        const before = lists();
        await pass(60);
        expect(lists()).toBe(before);
        expect(live.state.walks).toEqual([]);
        ctl.state.recorder.phase = 'idle';
        await pass(1);
        expect(live.state.walks).toHaveLength(1);

        const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        window.dispatchEvent(new Event('offline'));
        const offline = lists();
        await pass(60);
        expect(lists()).toBe(offline);
        online.mockReturnValue(true);
        window.dispatchEvent(new Event('online'));
        await pass(1);
        online.mockRestore();
        expect(live.state.walks).toHaveLength(1);
    });

    const lost = () => Promise.reject(new TypeError('network'));
    const down = async () => new Response(null, { status: 503 });

    it.each([
        ['lost answer', lost],
        ['5xx', down],
    ])('are asked for again 1 and 2 seconds after a %s, and stay on the map meanwhile', async (_, answer) => {
        const { live, site, lists, pass } = await watching();
        const asked = async () => {
            const already = lists();
            while (lists() === already) await pass(1);
            expect(live.state.walks).toHaveLength(1);
        };
        await pass(5);
        site.live = answer;
        await asked();
        const before = lists();
        site.live = undefined;
        await pass(1);
        expect(lists()).toBe(before + 1);
        expect(live.state.walks).toHaveLength(1);
        expect(live.state.disconnected).toBe(false);

        // The count starts over after a good answer.
        site.live = answer;
        await asked();
        const again = lists();
        await pass(1);
        expect(lists()).toBe(again + 1);
        expect(live.state.walks).toHaveLength(1);
        site.live = undefined;
        await pass(2);
        expect(lists()).toBe(again + 2);
        expect(live.state.walks).toHaveLength(1);
    });

    it.each([
        ['lost answers', lost],
        ['a 5xx', down],
        ['an answer that is no list', async () => Response.json({})],
    ])('leave the map after %s, at an even pace, and come back when the server does', async (_, answer) => {
        const { live, site, lists, pass } = await watching();
        site.live = answer;
        await pass(30);
        expect(live.state.walks).toEqual([]);
        expect(live.state.disconnected).toBe(true);
        const before = lists();
        await pass(300);
        expect(lists() - before).toBeLessThanOrEqual(31);
        expect(lists() - before).toBeGreaterThanOrEqual(29);
        site.live = undefined;
        await pass(10);
        expect(live.state.walks).toHaveLength(1);
        expect(live.state.disconnected).toBe(false);
    });

    it('wait as long as the server asks, and no longer', async () => {
        const { live, site, lists, pass } = await watching();
        site.live = async () => new Response(null, { status: 429, headers: { 'Retry-After': '45' } });
        while (live.state.walks.length) await pass(1);
        site.live = undefined;
        const before = lists();
        await pass(43);
        expect(lists()).toBe(before);
        await pass(3);
        expect(live.state.walks).toHaveLength(1);
    });

    it('are read one answer at a time on a slow connection', async () => {
        const { live, site, lists, pass, walk } = await watching();
        let waiting = 0;
        let most = 0;
        const before = lists();
        site.live = async () => {
            most = Math.max(most, ++waiting);
            const walks = [walk()];
            await new Promise((done) => setTimeout(done, 12_000));
            waiting--;
            return Response.json({ walks });
        };
        for (let i = 0; i < 120; i++) {
            await pass(1);
            expect(live.state.walks).toHaveLength(1);
        }
        expect(most).toBe(1);
        expect(lists() - before).toBeGreaterThanOrEqual(8);
    });

    it.each(['signed out', 'another account', 'the map is left'])('are not asked for any more: %s', async (why) => {
        const { ctl, live, site, lists, pass } = await watching();
        if (why === 'signed out') {
            site.live = async () => Response.json({ message: 'api.error.unauthenticated' }, { status: 401 });
            await pass(11);
        } else if (why === 'another account') ctl.state.account = { kind: 'guest', owner: 'guest' } as never;
        else stop();
        await pass(1);
        const before = lists();
        await pass(120);
        expect(lists()).toBe(before);
        expect(live.state.walks).toEqual([]);
    });

    it('leave no timer behind when the map is left while an answer is on its way', async () => {
        const { site, lists, pass } = await watching();
        let answer!: (response: Response) => void;
        site.live = () => new Promise((resolve) => (answer = resolve));
        await pass(10);
        const before = lists();
        stop();
        answer(Response.json({ walks: [] }));
        await pass(30);
        expect(lists()).toBe(before);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('come with one read of the counts after a long wait that the server asked for, and none when the map is left', async () => {
        const { calls, pass } = await watching();
        const me = () => calls.filter((url) => url === '/account/me').length;
        const before = me();
        const wait = (seconds: number) =>
            window.dispatchEvent(new CustomEvent('turlink:check-updates', { detail: { wait: seconds } }));
        wait(290);
        await pass(280);
        expect(me()).toBe(before);
        await pass(15);
        expect(me()).toBe(before + 1);

        wait(290);
        await pass(120);
        stop();
        await pass(600);
        expect(me()).toBe(before + 1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('come with new friend requests and shared trips: the counts are read once a minute while the map is seen', async () => {
        const { ctl, calls, site, pass, refreshShared } = await watching();
        const me = () => calls.filter((url) => url === '/account/me').length;
        const badges = () => (ctl.state.account as { me: { badges: { shared_trips: number } } }).me.badges;
        const before = me();
        site.shared = 2;
        await pass(60);
        expect(me()).toBe(before + 1);
        expect(badges()).toEqual({ friend_requests: 1, shared_trips: 2 });

        // Not for a tab that nobody sees, but at once when it is seen again.
        show('hidden');
        site.shared = 3;
        await pass(180);
        expect(me()).toBe(before + 1);
        show('visible');
        await pass(1);
        expect(me()).toBe(before + 2);
        expect(badges().shared_trips).toBe(3);
        show('hidden');
        show('visible');
        await pass(1);
        expect(me()).toBe(before + 2);

        // A walk in progress asks for nothing but its own, and keeps the route that is followed.
        ctl.state.recorder.phase = 'recording';
        await pass(180);
        expect(me()).toBe(before + 2);
        expect(refreshShared).not.toHaveBeenCalled();
    });
});

it.each(['current', 'wrong viewer', 'failed', 'invalid counts'])(
    'the recording Follow uses only this batch’s authorized account revision (%s)',
    async (result) => {
        rememberAccount(true);
        rememberAccountId(7);
        const revision = 'a'.repeat(64);
        const seen: string[] = [];
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
            if (url === '/account/updates') return Response.json({ channel });
            expect(url).toBe('/account/me');
            seen.push(new Headers(init.headers).get('X-Shared-Revision') ?? '');
            return Response.json(
                {
                    user: { id: result === 'wrong viewer' ? 8 : 7 },
                    badges: result === 'invalid counts' ? null : { friend_requests: 0, shared_trips: 0 },
                },
                { status: result === 'failed' ? 503 : 200, headers: { 'X-Shared-Revision': revision } },
            );
        });
        const verified: (string | undefined)[] = [];
        const ctl = {
            state: {
                account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
                recorder: { phase: 'recording' },
            },
            trips: {
                state: { finder: 'ready' },
                checkingSharedFollow: () => true,
                refreshShared: async (_fresh: () => boolean, proof?: Promise<string | undefined>) => {
                    verified.push(await proof);
                },
                concealShared: vi.fn(),
            },
            refused: vi.fn(),
            accountMismatch: vi.fn(),
        } as unknown as Controller;
        stop = watchMap(ctl);
        await vi.advanceTimersByTimeAsync(0);
        await streams[0]!.emit(subscribed);
        await vi.advanceTimersByTimeAsync(0);
        expect(seen).toEqual(['1']);
        expect(verified).toEqual([result === 'current' ? revision : undefined]);
    },
);

// Exercise the same trip-model generation for a socket read and an independent Friends refresh.
function sharedFinder(sharedTrips: () => Promise<Reply>, walking = () => false) {
    const trips = createTrips({
        signedIn: () => true,
        sharedViewer: () => {
            const generation = accountGeneration();
            return () => generation === accountGeneration() && rememberedAccountId() === 7;
        },
        walking,
        settings: () => ({}),
        position: () => null,
        wantPosition: () => {},
        t: (key: string) => key,
        device: { trips: () => [] },
        core: async () => ({
            distance: () => 100,
            smoothHeights: () => null,
            follow: () => ({ lengthM: 100, fix: () => null, live: () => true, stop: () => {} }),
        }),
        api: {
            sharedTrips,
            trip: async () => ({
                status: 200,
                body: {
                    trip: sharedList().body.trips[0],
                    track: { lon: [10, 10], lat: [60, 60.001], ele: [1, 2], starts: [] },
                },
            }),
        },
    } as unknown as TripsDeps);
    trips.state.finder = 'ready';
    return trips;
}
const sharedList = () => ({
    status: 200,
    body: {
        trips: [
            {
                uuid: 'shared',
                name: 'Morning',
                started_at_ms: 1000,
                ended_at_ms: 2000,
                access: 'friend',
                owner: { name: 'Anna', username: 'anna' },
                gpx: true,
                cut: { start_m: 20, end_m: 20, empty: false },
                updated_at: 'T',
            },
        ],
    },
});

it.each(['loading Friends', 'badge pending', 'settled', 'replaced account'])(
    'socket loss finds the independent Friends check after its own check settled (%s)',
    async (phase) => {
        rememberAccount(true);
        rememberAccountId(7);
        vi.stubGlobal('fetch', async (url: string) =>
            url === '/account/updates' ? Response.json({ channel }) : counts(),
        );
        const revision = 'd'.repeat(64);
        let walking = false;
        const read = vi.fn(async () => ({ ...sharedList(), sharedRevision: revision }));
        const trips = sharedFinder(read, () => walking);
        const ctl = {
            state: {
                account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
            },
            trips,
            refused: vi.fn(),
        } as unknown as Controller;
        stop = watchMap(ctl);
        await vi.advanceTimersByTimeAsync(0);
        const socket = streams[0]!;
        await socket.emit(subscribed);
        await vi.advanceTimersByTimeAsync(0);
        expect(await trips.startFollow('shared')).toBe(true);
        walking = true;
        const follow = trips.state.follow;
        if (phase === 'replaced account') rememberAccountId(8);
        const viewer = () => true;
        trips.sharedHint(viewer);
        let release!: (value: string) => void;
        const proof = new Promise<string>((done) => (release = done));
        const pending = phase === 'loading Friends' ? undefined : trips.refreshShared(viewer, proof);
        if (phase === 'settled') {
            release(revision);
            await pending;
        }
        socket.onclose();
        if (phase === 'replaced account') stop();
        const expected = phase === 'settled' || phase === 'replaced account' ? follow : null;
        expect(trips.state.follow).toBe(expected);
        release(revision);
        await pending;
        expect(trips.state.follow).toBe(expected);
        expect(read).toHaveBeenCalledOnce();
    },
);

it.each(['lost', 'timeout', 'settled', 'new generation', 'new generation settled'])(
    'binds an independent idle Friends read to the outstanding viewer deadline (%s)',
    async (phase) => {
        rememberAccount(true);
        rememberAccountId(7);
        vi.stubGlobal('fetch', async (url: string) =>
            url === '/account/updates' ? Response.json({ channel }) : counts(),
        );
        const held: (() => void)[] = [];
        let waiting = false;
        const trips = sharedFinder(async () => {
            if (waiting) await new Promise<void>((done) => held.push(done));
            return sharedList();
        });
        const ctl = {
            state: {
                account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
            },
            trips,
            refused: vi.fn(),
        } as unknown as Controller;
        stop = watchMap(ctl);
        await vi.advanceTimersByTimeAsync(0);
        const first = streams[0]!;
        await first.emit(subscribed);
        await vi.advanceTimersByTimeAsync(0);
        expect(await trips.startFollow('shared')).toBe(true);
        const route = trips.state.follow;
        waiting = true;
        let manual: Promise<unknown> | undefined;
        if (phase.startsWith('new generation')) {
            await first.emit('changed');
            await vi.advanceTimersByTimeAsync(500);
            rememberAccount(false);
            rememberAccount(true);
            rememberAccountId(7);
            stop();
            stop = watchMap(ctl);
            await vi.advanceTimersByTimeAsync(0);
            await streams[1]!.emit(subscribed);
            await vi.advanceTimersByTimeAsync(0);
            expect(held).toHaveLength(2);
            held[0]!();
            first.onclose();
            if (phase.endsWith('settled')) held[1]!();
            await vi.advanceTimersByTimeAsync(1499);
            expect(trips.state.follow).toBe(route);
            await vi.advanceTimersByTimeAsync(1);
        } else {
            manual = trips.refreshShared(() => true);
            expect(held).toHaveLength(1);
            if (phase === 'settled') {
                held[0]!();
                await manual;
            }
            if (phase === 'timeout') await vi.advanceTimersByTimeAsync(2000);
            else first.onclose();
        }
        const expected = phase.endsWith('settled') ? route : null;
        expect(trips.state.follow).toBe(expected);
        for (const release of held) release();
        await manual;
        await vi.advanceTimersByTimeAsync(0);
        expect(trips.state.follow).toBe(expected);
        expect(trips.state.shared).toHaveLength(expected ? 1 : 0);
    },
);

it.each(['pending', 'settled', 'gap', 'gap settled', 'gap other account'])(
    'a delayed subscription inherits only an outstanding deadline (%s)',
    async (phase) => {
        rememberAccount(true);
        rememberAccountId(7);
        vi.stubGlobal('fetch', async (url: string) =>
            url === '/account/updates' ? Response.json({ channel }) : counts(),
        );
        let release!: () => void;
        const held = new Promise<void>((done) => (release = done));
        let waiting = false;
        const read = vi.fn(async () => {
            if (waiting) await held;
            return sharedList();
        });
        const trips = sharedFinder(read);
        const ctl = {
            state: {
                account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
            },
            trips,
            refused: vi.fn(),
        } as unknown as Controller;
        stop = watchMap(ctl);
        await vi.advanceTimersByTimeAsync(0);
        await streams[0]!.emit(subscribed);
        await vi.advanceTimersByTimeAsync(0);
        expect(await trips.startFollow('shared')).toBe(true);
        const route = trips.state.follow;
        waiting = !phase.endsWith('settled');
        await streams[0]!.emit('changed');
        await vi.advanceTimersByTimeAsync(500);
        rememberAccount(false);
        rememberAccount(true);
        const other = phase === 'gap other account';
        rememberAccountId(other ? 8 : 7);
        stop();
        if (phase.startsWith('gap')) {
            // The original timer fires while the replacement subscriber's module is still loading.
            await vi.advanceTimersByTimeAsync(1500);
            expect(trips.state.follow).toBe(route);
        }
        stop = watchMap(ctl);
        if (!phase.startsWith('gap')) {
            await vi.advanceTimersByTimeAsync(1499);
            expect(trips.state.follow).toBe(route);
            await vi.advanceTimersByTimeAsync(1);
        }
        const expected = waiting && !other ? null : route;
        expect(trips.state.follow).toBe(expected);
        release();
        await vi.advanceTimersByTimeAsync(501);
        expect(trips.state.follow).toBe(expected);
        expect(read).toHaveBeenCalledTimes(2);
    },
);

it.each(['manual', 'newer hint'])(
    'a completed manual check settles only an earlier socket invalidation (%s)',
    async (phase) => {
        rememberAccount(true);
        rememberAccountId(7);
        vi.stubGlobal('fetch', async (url: string) =>
            url === '/account/updates' ? Response.json({ channel }) : counts(),
        );
        const held: (() => void)[] = [];
        let pending = false;
        const trips = sharedFinder(async () => {
            if (pending) await new Promise<void>((done) => held.push(done));
            return sharedList();
        });
        const ctl = {
            state: {
                account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
            },
            trips,
            refused: vi.fn(),
        } as unknown as Controller;
        stop = watchMap(ctl);
        await vi.advanceTimersByTimeAsync(0);
        const socket = streams[0]!;
        await socket.emit(subscribed);
        await vi.advanceTimersByTimeAsync(0);
        expect(trips.state.shared).toHaveLength(1);
        pending = true;
        await socket.emit('changed');
        await vi.advanceTimersByTimeAsync(100);
        const manual = trips.refreshShared(() => true);
        expect(held).toHaveLength(2);
        if (phase === 'newer hint') await socket.emit('changed');
        held[1]!();
        await manual;
        await vi.advanceTimersByTimeAsync(1901);
        expect(trips.state.shared).toHaveLength(phase === 'manual' ? 1 : 0);
        held[0]!();
        await vi.advanceTimersByTimeAsync(0);
        expect(trips.state.shared).toHaveLength(phase === 'manual' ? 1 : 0);
    },
);

it.each(['superseded', 'queued', 'overlap', 'settled', 'replaced'])(
    'bounds the first unverified permission hint across sustained traffic (%s)',
    async (phase) => {
        rememberAccount(true);
        rememberAccountId(7);
        vi.stubGlobal('fetch', async (url: string) =>
            url === '/account/updates' ? Response.json({ channel }) : counts(),
        );
        const releases: Array<() => void> = [];
        let started = false;
        const trips = sharedFinder(async () => {
            if (!started || phase === 'settled') return sharedList();
            await new Promise<void>((resolve) => releases.push(resolve));
            return { status: 200, body: { trips: [] } };
        });
        const ctl = {
            state: {
                account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
                recorder: { phase: 'idle' },
            },
            trips,
            refused: vi.fn(),
        } as unknown as Controller;
        stop = watchMap(ctl);
        await vi.advanceTimersByTimeAsync(0);
        const socket = streams[0]!;
        await socket.emit(subscribed);
        await vi.advanceTimersByTimeAsync(0);
        started = true;
        if (phase === 'queued') accountDeadline(7, 10);
        await socket.emit('changed');
        if (phase === 'overlap') void trips.refreshShared(() => true);
        for (let n = 0; n < 3; n++) {
            await vi.advanceTimersByTimeAsync(500);
            await socket.emit('changed');
            releases.shift()?.();
        }
        await vi.advanceTimersByTimeAsync(499);
        expect(trips.state.shared).toHaveLength(1);
        if (phase === 'replaced') rememberAccountId(8);
        await vi.advanceTimersByTimeAsync(1);
        expect(trips.state.shared).toHaveLength(phase === 'settled' || phase === 'replaced' ? 1 : 0);
        if (phase === 'superseded') expect(releases).toHaveLength(1);
        releases.shift()?.();
        await vi.advanceTimersByTimeAsync(0);
    },
);

it.each(['held', 'queued', 'settled', 'visibility'])(
    'socket loss retires only outstanding shared checks (%s)',
    async (phase) => {
        rememberAccount(true);
        rememberAccountId(7);
        vi.stubGlobal('fetch', async (url: string) =>
            url === '/account/updates' ? Response.json({ channel }) : counts(),
        );
        let release!: () => void;
        const held = new Promise<void>((done) => (release = done));
        let checking = false;
        const read = vi.fn(async () => {
            if (checking) await held;
            return sharedList();
        });
        const trips = sharedFinder(read);
        const ctl = {
            state: {
                account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
                recorder: { phase: 'idle' },
            },
            trips,
            refused: vi.fn(),
        } as unknown as Controller;
        stop = watchMap(ctl);
        await vi.advanceTimersByTimeAsync(0);
        const socket = streams[0]!;
        await socket.emit(subscribed);
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledOnce();
        expect(trips.state.shared).toHaveLength(1);
        checking = true;
        if (phase === 'queued') accountDeadline(7, 10);
        if (phase === 'visibility') document.dispatchEvent(new Event('visibilitychange'));
        else await socket.emit('changed');
        if (phase === 'settled') release();
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(phase === 'queued' ? 1 : 2);
        socket.onclose();
        expect(trips.state.shared).toHaveLength(phase === 'settled' ? 1 : 0);
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(trips.state.shared).toHaveLength(phase === 'settled' ? 1 : 0);
    },
);

it('does not start another reconciliation after losing the socket during a held read', async () => {
    let release!: () => void;
    const batch = vi.fn(() => new Promise<void>((done) => (release = done)));
    stop = listen(api(), () => true, batch);
    await vi.advanceTimersByTimeAsync(0);
    const first = streams[0]!;
    await first.emit(subscribed);
    first.onclose();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(batch).toHaveBeenCalledOnce();
});

describe('hints of another account channel', () => {
    const other = (digit: string) => 'private-updates.' + digit.repeat(64);
    const hint = (channelName: string) =>
        window.dispatchEvent(
            new CustomEvent('turlink:check-updates', { detail: { scope: channelName.split('.')[1] } }),
        );
    async function joined() {
        const server = api();
        let here = true;
        stop = listen(
            server,
            () => here,
            async () => {},
        );
        await vi.advanceTimersByTimeAsync(0);
        await streams[0]!.emit(subscribed);
        server.updates.mockClear();
        return { server, leave: () => (here = false) };
    }

    it('are followed once, a moment after the first of them, however many come', async () => {
        const { server } = await joined();
        for (let i = 0; i < 6; i++) {
            hint(other(i % 2 ? '2' : '3'));
            await vi.advanceTimersByTimeAsync(40);
        }
        expect(server.updates).not.toHaveBeenCalled();
        // 250 ms after the first one: the others did not start the wait again.
        await vi.advanceTimersByTimeAsync(10);
        expect(server.updates).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(5000);
        expect(server.updates).toHaveBeenCalledOnce();
    });

    it('are not followed when the last one names the channel that is listened to', async () => {
        const { server } = await joined();
        hint(other('2'));
        hint(channel);
        await vi.advanceTimersByTimeAsync(5000);
        expect(server.updates).not.toHaveBeenCalled();
    });

    it.each(['the page is hidden', 'the account is gone', 'the page is left'])(
        'are not followed when %s before the moment is over',
        async (how) => {
            const { server, leave } = await joined();
            hint(other('2'));
            if (how === 'the account is gone') leave();
            if (how === 'the page is left') window.dispatchEvent(new Event('pagehide'));
            if (how === 'the page is hidden') {
                Object.defineProperty(document, 'hidden', { value: true, configurable: true });
            }
            try {
                await vi.advanceTimersByTimeAsync(5000);
                expect(server.updates).not.toHaveBeenCalled();
            } finally {
                Reflect.deleteProperty(document, 'hidden');
            }
        },
    );
});

it('shares passive capacity across two simultaneous surfaces and skips hidden reads', async () => {
    const batch = vi.fn(async () => {});
    const listenHere = () => listen(api(), () => true, batch, { cost: () => 7, viewer: 7 });
    const first = listenHere(),
        second = listenHere();
    stop = () => {
        first();
        second();
        Reflect.deleteProperty(document, 'hidden');
    };
    await vi.advanceTimersByTimeAsync(0);
    for (const stream of streams) await stream.emit(subscribed);
    expect(batch).toHaveBeenCalledTimes(2);
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    for (const stream of streams) await stream.emit('changed');
    expect(batch).toHaveBeenCalledTimes(2);
    Reflect.deleteProperty(document, 'hidden');
    for (let i = 0; i < 120; i++) {
        await streams[i % 2]!.emit('changed');
        await vi.advanceTimersByTimeAsync(500);
    }
    expect(batch.mock.calls.length * 7).toBeLessThanOrEqual(99);
    expect(batch.mock.calls.length).toBeGreaterThan(10);
});

it('shares the real HTTP allowance between staggered hints and short lease checks on another map', async () => {
    rememberAccount(true);
    rememberAccountId(7);
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
        calls.push(url);
        if (url === '/account/updates') return Response.json({ channel });
        if (url === '/account/updates/auth') return Response.json({ auth: 'authorized' });
        if (url === '/account/me')
            return calls.filter((path) => path === url).length % 4 === 1
                ? new Response(null, { status: 503 })
                : counts();
        return Response.json({
            walks: [
                {
                    username: 'walker',
                    name: 'Walker',
                    epoch: 1,
                    friendship_id: 1,
                    source: '11111111-1111-1111-1111-111111111111',
                    uuid: '22222222-2222-2222-2222-222222222222',
                    projection_version: 1,
                    position: { lon: 7, lat: 60, t: Date.now() },
                    server_ms: Date.now(),
                    valid_until_ms: Date.now() + 500,
                },
            ],
        });
    });
    const surface = () =>
        watchMap(
            {
                state: {
                    account: {
                        kind: 'account',
                        me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } },
                    },
                    panel: 'none',
                    recorder: { phase: 'idle' },
                    trips: [],
                },
                trips: { state: { finder: 'idle' }, refreshShared: async () => {}, concealShared: vi.fn() },
                refused: vi.fn(),
            } as unknown as Controller,
            createLiveFriends,
        );
    const close = surface(),
        peer = surface();
    stop = () => {
        close();
        peer();
    };
    await vi.advanceTimersByTimeAsync(0);
    for (const stream of streams) {
        await stream.emit(connected);
        await stream.emit(subscribed);
    }
    const subscribedStreams = new Set(streams);
    for (let n = 0; n < 120; n++) {
        if (n === 24 || n === 60) streams.at(-1)!.onclose();
        if (n % 15 === 7) document.dispatchEvent(new Event('visibilitychange'));
        for (const stream of streams) {
            if (subscribedStreams.has(stream)) continue;
            subscribedStreams.add(stream);
            void stream.emit(connected).then(() => stream.emit(subscribed));
        }
        if (n % 8 < 4) await streams[0]!.emit('changed');
        await vi.advanceTimersByTimeAsync(500);
    }
    // Every socket batch does a badge and list. Excess lists are unprompted renewal checks.
    const badges = calls.filter((url) => url === '/account/me').length;
    const lists = calls.filter((url) => url === '/account/live').length;
    expect(lists).toBeGreaterThan(10);
    expect(badges).toBeGreaterThan(10);
    expect(calls.filter((url) => url === '/account/updates/auth').length).toBeGreaterThan(2);
    expect(calls.length).toBeLessThanOrEqual(99);
    console.log(
        'Two visible maps in one minute',
        calls.length,
        'all account requests',
        badges,
        'badges',
        lists,
        'lists',
    );
});

it('retains rate debt when existing storage is readable but every new write fails', async () => {
    const setter = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('quota');
    });
    const batch = vi.fn(async () => {});
    try {
        stop = listen(api(), () => true, batch, { cost: () => 5, viewer: 810 });
        await vi.advanceTimersByTimeAsync(0);
        const stream = streams[0]!;
        await stream.emit(subscribed);
        for (let n = 0; n < 100; n++) {
            await stream.emit('changed');
            await vi.advanceTimersByTimeAsync(500);
        }
        expect(batch.mock.calls.length * 5).toBeLessThanOrEqual(45);
    } finally {
        setter.mockRestore();
    }
});

it('preserves a borrowed full burst when quota fails, including on the first fallback charge', async () => {
    const shared = accountBudget(811);
    expect(await shared(24)).toBe(Date.now());
    const other = accountBudget(811);
    const setter = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('quota');
    });
    try {
        expect(await other(1)).toBe(Date.now() + 2400);
        expect(await other(1)).toBe(Date.now() + 4800);
    } finally {
        setter.mockRestore();
    }
});
it('does not discover or authorize a hidden socket until visibility resumes', async () => {
    const client = api();
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    try {
        stop = listen(client, () => true, vi.fn());
        await vi.advanceTimersByTimeAsync(30000);
        expect(client.updates).not.toHaveBeenCalled();
        Reflect.deleteProperty(document, 'hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(client.updates).toHaveBeenCalledOnce();
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        await streams[0]!.emit(connected);
        expect(client.authorize).not.toHaveBeenCalled();
    } finally {
        Reflect.deleteProperty(document, 'hidden');
    }
});
it('a new account surface observes discovery Retry-After from a previous tab, without blocking another account', async () => {
    const client = api();
    const discover = vi.fn(async (): Promise<Reply> => ({ status: 429, retryAfter: 10 }));
    stop = listen({ ...client, updates: discover }, () => true, vi.fn(), { viewer: 7 });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    const peer = listen(client, () => true, vi.fn(), { viewer: 7 });
    const other = listen(client, () => true, vi.fn(), { viewer: 8 });
    stop = () => {
        peer();
        other();
        localStorage.removeItem('turlink-refresh-8');
        localStorage.removeItem('turlink-wait-7');
    };
    await vi.advanceTimersByTimeAsync(9999);
    expect(client.updates).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(client.updates).toHaveBeenCalledTimes(2);
});

it('uses one fallback debt and deadline per viewer for new surfaces when storage rejects writes', async () => {
    const setter = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('quota');
    });
    try {
        const owner = 812;
        expect(await accountBudget(owner)(24)).toBe(Date.now());
        expect(await accountBudget(owner)(1)).toBe(Date.now() + 2400);
        accountDeadline(owner, 12);
        expect(accountDeadline(owner)).toBe(Date.now() + 12000);
        expect(accountDeadline(owner + 1)).toBe(0);
    } finally {
        setter.mockRestore();
    }
});
it('keeps badge reads independent from a blocked owner inspection and coalesces its trailing read', async () => {
    rememberAccount(true);
    rememberAccountId(7);
    const count = vi.fn(async () => counts());
    vi.stubGlobal('fetch', async (url: string) => (url === '/account/updates' ? Response.json({ channel }) : count()));
    let answer!: (reply: Reply) => void;
    const audience = vi
        .fn(async (): Promise<Reply> => ({ status: 503 }))
        .mockImplementationOnce(() => new Promise((done) => (answer = done)));
    const ctl = {
        state: {
            account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
            trips: [],
            recorder: { phase: 'recording', trip: { uuid: 'walk' } },
        },
        uploadMode: () => 'live',
        sync: { audience },
        refused: vi.fn(),
    } as unknown as Controller;
    stop = watchMap(ctl, createLiveFriends);
    ctl.state.live!.state.sharing = true;
    await vi.advanceTimersByTimeAsync(0);
    const stream = streams[0]!;
    await stream.emit(subscribed);
    await vi.advanceTimersByTimeAsync(0);
    for (let n = 0; n < 3; n++) {
        await stream.emit('changed');
        await vi.advanceTimersByTimeAsync(0);
    }
    expect(count).toHaveBeenCalledTimes(4);
    expect(audience).toHaveBeenCalledOnce();
    answer({ status: 503 });
    await vi.advanceTimersByTimeAsync(0);
    expect(audience).toHaveBeenCalledTimes(2);
});

it('reports a failed model separately from the socket and retries the model on demand', async () => {
    rememberAccount(true);
    rememberAccountId(7);
    const ctl = {
        state: {
            account: { kind: 'account', me: { user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } } },
            trips: [],
            recorder: { phase: 'idle' },
        },
        trips: { state: {}, refreshShared: async () => {} },
        refused: vi.fn(),
    } as unknown as Controller;
    vi.stubGlobal('fetch', async (url: string) =>
        url === '/account/updates' ? Response.json({ channel }) : Response.json({ walks: [] }),
    );
    const module = await import('../../resources/js/trips/live-friends');
    const load = vi.fn(async (): Promise<typeof module> => {
        throw new Error('network');
    });
    stop = watchMap(ctl, undefined, load);
    await vi.advanceTimersByTimeAsync(3200);
    expect(load).toHaveBeenCalledTimes(3);
    expect(ctl.state.liveUnavailable).toBe(true);
    expect(streams).toHaveLength(1);
    load.mockResolvedValueOnce(module);
    window.dispatchEvent(new Event('turlink:check-updates'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ctl.state.live).toBeTruthy();
    expect(ctl.state.liveUnavailable).toBeFalsy();
});

it('times out stalled imports, allows explicit recovery and ignores all late module completions', async () => {
    const late: ((module: string) => void)[] = [];
    const load = vi.fn(() => new Promise<string>((resolve) => late.push(resolve)));
    const start = vi.fn(() => () => {});
    const unavailable = vi.fn();
    stop = loadUpdates(() => true, load, start, unavailable);
    await vi.advanceTimersByTimeAsync(48001);
    expect(load).toHaveBeenCalledTimes(3);
    expect(unavailable).toHaveBeenCalledOnce();
    load.mockResolvedValueOnce('recovered');
    window.dispatchEvent(new Event('turlink:check-updates'));
    await vi.advanceTimersByTimeAsync(0);
    for (const resolve of late) resolve('obsolete');
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledExactlyOnceWith('recovered');
});

it('preserves the longest account wait after a concurrent shorter write and no storage event', async () => {
    const id = 891;
    const key = 'turlink-wait-' + id;
    const deadline = Date.now() + 45000;
    try {
        accountDeadline(id, 45);
        // Another tab read the former deadline before the longer write completed.
        localStorage.setItem(key, String(Date.now() + 5000));
        expect(accountDeadline(id)).toBe(deadline);
        // A third context has never seen the longer response. Reuse the
        // two storage records under an unused owner without sharing the memo.
        const peer = id + 1;
        const prefix = 'turlink-wait-' + peer;
        for (const name of Object.keys(localStorage).filter((name) => name.startsWith(key)))
            localStorage.setItem(name.replace(key, prefix), localStorage.getItem(name)!);
        expect(accountDeadline(peer)).toBe(deadline);
        await vi.advanceTimersByTimeAsync(5001);
        expect(accountDeadline(id)).toBe(deadline);
        await vi.advanceTimersByTimeAsync(40000);
        expect(accountDeadline(id)).toBe(0);
        expect(Object.keys(localStorage).filter((name) => name.startsWith(key + ':'))).toEqual([]);
    } finally {
        clearAccountUpdates(id);
        clearAccountUpdates(id + 1);
    }
});

it('only polls visible standalone lists without a socket, observing account waits and disposal', async () => {
    const updates = vi.fn(async () => ({ status: 204 }));
    const refresh = vi.fn(async () => {});
    stop = listen({ updates, authorize: vi.fn() }, () => true, refresh, { pollLists: true, viewer: 7 });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(refresh).not.toHaveBeenCalled();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
        await vi.advanceTimersByTimeAsync(60_001);
        expect(refresh).not.toHaveBeenCalled();
        accountDeadline(7, 15);
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(14_999);
        expect(refresh).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(refresh).toHaveBeenCalledOnce();
        window.dispatchEvent(new Event('pagehide'));
        await vi.advanceTimersByTimeAsync(120_000);
        expect(refresh).toHaveBeenCalledOnce();
        window.dispatchEvent(new Event('pageshow'));
        await vi.advanceTimersByTimeAsync(0);
        expect(refresh).toHaveBeenCalledTimes(2);
        stop();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(refresh).toHaveBeenCalledTimes(2);
        expect(updates).toHaveBeenCalledOnce();
    } finally {
        hidden.mockRestore();
    }
});
