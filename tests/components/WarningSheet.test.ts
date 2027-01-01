// The warnings in words (`components/map/WarningSheet.vue` with `WarningArea.vue`, R52), from the made-up avalanche forecast
// and NVE's own flood and landslide warnings of August 2023: every field NVE sends is shown, in the four languages, and what
// is not known is said. What is asked is `tests/unit/warnings.test.ts`.
import { h, ref, type Component } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import WarningDays from '../../resources/js/components/map/WarningDays.vue';
import WarningSheet from '../../resources/js/components/map/WarningSheet.vue';
import { look } from '../../resources/js/warnings/now';
import type { Shown } from '../../resources/js/warnings/client';
import type { NveAreaWarning, NveWarning, SheetView, Texts } from '../../resources/js/warnings/model';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import forecastEn from '../fixtures/warnings/forecast-en.json';
import forecast from '../fixtures/warnings/forecast-nb.json';
import floods from '../fixtures/warnings/flood-nb.json';
import landslides from '../fixtures/warnings/landslide-nb.json';
import { areaWarning, NOW, outlines, shownAll, shownAvalanche, shownHazard } from '../unit/warnings-support';
import { mountPage, mountVapor, nextTick, unmountPages } from './mount';

const LANGUAGES = [
    ['nb', nb],
    ['nn', nn],
    ['en', en],
    ['es', es],
] as const;

beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse(NOW), toFake: ['Date'] });
    // jsdom has the dialog element but not its modal behaviour: the two methods the component calls.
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

/** The level 3 warning of the fixture, with the times as our server writes them. */
const sent = {
    ...forecast.find((one) => one.RegionId === 3003 && one.ValidFrom.startsWith('2026-12-24'))!,
    ValidFrom: '2026-12-23T23:00:00.000Z',
    ValidTo: '2026-12-24T22:59:59.000Z',
    PublishTime: '2026-12-23T14:36:34.120Z',
    NextWarningTime: '2026-12-25T15:00:00.000Z',
} as unknown as NveWarning;

const shown: Shown = shownAll();

const avalancheRegion = (id: number): SheetView => ({ kind: 'one', source: 'avalanche', id });

async function mountSheet(
    props: Partial<{
        /** An avalanche region, or `null` for the list. */
        region: number | null;
        view: SheetView;
        day: number;
        shown: Shown | null;
        texts: Texts | Texts<NveAreaWarning> | null;
    }> = {},
    [locale, messages]: readonly [string, Record<string, string>] = LANGUAGES[0],
) {
    const emitted = { view: [] as SheetView[], day: [] as number[] };
    const { region = 3003, ...rest } = props;
    const host = mountPage(
        WarningSheet,
        {
            open: true,
            view: region === null ? { kind: 'list' } : avalancheRegion(region),
            day: 0,
            shown,
            texts: { state: 'ok', fetched: NOW, warnings: [sent] } satisfies Texts,
            onView: (next: SheetView) => emitted.view.push(next),
            onDay: (next: number) => emitted.day.push(next),
            ...rest,
        },
        { locale, messages },
    );
    await nextTick();
    const by = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    return { host, by, emitted, text: () => by('map-warning')!.textContent!.replace(/\s+/g, ' ') };
}

/** The rows of a list in the sheet, part by part. */
const rowsOf = (part: Element) =>
    [...part.querySelectorAll('.warning-regions button')].map((row) =>
        [...row.querySelectorAll('*')].filter((cell) => !cell.children.length).map((cell) => cell.textContent!.trim()),
    );

/** NVE's texts as they are compared: its own line breaks count as spaces. */
const flat = (value: string) => value.replace(/\s+/g, ' ').trim();

/** Every text NVE wrote in the warning, however deep; its codes, the addresses of its pictures and the times are not texts. */
function textsOf(value: unknown, key = ''): string[] {
    if (typeof value === 'string') return /^Id$|Time$|^Valid|Url$/.test(key) || !value.trim() ? [] : [flat(value)];
    if (Array.isArray(value)) return value.flatMap((one) => textsOf(one, key));
    if (value && typeof value === 'object') return Object.entries(value).flatMap(([name, one]) => textsOf(one, name));
    return [];
}

describe('going from the list to a warning and back', () => {
    it('is another part each time, which comes from the side it lies on and starts at its top', async () => {
        const view = ref<SheetView>({ kind: 'list' });
        const host = mountPage({
            setup: () => () =>
                h(WarningSheet as Component, {
                    open: true,
                    view: view.value,
                    day: 0,
                    shown,
                    texts: { state: 'ok', fetched: NOW, warnings: [sent] } satisfies Texts,
                }),
        });
        await nextTick();
        const body = () => host.querySelector<HTMLElement>('[data-testid="map-warning"]')!;
        const list = body();
        // The sheet itself comes in as a dialog: the first view has no way of its own.
        expect(list.className).not.toMatch(/from-/);
        view.value = avalancheRegion(3003);
        await nextTick();
        const one = body();
        expect(one).not.toBe(list);
        expect(one.classList.contains('from-right')).toBe(true);
        expect(one.scrollTop).toBe(0);
        view.value = { kind: 'list' };
        await nextTick();
        expect(body()).not.toBe(one);
        expect(body().classList.contains('from-left')).toBe(true);
    });

    it('is just there when the sheet comes with it, also one that was closed on another view', async () => {
        const open = ref(true);
        const view = ref<SheetView>({ kind: 'list' });
        const host = mountPage({
            setup: () => () =>
                h(WarningSheet as Component, {
                    open: open.value,
                    view: view.value,
                    day: 0,
                    shown,
                    texts: { state: 'ok', fetched: NOW, warnings: [sent] } satisfies Texts,
                }),
        });
        await nextTick();
        open.value = false;
        await nextTick();
        open.value = true;
        view.value = avalancheRegion(3003);
        await nextTick();
        expect(host.querySelector('[data-testid="map-warning"]')!.className).not.toMatch(/from-/);
    });
});

describe('the whole warning', () => {
    it.each(LANGUAGES)('shows every text NVE sends, in %s', async (locale, messages) => {
        const { host, by } = await mountSheet({}, [locale, messages]);
        // The region's name is the dialog's title, over the part that scrolls.
        const all = flat(host.textContent!);
        // NVE's name of the warning's own level is said in the page's words at the top ("Danger level 3: Considerable").
        const { DangerLevelName: _, ...rest } = sent;
        const texts = textsOf(rest);
        expect(texts.length).toBeGreaterThan(40);
        for (const one of texts) {
            // A part of the mountain weather that has a name and no value is not listed.
            if (['Vindendring til', 'Tidsperiode start', 'Tidsperiode slutt', 'Styrke', 'Retning'].includes(one))
                continue;
            expect(all, one).toContain(one);
        }
        expect(by('map-warning-level')!.textContent).toContain(messages['warnings.level.3']);
        expect(by('map-warning-level')!.querySelector('.warning-badge')!.textContent!.trim()).toBe('3');
        expect(all).toContain(messages['warnings.safe']);
        expect(all).toContain(messages['map.warnings.credit']);
        // The English line is for the two languages NVE does not write in Norwegian.
        expect(all.includes(messages['warnings.english']!)).toBe(locale === 'en' || locale === 'es');
        expect(host.querySelector('.warning-main')!.getAttribute('lang')).toBe('nb');
        expect((by('map-warning-varsom') as HTMLAnchorElement).href).toContain('/2026-12-24');
        // None of NVE's pictures, and nothing else from another host but the link.
        expect(host.innerHTML).not.toContain('api01.nve.no');
        expect(host.querySelector('img')).toBeNull();
    });

    it('says of each text in which language it is, for NVE’s English answer has Norwegian in it', async () => {
        const english = forecastEn.find((one) => one.RegionId === 3003 && one.ValidFrom.startsWith('2026-12-24'))!;
        const warning = {
            ...english,
            // The one NVE wrote in Norwegian, in an answer that is in English.
            SnowSurface: 'Det er løs snø på toppen, og den ligger på et lag av skare.',
        } as unknown as NveWarning;
        const { host } = await mountSheet({ texts: { state: 'ok', warnings: [warning] } }, ['en', en]);
        expect(host.querySelector('.warning-main')!.getAttribute('lang')).toBe('en');
        const longs = [...host.querySelectorAll('.warning-long')].map((one) => [
            one.getAttribute('lang'),
            one.textContent!.trim().slice(0, 30),
        ]);
        expect(longs).toContainEqual(['nb', 'Det er løs snø på toppen, og d']);
        expect(longs).toContainEqual(['en', expect.any(String)]);
        // Our own words among NVE's are in the page's language.
        const cloud = [...host.querySelectorAll('dt')].find((one) => one.textContent === en['warnings.cloud'])!;
        expect(cloud.hasAttribute('lang')).toBe(false);
    });

    it('says which way the exposed slopes face and how high they are, in words beside the drawing', async () => {
        const problem = {
            ...(sent.AvalancheProblems as Array<Record<string, unknown>>)[0],
            ValidExpositions: '11000001',
            ExposedHeight1: 600,
            ExposedHeight2: 900,
            ExposedHeightFill: 4,
        };
        const { host, text } = await mountSheet({
            texts: { state: 'ok', warnings: [{ ...sent, AvalancheProblems: [problem] }] },
        });
        expect(text()).toContain('N, NØ, NV');
        expect(text()).toContain('Mellom 600 og 900 moh.');
        expect(host.querySelectorAll('.warning-aspects path.exposed')).toHaveLength(3);
    });

    it('lists a field NVE adds, so that nothing it sends is left out', async () => {
        const { text } = await mountSheet({
            texts: { state: 'ok', warnings: [{ ...sent, SomethingNew: 'A new sentence' }] },
        });
        expect(text()).toContain('SomethingNew');
        expect(text()).toContain('A new sentence');
    });

    it('heads the page with an emergency warning only when NVE has given one', async () => {
        const calm = await mountSheet();
        expect(calm.by('map-warning-emergency')).toBeNull();
        // It is still there to read, with the rest of what NVE sent.
        expect(calm.text()).toContain('Ikke gitt');
        unmountPages();

        const given = await mountSheet({
            texts: { state: 'ok', warnings: [{ ...sent, EmergencyWarning: 'Naturlig utløste skred ventes' }] },
        });
        expect(given.by('map-warning-emergency')!.textContent).toContain('Naturlig utløste skred ventes');
    });

    it('says not assessed as that, never as a low level', async () => {
        const { by } = await mountSheet({
            texts: { state: 'ok', warnings: [{ ...sent, DangerLevel: '0', AvalancheProblems: [] }] },
        });
        expect(by('map-warning-level')!.textContent).toContain(nb['warnings.level.0']);
        expect(by('map-warning-level')!.querySelector('.warning-badge')!.textContent!.trim()).toBe('–');
    });

    // Our list may lack a day or a region that NVE has warned of: what is missing is not told, never "no warning".
    it.each([
        ['nb', nb, 'Vi kan ikke si om det er'],
        ['nn', nn, 'Vi kan ikkje seie om det er'],
        ['en', en, 'It cannot be told whether there is'],
        ['es', es, 'No se puede saber si hay'],
    ] as const)('says in %s that a missing day or region cannot be told', (_, messages, untold) => {
        for (const key of ['warnings.note.no_day', 'warnings.unknown_region', 'warnings.flood.untold'] as const)
            expect(messages[key].startsWith(untold), key).toBe(true);
    });

    it('says what is not known', async () => {
        // A region the list does not name, on a day it has.
        const unknown = await mountSheet({ region: 3034, texts: { state: 'ok', warnings: [sent] } });
        expect(unknown.by('map-warning-level')!.textContent).toContain(nb['warnings.unknown']);
        expect(unknown.by('map-warning-unknown')!.textContent).toContain(nb['warnings.unknown_region']);
        expect(unknown.text()).toContain(nb['warnings.safe']);
        unmountPages();

        // The colour leads to Varsom when our server has no texts.
        const without = await mountSheet({ texts: { state: 'unavailable', warnings: [] } });
        expect(without.by('map-warning-level')!.textContent).toContain(nb['warnings.level.3']);
        expect(without.by('map-warning-no-text')!.textContent).toContain(nb['warnings.no_text']);
        expect((without.by('map-warning-varsom') as HTMLAnchorElement).href).toContain('varsom.no');
        unmountPages();

        const none = await mountSheet({
            shown: shownAll({
                avalanche: shownAvalanche({ state: 'unavailable', days: [], shapes: null, areas: false }),
            }),
        });
        expect(none.by('map-warning-unavailable')).not.toBeNull();
        expect(none.by('map-warning-level')).toBeNull();
    });

    it('never says there is no warning where the list has a level and the texts have none for it', async () => {
        const without = await mountSheet({ region: 3028, texts: { state: 'ok', warnings: [sent] } });
        expect(without.by('map-warning-level')!.textContent).toContain(nb['warnings.level.2']);
        expect(without.by('map-warning-no-text')!.textContent).toContain(nb['warnings.no_text']);
        expect(without.by('map-warning-unknown')).toBeNull();
        expect((without.by('map-warning-varsom') as HTMLAnchorElement).href).toContain('varsom.no');
    });

    it('moves to the new day at midnight in Norway while it stands open', async () => {
        const sheet = await mountSheet();
        const panel = mountVapor(WarningDays, { day: 0, testid: 'days' });
        const later = () => panel.querySelector('[data-testid="days-2"]')!.textContent!.trim();
        const head = () => sheet.by('map-warning-level')!.textContent!;
        expect(head()).toMatch(/torsdag 24\.? desember/);
        expect(head()).toContain(nb['warnings.level.3']);
        expect(later()).toMatch(/^lør\.? 26\.?$/);

        // 00:00:30 on the 25th in Norway: the 24th's warning has run out, and the 25th has no level for the region.
        vi.setSystemTime(Date.parse('2026-12-24T23:00:30Z'));
        look();
        await nextTick();
        expect(head()).toMatch(/fredag 25\.? desember/);
        expect(head()).toContain(nb['warnings.level.2']);
        expect(sheet.by('map-warning-text')).toBeNull();
        expect(later()).toMatch(/^søn\.? 27\.?$/);
    });

    it('does not show a warning that has run out since it was read', async () => {
        const sheet = await mountSheet({
            texts: { state: 'ok', warnings: [{ ...sent, ValidTo: '2026-12-24T12:30:00.000Z' }] },
        });
        expect(sheet.by('map-warning-text')).not.toBeNull();
        vi.setSystemTime(Date.parse('2026-12-24T13:00:00Z'));
        look();
        await nextTick();
        expect(sheet.by('map-warning-text')).toBeNull();
        expect(sheet.by('map-warning-no-text')).not.toBeNull();
    });

    it('lists every region the outlines or the texts know, unknown where the day has no level', async () => {
        const { host } = await mountSheet({
            region: null,
            day: 1,
            texts: { state: 'ok', warnings: [{ ...sent, RegionId: 3034, RegionName: 'Hardanger' }] },
        });
        const rows = rowsOf(host);
        expect(rows).toEqual([
            ['2', 'Nordenskiöld Land', nb['warnings.level.2']],
            ['?', 'Hardanger', nb['warnings.unknown']],
            ['?', 'Jotunheimen', nb['warnings.unknown']],
        ]);
    });

    it('lists what has no place inside a problem, an advice and the mountain weather', async () => {
        const [problem] = sent.AvalancheProblems as Array<Record<string, unknown>>;
        const [advice] = sent.AvalancheAdvices as Array<Record<string, unknown>>;
        const weather = sent.MountainWeather as Record<string, unknown>;
        const [type] = weather.MeasurementTypes as Array<Record<string, unknown>>;
        const [part] = type!.MeasurementSubTypes as Array<Record<string, unknown>>;
        const { text } = await mountSheet({
            texts: {
                state: 'ok',
                warnings: [
                    {
                        ...sent,
                        AvalancheProblems: [{ ...problem, NewOfProblem: 'problem-news' }],
                        AvalancheAdvices: [{ ...advice, NewOfAdvice: 'advice-news' }],
                        MountainWeather: {
                            ...weather,
                            NewOfWeather: 'weather-news',
                            MeasurementTypes: [{ ...type, MeasurementSubTypes: [{ ...part, NewOfPart: 'part-news' }] }],
                        },
                    },
                ],
            },
        });
        for (const news of ['problem-news', 'advice-news', 'weather-news', 'part-news']) expect(text()).toContain(news);
        expect(text()).toContain('AvalancheProblems 1: NewOfProblem');
    });

    it('keeps the heights of an unknown figure and the directions that are not eight, and the sensitivity’s label', async () => {
        const [first] = sent.AvalancheProblems as Array<Record<string, unknown>>;
        const { host, text } = await mountSheet({
            texts: {
                state: 'ok',
                warnings: [
                    {
                        ...sent,
                        AvalancheProblems: [
                            {
                                ...first,
                                ValidExpositions: '1100',
                                ExposedHeight1: 800,
                                ExposedHeight2: 0,
                                ExposedHeightFill: 7,
                                AvalTriggerSimpleName: 'Lett å løse ut',
                                AvalTriggerSensitivityName: 'Lett å løse ut\r\n',
                            },
                        ],
                    },
                ],
            },
        });
        const facts = [...host.querySelectorAll('.warning-problem dl > div')].map((row) =>
            [...row.children].map((cell) => cell.textContent!.trim()),
        );
        expect(facts).toContainEqual([nb['warnings.problem.height'], '0, 800 moh.']);
        expect(facts).toContainEqual([nb['warnings.problem.aspects'], '1100']);
        expect(facts).toContainEqual([nb['warnings.problem.sensitivity'], 'Lett å løse ut']);
        expect(text()).not.toContain(nb['warnings.problem.trigger']);
    });

    it('writes varsel as the neuter it is', () => {
        for (const messages of [nb, nn])
            for (const [key, value] of Object.entries(messages))
                if (key.includes('warnings.'))
                    expect(value, key).not.toMatch(/(^|\s)(ingen|inga) \p{L}*varsel(?!\p{L})/iu);
    });

    it('shows the list’s level over an older text’s, and says that the level has changed since', async () => {
        const text = (fetched: string): Texts => ({ state: 'ok', fetched, warnings: [{ ...sent, DangerLevel: '2' }] });
        const older = await mountSheet({ texts: text('2026-12-24T11:00:00.000Z') });
        expect(older.by('map-warning-level')!.textContent).toContain(nb['warnings.level.3']);
        expect(older.by('map-warning-text')).not.toBeNull();
        const line = older.by('map-warning-changed')!;
        expect(line.textContent).toContain('12:00');
        expect(line.querySelector('a')!.href).toContain('varsom.no');
        unmountPages();

        // A text from the list's own copy, or a newer one, keeps its level.
        const same = await mountSheet({ texts: text(NOW) });
        expect(same.by('map-warning-level')!.textContent).toContain(nb['warnings.level.2']);
        expect(same.by('map-warning-changed')).toBeNull();
    });

    it('says from when an old warning is', async () => {
        const { by } = await mountSheet({ texts: { state: 'old', fetched: NOW, warnings: [sent] } });
        expect(by('map-warning-old')!.textContent).toContain('24');
    });

    it('lists the regions by level, and takes a press on one or on a day', async () => {
        const { host, by, emitted } = await mountSheet({ region: null, texts: null });
        const rows = rowsOf(host);
        expect(rows).toEqual([
            ['3', 'Nordenskiöld Land', nb['warnings.level.3']],
            ['2', 'Jotunheimen', nb['warnings.level.2']],
        ]);
        by('map-warning-region-3028')!.click();
        by('map-warning-sheet-day-2')!.click();
        expect(emitted).toEqual({ view: [avalancheRegion(3028)], day: [2] });
        unmountPages();

        // The third day is not in this list: unknown, not an empty and calm list.
        const later = await mountSheet({ region: null, day: 2, texts: null });
        expect(later.by('map-warning-unknown')!.textContent).toContain(nb['warnings.note.no_day']);
    });
});

/** A real warning of August 2023 as our server would send it on the day of `NOW`. */
const held = (warning: (typeof floods | typeof landslides)[number]) =>
    ({
        ...warning,
        ValidFrom: '2026-12-24T06:00:00.000Z',
        ValidTo: '2026-12-25T05:59:00.000Z',
    }) as unknown as NveAreaWarning;
const RED = held(landslides.find((one) => one.Id === '525914')!);
const FLOOD = held(floods[0]!);

const one = (source: 'flood' | 'landslide', id: number): SheetView => ({ kind: 'one', source, id });
const listed = (warning: NveAreaWarning, area = String(warning.Area)) =>
    areaWarning(Number(warning.Id), Number(warning.ActivityLevel), area);
/** Both hazards with their warning and its area. */
const hazards = () =>
    shownAll({
        flood: shownHazard({ warnings: [listed(FLOOD)], shapes: outlines([Number(FLOOD.Id), 10, 60]) }),
        landslide: shownHazard({ warnings: [listed(RED)], shapes: outlines([525914, 10, 60]) }),
    });
const answered = (warning: NveAreaWarning, fetched = NOW): Texts<NveAreaWarning> => ({
    state: 'ok',
    fetched,
    warnings: [warning],
});
const fill = (text: string, values: Record<string, string | number>) =>
    text.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));

describe('a flood or landslide warning', () => {
    it.each(LANGUAGES)('shows every text NVE sends, in %s', async (locale, messages) => {
        for (const [source, warning] of [
            ['landslide', RED],
            ['flood', FLOOD],
        ] as const) {
            const { host, by } = await mountSheet(
                { view: one(source, Number(warning.Id)), shown: hazards(), texts: answered(warning) },
                [locale, messages],
            );
            const all = flat(host.textContent!);
            // The level's and the hazard's names are said in the page's words at the top.
            const { ActivityLevel, ...rest } = warning;
            for (const text of textsOf(rest)) expect(all, text).toContain(text);
            const level = (messages as Record<string, string>)[`warnings.hazard_level.${ActivityLevel}`]!;
            expect(by('map-warning-level')!.textContent).toContain(
                fill(messages[`warnings.${source}.here`]!, { level: ActivityLevel, name: level }),
            );
            expect(all).toContain(messages['warnings.safe']);
            expect(all).toContain(messages[`map.warnings.credit_${source}`]);
            expect(all).not.toContain(messages['map.warnings.credit']);
            expect(all.includes(messages['warnings.english']!)).toBe(locale === 'en' || locale === 'es');
            // The page of the warning's own day.
            expect((by('map-warning-varsom') as HTMLAnchorElement).href).toBe(
                'https://www.varsom.no/flom-og-jordskred/varsling/?date=2026-12-24',
            );
            expect(host.querySelector('img')).toBeNull();
            unmountPages();
        }
    });

    it('lists a field NVE adds, also inside an update or a county', async () => {
        const { text } = await mountSheet({
            view: one('landslide', 525914),
            shown: hazards(),
            texts: answered({
                ...RED,
                SomethingNew: 'A new sentence',
                CountyList: [{ Id: '33', Name: 'Buskerud', Note: 'county-news' }],
                MicroBlogPostList: [{ DateTime: '2026-12-24T10:00:00Z', Text: 'An update.', More: 'update-news' }],
                ImageUrlList: ['https://api01.nve.no/a-picture.png'],
            }),
        });
        for (const news of ['SomethingNew', 'A new sentence', 'county-news', 'update-news', 'An update.'])
            expect(text()).toContain(news);
        // A picture's address is words to read, never a picture that is loaded.
        expect(text()).toContain('api01.nve.no/a-picture.png');
        expect(document.querySelector('img')).toBeNull();
    });

    it('says when it has no area on the map', async () => {
        const without = shownAll({ landslide: shownHazard({ warnings: [listed(RED)], areas: false }) });
        const sheet = await mountSheet({ view: one('landslide', 525914), shown: without, texts: answered(RED) });
        expect(sheet.by('map-warning-mapless')!.textContent).toContain(nb['warnings.check_area']);
        unmountPages();
        const drawn = await mountSheet({ view: one('landslide', 525914), shown: hazards(), texts: answered(RED) });
        expect(drawn.by('map-warning-mapless')).toBeNull();
    });

    it('says a text cannot be had, and only then that a warning is gone', async () => {
        const view = one('landslide', 525914);
        const without = await mountSheet({ view, shown: hazards(), texts: { state: 'unavailable', warnings: [] } });
        expect(without.by('map-warning-level')!.textContent).toContain('4');
        expect(without.by('map-warning-no-text')).not.toBeNull();
        unmountPages();

        // Listed, and not among the texts: not to be had, never "no warning".
        const missing = await mountSheet({ view, shown: hazards(), texts: answered(FLOOD) });
        expect(missing.by('map-warning-no-text')).not.toBeNull();
        expect(missing.by('map-warning-gone')).toBeNull();
        unmountPages();

        // Neither in the list nor among the texts.
        const gone = await mountSheet({ view, shown: shownAll(), texts: answered(FLOOD) });
        expect(gone.by('map-warning-gone')!.textContent).toContain(nb['warnings.gone']);
        unmountPages();

        const down = shownAll({ landslide: shownHazard({ state: 'unavailable', areas: false }) });
        const none = await mountSheet({ view, shown: down, texts: null });
        expect(none.by('map-warning-unavailable')!.textContent).toContain(nb['warnings.landslide.unavailable']);
        expect(none.by('map-warning-level')).toBeNull();
    });

    it('says that the last warning called off is gone, not that its text cannot be had', async () => {
        const view = one('landslide', 525914);
        // The list is current and empty; the texts answer none, which reads as unavailable.
        for (const texts of [{ state: 'unavailable', warnings: [] } as const, null]) {
            const sheet = await mountSheet({ view, shown: shownAll(), texts: texts && { ...texts, warnings: [] } });
            expect(sheet.by('map-warning-gone')!.textContent).toContain(nb['warnings.gone']);
            expect(sheet.by('map-warning-no-text')).toBeNull();
            // Nothing heads it: no level of it is unknown.
            expect(sheet.by('map-warning-level')).toBeNull();
            expect(sheet.text()).not.toContain(nb['warnings.unknown']);
            expect(sheet.text()).not.toContain(nb['warnings.loading']);
            unmountPages();
        }

        // An old list cannot say so without a text to say it beside.
        const old = shownAll({ landslide: shownHazard({ state: 'old' }) });
        const unsaid = await mountSheet({ view, shown: old, texts: { state: 'unavailable', warnings: [] } });
        expect(unsaid.by('map-warning-gone')).toBeNull();
        expect(unsaid.by('map-warning-no-text')).not.toBeNull();
    });

    it('says that a warning no longer in the list is replaced or run out, over its text', async () => {
        const view = one('landslide', 525914);
        const replaced = await mountSheet({ view, shown: shownAll(), texts: answered(RED) });
        expect(replaced.by('map-warning-gone')!.textContent).toContain(nb['warnings.gone']);
        expect(replaced.by('map-warning-text')).not.toBeNull();
        unmountPages();

        const listedStill = await mountSheet({ view, shown: hazards(), texts: answered(RED) });
        expect(listedStill.by('map-warning-gone')).toBeNull();
    });

    it('shows the list’s level over an older text’s, and says that the level has changed since', async () => {
        const view = one('landslide', 525914);
        const older = await mountSheet({
            view,
            shown: hazards(),
            texts: answered({ ...RED, ActivityLevel: '2' }, '2026-12-24T11:00:00.000Z'),
        });
        expect(older.by('map-warning-level')!.textContent).toContain(nb['warnings.hazard_level.4']);
        expect(older.by('map-warning-changed')!.querySelector('a')!.href).toContain('flom-og-jordskred');
    });
});

describe('what is heard of the sheet', () => {
    const heard = (host: HTMLElement) =>
        [...host.querySelectorAll('[role="status"]')].map((box) => box.textContent!.trim()).filter(Boolean);

    /** A sheet whose texts come later: `come` gives them. */
    async function waiting(view: SheetView, all: Shown = shown) {
        const texts = ref<unknown>(null);
        const host = mountPage({
            setup: () => () =>
                h(WarningSheet as Component, { open: true, view, day: 0, shown: all, texts: texts.value }),
        });
        await nextTick();
        const boxes = [...host.querySelectorAll('[role="status"]')];
        const come = async (answer: unknown) => {
            texts.value = answer;
            await nextTick();
            // What is read out is what changes in a box that was there.
            expect([...host.querySelectorAll('[role="status"]')]).toEqual(boxes);
        };
        return { host, come };
    }

    const views = [
        ['an avalanche warning', avalancheRegion(3003), shown, sent],
        ['a landslide warning', { kind: 'one', source: 'landslide', id: 525914 } as SheetView, null, RED],
    ] as const;
    for (const [name, view, all, warning] of views) {
        it(`says that the text of ${name} is on its way, and that it has come`, async () => {
            const { host, come } = await waiting(view, all ?? hazards());
            expect(heard(host)).toEqual([nb['warnings.loading']]);
            await come({ state: 'ok', fetched: NOW, warnings: [warning] });
            expect(heard(host)).toEqual([nb['warnings.loaded']]);
            expect(host.querySelector('[data-testid="map-warning-text"]')).not.toBeNull();
        });

        it(`says that the text of ${name} cannot be had`, async () => {
            const { host, come } = await waiting(view, all ?? hazards());
            await come({ state: 'unavailable', warnings: [] });
            expect(heard(host)).toEqual([nb['warnings.no_text']]);
        });
    }

    it('says nothing of a text that was there as the warning opened', async () => {
        const { host } = await mountSheet();
        expect(heard(host)).toEqual([]);
    });

    it('has the number of each level in the lists, and no sign that only repeats the words', async () => {
        const all = shownAll({ flood: shownHazard({ warnings: [areaWarning(1, 2)] }) });
        const { host } = await mountSheet({ region: null, shown: all, texts: null });
        const badges = [...host.querySelectorAll('.warning-regions .warning-badge')];
        expect(badges.length).toBeGreaterThan(1);
        for (const badge of badges)
            expect(badge.hasAttribute('aria-hidden'), badge.textContent!).toBe(!/[1-5]/.test(badge.textContent!));
    });
});

describe('the list and what stands at one place', () => {
    it('lists each source by itself: its warnings of the day, that it has none, or that it is not to be had', async () => {
        const all = shownAll({
            flood: shownHazard({ warnings: [areaWarning(1, 2), areaWarning(2, 4, 'Deler av Sør-Norge')] }),
            landslide: shownHazard({ state: 'unavailable', areas: false }),
        });
        const sheet = await mountSheet({ region: null, shown: all, texts: null });
        expect(rowsOf(sheet.by('map-warning-flood')!)).toEqual([
            ['4', nb['warnings.hazard_level.4'], 'Deler av Sør-Norge'],
            ['2', nb['warnings.hazard_level.2'], 'Deler av Østlandet'],
        ]);
        expect(sheet.by('map-warning-landslide')!.textContent).toContain(nb['warnings.landslide.unavailable']);
        expect(rowsOf(sheet.by('map-warning-avalanche')!)).toHaveLength(2);
        for (const credit of ['credit', 'credit_flood', 'credit_landslide'] as const)
            expect(sheet.text()).toContain(nb[`map.warnings.${credit}`]);
        sheet.by('map-warning-area-2')!.click();
        expect(sheet.emitted.view).toEqual([one('flood', 2)]);
        unmountPages();

        // Another day has none of them, which is said, and is not the same as safe.
        const later = await mountSheet({ region: null, shown: all, texts: null, day: 2 });
        expect(later.by('map-warning-flood')!.textContent).toContain(nb['warnings.flood.none']);
    });

    it('says a warning found at a place is not to be had, not gone, when its source is not available', async () => {
        const sheet = await mountSheet({
            view: { kind: 'here', items: [{ source: 'flood', id: 9 }] },
            shown: shownAll({ flood: shownHazard({ state: 'unavailable' }) }),
            texts: null,
        });
        expect(sheet.text()).toContain(nb['warnings.flood.unavailable']);
        expect(sheet.text()).not.toContain(nb['warnings.gone']);
    });

    it('lists what a press found, and takes a press on one', async () => {
        const items = [
            { source: 'landslide', id: 525914 },
            { source: 'avalanche', id: 3003 },
        ] as const;
        const sheet = await mountSheet({ view: { kind: 'here', items: [...items] }, shown: hazards(), texts: null });
        expect(rowsOf(sheet.host)).toEqual([
            [
                '4',
                fill(nb['warnings.landslide.here'], { level: 4, name: nb['warnings.hazard_level.4'] }),
                'Deler av Sør-Norge',
            ],
            ['3', fill(nb['warnings.here.avalanche'], { level: 3, name: nb['warnings.level.3'] }), 'Nordenskiöld Land'],
        ]);
        // NVE's words for where are Norwegian, whatever the page is in. A region's name is a name.
        expect([...sheet.host.querySelectorAll('.warning-regions [lang]')].map((one) => one.textContent)).toEqual([
            'Deler av Sør-Norge',
        ]);
        expect(sheet.text()).toContain(nb['map.warnings.credit_landslide']);
        expect(sheet.text()).not.toContain(nb['map.warnings.credit_flood']);
        sheet.by('map-warning-here-avalanche-3003')!.click();
        expect(sheet.emitted.view).toEqual([avalancheRegion(3003)]);
    });

    it('says from when each old source is', async () => {
        const all = shownAll({
            flood: shownHazard({ state: 'old', warnings: [areaWarning(1)] }),
            landslide: shownHazard({ state: 'old', warnings: [areaWarning(2)] }),
        });
        const sheet = await mountSheet({ region: null, shown: all, texts: null });
        const olds = [...sheet.host.querySelectorAll('[data-testid="map-warning-old"]')].map(
            (line) => line.textContent,
        );
        expect(olds).toHaveLength(2);
        expect(olds.join(' ')).toContain('Flomvarsel hentet tor. 24. des.');
        expect(olds.join(' ')).toContain('Jordskredvarsel hentet tor. 24. des.');
    });

    it('says until when on a day a warning from the day before ends, in the list and at a place', async () => {
        const all = shownAll({ flood: shownHazard({ warnings: [areaWarning(1)] }) });
        const first = await mountSheet({ region: null, shown: all, texts: null });
        expect(first.by('map-warning-flood')!.textContent).not.toContain('06:59');
        unmountPages();

        const next = await mountSheet({ region: null, shown: all, texts: null, day: 1 });
        expect(rowsOf(next.by('map-warning-flood')!)).toEqual([
            ['2', nb['warnings.hazard_level.2'], 'Deler av Østlandet', 'til kl. 06:59'],
        ]);
        unmountPages();

        const view: SheetView = { kind: 'here', items: [{ source: 'flood', id: 1 }] };
        const pressed = await mountSheet({ view, shown: all, texts: null, day: 1 });
        expect(rowsOf(pressed.host)[0]).toEqual(expect.arrayContaining(['Deler av Østlandet', 'til kl. 06:59']));
        unmountPages();

        // Six in the morning in Norway on the 25th: today is that day.
        vi.setSystemTime(Date.parse('2026-12-25T05:00:00Z'));
        look();
        const here = await mountSheet({ view, shown: all, texts: null });
        expect(rowsOf(here.host)[0]).toEqual(expect.arrayContaining(['Deler av Østlandet', 'til kl. 06:59']));
    });

    it('cannot tell of a day the list has not spoken of, and links to Varsom for it', async () => {
        const all = shownAll({
            flood: shownHazard({ fetched: '2026-12-23T12:00:00.000Z' }),
            landslide: shownHazard({ state: 'old', warnings: [areaWarning(2)] }),
        });
        const sheet = await mountSheet({ region: null, shown: all, texts: null, day: 2 });
        for (const hazard of ['flood', 'landslide'] as const) {
            const part = sheet.by(`map-warning-${hazard}`)!;
            expect(part.textContent).toContain(nb[`warnings.${hazard}.untold`]);
            expect(part.textContent).not.toContain(nb[`warnings.${hazard}.none`]);
            expect(part.querySelector('a')!.href).toBe(
                'https://www.varsom.no/flom-og-jordskred/varsling/?date=2026-12-26',
            );
        }
    });

    it('does not say an area cannot be shown while it is on its way, nor point to counties that are not there', async () => {
        const view = one('landslide', 525914);
        const without = (more: Partial<Shown['landslide']> = {}) =>
            shownAll({ landslide: shownHazard({ warnings: [listed(RED)], areas: false, ...more }) });
        const waiting = await mountSheet({ view, shown: without({ pending: true }), texts: answered(RED) });
        expect(waiting.by('map-warning-mapless')).toBeNull();
        unmountPages();

        for (const texts of [null, answered({ ...RED, CountyList: [], MunicipalityList: [] })]) {
            const sheet = await mountSheet({ view, shown: without(), texts });
            expect(sheet.by('map-warning-mapless')!.textContent!.trim()).toBe(nb['warnings.area_not_shown']);
            unmountPages();
        }
    });

    it('says when a warning holds over one with no text, so that a morning is not read as the whole day', async () => {
        // Six in the morning in Norway on the 25th, the last day of a warning from the 24th.
        vi.setSystemTime(Date.parse('2026-12-25T05:00:00Z'));
        look();
        const all = shownAll({ flood: shownHazard({ warnings: [areaWarning(1)] }) });
        for (const texts of [null, { state: 'unavailable' as const, warnings: [] }]) {
            const sheet = await mountSheet({ view: one('flood', 1), shown: all, texts });
            expect(flat(sheet.by('map-warning-level')!.textContent!)).toMatch(
                /Gjelder .*24\. des\..*07:00.*25\. des\..*06:59/,
            );
            unmountPages();
        }
        // With the text, its own times say it, once.
        const sheet = await mountSheet({ view: one('landslide', 525914), shown: hazards(), texts: answered(RED) });
        expect(sheet.by('map-warning-level')!.textContent).not.toContain('Gjelder');
        expect(sheet.by('map-warning-text')!.textContent).toContain('Gjelder');
    });
});
