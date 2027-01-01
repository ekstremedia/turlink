// The model of the finder's public view (`routes/finder.ts`) over the real route client, with the device's state and the server
// stood in for: when a search is made and when not, what is held of it, and what each refusal leaves on the screen. The words
// for a result (`routes/describe.ts`) too. Ids, names and places are made up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { createI18n } from '../../resources/js/i18n';
import type { Box } from '../../resources/js/trips/geometry';
import { walkingMinutes } from '../../resources/js/routes/describe';
import { createRouteClient } from '../../resources/js/routes/client';
import type { SearchResult } from '../../resources/js/routes/contract';
import { watch } from 'vue';
import {
    askedText,
    factsOf,
    goingOf,
    pathOf,
    pictureOf,
    piecesOf,
    rowOf,
    startOf,
    titleOf,
} from '../../resources/js/routes/describe';
import {
    areaOf,
    MIDDLE_OF_M,
    ACTIVITIES,
    centredOn,
    COALESCE_MS,
    createRouteFinder,
    metresBetween,
    movedAway,
    LATE_MS,
    PIECE_ROWS,
    STILL_MS,
    TYPING_MS,
    type Place,
} from '../../resources/js/routes/finder';
import { gate, longestSideM } from '../../resources/js/routes/gate';
import { APART_MS, SETTLE_MS } from '../../resources/js/routes/pace';

const notice = {
    attribution: '© Kartverket',
    licence_url: 'https://creativecommons.org/licenses/by/4.0/',
    source_url: 'https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen',
    source_updated: '2026-12-15T06:00:00Z',
};
const uuid = (n: number) => `0d6f0d0e-7a43-4a2c-9a39-${String(n).padStart(12, '0')}`;
const summary = (n: number, more: object = {}) => ({
    kind: 'route',
    id: uuid(n),
    label: 'named',
    name: `Runde ${n}`,
    activity: 'walking',
    special_types: [],
    grade_state: 'unknown',
    shape: 'line',
    sections: 1,
    length_m: 640,
    bounds: [10.06, 60, 10.12, 60.02],
    follow: false,
    follow_reason: 'catalogue.follow.too_long',
    ...more,
});
const row = (n: number, more: object = {}, marker = [10.07, 60.01]) => ({
    ...summary(n, more),
    starts_inside: false,
    marker,
    part: n,
});
const page = (rows: number[], more = false, revision = '12') => ({
    revision,
    results: rows.map((n) => row(n)),
    ...(more ? { next_cursor: `c${rows.join('-')}` } : {}),
    notice,
});
const previewOf = (n: number, revision = '12') => ({
    revision,
    result: { ...summary(n), end: [10.07, 60.01], restrictions: [] },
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
});

const wholeOf = (n: number, revision = '12') => ({
    revision,
    id: uuid(n),
    exact: true,
    lines: [
        [
            [10.07, 60.01],
            [10.075, 60.012],
        ],
    ],
    notice,
});

/** An outing that may be followed, as its preview tells it, and its line. */
const outingOf = (n: number, revision = '12', more: object = {}) => {
    const { result, ...preview } = previewOf(n, revision);
    const { follow_reason: _, ...told } = result;
    const outing = { kind: 'outing', route_id: uuid(n + 100), finish: 'loop', start: [10.07, 60.01], follow: true };
    return { ...preview, result: { ...told, ...outing, ...more } };
};
const lineOf = (n: number, revision = '12') => ({
    revision,
    id: uuid(n),
    route_id: uuid(n + 100),
    activity: 'walking',
    finish: 'loop',
    total_m: 640,
    line: [
        [10.07, 60.01],
        [10.08, 60.011],
        [10.07, 60.01],
    ],
    notice,
});

/** What the gate sends of a box that is not too large. */
const gateBox = (box: Box) => (gate(box, { recording: false }) as { box: number[] }).box;

/** A view of about 4 km. */
const VIEW: Box = { west: 10.06, south: 60.0, east: 10.13, north: 60.02 };
const MIDDLE: Place = { lat: 60.01, lon: 10.095 };

interface Sent {
    url: string;
    body?: { box: number[]; text?: string; activities?: string[]; cursor?: string };
}
type Answer = { status?: number; body?: unknown; headers?: Record<string, string> } | 'offline';

/** A page that can follow nothing, for a finder that is only searched in. */
const noFollow = { start: async () => 'failed' as const, outing: async () => null, wanted: () => true };

/** A server that answers what a test queues, else by the address; `hold` keeps the next answer back. */
function setup({
    position = null as Place | null,
    view = VIEW as Box | null,
    asked = undefined as ((text: string) => string) | undefined,
} = {}) {
    const world = {
        view,
        position,
        before: null as Box | null,
        /** What the map will show when the panel stands, where it can be told. */
        coming: null as Box | null,
        kept: [] as Place[],
        recording: false as boolean | null,
        account: '7/1',
        /** The preview is before the person; there is a core; the line is what its preview says. */
        wanted: true,
        core: true,
        holds: true,
        followed: [] as string[],
        /** Resolves when Stop or a newer start takes the place of the one that waits. */
        overtaken: undefined as Promise<void> | undefined,
        overtake: () => {},
        /** The map is on the move, or a pointer is down on the list. */
        moving: false,
        released: undefined as Promise<void> | undefined,
        /** The map follows the position. */
        walked: false,
        addressChecks: 0,
    };
    const sent: Sent[] = [];
    const queue: Array<Answer | Promise<Answer>> = [];
    const client = createRouteClient({
        state: async () => ({ recording: world.recording }),
        account: () => world.account,
        fetch: (async (url: string, init: RequestInit) => {
            const body = init.body ? (JSON.parse(init.body as string) as Sent['body']) : undefined;
            sent.push({ url, body });
            const of = Number(url.slice(url.indexOf('9a39-') + 5, url.indexOf('9a39-') + 17));
            const usual = url.includes('/search')
                ? { body: page([1, 2]) }
                : url.includes('/geometry?')
                  ? { body: lineOf(of) }
                  : { body: url.includes('/line?') ? wholeOf(of) : previewOf(of) };
            const next: Answer = (await queue.shift()) ?? usual;
            if (next === 'offline') throw new TypeError('offline');
            return new Response(JSON.stringify(next.body ?? {}), { status: next.status ?? 200, headers: next.headers });
        }) as typeof fetch,
    });
    const model = createRouteFinder({
        client,
        asked,
        map: {
            admitted: () => world.addressChecks++,
            view: () => world.view,
            before: () => world.before,
            keep: (place) => void world.kept.push(place),
            coming: () => world.coming,
            moving: () => world.moving,
        },
        released: () => world.released,
        following: () => world.walked,
        position: () => world.position,
        follow: {
            // As the page's model has it (`trips/model.ts`, `trips-model.test.ts`).
            start: async (read, wanted) => {
                if (!wanted()) return 'dropped';
                const over = world.overtaken?.then(() => 'over' as const);
                const found = await Promise.race([world.core ? read({} as never) : null, ...(over ? [over] : [])]);
                if (!wanted() || found === 'over') return 'dropped';
                if (found) world.followed.push(`${Number(found.id.slice(-12))}/${found.revision}`);
                return found ? 'followed' : 'failed';
            },
            outing: async (_, answer) => (world.holds ? (answer as never) : null),
            wanted: () => world.wanted,
        },
    });
    return {
        world,
        sent,
        queue,
        client,
        model,
        state: model.state,
        hold: () => {
            let give!: (answer: Answer) => void;
            queue.push(new Promise<Answer>((resolve) => (give = resolve)));
            return give;
        },
        ids: () => model.state.results?.map((result) => Number(result.id.slice(-12))),
    };
}

/** Lets what is on its way arrive. */
type Finder = ReturnType<typeof setup>;
const settle = async () => {
    for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(0);
};
const coalesced = async () => {
    await vi.advanceTimersByTimeAsync(COALESCE_MS);
    await settle();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Another place than `VIEW`, of the same size. */
const ELSEWHERE: Box = { ...VIEW, west: 10.16, east: 10.23 };

/** The map moves, to another place unless one is given, and is left at rest until it is asked about. */
async function follows(finder: Finder, view = finder.world.view === ELSEWHERE ? VIEW : ELSEWHERE) {
    finder.world.view = view;
    finder.model.viewChanged();
    await vi.advanceTimersByTimeAsync(APART_MS);
    await settle();
}

/** An opened finder with its first answer. */
async function opened(options: Parameters<typeof setup>[0] = {}) {
    const finder = setup(options);
    finder.model.open();
    await settle();
    expect(finder.state.status).toBe('ready');
    return finder;
}

describe('the first search', () => {
    it('is one, of what the map shows when there is no position, for walking', async () => {
        const { sent, state, model, ids } = await opened();
        model.open();
        await coalesced();
        expect(sent).toHaveLength(1);
        expect(sent[0]!.body).toEqual({
            box: [10.06, 60, 10.13, 60.02],
            paths: true,
            activities: ['walking'],
            source: 'all',
            limit: 50,
        });
        expect(ids()).toEqual([1, 2]);
        expect([state.rest, state.total]).toEqual([null, undefined]);
        expect(state.credit).toMatchObject({ attribution: '© Kartverket', sourceDate: '2026-12-15' });
    });

    /** The map's box as the gate sends it. */
    const sentBox = ({ west, south, east, north }: Box) => [west, south, east, north];

    it('is of the map also when it is centred on the position', async () => {
        const finder = await opened({ position: MIDDLE });
        expect(finder.sent[0]!.body!.box).toEqual(sentBox(VIEW));
    });

    it.each([
        ['the panel has taken the map off the position since the press', { ...VIEW, west: 10.08, east: 10.15 }, null],
        ['the map had made room before the view was aimed', { ...VIEW, west: 10.1, east: 10.17 }, VIEW],
    ])('puts the position back, and searches what the map then shows, when %s', async (_, view, before) => {
        const world = { view: before ? view : VIEW };
        const kept: Place[] = [];
        const finder = setup({ position: MIDDLE });
        const model = createRouteFinder({
            client: finder.client,
            map: {
                view: () => world.view,
                before: () => before,
                keep: (place) => {
                    kept.push(place);
                    world.view = { ...VIEW, south: 59.9, north: 59.92 };
                },
            },
            position: () => MIDDLE,
            follow: noFollow,
        });
        model.aim();
        world.view = view;
        model.open();
        await settle();
        expect(kept).toEqual([MIDDLE]);
        expect(finder.sent.map((request) => request.body!.box)).toEqual([[10.06, 59.9, 10.13, 59.92]]);
    });

    it('waits for a map and makes it then', async () => {
        const finder = setup({ view: null });
        finder.model.open();
        await coalesced();
        expect([finder.state.status, finder.sent.length]).toEqual(['waiting', 0]);
        finder.world.view = VIEW;
        finder.model.viewChanged();
        await settle();
        expect([finder.state.status, finder.sent.length]).toEqual(['ready', 1]);
    });
});

/** Some 280 km by 110 km: more than one search takes, and not more than its middle is taken of. */
const WIDE: Box = { west: 9.0, south: 59.5, east: 14.0, north: 60.5 };
const asMiddle = [9.85, 59.175, 13.15, 60.825];

describe('a view too large for one search', () => {
    it('is asked about in its middle, some 180 km each side, and says so', async () => {
        const { sent, state, model } = await opened({ view: WIDE });
        expect(sent[0]!.body!.box).toEqual(asMiddle);
        expect(state.middle).toBe(true);
        // The same view again is the same area: nothing is asked for it, and a new name asks the same.
        model.viewChanged();
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect(sent).toHaveLength(1);
        model.type('Aker');
        await coalesced();
        expect(sent.slice(1).map((request) => request.body!.box)).toEqual([asMiddle]);
        expect(state.middle).toBe(true);
    });

    it('gives way to the area on the map once that is another one than was asked about', async () => {
        const finder = await opened({ view: WIDE });
        await follows(finder, { west: 10.3, south: 59.9, east: 10.6, north: 60.1 });
        expect([finder.state.middle, finder.sent[1]!.body!.box]).toEqual([false, [10.3, 59.9, 10.6, 60.1]]);
    });

    it('is not asked about at all over some 400 km, until the view can be, however little that takes', async () => {
        const finder = setup({ view: { west: 9.0, south: 59.5, east: 17.0, north: 60.5 } });
        finder.model.open();
        await settle();
        expect([finder.state.status, finder.sent.length]).toEqual(['too_wide', 0]);
        // Zoomed in by half and still too large: nothing to ask that would only be refused again.
        await follows(finder, { west: 9.0, south: 59.5, east: 16.5, north: 60.5 });
        expect([finder.state.status, finder.sent.length]).toEqual(['too_wide', 0]);
        await follows(finder, { west: 9.0, south: 59.5, east: 16.0, north: 60.5 });
        expect([finder.state.status, finder.state.middle, finder.sent.length]).toEqual(['ready', true, 1]);
    });

    it('is never made by the wider search, which stays within what the server takes', async () => {
        const finder = setup({ view: { west: 10.2, south: 60.4, east: 10.7, north: 60.73 } });
        finder.queue.push({ body: page([]) });
        finder.model.open();
        await settle();
        expect([finder.state.middle, finder.state.canWiden]).toEqual([false, true]);
        await follows(finder, { west: 9.95, south: 60.235, east: 10.95, north: 60.895 });
        const [, south, , north] = finder.sent[1]!.body!.box as [number, number, number, number];
        expect([finder.state.middle, finder.state.status, (north - south).toFixed(2)]).toEqual([
            false,
            'ready',
            '0.66',
        ]);
    });

    it('is chosen by the size alone: no earlier refusal makes it another', async () => {
        const finder = setup({ view: WIDE });
        finder.world.recording = null;
        finder.model.open();
        await settle();
        expect([finder.state.status, finder.sent.length]).toEqual(['unread', 0]);
        finder.world.recording = false;
        finder.queue.push({ status: 409, body: { message: 'api.error.search_too_broad' } });
        finder.model.retry();
        await settle();
        finder.model.submit();
        await settle();
        expect(finder.sent.map((request) => request.body!.box)).toEqual([asMiddle, asMiddle]);
    });

    it('is a middle that passes the size limit wherever in Norway or on Svalbard it is', () => {
        let seed = 7;
        const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
        const count = { view: 0, middle: 0, none: 0 };
        for (let at = 0; at < 20_000; at++) {
            const south = 57.5 + random() * 21;
            const west = 4 + random() * 27;
            const view = {
                west,
                south,
                east: west + (1 + random() * 500) / 111.2 / Math.cos((south * Math.PI) / 180),
                north: south + (1 + random() * 500) / 111.2,
            };
            const { area, middle } = areaOf(view);
            const sent = gate(area, { recording: false });
            if (middle) {
                count.middle++;
                expect(sent, JSON.stringify(view)).toHaveProperty('box');
                expect(longestSideM(view)).toBeLessThanOrEqual(MIDDLE_OF_M);
                expect((area.north - area.south) * 111.195).toBeGreaterThan(180);
                expect((area.north - area.south) * 111.195).toBeLessThan(185);
            } else if ('box' in sent) {
                count.view++;
                expect(area).toEqual(view);
            } else {
                count.none++;
                expect(sent).toEqual({ refused: 'too_wide' });
                expect(longestSideM(view), JSON.stringify(view)).toBeGreaterThan(MIDDLE_OF_M);
            }
        }
        expect(Math.min(count.view, count.middle, count.none)).toBeGreaterThan(500);
    });
});

describe('the map being moved', () => {
    it('to the same area sends nothing, however often it comes to rest there', async () => {
        const { sent, model } = await opened({ position: MIDDLE });
        for (let rest = 0; rest < 10; rest++) {
            model.viewChanged();
            await vi.advanceTimersByTimeAsync(APART_MS);
        }
        expect(sent).toHaveLength(1);
    });

    it('away and back again before it has rested asks nothing', async () => {
        const { sent, model, world, state } = await opened();
        world.view = ELSEWHERE;
        model.viewChanged();
        expect(state.elsewhere).toBe(true);
        await vi.advanceTimersByTimeAsync(SETTLE_MS - 100);
        world.view = VIEW;
        model.viewChanged();
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect([sent.length, state.elsewhere]).toEqual([1, false]);
    });

    it('is asked about once it rests, of the last view, where that is clearly another', async () => {
        const { sent, model, world } = await opened();
        world.view = { ...VIEW, west: VIEW.west + 0.003, east: VIEW.east + 0.003 };
        model.viewChanged();
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect(sent).toHaveLength(1);
        for (const west of [10.08, 10.1]) {
            world.view = { ...VIEW, west, east: west + 0.07 };
            model.viewChanged();
            await vi.advanceTimersByTimeAsync(SETTLE_MS - 100);
        }
        expect(sent).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(100);
        await settle();
        expect([sent.length, sent[1]!.body!.box]).toEqual([2, [10.1, 60, 10.17, 60.02]]);
    });

    it('over and over starts at most one search a second', async () => {
        const { sent, model, world } = await opened();
        await vi.advanceTimersByTimeAsync(APART_MS);
        for (let move = 0; move < 20; move++) {
            world.view = { ...VIEW, west: 10.2 + move / 10, east: 10.27 + move / 10 };
            model.viewChanged();
            await vi.advanceTimersByTimeAsync(400);
            await settle();
        }
        await vi.advanceTimersByTimeAsync(APART_MS);
        await settle();
        // Eight seconds of moves, and the one after the last of them.
        expect(sent.length).toBeGreaterThan(5);
        expect(sent.length).toBeLessThanOrEqual(11);
        expect(sent.at(-1)!.body!.box).toEqual([12.1, 60, 12.17, 60.02]);
    });

    it('is not asked about while the map is on the move still', async () => {
        const { sent, model, world } = await opened();
        world.view = ELSEWHERE;
        model.viewChanged();
        world.moving = true;
        await vi.advanceTimersByTimeAsync(5000);
        expect(sent).toHaveLength(1);
        world.moving = false;
        model.viewChanged();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        await settle();
        expect(sent).toHaveLength(2);
    });

    it('keeps the rows until the answer is there, and says after half a second that it is fetching', async () => {
        const finder = await opened();
        const blocks = finder.state.blocks;
        const give = finder.hold();
        await vi.advanceTimersByTimeAsync(APART_MS);
        finder.world.view = ELSEWHERE;
        finder.model.viewChanged();
        await vi.advanceTimersByTimeAsync(SETTLE_MS);
        await settle();
        expect([finder.state.status, finder.state.late, finder.state.blocks]).toEqual(['loading', false, blocks]);
        await vi.advanceTimersByTimeAsync(LATE_MS);
        expect([finder.state.late, finder.state.blocks]).toEqual([true, blocks]);
        give({ body: page([3]) });
        await settle();
        expect([finder.ids(), finder.state.status, finder.state.followed]).toEqual([[3], 'ready', true]);
    });

    it('into the same routes in the same order leaves them as they are', async () => {
        const finder = await opened();
        const [blocks, results] = [finder.state.blocks, finder.state.results];
        await follows(finder);
        expect([finder.sent.length, finder.state.status]).toEqual([2, 'ready']);
        expect(finder.state.blocks).toBe(blocks);
        expect(finder.state.results).toBe(results);
        // Another order is another list.
        finder.queue.push({ body: page([2, 1]) });
        await follows(finder);
        expect(finder.ids()).toEqual([2, 1]);
    });

    it('into a long list with the same start and number asks for none of it again', async () => {
        const finder = setup();
        finder.queue.push({ body: { ...page([1, 2], true), total: 3 } }, { body: { ...page([3]), total: 3 } });
        finder.model.open();
        await settle();
        const blocks = finder.state.blocks;
        finder.queue.push({ body: { ...page([1, 2], true), total: 3 } });
        await follows(finder);
        await vi.advanceTimersByTimeAsync(STILL_MS);
        await settle();
        expect([finder.sent.length, finder.state.rest, finder.state.blocks]).toEqual([3, null, blocks]);
        // One more in all: another list.
        finder.queue.push({ body: { ...page([1, 2], true), total: 4 } });
        await follows(finder);
        expect([finder.ids(), finder.state.rest]).toEqual([[1, 2], 'coming']);
    });

    it('refreshes walker paths on later pages even with the same first page and total', async () => {
        const finder = setup({ position: MIDDLE });
        const walk = (id: number) =>
            row(id, {
                kind: 'outing',
                community_revision: String(id),
                start: [10.07, 60.01],
                walker_path: [
                    [10.07, 60.01],
                    [10.08, 60.011],
                ],
            });
        const first = { body: { ...page([1], true), total: 2, results: [walk(1)] } };
        const last = (id: number) => ({ body: { ...page([]), total: 2, results: [walk(id)] } });
        finder.queue.push(first, last(2));
        finder.model.open();
        await settle();
        expect(finder.ids()).toEqual([1, 2]);
        finder.queue.push(first, last(3));
        await follows(finder);
        await vi.advanceTimersByTimeAsync(STILL_MS);
        await settle();
        expect(finder.ids()).toEqual([1, 3]);
        expect(finder.sent).toHaveLength(4);
    });

    it('has the rest of a long answer asked for once it has stood still a second more', async () => {
        const finder = await opened();
        finder.queue.push({ body: { ...page([3], true), total: 2 } }, { body: { ...page([4]), total: 2 } });
        finder.world.view = ELSEWHERE;
        finder.model.viewChanged();
        await vi.advanceTimersByTimeAsync(APART_MS);
        await settle();
        expect([finder.ids(), finder.state.total, finder.state.rest]).toEqual([[3], 2, 'coming']);
        await vi.advanceTimersByTimeAsync(STILL_MS - 100);
        // Moved a little, which asks nothing: the wait starts over.
        finder.model.viewChanged();
        await vi.advanceTimersByTimeAsync(STILL_MS - 1);
        expect(finder.sent).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1);
        await settle();
        expect([finder.sent.length, finder.ids(), finder.state.rest]).toEqual([3, [3, 4], null]);
    });

    it('has the rest of a long answer asked for at once where the list is near its end', async () => {
        const finder = await opened();
        finder.queue.push({ body: page([3], true) }, { body: page([4]) });
        await follows(finder);
        expect(finder.sent).toHaveLength(2);
        finder.model.more();
        await settle();
        expect([finder.sent.length, finder.ids()]).toEqual([3, [3, 4]]);
    });

    it('after a failure is asked about again where it shows another area than the one that failed', async () => {
        const finder = await opened();
        finder.queue.push({ status: 503 });
        await follows(finder);
        expect([finder.state.status, finder.ids()]).toEqual(['unavailable', [1, 2]]);
        await follows(finder, { ...ELSEWHERE, west: ELSEWHERE.west + 0.002, east: ELSEWHERE.east + 0.002 });
        expect(finder.sent).toHaveLength(2);
        await follows(finder, { ...VIEW, west: 10.3, east: 10.37 });
        expect([finder.state.status, finder.sent.length]).toEqual(['ready', 3]);
    });

    it('while it follows the position is another only half a view away, or half again as large or small', async () => {
        const finder = await opened();
        finder.world.walked = true;
        const shifted = (east: number): Box => ({ ...VIEW, west: VIEW.west + east, east: VIEW.east + east });
        for (const east of [0.01, 0.02, 0.034]) await follows(finder, shifted(east));
        expect([finder.sent.length, finder.state.elsewhere]).toEqual([1, false]);
        await follows(finder, shifted(0.036));
        expect(finder.sent).toHaveLength(2);
        // Following no more: the next look is by a twentieth again.
        finder.world.walked = false;
        finder.model.viewChanged();
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect(finder.sent).toHaveLength(2);
        await follows(finder, shifted(0.041));
        expect(finder.sent).toHaveLength(3);
        finder.world.walked = true;
        await follows(finder, { west: 10.06, south: 59.99, east: 10.21, north: 60.03 });
        expect(finder.sent).toHaveLength(4);
    });

    it('that follows the position through a failure is asked once, however long it stands', async () => {
        const finder = await opened();
        finder.world.walked = true;
        finder.queue.push(...Array.from({ length: 60 }, () => ({ status: 503 })));
        for (let fix = 0; fix < 60; fix++) {
            finder.world.view = ELSEWHERE;
            finder.model.viewChanged();
            await vi.advanceTimersByTimeAsync(1000);
        }
        expect([finder.sent.length, finder.state.status]).toEqual([2, 'unavailable']);
    });

    it('into the same routes with rows elsewhere renews how far off those are, and moves no row', async () => {
        const finder = await opened();
        const answer = () => ({
            body: { ...page([1]), results: [row(1), row(2, {}, [10.6, 60.01])], total: 2, in_area: 1 },
        });
        finder.queue.push(answer());
        finder.model.type('Runde');
        await coalesced();
        const [blocks, far] = [finder.state.blocks, finder.state.results![1]!];
        finder.queue.push(answer());
        await follows(finder);
        expect(finder.sent).toHaveLength(3);
        const now = finder.state.results![1]!;
        expect(far.awayM! - now.awayM!).toBeGreaterThan(5000);
        expect(finder.state.blocks.map((block) => block.key)).toEqual(blocks.map((block) => block.key));
        expect([finder.state.blocks[0], finder.ids(), finder.state.followed]).toEqual([blocks[0], [1, 2], false]);
    });

    it('into the same routes takes what a row says otherwise into its place', async () => {
        const finder = await opened();
        const blocks = finder.state.blocks;
        finder.queue.push({ body: { ...page([1, 2]), results: [row(1), row(2, { name: 'Ny runde' })] } });
        await follows(finder);
        expect(finder.state.blocks[0]!.key).toBe(blocks[0]!.key);
        expect([finder.state.results![0], finder.state.results![1]!.name]).toEqual([blocks[0]!.results[0], 'Ny runde']);
    });

    /** `VIEW` zoomed in about its middle, to this share of its sides. */
    const zoomed = (share: number): Box => ({
        west: 10.095 - 0.035 * share,
        south: 60.01 - 0.01 * share,
        east: 10.095 + 0.035 * share,
        north: 60.01 + 0.01 * share,
    });
    const tooMany = { status: 409, body: { message: 'api.error.search_too_broad' } };

    it('closer in, however little, is asked about after "too many"', async () => {
        const finder = setup();
        finder.queue.push(tooMany);
        finder.model.open();
        await settle();
        await follows(finder, VIEW);
        expect([finder.state.status, finder.sent.length]).toEqual(['too_broad', 1]);
        await follows(finder, zoomed(0.99));
        expect([finder.state.status, finder.sent.length]).toEqual(['ready', 2]);
    });

    it('closer in while the search that was refused was on its way is asked about', async () => {
        const finder = setup();
        const give = finder.hold();
        finder.model.open();
        await settle();
        await follows(finder, zoomed(0.99));
        expect(finder.sent).toHaveLength(1);
        give(tooMany);
        await settle();
        await vi.advanceTimersByTimeAsync(APART_MS);
        await settle();
        expect([finder.state.status, finder.sent.length]).toEqual(['ready', 2]);
    });

    it('that waited for a map is not asked about while the list is not before the person', async () => {
        const finder = setup({ view: null });
        finder.model.open();
        finder.model.hold(true);
        finder.world.view = VIEW;
        finder.model.viewChanged();
        await vi.advanceTimersByTimeAsync(5000);
        expect(finder.sent).toHaveLength(0);
        finder.model.hold(false);
        await settle();
        expect([finder.sent.length, finder.state.status]).toEqual([1, 'ready']);
    });

    it('and a name typed in the same moment make one search, whichever wait is over first', async () => {
        for (const rest of [0, TYPING_MS - 50, APART_MS]) {
            const finder = await opened();
            await vi.advanceTimersByTimeAsync(rest);
            finder.model.type('Aker');
            finder.world.view = ELSEWHERE;
            finder.model.viewChanged();
            await vi.advanceTimersByTimeAsync(3000);
            await settle();
            expect(finder.sent.slice(1).map(({ body }) => [body!.text, body!.box])).toEqual([
                ['Aker', [10.16, 60, 10.23, 60.02]],
            ]);
            expect(finder.state.followed).toBe(false);
        }
    });

    it('and a name typed while the map is on the move wait for it', async () => {
        const finder = await opened();
        finder.world.moving = true;
        finder.model.type('Aker');
        await vi.advanceTimersByTimeAsync(2000);
        expect(finder.sent).toHaveLength(1);
        finder.world.moving = false;
        finder.world.view = ELSEWHERE;
        finder.model.viewChanged();
        await vi.advanceTimersByTimeAsync(2000);
        await settle();
        expect(finder.sent.slice(1).map(({ body }) => body!.text)).toEqual(['Aker']);
    });

    it('before the answer for a new name leaves that answer starting at its top', async () => {
        const finder = await opened();
        const give = finder.hold();
        finder.model.type('Aker');
        await coalesced();
        await follows(finder);
        give({ body: page([3]) });
        await settle();
        expect([finder.sent.length, finder.state.followed]).toEqual([3, false]);
    });

    it('under a wait the server asked for is told as another area until it is asked', async () => {
        const finder = await opened();
        finder.queue.push({ body: page([3], true) }, { status: 429, headers: { 'retry-after': '7' } });
        await follows(finder);
        finder.model.more();
        await settle();
        expect([finder.state.status, finder.state.rest, finder.state.elsewhere]).toEqual(['ready', 'throttled', false]);
        await follows(finder);
        expect([finder.sent.length, finder.state.elsewhere]).toEqual([3, true]);
        await vi.advanceTimersByTimeAsync(7000);
        await settle();
        expect([finder.sent.length, finder.state.elsewhere]).toEqual([4, false]);
    });

    it('after a list that ended is asked about by "Search again" as the view is', async () => {
        const finder = await opened();
        finder.model.select(uuid(1));
        await settle();
        finder.world.view = ELSEWHERE;
        finder.model.viewChanged();
        finder.client.invalidate();
        await settle();
        expect(finder.state.status).toBe('ended');
        finder.model.retry();
        await settle();
        expect([finder.state.status, finder.sent.at(-1)!.body!.box]).toEqual(['ready', [10.16, 60, 10.23, 60.02]]);
    });

    it('through a wait the server asked for is asked about once that is over, as the view is then', async () => {
        const finder = await opened();
        finder.queue.push({ status: 429, headers: { 'retry-after': '7' } });
        await follows(finder);
        await follows(finder, { ...VIEW, west: 10.3, east: 10.37 });
        expect([finder.state.status, finder.sent.length]).toEqual(['throttled', 2]);
        await vi.advanceTimersByTimeAsync(7000);
        await settle();
        expect([finder.state.status, finder.sent.length, finder.sent[2]!.body!.box]).toEqual([
            'ready',
            3,
            [10.3, 60, 10.37, 60.02],
        ]);
    });

    it('while a preview or a choice is on show is asked about after Back', async () => {
        const finder = await opened();
        finder.model.select(uuid(1));
        await settle();
        const before = finder.sent.length;
        await follows(finder);
        expect(finder.sent).toHaveLength(before);
        finder.model.back();
        await vi.advanceTimersByTimeAsync(APART_MS);
        await settle();
        expect(finder.sent.length).toBe(before + 1);
        finder.model.choose([uuid(1), uuid(2)]);
        await follows(finder);
        expect(finder.sent.length).toBe(before + 1);
        finder.model.unchoose();
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect(finder.sent.length).toBe(before + 2);
        // Back with the camera's own return to the same area asks nothing.
        finder.model.select(uuid(1));
        await settle();
        const here = finder.world.view!;
        finder.world.view = { ...VIEW, west: 10.3, east: 10.37 };
        finder.model.viewChanged();
        finder.model.back();
        finder.world.view = here;
        finder.model.viewChanged();
        const then = finder.sent.length;
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect(finder.sent).toHaveLength(then);
    });

    it('while the page holds it back is asked about once it lets go', async () => {
        const finder = await opened();
        finder.model.hold(true);
        await follows(finder);
        await follows(finder, { ...VIEW, west: 10.3, east: 10.37 });
        expect(finder.sent).toHaveLength(1);
        finder.model.hold(false);
        await vi.advanceTimersByTimeAsync(APART_MS);
        await settle();
        expect([finder.sent.length, finder.sent[1]!.body!.box]).toEqual([2, [10.3, 60, 10.37, 60.02]]);
    });

    it('is asked about once more when a network that failed it is back, and not otherwise', async () => {
        const finder = await opened();
        finder.model.online();
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect(finder.sent).toHaveLength(1);
        finder.queue.push('offline');
        await follows(finder);
        finder.model.online();
        await vi.advanceTimersByTimeAsync(APART_MS);
        await settle();
        expect([finder.state.status, finder.sent.length]).toEqual(['ready', 3]);
    });

    it('does not have its rows swapped while a pointer is down on the list', async () => {
        const finder = await opened();
        let up!: () => void;
        finder.world.released = new Promise((resolve) => (up = resolve));
        finder.queue.push({ body: page([3]) });
        await follows(finder);
        expect([finder.ids(), finder.state.status]).toEqual([[1, 2], 'loading']);
        up();
        await settle();
        expect([finder.ids(), finder.state.status]).toEqual([[3], 'ready']);
    });

    it('with a name typed is asked about by the same rule', async () => {
        const finder = await opened();
        finder.model.type('Aker');
        await coalesced();
        await follows(finder);
        expect([finder.sent.at(-1)!.body!.text, finder.sent.at(-1)!.body!.box]).toEqual([
            'Aker',
            [10.16, 60, 10.23, 60.02],
        ]);
    });

    it('is told clearly from a small move by a twentieth of the view', () => {
        const shifted = (east: number, north = 0): Box => ({
            west: VIEW.west + east,
            south: VIEW.south + north,
            east: VIEW.east + east,
            north: VIEW.north + north,
        });
        const scaled = (by: number): Box => ({ ...VIEW, west: 10.095 - 0.035 * by, east: 10.095 + 0.035 * by });
        expect(
            [VIEW, shifted(0.003), shifted(0, 0.0009), scaled(1.04), scaled(0.96)].map((view) => movedAway(VIEW, view)),
        ).toEqual([false, false, false, false, false]);
        expect(
            [shifted(0.004), shifted(-0.004), shifted(0, 0.0011), scaled(1.06), scaled(0.94)].map((view) =>
                movedAway(VIEW, view),
            ),
        ).toEqual([true, true, true, true, true]);
        expect(centredOn(VIEW, MIDDLE)).toBe(true);
        expect(centredOn(VIEW, { lat: 60.01, lon: 10.11 })).toBe(false);
    });
});

describe('the name', () => {
    it('is asked for once after a pause, and at once on Enter', async () => {
        const { sent, model, state } = await opened();
        model.type('Ak');
        await vi.advanceTimersByTimeAsync(TYPING_MS - 1);
        model.type('Aker');
        await vi.advanceTimersByTimeAsync(TYPING_MS - 1);
        expect(sent).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await settle();
        expect([sent.length, sent[1]!.body!.text]).toEqual([2, 'Aker']);

        model.type('Akerselva');
        model.submit();
        await settle();
        expect(sent).toHaveLength(3);
        await coalesced();
        model.submit();
        await settle();
        expect([sent.length, state.status]).toEqual([3, 'ready']);
    });

    it('cleared goes back to the search without one, of the same area', async () => {
        const { sent, model, world } = await opened();
        model.type('Aker');
        // Too little to be another area: the one that was asked about is kept to.
        world.view = { ...VIEW, west: VIEW.west + 0.002, east: VIEW.east + 0.002 };
        await coalesced();
        model.type('');
        expect(sent).toHaveLength(2);
        await coalesced();
        expect(sent[2]!.body).toEqual(sent[0]!.body);
    });

    it('typed and cleared within the pause sends nothing', async () => {
        const { sent, model } = await opened();
        model.type('Aker');
        model.type('');
        await coalesced();
        expect(sent).toHaveLength(1);
    });

    it('is at most 80 characters', async () => {
        const { model, state } = await opened();
        model.type('a'.repeat(200));
        expect(state.text).toHaveLength(80);
    });

    it('takes the answer of the newer search, whatever comes first', async () => {
        const finder = await opened();
        const older = finder.hold();
        finder.model.type('A');
        finder.model.submit();
        await settle();
        const newer = finder.hold();
        finder.model.type('AB');
        finder.model.submit();
        await settle();
        expect(finder.state.status).toBe('loading');
        newer({ body: page([8]) });
        await settle();
        older({ body: page([7]) });
        await settle();
        expect([finder.ids(), finder.state.status]).toEqual([[8], 'ready']);
    });
});

describe('a name looked for in the whole catalogue', () => {
    /** A page whose first `inArea` rows of all `total` are in the area; the others stand a degree north of its middle. */
    const named = (rows: number[], inArea: number, total = rows.length, more = false) => ({
        ...page(rows, more),
        results: rows.map((n, at) => row(n, {}, at < inArea ? [10.07, 60.01] : [10.095, 61.01])),
        total,
        in_area: inArea,
    });
    const away = (finder: ReturnType<typeof setup>) => finder.state.results!.map(({ awayM }) => awayM !== undefined);
    const kept = (finder: ReturnType<typeof setup>) =>
        finder.state.blocks.map(({ elsewhere, results }) => [elsewhere, results.length]);

    async function searched(answer: object) {
        const finder = await opened();
        finder.queue.push({ body: answer });
        finder.model.type('Aker');
        await coalesced();
        return finder;
    }

    it('updates which walk is outside the view even if the order and counts stay the same', async () => {
        const answer = (outside: boolean) => ({
            ...named([1, 2], 1),
            results: [row(1, { kind: 'outing', community_revision: '1', walker_elsewhere: outside }), row(2)],
        });
        const finder = await searched(answer(false));
        expect(away(finder)).toEqual([false, true]);
        finder.queue.push({ body: answer(true) });
        await follows(finder);
        expect(away(finder)).toEqual([true, false]);
    });

    it('keeps those in the area apart from those elsewhere, which say how far off the middle of it they are', async () => {
        const finder = await searched(named([1, 2, 3], 2));
        expect([away(finder), kept(finder), finder.state.inArea, finder.state.total]).toEqual([
            [false, false, true],
            [
                [false, 2],
                [true, 1],
            ],
            2,
            3,
        ]);
        // One degree of latitude.
        expect(finder.state.results![2]!.awayM).toBeCloseTo(111_195, -1);
        // The next search without a name has no such parts.
        finder.model.type('');
        await coalesced();
        expect([away(finder), kept(finder), finder.state.inArea]).toEqual([[false, false], [[false, 2]], undefined]);
    });

    it('counts on through the later answers, where the area’s own end in one of them', async () => {
        const finder = await opened();
        finder.queue.push({ body: named([1, 2], 3, 5, true) }, { body: named([3, 4, 5], 3, 5) });
        finder.model.type('Aker');
        await coalesced();
        expect([finder.ids(), away(finder)]).toEqual([
            [1, 2, 3, 4, 5],
            [false, false, false, true, true],
        ]);
        expect(kept(finder)).toEqual([
            [false, 2],
            [false, 1],
            [true, 2],
        ]);
    });

    it('takes a gone one off the number of its own part', async () => {
        const finder = await searched(named([1, 2, 3], 2));
        finder.queue.push({ status: 404 });
        finder.model.select(uuid(1));
        await settle();
        expect([finder.state.inArea, finder.state.total]).toEqual([1, 2]);
        finder.queue.push({ status: 404 });
        finder.model.select(uuid(3));
        await settle();
        expect([finder.state.inArea, finder.state.total]).toEqual([1, 1]);
    });

    it('offers no wider area where it found nothing, as that would find no more', async () => {
        const finder = await searched(named([], 0, 0));
        expect([finder.state.status, finder.state.canWiden]).toEqual(['ready', false]);
        // Looked for in the area alone, the same answer may be asked of a wider one.
        finder.queue.push({ body: page([]) });
        finder.model.type('Ak');
        await coalesced();
        expect([finder.state.inArea, finder.state.canWiden]).toEqual([undefined, true]);
    });

    it('can be searched however large the view is, in the box round its middle', async () => {
        const huge: Box = { west: 4, south: 58, east: 30, north: 71 };
        expect(longestSideM(huge)).toBeGreaterThan(MIDDLE_OF_M);
        expect(areaOf(huge)).toEqual({ area: huge, middle: false });
        const finder = setup({ view: huge });
        finder.model.open();
        await settle();
        expect([finder.state.status, finder.sent]).toEqual(['too_wide', []]);

        finder.model.type('Aker');
        await coalesced();
        expect([finder.state.status, finder.state.middle, finder.sent.length]).toEqual(['ready', true, 1]);
        expect(finder.sent[0]!.body!.box).toEqual(gateBox(areaOf(huge, true).area));
        expect(longestSideM(areaOf(huge, true).area)).toBeLessThan(200_000);
        // The view is the one asked about: nothing more is asked for it.
        await follows(finder, huge);
        expect(finder.sent).toHaveLength(1);
    });

    it('asks nothing of a view of the whole country once the name is gone, though the name had its middle searched', async () => {
        const huge: Box = { west: 4, south: 58, east: 30, north: 71 };
        const finder = setup({ view: huge });
        finder.model.open();
        await settle();
        finder.model.type('Aker');
        await coalesced();
        expect([finder.state.status, finder.sent.length]).toEqual(['ready', 1]);

        // A chip pressed with the name still there keeps to the middle it was allowed for.
        finder.model.setActivities(['skiing']);
        await coalesced();
        expect(finder.sent[1]!.body!.box).toEqual(finder.sent[0]!.body!.box);

        finder.model.type('');
        await coalesced();
        expect([finder.state.status, finder.sent.length, finder.state.results]).toEqual(['too_wide', 2, null]);
        // A move over a view that cannot be asked about says the same, with no list under it.
        await follows(finder, { ...huge, west: 5 });
        expect([finder.state.status, finder.sent.length, finder.state.results]).toEqual(['too_wide', 2, null]);
    });

    it('searches what the map shows by then when the name is gone and the view has become one that can be asked', async () => {
        const finder = setup({ view: { west: 4, south: 58, east: 30, north: 71 } });
        finder.model.open();
        await settle();
        finder.model.type('Aker');
        await coalesced();
        finder.world.view = VIEW;
        finder.model.type('');
        await coalesced();
        expect([finder.state.status, finder.sent[1]!.body!.box]).toEqual(['ready', gateBox(VIEW)]);
    });

    it.each([
        ['the button of a search that failed', ['offline'] as Answer[], (finder: Finder) => finder.model.retry()],
        [
            'the button for the rest of a list that is stale',
            [{ body: page([1], true) }, { status: 409, body: { message: 'api.error.search_stale' } }] as Answer[],
            (finder: Finder) => finder.model.fetchRest(),
        ],
    ])('is not asked about by %s, pressed within the pause after the name was emptied', async (_, answers, press) => {
        const finder = setup({ view: { west: 4, south: 58, east: 30, north: 71 } });
        finder.queue.push(...answers);
        finder.model.open();
        await settle();
        finder.model.type('Aker');
        await coalesced();
        const asked = finder.sent.length;

        finder.model.type('');
        press(finder);
        await settle();
        expect([finder.state.status, finder.sent.length]).toEqual(['too_wide', asked]);
        await coalesced();
        expect([finder.state.status, finder.sent.length]).toEqual(['too_wide', asked]);
    });

    it('is not asked for during a walk, however large the view is', async () => {
        const finder = setup({ view: { west: 4, south: 58, east: 30, north: 71 } });
        finder.world.recording = true;
        finder.model.open();
        await settle();
        finder.model.type('Aker');
        await coalesced();
        expect([finder.state.status, finder.sent]).toEqual(['recording', []]);
    });
});

describe('the page’s own word for a numbered route', () => {
    const english = createI18n(() => ({ locale: 'en', messages: en }));

    it('is asked for in the server’s, where a number follows it', () => {
        expect(askedText('Route 12a', english)).toBe('Rute 12a');
        expect(askedText('route  F12 north', english)).toBe('Rute  F12 north');
        expect(
            askedText(
                'RUTA 7',
                createI18n(() => ({ locale: 'es', messages: es })),
            ),
        ).toBe('Rute 7');
        for (const [locale, words] of [
            ['nb', nb],
            ['nn', nn],
        ] as const)
            expect(
                askedText(
                    'Rute 7',
                    createI18n(() => ({ locale, messages: words })),
                ),
            ).toBe('Rute 7');
    });

    it('is asked for as typed otherwise', () => {
        for (const text of ['Route', 'Route north', 'Routes 12', 'Old Route 12', '12a', 'Ruta 12a', 'Route12'])
            expect(askedText(text, english)).toBe(text);
    });

    it('stays in the field as typed', async () => {
        const finder = setup({ asked: (text) => askedText(text, english) });
        finder.model.open();
        await settle();
        finder.model.type('Route 12a');
        await coalesced();
        expect([finder.sent.at(-1)!.body!.text, finder.state.text]).toEqual(['Rute 12a', 'Route 12a']);
    });
});

describe('the activities', () => {
    it('are asked for together after a pause, in the list’s order', async () => {
        const { sent, model, state } = await opened();
        model.setActivities(['walking', 'skiing']);
        model.setActivities(['cycling', 'walking', 'skiing']);
        await coalesced();
        expect([sent.length, sent[1]!.body!.activities]).toEqual([2, ['walking', 'skiing', 'cycling']]);
        model.setActivities(ACTIVITIES);
        await coalesced();
        expect(sent[2]!.body!.activities).toEqual([...ACTIVITIES]);
        expect(state.status).toBe('ready');
    });

    it('none chosen is all of them', async () => {
        const { sent, model, state } = await opened();
        model.setActivities([]);
        expect(state.activities).toEqual([...ACTIVITIES]);
        await coalesced();
        expect([state.status, sent.length, sent[1]!.body!.activities]).toEqual(['ready', 2, [...ACTIVITIES]]);
        // Chosen again, and already so: nothing to ask.
        model.setActivities(ACTIVITIES);
        await coalesced();
        expect(sent).toHaveLength(2);
    });
});

describe('the rest of the list', () => {
    const stale = { status: 409, body: { message: 'api.error.search_stale' } };

    it('waits for the collapsed preview to reopen before fetching more pages', async () => {
        const finder = setup();
        const first = finder.hold();
        finder.model.open();
        await settle();
        finder.model.collapse();
        first({ body: page([1], true) });
        await settle();
        expect(finder.sent).toHaveLength(1);
        finder.model.resume();
        await settle();
        expect(finder.sent[1]!.body!.cursor).toBe('c1');
    });

    it('is asked for by itself to the end, each route once and in order', async () => {
        const finder = setup();
        finder.queue.push(
            { body: { ...page([1, 2], true), total: 4 } },
            { body: { ...page([2, 3], true), total: 4 } },
            { body: { ...page([4]), total: 4 } },
        );
        finder.model.open();
        await settle();
        const { state, sent } = finder;
        expect([finder.ids(), state.total, state.rest]).toEqual([[1, 2, 3, 4], 4, null]);
        expect(sent.map((request) => request.body!.cursor)).toEqual([undefined, 'c1-2', 'c2-3']);
    });

    it('that fails keeps what is there, and is asked for again only on a press, from where it stopped', async () => {
        const finder = setup();
        finder.queue.push({ body: page([1], true) }, 'offline');
        finder.model.open();
        await coalesced();
        expect([finder.state.status, finder.state.rest, finder.ids(), finder.sent.length]).toEqual([
            'ready',
            'no_network',
            [1],
            2,
        ]);
        finder.model.fetchRest();
        await settle();
        expect([finder.state.rest, finder.ids(), finder.sent[2]!.body!.cursor]).toEqual([null, [1, 2], 'c1']);
    });

    it.each([
        ['a walk that began', 'recording', (finder: ReturnType<typeof setup>) => (finder.world.recording = true)],
        ['another account', 'ended', (finder: ReturnType<typeof setup>) => finder.client.invalidate()],
    ])('that %s cuts off takes the list with it, and asks no more', async (_, status, cut) => {
        const finder = setup();
        finder.queue.push({ body: page([1], true) });
        const answer = finder.hold();
        finder.model.open();
        await settle();
        cut(finder);
        answer({ body: page([2], true) });
        await coalesced();
        const { state, sent } = finder;
        expect([state.status, state.results, state.allowed, sent.length]).toEqual([status, null, false, 2]);
    });

    it('that is throttled keeps the rows, says when, and goes on from there only on a press', async () => {
        const finder = setup();
        finder.queue.push({ body: page([1], true) }, { status: 429, headers: { 'retry-after': '7' } });
        finder.model.open();
        await coalesced();
        const { state, sent } = finder;
        expect([state.status, state.rest, finder.ids(), state.waiting]).toEqual(['ready', 'throttled', [1], true]);
        await vi.advanceTimersByTimeAsync(7000);
        expect([state.waiting, sent.length]).toEqual([false, 2]);
        finder.model.fetchRest();
        await settle();
        expect([state.rest, finder.ids(), sent[2]!.body!.cursor]).toEqual([null, [1, 2], 'c1']);
    });

    it('that is stale keeps the list, and only a press searches again', async () => {
        const finder = setup();
        finder.queue.push({ body: page([1], true) }, stale);
        finder.model.open();
        await coalesced();
        expect([finder.sent.length, finder.state.status, finder.state.rest]).toEqual([2, 'ready', 'stale']);
        expect(finder.ids()).toEqual([1]);
        finder.model.fetchRest();
        await settle();
        expect([finder.sent.length, finder.sent[2]!.body!.cursor]).toEqual([3, undefined]);
        expect([finder.ids(), finder.state.rest]).toEqual([[1, 2], null]);
    });

    it('is cut in blocks of each answer’s own, which stay what they were', async () => {
        const many = Array.from({ length: 500 }, (_, at) => at + 1);
        const finder = setup();
        finder.queue.push({ body: page([1, 2], true) });
        const give = finder.hold();
        finder.model.open();
        await settle();
        const [first] = finder.state.blocks;
        give({ body: page(many) });
        await coalesced();
        // Two of them were in the list: each route once.
        const lengths = finder.state.blocks.map((block) => block.results.length);
        expect(lengths).toEqual([2, 50, 50, 48, 50, 50, 50, 50, 50, 50, 50]);
        expect(finder.state.blocks[0]).toBe(first);
        expect(new Set(finder.state.blocks.map((block) => block.key)).size).toBe(lengths.length);
    });

    /** An answer of two pieces and a bit, with `at` called each time the list has grown or gone. */
    async function large(at: (finder: ReturnType<typeof setup>, rows: number | undefined) => void) {
        const finder = setup();
        const many = Array.from({ length: PIECE_ROWS * 2 + 10 }, (_, n) => n + 1);
        finder.queue.push({ body: page([1], true) }, { body: page(many) });
        watch(
            () => finder.state.results,
            (results) => at(finder, results?.length),
            { flush: 'sync' },
        );
        finder.model.open();
        await coalesced();
        await coalesced();
        return finder;
    }

    it('puts a large answer in by pieces, the browser having a turn between two', async () => {
        const seen: Array<number | undefined> = [];
        const inTurns: number[] = [];
        const finder = await large(({ state }, rows) => {
            seen.push(rows);
            if (rows === PIECE_ROWS) setTimeout(() => inTurns.push(state.results!.length));
        });
        expect(seen.filter(Boolean)).toEqual([1, PIECE_ROWS, PIECE_ROWS * 2, PIECE_ROWS * 2 + 10]);
        expect(inTurns).toEqual([PIECE_ROWS]);
        expect(finder.state.rest).toBeNull();
    });

    it('adds no more pieces when the search is over meanwhile, and says so', async () => {
        const finder = await large(({ client }, rows) => {
            if (rows === PIECE_ROWS) queueMicrotask(() => client.invalidate());
        });
        expect([finder.state.status, finder.state.results, finder.state.blocks]).toEqual(['ended', null, []]);
    });

    it('that loses a route that is gone changes its block alone', async () => {
        const finder = setup();
        finder.queue.push({ body: { ...page([1, 2], true), total: 4 } }, { body: { ...page([3, 4]), total: 4 } });
        finder.model.open();
        await settle();
        const [first, second] = finder.state.blocks;
        finder.queue.push({ status: 404 });
        finder.model.select(uuid(3));
        await settle();
        expect([finder.ids(), finder.state.total]).toEqual([[1, 2, 4], 3]);
        expect(finder.state.blocks[0]).toBe(first);
        expect([finder.state.blocks[1] === second, finder.state.blocks[1]!.key]).toEqual([false, second!.key]);
    });

    it('takes nothing that comes late, after a new search', async () => {
        const finder = setup();
        finder.queue.push({ body: page([1], true) });
        const late = finder.hold();
        finder.model.open();
        await settle();
        finder.queue.push({ body: page([5]) });
        await follows(finder);
        late({ body: page([2]) });
        await settle();
        expect([finder.ids(), finder.state.blocks.length, finder.state.rest]).toEqual([[5], 1, null]);
    });

    it('measures from where the device was when the search was answered', async () => {
        const finder = await opened({ position: MIDDLE });
        finder.world.position = { lat: 61, lon: 11 };
        expect(finder.state.from).toEqual(MIDDLE);
    });
});

describe('a refusal', () => {
    const cases: Array<[string, Answer]> = [
        ['no_network', 'offline'],
        ['unavailable', { status: 503 }],
        ['too_broad', { status: 409, body: { message: 'api.error.search_too_broad' } }],
        ['too_large', { status: 413 }],
        ['rejected', { status: 422 }],
        ['bad_answer', { body: { revision: 12 } }],
        ['stale', { status: 409, body: { message: 'api.error.search_stale' } }],
    ];
    it.each(cases)('%s is said, and keeps the list only of the same name and activities', async (why, answer) => {
        const finder = await opened();
        finder.queue.push(answer);
        await follows(finder);
        expect([finder.state.status, finder.ids()]).toEqual([why, [1, 2]]);
        finder.queue.push(answer);
        finder.model.type('Aker');
        await coalesced();
        expect([finder.state.status, finder.state.results, finder.state.credit]).toEqual([why, null, null]);
        finder.model.retry();
        await settle();
        expect([finder.state.status, finder.ids()]).toEqual(['ready', [1, 2]]);
    });

    it('for too many searches says how long, and that it is to be waited', async () => {
        const finder = setup();
        finder.queue.push({ status: 429, headers: { 'retry-after': '7' } });
        finder.model.open();
        await settle();
        expect([finder.state.status, finder.state.retryAfterS, finder.state.waiting]).toEqual(['throttled', 7, true]);
        await vi.advanceTimersByTimeAsync(7000);
        expect([finder.state.waiting, finder.sent.length]).toEqual([false, 1]);
    });

    it.each([
        ['unread', (world: ReturnType<typeof setup>['world']) => (world.recording = null)],
        ['recording', (world: ReturnType<typeof setup>['world']) => (world.recording = true)],
        ['too_wide', (world: ReturnType<typeof setup>['world']) => (world.view = { ...VIEW, east: 18 })],
    ])('%s sends nothing', async (why, change) => {
        const finder = setup();
        change(finder.world);
        finder.model.open();
        await settle();
        expect([finder.state.status, finder.sent.length, finder.state.results]).toEqual([why, 0, null]);
    });
});

describe('what ends a search', () => {
    it('drops the list and the preview, and a retry searches the same area', async () => {
        const finder = await opened();
        finder.model.select(uuid(1));
        await settle();
        expect(finder.state.preview).not.toBeNull();
        // What `discovery.ts` calls for a walk and a change of account.
        finder.client.invalidate();
        expect([finder.state.status, finder.state.results, finder.state.selected, finder.state.preview]).toEqual([
            'ended',
            null,
            null,
            null,
        ]);
        finder.model.retry();
        await settle();
        expect(finder.sent.at(-1)!.body).toEqual(finder.sent[0]!.body);
        expect(finder.state.status).toBe('ready');
    });

    it('on its way says why once it is judged, and forgets what was found', async () => {
        const finder = await opened();
        const give = finder.hold();
        await follows(finder);
        finder.world.account = '8/2';
        finder.client.invalidate();
        give({ body: page([9]) });
        await settle();
        expect([finder.state.status, finder.state.results]).toEqual(['ended', null]);
    });

    it('closing forgets the name and the answers and keeps the activities; opening searches again', async () => {
        const finder = await opened();
        finder.model.setActivities(['skiing']);
        await coalesced();
        finder.model.type('Aker');
        finder.model.close();
        await coalesced();
        const { state } = finder;
        expect([state.status, state.results, state.text, state.activities]).toEqual(['idle', null, '', ['skiing']]);
        expect(finder.sent).toHaveLength(2);
        finder.model.open();
        await settle();
        expect([finder.sent.length, state.status]).toEqual([3, 'ready']);
        expect(finder.sent[2]!.body).toMatchObject({ activities: ['skiing'] });
    });

    it('closing while a search is on its way takes no answer', async () => {
        const finder = setup();
        const give = finder.hold();
        finder.model.open();
        await settle();
        finder.model.dispose();
        give({ body: page([9]) });
        await settle();
        expect([finder.state.status, finder.state.results]).toEqual(['idle', null]);
    });
});

describe('a wider area', () => {
    it('is offered on an empty answer and follows the changed view once', async () => {
        const finder = setup();
        finder.queue.push({ body: page([]) });
        finder.model.open();
        await coalesced();
        expect([finder.state.canWiden, finder.sent.length]).toEqual([true, 1]);
        const wider = { west: 10.025, south: 59.99, east: 10.165, north: 60.03 };
        await follows(finder, wider);
        expect(finder.sent[1]!.body!.box).toEqual(gateBox(wider));
        expect(finder.state.canWiden).toBe(false);
        await follows(finder, wider);
        expect(finder.sent).toHaveLength(2);
    });

    it('is not offered beyond what the server takes', async () => {
        const finder = setup({ view: { west: 10, south: 60, east: 11.4, north: 60.4 } });
        finder.queue.push({ body: page([]) });
        finder.model.open();
        await settle();
        expect([finder.state.status, finder.state.canWiden]).toEqual(['ready', false]);
    });
});

describe('a preview', () => {
    it('is asked for with the part of the row, and Back leaves the list as it was, asking nothing', async () => {
        const finder = await opened();
        finder.model.select(uuid(2));
        expect([finder.state.selected?.name, finder.state.previewStatus]).toEqual(['Runde 2', 'loading']);
        await settle();
        expect(finder.sent[1]!.url).toBe(`/api/routes/${uuid(2)}?revision=12&part=2`);
        expect(finder.state.previewStatus).toBe('ready');
        finder.model.back();
        await coalesced();
        expect([finder.state.selected, finder.state.preview, finder.ids(), finder.sent.length]).toEqual([
            null,
            null,
            [1, 2],
            // The search, the preview and its whole line.
            3,
        ]);
    });

    it('that is stale is asked for once more, of what the id is now', async () => {
        const finder = await opened();
        const stale = { status: 409, body: { message: 'api.error.search_stale' } };
        finder.queue.push(stale);
        finder.model.select(uuid(1));
        await settle();
        expect(finder.sent.at(-2)!.url).toBe(`/api/routes/${uuid(1)}`);
        expect(finder.state.previewStatus).toBe('ready');
        finder.model.back();
        finder.queue.push(stale, stale);
        finder.model.select(uuid(1));
        await settle();
        expect([finder.sent.length, finder.state.previewStatus]).toEqual([6, 'stale']);
    });

    it('is read again without a word of loading, and changes only for a new version', async () => {
        const finder = await opened();
        finder.model.select(uuid(1));
        await settle();
        const { state } = finder;
        const [shown, sent] = [state.preview, finder.sent.length];
        void finder.model.refresh();
        expect(state.previewStatus).toBe('ready');
        await settle();
        expect(state.preview).toBe(shown);
        expect(finder.sent.length).toBe(sent + 1);
        finder.queue.push('offline');
        await finder.model.refresh();
        expect([state.preview, state.previewStatus]).toEqual([shown, 'ready']);
        finder.queue.push({ body: previewOf(1, '13') }, { body: wholeOf(1, '13') });
        await finder.model.refresh();
        await settle();
        expect([state.preview?.revision, state.previewStatus, !!state.full]).toEqual(['13', 'ready', true]);
        // Taken down.
        finder.queue.push({ status: 404, body: { message: 'api.error.not_found' } });
        await finder.model.refresh();
        expect([state.preview, state.previewStatus]).toEqual([null, 'not_found']);
    });

    it('is read for each decision, also while an answer from before it is on its way', async () => {
        const finder = await opened();
        finder.model.select(uuid(1));
        await settle();
        const give = finder.hold();
        const early = finder.model.refresh();
        await settle();
        finder.queue.push({ body: previewOf(1, '13') }, { body: wholeOf(1, '13') });
        await finder.model.refresh();
        expect(finder.state.preview?.revision).toBe('13');
        give({ body: previewOf(1) });
        await early;
        expect(finder.state.preview?.revision).toBe('13');
    });

    it('that is left while it is read again stays left', async () => {
        const finder = await opened();
        finder.model.select(uuid(1));
        await settle();
        const give = finder.hold();
        const reading = finder.model.refresh();
        finder.model.back();
        give({ body: previewOf(1, '13') });
        await reading;
        expect([finder.state.selected, finder.state.preview]).toEqual([null, null]);
    });

    it('says when the whole line is not to be had, and not once it is asked for again', async () => {
        const finder = await opened();
        finder.queue.push({ body: previewOf(1) }, 'offline');
        finder.model.select(uuid(1));
        await settle();
        const { state } = finder;
        expect([state.previewStatus, state.full, state.fullLost]).toEqual(['ready', null, true]);
        finder.model.back();
        finder.model.select(uuid(1));
        expect(state.fullLost).toBe(false);
        await settle();
        expect([!!state.full, state.fullLost]).toEqual([true, false]);
    });

    it('of what is gone takes it off the list', async () => {
        const finder = await opened();
        finder.queue.push({ status: 404 });
        finder.model.select(uuid(1));
        await settle();
        expect(finder.state.previewStatus).toBe('not_found');
        finder.model.back();
        expect(finder.ids()).toEqual([2]);
    });

    it('that fails can be tried again', async () => {
        const finder = await opened();
        finder.queue.push('offline');
        finder.model.select(uuid(1));
        await settle();
        expect(finder.state.previewStatus).toBe('no_network');
        finder.model.retry();
        await settle();
        expect(finder.state.previewStatus).toBe('ready');
    });

    const searches = (sent: Sent[]) => sent.filter((request) => request.url.includes('/search')).length;

    it('that was left after failing does not take the list’s retry', async () => {
        const finder = await opened();
        finder.queue.push('offline');
        await follows(finder);
        finder.queue.push('offline');
        finder.model.select(uuid(1));
        await settle();
        finder.model.back();
        const before = finder.sent.length;
        finder.model.retry();
        await settle();
        expect(finder.sent.slice(before).map((request) => request.url.includes('/search'))).toEqual([true]);
        expect(finder.state.status).toBe('ready');
    });

    it('that failed is what its own retry asks for, though the list failed too', async () => {
        const finder = await opened();
        const fail = finder.hold();
        await follows(finder);
        finder.queue.push('offline');
        finder.model.select(uuid(1));
        await settle();
        fail('offline');
        await settle();
        const before = searches(finder.sent);
        finder.queue.length = 0;
        finder.model.retry();
        await settle();
        expect([searches(finder.sent), finder.state.previewStatus]).toEqual([before, 'ready']);
    });

    it.each([
        ['answered', false],
        ['still on its way', true],
    ])('opened while a search is out stays when the answer comes, %s', async (_, held) => {
        const finder = await opened();
        const answer = finder.hold();
        await follows(finder);
        if (held) finder.hold();
        finder.model.select(uuid(1));
        await settle();
        answer({ body: page([1, 3]) });
        await settle();
        expect([finder.ids(), finder.state.selected?.id, finder.state.previewStatus]).toEqual([
            [1, 3],
            uuid(1),
            'ready',
        ]);
        expect(finder.state.full).not.toBeNull();
    });

    it('that was open before the search goes with its answer', async () => {
        const finder = await opened();
        finder.model.select(uuid(1));
        await settle();
        finder.model.type('Aker');
        await coalesced();
        expect([finder.state.selected, finder.state.preview]).toEqual([null, null]);
    });

    it('that answers after Back is nobody’s', async () => {
        const finder = await opened();
        const give = finder.hold();
        finder.model.select(uuid(1));
        await settle();
        finder.model.back();
        give({ body: previewOf(1) });
        await settle();
        expect([finder.state.selected, finder.state.preview]).toEqual([null, null]);
    });
});

describe('several on one spot', () => {
    it('listed while a search is out stay when the answer comes', async () => {
        const finder = await opened();
        const answer = finder.hold();
        await follows(finder);
        finder.model.choose([uuid(1), uuid(2)]);
        answer({ body: page([3]) });
        await settle();
        expect([finder.ids(), finder.state.choices?.length]).toEqual([[3], 2]);
    });

    it('are listed to choose among, and the list comes back', async () => {
        const { model, state, sent } = await opened();
        model.choose([uuid(9), uuid(2), uuid(1)], (id) => (id === uuid(9) ? 'Stien' : undefined));
        // Those of the list first; one that is not in it has the name the map gave it.
        expect(state.choices?.map((result) => result.name)).toEqual(['Runde 1', 'Runde 2', 'Stien']);
        model.select(uuid(2));
        await settle();
        model.back();
        expect([state.selected, state.choices?.length]).toEqual([null, 3]);
        model.unchoose();
        expect(state.choices).toBeNull();
        model.choose([]);
        expect(state.choices).toBeNull();
        expect(sent).toHaveLength(3);
    });

    it('take the place of a preview, and go with the page they are of', async () => {
        const { model, state, queue } = await opened();
        model.select(uuid(1));
        await settle();
        model.choose([uuid(1), uuid(2)]);
        expect([state.selected, state.preview, state.choices?.length]).toEqual([null, null, 2]);
        queue.push({ body: page([3]) });
        model.type('Aker');
        await coalesced();
        expect(state.choices).toBeNull();
    });

    it('lose one that is gone', async () => {
        const { model, state, queue } = await opened();
        model.choose([uuid(1), uuid(2)]);
        queue.push({ status: 404 });
        model.select(uuid(1));
        await settle();
        model.back();
        expect(state.choices?.map((result) => result.name)).toEqual(['Runde 2']);
    });
});

describe('a route that is not in the list', () => {
    it('is looked at from its id alone, with the name the map gave it', async () => {
        const { model, state, sent } = await opened();
        model.select(uuid(9), 'Stien');
        await settle();
        expect(sent.at(-2)!.url).toBe(`/api/routes/${uuid(9)}`);
        expect(state.selected).toEqual({ id: uuid(9), name: 'Stien' });
        expect(state.preview?.result.name).toBe('Runde 9');
        model.back();
        expect([state.selected, state.results?.length]).toEqual([null, 2]);
    });

    describe('and has outings', () => {
        const of = (n: number, covers: boolean, more: object = {}) => ({
            id: uuid(n),
            covers_route: covers,
            finish: 'loop',
            total_m: 640,
            ...more,
        });
        const routeWith = (...outings: object[]) => {
            const { result, ...rest } = previewOf(9);
            return { body: { ...rest, result: { ...result, outings } } };
        };
        const going = { finish: 'loop', total_m: 640 };

        it('is looked at as the outing that is all of it, at once', async () => {
            const { model, state, sent, queue } = await opened();
            queue.push(routeWith(of(5, true)), { body: outingOf(5) });
            const shown: unknown[] = [];
            const stop = watch(
                () => state.preview?.result.id,
                (id) => shown.push(id),
                { flush: 'sync' },
            );
            model.select(uuid(9), 'Stien');
            await settle();
            stop();
            expect(sent.slice(1).map(({ url }) => url)).toEqual([
                `/api/routes/${uuid(9)}`,
                `/api/routes/${uuid(5)}`,
                `/api/routes/${uuid(5)}/line?revision=12`,
            ]);
            expect(state.selected).toEqual({ id: uuid(5), name: 'Stien', going, path: uuid(9) });
            expect([state.preview?.result.follow, state.previewStatus, state.choices]).toEqual([true, 'ready', null]);
            // The route itself was never before the person.
            expect(shown).toEqual([uuid(5)]);
            model.back();
            expect([state.selected, state.choices]).toEqual([null, null]);
        });

        it('is chosen among where there are several, without the route they are all of', async () => {
            const { model, state, queue } = await opened();
            queue.push(routeWith(of(5, true), of(6, true, { finish: 'one_way' }), of(7, false)));
            model.select(uuid(9), 'Stien');
            await settle();
            expect([state.selected, state.preview]).toEqual([null, null]);
            expect(state.choices).toEqual([
                { id: uuid(5), name: 'Stien', going, path: uuid(9) },
                { id: uuid(6), name: 'Stien', going: { finish: 'one_way', total_m: 640 }, path: uuid(9) },
                { id: uuid(7), name: 'Stien', going, path: undefined },
            ]);
            queue.push({ body: outingOf(6) });
            model.select(uuid(6));
            await settle();
            expect(state.preview?.result.id).toBe(uuid(6));
            model.back();
            expect(state.choices).toHaveLength(3);
        });

        it('stands beside an outing that is only a part of it, and can be looked at itself', async () => {
            const { model, state, sent, queue } = await opened();
            queue.push(routeWith(of(5, false)));
            model.select(uuid(9), 'Stien');
            await settle();
            expect(state.choices!.map(({ id }) => id)).toEqual([uuid(9), uuid(5)]);
            const before = sent.length;
            queue.push(routeWith(of(5, false)));
            model.select(uuid(9));
            await settle();
            expect([state.selected?.id, state.preview?.result.id]).toEqual([uuid(9), uuid(9)]);
            // Its preview and its whole line, and no further.
            expect(sent.length - before).toBe(2);
        });

        it('is shown itself where its outings are those that were chosen among beside it', async () => {
            const { model, state, queue } = await opened();
            // A press on a path that has an outing of a part of it in the list: that outing and the path.
            model.choose([uuid(1), uuid(9)], () => 'Stien');
            queue.push(routeWith(of(1, false)));
            model.select(uuid(9));
            await settle();
            expect([state.selected?.id, state.preview?.result.id]).toEqual([uuid(9), uuid(9)]);
            model.back();
            // One it has beside those is offered as ever.
            queue.push(routeWith(of(1, false), of(5, false)));
            model.select(uuid(9));
            await settle();
            expect(state.selected).toBeNull();
            expect(state.choices!.map(({ id }) => id)).toEqual([uuid(9), uuid(1), uuid(5)]);
        });

        it('is not looked at when the person has gone back before the answer', async () => {
            const { model, state, sent, hold } = await opened();
            const give = hold();
            model.select(uuid(9), 'Stien');
            await settle();
            model.back();
            give(routeWith(of(5, true)));
            await settle();
            expect([sent.length, state.selected, state.choices]).toEqual([2, null, null]);
        });

        it('changes nothing for a row of the list, which says itself what it is', async () => {
            const { model, state, queue } = await opened();
            const { result, ...rest } = previewOf(1);
            queue.push({ body: { ...rest, result: { ...result, outings: [of(5, false)] } } });
            model.select(uuid(1));
            await settle();
            expect([state.selected?.id, state.preview?.result.id, state.choices]).toEqual([uuid(1), uuid(1), null]);
        });
    });

    // A favourite's row: what it shows is what opens.
    it.each([
        ['that no search has listed', uuid(9)],
        ['that the search has listed', uuid(1)],
    ])('is meant itself, one %s: by its id alone, and no outing takes its place', async (_, id) => {
        const { model, state, sent, queue } = await opened();
        const { result, ...rest } = previewOf(Number(id.slice(-12)));
        const outings = [{ id: uuid(5), covers_route: true, finish: 'loop', total_m: 640 }];
        queue.push({ body: { ...rest, result: { ...result, outings } } });
        model.select(id, 'Stien', true);
        await settle();
        expect(sent.slice(1).map(({ url }) => url)).toEqual([
            `/api/routes/${id}`,
            `/api/routes/${id}/line?revision=12`,
        ]);
        expect([state.selected, state.preview?.result.id, state.choices]).toEqual([
            { id, name: 'Stien', itself: true },
            id,
            null,
        ]);
    });

    it('is not asked for during a walk, and the map’s paths go', async () => {
        const { model, state, sent, world } = await opened();
        expect(state.allowed).toBe(true);
        world.recording = true;
        model.select(uuid(9));
        await settle();
        expect([sent.length, state.allowed, state.selected]).toEqual([1, false, null]);
    });

    it('lets the found ones stand out on the map only when a name was searched', async () => {
        const { model, state, hold } = await opened();
        expect(state.named).toBe(false);
        state.text = 'sti';
        const answer = hold();
        model.submit();
        await settle();
        // The rows still to be seen are those of no name: they do not stand out as if they were.
        expect([state.status, state.named]).toEqual(['loading', false]);
        answer({ body: page([1]) });
        await settle();
        expect(state.named).toBe(true);
        model.close();
        expect([state.named, state.allowed]).toEqual([false, false]);
    });

    it('says which name its rows are of, the same for all the answers of one search', async () => {
        const { model, state, queue } = await opened();
        const unnamed = state.of;
        state.text = 'sti';
        queue.push({ body: { ...page([1], true), total: 2 } }, { body: { ...page([2]), total: 2 } });
        model.submit();
        await settle();
        await settle();
        expect([state.results!.length, state.of]).toEqual([2, JSON.stringify(['sti', ['walking'], 'all'])]);
        expect(state.of).not.toBe(unnamed);
        model.close();
        expect(state.of).toBe('');
    });
});

describe('the chosen one’s line at full detail', () => {
    const asked = (sent: Sent[]) => sent.slice(1).map((request) => request.url.replace(uuid(1), '1'));

    it('is asked for after the preview, in its revision', async () => {
        const { model, state, sent, hold } = await opened();
        const give = hold();
        model.select(uuid(1));
        await settle();
        expect(sent).toHaveLength(2);
        give({ body: previewOf(1) });
        await settle();
        expect(asked(sent)).toEqual(['/api/routes/1?revision=12&part=1', '/api/routes/1/line?revision=12']);
        expect(state.full).toEqual(wholeOf(1).lines);
        model.back();
        expect(state.full).toBeNull();
    });

    it.each<[string, Answer]>([
        ['gone', { status: 404 }],
        ['stale', { status: 409, body: { message: 'api.error.search_stale' } }],
        ['throttled', { status: 429 }],
        ['unavailable', { status: 503 }],
        ['offline', 'offline'],
    ])('that does not come is not spoken of (%s)', async (_, answer) => {
        const { model, state, queue } = await opened();
        queue.push({ body: previewOf(1) }, answer);
        model.select(uuid(1));
        await settle();
        expect([state.full, state.previewStatus, state.status, state.waiting]).toEqual([null, 'ready', 'ready', false]);
        expect([state.preview?.result.id, state.results?.length]).toEqual([uuid(1), 2]);
    });

    it('is stopped and not taken when the preview is left', async () => {
        const { model, state, queue, hold } = await opened();
        queue.push({ body: previewOf(1) });
        const late = hold();
        model.select(uuid(1));
        await settle();
        model.back();
        late({ body: wholeOf(1) });
        await settle();
        expect(state.full).toBeNull();
    });

    it('is not asked for during a walk that began after the preview', async () => {
        const { model, state, sent, world, hold } = await opened();
        const give = hold();
        model.select(uuid(1));
        await settle();
        world.recording = true;
        give({ body: previewOf(1) });
        await settle();
        expect([sent.length, state.full, state.allowed]).toEqual([2, null, false]);
    });
});

describe('following an outing', () => {
    /** The preview of `n` is on show, with its line. */
    async function shown(n = 1) {
        const finder = await opened();
        finder.queue.push({ body: outingOf(n) });
        finder.model.select(uuid(n));
        await settle();
        expect([finder.state.previewStatus, finder.state.following]).toEqual(['ready', null]);
        const before = finder.sent.length;
        return {
            ...finder,
            lines: () => finder.sent.slice(before).map(({ url }) => url.replace(/[0-9a-f-]{24}0*/, '')),
        };
    }

    it('asks for its line once, however often it is pressed, in the revision that is on show', async () => {
        const { model, state, world, hold, lines } = await shown();
        const give = hold();
        model.follow();
        model.follow();
        await settle();
        model.follow();
        await settle();
        expect([state.following, world.followed]).toEqual(['loading', []]);
        give({ body: lineOf(1) });
        await settle();
        expect(lines()).toEqual(['/api/routes/1/geometry?revision=12']);
        expect([world.followed, state.following]).toEqual([['1/12'], null]);
    });

    it('is not asked for of a route that no one has reviewed, nor while the preview is on its way', async () => {
        const { model, sent, hold } = await opened();
        model.follow();
        model.select(uuid(1));
        await settle();
        model.follow();
        const give = hold();
        model.select(uuid(2));
        await settle();
        model.follow();
        give({ body: outingOf(2) });
        await settle();
        expect(sent.filter(({ url }) => url.includes('/geometry'))).toEqual([]);
    });

    it.each<[string, (finder: Awaited<ReturnType<typeof shown>>) => void]>([
        ['Back', ({ model }) => model.back()],
        ['another outing', ({ model }) => model.select(uuid(2))],
        ['the same one again', ({ model }) => (model.back(), model.select(uuid(1)))],
        ['closing the finder', ({ model }) => model.close()],
        ['collapsing and reopening the preview', ({ model }) => (model.collapse(), model.resume())],
    ])('is called off by %s: the line that comes late starts nothing and says nothing', async (_, leave) => {
        const finder = await shown();
        const give = finder.hold();
        finder.model.follow();
        await settle();
        leave(finder);
        give({ body: lineOf(1) });
        await settle();
        expect([finder.world.followed, finder.state.following]).toEqual([[], null]);
    });

    it('takes the last one pressed when two are pressed fast', async () => {
        const { model, world, queue, hold } = await shown();
        const first = hold();
        model.follow();
        await settle();
        queue.push({ body: outingOf(2) });
        model.select(uuid(2));
        await settle();
        const second = hold();
        model.follow();
        await settle();
        second({ body: lineOf(2) });
        first({ body: lineOf(1) });
        await settle();
        expect(world.followed).toEqual(['2/12']);
    });

    it('starts nothing where its preview is behind another view, and can be pressed again there', async () => {
        const { model, state, world, hold } = await shown();
        const give = hold();
        model.follow();
        await settle();
        world.wanted = false;
        give({ body: lineOf(1) });
        await settle();
        expect([world.followed, state.following]).toEqual([[], null]);
        world.wanted = true;
        model.follow();
        await settle();
        expect(world.followed).toEqual(['1/12']);
    });

    it('of another publication shows what it says now, once, and takes another press', async () => {
        const { model, state, world, queue, lines } = await shown();
        queue.push(
            { status: 409, body: { message: 'api.error.search_stale' } },
            { body: outingOf(1, '13', { total_m: 900 }) },
        );
        model.follow();
        await settle();
        expect(lines()).toEqual([
            '/api/routes/1/geometry?revision=12',
            '/api/routes/1',
            '/api/routes/1/line?revision=13',
        ]);
        expect([state.following, state.previewStatus, state.preview?.revision]).toEqual(['updated', 'ready', '13']);
        expect(world.followed).toEqual([]);
        queue.push({ body: lineOf(1, '13') });
        model.follow();
        await settle();
        expect([world.followed, state.following]).toEqual([['1/13'], null]);
    });

    it('that may not be followed any more says why, on the preview that stays', async () => {
        const { model, state, queue } = await shown();
        queue.push({
            status: 409,
            body: { message: 'catalogue.follow.expired' },
        });
        model.follow();
        await settle();
        expect([state.following, state.previewStatus]).toEqual(['catalogue.follow.expired', 'ready']);
    });

    it('that is gone takes it off the list, with its preview and its lines', async () => {
        const { model, state, queue, ids } = await shown();
        queue.push({ status: 404 });
        model.follow();
        await settle();
        expect([state.previewStatus, state.preview, state.full, state.following]).toEqual([
            'not_found',
            null,
            null,
            null,
        ]);
        expect(ids()).toEqual([2]);
    });

    it('that is throttled is to be waited with, and then pressed again', async () => {
        const { model, state, queue, world, sent } = await shown();
        queue.push({ status: 429, headers: { 'retry-after': '7' } });
        model.follow();
        await settle();
        expect([state.following, state.retryAfterS, state.waiting]).toEqual(['throttled', 7, true]);
        const before = sent.length;
        model.follow();
        await settle();
        expect([state.following, sent.length]).toEqual(['throttled', before]);
        await vi.advanceTimersByTimeAsync(7000);
        expect(state.waiting).toBe(false);
        model.follow();
        await settle();
        expect(world.followed).toEqual(['1/12']);
    });

    // After a search that was answered the client itself says that all of it is over, and the preview goes with the list.
    it.each([
        ['recording', true],
        ['unread', null],
    ])('found by its path alone is not asked for past the gate (%s), and the paths go', async (why, recording) => {
        const { model, state, world, queue, sent } = setup();
        queue.push({ status: 503 }, { body: outingOf(9) });
        model.open();
        await settle();
        model.select(uuid(9), 'Ukjent sti');
        await settle();
        expect([state.status, state.previewStatus, state.allowed]).toEqual(['unavailable', 'ready', true]);
        const before = sent.length;
        world.recording = recording;
        model.follow();
        await settle();
        expect([state.following, state.allowed, sent.length, world.followed]).toEqual([why, false, before, []]);
    });

    it.each<[string, Answer]>([
        ['no_network', 'offline'],
        ['unavailable', { status: 503 }],
        ['bad_answer', { body: { revision: 12 } }],
    ])('that does not come says %s, and is asked for again at the next press', async (why, answer) => {
        const { model, state, queue, world } = await shown();
        queue.push(answer);
        model.follow();
        await settle();
        expect([state.following, state.previewStatus, state.results?.length]).toEqual([why, 'ready', 2]);
        model.follow();
        await settle();
        expect([state.following, world.followed]).toEqual([null, ['1/12']]);
    });

    /** The outing 5 is opened from the path of its route, 9, which is in no list. */
    async function fromPath(finder: ReturnType<typeof setup>) {
        const { result, ...rest } = previewOf(9);
        const outings = [{ id: uuid(5), covers_route: true, finish: 'loop', total_m: 640 }];
        finder.queue.push({ body: { ...rest, result: { ...result, outings } } }, { body: outingOf(5) });
        finder.model.select(uuid(9), 'Stien');
        await settle();
        expect(finder.state.preview?.result.follow).toBe(true);
    }

    it.each<[string, Box, Answer | null, string]>([
        ['was of a view too large to ask about', { west: 0, south: 55, east: 25, north: 70 }, null, 'too_wide'],
        [
            'was refused as too many',
            VIEW,
            { status: 409, body: { message: 'api.error.search_too_broad' } },
            'too_broad',
        ],
        ['did not get through', VIEW, 'offline', 'no_network'],
    ])('of a path is started though the first search %s', async (_, view, answer, status) => {
        const finder = setup({ view });
        if (answer) finder.queue.push(answer);
        finder.model.open();
        await settle();
        expect(finder.state.status).toBe(status);
        await fromPath(finder);
        finder.model.follow();
        await settle();
        expect([finder.world.followed, finder.state.following]).toEqual([['5/12'], null]);
    });

    it('of a path is started while the first search is still on its way', async () => {
        const finder = setup();
        finder.hold();
        finder.model.open();
        await settle();
        await fromPath(finder);
        finder.model.follow();
        await settle();
        expect(finder.world.followed).toEqual(['5/12']);
    });

    it.each([
        ['with its full line there', false],
        ['with its full line still coming', true],
    ])('goes on when a search made before it is answered, %s', async (_, held) => {
        const finder = await opened();
        const answer = finder.hold();
        await follows(finder);
        finder.queue.push({ body: outingOf(1) });
        if (held) finder.hold();
        finder.model.select(uuid(1));
        await settle();
        const give = finder.hold();
        finder.model.follow();
        await settle();
        answer({ body: page([1, 3]) });
        await settle();
        expect([finder.state.following, finder.ids()]).toEqual(['loading', [1, 3]]);
        give({ body: lineOf(1) });
        await settle();
        expect([finder.world.followed, finder.state.following]).toEqual([['1/12'], null]);
        // The full line that the search stopped has been asked for again.
        expect(finder.state.full).not.toBeNull();
    });

    it('is ready again as soon as another press or Stop has called the start off', async () => {
        const finder = await shown();
        const late = finder.hold();
        finder.world.overtaken = new Promise((resolve) => (finder.world.overtake = resolve));
        finder.model.follow();
        await settle();
        expect(finder.state.following).toBe('loading');
        finder.world.overtake();
        await settle();
        expect(finder.state.following).toBeNull();
        finder.world.overtaken = undefined;
        finder.model.follow();
        await settle();
        late({ body: lineOf(1) });
        await settle();
        expect(finder.world.followed).toEqual(['1/12']);
    });

    it.each(['holds', 'core'] as const)('is not started by a line that %s does not vouch for', async (what) => {
        const { model, state, world } = await shown();
        world[what] = false;
        model.follow();
        await settle();
        expect([state.following, world.followed]).toEqual(['bad_answer', []]);
    });
});

describe('the map at the opening', () => {
    it('is put back on the position at the opening, before the search takes what it shows', async () => {
        const kept: Place[] = [];
        const world = { view: VIEW };
        const search = vi.fn(async () => ({ ok: false, why: 'no_network' }));
        const client = { search, onCleared: () => () => {} };
        const model = createRouteFinder({
            client: client as never,
            map: {
                view: () => world.view,
                keep: (place) => {
                    kept.push(place);
                    world.view = { ...VIEW, south: 59.9, north: 59.92 };
                },
            },
            position: () => MIDDLE,
            follow: noFollow,
        });
        model.open();
        await settle();
        // The move that puts it back is the page's own: nothing more is asked.
        model.viewChanged();
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect([kept, search.mock.calls.length]).toEqual([[MIDDLE], 1]);
    });
});

describe('the words for a result', () => {
    it('say of a row elsewhere how far off it is, in place of anything about its start', () => {
        const elsewhere = { ...row(1, { start: [10.07, 60.01] }), awayM: 41_700 } as never;
        const said = (result: never, from: Place | null) => factsOf(result, from, i18n).map(({ text }) => text);
        for (const from of [null, MIDDLE]) {
            expect(said(elsewhere, from).at(-1)).toBe('42\u00a0km unna');
            expect(said(elsewhere, from).join()).not.toMatch(/til start|Går gjennom/);
        }
        const away = (awayM: number) => said({ ...(elsewhere as object), awayM } as never, null).at(-1);
        expect(away(440)).toBe('440\u00a0m unna');
        // As other distances under 10 km, and from there whole kilometres.
        expect(away(9_440)).toBe('9,4\u00a0km unna');
        expect(away(10_400)).toBe('10\u00a0km unna');
        expect(away(284_400)).toBe('284\u00a0km unna');
        expect(away(1_010_600)).toBe('1\u00a0011\u00a0km unna');
    });

    it('say how far off in whole kilometres in every language, and a route’s own length as before', () => {
        for (const [locale, messages] of Object.entries({ nn, en, es })) {
            const own = createI18n(() => ({ locale, messages }));
            const said = factsOf({ ...row(1, { total_m: 12_340 }), awayM: 284_400 } as never, null, own);
            const facts = said.map(({ text }) => text.replace(/\u00a0/g, ' '));
            expect(facts.at(-1), locale).toMatch(/\b284 km\b/);
            expect(facts.join(), locale).toMatch(/12[.,]3 km/);
        }
    });

    const i18n = createI18n(() => ({ locale: 'nb', messages: nb }));
    const result = (more: object = {}) => ({ ...row(1), ...more }) as unknown as SearchResult;
    const texts = (more: object, position: Place | null = null) =>
        factsOf(result(more), position, i18n).map((fact) => fact.text.replace(/\u00a0/g, ' '));

    it('keeps even a very short connector above zero in the list', () => {
        for (const [length_m, expected] of [
            [3, '3 m'],
            [24, '24 m'],
            [589, '590 m'],
            [995, '1 km'],
        ] as const) {
            const row = rowOf(result({ length_m, total_m: undefined }), null, i18n);
            expect(row.facts[0]?.text.replace(/\u00a0/g, ' ')).toBe(expected);
        }
    });

    it('give a title by the label: the name, else the number, else what kind of path it is', () => {
        expect(titleOf(result({ name: '<b>Ola</b>' }), i18n)).toBe('<b>Ola</b>');
        const numbered = result({ label: 'numbered', name: undefined, number: '12a' });
        expect(titleOf(numbered, i18n)).toBe('Rute 12a');
        const path = (activity: string) => titleOf(result({ label: 'unnamed', name: undefined, activity }), i18n);
        expect([path('walking'), path('skiing'), path('cycling')]).toEqual([
            'Sti uten navn',
            'Løype uten navn',
            'Sykkelvei uten navn',
        ]);
        // Every activity has its own words, in every language.
        for (const [locale, messages] of Object.entries({ nb, nn, en, es })) {
            const own = createI18n(() => ({ locale, messages }));
            const said = ACTIVITIES.map((activity) =>
                titleOf(result({ label: 'unnamed', name: undefined, activity }), own),
            );
            expect(new Set(said).size, locale).toBe(ACTIVITIES.length);
            expect(said.join(), locale).not.toContain('routes.');
            expect(titleOf(numbered, own), locale).toContain('12a');
        }
    });

    it('show a source name’s underscores as spaces, and a number as it is', () => {
        expect(titleOf(result({ name: 'Gudbrandsdalsleden_Hovin_kirke' }), i18n)).toBe(
            'Gudbrandsdalsleden Hovin kirke',
        );
        expect(rowOf(result({ name: 'Ola__stien_' }), null, i18n).title).toBe('Ola stien');
        expect(titleOf(result({ label: 'numbered', name: undefined, number: '12_a' }), i18n)).toBe('Rute 12_a');
    });

    it('say what it is where there is no one length, and no grade that is not known', () => {
        expect(texts({ shape: 'network', length_m: undefined })).toEqual(['Gåtur', 'Nettverk']);
        expect(texts({ shape: 'sections', sections: 3 })).toEqual(['Gåtur', 'Flere deler']);
        expect(texts({ grade_state: 'graded', grade: 'easy' })).toEqual(['Gåtur', 'Lett', '640 m']);
        // A publication derived before the hardest was kept says nothing.
        expect(texts({ grade_state: 'mixed', grade: undefined, shape: 'loop', length_m: 4200 })).toEqual([
            'Gåtur',
            '4,2 km',
            'Rundtur',
        ]);
    });

    it('tell a route of several grades by its hardest, and that parts are not graded where some are not', () => {
        expect(texts({ grade_state: 'mixed', grade: 'demanding' })).toEqual([
            'Gåtur',
            'Krevende på det vanskeligste',
            '640 m',
        ]);
        expect(texts({ grade_state: 'partial', grade: 'medium' })).toEqual([
            'Gåtur',
            'Middels, deler er ikke gradert',
            '640 m',
        ]);
        expect(texts({ grade_state: 'partial', grade: undefined })).toEqual(['Gåtur', '640 m']);
        // The dot has the colour of the hardest.
        expect(factsOf(result({ grade_state: 'mixed', grade: 'expert' }), null, i18n)[1]!.grade).toBe('expert');
    });

    it('tell a length without the boat, and of a boat crossing no walk', () => {
        expect(texts({ crossing: 'part', length_m: 700, crossing_m: 300 })).toEqual(['Gåtur', '400 m uten båt']);
        expect(texts({ crossing: 'part', length_m: undefined, total_m: 1400, crossing_m: 600 })).toContain(
            '800 m uten båt',
        );
        expect(texts({ crossing: 'all', length_m: 500, crossing_m: 500 })).toEqual(['Båtoverfart']);
        expect(titleOf(result({ crossing: 'all', label: 'unnamed', name: undefined }), i18n)).toBe('Båtoverfart');
        expect(titleOf(result({ crossing: 'all', name: 'Testsundet' }), i18n)).toBe('Testsundet');
    });

    it('give a distance only to a verified start', () => {
        expect(texts({}, MIDDLE)).toEqual(['Gåtur', '640 m']);
        expect(texts({ kind: 'outing', start: [10.095, 60.019] }, MIDDLE)).toEqual([
            'Gåtur',
            '640 m',
            '1 km til start',
        ]);
        // A marked route can be begun anywhere, so the preview gives the place of it nearest the person.
        expect(texts({ start: [10.095, 60.019] }, MIDDLE)).toEqual(['Gåtur', '640 m', '1 km til ruten']);
        expect(texts({ start: [10.07, 60.01] })).toEqual(['Gåtur', '640 m', 'Går gjennom området']);
        expect(metresBetween(MIDDLE, { lat: 60.019, lon: 10.095 })).toBeCloseTo(1000, -1);
    });

    it('say of an outing how it comes to its end, where the length alone would mislead', () => {
        const facts = (finish: string, shape: string) =>
            factsOf(result({ finish, shape, total_m: 4200, length_m: undefined }), null, i18n).map(({ text }) =>
                text.replace(/\u00a0/g, ' '),
            );
        expect(facts('loop', 'loop')).toEqual(['Gåtur', '4,2 km', 'Rundtur']);
        expect(facts('return_same_way', 'line')).toEqual(['Gåtur', '4,2 km', 'Tur–retur']);
        expect(facts('one_way', 'line')).toEqual(['Gåtur', '4,2 km', 'Én vei']);
    });

    it('tell of a start how one gets there and what that rests on, and only what is so', () => {
        const start = { start: [10.07, 60.01], access: 'parking', start_evidence: 'visited', finish: 'loop' };
        const known = (more: object) => startOf(result({ ...start, ...more }), i18n);
        expect(known({ start: undefined })).toBe('');
        expect(known({})).toBe('Start ved parkering, sjekket på stedet.');
        expect(known({ access: undefined, start_evidence: undefined })).toBe('');
        expect(known({ access: undefined })).toBe('Start, sjekket på stedet.');
        expect(known({ access: 'boat', start_evidence: 'authority' })).toBe('Båt til start, oppgitt av myndighetene.');
    });

    it('tell under the button how far it is, that one ends elsewhere, and what the distance is not', () => {
        const to: [number, number] = [10.07, 60.01];
        const going = (more: object, position: Place | null, at: typeof to | undefined = to) =>
            goingOf(result({ kind: 'outing', finish: 'loop', ...more }), at, position, i18n).replace(/\u00a0/g, ' ');
        const near = { lat: 60.0141, lon: 10.07 };
        expect(going({}, null)).toBe('');
        expect(going({}, near)).toBe('460 m til start.');
        expect(going({ finish: 'one_way' }, near)).toBe('460 m til start. Du ender et annet sted.');
        expect(going({ finish: 'one_way' }, null)).toBe('Du ender et annet sted.');
        // One that is registered as one way and still comes back to where it began ends nowhere else.
        expect(going({ finish: 'one_way', start: to, end: [10.0702, 60.0101] }, null)).toBe('');
        // From 500 m away the way there is one's own to find.
        expect(going({}, { lat: 60.015, lon: 10.07 })).toBe(
            '560 m til start. Avstanden er i luftlinje, og vi viser ikke veien dit.',
        );
        // One joins a marked route anywhere, and nothing is said where no place of it is known.
        expect(going({ kind: 'route', finish: undefined }, near)).toBe('460 m til ruten.');
        expect(goingOf(result({ kind: 'route', finish: undefined }), undefined, near, i18n)).toBe('');
    });

    it('begin with a capital in a language where the distance does not come first', () => {
        const words = {
            ...i18n,
            t: (key: string, values?: { distance?: string }) => `a ${values?.distance} de ${key}`,
        };
        const said = goingOf(result({ kind: 'outing' }), [10.07, 60.01], { lat: 60.0141, lon: 10.07 }, words as never);
        expect(said).toMatch(/^A 460/);
    });

    it.each([
        ['1,1 km', ['1,1', ' km']],
        ['1 t 20 min', ['1', ' t ', '20', ' min']],
        ['1\u00a0234 m', ['1\u00a0234', ' m']],
        ['4,5 km uten båt', ['4,5', ' km uten båt']],
        ['17', ['17']],
    ])('part the figures of %s from its units, and lose nothing of it', (measure, pieces) => {
        expect(piecesOf(measure).map(({ text }) => text)).toEqual(pieces);
        expect(piecesOf(measure).map(({ figure }) => figure)).toEqual(pieces.map((piece) => /\d/.test(piece)));
    });

    it('draw a part of one point as a dot', () => {
        expect(
            pathOf([
                [1, 2],
                [3, 4, 5, 6],
            ]),
        ).toBe('M1 2h0M3 4L5 6');
        expect(pathOf(undefined)).toBe('');
    });

    it('draws no picture of pieces that would be specks, and the whole of what can be seen', () => {
        const speck = [10, 10, 12, 10];
        expect(pictureOf([speck, [200, 200, 203, 204]])).toBe('');
        expect(pictureOf([speck, [0, 0, 60, 0]])).toBe(pathOf([speck, [0, 0, 60, 0]]));
        expect(pictureOf(undefined)).toBe('');
    });
});

describe('a search made at the press', () => {
    /** What the panel leaves of VIEW: less of it, its middle elsewhere than "moved" lets pass. */
    const COMING: Box = { ...VIEW, south: VIEW.south + (VIEW.north - VIEW.south) * 0.6 };

    it('is of the view as it will be, and the map on its way there says nothing', async () => {
        const { model, state, sent, world } = setup();
        world.coming = COMING;
        expect(model.openAhead()).toBe(true);
        await settle();
        expect(sent).toHaveLength(1);
        expect(state.status).toBe('ready');
        // The map, still at its old size, though the person has a finger on it.
        model.viewChanged();
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect(sent).toHaveLength(1);
        // The panel stands: the map shows what was asked about, and nothing more is asked.
        world.view = COMING;
        model.stands(true);
        await vi.advanceTimersByTimeAsync(APART_MS);
        expect([sent.length, state.status]).toEqual([1, 'ready']);
    });

    it('puts the position back in sight when the panel stands, and not where it went away', async () => {
        const centre = { lat: (VIEW.south + VIEW.north) / 2, lon: (VIEW.west + VIEW.east) / 2 };
        for (const there of [true, false]) {
            const { model, world } = setup({ position: centre });
            world.coming = COMING;
            model.openAhead();
            await settle();
            expect(world.kept).toEqual([]);
            model.stands(there);
            expect(world.kept).toEqual(there ? [centre] : []);
        }
    });

    it('is left to the opening where the view to come cannot be told', async () => {
        const { model, sent } = setup();
        expect(model.openAhead()).toBe(false);
        await settle();
        expect(sent).toHaveLength(0);
        model.open();
        await settle();
        expect(sent).toHaveLength(1);
    });
});

describe('opening an exact id from a view link (selectExact)', () => {
    it('opens the exact route id without leadTo, without framing, without following, and without a competing search', async () => {
        const { model, state, sent, world, queue } = setup();
        const routePreview = previewOf(1);
        routePreview.result = {
            ...routePreview.result,
            outings: [
                { id: uuid(91), covers_route: true, finish: 'loop', total_m: 640 },
                { id: uuid(92), covers_route: false, finish: 'one_way', total_m: 400 },
            ],
        } as typeof routePreview.result;
        queue.push({ body: routePreview }, { body: wholeOf(1) });

        model.selectExact(uuid(1));
        expect(state.framePreview).toBe(false);
        // Opening the panel while a link route is selected must not start a competing search.
        expect(model.openAhead()).toBe(false);
        model.open();
        await settle();

        expect(state.selected?.id).toBe(uuid(1));
        expect(state.preview?.result.id).toBe(uuid(1));
        expect(state.previewStatus).toBe('ready');
        expect(state.choices).toBeNull();
        expect(state.framePreview).toBe(false);
        expect(world.followed).toEqual([]);
        expect(sent.every((req) => !req.url.includes('/search'))).toBe(true);
    });

    it('opens an exact outing id directly without leadTo or framing', async () => {
        const { model, state, world, queue } = setup();
        queue.push({ body: outingOf(5) }, { body: wholeOf(5) });

        model.selectExact(uuid(5));
        await settle();

        expect(state.selected?.id).toBe(uuid(5));
        expect(state.preview?.result.kind).toBe('outing');
        expect(state.preview?.result.id).toBe(uuid(5));
        expect(state.previewStatus).toBe('ready');
        expect(state.choices).toBeNull();
        expect(state.framePreview).toBe(false);
        expect(world.followed).toEqual([]);
    });

    it('sets not_found for an unknown or gone route id', async () => {
        const { model, state, queue } = setup();
        queue.push({ status: 404, body: { message: 'api.error.not_found' } });

        model.selectExact(uuid(999));
        await settle();

        expect(state.selected?.id).toBe(uuid(999));
        expect(state.preview).toBeNull();
        expect(state.previewStatus).toBe('not_found');
    });

    it('sets unavailable when the catalogue is switched off', async () => {
        const { model, state, queue } = setup();
        queue.push({ status: 503, body: { message: 'api.error.catalogue_unavailable' } });

        model.selectExact(uuid(1));
        await settle();

        expect(state.selected?.id).toBe(uuid(1));
        expect(state.preview).toBeNull();
        expect(state.previewStatus).toBe('unavailable');
    });

    it('starts the area search on back() and restores framing for normal selections', async () => {
        const { model, state, sent, queue } = setup();
        queue.push({ body: previewOf(1) }, { body: wholeOf(1) });

        model.selectExact(uuid(1));
        await settle();
        expect(state.status).toBe('idle');
        expect(state.framePreview).toBe(false);

        model.back();
        await settle();

        expect(state.selected).toBeNull();
        expect(state.framePreview).toBe(true);
        expect(state.status).toBe('ready');
        expect(sent.some((req) => req.url.includes('/search'))).toBe(true);
    });
});

describe('a card at a pressed point', () => {
    it('does not seed a fresh group with a preview from the previous press', async () => {
        const { model, state, queue } = setup();
        queue.push({ body: previewOf(1) }, { body: wholeOf(1) });
        model.turnPage(uuid(1));
        await settle();
        expect(state.full).toEqual(wholeOf(1).lines);
        model.clearPages();
        model.turnPage(uuid(1));
        expect(state.preview).toBeNull();
    });

    it('turns a page and comes back without a search or another read of a completed line', async () => {
        const { model, state, queue, sent, world } = setup();
        queue.push({ body: previewOf(1) }, { body: wholeOf(1) }, { body: previewOf(2) }, { body: wholeOf(2) });
        model.turnPage(uuid(1));
        await settle();
        expect(state.full).toEqual(wholeOf(1).lines);
        model.turnPage(uuid(2));
        await settle();
        expect(state.preview?.result.id).toBe(uuid(2));
        model.turnPage(uuid(1));
        expect(state.preview?.result.id).toBe(uuid(1));
        expect(state.full).toEqual(wholeOf(1).lines);
        expect(sent).toHaveLength(4);
        expect(world.addressChecks).toBe(0);
        model.turnPage();
        expect(state.selected).toBeNull();
        model.clearPages();
        model.turnPage(uuid(1));
        expect(state.preview).toBeNull();
    });
});

it('combines distance and climb before rounding a walking estimate to ten minutes', () => {
    expect(walkingMinutes(4000, 0)).toBe(60);
    expect(walkingMinutes(7600, 260)).toBe(140);
    expect(walkingMinutes(1000, 0)).toBe(20);
    expect(walkingMinutes(20, 0)).toBe(10);
});
