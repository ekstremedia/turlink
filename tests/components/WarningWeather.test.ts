// MET's weather warnings in words (`components/map/WarningSheet.vue` with `WarningWeather.vue`, R52): the list's part for
// them and one warning whole, in the four languages, from made-up answers in the shape of `docs/app-api.md`, "Warnings".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import WarningSheet from '../../resources/js/components/map/WarningSheet.vue';
import type { Shown } from '../../resources/js/warnings/client';
import type { SheetView, Texts, WeatherText } from '../../resources/js/warnings/model';
import { look } from '../../resources/js/warnings/now';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { NOW, outlines, shownAll, shownWeather, weatherWarning } from '../unit/warnings-support';
import { mountPage, nextTick, unmountPages } from './mount';

const LANGUAGES = [
    ['nb', nb],
    ['nn', nn],
    ['en', en],
    ['es', es],
] as const;

beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(NOW), toFake: ['Date'] });
    // The sheet reads the warnings' own clock, which the client sets before it shows anything.
    look();
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
    };
});
afterEach(() => {
    unmountPages();
    vi.useRealTimers();
});

/** Every text MET can send of one warning. */
const whole: WeatherText = {
    id: 'a',
    event: 'forestFire',
    level: 2,
    from: '2026-12-24T06:00:00.000Z',
    to: '2026-12-26T18:00:00.000Z',
    ending: '2026-12-27T12:00:00.000Z',
    area: 'Deler av Østlandet',
    title: 'Skogbrannfare, gult nivå',
    name: 'Skogbrannfare',
    description: 'Lokal gress- og lyngbrannfare.',
    instruction: 'Vær forsiktig med åpen ild.',
    consequences: 'Vegetasjon kan lett antennes.',
    response: 'Følg med',
    seriousness: 'Utfordrende situasjon',
    trigger_level: 'Indeks 30',
    incident: 'Amy',
    certainty: 'Likely',
    altitude: 300,
    ceiling: 900,
    web: 'https://www.met.no/vaer-og-klima/ekstremvaervarsler-og-andre-farevarsler',
};

const listed = weatherWarning('a', { to: '2026-12-26T18:00:00.000Z' });
const later = weatherWarning('z', {
    event: 'snow',
    level: 4,
    from: '2026-12-28T06:00:00.000Z',
    to: '2026-12-29T06:00:00.000Z',
});
const have = (more: Parameters<typeof shownWeather>[0] = {}): Shown =>
    shownAll({ weather: shownWeather({ warnings: [listed], shapes: outlines(['a', 10, 60]), ...more }) });

async function mountSheet(
    view: SheetView,
    shown: Shown,
    texts: Texts<WeatherText> | null = { state: 'ok', fetched: NOW, warnings: [whole] },
    [locale, messages]: readonly [string, Record<string, string>] = LANGUAGES[0],
) {
    const emitted: SheetView[] = [];
    const host = mountPage(
        WarningSheet,
        { open: true, view, day: 0, shown, texts, onView: (next: SheetView) => emitted.push(next) },
        { locale, messages },
    );
    await nextTick();
    const by = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    return { host, by, emitted, text: () => host.textContent!.replace(/\s+/g, ' ') };
}

const one: SheetView = { kind: 'one', source: 'weather', id: 'a' };

describe('one weather warning', () => {
    it.each(LANGUAGES)('shows every text MET sends, and whose it is, in %s', async (locale, messages) => {
        const sheet = await mountSheet(one, have(), undefined, [locale, messages]);
        for (const value of [
            whole.area,
            whole.title,
            whole.name,
            whole.description,
            whole.instruction,
            whole.consequences,
            whole.response,
            whole.seriousness,
            whole.trigger_level,
            whole.incident,
        ])
            expect(sheet.text(), value).toContain(value);
        for (const key of [
            'warnings.event.forest_fire',
            'warnings.hazard_level.2',
            'warnings.weather.likely',
            'warnings.safe',
            'warnings.weather.credit',
            'warnings.weather.changed',
            'warnings.weather.licence',
        ] as const)
            expect(sheet.text(), key).toContain(messages[key]);
        // MET's words are Norwegian or English, and say which.
        const own = locale === 'nb' || locale === 'nn' ? 'nb' : 'en';
        expect(sheet.host.querySelector('.warning-long')!.getAttribute('lang')).toBe(own);
        expect(sheet.host.querySelector('a[href="https://creativecommons.org/licenses/by/4.0/"]')).not.toBeNull();
        expect(sheet.by('map-warning-met')!.getAttribute('href')).toBe(whole.web);
        // Nothing of NVE's on a warning that is MET's.
        expect(sheet.by('map-warning-varsom')).toBeNull();
        expect(sheet.text()).not.toContain(messages['map.warnings.credit']);
        expect(sheet.text()).not.toContain(messages['warnings.english']);
    });

    it('says what it cannot show: no text, no area, a warning that is gone, a source that is down', async () => {
        const down = await mountSheet(one, have({ shapes: null, areas: false }), {
            state: 'unavailable',
            warnings: [],
        });
        expect(down.by('map-warning-no-text')!.textContent).toContain(nb['warnings.weather.no_text']);
        expect(down.by('map-warning-mapless')!.textContent).toContain(nb['warnings.weather.unknown_where']);
        expect(down.by('map-warning-level')!.textContent).toContain('Skogbrannfare 2: Gult nivå');
        unmountPages();

        // Gone from a current list, whatever its texts say: had, not had at all, or on their way.
        for (const texts of [undefined, { state: 'unavailable', warnings: [] } as Texts<WeatherText>, null]) {
            const gone = await mountSheet(one, have({ warnings: [] }), texts);
            expect(gone.by('map-warning-gone')!.textContent, String(texts?.state)).toContain(nb['warnings.gone']);
            expect(gone.by('map-warning-no-text')).toBeNull();
            expect(gone.text()).not.toContain(nb['warnings.loading']);
            unmountPages();
        }
        // With no text to head it, nothing calls its level unknown.
        const bare = await mountSheet(one, have({ warnings: [] }), { state: 'unavailable', warnings: [] });
        expect(bare.by('map-warning-level')).toBeNull();
        unmountPages();

        // A list that is not current cannot say that it is gone without a text to say it beside.
        const old = await mountSheet(one, have({ warnings: [], state: 'old' }), {
            state: 'unavailable',
            warnings: [],
        });
        expect(old.by('map-warning-gone')).toBeNull();
        expect(old.by('map-warning-no-text')).not.toBeNull();
        unmountPages();

        const off = await mountSheet(one, have({ state: 'unavailable', warnings: [] }));
        expect(off.by('map-warning-unavailable')!.textContent).toContain(nb['warnings.weather.unavailable']);
    });

    it('never calls one gone that only lapsed here, in its own sheet or among those at a place', async () => {
        // Another warning keeps the source old; `a` has no end and is no longer counted.
        const other = weatherWarning('b', { to: '2026-12-30T18:00:00Z' });
        const shown = have({ state: 'old', warnings: [other], lapsed: ['a'] });
        const unhad: Texts<WeatherText> = { state: 'unavailable', warnings: [] };
        for (const texts of [undefined, unhad, null]) {
            const sheet = await mountSheet(one, shown, texts);
            expect(sheet.by('map-warning-lapsed')!.textContent).toContain(nb['warnings.weather.lapsed']);
            expect(sheet.by('map-warning-gone'), String(texts?.state)).toBeNull();
            unmountPages();
        }

        const items = ['a', 'b', 'x'].map((id) => ({ source: 'weather' as const, id }));
        const here = await mountSheet({ kind: 'here', items }, shown, null);
        const row = (id: string) => here.by(`map-warning-here-weather-${id}`)!.textContent;
        expect(row('a')).toContain(nb['warnings.weather.lapsed']);
        expect(row('a')).not.toContain(nb['warnings.gone']);
        expect(row('b')).toContain('Skogbrannfare 2: Gult nivå');
        // One the list really lacks is gone.
        expect(row('x')).toContain(nb['warnings.gone']);
    });

    it('says that there is no area in words, and that no end is given of one that has begun', async () => {
        const open = weatherWarning('a', { to: undefined, area: '', area_en: undefined });
        const sheet = await mountSheet(one, have({ warnings: [open], shapes: null, areas: false }), null);
        expect(sheet.by('map-warning-mapless')!.textContent).toContain(nb['warnings.weather.no_place']);
        expect(sheet.text()).not.toContain(nb['warnings.weather.unknown_where']);
        expect(sheet.text()).toContain(nb['warnings.weather.no_end_long']);
        unmountPages();

        const ending = await mountSheet(one, have(), null);
        expect(ending.text()).not.toContain(nb['warnings.weather.no_end_long']);
    });

    it('names an event and a colour nobody here knows as a weather warning all the same', async () => {
        const unknown = weatherWarning('a', { event: 'volcanicAsh', level: 0 });
        const sheet = await mountSheet(one, have({ warnings: [unknown] }), null);
        expect(sheet.by('map-warning-level')!.textContent).toContain('Farevarsel for vær: ukjent nivå');
        expect(sheet.by('map-warning-level')!.querySelector('.warning-badge')!.textContent!.trim()).toBe('?');
    });
});

describe('the list’s weather warnings', () => {
    const list: SheetView = { kind: 'list' };

    it('has those of the day, and under them those that begin after the last day', async () => {
        const sheet = await mountSheet(list, have({ warnings: [listed, later] }), null);
        const part = sheet.by('map-warning-weather')!;
        expect(part.querySelectorAll('button')).toHaveLength(2);
        expect(part.querySelector('h4')!.textContent).toBe(nb['warnings.weather.later']);
        sheet.by('map-warning-weather-z')!.click();
        expect(sheet.emitted).toEqual([{ kind: 'one', source: 'weather', id: 'z' }]);
        expect(sheet.by('map-warning-met')).not.toBeNull();
    });

    it('says none only of a current list, and nothing of MET where the site has not got it', async () => {
        const none = await mountSheet(list, have({ warnings: [] }), null);
        expect(none.by('map-warning-weather')!.textContent).toContain(nb['warnings.weather.none']);
        unmountPages();

        const old = await mountSheet(list, have({ warnings: [], state: 'old' }), null);
        expect(old.by('map-warning-weather')!.textContent).toContain(nb['warnings.weather.untold']);
        expect(old.by('map-warning-weather')!.textContent).not.toContain(nb['warnings.weather.none']);
        unmountPages();

        const down = await mountSheet(list, have({ warnings: [], state: 'unavailable' }), null);
        expect(down.by('map-warning-weather')!.textContent).toContain(nb['warnings.weather.unavailable']);
        unmountPages();

        const off = await mountSheet(list, shownAll(), null);
        expect(off.by('map-warning-weather')).toBeNull();
        expect(off.by('map-warning-met')).toBeNull();
        expect(off.text()).not.toContain('MET');
    });
});
