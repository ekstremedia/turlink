// The client of the route catalogue (`routes/client.ts`, `routes/discovery.ts`; `docs/route-catalogue.md`, "What leaves the
// device"): every request passes the gate, before and after; what ends a search aborts what is on its
// way and forgets what was found; the request carries nothing of the person; and an answer that is too long, cut off or of
// another shape is not used. Ids, names and places are made up.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { nextTick, reactive } from 'vue';
import type { Box } from '../../resources/js/trips/geometry';
import { CEILINGS, createRouteClient, DEADLINE_MS, type RouteClient } from '../../resources/js/routes/client';
import { openRouteClient, type Page } from '../../resources/js/routes/discovery';

const OUTING = '0d6f0d0e-7a43-4a2c-9a39-0f9f6f3f3a51';
const ROUTE = '3ad2bd8d-e391-493e-87fb-a7328939ee3d';

const notice = {
    attribution: '© Kartverket',
    licence_url: 'https://creativecommons.org/licenses/by/4.0/',
    source_url: 'https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen',
    source_updated: '2026-12-15T06:00:00Z',
};
const summary = {
    kind: 'outing',
    id: OUTING,
    route_id: ROUTE,
    covers_route: true,
    label: 'named',
    name: 'Prøverunden',
    activity: 'walking',
    special_types: [],
    grade_state: 'graded',
    grade: 'easy',
    shape: 'loop',
    sections: 1,
    finish: 'loop',
    total_m: 4210,
    bounds: [10.06, 60, 10.12, 60.02],
    start: [10.07, 60.01],
    reviewed_on: '2026-12-20',
    follow: true,
};
const row = { ...summary, starts_inside: true, marker: [10.07, 60.01], part: 3, drawing: [[0, 0, 240, 240]] };
const searched = (more: object = {}) => ({ revision: '12', results: [row], notice, ...more });
const previewed = (more: object = {}) => ({
    revision: '12',
    result: { ...summary, end: [10.07, 60.01], start_evidence: 'visited', access: 'parking', restrictions: [] },
    preview: {
        lines: [
            [
                [10.07, 60.01],
                [10.08, 60.011],
            ],
        ],
        partial: false,
    },
    notice,
    ...more,
});
/** An outing of a route, as the route's preview names it, and a preview that names some. */
const ITS = { id: ROUTE, covers_route: true, finish: 'loop', total_m: 4210 };
const withOutings = (outings: object[]) => previewed({ result: { ...summary, outings } });
const lined = (more: object = {}) => ({
    revision: '12',
    id: OUTING,
    route_id: ROUTE,
    activity: 'walking',
    finish: 'loop',
    total_m: 4210,
    line: [
        [10.07, 60.01],
        [10.08, 60.011],
    ],
    notice,
    ...more,
});

/** A view of about 4 km. */
const VIEW: Box = { west: 10.0613, south: 60.0012, east: 10.1304, north: 60.0187 };

interface Sent {
    url: string;
    init: RequestInit;
}
type Answer = Response | Promise<Response> | 'by-url';

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
const byUrl = (url: string) =>
    answer(
        url.includes('/geometry') ? lined() : url.includes('/search') ? searched({ next_cursor: 'c1' }) : previewed(),
    );

/** A response a test hands over when it likes; `ignoresAbort` is a transport that answers after it was told to stop. */
function held() {
    let give!: (response: Response) => void;
    let fail!: (error: Error) => void;
    const promise = new Promise<Response>((resolve, reject) => {
        give = resolve;
        fail = reject;
    });
    return { promise, give, fail };
}

function setup() {
    const world = {
        recording: false as boolean | null,
        account: '7/1',
        broken: false,
        /** Held back: the next reading of the state, as it was when asked, comes when this resolves. */
        slow: undefined as Promise<void> | undefined,
        /** Told each time the account is asked for. */
        onAccount: undefined as (() => void) | undefined,
    };
    const sent: Sent[] = [];
    const queue: Answer[] = [];
    const timers: Array<{ ms: number; run: () => void; off: boolean }> = [];
    const cleared = vi.fn();
    const client = createRouteClient({
        state: async () => {
            if (world.broken) throw new Error('the database is gone');
            const now = { recording: world.recording };
            const wait = world.slow;
            world.slow = undefined;
            await wait;
            return now;
        },
        account: () => {
            world.onAccount?.();
            return world.account;
        },
        fetch: (async (url: string, init: RequestInit) => {
            sent.push({ url, init });
            const next = queue.shift() ?? 'by-url';
            return next === 'by-url' ? byUrl(url) : next;
        }) as typeof fetch,
        after: (ms, run) => {
            const timer = { ms, run, off: false };
            timers.push(timer);
            return () => void (timer.off = true);
        },
    });
    client.onCleared(cleared);
    return { world, sent, queue, timers, cleared, client };
}

/** A client with a search answered and a further page to ask for. */
async function searchedSetup() {
    const it = setup();
    const found = await it.client.search({ view: VIEW });
    expect(found.ok).toBe(true);
    return it;
}

/** The request is on its way once the gate has been asked and `fetch` called. */
const dispatched = (sent: Sent[], count: number) => vi.waitFor(() => expect(sent).toHaveLength(count));

const followUps: Array<[string, (client: RouteClient) => Promise<{ ok: boolean }>]> = [
    ['the next page', (client) => client.next()],
    ['a preview', (client) => client.preview(OUTING, { part: 3 })],
    ['the line to follow', (client) => client.line(OUTING, '12')],
];
const calls: typeof followUps = [['a search', (client) => client.search({ view: VIEW })], ...followUps];

afterEach(() => {
    vi.restoreAllMocks();
});

describe('a request', () => {
    it('is a POST of the view, rounded outward to three decimals, with no cookie, referrer, cache or redirect', async () => {
        const it = setup();
        const found = await it.client.search({ view: VIEW, text: 'prøve', activities: ['walking', 'skiing'] });

        expect(found).toEqual({ ok: true, value: { revision: '12', results: [row], more: true, notice } });
        const [{ url, init }] = it.sent as [Sent];
        expect(url).toBe('/api/routes/search');
        expect(init).toMatchObject({
            method: 'POST',
            mode: 'same-origin',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
            redirect: 'error',
        });
        expect(init.headers).toEqual({ Accept: 'application/json', 'Content-Type': 'application/json' });
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect(JSON.parse(init.body as string)).toEqual({
            box: [10.061, 60.001, 10.131, 60.019],
            paths: true,
            text: 'prøve',
            activities: ['walking', 'skiing'],
            limit: 50,
        });
        // The device before, the request, and the device after: each with a deadline that was called off.
        expect(it.timers).toHaveLength(3);
        for (const timer of it.timers) expect(timer).toMatchObject({ ms: DEADLINE_MS, off: true });
    });

    it('leaves a blank text and unchosen activities out', async () => {
        const it = setup();
        await it.client.search({ view: VIEW, text: '   ' });
        expect(JSON.parse(it.sent[0]!.init.body as string)).toEqual({
            box: [10.061, 60.001, 10.131, 60.019],
            paths: true,
            limit: 50,
        });
    });

    it('for a preview and a line is a GET with the revision, and nothing of the view', async () => {
        const it = await searchedSetup();
        await it.client.preview(OUTING, { part: 0 });
        await it.client.preview(OUTING);
        await it.client.preview(OUTING, { part: 3, latest: true });
        await it.client.line(OUTING, '12');

        expect(it.sent.slice(1).map(({ url }) => url)).toEqual([
            `/api/routes/${OUTING}?revision=12&part=0`,
            `/api/routes/${OUTING}?revision=12`,
            `/api/routes/${OUTING}`,
            `/api/routes/${OUTING}/geometry?revision=12`,
        ]);
        for (const { init } of it.sent.slice(1)) {
            expect(init).toMatchObject({
                method: 'GET',
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                cache: 'no-store',
                redirect: 'error',
            });
            expect(init.headers).toEqual({ Accept: 'application/json' });
            expect(init.body).toBeUndefined();
        }
    });

    it('asks for the next page with the same box, text and activities, and the cursor', async () => {
        const it = setup();
        const view = { ...VIEW };
        it.queue.push(answer(searched({ next_cursor: 'c1' })), answer(searched({ next_cursor: 'c2' })));
        it.queue.push(answer(searched()));
        await it.client.search({ view, text: 'prøve' });
        // The view the caller holds goes on moving: the client keeps its own.
        Object.assign(view, { west: 50, east: 50.1 });

        expect(await it.client.next()).toMatchObject({ ok: true, value: { more: true } });
        expect(await it.client.next()).toMatchObject({ ok: true, value: { more: false } });
        expect(await it.client.next()).toEqual({ ok: false, why: 'no_more' });
        const bodies = it.sent.map(({ init }) => JSON.parse(init.body as string));
        expect(bodies).toEqual([
            { paths: true, box: [10.061, 60.001, 10.131, 60.019], text: 'prøve', limit: 50 },
            { paths: true, box: [10.061, 60.001, 10.131, 60.019], text: 'prøve', limit: 1000, cursor: 'c1' },
            { paths: true, box: [10.061, 60.001, 10.131, 60.019], text: 'prøve', limit: 1000, cursor: 'c2' },
        ]);
    });

    it('never puts anything but a public id in an address', async () => {
        const it = await searchedSetup();
        for (const id of ['..', '../../me', 'x?y', `${OUTING}/geometry`, '']) {
            expect(await it.client.preview(id)).toEqual({ ok: false, why: 'not_found' });
            expect(await it.client.line(id, '12')).toEqual({ ok: false, why: 'not_found' });
        }
        expect(it.sent).toHaveLength(1);
    });
});

describe('a search the gate lets through', () => {
    it('says so as its request goes, before any answer', async () => {
        const it = setup();
        it.queue.push(new Promise<Response>(() => {}));
        const told = vi.fn(() => expect(it.sent).toHaveLength(0));
        void it.client.search({ view: VIEW }, told);
        await vi.waitFor(() => expect(it.sent).toHaveLength(1));
        expect(told).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['a walk is recorded', { recording: true }],
        ['it cannot be told whether one is', { recording: null }],
    ])('says nothing when %s', async (_name, change) => {
        const it = setup();
        Object.assign(it.world, change);
        const told = vi.fn();
        await it.client.search({ view: VIEW }, told);
        expect(told).not.toHaveBeenCalled();
    });
});

describe('without a view that may be sent there is no request', () => {
    it.each([
        ['a walk is recorded', { recording: true }, 'recording'],
        ['it cannot be told whether one is', { recording: null }, 'unread'],
        ['the storage fails', { broken: true }, 'unread'],
    ])('when %s', async (_name, change, why) => {
        const it = setup();
        Object.assign(it.world, change);
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why });
        expect(it.sent).toEqual([]);
    });

    it('when the view is too wide or no view at all', async () => {
        const it = setup();
        expect(await it.client.search({ view: { west: 0, south: 0, east: 2, north: 2 } })).toEqual({
            ok: false,
            why: 'too_wide',
        });
        expect(await it.client.search({ view: { ...VIEW, east: 200 } })).toEqual({ ok: false, why: 'invalid' });
        expect(it.sent).toEqual([]);
    });

    it.each(followUps)('%s without a search', async (_name, call) => {
        const it = setup();
        expect(await call(it.client)).toEqual({ ok: false, why: 'no_search' });
        expect(it.sent).toEqual([]);
    });

    it.each(followUps)('%s after the finder was closed', async (_name, call) => {
        const it = await searchedSetup();
        it.client.close();
        expect(await call(it.client)).toEqual({ ok: false, why: 'no_search' });
        expect(it.sent).toHaveLength(1);
        expect(it.cleared).toHaveBeenCalledTimes(1);
    });

    // Nobody told the client: the device is read again for each of them.
    for (const [change, apply, why] of [
        ['a walk was begun', { recording: true }, 'recording'],
        ['the device can no longer be read', { broken: true }, 'unread'],
        ['another account signed in', { account: '8/2' }, 'ended'],
    ] as const) {
        it.each(followUps)(`%s, when ${change}`, async (_name, call) => {
            const it = await searchedSetup();
            Object.assign(it.world, apply);
            expect(await call(it.client)).toEqual({ ok: false, why });
            expect(it.sent).toHaveLength(1);
            expect(it.cleared).toHaveBeenCalledTimes(1);
            expect(await it.client.next()).toEqual({ ok: false, why: 'no_search' });
        });
    }
});

describe('what ends a search while an answer is awaited', () => {
    const told: Array<[string, (it: ReturnType<typeof setup>) => void]> = [
        ['the finder is closed', (it) => it.client.close()],
        ['the page says privacy changed', (it) => it.client.invalidate()],
    ];
    const unnoticed: Array<[string, (it: ReturnType<typeof setup>) => void, string]> = [
        ['a walk is begun', (it) => (it.world.recording = true), 'recording'],
        ['the device can no longer be read', (it) => (it.world.broken = true), 'unread'],
        ['the account changes', (it) => (it.world.account = '8/2'), 'ended'],
    ];

    for (const [name, call] of calls) {
        it.each(told)(`${name} is aborted and its late answer ignored when %s`, async (_change, apply) => {
            const it = name === 'a search' ? setup() : await searchedSetup();
            const before = it.sent.length;
            const slow = held();
            it.queue.push(slow.promise);
            const pending = call(it.client);
            await dispatched(it.sent, before + 1);

            apply(it);
            expect(it.sent[before]!.init.signal!.aborted).toBe(true);
            // A transport that answers all the same.
            slow.give(byUrl(it.sent[before]!.url));

            expect(await pending).toEqual({ ok: false, why: 'ended' });
            expect(await it.client.next()).toEqual({ ok: false, why: 'no_search' });
            expect(it.sent).toHaveLength(before + 1);
        });

        it.each(unnoticed)(`${name}’s answer is not used when %s`, async (_change, apply, why) => {
            const it = name === 'a search' ? setup() : await searchedSetup();
            const before = it.sent.length;
            const slow = held();
            it.queue.push(slow.promise);
            const pending = call(it.client);
            await dispatched(it.sent, before + 1);

            apply(it);
            slow.give(byUrl(it.sent[before]!.url));

            expect(await pending).toEqual({ ok: false, why });
            expect(await it.client.next()).toEqual({ ok: false, why: 'no_search' });
            expect(it.cleared).toHaveBeenCalledTimes(before);
        });
    }

    it('a follow-up’s answer is not used once another call has forgotten its search, though the account is back', async () => {
        const it = await searchedSetup();
        const slow = held();
        it.queue.push(slow.promise);
        const pending = it.client.preview(OUTING);
        await dispatched(it.sent, 2);

        it.world.account = '8/2';
        expect(await it.client.next()).toEqual({ ok: false, why: 'ended' });
        it.world.account = '7/1';
        slow.give(answer(previewed()));

        expect(await pending).toEqual({ ok: false, why: 'ended' });
    });

    it.each([
        ['another account signed in since', (it: ReturnType<typeof setup>) => (it.world.account = '8/2')],
        ['a walk had just ended', (it: ReturnType<typeof setup>) => (it.world.recording = false)],
    ])('a search replaced while the gate was asked forgets nothing of what replaced it: %s', async (_name, change) => {
        const it = setup();
        it.world.recording = _name === 'a walk had just ended';
        let answerGate!: () => void;
        it.world.slow = new Promise<void>((resolve) => (answerGate = resolve));
        const first = it.client.search({ view: VIEW });
        change(it);
        expect(await it.client.search({ view: VIEW })).toMatchObject({ ok: true });

        answerGate();

        expect(await first).toEqual({ ok: false, why: 'superseded' });
        expect(await it.client.next()).toMatchObject({ ok: true });
        expect(it.cleared).not.toHaveBeenCalled();
    });

    it.each(calls)('%s is not sent when it was closed while the gate was asked', async (name, call) => {
        const it = name === 'a search' ? setup() : await searchedSetup();
        const before = it.sent.length;
        const pending = call(it.client);
        it.client.close();
        expect(await pending).toEqual({ ok: false, why: 'ended' });
        expect(it.sent).toHaveLength(before);
    });
});

describe('a call that is ended or replaced', () => {
    it('cannot end the new account’s search when it dies', async () => {
        const it = setup();
        const slow = held();
        it.queue.push(slow.promise);
        const old = it.client.search({ view: VIEW });
        await dispatched(it.sent, 1);

        // The page tells of the new account, which searches before the old answer is in.
        it.world.account = '8/2';
        it.client.invalidate();
        const fresh = it.client.search({ view: VIEW });
        slow.give(answer(searched()));

        expect(await old).toEqual({ ok: false, why: 'ended' });
        expect(await fresh).toMatchObject({ ok: true });
        expect(await it.client.next()).toMatchObject({ ok: true });
    });

    it('a first search that is closed while the device is being read answers at once', async () => {
        const it = setup();
        it.world.slow = new Promise<void>(() => {});
        const pending = it.client.search({ view: VIEW });
        it.client.close();
        expect(await pending).toEqual({ ok: false, why: 'ended' });
        expect(it.sent).toEqual([]);
    });

    it.each([
        ['a walk begun', (world: ReturnType<typeof setup>['world']) => void (world.recording = true)],
        ['a device that cannot be read', (world: ReturnType<typeof setup>['world']) => void (world.recording = null)],
    ])('leaves alone the search made by whoever was told that the old one was cleared, after %s', async (_name, so) => {
        const it = await searchedSetup();
        const slow = held();
        it.queue.push(slow.promise);
        const old = it.client.next();
        await dispatched(it.sent, 2);

        let fresh: ReturnType<RouteClient['search']> | undefined;
        const stop = it.client.onCleared(() => {
            stop();
            it.world.recording = false;
            fresh = it.client.search({ view: VIEW });
        });
        // Found by the check after the answer.
        so(it.world);
        slow.give(answer(searched()));

        expect((await old).ok).toBe(false);
        expect(await fresh).toMatchObject({ ok: true });
    });

    it('nothing closed after the last check is kept', async () => {
        const it = setup();
        // The account is asked twice once the request is out: after the answer, and as the last check of all.
        let asked = 0;
        it.world.onAccount = () => {
            if (it.sent.length && ++asked === 2) queueMicrotask(() => it.client.close());
        };
        await it.client.search({ view: VIEW });
        it.world.onAccount = undefined;

        expect(asked).toBe(2);
        expect(await it.client.next()).toEqual({ ok: false, why: 'no_search' });
    });
});

describe('a preview of no search', () => {
    it('is asked by the id alone, without a search, and never during a walk', async () => {
        const it = setup();
        expect((await it.client.preview(OUTING, { alone: true, part: 3 })).ok).toBe(true);
        expect(it.sent.map(({ url }) => url)).toEqual([`/api/routes/${OUTING}`]);
        it.world.recording = true;
        expect(await it.client.preview(OUTING, { alone: true })).toMatchObject({ why: 'recording' });
        expect(it.sent).toHaveLength(1);
    });
});

describe('the whole line of one route', () => {
    const answer = {
        revision: '12',
        id: OUTING,
        exact: false,
        lines: [
            [
                [10.070001, 60.010002],
                [10.08, 60.011],
            ],
        ],
        notice: {
            attribution: '© Kartverket',
            licence_url: 'https://creativecommons.org/licenses/by/4.0/',
            source_url: 'https://data.norge.no/nb/datasets/x',
            source_updated: '2026-12-15T06:00:00Z',
        },
    };

    it('is asked in the preview’s revision, taken only when it is of that, and never during a walk', async () => {
        const it = await searchedSetup();
        it.queue.push(new Response(JSON.stringify(answer)), new Response(JSON.stringify(answer)));
        expect(await it.client.whole(OUTING, '12')).toMatchObject({ ok: true, value: { exact: false } });
        expect(await it.client.whole(OUTING, '13', { alone: true })).toMatchObject({ why: 'bad_answer' });
        expect(it.sent.slice(1).map(({ url }) => url)).toEqual([
            `/api/routes/${OUTING}/line?revision=12`,
            `/api/routes/${OUTING}/line?revision=13`,
        ]);
        it.world.recording = true;
        expect(await it.client.whole(OUTING, '12', { alone: true })).toMatchObject({ why: 'recording' });
        expect(it.sent).toHaveLength(3);
    });

    it('is taken with as many pieces and points as fit under its ceiling: the server promises bytes, no counts', async () => {
        const it = await searchedSetup();
        const long = Array.from({ length: 60_001 }, () => [10, 60]);
        const many = Array.from({ length: 4_097 }, () => [
            [10, 60],
            [10, 60],
        ]);
        it.queue.push(new Response(JSON.stringify({ ...answer, lines: [long, ...many] })));
        const taken = await it.client.whole(OUTING, '12');
        expect(taken.ok && [taken.value.lines.length, taken.value.lines[0]!.length]).toEqual([4_098, 60_001]);
    });
});

describe('what is asked for beside the client', () => {
    it.each([
        ['while no walk is taken', false, true],
        ['during a walk', true, false],
        ['while that cannot be told', null, false],
    ])('%s is judged as a request is, and nothing ends', async (_, recording, may) => {
        const it = await searchedSetup();
        it.world.recording = recording;
        expect(await it.client.may()).toBe(may);
        expect([it.sent.length, it.cleared.mock.calls.length]).toEqual([1, 0]);
    });

    it('is not let through where the reading of the device hangs', async () => {
        const it = setup();
        it.world.slow = new Promise<void>(() => {});
        const pending = it.client.may();
        it.timers[0]!.run();
        expect(await pending).toBe(false);
    });
});

describe('a reading of the device that hangs', () => {
    it('before the request sends nothing', async () => {
        const it = setup();
        it.world.slow = new Promise<void>(() => {});
        const pending = it.client.search({ view: VIEW });
        it.timers[0]!.run();
        expect(await pending).toEqual({ ok: false, why: 'unread' });
        expect(it.sent).toEqual([]);
    });

    it('after the answer leaves the answer unused and ends the search', async () => {
        const it = await searchedSetup();
        const slow = held();
        it.queue.push(slow.promise);
        const pending = it.client.preview(OUTING);
        await dispatched(it.sent, 2);
        it.world.slow = new Promise<void>(() => {});
        slow.give(answer(previewed()));
        // The search's three, the preview's reading and request, and then the reading that hangs.
        await vi.waitFor(() => expect(it.timers).toHaveLength(6));
        it.timers[5]!.run();

        expect(await pending).toEqual({ ok: false, why: 'unread' });
        expect(it.cleared).toHaveBeenCalledTimes(1);
    });
});

describe('when one call finds changed zones or another account', () => {
    it('the calls beside it are aborted', async () => {
        const it = await searchedSetup();
        it.queue.push(held().promise);
        const beside = it.client.preview(OUTING);
        await dispatched(it.sent, 2);
        it.world.account = '8/2';

        expect(await it.client.next()).toEqual({ ok: false, why: 'ended' });

        expect(it.sent[1]!.init.signal!.aborted).toBe(true);
        it.client.close();
        void beside;
    });

    it('a new search that finds it goes on', async () => {
        const it = await searchedSetup();
        it.queue.push(held().promise);
        const beside = it.client.preview(OUTING);
        await dispatched(it.sent, 2);
        it.world.account = '8/2';

        expect(await it.client.search({ view: VIEW })).toMatchObject({ ok: true });

        expect(it.sent[1]!.init.signal!.aborted).toBe(true);
        expect(it.cleared).toHaveBeenCalledTimes(1);
        expect(await it.client.next()).toMatchObject({ ok: true });
        void beside;
    });
});

describe('a new search', () => {
    const second = () => answer(searched({ revision: '13' }));

    it('keeps the old one until its own answer is there', async () => {
        const it = await searchedSetup();
        const slow = held();
        it.queue.push(slow.promise);
        const pending = it.client.search({ view: VIEW, text: 'ny' });
        await dispatched(it.sent, 2);

        expect(await it.client.preview(OUTING)).toMatchObject({ ok: true });
        expect(it.cleared).not.toHaveBeenCalled();
        slow.give(second());
        expect(await pending).toMatchObject({ ok: true, value: { revision: '13' } });
        it.queue.push(answer(previewed({ revision: '13' })));
        await it.client.preview(OUTING);
        expect(it.sent.at(-1)!.url).toBe(`/api/routes/${OUTING}?revision=13`);
    });

    it('drops what was asked of the old one once it is answered', async () => {
        const it = await searchedSetup();
        const [search, preview] = [held(), held()];
        it.queue.push(search.promise, preview.promise);
        const searching = it.client.search({ view: VIEW });
        await dispatched(it.sent, 2);
        const previewing = it.client.preview(OUTING);
        await dispatched(it.sent, 3);

        search.give(second());
        await searching;
        preview.give(answer(previewed()));
        expect(await previewing).toEqual({ ok: false, why: 'superseded' });
        expect(it.sent[2]!.init.signal!.aborted).toBe(true);
    });

    it('that is refused or fails leaves the old one', async () => {
        const it = await searchedSetup();
        expect(await it.client.search({ view: { west: 0, south: 0, east: 2, north: 2 } })).toEqual({
            ok: false,
            why: 'too_wide',
        });
        it.queue.push(answer({ message: 'api.error.catalogue_unavailable' }, 503));
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why: 'unavailable' });
        expect(await it.client.next()).toMatchObject({ ok: true });
        expect(it.cleared).not.toHaveBeenCalled();
    });

    it('forgets the old one at once when a walk has been begun', async () => {
        const it = await searchedSetup();
        it.world.recording = true;
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why: 'recording' });
        expect(it.cleared).toHaveBeenCalledTimes(1);
    });

    it('supersedes the one before it, whose answer may come last', async () => {
        const it = setup();
        const first = held();
        it.queue.push(first.promise, second());
        const a = it.client.search({ view: VIEW, text: 'a' });
        await dispatched(it.sent, 1);
        const b = await it.client.search({ view: VIEW, text: 'b' });
        first.give(answer(searched()));

        expect(await a).toEqual({ ok: false, why: 'superseded' });
        expect(b).toMatchObject({ ok: true, value: { revision: '13' } });
        expect(it.sent[0]!.init.signal!.aborted).toBe(true);
    });

    it.each(followUps)('is not needed for a newer %s to supersede an older one', async (_name, call) => {
        const it = await searchedSetup();
        const first = held();
        it.queue.push(first.promise);
        const a = call(it.client);
        await dispatched(it.sent, 2);
        const b = call(it.client);
        await dispatched(it.sent, 3);
        first.give(byUrl(it.sent[1]!.url));

        expect(await a).toEqual({ ok: false, why: 'superseded' });
        expect(await b).toMatchObject({ ok: true });
    });
});

describe('the line to follow of an outing in no list', () => {
    it('is asked for with no search made, and never during a walk', async () => {
        const it = setup();
        expect(await it.client.line(OUTING, '12', { alone: true })).toMatchObject({ ok: true });
        expect(it.sent.map(({ url }) => url)).toEqual([`/api/routes/${OUTING}/geometry?revision=12`]);
        it.world.recording = true;
        expect(await it.client.line(OUTING, '12', { alone: true })).toEqual({ ok: false, why: 'recording' });
        expect(it.sent).toHaveLength(1);
    });

    it.each([true, false])('is left alone by a search that is answered meanwhile (alone: %s)', async (alone) => {
        const it = await searchedSetup();
        const [search, line] = [held(), held()];
        it.queue.push(search.promise, line.promise);
        const searching = it.client.search({ view: VIEW });
        await dispatched(it.sent, 2);
        const following = it.client.line(OUTING, '12', { alone });
        await dispatched(it.sent, 3);
        search.give(answer(searched()));
        expect(await searching).toMatchObject({ ok: true });
        line.give(byUrl(it.sent[2]!.url));
        expect(await following).toMatchObject({ ok: true });
    });
});

describe('a line whose start is called off', () => {
    it('is stopped, and nothing else that is on its way', async () => {
        const it = await searchedSetup();
        const [line, preview] = [held(), held()];
        it.queue.push(line.promise, preview.promise);
        const following = it.client.line(OUTING, '12');
        await dispatched(it.sent, 2);
        const looking = it.client.preview(OUTING);
        await dispatched(it.sent, 3);
        it.client.stopLine();
        expect([it.sent[1]!, it.sent[2]!].map(({ init }) => init.signal!.aborted)).toEqual([true, false]);
        line.give(byUrl(it.sent[1]!.url));
        preview.give(byUrl(it.sent[2]!.url));
        expect(await following).toEqual({ ok: false, why: 'superseded' });
        expect(await looking).toMatchObject({ ok: true });
        // With none on its way there is nothing to stop.
        it.client.stopLine();
        expect(await it.client.line(OUTING, '12')).toMatchObject({ ok: true });
    });
});

describe('a stale search', () => {
    const stale = () => answer({ message: 'api.error.search_stale' }, 409);

    it('asks for no further page, and searching again passes the gate', async () => {
        const it = await searchedSetup();
        it.queue.push(stale());
        expect(await it.client.next()).toEqual({ ok: false, why: 'stale' });
        expect(await it.client.next()).toEqual({ ok: false, why: 'stale' });
        expect(it.sent).toHaveLength(2);

        it.world.recording = true;
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why: 'recording' });
        expect(it.sent).toHaveLength(2);
    });

    it('can still ask for the latest of one result, through the gate', async () => {
        const it = await searchedSetup();
        it.queue.push(stale(), answer(previewed({ revision: '13' })));
        expect(await it.client.preview(OUTING)).toEqual({ ok: false, why: 'stale' });
        expect(await it.client.preview(OUTING, { latest: true })).toMatchObject({
            ok: true,
            value: { revision: '13' },
        });
        it.world.recording = true;
        expect(await it.client.preview(OUTING, { latest: true })).toEqual({ ok: false, why: 'recording' });
        expect(it.sent).toHaveLength(3);
    });
});

describe('what the server says', () => {
    it.each([
        [404, {}, { why: 'not_found' }],
        [409, { message: 'api.error.search_stale' }, { why: 'stale' }],
        [409, { message: 'api.error.search_too_broad' }, { why: 'too_broad' }],
        [409, { message: 'catalogue.follow.expired' }, { why: 'not_followable', reason: 'catalogue.follow.expired' }],
        [
            409,
            { message: 'catalogue.follow.suspended' },
            { why: 'not_followable', reason: 'catalogue.follow.suspended' },
        ],
        [409, { message: 'catalogue.follow.too_long' }, { why: 'not_followable', reason: 'catalogue.follow.too_long' }],
        // New starts are switched off by the operator.
        [409, { message: 'catalogue.follow.off' }, { why: 'not_followable', reason: 'catalogue.follow.off' }],
        [409, { message: 'something else' }, { why: 'bad_answer' }],
        [413, { message: 'api.error.too_large' }, { why: 'too_large' }],
        [422, { message: 'api.error.invalid', errors: {} }, { why: 'rejected' }],
        [429, { message: 'account.error.throttled' }, { why: 'throttled', retryAfterS: 60 }],
        [500, { message: 'Server Error' }, { why: 'unavailable' }],
        [503, { message: 'api.error.catalogue_unavailable' }, { why: 'unavailable' }],
    ])('%i %o is told apart', async (status, body, failure) => {
        const it = await searchedSetup();
        it.queue.push(answer(body, status));
        expect(await it.client.line(OUTING, '12')).toEqual({ ok: false, ...failure });
    });

    it.each([
        ['7', 7],
        ['120', 120],
        ['0', 60],
        ['-1', 60],
        ['soon', 60],
    ])('a Retry-After of %s is %i seconds', async (header, retryAfterS) => {
        const it = setup();
        it.queue.push(answer({}, 429, { 'Retry-After': header }));
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why: 'throttled', retryAfterS });
        expect(it.sent).toHaveLength(1);
    });

    it('nothing, for a lost network or a redirect', async () => {
        const it = setup();
        const lost = held();
        it.queue.push(lost.promise);
        const pending = it.client.search({ view: VIEW });
        await dispatched(it.sent, 1);
        lost.fail(new TypeError('Failed to fetch'));
        expect(await pending).toEqual({ ok: false, why: 'no_network' });
    });

    it('nothing before the deadline, which aborts the request', async () => {
        const it = setup();
        const lost = held();
        it.queue.push(lost.promise);
        const pending = it.client.search({ view: VIEW });
        await dispatched(it.sent, 1);
        const { signal } = it.sent[0]!.init;
        signal!.addEventListener('abort', () => lost.fail(new DOMException('aborted', 'AbortError')));
        // The reading of the device before the request, and then the request's own.
        expect(it.timers).toMatchObject([{ off: true }, { ms: DEADLINE_MS, off: false }]);
        it.timers[1]!.run();
        expect(signal!.aborted).toBe(true);
        expect(await pending).toEqual({ ok: false, why: 'no_network' });
    });
});

describe('a body', () => {
    /** `text` in pieces of `size` bytes, and whether the reader gave up on it. */
    function streamed(text: string, size = 1024) {
        const bytes = new TextEncoder().encode(text);
        const seen = { cancelled: false };
        let at = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (at >= bytes.length) return controller.close();
                controller.enqueue(bytes.slice(at, at + size));
                at += size;
            },
            cancel() {
                seen.cancelled = true;
            },
        });
        return { response: new Response(body), seen };
    }
    /** `value` written out to exactly `bytes` bytes, with room that no check looks at. */
    const padded = (value: object, bytes: number) => {
        const bare = new TextEncoder().encode(JSON.stringify({ ...value, pad: '' })).length;
        return JSON.stringify({ ...value, pad: 'x'.repeat(bytes - bare) });
    };

    it.each([
        ['a search', CEILINGS.search, searched(), (client: RouteClient) => client.search({ view: VIEW })],
        ['a preview', CEILINGS.preview, previewed(), (client: RouteClient) => client.preview(OUTING)],
        ['a line', CEILINGS.line, lined(), (client: RouteClient) => client.line(OUTING, '12')],
    ])('of %s is read up to %i bytes and dropped over that', async (_name, ceiling, body, call) => {
        const it = await searchedSetup();
        it.queue.push(streamed(padded(body, ceiling), 4096).response);
        expect(await call(it.client)).toMatchObject({ ok: true });

        const over = streamed(padded(body, ceiling + 1) + ' '.repeat(8192), 4096);
        it.queue.push(over.response);
        expect(await call(it.client)).toEqual({ ok: false, why: 'bad_answer' });
        expect(over.seen.cancelled).toBe(true);
        expect(it.sent.at(-1)!.init.signal!.aborted).toBe(true);
    });

    it('has the ceilings the server promises, and room for a search of several hundred rows', () => {
        expect(CEILINGS).toEqual({ search: 1_114_112, preview: 262_144, line: 1_048_576, whole: 2_097_152 });
    });

    it.each([
        ['cut off', JSON.stringify(searched()).slice(0, 80)],
        ['a page of HTML', '<!doctype html><title>Sign in</title>'],
        ['empty', ''],
        ['a list', '[]'],
        ['null', 'null'],
    ])('that is %s is not used', async (_name, body) => {
        const it = setup();
        it.queue.push(answer(body));
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why: 'bad_answer' });
    });

    it('that is not UTF-8 is not used, though it would pass as an answer with the byte replaced', async () => {
        const it = setup();
        const bytes = new TextEncoder().encode(JSON.stringify(searched()));
        // The first letter of the row's name.
        bytes[new TextDecoder().decode(bytes).indexOf('Prøverunden')] = 0xff;
        it.queue.push(new Response(bytes));
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why: 'bad_answer' });
    });

    it('whose stream breaks is a lost network', async () => {
        const it = setup();
        const body = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode('{"revision":'));
                controller.error(new TypeError('network error'));
            },
        });
        it.queue.push(new Response(body));
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why: 'no_network' });
    });

    const without = (value: object, key: string) =>
        Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
    const withRow = (change: object) => searched({ results: [{ ...row, ...change }] });

    it.each([
        ['no revision', without(searched(), 'revision')],
        ['a numeric revision', searched({ revision: 12 })],
        ['no notice', without(searched(), 'notice')],
        ['no attribution', searched({ notice: without(notice, 'attribution') })],
        ['1001 rows', searched({ results: Array.from({ length: 1001 }, () => row) })],
        ['a row that is no object', searched({ results: ['a'] })],
        ['a row without a marker', searched({ results: [without(row, 'marker')] })],
        ['a place off the globe', withRow({ marker: [10, 95] })],
        ['a place of three numbers', withRow({ start: [10, 60, 4] })],
        ['bounds of three numbers', withRow({ bounds: [1, 2, 3] })],
        ['bounds west of the globe', withRow({ bounds: [-181, 60, 10, 61] })],
        ['bounds north of the globe', withRow({ bounds: [10, 60, 11, 91] })],
        ['bounds from east to west', withRow({ bounds: [10.12, 60, 10.06, 60.02] })],
        ['bounds from north to south', withRow({ bounds: [10.06, 60.02, 10.12, 60] })],
        ['a kind nobody knows', withRow({ kind: 'trail' })],
        ['a label nobody knows', withRow({ label: 'titled' })],
        ['a follow that is a text', withRow({ follow: 'yes' })],
        ['a reason nobody knows', withRow({ follow_reason: '<b>no</b>' })],
        ['a fraction of a piece', withRow({ part: 1.5 })],
        ['a drawing of texts', withRow({ drawing: [['a']] })],
        ['a name that is null', withRow({ name: null })],
        ['a number in the area that is a text', searched({ in_area: '1' })],
        ['a number in the area under zero', searched({ in_area: -1 })],
    ])('with %s is not used', async (_name, body) => {
        const it = setup();
        it.queue.push(answer(body));
        expect(await it.client.search({ view: VIEW })).toEqual({ ok: false, why: 'bad_answer' });
    });

    it('of a name looked for in the whole catalogue says how many are in the box, and of another search nothing', async () => {
        const it = setup();
        it.queue.push(answer(JSON.stringify(searched({ total: 3, in_area: 0 }))));
        expect(await it.client.search({ view: VIEW, text: 'Aker' })).toMatchObject({ value: { total: 3, inArea: 0 } });
        it.queue.push(answer(JSON.stringify(searched())));
        const plain = await it.client.search({ view: VIEW });
        expect(plain.ok && plain.value.inArea).toBeUndefined();
    });

    it('of a preview names up to eight outings', async () => {
        const it = await searchedSetup();
        it.queue.push(answer(withOutings(Array.from({ length: 8 }, () => ITS))));
        expect(await it.client.preview(OUTING)).toMatchObject({ ok: true });
    });

    it('with a key this client does not know is used', async () => {
        const it = setup();
        it.queue.push(answer(withRow({ elevation_m: 4 })));
        expect(await it.client.search({ view: VIEW })).toMatchObject({ ok: true });
    });

    it.each([
        ['another result than the one asked for', previewed({ result: { ...summary, id: ROUTE } })],
        ['another revision', previewed({ revision: '13' })],
        ['no lines', previewed({ preview: { partial: false } })],
        [
            'a window off the globe',
            previewed({ preview: { lines: [], partial: true, detail_bounds: [10, 60, 190, 61] } }),
        ],
        ['a window inside out', previewed({ preview: { lines: [], partial: true, detail_bounds: [11, 60, 10, 61] } })],
        ['an outing of it without its length', withOutings([{ id: ROUTE, covers_route: true, finish: 'loop' }])],
        ['more outings than the server names', withOutings(Array.from({ length: 9 }, () => ITS))],
    ])('of a preview with %s is not used', async (_name, body) => {
        const it = await searchedSetup();
        it.queue.push(answer(body));
        expect(await it.client.preview(OUTING)).toEqual({ ok: false, why: 'bad_answer' });
    });

    it.each([
        ['another id', lined({ id: ROUTE })],
        ['another revision', lined({ revision: '13' })],
        ['one point', lined({ line: [[10, 60]] })],
        ['a turn at its first point', lined({ turns_at: 0 })],
        ['a turn at its last point', lined({ turns_at: 1 })],
        ['a turn past its end', lined({ turns_at: 9 })],
        ['20,001 points', lined({ line: Array.from({ length: 20_001 }, () => [10, 60]) })],
        [
            'a point that is no number',
            lined({
                line: [
                    [10, 60],
                    ['10', 60],
                ],
            }),
        ],
    ])('of a line with %s is not used', async (_name, body) => {
        const it = await searchedSetup();
        it.queue.push(answer(body));
        expect(await it.client.line(OUTING, '12')).toEqual({ ok: false, why: 'bad_answer' });
    });

    it('of a line with a turn inside it, and of a row with bounds of no width, is used', async () => {
        const it = await searchedSetup();
        const there = [
            [10, 60],
            [10, 60.01],
            [10, 60],
        ];
        it.queue.push(answer(lined({ finish: 'return_same_way', turns_at: 1, line: there })));
        expect(await it.client.line(OUTING, '12')).toMatchObject({ ok: true, value: { turns_at: 1 } });
        it.queue.push(answer(searched({ results: [{ ...row, bounds: [10, 60, 10, 60.01] }] })));
        expect(await it.client.search({ view: VIEW })).toMatchObject({ ok: true });
    });

    it('of a next page from another revision is not used', async () => {
        const it = await searchedSetup();
        it.queue.push(answer(searched({ revision: '13' })));
        expect(await it.client.next()).toEqual({ ok: false, why: 'bad_answer' });
    });
});

describe('what stays behind', () => {
    it('is nothing: no line in the console, nothing stored, and no failure that says what was asked', async () => {
        const logs = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level));
        const stored = vi.spyOn(Storage.prototype, 'setItem');
        const it = setup();
        const outcomes: unknown[] = [];
        const ask = () => it.client.search({ view: VIEW, text: 'hemmelig' });
        outcomes.push(await ask());
        for (const response of [answer('nonsense'), answer({}, 500), answer({}, 422)]) {
            it.queue.push(response);
            outcomes.push(await ask());
        }
        const lost = held();
        it.queue.push(lost.promise);
        const pending = ask();
        await dispatched(it.sent, 5);
        lost.fail(new TypeError('Failed to fetch /api/routes/search hemmelig'));
        outcomes.push(await pending);
        it.world.broken = true;
        outcomes.push(await ask());

        for (const log of logs) expect(log).not.toHaveBeenCalled();
        expect(stored).not.toHaveBeenCalled();
        expect(JSON.stringify(outcomes.slice(1))).not.toMatch(/hemmelig|10\.0|60\.0/);
    });
});

describe('on the map page', () => {
    function page() {
        const listeners = new Set<() => void>();
        const state = reactive({
            account: { kind: 'guest', owner: 'guest', me: null },
            recorder: { phase: 'idle' },
        });
        const recorder = {
            state: { phase: 'idle' },
            subscribe: (listener: () => void) => {
                listeners.add(listener);
                return () => void listeners.delete(listener);
            },
        };
        const controller = {
            state,
            recorder,
            gateState: async () => ({ recording: recorder.state.phase !== 'idle' }),
        } as unknown as Page;
        const sent: Sent[] = [];
        const slow = held();
        const client = openRouteClient(controller, {
            fetch: (async (url: string, init: RequestInit) => {
                sent.push({ url, init });
                return sent.length === 1 ? byUrl(url) : slow.promise;
            }) as typeof fetch,
        });
        const cleared = vi.fn();
        client.onCleared(cleared);
        const change = (phase: string) => {
            recorder.state = { phase };
            for (const listener of listeners) listener();
        };
        return { state, listeners, sent, client, cleared, change, slow };
    }

    it.each([
        ['a walk begins', (it: ReturnType<typeof page>) => it.change('recording')],
        ['a walk is picked up', (it: ReturnType<typeof page>) => it.change('resume')],
        ['the account changes', (it: ReturnType<typeof page>) => void (it.state.account.owner = 'account:7')],
        ['the panel is taken down', (it: ReturnType<typeof page>) => it.client.dispose()],
    ])('ends a search at once when %s', async (_name, apply) => {
        const it = page();
        expect(await it.client.search({ view: VIEW })).toMatchObject({ ok: true });
        const pending = it.client.next();
        await dispatched(it.sent, 2);

        apply(it);

        expect(it.sent[1]!.init.signal!.aborted).toBe(true);
        expect(it.cleared).toHaveBeenCalledTimes(1);
        it.slow.give(answer(searched()));
        expect(await pending).toEqual({ ok: false, why: 'ended' });
    });

    it('keeps the search through what is no change, and lets go of the page when taken down', async () => {
        const it = page();
        await it.client.search({ view: VIEW });
        it.change('idle');
        it.state.account = { kind: 'offline', owner: 'guest', me: null };
        await nextTick();
        expect(it.cleared).not.toHaveBeenCalled();

        it.client.dispose();
        expect(it.listeners.size).toBe(0);
        it.cleared.mockClear();
        it.state.account.owner = 'account:7';
        expect(it.cleared).not.toHaveBeenCalled();
    });
});
