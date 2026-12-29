// The words and numbers of the map screen that are not a translated sentence: the numbers of the bar, the finish dialog
// and the review (R36: time, distance, ascent, height, the height profile's samples), the name a person types for a trip (R37),
// a walk's date name, the finder's search and the menu button's badge, written as `docs/map-screen.md` says.
import type { I18n } from '../i18n';
import type { TripRecord } from './types';

// ---------------------------------------------------------------------------------------------------------------------
// R36: the numbers of the bar, the finish dialog and the review. The units are symbols (`km`, `m`), not words, so
// they are not texts of a language file; what the language changes is the decimal separator, which `number` writes.

/** The no-break space between a number and its unit: the number never ends a line without it. */
const NBSP = '\u00a0';
/** What stands where a number is unknown (an en dash). */
const NONE = '–';

/** The running time as `hh:mm:ss`: whole seconds floored, hours at least two digits, no locale, never negative. */
export function runningTimeText(elapsedMs: number): string {
    const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

/** The distance while recording, in the finish dialog and in a review: kilometres with two decimals, also under a kilometre. */
export function distanceKmText(metres: number, number: I18n['number']): string {
    const fixed = { minimumFractionDigits: 2, maximumFractionDigits: 2 };
    return `${number(Math.max(0, metres) / 1000, fixed)}${NBSP}km`;
}

/** The distance in a list (the finder's rows): kilometres with at most one decimal, a trailing zero dropped. */
export function listDistanceText(metres: number, number: I18n['number']): string {
    return `${number(Math.max(0, metres) / 1000, { minimumFractionDigits: 0, maximumFractionDigits: 1 })}${NBSP}km`;
}

/**
 * How far it is to somewhere, while one walks (R27): whole metres under 100, tens of them under a kilometre, and from there
 * kilometres with one decimal. Steps no finer than one can walk by, so that the number does not flicker.
 */
export function wayText(metres: number, number: I18n['number']): string {
    const step = metres < 100 ? 1 : 10;
    const said = wholeMetres(Math.max(0, metres) / step) * step;
    if (said < 1000) return `${number(said)}${NBSP}m`;
    return `${number(metres / 1000, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}${NBSP}km`;
}

/** Whole metres, rounded half up (3.5 is 4, -0.5 is 0), and never minus zero. */
export function wholeMetres(metres: number): number {
    return Math.floor(metres + 0.5) + 0;
}

/** An ascent or a height: whole metres, a no-break space and `m`, or an en dash for none (`null`, or not a number). */
export function metresText(metres: number | null, number: I18n['number']): string {
    if (metres === null || !Number.isFinite(metres)) return NONE;
    return `${number(wholeMetres(metres))}${NBSP}m`;
}

/** The four numbers of a walk, for the bar, its sheet and the finish dialog, written in the page's language (R36). */
export function numbersText(
    numbers: { timeMs: number; distanceM: number; ascentM: number | null; heightM: number | null },
    number: I18n['number'],
): { time: string; distance: string; ascent: string; height: string } {
    return {
        time: runningTimeText(numbers.timeMs),
        distance: distanceKmText(numbers.distanceM, number),
        ascent: metresText(numbers.ascentM, number),
        height: metresText(numbers.heightM, number),
    };
}

/** The longest name a trip may have: the server's limit (`api.error.invalid` above it). */
export const TRIP_NAME_MAX = 120;

/**
 * What the person typed as a trip's name, made fit for the server (R37): control characters (a pasted line break) and lone
 * UTF-16 surrogates become a space,
 * the ends are trimmed, and it is cut to 120 characters as the server counts them (a character, not a UTF-16 unit). The server
 * refuses a name with a control character with a `4xx` of the very request that ends the trip, which would mark the whole walk
 * as refused, so the device never sends one. Empty when nothing is left: no name is sent and the server names the trip.
 */
export function tidyName(typed: string): string {
    // Lone surrogates (half of an emoji, cut or pasted badly) are not text and cannot be written as JSON: a space as well. In
    // `u` mode a pair is one astral character and is not matched by the range, only a lone half is. (`toWellFormed` would give
    // U+FFFD, which is a character the person did not type.)
    const whole = typed.replace(/[\p{Cc}\ud800-\udfff]+/gu, ' ').trim();
    return Array.from(whole).slice(0, TRIP_NAME_MAX).join('').trim();
}

/** A text as a file name's own part: what a file name cannot hold becomes a gap, and gaps become single hyphens. */
export function fileSafe(text: string): string {
    return text
        .replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ')
        .trim()
        .replace(/\s+/g, '-');
}

/** The most samples the height profile is drawn from. */
const PROFILE_MAX_SAMPLES = 300;

/**
 * The heights the profile is drawn from: all of them up to 300, else 300 of them, the `k`-th (0 to 299) being sample number
 * `round(k * (n - 1) / 299)`, so the first and the last are always in. Whole-number arithmetic, half up: 299 is odd, so no
 * `k` lands exactly on a half. The cases are `crates/turlink-core/tests/cases/ascent.json`, "profile".
 */
export function profileSamples<T>(heights: readonly T[]): T[] {
    const n = heights.length;
    if (n <= PROFILE_MAX_SAMPLES) return heights.slice();
    const last = PROFILE_MAX_SAMPLES - 1;
    return Array.from(
        { length: PROFILE_MAX_SAMPLES },
        (_, k) => heights[Math.floor((2 * k * (n - 1) + last) / (2 * last))]!,
    );
}

/** What the profile's place shows: "Waiting for elevation" until two samples have a height, then the samples to draw. */
export type ProfileState = { state: 'waiting' } | { state: 'drawn'; samples: number[] };

export function profileState(heights: readonly number[]): ProfileState {
    return heights.length < 2 ? { state: 'waiting' } : { state: 'drawn', samples: profileSamples(heights) };
}

/**
 * A guest's walk has no name from the server, so it is named by its day as the server would name it: `18. des.` in Bokmål,
 * `18 Dec` in English (`trip.name.day_month` and `trip.name.months`, the server's own texts), in the walk's own time zone.
 */
export function dateName(startedAtMs: number, utcOffsetS: number, t: I18n['t']): string {
    const day = new Date(startedAtMs + utcOffsetS * 1000);
    const month = t('trip.name.months').split('|')[day.getUTCMonth()] ?? '';
    return t('trip.name.day_month', { day: day.getUTCDate(), month });
}

/**
 * Letters that Unicode does not decompose into a base letter and an accent, and what the search takes
 * them for (R39: `ø` finds `o`).
 */
const PLAIN_LETTERS: Record<string, string> = { ø: 'o', æ: 'ae', œ: 'oe', ß: 'ss', đ: 'd', ł: 'l' };

/**
 * A text as the finder's search reads it: decomposed, accents removed, lower-cased, the few undecomposable letters made plain.
 */
function searchable(text: string): string {
    return text
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/[øæœßđł]/g, (letter) => PLAIN_LETTERS[letter]!);
}

/**
 * Whether a row matches what was typed in the finder (R39): the search is split on spaces and a row stays when EVERY word is in
 * it, so `askjem 3` finds "Askjem, 3 km" and `ørn` finds "Ørnåsen". An empty search matches every row.
 */
export function matchesSearch(query: string, row: string): boolean {
    const words = searchable(query).split(/\s+/).filter(Boolean);
    const text = searchable(row);
    return words.every((word) => text.includes(word));
}

/** The badge's text: none at zero, the number up to nine, "9+" above (the contract's choice). */
export function badgeText(count: number): string | null {
    if (count <= 0) return null;
    return count > 9 ? '9+' : String(count);
}

/** The file's day, which stays the ISO date whatever the page's language is: a file name is not read aloud. */
export const isoDay = (trip: Pick<TripRecord, 'startedAtMs' | 'utcOffsetS'>) =>
    new Date(trip.startedAtMs + trip.utcOffsetS * 1000).toISOString().slice(0, 10);
