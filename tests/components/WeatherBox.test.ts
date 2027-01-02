// The forecast panel (`map-weather-box`, `components/map/WeatherBox.vue` and `WeatherDay.vue`): what it says of a made-up
// answer and how its days and hours are chosen (the panel on its own), and, opened from the chip through `WeatherHost.vue`,
// what it fetches and when, and where the focus goes. The controller there is the real one over an in-memory store.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { reactive } from 'vue';
import WeatherBox from '../../resources/js/components/map/WeatherBox.vue';
import WeatherHost from '../../resources/js/components/map/WeatherHost.vue';
// Fetched on demand; loaded here first, so that no test waits for it to be compiled.
import '../../resources/js/components/map/WeatherChip.vue';
import type { ScreenUi } from '../../resources/js/components/map/screen';
import { weatherSource } from '../../resources/js/components/map/weather-source';
import { createMapView } from '../../resources/js/map/view';
import { newZone } from '../../resources/js/record/zones';
import { forgetWeather } from '../../resources/js/weather/forget';
import type { Answer, Day, Hour, Shown } from '../../resources/js/weather/model';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { answer, hour, iso, NOON, nowcast } from '../unit/weather-support';
import { setupMap } from './map-support';
import { easing, mountPage, mountVapor, nextTick, unmountPages } from './mount';

const PEAK = { lat: 61.50423, lon: 8.73161, zoom: 12 };
const HOUR = 3_600_000;
const original = { ...weatherSource };
const LANGUAGES = { en, es, nb, nn } as Record<string, Record<string, string>>;

beforeEach(() => {
    sessionStorage.clear();
    // The clock and the minute ticks; the settle wait of a request stays real.
    vi.useFakeTimers({ now: NOON, toFake: ['Date', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
    unmountPages();
    Object.assign(weatherSource, original);
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

/**
 * A forecast as a real one is, from 13:00 in Norway on Tuesday 10 March: hours to the end of tomorrow, then MET's six hours
 * to the end of the 14th, and nine days, of which the last ones have no step yet.
 */
function forecast(more: Partial<Answer> = {}): Answer {
    const plain = { rain: 0, chance: 10, wind: 3, dir: 270 };
    const hours: Hour[] = Array.from({ length: 34 }, (_, i) => hour(i + 1, { ...plain, t: 3.4 + ((i + 1) % 4) }));
    hours[0] = { ...hours[0]!, sym: 'rain', rain: 1.2, chance: 80, wind: 8, dir: 0, gust: 14 };
    hours[1] = hour(2, { sym: 'somethingnew', t: undefined });
    for (let after = 35; after <= 101; after += 6) hours.push(hour(after, { ...plain, t: 2, span: 6, rain: 2.4 }));
    const days: Day[] = [
        { date: '2026-03-09', partial: false, tmin: -20, tmax: -10 },
        { date: '2026-03-10', partial: true, sym: 'cloudy', tmin: -1.2, tmax: 4.6 },
        {
            date: '2026-03-11',
            partial: false,
            sym: 'lightrain',
            tmin: 0,
            tmax: 6,
            rain: 0,
            chance: 5,
            wind: 4,
            gust: 11,
        },
        { date: '2026-03-12', partial: false, sym: 'rain', tmin: 1, tmax: 3 },
        { date: '2026-03-13', partial: false, sym: 'sleet', tmin: -2, tmax: 2, rain: 2.4, chance: 70, wind: 9 },
        { date: '2026-03-14', partial: false, sym: 'snow', tmin: -3, tmax: 1, rain: 4, wind: 2 },
        { date: '2026-03-15', partial: false, sym: 'fog', tmin: -1.2, tmax: 4.6, rain: 1.25, chance: 60, wind: 6 },
        { date: '2026-03-16', partial: false, tmax: 3 },
        { date: '2026-03-17', partial: false, tmin: -1, tmax: 3 },
    ];
    return answer({
        place: { name: 'Lom', name_en: 'Lom (en)' },
        height: 1240,
        now: hour(0, { sym: 'lightrain', t: 3.4, feels: 0.6, rain: 0.3, chance: 50, wind: 4, dir: 180 }),
        hours,
        days,
        sun: {
            date: '2026-03-10',
            state: 'rises_and_sets',
            rise: '2026-03-10T05:48:00Z',
            set: '2026-03-10T17:02:00Z',
        },
        ...more,
    });
}

/** A date as the panel writes it, in the words of this machine's ICU (Chromium has "11. mars", some have "11 mars"). */
function dated(day: string) {
    const said = new Intl.DateTimeFormat(['nb'], { weekday: 'long', day: 'numeric', month: 'long' }).format(
        new Date(`${day}T12:00:00Z`),
    );
    return said.charAt(0).toUpperCase() + said.slice(1);
}
/** Runs of white space, the no-break ones too, as one. */
const words = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim();
/** What is seen of an element: without the words that are for a screen reader. */
function seen(element: Element) {
    const copy = element.cloneNode(true) as Element;
    copy.querySelectorAll('.sr-only').forEach((part) => part.remove());
    return words(copy)!;
}

/** The queries of a panel in `host`. */
function reading(host: HTMLElement) {
    const find = <T extends Element = HTMLElement>(id: string) => host.querySelector<T>(`[data-testid="${id}"]`);
    const panel = () => find('map-weather-box');
    const all = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
    const tabs = () => all('[role="tab"]');
    const drawing = () => find('map-weather-hours')!;
    const press = async (element: Element, key: string) => {
        const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
        element.dispatchEvent(event);
        await nextTick();
        return event;
    };
    return {
        find,
        all,
        panel,
        tabs,
        drawing,
        press,
        /** The text of an element, its runs of white space as one. */
        text: (id: string) => words(find(id)),
        /** The labels over the drawing. */
        clock: () => all('.wx-clock span').map((span) => words(span)),
        temperatures: () => all('.wx-temperature').map(seen),
        winds: () => all('.wx-winds > span').map(seen),
        said: () => drawing().getAttribute('aria-valuetext')?.replace(/\s+/g, ' '),
        /** What the title row and the two rows under the drawing say. */
        numbers: () =>
            ['map-weather-title', 'map-weather-reading', 'map-weather-rain', 'map-weather-wind'].map((id) =>
                seen(find(id)!),
            ),
        async choose(at: number) {
            tabs()[at]!.click();
            await nextTick();
        },
    };
}

/** The panel on its own, open. `close` is what it asked for. */
async function panelWith(
    made: Answer = forecast(),
    {
        locale = 'nb',
        old = false,
        cell,
        rain,
    }: { locale?: string; old?: boolean; cell?: Shown['cell']; rain?: Shown['rain'] } = {},
) {
    const close = vi.fn();
    const shown: Shown = { answer: made, old, cell, ...(rain !== undefined && { rain }) };
    const host = mountVapor(
        WeatherBox,
        { shown, open: true, onClose: close },
        { locale, messages: LANGUAGES[locale]! },
    );
    await nextTick();
    return { ...reading(host), host, close };
}

describe('the forecast panel: now', () => {
    it('says the temperature, the weather in words and what it feels like', async () => {
        const panel = await panelWith();
        expect(panel.panel()!.getAttribute('role')).toBe('dialog');
        expect(panel.panel()!.getAttribute('aria-label')).toBe('Værvarsel');
        expect(panel.all('.wx-now strong, .wx-now p').map(words)).toEqual(['3°', 'Lett regn', 'Føles som 1°']);
        expect(panel.panel()!.querySelector('.wx-now .wx-symbol svg')!.getAttribute('width')).toBe('60');
    });

    it('has a dash and a word for an unknown temperature, and no line it cannot fill', async () => {
        const panel = await panelWith(forecast({ now: hour(0, { sym: 'somethingnew', t: undefined }) }));
        const now = panel.panel()!.querySelector('.wx-now')!;
        expect(seen(now)).toBe('–');
        expect(words(now.querySelector('.sr-only'))).toBe('ukjent');
        expect(now.querySelector('svg')).toBeNull();
        expect(now.querySelector('p')).toBeNull();
    });

    it.each([
        ['nb', 'Lom', 1240, 'Nær Lom, 1 240 moh.'],
        ['en', 'Lom', 1240, 'Near Lom (en), 1,240 m above sea level'],
        ['nb', null, 1240, 'Der du ser på kartet, 1 240 moh.'],
        ['nb', 'Lom', undefined, 'Nær Lom'],
    ])('names the place in %s for %s at %s', async (locale, name, height, said) => {
        const place = name ? { name, name_en: `${name} (en)` } : undefined;
        const panel = await panelWith(forecast({ place, height }), { locale });
        expect(panel.text('map-weather-place')).toBe(said);
    });

    it('says when the sun of today rises and sets, in words for a screen reader', async () => {
        const panel = await panelWith();
        const sun = panel.find('map-weather-sun')!;
        expect([...sun.querySelectorAll('[aria-hidden="true"]:not(svg)')].map(words)).toEqual(['06:48', '18:02']);
        expect([...sun.querySelectorAll('.sr-only')].map((line) => line.textContent)).toEqual([
            'Sola opp 06:48',
            'Sola ned 18:02',
        ]);
    });

    it('says the one time there is', async () => {
        const sun = { date: '2026-03-10', state: 'rises_and_sets' as const, set: '2026-03-10T17:02:00Z' };
        const panel = await panelWith(forecast({ sun }));
        expect(seen(panel.find('map-weather-sun')!)).toBe('18:02');
    });

    it.each([
        ['midnight_sun', 'Midnattssol: sola går ikke ned i dag.'],
        ['polar_night', 'Mørketid: sola kommer ikke opp i dag.'],
    ] as const)('says %s', async (state, said) => {
        const panel = await panelWith(forecast({ sun: { date: '2026-03-10', state } }));
        expect(panel.text('map-weather-sun')).toBe(said);
    });

    it('says whose forecast it is and when it was made', async () => {
        const panel = await panelWith();
        const credit = panel.panel()!.querySelector<HTMLAnchorElement>('.wx-foot a')!;
        expect([credit.textContent, credit.href, credit.target, credit.rel]).toEqual([
            'Data fra MET Norway',
            'https://www.met.no/en',
            '_blank',
            'noopener noreferrer',
        ]);
        expect(panel.text('map-weather-updated')).toBe('Oppdatert 12:00');
        expect(panel.find('map-weather-old')).toBeNull();
    });

    it.each([
        ['nb', 'Åpne i Yr', 'nb/v%C3%A6rvarsel/daglig-tabell'],
        ['nn', 'Opne i Yr', 'nn/v%C3%AArvarsel/dagleg-tabell'],
        ['en', 'Open in Yr', 'en/forecast/daily-table'],
        ['es', 'Abrir en Yr', 'en/forecast/daily-table'],
    ])('links to Yr’s table of the cell in %s, in a new tab that is told nothing', async (locale, said, path) => {
        const panel = await panelWith(forecast(), { locale, cell: { lat: '61.50', lon: '8.73' } });
        const link = panel.find('map-weather-yr') as HTMLAnchorElement;
        expect(link.nextElementSibling).toBe(panel.find('map-weather-close'));
        expect([link.textContent!.trim(), link.getAttribute('aria-label'), link.title]).toEqual(['Yr', said, said]);
        expect([link.getAttribute('href'), link.target, link.rel]).toEqual([
            `https://www.yr.no/${path}/61.50,8.73`,
            '_blank',
            'noopener noreferrer',
        ]);
    });

    it.each([
        ['nb', 'nb'],
        ['nn', 'nn'],
        ['en', 'en'],
        ['es', 'en'],
    ])('keeps Yr beside Close without disclosing a location in %s', async (locale, lang) => {
        const panel = await panelWith(forecast(), { locale });
        const link = panel.find('map-weather-yr') as HTMLAnchorElement;
        expect(link?.nextElementSibling).toBe(panel.find('map-weather-close'));
        expect([link.href, link.target, link.rel]).toEqual([
            `https://www.yr.no/${lang}`,
            '_blank',
            'noopener noreferrer',
        ]);
    });

    it('says an old forecast is old, with the weekday when it is not from today', async () => {
        const panel = await panelWith(forecast({ fetched: iso(NOON - 14 * HOUR) }), { old: true });
        expect(panel.text('map-weather-old')).toMatch(/^Eldre varsel, hentet man\.?.*23:00\.$/);
        expect(panel.find('map-weather-updated')).toBeNull();
    });

    it('says it in Spanish too', async () => {
        const panel = await panelWith(forecast(), { locale: 'es' });
        expect(panel.find('map-weather-sun')!.querySelector('.sr-only')!.textContent).toBe('Sale el sol 06:48');
        expect(words(panel.all('.wx-row span')[0])).toBe('Precipitación');
    });
});

describe('the forecast panel: the rain of the next two hours', () => {
    const run = (rate: number, count: number) => Array<number>(count).fill(rate);
    const block = (panel: ReturnType<typeof reading>) => panel.find('map-weather-nowcast')!;
    const bar = (panel: ReturnType<typeof reading>) =>
        [...block(panel).querySelectorAll('.wx-nowcast-bar span')].map((step) => step.getAttribute('data-level'));
    const sentence = (panel: ReturnType<typeof reading>) => words(panel.find('map-weather-nowcast-words'));

    const without = (radar: 'down' | 'none') => ({ radar, expires: iso(NOON + 60_000) });
    for (const [name, rain, said, drawn] of [
        ['dry, then rain', nowcast([...run(0, 8), ...run(1, 15)]), 'Opphold i omtrent 40 minutter, deretter regn', 23],
        ['rain that stops', nowcast([...run(1, 3), ...run(0, 20)]), 'Regn, gir seg om omtrent 15 minutter', 23],
        ['dry', nowcast(), 'Opphold de neste to timene', 23],
        ['rain throughout', nowcast(run(1, 23)), 'Regn de neste to timene', 23],
        ['no coverage', without('none'), 'Radaren ser ikke dette stedet', 0],
        ['a radar that is down', without('down'), 'Radarvarselet er ikke tilgjengelig nå', 0],
        ['none to be had', null, 'Radarvarselet er ikke tilgjengelig nå', 0],
    ] as const) {
        it(`says ${name}, and draws a bar only where the radar sees`, async () => {
            const panel = await panelWith(forecast(), { rain });
            expect(sentence(panel)).toBe(said);
            expect(bar(panel)).toHaveLength(drawn);
            // The row is there in every state, hidden from a screen reader, which has the sentence.
            expect(block(panel).querySelector('.wx-nowcast-row')!.getAttribute('aria-hidden')).toBe('true');
        });
    }

    it('keeps its room while the answer is not yet known, and says nothing', async () => {
        const panel = await panelWith();
        expect(sentence(panel)).toBe('');
        expect(block(panel).querySelector('.wx-nowcast-row')).not.toBeNull();
        expect(bar(panel)).toEqual([]);
    });

    it('draws the levels, with the half hours in Norway under them', async () => {
        const panel = await panelWith(forecast(), { rain: nowcast([0, 1, 3, 12, ...run(0, 19)]) });
        expect(bar(panel).slice(0, 5)).toEqual(['0', '1', '2', '3', '0']);
        // Noon UTC is 13:00 there. 13:00 is now, and 15:00 is the end.
        expect([...block(panel).querySelectorAll('.wx-nowcast-times span')].map(words)).toEqual([
            'Nå',
            '13:30',
            '14:00',
            '14:30',
        ]);
    });

    it('says for a screen reader how heavy the bar gets, and when', async () => {
        const peak = (panel: ReturnType<typeof reading>) => panel.find('map-weather-nowcast-peak');
        const panel = await panelWith(forecast(), { rain: nowcast([0, 1, 3, 12, ...run(0, 19)]) });
        expect(words(peak(panel))).toBe('Kraftig på det meste, rundt kl. 13:15');
        expect(peak(panel)!.className).toBe('sr-only');
        unmountPages();
        // A dry bar, or none, is all in the sentence.
        for (const rain of [nowcast(), without('down'), null])
            expect(peak(await panelWith(forecast(), { rain })), JSON.stringify(rain)).toBeNull();
    });

    it('counts down each minute while it is open', async () => {
        const panel = await panelWith(forecast(), {
            rain: nowcast([...run(0, 8), ...run(1, 15)], { expires: iso(NOON + 20 * 60_000) }),
        });
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(sentence(panel)).toBe('Opphold i omtrent 30 minutter, deretter regn');
    });
});

describe('the forecast panel: the days', () => {
    it('has a tab for each of seven days, with today open', async () => {
        const panel = await panelWith();
        expect(panel.find('map-weather-days')!.getAttribute('aria-label')).toBe('Velg dag');
        expect(panel.tabs().map((tab) => words(tab.querySelector('span')))).toEqual([
            'I dag',
            'ons',
            'tor',
            'fre',
            'lør',
            'søn',
            'man',
        ]);
        expect(panel.tabs().map((tab) => tab.getAttribute('aria-selected'))).toEqual([
            'true',
            ...Array<string>(6).fill('false'),
        ]);
        expect(panel.tabs().map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1, -1, -1, -1]);
        expect(document.activeElement).toBe(panel.tabs()[0]);
        const tabpanel = panel.panel()!.querySelector('[role="tabpanel"]')!;
        expect(panel.tabs()[0]!.getAttribute('aria-controls')).toBe(tabpanel.id);
        expect(tabpanel.getAttribute('aria-label')).toBe('I dag');
    });

    it('shows high and low, and says each tab in words', async () => {
        const panel = await panelWith();
        expect(panel.tabs().map((tab) => [seen(tab.querySelector('strong')!), seen(tab.lastElementChild!)])).toEqual([
            ['5°', '−1°'],
            ['6°', '0°'],
            ['3°', '1°'],
            ['2°', '−2°'],
            ['1°', '−3°'],
            ['5°', '−1°'],
            ['3°', '–'],
        ]);
        expect(panel.tabs()[0]!.getAttribute('aria-label')).toBe('I dag 5° −1°, Skyet, Lav/høy −1° / 5°');
        expect(panel.tabs()[1]!.getAttribute('aria-label')).toBe(
            `ons 6° 0°, ${dated('2026-03-11')}, Lett regn, Lav/høy 0° / 6°`,
        );
        // No symbol, so no words for it, and the unknown low is said.
        expect(panel.tabs()[6]!.getAttribute('aria-label')).toBe(
            `man 3° ukjent, ${dated('2026-03-16')}, Lav/høy ukjent / 3°`,
        );
        expect(panel.tabs()[6]!.querySelector('svg')).toBeNull();
    });

    it('moves between the days with the arrow keys, Home and End, round the ends, and by a press', async () => {
        const panel = await panelWith();
        const selected = () => panel.tabs().findIndex((tab) => tab.getAttribute('aria-selected') === 'true');
        for (const [key, at] of [
            ['ArrowRight', 1],
            ['End', 6],
            ['ArrowRight', 0],
            ['ArrowLeft', 6],
            ['Home', 0],
        ] as const) {
            const event = await panel.press(panel.tabs()[selected()]!, key);
            expect([key, selected(), event.defaultPrevented]).toEqual([key, at, true]);
            expect(document.activeElement).toBe(panel.tabs()[at]);
        }
        expect((await panel.press(panel.tabs()[0]!, 'a')).defaultPrevented).toBe(false);
        await panel.choose(3);
        expect(selected()).toBe(3);
        expect(panel.text('map-weather-title')).toBe(dated('2026-03-13'));
    });

    it('lists nothing of yesterday after midnight, and no sun of another day', async () => {
        // 03:30 in Norway, the next day.
        vi.setSystemTime(NOON + 14.5 * HOUR);
        const panel = await panelWith(forecast({ expires: iso(NOON + 14 * HOUR) }));
        expect(panel.find('map-weather-sun')).toBeNull();
        expect(panel.tabs()[0]!.getAttribute('aria-label')).toMatch(/^I dag .*, Lett regn, /);
        expect(panel.tabs()).toHaveLength(7);
        expect(panel.clock()[0]).toBe('Nå');
    });

    it('has no tabs and no drawing for an answer with no days, and still says what it is now', async () => {
        const panel = await panelWith(forecast({ days: [] }));
        expect(panel.tabs()).toEqual([]);
        expect(panel.find('map-weather-days')).toBeNull();
        expect(panel.find('map-weather-hours')).toBeNull();
        expect(words(panel.panel()!.querySelector('.wx-degrees'))).toBe('3°');
        expect(panel.find('map-weather-updated')).not.toBeNull();
    });
});

describe('the forecast panel: the drawing', () => {
    it('draws the next twelve hours for today, and sums them', async () => {
        const panel = await panelWith();
        expect(panel.clock()).toEqual(['Nå', '15', '17', '19', '21', '23', '01']);
        expect(panel.temperatures()).toEqual(['3°', '–', '3°', '5°', '3°', '5°', '3°']);
        expect(panel.winds()).toEqual(['4', '–', '3', '3', '3', '3', '3']);
        expect(panel.numbers()).toEqual(['I dag', 'Skyet', '1,5 mm, 80 %', 'Opptil 8 m/s, kast 14']);
        expect(panel.all('.wx-sky .wx-symbol svg')).toHaveLength(6);
        // A bar for each hour with rain: the dry and the unknown ones have none.
        expect(panel.all('.wx-bars span')).toHaveLength(2);
        expect(panel.panel()!.querySelector('.wx-line')!.getAttribute('d')).toMatch(/^M0\.00 /);
        // No day here goes under 0 degrees.
        expect(panel.panel()!.querySelector('.wx-zero')).toBeNull();
        expect(panel.all('.wx-winds svg')[0]!.style.getPropertyValue('--turn')).toBe('0deg');
    });

    it('draws another day from midnight to midnight, and dry as dry', async () => {
        const panel = await panelWith();
        await panel.choose(1);
        expect(panel.clock()).toEqual(['00', '04', '08', '12', '16', '20', '00']);
        expect(panel.numbers()).toEqual([dated('2026-03-11'), 'Lett regn', 'Opphold', 'Opptil 4 m/s, kast 11']);
        expect(panel.find('map-weather-rain')!.classList.contains('wx-wet')).toBe(false);
        expect(panel.all('.wx-bars span')).toEqual([]);
    });

    it('draws a later day as the four parts of six hours', async () => {
        const panel = await panelWith();
        await panel.choose(3);
        expect(panel.clock()).toEqual(['00', '06', '12', '18', '00']);
        expect(panel.all('.wx-sky .wx-at').map((mark) => mark.style.left)).toEqual([
            '12.5%',
            '37.5%',
            '62.5%',
            '87.5%',
        ]);
        expect(panel.all('.wx-bars span').map((bar) => bar.style.width)).toEqual(Array(4).fill('19%'));
        expect(panel.find('map-weather-rain')!.classList.contains('wx-wet')).toBe(true);
    });

    it('has a dash and a word for an unknown sum, never a 0', async () => {
        const panel = await panelWith();
        await panel.choose(2);
        expect(panel.numbers()).toEqual([dated('2026-03-12'), 'Regn', '–', '–']);
        expect(words(panel.find('map-weather-rain')!.querySelector('.sr-only'))).toBe('ukjent');
        expect(words(panel.find('map-weather-wind')!.querySelector('.sr-only'))).toBe('ukjent');
        expect(panel.said()).toBe(`${dated('2026-03-12')}: Regn. Nedbør ukjent. Vind ukjent`);
    });

    it('says that a day with no steps has no hours yet, and shows its sums', async () => {
        const panel = await panelWith();
        await panel.choose(5);
        expect(panel.text('map-weather-none')).toBe('Ingen timer for denne dagen ennå.');
        expect(panel.numbers()).toEqual([dated('2026-03-15'), 'Tåke', '1,3 mm, 60 %', 'Opptil 6 m/s']);
        expect(panel.clock()).toEqual([]);
        expect(panel.all('.wx-bars span, .wx-winds span, .wx-temperature, .wx-sky svg')).toEqual([]);
        // Nothing to read: no slider, no stop for the Tab key.
        for (const attribute of ['role', 'tabindex', 'aria-valuetext', 'aria-valuemin'])
            expect(panel.drawing().hasAttribute(attribute)).toBe(false);
        await panel.press(panel.drawing(), 'ArrowRight');
        expect(panel.text('map-weather-title')).toBe(dated('2026-03-15'));
    });

    it('marks 0 degrees on a day with both sides of it', async () => {
        const made = forecast();
        made.hours[3] = { ...made.hours[3]!, t: -2 };
        const panel = await panelWith(made);
        expect(panel.panel()!.querySelector<HTMLElement>('.wx-zero')!.style.top).toMatch(/px$/);
        expect(panel.temperatures()[2]).toBe('−2°');
    });
});

describe('the forecast panel: reading an hour', () => {
    it('is a slider over the steps, which says the day while none is picked', async () => {
        const drawing = (await panelWith()).drawing();
        expect(
            ['role', 'tabindex', 'aria-label', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow'].map((name) =>
                drawing.getAttribute(name),
            ),
        ).toEqual(['slider', '0', 'Time for time', '0', '12', '0']);
        expect(drawing.getAttribute('aria-valuetext')!.replace(/\s+/g, ' ')).toBe(
            'I dag: Skyet. Nedbør 1,5 mm, 80 %. Vind Opptil 8 m/s, kast 14',
        );
    });

    it('reads one with the arrow keys, Home and End, and stops at the ends', async () => {
        const panel = await panelWith();
        const press = (key: string) => panel.press(panel.drawing(), key);
        expect((await press('ArrowRight')).defaultPrevented).toBe(true);
        expect(panel.numbers()).toEqual(['I dag kl. 13', '3°, lett regn', '0,3 mm, 50 %', '4 m/s fra sør']);
        expect(panel.drawing().getAttribute('aria-valuenow')).toBe('1');
        // The day as a whole is the step before the first: the keys go back to it, and stop there.
        for (let presses = 0; presses < 2; presses++) {
            await press('ArrowLeft');
            expect(panel.text('map-weather-title')).toBe('I dag');
            expect(panel.drawing().getAttribute('aria-valuenow')).toBe('0');
        }
        await press('ArrowUp');
        await press('ArrowUp');
        expect(panel.numbers()).toEqual(['I dag kl. 14', '4°, regn', '1,2 mm, 80 %', '8 m/s fra nord, kast 14']);
        expect(panel.said()).toBe('I dag kl. 14: 4°, regn. Nedbør 1,2 mm, 80 %. Vind 8 m/s fra nord, kast 14');
        await press('ArrowDown');
        expect(panel.text('map-weather-title')).toBe('I dag kl. 13');
        await press('End');
        // Past midnight it is tomorrow's weekday.
        expect(panel.text('map-weather-title')).toBe('Onsdag kl. 00');
        expect(panel.text('map-weather-rain')).toBe('Opphold');
        await press('ArrowRight');
        expect(panel.drawing().getAttribute('aria-valuenow')).toBe('12');
        await press('Home');
        expect(panel.text('map-weather-title')).toBe('I dag kl. 13');
        expect((await press('a')).defaultPrevented).toBe(false);
    });

    it('marks it with a band and a dot, and dims the other bars', async () => {
        const panel = await panelWith();
        const mark = (selector: string) => panel.panel()!.querySelector<HTMLElement>(selector);
        expect(mark('.wx-band')).toBeNull();
        expect(mark('.wx-dot')).toBeNull();
        await panel.press(panel.drawing(), 'ArrowRight');
        expect(mark('.wx-band')!.style.left).toBe('0%');
        expect(mark('.wx-dot')!.style.left).toBe('0%');
        expect(panel.all('.wx-bars span').map((bar) => bar.classList.contains('dim'))).toEqual([false, true]);
    });

    it('says unknown of an hour that tells nothing, with no dot', async () => {
        const panel = await panelWith();
        for (const key of ['Home', 'ArrowRight', 'ArrowRight']) await panel.press(panel.drawing(), key);
        expect(panel.numbers()).toEqual(['I dag kl. 15', '–', '–', '–']);
        expect(panel.said()).toBe('I dag kl. 15: ukjent. Nedbør ukjent. Vind ukjent');
        expect(panel.panel()!.querySelector('.wx-dot')).toBeNull();
    });

    it('reads six hours as six, from what they start at to what they end at', async () => {
        const made = forecast();
        const at = made.hours.findIndex((step) => step.span === 6);
        made.hours[at + 5] = { ...made.hours[at + 5]!, t: -1 };
        const panel = await panelWith(made);
        await panel.choose(3);
        for (const key of ['Home', 'ArrowRight']) await panel.press(panel.drawing(), key);
        expect(panel.numbers()).toEqual([
            'Fredag kl. 06 til 12',
            '−1° til 2°, skyet',
            '2,4 mm, 10 %',
            '3 m/s fra vest',
        ]);
        expect(panel.panel()!.querySelector('.wx-dot')).toBeNull();
    });

    /** A pointer event as the browser sends it, `x` percent across the drawing. */
    function point(element: HTMLElement, type: string, x: number, pointerType = 'mouse', buttons = 0) {
        element.getBoundingClientRect = () => ({ left: 100, width: 200 }) as DOMRect;
        const event = new MouseEvent(type, { clientX: 100 + 2 * x, buttons, bubbles: true });
        Object.defineProperty(event, 'pointerType', { value: pointerType });
        element.dispatchEvent(event);
        return nextTick();
    }

    it('reads the one under a mouse, and the day again when it leaves', async () => {
        const panel = await panelWith();
        await point(panel.drawing(), 'pointermove', 9);
        expect(panel.text('map-weather-title')).toBe('I dag kl. 14');
        await point(panel.drawing(), 'pointerleave', 0);
        expect(panel.text('map-weather-title')).toBe('I dag');
    });

    it('reads the one under a finger only while it is down, and keeps it', async () => {
        const panel = await panelWith();
        await point(panel.drawing(), 'pointermove', 9, 'touch');
        expect(panel.text('map-weather-title')).toBe('I dag');
        await point(panel.drawing(), 'pointerdown', 9, 'touch', 1);
        expect(panel.text('map-weather-title')).toBe('I dag kl. 14');
        await point(panel.drawing(), 'pointermove', 50, 'touch', 1);
        expect(panel.text('map-weather-title')).toBe('I dag kl. 19');
        await point(panel.drawing(), 'pointerleave', 0, 'touch');
        expect(panel.text('map-weather-title')).toBe('I dag kl. 19');
    });

    it('shows the day again when a finger presses the one it picked once more', async () => {
        const panel = await panelWith();
        const title = () => panel.text('map-weather-title');
        const tap = async (x: number) => {
            await point(panel.drawing(), 'pointerdown', x, 'touch', 1);
            await point(panel.drawing(), 'pointerup', x, 'touch');
        };
        await tap(9);
        expect(title()).toBe('I dag kl. 14');
        await tap(50);
        expect(title()).toBe('I dag kl. 19');
        await tap(50);
        expect(title()).toBe('I dag');
        // Pressed on the picked one and drawn along to another, it reads that one.
        await tap(50);
        await point(panel.drawing(), 'pointerdown', 50, 'touch', 1);
        await point(panel.drawing(), 'pointermove', 9, 'touch', 1);
        await point(panel.drawing(), 'pointermove', 50, 'touch', 1);
        await point(panel.drawing(), 'pointerup', 50, 'touch');
        expect(title()).toBe('I dag kl. 19');
        // A click of a mouse, which reads what is under it all the time, takes nothing away.
        await point(panel.drawing(), 'pointerdown', 50, 'mouse', 1);
        await point(panel.drawing(), 'pointerup', 50);
        expect(title()).toBe('I dag kl. 19');
    });

    it('starts another day with the day as a whole', async () => {
        const panel = await panelWith();
        await panel.press(panel.drawing(), 'ArrowRight');
        await panel.choose(1);
        expect(panel.text('map-weather-title')).toBe(dated('2026-03-11'));
        await panel.choose(0);
        expect(panel.text('map-weather-title')).toBe('I dag');
    });
});

describe('the forecast panel: closing and time', () => {
    it('asks to be closed by its button, and by Escape wherever the focus is in it', async () => {
        const panel = await panelWith();
        panel.find<HTMLButtonElement>('map-weather-close')!.click();
        expect(panel.close).toHaveBeenCalledTimes(1);
        expect(panel.find('map-weather-close')!.getAttribute('aria-label')).toBe('Lukk');
        for (const element of [panel.tabs()[0]!, panel.drawing(), panel.panel()!.querySelector('a')!]) {
            // The screen's own steps are told by `defaultPrevented` that this Escape is taken.
            expect((await panel.press(element, 'Escape')).defaultPrevented).toBe(true);
        }
        expect(panel.close).toHaveBeenCalledTimes(4);
    });

    describe('by a click outside it', () => {
        /** The mouse goes down on one element and up at `to`, where the browser sends the click. */
        function click(on: Element, { up = on, to = [100, 100] }: { up?: Element; to?: [number, number] } = {}) {
            const at = (x: number, y: number) => ({ bubbles: true, clientX: x, clientY: y });
            on.dispatchEvent(new MouseEvent('mousedown', at(100, 100)));
            up.dispatchEvent(new MouseEvent('click', at(...to)));
        }
        function beside(tag = 'div') {
            const element = document.createElement(tag);
            document.body.append(element);
            return element;
        }

        it('asks to be closed, and to leave the focus where the click put it', async () => {
            const panel = await panelWith();
            click(beside(), { to: [102, 101] });
            expect(panel.close.mock.calls).toEqual([[false]]);
        });

        it('stays for a drag of the map, which it follows', async () => {
            const panel = await panelWith();
            click(beside(), { to: [130, 100] });
            click(beside(), { to: [100, 60] });
            expect(panel.close).not.toHaveBeenCalled();
        });

        it('stays for a click in it, also on what goes with the click, and for one that began in it', async () => {
            const panel = await panelWith();
            click(panel.tabs()[2]!);
            const gone = panel.tabs()[0]!;
            gone.addEventListener('click', () => gone.remove());
            click(gone);
            click(panel.drawing(), { up: document.body });
            expect(panel.close).not.toHaveBeenCalled();
        });

        it('stays for what is done in a dialog over it, and for a button pressed with the keyboard', async () => {
            const panel = await panelWith();
            const dialog = beside('dialog');
            click(dialog);
            click(dialog.appendChild(document.createElement('button')));
            // Enter on a button is a click with no mouse in it.
            beside('button').click();
            expect(panel.close).not.toHaveBeenCalled();
        });

        it('asks nothing while it is closed, nor by the press on the chip that opens it', async () => {
            const screen = await screenWith();
            const chip = screen.find('map-weather')!;
            click(chip);
            await vi.waitFor(() => expect(screen.panel()).not.toBeNull());
            await screen.close();
            // The panel is here now, and opens within the click itself.
            click(screen.find('map-weather')!);
            await nextTick();
            expect(screen.ui.weatherOpen).toBe(true);
            click(beside());
            expect(screen.ui.weatherOpen).toBe(false);
        });
    });

    it('has the focus on its close button where the answer has no days, and so no tabs', async () => {
        const panel = await panelWith(forecast({ days: [] }));
        await nextTick();
        expect(panel.tabs()).toEqual([]);
        expect(document.activeElement).toBe(panel.find('map-weather-close'));
    });

    for (const [name, held] of [
        ['the day’s tab', (panel) => panel.tabs()[0]!],
        ['the drawing', (panel) => panel.drawing()],
    ] as Array<[string, (panel: Awaited<ReturnType<typeof panelWith>>) => HTMLElement]>) {
        it(`keeps the focus in the panel when ${name} that had it leaves at midnight`, async () => {
            const panel = await panelWith(forecast({ expires: iso(NOON + 48 * HOUR) }));
            held(panel).focus();
            expect(document.activeElement).toBe(held(panel));
            await vi.advanceTimersByTimeAsync(12 * HOUR);
            await nextTick();
            await nextTick();
            expect(panel.tabs()[0]!.getAttribute('aria-selected')).toBe('true');
            expect(document.activeElement).toBe(panel.tabs()[0]);
        });
    }

    it('moves on as the hours pass', async () => {
        const panel = await panelWith(forecast({ expires: iso(NOON + 3 * HOUR) }));
        await vi.advanceTimersByTimeAsync(2 * HOUR);
        // Two hours later the clock is in the hour from 15.
        expect(panel.clock()).toEqual(['Nå', '17', '19', '21', '23', '01', '03']);
        expect(seen(panel.panel()!.querySelector('.wx-degrees')!)).toBe('–');
        expect(panel.close).not.toHaveBeenCalled();
    });

    it('asks to be closed when its answer is too old', async () => {
        const panel = await panelWith(forecast({ expires: iso(NOON + HOUR) }));
        await vi.advanceTimersByTimeAsync(7 * HOUR - 60_000);
        expect(panel.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(panel.close).toHaveBeenCalled();
    });
});

function server(body: () => Answer, messages: Record<string, string>, rain: unknown = null) {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
        asked.push(url);
        const group = url.endsWith('/map/weather-texts')
            ? /^weather\.(chip|sym)\./
            : url.endsWith('/map/weather-box-texts')
              ? /^(weather\.box|radar\.key)\./
              : null;
        if (url.startsWith('/api/weather/rain?'))
            return rain ? Response.json(rain) : new Response('{}', { status: 503 });
        if (!group) return Response.json(body());
        return Response.json(Object.fromEntries(Object.entries(messages).filter(([key]) => group.test(key))));
    });
    return { asked };
}

async function screenWith(made: Answer = forecast(), rain: unknown = null) {
    let body = made;
    // `nav.close` is the page's own; none of the weather's texts is in the document.
    const messages = nb as Record<string, string>;
    const net = server(() => body, messages, rain);
    const harness = setupMap();
    await harness.ctl.init();
    const view = createMapView();
    const said: string[] = [];
    const ui = reactive({
        fullscreen: false,
        layersOpen: false,
        weatherOpen: false,
        say: (text: string) => void said.push(text),
    });
    const host = mountPage(
        WeatherHost,
        { ctl: harness.ctl, ui: ui as unknown as ScreenUi, view },
        { messages: { 'nav.close': messages['nav.close']! } },
    );
    const layers = document.createElement('button');
    layers.dataset.testid = 'map-layers';
    document.body.append(layers);
    const panel = reading(host);
    view.at = PEAK;
    await vi.waitFor(() => expect(panel.find('map-weather')).not.toBeNull(), { timeout: 3000 });
    return {
        ...panel,
        ...net,
        host,
        view,
        ui,
        said,
        ctl: harness.ctl,
        store: harness.store,
        next(answerNow: Answer) {
            body = answerNow;
        },
        async open() {
            panel.find<HTMLButtonElement>('map-weather')!.focus();
            panel.find<HTMLButtonElement>('map-weather')!.click();
            await vi.waitFor(() => expect(panel.panel()).not.toBeNull());
            await nextTick();
        },
        async close() {
            panel.find<HTMLButtonElement>('map-weather-close')!.click();
            await vi.waitFor(() => expect(panel.panel()).toBeNull());
        },
    };
}

describe('the forecast panel, opened from the chip', () => {
    it('is fetched for the first press, with its texts, and asks for no weather of its own', async () => {
        const screen = await screenWith();
        expect(screen.panel()).toBeNull();
        // The chip stands as soon as the forecast is here. The rain is asked for just after.
        await vi.waitFor(() =>
            expect(screen.asked).toEqual([
                '/map/weather-texts',
                '/api/weather?lat=61.50&lon=8.73',
                '/api/weather/rain?lat=61.50&lon=8.73',
            ]),
        );
        await screen.open();
        expect(screen.asked.slice(3)).toEqual(['/map/weather-box-texts']);
        await screen.close();
        await screen.open();
        expect(screen.asked).toHaveLength(4);
        expect(screen.panel()!.getAttribute('aria-label')).toBe('Værvarsel');
        expect(screen.text('map-weather-place')).toBe('Nær Lom, 1 240 moh.');
    });

    it('clears the coordinates from the Yr link when the zones change under it, and asks nothing', async () => {
        const screen = await screenWith();
        await screen.open();
        expect(screen.find('map-weather-yr')!.getAttribute('href')).toBe(
            'https://www.yr.no/nb/v%C3%A6rvarsel/daglig-tabell/61.50,8.73',
        );
        const asked = screen.asked.length;
        // A zone that reaches no cell looked at: the change holds the cell all the same.
        await screen.store.putZone(newZone({ id: 1, lat: 61.9, lon: 8.73161, radius: 200, random: () => 0 }));
        await screen.ctl.zonesChanged();
        await vi.waitFor(() =>
            expect(screen.find('map-weather-yr')?.getAttribute('href')).toBe('https://www.yr.no/nb'),
        );
        expect(screen.panel()).not.toBeNull();
        expect(screen.asked).toHaveLength(asked);
    });

    for (const [name, change] of [
        ['another tab changed the zones', (screen) => screen.ctl.zonesChanged()],
        ['a zone was removed', (screen) => screen.ctl.removeZone(1)],
    ] as Array<[string, (screen: Awaited<ReturnType<typeof screenWith>>) => Promise<unknown>]>) {
        it(`closes the forecast when ${name} and the zones cannot be read after`, async () => {
            const screen = await screenWith();
            await screen.open();
            expect(screen.find('map-weather-yr')).not.toBeNull();
            screen.store.zones = () => Promise.reject(new Error('unreadable'));
            await change(screen).catch(() => {});
            await vi.waitFor(() => expect(screen.panel()).toBeNull());
        });
    }

    it('eases out without coordinates in the Yr link when what was asked is removed from the device', async () => {
        const screen = await screenWith();
        await screen.open();
        const motion = easing();
        try {
            forgetWeather();
            await vi.waitFor(() => expect(screen.panel()!.hasAttribute('inert')).toBe(true));
            expect(screen.find('map-weather-yr')?.getAttribute('href')).toBe('https://www.yr.no/nb');
        } finally {
            motion.stop();
        }
    });

    it('keeps focus on Yr when the coordinates are withdrawn', async () => {
        const screen = await screenWith();
        await screen.open();
        const link = screen.find<HTMLAnchorElement>('map-weather-yr')!;
        link.focus();
        expect(document.activeElement).toBe(link);
        await screen.store.putZone(newZone({ id: 1, lat: 61.9, lon: 8.73161, radius: 200, random: () => 0 }));
        await screen.ctl.zonesChanged();
        await vi.waitFor(() => expect(link.href).toBe('https://www.yr.no/nb'));
        expect(document.activeElement).toBe(link);
    });

    // Switching tabs temporarily removes the coordinates without moving focus.
    for (const movedOn of [false, true]) {
        it(`${movedOn ? 'respects a new focus' : 'keeps focus on Yr'} when coordinates return`, async () => {
            const screen = await screenWith();
            await screen.open();
            const link = screen.find<HTMLAnchorElement>('map-weather-yr')!;
            const forecast = link.href;
            link.focus();
            const hide = (hidden: boolean) => {
                Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
                document.dispatchEvent(new Event('visibilitychange'));
            };
            try {
                hide(true);
                await vi.waitFor(() => expect(link.href).toBe('https://www.yr.no/nb'));
                expect(document.activeElement).toBe(link);
                if (movedOn) {
                    screen.tabs()[1]!.focus();
                    screen.tabs()[0]!.focus();
                }
                hide(false);
                await vi.waitFor(() => expect(link.href).toBe(forecast));
                expect(document.activeElement).toBe(movedOn ? screen.tabs()[0] : link);
            } finally {
                delete (document as { hidden?: boolean }).hidden;
            }
        });
    }

    it('opens on today every time, with the focus on its tab', async () => {
        const screen = await screenWith();
        await screen.open();
        await screen.choose(2);
        await screen.close();
        await screen.open();
        await vi.waitFor(() => expect(document.activeElement).toBe(screen.tabs()[0]));
        expect(screen.tabs()[0]!.getAttribute('aria-selected')).toBe('true');
        expect(screen.text('map-weather-title')).toBe('I dag');
    });

    it('eases out with what it showed, out of reach meanwhile, and then holds nothing', async () => {
        const screen = await screenWith();
        await screen.open();
        const motion = easing();
        try {
            screen.find<HTMLButtonElement>('map-weather-close')!.click();
            await vi.waitFor(() => expect(screen.panel()!.hasAttribute('inert')).toBe(true));
            expect(screen.text('map-weather-place')).toBe('Nær Lom, 1 240 moh.');
            await motion.end();
            expect(screen.panel()).toBeNull();
        } finally {
            motion.stop();
        }
    });

    it('follows a newer answer while it is open, with the chosen day and hour kept', async () => {
        const screen = await screenWith();
        await screen.open();
        await screen.choose(1);
        await screen.press(screen.drawing(), 'ArrowRight');
        screen.next(forecast({ place: { name: 'Vågå', name_en: 'Vaga' }, height: undefined }));
        screen.view.at = { ...PEAK, lat: 61.6 };
        await vi.waitFor(() => expect(screen.text('map-weather-place')).toBe('Nær Vågå'), { timeout: 3000 });
        expect(screen.tabs()[1]!.getAttribute('aria-selected')).toBe('true');
        expect(screen.text('map-weather-title')).toBe('Onsdag kl. 00');
    });

    for (const [name, begin] of [
        ['the finder', (s) => s.ctl.openPanel('finder')],
        ['a walk', (s) => void (s.ctl.state.recorder.phase = 'recording')],
        ['the layers menu', (s) => void (s.ui.layersOpen = true)],
        [
            'a field being typed in',
            () => document.body.appendChild(Object.assign(document.createElement('input'), { id: 'typed' })).focus(),
        ],
    ] as Array<[string, (screen: Awaited<ReturnType<typeof screenWith>>) => void]>) {
        it(`does not come late over ${name}, opened or begun since the press`, async () => {
            let arrive = () => {};
            const slow = new Promise<void>((done) => (arrive = done));
            const fetched = original.box;
            weatherSource.box = () => slow.then(fetched);
            const screen = await screenWith();
            screen.find<HTMLButtonElement>('map-weather')!.click();
            begin(screen);
            await nextTick();
            arrive();
            await new Promise((done) => setTimeout(done, 100));
            expect(screen.ui.weatherOpen).toBe(false);
            expect(screen.panel()).toBeNull();
            expect(screen.said).toEqual([]);
            const typed = document.getElementById('typed');
            if (typed) expect(document.activeElement).toBe(typed);
            typed?.remove();
            // A press after it is a press like any other.
            screen.ui.layersOpen = false;
            await screen.open();
        });
    }

    it('leaves the focus where it is when the answer gets too old', async () => {
        const screen = await screenWith(forecast({ expires: iso(NOON + HOUR) }));
        await screen.open();
        const field = document.createElement('input');
        document.body.append(field);
        field.focus();
        await vi.advanceTimersByTimeAsync(7 * HOUR);
        await vi.waitFor(() => expect(screen.ui.weatherOpen).toBe(false));
        await nextTick();
        await nextTick();
        expect(document.activeElement).toBe(field);
        field.remove();
    });

    it('gives the focus back to the chip', async () => {
        const screen = await screenWith();
        await screen.open();
        document.body.focus();
        await screen.close();
        await vi.waitFor(() => expect(document.activeElement).toBe(screen.find('map-weather')));
    });

    for (const [name, leave] of [
        ['zoomed far out', (s) => void (s.view.at = { ...PEAK, zoom: 6 })],
        ['outside Norway', (s) => void (s.view.at = { lat: 59.33, lon: 18.07, zoom: 12 })],
        ['in full screen', (s) => void (s.ui.fullscreen = true)],
        ['for the review', (s) => void (s.ctl.trips.state.review = { uuid: 'x', status: 'loading' } as never)],
        ['while a zone is placed', (s) => s.ctl.startPlacing()],
    ] as Array<[string, (screen: Awaited<ReturnType<typeof screenWith>>) => void]>) {
        it(`is closed ${name}, as the chip is taken away, and the focus it had goes to the tools`, async () => {
            const screen = await screenWith();
            await screen.open();
            await vi.waitFor(() => expect(document.activeElement).toBe(screen.tabs()[0]));
            leave(screen);
            await vi.waitFor(() => expect(screen.panel()).toBeNull());
            expect(screen.ui.weatherOpen).toBe(false);
            await vi.waitFor(() =>
                expect(document.activeElement).toBe(document.querySelector('[data-testid="map-layers"]')),
            );
        });
    }

    it('leaves a focus that is elsewhere when what takes the chip away closes it', async () => {
        const screen = await screenWith();
        await screen.open();
        const map = document.createElement('button');
        document.body.append(map);
        map.focus();
        screen.view.at = { ...PEAK, zoom: 6 };
        await vi.waitFor(() => expect(screen.panel()).toBeNull());
        await nextTick();
        expect(document.activeElement).toBe(map);
    });

    // The panel's link to MET opens another tab: coming back to a closed panel would be a surprise.
    it('stays open while the page is hidden', async () => {
        const screen = await screenWith();
        await screen.open();
        for (const hidden of [true, false]) {
            Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
            document.dispatchEvent(new Event('visibilitychange'));
            await nextTick();
            expect(screen.panel()).not.toBeNull();
        }
        expect(screen.ui.weatherOpen).toBe(true);
        Reflect.deleteProperty(document, 'hidden');
    });

    // The panel's code can be slow: opened for a forecast that came later, it would open by itself, long after the press.
    it('does not open where the forecast went while it was fetched, and not when one is back', async () => {
        let arrive!: () => void;
        const slow = new Promise<void>((resolve) => (arrive = resolve));
        weatherSource.box = async () => {
            await slow;
            return original.box();
        };
        const screen = await screenWith();
        screen.find<HTMLButtonElement>('map-weather')!.click();
        // Outside Norway there is no forecast, and the chip goes.
        screen.view.at = { lat: 59.33, lon: 18.07, zoom: 12 };
        await vi.waitFor(() => expect(screen.find('map-weather')).toBeNull());
        arrive();
        await new Promise((resolve) => setTimeout(resolve, 50));
        screen.view.at = PEAK;
        await vi.waitFor(() => expect(screen.find('map-weather')).not.toBeNull(), { timeout: 3000 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.panel()).toBeNull();
        expect(screen.said).toEqual([]);
        // A press opens it, with the panel that came.
        await screen.open();
    });

    // The chip also goes while the host still has the forecast: a panel that opened then would cover what the person went on to.
    for (const [name, leave] of [
        ['for full screen', (s) => void (s.ui.fullscreen = true)],
        ['for the review', (s) => void (s.ctl.trips.state.review = { uuid: 'x', status: 'loading' } as never)],
        ['while a zone is placed', (s) => s.ctl.startPlacing()],
    ] as Array<[string, (screen: Awaited<ReturnType<typeof screenWith>>) => void]>) {
        it(`does not open where the chip went ${name} while it was fetched`, async () => {
            let arrive!: () => void;
            const slow = new Promise<void>((resolve) => (arrive = resolve));
            weatherSource.box = async () => {
                await slow;
                return original.box();
            };
            const screen = await screenWith();
            screen.find<HTMLButtonElement>('map-weather')!.click();
            leave(screen);
            await vi.waitFor(() => expect(screen.find('map-weather')).toBeNull());
            arrive();
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(screen.panel()).toBeNull();
            expect(screen.said).toEqual([]);
        });
    }

    it('holds nothing of the forecast once it is closed and everything on the device is removed', async () => {
        const screen = await screenWith();
        await screen.open();
        await screen.close();
        forgetWeather();
        await nextTick();
        expect(screen.panel()).toBeNull();
        expect(screen.host.textContent).not.toContain('Lom');
    });

    it('says so when it cannot be fetched, after one more try, and a later press tries again', async () => {
        const box = vi.fn(() => Promise.reject(new Error('offline')));
        weatherSource.box = box;
        const screen = await screenWith();
        screen.find<HTMLButtonElement>('map-weather')!.click();
        screen.find<HTMLButtonElement>('map-weather')!.click();
        await vi.waitFor(() => expect(screen.said).toEqual(['Værvarselet kunne ikke åpnes. Prøv igjen.']));
        expect(box).toHaveBeenCalledTimes(2);
        expect(screen.panel()).toBeNull();
        weatherSource.box = original.box;
        await screen.open();
    });

    for (const near of ['pointerenter', 'pointerdown', 'focus'])
        it(`is fetched ahead at the chip's ${near}, once, and not again by the press`, async () => {
            const box = vi.fn(original.box);
            weatherSource.box = box;
            const screen = await screenWith();
            // The chip alone fetches nothing: most who see it never press it.
            expect(box).not.toHaveBeenCalled();
            const chip = screen.find<HTMLButtonElement>('map-weather')!;
            chip.dispatchEvent(new Event(near));
            chip.dispatchEvent(new Event(near));
            await vi.waitFor(() => expect(screen.asked.slice(3)).toEqual(['/map/weather-box-texts']));
            expect(screen.panel()).toBeNull();
            await screen.open();
            expect(box).toHaveBeenCalledTimes(1);
            expect(screen.asked).toHaveLength(4);
        });

    it('waits for the press with the browser’s data saver on', async () => {
        Object.defineProperty(navigator, 'connection', { value: { saveData: true }, configurable: true });
        try {
            const box = vi.fn(original.box);
            weatherSource.box = box;
            const screen = await screenWith();
            screen.find<HTMLButtonElement>('map-weather')!.dispatchEvent(new Event('pointerenter'));
            await nextTick();
            expect(box).not.toHaveBeenCalled();
            await screen.open();
            expect(box).toHaveBeenCalledTimes(1);
        } finally {
            Reflect.deleteProperty(navigator, 'connection');
        }
    });

    it('says nothing of a fetch ahead that fails, and the press on its way has a try of its own', async () => {
        const fails: (() => void)[] = [];
        const box = vi.fn(() => new Promise<never>((_, reject) => fails.push(() => reject(new Error('offline')))));
        weatherSource.box = box;
        const screen = await screenWith();
        const chip = screen.find<HTMLButtonElement>('map-weather')!;
        chip.dispatchEvent(new Event('pointerenter'));
        fails[0]!();
        await vi.waitFor(() => expect(fails).toHaveLength(2));
        // Pressed while the second try is out: it fails, and the press fetches the panel all the same.
        chip.click();
        weatherSource.box = original.box;
        fails[1]!();
        await vi.waitFor(() => expect(screen.panel()).not.toBeNull());
        expect(screen.said).toEqual([]);
    });

    it('draws a day that comes, and not what a newer answer changes in it', async () => {
        const screen = await screenWith();
        await screen.open();
        const day = () => screen.panel()!.querySelector('.wx-day')!;
        const waits = () => screen.panel()!.querySelector('.wx-first') !== null;
        expect([day().classList.contains('wx-drawn'), waits()]).toEqual([true, true]);
        screen.next(forecast({ place: { name: 'Skjåk', name_en: 'Skjåk' } }));
        screen.view.at = { lat: 61.87, lon: 8.29, zoom: 12 };
        await vi.waitFor(() => expect(screen.text('map-weather-place')).toContain('Skjåk'), { timeout: 3000 });
        expect(day().classList.contains('wx-drawn')).toBe(false);
        screen.panel()!.querySelectorAll<HTMLButtonElement>('[role="tab"]')[2]!.click();
        await nextTick();
        expect([day().classList.contains('wx-drawn'), waits()]).toEqual([true, false]);
    });
});

// The danger warnings at the top of the panel (R52): their words are made by their own code, and the panel shows them.
describe('the forecast panel: the danger warnings', () => {
    const open = vi.fn();
    const warned = {
        sign: null,
        rows: [
            {
                key: 'avalanche-3028',
                level: 4,
                title: 'Snøskredfare 4: Stor',
                place: 'Jotunheimen',
                open,
            },
        ],
        notes: [],
        foot: {
            safe: nb['warnings.safe'],
            credits: [{ text: 'Snøskredvarsel: Varsom.no', href: 'https://www.varsom.no/snoskred/varsling/' }],
        },
    };

    /** The panel on its own with what the warnings say, whose parts a test can change. */
    async function panelWarned(made: object | null) {
        const warnings = made && reactive({ ...made });
        const host = mountVapor(
            WeatherBox,
            { shown: { answer: forecast(), old: false }, open: true, warnings },
            { locale: 'nb', messages: nb },
        );
        await nextTick();
        return { ...reading(host), warnings: warnings as typeof warned };
    }

    it('gives the focus to the close button where they push the days out of sight', async () => {
        const places = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
            this: Element,
        ) {
            const at = this.matches('.wx-room') ? [100, 200] : this.matches('[role="tab"]') ? [290, 60] : [0, 0];
            return { top: at[0], height: at[1], bottom: at[0]! + at[1]! } as DOMRect;
        });
        try {
            const panel = await panelWarned(warned);
            expect(document.activeElement).toBe(panel.find('map-weather-close'));
            unmountPages();
            places.mockRestore();
            const roomy = await panelWarned(warned);
            expect(document.activeElement).toBe(roomy.tabs()[0]);
        } finally {
            places.mockRestore();
        }
    });

    it('starts with them, and a press opens the warning', async () => {
        const panel = await panelWarned(warned);
        const part = panel.find('map-weather-warnings')!;
        expect(part.parentElement!.firstElementChild).toBe(part);
        const row = panel.find<HTMLButtonElement>('map-weather-warning')!;
        expect(words(row)).toBe('Snøskredfare 4: Stor Jotunheimen');
        expect(row.querySelector('.warning-sign')!.getAttribute('data-level')).toBe('4');
        expect(panel.text('map-weather-warning-foot')).toBe(`${nb['warnings.safe']}Snøskredvarsel: Varsom.no`);
        expect(panel.find('map-weather-warning-foot')!.querySelector('a')!.href).toContain('varsom.no');
        row.click();
        expect(open).toHaveBeenCalledTimes(1);
    });

    it('says what cannot be had, and that no warning is not safe', async () => {
        const panel = await panelWarned({
            ...warned,
            rows: [],
            notes: [{ text: nb['warnings.note.unavailable'], href: 'https://www.varsom.no/snoskred/varsling/' }],
            foot: null,
        });
        expect(panel.text('map-weather-warnings')).toBe(`${nb['warnings.note.unavailable']} Varsom.no`);
        expect(panel.find('map-weather-warning-foot')).toBeNull();

        Object.assign(panel.warnings, { notes: [], foot: { safe: nb['warnings.safe'], credits: [] } });
        await nextTick();
        await nextTick();
        expect(panel.find('map-weather-warnings')).toBeNull();
        expect(panel.text('map-weather-warning-foot')).toBe(nb['warnings.safe']);
        expect(panel.find('map-weather-warning-foot')!.querySelector('a')).toBeNull();
    });

    it('has them in a part that is read out when they change, there before them', async () => {
        const panel = await panelWarned({ ...warned, rows: [] });
        expect(panel.find('map-weather-warnings')).toBeNull();
        const box = panel.panel()!.querySelector('[role="status"]')!;
        expect(box.textContent!.trim()).toBe('');
        panel.warnings.rows = warned.rows;
        await nextTick();
        await nextTick();
        expect(box.contains(panel.find('map-weather-warnings'))).toBe(true);
    });

    it('has nothing of them on a site with the warnings off', async () => {
        const panel = await panelWarned(null);
        expect(panel.find('map-weather-warnings')).toBeNull();
        expect(panel.find('map-weather-warning-foot')).toBeNull();
    });

    it('eases them out, inert, and keeps the focus in the panel', async () => {
        const moving = easing();
        try {
            const panel = await panelWarned(warned);
            panel.find<HTMLButtonElement>('map-weather-warning')!.focus();
            panel.warnings.rows = [];
            await nextTick();
            await nextTick();
            expect(panel.find('map-weather-warnings')!.hasAttribute('inert')).toBe(true);
            expect(document.activeElement).toBe(panel.find('map-weather-close'));
            await moving.end();
            expect(panel.find('map-weather-warnings')).toBeNull();
        } finally {
            moving.stop();
        }
    });
});
