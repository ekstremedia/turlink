// Made-up answers of `GET /api/weather` and its rain for the weather's tests, and a `fetch` that answers from lists.
import { vi } from 'vite-plus/test';
import type { Answer, Hour } from '../../resources/js/weather/model';
import type { Rain } from '../../resources/js/weather/rain';

export const NOON = Date.parse('2026-03-10T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
export const iso = (ms: number) => new Date(ms).toISOString();

/** An hour `after` noon. */
export const hour = (after: number, more: Partial<Hour> = {}): Hour => ({
    time: iso(NOON + after * HOUR),
    sym: 'cloudy',
    t: 3.4 + after,
    ...more,
});

export function answer(more: Partial<Answer> = {}): Answer {
    return {
        updated: iso(NOON - HOUR),
        fetched: iso(NOON),
        expires: iso(NOON + HOUR / 2),
        stale: false,
        now: hour(0, { sym: 'lightrain', rain: 0.3 }),
        hours: [hour(1), hour(2), hour(3)],
        days: [],
        sun: { date: '2026-03-10', state: 'midnight_sun' },
        icons: {
            lightrain: '/vendor/yr/lightrain.svg?id=a',
            cloudy: '/vendor/yr/cloudy.svg?id=b',
        },
        ...more,
    };
}

/**
 * A made-up answer of `GET /api/weather/rain`: a step every five minutes from noon, each a rate in mm an hour, or `null`
 * for a step MET gave none, which is a hole.
 */
export function nowcast(rates: Array<number | null> = Array(23).fill(0), more: Partial<Rain> = {}): Rain {
    return {
        radar: 'ok',
        expires: iso(NOON + 3 * 60_000),
        updated: iso(NOON),
        kind: 'rain',
        from: iso(NOON),
        rates: rates.flatMap((rate, i): Array<[number, number]> => (rate === null ? [] : [[i * 5, rate]])),
        ...more,
    };
}

/** What `fetch` does next: an answer's body, a status, or a failure of the network. */
export type Reply = Answer | Rain | number | 'offline' | Response | Promise<Response>;

/**
 * Stubs `fetch`: each call for the forecast takes the next reply, and the last one again after that. The rain's route
 * has calls and replies of its own (`rain`), by default one that never comes, so that a case about the forecast hears
 * nothing of it.
 */
export function stubFetch(...replies: Reply[]) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const rain = {
        calls: [] as typeof calls,
        replies: [new Promise<Response>(() => {})] as Reply[],
    };
    const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
        const [asked, from] = url.startsWith('/api/weather/rain?') ? [rain.calls, rain.replies] : [calls, replies];
        asked.push({ url, init });
        const reply = from.length > 1 ? from.shift()! : from[0]!;
        if (reply === 'offline') throw new TypeError('offline');
        if (typeof reply === 'number') return new Response('{}', { status: reply });
        if (reply instanceof Response || reply instanceof Promise) return reply;
        return Response.json(reply);
    });
    vi.stubGlobal('fetch', fetch);
    return { calls, replies, rain };
}
