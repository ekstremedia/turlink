// What the opened warning reads of NVE's fields, and how it lists those that have no place of their own, so that nothing
// NVE sends is left out (`WarningSheet.vue`, `WarningArea.vue`).
import type { I18n } from '../i18n';
import { OSLO } from './model';

export type Fields = Record<string, unknown>;

/** A text of NVE's, or `null` for none. */
export const words = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
/** A list of NVE's, empty where there is none. */
export const list = (value: unknown) => (Array.isArray(value) ? (value as Fields[]) : []);
/** The names in a list of NVE's, in one line. */
export const names = (value: unknown) =>
    list(value)
        .map((one) => words(one.Name))
        .filter(Boolean)
        .join(', ');

/** Small words that only the one language has, and that hardly a sentence of it does without. */
const NORWEGIAN = /\b(?:og|er|av|det|som|ikke|til|med|en|et|kan|har)\b/gi;
const ENGLISH = /\b(?:the|and|of|is|are|to|in|with|be|a|on|can|may)\b/gi;
/**
 * The language of a text in NVE's answer in `language`: some of the texts in its English one are Norwegian, and a screen reader
 * has to be told which.
 */
export function languageOf(text: string, language: 'nb' | 'en'): 'nb' | 'en' {
    const count = (some: RegExp) => text.match(some)?.length ?? 0;
    return count(NORWEGIAN) > count(ENGLISH) ? 'nb' : language;
}

/** A moment that NVE or MET names, as the weekday, the day and the time in Norway; `null` for anything that is not a time. */
export const stampWith =
    (date: I18n['date']) =>
    (value: unknown): string | null =>
        typeof value === 'string' && Number.isFinite(Date.parse(value))
            ? date(value, {
                  weekday: 'short',
                  day: 'numeric',
                  month: 'short',
                  hour: '2-digit',
                  minute: '2-digit',
                  hourCycle: 'h23',
                  timeZone: OSLO,
              })
            : null;

/** `ours` is a value in the page's own words, and not as NVE has it. */
export type Row = [field: string, label: string, value: unknown, ours?: boolean];
/** The fields of `of` that are not among the `placed`, named by `where` they stand. */
export const unplaced = (of: unknown, placed: ReadonlySet<string>, where: string): Row[] =>
    Object.entries((of ?? {}) as Fields)
        .filter(([field]) => !placed.has(field))
        .map(([field, value]) => [`${where} ${field}`, `${where}: ${field}`, value]);
/** The same for each of a list. */
export const each = (of: unknown, placed: ReadonlySet<string>, where: string): Row[] =>
    list(of).flatMap((one, at) => unplaced(one, placed, `${where} ${at + 1}`));

/** The fields of a warning that have neither a place above (`placed`) nor a label of ours (`known`), under NVE's own names. */
export const rest = (all: Fields, placed: ReadonlySet<string>, known: readonly Row[]): Row[] => {
    const told = new Set([...placed, ...known.map(([field]) => field)]);
    return Object.entries(all)
        .filter(([field]) => !told.has(field))
        .map(([field, value]) => [field, field, value]);
};

/** The rows that have something in them, their values in words and the language of those that are NVE's, in its answer in `language`. */
export const filled = (rows: Row[], language: 'nb' | 'en') =>
    rows
        .filter(
            ([, , value]) =>
                value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0),
        )
        .map(([field, label, value, ours]) => ({
            field,
            label,
            value: typeof value === 'string' ? value : JSON.stringify(value),
            // A number or a code is in no language.
            lang:
                typeof value === 'string' && !ours && /\p{L}{3}/u.test(value) ? languageOf(value, language) : undefined,
        }));
