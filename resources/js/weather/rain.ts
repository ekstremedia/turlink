// What `GET /api/weather/rain` answers (`docs/app-api.md`, "Rain in the next two hours") and what it says of the next two
// hours, by the device's clock (R46). UNKNOWN TIME IS NEVER CALLED DRY: the steps are about five minutes apart and can have
// holes, so "dry" reaches only as far as they go without one, while rain that is seen ahead is said whatever is missing
// around it.
import type { I18n } from '../i18n';
import { weatherFormat } from './format';

export interface Rain {
    /** `down`: nothing from the radar for now. `none`: it does not reach the cell. Neither says anything of rain. */
    radar: 'ok' | 'down' | 'none';
    expires: string;
    updated?: string;
    /** What falls, when MET's symbol says. */
    kind?: 'rain' | 'sleet' | 'snow';
    /** The first step's time, and each step as minutes after it and mm an hour. Only with `ok`. */
    from?: string;
    rates?: Array<[number, number]>;
}

const MINUTE = 60_000;
/** How long past its expiry a nowcast is still used: an old one is soon wrong. */
export const RAIN_KEPT_MS = 10 * MINUTE;
/** What a step covers. */
const STEP_MS = 5 * MINUTE;
/** What the panel's bar shows. */
export const AHEAD_MS = 120 * MINUTE;
/** Steps that reach this far count as the two hours: MET never sends a full two, and the first is some minutes old. */
const TWO_HOURS_MS = 90 * MINUTE;
/** Waiting to set out is worth saying when the rain stops within this, and then it is dry for this long. */
const WAIT_MS = 60 * MINUTE;
const DRY_MS = 30 * MINUTE;

/** The body as an answer, or `null` when it is not one. */
export function parseRain(body: unknown): Rain | null {
    const rain = body as Partial<Rain> | null;
    if (!['ok', 'down', 'none'].includes(rain?.radar ?? '') || Number.isNaN(Date.parse(rain!.expires ?? '')))
        return null;
    const seen = !Number.isNaN(Date.parse(rain!.from ?? '')) && Array.isArray(rain!.rates);
    return rain!.radar !== 'ok' || seen ? (rain as Rain) : null;
}

/** Dry, light, moderate or heavy: 0.2 mm an hour is where it begins to count. */
export type Level = 0 | 1 | 2 | 3;
const levelOf = (rate: number): Level => (rate < 0.2 ? 0 : rate < 2.5 ? 1 : rate < 10 ? 2 : 3);

export interface Step {
    at: number;
    level: Level;
}

/** The steps that have a rate, in order. One without is a hole, never 0. */
function stepsOf({ from, rates }: Rain): Step[] {
    const first = Date.parse(from ?? '');
    return (rates ?? []).flatMap(([after, rate]) =>
        typeof rate === 'number' && rate >= 0 ? [{ at: first + after * MINUTE, level: levelOf(rate) }] : [],
    );
}

/** Whether nothing is missing between the step at `i` and the one before it. */
const joined = (steps: Step[], i: number) => i > 0 && i < steps.length && steps[i]!.at - steps[i - 1]!.at <= STEP_MS;

/** Whether the clock is in the step at `i`, or a little before the first one, as a device that runs behind is. */
const clockIn = (steps: Step[], i: number, now: number) =>
    steps[i]!.at <= now || (i === 0 && steps[0]!.at - now <= STEP_MS);

/**
 * Which steps are wet as a sentence has it: a break or a shower of one step alone, with a step of the other kind on both
 * sides of it, is left out. Breaks first, so that rain that comes and goes reads as rain. The bar draws every step.
 */
function spoken(steps: Step[]): boolean[] {
    const wet = steps.map((step) => step.level > 0);
    for (const lone of [false, true]) {
        wet.forEach((is, i) => {
            const between = joined(steps, i) && joined(steps, i + 1) && wet[i - 1] !== lone && wet[i + 1] !== lone;
            if (is === lone && between) wet[i] = !lone;
        });
    }
    return wet;
}

/** What there is to say of the next two hours. */
export type Outlook =
    | { says: 'unseen' | 'unavailable' | 'now' }
    /** `minutes` until it starts or stops, to the nearest five; `null` under five: "soon". */
    | { says: 'dry_then' | 'starts' | 'stops'; minutes: number | null }
    /** It stays as it is for the `minutes` the steps cover; `null` when that counts as the two hours. */
    | { says: 'dry' | 'wet'; minutes: number | null };

const roughly = (ms: number) => (ms < STEP_MS ? null : Math.round(ms / STEP_MS) * 5);

/** What `rain` says at `now`; `null` is no answer to be had. */
export function outlook(rain: Rain | null, now: number): Outlook {
    if (!rain || now >= Date.parse(rain.expires) + RAIN_KEPT_MS) return { says: 'unavailable' };
    if (rain.radar !== 'ok') return { says: rain.radar === 'none' ? 'unseen' : 'unavailable' };
    const steps = stepsOf(rain);
    const wet = spoken(steps);
    const at = steps.findIndex((step) => step.at + STEP_MS > now);
    if (at < 0) return { says: 'unavailable' };
    const next = (kind: boolean) => steps.findIndex((_, i) => i > at && wet[i] === kind);
    const until = (i: number) => roughly(steps[i]!.at - now);
    if (!clockIn(steps, at, now)) {
        const rains = wet.indexOf(true, at);
        return rains < 0 ? { says: 'unavailable' } : { says: 'starts', minutes: until(rains) };
    }
    /** The last step with nothing missing before it: as far as the radar is known to have looked. */
    let end = at;
    while (joined(steps, end + 1)) end++;
    const change = next(!wet[at]);
    if (change >= 0 && change <= end) return { says: wet[at] ? 'stops' : 'dry_then', minutes: until(change) };
    // Rain beyond a hole: it is said, and nothing of what comes before it.
    if (change >= 0 && !wet[at]) return { says: 'starts', minutes: until(change) };
    // None in the last step itself, where its time is past.
    const reach = Math.max(0, steps[end]!.at - now);
    // Rounded down: never more than the steps cover.
    const minutes = reach >= TWO_HOURS_MS ? null : Math.floor(reach / STEP_MS) * 5;
    if (minutes === 0) return { says: wet[at] ? 'now' : 'unavailable' };
    return { says: wet[at] ? 'wet' : 'dry', minutes };
}

/**
 * How long one had better wait before setting out from here: wet now, dry within an hour, and then for half
 * an hour at least, with no step missing from now to the end of that half hour. `minutes` as in `Outlook`; `null` for
 * nothing to say.
 */
export function startWait(rain: Rain | null, now: number): { minutes: number | null } | null {
    if (rain?.radar !== 'ok' || now >= Date.parse(rain.expires) + RAIN_KEPT_MS) return null;
    const steps = stepsOf(rain);
    const wet = spoken(steps);
    const at = steps.findIndex((step) => step.at + STEP_MS > now);
    if (at < 0 || !clockIn(steps, at, now) || !wet[at]) return null;
    let dry = at;
    while (wet[dry] && joined(steps, dry + 1)) dry++;
    if (wet[dry] || steps[dry]!.at - now > WAIT_MS) return null;
    let end = dry;
    while (joined(steps, end + 1) && !wet[end + 1]) end++;
    return steps[end]!.at + STEP_MS - steps[dry]!.at >= DRY_MS ? { minutes: roughly(steps[dry]!.at - now) } : null;
}

/** The steps of the next two hours as the bar draws them: where each begins and ends, as shares of the two hours. */
export function bars(rain: Rain, now: number): Array<{ from: number; to: number; level: Level }> {
    return stepsOf(rain).flatMap(({ at, level }) => {
        const from = Math.max(0, (at - now) / AHEAD_MS);
        const to = Math.min(1, (at + STEP_MS - now) / AHEAD_MS);
        return to > from ? [{ from, to, level }] : [];
    });
}

/** The heaviest that the bar shows, and when it first gets so heavy; `null` where all of it is dry. */
function peak(rain: Rain, now: number): Step | null {
    const ahead = stepsOf(rain).filter(({ at }) => at + STEP_MS > now && at < now + AHEAD_MS);
    const level = Math.max(0, ...ahead.map((step) => step.level));
    const first = level > 0 && ahead.find((step) => step.level === level);
    return first ? { level: first.level, at: Math.max(now, first.at) } : null;
}

/** The word for what falls, "precipitation" where MET does not say: never a guess. */
function falls(i18n: I18n, rain: Rain | null) {
    const kind = rain?.kind && ['rain', 'sleet', 'snow'].includes(rain.kind) ? rain.kind : 'precipitation';
    return i18n.t(`weather.chip.kind.${kind}`);
}

/**
 * What the radar puts on the chip in the place of the hour's mm, so that the two never disagree: a short
 * sentence when rain starts or stops, `''` where it stays dry for the two hours, and `null` where the hour's mm stand.
 * Its words are the chip's (`/map/weather-texts`).
 */
export function chipSentence(i18n: I18n, rain: Rain, now: number): string | null {
    const radar = outlook(rain, now);
    const { t, number } = i18n;
    if (radar.says === 'dry' && radar.minutes === null) return '';
    if (radar.says === 'stops') {
        return radar.minutes === null
            ? t('weather.chip.next.stops_soon')
            : t('weather.chip.next.stops', { min: number(radar.minutes) });
    }
    if (radar.says !== 'dry_then' && radar.says !== 'starts') return null;
    const kind = weatherFormat(i18n).capital(falls(i18n, rain));
    return radar.minutes === null
        ? t('weather.chip.next.soon', { kind })
        : t('weather.chip.next.starts', { kind, min: number(radar.minutes) });
}

/** The panel's sentence. Its words are the panel's (`/map/weather-box-texts`), and the chip's for what falls. */
export function panelSentence(i18n: I18n, rain: Rain | null, now: number): string {
    const radar = outlook(rain, now);
    const { t, number } = i18n;
    const word = falls(i18n, rain);
    const kind = weatherFormat(i18n).capital(word);
    switch (radar.says) {
        case 'unseen':
            return t('weather.box.next.unseen');
        case 'unavailable':
            return t('weather.box.next.unavailable');
        case 'now':
            return t('weather.box.next.now', { kind });
        case 'dry':
            return radar.minutes === null
                ? t('weather.box.next.dry')
                : t('weather.box.next.dry_part', { min: number(radar.minutes) });
        case 'wet':
            return radar.minutes === null
                ? t('weather.box.next.wet', { kind })
                : t('weather.box.next.wet_part', { kind, min: number(radar.minutes) });
        case 'stops':
            return radar.minutes === null
                ? t('weather.box.next.stops_soon', { kind })
                : t('weather.box.next.stops', { kind, min: number(radar.minutes) });
        case 'starts':
        case 'dry_then': {
            if (radar.minutes === null) return t('weather.box.next.soon', { kind });
            const min = number(radar.minutes);
            // "Dry for …, then rain" only where the radar saw all the time before it.
            return radar.says === 'dry_then'
                ? t('weather.box.next.dry_then', { kind: word, min })
                : t('weather.box.next.starts', { kind, min });
        }
    }
}

/**
 * The bar in words, for who cannot see it: how heavy it gets, in the words of the radar's key, and when. `''` where there is no
 * bar, or a dry one.
 */
export function peakSentence(i18n: I18n, rain: Rain | null, now: number): string {
    const { t } = i18n;
    if (!rain || ['unseen', 'unavailable'].includes(outlook(rain, now).says)) return '';
    const most = peak(rain, now);
    if (!most) return '';
    const level = [t('radar.key.light'), t('radar.key.moderate'), t('radar.key.heavy')][most.level - 1]!;
    return t('weather.box.next.peak', { level, time: weatherFormat(i18n).clock(most.at) });
}
