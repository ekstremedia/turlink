// What `GET /api/weather` answers (`docs/app-api.md`, "Weather") and how a kept answer is read. Keys are short, and A KEY
// WITH NO VALUE IS ABSENT: nothing here makes a missing number a 0. An answer can be kept for hours, also over midnight, so
// which of its hours is the current one is found by the clock, every time.
import type { I18n } from '../i18n';
import type { WeatherPlace } from './place';
import type { Rain } from './rain';

/** The weather from one moment on. */
export interface Hour {
    time: string;
    sym?: string;
    t?: number;
    feels?: number;
    rain?: number;
    chance?: number;
    wind?: number;
    gust?: number;
    /** Where the wind comes from, degrees clockwise from north. */
    dir?: number;
    /** The hours that `sym`, `rain` and `chance` cover, when it is not one. */
    span?: number;
}

export interface Day {
    date: string;
    partial: boolean;
    sym?: string;
    tmin?: number;
    tmax?: number;
    rain?: number;
    chance?: number;
    wind?: number;
    gust?: number;
}

export interface Answer {
    place?: { name: string; name_en: string };
    height?: number;
    updated: string;
    fetched: string;
    expires: string;
    stale: boolean;
    now: Hour;
    hours: Hour[];
    days: Day[];
    sun: { date: string; state: 'rises_and_sets' | 'midnight_sun' | 'polar_night'; rise?: string; set?: string };
    /**
     * The path of each symbol's icon, by its code. The web and the apps draw their own (`symbol.ts` here); the key stays for
     * a client that would rather ask for the files.
     */
    icons: Record<string, string>;
}

/** An answer as the screen holds it. */
export interface Shown {
    answer: Answer;
    /** No newer forecast was to be had: the screen says when this one was fetched. */
    old: boolean;
    /**
     * The answer's own cell, only while it may be told: used by both links to Yr. Absent while a hidden zone or
     * a change of the zones holds it (`client.ts`).
     */
    cell?: WeatherPlace;
    /** The radar's next two hours for the same cell, `null` where they are not to be had. Absent while not yet known. */
    rain?: Rain | null;
}

/** How long after it expired a forecast is still shown. */
export const KEPT_AFTER_MS = 6 * 60 * 60 * 1000;

/** The time zone of every time the weather says: the answer's days and sun are Norway's. */
export const OSLO = 'Europe/Oslo';

/** The body as an answer, or `null` when it is not one. */
export function parseAnswer(body: unknown): Answer | null {
    const answer = body as Partial<Answer> | null;
    const whole =
        typeof answer?.now?.time === 'string' &&
        Array.isArray(answer.hours) &&
        Array.isArray(answer.days) &&
        !Number.isNaN(Date.parse(answer.expires ?? '')) &&
        !Number.isNaN(Date.parse(answer.fetched ?? '')) &&
        typeof answer.icons === 'object';
    return whole ? (answer as Answer) : null;
}

/** The hour the clock is in: the last of `now` and `hours` that has begun. */
export function currentHour(answer: Answer, now: number): Hour {
    let current = answer.now;
    for (const hour of answer.hours) {
        if (Date.parse(hour.time) > now) break;
        current = hour;
    }
    return current;
}

/** When the next hour of the answer begins, or `Infinity` when it has none left. */
export function nextHourAt(answer: Answer, now: number): number {
    for (const { time } of [answer.now, ...answer.hours]) {
        if (Date.parse(time) > now) return Date.parse(time);
    }
    return Infinity;
}

/**
 * MET's symbol code in words, or `null` for a code we have none for. The code is made of parts (`lightrainshowers`,
 * `andthunder`, `_night`), so there is one text for each kind of weather and one for thunder, not one for each code.
 */
export function symbolWords(i18n: Pick<I18n, 't' | 'has'>, symbol: string | undefined): string | null {
    if (!symbol) return null;
    // MET writes two of its codes with an `s` too many.
    const code = symbol.replace(/_(day|night|polartwilight)$/, '').replace(/^lightss/, 'lights');
    const dry = code.replace(/andthunder$/, '');
    if (!i18n.has(`weather.sym.${dry}`)) return null;
    const words = i18n.t(`weather.sym.${dry}`);
    return dry === code ? words : i18n.t('weather.sym.thunder', { weather: words });
}
