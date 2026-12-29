// How one day of the forecast is drawn (`resources/js/weather/plot.ts`): which steps it is made of, where they stand and what
// they add up to, for hours, for MET's six hours, and where the forecast is short or has holes. Every time here is UTC and
// read back as Norway's, so the machine's own time zone plays no part.
import { describe, expect, it } from 'vite-plus/test';
import type { Answer, Hour } from '../../resources/js/weather/model';
import { blockAt, LINE_HEIGHT, plotOf, sumOf, type Plot } from '../../resources/js/weather/plot';
import { answer, hour, iso, NOON } from './weather-support';

const HOUR = 3_600_000;
const oslo = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Oslo' });
const marks = (plot: Plot | null) => plot!.ticks.map(({ time }) => oslo.format(time));
const at = (time: number, more: Partial<Hour> = {}) => hour(0, { time: iso(time), ...more });

/**
 * A forecast as the server sends it from `from`: `hourly` steps an hour apart, then one every six hours at 00, 06, 12
 * and 18 UTC, the last of them the first at or after `end`, which is where the seventh day ends in Norway.
 */
function forecast({
    from = NOON,
    end = Date.parse('2026-03-16T23:00:00Z'),
    hourly = 59,
    more = (_time: number): Partial<Hour> => ({}),
} = {}): Answer {
    const step = (time: number, rest: Partial<Hour>) =>
        at(time, { t: ((time / HOUR) % 24) - 8, ...rest, ...more(time) });
    const steps = Array.from({ length: hourly + 1 }, (_, i) => step(from + i * HOUR, { rain: 0.2 }));
    const six = 6 * HOUR;
    let time = (Math.floor((from + hourly * HOUR) / six) + 1) * six;
    for (; time < end + six; time += six) steps.push(step(time, { rain: 1.2, span: 6 }));
    return answer({ now: steps[0]!, hours: steps.slice(1) });
}

describe('today', () => {
    it('is the next twelve hours from the one that runs, marked every other hour, both ends with it', () => {
        const plot = plotOf(forecast(), '2026-03-10', NOON + 0.4 * HOUR)!;
        expect(marks(plot)).toEqual(['13', '15', '17', '19', '21', '23', '01']);
        expect(plot.ticks.map(({ x }) => Math.round(x))).toEqual([0, 17, 33, 50, 67, 83, 100]);
        // The last mark ends the line; the hour it starts is not among the twelve.
        expect(plot.blocks).toHaveLength(12);
    });

    it('is still twelve hours late in the evening', () => {
        const plot = plotOf(forecast(), '2026-03-10', NOON + 10.9 * HOUR);
        expect(marks(plot)).toEqual(['23', '01', '03', '05', '07', '09', '11']);
    });

    it('leaves the rest empty where the forecast ends before', () => {
        const plot = plotOf(answer(), '2026-03-10', NOON)!;
        expect(plot.blocks).toHaveLength(4);
        expect(plot.ticks.map(({ x }) => Math.round(x))).toEqual([0, 17]);
    });
});

describe('another day', () => {
    it('is the date from midnight to midnight, marked every four hours', () => {
        const plot = plotOf(forecast(), '2026-03-11', NOON)!;
        expect(marks(plot)).toEqual(['00', '04', '08', '12', '16', '20', '00']);
        expect(plot.blocks).toHaveLength(24);
        expect(plot.blocks[0]!.from).toBe(Date.parse('2026-03-10T23:00:00Z'));
        expect(plot.blocks.at(-1)!.to).toBe(Date.parse('2026-03-11T23:00:00Z'));
        expect(plot.ticks.at(-1)!.x).toBe(100);
    });

    it('is four parts where MET has six hours, with the symbols and the bars between the marks', () => {
        const plot = plotOf(forecast(), '2026-03-14', NOON)!;
        expect(marks(plot)).toEqual(['01', '07', '13', '19', '01']);
        expect(plot.blocks.map(({ x, width }) => [x, width])).toEqual([
            [12.5, 25],
            [37.5, 25],
            [62.5, 25],
            [87.5, 25],
        ]);
        expect(plot.ticks.map(({ sky }) => sky)).toEqual([12.5, 37.5, 62.5, 87.5, null]);
        expect(plot.blocks[0]!.after).toBe(plot.ticks[1]!.hour.t);
    });

    it('begins an hour later in summer, and the part over midnight is the earlier day’s', () => {
        const summer = forecast({ from: Date.parse('2026-07-10T11:00:00Z'), end: Date.parse('2026-07-16T22:00:00Z') });
        const now = Date.parse('2026-07-10T11:00:00Z');
        const plot = plotOf(summer, '2026-07-14', now)!;
        expect(marks(plot)).toEqual(['02', '08', '14', '20', '02']);
        expect(plot.blocks.at(-1)!.to).toBe(Date.parse('2026-07-15T00:00:00Z'));
        // The last day sent ends on the step the server adds for it.
        expect(marks(plotOf(summer, '2026-07-16', now))).toEqual(['02', '08', '14', '20', '02']);
    });

    it('stands on one axis where the hours become six hours, and the marks keep apart', () => {
        // Hours to 11 on the 13th in Norway, then six from 13.
        const mixed = forecast({ hourly: 70 });
        const plot = plotOf(mixed, '2026-03-13', NOON)!;
        expect(marks(plot)).toEqual(['00', '04', '08', '13', '19', '01']);
        expect(plot.blocks.map(({ hour: { span } }) => span ?? 1)).toEqual([...Array<number>(12).fill(1), 6, 6]);
        // Twenty-five hours across: six of them take six times the width of one.
        expect(plot.blocks[0]!.width).toBeCloseTo(4);
        expect(plot.blocks.at(-1)!.width).toBeCloseTo(24);
        expect(plot.blocks.at(-1)!.x).toBeCloseTo(88);
    });

    it('is as long as the date is on the night the clocks go forward', () => {
        const now = Date.parse('2026-03-28T12:00:00Z');
        const plot = plotOf(forecast({ from: now, end: Date.parse('2026-04-03T22:00:00Z') }), '2026-03-29', now)!;
        expect(plot.blocks).toHaveLength(23);
        expect(marks(plot)).toEqual(['00', '04', '08', '12', '16', '20', '00']);
        expect(plot.ticks.at(-1)!.x).toBe(100);
    });

    it('and on the night they go back', () => {
        const now = Date.parse('2026-10-24T12:00:00Z');
        const plot = plotOf(forecast({ from: now, end: Date.parse('2026-10-30T23:00:00Z') }), '2026-10-25', now)!;
        expect(plot.blocks).toHaveLength(25);
        expect(marks(plot)).toEqual(['00', '04', '08', '12', '16', '20', '00']);
        expect(plot.ticks.at(-1)!.x).toBe(100);
    });
});

describe('a day the answer does not have all of', () => {
    it('is nothing without a step of it', () => {
        expect(plotOf(forecast(), '2026-03-18', NOON)).toBeNull();
        expect(plotOf(answer(), '2026-03-11', NOON)).toBeNull();
    });

    it('is its one part on the seventh day of an answer kept over midnight', () => {
        const kept = forecast();
        const nextNight = Date.parse('2026-03-10T23:30:00Z');
        const plot = plotOf(kept, '2026-03-17', nextNight)!;
        const [part, ...others] = plot.blocks;
        expect(others).toEqual([]);
        expect(part!.hour).toBe(kept.hours.at(-1));
        expect(part!.x - part!.width / 2).toBeCloseTo(0);
        // From 01 to midnight is 23 hours, and the part is six of them.
        expect(part!.x + part!.width / 2).toBeCloseTo(600 / 23);
        expect(plot.ticks.map(({ x, sky }) => [x, sky])).toEqual([[0, part!.x]]);
        expect([plot.line, plot.area]).toEqual(['', '']);
        // The day before it is whole, and today is still twelve hours.
        expect(marks(plotOf(kept, '2026-03-16', nextNight))).toEqual(['01', '07', '13', '19', '01']);
        expect(plotOf(kept, '2026-03-11', nextNight)!.blocks).toHaveLength(12);
    });

    it('is marked even where its one step is at no mark’s hour', () => {
        const made = answer({ hours: [at(Date.parse('2026-03-11T00:00:00Z'))] });
        expect(marks(plotOf(made, '2026-03-11', NOON))).toEqual(['01']);
    });

    it('is half empty where the answer ends in it', () => {
        const short = forecast({ hourly: 23, end: NOON });
        short.hours.splice(23);
        const plot = plotOf(short, '2026-03-11', NOON)!;
        expect(plot.blocks).toHaveLength(13);
        expect(plot.ticks.at(-1)!.x).toBeCloseTo(50);
    });

    it('keeps the last six hours inside the drawing where no step follows them', () => {
        const cut = forecast();
        cut.hours = cut.hours.filter(({ time }) => time <= '2026-03-14T18:00:00.000Z');
        const last = plotOf(cut, '2026-03-14', NOON)!.blocks.at(-1)!;
        expect(last.x + last.width / 2).toBeCloseTo(100);
    });
});

describe('the drawing', () => {
    it('keeps the line inside its height, highest at the warmest', () => {
        const plot = plotOf(forecast(), '2026-03-11', NOON)!;
        const ys = plot.blocks.map(({ y }) => y!);
        expect(Math.min(...ys)).toBeGreaterThanOrEqual(0);
        expect(Math.max(...ys)).toBeLessThanOrEqual(LINE_HEIGHT);
        const warmest = plot.blocks.reduce((a, b) => (b.hour.t! > a.hour.t! ? b : a));
        expect(warmest.y).toBe(Math.min(...ys));
        expect(plot.line).toMatch(/^M0\.00 /);
        expect(plot.line).toMatch(/100\.00 \d+\.\d+$/);
        expect(plot.area).toBe(`${plot.line}L100.00 58.00L0.00 58.00Z`);
    });

    it('marks 0 degrees only on a day with frost and thaw', () => {
        expect(plotOf(forecast(), '2026-03-11', NOON)!.zero).toBeGreaterThan(0);
        expect(plotOf(forecast({ more: () => ({ t: 4 }) }), '2026-03-11', NOON)!.zero).toBeNull();
    });

    it('breaks the line at an unknown temperature and has no bar for unknown rain', () => {
        const hole = Date.parse('2026-03-11T03:00:00Z');
        const made = forecast({ more: (time) => (time === hole ? { t: undefined, rain: undefined } : {}) });
        const plot = plotOf(made, '2026-03-11', NOON)!;
        expect(plot.line.match(/M/g)).toHaveLength(2);
        expect([plot.ticks[1]!.y, plot.blocks[4]!.y, plot.blocks[4]!.bar]).toEqual([null, null, null]);
        expect(plot.blocks[3]!.after).toBeUndefined();
    });

    it('is drawn also from a single known temperature, and from none', () => {
        const one = plotOf(answer({ hours: [] }), '2026-03-10', NOON)!;
        expect([one.line, one.blocks.length]).toEqual(['', 1]);
        const unknown = { t: undefined, rain: undefined };
        const none = plotOf(answer({ now: hour(0, unknown), hours: [hour(1, unknown)] }), '2026-03-10', NOON)!;
        expect([none.line, none.zero, none.ticks[0]!.y, none.blocks[0]!.bar]).toEqual(['', null, null, null]);
    });

    it('draws six hours of rain as six hours of it, never as one', () => {
        // 0.2 mm in an hour and 1.2 mm in six are the same rain: as tall, and six times as wide.
        const plot = plotOf(forecast({ hourly: 70 }), '2026-03-13', NOON)!;
        const [one, six] = [plot.blocks[0]!, plot.blocks.at(-1)!];
        expect(six.bar).toBeCloseTo(one.bar!);
        expect(one.bar).toBeCloseTo(0.2 / 1.6);
        expect(six.width).toBeCloseTo(6 * one.width);
    });

    it('fills the bars with the most of the day, and not with a drizzle', () => {
        const wet = forecast({ more: (time) => ({ rain: time === Date.parse('2026-03-11T03:00:00Z') ? 4 : 1 }) });
        expect(plotOf(wet, '2026-03-11', NOON)!.blocks.map(({ bar }) => bar)).toContain(1);
        expect(plotOf(forecast(), '2026-03-11', NOON)!.blocks[0]!.bar).toBeCloseTo(0.125);
        // On a day of six-hour parts 6 mm in one of them fills it.
        expect(plotOf(forecast(), '2026-03-14', NOON)!.blocks[0]!.bar).toBeCloseTo(0.2);
    });

    it('has a flat bar, not a missing one, when it is dry', () => {
        const dry = forecast({ more: () => ({ rain: 0 }) });
        expect(new Set(plotOf(dry, '2026-03-11', NOON)!.blocks.map(({ bar }) => bar))).toEqual(new Set([0]));
    });
});

describe('reading it', () => {
    it('takes the nearest mark, of an hour or of six', () => {
        const hours = plotOf(forecast(), '2026-03-11', NOON)!.blocks;
        expect([blockAt(hours, -5), blockAt(hours, 4), blockAt(hours, 62.4), blockAt(hours, 130)]).toEqual([
            0, 1, 15, 23,
        ]);
        const parts = plotOf(forecast(), '2026-03-14', NOON)!.blocks;
        expect([blockAt(parts, 24), blockAt(parts, 26), blockAt(parts, 99)]).toEqual([0, 1, 3]);
    });

    it('takes six hours from anywhere on them, also beside single hours', () => {
        const blocks = plotOf(forecast({ hourly: 70 }), '2026-03-13', NOON)!.blocks;
        // 13:40 is nearer to the mark of 11 than to the middle of 13 to 19, and is in the latter.
        expect(blockAt(blocks, (13.67 / 25) * 100)).toBe(12);
        expect(blockAt(blocks, (11.2 / 25) * 100)).toBe(11);
    });

    it('adds up what is drawn, and says nothing of what is unknown', () => {
        // The running hour and the eleven after it have 0.2 mm each.
        expect(sumOf(plotOf(forecast(), '2026-03-10', NOON)!.blocks)).toEqual({
            rain: 2.4,
            chance: undefined,
            wind: undefined,
            gust: undefined,
        });
        const windy = forecast({
            more: (time) => {
                const after = (time - NOON) / HOUR;
                return { rain: undefined, wind: after, gust: after < 4 ? after * 2 : undefined, chance: after };
            },
        });
        expect(sumOf(plotOf(windy, '2026-03-10', NOON)!.blocks)).toEqual({
            rain: undefined,
            chance: 11,
            wind: 11,
            gust: 6,
        });
    });

    it('says dry only when every hour does', () => {
        const rainOf = (rain: (after: number) => number | undefined) =>
            sumOf(
                plotOf(forecast({ more: (time) => ({ rain: rain((time - NOON) / HOUR) }) }), '2026-03-10', NOON)!
                    .blocks,
            ).rain;
        expect(rainOf(() => 0)).toBe(0);
        expect(rainOf((after) => (after === 3 ? undefined : 0))).toBeUndefined();
        expect(rainOf((after) => (after === 3 ? undefined : 0.1))).toBe(1.1);
        expect(sumOf([]).rain).toBeUndefined();
    });
});
