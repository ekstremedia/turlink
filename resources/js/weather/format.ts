// How the forecast panel (`components/map/WeatherBox.vue` and `WeatherDay.vue`) writes its numbers, times and dates in the
// page's language: whole degrees, and Norway's dates on a 24-hour clock. A value that is unknown stays unknown (`null`,
// which `WeatherValue.vue` shows as a dash).
import type { I18n } from '../i18n';
import { OSLO } from './model';

export function weatherFormat(i18n: I18n) {
    // `+ 0`: a rounded -0 would be written with a minus.
    const whole = (value: number | undefined) => (value === undefined ? null : i18n.number(Math.round(value) + 0));
    const clock = (value: string | number, more: Intl.DateTimeFormatOptions = {}) =>
        i18n.date(value, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: OSLO, ...more });
    return {
        whole,
        clock,
        degrees: (value: number | undefined) => (value === undefined ? null : `${whole(value)}°`),
        hourOf: (time: number) => i18n.date(time, { hour: '2-digit', hourCycle: 'h23', timeZone: OSLO }),
        /** One of the answer's dates (`YYYY-MM-DD`) in words, by its noon, which is that date in Norway too. */
        dateName: (date: string, options: Intl.DateTimeFormatOptions) =>
            i18n.date(`${date}T12:00:00Z`, { ...options, timeZone: OSLO }),
        capital: (text: string) => text.charAt(0).toLocaleUpperCase(i18n.locale) + text.slice(1),
    };
}
