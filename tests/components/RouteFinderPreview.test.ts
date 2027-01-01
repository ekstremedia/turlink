// The finder's preview of one route: what it says, its warnings, and whether and how the route may be followed
// (`route-finder-support.ts`).
import {
    screens,
    map,
    VIEW,
    uuid,
    notice,
    summary,
    row,
    page,
    preview,
    server,
    reply,
    settle,
    id,
    press,
    text,
    focused,
    key,
    searches,
    held,
    narrowWindow,
    mountFinder,
} from './route-finder-support';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { DIM } from '../../resources/js/map/pointing';
import type { ScreenUi } from '../../resources/js/components/map/screen';
import { shareSheetSource } from '../../resources/js/components/map/share-sheet-source';
import nb from '../../lang/nb.json';
import { fakeMap } from '../unit/fake-map';
import { haversine } from '../unit/record-support';
import { setupMap } from './map-support';
import { answer, iso, NOON, nowcast } from '../unit/weather-support';

beforeEach(() => {
    // jsdom has the dialog element (the menu's) but not its modal behaviour.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});

describe('the warnings along the preview', () => {
    const dates = [0, 1, 2].map((ahead) =>
        new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Oslo' }).format(Date.now() + ahead * 86_400_000),
    );
    /** Level 2 in a region around the preview's line, on all three days, and no flood or landslide warning. */
    const list = {
        sources: {
            avalanche: { state: 'ok', fetched: new Date().toISOString(), shapes: 'aaa' },
            flood: { state: 'ok', fetched: new Date().toISOString() },
            landslide: { state: 'ok', fetched: new Date().toISOString() },
        },
        flood: [],
        landslide: [],
        avalanche: dates.map((date) => ({
            date,
            from: `${date}T00:00:00.000Z`,
            to: `${date}T23:59:59.000Z`,
            levels: { '3003': 2 },
        })),
    };
    const ring = [
        [10, 59.9],
        [10.2, 59.9],
        [10.2, 60.1],
        [10, 60.1],
        [10, 59.9],
    ];
    const shapes = {
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                id: 3003,
                properties: { name: 'Jotunheimen', type: 'A' },
                geometry: { type: 'MultiPolygon', coordinates: [[ring]] },
            },
        ],
    };
    /** Our server's answers about the warnings beside its routes. */
    function warned(told: object = list) {
        const routes = globalThis.fetch;
        vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
            if (!url.startsWith('/api/warnings')) return routes(url, init);
            server.asked.push({ url });
            return reply(url === '/api/warnings' ? told : shapes);
        });
    }
    const warnings = () => server.asked.filter((asked) => asked.url.startsWith('/api/warnings'));

    it('lists them before Follow, from the coarse line until the whole one is here, and goes with the preview', async () => {
        warned();
        const screen = await mountFinder({ warnings: true });
        expect(warnings()).toEqual([]);
        const answers = server.queue;
        answers.push(reply(preview({ id: uuid(1), follow: true, follow_reason: undefined })));
        const whole = held();
        await press(id(screen.host, `route-row-${uuid(1)}`));
        const part = () => id(screen.host, 'route-warnings')!;
        await vi.waitFor(() => expect(id(screen.host, 'route-warning')).not.toBeNull());
        expect(part().textContent).toContain(nb['warnings.route.line']);
        expect(part().textContent).toContain(nb['warnings.safe']);
        const strip = id(screen.host, 'route-warned')!;
        expect(strip.textContent).toContain(nb['warnings.safe']);
        // The rows are closed at first: what they hold is read out.
        expect(text(screen.host, 'route-warnings-state')).toMatch(/^Snøskredfare 2: Moderat, .+\. .*hele/i);
        expect(text(screen.host, 'route-warning')).toContain('Snøskredfare 2: Moderat');
        expect(text(screen.host, 'route-warning')).toContain('Jotunheimen');
        const order = strip.compareDocumentPosition(id(screen.host, 'route-follow')!);
        expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        whole(reply({ revision: '12', id: uuid(1), exact: true, lines: preview().preview.lines, notice }));
        // The strip says all there is by then, so the row under the description, which told of the coarse line, is gone.
        await vi.waitFor(() => expect(part()).toBeNull());
        expect(id(screen.host, 'route-warning')).not.toBeNull();

        await press(id(screen.host, 'route-back'));
        await vi.waitFor(() => expect(id(screen.host, 'route-warned')).toBeNull());
    });

    it('reads out that there are none, and in the same breath that this does not mean safe', async () => {
        warned({ ...list, avalanche: list.avalanche.map((one) => ({ ...one, levels: { '3003': 0 } })) });
        const screen = await mountFinder({ warnings: true });
        const said = () => text(screen.host, 'route-warnings-state');
        server.queue.push(reply(preview({ id: uuid(1), follow: true, follow_reason: undefined })));
        const whole = held();
        await press(id(screen.host, `route-row-${uuid(1)}`));
        whole(reply({ revision: '12', id: uuid(1), exact: true, lines: preview().preview.lines, notice }));
        await vi.waitFor(() =>
            expect(said()).toBe(`${nb['routes.preview.no_warnings']}. ${nb['routes.preview.not_safe']}.`),
        );
        expect(id(screen.host, 'route-warned')).toBeNull();
    });

    it('is nothing, and asks nothing, where the site has no warnings', async () => {
        warned();
        const screen = await mountFinder();
        await press(id(screen.host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(screen.host, 'route-preview-reason')).not.toBeNull());
        await settle();
        expect([id(screen.host, 'route-warnings'), id(screen.host, 'route-warned'), warnings()]).toEqual([
            null,
            null,
            [],
        ]);
    });
});

describe('the preview', () => {
    it('takes the list’s place with the focus on its title, and Back gives the row and the scroll back', async () => {
        const screen = await mountFinder();
        document.body.append(screen.host);
        // The list scrolls under the head and the field, which stay.
        const list = id(screen.host, 'route-public')!.querySelector('.map-finder-scroll')!;
        let scroll = 120;
        Object.defineProperty(list, 'scrollTop', {
            get: () => scroll,
            set: (to: number) => {
                scroll = to;
            },
        });

        await press(id(screen.host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(screen.host, 'route-preview-reason')).not.toBeNull());
        expect(focused()).toBe('route-preview-title');
        expect(id(screen.host, 'route-open')!.scrollTop).toBe(0);
        expect(id(screen.host, 'map-finder')!.classList).toContain('route-only');
        expect(id(screen.host, 'route-tabs')!.closest<HTMLElement>('.map-finder-title')!.style.display).toBe('none');
        expect(text(screen.host, 'route-preview-title')).toBe('Runde 1');
        expect(text(screen.host, 'route-preview-reason')).toBe(nb['catalogue.follow.too_long']);
        // A code with no words of ours is left out.
        expect([...id(screen.host, 'route-preview-restrictions')!.children].map((item) => item.textContent)).toEqual([
            'Hund i bånd',
            'Avgift',
        ]);
        const credit = id(screen.host, 'route-preview')!.querySelector('[data-testid="route-credit"]')!;
        expect(credit.textContent!.replace(/\s+/g, ' ')).toContain('Turrutebasen (ny fane) © Kartverket,');
        expect(text(screen.host, 'route-details-updated')).toContain('15. des. 2026');
        const back = id(screen.host, 'route-back')!;
        expect(back.textContent!.trim()).toBe('2 ruter');

        await press(id(screen.host, 'route-back'));
        expect(id(screen.host, 'route-preview')).toBeNull();
        expect(focused()).toBe(`route-row-${uuid(1)}`);
        expect(scroll).toBe(120);
        expect(searches()).toHaveLength(1);
    });

    it('closes on Escape before the finder does', async () => {
        const screen = await mountFinder();
        document.body.append(screen.host);
        await press(id(screen.host, `route-row-${uuid(2)}`));
        const escape = async () => {
            document.activeElement!.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
            );
            await settle();
        };
        await escape();
        expect(id(screen.host, 'route-preview')).toBeNull();
        expect(screen.ctl.state.panel).toBe('finder');
        await escape();
        expect(screen.ctl.state.panel).toBe('none');
    });

    it('says when it cannot be fetched, with Try again', async () => {
        const screen = await mountFinder();
        server.queue.push('offline');
        await press(id(screen.host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(text(screen.host, 'route-preview-state')).toBe(nb['routes.state.offline']));
        document.body.append(screen.host);
        id(screen.host, 'route-preview-retry')!.focus();
        await press(id(screen.host, 'route-preview-retry'));
        await vi.waitFor(() => expect(id(screen.host, 'route-preview-reason')).not.toBeNull());
        expect(text(screen.host, 'route-preview-state')).toBe('');
        // The button is gone and the focus is still in the finder: Escape goes back to the list, not out of it.
        expect(focused()).toBe('route-preview-title');
        key(document.activeElement!, 'Escape');
        await settle();
        expect(id(screen.host, 'route-preview')).toBeNull();
        expect(screen.ctl.state.panel).toBe('finder');
    });
});

/** A core that follows any route: the walker is on it, wherever they are. */
const FOLLOWS = {
    follow: () => ({
        lengthM: 1000,
        closed: false,
        aim: () => null,
        walked: () => [],
        fix: () => ({
            awayM: 0,
            nearest: { lat: 60.01, lon: 10.07 },
            off: false,
            strayed: false,
            returned: false,
            toStartM: 0,
            toEndM: 1000,
            goal: null,
            alongM: 0,
        }),
        live: () => true,
        stop: () => {},
    }),
    distanceToLine: () => null,
};
/** A followed route has its own sheet. A fresh list can be requested only after Stop. */
async function findAfterStop(host: HTMLElement) {
    await stopFollowing(host);
    await vi.waitFor(() => expect(id(host, 'map-find')).not.toBeNull());
    await press(id(host, 'map-find'));
    await vi.waitFor(() => expect(id(host, `route-row-${uuid(1)}`)).not.toBeNull());
}
/** Stops the route from its sheet in the bar. */
async function stopFollowing(host: HTMLElement) {
    if (!id(host, 'map-route-sheet')) await press(id(host, 'map-pair-route'));
    id(host, 'map-follow-stop')!.focus();
    await press(id(host, 'map-follow-stop'));
    await settle();
}

describe('an outing that may be followed', () => {
    const LINE: Array<[number, number]> = [
        [10.07, 60.01],
        [10.08, 60.011],
        [10.09, 60.01],
    ];
    const long = Math.round(haversine(at(LINE[0]!), at(LINE[1]!)) + haversine(at(LINE[1]!), at(LINE[2]!)));
    function at([lon, lat]: [number, number]) {
        return { lon, lat };
    }
    const outing = (more: object = {}) => {
        const { follow_reason: _, length_m: __, ...told } = summary(1);
        return {
            ...told,
            kind: 'outing',
            route_id: uuid(101),
            finish: 'one_way',
            total_m: long,
            start: LINE[0],
            end: LINE[2],
            access: 'parking',
            start_evidence: 'visited',
            reviewed_on: '2026-12-20',
            follow: true,
            ...more,
        };
    };
    const shown = (more: object = {}, revision = '12') => {
        const { result: _, ...rest } = preview();
        return {
            ...rest,
            revision,
            result: { ...outing(more), restrictions: [] },
            preview: { lines: [LINE], partial: false },
        };
    };
    const line = (revision = '12') => ({
        revision,
        id: uuid(1),
        route_id: uuid(101),
        activity: 'walking',
        finish: 'one_way',
        total_m: long,
        line: LINE,
        notice,
    });
    const refused = (message: string) => reply({ message }, 409);

    /** The preview of the outing is on show; the map has been told of its way. */
    async function looking(
        answer: object = shown(),
        position: { lat: number; lon: number } | null = null,
        follows: object = FOLLOWS,
    ) {
        const fake = fakeMap();
        map.fake = fake.live;
        const harness = setupMap({ follows: follows as never });
        const screen = await mountFinder({ harness, position });
        document.body.append(screen.host);
        server.queue.push(reply(answer));
        await press(id(screen.host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(screen.host, 'route-follow-state')).not.toBeNull());
        await settle();
        return { ...screen, fake, state: () => text(screen.host, 'route-follow-state') };
    }

    // Through the preview, the screen and the weather's chip.
    describe('the word on waiting at its start', () => {
        const START = '/api/weather/rain?lat=60.01&lon=10.07';
        const WAIT = 'Vent ca. 20 minutter, så starter du i oppholdsvær.';

        /** The site's weather is on, with rain that stops in 20 minutes at every cell asked about. */
        async function rainy() {
            sessionStorage.clear();
            screens.length = 0;
            vi.useFakeTimers({ now: NOON, toFake: ['Date'] });
            const routes = window.fetch;
            const rain: string[] = [];
            const stopping = nowcast([1, 1, 1, 1, ...Array<number>(19).fill(0)], { expires: iso(NOON + 60 * 60_000) });
            vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
                if (!url.includes('weather')) return routes(url, init);
                if (url.startsWith('/api/weather/rain?')) {
                    rain.push(url);
                    return Response.json(stopping);
                }
                return Response.json(url.endsWith('texts') ? nb : answer());
            });
            const fake = fakeMap();
            map.fake = fake.live;
            const screen = await mountFinder({ harness: setupMap({ follows: FOLLOWS as never }), weather: true });
            document.body.append(screen.host);
            map.started[0]!.onSettled!({ ...VIEW, at: { lat: 60.01, lon: 10.09, zoom: 12 } } as never);
            await vi.waitFor(() => expect(id(screen.host, 'map-weather')).not.toBeNull(), { timeout: 3000 });
            const open = async (result: object = shown()) => {
                server.queue.push(reply(result));
                await press(id(screen.host, `route-row-${uuid(1)}`));
                await vi.waitFor(() => expect(id(screen.host, 'route-follow-state')).not.toBeNull());
            };
            const said = () =>
                vi.waitFor(() => expect(text(screen.host, 'route-preview-wait')).toBe(WAIT), { timeout: 3000 });
            return { ...screen, rain, open, said, ui: screens.at(-1)! };
        }
        /** Longer than the settle wait of a request. */
        const aWhile = () => new Promise((resolve) => setTimeout(resolve, 600));

        it('says to wait, over the button, and asks about that cell only while the preview is shown', async () => {
            const screen = await rainy();
            expect(screen.rain).not.toContain(START);
            // A route has no start of its own: nothing is asked for it and nothing said.
            await press(id(screen.host, `route-row-${uuid(2)}`));
            await vi.waitFor(() => expect(id(screen.host, 'route-preview-reason')).not.toBeNull());
            await press(id(screen.host, 'route-back'));
            expect(screen.rain).not.toContain(START);

            await screen.open();
            await screen.said();
            const wait = id(screen.host, 'route-preview-wait')!;
            expect(
                wait.compareDocumentPosition(id(screen.host, 'route-follow')!) & Node.DOCUMENT_POSITION_FOLLOWING,
            ).toBeTruthy();
            expect(screen.rain.filter((url) => url === START)).toHaveLength(1);
            await press(id(screen.host, 'route-back'));
            expect(id(screen.host, 'route-preview-wait')).toBeNull();
            expect(screen.ui.startAt).toBeNull();
        });

        it('says and asks nothing of an outing that cannot be followed', async () => {
            const screen = await rainy();
            await screen.open(shown({ follow: false, follow_reason: 'catalogue.follow.too_long' }));
            await aWhile();
            expect(screen.rain).not.toContain(START);
            expect(screen.ui.startAt ?? null).toBeNull();
            expect(id(screen.host, 'route-preview-wait')).toBeNull();
        });

        it('says nothing on the outing that is followed already', async () => {
            const screen = await rainy();
            await screen.open();
            await screen.said();
            server.queue.push(reply(line()));
            await press(id(screen.host, 'route-follow'));
            await vi.waitFor(() => expect(id(screen.host, 'map-pair')).not.toBeNull());
            await vi.waitFor(() => expect(id(screen.host, 'route-finder')).toBeNull());
            const before = screen.rain.filter((url) => url === START).length;
            await aWhile();
            expect(screen.rain.filter((url) => url === START)).toHaveLength(before);
            expect(screen.ui.startAt ?? null).toBeNull();
            expect(id(screen.host, 'route-preview-wait')).toBeNull();
        });

        it.each([
            ['full screen covers the finder', (ui: ScreenUi) => void (ui.fullscreen = true)],
            [
                'the finder is closed',
                (_: ScreenUi, ctl: { state: { panel: string } }) => void (ctl.state.panel = 'none'),
            ],
        ])('takes the start back when %s, with the preview still chosen', async (_, away) => {
            const screen = await rainy();
            await screen.open();
            await screen.said();
            expect(screen.ui.startAt).toEqual(LINE[0]);
            away(screen.ui, screen.ctl);
            await settle();
            expect(screen.ui.startAt).toBeNull();
        });
    });

    it('has one button, a quiet line under it and last what the page does not do, and the map has its way', async () => {
        const { host, fake } = await looking(shown(), { lat: 60.03, lon: 10.07 });
        expect(text(host, 'route-follow')).toBe('Følg turen');
        expect(host.querySelectorAll('[data-testid="route-preview"] .btn.primary')).toHaveLength(1);
        expect(text(host, 'route-preview-going')!.replace(/\u00a0/g, ' ')).toBe(
            '2,2 km til start. Du ender et annet sted. Avstanden er i luftlinje, og vi viser ikke veien dit.',
        );
        // How far it is stands once, and not among the facts too.
        expect(host.querySelector('.route-quick')!.textContent).not.toContain('til start');
        expect(text(host, 'route-preview-start')).toBe('Start ved parkering, sjekket på stedet.');
        const order = [
            'route-preview-title',
            'route-details',
            'route-follow',
            'route-preview-going',
            'route-preview-start',
            'route-follow-note',
        ].map((what) => id(host, what)!);
        for (const [at, part] of order.slice(1).entries())
            expect(order[at]!.compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(text(host, 'route-follow-note')).toBe(`Kontrollert 20. des. 2026. ${nb['routes.follow.note']}`);
        expect(id(host, 'route-preview-reason')).toBeNull();
        expect(fake.courses.filter(([of]) => of === 'chosen')).toEqual([
            [
                'chosen',
                {
                    way: [LINE],
                    marks: [
                        { at: LINE[0], text: 'Start', near: 'Start og slutt' },
                        { at: LINE[2], text: 'Slutt' },
                    ],
                },
            ],
        ]);
    });

    it.each([
        ['it is suspended', 'catalogue.follow.suspended'],
        ['the operator has switched following off', 'catalogue.follow.off'],
    ] as const)('has none of it where %s, only why', async (_, reason) => {
        const { host, fake } = await looking(shown({ follow: false, follow_reason: reason }));
        for (const what of ['route-follow', 'route-preview-going', 'route-follow-note'])
            expect(id(host, what), what).toBeNull();
        expect(text(host, 'route-preview-reason')).toBe(nb[reason]);
        expect(text(host, 'route-preview-title')).toBe('Runde 1');
        expect(fake.courses.filter(([, course]) => course)).toEqual([]);
    });

    it('says how far away it is among the facts while its preview cannot be had, as the row did', async () => {
        server.queue.push(reply(page([row(1, { start: [10.07, 60.01] })])));
        const screen = await mountFinder({ harness: setupMap({}), position: { lat: 60.03, lon: 10.07 } });
        server.queue.push(reply({}, 503));
        await press(id(screen.host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(screen.host, 'route-preview-retry')).not.toBeNull());
        const facts = screen.host.querySelector('.route-preview-facts')!.textContent!;
        expect(facts.replace(/\u00a0/g, ' ')).toContain('2,2 km til');
    });

    it('says a reason of the server’s that this page has not heard of, before the press and after it', async () => {
        // The texts come from the server with the finder, a new reason's too.
        shareSheetSource.texts = async () => ({ 'catalogue.follow.made_up': 'Ingen turer kan følges akkurat nå.' });
        const { host, state } = await looking(shown({ follow: false, follow_reason: 'catalogue.follow.made_up' }));
        expect(text(host, 'route-preview-reason')).toBe('Ingen turer kan følges akkurat nå.');
        await press(id(host, 'route-back'));
        server.queue.push(reply(shown()), reply({ message: 'whatever the line said' }, 503));
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(host, 'route-follow')).not.toBeNull());
        await settle();
        server.queue.push(refused('catalogue.follow.made_up'));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(state()).toBe('Ingen turer kan følges akkurat nå.'));
        expect(id(host, 'route-follow')).toBeNull();
    });

    it('says that it cannot be now where the reason has come before its words', async () => {
        const { host } = await looking(shown({ follow: false, follow_reason: 'catalogue.follow.made_up' }));
        expect(text(host, 'route-preview-reason')).toBe(nb['routes.state.unavailable']);
    });

    it('is followed by the press: the finder closes, and the bar and the map have it', async () => {
        const { host, ctl, fake, state } = await looking();
        let give!: (response: Response) => void;
        server.queue.push(new Promise<Response>((resolve) => (give = resolve)));
        const button = id(host, 'route-follow')!;
        button.focus();
        await press(button);
        expect([text(host, 'route-follow'), button.getAttribute('aria-disabled'), focused()]).toEqual([
            'Henter turen …',
            'true',
            'route-follow',
        ]);
        // Said to who does not see the button, and seen on the button alone.
        expect(state()).toBe('Henter turen …');
        expect(id(host, 'route-follow-state')!.classList).toContain('sr-only');
        await press(button);
        give(reply(line()));
        await vi.waitFor(() => expect(id(host, 'map-pair')).not.toBeNull());
        expect(server.asked.filter(({ url }) => url.includes('/geometry')).map(({ url }) => url)).toEqual([
            `/api/routes/${uuid(1)}/geometry?revision=12`,
        ]);
        expect(ctl.state.panel).toBe('none');
        expect(ctl.trips.state.follow).toMatchObject({
            source: 'outing',
            uuid: uuid(1),
            name: 'Runde 1',
            segments: [LINE],
            outing: {
                revision: '12',
                start: LINE[0],
                marks: [{ text: 'Start' }, { text: 'Slutt' }],
            },
        });
        const [of, course] = fake.courses.findLast(([, given]) => given)!;
        expect(of).toBe('follow');
        expect((course as { credit: string }).credit).toContain('© Kartverket');
        expect((course as { credit: string }).credit).toContain(nb['routes.credit.processed']);
    });

    it('keeps its source date on the map while the menu is open without looking for other routes', async () => {
        const { host } = await looking();
        server.queue.push(reply(line()));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(id(host, 'map-pair')).not.toBeNull());
        const day = () => text(host, 'map-credits-day');
        expect(day()).toBe('Turrutebasen, 15. des. 2026');
        const before = searches().length;
        await press(id(host, 'map-menu'));
        expect(id(host, 'map-find')).toBeNull();
        expect(searches()).toHaveLength(before);
        expect(day()).toBe('Turrutebasen, 15. des. 2026');
    });

    it('offers the outing for following again only after Stop', async () => {
        const { host, ctl } = await looking();
        server.queue.push(reply(line()));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(id(host, 'map-pair')).not.toBeNull());
        expect(id(host, 'route-follow')).toBeNull();
        await findAfterStop(host);
        expect(ctl.trips.state.follow).toBeNull();
        server.queue.push(reply(shown()));
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(host, 'route-follow')).not.toBeNull());
        expect(id(host, 'route-following')).toBeNull();
    });

    it.each<[string, () => Response | 'offline', string, boolean]>([
        ['no network', () => 'offline', nb['routes.state.offline'], true],
        ['a server that is down', () => reply({}, 503), nb['routes.state.unavailable'], true],
        ['a line that is not its own', () => reply({ ...line(), total_m: long + 40 }), nb['routes.state.broken'], true],
        [
            'a pause since it was shown',
            () => refused('catalogue.follow.suspended'),
            nb['catalogue.follow.suspended'],
            false,
        ],
    ])('says why the press did not go through: %s', async (_, answer, sentence, again) => {
        const { host, ctl, state } = await looking();
        server.queue.push(answer());
        id(host, 'route-follow')!.focus();
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(state()).toBe(sentence));
        expect(id(host, 'route-follow-state')!.classList).not.toContain('sr-only');
        expect([!!id(host, 'route-follow'), ctl.trips.state.follow]).toEqual([again, null]);
        // On what stays: the button, or where that has gone the title.
        expect(focused()).toBe(again ? 'route-follow' : 'route-preview-title');
    });

    it.each<[string, () => Response[], () => string]>([
        ['is another one now', () => [refused('api.error.search_stale'), reply(shown({}, '13'))], () => 'follow-state'],
        ['may not be followed any more', () => [refused('catalogue.follow.expired')], () => 'follow-state'],
        ['is gone', () => [reply({}, 404)], () => 'preview-state'],
        ['is to be waited with', () => [reply({}, 429, { 'retry-after': '7' })], () => 'follow-state'],
    ])('that %s keeps the focus in the preview, and Escape goes one step back', async (_, answers, where) => {
        const { host, ctl } = await looking();
        server.queue.push(...answers());
        id(host, 'route-follow')!.focus();
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(text(host, `route-${where()}`)).toMatch(/\w \w/));
        await settle();
        expect(['route-follow', 'route-preview-title']).toContain(focused());
        key(document.activeElement!, 'Escape');
        await settle();
        expect([id(host, 'route-preview'), ctl.state.panel]).toEqual([null, 'finder']);
    });

    it('holds its button back while it is to be waited, and says how long', async () => {
        const { host, state } = await looking();
        server.queue.push(reply({}, 429, { 'retry-after': '7' }));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(state()).toBe('Det ble mange forsøk på kort tid. Vent 7 s og prøv igjen.'));
        // It rests, but is not `disabled`: that would take the focus from it. A press does nothing.
        const button = id(host, 'route-follow')!;
        expect([button.hasAttribute('disabled'), button.getAttribute('aria-disabled')]).toEqual([false, 'true']);
        const before = server.asked.length;
        await press(button);
        expect(server.asked).toHaveLength(before);
    });

    it('is not waited for once Stop has called it off: its button is ready, and the next press follows it', async () => {
        const { host, ctl } = await looking();
        server.queue.push(new Promise<Response>(() => {}));
        await press(id(host, 'route-follow'));
        expect(text(host, 'route-follow')).toBe('Henter turen …');
        ctl.trips.stopFollow();
        await settle();
        expect([text(host, 'route-follow'), ctl.trips.state.follow]).toEqual(['Følg turen', null]);
        server.queue.push(reply(line()));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(ctl.trips.state.follow?.uuid).toBe(uuid(1)));
    });

    it('clears the preview when a different outing starts and keeps it closed on Stop', async () => {
        const { host, ctl } = await looking();
        const other = {
            id: uuid(8),
            revision: '11',
            name: 'Den andre',
            start: LINE[0]!,
            marks: [],
            credit: '',
            line: [LINE],
            segments: [LINE],
        };
        await ctl.trips.startFollowOuting(
            async () => other,
            () => true,
        );
        await vi.waitFor(() => expect(id(host, 'route-finder')).toBeNull());
        expect(ctl.trips.state.follow?.uuid).toBe(uuid(8));
        await stopFollowing(host);
        expect(ctl.trips.state.follow).toBeNull();
        expect(id(host, 'route-preview')).toBeNull();
        expect(id(host, 'route-card')).toBeNull();
    });

    it('says that following was switched off after the outing was shown', async () => {
        const { host, ctl, state } = await looking();
        server.queue.push(refused('catalogue.follow.off'));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(state()).toBe(nb['catalogue.follow.off']));
        expect([id(host, 'route-follow'), ctl.trips.state.follow]).toEqual([null, null]);
    });

    it('shows an updated outing and requires a fresh press before following it', async () => {
        const { host, ctl, state } = await looking();
        server.queue.push(refused('api.error.search_stale'), reply(shown({ name: 'Runde 1' }, '13')));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(state()).toBe(nb['routes.follow.updated']));
        expect(ctl.trips.state.follow).toBeNull();
        server.queue.push(reply(line('13')));
        await vi.waitFor(() => expect(id(host, 'route-follow')).not.toBeNull());
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(ctl.trips.state.follow!.uuid).toBe(uuid(1)));
    });
});

describe('a marked route that is one line or a loop', () => {
    const LINE: Array<[number, number]> = [
        [10.07, 60.01],
        [10.08, 60.011],
        [10.09, 60.01],
    ];
    const at = ([lon, lat]: [number, number]) => ({ lon, lat });
    const long = Math.round(haversine(at(LINE[0]!), at(LINE[1]!)) + haversine(at(LINE[1]!), at(LINE[2]!)));
    const AT_THE_END = { lat: 60.01, lon: 10.091 };
    const shown = (more: object = {}) => {
        const { follow_reason: _, ...told } = summary(1);
        return {
            revision: '12',
            result: { ...told, length_m: long, follow: true, ...more },
            preview: { lines: [LINE], partial: false },
            notice,
        };
    };
    const line = () => ({
        revision: '12',
        id: uuid(1),
        route_id: uuid(1),
        activity: 'walking',
        total_m: long,
        line: LINE,
        notice,
    });
    async function looking(
        answer = shown(),
        position: { lat: number; lon: number } | null = null,
        follows: object = FOLLOWS,
    ) {
        const fake = fakeMap();
        map.fake = fake.live;
        const harness = setupMap({ follows: follows as never });
        const screen = await mountFinder({ harness, position });
        document.body.append(screen.host);
        server.queue.push(
            reply(answer),
            reply({ revision: answer.revision, id: uuid(1), exact: true, lines: answer.preview.lines, notice }),
        );
        await press(id(screen.host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(screen.host, 'route-follow-state')).not.toBeNull());
        await settle();
        /** The way the map was last told of the one that is looked at. */
        const chosen = () =>
            fake.courses.findLast(([of]) => of === 'chosen')?.[1] as
                | { way: number[][][]; marks: Array<{ at: number[]; text: string }>; arrows: number[][][] }
                | null
                | undefined;
        const ends = () => {
            const contacts = fake.sources.get('route-contact')?.data as
                | { features: Array<{ geometry: { coordinates: number[] } }> }
                | undefined;
            return contacts?.features.map(({ geometry }) => geometry.coordinates);
        };
        return { ...screen, fake, chosen, ends };
    }
    const marks = (first: number, last: number) => [
        { at: LINE[first], text: 'Start', near: 'Start og slutt' },
        { at: LINE[last], text: 'Slutt' },
    ];

    it('cancels a pending Follow when Escape returns to the map card, even if it immediately reopens', async () => {
        const fake = fakeMap();
        map.fake = fake.live;
        server.tiles = true;
        const { host, ctl } = await mountFinder({ harness: setupMap({ follows: FOLLOWS as never }) });
        document.body.append(host);
        const answer = shown();
        server.queue.push(
            reply(answer),
            reply({ revision: answer.revision, id: uuid(1), exact: true, lines: answer.preview.lines, notice }),
        );
        for (const n of [1, 2]) {
            fake.features.push({
                properties: { route: uuid(n), name: 'Runde ' + n },
                geometry: { type: 'LineString', coordinates: LINE },
            });
        }
        fake.fire('click', { point: fake.map.project(LINE[0]!) });
        await vi.waitFor(() => expect(id(host, 'route-card')).not.toBeNull());
        await press(id(host, 'route-preview-title'));
        await vi.waitFor(() => expect(id(host, 'route-follow')).not.toBeNull());
        const give = held();
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(server.asked.at(-1)!.url).toContain('/geometry?'));
        key(document.body, 'Escape');
        await settle();
        expect(id(host, 'route-card')).not.toBeNull();
        await press(id(host, 'route-preview-title'));
        give(reply(line()));
        await settle();
        expect(ctl.trips.state.follow).toBeNull();
        expect(text(host, 'route-follow')).toBe(nb['routes.follow.start_route']);
    });

    it('marks both ends without suggesting a direction before Follow', async () => {
        const { host, chosen, ends } = await looking();
        expect(text(host, 'route-follow')).toBe('Følg ruten');
        expect(text(host, 'route-follow-note')).toBe(nb['routes.follow.note']);
        expect(nb['routes.follow.note']).not.toMatch(/skilt|kontroll/i);
        expect([id(host, 'route-preview-reason'), id(host, 'route-preview-going')]).toEqual([null, null]);
        // It can be walked either way: nothing to turn, and no arrows.
        expect(id(host, 'route-turn')).toBeNull();
        expect(chosen()).toBeFalsy();
        expect(ends()).toEqual([LINE[0], LINE.at(-1)]);
    });

    it('is the same route wherever the person stands, and tells no one where that is', async () => {
        const { host, ctl, ends } = await looking(shown(), AT_THE_END);
        expect(ends()).toEqual([LINE[0], LINE.at(-1)]);
        await stand(ctl, 60.01, 10.07);
        expect(ends()).toEqual([LINE[0], LINE.at(-1)]);
        server.queue.push(reply(line()));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(id(host, 'map-pair')).not.toBeNull());
        expect(ctl.trips.state.follow).toMatchObject({
            source: 'outing',
            uuid: uuid(1),
            segments: [LINE],
            goal: null,
            outing: { revision: '12', start: LINE[0], marks: marks(0, 2) },
        });
        expect(server.asked.filter(({ url }) => url.includes('/geometry')).map(({ url }) => url)).toEqual([
            `/api/routes/${uuid(1)}/geometry?revision=12`,
        ]);
        expect(JSON.stringify(server.asked)).not.toContain('10.091');
    });

    it('takes the preview off the map while the same route is being followed', async () => {
        const { host, chosen, fake } = await looking();
        server.queue.push(reply(line()));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(id(host, 'map-pair')).not.toBeNull());
        await settle();
        expect([id(host, 'route-follow'), chosen() ?? null]).toEqual([null, null]);
        expect(fake.courses.findLast(([of]) => of === 'follow')?.[1]).toBeTruthy();
    });

    const north = (metres: number) => metres / 111_195;
    /** A position given, or one that moved, with the preview open. */
    const stand = async (ctl: { state: { position: unknown } }, lat: number, lon: number) => {
        ctl.state.position = { lat, lon, t: Date.now(), h_acc: 8 };
        await settle();
    };
    it.each([
        ['a line', LINE, {}],
        ['a loop', [...LINE, [10.08, 60.009], LINE[0]!] as Array<[number, number]>, { shape: 'loop' }],
    ])('draws %s once while the fixes come from one place', async (_name, lines, more) => {
        const answer = { ...shown(more), preview: { lines: [lines], partial: false } };
        const { ctl, fake } = await looking(answer, { lat: 60.01, lon: 10.07 });
        await stand(ctl, 60.01, 10.07);
        const drawn = () => fake.courses.filter(([of]) => of === 'chosen').length;
        const before = drawn();

        for (let fix = 0; fix < 5; fix++) await stand(ctl, 60.01, 10.07);

        expect(drawn()).toBe(before);
    });

    it('says from far away that the distance is in a straight line, and what it is', async () => {
        const { host } = await looking(shown(), { lat: 60.01 + north(6000), lon: 10.09 });
        // To the nearest place of the route, which can be joined anywhere.
        expect(text(host, 'route-preview-going')).toMatch(/^5,9\s*km til ruten\. /);
        expect(text(host, 'route-preview-going')).toContain(nb['routes.follow.far']);
        // The line on the map shows which way it is; who does not see it is told.
        expect(text(host, 'route-preview-towards')).toBe('Mot sør:');
    });

    async function following() {
        const screen = await looking();
        server.queue.push(reply(line()));
        await press(id(screen.host, 'route-follow'));
        await vi.waitFor(() => expect(id(screen.host, 'map-pair')).not.toBeNull());
        return screen;
    }

    it.each([
        ['a wide window', false],
        ['a phone', true],
    ])('keeps the follow bar available and hides discovery on %s', async (_, phone) => {
        if (phone) narrowWindow('max-width');
        const { host } = await following();
        await press(id(host, 'map-menu'));
        expect(id(host, 'map-find')).toBeNull();
        expect(id(host, 'map-finder')).toBeNull();
        expect(text(host, 'map-follow-state')).toBe(nb['map.status.waiting']);
        expect(id(host, 'map-pair')!.closest('[inert]')).toBeNull();
    });

    it('gives the focus back to the map’s way to routes when Stop takes the bar away', async () => {
        const { host } = await following();
        await stopFollowing(host);
        await vi.waitFor(() => expect(focused()).toBe('map-find'));
    });

    it('opens the new publication after Stop without changing the line that was followed', async () => {
        const { host, ctl } = await looking();
        server.queue.push(reply(line()));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(ctl.trips.state.follow).not.toBeNull());
        const followed = ctl.trips.state.follow!;
        const before = structuredClone(followed.segments);

        // The catalogue has been published anew, with another line for this route.
        server.queue.push(reply({ ...page([row(1), row(2)]), revision: '13' }));
        await findAfterStop(host);
        const lines = [[...LINE].reverse().slice(1)];
        server.queue.push(reply({ ...shown(), revision: '13', preview: { lines, partial: false } }));
        await press(id(host, `route-row-${uuid(1)}`));
        await settle();
        await vi.waitFor(() => expect(id(host, 'route-follow')).not.toBeNull());
        expect(id(host, 'route-following')).toBeNull();
        expect(followed.segments).toEqual(before);
    });

    it('shows the mapped total and roads separately from the dataset and registration dates', async () => {
        const { host } = await looking(
            shown({
                shape: 'network',
                length_m: undefined,
                mapped_m: 12600,
                road_m: 830,
                segment_count: 17,
                added_on: '2026-12-19',
                follow: false,
                follow_reason: 'catalogue.follow.network',
            }),
        );
        expect(text(host, 'route-details-length')).toContain('12,6 km');
        expect(id(host, 'route-details-segments')).toBeNull();
        expect(text(id(id(host, 'route-preview')!, 'route-credit')!, 'route-details-road')).toContain('830 m');
        expect(text(host, 'route-details-added')).toContain('19. des. 2026');
        expect(text(host, 'route-details-updated')).toContain('15. des. 2026');
        expect(text(host, 'route-details-source')).toContain('Kartverket');
        expect(text(host, 'route-details')).toContain(nb['routes.details.all']);
        expect(id(host, 'route-follow')).toBeNull();
    });

    it('labels a mapped network length that already excludes its ferry', async () => {
        const { host } = await looking(
            shown({ shape: 'network', length_m: undefined, mapped_m: 4500, crossing: 'part', crossing_m: 800 }),
        );
        expect(text(host, 'route-details-length')).toContain('4,5 km uten båt');
    });

    it('shows no distance for a boat crossing even if the source supplies a length', async () => {
        const { host } = await looking(shown({ crossing: 'all', length_m: 300, segment_count: 1 }));
        expect(id(host, 'route-details')).toBeNull();
        expect(text(host, 'route-details-source')).toContain('Kartverket');
    });

    it('keeps a ferry out of the length, and leaves unknown dates and road lengths out', async () => {
        const { host } = await looking(shown({ length_m: 5300, crossing: 'part', crossing_m: 800 }));
        expect(text(host, 'route-details-length')).toContain('4,5 km');
        expect(id(host, 'route-details-added')).toBeNull();
        expect(id(host, 'route-details-road')).toBeNull();
        expect(id(host, 'route-details-segments')).toBeNull();
    });

    it.each([
        ['branches', 'network', 'catalogue.follow.network'],
        ['loose parts', 'sections', 'catalogue.follow.sections'],
    ])('that has %s says why once, in one sentence of what it is', async (_, shape, reason) => {
        const { host, chosen } = await looking(shown({ shape, sections: 2, follow: false, follow_reason: reason }));
        expect(text(host, 'route-preview-reason')).toBe(nb[reason as 'catalogue.follow.network']);
        for (const what of ['route-follow', 'route-preview-about']) expect(id(host, what), what).toBeNull();
        expect(chosen() ?? null).toBeNull();
    });

    it.each([
        ['branches', 'network', nb['routes.preview.network']],
        ['loose parts', 'sections', nb['routes.preview.sections'].replace('{count}', '2')],
        ['no plain order', 'unclear', null],
    ])('that has %s is followed as its lines, with what it is said and no reason why not', async (_, shape, about) => {
        const lines: Array<Array<[number, number]>> = [
            [
                [10.07, 60.01],
                [10.08, 60.011],
            ],
            [
                [10.09, 60.01],
                [10.08, 60.011],
            ],
        ];
        const told = { shape, sections: 2, length_m: undefined, follow: false, follow_lines: true };
        const start = vi.fn(FOLLOWS.follow);
        const seen = { ...told, follow_reason: `catalogue.follow.${shape}`, bounds: [10.07, 60.01, 10.09, 60.011] };
        const { host, ctl, chosen } = await looking(shown(seen), null, { ...FOLLOWS, followLines: start });
        expect(id(host, 'route-preview-reason')).toBeNull();
        expect(id(host, 'route-preview-about')?.textContent?.trim() ?? null).toBe(about);
        // Nothing says where it starts or ends.
        expect(chosen() ?? null).toBeNull();

        const total_m = lines.reduce((sum, [a, b]) => sum + haversine(at(a!), at(b!)), 0);
        const { line: _line, ...answer } = line();
        server.queue.push(reply({ ...answer, lines, total_m }));
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(id(host, 'map-pair')).not.toBeNull());
        expect(start).toHaveBeenCalledWith(lines);
        expect(ctl.trips.state.follow).toMatchObject({
            uuid: uuid(1),
            way: null,
            segments: lines,
            outing: { marks: [] },
        });

        // Its sheet has what is left without ends and without a goal.
        await press(id(host, 'map-pair-route'));
        for (const there of ['map-follow-about', 'map-follow-tell', 'map-follow-whole', 'map-follow-stop']) {
            expect(id(host, there), there).not.toBeNull();
        }
        for (const gone of ['map-goal-start', 'map-goal-end', 'map-goal-clear']) {
            expect(id(host, gone), gone).toBeNull();
        }
        expect(text(host, 'map-route-sheet')).not.toContain(nb['map.follow.goal_pick']);
        await press(id(host, 'map-follow-stop'));
        expect(ctl.trips.state.follow).toBeNull();
    });
});

describe('a route in parts', () => {
    type Line = Array<[number, number]>;
    const WEST: Line = [
        [10.07, 60.01],
        [10.08, 60.011],
        [10.09, 60.01],
    ];
    const EAST: Line = [
        [10.11, 60.01],
        [10.115, 60.012],
    ];
    const at = ([lon, lat]: [number, number]) => ({ lon, lat });
    const long = Math.round(haversine(at(WEST[0]!), at(WEST[1]!)) + haversine(at(WEST[1]!), at(WEST[2]!)));
    const part = (section: number, line: Line, more: object = {}) => ({
        section,
        shape: 'line',
        length_m: long,
        follow: true,
        lines: [line],
        ...more,
    });
    const inParts = (sections: object[] = [part(0, WEST), part(1, EAST, { length_m: 300 })], count = 0) => {
        const { follow_reason: _, ...told } = summary(1);
        return {
            revision: '12',
            result: {
                ...told,
                shape: 'sections',
                sections: count || sections.length,
                mapped_m: 2000,
                segment_count: 7,
                road_m: 260,
                follow: false,
                follow_reason: 'catalogue.follow.sections',
            },
            preview: { lines: [WEST, EAST], partial: false },
            sections,
            notice,
        };
    };

    async function looking(answer: object = inParts(), whole?: object, follows: object = FOLLOWS) {
        const fake = fakeMap();
        map.fake = fake.live;
        // A hit test of the parts finds what an event below says is there; every other finds nothing.
        Object.assign(fake.map, {
            queryRenderedFeatures: (_: unknown, { layers }: { layers: string[] }) =>
                layers.includes('found-parts-reach') ? fake.features : [],
        });
        const screen = await mountFinder({ harness: setupMap({ follows: follows as never }) });
        document.body.append(screen.host);
        server.queue.push(reply(answer));
        if (whole) server.queue.push(reply(whole));
        await press(id(screen.host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(screen.host, 'route-parts')).not.toBeNull());
        await settle();
        /** The part that the map draws in front, by the set of layers that shows. */
        const inFront = () =>
            [0, 1]
                .filter((set) => fake.layers.get(`found-part-${set}`)?.['line-opacity'] === 1)
                .map((set) => (fake.specs.get(`found-part-${set}`)!.filter as unknown[])[2]);
        /** An event of the map at a place where its hit test finds part `n`. */
        const onPart = (type: string, n: number | null) => {
            fake.features.splice(0, Infinity, ...(n === null ? [] : [{ properties: { part: n } }]));
            const event = {
                point: { x: 400, y: 300 },
                defaultPrevented: false,
                preventDefault: () => (event.defaultPrevented = true),
            };
            fake.fire(type, event);
        };
        return { ...screen, fake, inFront, onPart };
    }
    const facts = (host: HTMLElement) =>
        [...host.querySelectorAll('.route-quick > *')]
            .map((fact) => fact.textContent!.replace(/\s+/g, ' ').trim())
            .join(' ');
    const list = (host: HTMLElement) =>
        [...host.querySelectorAll('[data-testid="route-parts"] button')].map((button) =>
            button.textContent!.replace(/\s+/g, ' ').trim(),
        );

    it('lists them with their lengths, and more than eight fold behind a button that shows them', async () => {
        const many = Array.from({ length: 10 }, (_, n) => part(n, WEST, { length_m: 1000 - n * 10 }));
        const { host } = await looking(inParts(many));

        expect(list(host)).toHaveLength(8);
        expect(list(host)[0]).toContain('Del 1');
        expect(list(host)[0]).toContain('1 km');
        expect(text(host, 'route-parts-all')).toBe('Vis alle (10)');

        await press(id(host, 'route-parts-all'));

        expect([list(host).length, id(host, 'route-parts-all'), focused()]).toEqual([10, null, 'route-part-8']);
    });

    it('says why the whole cannot be followed only where no part can', async () => {
        const network = { shape: 'network', follow: false, follow_reason: 'catalogue.follow.network' };
        const { host } = await looking();
        expect(id(host, 'route-preview-reason')).toBeNull();

        await press(id(host, 'route-back'));
        server.queue.push(reply(inParts([part(0, WEST, network), part(1, EAST, network)])));
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(host, 'route-parts')).not.toBeNull());

        expect(text(host, 'route-preview-reason')).toBe(nb['catalogue.follow.sections']);
    });

    it('says how many are the longest where not all are told', async () => {
        const many = Array.from({ length: 10 }, (_, n) => part(n, WEST));
        const { host } = await looking(inParts(many, 63));

        expect(text(host, 'route-parts-all')).toBe('Vis de 10 lengste');
    });

    it('has the parts drawn at full detail once the whole line has come, each its own lines of it', async () => {
        const fine: Line = [WEST[0]!, [10.075, 60.0106], WEST[1]!, WEST[2]!];
        const full = {
            revision: '12',
            id: uuid(1),
            exact: true,
            lines: [fine, EAST, EAST],
            section_lines: [1, 2],
            notice,
        };
        const { fake } = await looking(inParts(), full);
        type Drawn = { features: Array<{ geometry: { coordinates: Line[] } }> };
        const drawn = () => {
            const data = fake.map.getSource('found-parts')?.data as Drawn | undefined;
            return data?.features.map((feature) => feature.geometry.coordinates);
        };

        await vi.waitFor(() => expect(drawn()).toEqual([[fine], [EAST, EAST]]));
    });

    it('clears the chosen part and the map highlight when the panel is closed', async () => {
        const { host, inFront, onPart } = await looking();
        await press(id(host, 'route-part-1'));
        await vi.waitFor(() => expect(inFront()).toEqual([1]));
        await press(id(host, 'map-finder-close'));
        onPart('click', 0);
        await settle();
        expect(inFront()).toEqual([]);
        expect(id(host, 'route-card')).toBeNull();
        expect(id(host, 'route-preview')).toBeNull();
    });

    it('opens the pressed part, and the whole route button and Escape return to the whole route', async () => {
        const { host, fake, inFront } = await looking();
        const address = window.location.href;
        const framed = () => fake.moves.at(-1)!.to;

        await press(id(host, 'route-part-1'));

        expect(facts(host)).toContain('Del 2 av 2');
        expect(text(host, 'route-whole')).toContain(nb['routes.parts.whole']);
        expect(text(host, 'route-details-length')).toContain('300 m');
        expect(id(host, 'route-details-segments')).toBeNull();
        expect(id(host, 'route-details-road')).toBeNull();
        expect(id(host, 'route-parts')).toBeNull();
        expect(text(host, 'route-follow')).toBe('Følg ruten');
        expect(framed()).toEqual([10.11, 60.01, 10.115, 60.012]);
        await vi.waitFor(() => expect(inFront()).toEqual([1]));
        expect(focused()).toBe('route-preview-title');
        expect(window.location.href).toBe(address);

        key(document.activeElement!, 'Escape');
        await settle();

        expect([!!id(host, 'route-preview'), list(host).length]).toEqual([true, 2]);
        expect(focused()).toBe('route-part-1');
        expect(framed()).toEqual([10.06, 60, 10.12, 60.02]);
        await vi.waitFor(() => expect(inFront()).toEqual([]));

        await press(id(host, 'route-part-0'));
        await press(id(host, 'route-whole'));

        expect([!!id(host, 'route-preview'), list(host).length]).toEqual([true, 2]);
    });

    it('brings the part that is pointed at to the front, on the list and on the map, and a press there chooses it', async () => {
        const { host, inFront, onPart, fake } = await looking();
        const main = () => fake.layers.get('found-route')!['line-opacity'];

        id(host, 'route-part-1')!.dispatchEvent(new Event('pointerenter'));
        await vi.waitFor(() => expect(inFront()).toEqual([1]));
        expect(main()).toBe(DIM);

        id(host, 'route-part-1')!.dispatchEvent(new Event('pointerleave'));
        await vi.waitFor(() => expect(inFront()).toEqual([]));
        expect(main()).toBe(1);

        onPart('mousemove', 0);
        await settle();
        expect([inFront(), id(host, 'route-part-0')!.classList.contains('trip-lifted')]).toEqual([[0], true]);

        onPart('click', 1);
        await settle();
        expect(facts(host)).toContain('Del 2 av 2');
    });

    /** Follow the first part, stop, then open a fresh list from the same or a newer publication. */
    async function followedFirstPart(revision = '12') {
        const screen = await looking();
        const { host, ctl } = screen;
        await press(id(host, 'route-part-0'));
        server.queue.push(
            reply({
                revision: '12',
                id: uuid(1),
                route_id: uuid(1),
                activity: 'walking',
                total_m: long,
                line: WEST,
                notice,
            }),
        );

        await press(id(host, 'route-follow'));

        await vi.waitFor(() => expect(ctl.trips.state.follow?.uuid).toBe(`${uuid(1)}#0`));
        expect(server.asked.at(-1)!.url).toBe(`/api/routes/${uuid(1)}/geometry?revision=12&section=0`);

        await vi.waitFor(() => expect(id(host, 'route-finder')).toBeNull());
        expect(ctl.trips.state.follow?.outing?.revision).toBe('12');
        expect(ctl.trips.state.follow?.segments).toEqual([WEST]);
        // Another publication is listed anew before its preview is asked for.
        if (revision !== '12') server.queue.push(reply({ ...page([row(1), row(2)]), revision }));
        await findAfterStop(host);
        server.queue.push(reply({ ...inParts(), revision }));
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(id(host, 'route-part-1')).not.toBeNull());
        return screen;
    }

    it('takes no part of another publication for the one previously followed', async () => {
        const { host, fake } = await followedFirstPart('13');

        await press(id(host, 'route-part-0'));
        await settle();

        expect([id(host, 'route-following'), text(host, 'route-follow')]).toEqual([null, 'Følg ruten']);
        const markers = fake.sources.get('route-contact')!.data as {
            features: Array<{ geometry: { coordinates: number[] } }>;
        };
        expect(markers.features.map(({ geometry }) => geometry.coordinates)).toEqual([WEST[0], WEST.at(-1)]);
    });

    it('follows a chosen part that branches by its own lines, on the whole route’s ground', async () => {
        const branches = {
            shape: 'network',
            follow: false,
            follow_reason: 'catalogue.follow.network',
            follow_lines: true,
        };
        // The part's picture is coarser than its lines, which go outside it.
        const lines: Line[] = [WEST, [WEST[1]!, [10.08, 60.0119]]];
        const total_m = lines.flatMap((line) => line.slice(1).map((to, n) => haversine(at(line[n]!), at(to))));
        const start = vi.fn(FOLLOWS.follow);
        const answer = inParts([part(0, WEST, branches), part(1, EAST, { length_m: 300 })]);
        const bounds = [10.07, 60.01, 10.115, 60.012];
        const { host, ctl } = await looking({ ...answer, result: { ...answer.result, bounds } }, undefined, {
            ...FOLLOWS,
            followLines: start,
        });
        await press(id(host, 'route-part-0'));
        await settle();
        expect(id(host, 'route-preview-reason')).toBeNull();
        server.queue.push(
            reply({
                revision: '12',
                id: uuid(1),
                route_id: uuid(1),
                activity: 'walking',
                total_m: total_m.reduce((sum, metres) => sum + metres, 0),
                lines,
                notice,
            }),
        );
        await press(id(host, 'route-follow'));
        await vi.waitFor(() => expect(id(host, 'map-pair')).not.toBeNull());
        expect(start).toHaveBeenCalledWith(lines);
        expect(server.asked.at(-1)!.url).toBe(`/api/routes/${uuid(1)}/geometry?revision=12&section=0`);
        expect(ctl.trips.state.follow).toMatchObject({ uuid: `${uuid(1)}#0`, way: null });
    });

    it('follows only the chosen line and offers either part again after Stop', async () => {
        const { host } = await followedFirstPart();
        await press(id(host, 'route-part-1'));

        expect(id(host, 'route-follow')).not.toBeNull();

        await press(id(host, 'route-whole'));
        await press(id(host, 'route-part-0'));

        expect(id(host, 'route-follow')).not.toBeNull();
        expect(id(host, 'route-following')).toBeNull();
    });
});
