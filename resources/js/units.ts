// How distances, heights, speeds and durations are written: the ONE place that knows about units.
//
// Everything the tool shows goes through a `Formatters` object, and no component writes "km" or
// "m" itself or formats a number, so another system (miles and feet) is a second `UnitSystem` here and
// a choice of which one to use, not a change in every component. Metric is the only system, by decision:
// the visitor chooses only how a speed is read, as a speed (km/h) or as a pace (min/km), see `SpeedStyle`.
//
// Values arrive in SI (metres, seconds, metres per second) from the core; only this module turns
// them into text. The unit names are translation keys (`units.*`) because languages write them
// differently (Bokmål "t" for timer, English "h"), and numbers go through `Intl` for the page's
// language (`1 650` or `1,650`).
import type { I18n } from './i18n';
import type { Measure } from './gpx/series';

/** How a speed is read: as kilometres an hour, or as the minutes a kilometre takes (a pace). */
export type SpeedStyle = 'speed' | 'pace';

/** Turns SI values into the text a visitor reads. */
export interface Formatters {
    /** A whole number of things: `2 820`. */
    count: (value: number) => string;
    /** A distance in metres: `850 m`, `9,52 km`, `13 km`. */
    distance: (metres: number) => string;
    /** A height above sea level in metres: `1 651 m`. */
    height: (metres: number) => string;
    /** A change in a distance with its sign: `−3 km`, `+12 m`. A change too small to show is written without one: `0 m`. */
    distanceChange: (metres: number) => string;
    /** A change in a height or a climb with its sign: `−85 m`; a change that rounds to nothing is `0 m`. */
    heightChange: (metres: number) => string;
    /** A time span in seconds: `45 s`, `12 min`, `2 t 31 min`. */
    duration: (seconds: number) => string;
    /** A change in a time span with its sign: `−17 min`; a change that rounds to nothing is `0 s`. */
    durationChange: (seconds: number) => string;
    /** A speed in metres per second, as `5,2 km/t` or, for a pace, as `11:32 min/km`. */
    speed: (metresPerSecond: number, style: SpeedStyle) => string;
    /** The unit a speed in that style is written in, alone: `km/t` or `min/km` (for a label that names the choice). */
    speedUnit: (style: SpeedStyle) => string;
    /** A pace given as minutes per kilometre (what a pace graph plots): `5:30 min/km`. */
    pace: (minutesPerKilometre: number) => string;
    /** Beats per minute: `142 slag/min`. */
    heartRate: (perMinute: number) => string;
    /** Steps or turns per minute: `82 per min`. */
    cadence: (perMinute: number) => string;
    /** Degrees Celsius: `9,4 °C`. */
    temperature: (celsius: number) => string;
    /** A value of the kind a graph plots, in that kind's unit. */
    measure: (kind: Measure, value: number) => string;
}

/** A way of measuring: one `Formatters` per language helper. */
export interface UnitSystem {
    name: string;
    formatters: (i18n: Pick<I18n, 't' | 'number'>) => Formatters;
}

/** `value` written with `write` and its sign (a true minus), or without one when it is written the same as zero. */
function signed(value: number, write: (amount: number) => string): string {
    const text = write(Math.abs(value));
    return text === write(0) ? text : `${value < 0 ? '−' : '+'}${text}`;
}

/** Kilometres, metres, hours with minutes, kilometres an hour or minutes a kilometre. */
export const metric: UnitSystem = {
    name: 'metric',
    formatters({ t, number }) {
        const pace = (minutesPerKilometre: number) => {
            // Whole seconds, so 5:59.6 reads 6:00 and never 5:60.
            const seconds = Math.round(minutesPerKilometre * 60);
            return t('units.pace', {
                value: `${number(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`,
                unit: t('units.unit_pace'),
            });
        };
        const formatters: Formatters = {
            count: (value) => number(value),
            distance(metres) {
                const rounded = Math.round(metres);
                if (Math.abs(rounded) < 1000) return t('units.metres', { value: number(rounded) });
                const km = metres / 1000;
                // Two decimals while a kilometre figure is small enough for them to matter, one after;
                // no trailing zero, so a round number reads `5 km`, and so do the axis ticks.
                const digits = Math.abs(km) < 10 ? 2 : 1;
                return t('units.kilometres', { value: number(km, { maximumFractionDigits: digits }) });
            },
            height(metres) {
                return t('units.metres', { value: number(Math.round(metres)) });
            },
            distanceChange: (metres) => signed(metres, formatters.distance),
            heightChange: (metres) => signed(metres, formatters.height),
            durationChange: (seconds) => signed(seconds, formatters.duration),
            duration(seconds) {
                const whole = Math.round(seconds);
                if (whole < 60) return t('units.duration_seconds', { seconds: number(whole) });
                // Whole minutes, rounded: a stopwatch's seconds are noise on a trip of hours.
                const minutes = Math.round(whole / 60);
                if (minutes < 60) return t('units.duration_minutes', { minutes: number(minutes) });
                return t('units.duration_hours', {
                    hours: number(Math.floor(minutes / 60)),
                    minutes: number(minutes % 60),
                });
            },
            speed(metresPerSecond, style) {
                if (style === 'pace') {
                    // Standing still has no pace: not a number of minutes that grows without end.
                    return metresPerSecond > 0 ? pace(1000 / 60 / metresPerSecond) : t('units.standing_still');
                }
                return t('units.kmh', {
                    value: number(metresPerSecond * 3.6, { maximumFractionDigits: 1 }),
                    unit: t('units.unit_speed'),
                });
            },
            speedUnit: (style) => t(style === 'pace' ? 'units.unit_pace' : 'units.unit_speed'),
            pace,
            heartRate: (perMinute) => t('units.bpm', { value: number(Math.round(perMinute)) }),
            cadence: (perMinute) => t('units.cadence', { value: number(Math.round(perMinute)) }),
            temperature: (celsius) => t('units.celsius', { value: number(celsius, { maximumFractionDigits: 1 }) }),
            measure(kind, value) {
                switch (kind) {
                    case 'height':
                        return formatters.height(value);
                    case 'speed':
                        return formatters.speed(value, 'speed');
                    case 'pace':
                        return formatters.pace(value);
                    case 'heartRate':
                        return formatters.heartRate(value);
                    case 'cadence':
                        return formatters.cadence(value);
                    case 'temperature':
                        return formatters.temperature(value);
                }
            },
        };
        return formatters;
    },
};

/** A written figure cut into numbers and units, so that a layout can set the number large and its unit small. */
export interface FigurePart {
    text: string;
    unit: boolean;
}

/**
 * `figure` (what a formatter wrote: `14,5 km`, `6 t 12 min`, `5:30 min/km`) cut into its numbers and its units. Joined
 * again the parts are the same text: only a letter starts a unit, so the spaces and separators stay with the numbers.
 */
export function figureParts(figure: string): FigurePart[] {
    return figure
        .split(/(\p{L}[\p{L}/]*)/u)
        .filter((text) => text !== '')
        .map((text) => ({ text, unit: /^\p{L}/u.test(text) }));
}

/** The formatters in use. A setting would choose the system here, in this one place. */
export function formattersFor(i18n: Pick<I18n, 't' | 'number'>, system: UnitSystem = metric): Formatters {
    return system.formatters(i18n);
}
