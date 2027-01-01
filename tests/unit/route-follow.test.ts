// What makes an answer of the catalogue a line to follow (`routes/follow.ts`), with the real core's ruler: the server's own three
// kinds of outing are taken, and an answer that is changed, cut or of something else is not. And the lighter line the map gets.
// `route-outings.json` is what `tests/route_catalogue.rs` got from the server for its made-up outings
// (`an_outing_ends_where_it_finishes_or_turns_and_its_line_goes_all_the_way`), so that a check stricter than the server shows here.
import { createI18n } from '../../resources/js/i18n';
import { followFacts } from '../../resources/js/routes/describe';
import nb from '../../lang/nb.json';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';
import { createRecordCore, type RecordCore } from '../../resources/js/record/core';
import {
    lineAnswer,
    previewAnswer,
    type LineAnswer,
    type LinesAnswer,
    type PreviewAnswer,
} from '../../resources/js/routes/contract';
import {
    DRAWN_POINTS,
    drawnLine,
    drawnLines,
    followedAsLines,
    linesOf,
    marksOf,
    outingOf,
    routeCourse,
    routeOf,
} from '../../resources/js/routes/follow';
import { core as compiled } from './support';

type Point = [number, number];
interface Pair {
    preview: PreviewAnswer;
    line: LineAnswer;
}
const served = (): Pair[] => JSON.parse(readFileSync('tests/fixtures/route-outings.json', 'utf8'));
const [loop, back, through] = served() as [Pair, Pair, Pair];
const TOLD = { name: 'Prøverunden', marks: [], credit: '© Kartverket' };
const DEGREE_M = 111_195;

const core = await createRecordCore(compiled);
const made = ({ preview, line }: Pair, ruler: Pick<RecordCore, 'distance'> = core) =>
    outingOf(ruler, line, preview, TOLD);
/** `pair` with its line, its answer or its preview's result changed. */
const changed = (
    pair: Pair,
    change: { line?: Partial<LineAnswer>; result?: Partial<PreviewAnswer['result']> },
): Pair => ({
    line: { ...pair.line, ...change.line },
    preview: { ...pair.preview, result: { ...pair.preview.result, ...change.result } },
});
/** `place` moved so many metres to the north. */
const north = ([lon, lat]: Point, metres: number): Point => [lon, lat + metres / DEGREE_M];

describe('an answer of the server', () => {
    it.each([
        ['a loop', loop, 5],
        ['a way out and back', back, 3],
        ['a way from one place to another', through, 3],
    ])('is followed whole and drawn in the direction it is walked: %s', async (_, pair, drawn) => {
        expect([previewAnswer(pair.preview), lineAnswer(pair.line)]).toEqual([true, true]);
        const outing = (await made(pair))!;
        expect(outing).toMatchObject({
            ...TOLD,
            id: pair.line.id,
            revision: '1',
            start: pair.preview.result.start,
            line: [pair.line.line],
        });
        // The way back lies on the way out, and is drawn once.
        expect(outing.segments).toEqual([pair.line.line.slice(0, drawn)]);
        expect(core.follow(outing.line)!.lengthM).toBeCloseTo(pair.line.total_m, -1);
        expect(outing.returns).toBe(pair === back);
    });

    it('may begin and end as far from the places of its preview as the server lets it, and no farther', async () => {
        const start = through.line.line[0]!;
        const end = through.line.line.at(-1)!;
        for (const [metres, taken] of [
            [2, true],
            [3, false],
        ] as const) {
            const at = changed(through, { result: { start: north(start, metres) } });
            const to = changed(through, { result: { end: north(end, metres) } });
            // One that comes home ends at its start, whatever is said of where it turns.
            const home = changed(back, { result: { end: north(end, 80) } });
            expect([!!(await made(at)), !!(await made(to)), !!(await made(home))]).toEqual([taken, taken, true]);
        }
    });

    it('that is an open line is no loop, and does not come home by saying so', async () => {
        const { line } = loop.line;
        expect(await made(changed(loop, { line: { line: line.slice(0, -1) } }))).toBeNull();
        expect(await made(changed(through, { line: { finish: 'loop' }, result: { finish: 'loop' } }))).toBeNull();
    });

    it.each([
        ['another outing', { line: { id: 'x' } }],
        ['another publication', { line: { revision: '2' } }],
        ['another route', { line: { route_id: 'x' } }],
        ['another activity', { line: { activity: 'skiing' } }],
        ['another way to finish', { line: { finish: 'one_way' } }],
        ['no length', { line: { total_m: 0 } }],
        ['a preview that tells no start', { result: { start: undefined } }],
        ['a turn in a loop', { line: { turns_at: 2 } }],
        ['a length that is more than a metre and a thousandth off', { line: { total_m: 337 } }],
    ] as const)('of %s is not followed', async (_, change) => {
        expect(await made(loop)).not.toBeNull();
        expect(await made(changed(loop, change as never))).toBeNull();
    });

    it('with a jump or a piece gone is not followed: it is as long as it says or it is not it', async () => {
        const { line } = loop.line;
        const jump = line.map((place, at) => (at === 2 ? north(place, 400) : place));
        expect(await made(changed(loop, { line: { line: jump } }))).toBeNull();
        expect(await made(changed(loop, { line: { line: [line[0]!, line[1]!, line[4]!] } }))).toBeNull();
    });

    it('that turns anywhere but in its middle is not a way out and back', async () => {
        expect(await made(changed(back, { line: { turns_at: 1 } }))).toBeNull();
        expect(await made(changed(back, { line: { turns_at: undefined } }))).toBeNull();
    });
});

describe('a marked route', () => {
    const t = (key: string) => key;
    const M = (north_m: number, east_m: number): Point => [10 + east_m / (DEGREE_M / 2), 60 + north_m / DEGREE_M];
    const LINE = [M(0, 0), M(300, 0), M(1000, 0)];
    const RING = [M(0, 0), M(400, 0), M(400, 400), M(0, 400), M(0, 0)];
    /** What the server answers for a route: no start, no direction, its source's line and how long it is. */
    function route(line: Point[], shape: 'line' | 'loop'): Pair {
        const total = Math.round(
            line.slice(1).reduce((sum, [lon, lat], at) => {
                const before = line[at]!;
                return sum + core.distance({ lon: before[0], lat: before[1] }, { lon, lat });
            }, 0),
        );
        const { start: _s, end: _e, finish: _f, route_id: _r, ...result } = through.preview.result;
        const { finish: _finish, turns_at: _t, one_way_m: _o, ...answer } = through.line;
        return {
            preview: {
                ...through.preview,
                result: { ...result, kind: 'route', id: 'r', shape, length_m: total, total_m: undefined, follow: true },
                preview: { lines: [line], partial: false },
            },
            line: { ...answer, id: 'r', route_id: 'r', line, total_m: total },
        };
    }
    const followed = (pair: Pair) => routeOf(core, pair.line, pair.preview, TOLD, t);

    it("is followed as its source has it, with the source's two ends marked, wherever the person is", async () => {
        const pair = route(LINE, 'line');
        expect([previewAnswer(pair.preview), lineAnswer(pair.line)]).toEqual([true, true]);

        const way = (await followed(pair))!;

        expect(way).toMatchObject({ name: TOLD.name, id: 'r', revision: '1', start: LINE[0] });
        expect(way.line).toEqual([LINE]);
        // What is drawn is thinned: a straight line by its two ends.
        expect(way.segments).toEqual([[LINE[0], LINE.at(-1)]]);
        expect(way.returns).toBeFalsy();
        expect(way.marks).toEqual([
            { at: LINE[0], text: 'routes.mark.start', near: 'routes.mark.start_end' },
            { at: LINE.at(-1), text: 'routes.mark.end' },
        ]);
    });

    it('that is a loop has one place for its start and its end', async () => {
        const way = (await followed(route(RING, 'loop')))!;

        expect(way.line).toEqual([RING]);
        expect(way.marks).toEqual([{ at: RING[0], text: 'routes.mark.start_end' }]);
        expect(core.follow(way.line)!.closed).toBe(true);
    });

    it.each([
        ['another route', { line: { id: 'x', route_id: 'x' } }],
        ['another publication', { line: { revision: '2' } }],
        ['a direction a route has none of', { line: { finish: 'one_way' } }],
        ['a turn', { line: { turns_at: 1 } }],
        ['another length than the preview told', { result: { length_m: 900 } }],
        ['a route that is no one line', { result: { shape: 'network' } }],
        ['other ends than the preview drew', { line: { line: [LINE[0]!, LINE[1]!, M(0, 1000)] } }],
    ] as const)('of %s is not followed', async (_, change) => {
        const pair = route(LINE, 'line');
        expect(await followed(pair)).not.toBeNull();
        expect(await followed(changed(pair, change as never))).toBeNull();
    });

    it('that says it is a loop and does not come home is not followed', async () => {
        expect(await followed(route(LINE, 'loop'))).toBeNull();
    });

    it('has its ends named in its preview, and no arrows: it can be gone either way', () => {
        const { preview } = route(LINE, 'line');

        const course = routeCourse(preview, t)!;

        expect(course.way).toEqual([LINE]);
        expect(course.arrows).toEqual([]);
        expect(course.marks.map(({ text }) => text)).toEqual(['routes.mark.start', 'routes.mark.end']);
        expect(routeCourse(route(RING, 'loop').preview, t)!.marks).toEqual([
            { at: RING[0], text: 'routes.mark.start_end' },
        ]);
        // A picture in several pieces has no two ends, and an outing has its own marks.
        expect(routeCourse({ ...preview, preview: { lines: [LINE, RING], partial: false } }, t)).toBeUndefined();
        expect(routeCourse(loop.preview, t)).toBeUndefined();
        // One that has no plain order may be drawn in one piece, and has no ends all the same.
        const unclear = changed(route(LINE, 'line'), { result: { shape: 'unclear' } }).preview;
        expect(routeCourse(unclear, t)).toBeUndefined();
    });
});

describe('a marked route that branches', () => {
    const M = (north_m: number, east_m: number): Point => [10 + east_m / (DEGREE_M / 2), 60 + north_m / DEGREE_M];
    /** Three lines that meet 500 m north of the first one's beginning, the last of them drawn towards the junction. */
    const LINES = [
        [M(0, 0), M(250, 0), M(500, 0)],
        [M(500, 0), M(1000, 0)],
        [M(500, 600), M(500, 0)],
    ];
    const { start: _s, end: _e, finish: _f, route_id: _r, total_m: _m, ...told } = through.preview.result;
    const preview: PreviewAnswer = {
        ...through.preview,
        result: {
            ...told,
            kind: 'route',
            id: 'r',
            shape: 'network',
            bounds: [...M(0, 0), ...M(1000, 600)],
            follow: false,
            follow_reason: 'catalogue.follow.network',
            follow_lines: true,
        },
        preview: { lines: LINES, partial: false },
    };
    const { finish: _finish, turns_at: _t, one_way_m: _o, line: _l, ...head } = through.line;
    const answer: LinesAnswer = { ...head, id: 'r', route_id: 'r', lines: LINES, total_m: 1600 };
    const followed = (change: Partial<LinesAnswer> = {}, result: Partial<PreviewAnswer['result']> = {}) => {
        const looked = { ...preview, result: { ...preview.result, ...result } };
        return linesOf(core, { ...answer, ...change }, looked, preview.result.bounds, TOLD);
    };

    it('is followed as all its lines, with no ends and no marks', async () => {
        expect([previewAnswer(preview), lineAnswer(answer)]).toEqual([true, true]);
        const way = (await followed())!;
        expect(way).toMatchObject({ name: TOLD.name, id: 'r', revision: '1', marks: [], line: LINES });
        expect(way.lengths!.map(Math.round)).toEqual([500, 500, 600]);
        // Each is thinned by itself, and stays where it was among them.
        expect(way.segments).toEqual([[LINES[0]![0], LINES[0]![2]], LINES[1], LINES[2]]);
        expect(way.returns).toBeUndefined();
        expect(core.followLines(way.line)!.lengthM).toBeCloseTo(1600, -1);
    });

    it.each(['network', 'sections', 'unclear'] as const)(
        'is taken with its lines in any order and direction: %s',
        async (shape) => {
            const turned = LINES.map((line) => [...line].reverse()).reverse();
            expect(await followed({ lines: turned }, { shape })).not.toBeNull();
        },
    );

    it.each([
        ['another route', { id: 'x', route_id: 'x' }, {}],
        ['another publication', { revision: '2' }, {}],
        ['another activity', { activity: 'skiing' }, {}],
        ['a line that is gone', { lines: LINES.slice(1) }, {}],
        [
            'a line outside its ground',
            { lines: LINES.map((line) => line.map(([lon, lat]): Point => [lon, lat + 0.01])) },
            {},
        ],
        ['a route that is one line', {}, { shape: 'line' }],
        ['an outing', {}, { kind: 'outing' }],
    ] as const)('is not followed by an answer of %s', async (_, change, result) => {
        expect(await followed(change as never, result as never)).toBeNull();
    });

    it('is answered with its lines alone: no line beside them, no direction, and at most 20,000 points in all', () => {
        for (const more of [{ line: LINES[0] }, { finish: 'one_way' }, { one_way_m: 5 }, { turns_at: 1 }]) {
            expect(lineAnswer({ ...answer, ...more }), JSON.stringify(more)).toBe(false);
        }
        expect(lineAnswer({ ...answer, lines: [] })).toBe(false);
        expect(lineAnswer({ ...answer, lines: [...LINES, [M(0, 0)]] })).toBe(false);
        const long = Array.from({ length: 10_000 }, (_, n) => M(n, 0));
        expect(lineAnswer({ ...answer, lines: [long, long] })).toBe(true);
        expect(lineAnswer({ ...answer, lines: [long, long, LINES[1]!] })).toBe(false);
    });

    it('may be followed, and gives no reason, and so may a part of it; one that is over the limit keeps its reason', () => {
        const part = { section: 0, shape: 'unclear', length_m: 5, follow: false, lines: LINES } as const;
        const network = 'catalogue.follow.network' as const;
        const read = followedAsLines({
            ...preview,
            sections: [
                { ...part, follow_lines: true, follow_reason: 'catalogue.follow.unclear' },
                { ...part, follow_reason: 'catalogue.follow.too_long' },
            ],
        });
        expect([read.result.follow, read.result.follow_reason]).toEqual([true, undefined]);
        expect(read.sections!.map(({ follow, follow_reason: why }) => [follow, why])).toEqual([
            [true, undefined],
            [false, 'catalogue.follow.too_long'],
        ]);
        const { follow_lines: _lines, ...over } = preview.result;
        expect(followedAsLines({ ...preview, result: over }).result).toMatchObject({
            follow: false,
            follow_reason: network,
        });
        // One line has a way through it: that is how it is followed, or not at all.
        const line = { ...preview.result, shape: 'line' as const };
        expect(followedAsLines({ ...preview, result: line }).result.follow).toBe(false);
    });
});

describe('what the map says of it', () => {
    const t = (key: string) => key;
    it.each([
        ['a loop', loop, [['start', 'routes.mark.start_end']]],
        [
            'a way out and back',
            back,
            [
                ['start', 'routes.mark.start'],
                ['end', 'routes.mark.turn'],
            ],
        ],
        [
            'a way through',
            through,
            [
                ['start', 'routes.mark.start'],
                ['end', 'routes.mark.end'],
            ],
        ],
    ] as const)('is where %s starts, ends or turns', (_, { preview: { result } }, marks) => {
        expect(marksOf(result, t).map(({ at, text }) => ({ at, text }))).toEqual(
            marks.map(([at, text]) => ({ at: result[at], text })),
        );
    });

    it('has one name for both where they lie close on the screen: both ends of a way through, the start of one that turns', () => {
        const near = ({ preview: { result } }: typeof through) => marksOf(result, t).map((mark) => mark.near);
        expect(near(through)).toEqual(['routes.mark.start_end', undefined]);
        expect(near(back as typeof through)).toEqual(['routes.mark.start', undefined]);
        expect(near(loop as typeof through)).toEqual([undefined]);
    });

    it('is nothing of one that tells no start', () => {
        expect(marksOf({ ...loop.preview.result, start: undefined }, t)).toEqual([]);
    });
});

describe('the line that is drawn', () => {
    /** Metres from `place` to the nearest stretch of `line`. */
    const off = (line: Point[], [lon, lat]: Point) => {
        const east = DEGREE_M * Math.cos((lat * Math.PI) / 180);
        const at = line.map(([x, y]) => [(x - lon) * east, (y - lat) * DEGREE_M] as const);
        return Math.min(
            ...at.slice(1).map(([bx, by], i) => {
                const [ax, ay] = at[i]!;
                const [dx, dy] = [bx - ax, by - ay];
                const along = Math.min(1, Math.max(0, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
                return Math.hypot(ax + along * dx, ay + along * dy);
            }),
        );
    };
    /** A path of `points` that winds, a point every 4 m or so, `wild` metres to its sides. */
    const winding = (points: number, wild: number): Point[] =>
        Array.from({ length: points }, (_, n) => [
            10 + (Math.sin(n / 40) * 200 + Math.sin(n * 1.7) * wild) / (DEGREE_M / 2),
            60 + (n * 4) / DEGREE_M,
        ]);

    it('is within a metre of the one that is followed, with its two ends and far fewer points', async () => {
        const line = winding(3_000, 0.3);
        const drawn = await drawnLine(line);
        expect([drawn[0], drawn.at(-1)]).toEqual([line[0], line.at(-1)]);
        expect(drawn.length).toBeLessThan(line.length / 5);
        expect(Math.max(...line.map((place) => off(drawn, place)))).toBeLessThan(1.01);
        // It could not be much lighter: at a third of the points it needs, it would be off.
        expect(drawn.length).toBeGreaterThan(20);
    });

    it('never has more points than the map is to draw, however wild the line, and is then more coarse', async () => {
        const line = winding(20_000, 1.6);
        const drawn = await drawnLine(line);
        expect(drawn.length).toBeLessThanOrEqual(DRAWN_POINTS);
        expect(Math.max(...line.filter((_, n) => n % 50 === 0).map((place) => off(drawn, place)))).toBeLessThan(4.01);
    });

    it('is as coarse as the others of its route, and some thousand short ones are not drawn straight', async () => {
        const three = await drawnLines([winding(7_000, 1.6), winding(7_000, 1.6), winding(6_000, 1.6)]);
        const [first, second] = three;
        expect(three.reduce((sum, line) => sum + line.length - 2, 0)).toBeLessThanOrEqual(DRAWN_POINTS);
        expect(first).toEqual(second);
        // A bend of 5 m in each of 2,500 lines: 5,000 ends, and 2,500 points between them.
        const short = Array.from({ length: 2_500 }, (_, n): Point[] => {
            const [lon, lat] = [10 + n / 1_000, 60];
            return [[lon, lat], [lon + 5 / (DEGREE_M / 2), lat + 5 / DEGREE_M], [lon, lat + 10 / DEGREE_M]]; // prettier-ignore
        });
        expect(await drawnLines(short)).toEqual(short);
    });

    it('goes back along itself where the line does, and stands still where it has no length', async () => {
        const [a, b] = [[10, 60] as Point, [10.01, 60] as Point];
        expect(await drawnLine([a, b, a])).toEqual([a, b, a]);
        expect(await drawnLine([a, a, a])).toEqual([a, a]);
    });

    it('is made with a turn for the browser between its pieces', async () => {
        const turns = vi.spyOn(globalThis, 'setTimeout');
        await drawnLine(winding(20_000, 0.3));
        expect(turns.mock.calls.length).toBeGreaterThanOrEqual(5);
        turns.mockRestore();
    });
});

describe('the public facts retained when the finder closes', () => {
    const i18n = createI18n(() => ({ locale: 'nb', messages: nb }));
    const walk = {
        author: null,
        month: '2025-03',
        licence: 'CC0',
        duration_s: 2700,
        ascent_m: 0,
        credit: null,
        changes: '',
        access: '',
        description: '',
        months: [],
        places: [],
        suitable: [],
    } satisfies NonNullable<PreviewAnswer['community']>;

    it('keeps an anonymous walk at month precision, including zero ascent', () => {
        const facts = followFacts({ ...loop.preview, community: walk }, loop.line, i18n);
        expect(facts).toEqual({
            durationS: 2700,
            ascentM: 0,
            distanceM: loop.preview.result.total_m ?? loop.line.total_m,
            byline:
                nb['routes.community.anonymous'] +
                ' · ' +
                nb['routes.community.walked'].replace('{month}', 'mars 2025'),
            description: '',
            places: [],
            changes: '',
            notes: ['CC0'],
        });
    });

    it('keeps the walker and the original author distinct and shows only published dates', () => {
        const community = {
            ...walk,
            author: 'Fjellvenn',
            walked_on: '2024-02-29',
            description: 'At the bridge',
            places: [{ name: null, kind: 'parking', lat: 60, lon: 10, note: 'Open daily' }],
            profile: [
                [0, 20],
                [800, 100],
            ] as [number, number][],
            credit: { author: 'Stilaget', title: 'Toppen', licence: 'CC-BY-4.0' },
        };
        const facts = followFacts({ ...loop.preview, community }, loop.line, i18n);
        expect(facts.byline).toMatch(/^Fjellvenn .*29. februar 2024/);
        expect(facts.places).toEqual([{ label: nb['trip.story.parking'], note: 'Open daily' }]);
        expect(facts.description).toBe(community.description);
        expect(facts.profile).toEqual(community.profile);
        expect(facts.notes).toEqual([expect.stringContaining('Stilaget, CC BY 4.0'), 'CC0']);
        expect(facts.lang).toBeUndefined();
    });

    it('keeps the language of what the walker wrote apart from our own words, unless it is the page’s', () => {
        const told = (locale?: string) =>
            followFacts({ ...loop.preview, community: { ...walk, locale, changes: 'New bridge' } }, loop.line, i18n);
        expect(told('en')).toMatchObject({ lang: 'en', changes: 'New bridge', notes: ['CC0'] });
        expect(told('nb').lang).toBeUndefined();
        expect(told().lang).toBeUndefined();
    });
});
