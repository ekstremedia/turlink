// The viewer's permission is a lease. Drive the real component clock and requests without a WebGL context.
import { reactive } from 'vue';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import messages from '../../lang/en.json';
import Controls from '../../resources/js/mark/Controls.vue';
import { selection } from '../../resources/js/mark/replay';
import { channelName } from '../../resources/js/mark/access';
import { mountVapor, unmountVapor } from './mount';

const draw = vi.fn((_frame: { pick: number[] }, painted?: () => void) => painted?.());
const clear = vi.fn();
vi.mock('../../resources/js/mark/overlay', () => ({
    overlay: () => ({ draw, clear, dispose: vi.fn(), find: vi.fn() }),
}));
const distance = vi.fn(() => 100);
vi.mock('../../resources/js/record/core', () => ({ recordCore: async () => ({ distance }) }));

const trip = {
    uuid: '84780b02-e908-411c-941c-564cc2d86af4',
    owner: { username: 'mark_skog' },
    access: 'friend',
    cut: { start_m: 100, end_m: 100, empty: false },
    gpx: false,
    ended_at_ms: 201000,
};
const track = { count: 2, t: [1000, 201000], lon: [0, 10], lat: [1, 1], starts: [] };
const good = () => ({ status: 200, headers: new Headers(), json: async () => ({ trip, track, mark_preview: true }) });
const read = vi.fn(async (_url: string, _init: RequestInit): Promise<{ status: number; json(): Promise<unknown> }> =>
    good(),
);
const refused = vi.fn(() => localStorage.removeItem('turlink-account-id'));
const forgetPreview = vi.fn();

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.stubGlobal('fetch', read);
    localStorage.setItem('turlink-account', '1');
    localStorage.setItem('turlink-account-id', '34');
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.clear();
    Reflect.deleteProperty(document, 'hidden');
});

async function start(eligible = true) {
    const state = reactive({ account: { kind: 'account', me: { user: { id: 34 } } } });
    const trips = reactive({
        state: {
            review: { status: 'ready', uuid: trip.uuid, trip: { shared: { gpx: false }, preview: eligible } } as
                | object
                | null,
            shared: [{ uuid: trip.uuid, preview: selection(trip) }],
        },
        forgetPreview,
        closeReview() {
            this.state.review = null;
        },
    });
    const ctl = { trips, state, refused };
    const host = mountVapor(Controls, { map: {}, ctl, locale: 'en', messages });
    const button = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="mark-' + id + '"]')!;
    button('start')?.click();
    await vi.advanceTimersByTimeAsync(0);
    return { button, host, state, ctl };
}

it('keeps a matching username and cut without a verified DEV reservation in ordinary review', async () => {
    const { button } = await start(false);
    expect(button('start')).toBeNull();
    expect(read).not.toHaveBeenCalled();
});
it('returns keyboard focus to the failure and then the ordinary record button', async () => {
    const record = document.createElement('button');
    record.dataset.testid = 'map-record';
    document.body.append(record);
    read.mockResolvedValueOnce({ status: 404, json: async () => ({}) });
    const { button } = await start();
    expect(document.activeElement).toBe(button('failed'));
    button('failed').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.activeElement).toBe(record);
});
it('reads only the viewer cut every 10 seconds including when paused and changes speed without a request', async () => {
    const { button } = await start();
    expect(draw.mock.lastCall![0].pick).toEqual([5, 1]);
    await vi.advanceTimersByTimeAsync(1000);
    button('speed').click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(draw.mock.lastCall![0].pick[0]).toBeCloseTo(5.3);
    button('pause').click();
    const calls = draw.mock.calls.length;
    await vi.advanceTimersByTimeAsync(58000);
    expect(draw).toHaveBeenCalledTimes(calls);
    expect(read).toHaveBeenCalledTimes(7);
    expect(distance).toHaveBeenCalledTimes(1);
    for (const [path, options] of read.mock.calls) {
        expect(path).toBe('/account/trips/' + trip.uuid);
        expect(options).toMatchObject({
            headers: { 'X-Mark-Preview': '1', 'X-Expected-Account': '34' },
            credentials: 'same-origin',
            cache: 'no-store',
            mode: 'same-origin',
            redirect: 'error',
        });
    }
});

it('removes geometry while hidden, rechecks before drawing on focus and refuses a changed cut', async () => {
    const { button } = await start();
    const visibility = (hidden: boolean) => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
        document.dispatchEvent(new Event('visibilitychange'));
    };
    visibility(true);
    expect(clear).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(draw).toHaveBeenCalledTimes(1);
    visibility(false);
    expect(draw).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(draw).toHaveBeenCalledTimes(2);
    read.mockResolvedValueOnce({
        status: 200,
        json: async () => ({ mark_preview: true, trip: { ...trip, cut: { ...trip.cut, start_m: 300 } }, track }),
    });
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(11000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(draw).toHaveBeenCalledTimes(2);
    expect(button('stop')).toBeNull();
});

for (const change of ['local change', 'account switch', 'sign out', 'navigation', 'unmount', 'stop']) {
    it('drops an outstanding check immediately on ' + change + ' and never repaints from its late reply', async () => {
        const { host, button, state } = await start();
        let finish!: (value: ReturnType<typeof good>) => void;
        read.mockImplementationOnce(() => new Promise((done) => (finish = done)));
        await vi.advanceTimersByTimeAsync(10000);
        const signal = read.mock.lastCall![1].signal!;
        expect(signal.aborted).toBe(false);
        if (change === 'local change') window.dispatchEvent(new Event(channelName));
        if (change === 'account switch') state.account.me.user.id++;
        if (change === 'sign out') window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account' }));
        if (change === 'navigation') window.dispatchEvent(new Event('pagehide'));
        if (change === 'unmount') unmountVapor(host);
        if (change === 'stop') button('stop').click();
        // A 401 must still be drained even though painting is already cancelled.
        expect(signal.aborted).toBe(false);
        expect(clear).toHaveBeenCalled();
        const calls = draw.mock.calls.length;
        finish(good());
        await vi.advanceTimersByTimeAsync(12000);
        expect(signal.aborted).toBe(true);
        expect(draw).toHaveBeenCalledTimes(calls);
        expect(read).toHaveBeenCalledTimes(2);
    });
}

it('stops after a failed check, a changed track or a deadline even when the transport ignores abort', async () => {
    for (const issue of ['refusal', 'geometry', 'uncertified', 'timeout']) {
        forgetPreview.mockClear();
        const { host, button } = await start();
        if (issue === 'timeout')
            read.mockImplementationOnce(() => new Promise((done) => setTimeout(() => done(good()), 6000)));
        else
            read.mockResolvedValueOnce({
                status: issue === 'refusal' ? 404 : 200,
                json: async () => ({
                    mark_preview: issue !== 'uncertified',
                    trip,
                    track: issue === 'geometry' ? { ...track, lon: [0, 5] } : track,
                }),
            });
        await vi.advanceTimersByTimeAsync(17000);
        expect(button('stop')).toBeNull();
        expect(host.textContent).toContain(messages['preview.failed']);
        expect(forgetPreview, issue).toHaveBeenCalledWith(trip.uuid);
        expect(clear).toHaveBeenCalled();
        unmountVapor(host);
    }
});

it('delivers a deleted-account signal only for the still-current browser session', async () => {
    for (const stale of [true, false]) {
        localStorage.removeItem('turlink-account-generation');
        const { host } = await start();
        read.mockResolvedValueOnce({
            status: 401,
            json: async () => {
                if (stale) localStorage.setItem('turlink-account-generation', '1');
                return { message: 'api.error.account_deleted' };
            },
        });
        await vi.advanceTimersByTimeAsync(10000);
        expect(refused).toHaveBeenCalledTimes(stale ? 0 : 1);
        expect(host.querySelector('[role=alert]')).not.toBeNull();
        unmountVapor(host);
    }
    expect(refused).toHaveBeenCalledWith('api.error.account_deleted', 34, 0);
});
it('keeps replay usable if the browser refuses to create a cross-tab channel', async () => {
    vi.stubGlobal(
        'BroadcastChannel',
        class {
            constructor() {
                throw new Error('blocked');
            }
        },
    );
    const { button } = await start();
    expect(button('pause').disabled).toBe(false);
});

for (const stale of ['stop', 'focus', 'timeout', 'unmount', 'new-generation', 'logout', 'switched']) {
    it('honours an in-flight deletion after ' + stale + ' only for the original viewer', async () => {
        let finish!: () => void;
        const body = new Promise<void>((done) => (finish = done));
        const { host, button } = await start();
        let send!: () => void;
        const headers = new Promise<void>((done) => (send = done));
        read.mockImplementationOnce(async () => {
            if (stale === 'stop') await headers;
            return {
                status: 401,
                json: async () => {
                    await body;
                    return { message: 'api.error.account_deleted' };
                },
            };
        });
        await vi.advanceTimersByTimeAsync(10000);
        if (stale === 'stop') {
            button('stop').click();
            send();
        } else expect(button('stop')).toBeNull();
        if (stale === 'focus') window.dispatchEvent(new Event('focus'));
        if (stale === 'timeout') await vi.advanceTimersByTimeAsync(5100);
        if (stale === 'unmount') unmountVapor(host);
        if (stale === 'new-generation') localStorage.setItem('turlink-account-generation', '1');
        if (stale === 'logout' || stale === 'switched') {
            localStorage.setItem('turlink-account-generation', stale === 'logout' ? '1' : '2');
            if (stale === 'switched') localStorage.setItem('turlink-account-id', '35');
            else {
                localStorage.removeItem('turlink-account');
                localStorage.removeItem('turlink-account-id');
            }
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(2);
        const painted = draw.mock.calls.length;
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(refused).toHaveBeenCalledTimes(['new-generation', 'logout', 'switched'].includes(stale) ? 0 : 1);
        expect(draw).toHaveBeenCalledTimes(painted);
        expect(read).toHaveBeenCalledTimes(2);
    });
}
it('forgets only the selected cut and announces a local invalidation while focus is inside replay', async () => {
    const { button } = await start();
    button('pause').focus();
    window.dispatchEvent(new Event(channelName));
    await vi.advanceTimersByTimeAsync(0);
    expect(forgetPreview).toHaveBeenCalledWith(trip.uuid);
    expect(document.activeElement).toBe(button('failed'));
    expect(button('failed').closest('[role=alert]')).toBeTruthy();
});

it('bounds focus renewals behind stalled headers and releases the next review after the drain deadline', async () => {
    const { host } = await start();
    read.mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(10000);
    const request = read.mock.lastCall![1].signal!;
    for (let i = 0; i < 100; i++) window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(16000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(request.aborted).toBe(true);
    unmountVapor(host);
    const { button } = await start();
    expect(button('pause').disabled).toBe(false);
    expect(read).toHaveBeenCalledTimes(3);
});

it('ignores unrelated outgoing shares and clears a revoked cut even after Stop', async () => {
    const { button } = await start();
    window.dispatchEvent(new CustomEvent(channelName, { detail: 'someone-else' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(button('stop')).not.toBeNull();
    expect(forgetPreview).not.toHaveBeenCalled();
    button('stop').click();
    window.dispatchEvent(new CustomEvent(channelName, { detail: trip.uuid }));
    expect(forgetPreview).toHaveBeenCalledWith(trip.uuid);
});

it('delivers a concurrent upload deletion before a plain replay refusal can clear its owner', async () => {
    const { observeSession } = await import('../../resources/js/record/observer');
    const { button, ctl } = await start();
    const upload = observeSession(ctl as unknown as Parameters<typeof observeSession>[0])!;
    read.mockResolvedValueOnce({ status: 401, json: async () => ({ message: 'api.error.unauthenticated' }) });
    await vi.advanceTimersByTimeAsync(10000);
    expect(refused).not.toHaveBeenCalled();
    expect(await upload.refused('api.error.account_deleted')).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(refused).toHaveBeenCalledOnce();
    expect(refused).toHaveBeenCalledWith('api.error.account_deleted', 34, 0);
    expect(button('stop')).toBeNull();
});

it('expires even a paused preview before the next ten-second renewal', async () => {
    read.mockResolvedValueOnce(Object.assign(good(), { headers: new Headers({ 'X-Share-Remaining-Ms': '50' }) }));
    const { button } = await start();
    button('pause').click();
    await vi.advanceTimersByTimeAsync(51);
    expect(button('failed')).toBeTruthy();
    expect(forgetPreview).toHaveBeenCalledOnce();
});
it('refuses malformed preview leases on an otherwise matching renewal', async () => {
    const { button } = await start();
    read.mockResolvedValueOnce(Object.assign(good(), { headers: new Headers({ 'X-Share-Remaining-Ms': '15ms' }) }));
    await vi.advanceTimersByTimeAsync(10000);
    expect(button('failed')).toBeTruthy();
});

it('conceals a live overlay on preview refusal headers before the response body is available', async () => {
    const { ctl } = await start();
    const denySession = vi.fn();
    Object.assign(ctl.state, { live: { denySession } });
    let release!: (body: object) => void;
    read.mockResolvedValueOnce({ status: 401, json: () => new Promise((done) => (release = done)) });
    await vi.advanceTimersByTimeAsync(10000);
    expect(denySession).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalled();
    const count = draw.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1200);
    expect(draw).toHaveBeenCalledTimes(count);
    expect(refused).not.toHaveBeenCalled();
    release({ message: 'api.error.account_deleted' });
    await vi.advanceTimersByTimeAsync(0);
    expect(refused).toHaveBeenCalledExactlyOnceWith('api.error.account_deleted', 34, 0);
});

it('drains a stalled replay refusal as unauthenticated on timeout', async () => {
    await start();
    read.mockResolvedValueOnce({ status: 401, json: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(25001);
    expect(refused).toHaveBeenCalledOnce();
    expect(refused).toHaveBeenCalledWith(expect.any(String), 34, 0);
});
