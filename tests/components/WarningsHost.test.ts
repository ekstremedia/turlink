// The place of the warnings on the map screen (`components/map/WarningsHost.vue` with `WarningsOnMap.vue`, R52): the layer's code
// and texts fetched when it is first on, what the map's note says while they and the warnings are on their way, when they
// cannot be had, and when they are old, and which press is not for the warnings. What is drawn is
// `tests/unit/warnings-layer.test.ts`, what is asked `tests/unit/warnings.test.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { markRaw, reactive } from 'vue';
import { createScreenUi, type ScreenUi } from '../../resources/js/components/map/screen';
import WarningsHost from '../../resources/js/components/map/WarningsHost.vue';
import { warningsSource } from '../../resources/js/components/map/warnings-source';
import { createMapView } from '../../resources/js/map/view';
import nb from '../../lang/nb.json';
import { fakeMap } from '../unit/fake-map';
import { answerList, areaWarning, NOW, outlines, shapes, weatherWarning } from '../unit/warnings-support';
import { mountPage, unmountPages } from './mount';

const original = { ...warningsSource };

/** The page's own texts, as the map's document sends them: none of the warnings' notes. */
const pageTexts = Object.fromEntries(Object.entries(nb).filter(([key]) => !key.startsWith('warnings.')));
const ownTexts = Object.fromEntries(Object.entries(nb).filter(([key]) => key.startsWith('warnings.')));

/** What our server answers: replaced by a test. */
let list: () => Promise<Response>;
let shapesAnswer: () => Promise<Response>;
let wholes: () => Promise<Response>;

beforeEach(() => {
    vi.useFakeTimers({
        now: Date.parse(NOW),
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    list = async () => Response.json(answerList());
    shapesAnswer = async () => Response.json(shapes());
    wholes = async () => Response.json({ state: 'unavailable' });
    vi.stubGlobal('fetch', (url: string) =>
        url === '/api/warnings' ? list() : url.includes('/shapes/') ? shapesAnswer() : wholes(),
    );
    warningsSource.texts = async () => ownTexts;
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
    };
});
/** What the chip's sign says, its pieces put together as they are read. */
const saidOf = ({ ui }: { ui: Pick<ScreenUi, 'warnedHere'> }) =>
    ui.warnedHere!.sign!.said.map((part) => part.text).join('');

afterEach(() => {
    unmountPages();
    Object.assign(warningsSource, original);
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

/** The host on a screen with the warnings offered and switched `on`, and a map with no WebGL. */
function mount(on = true, at = { lat: 60, lon: 10, zoom: 8 }, weather = false) {
    const fake = fakeMap();
    const ui = createScreenUi();
    ui.warnings = true;
    const state = reactive({
        settings: { avalanche: on, flood: false, landslide: false },
        placing: null as object | null,
        recorder: { phase: 'idle' },
    });
    const review = reactive({ review: null as { trimming: boolean } | null, follow: null as object | null });
    const view = createMapView();
    view.live = () => fake.live;
    view.at = at;
    const host = mountPage(
        WarningsHost,
        { ctl: { state, trips: { state: review } }, ui, view, weather },
        { locale: 'nb', messages: pageTexts },
    );
    const by = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    /** A press in the region at 10–11 east. */
    const press = async () => {
        fake.fire('click', {
            lngLat: { lng: 10.5, lat: 60.5 },
            originalEvent: { target: fake.canvas },
            defaultPrevented: false,
        });
        await later(0);
    };
    return { fake, ui, view, state, review, by, press };
}

/** Lets the chunks, the answers and the screen arrive, and `ms` pass. */
async function later(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
}

/** The whole warning of the region at 10–11 east for the 24th and the 25th, as one edition has it. */
const edition = (fetched: string, level: string, words: string) =>
    Response.json({
        state: 'ok',
        fetched,
        warnings: [24, 25].map((day) => ({
            RegionId: 3003,
            RegionName: 'Nordenskiöld Land',
            DangerLevel: level,
            ValidFrom: `2026-12-${day - 1}T23:00:00.000Z`,
            ValidTo: `2026-12-${day}T22:59:59.000Z`,
            MainText: words,
        })),
    });

/** The list as a later answer of our server has it: read at `fetched`, with the 25th at `level`. */
const listAt = (fetched: string, level: number) => {
    const next = answerList();
    next.sources.avalanche.fetched = fetched;
    next.avalanche[1]!.levels['3003'] = level;
    return Response.json(next);
};

/** The sheet's parts, and its closing. */
function sheetOf(host: ReturnType<typeof mount>) {
    const head = () => host.by('map-warning-level')?.textContent ?? '';
    const read = () => host.by('map-warning')?.textContent ?? '';
    const close = async () => {
        document.querySelector<HTMLElement>('dialog .modal-head button')!.click();
        await later(1_000);
    };
    return { head, read, close };
}

const note = (by: (id: string) => HTMLElement | null) => by('map-warnings-note')?.textContent ?? '';

describe('the warnings on the map screen', () => {
    it('says they are on their way when they take long, and no longer when they are here', async () => {
        let answer: (response: Response) => void = () => {};
        list = () => new Promise<Response>((resolve) => (answer = resolve));
        const { by, fake } = mount();
        await later(0);
        expect(by('map-warnings-fetching')).toBeNull();
        // The box that is read out is there before its words: one that comes with them is not.
        const boxes = [...document.querySelectorAll('[role="status"]')];
        await later(1_000);
        expect(boxes).toContain(by('map-warnings-fetching')!.closest('[role="status"]'));
        expect(by('map-warnings-fetching')!.textContent).toContain(nb['map.warnings.fetching']);

        answer(Response.json(answerList()));
        await later(1_000);
        expect(by('map-warnings-fetching')).toBeNull();
        expect(fake.sources.has('warnings-areas')).toBe(true);
    });

    it('says so of the outlines too, and does not say they are not to be had while they are fetched', async () => {
        shapesAnswer = () => new Promise<Response>(() => {});
        const { by } = mount();
        await later(1_000);
        expect(by('map-warnings-fetching')).not.toBeNull();
        expect(by('map-warnings-note')).toBeNull();
    });

    it('says when the code cannot be had, and fetches it again when the network is back', async () => {
        let down = true;
        warningsSource.map = async () => {
            if (down) throw new Error('offline');
            return original.map();
        };
        const { by, fake } = mount();
        await later(1_000);
        expect(note(by)).toContain(nb['map.warnings.failed']);
        expect(by('map-warnings-fetching')).toBeNull();

        down = false;
        window.dispatchEvent(new Event('online'));
        await later(1_000);
        await vi.waitFor(() => expect(fake.sources.has('warnings-areas')).toBe(true));
        expect(by('map-warnings-note')).toBeNull();
    });

    it('says from when an old list is, and that a day without a forecast has none', async () => {
        const old = answerList();
        old.sources.avalanche.state = 'old';
        list = async () => Response.json(old);
        const { by, ui } = mount();
        await vi.waitFor(() => expect(note(by)).toContain('Snøskredvarsel hentet 24. des.'));

        // The third day is not in this list.
        ui.warningDay = 2;
        await later(0);
        expect(note(by)).toContain(nb['warnings.note.no_day']);
        // And the list is still the old one, which it goes on saying.
        expect(note(by)).toContain('Snøskredvarsel hentet 24. des.');
    });

    it('opens no warning for a press that places a zone or cuts a trip', async () => {
        const { by, press, state, review, fake } = mount();
        await vi.waitFor(() => expect(fake.sources.has('warnings-areas')).toBe(true));

        state.placing = {};
        await press();
        state.placing = null;
        review.review = { trimming: true };
        await press();
        await later(1_000);
        expect(by('map-warning')).toBeNull();

        review.review = null;
        await press();
        await vi.waitFor(() => expect(by('map-warning')).not.toBeNull());
    });

    it('never shows a text kept from before the list on the map', async () => {
        wholes = async () => edition(NOW, '2', 'Words of the evening.');
        const screen = mount();
        const sheet = sheetOf(screen);
        await vi.waitFor(() => expect(screen.fake.sources.has('warnings-areas')).toBe(true));
        await screen.press();
        await vi.waitFor(() => expect(sheet.read()).toContain('Words of the evening.'));
        await sheet.close();

        // The next morning: the list has come with a higher level, the texts do not come through.
        vi.setSystemTime(Date.parse('2026-12-25T08:00:00Z'));
        list = async () => listAt('2026-12-25T07:00:00.000Z', 4);
        wholes = () => new Promise<Response>(() => {});
        await later(60_000);
        await screen.press();
        expect(sheet.head()).toContain(nb['warnings.level.4']);
        expect(sheet.read()).not.toContain('Words of the evening.');
        expect(sheet.read()).toContain(nb['warnings.loading']);
        expect(screen.by('map-warning-no-text')).toBeNull();
    });

    it('takes the answer to the latest request, not an earlier one that comes late', async () => {
        let slow: (response: Response) => void = () => {};
        wholes = () => new Promise<Response>((resolve) => (slow = resolve));
        const screen = mount();
        const sheet = sheetOf(screen);
        await vi.waitFor(() => expect(screen.fake.sources.has('warnings-areas')).toBe(true));
        await screen.press();
        await vi.waitFor(() => expect(sheet.read()).toContain(nb['warnings.loading']));

        // A newer list while the sheet stands open. The answer to its texts is from a copy older than the list, as NVE's
        // English may be: it is still the server's answer for this list.
        list = async () => listAt('2026-12-24T12:05:00.000Z', 4);
        wholes = async () => edition('2026-12-24T12:01:00.000Z', '4', 'Words of the newer edition.');
        await later(5 * 60_000);
        await vi.waitFor(() => expect(sheet.read()).toContain('Words of the newer edition.'));

        slow(edition(NOW, '2', 'Words of the older edition.'));
        await later(0);
        expect(sheet.read()).toContain('Words of the newer edition.');
        expect(sheet.read()).not.toContain('Words of the older edition.');
    });

    it('does not say a text cannot be fetched while it is being fetched again', async () => {
        const screen = mount();
        const sheet = sheetOf(screen);
        await vi.waitFor(() => expect(screen.fake.sources.has('warnings-areas')).toBe(true));
        await screen.press();
        await vi.waitFor(() => expect(screen.by('map-warning-no-text')).not.toBeNull());
        await sheet.close();

        wholes = () => new Promise<Response>(() => {});
        await screen.press();
        expect(screen.by('map-warning-no-text')).toBeNull();
        expect(sheet.read()).toContain(nb['warnings.loading']);
    });

    it('keeps the areas when the layer is switched off and on while they fade', async () => {
        const { fake, state } = mount();
        await vi.waitFor(() => expect(fake.sources.has('warnings-areas')).toBe(true));

        state.settings.avalanche = false;
        await later(50);
        state.settings.avalanche = true;
        await later(2_000);
        expect(fake.sources.has('warnings-areas')).toBe(true);
        expect(fake.layers.get('warnings-edge')!['line-opacity']).toBe(0.9);
    });
});

describe('what is warned where the map looks', () => {
    /** The middle of the region at 10–11 east (level 3 today, 2 tomorrow), of the one at 12–13 (level 2), and no region. */
    const WARNED = { lat: 60.5, lon: 10.5, zoom: 12 };
    const CALM = { lat: 60.5, lon: 12.5, zoom: 12 };
    const NOWHERE = { lat: 59, lon: 5, zoom: 12 };

    /** The host with the layer off, and what was asked of our server. */
    function watching(at = WARNED) {
        const asked: string[] = [];
        const answer = globalThis.fetch;
        vi.stubGlobal('fetch', (url: string) => (asked.push(url), answer(url)));
        const screen = mount(false, at);
        const here = () => screen.ui.warnedHere;
        const title = () => here()?.rows.map((row) => `${row.title}, ${row.place}`);
        return { ...screen, asked, here, title };
    }

    it('asks once the map stands close enough, the same wherever it looks, and draws nothing', async () => {
        for (const at of [WARNED, CALM, { ...NOWHERE, zoom: 8 }]) {
            const screen = watching({ ...at, zoom: 7 });
            await later(1_000);
            expect(screen.asked).toEqual([]);
            expect(screen.here()).toBeNull();
            screen.view.at = at;
            await later(1_000);
            expect(screen.asked).toEqual(['/api/warnings', '/api/warnings/shapes/aaa']);
            expect(screen.fake.sources.has('warnings-areas')).toBe(false);
            unmountPages();
        }
    });

    it('gives the sign and the row at level 3, and says that no warning is not the same as safe', async () => {
        const screen = watching();
        await later(1_000);
        expect(screen.title()).toEqual(['Snøskredfare 3: Betydelig, Nordenskiöld Land']);
        expect(screen.here()!.sign).toMatchObject({
            level: 3,
            count: 1,
        });
        expect(saidOf(screen)).toBe('Snøskredfare 3: Betydelig, Nordenskiöld Land');
        expect(screen.here()!.notes).toEqual([]);
        expect(screen.here()!.foot).toMatchObject({
            safe: nb['warnings.safe'],
            credits: [{ text: nb['map.warnings.credit_short'] }],
        });

        screen.view.at = NOWHERE;
        await later(0);
        expect(screen.here()).toMatchObject({ sign: null, rows: [], notes: [] });
        expect(screen.here()!.foot).toEqual({ safe: nb['warnings.safe'], credits: [] });

        // Zoomed out there is no "here".
        screen.view.at = { ...WARNED, zoom: 7 };
        await later(0);
        expect(screen.here()).toBeNull();
    });

    it('gives a row below level 3 and no sign, and the row opens the whole warning', async () => {
        const screen = watching(CALM);
        await later(1_000);
        expect(screen.title()).toEqual(['Snøskredfare 2: Moderat, Jotunheimen']);
        expect(screen.here()!.sign).toBeNull();
        expect(screen.here()!.foot!.credits.map((one) => one.text)).toEqual([nb['map.warnings.credit_short']]);
        screen.here()!.rows[0]!.open();
        await vi.waitFor(() => expect(screen.by('map-warning-level')).not.toBeNull());
        expect(screen.by('map-warning-level')!.textContent).toContain('Faregrad 2');
    });

    it('gives no row at level 0, which is every region all summer', async () => {
        const summer = answerList();
        summer.avalanche[0]!.levels = { '3003': 0, '3028': 0 };
        list = async () => Response.json(summer);
        const screen = watching();
        await later(1_000);
        expect(screen.here()).toMatchObject({ sign: null, rows: [], notes: [] });
        expect(screen.here()!.foot).toEqual({ safe: nb['warnings.safe'], credits: [] });
    });

    it('says not available, never nothing, where it cannot be told', async () => {
        list = async () => Response.json({ sources: { avalanche: { state: 'unavailable' } } });
        const screen = watching(CALM);
        await later(1_000);
        expect(screen.here()).toMatchObject({ sign: null, rows: [], foot: null });
        expect(screen.here()!.notes[0]!.text).toBe(nb['warnings.note.unavailable']);
        expect(screen.here()!.notes[0]!.href).toContain('varsom.no');
        // The layer is off: the map itself says nothing.
        expect(screen.by('map-warnings-note')).toBeNull();
    });

    it('moves to the new day at midnight, and takes the sign with what has run out', async () => {
        const screen = watching();
        await later(1_000);
        expect(screen.here()!.sign).not.toBeNull();
        // 00:01 on the 25th in Norway: level 2 there, a row and no sign.
        await later(Date.parse('2026-12-24T23:01:00Z') - Date.now());
        expect(screen.here()).toMatchObject({ sign: null, rows: [{ level: 2 }], notes: [] });
        // The 26th is in no list.
        await later(24 * 3_600_000);
        expect(screen.here()!.notes[0]!.text).toBe(nb['warnings.note.unavailable']);
    });

    it('says from when an old list is, beside the sign and in its name', async () => {
        const old = answerList();
        old.sources.avalanche.state = 'old';
        list = async () => Response.json(old);
        const screen = watching();
        await later(1_000);
        expect(screen.here()!.notes[0]!.text).toContain('hentet 24. des.');
        expect(saidOf(screen)).toContain('hentet 24. des.');
        expect(screen.here()!.sign!.level).toBe(3);
    });

    it('opens today’s warning from the sign, whatever day the map showed', async () => {
        const screen = watching();
        await later(1_000);
        screen.ui.warningDay = 2;
        screen.here()!.sign!.open();
        await vi.waitFor(() => expect(screen.by('map-warning-level')).not.toBeNull());
        expect(screen.ui.warningDay).toBe(0);
        expect(screen.by('map-warning-level')!.textContent).toContain('Faregrad 3');
    });

    it('asks one list for the sign and the layer together, and keeps the sign when the layer goes off', async () => {
        const screen = watching();
        screen.state.settings.avalanche = true;
        await later(1_000);
        expect(screen.fake.sources.has('warnings-areas')).toBe(true);
        screen.state.settings.avalanche = false;
        await later(1_000);
        screen.state.settings.avalanche = true;
        await later(1_000);
        expect(screen.asked.filter((url) => url === '/api/warnings')).toHaveLength(1);
        screen.state.settings.avalanche = false;
        await later(6 * 60_000);
        expect(screen.here()!.sign).not.toBeNull();
        expect(screen.asked.filter((url) => url === '/api/warnings')).toHaveLength(2);
    });

    it('tells the panel that the warnings could not be loaded, with no note on a map with the layer off', async () => {
        let down = true;
        warningsSource.map = async () => {
            if (down) throw new Error('offline');
            return original.map();
        };
        const screen = watching();
        await later(1_000);
        expect(screen.here()).toMatchObject({ sign: null, rows: [], notes: [{ text: nb['map.warnings.failed'] }] });
        expect(screen.by('map-warnings-note')).toBeNull();

        down = false;
        await later(61_000);
        screen.view.at = { ...WARNED };
        await later(1_000);
        await vi.waitFor(() => expect(screen.here()!.sign).not.toBeNull());
    });
});

describe('the flood and landslide warnings on the map', () => {
    /** Where the list's warnings have their outlines: one square each, side by side. */
    const drawn = async () => Response.json(outlines([1, 10, 60], [2, 12, 60]));

    /** The host with both hazard layers on, the list answering `next`, and every toast it says. */
    function watching(next: ReturnType<typeof answerList>, at = { lat: 60.5, lon: 10.5, zoom: 12 }) {
        list = async () => Response.json(next);
        const screen = mount(false, at);
        screen.state.settings.flood = true;
        screen.state.settings.landslide = true;
        const say = vi.spyOn(screen.ui, 'say');
        const lines = () =>
            [...(screen.by('map-warnings-note')?.querySelectorAll('p') ?? [])].map((line) => ({
                text: line.querySelector('span')!.textContent,
                href: line.querySelector('a')?.href,
            }));
        return { ...screen, say, lines };
    }

    it('says once, in passing, that the chosen day has no warning of either', async () => {
        const screen = watching(answerList());
        await later(1_000);
        expect(screen.say.mock.calls).toEqual([[nb['warnings.none_both'], 'map-warnings-none']]);
        expect(screen.by('map-warnings-note')).toBeNull();
        await later(11 * 60_000);
        expect(screen.say).toHaveBeenCalledTimes(1);
        screen.ui.warningDay = 1;
        await later(0);
        screen.ui.warningDay = 0;
        await later(0);
        expect(screen.say).toHaveBeenCalledTimes(2);
    });

    it('says it cannot be told for a day more than two days after the list was read', async () => {
        const next = answerList();
        next.sources.flood.fetched = '2026-12-23T12:00:00.000Z';
        const screen = watching(next);
        screen.ui.warningDay = 2;
        await later(1_000);
        expect(screen.lines()).toEqual([
            {
                text: nb['warnings.flood.untold'],
                href: 'https://www.varsom.no/flom-og-jordskred/varsling/?date=2026-12-26',
            },
        ]);
        // The other list was read today, and can say it.
        expect(screen.say.mock.calls).toEqual([[nb['warnings.landslide.none'], 'map-warnings-none']]);
    });

    it('says from when an old list is, and that it cannot tell of a day it has nothing for', async () => {
        const next = answerList('aaa', [areaWarning(1)]);
        next.sources.flood.state = 'old';
        next.sources.landslide = { state: 'unavailable' } as never;
        shapesAnswer = drawn;
        const screen = watching(next);
        await later(1_000);
        expect(screen.lines().map((line) => line.text)).toEqual([
            expect.stringMatching(/^Flomvarsel hentet 24\. des\./),
            nb['warnings.landslide.unavailable'],
        ]);
        expect(screen.lines()[1]!.href).toContain('flom-og-jordskred');

        screen.ui.warningDay = 2;
        await later(1_000);
        expect(screen.lines().map((line) => line.text)).toContain(nb['warnings.flood.untold']);
        expect(screen.say).not.toHaveBeenCalled();
    });

    it('says from when an old list is while its outlines are still on their way', async () => {
        const next = answerList('aaa', [areaWarning(1)]);
        next.sources.flood.state = 'old';
        shapesAnswer = () => new Promise<Response>(() => {});
        const screen = watching(next);
        screen.ui.routeLine = { lines: [], whole: true, lost: false };
        await later(1_000);
        const old = expect.stringMatching(/^Flomvarsel hentet 24\. des\./);
        expect(screen.lines().map((line) => line.text)).toContainEqual(old);
        const along = screen.ui.warnedAlong!.notes.map((one) => one.text);
        expect(along).toContainEqual(old);
        expect(along).toContain(nb['map.warnings.fetching']);
        expect(along).not.toContain(nb['warnings.route.none']);
    });

    it('says which warning is not on the map, with one button to the list, and counts it everywhere', async () => {
        shapesAnswer = async () => Response.json({ type: 'FeatureCollection', features: [] });
        const screen = watching(answerList('aaa', [areaWarning(1, 3)], [areaWarning(2)]));
        await later(1_000);
        expect(screen.lines().map((line) => line.text)).toEqual([
            nb['warnings.flood.no_area'],
            nb['warnings.landslide.no_area'],
        ]);
        expect(document.querySelectorAll('[data-testid="map-warnings-read"]')).toHaveLength(1);
        const row = { area: { text: 'Deler av Østlandet', lang: 'nb' }, place: nb['warnings.no_map_area'] };
        expect(screen.ui.warnedHere!.rows).toEqual([expect.objectContaining(row), expect.objectContaining(row)]);
        expect(screen.say).not.toHaveBeenCalled();

        screen.by('map-warnings-read')!.click();
        await vi.waitFor(() => expect(screen.by('map-warning-area-1')).not.toBeNull());
        expect(screen.by('map-warning-area-2')).not.toBeNull();
    });

    it('draws nothing again for a tick or a list that changes nothing', async () => {
        shapesAnswer = drawn;
        const next = answerList('aaa', [areaWarning(1)]);
        const screen = watching(next);
        screen.state.settings.avalanche = true;
        await later(1_000);
        const spies = ['warnings-areas', 'warnings-flood-areas'].map((source) =>
            vi.spyOn(screen.fake.sources.get(source)!, 'setData'),
        );
        await later(60_000);
        await later(6 * 60_000);
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();

        next.flood = [areaWarning(1, 4)];
        await later(5 * 60_000);
        expect(spies[1]).toHaveBeenCalledTimes(1);
        expect(spies[0]).not.toHaveBeenCalled();
    });

    it('says until when on the last morning of a warning from the day before', async () => {
        shapesAnswer = drawn;
        const screen = watching(answerList('aaa', [areaWarning(1)]));
        // Six in the morning in Norway on the 25th.
        vi.setSystemTime(Date.parse('2026-12-25T05:00:00Z'));
        await later(1_000);
        expect(screen.ui.warnedHere!.rows.map((row) => row.place)).toEqual(['til kl. 06:59']);
        expect(saidOf(screen)).toContain('til kl. 06:59');
    });
});

/** `answerList` with a forecast for all three days of both regions, at these levels of 3003's. */
function threeDays(levels = [3, 2, 1]) {
    const next = answerList();
    next.avalanche = ['23', '24', '25'].map((before, at) => ({
        date: `2026-12-${Number(before) + 1}`,
        from: `2026-12-${before}T23:00:00.000Z`,
        to: `2026-12-${Number(before) + 1}T22:59:59.000Z`,
        levels: { '3003': levels[at]!, '3028': 0 },
    }));
    return next;
}

/** A route west to east at 60.5 north: `from` to `to` degrees. */
const routeLine = (from: number, to: number, more: { whole?: boolean; lost?: boolean } = {}) =>
    markRaw({
        lines: [
            [
                [from, 60.5],
                [to, 60.5],
            ] as Array<[number, number]>,
        ],
        whole: true,
        lost: false,
        ...more,
    });

describe('the warnings through a walk', () => {
    it.each([
        ['a walk is recorded', (screen: ReturnType<typeof mount>) => (screen.state.recorder.phase = 'recording')],
        ['a route is followed', (screen: ReturnType<typeof mount>) => (screen.review.follow = {})],
    ])('are fetched, kept and their sheet made ready as soon as %s', async (_, begin) => {
        const asked: string[] = [];
        const answer = globalThis.fetch;
        vi.stubGlobal('fetch', (url: string) => {
            asked.push(url);
            return answer(url);
        });
        const put = vi.fn(async () => {});
        const remove = vi.fn(async () => true);
        vi.stubGlobal('caches', { open: async () => ({ put, match: async () => undefined }), delete: remove });
        const sheet = vi.fn(original.sheet);
        warningsSource.sheet = sheet;
        // Every layer off and the map too far out for a "here".
        const screen = mount(false, { lat: 60, lon: 10, zoom: 5 });
        await later(1_000);
        expect([asked, sheet.mock.calls]).toEqual([[], []]);

        begin(screen);
        await later(1_000);
        await vi.waitFor(() => expect(put).toHaveBeenCalled());
        expect(asked).toEqual(['/api/warnings', '/api/warnings/shapes/aaa', '/api/warnings/texts/avalanche/nb']);
        expect(sheet).toHaveBeenCalledOnce();
        expect(screen.by('map-warning')).toBeNull();
    });
});

describe("the sheet's code ahead of a press", () => {
    afterEach(() => void delete (navigator as { connection?: unknown }).connection);

    /** The host on a map with a "here", with what was asked for of the sheet's code. */
    async function watched(on: boolean, saveData = false) {
        if (saveData) Object.defineProperty(navigator, 'connection', { value: { saveData }, configurable: true });
        const sheet = vi.fn(original.sheet);
        warningsSource.sheet = sheet;
        const screen = mount(on);
        await later(1_000);
        return { ...screen, sheet };
    }

    it('is fetched once an area can be pressed, and opens nothing', async () => {
        const screen = await watched(true);
        expect(screen.sheet).toHaveBeenCalled();
        expect(screen.by('map-warning')).toBeNull();
    });

    it("waits, with every layer off, for the layers panel's or the forecast's rows", async () => {
        const screen = await watched(false);
        expect(screen.sheet).not.toHaveBeenCalled();
        screen.ui.weatherOpen = true;
        await later(0);
        expect(screen.sheet).toHaveBeenCalledOnce();
    });

    it('is left to the press with data saver on', async () => {
        const screen = await watched(true, true);
        screen.ui.weatherOpen = screen.ui.layersOpen = true;
        await later(0);
        expect(screen.sheet).not.toHaveBeenCalled();
    });
});

describe('the warnings along a previewed route', () => {
    /** The host with no layer on and the map too far out for a "here", and what was asked of our server. */
    function previewing(next = threeDays()) {
        const asked: string[] = [];
        list = async () => Response.json(next);
        const answer = globalThis.fetch;
        vi.stubGlobal('fetch', (url: string) => {
            asked.push(url);
            return answer(url);
        });
        const screen = mount(false, { lat: 60, lon: 10, zoom: 5 });
        const said = () => screen.ui.warnedAlong!;
        const notes = () => said().notes.map((note) => note.text);
        return { ...screen, asked, said, notes };
    }

    it('asks nothing until a route is previewed, and then the same whichever it is', async () => {
        const west = previewing();
        await later(1_000);
        expect([west.asked, west.ui.warnedAlong]).toEqual([[], null]);
        west.ui.routeLine = routeLine(10.2, 10.4);
        await later(1_000);
        const asked = [...west.asked];
        expect(asked).toEqual(['/api/warnings', '/api/warnings/shapes/aaa']);
        west.ui.routeLine = routeLine(30, 31);
        await later(1_000);
        expect(west.asked).toEqual(asked);
        unmountPages();

        const away = previewing();
        away.ui.routeLine = routeLine(30, 31);
        await later(1_000);
        expect(away.asked).toEqual(asked);
    });

    it('lists what the line crosses with its days, and opens the whole warning on its worst day', async () => {
        const screen = previewing(threeDays([1, 4, 2]));
        screen.ui.routeLine = routeLine(9.5, 11.5);
        await later(1_000);
        expect(screen.said().title).toBe(nb['warnings.route.title']);
        expect(screen.said().rows.map(({ level, title, place, days }) => [level, title, place, days])).toEqual([
            [4, 'Snøskredfare 4: Stor', 'Nordenskiöld Land', 'I dag: 1 · I morgen: 4 · lør. 26.: 2'],
        ]);
        expect(screen.said().foot!.safe).toBe(nb['warnings.safe']);
        expect(screen.said().foot!.credits.map((one) => one.href)).toEqual(['https://www.varsom.no/']);

        screen.said().rows[0]!.open();
        await vi.waitFor(() => expect(screen.by('map-warning')).not.toBeNull());
        expect(screen.ui.warningDay).toBe(1);
        expect(screen.by('map-warning')!.getAttribute('aria-label')).toBe('Nordenskiöld Land');
        expect(screen.by('map-warning-level')!.textContent).toContain('Faregrad 4');
    });

    it('lists flood and landslide with the morning they end, and one with no area on every route', async () => {
        shapesAnswer = async () => Response.json(shapes());
        const next = threeDays([0, 0, 0]);
        next.flood = [areaWarning(1, 3, 'Ved Glomma')];
        next.sources.flood = { state: 'ok', fetched: NOW };
        const screen = previewing(next);
        screen.ui.routeLine = routeLine(30, 31);
        await later(1_000);
        expect(screen.said().rows.map(({ title, place, lang, days }) => [title, place, lang, days])).toEqual([
            [
                'Flomfare 3: Oransje nivå',
                'Ved Glomma',
                'nb',
                `I dag · I morgen til kl. 06:59 · ${nb['warnings.no_map_area']}`,
            ],
        ]);
    });

    it('says there is none only of the whole line, and until then that it is on its way or not to be had', async () => {
        const screen = previewing(threeDays([0, 0, 0]));
        screen.ui.routeLine = routeLine(10.2, 10.4, { whole: false });
        await later(1_000);
        expect(screen.notes()).toEqual([nb['warnings.route.line']]);

        screen.ui.routeLine = routeLine(10.2, 10.4, { whole: false, lost: true });
        await later(0);
        expect(screen.notes()).toEqual([nb['warnings.route.line_lost']]);
        expect(screen.said().notes[0]!.href).toContain('varsom.no');

        expect(screen.said().none).toBeUndefined();

        screen.ui.routeLine = routeLine(10.2, 10.4);
        await later(0);
        expect([screen.notes(), screen.said().none]).toEqual([[], nb['warnings.route.none']]);
        expect(screen.said().foot).toEqual({ safe: nb['warnings.safe'], credits: [] });

        screen.ui.routeLine = null;
        await later(0);
        expect(screen.ui.warnedAlong).toBeNull();
    });

    it('says which source cannot be had and which days cannot be told, and never that there is none', async () => {
        const next = threeDays([0, 0, 0]);
        next.sources.flood = { state: 'unavailable', fetched: NOW };
        next.avalanche.pop();
        const screen = previewing(next);
        screen.ui.routeLine = routeLine(10.2, 10.4);
        await later(1_000);
        expect(screen.notes()).toEqual([
            'Snøskred: Vi vet ikke om ruta krysser et varsel (lør. 26.).',
            nb['warnings.flood.unavailable'],
        ]);
        expect(screen.said().notes.every((note) => note.href!.includes('varsom.no'))).toBe(true);
        expect(screen.said().notes.map(({ kind }) => kind)).toEqual(['Snøskred', 'Flom']);
        expect(screen.said().none).toBeUndefined();
    });

    it('says of an old list from when it is, and not that there is none', async () => {
        const next = threeDays([0, 0, 0]);
        next.sources.avalanche.state = 'old';
        const screen = previewing(next);
        screen.ui.routeLine = routeLine(10.2, 10.4);
        await later(1_000);
        expect(screen.notes()).toHaveLength(1);
        expect(screen.notes()[0]).toContain('Snøskredvarsel hentet 24. des.');
        expect(screen.said().none).toBeUndefined();
    });

    it('says so where the warnings’ own code cannot be had, and lists them once it can', async () => {
        let down = true;
        warningsSource.map = async () => {
            if (down) throw new Error('offline');
            return original.map();
        };
        const screen = previewing();
        screen.ui.routeLine = routeLine(9.5, 11.5);
        await later(1_000);
        expect(screen.notes()).toEqual([nb['map.warnings.failed']]);
        expect(screen.said().notes[0]!.href).toBe('https://www.varsom.no/');
        expect(screen.said().foot).toBeNull();

        down = false;
        window.dispatchEvent(new Event('online'));
        await later(1_000);
        await vi.waitFor(() => expect(screen.said().rows).toHaveLength(1));
    });
});

describe('MET’s weather warnings on the map screen', () => {
    const HERE = { lat: 60.5, lon: 10.5, zoom: 12 };
    const fire = weatherWarning('met-1', { from: '2026-12-24T06:00:00.000Z', to: '2026-12-25T18:00:00.000Z' });
    const listed = (warnings = [fire], source: object = { state: 'ok', fetched: NOW, shapes: 'e7' }) => {
        const answer = threeDays([0, 0, 0]);
        return { ...answer, sources: { ...answer.sources, weather: source }, weather: warnings };
    };

    function watching(next: unknown, weather = true) {
        list = async () => Response.json(next);
        shapesAnswer = async () => Response.json(shapes());
        const answer = globalThis.fetch;
        vi.stubGlobal('fetch', (url: string) =>
            url.endsWith('/shapes/e7') ? Promise.resolve(Response.json(outlines(['met-1', 10, 60]))) : answer(url),
        );
        return mount(false, HERE, weather);
    }

    it('gives the sign and a row in MET’s words, with MET’s credit, and draws nothing', async () => {
        const screen = watching(listed());
        await later(1_000);
        const here = screen.ui.warnedHere!;
        expect(here.rows.map(({ title, area, place }) => [title, area, place])).toEqual([
            ['Skogbrannfare 2: Gult nivå', { text: 'Deler av Østlandet', lang: 'nb' }, 'til fre. kl. 19:00'],
        ]);
        expect(here.sign).toMatchObject({ level: 2, count: 1 });
        expect(here.sign!.said).toContainEqual({ text: 'Deler av Østlandet', lang: 'nb' });
        expect(here.foot!.credits).toEqual([
            { text: nb['warnings.weather.credit_short'], href: 'https://www.met.no/' },
        ]);
        expect(screen.fake.sources.has('warnings-areas')).toBe(false);

        here.rows[0]!.open();
        await vi.waitFor(() => expect(screen.by('map-warning')).not.toBeNull());
        expect(screen.by('map-warning')!.getAttribute('aria-label')).toBe(nb['warnings.event.forest_fire']);
        expect(screen.by('map-warning-varsom')).toBeNull();
        expect(screen.by('map-warning-met')!.getAttribute('href')).toContain('met.no');
    });

    it('says it is not available where the site has it and it fails, and nothing of it where the site has not', async () => {
        for (const next of [listed([], { state: 'unavailable' }), answerList()]) {
            const screen = watching(next);
            await later(1_000);
            expect(screen.ui.warnedHere!.notes).toContainEqual({
                text: nb['warnings.weather.unavailable'],
                href: expect.stringContaining('met.no'),
                site: 'met.no',
            });
            unmountPages();
        }
        const off = watching(answerList(), false);
        await later(1_000);
        expect(JSON.stringify(off.ui.warnedHere)).not.toMatch(/met\.no|vær/i);
    });

    it('lists it on a route with its days, and names weather among what was looked at only where it was', async () => {
        const screen = watching(listed());
        screen.view.at = { lat: 60, lon: 10, zoom: 5 };
        const line = [[[9.5, 60.5] as [number, number], [11.5, 60.5] as [number, number]]];
        screen.ui.routeLine = { lines: line, whole: true, lost: false };
        await later(1_000);
        const said = screen.ui.warnedAlong!;
        expect(said.rows.map(({ title, place, lang, days }) => [title, place, lang, days])).toEqual([
            ['Skogbrannfare 2: Gult nivå', 'Deler av Østlandet', 'nb', 'I dag · I morgen · til fre. kl. 19:00'],
        ]);
        expect(said.foot!.credits.map((one) => one.text)).toEqual([nb['warnings.weather.credit_short']]);

        screen.ui.routeLine = {
            lines: [
                [
                    [30, 60.5],
                    [31, 60.5],
                ],
            ],
            whole: true,
            lost: false,
        };
        await later(0);
        expect(screen.ui.warnedAlong).toMatchObject({ rows: [], notes: [], none: nb['warnings.route.none_weather'] });
    });

    const line = [[[9.5, 60.5] as [number, number], [11.5, 60.5] as [number, number]]];

    it('says in words that a warning has no area and that its colour is unknown, at the place and on a route', async () => {
        // No outline has this id, and nobody here knows its colour.
        const screen = watching(listed([{ ...fire, id: 'met-9', level: 0, to: undefined }]));
        screen.ui.routeLine = { lines: line, whole: true, lost: false };
        await later(1_000);

        const [row] = screen.ui.warnedHere!.rows;
        expect(row).toMatchObject({ level: 0, title: 'Skogbrannfare: ukjent nivå' });
        expect(row!.place).toBe('slutt ikke oppgitt · ukjent hvor det gjelder');
        expect(screen.ui.warnedHere!.sign).toMatchObject({ level: 0, count: 1 });
        expect(saidOf(screen)).toContain('ukjent nivå');
        const [crossing] = screen.ui.warnedAlong!.rows;
        // A colour nobody here knows puts the sign up, so it is loud in the panel too.
        expect(crossing).toMatchObject({ level: 0, title: 'Skogbrannfare: ukjent nivå', loud: true });
        expect(crossing!.days).toBe('I dag · I morgen · lør. 26. · slutt ikke oppgitt · ukjent hvor det gjelder');
    });

    it('leaves one that begins tomorrow off today’s sign, and names on a route the days it holds', async () => {
        const tomorrow = { ...fire, from: '2026-12-25T06:00:00.000Z', to: '2026-12-25T18:00:00.000Z' };
        const screen = watching(listed([tomorrow]));
        screen.ui.routeLine = { lines: line, whole: true, lost: false };
        await later(1_000);

        expect(screen.ui.warnedHere?.sign ?? null).toBeNull();
        expect(screen.ui.warnedHere?.rows ?? []).toEqual([]);
        expect(screen.ui.warnedAlong!.rows.map(({ days }) => days)).toEqual([
            'I morgen · fra fre. kl. 07:00 til fre. kl. 19:00',
        ]);
    });
});
