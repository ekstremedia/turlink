// The drawing of one day in the forecast panel (`components/map/WeatherBox.vue`): which steps of the answer it is made of, where
// each stands across it, the temperature's line and the height of the rain. Pure: the component writes the numbers and the
// stylesheet draws them.
//
// Everything stands by its TIME on one axis, so a day of hours, a day of MET's six hours and the day where the one becomes the
// other are drawn by the same rules, and a day of 23 or 25 hours needs none of its own.
import { osloDate } from './box';
import { currentHour, OSLO, type Answer, type Hour } from './model';

const HOUR_MS = 60 * 60 * 1000;
/** Today is always the next twelve hours, so that it is not empty late in the evening. */
const TODAY_HOURS = 12;
/** The fewest degrees the drawing's height stands for: a day that hardly changes is not drawn as a mountain. */
const LEAST_DEGREES = 5;
/** The least rain, in mm an hour, that fills the bars' height: beside single hours, and on a day of six hours (6 mm each). */
const FULL_RAIN = { hours: 1.6, sixHours: 1 };

/** The height the temperature's line is drawn in, in the units of its `viewBox`; the width is 100. */
export const LINE_HEIGHT = 58;

/** One step of the forecast, an hour or six: what a bar shows and what can be picked. */
export interface Block {
    hour: Hour;
    /** When what `hour` says of symbol and rain starts and ends. */
    from: number;
    to: number;
    /** The middle of its bar and band, and their width, in percent of the drawing. */
    x: number;
    width: number;
    /** How far down the line's height its temperature is; `null` when that is unknown. */
    y: number | null;
    /** The temperature at the next step, where one tells it: what six hours end at. */
    after: number | undefined;
    /** The rain an hour, from 0 to 1 of the bars' height; `null` when unknown. */
    bar: number | null;
}

/** A moment with a label: the time, temperature and wind of `hour` at `x`, and its symbol at `sky` where there is one. */
export interface Tick {
    hour: Hour;
    time: number;
    x: number;
    /** How far down the line's height the temperature is; `null` when it is unknown. */
    y: number | null;
    sky: number | null;
}

export interface Plot {
    blocks: Block[];
    ticks: Tick[];
    /** The temperature as the `d` of an SVG path, and the ground under it. Broken where a temperature is unknown. */
    line: string;
    area: string;
    /** How far down 0 degrees is, on a day that has both sides of it. */
    zero: number | null;
}

const startOf = (hour: Hour) => Date.parse(hour.time);
const endOf = (hour: Hour) => startOf(hour) + (hour.span ?? 1) * HOUR_MS;
const isLong = (hour: Hour) => (hour.span ?? 1) > 1;
const clock = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: OSLO });

/** Midnight in Norway at the end of `date`: 22:00 UTC in summer, 23:00 in winter. */
function midnightAfter(date: string): number {
    const inSummer = Date.parse(`${date}T22:00:00Z`);
    return osloDate(inSummer) > date ? inSummer : inSummer + HOUR_MS;
}

/**
 * The steps `date` is drawn from and the times at the drawing's two edges, or `null` when the answer has no step of it.
 * `closing` is the first step after the day: it only ends the line, at the right edge. Another day than today begins with
 * its first step, so a day of six hours begins an hour or two after midnight and ends as late after the next.
 */
function stepsOf(answer: Answer, date: string, now: number) {
    const all = [answer.now, ...answer.hours];
    const ahead = all.slice(all.indexOf(currentHour(answer, now)));
    const today = date === osloDate(now);
    const first = today ? 0 : ahead.findIndex((hour) => osloDate(startOf(hour)) === date);
    if (first < 0) return null;
    const from = startOf(ahead[first]!);
    const until = today ? from + TODAY_HOURS * HOUR_MS : midnightAfter(date);
    const after = ahead.findIndex((hour, i) => i > first && startOf(hour) >= until);
    const drawn = ahead.slice(first, after < 0 ? undefined : after);
    const closing = after < 0 ? undefined : ahead[after];
    // Where the answer ends first, the rest stays empty, and six hours that pass the end are still drawn whole.
    const to = closing ? startOf(closing) : Math.max(until, endOf(drawn.at(-1)!));
    return { drawn, closing, today, from, to };
}

/** A curve through the points that never swings past one of them (monotone, Fritsch and Carlson). */
function curve(points: Array<[number, number]>): string {
    const slope = points.map(([x, y], i) => {
        const before = points[i - 1];
        const after = points[i + 1];
        if (!before || !after) return 0;
        const left = (y - before[1]) / (x - before[0]);
        const right = (after[1] - y) / (after[0] - x);
        return left * right <= 0 ? 0 : (2 * left * right) / (left + right);
    });
    return points
        .map(([x, y], i) => {
            if (!i) return `M${x.toFixed(2)} ${y.toFixed(2)}`;
            const [x0, y0] = points[i - 1]!;
            const third = (x - x0) / 3;
            const via = [x0 + third, y0 + slope[i - 1]! * third, x - third, y - slope[i]! * third, x, y];
            return `C${via.map((n) => n.toFixed(2)).join(' ')}`;
        })
        .join('');
}

/** `date` as a drawing, or `null` when the answer has no step of it. `date` is today or later by the clock at `now`. */
export function plotOf(answer: Answer, date: string, now: number): Plot | null {
    const day = stepsOf(answer, date, now);
    if (!day) return null;
    const { drawn, closing, today, from, to } = day;
    const steps = closing ? [...drawn, closing] : drawn;
    const across = (time: number) => ((time - from) / (to - from)) * 100;

    const known = steps.flatMap(({ t }) => t ?? []);
    const high = Math.max(...known);
    const low = Math.min(...known);
    const give = Math.max(0, LEAST_DEGREES - (high - low)) / 2;
    const down = (t: number) => ((high + give - t) / (high - low + 2 * give)) * LINE_HEIGHT;
    const height = ({ t }: Hour) => (t === undefined ? null : down(t));

    // A bar's height is the rain an hour, so that six hours of it are as wide as six and no taller than they were.
    const rate = ({ rain, span }: Hour) => (rain === undefined ? null : rain / (span ?? 1));
    const least = drawn.every(isLong) ? FULL_RAIN.sixHours : FULL_RAIN.hours;
    const full = Math.max(least, ...drawn.map((hour) => rate(hour) ?? 0));

    const blocks = drawn.map((hour, i): Block => {
        const [begins, ends, mm] = [startOf(hour), endOf(hour), rate(hour)];
        return {
            hour,
            from: begins,
            to: ends,
            // An hour stands on its mark, under its number. Six hours stand between theirs and the next.
            x: across(isLong(hour) ? (begins + ends) / 2 : begins),
            width: across(ends) - across(begins),
            y: height(hour),
            after: steps[i + 1]?.t,
            bar: mm === null ? null : mm / full,
        };
    });

    // Marks two hours apart today and four on another day, by the clock, and one for each six hours. An hour's mark that
    // would stand close to the next one gives way to it.
    const marked = steps.filter((hour, i) => {
        if (i === 0 || hour === closing || isLong(hour)) return true;
        return today ? ((startOf(hour) - from) / HOUR_MS) % 2 === 0 : Number(clock.format(startOf(hour))) % 4 === 0;
    });
    const apart = (today ? 2 : 3) * HOUR_MS;
    const ticks = marked
        .filter((hour, i) => {
            const next = marked[i + 1];
            return !next || (today && i === 0) || startOf(next) - startOf(hour) >= apart;
        })
        .map((hour): Tick => {
            const time = startOf(hour);
            const middle = hour === closing ? null : across((time + endOf(hour)) / 2);
            return { hour, time, x: across(time), y: height(hour), sky: isLong(hour) ? middle : across(time) };
        });

    const runs: Array<Array<[number, number]>> = [[]];
    for (const hour of steps) {
        if (hour.t === undefined) runs.push([]);
        else runs.at(-1)!.push([across(startOf(hour)), down(hour.t)]);
    }
    const lines = runs.filter((run) => run.length > 1).map((run) => ({ run, path: curve(run) }));
    const ground = LINE_HEIGHT.toFixed(2);

    return {
        blocks,
        ticks,
        line: lines.map(({ path }) => path).join(''),
        area: lines
            .map(
                ({ run, path }) => `${path}L${run.at(-1)![0].toFixed(2)} ${ground}L${run[0]![0].toFixed(2)} ${ground}Z`,
            )
            .join(''),
        zero: Math.round(high) > 0 && Math.round(low) < 0 ? down(0) : null,
    };
}

/**
 * The block a pointer at `x` percent of the drawing means: the one it is furthest inside, or else nearest to. So a
 * press between two hours takes the nearer, and one anywhere on six hours takes them.
 */
export function blockAt(blocks: Block[], x: number): number {
    const outside = (block: Block) => Math.abs(block.x - x) - block.width / 2;
    let best = 0;
    blocks.forEach((block, i) => {
        if (outside(block) < outside(blocks[best]!)) best = i;
    });
    return best;
}

const most = (values: number[]) => (values.length ? Math.max(...values) : undefined);

/**
 * What the blocks add up to: today's numbers, which are of the hours drawn and not of the date. What no block tells is
 * left out, and so is a rain of 0 while one of them does not tell: dry is only said when all of them say it.
 */
export function sumOf(blocks: Block[]): Pick<Hour, 'rain' | 'chance' | 'wind' | 'gust'> {
    const rain = blocks.flatMap(({ hour }) => hour.rain ?? []);
    const total = Math.round(rain.reduce((sum, mm) => sum + mm, 0) * 10) / 10;
    return {
        rain: total > 0 || (rain.length > 0 && rain.length === blocks.length) ? total : undefined,
        chance: most(blocks.flatMap(({ hour }) => hour.chance ?? [])),
        wind: most(blocks.flatMap(({ hour }) => hour.wind ?? [])),
        gust: most(blocks.flatMap(({ hour }) => hour.gust ?? [])),
    };
}
