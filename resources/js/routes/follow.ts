// The answer of `GET routes/{id}/geometry` made into something to follow, or refused (`docs/map-screen.md`, R27). It is held
// against the preview the person pressed Follow on: the same outing or route, as long as it says, from the start they saw to
// the end they saw. The server checks the same before it answers; this is for an answer that was changed or cut on the way, or
// that is of something else. The whole line goes to the core, and the map gets a lighter one. A marked route has no direction:
// its start and end are those of the source's line, and it can be walked either way, as an outing can. One that branches, or lies
// in loose parts, has no start and no end: it is followed as the lines it is made of.
//
// A line has up to 20,000 points, so the browser gets a turn between the steps: no task may be long on a slow phone.
import type { RecordCore } from '../record/core';
import type { CourseMark, FollowableOuting } from '../trips/types';
import type { LineAnswer, LinesAnswer, PreviewAnswer } from './contract';

type Point = LineAnswer['line'][number];

/** The server lets a line begin and end 2 m from the preview's places, which have six decimals: a little more than that. */
const NEAR_M = 2.5;
/** How far the drawn line may be from the one that is followed, and the most points it has. */
const DRAWN_WITHIN_M = 1;
export const DRAWN_POINTS = 4_000;
/** The line is thinned so many points at a time, which bounds the work of the worst line. */
const PIECE = 500;
/** Points between two turns of the browser. */
const POINTS_A_TURN = 8 * PIECE;
/** Metres of a degree of latitude. */
const DEGREE_M = 111_195;

const turn = () => new Promise<void>((resolve) => setTimeout(resolve));

/** Where an outing starts and where it ends or turns, in words for the map. Nothing for one that may not be followed. */
export function marksOf(
    { finish, start, end }: Pick<PreviewAnswer['result'], 'finish' | 'start' | 'end'>,
    t: (key: string) => string,
): CourseMark[] {
    if (!start) return [];
    if (finish === 'loop' || !end) {
        return [{ at: start, text: finish === 'loop' ? t('routes.mark.start_end') : t('routes.mark.start') }];
    }
    // Close on the screen, a start and an end are one place with one name. Beside a turn the start is what one looks for.
    return finish === 'one_way'
        ? [
              { at: start, text: t('routes.mark.start'), near: t('routes.mark.start_end') },
              { at: end, text: t('routes.mark.end') },
          ]
        : [
              { at: start, text: t('routes.mark.start'), near: t('routes.mark.start') },
              { at: end, text: t('routes.mark.turn') },
          ];
}

/** The start and the end of a marked route, which are one place on a loop. */
const marksAlong = (way: readonly Point[], closed: boolean, t: (key: string) => string) =>
    marksOf({ finish: closed ? 'loop' : 'one_way', start: way[0], end: way.at(-1) }, t);

/** Whether a route is one line from its start to its end, and not one that branches or lies in loose parts. */
const isOneLine = (shape: PreviewAnswer['result']['shape']) => shape === 'line' || shape === 'loop';

/**
 * The named ends of a marked route for its preview; `undefined` for an outing, which tells its own, and for one that has none.
 */
export function routeCourse({ result, preview: { lines } }: PreviewAnswer, t: (key: string) => string) {
    if (result.kind !== 'route' || !isOneLine(result.shape) || lines.length !== 1) return undefined;
    return { way: lines, marks: marksAlong(lines[0]!, result.shape === 'loop', t), arrows: [] };
}

/**
 * A route and its parts as this page follows them: what can be followed as its lines can be followed, and has no reason why not.
 * The server says `follow: false` of it, with a reason, for a page that does not know its lines.
 */
export function followedAsLines(preview: PreviewAnswer): PreviewAnswer {
    const told = <T extends Pick<PreviewAnswer['result'], 'follow' | 'follow_reason' | 'follow_lines' | 'shape'>>(
        it: T,
    ): T => (it.follow_lines && !isOneLine(it.shape) ? { ...it, follow: true, follow_reason: undefined } : it);
    return { ...preview, result: told(preview.result), sections: preview.sections?.map(told) };
}

/** Marks the points of `line` from `from` to `to` that a line within `within` metres of it needs (Douglas and Peucker). */
function keep(line: readonly Point[], from: number, to: number, within: number, kept: Uint8Array) {
    const east = DEGREE_M * Math.cos((line[from]![1] * Math.PI) / 180);
    const stack = [from, to];
    while (stack.length) {
        const last = stack.pop()!;
        const first = stack.pop()!;
        const [lon, lat] = line[first]!;
        const [dx, dy] = [(line[last]![0] - lon) * east, (line[last]![1] - lat) * DEGREE_M];
        const long = dx * dx + dy * dy;
        let [farthest, at] = [within * within, 0];
        for (let i = first + 1; i < last; i++) {
            const [x, y] = [(line[i]![0] - lon) * east, (line[i]![1] - lat) * DEGREE_M];
            // Along the stretch and not the endless line through it: a point beyond an end counts from that end.
            const along = long ? Math.min(1, Math.max(0, (x * dx + y * dy) / long)) : 0;
            const away = (x - along * dx) ** 2 + (y - along * dy) ** 2;
            if (away > farthest) [farthest, at] = [away, i];
        }
        if (!at) continue;
        kept[at] = 1;
        stack.push(first, at, at, last);
    }
}

/**
 * The lines to draw: as `lines` to the eye, with far fewer points. Where they would still have too many between their ends, all
 * are drawn more coarsely. The ends are always there and are not counted: some thousand short lines would
 * else be drawn straight in vain.
 */
export async function drawnLines(lines: ReadonlyArray<readonly Point[]>): Promise<Point[][]> {
    for (let within = DRAWN_WITHIN_M; ; within *= 2) {
        const drawn: Point[][] = [];
        let [between, done] = [0, 0];
        for (const line of lines) {
            const kept = new Uint8Array(line.length);
            kept[0] = kept[line.length - 1] = 1;
            for (let from = 0; from < line.length - 1; from += PIECE) {
                const to = Math.min(from + PIECE, line.length - 1);
                kept[to] = 1;
                keep(line, from, to, within, kept);
                done += to - from + 1;
                if (done < POINTS_A_TURN) continue;
                done = 0;
                await turn();
            }
            const left = line.filter((_, at) => kept[at]);
            between += left.length - 2;
            drawn.push(left);
        }
        if (between <= DRAWN_POINTS - 2) return drawn;
    }
}

/** One line to draw, at most `DRAWN_POINTS` points of it. */
export const drawnLine = async (line: readonly Point[]) => (await drawnLines([line]))[0]!;

type Between = (a: Point, b: Point) => number;
const measured =
    (distance: RecordCore['distance']): Between =>
    (a, b) =>
        distance({ lon: a[0], lat: a[1] }, { lon: b[0], lat: b[1] });

/**
 * How long each line is, or `null` where they are not as long as is said: a jump makes a line too long,
 * a piece that is gone too short.
 */
async function measure(lines: ReadonlyArray<readonly Point[]>, total_m: number, between: Between) {
    // What was parsed has had this task.
    await turn();
    const lengths = lines.map((line) => {
        let long = 0;
        for (let at = 1; at < line.length; at++) long += between(line[at - 1]!, line[at]!);
        return long;
    });
    const long = lengths.reduce((sum, metres) => sum + metres, 0);
    return Math.abs(long - total_m) <= 1 + total_m / 1000 ? lengths : null;
}

/** What the screen adds: the outing's name, and what the map says of it. */
export type Told = Pick<FollowableOuting, 'name' | 'marks' | 'credit' | 'facts'>;

/** The outing to follow, or `null` for an answer that is not what the preview says. */
export async function outingOf(
    { distance }: Pick<RecordCore, 'distance'>,
    answer: LineAnswer,
    { result, revision }: PreviewAnswer,
    told: Told,
): Promise<FollowableOuting | null> {
    const { line, finish, total_m, turns_at } = answer;
    const { start } = result;
    const home = finish !== 'one_way';
    const finishes = home ? start : result.end;
    if (!start || !finishes) return null;
    if (answer.id !== result.id || answer.revision !== revision || answer.route_id !== result.route_id) return null;
    if (answer.activity !== result.activity || finish !== result.finish || !(total_m > 0)) return null;
    // As far back as out; no other turns.
    if (finish === 'return_same_way' ? line.length !== 2 * (turns_at ?? 0) + 1 : turns_at !== undefined) return null;

    const between = measured(distance);
    if (between(line[0]!, start) > NEAR_M || between(line.at(-1)!, finishes) > NEAR_M) return null;
    if (!(await measure([line], total_m, between))) return null;

    await turn();
    // The way back lies on the way out: drawn once, so that its arrows point one way.
    const drawn = await drawnLine(turns_at === undefined ? line : line.slice(0, turns_at + 1));
    await turn();
    const returns = turns_at !== undefined;
    return {
        ...told,
        id: result.id,
        revision,
        start,
        returns,
        line: [line],
        segments: [drawn],
    };
}

/** The marked route to follow, or `null` for an answer that is not what the preview says. */
export async function routeOf(
    { distance }: Pick<RecordCore, 'distance'>,
    answer: LineAnswer,
    { result, preview, revision }: PreviewAnswer,
    told: Omit<Told, 'marks'>,
    t: (key: string) => string,
): Promise<FollowableOuting | null> {
    const { line, total_m } = answer;
    const closed = result.shape === 'loop';
    if (result.kind !== 'route' || (!closed && result.shape !== 'line') || preview.lines.length !== 1) return null;
    if (answer.id !== result.id || answer.revision !== revision || answer.route_id !== result.id) return null;
    // A route has no direction, so an answer that claims one is of something else.
    if (answer.activity !== result.activity || answer.finish !== undefined || answer.turns_at !== undefined)
        return null;
    if (!(total_m > 0) || !(Math.abs(total_m - (result.length_m ?? 0)) <= 1)) return null;

    const between = measured(distance);
    const drawnEnds = preview.lines[0]!;
    if (between(line[0]!, drawnEnds[0]!) > NEAR_M || between(line.at(-1)!, drawnEnds.at(-1)!) > NEAR_M) return null;
    if (closed && between(line[0]!, line.at(-1)!) > NEAR_M) return null;
    if (!(await measure([line], total_m, between))) return null;

    await turn();
    const drawn = await drawnLine(line);
    await turn();
    return {
        ...told,
        marks: marksAlong(line, closed, t),
        id: result.id,
        revision,
        start: line[0]!,
        line: [line],
        segments: [drawn],
    };
}

/**
 * The marked route that branches or lies in loose parts, or the part of one, to follow as its lines; `null` for an answer that is
 * not what the preview says. It has no ends to hold against the preview's, so its lines are held against `ground`, the bounds of
 * the whole route (those of a part are of its picture, which is coarser than its lines). Their length is what the answer itself
 * says: the preview's leaves a boat out, or counts ground that is gone twice once.
 */
export async function linesOf(
    { distance }: Pick<RecordCore, 'distance'>,
    answer: LinesAnswer,
    { result, revision }: PreviewAnswer,
    ground: PreviewAnswer['result']['bounds'],
    told: Omit<Told, 'marks'>,
): Promise<FollowableOuting | null> {
    const { lines, total_m } = answer;
    if (result.kind !== 'route' || isOneLine(result.shape)) return null;
    if (answer.id !== result.id || answer.revision !== revision || answer.route_id !== result.id) return null;
    if (answer.activity !== result.activity || !(total_m > 0)) return null;

    const [west, south, east, north] = ground;
    const up = NEAR_M / DEGREE_M;
    const aside = up / Math.cos((Math.max(Math.abs(south), Math.abs(north)) * Math.PI) / 180);
    const isThere = ([lon, lat]: Point) =>
        lat >= south - up && lat <= north + up && lon >= west - aside && lon <= east + aside;
    if (!lines.every((line) => line.every(isThere))) return null;
    const lengths = await measure(lines, total_m, measured(distance));
    if (!lengths) return null;

    await turn();
    const segments = await drawnLines(lines);
    await turn();
    return {
        ...told,
        marks: [],
        id: result.id,
        revision,
        start: lines[0]![0]!,
        line: lines,
        lengths,
        segments,
    };
}
