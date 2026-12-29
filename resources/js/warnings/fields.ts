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

export type Row = [field: string, label: string, value: unknown];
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

/** The rows that have something in them, their values in words. */
export const filled = (rows: Row[]) =>
    rows
        .filter(
            ([, , value]) =>
                value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0),
        )
        .map(([field, label, value]) => ({
            field,
            label,
            value: typeof value === 'string' ? value : JSON.stringify(value),
        }));
