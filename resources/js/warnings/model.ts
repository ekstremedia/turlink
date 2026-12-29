// What our server answers about the warnings (`docs/app-api.md`, "Warnings"), read, and the days they are for.
//
// What is never read as "nothing is warned": a source that is `unavailable`, an avalanche day or region that is missing, and
// an answer that is not the shape of the contract. A warning past its `to` is dropped here too, for an answer that was kept.
// Each source is read by itself: one that cannot be takes nothing from the others. MET's `weather` warnings are a source only
// where the site has them on: an answer that does not name it says nothing of them, and `null` is that.

import type { I18n } from '../i18n';

/** The sources' days are Norway's. */
export const OSLO = 'Europe/Oslo';

export type SourceState = 'ok' | 'old' | 'unavailable';

/** A source of NVE's whose warnings name areas of their own, not fixed regions. */
export type Hazard = 'flood' | 'landslide';
/** A source of NVE's, each drawn on the map by a layer of its own. */
export type Layer = 'avalanche' | Hazard;
/** MET's weather warnings are said in words and never drawn. */
export type Source = Layer | 'weather';
export const LAYERS: readonly Layer[] = ['avalanche', 'flood', 'landslide'];
/** Every source, in the order they are listed. */
export const SOURCES: readonly Source[] = [...LAYERS, 'weather'];
export const HAZARDS: readonly Hazard[] = ['flood', 'landslide'];

/** One day's levels by region number: 1 to 5, or 0 for not assessed. A region that is not there is unknown. */
export interface ForecastDay {
    date: string;
    from: string;
    to: string;
    levels: Readonly<Record<string, number>>;
}

/** One flood or landslide warning in brief: level 2 to 4. */
export interface AreaWarning {
    id: number;
    level: number;
    from: string;
    to: string;
    /** Where it is, in NVE's Norwegian words; may be empty. */
    area: string;
}

/** One of MET's warnings in brief. */
export interface WeatherWarning {
    id: string;
    /** MET's code, such as `forestFire`, or one nobody here knows; may be empty. */
    event: string;
    /** 2 yellow, 3 orange, 4 red; 0 for a colour nobody here knows. */
    level: number;
    /** When what is warned of is expected to begin; absent when MET does not say. */
    from?: string;
    /** Until when it holds; absent when MET does not say, and then it holds. */
    to?: string;
    /** Set on the device, never answered: the last date one with no `to` counts, in a list that is not current. */
    lapses?: string;
    /** Where it is, in MET's Norwegian words and in its English ones; may be empty. */
    area: string;
    area_en?: string;
}

interface SourceList {
    state: SourceState;
    fetched?: string;
    /** The hash in the address of the source's shapes; absent when there are none to be had. */
    shapes?: string;
}

export interface WarningList {
    avalanche: SourceList & { days: ForecastDay[] };
    flood: SourceList & { warnings: AreaWarning[] };
    landslide: SourceList & { warnings: AreaWarning[] };
    /** `null` where the answer does not name it: MET's warnings are not part of the site. */
    weather: (SourceList & { warnings: WeatherWarning[] }) | null;
}

/** An area by the id of what it is of: a region's or a warning's number, or the text of one of MET's. */
export interface Outline {
    type: 'Feature';
    id: number | string;
    geometry: { type: 'MultiPolygon'; coordinates: Array<Array<Array<[number, number]>>> };
}

export interface Outlines {
    type: 'FeatureCollection';
    features: Outline[];
}

export interface Region extends Outline {
    id: number;
    properties: { name: string; type: string };
}

export interface Shapes {
    type: 'FeatureCollection';
    features: Region[];
}

/** A warning as NVE sends it, every field under NVE's names, its times in UTC. */
export interface NveWarning {
    RegionId: number;
    RegionName: string;
    DangerLevel: string;
    ValidFrom: string;
    ValidTo: string;
    [field: string]: unknown;
}

/** A flood or landslide warning as NVE sends it, every field under NVE's names, its times in UTC. */
export interface NveAreaWarning {
    Id: string;
    ActivityLevel: string;
    ValidFrom: string;
    ValidTo: string;
    [field: string]: unknown;
}

/** A whole warning of MET's (`docs/app-api.md`, "Warnings"), its texts in the language asked for. */
export interface WeatherText {
    id: string;
    event?: string;
    level: number;
    from?: string;
    to?: string;
    ending?: string;
    area?: string;
    title?: string;
    name?: string;
    description?: string;
    instruction?: string;
    consequences?: string;
    response?: string;
    seriousness?: string;
    trigger_level?: string;
    incident?: string;
    certainty?: string;
    altitude?: number;
    ceiling?: number;
    web?: string;
}

export interface Texts<Warning = NveWarning> {
    state: SourceState;
    fetched?: string;
    warnings: Warning[];
}

const STATES: ReadonlyArray<unknown> = ['ok', 'old', 'unavailable'];
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';

type SourceAnswer = Record<string, unknown> & { state: SourceState };

/** What every source says of itself, or `null` where the answer says nothing that can be read of it. */
function sourceOf(sources: Record<string, unknown>, name: Source): SourceAnswer | null {
    const source = sources[name];
    return record(source) && STATES.includes(source.state) ? (source as SourceAnswer) : null;
}

const head = (source: SourceAnswer) => ({
    state: source.state,
    fetched: typeof source.fetched === 'string' ? source.fetched : undefined,
    shapes: typeof source.shapes === 'string' && /^[0-9a-f]+$/.test(source.shapes) ? source.shapes : undefined,
});

function avalancheList(source: SourceAnswer | null, days: unknown): WarningList['avalanche'] | null {
    if (!source) return null;
    if (source.state === 'unavailable') return { state: 'unavailable', days: [] };
    if (!Array.isArray(days) || !days.every((day) => record(day) && typeof day.date === 'string' && record(day.levels)))
        return null;
    return { ...head(source), days: days as ForecastDay[] };
}

const moment = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const areaWarning = (one: unknown) =>
    record(one) &&
    Number.isInteger(one.id) &&
    [2, 3, 4].includes(one.level as number) &&
    moment(one.from) &&
    moment(one.to);

/** One warning that cannot be read is a list that cannot be: never one warning fewer. */
function areaList(source: SourceAnswer | null, warnings: unknown): WarningList['flood'] | null {
    if (!source) return null;
    if (source.state === 'unavailable') return { state: 'unavailable', warnings: [] };
    if (!Array.isArray(warnings) || !warnings.every(areaWarning)) return null;
    return {
        ...head(source),
        warnings: (warnings as AreaWarning[]).map((one) => ({
            ...one,
            area: typeof one.area === 'string' ? one.area : '',
        })),
    };
}

/** When a warning stops holding; one that does not say holds. */
export const endOf = (warning: { to?: string }) => (warning.to ? Date.parse(warning.to) : Infinity);

const may = (value: unknown) => value === undefined || moment(value);
const weatherWarning = (one: unknown) =>
    record(one) && typeof one.id === 'string' && !!one.id && may(one.from) && may(one.to);
const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** As a hazard's, one warning that cannot be read is a list that cannot be. An event or a level nobody here knows can. */
function weatherList(sources: Record<string, unknown>, warnings: unknown): WarningList['weather'] {
    if (sources.weather === undefined) return null;
    const source = sourceOf(sources, 'weather');
    const readable = source && source.state !== 'unavailable' && Array.isArray(warnings);
    if (!readable || !warnings.every(weatherWarning)) return { state: 'unavailable', warnings: [] };
    return {
        ...head(source),
        warnings: (warnings as Array<Record<string, unknown>>).map((one): WeatherWarning => ({
            ...(one as unknown as WeatherWarning),
            event: text(one.event),
            level: [2, 3, 4].includes(one.level as number) ? (one.level as number) : 0,
            area: text(one.area),
            area_en: text(one.area_en) || undefined,
        })),
    };
}

/** `GET /api/warnings`, or `null` for an answer none of whose sources can be read. */
export function parseList(answer: unknown): WarningList | null {
    if (!record(answer) || !record(answer.sources)) return null;
    const { sources } = answer;
    const avalanche = avalancheList(sourceOf(sources, 'avalanche'), answer.avalanche);
    const flood = areaList(sourceOf(sources, 'flood'), answer.flood);
    const landslide = areaList(sourceOf(sources, 'landslide'), answer.landslide);
    if (!avalanche && !flood && !landslide && !sourceOf(sources, 'weather')) return null;
    return {
        avalanche: avalanche ?? { state: 'unavailable', days: [] },
        flood: flood ?? { state: 'unavailable', warnings: [] },
        landslide: landslide ?? { state: 'unavailable', warnings: [] },
        weather: weatherList(sources, answer.weather),
    };
}

/** The regions' shapes, or `null` for an answer that holds none. */
export function parseShapes(answer: unknown): Shapes | null {
    if (!record(answer) || !Array.isArray(answer.features) || !answer.features.length) return null;
    return answer as unknown as Shapes;
}

/** The outlines of one hazard's warnings, or `null` for an answer that holds none. */
export const parseOutlines = (answer: unknown): Outlines | null => parseShapes(answer);

/** When one of NVE's whole warnings stops holding: one that does not say has stopped. */
const validTo = (warning: unknown) => Date.parse((warning as { ValidTo: string }).ValidTo);

/**
 * `GET /api/warnings/texts/{source}/{lang}`: the warnings that have not run out, or `unavailable`. `end` is when one stops,
 * NVE's `ValidTo` unless said.
 */
export function parseTexts<Warning = NveWarning>(
    answer: unknown,
    now: number,
    end: (warning: Warning) => number = validTo,
): Texts<Warning> {
    if (record(answer) && (answer.state === 'ok' || answer.state === 'old') && Array.isArray(answer.warnings)) {
        const warnings = (answer.warnings as Warning[]).filter((warning) => end(warning) >= now);
        if (warnings.length)
            return {
                state: answer.state,
                fetched: typeof answer.fetched === 'string' ? answer.fetched : undefined,
                warnings,
            };
    }
    return { state: 'unavailable', warnings: [] };
}

const osloDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: OSLO,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

/** The date in Norway at `moment`, `yyyy-mm-dd`. */
const osloDate = (moment: number) => osloDay.format(moment);

/** The date `ahead` days after the one Norway has now. Counted in dates, not hours, so a change of the clocks moves nothing. */
export function dayDate(ahead: number, now: number): string {
    const [year, month, day] = osloDate(now).split('-').map(Number) as [number, number, number];
    return new Date(Date.UTC(year, month - 1, day + ahead)).toISOString().slice(0, 10);
}

/** The days of the list that have not run out. */
export const holding = (days: readonly ForecastDay[], now: number) => days.filter((day) => Date.parse(day.to) >= now);

/**
 * The warnings of a list that have not run out at `now`. A weather warning with no end has none while its list is
 * current. In a list that is `doubtful` (old, or not to be had again) nothing would ever call it off: it counts up to the
 * third date from the one the list was read on, as far as a list is ever asked about (`tellsNone`), and no further.
 */
export function running<Warning extends { to?: string }>(
    warnings: readonly Warning[],
    { fetched }: { fetched?: string },
    doubtful: boolean,
    now: number,
): Array<Warning & { lapses?: string }> {
    const last = fetched ? dayDate(2, Date.parse(fetched)) : '';
    return warnings.flatMap((warning) => {
        if (warning.to || !doubtful) return endOf(warning) >= now ? [warning] : [];
        return dayDate(0, now) <= last ? [{ ...warning, lapses: last }] : [];
    });
}

/**
 * Whether the list has anything of `source` that still holds at `now`. `failed` is that no newer list can be had, which
 * makes an `ok` one doubtful too.
 */
export function holds(list: WarningList, source: Source, now: number, failed = false): boolean {
    if (source === 'avalanche') return holding(list.avalanche.days, now).length > 0;
    const of = list[source];
    return !!of && running<{ to?: string }>(of.warnings, of, failed || of.state !== 'ok', now).length > 0;
}

/** The levels of `date`, or `null` where the list has none that still holds: every region is then unknown. */
export function levelsOn(days: readonly ForecastDay[], date: string, now: number): ForecastDay['levels'] | null {
    return holding(days, now).find((day) => day.date === date)?.levels ?? null;
}

/** The warning of one region for one day of Norway's that still holds at `now`, or `undefined`. */
export function warningOn(texts: Texts, region: number, date: string, now: number): NveWarning | undefined {
    return texts.warnings.find(
        (warning) =>
            warning.RegionId === region &&
            Date.parse(warning.ValidTo) >= now &&
            osloDate(Date.parse(warning.ValidFrom)) === date,
    );
}

/**
 * Whether a flood, landslide or weather warning is one of `date`, a day of Norway's: it has not run out, and it holds for
 * some part of that date. One of 07:00 to 06:59 is the next day's too, for its morning: too much is safer than too little.
 * A weather warning that names no beginning or no end has none, though one that `lapses` counts no date after that.
 */
export function coversDay(
    warning: { from?: string; to?: string; lapses?: string },
    date: string,
    now: number,
): boolean {
    const to = endOf(warning);
    if (to < now || (warning.from && date < osloDate(Date.parse(warning.from)))) return false;
    if (warning.lapses && date > warning.lapses) return false;
    return to === Infinity || date <= osloDate(to);
}

/**
 * When a warning from an earlier day ends on `date`, its last, or `null`. That day may have it for the morning alone, and
 * what says it of that day says until when (`untilText`).
 */
export function endingOn(warning: { from: string; to: string }, date: string): number | null {
    const to = Date.parse(warning.to);
    return osloDate(to) === date && osloDate(Date.parse(warning.from)) < date ? to : null;
}

/** "until 06:59" of a warning that ends on `date` and began before it, or `null`. */
export function untilText(
    { t, date: format }: Pick<I18n, 't' | 'date'>,
    warning: { from: string; to: string },
    date: string,
): string | null {
    const end = endingOn(warning, date);
    if (end === null) return null;
    const time = format(end, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: OSLO });
    return t('warnings.until', { time });
}

/**
 * Whether "no warning for `date`" may be said of a flood or landslide list: it is current, and the day is at most two
 * after the one it was read on, which is as far as NVE is asked. Else it cannot be told, which is never the same.
 */
export const tellsNone = (source: { state: SourceState; fetched?: string }, date: string): boolean =>
    source.state === 'ok' && !!source.fetched && date <= dayDate(2, Date.parse(source.fetched));

/** The warnings of one day, the most serious first, and one of a colour nobody here knows last. */
export const warningsOn = <Warning extends { id: number | string; level: number; from?: string; to?: string }>(
    warnings: readonly Warning[],
    date: string,
    now: number,
): Warning[] =>
    warnings
        .filter((one) => coversDay(one, date, now))
        .sort((a, b) => b.level - a.level || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/** The warnings that begin after the last of the three days, which no day of the row would show. */
export const laterWarnings = (warnings: readonly WeatherWarning[], now: number): WeatherWarning[] =>
    warnings.filter((one) => endOf(one) >= now && !!one.from && osloDate(Date.parse(one.from)) > dayDate(2, now));

/** Varsom's page of the flood and landslide warnings of one day. */
const varsomHazard = (date: string) => `https://www.varsom.no/flom-og-jordskred/varsling/?date=${date}`;

/** A flood or landslide level as NVE colours it. Written out, so that the key check sees every text used. */
export const hazardLevel = (t: (key: string) => string, level: number) =>
    [t('warnings.hazard_level.2'), t('warnings.hazard_level.3'), t('warnings.hazard_level.4')][level - 2] ??
    t('warnings.unknown');

/** A flood or landslide warning in a row's words: the hazard, the level as a number (the map's) and its name. */
export const hazardTitle = (
    t: (key: string, values?: Record<string, string | number>) => string,
    hazard: Hazard,
    level: number,
) => {
    const values = { level, name: hazardLevel(t, level) };
    return hazard === 'flood' ? t('warnings.flood.here', values) : t('warnings.landslide.here', values);
};

/** What MET's event is called. One nobody here knows is a weather warning all the same. */
export function eventName(t: (key: string) => string, event: string | undefined): string {
    const names = new Map([
        ['wind', t('warnings.event.wind')],
        ['gale', t('warnings.event.gale')],
        ['rain', t('warnings.event.rain')],
        ['snow', t('warnings.event.snow')],
        ['ice', t('warnings.event.ice')],
        ['rainFlood', t('warnings.event.rain_flood')],
        ['blowingSnow', t('warnings.event.blowing_snow')],
        ['stormSurge', t('warnings.event.storm_surge')],
        ['polarLow', t('warnings.event.polar_low')],
        ['forestFire', t('warnings.event.forest_fire')],
        ['icing', t('warnings.event.icing')],
        ['lightning', t('warnings.event.lightning')],
    ]);
    return names.get(event ?? '') ?? t('warnings.weather.one');
}

/** A weather warning in a row's words: what it is of, and its level as a number and its name, or that it is unknown. */
export const weatherTitle = (
    t: (key: string, values?: Record<string, string | number>) => string,
    { event, level }: { event?: string; level: number },
) =>
    level
        ? t('warnings.weather.here', { event: eventName(t, event), level, name: hazardLevel(t, level) })
        : t('warnings.weather.unknown_level', { event: eventName(t, event) });

/**
 * "from Sat 07:00 until Sun 20:00" of a weather warning: its beginning only while it is to come, and its end, or that
 * none is given. A weekday alone says which date only for the three days of the day row: a time beyond them has its date
 * too, so that next week is not read as this one.
 */
export function weatherPeriod(
    { t, date }: Pick<I18n, 't' | 'date'>,
    { from, to }: { from?: string; to?: string },
    now: number,
): string {
    const time = (value: string) =>
        date(value, {
            weekday: 'short',
            ...(osloDate(Date.parse(value)) > dayDate(2, now) && { day: 'numeric', month: 'short' }),
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
            timeZone: OSLO,
        });
    return [
        from && Date.parse(from) > now && t('warnings.weather.from', { time: time(from) }),
        to ? t('warnings.weather.until', { time: time(to) }) : t('warnings.weather.no_end'),
    ]
        .filter(Boolean)
        .join(' ');
}

/** Where a weather warning is, in MET's words of the page's language where it has them, and which language that is. */
export function weatherArea(
    { area, area_en }: { area: string; area_en?: string },
    language: 'nb' | 'en',
): { text: string; lang: 'nb' | 'en' } | undefined {
    if (language === 'en' && area_en) return { text: area_en, lang: 'en' };
    return area ? { text: area, lang: 'nb' } : undefined;
}

/** MET's page about its warnings, as its own answer names it. */
export const MET_WARNINGS = 'https://www.met.no/vaer-og-klima/ekstremvaervarsler-og-andre-farevarsler';

/** Varsom's page of one region on one day, in Norwegian or English. */
export function varsomRegion(language: 'nb' | 'en', name: string, date: string): string {
    const base = language === 'nb' ? 'snoskred/varsling/varsel' : 'en/snow/forecast/warning';
    return `https://www.varsom.no/${base}/${encodeURIComponent(name)}/${date}`;
}

/** Varsom's front page of the avalanche warnings. */
const varsomFront = (language: 'nb' | 'en') =>
    language === 'nb' ? 'https://www.varsom.no/snoskred/varsling/' : 'https://www.varsom.no/en/snow/forecast/';

/** A level in words, `null` for unknown. Written out, so that the key check sees every text used. */
export const levelName = (t: (key: string) => string, level: number | null) =>
    level === null
        ? t('warnings.unknown')
        : [
              t('warnings.level.0'),
              t('warnings.level.1'),
              t('warnings.level.2'),
              t('warnings.level.3'),
              t('warnings.level.4'),
              t('warnings.level.5'),
          ][level]!;

/** NVE and MET have two languages: Norwegian for Bokmål and Nynorsk, English for English and Spanish. */
export const nveLanguage = (locale: string): 'nb' | 'en' => (locale === 'nb' || locale === 'nn' ? 'nb' : 'en');

/** One warning or region by its id. */
export interface Item {
    source: Source;
    id: number | string;
}

/** What the sheet shows: every warning, the ones at a pressed place, or one whole. */
export type SheetView = { kind: 'list' } | { kind: 'here'; items: Item[] } | ({ kind: 'one' } & Item);

/** Said where a source cannot be had. Written out, as the other texts by source, so that the key check sees each. */
export const unavailableText = (t: (key: string) => string, source: Source) =>
    source === 'avalanche'
        ? t('warnings.note.unavailable')
        : source === 'flood'
          ? t('warnings.flood.unavailable')
          : source === 'landslide'
            ? t('warnings.landslide.unavailable')
            : t('warnings.weather.unavailable');

/** Said where what is shown of a source is old, with its time. */
export const oldText = (t: (key: string, values?: Record<string, string>) => string, source: Source, time: string) =>
    source === 'avalanche'
        ? t('warnings.note.old', { time })
        : source === 'flood'
          ? t('warnings.flood.old', { time })
          : source === 'landslide'
            ? t('warnings.landslide.old', { time })
            : t('warnings.weather.old', { time });

/** The source's own page of its warnings, of one day where it has a page for each. */
export const sourcePage = (source: Source, language: 'nb' | 'en', date: string) =>
    source === 'avalanche' ? varsomFront(language) : source === 'weather' ? MET_WARNINGS : varsomHazard(date);

/** What a link to `sourcePage` says. */
export const siteName = (source: Source) => (source === 'weather' ? 'met.no' : 'Varsom.no');
