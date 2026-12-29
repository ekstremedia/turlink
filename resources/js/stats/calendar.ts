// Dates from the server are local calendar dates. UTC arithmetic keeps the viewer's time zone out of them.
export type Measure = 0 | 1 | 2 | 3 | 4;
export type Values = [number, number, number | null, number | null, number?];
export type Coverage = [number, number, number];
export type Day = [date: string, values: Values, starts: number, coverage: Coverage];
export type Period = 'day' | 'month' | 'year' | 'all';
export interface Overview {
    days: Day[];
    months: Record<string, number[]>;
    coverage: Record<string, Coverage>;
    records: Record<'distance' | 'height' | 'climb' | 'steps', [number, string] | null> & {
        streak: [number, string, string] | null;
    };
    unfinished: { uuid: string; distance_m: number; last_fix_ms: number; count: number } | null;
}
export interface Detail {
    month: string;
    days: Record<
        string,
        {
            hours: [number, Values][];
            walks: { uuid: string; name: string | null; distance_m: number; whole_m: number; began_earlier: boolean }[];
        }
    >;
}
export interface Peak {
    date: string;
    end: string;
    target: string;
    values: Values | null;
}
const ms = 86_400_000;
const iso = (n: number) => new Date(n).toISOString().slice(0, 10);
const start = (key: string) => Date.parse(key.length === 4 ? key + '-01-01' : key.length === 7 ? key + '-01' : key);
const mondayOffset = (n: number) => (new Date(n).getUTCDay() + 6) % 7;
// A walker's last local date can be tomorrow where the viewer is.
export function lastDate(days: Day[], now: string) {
    const last = days.at(-1)?.[0];
    return last && last > now ? last : now;
}
const size = { year: 4, month: 7, day: 10, all: 0 };

/** Select the dimension represented by a validated calendar fragment. */
export function period(key: string): Period {
    return key === 'all' ? 'all' : key.length === 10 ? 'day' : key.length === 7 ? 'month' : 'year';
}

/** Today in the browser's calendar, independent of the UTC day. */
export function today(now = new Date()) {
    return iso(now.getTime() - now.getTimezoneOffset() * 60_000);
}

/** Invalid or out-of-range history entries reopen the most recent active month. */
export function initial(hash: string, days: Day[], now: string) {
    const key = hash.slice(1);
    const last = days.at(-1)?.[0] ?? now;
    if (key === 'all') return key;
    if (
        /^\d{4}(-\d\d(-\d\d)?)?$/.test(key) &&
        Number.isFinite(start(key)) &&
        iso(start(key)).startsWith(key) &&
        key >= (days[0]?.[0] ?? now).slice(0, key.length) &&
        key <= lastDate(days, now).slice(0, key.length)
    )
        return key;
    return last.slice(0, 7);
}

/** Move exactly one calendar unit, except day arrows which skip dates without activity. */
export function adjacent(key: string, direction: -1 | 1, days: Day[], now: string) {
    if (key === 'all' || !days.length) return;
    if (key.length === 10)
        return (direction < 0 ? days.findLast((d) => d[0] < key) : days.find((d) => d[0] > key))?.[0];
    const date = new Date(start(key));
    date.setUTCMonth(date.getUTCMonth() + direction * (key.length === 4 ? 12 : 1));
    const next = iso(date.getTime()).slice(0, key.length);
    if (next >= days[0]![0].slice(0, key.length) && next <= lastDate(days, now).slice(0, key.length)) return next;
}

/** Keep the selected date going up, prefer a real walk when going down. */
export function changePeriod(to: Period, key: string, anchor: string, days: Day[]) {
    if (to === 'all') return 'all';
    const length = size[to];
    const here = key === 'all' ? '' : key;
    if (length <= here.length) return here.slice(0, length);
    const chosen =
        anchor.startsWith(here) && days.some((d) => d[0] === anchor)
            ? anchor
            : (days.findLast((d) => d[0].startsWith(here)) ?? days.at(-1))?.[0];
    return chosen?.slice(0, length) ?? key;
}

/** Sum known values only. One real zero is enough to distinguish a flat walk from no reading. */
export function totals(days: Day[]): Values {
    const sum: Values = [0, 0, null, null];
    for (const [, v] of days) {
        sum[0] += v[0];
        sum[1] += v[1];
        if (v[4] != null) sum[4] = (sum[4] ?? 0) + v[4];
        if (v[2] !== null) sum[2] = (sum[2] ?? 0) + v[2];
        if (v[3] !== null) sum[3] = (sum[3] ?? 0) + v[3];
    }
    return sum;
}

/** Keep gaps in the picture. A cross-month week opens its last walked date's month. */
export function peaks(key: string, days: Day[], detail: Detail | null, now: string): Peak[] {
    if (key.length === 10) {
        const hours = new Map(detail?.days[key]?.hours);
        return Array.from({ length: 24 }, (_, h) => ({
            date: String(h),
            end: '',
            target: '',
            values: hours.get(h) ?? null,
        }));
    }
    const all = key === 'all';
    const year = key.length === 4;
    let at = all ? start((days[0]?.[0] ?? now).slice(0, 7)) : start(key);
    const end = new Date(all ? start(lastDate(days, now).slice(0, 7)) : at);
    end.setUTCMonth(end.getUTCMonth() + (year ? 12 : 1));
    const result: Peak[] = [];
    let i = 0;
    while (at < end.getTime()) {
        const date = iso(at);
        const next = new Date(at);
        if (all) next.setUTCMonth(next.getUTCMonth() + 1);
        else next.setUTCDate(next.getUTCDate() + (year ? 7 - mondayOffset(at) : 1));
        at = Math.min(next.getTime(), end.getTime());
        const last = iso(at - ms);
        const from = i;
        while (i < days.length && days[i]![0] <= last) i++;
        const slice = days.slice(from, i);
        result.push({ date, end: last, target: slice.at(-1)?.[0] ?? '', values: slice.length ? totals(slice) : null });
    }
    return result;
}

/** Match elapsed dates, clamping 29 February and short months to their final day. */
export function comparison(key: string, days: Day[], measure: Measure, now: string) {
    if (key.length !== 4 && key.length !== 7) return;
    const prev = adjacent(key, -1, days, now);
    if (!prev) return;
    const current = days.filter((d) => d[0].startsWith(key));
    if (current.reduce((n, d) => n + d[2], 0) < 2) return;
    const partial = now.startsWith(key);
    const end = new Date(start(prev));
    end.setUTCMonth(end.getUTCMonth() + (key.length === 4 ? 12 : 1), 0);
    let until = iso(end.getTime());
    if (partial) {
        const wanted = prev + now.slice(key.length);
        const limit = new Date(start(wanted.slice(0, 7)));
        limit.setUTCMonth(limit.getUTCMonth() + 1, 0);
        until = iso(Math.min(start(wanted), limit.getTime()));
    }
    const previous = days.filter((d) => d[0].startsWith(prev) && d[0] <= until);
    if (
        previous.reduce((n, d) => n + d[2], 0) < 2 ||
        [...previous, ...current].some(
            ([, v, , c]) => v[measure] == null || (measure === 2 && c[1] !== c[0]) || (measure === 3 && c[2] !== c[0]),
        )
    )
        return;
    return { delta: totals(current)[measure]! - totals(previous)[measure]!, previous: prev, until, partial };
}

/** Longest two adjacent hours and most active weekday, earliest on ties. */
export function habits(key: string, days: Day[], months: Overview['months'], detail: Detail | null) {
    if (days.reduce((n, d) => n + d[2], 0) < 5) return;
    const hours = Array<number>(24).fill(0),
        weekdays = Array<number>(7).fill(0);
    if (key.length === 10) {
        for (const [h, v] of detail?.days[key]?.hours ?? []) hours[h] = v[0];
    } else
        for (const [month, clock] of Object.entries(months)) {
            if (key === 'all' || month.startsWith(key)) clock.forEach((n, h) => (hours[h] = hours[h]! + n));
        }
    for (const [date, v] of days) {
        const day = mondayOffset(start(date));
        weekdays[day] = weekdays[day]! + v[0];
    }
    const windows = hours.map((n, i) => n + hours[(i + 1) % 24]!);
    if (!Math.max(...windows)) return;
    return { hour: windows.indexOf(Math.max(...windows)), weekday: weekdays.indexOf(Math.max(...weekdays)) };
}

/** Full crossings and progress along the next Lindesnes–Nordkapp crossing, in metres. */
export function norway(metres: number) {
    const length = 2_518_000;
    return { count: Math.floor(metres / length), distance: metres % length, length };
}
