// The danger warnings' pure rules (`resources/js/warnings/applies.ts` and `model.ts`, R52): how the answers are read, the
// days and the run-out, what a place and a route's line run into. The cases are `warnings-cases.json`, which the Android
// app is held to as well: a new one goes there.
import { describe, expect, it } from 'vite-plus/test';
import { counts, crosses, regionAt, warnedAlong, warnedAt } from '../../resources/js/warnings/applies';
import type { Shown } from '../../resources/js/warnings/client';
import {
    coversDay,
    dayDate,
    endingOn,
    eventName,
    holds,
    laterWarnings,
    levelsOn,
    parseList,
    parseShapes,
    parseTexts,
    running,
    tellsNone,
    varsomRegion,
    warningOn,
    warningsOn,
    weatherArea,
    weatherPeriod,
    weatherTitle,
    type ForecastDay,
    type NveWarning,
    type Outline,
    type Shapes,
    type Source,
    type SourceState,
    type Texts,
    type WeatherWarning,
} from '../../resources/js/warnings/model';
import nb from '../../lang/nb.json';
import { readCases } from './cases';

/** A case of each group has a name and what is expected, and `now` where the clock matters. */
type Group<Input> = Array<Input & { name: string }>;
type Timed<Input> = Group<Input & { now: string }>;
type Dated = { from: string; to: string };
type Lines = Parameters<typeof crosses>[1];

const cases = readCases<{
    parseList: Group<{ answer: unknown; expect: Record<string, unknown> | null }>;
    levelsOn: Timed<{ days: ForecastDay[]; date: string; expect: unknown }>;
    dayDate: Timed<{ ahead: number; expect: string }>;
    coversDay: Timed<{ warning: Partial<Dated>; dates: string[]; expect: boolean[] }>;
    endingOn: Group<{ warning: Dated; dates: string[]; expect: Array<string | null> }>;
    warningsOn: Timed<{ warnings: WeatherWarning[]; date: string; expect: unknown[] }>;
    laterWarnings: Timed<{ warnings: WeatherWarning[]; expect: string[] }>;
    tellsNone: Group<{ source: { state: SourceState; fetched?: string }; dates: string[]; expect: boolean[] }>;
    running: Timed<{ warnings: WeatherWarning[]; list: { fetched?: string }; doubtful: boolean; expect: unknown }>;
    holds: Timed<{ answer: unknown; source: Source; failed: boolean; expect: boolean }>;
    parseShapes: Group<{ answer: unknown; expect: 'read' | 'refused' }>;
    parseTexts: Timed<{ answer: unknown; expect: unknown }>;
    warningOn: Timed<{ texts: Texts<NveWarning>; region: number; date: string; expect: boolean }>;
    varsomRegion: Group<{ language: 'nb' | 'en'; region: string; date: string; expect: string }>;
    regionAt: Group<{ shapes: Shapes; at: [number, number]; expect: number | null }>;
    counts: Group<{ kind: Source; levels: number[]; expect: boolean[] }>;
    warnedAt: Timed<{ shown: Shown; at: [number, number]; expect: Record<string, unknown> }>;
    crosses: Group<{ area: Outline['geometry']; lines: Lines; expect: boolean }>;
    warnedAlong: Timed<{ shown: Shown; lines: Lines; expect: Record<string, unknown> }>;
    weatherTitle: Group<{ warning: { event?: string; level: number }; expect: string }>;
    eventName: Group<{ event: string; expect: string }>;
    weatherPeriod: Timed<{ warning: Partial<Dated>; expect: string }>;
    weatherArea: Group<{ warning: WeatherWarning; language: 'nb' | 'en'; expect: unknown }>;
}>('tests/unit/warnings-cases.json');

const t = (key: string, values: Record<string, string | number> = {}) =>
    (nb as Record<string, string>)[key]!.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
/** A time as the cases have it written: see `how` in the file. */
const date = (value: string | number | Date, options?: Intl.DateTimeFormatOptions) =>
    `${options?.day ? 'd' : ''}${String(value).slice(5, 16)}`;

const ran: string[] = [];
/** Runs every case of one group; a group that is missing fails. */
function group<Name extends keyof typeof cases>(name: Name, check: (one: (typeof cases)[Name][number]) => void) {
    ran.push(name);
    describe(name, () => {
        for (const one of cases[name]) it(one.name, () => check(one));
    });
}

/** Holds each source that `expect` names to what is expected of it. */
const eachSource = (got: object, expected: Record<string, unknown>) => {
    for (const [source, value] of Object.entries(expected)) {
        expect((got as Record<string, unknown>)[source], source).toEqual(value);
    }
};

group('parseList', ({ answer, expect: expected }) => {
    const list = parseList(answer);
    if (expected === null) return expect(list).toBeNull();
    expect(list).not.toBeNull();
    eachSource(list!, expected);
});
group('levelsOn', (one) => expect(levelsOn(one.days, one.date, Date.parse(one.now))).toEqual(one.expect));
group('dayDate', (one) => expect(dayDate(one.ahead, Date.parse(one.now))).toBe(one.expect));
group('coversDay', (one) => {
    expect(one.dates.map((day) => coversDay(one.warning, day, Date.parse(one.now)))).toEqual(one.expect);
});
group('endingOn', (one) => {
    const ends = one.expect.map((end) => (end === null ? null : Date.parse(end)));
    expect(one.dates.map((day) => endingOn(one.warning, day))).toEqual(ends);
});
group('warningsOn', (one) => {
    expect(warningsOn(one.warnings, one.date, Date.parse(one.now)).map(({ id }) => id)).toEqual(one.expect);
});
group('laterWarnings', (one) => {
    expect(laterWarnings(one.warnings, Date.parse(one.now)).map(({ id }) => id)).toEqual(one.expect);
});
group('tellsNone', (one) => expect(one.dates.map((day) => tellsNone(one.source, day))).toEqual(one.expect));
group('running', (one) => {
    expect(running(one.warnings, one.list, one.doubtful, Date.parse(one.now))).toEqual(one.expect);
});
group('holds', (one) => {
    expect(holds(parseList(one.answer)!, one.source, Date.parse(one.now), one.failed)).toBe(one.expect);
});
group('parseShapes', (one) => expect(parseShapes(one.answer)).toEqual(one.expect === 'read' ? one.answer : null));
group('parseTexts', (one) => expect(parseTexts(one.answer, Date.parse(one.now))).toEqual(one.expect));
group('warningOn', (one) => {
    expect(warningOn(one.texts, one.region, one.date, Date.parse(one.now)) !== undefined).toBe(one.expect);
});
group('varsomRegion', (one) => expect(varsomRegion(one.language, one.region, one.date)).toBe(one.expect));
group('regionAt', (one) => expect(regionAt(one.shapes, ...one.at)?.id ?? null).toBe(one.expect));
group('counts', (one) => expect(one.levels.map((level) => counts(one.kind, level))).toEqual(one.expect));
group('warnedAt', (one) => eachSource(warnedAt(one.shown, ...one.at, Date.parse(one.now)), one.expect));
group('crosses', (one) => expect(crosses({ geometry: one.area }, one.lines)).toBe(one.expect));
group('warnedAlong', (one) => eachSource(warnedAlong(one.shown, one.lines, Date.parse(one.now)), one.expect));
group('weatherTitle', (one) => expect(weatherTitle(t, one.warning)).toBe(one.expect));
group('eventName', (one) => expect(eventName(t, one.event)).toBe(one.expect));
group('weatherPeriod', (one) => {
    expect(weatherPeriod({ t, date }, one.warning, Date.parse(one.now))).toBe(one.expect);
});
group('weatherArea', (one) => expect(weatherArea(one.warning, one.language) ?? null).toEqual(one.expect));

// A group added to the file and not run above would hold the app to more than the web.
it('runs every group of the file', () => {
    const groups = Object.keys(cases).filter((name) => name !== 'about' && name !== 'how');
    expect(groups.sort()).toEqual(ran.sort());
});
