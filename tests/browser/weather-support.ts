// The weather of the browser specs: the app under test has it OFF (`start-app.sh`), so that no test can reach MET Norway. These
// switch it on in the page's own document and answer `/api/weather` and `/api/weather/rain` themselves, with made-up
// forecasts and nowcasts.
import { expect, type Page, type Request } from '@playwright/test';

/** A forecast for now, with the widest numbers a chip has to hold. */
function forecast({ stale = false } = {}) {
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    return {
        updated: iso(hour),
        fetched: iso(Date.now()),
        expires: iso(Date.now() + 1_800_000),
        stale,
        now: { time: iso(hour), sym: 'lightrainshowers_day', t: -12.2, rain: 12.3 },
        hours: [],
        days: [],
        sun: { date: iso(hour).slice(0, 10), state: 'midnight_sun' },
        icons: { lightrainshowers_day: '/vendor/yr/lightrainshowers_day.svg' },
    };
}

/** The radar's answer where it does not reach: the chip is then the forecast's alone. */
export const unseen = () => ({ radar: 'none', expires: new Date(Date.now() + 600_000).toISOString() });

/**
 * A made-up nowcast of MET's shape, 23 steps five minutes apart from some minutes ago: dry for `dry` steps and then
 * wet. Without `kind` the words are the longest there are ("precipitation"), and 21 dry steps say "100 minutes".
 */
export function nowcast({ dry = 21 } = {}) {
    const now = Date.now();
    const rates = [0.6, 1.8, 4, 11];
    return {
        radar: 'ok',
        updated: new Date(now).toISOString(),
        expires: new Date(now + 180_000).toISOString(),
        from: new Date(now - 240_000).toISOString(),
        rates: Array.from({ length: 23 }, (_, i) => [i * 5, i < dry ? 0 : rates[i % rates.length]!]),
    };
}

/** Wet now, stopping in about 20 minutes, and dry from then on. */
export function stopping() {
    const rates = Array.from({ length: 23 }, (_, i) => [i * 5, i < 5 ? 1.8 : 0]);
    return { ...nowcast(), rates };
}

/** The date in Norway `days` from `now`. */
const osloDate = (days: number, now = Date.now()) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo' }).format(now + days * 86_400_000);

/**
 * A made-up forecast as a real one is: hours for two days of changing weather, some without a gust, then six hours under one
 * symbol to the end of the seventh day and one step past it, and nine days of which the first and the last are a part.
 */
export function week({
    now = Date.now(),
    symbols = ['partlycloudy_day', 'cloudy', 'lightrain', 'rain', 'heavyrain', 'sleet', 'lightsnow', 'fog'],
} = {}) {
    const hour = Math.floor(now / 3_600_000) * 3_600_000;
    const iso = (ms: number) => new Date(ms).toISOString();
    const made = (i: number) => ({
        time: iso(hour + i * 3_600_000),
        sym: symbols[Math.floor(i / 4) % symbols.length]!,
        t: Math.round((6 - 9 * Math.sin(i / 8)) * 10) / 10,
        rain: [0, 0, 0.2, 1.4, 12.3, 0.7, 0.1, 0][Math.floor(i / 4) % 8]!,
        chance: (i * 13) % 101,
        wind: 1 + ((i * 7) % 16),
        ...(i % 5 !== 3 && { gust: 4 + ((i * 7) % 24) }),
        dir: (i * 37) % 360,
    });
    const hours = Array.from({ length: 48 }, (_, i) => made(i + 1));
    for (let after = 49; after <= 7 * 24 + 6; after += 6)
        hours.push({ ...made(after), span: 6 } as ReturnType<typeof made>);
    const days = Array.from({ length: 9 }, (_, i) => ({
        date: osloDate(i, now),
        partial: i === 0 || i === 8,
        sym: symbols[(i * 3) % symbols.length]!,
        tmin: -11 + i,
        tmax: -2 + i * 2,
        rain: (i * 4.7) % 23,
        chance: (i * 29) % 101,
        wind: 3 + i,
        ...(i < 3 && { gust: 9 + i * 4 }),
    }));
    return {
        place: { name: 'Gjendesheim', name_en: 'Gjendesheim' },
        height: 1492,
        updated: iso(hour),
        fetched: iso(now),
        expires: iso(now + 1_800_000),
        stale: false,
        now: { ...made(0), feels: -14.6 },
        hours,
        days,
        sun: {
            date: osloDate(0, now),
            state: 'rises_and_sets',
            rise: `${osloDate(0, now)}T08:21:00.000Z`,
            set: `${osloDate(0, now)}T14:12:00.000Z`,
        },
        icons: Object.fromEntries(symbols.map((symbol) => [symbol, `/vendor/yr/${symbol}.svg`])),
    };
}

/**
 * The page with the weather switched on (`on`), its forecast and rain answered here, and every other origin refused. The
 * lists are what was seen: `asked` the requests for the forecast, `rainAsked` those for the rain, `foreign` every
 * address of another host. `rain` is what the radar says, where it does not reach unless a test says more.
 */
export async function weather(
    page: Page,
    baseURL: string,
    {
        on = true,
        stale = false,
        full = false,
        rain = unseen,
    }: { on?: boolean; stale?: boolean; full?: boolean; rain?: () => object | Promise<object> } = {},
) {
    const asked: Request[] = [];
    const rainAsked: Request[] = [];
    const texts: string[] = [];
    const foreign: string[] = [];
    await page.route(
        (url) => /^https?:$/.test(url.protocol) && url.origin !== new URL(baseURL).origin,
        (route) => {
            foreign.push(route.request().url());
            return route.abort();
        },
    );
    await page.route(
        (url) => url.pathname === '/api/weather',
        (route) => {
            asked.push(route.request());
            return route.fulfill({ json: full ? week() : forecast({ stale }) });
        },
    );
    await page.route(
        (url) => url.pathname === '/api/weather/rain',
        async (route) => {
            rainAsked.push(route.request());
            return route.fulfill({ json: await rain() });
        },
    );
    if (on) {
        await page.route(
            (url) => /^(\/(nn|en|es))?\/kart$/.test(url.pathname),
            async (route) => {
                const response = await route.fetch();
                const body = await response.text();
                expect(body, 'the document no longer says whether the weather is on').toContain('"weather":false');
                await route.fulfill({ response, body: body.replace('"weather":false', '"weather":true') });
            },
        );
    }
    page.on('request', (request) => /weather-(box-)?texts/.test(request.url()) && texts.push(request.url()));
    return { asked, rainAsked, texts, foreign };
}
