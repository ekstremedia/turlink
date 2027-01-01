// The finder's list in jsdom, in the real map screen over the real controller and route client (`route-finder-support.ts`): the
// public view first and the person's own lists only when the second is shown, the rows and their focus, every state's sentence and
// button, and whose data it is. The model's own rules are `tests/unit/route-finder.test.ts`; sizes and themes are looked at in a
// browser. The moved map, the preview, the drawing and the favourites have files of their own: Vitest shares its work among files.
import {
    map,
    VIEW,
    uuid,
    notice,
    row,
    page,
    preview,
    server,
    reply,
    component,
    settle,
    id,
    press,
    text,
    focused,
    key,
    searches,
    lineSays,
    ELSEWHERE,
    moveMap,
    asked,
    rested,
    held,
    typeName,
    scrolledTo,
    narrowWindow,
    mountFinder,
    tab,
    chosen,
    says,
} from './route-finder-support';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import MapScreen from '../../resources/js/components/map/MapScreen.vue';
import { routeFinderSource } from '../../resources/js/components/map/route-finder-source';
import { shareSheetSource } from '../../resources/js/components/map/share-sheet-source';
import nb from '../../lang/nb.json';
import { fakeMap } from '../unit/fake-map';
import { expectNoAutofill } from './autofill';
import { accountWith, setupMap } from './map-support';
import { mountPage } from './mount';
import { startLiveMap } from '../../resources/js/map/live';
import { farZoom } from '../../resources/js/map/route-paths';
import { routeSelection } from '../../resources/js/routes/selection';

describe('before the press', () => {
    afterEach(() => Reflect.deleteProperty(navigator, 'connection'));

    async function screen() {
        const asked = vi.fn(component);
        routeFinderSource.component = asked;
        const idle = vi.fn((job: () => void) => job());
        vi.stubGlobal('requestIdleCallback', idle);
        const harness = setupMap();
        await harness.ctl.init();
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        await settle();
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        const sign = (name: string) => id(host, 'map-find')!.dispatchEvent(new Event(name, { bubbles: true }));
        return { asked, idle, sign, host };
    }

    it('fetches the texts ahead with the code, once, and opening uses them', async () => {
        const texts = vi.fn(async () => ({}));
        shareSheetSource.texts = texts;
        const { sign, host } = await screen();
        map.started[0]!.onSettled!(VIEW);
        sign('pointerover');
        sign('focusin');
        expect(texts.mock.calls).toEqual([['/map/route-texts']]);
        await press(id(host, 'map-find'));
        await vi.waitFor(() => expect(id(host, 'route-finder')).not.toBeNull());
        expect(texts).toHaveBeenCalledTimes(1);
    });

    it('asks for the texts again at the press where the fetch ahead failed', async () => {
        const texts = vi.fn(async () => ({}));
        texts.mockRejectedValueOnce(new Error('offline'));
        shareSheetSource.texts = texts;
        const { sign, host } = await screen();
        sign('pointerover');
        await settle();
        await press(id(host, 'map-find'));
        await vi.waitFor(() => expect(id(host, 'route-finder')).not.toBeNull());
        expect(texts).toHaveBeenCalledTimes(2);
    });

    it('keeps the list lazy until the button is pointed at or focused', async () => {
        const { asked, idle, sign } = await screen();
        expect(asked).not.toHaveBeenCalled();
        map.started[0]!.onSettled!(VIEW);
        expect([idle.mock.calls.length, asked.mock.calls.length]).toEqual([0, 0]);
        map.started[0]!.onSettled!({ ...VIEW, west: 10.2, east: 10.27 });
        expect(idle).not.toHaveBeenCalled();
        // A finger's pointer is over the button as it touches it.
        sign('pointerover');
        sign('focusin');
        expect(asked).toHaveBeenCalledTimes(2);
        // Nothing is asked of the server but code.
        expect(server.asked.filter((request) => request.url.includes('/routes'))).toEqual([]);
    });

    it('fetches nothing ahead with the browser’s data saver on', async () => {
        Object.defineProperty(navigator, 'connection', { value: { saveData: true }, configurable: true });
        const texts = vi.spyOn(shareSheetSource, 'texts');
        const { asked, sign } = await screen();
        map.started[0]!.onSettled!(VIEW);
        sign('pointerover');
        sign('focusin');
        expect(asked).not.toHaveBeenCalled();
        expect(texts.mock.calls.filter(([url]) => url.endsWith('route-texts'))).toEqual([]);
    });

    it('asks for the map’s paths beside the first search, not after it', async () => {
        map.fake = fakeMap().live;
        server.queue.push(new Promise<Response>(() => {}));
        await mountFinder({ rows: false });
        await vi.waitFor(() => expect(searches()).toHaveLength(1));
        await vi.waitFor(() => expect(server.asked.map((request) => request.url)).toContain('/api/routes/map'));
    });
});

describe('the three views', () => {
    it('loads Mine when the collapsed phone sheet becomes visible in a wider window', async () => {
        const actual = window.matchMedia.bind(window);
        const phone = Object.assign(new EventTarget(), { matches: true });
        vi.stubGlobal('matchMedia', (query: string) => (query.includes('max-width') ? phone : actual(query)));
        const harness = setupMap({ discovered: accountWith(0) });
        const shared = vi.spyOn(harness.api, 'sharedTrips');
        const { host, ctl } = await mountFinder({ harness });
        routeSelection(ctl).state.level = 'small';
        await settle();
        expect(host.querySelector('.route-summary')).not.toBeNull();
        phone.matches = false;
        phone.dispatchEvent(new Event('change'));
        await settle();
        expect(host.querySelector('.route-summary')).toBeNull();
        expect(shared).not.toHaveBeenCalled();
        await press(tab(host, 'mine'));
        expect(shared).toHaveBeenCalledTimes(1);
    });

    it('filters tracks and shared heat walks by Mine even when the public routes layer is off', async () => {
        const matchTracks = vi.fn();
        map.fake = Object.assign(fakeMap().live, { matchTracks });
        const harness = setupMap({ discovered: accountWith(0) });
        const shared = { uuid: uuid(19), name: 'Bjørkestien', owner: { name: 'Furu' }, started_at_ms: 1700000000000 };
        harness.api.sharedTrips = async () => ({ status: 200, body: { trips: [shared], server_time: 'T' } });
        const { host, ctl } = await mountFinder({ harness });
        await press(tab(host, 'mine'));
        await vi.waitFor(() => expect(id(host, `map-trip-${shared.uuid}`)).not.toBeNull());
        const search = id(host, 'map-finder-search') as HTMLInputElement;
        async function enter(text: string) {
            search.value = text;
            search.dispatchEvent(new Event('input', { bubbles: true }));
            await settle();
        }
        await enter('Bjørk');
        expect(matchTracks).toHaveBeenLastCalledWith([shared.uuid]);
        ctl.setSetting('routes', false);
        await settle();
        expect(matchTracks).toHaveBeenLastCalledWith([shared.uuid]);
        await enter('Gran');
        expect(matchTracks).toHaveBeenLastCalledWith([]);
        await enter('Furu');
        expect(matchTracks).toHaveBeenLastCalledWith([shared.uuid]);
        await press(tab(host, 'public'));
        expect(matchTracks).toHaveBeenLastCalledWith(undefined);
    });

    it('open on the public one, and ask for and mark seen what is shared only when the second is shown', async () => {
        const harness = setupMap({ discovered: accountWith(4) });
        const shared = vi.spyOn(harness.api, 'sharedTrips');
        const screen = await mountFinder({ harness });
        expect(chosen(screen.host)).toEqual(['true', 'false', 'false']);
        expect(id(screen.host, 'map-finder-search')).toBeNull();
        expect(shared).not.toHaveBeenCalled();
        // The same count as on the bar's button.
        expect(text(screen.host, 'route-tab-badge')).toBe('2');
        expect(id(screen.host, 'route-tab-mine')!.textContent).toContain('2 venter');

        await press(tab(screen.host, 'mine'));
        await vi.waitFor(() => expect(shared).toHaveBeenCalledTimes(1));
        expect(id(screen.host, 'map-finder-search')).not.toBeNull();
        expect(id(screen.host, 'map-finder-add')).not.toBeNull();
        expect(id(screen.host, 'route-public')!.hidden).toBe(true);

        await press(tab(screen.host, 'public'));
        expect(id(screen.host, 'map-finder-search')).toBeNull();
        expect(id(screen.host, 'route-public')!.hidden).toBe(false);
        // Coming back asks nothing anew.
        expect(searches()).toHaveLength(1);
    });

    it('remember the chosen one and the activities while the page lives', async () => {
        const screen = await mountFinder();
        await press(id(screen.host, 'route-activities'));
        await press(id(screen.host, 'route-activity-skiing'));
        await press(tab(screen.host, 'mine'));
        await press(id(screen.host, 'map-finder-close'));
        await press(id(screen.host, 'map-find'));
        expect(chosen(screen.host)).toEqual(['false', 'true', 'false']);
        await press(tab(screen.host, 'public'));
        await vi.waitFor(() => expect(text(screen.host, 'route-activities')).toContain('2 valgt'));
    });

    it('are tabs of one panel, chosen with the arrows, Home and End, under the panel’s unseen heading', async () => {
        const screen = await mountFinder();
        document.body.append(screen.host);
        const tabs = id(screen.host, 'route-tabs')!;
        expect([tabs.getAttribute('role'), tabs.getAttribute('aria-label')]).toEqual([
            'tablist',
            nb['map.finder.tab_label'],
        ]);
        const panel = screen.host.querySelector('#map-finder-view')!;
        const heading = screen.host.querySelector('.map-finder-title h2')!;
        expect([heading.textContent, heading.className]).toEqual([nb['nav.find'], 'sr-only']);
        const said = () => [
            panel.getAttribute('role'),
            panel.getAttribute('aria-labelledby'),
            focused(),
            ['public', 'mine', 'favourites'].map((which) => tab(screen.host, which as 'mine').tabIndex).join(),
        ];
        for (const which of ['public', 'mine', 'favourites'] as const)
            expect(tab(screen.host, which).getAttribute('aria-controls')).toBe(panel.id);

        tab(screen.host, 'public').focus();
        for (const [name, at] of [
            ['ArrowRight', 'mine'],
            ['ArrowRight', 'favourites'],
            ['ArrowRight', 'public'],
            ['ArrowLeft', 'favourites'],
            ['ArrowLeft', 'mine'],
            ['Home', 'public'],
            ['End', 'favourites'],
        ] as const) {
            key(document.activeElement!, name);
            await settle();
            expect(said(), name).toEqual([
                'tabpanel',
                `map-finder-tab-${at}`,
                `route-tab-${at}`,
                at === 'public' ? '0,-1,-1' : at === 'mine' ? '-1,0,-1' : '-1,-1,0',
            ]);
        }
    });

    it('show the person’s own view when the public one cannot be brought, with a way to try again', async () => {
        narrowWindow();
        routeFinderSource.component = () => Promise.reject(new Error('gone'));
        const harness = setupMap();
        await harness.ctl.init();
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        await settle();
        await press(id(host, 'map-find'));
        await vi.waitFor(() => expect(id(host, 'map-finder-routes-retry')).not.toBeNull());
        expect(id(host, 'map-finder-routes-failed')!.textContent).toContain(nb['map.finder.routes_failed']);
        expect(id(host, 'map-finder-search')).not.toBeNull();

        routeFinderSource.component = component;
        document.body.append(host);
        id(host, 'map-finder-routes-retry')!.focus();
        await press(id(host, 'map-finder-routes-retry'));
        await vi.waitFor(() => expect(id(host, 'route-tabs')).not.toBeNull());
        expect(id(host, 'map-finder-routes-failed')).toBeNull();
        expect(id(host, 'map-finder-search')).toBeNull();
        expect(focused()).toBe('map-finder-close');
    });

    it('hand the focus on when they go because the public view cannot be brought', async () => {
        narrowWindow();
        // Each that asks for the view: the routes' host, and the favourites' once that view is shown.
        const refusals: Array<(why: Error) => void> = [];
        routeFinderSource.component = () => new Promise((_, reject) => refusals.push(reject));
        const harness = setupMap();
        await harness.ctl.init();
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        document.body.append(host);
        await settle();
        await press(id(host, 'map-find'));
        key(id(host, 'route-tabs')!.querySelector('[aria-selected="true"]')!, 'ArrowRight');
        await settle();
        expect(focused()).toBe('route-tab-mine');

        refusals.forEach((refuse) => refuse(new Error('gone')));
        await vi.waitFor(() => expect(id(host, 'route-tabs')).toBeNull());
        expect(focused()).toBe('map-finder-close');
    });

    it('start the person’s own list at its top when its search is another', async () => {
        const { host } = await mountFinder();
        await press(tab(host, 'mine'));
        const list = scrolledTo(id(host, 'map-finder-mine-view')!.querySelector('.map-finder-scroll')!, 400);
        const field = id(host, 'map-finder-search') as HTMLInputElement;
        field.value = 'sti';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        expect(list.scrollTop).toBe(0);
    });

    it('try again without waiting for a request for the texts that stalls', async () => {
        const texts = vi.fn(async () => ({}));
        texts.mockReturnValueOnce(new Promise(() => {}));
        shareSheetSource.texts = texts;
        routeFinderSource.component = () => Promise.reject(new Error('gone'));
        const harness = setupMap();
        await harness.ctl.init();
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        await settle();
        await press(id(host, 'map-find'));
        await vi.waitFor(() => expect(id(host, 'map-finder-routes-retry')).not.toBeNull());

        routeFinderSource.component = component;
        await press(id(host, 'map-finder-routes-retry'));

        await vi.waitFor(() => expect(id(host, 'route-tabs')).not.toBeNull());
    });

    it('open on the public one again after it could not be brought, asking nothing of the person’s own', async () => {
        routeFinderSource.component = () => Promise.reject(new Error('gone'));
        const harness = setupMap({ discovered: accountWith(4) });
        const shared = vi.spyOn(harness.api, 'sharedTrips');
        await harness.ctl.init();
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        await settle();
        await press(id(host, 'map-find'));
        await vi.waitFor(() => expect(id(host, 'map-finder-routes-retry')).not.toBeNull());
        await press(id(host, 'map-finder-close'));
        await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull(), { timeout: 2000 });

        routeFinderSource.component = () => new Promise(() => {});
        await press(id(host, 'map-find'));

        expect(id(host, 'map-finder-search')).toBeNull();
        expect(shared).not.toHaveBeenCalled();
    });
});

describe('the list', () => {
    it('has rows of today’s kind, names as text, and whose data it is', async () => {
        server.queue.push(
            reply(
                page([
                    row(1, { name: '<img src=x>' }),
                    row(2, {
                        label: 'numbered',
                        name: undefined,
                        number: '12a',
                        shape: 'network',
                        grade_state: 'mixed',
                        grade: 'demanding',
                    }),
                ]),
            ),
        );
        const screen = await mountFinder();
        const [first, second] = [1, 2].map((n) => id(screen.host, `route-row-${uuid(n)}`)!);
        expect(first!.querySelector('strong')!.textContent).toBe('<img src=x>');
        expect(first!.querySelector('img')).toBeNull();
        expect(first!.querySelector('svg path')!.getAttribute('d')).toBe('M0 0L240 240');
        expect(first!.textContent!.replace(/\s+/g, ' ')).toContain('640 m · Lett');
        expect(second!.querySelector('strong')!.textContent).toBe('Rute 12a');
        expect(second!.textContent!.replace(/\s+/g, ' ')).toContain('Krevende på det vanskeligste');

        expect(text(screen.host, 'route-area')).toBe('2 ruter i dette området');
        expect(text(screen.host, 'route-state')).toBe('2 ruter i dette området');
        expect(id(screen.host, 'route-state')!.getAttribute('role')).toBe('status');
        const credit = id(screen.host, 'route-credit')!;
        // The day of the data is not said under a list: an opened route and the map's credits say it.
        expect(credit.textContent!.replace(/\s+/g, ' ')).toContain(
            'Turrutebasen (ny fane) © Kartverket, bearbeidet av TurLink. CC BY 4.0 (ny fane)',
        );
        expect([...credit.querySelectorAll('a')].map((a) => [a.target, a.rel, a.getAttribute('href')])).toEqual([
            ['_blank', 'noreferrer', notice.source_url],
            ['_blank', 'noreferrer', notice.licence_url],
        ]);
        expectNoAutofill(id(screen.host, 'route-search') as HTMLInputElement);
        expect(id(screen.host, 'route-search')!.getAttribute('maxlength')).toBe('80');
    });

    it('follows the map to another area, whoever moved it', async () => {
        const screen = await mountFinder();
        expect(id(screen.host, 'route-search-here')).toBeNull();
        // As the first fix does, after the first answer: a move of the page's own.
        map.started[0]!.onSettled!(ELSEWHERE);
        await rested();
        expect(searches()).toHaveLength(2);
        expect(searches()[1]!.body!.box).toEqual([10.2, 60, 10.27, 60.02]);

        server.queue.push(reply(page([row(3)])));
        await moveMap({ ...VIEW, west: 10.3, east: 10.37 });
        // Not before the map has rested, and the rows stay meanwhile.
        expect([searches().length, id(screen.host, `route-row-${uuid(1)}`) !== null]).toEqual([2, true]);
        await asked(3);
        expect(searches()[2]!.body!.box).toEqual([10.3, 60, 10.37, 60.02]);
        await vi.waitFor(() => expect(id(screen.host, `route-row-${uuid(3)}`)).not.toBeNull());
    });

    it('asks nothing more for a map that rests where it was searched, however long', async () => {
        const screen = await mountFinder({ position: { lat: 60.01, lon: 10.095 } });
        expect(id(screen.host, 'route-nearby')).toBeNull();
        await moveMap(VIEW);
        await rested();
        expect(searches()).toHaveLength(1);
        expect(searches()[0]!.body!.box).toEqual([10.06, 60, 10.13, 60.02]);
    });

    it('sends no walk step by step while it follows the position, nor asks a server again that failed it', async () => {
        const screen = await mountFinder();
        screen.ctl.state.locate = 'follow';
        const step = async (east: number) => {
            map.started[0]!.onSettled!({ ...VIEW, west: VIEW.west + east, east: VIEW.east + east });
            await settle();
        };
        for (const east of [0.005, 0.015, 0.03]) await step(east);
        await rested();
        expect(searches()).toHaveLength(1);

        server.queue.push(reply({}, 503), reply({}, 503));
        await step(0.04);
        await asked(2);
        await says(screen.host, nb['routes.state.unavailable']);
        // Fixes that move nothing to speak of, with the server still failing.
        for (let fix = 0; fix < 10; fix++) await step(0.04);
        await rested();
        expect(searches()).toHaveLength(2);

        // Follows no more: a twentieth is another area again.
        screen.ctl.releaseFollow();
        await step(0.046);
        await asked(3);
    });

    it('follows the zoom buttons too', async () => {
        const screen = await mountFinder();
        await press(id(screen.host, 'map-zoom-in'));
        map.started[0]!.onSettled!({ ...VIEW, west: 10.08, east: 10.11, south: 60.005, north: 60.015 });
        await asked(2);
    });

    it('says in the field what is chosen: the one, all of them, or how many', async () => {
        const screen = await mountFinder();
        const button = id(screen.host, 'route-activities')!;
        const says = () => button.textContent!.replace(/\s+/g, ' ').trim();
        expect(says()).toBe('Aktiviteter: Gåtur');
        await press(button);
        await press(id(screen.host, 'route-activity-skiing'));
        // A screen reader is told which as well as how many.
        expect(says()).toBe('Aktiviteter: Gåtur, Ski, 2 valgt');
        expect(button.querySelector('.sr-only')!.textContent).toContain('Gåtur, Ski');
        await press(id(screen.host, 'route-all'));
        expect(says()).toBe('Aktiviteter: Alle');
    });

    it('offers to search again where the search was stopped', async () => {
        const screen = await mountFinder();
        screen.ctl.state.account = accountWith(0);
        await says(screen.host, nb['routes.state.ended']);
        expect(text(screen.host, 'route-retry')).toBe(nb['routes.search_again']);
        await press(id(screen.host, 'route-retry'));
        await vi.waitFor(() => expect(id(screen.host, `route-row-${uuid(1)}`)).not.toBeNull());
    });

    it('brings the rest by itself, and says how many in the heading', async () => {
        server.queue.push(reply({ ...page([row(1)], true), total: 2 }));
        let give!: (response: Response) => void;
        server.queue.push(new Promise<Response>((resolve) => (give = resolve)));
        const screen = await mountFinder();
        expect(text(screen.host, 'route-area')).toBe('2 ruter i dette området');
        expect(id(screen.host, 'route-coming')!.classList).toContain('route-now');
        give(reply({ ...page([row(2)]), total: 2 }));
        await vi.waitFor(() => expect(id(screen.host, `route-row-${uuid(2)}`)).not.toBeNull());
        expect(id(screen.host, 'route-coming')!.classList).not.toContain('route-now');
        expect(id(screen.host, 'route-next')).toBeNull();
    });

    it('that stops in the middle says so and gives one button for the rest', async () => {
        server.queue.push(reply(page([row(1)], true)), 'offline');
        const screen = await mountFinder();
        await says(screen.host, nb['routes.state.partial']);
        expect(text(screen.host, 'route-area')).toBe(nb['routes.area.view']);
        document.body.append(screen.host);
        id(screen.host, 'route-rest')!.focus();
        await press(id(screen.host, 'route-rest'));
        // The rest tells the first route again, which is in the list once.
        await vi.waitFor(() => expect(text(screen.host, 'route-area')).toBe('2 ruter i dette området'));
        expect(id(screen.host, 'route-rest')).toBeNull();
        // The button is gone: what stands under the last row has the focus.
        expect(focused()).toBe('route-end');
    });

    it('that is throttled after the first answer says when, and holds its button back till then', async () => {
        server.queue.push(reply(page([row(1)], true)), reply({}, 429, { 'retry-after': '7' }));
        const screen = await mountFinder();
        await says(screen.host, nb['routes.state.partial_wait'].replace('{seconds}', '7'));
        expect((id(screen.host, 'route-rest') as HTMLButtonElement).disabled).toBe(true);
        expect(id(screen.host, `route-row-${uuid(1)}`)).not.toBeNull();
    });

    it('keeps the focus on the same route when the map’s search makes the rows anew, else on the line', async () => {
        const screen = await mountFinder();
        document.body.append(screen.host);
        id(screen.host, `route-row-${uuid(2)}`)!.focus();
        server.queue.push(reply(page([row(3), row(2)])));
        await moveMap();
        await vi.waitFor(() => expect(id(screen.host, `route-row-${uuid(3)}`)).not.toBeNull(), { timeout: 3000 });
        await vi.waitFor(() => expect(focused()).toBe(`route-row-${uuid(2)}`));

        server.queue.push(reply(page([])));
        await moveMap(VIEW);
        await vi.waitFor(() => expect(focused()).toBe('route-line'), { timeout: 3000 });
    });

    it.each([
        ['narrow', true],
        ['wide', false],
    ])(
        'on Enter in a %s window: the field loses the focus (%s), never while the name is typed',
        async (width, away) => {
            if (width === 'narrow') narrowWindow();
            const screen = await mountFinder();
            document.body.append(screen.host);
            const field = id(screen.host, 'route-search') as HTMLInputElement;
            field.focus();
            field.value = 'Runde';
            field.dispatchEvent(new Event('input', { bubbles: true }));
            await vi.waitFor(() => expect(searches()).toHaveLength(2), { timeout: 2000 });
            await settle();
            expect(focused()).toBe('route-search');
            key(field, 'Enter');
            expect(focused() !== 'route-search').toBe(away);
        },
    );
});

describe('what a route is called', () => {
    const opened = async (more: object) => {
        server.queue.push(reply(page([row(1, more)])), reply(preview(more)));
        const screen = await mountFinder();
        const title = id(screen.host, `route-row-${uuid(1)}`)!.querySelector('strong')!.textContent;
        await press(id(screen.host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(screen.host, 'route-preview-reason')).not.toBeNull());
        return { screen, title };
    };
    const parts = 'Ruten har 3 deler som ikke henger sammen.';

    it('is its number where it has no name, in the row and over its preview, which says that it is in parts', async () => {
        const { screen, title } = await opened({
            label: 'numbered',
            name: undefined,
            number: '12a',
            shape: 'sections',
            sections: 3,
        });
        expect(title).toBe('Rute 12a');
        expect(text(screen.host, 'route-preview-title')).toBe('Rute 12a');
        expect(text(screen.host, 'route-preview-about')).toBe(parts);
    });

    it('says that a named route is in loose parts', async () => {
        const { screen } = await opened({ name: 'Stien', shape: 'sections', sections: 3 });
        expect(text(screen.host, 'route-preview-title')).toBe('Stien');
        expect(text(screen.host, 'route-preview-about')).toBe(parts);
    });

    it('is what kind of path it is where it has neither, which is not told as a route in parts', async () => {
        const { screen } = await opened({
            label: 'unnamed',
            name: undefined,
            activity: 'skiing',
            shape: 'sections',
            sections: 3,
        });
        expect(text(screen.host, 'route-preview-title')).toBe('Løype uten navn');
        expect(id(screen.host, 'route-preview-about')).toBeNull();
        // Nor in the line of facts, which says it of a named route.
        const facts = screen.host.querySelector('.route-quick')!.textContent!;
        expect(facts).toContain(nb['routes.activity.skiing']);
        expect(facts).not.toContain(nb['routes.shape.sections']);
    });
});

describe('the activities', () => {
    const pressed = (host: HTMLElement) =>
        [...id(host, 'route-chips')!.querySelectorAll<HTMLElement>('[aria-pressed="true"]')].map(
            (option) => option.dataset.testid,
        );
    /** The finder with the sheet open, in the page so that the focus is told. */
    async function opened() {
        const screen = await mountFinder();
        document.body.append(screen.host);
        const button = id(screen.host, 'route-activities')!;
        await press(button);
        return { ...screen, button };
    }
    const asked = () => searches().at(-1)!.body!.activities;

    it('open as a sheet of all of them and each, where none chosen is all', async () => {
        const { host, button } = await opened();
        expect(button.getAttribute('aria-expanded')).toBe('true');
        const sheet = id(host, 'route-chips')!;
        expect(sheet.querySelectorAll('button[aria-pressed]')).toHaveLength(9);
        const group = sheet.querySelector('[role="group"]')!;
        expect(group.getAttribute('aria-label')).toBe(nb['routes.activities.label']);
        // "All" stands above it.
        expect(group.querySelectorAll('button[aria-pressed]')).toHaveLength(8);
        expect(text(host, 'route-all')).toBe(nb['routes.activities.every']);
        expect(pressed(host)).toEqual(['route-activity-walking']);

        await press(id(host, 'route-all'));
        expect(pressed(host)).toEqual(['route-all']);
        // From all of them, one press chooses that one alone.
        await press(id(host, 'route-activity-skiing'));
        expect(pressed(host)).toEqual(['route-activity-skiing']);
        await press(id(host, 'route-activity-cycling'));
        expect(pressed(host)).toEqual(['route-activity-skiing', 'route-activity-cycling']);
        await vi.waitFor(() => expect(asked()).toEqual(['skiing', 'cycling']), { timeout: 2000 });
        await press(id(host, 'route-activity-cycling'));
        await press(id(host, 'route-activity-skiing'));
        expect(pressed(host)).toEqual(['route-all']);
        await vi.waitFor(() => expect(asked()).toHaveLength(8), { timeout: 2000 });
        // It stays open while it is chosen in.
        expect(button.getAttribute('aria-expanded')).toBe('true');
        for (const gone of ['route-clear', 'route-reset', 'route-walking']) expect(id(host, gone)).toBeNull();
    });

    it.each([
        ['Escape', (host: HTMLElement) => key(id(host, 'route-activity-skiing')!, 'Escape')],
        ['its button', (host: HTMLElement) => id(host, 'route-activities')!.click()],
        ['a press on the list behind it', (host: HTMLElement) => id(host, 'route-shade')!.click()],
    ])('close with %s, with the focus on the button, and the finder stays', async (how, close) => {
        const { host, ctl, button } = await opened();
        id(host, 'route-activity-skiing')!.focus();
        // jsdom's click moves no focus: the button has it as it would have from a press.
        if (how === 'its button') button.focus();
        close(host);
        await settle();
        expect([button.getAttribute('aria-expanded'), focused(), ctl.state.panel]).toEqual([
            'false',
            'route-activities',
            'finder',
        ]);
        expect(id(host, 'route-shade')).toBeNull();
        // The press on the list behind opened nothing.
        expect(id(host, 'route-preview')).toBeNull();
    });

    it('take the press on what is behind them for themselves', async () => {
        const { host, button } = await opened();
        const shade = id(host, 'route-shade')!;
        // A press that reached the document would close the sheet before its click, which would then fall on a row.
        shade.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        await settle();
        expect(button.getAttribute('aria-expanded')).toBe('true');
        expect(id(host, 'route-shade')).toBe(shade);
        // A press anywhere else does close it.
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        await settle();
        expect(button.getAttribute('aria-expanded')).toBe('false');
    });

    it('close when a name is typed, which keeps the focus, and when Tab leaves them', async () => {
        const { host, button } = await opened();
        const field = id(host, 'route-search') as HTMLInputElement;
        field.focus();
        expect(button.getAttribute('aria-expanded')).toBe('true');
        field.value = 'Runde';
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
        expect([button.getAttribute('aria-expanded'), focused()]).toEqual(['false', 'route-search']);

        await press(button);
        id(host, 'route-activity-other')!.focus();
        id(host, `route-row-${uuid(1)}`)!.focus();
        await settle();
        expect(button.getAttribute('aria-expanded')).toBe('false');
    });

    it('are a step of the screen’s own Escape, wherever the focus is', async () => {
        const { host, ctl, button } = await opened();
        (document.activeElement as HTMLElement | null)?.blur();
        key(document.body, 'Escape');
        await settle();
        expect([button.getAttribute('aria-expanded'), focused(), ctl.state.panel]).toEqual([
            'false',
            'route-activities',
            'finder',
        ]);
        (document.activeElement as HTMLElement).blur();
        key(document.body, 'Escape');
        await settle();
        expect(ctl.state.panel).toBe('none');
        expect(id(host, 'route-chips')).toBeNull();
    });

    it('left folded out do not take an Escape on the person’s own view', async () => {
        const screen = await mountFinder();
        document.body.append(screen.host);
        await press(id(screen.host, 'route-activities'));
        await press(tab(screen.host, 'mine'));
        tab(screen.host, 'mine').focus();
        key(tab(screen.host, 'mine'), 'Escape');
        await settle();
        expect(screen.ctl.state.panel).toBe('none');
    });
});

describe('each state', () => {
    it('says of a route’s preview that it is not marked and goes a way by boat, and of no row', async () => {
        server.queue.push(reply(page([row(1, { marking: 'unmarked', crossing: 'part', crossing_m: 140 })])));
        const screen = await mountFinder();
        const listed = id(screen.host, `route-row-${uuid(1)}`)!.textContent!;
        expect([listed.includes(nb['routes.marking.unmarked']), listed.includes('uten båt')]).toEqual([false, true]);
        const told = { marking: 'unmarked', crossing: 'part', crossing_m: 140, restrictions: [] };
        server.queue.push(reply(preview(told)));
        await press(id(screen.host, `route-row-${uuid(1)}`)!);
        await vi.waitFor(() => expect(text(screen.host, 'route-preview-restrictions')).toBe(nb['routes.boat.part']));
        const said = id(screen.host, 'route-preview')!.textContent!.replace(/\s+/g, ' ');
        expect(said).toContain(nb['routes.marking.unmarked']);
        expect(said).toContain('500 m uten båt');
    });

    it('asks for more of the name, not for a name, when one is typed and there are too many', async () => {
        const screen = await mountFinder();
        server.queue.push(reply({ message: 'api.error.search_too_broad' }, 409));
        typeName(screen.host, 'Testløypa');
        await says(screen.host, nb['routes.state.too_broad_name']);
        expect(screen.host.textContent).not.toContain(nb['routes.state.too_broad']);
    });

    const answered: Array<[string, () => Response | 'offline', string, string | null]> = [
        ['too many', () => reply({ message: 'api.error.search_too_broad' }, 409), 'routes.state.too_broad', null],
        ['unavailable', () => reply({}, 503), 'routes.state.unavailable', 'route-retry'],
        ['offline', () => 'offline', 'routes.state.offline', 'route-retry'],
        ['a bad answer', () => reply({ revision: 1 }), 'routes.state.broken', 'route-retry'],
        ['stale', () => reply({ message: 'api.error.search_stale' }, 409), 'routes.state.stale', 'route-retry'],
    ];
    it.each(answered)('%s is one sentence and at most one button', async (_, answer, key, button) => {
        server.queue.push(answer());
        const screen = await mountFinder({ rows: false });
        await says(screen.host, nb[key as keyof typeof nb]);
        const buttons = id(screen.host, 'route-public')!.querySelectorAll('.route-action');
        expect([...buttons].map((found) => (found as HTMLElement).dataset.testid)).toEqual(button ? [button] : []);
        expect(screen.host.textContent).not.toMatch(/api\.error|catalogue\.|routes\./);
    });

    it('that is throttled says the wait and holds its button back', async () => {
        server.queue.push(reply({}, 429, { 'retry-after': '30' }));
        const screen = await mountFinder({ rows: false });
        await says(screen.host, nb['routes.state.throttled'].replace('{seconds}', '30'));
        expect((id(screen.host, 'route-retry') as HTMLButtonElement).disabled).toBe(true);
    });

    it('that finds nothing offers a wider area, only on a press', async () => {
        const zoomOut = vi.fn();
        map.fake = { zoomOut };
        server.queue.push(reply(page([])));
        const screen = await mountFinder({ rows: false });
        await says(screen.host, nb['routes.state.empty']);
        expect(searches()).toHaveLength(1);
        // No rows, and the paths are on the map all the same: whose they are is said.
        expect(id(screen.host, 'route-credit')).not.toBeNull();
        document.body.append(screen.host);
        id(screen.host, 'route-widen')!.focus();
        await press(id(screen.host, 'route-widen'));
        expect(focused()).toBe('route-line');
        expect(zoomOut).toHaveBeenCalledOnce();
        expect(searches()).toHaveLength(1);
        await moveMap({ ...VIEW, west: 10.025, east: 10.165, south: 59.99, north: 60.03, zoom: 11 });
        await rested();
        expect(searches()).toHaveLength(2);
    });

    it.each([
        ['the view', null],
        ['the position', { lat: 60.01, lon: 10.095 }],
    ])('with a hidden zone over %s asks the same and lists the same as without one', async (_, position) => {
        const plain = await mountFinder({ position });
        const expected = [searches()[0]!.body, text(plain.host, 'route-results')];
        plain.host.remove();
        map.started.length = 0;
        server.asked.length = 0;

        const harness = setupMap();
        await harness.store.putZone({
            id: 1,
            lat: 60.01,
            lon: 10.095,
            radius: 500,
            shift: { bearing: 0, fraction: 0.3 },
        });
        const screen = await mountFinder({ harness, position });
        expect([searches()[0]!.body, text(screen.host, 'route-results')]).toEqual(expected);
        expect(screen.ctl.state.zones).toHaveLength(1);
    });

    it('of a walk stored as running suggests loading the page again', async () => {
        const screen = await mountFinder();
        await screen.store.putTrip({
            ...(await import('../unit/record-support')).tripRecord('w', 'guest'),
            running: true,
        });
        await press(id(screen.host, 'map-finder-close'));
        await press(id(screen.host, 'map-find'));
        await says(screen.host, nb['routes.state.recording_stored']);
        expect(id(screen.host, 'route-reload')).not.toBeNull();
    });

    it('of a map too large says to zoom in, and asks by itself when the view can be asked about', async () => {
        const screen = await mountFinder({ view: { ...VIEW, east: 18 }, rows: false });
        await says(screen.host, nb['routes.state.too_wide']);
        // The activities are at hand without a list too.
        expect(id(screen.host, 'route-activities')).not.toBeNull();
        expect(id(screen.host, 'route-area')).toBeNull();
        expect(searches()).toHaveLength(0);
        await moveMap(VIEW);
        await vi.waitFor(() => expect(id(screen.host, `route-row-${uuid(1)}`)).not.toBeNull(), { timeout: 3000 });
    });

    it('says that the rows are of the middle of a map too large as a whole', async () => {
        const screen = await mountFinder({ view: { ...VIEW, west: 9.0, south: 59.5, east: 14.0, north: 60.5 } });
        expect(text(screen.host, 'route-area')).toBe('2 ruter midt på kartet');
        expect(searches()[0]!.body!.box).toEqual([9.85, 59.175, 13.15, 60.825]);
    });

    it('waits for a map that is not there yet, and searches when it is', async () => {
        const screen = await mountFinder({ view: null, rows: false });
        await says(screen.host, nb['routes.state.waiting']);
        map.started[0]!.onSettled!(VIEW);
        await vi.waitFor(() => expect(id(screen.host, `route-row-${uuid(1)}`)).not.toBeNull());
    });

    it('of a map that cannot start says that there is no search without it', async () => {
        vi.mocked(startLiveMap).mockRejectedValueOnce(new Error('no WebGL'));
        const harness = setupMap();
        await harness.ctl.init();
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        await settle();
        await press(id(host, 'map-find'));
        await vi.waitFor(() => expect(id(host, 'route-finder')).not.toBeNull());
        await says(host, nb['routes.state.no_map']);
        expect(searches()).toHaveLength(0);
    });
});

describe('a name looked for in the whole catalogue', () => {
    /** The first `inArea` rows are in the area; the rest stand a degree north of its middle. */
    const named = (rows: number[], inArea: number) => ({
        ...page(
            rows.map((n, at) => (at < inArea ? row(n) : { ...row(n), marker: [10.095, 61.01], starts_inside: false })),
        ),
        total: rows.length,
        in_area: inArea,
    });
    const type = (host: HTMLElement, value: string) => {
        const field = id(host, 'route-search') as HTMLInputElement;
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const headings = (host: HTMLElement) =>
        [...host.querySelectorAll('.route-list h3 > :first-child')].map((found) => found.textContent!.trim());
    const listedUnder = (host: HTMLElement, heading: string) =>
        [...host.querySelectorAll(`[role="list"][aria-labelledby="${heading}"] [data-testid^="route-row-"]`)].map(
            (found) => (found as HTMLElement).dataset.testid,
        );
    async function searched(answer: object) {
        const screen = await mountFinder();
        server.queue.push(reply(answer));
        type(screen.host, 'Runde');
        await vi.waitFor(() => expect(searches()).toHaveLength(2), { timeout: 2000 });
        await settle();
        return screen;
    }

    it('lists those in the area, then the others under a heading of their own, each saying how far off', async () => {
        const { host } = await searched(named([3, 4, 5], 1));
        expect(headings(host)).toEqual(['1 rute i dette området', nb['routes.elsewhere']]);
        expect(listedUnder(host, 'route-heading')).toEqual([`route-row-${uuid(3)}`]);
        expect(listedUnder(host, 'route-elsewhere')).toEqual([`route-row-${uuid(4)}`, `route-row-${uuid(5)}`]);
        expect(text(host, `route-row-${uuid(4)}`)).toMatch(/111\skm unna/);
        expect(text(host, `route-row-${uuid(3)}`)).not.toContain('unna');
        // Both numbers are read out, and the line counts those in the area.
        await says(host, '1 rute i dette området. 2 ruter andre steder');
        expect(lineSays(host)).toBe('1 rute i dette området');
        expect(host.querySelectorAll('[data-testid="route-coming"]')).toHaveLength(1);
    });

    it('begins what is coming with no dot where nothing is counted before it', async () => {
        const screen = await mountFinder();
        server.queue.push(reply({ ...named([3, 4], 0), next_cursor: 'c1', total: 9 }));
        held();
        type(screen.host, 'Runde');
        await vi.waitFor(() => expect(id(screen.host, `route-row-${uuid(3)}`)).not.toBeNull(), { timeout: 2000 });
        expect(lineSays(screen.host)).toBe(nb['routes.coming']);
    });

    it('says nothing of an empty area where there are some elsewhere: the heading does', async () => {
        const { host } = await searched(named([3], 0));
        expect(headings(host)).toEqual([nb['routes.elsewhere']]);
        await says(host, '0 ruter i dette området. 1 rute andre steder');
        expect(host.textContent).not.toContain(nb['routes.state.empty_name_anywhere']);
        expect(lineSays(host)).toBe('');
        expect(host.querySelectorAll('[data-testid="route-coming"]')).toHaveLength(1);
    });

    it('that is nowhere says so, with one button for all the activities, which asks at once', async () => {
        const { host } = await searched(named([], 0));
        await says(host, nb['routes.state.empty_name_anywhere']);
        expect(id(host, 'route-widen')).toBeNull();
        expect(text(host, 'route-every-activity')).toBe(nb['routes.search_every']);
        document.body.append(host);
        server.queue.push(reply(named([], 0)));
        id(host, 'route-every-activity')!.focus();
        await press(id(host, 'route-every-activity'));
        expect(focused()).toBe('route-line');
        await vi.waitFor(() => expect(searches()).toHaveLength(3));
        expect(searches()[2]!.body!.activities).toHaveLength(8);
        // With every activity chosen there is nothing more to offer.
        await says(host, nb['routes.state.empty_name_anywhere']);
        expect(id(host, 'route-every-activity')).toBeNull();
    });

    it('looked for in the area alone says that it was not found here, and offers a wider one', async () => {
        const { host } = await searched(page([]));
        await says(host, nb['routes.state.empty_name']);
        expect(id(host, 'route-widen')).not.toBeNull();
        expect(id(host, 'route-every-activity')).toBeNull();
    });

    it('keeps the old parts while the next name is on its way', async () => {
        const { host } = await searched(named([3, 4], 1));
        let give!: (response: Response) => void;
        server.queue.push(new Promise<Response>((resolve) => (give = resolve)));
        type(host, 'Runder');
        await vi.waitFor(() => expect(lineSays(host)).toBe(nb['routes.state.searching']), { timeout: 2000 });
        expect(headings(host)).toEqual(['1 rute i dette området', nb['routes.elsewhere']]);
        give(reply(named([], 0)));
        await says(host, nb['routes.state.empty_name_anywhere']);
        expect(id(host, 'route-results')).toBeNull();
    });
});

describe('a map too far out for the paths', () => {
    const button = (fake: ReturnType<typeof fakeMap>) =>
        fake.container.querySelector<HTMLElement>('[data-testid="route-zoom-in"]');
    const offered = (fake: ReturnType<typeof fakeMap>) => !!button(fake) && !button(fake)!.hasAttribute('inert');

    it('offers to come in while the public list is on show, not over a preview or the person’s own view', async () => {
        const fake = fakeMap();
        fake.camera.zoom = 7;
        map.fake = fake.live;
        server.tiles = true;
        const harness = setupMap();
        const release = vi.spyOn(harness.ctl, 'releaseFollow');
        const { host } = await mountFinder({ harness });
        await vi.waitFor(() => expect(offered(fake)).toBe(true));
        expect(button(fake)!.textContent).toBe(nb['routes.zoom_in']);
        // The list and its search are as from near.
        expect(id(host, `route-row-${uuid(2)}`)).not.toBeNull();

        // A preview frames its route, which may be far out too.
        fake.state.framedZoom = 6;
        await press(id(host, `route-row-${uuid(1)}`));
        expect(fake.camera.zoom).toBe(6);
        expect(offered(fake)).toBe(false);
        await press(id(host, 'route-back'));
        await vi.waitFor(() => expect(offered(fake)).toBe(true));

        await press(tab(host, 'mine'));
        expect(offered(fake)).toBe(false);
        await press(tab(host, 'public'));
        await vi.waitFor(() => expect(offered(fake)).toBe(true));

        release.mockClear();
        button(fake)!.click();
        await settle();
        expect(release).toHaveBeenCalledTimes(1);
        // Past the cutoff, at the latitude the fake map stands on.
        expect(fake.camera.zoom).toBeGreaterThan(farZoom(92, fake.camera.lat));
        expect(offered(fake)).toBe(false);
    });
});
