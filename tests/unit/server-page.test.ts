// What a trip page does with the server's answer (`trips/server-page.ts`): the trip is opened in the viewer from the answer, or
// the page says why not. The one read goes where it is told and carries what it is told to (a code's read carries no cookie), a
// trip that is gone is "gone" and nothing else is, and a page that has been left opens nothing.
import { shallowRef } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import type { TripInput } from '../../resources/js/gpx/core';
import type { ViewerState } from '../../resources/js/gpx/viewer';
import { createServerPage } from '../../resources/js/trips/server-page';

const answer = (count = 3) => ({
    trip: { uuid: 'u', name: 'Storetoppen', gpx: true },
    track: {
        count,
        t: Array.from({ length: count }, (_, i) => 1766052000000 + i * 1000),
        lat: Array.from({ length: count }, (_, i) => 60 + i * 0.001),
        lon: Array.from({ length: count }, () => 10),
        ele: Array.from({ length: count }, () => 800),
        starts: [],
    },
});

const reply = (status: number, body?: unknown) =>
    ({ ok: status >= 200 && status < 300, status, json: async () => body }) as Response;

/** A viewer that records what it was told to open and answers with the state the test chose. */
function fakeViewer(after: ViewerState = { status: 'ready' } as ViewerState) {
    const state = shallowRef<ViewerState>({ status: 'idle' });
    const opened: Array<{ name: string; text: string }> = [];
    return {
        opened,
        viewer: {
            state,
            openServer: async (name: string, bytes: TripInput) => {
                if ('fixes' in bytes) throw new Error('The trip page opens a GPX document');
                opened.push({ name, text: new TextDecoder().decode(bytes) });
                state.value = after;
            },
        },
    };
}

const page = (
    send: typeof fetch,
    viewer: ReturnType<typeof fakeViewer>['viewer'],
    fallbackName = 'Tur',
    more: { ownView?: boolean } = {},
) =>
    createServerPage({
        url: '/account/trips/u',
        credentials: 'same-origin',
        viewer,
        fallbackName,
        fetch: send,
        ...more,
    });

describe('createServerPage', () => {
    afterEach(() => vi.useRealTimers());

    it('reads the address it is given, with the credentials it is given, and opens the trip under its name', async () => {
        const send = vi.fn(async () => reply(200, answer()));
        const { viewer, opened } = fakeViewer();
        const server = page(send as unknown as typeof fetch, viewer);
        expect(server.state.value).toBe('loading');

        await server.load();

        expect(send).toHaveBeenCalledWith('/account/trips/u', {
            headers: { Accept: 'application/json' },
            credentials: 'same-origin',
            signal: expect.any(AbortSignal),
        });
        expect(opened).toHaveLength(1);
        expect(opened[0]).toMatchObject({ name: 'Storetoppen' });
        expect(opened[0]!.text).toContain('<trkpt lat="60" lon="10">');
        expect(server.state.value).toBe('ready');
        expect(server.trip.value).toMatchObject({ name: 'Storetoppen', gpx: true });
    });

    it('asks a code route for no cookie at all', async () => {
        const send = vi.fn(async () => reply(200, answer()));
        const { viewer } = fakeViewer();

        await createServerPage({
            url: '/api/shared/ExampleCode0000000000x',
            credentials: 'omit',
            viewer,
            fallbackName: 'Delt tur',
            fetch: send as unknown as typeof fetch,
        }).load();

        expect(send).toHaveBeenCalledWith('/api/shared/ExampleCode0000000000x', {
            headers: { Accept: 'application/json' },
            credentials: 'omit',
            signal: expect.any(AbortSignal),
        });
    });

    it('shows a trip with no name under the name the page has for one', async () => {
        const body = answer();
        const send = vi.fn(async () => reply(200, { ...body, trip: { uuid: 'u' } }));
        const { viewer, opened } = fakeViewer();

        await page(send as unknown as typeof fetch, viewer, 'Delt tur').load();

        expect(opened[0]!.name).toBe('Delt tur');
    });

    it('says gone for a trip that is not there, and opens nothing', async () => {
        const send = vi.fn(async () => reply(404, { message: 'api.error.not_found' }));
        const { viewer, opened } = fakeViewer();
        const server = page(send as unknown as typeof fetch, viewer);

        await server.load();

        expect(server.state.value).toBe('gone');
        expect(opened).toEqual([]);
    });

    it.each([
        ['a server error', async () => reply(500)],
        ['a refusal to come back later', async () => reply(429)],
        ['a session that has ended', async () => reply(401)],
        ['a network that fails', async () => Promise.reject(new TypeError('offline'))],
        [
            'a body that is not JSON',
            async () =>
                ({ ok: true, status: 200, json: async () => Promise.reject(new SyntaxError()) }) as unknown as Response,
        ],
        ['a body that is not a trip', async () => reply(200, { trip: {} })],
    ])('says failed for %s, and opens nothing', async (_what, send) => {
        const { viewer, opened } = fakeViewer();
        const server = page(send as unknown as typeof fetch, viewer);

        await server.load();

        expect(server.state.value).toBe('failed');
        expect(opened).toEqual([]);
    });

    it('says empty for a trip with no point, and opens nothing', async () => {
        const send = vi.fn(async () => reply(200, answer(0)));
        const { viewer, opened } = fakeViewer();
        const server = page(send as unknown as typeof fetch, viewer);

        await server.load();

        expect(server.state.value).toBe('empty');
        expect(opened).toEqual([]);
    });

    it('says failed when the core could not read what it was given', async () => {
        const send = vi.fn(async () => reply(200, answer()));
        const { viewer } = fakeViewer({ status: 'error', problem: 'core_crashed' });
        const server = page(send as unknown as typeof fetch, viewer);

        await server.load();

        expect(server.state.value).toBe('failed');
    });

    it('opens nothing for a page that was left while the answer was on its way', async () => {
        let arrive: (response: Response) => void = () => {};
        const send = vi.fn(() => new Promise<Response>((resolve) => (arrive = resolve)));
        const { viewer, opened } = fakeViewer();
        const server = page(send as unknown as typeof fetch, viewer);

        const loading = server.load();
        server.dispose();
        arrive(reply(200, answer()));
        await loading;

        expect(opened).toEqual([]);
        expect(server.state.value).toBe('loading');
    });

    /** A connection that hangs: nothing comes until the page gives the read up. */
    const hanging = () =>
        vi.fn(
            (_url: unknown, init?: RequestInit) =>
                new Promise<Response>((_, refuse) =>
                    init!.signal!.addEventListener('abort', () => refuse(new DOMException('gone', 'AbortError'))),
                ),
        );

    it('says failed when nothing answers for half a minute, so that a person can try again', async () => {
        vi.useFakeTimers();
        const send = hanging();
        const server = page(send as unknown as typeof fetch, fakeViewer().viewer);
        const loading = server.load();
        await vi.advanceTimersByTimeAsync(29_999);
        expect(server.state.value).toBe('loading');
        await vi.advanceTimersByTimeAsync(1);
        await loading;
        expect(server.state.value).toBe('failed');
    });

    it('waits for a long trip that is on its way, however slow the connection is', async () => {
        vi.useFakeTimers();
        const slow = { ok: true, status: 200, json: () => new Promise((done) => setTimeout(done, 90_000, answer())) };
        const server = page((async () => slow) as unknown as typeof fetch, fakeViewer().viewer);
        const loading = server.load();
        await vi.advanceTimersByTimeAsync(90_000);
        await loading;
        expect(server.state.value).toBe('ready');
    });

    it('gives the read up when the page is left, and leaves no timer', async () => {
        vi.useFakeTimers();
        const send = hanging();
        const server = page(send as unknown as typeof fetch, fakeViewer().viewer);
        const loading = server.load();
        server.dispose();
        await loading;
        expect(send.mock.calls[0]![1]!.signal!.aborted).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
        expect(server.state.value).toBe('loading');
    });

    it('can try again after a failure', async () => {
        const send = vi
            .fn()
            .mockRejectedValueOnce(new TypeError('offline'))
            .mockResolvedValueOnce(reply(200, answer()));
        const { viewer, opened } = fakeViewer();
        const server = page(send as unknown as typeof fetch, viewer);

        await server.load();
        expect(server.state.value).toBe('failed');
        await server.load();

        expect(server.state.value).toBe('ready');
        expect(opened).toHaveLength(1);
    });
});

it.each(['NaN', 'Infinity', '1e7', '-1', '25.3', '9007199254740991', ''])(
    'refuses malformed share duration %s before display',
    async (duration) => {
        const { viewer, opened } = fakeViewer();
        const server = page(
            async () => Response.json(answer(), { headers: { 'X-Share-Remaining-Ms': duration } }),
            viewer,
        );
        await server.load();
        expect(server.state.value).toBe('gone');
        expect(opened).toEqual([]);
    },
);

describe('the end of the share, once the page shows the trip', () => {
    const opened = async (send: typeof fetch, more: { ownView?: boolean } = {}) => {
        const server = page(send, fakeViewer().viewer, 'Tur', more);
        await server.load();
        expect(server.state.value).toBe('ready');
        return server;
    };
    const lasting = (ms: string) => async () => Response.json(answer(), { headers: { 'X-Share-Remaining-Ms': ms } });
    afterEach(() => vi.useRealTimers());

    it('comes sooner when the link is shortened, and later when it is lengthened', async () => {
        vi.useFakeTimers();
        const shortened = await opened(lasting('60000'));
        shortened.clock.hear(Date.now() + 1000, Date.now());
        const lengthened = await opened(lasting('1000'));
        lengthened.clock.hear(Date.now() + 60_000, Date.now());

        await vi.advanceTimersByTimeAsync(1000);

        expect(shortened.state.value).toBe('gone');
        expect(shortened.trip.value).toBeNull();
        expect(lengthened.state.value).toBe('ready');
        await vi.advanceTimersByTimeAsync(59_000);
        expect(lengthened.state.value).toBe('gone');
    });

    it('is now for a link that was withdrawn, and a read still on its way opens nothing after it', async () => {
        let arrive: (response: Response) => void = () => {};
        const { viewer, opened } = fakeViewer();
        const server = page(() => new Promise<Response>((resolve) => (arrive = resolve)), viewer);
        const loading = server.load();
        server.clock.hear(0, Date.now());
        expect(server.state.value).toBe('gone');

        arrive(Response.json(answer()));
        await loading;

        expect(server.state.value).toBe('gone');
        expect(server.trip.value).toBeNull();
        expect(opened).toEqual([]);
    });

    it('does not come for the owner, whose view code only opens the page', async () => {
        vi.useFakeTimers();
        const server = await opened(lasting('600000'), { ownView: true });
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(server.state.value).toBe('ready');
        expect(server.trip.value).not.toBeNull();
    });

    it('leaves no timer when the page is left', async () => {
        vi.useFakeTimers();
        const server = await opened(lasting('60000'));
        expect(vi.getTimerCount()).toBe(1);
        server.dispose();
        expect(vi.getTimerCount()).toBe(0);
        server.clock.hear(0, Date.now());
        expect(server.state.value).toBe('ready');
    });
});

it('retires an expired code even without a network connection', async () => {
    vi.useFakeTimers();
    try {
        const server = page(
            async () => Response.json(answer(), { headers: { 'X-Share-Remaining-Ms': '1200' } }),
            fakeViewer().viewer,
        );
        await server.load();
        expect(server.state.value).toBe('ready');
        await vi.advanceTimersByTimeAsync(1200);
        expect(server.state.value).toBe('gone');
        expect(server.trip.value).toBeNull();
    } finally {
        vi.useRealTimers();
    }
});
