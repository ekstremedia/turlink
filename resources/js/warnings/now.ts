// The moment the warnings are read by (R52): one for the panel's day row, the map and the sheet. Which day "today" is, and
// what has run out, is read from here and never from the clock in a computed, which would not be computed again after
// midnight. It is moved by the client's tick, when the page is seen again, when the layer is switched on, and when the day
// row is put up.
import { shallowRef } from 'vue';
import type { I18n } from '../i18n';

export const now = shallowRef(Date.now());

/** Looks at the clock. */
export const look = () => void (now.value = Date.now());

/**
 * The three days by name: "Today", "Tomorrow" and the one after, "Sat 26". Norway's date, counted in dates so that a change of
 * the clocks moves nothing.
 */
export function dayNames({ t, date }: Pick<I18n, 't' | 'date'>, moment: number): [string, string, string] {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo' }).format(moment);
    const later = date(Date.parse(`${today}T12:00:00Z`) + 2 * 86_400_000, {
        weekday: 'short',
        day: 'numeric',
        timeZone: 'UTC',
    });
    return [t('map.warnings.today'), t('map.warnings.tomorrow'), later];
}
