// Delayed authorizations and clock edges are deterministic here. The built map covers actual GPS and WebGL.
import { clearAccountUpdates } from '../../resources/js/record/update-retry';
import { reactive, watch } from 'vue';
import { createWithdrawals } from '../../resources/js/record/withdrawals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Controller } from '../../resources/js/record/controller';
import type { Reply } from '../../resources/js/record/sync';
import { createLiveFriends, type LiveFriends } from '../../resources/js/trips/live-friends';
import { fixAge, parseWalk, readTrail, startRead } from '../../resources/js/trips/live-walk';
import { openFriend, takeFriend } from '../../resources/js/trips/live-handoff';

// `at` is one reading of the clock: two readings a millisecond apart make a lease over 30 s, which is refused.
const row = (friendship_id = 1, version = 1, at = Date.now()) => ({
    uuid: '00000000-1111-2222-3333-' + String(friendship_id).padStart(12, '0'),
    source: 'ffffffff-1111-2222-3333-' + String(friendship_id).padStart(12, '0'),
    name: 'Walker',
    username: 'walker',
    epoch: 1,
    projection_version: version,
    friendship_id,
    server_ms: at,
    valid_until_ms: at + 30000,
    position: { lon: 7, lat: 60, t: at - 34000 },
});
const full = (walk: ReturnType<typeof row>) => ({
    ...walk,
    reset: true,
    replace_last: false,
    chunks: [
        {
            join: false,
            segments: [
                [
                    [6, 60],
                    [7, 60],
                ],
                [[8, 60]],
            ],
        },
    ],
});
const tick = () => vi.advanceTimersByTimeAsync(0);
let live: LiveFriends;
let notices: ReturnType<typeof createWithdrawals> | undefined;
function setup(renderer = true, reserve?: (count: number) => number, initial = 'idle') {
    let current = true;
    const ctl = reactive({
        state: {
            account: { kind: 'account', me: { user: { id: 7 } } },
            recorder: { phase: initial, trip: null },
            trips: [],
            panel: 'none',
            locate: 'off',
            dialog: null,
            placing: null,
        },
        trips: { state: {} },
        releaseFollow() {
            if (ctl.state.locate === 'follow') ctl.state.locate = 'released';
        },
    }) as unknown as Controller;
    const list = vi.fn(async (): Promise<Reply> => ({ status: 200, body: { walks: [row(1), row(2)] } }));
    const detail = vi.fn(async (uuid?: string): Promise<Reply> => ({
        status: 200,
        body: full(row(uuid === row(1).uuid ? 1 : 2)),
    }));
    notices?.dispose();
    notices = createWithdrawals(
        ctl.state,
        () => current,
        (uuid) => ctl.withdrawalPending?.(uuid) ?? Promise.resolve(undefined),
    );
    Object.assign(ctl, { withdrawals: notices });
    live = createLiveFriends(ctl, { liveWalks: list, liveWalk: detail }, () => current, 7, reserve);
    const model = live;
    if (renderer) {
        watch(
            () => model.state.camera,
            (trail) => {
                if (trail) model.fitted(trail);
            },
            { flush: 'sync' },
        );
        void live.renderer(async () => {});
    }
    return { list, detail, ctl, drift: () => (current = false) };
}
beforeEach(() => {
    vi.useFakeTimers();
});
afterEach(() => {
    live?.dispose();
    notices?.dispose();
    clearAccountUpdates(7);
    localStorage.removeItem('turlink-stop-notices-7:' + row().uuid);
    vi.useRealTimers();
});

it('requires a conservative valid lease, a measured fix, and the same grant before applying a delta', () => {
    const start = startRead();
    const first = row();
    expect(parseWalk({ ...first, valid_until_ms: first.server_ms + 30001 }, start)).toBeNull();
    expect(parseWalk({ ...first, position: { ...first.position, lat: 91 } }, start)).toBeNull();
    const walk = parseWalk(first, start)!;
    const prior = readTrail(full(first), start, walk)!;
    const change = {
        ...row(1, 2),
        reset: false,
        replace_last: false,
        chunks: [{ join: true, segments: [[[9, 60]], [[10, 60]]] }],
    };
    const second = readTrail(change, start, walk, prior)!;
    expect(second.lines).toEqual([
        [
            [6, 60],
            [7, 60],
        ],
        [
            [8, 60],
            [9, 60],
        ],
        [[10, 60]],
    ]);
    expect(prior.lines[1]).toEqual([[8, 60]]);
    const replace = {
        ...change,
        projection_version: 3,
        replace_last: true,
        chunks: [{ join: true, segments: [[[11, 60]]] }],
    };
    expect(readTrail(replace, start, walk, second)?.lines[1]).toEqual([
        [8, 60],
        [11, 60],
    ]);
    expect(readTrail({ ...replace, epoch: 2 }, start, walk, second)).toBeNull();
    expect(readTrail({ ...replace, projection_version: 4 }, start, walk, second)).toBeNull();
    vi.advanceTimersByTime(30000);
    expect(parseWalk(first, start)).toBeNull();
});

it('counts only friends with visible fixes, without a second read for the header', async () => {
    const { list } = setup();
    list.mockResolvedValue({ status: 200, body: { walks: [row(1), row(2), { ...row(3), position: null }] } });
    await tick();
    expect([...live.positions]).toEqual([
        [1, row(1).source],
        [2, row(2).source],
    ]);
    expect(list).toHaveBeenCalledOnce();
    live.hide(row(2).source);
    expect(live.positions.size).toBe(1);
    live.signal('changed');
    await vi.advanceTimersByTimeAsync(351);
    expect(live.positions.size).toBe(0);
});

it('previews one authorized trail on discovery and changes the highlighted trail without moving the camera', async () => {
    const { detail } = setup();
    await tick();
    expect(live.state.walks).toHaveLength(2);
    expect(live.state.trail?.walk.source).toBe(row(1).source);
    expect(live.state.focused).toBeUndefined();
    expect(detail).toHaveBeenCalledExactlyOnceWith(row(1).uuid, undefined);
    live.pick(live.state.walks[1]!);
    await tick();
    expect(live.state.trail?.walk.source).toBe(row(2).source);
    expect(live.state.focused?.source).toBe(row(2).source);
    expect(live.state.camera).toBeNull();
    live.dismiss();
    expect(live.state.focused).toBeUndefined();
    expect(live.state.trail?.walk.source).toBe(row(2).source);
});

it('keeps the chosen profile when an earlier Show on map is still in flight', async () => {
    setup();
    await tick();
    const pending = live.show({ source: row(2).source });
    live.pick(live.state.walks[0]!);
    await tick();
    expect(await pending).toBe(false);
    expect(live.profile?.source).toBe(row(1).source);
    expect(live.state.focused?.source).toBe(row(1).source);
    expect(live.state.trail?.walk.source).toBe(row(1).source);
});

it('opens the friend on a focused marker and drives only to the latest authorized position', async () => {
    const { list } = setup();
    await tick();
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
        await live.show({ source: row().source });
        expect(live.state.profile).toBeUndefined();
        const first = live.state.walks[0]!;
        live.pick(first);
        expect(live.state.profile?.friendship_id).toBe(1);
        expect(open).not.toHaveBeenCalled();
        live.signal('changed');
        live.drive(first);
        expect(open).not.toHaveBeenCalled();
        const latest = row();
        latest.position = { ...latest.position, lon: -4.23, lat: 61.25 };
        list.mockResolvedValue({ status: 200, body: { walks: [latest] } });
        await live.refresh();
        live.drive(first);
        expect(open).toHaveBeenCalledExactlyOnceWith(
            'https://www.google.com/maps/dir/?api=1&destination=61.25%2C-4.23&travelmode=driving',
            '_blank',
            'noopener,noreferrer',
        );
        live.hide(first.source);
        expect(live.state.profile).toBeUndefined();
        live.drive(first);
        expect(open).toHaveBeenCalledTimes(1);
    } finally {
        open.mockRestore();
    }
});

it('retires the profile on withdrawal and refuses stale directions even before the expiry timer runs', async () => {
    setup();
    await tick();
    const first = live.state.walks[0]!;
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    try {
        live.pick(first);
        expect(live.state.profile).toBeDefined();
        live.state.walks = [{ ...first, epoch: first.epoch + 1 }];
        expect(live.state.profile).toBeUndefined();
        live.drive(first);
        const replacement = live.state.walks[0]!;
        live.pick(replacement);
        vi.setSystemTime(Date.now() + 31000);
        live.drive(replacement);
        expect(open).not.toHaveBeenCalled();
    } finally {
        open.mockRestore();
    }
});

it('keeps the profile chosen through a slow answer to a hint, out of sight until the walk is confirmed', async () => {
    const { list, detail } = setup();
    await tick();
    /** A hint whose answer comes after the moment in which the display may stay. */
    const slow = async (...walks: ReturnType<typeof row>[]) => {
        detail.mockImplementation(async (uuid) => ({
            status: 200,
            body: full(walks.find((one) => one.uuid === uuid)!),
        }));
        let answer!: (reply: Reply) => void;
        list.mockImplementationOnce(() => new Promise((done) => (answer = done)));
        live.signal('changed');
        const asked = live.refresh();
        await vi.advanceTimersByTimeAsync(400);
        expect(live.profile, 'nothing of an unconfirmed walk is shown').toBeUndefined();
        answer({ status: 200, body: { walks } });
        await asked;
    };
    live.pick(live.state.walks[0]!);
    await tick();

    await slow(row(1, 2), row(2));
    expect(live.profile?.projection_version).toBe(2);
    expect(live.state.focused?.source).toBe(row(1).source);

    // An answer without the walk, or with another audience, closes it for good.
    await slow({ ...row(1, 3), epoch: 2 }, row(2));
    expect(live.state.profile).toBeUndefined();
    live.pick(live.state.walks.find((walk) => walk.source === row(1).source)!);
    await tick();
    expect(live.state.profile).toBeDefined();
    await slow(row(2));
    expect(live.state.profile).toBeUndefined();
    expect(live.state.focused).toBeUndefined();
});

it('previews a new walk after the previous audience emptied, without moving the camera', async () => {
    const { list } = setup();
    await tick();
    list.mockResolvedValueOnce({ status: 200, body: { walks: [] } });
    await live.refresh();
    expect(live.state.trail).toBeNull();
    list.mockResolvedValueOnce({ status: 200, body: { walks: [row(2)] } });
    await live.refresh();
    expect(live.state.trail?.walk.source).toBe(row(2).source);
    expect(live.state.camera).toBeNull();
});

it('fits only the exact accepted friendship and batches renewals for two markers with no repeated geometry', async () => {
    const { list, detail } = setup();
    await tick();
    detail.mockClear();
    expect(live.state.camera).toBeNull();
    expect(await live.show({ source: row(9).source, grant: row(9) })).toBe(false);
    expect(detail).not.toHaveBeenCalled();
    expect(await live.show({ source: row(2).source, grant: row(2) })).toBe(true);
    expect(live.state.trail?.walk.friendship_id).toBe(2);
    expect(live.state.focused?.source).toBe(row(2).source);
    live.signal('joined');
    void live.reconcile();
    await tick();
    expect(live.state.camera).toBeNull();
    live.cancelCamera();
    await tick();
    list.mockClear();
    await vi.advanceTimersByTimeAsync(11000);
    expect(fixAge(live.state.walks[0]!)).toBe(45);
    await vi.advanceTimersByTimeAsync(10000);
    expect(list).toHaveBeenCalledTimes(1);
    expect(detail).toHaveBeenCalledTimes(1);
    expect(live.state.camera).toBeNull();
    expect(live.state.walks).toHaveLength(2);
    live.hide(row(2).source);
    await tick();
    expect(live.state.trail).toBeNull();
    expect(live.state.hidden.has(row(2).source)).toBe(true);
});

it('bounds display during overlapping hints, discards obsolete reads and expires a disconnected snapshot', async () => {
    const { list } = setup();
    await live.show({ source: row(2).source, grant: row(2) });
    let answer!: (reply: Reply) => void;
    list.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    live.signal('changed');
    void live.reconcile();
    expect(live.state.rechecking).toBe(true);
    expect(live.state.concealed).toBe(false);
    expect(live.state.camera).toBeNull();
    await vi.advanceTimersByTimeAsync(300);
    live.signal('changed');
    await vi.advanceTimersByTimeAsync(51);
    expect(live.state.concealed).toBe(true);
    expect(live.state.trail).toBeNull();
    live.signal('lost');
    answer({ status: 200, body: { walks: [row(1)] } });
    await tick();
    expect(live.state.walks).toEqual([]);
    expect(live.state.trail).toBeNull();
    await live.show({ source: row(2).source, grant: row(2) });
    list.mockClear();
    await vi.advanceTimersByTimeAsync(30000);
    expect(live.state.walks).toEqual([]);
    expect(list).not.toHaveBeenCalled();
});

it('keeps an authorized trail visible while a routine GPS update loads, then clears it on refusal', async () => {
    const { list, detail } = setup();
    await live.show({ source: row(2).source, grant: row(2) });
    const prior = live.state.trail!.lines;
    const newer = row(2, 2);
    list.mockResolvedValueOnce({ status: 200, body: { walks: [newer] } });
    let complete!: (reply: Reply) => void;
    detail.mockImplementationOnce(() => new Promise((resolve) => (complete = resolve)));
    live.signal('changed');
    const updated = live.reconcile();
    await vi.advanceTimersByTimeAsync(100);
    expect(live.state.concealed).toBe(false);
    expect(live.state.trail?.lines).toBe(prior);
    complete({ status: 200, body: full(newer) });
    await updated;
    expect(live.state.trail?.walk.projection_version).toBe(2);
    list.mockResolvedValueOnce({ status: 403 });
    live.signal('changed');
    await live.reconcile();
    expect(live.state.walks).toHaveLength(0);
    expect(live.state.trail).toBeNull();
});
it.each(['recording', 'paused', 'resume'] as const)(
    'clears private reads while %s and waits until idle',
    async (phase) => {
        const { list, ctl } = setup();
        await tick();
        list.mockClear();
        ctl.state.recorder.phase = phase;
        live.signal('changed');
        void live.reconcile();
        await live.show({ source: row(2).source, grant: row(2) });
        expect(live.state.deferred).toBe(true);
        expect(list).not.toHaveBeenCalled();
        expect(live.state.walks).toHaveLength(0);
        ctl.state.recorder.phase = 'idle';
        await tick();
        expect(list).toHaveBeenCalledOnce();
        expect(live.state.camera).toBeNull();
    },
);
it('rejects stale grants or account changes across detail and does not steer a pan or zone edit', async () => {
    const { detail, ctl, drift } = setup();
    await tick();
    ctl.state.placing = { radius: 200 } as Controller['state']['placing'];
    await live.show({ source: row(2).source, grant: row(2) });
    expect(live.state.camera).toBeNull();
    ctl.state.placing = null;
    let answer!: (reply: Reply) => void;
    detail.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    const pending = live.show({ source: row(2).source, grant: row(2) });
    await tick();
    live.cancelCamera();
    answer({ status: 200, body: full(row(2)) });
    await pending;
    expect(live.state.camera).toBeNull();
    live.signal('lost');
    detail.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    const after = live.show({ source: row(2).source, grant: row(2) });
    await tick();
    drift();
    answer({ status: 200, body: full(row(2)) });
    await after;
    expect(live.state.trail).toBeNull();
});
it('coalesces a burst behind Retry-After and suspends on pagehide', async () => {
    const { list } = setup();
    await tick();
    list.mockClear();
    list.mockResolvedValueOnce({ status: 429, retryAfter: 7 });
    live.signal('joined');
    void live.reconcile();
    await tick();
    for (let i = 0; i < 10; i++) live.signal('changed');
    void live.reconcile();
    await vi.advanceTimersByTimeAsync(6900);
    expect(list).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    expect(list).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('pagehide'));
    expect(live.state.walks).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30000);
    expect(list).toHaveBeenCalledTimes(2);
});
describe('a read that meets a wait, with no live socket', () => {
    async function held(...replies: Reply[]) {
        const { list } = setup();
        await tick();
        list.mockClear();
        for (const reply of replies) list.mockResolvedValueOnce(reply);
        const read = async () => {
            void live!.reconcile();
            await tick();
        };
        return { live: live!, list, read };
    }
    const tooMany: Reply = { status: 429, retryAfter: 7 };

    it('is made once more when the server’s wait ends', async () => {
        const { live, list, read } = await held(tooMany);
        await read();
        await vi.advanceTimersByTimeAsync(6900);
        expect(list).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(100);
        expect(list).toHaveBeenCalledTimes(2);
        expect(live.state.failed).toBe(false);
        expect(live.state.walks).toHaveLength(2);

        // It was answered, so the next wait has its own one more.
        list.mockResolvedValueOnce(tooMany);
        await read();
        await vi.advanceTimersByTimeAsync(7000);
        expect(list).toHaveBeenCalledTimes(4);
    });

    it('is not made a third time when the wait is met again', async () => {
        const { list, read } = await held(tooMany, tooMany);
        await read();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(list).toHaveBeenCalledTimes(2);
    });

    it('is made when a wait that stood already is over, also after being asked for again', async () => {
        const { list, read } = await held();
        window.dispatchEvent(new CustomEvent('turlink:check-updates', { detail: { wait: 5 } }));
        await read();
        await vi.advanceTimersByTimeAsync(2000);
        await read();
        expect(list).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(3000);
        expect(list).toHaveBeenCalledOnce();
    });

    it.each([0, 503])('is never made again after a network or server error (%i)', async (status) => {
        const { list, read } = await held({ status });
        await read();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(list).toHaveBeenCalledOnce();
    });

    it('is dropped with the page', async () => {
        const { list, read } = await held(tooMany);
        await read();
        window.dispatchEvent(new Event('pagehide'));
        await vi.advanceTimersByTimeAsync(120_000);
        expect(list).toHaveBeenCalledOnce();
    });
});
it('consumes a navigation once, never on cancellation, cross-account use or expiry', () => {
    openFriend(7, row(2))();
    expect(takeFriend(7)).toBeUndefined();
    openFriend(7, row(2));
    expect(takeFriend(8)).toBeUndefined();
    expect(takeFriend(7)).toBeUndefined();
    openFriend(7, row(2));
    vi.advanceTimersByTime(15000);
    expect(takeFriend(7)).toBeUndefined();
    openFriend(7, row(2));
    expect(takeFriend(7)).toEqual({ uuid: row(2).uuid, source: row(2).source, epoch: 1, friendship_id: 2 });
    expect(takeFriend(7)).toBeUndefined();
});

it('does not treat a future capture as a fresh fix', () => {
    const first = row();
    expect(parseWalk({ ...first, position: { ...first.position, t: first.server_ms + 1 } }, startRead())).toBeNull();
});
it('expires one disconnected marker without withdrawing the other trail', async () => {
    const { list } = setup();
    await tick();
    list.mockResolvedValueOnce({
        status: 200,
        body: { walks: [{ ...row(1), valid_until_ms: Date.now() + 500 }, row(2)] },
    });
    await live.show({ source: row(2).source, grant: row(2) });
    await vi.advanceTimersByTimeAsync(501);
    expect(live.state.walks.map((walk) => walk.friendship_id)).toEqual([2]);
    expect(live.state.trail?.walk.friendship_id).toBe(2);
});
it('never transfers a held fit to another epoch or closes for an unrelated selection', async () => {
    const { list, detail } = setup();
    await tick();
    let answer!: (reply: Reply) => void;
    detail.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    const action = live.show({ source: row(2).source, grant: row(2) });
    await tick();
    const other = { ...row(2), epoch: 2 };
    list.mockResolvedValueOnce({ status: 200, body: { walks: [other] } });
    detail.mockResolvedValueOnce({ status: 200, body: full(other) });
    live.signal('changed');
    void live.reconcile();
    answer({ status: 200, body: full(row(2)) });
    expect(await action).toBe(false);
    expect(live.state.camera).toBeNull();
});

it('keeps the short copy of a date-line walk without bridging paused segments', () => {
    const wire = { ...row(), position: { ...row().position, lon: -179.8 } };
    const start = startRead();
    const trail = readTrail(
        {
            ...full(wire),
            chunks: [
                {
                    join: false,
                    segments: [
                        [
                            [179.7, 60],
                            [-179.9, 60],
                        ],
                        [
                            [179.9, 60],
                            [-179.8, 60],
                        ],
                    ],
                },
            ],
        },
        start,
        parseWalk(wire, start)!,
    );
    expect(trail?.lines).toEqual([
        [
            [-180.3, 60],
            [-179.9, 60],
        ],
        [
            [-180.1, 60],
            [-179.8, 60],
        ],
    ]);
});
it('keeps a renamed friendship eligible and rejects the old action across lifecycle changes', async () => {
    const { list } = setup();
    await tick();
    const active = live.captureCamera();
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    expect(active()).toBe(false);
    list.mockResolvedValueOnce({ status: 200, body: { walks: [{ ...row(2), username: 'renamed' }] } });
    expect(await live.show({ source: row(2).source, grant: row(2) })).toBe(true);
    const release = live.holdRelationship();
    expect(live.state.walks).toHaveLength(0);
    await live.refresh();
    expect(live.state.walks).toHaveLength(0);
    release();
    await tick();
    expect(live.state.walks).toHaveLength(2);
});
it('waits for a working renderer before treating a Show as successful', async () => {
    setup();
    const attach = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'));
    await live.renderer(attach);
    expect(await live.show({ source: row(2).source, grant: row(2) })).toBe(false);
    expect(live.state.rendererFailed).toBe(true);
    await live.retryRenderer();
    expect(await live.show({ source: row(2).source, grant: row(2) })).toBe(true);
    expect(attach).toHaveBeenCalledTimes(2);
});
it('invalidates a queued audience inspection when hidden, including after a return', async () => {
    const { ctl } = setup();
    const audience = vi.fn(async (_uuid: string, current?: () => boolean) => ({ status: 0, current }));
    Object.assign(ctl, { uploadMode: () => 'live', sync: { audience } });
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });
    await live.inspect();
    const current = audience.mock.calls[0]![1];
    expect(current?.()).toBe(true);
    try {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        expect(current?.()).toBe(false);
    } finally {
        Reflect.deleteProperty(document, 'visibilityState');
        document.dispatchEvent(new Event('visibilitychange'));
    }
    expect(current?.()).toBe(false);
});

it('rejects malformed owner state and an audience reply superseded by Stop', async () => {
    const { ctl } = setup();
    const owner = {
        version: 'b'.repeat(64),
        generation: 'a'.repeat(64),
        epoch: 1,
        consent_epoch: 1,
        pulse: 0,
        active: true,
        audience: [{ id: 1, state: 'accepted' }],
        server_ms: Date.now(),
        grant_until_ms: Date.now() + 10000,
        source_until_ms: Date.now() + 5000,
    };
    const audience = vi.fn(async (): Promise<Reply> => ({ status: 200, body: owner }));
    Object.assign(ctl, { uploadMode: () => 'live', sync: { audience, stopSharing: async () => ({ status: 204 }) } });
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });
    for (const invalid of [
        { audience: [null] },
        { active: 'yes' },
        { pulse: -1 },
        { source_until_ms: null },
        { server_ms: undefined },
        { source_until_ms: owner.server_ms + 60001 },
        { grant_until_ms: Number.MAX_SAFE_INTEGER },
        { generation: 'bad' },
    ]) {
        audience.mockResolvedValueOnce({ status: 200, body: { ...owner, ...invalid } });
        await live.inspect();
        expect(live.state.owner).toBeNull();
        expect(live.state.ownerFailed).toBe(true);
    }
    await live.inspect();
    expect(live.state.sharing).toBe(true);
    let reply!: (reply: Reply) => void;
    audience.mockImplementationOnce(() => new Promise((done) => (reply = done)));
    const pending = live.inspect();
    await live.stop();
    reply({ status: 200, body: owner });
    await pending;
    expect(live.state.sharing).toBe(false);
    expect(live.state.owner).toBeNull();
});

it('drops only a timed-out row when a selected detail takes longer than its neighbour’s lease', async () => {
    const { list, detail } = setup();
    await tick();
    list.mockResolvedValueOnce({
        status: 200,
        body: { walks: [{ ...row(1), valid_until_ms: Date.now() + 200 }, row(2)] },
    });
    let reply!: (answer: Reply) => void;
    detail.mockImplementationOnce(() => new Promise((done) => (reply = done)));
    const action = live.show({ source: row(2).source });
    await vi.advanceTimersByTimeAsync(300);
    reply({ status: 200, body: full(row(2)) });
    expect(await action).toBe(true);
    expect(live.state.walks.map((walk) => walk.friendship_id)).toEqual([2]);
    expect(live.state.trail?.walk.friendship_id).toBe(2);
});
it('declines an in-memory navigation after suspension or replacement of the requested grant', async () => {
    openFriend(7, row(2));
    window.dispatchEvent(new Event('turlink:move-map'));
    expect(takeFriend(7)).toMatchObject({ friendship_id: 2, frame: false });
    openFriend(7, row(2));
    window.dispatchEvent(new Event('offline'));
    expect(takeFriend(7)).toBeUndefined();
    openFriend(7, { ...row(2), epoch: 9 });
    const { detail } = setup();
    await tick();
    expect(detail).not.toHaveBeenCalled();
    expect(live.state.camera).toBeNull();
});

it('renews a short source lease once at expiry even if the source renews silently', async () => {
    const { list } = setup();
    await tick();
    list.mockResolvedValueOnce({ status: 200, body: { walks: [{ ...row(), valid_until_ms: Date.now() + 8000 }] } });
    live.signal('joined');
    await live.reconcile();
    list.mockClear();
    await vi.advanceTimersByTimeAsync(8001);
    expect(list).toHaveBeenCalledOnce();
    expect(live.state.walks.length).toBeGreaterThan(0);
});

it('keeps both markers moving while staggered hints retire slower selected snapshots', async () => {
    const { list, detail } = setup();
    await live.show({ source: row(2).source, grant: row(2) });
    for (let version = 2; version <= 5; version++) {
        list.mockResolvedValueOnce({ status: 200, body: { walks: [row(1, version), row(2, version)] } });
        let done!: (response: Reply) => void;
        detail.mockImplementationOnce(() => new Promise((resolve) => (done = resolve)));
        live.signal('changed');
        const reading = live.reconcile();
        await tick();
        expect(live.state.rechecking).toBe(false);
        expect(live.state.walks.map((w) => w.projection_version)).toEqual([version, version]);
        await vi.advanceTimersByTimeAsync(351);
        expect(live.state.trail).toBeNull();
        if (version < 5) live.signal('changed');
        done({ status: 200, body: full(row(2, version)) });
        await reading;
        if (version < 5) expect(live.state.rechecking).toBe(true);
    }
    expect(live.state.trail?.walk.projection_version).toBe(5);
    expect(live.state.camera).toBeNull();
});

it('refuses to frame a replacement grant on the first read after acceptance', async () => {
    const { detail } = setup();
    await tick();
    detail.mockClear();
    expect(await live.show({ source: row(2).source, grant: { ...row(2), epoch: 2 } })).toBe(false);
    expect(detail).not.toHaveBeenCalled();
    expect(live.state.camera).toBeNull();
});

it('does not prove Stop expiry from a wall jump or a stale value restored from disk', async () => {
    const { ctl } = setup();
    const uuid = row().uuid;
    const deadline = Date.now() + 120000;
    notices!.rememberStop(uuid, deadline, true);
    vi.setSystemTime(Date.now() + 300000);
    notices!.rememberStop(uuid, deadline, true);
    expect(notices!.withdrawing).toBe(true);
    live.dispose();
    const again = setup();
    Object.assign(again.ctl.state, { trips: [{ uuid, publication: { stopping: true, withdrawalUntil: deadline } }] });
    await tick();
    expect(notices!.withdrawing).toBe(true);
    await vi.advanceTimersByTimeAsync(119999);
    expect(notices!.withdrawing).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(notices!.withdrawing).toBe(false);
    Object.assign(again.ctl.state, { trips: [...again.ctl.state.trips] });
    await tick();
    expect(notices!.withdrawing).toBe(false);
    expect(ctl.state.recorder.trip).toBeNull();
});

it('keeps a fixed Stop deadline across continuing, discarded and reopened recordings', async () => {
    const uuid = row().uuid;
    const { ctl } = setup();
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid } });
    notices!.rememberStop(uuid);
    await vi.advanceTimersByTimeAsync(30000);
    notices!.rememberStop(uuid);
    expect(live.state.stopping).toBe(true);
    live.dispose();
    const again = setup();
    Object.assign(again.ctl.state.recorder, { phase: 'recording', trip: { uuid } });
    await tick();
    expect(live.state.stopping).toBe(true);
    Object.assign(again.ctl.state.recorder, { phase: 'idle', trip: null });
    await tick();
    expect(notices!.withdrawing).toBe(true);
    await vi.advanceTimersByTimeAsync(30001);
    // The last already dispatched renewal can still establish a second lease.
    expect(notices!.withdrawing).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(notices!.withdrawing).toBe(true);
    await vi.advanceTimersByTimeAsync(30000);
    expect(notices!.withdrawing).toBe(false);
    Object.assign(again.ctl.state.recorder, { phase: 'recording', trip: { uuid } });
    notices!.rememberStop(uuid);
    expect(live.state.stopping).toBe(true);
    await vi.advanceTimersByTimeAsync(60001);
    expect(live.state.stopping).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(live.state.stopping).toBe(false);
    notices!.rememberStop(uuid, null);
    await vi.advanceTimersByTimeAsync(130000);
    expect(live.state.stopping).toBe(true);
});
it('requires a mounted renderer and reports a runtime failure until retry', async () => {
    setup(false);
    const target = { source: row(2).source, grant: row(2) };
    expect(await live.show(target)).toBe(false);
    expect(live.state.rendererFailed).toBe(true);
    const mount = vi.fn(async () => {});
    watch(
        () => live.state.camera,
        (trail) => {
            if (trail) live.fitted(trail);
        },
        { flush: 'sync' },
    );
    await live.renderer(mount);
    expect(await live.show(target)).toBe(true);
    live.rendererFailure();
    expect(live.state.camera).toBeNull();
    expect(await live.show(target)).toBe(false);
    await live.retryRenderer();
    expect(await live.show(target)).toBe(true);
    expect(mount).toHaveBeenCalledTimes(2);
});

it('fences a list that began before authoritative removal even when it has no marker yet', async () => {
    const { list } = setup();
    await tick();
    live.signal('lost');
    let respond!: (value: Reply) => void;
    list.mockImplementationOnce(() => new Promise((done) => (respond = done)));
    const loading = live.refresh();
    live.relationships([1]);
    respond({ status: 200, body: { walks: [row(1), row(2)] } });
    await loading;
    expect(live.state.walks.map((w) => w.friendship_id)).not.toContain(2);
});

it('never treats a failed preflight as evidence of withdrawal or sends Stop on restore', async () => {
    const { ctl } = setup();
    const owner = {
        generation: 'a'.repeat(64),
        version: 'b'.repeat(64),
        epoch: 1,
        consent_epoch: 1,
        pulse: 1,
        active: true,
        audience: [{ id: 1, state: 'accepted' as const }],
        server_ms: Date.now(),
        grant_until_ms: Date.now() + 20000,
        source_until_ms: Date.now() + 20000,
    };
    const stopSharing = vi.fn();
    const shareWalk = vi.fn(async () => ({ status: 0 }));
    vi.stubGlobal('navigator', { locks: {}, onLine: true });
    Object.assign(ctl, {
        uploadMode: () => 'live',
        withdrawalPending: async () => false,
        sync: {
            stopSharing,
            shareWalk,
            audience: async () => ({ status: 200, body: owner }),
        },
    });
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });
    Object.assign(ctl.state, { trips: [{ uuid: row().uuid, device: { generation: owner.generation } }] });
    try {
        await live.inspect();
        localStorage.setItem('turlink-wait-7', String(Date.now() + 4000));
        const reply = await live.share(owner, { username: 'peer', operation: crypto.randomUUID() });
        expect(reply).toMatchObject({ status: 429, retryAfter: 4, body: { message: 'account.error.throttled' } });
        expect(shareWalk).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(4000);
        expect((await live.share(owner, { mode: 'all', friends: [1] })).status).toBe(0);
        expect(live.state.stopping).toBe(false);
        window.dispatchEvent(new Event('online'));
        await tick();
        expect(stopSharing).not.toHaveBeenCalled();
        expect(live.state.sharing).toBe(true);
    } finally {
        vi.unstubAllGlobals();
        localStorage.removeItem('turlink-wait-7');
    }
});

it('restores an exact selected walk after its short lease renews silently', async () => {
    const { list, detail } = setup();
    await tick();
    const short = { ...row(2), valid_until_ms: Date.now() + 5000 };
    list.mockResolvedValueOnce({ status: 200, body: { walks: [short] } });
    detail.mockResolvedValueOnce({ status: 200, body: full(short) });
    live.signal('joined');
    await live.show({ source: short.source, grant: short });
    await vi.advanceTimersByTimeAsync(5001);
    expect(live.state.trail?.walk.source).toBe(short.source);
    expect(live.state.camera).toBeNull();
});

it('holds an exact fit across a paced hint and only completes on the adapter acknowledgment', async () => {
    const { list } = setup(false);
    await live.renderer(async () => {});
    await tick();
    let respond!: (reply: Reply) => void;
    list.mockImplementationOnce(() => new Promise((done) => (respond = done)));
    const settled = vi.fn();
    const action = live.show({ source: row(2).source, grant: row(2) }).then(settled);
    live.signal('changed');
    respond({ status: 200, body: { walks: [row(2)] } });
    await vi.advanceTimersByTimeAsync(1800);
    expect(settled).not.toHaveBeenCalled();
    await live.reconcile();
    expect(settled).not.toHaveBeenCalled();
    const requested = live.state.camera!;
    expect(requested.walk.friendship_id).toBe(2);
    live.fitted(requested);
    await action;
    expect(settled).toHaveBeenCalledExactlyOnceWith(true);
    expect(live.state.camera).toBeNull();
});
it('does not close a Show cancelled before the base style or installation finishes', async () => {
    setup(false);
    let complete!: () => void;
    void live.renderer(() => new Promise((done) => (complete = done)));
    const action = live.show({ source: row(2).source, grant: row(2) });
    await tick();
    expect(live.state.camera).not.toBeNull();
    live.cancelCamera();
    complete();
    expect(await action).toBe(false);
});
it('authorizes exactly one accepted walk outside a full discovery page', async () => {
    const { list, detail } = setup();
    await tick();
    detail.mockClear();
    const walks = Array.from({ length: 100 }, (_, i) => row(i + 10));
    list.mockResolvedValueOnce({ status: 200, body: { walks } });
    expect(await live.show({ source: row(2).source, grant: row(2) })).toBe(true);
    expect(detail).toHaveBeenCalledOnce();
    expect(live.state.trail?.walk.friendship_id).toBe(2);
});
it('checks again for a connected list that expired entirely during delivery', async () => {
    const { list } = setup();
    await tick();
    list.mockClear();
    let answer!: (reply: Reply) => void;
    list.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    live.signal('joined');
    const current = live.reconcile();
    const wire = { ...row(), valid_until_ms: Date.now() + 30 };
    await vi.advanceTimersByTimeAsync(100);
    answer({ status: 200, body: { walks: [wire] } });
    await current;
    expect(live.state.walks).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(3100);
    expect(list).toHaveBeenCalledTimes(2);
    expect(live.state.walks).toHaveLength(2);
});

it('does not restore a refused session through visibility, a manual read or another hint', async () => {
    const { list } = setup();
    await live.show({ source: row(2).source, grant: row(2) });
    expect(live.state.trail).not.toBeNull();
    list.mockClear();
    live.denySession();
    window.dispatchEvent(new Event('pageshow'));
    live.signal('joined');
    await live.reconcile();
    await live.refresh();
    expect(list).not.toHaveBeenCalled();
    expect(live.state.walks).toEqual([]);
    expect(live.state.trail).toBeNull();
});

it('charges automatic owner inspections and visibility recovery to the same allowance', async () => {
    const reserve = vi.fn(() => Date.now() + 3000);
    const { ctl } = setup(true, reserve);
    const owner = {
        generation: 'a'.repeat(64),
        version: 'b'.repeat(64),
        epoch: 1,
        consent_epoch: 1,
        pulse: 1,
        active: true,
        audience: [{ id: 1, state: 'accepted' }],
        server_ms: Date.now(),
        grant_until_ms: Date.now() + 100000,
        source_until_ms: Date.now() + 30000,
    };
    const audience = vi.fn(async () => ({ status: 200, body: owner }));
    Object.assign(ctl, { uploadMode: () => 'live', sync: { audience } });
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });
    await live.inspect();
    reserve.mockClear();
    await vi.advanceTimersByTimeAsync(20000);
    expect(reserve).toHaveBeenCalledExactlyOnceWith(1);
    expect(audience).toHaveBeenCalledOnce();
    // GPS replaces the recorder snapshot while the same walk is waiting for its read slot.
    for (let n = 0; n < 3; n++) ctl.state.recorder = { ...ctl.state.recorder };
    await vi.advanceTimersByTimeAsync(3000);
    expect(audience).toHaveBeenCalledTimes(2);
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(audience).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(audience).toHaveBeenCalledTimes(3);
});

it('retains the newly accepted receipt when an unrelated short marker expires before its first list', async () => {
    const { list } = setup();
    await tick();
    list.mockResolvedValueOnce({ status: 200, body: { walks: [{ ...row(), valid_until_ms: Date.now() + 100 }] } });
    await live.refresh();
    let release!: (reply: Reply) => void;
    list.mockImplementationOnce(() => new Promise((done) => (release = done)));
    const showing = live.show({ source: row(2).source, grant: row(2) });
    await vi.advanceTimersByTimeAsync(200);
    expect(live.state.walks).toEqual([]);
    release({ status: 200, body: { walks: [row(2)] } });
    expect(await showing).toBe(true);
});

it('rechecks an exact receipt after socket loss without reviving the cancelled camera request', async () => {
    const { list } = setup();
    await tick();
    const fits = vi.spyOn(live, 'fitted');
    const camera = live.captureCamera();
    live.signal('lost');
    expect(camera()).toBe(false);
    list.mockResolvedValue({ status: 200, body: { walks: Array.from({ length: 100 }, (_, i) => row(i + 10)) } });
    await live.snapshot(row(2));
    expect(live.state.trail?.walk.friendship_id).toBe(2);
    expect(live.state.walks.some((w) => w.friendship_id === 2)).toBe(true);
    expect(fits).not.toHaveBeenCalled();
});

it('keeps an accepted walk beyond discovery available for explicit Show after recording without an automatic fit', async () => {
    const { list, ctl } = setup();
    await tick();
    Object.assign(ctl, { uploadMode: () => 'never' });
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });
    const fits = vi.spyOn(live, 'fitted');
    live.signal('changed');
    const walks = Array.from({ length: 100 }, (_, i) => row(i + 10));
    list.mockResolvedValue({ status: 200, body: { walks } });
    expect(await live.show({ source: row(2).source, grant: row(2) })).toBe(false);
    expect(live.state.deferred).toBe(true);
    Object.assign(ctl.state.recorder, { phase: 'idle', trip: null });
    await tick();
    expect(live.state.walks.some((w) => w.friendship_id === 2)).toBe(true);
    live.relationships([2]);
    expect(live.state.walks.map((w) => w.friendship_id)).toEqual([2]);
    expect(fits).not.toHaveBeenCalled();
    expect(await live.show({ source: row(2).source })).toBe(true);
    expect(fits).toHaveBeenCalledOnce();
});

it.each([true, false])(
    'replaces an uncertain Stop only with the proven durable fence (preflight %s)',
    async (working) => {
        const { ctl } = setup();
        await tick();
        const uuid = row().uuid;
        Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid } });
        Object.assign(ctl, { sync: { stopSharing: async () => ({ status: 0 }) } });
        live.state.working = working;
        live.state.sharing = true;
        await live.stop();
        await vi.advanceTimersByTimeAsync(120001);
        expect(live.state.stopping).toBe(true);
        Object.assign(ctl.state, {
            trips: [{ uuid, publication: { stopping: true, withdrawalUntil: Date.now() + 120000 } }],
        });
        await vi.advanceTimersByTimeAsync(120001);
        expect(live.state.stopping).toBe(false);
    },
);

it('an overlapping refresh cannot retain the denied grant while the next list stalls', async () => {
    const { list, detail } = setup();
    await tick();
    let finish!: (reply: Reply) => void;
    detail.mockImplementationOnce(() => new Promise((done) => (finish = done)));
    const showing = live.show({ source: row(2).source, grant: row(2) });
    await tick();
    expect(live.state.walks).toHaveLength(2);
    list.mockImplementationOnce(() => new Promise(() => {}));
    void live.refresh();
    finish({ status: 404 });
    await tick();
    expect(live.state.walks.map((w) => w.friendship_id)).toEqual([1]);
    expect(await showing).toBe(false);
});
it('loss during an accepted detail reauthorizes the trail without moving the camera', async () => {
    const { detail } = setup();
    await tick();
    detail.mockClear();
    const fits = vi.spyOn(live, 'fitted');
    let finish!: (reply: Reply) => void;
    detail.mockImplementationOnce(() => new Promise((done) => (finish = done)));
    const showing = live.show({ source: row(2).source, grant: row(2) });
    await tick();
    live.signal('lost');
    finish({ status: 200, body: full(row(2)) });
    await tick();
    expect(await showing).toBe(false);
    expect(detail).toHaveBeenCalledTimes(2);
    expect(live.state.trail?.walk.friendship_id).toBe(2);
    expect(fits).not.toHaveBeenCalled();
});

it('retains a standalone receipt through recorder recovery and requires an explicit Show', async () => {
    openFriend(7, row(2));
    const { ctl, list } = setup(true, undefined, 'resume');
    const fits = vi.spyOn(live, 'fitted');
    expect(live.state.deferred).toBe(true);
    expect(list).not.toHaveBeenCalled();
    list.mockResolvedValue({ status: 200, body: { walks: Array.from({ length: 100 }, (_, i) => row(i + 10)) } });
    ctl.state.recorder.phase = 'idle';
    await tick();
    expect(live.state.walks.some((w) => w.friendship_id === 2)).toBe(true);
    expect(live.state.trail).toBeNull();
    expect(fits).not.toHaveBeenCalled();
    expect(await live.show({ source: row(2).source })).toBe(true);
});

it.each(['replaced', 'expired', 'absent'])(
    'honours a superseded full list when the displayed grant is %s',
    async (change) => {
        const { list } = setup();
        await tick();
        await live.show({ source: row(2).source, grant: row(2) });
        let answer!: (reply: Reply) => void;
        list.mockImplementationOnce(() => new Promise((done) => (answer = done)));
        void live.refresh();
        list.mockImplementationOnce(() => new Promise(() => {}));
        void live.refresh();
        const walks = Array.from({ length: 100 }, (_, i) => row(i + 10));
        if (change === 'replaced') walks[0] = { ...row(2), epoch: 2 };
        if (change === 'expired') walks[0] = { ...row(2), valid_until_ms: Date.now() - 1 };
        answer({ status: 200, body: { walks } });
        await tick();
        expect(!!live.state.trail).toBe(change === 'absent');
        expect(live.state.walks.some((w) => w.friendship_id === 2)).toBe(change === 'absent');
    },
);
it('keeps a cancelled acceptance and a hidden choice outside the discovery page without stale geometry', async () => {
    const { list, detail } = setup();
    await tick();
    const walks = Array.from({ length: 100 }, (_, i) => row(i + 10));
    let answer!: (reply: Reply) => void;
    list.mockResolvedValue({ status: 200, body: { walks } });
    list.mockImplementationOnce(() => new Promise((done) => (answer = done)));
    const showing = live.show({ source: row(2).source, grant: row(2) });
    live.cancelCamera();
    answer({ status: 200, body: { walks } });
    await tick();
    expect(await showing).toBe(false);
    expect(live.state.walks.some((w) => w.friendship_id === 2)).toBe(true);
    detail.mockClear();
    live.hide(row(2).source);
    await tick();
    expect(live.state.trail).toBeNull();
    expect(detail).not.toHaveBeenCalled();
    expect(live.state.walks.some((w) => w.friendship_id === 2)).toBe(false);
    expect(await live.show({ source: row(2).source })).toBe(true);
    expect(detail).toHaveBeenCalledOnce();
});
it('shares an account-wide wait with manual viewer reads and explicit owner actions', async () => {
    const { list, ctl } = setup();
    await tick();
    list.mockClear();
    localStorage.setItem('turlink-wait-7', String(Date.now() + 10000));
    try {
        await live.refresh();
        live.panel(true);
        expect(list).not.toHaveBeenCalled();
        const audience = vi.fn(async () => ({ status: 0 }));
        Object.assign(ctl, { uploadMode: () => 'live', sync: { audience } });
        Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });
        await live.inspect();
        expect(audience).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10000);
        await live.inspect();
        expect(audience).toHaveBeenCalled();
    } finally {
        localStorage.removeItem('turlink-wait-7');
    }
});

it.each([0, 503, 429])(
    'keeps a hidden, off-page Show choice through transient failure %s until definitive refusal',
    async (status) => {
        const { list, detail } = setup();
        await tick();
        const walks = Array.from({ length: 100 }, (_, i) => row(i + 10));
        list.mockResolvedValue({ status: 200, body: { walks } });
        expect(await live.show({ source: row(2).source, grant: row(2) })).toBe(true);
        live.hide(row(2).source);
        await tick();
        detail.mockResolvedValueOnce({ status, retryAfter: 1 });
        expect(await live.show({ source: row(2).source })).toBe(false);
        expect(live.state.trail).toBeNull();
        expect(live.state.hidden.get(row(2).source)).toEqual({
            source: row(2).source,
            uuid: row(2).uuid,
            epoch: 1,
            friendship_id: 2,
        });
        await vi.advanceTimersByTimeAsync(1100);
        expect(await live.show({ source: row(2).source })).toBe(true);
        live.hide(row(2).source);
        await tick();
        detail.mockResolvedValueOnce({ status: 404 });
        expect(await live.show({ source: row(2).source })).toBe(false);
        expect(live.state.hidden.has(row(2).source)).toBe(false);
    },
);
it('retains Hide across a fresh audience epoch only for the same source, walk and friendship', async () => {
    const { list, detail } = setup();
    await tick();
    detail.mockClear();
    live.hide(row(2).source);
    await tick();
    const revised = { ...row(2), epoch: 3 };
    list.mockResolvedValue({ status: 200, body: { walks: [revised] } });
    await live.refresh();
    expect(live.state.hidden.get(row(2).source)?.epoch).toBe(3);
    expect(detail).not.toHaveBeenCalled();
    detail.mockResolvedValueOnce({ status: 200, body: full(revised) });
    expect(await live.show({ source: row(2).source })).toBe(true);
    live.hide(row(2).source);
    await tick();
    list.mockResolvedValueOnce({ status: 200, body: { walks: [{ ...revised, friendship_id: 40 }] } });
    await live.refresh();
    expect(live.state.hidden.has(row(2).source)).toBe(false);
});
it('retries a failed silent lease read within the account allowance, with a bound and nothing past the lease', async () => {
    const reserve = vi.fn(() => Date.now());
    const { list } = setup(true, reserve);
    await tick();
    live.signal('joined');
    await live.reconcile();
    list.mockClear();
    reserve.mockClear();
    list.mockResolvedValueOnce({ status: 503 });
    await vi.advanceTimersByTimeAsync(21050);
    expect(list).toHaveBeenCalledOnce();
    expect(live.state.walks.length).toBe(2);
    await vi.advanceTimersByTimeAsync(4000);
    expect(live.state.walks.length).toBe(2);
    expect(reserve).toHaveBeenCalledTimes(2);
    list.mockResolvedValue({ status: 0 });
    await vi.advanceTimersByTimeAsync(90000);
    expect(live.state.walks).toEqual([]);
    expect(list.mock.calls.length).toBeLessThanOrEqual(5);
});

describe('a read without an answer where the page asks by itself', () => {
    async function asking() {
        const it = setup();
        await tick();
        live.signal('off');
        await live.refresh();
        expect(live.state.walks.length).toBe(2);
        it.list.mockClear();
        return it;
    }

    it.each([0, 502])('leaves the friends on the map while it is tried twice more (%i)', async (status) => {
        const { list } = await asking();
        list.mockResolvedValueOnce({ status }).mockResolvedValueOnce({ status });
        void live.refresh();
        for (const calls of [1, 2]) {
            await vi.advanceTimersByTimeAsync(calls === 1 ? 500 : 1000);
            expect(list).toHaveBeenCalledTimes(calls);
            expect(live.state.walks.length).toBe(2);
            expect(live.state.disconnected).toBe(false);
        }
        await vi.advanceTimersByTimeAsync(2000);
        expect(list).toHaveBeenCalledTimes(3);
        expect(live.state.walks.length).toBe(2);
    });

    it('keeps the trail of the friend who is shown', async () => {
        const { list } = await asking();
        expect(await live.show({ source: row(2).source })).toBe(true);
        list.mockResolvedValueOnce({ status: 0 });
        await live.refresh();
        expect(live.state.trail?.walk.source).toBe(row(2).source);
    });

    it('takes them away, and says so, when the tries have failed too', async () => {
        const { list } = await asking();
        list.mockResolvedValue({ status: 0 });
        void live.refresh();
        await vi.advanceTimersByTimeAsync(3500);
        expect(list).toHaveBeenCalledTimes(3);
        expect(live.state.walks).toEqual([]);
        expect(live.state.disconnected).toBe(true);
    });

    it('never shows one past the lease, however slow the tries are', async () => {
        const { list } = await asking();
        const left = Math.max(...live.state.walks.map((walk) => walk.valid_until_ms)) - Date.now();
        list.mockImplementation(async () => {
            await new Promise((done) => setTimeout(done, 20_000));
            return { status: 0 };
        });
        void live.refresh();
        await vi.advanceTimersByTimeAsync(left + 50);
        expect(list.mock.calls.length).toBeLessThanOrEqual(2);
        expect(live.state.walks).toEqual([]);
    });

    it.each([401, 403, 404, 429])('takes them away at once at a refusal (%i)', async (status) => {
        const { list } = await asking();
        list.mockResolvedValue({ status });
        await live.refresh();
        expect(live.state.walks).toEqual([]);
    });

    it('takes them away at once when a hint said that something had changed', async () => {
        const { list } = setup();
        await tick();
        live.signal('joined');
        await live.reconcile();
        list.mockResolvedValue({ status: 0 });
        live.signal('changed');
        await live.reconcile();
        expect(live.state.walks).toEqual([]);
    });
});

it('keeps Hide through an in-flight lease expiry followed by silent renewal, until actual removal', async () => {
    const { list } = setup();
    await tick();
    live.hide(row(2).source);
    await tick();
    const short = { ...row(2), valid_until_ms: Date.now() + 200 };
    list.mockImplementationOnce(async () => {
        await new Promise((done) => setTimeout(done, 300));
        return { status: 200, body: { walks: [short] } };
    });
    const read = live.refresh();
    await vi.advanceTimersByTimeAsync(300);
    await read;
    expect(live.state.walks).toEqual([]);
    expect(live.state.hidden.has(short.source)).toBe(true);
    await live.refresh();
    expect(live.state.hidden.has(short.source)).toBe(true);
    list.mockResolvedValueOnce({ status: 200, body: { walks: [] } });
    await live.refresh();
    expect(live.state.hidden.has(short.source)).toBe(false);
});

it.each([false, true])(
    'renews a selected trail across an audience edit without moving the camera (outside page %s)',
    async (outside) => {
        const { list, detail } = setup();
        await tick();
        const camera = vi.fn();
        const unwatch = watch(() => live.state.camera, camera, { flush: 'sync' });
        expect(await live.show({ source: row(2).source })).toBe(true);
        camera.mockClear();
        detail.mockClear();
        const revised = { ...row(2), epoch: 3 };
        const other = Array.from({ length: 100 }, (_, i) => row(i + 10));
        list.mockResolvedValueOnce({ status: 200, body: { walks: outside ? other : [revised] } });
        detail.mockResolvedValueOnce({ status: 200, body: full(revised) });
        live.signal('changed');
        await live.reconcile();
        expect(live.state.trail?.walk.epoch).toBe(3);
        expect(detail).toHaveBeenCalledOnce();
        expect(camera).not.toHaveBeenCalled();
        list.mockResolvedValueOnce({ status: 200, body: { walks: [{ ...revised, friendship_id: 42, epoch: 4 }] } });
        await live.refresh();
        expect(live.state.trail).toBeNull();
        expect(detail).toHaveBeenCalledOnce();
        expect(camera).not.toHaveBeenCalled();
        unwatch();
    },
);

it('reauthorizes an established trail when the audience changes between discovery and detail, without fitting', async () => {
    const { list, detail } = setup();
    await tick();
    expect(await live.show({ source: row(2).source })).toBe(true);
    const fits = vi.spyOn(live, 'fitted');
    list.mockResolvedValueOnce({ status: 200, body: { walks: [row(2, 2)] } });
    const revised = { ...row(2, 3), epoch: 3 };
    detail.mockResolvedValueOnce({ status: 200, body: full(revised) });
    await live.refresh();
    expect(live.state.trail?.walk.epoch).toBe(3);
    list.mockResolvedValueOnce({ status: 200, body: { walks: [revised] } });
    await live.refresh();
    expect(live.state.trail?.walk.epoch).toBe(3);
    expect(fits).not.toHaveBeenCalled();
});
it.each(['list', 'detail'])(
    'removes a selected friend during %s without suspending the other walker',
    async (stage) => {
        const { list, detail } = setup();
        await tick();
        live.signal('joined');
        expect(await live.show({ source: row(2).source })).toBe(true);
        const revised = row(2, 2);
        const batch = { status: 200, body: { walks: [row(1, 2), revised] } };
        let resume!: (reply: Reply) => void;
        const held = new Promise<Reply>((done) => (resume = done));
        if (stage === 'detail') {
            list.mockResolvedValueOnce(batch);
            detail.mockImplementationOnce(() => held);
        } else list.mockImplementationOnce(() => held);
        live.signal('changed');
        const reading = live.reconcile();
        await tick();
        live.relationships([1]);
        expect(live.state.walks.map((w) => w.friendship_id)).toEqual([1]);
        expect(live.state.trail).toBeNull();
        resume(stage === 'detail' ? { status: 200, body: full(revised) } : batch);
        await reading;
        expect(live.state.walks.map((w) => w.friendship_id)).toEqual([1]);
        expect(live.state.rechecking).toBe(false);
        expect(live.state.trail).toBeNull();
        expect(live.needsDetail()).toBe(false);
        list.mockResolvedValueOnce({ status: 200, body: { walks: [row(1, 3)] } });
        await vi.advanceTimersByTimeAsync(21001);
        expect(live.state.walks[0]?.projection_version).toBe(3);
    },
);
it('keeps Stop available while a recovered publication is being verified and after a failed inspection', async () => {
    const { ctl } = setup();
    await tick();
    let respond!: (reply: Reply) => void;
    const audience = vi.fn(() => new Promise<Reply>((done) => (respond = done)));
    const stopSharing = vi.fn(async () => ({ status: 204 }));
    Object.assign(ctl, { uploadMode: () => 'live', sync: { audience, stopSharing } });
    const uuid = row(1).uuid;
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid } });
    Object.assign(ctl.state, { trips: [{ uuid, publication: { epoch: 1, stopping: false } }] });
    await tick();
    expect(audience).toHaveBeenCalledOnce();
    expect(live.state.sharing).toBe(true);
    expect(live.state.owner).toBeNull();
    respond({ status: 503 });
    await tick();
    expect(live.state.sharing).toBe(true);
    expect(live.state.ownerFailed).toBe(true);
    await live.stop();
    expect(stopSharing).toHaveBeenCalledOnce();
    expect(live.state.sharing).toBe(false);
});
it('replaces a pending audience reservation with viewer recovery when leaving a walk', async () => {
    const reserve = vi.fn(() => Date.now() + 1000);
    const { ctl, list } = setup(true, reserve);
    const audience = vi.fn(async () => ({ status: 503 }));
    Object.assign(ctl, { uploadMode: () => 'live', sync: { audience } });
    const uuid = row(1).uuid;
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid } });
    Object.assign(ctl.state, { trips: [{ uuid, publication: { epoch: 1, stopping: false } }] });
    await tick();
    reserve.mockClear();
    Object.assign(ctl.state.recorder, { phase: 'idle', trip: null });
    await vi.advanceTimersByTimeAsync(1001);
    expect(reserve.mock.calls).toEqual([[1], [1]]);
    expect(list).toHaveBeenCalledOnce();
    expect(audience).not.toHaveBeenCalled();
    expect(live.state.walks).toHaveLength(2);
});

it('retains Stop on recovering an interrupted confirmation without treating it as verified consent', async () => {
    const { ctl } = setup();
    await tick();
    const uuid = row(1).uuid;
    const audience = vi.fn(async () => ({ status: 503 }));
    const stopSharing = vi.fn(async () => ({ status: 204 }));
    Object.assign(ctl, { uploadMode: () => 'live', sync: { audience, stopSharing } });
    Object.assign(ctl.state.recorder, { phase: 'resume', trip: { uuid } });
    Object.assign(ctl.state, {
        trips: [{ uuid, publication: { epoch: 2, priorEpoch: 1, stopping: true, preparing: true } }],
    });
    await tick();
    expect(live.state.owner).toBeNull();
    expect(live.state.sharing).toBe(true);
    expect(live.eligible()).toBe(false);
    expect(stopSharing).not.toHaveBeenCalled();
    await live.stop();
    expect(stopSharing).toHaveBeenCalledOnce();
    expect(live.state.sharing).toBe(false);
});

it.each(['revoked', 'replaced'])(
    'keeps the short link across local edits and forgets it when %s elsewhere',
    async (change) => {
        const { ctl } = setup();
        await tick();
        vi.stubGlobal('navigator', { locks: {}, onLine: true });
        const original = {
            generation: 'a'.repeat(64),
            version: 'b'.repeat(64),
            epoch: 1,
            consent_epoch: 1,
            pulse: 1,
            active: true,
            audience: [{ id: 1, state: 'accepted' as const }],
            server_ms: Date.now(),
            grant_until_ms: Date.now() + 100000,
            source_until_ms: Date.now() + 30000,
        };
        const updated = {
            ...original,
            epoch: 2,
            consent_epoch: 2,
            version: 'c'.repeat(64),
            public_mask: 1,
            public_has_route: true,
            public_viewers: 2,
        };
        const route: [number, number][][] = [
            [
                [7, 60],
                [8, 60],
            ],
        ];
        const short = 'a_-Z' + 'y'.repeat(18);
        const receipt = { ...updated, public_code: 'd'.repeat(64), public_short_code: short };
        const audience = vi.fn(async (): Promise<Reply> => ({ status: 200, body: original }));
        const shareWalk = vi.fn(async (): Promise<Reply> => ({ status: 200, body: receipt }));
        Object.assign(ctl, {
            uploadMode: () => 'live',
            sync: { audience, shareWalk },
        });
        Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row(1).uuid } });
        Object.assign(ctl.state, { trips: [{ uuid: row(1).uuid, device: { generation: original.generation } }] });
        try {
            await live.inspect();
            expect(live.publicCode()).toBeUndefined();
            audience.mockResolvedValue({ status: 200, body: updated });
            const result = await live.share(original, { public_mask: 1, route });
            expect(result.body).not.toHaveProperty('public_code');
            expect(result.body).not.toHaveProperty('public_short_code');
            expect(live.publicCode()).toBe(short);
            await live.inspect();
            expect(live.publicCode()).toBe(short);
            expect(live.publicRoute()).toBe(route);
            expect(live.state.owner?.public_viewers).toBe(2);
            const local = { ...updated, epoch: 3, consent_epoch: 3, version: 'e'.repeat(64) };
            shareWalk.mockResolvedValueOnce({ status: 200, body: local });
            audience.mockResolvedValue({ status: 200, body: local });
            await live.share(updated, { mode: 'selected', friends: [1] });
            expect(live.publicCode()).toBe(short);
            expect(live.publicRoute()).toBe(route);
            // A second tab can revoke and recreate the same choices between two inspections.
            const other = change === 'revoked' ? { public_mask: 0, public_has_route: false } : {};
            audience.mockResolvedValueOnce({
                status: 200,
                body: { ...local, ...other, epoch: 5, consent_epoch: 5, version: 'f'.repeat(64) },
            });
            await live.inspect();
            expect(live.publicCode()).toBeUndefined();
            expect(live.publicRoute()).toBeUndefined();
            await live.inspect();
            expect(live.publicCode()).toBeUndefined();
        } finally {
            vi.unstubAllGlobals();
        }
    },
);

it('retires old recipients before releasing the write when the replacement inspection stalls', async () => {
    const { ctl } = setup();
    await tick();
    vi.stubGlobal('navigator', { locks: {}, onLine: true });
    const owner = {
        generation: 'a'.repeat(64),
        version: 'b'.repeat(64),
        epoch: 1,
        consent_epoch: 1,
        pulse: 1,
        active: true,
        audience: [{ id: 1, state: 'accepted' as const }],
        server_ms: Date.now(),
        grant_until_ms: Date.now() + 100000,
        source_until_ms: Date.now() + 30000,
    };
    const confirmed = {
        ...owner,
        epoch: 2,
        consent_epoch: 2,
        version: 'c'.repeat(64),
        server_ms: Date.now() - 600000,
        source_until_ms: Date.now() - 599000,
        audience: [{ id: 2, state: 'accepted' }],
    };
    const audience = vi.fn(async (): Promise<Reply> => ({ status: 200, body: owner }));
    Object.assign(ctl, {
        uploadMode: () => 'live',
        sync: { audience, shareWalk: async () => ({ status: 200, body: confirmed }) },
    });
    Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row(1).uuid } });
    Object.assign(ctl.state, { trips: [{ uuid: row(1).uuid, device: { generation: owner.generation } }] });
    try {
        await live.inspect();
        let release!: (reply: Reply) => void;
        audience.mockImplementationOnce(() => new Promise((done) => (release = done)));
        const accepted = vi.fn();
        const writing = live.share(owner, { mode: 'selected', friends: [2] }, accepted);
        await tick();
        expect(accepted).toHaveBeenCalledOnce();
        expect(live.state.working).toBe(false);
        expect(live.state.owner?.audience).toEqual(confirmed.audience);
        Object.assign(ctl.state, {
            trips: [
                {
                    uuid: row().uuid,
                    device: { generation: owner.generation },
                    publication: { generation: owner.generation, permit: 'new', epoch: 2, stopping: false },
                },
            ],
        });
        await tick();
        expect(live.state.owner?.audience).toEqual(confirmed.audience);
        await vi.advanceTimersByTimeAsync(1001);
        expect(live.state.owner).toBeNull();
        release({ status: 503 });
        await writing;
        expect(live.state.owner).toBeNull();
        expect(live.state.sharing).toBe(true);
    } finally {
        vi.unstubAllGlobals();
    }
});
it.each(['discovery', 'detail'])(
    'keeps a selection across an epoch change during Recenter at %s without transferring the fit',
    async (stage) => {
        const { list, detail } = setup();
        await tick();
        expect(await live.show({ source: row(2).source })).toBe(true);
        const fits = vi.spyOn(live, 'fitted');
        const changed = { ...row(2, 2), epoch: 2 };
        list.mockResolvedValueOnce({ status: 200, body: { walks: [stage === 'discovery' ? changed : row(2, 2)] } });
        detail.mockResolvedValueOnce({ status: 200, body: full(changed) });
        expect(await live.show({ source: row(2).source })).toBe(false);
        expect(live.state.trail?.walk.epoch).toBe(2);
        list.mockResolvedValueOnce({ status: 200, body: { walks: [changed] } });
        await live.refresh();
        expect(live.state.trail?.walk.epoch).toBe(2);
        expect(fits).not.toHaveBeenCalled();
    },
);
it.each(['cooldown', 'disconnected'])(
    'hides just one source locally with unrelated authorized geometry during %s',
    async (reason) => {
        const { list } = setup();
        await tick();
        if (reason === 'cooldown') live.signal('joined');
        expect(await live.show({ source: row(2).source })).toBe(true);
        const held = live.state.trail;
        list.mockClear();
        list.mockResolvedValue({ status: 503 });
        if (reason === 'cooldown') live.throttle(60);
        live.hide(row(1).source);
        await tick();
        expect(list).not.toHaveBeenCalled();
        expect(live.state.trail).toBe(held);
        expect(live.state.walks.map((w) => w.friendship_id)).toEqual([2]);
        await vi.advanceTimersByTimeAsync(30001);
        expect(live.state.trail).toBeNull();
    },
);
it('times out a stalled renderer and excludes its late installation after explicit recovery', async () => {
    setup(false);
    const installed = vi.fn();
    let release!: () => void;
    const delay = new Promise<void>((done) => (release = done));
    let calls = 0;
    const mount = async (current: () => boolean) => {
        const n = ++calls;
        if (n === 1) await delay;
        if (current()) installed(n);
    };
    void live.renderer(mount);
    const showing = live.show({ source: row(2).source });
    await vi.advanceTimersByTimeAsync(15001);
    expect(live.state.rendererFailed).toBe(true);
    expect(await showing).toBe(false);
    await live.retryRenderer();
    expect(live.state.rendererFailed).toBe(false);
    release();
    await tick();
    expect(installed).toHaveBeenCalledExactlyOnceWith(2);
});

it('does not restore a hidden location when an unrelated detail finishes', async () => {
    const { detail } = setup();
    await tick();
    let release!: (reply: Reply) => void;
    detail.mockImplementationOnce(() => new Promise((done) => (release = done)));
    const showing = live.show({ source: row(2).source });
    await tick();
    live.hide(row(1).source);
    release({ status: 200, body: full(row(2)) });
    expect(await showing).toBe(true);
    expect(live.state.trail?.walk.source).toBe(row(2).source);
    expect(live.state.walks.map((w) => w.friendship_id)).toEqual([2]);
});

it.each(['list', 'detail'])(
    'preserves the previous selection when Recenter fails during %s and retries without moving',
    async (stage) => {
        const { list, detail } = setup();
        await tick();
        live.signal('joined');
        expect(await live.show({ source: row(2).source })).toBe(true);
        const fit = vi.spyOn(live, 'fitted');
        if (stage === 'list') list.mockResolvedValueOnce({ status: 503 });
        else {
            list.mockResolvedValueOnce({ status: 200, body: { walks: [row(2, 2)] } });
            detail.mockResolvedValueOnce({ status: 503 });
        }
        expect(await live.show({ source: row(2).source })).toBe(false);
        // A lost list leaves what is shown until it has been asked for again. A lost trail is no longer the newest one.
        expect(live.state.trail?.walk.source).toBe(stage === 'list' ? row(2).source : undefined);
        await vi.advanceTimersByTimeAsync(1001);
        expect(live.state.trail?.walk.source).toBe(row(2).source);
        expect(live.state.deferred).toBe(false);
        expect(fit).not.toHaveBeenCalled();
    },
);
it('keeps a failed first Show deferred through reconnect, without creating a selection', async () => {
    const { list } = setup();
    await tick();
    live.signal('joined');
    list.mockResolvedValueOnce({ status: 503 });
    expect(await live.show({ source: row(2).source })).toBe(false);
    await vi.advanceTimersByTimeAsync(1001);
    expect(live.state.trail).toBeNull();
    expect(live.state.deferred).toBe(true);
    expect(live.state.camera).toBeNull();
});
it('keeps an unrelated short lease recheck queued across Hide', async () => {
    const { list } = setup();
    await tick();
    live.signal('joined');
    expect(await live.show({ source: row(2).source })).toBe(true);
    const short = () => ({ status: 200, body: { walks: [{ ...row(), valid_until_ms: Date.now() + 200 }, row(2)] } });
    list.mockImplementationOnce(async () => short());
    list.mockImplementationOnce(async () => short());
    await live.reconcile();
    await vi.advanceTimersByTimeAsync(401);
    expect(live.state.walks.map((w) => w.friendship_id)).toEqual([2]);
    list.mockClear();
    live.hide(row(2).source);
    await vi.advanceTimersByTimeAsync(2850);
    expect(list).toHaveBeenCalledOnce();
    expect(live.state.walks.map((w) => w.friendship_id)).toEqual([1]);
});

it.each([0, 412, 429, 503])(
    'retires a stale audience on uncertain offer verification %i only after durable evidence',
    async (status) => {
        const { ctl } = setup();
        const owner = {
            generation: 'a'.repeat(64),
            version: 'b'.repeat(64),
            epoch: 1,
            consent_epoch: 1,
            pulse: 1,
            active: true,
            audience: [{ id: 1, state: 'accepted' as const }],
            server_ms: Date.now(),
            grant_until_ms: Date.now() + 20000,
            source_until_ms: Date.now() + 20000,
        };

        vi.stubGlobal('navigator', { locks: {}, onLine: true });
        const audience = vi.fn(async () => ({ status: 200, body: owner }));
        const withdrawalPending = vi.fn(async () => true);
        Object.assign(ctl, {
            uploadMode: () => 'live',
            withdrawalPending,
            sync: { audience, shareWalk: async () => ({ status }) },
        });
        Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });
        Object.assign(ctl.state, { trips: [{ uuid: row().uuid, device: { generation: owner.generation } }] });
        try {
            await live.inspect();
            audience.mockClear();
            await live.share(owner, { mode: 'all', friends: [1] });
            expect(live.state.stopping).toBe(true);
            expect(live.state.owner).toBeNull();
            expect(audience).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
            notices!.forgetStop(row().uuid);
        }
    },
);
it('keeps another visible lease renewal when Hide falls just before it', async () => {
    const { list } = setup();
    await tick();
    live.signal('joined');
    list.mockImplementation(async () => ({ status: 200, body: { walks: [row(), row(2)] } }));
    await live.reconcile();
    await vi.advanceTimersByTimeAsync(20500);
    list.mockClear();
    live.hide(row(2).source);
    await vi.advanceTimersByTimeAsync(501);
    expect(list).toHaveBeenCalledOnce();
    expect(live.state.walks.map((w) => w.friendship_id)).toEqual([1]);
});

it('one tab expiring a notice never overwrites another walk saved in a second tab', async () => {
    const { ctl } = setup();
    const other = createWithdrawals(
        ctl.state,
        () => true,
        async () => undefined,
    );
    const first = row().uuid;
    const second = row(2).uuid;
    try {
        notices!.rememberStop(first, Date.now() + 100);
        other.rememberStop(second, null);
        await vi.advanceTimersByTimeAsync(120001);
        expect(localStorage.getItem('turlink-stop-notices-7:' + first)).toBeNull();
        expect(localStorage.getItem('turlink-stop-notices-7:' + second)).toBe('null');
    } finally {
        other.forgetStop(second);
        other.dispose();
    }
});

it.each([true, false])(
    'quarantines an ambiguous offer until device verification recovers (pending %s)',
    async (pending) => {
        const { ctl } = setup();
        const owner = {
            generation: 'a'.repeat(64),
            version: 'b'.repeat(64),
            epoch: 1,
            consent_epoch: 1,
            pulse: 1,
            active: true,
            audience: [{ id: 1, state: 'accepted' as const }],
            server_ms: Date.now(),
            grant_until_ms: Date.now() + 20000,
            source_until_ms: Date.now() + 20000,
        };

        vi.stubGlobal('navigator', { locks: {}, onLine: true });
        const audience = vi.fn(async () => ({ status: 200, body: owner }));
        const withdrawalPending = vi
            .fn(async () => pending)
            .mockRejectedValueOnce(new Error('busy'))
            .mockRejectedValueOnce(new Error('busy'));
        Object.assign(ctl, {
            uploadMode: () => 'live',
            withdrawalPending,
            sync: { audience, shareWalk: async () => ({ status: 503 }) },
        });
        Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });
        Object.assign(ctl.state, { trips: [{ uuid: row().uuid, device: { generation: owner.generation } }] });

        try {
            await live.inspect();
            audience.mockClear();
            await live.share(owner, { mode: 'all', friends: [1] });
            expect(live.state.owner).toBeNull();
            expect(live.state.sharing).toBe(true);
            expect(live.state.stopping).toBe(false);
            await live.inspect();
            expect(audience).not.toHaveBeenCalled();
            expect(live.state.owner).toBeNull();
            await live.inspect();
            expect(live.state.stopping).toBe(pending);
            expect(live.state.owner?.active).toBe(pending ? undefined : true);
        } finally {
            vi.unstubAllGlobals();
            notices!.forgetStop(row().uuid);
        }
    },
);
it('arms a regular renewal after hiding the only short lease', async () => {
    const { list } = setup();
    await tick();
    live.signal('joined');
    list.mockImplementation(async () => ({
        status: 200,
        body: { walks: [{ ...row(), valid_until_ms: Date.now() + 5000 }, row(2)] },
    }));
    await live.reconcile();
    list.mockClear();
    live.hide(row().source);
    await vi.advanceTimersByTimeAsync(20999);
    expect(list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(list).toHaveBeenCalledOnce();
    expect(live.state.walks.map((w) => w.friendship_id)).toEqual([2]);
});

it.each(['resume', 'submit'])('rechecks the verified owner clock anchor at %s', async (action) => {
    vi.stubGlobal('navigator', { locks: {}, onLine: true });
    try {
        const { ctl } = setup(true, () => Date.now() + 10000, 'recording');
        const owner = {
            version: 'b'.repeat(64),
            generation: 'a'.repeat(64),
            epoch: 1,
            consent_epoch: 1,
            pulse: 0,
            active: true,
            audience: [{ id: 1, state: 'accepted' as const }],
            server_ms: Date.now(),
            grant_until_ms: Date.now() + 4000,
            source_until_ms: Date.now() + 30000,
        };
        const shareWalk = vi.fn(async () => ({ status: 0 }));
        Object.assign(ctl, {
            uploadMode: () => 'live',
            withdrawalPending: async () => false,
            sync: { audience: async () => ({ status: 200, body: owner }), shareWalk },
        });
        Object.assign(ctl.state.recorder, { trip: { uuid: row().uuid } });
        Object.assign(ctl.state, { trips: [{ uuid: row().uuid, device: { generation: owner.generation } }] });
        await live.inspect();
        expect(live.eligible()).toBe(true);
        vi.setSystemTime(Date.now() + 60000);
        if (action === 'resume') window.dispatchEvent(new Event('pageshow'));
        else await live.share(owner, { mode: 'selected', friends: [1] });
        expect(shareWalk).not.toHaveBeenCalled();
        expect(live.state.owner).toBeNull();
        expect(live.state.sharing).toBe(true);
    } finally {
        vi.unstubAllGlobals();
    }
});

it.each(['grant_until_ms', 'source_until_ms'] as const)(
    'clears the owner audience at the earlier %s even during a delayed budgeted read',
    async (field) => {
        const reserve = vi.fn(() => Date.now() + 5000);
        const { ctl } = setup(true, reserve, 'recording');
        const owner = {
            version: 'b'.repeat(64),
            generation: 'a'.repeat(64),
            epoch: 1,
            consent_epoch: 1,
            pulse: 0,
            active: true,
            audience: [{ id: 1, state: 'accepted' }],
            server_ms: Date.now(),
            grant_until_ms: Date.now() + 10000,
            source_until_ms: Date.now() + 5000,
        };
        const audience = vi.fn(async (): Promise<Reply> => ({ status: 200, body: owner }));
        Object.assign(ctl, {
            uploadMode: () => 'live',
            sync: { audience, stopSharing: async () => ({ status: 204 }) },
        });
        Object.assign(ctl.state.recorder, { phase: 'recording', trip: { uuid: row().uuid } });

        const skew = field === 'grant_until_ms' ? 600000 : -600000;
        owner.server_ms += skew;
        owner.source_until_ms += skew;
        owner.grant_until_ms += skew;
        owner[field] = owner.server_ms + 1000;
        audience.mockImplementation(async () => ({ status: 200, body: { ...owner, server_ms: Date.now() + skew } }));
        let finish!: () => void;
        audience.mockImplementationOnce(
            () => new Promise((done) => (finish = () => done({ status: 200, body: owner }))),
        );
        const reading = live.inspect();
        await tick();
        await vi.advanceTimersByTimeAsync(300);
        finish();
        await reading;
        expect(live.state.owner?.active).toBe(true);
        await vi.advanceTimersByTimeAsync(701);
        expect(live.state.owner).toBeNull();
        expect(live.state.sharing).toBe(true);
        expect(audience).toHaveBeenCalledOnce();
        expect(reserve).toHaveBeenCalledWith(1);
        await vi.advanceTimersByTimeAsync(5001);
        expect(audience).toHaveBeenCalledTimes(2);
        expect(live.state.owner).toBeNull();
        expect(live.state.sharing).toBe(true);
    },
);
it.each([0, 503, 200])('keeps unrelated authorized markers when the selected detail fails (%s)', async (status) => {
    const { detail } = setup();
    await tick();
    detail.mockResolvedValueOnce({ status, body: { ...full(row(2)), chunks: [{}] } });
    expect(await live.show({ source: row(2).source })).toBe(false);
    expect(live.state.walks.map((w) => w.friendship_id)).toEqual([1]);
    expect(live.state.trail).toBeNull();
    expect(live.state.camera).toBeNull();
    await vi.advanceTimersByTimeAsync(30001);
    expect(live.state.walks).toEqual([]);
});
