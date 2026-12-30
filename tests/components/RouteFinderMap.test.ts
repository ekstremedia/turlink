// The finder and the map behind it: what is drawn and lit, the address that opens the finder, and the panel's one head
// (`route-finder-support.ts`).
import {
    map,
    VIEW,
    uuid,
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
    moveMap,
    asked,
    rested,
    later,
    mountFinder,
    tab,
} from './route-finder-support';
import { describe, expect, it, vi } from 'vite-plus/test';
import MapScreen from '../../resources/js/components/map/MapScreen.vue';
import nb from '../../lang/nb.json';
import { fakeMap } from '../unit/fake-map';
import { setupMap } from './map-support';
import { mountPage } from './mount';

describe('an address that opens the finder before the device is read', () => {
    it('asks once the device is read, not before', async () => {
        const harness = setupMap();
        await harness.ctl.init();
        // As on a slow device: the page is up and the finder opens while the controller still reads.
        harness.ctl.state.ready = false;
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        await settle();
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        map.started[0]!.onSettled!(VIEW);
        harness.ctl.openPanel('finder');
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(searches()).toHaveLength(0);
        expect(host.textContent).not.toContain(nb['routes.state.broken']);

        harness.ctl.state.ready = true;

        await vi.waitFor(() => expect(searches()).toHaveLength(1));
        await settle();
        expect(id(host, `route-row-${uuid(1)}`)).not.toBeNull();
    });

    it('still knows that the map stood on the position when the finder opened', async () => {
        const fake = fakeMap();
        // What the panel has left of the map is north of the position.
        fake.camera.lat = 61;
        map.fake = fake.live;
        const harness = setupMap();
        await harness.ctl.init();
        harness.ctl.state.ready = false;
        harness.ctl.state.position = { lat: 60.01, lon: 10.095, h_acc: 8 } as never;
        mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        await settle();
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        map.started[0]!.onSettled!(VIEW);
        harness.ctl.openPanel('finder');
        await settle();
        // The panel has taken its room: the position is no longer in the middle of what the map shows.
        map.started[0]!.onSettled!({ ...VIEW, west: 10.11, east: 10.18 });

        harness.ctl.state.ready = true;

        await vi.waitFor(() => expect(searches()).toHaveLength(1));
        expect(fake.moves).toMatchObject([{ how: 'jump', to: { center: [10.095, 60.01] } }]);
    });
});

describe('the map', () => {
    /** Two results on one spot and one apart, on a map whose degree of longitude is 1000 px. */
    const spread = () => page([row(1), { ...row(2), marker: [10.071, 60.01] }, { ...row(3), marker: [10.2, 60.01] }]);

    async function drawn(options: Parameters<typeof mountFinder>[0] = {}) {
        const fake = fakeMap();
        map.fake = fake.live;
        server.queue.push(reply(spread()));
        const screen = await mountFinder(options);
        document.body.append(screen.host);
        await vi.waitFor(() => expect(fake.dots()).toHaveLength(2));
        /** The dot of these results, as the map finds it, and its place on the screen. */
        const dot = (ids: number[]) => {
            const { features } = fake.sources.get('found-dots')!.data as {
                features: Array<{ properties: { ids: string }; geometry: { coordinates: [number, number] } }>;
            };
            const found = features.find((feature) => feature.properties.ids === ids.map(uuid).join(' '))!;
            fake.features.splice(0, Infinity, found);
            return { point: fake.map.project(found.geometry.coordinates) };
        };
        const pressDot = async (ids: number[]) => {
            fake.fire('click', dot(ids));
            await settle();
        };
        /** Which of the two dots are drawn stronger. */
        const strong = () => {
            const inFront = fake.dotsInFront();
            return [[1, 2], [3]].map((ids) => inFront.includes(ids.map(uuid).join(' ')));
        };
        return { ...screen, fake, dot, pressDot, strong };
    }
    const title = (host: HTMLElement) => text(host, 'route-preview-title');

    it('has a dot for each spot, and a press on one opens its preview with the line, the whole route framed', async () => {
        const harness = setupMap();
        const release = vi.spyOn(harness.ctl, 'releaseFollow');
        const { host, fake, pressDot } = await drawn({ harness });

        await pressDot([3]);
        await vi.waitFor(() => expect(fake.line()).toBeDefined());

        expect(title(host)).toBe('Runde 3');
        expect(release).toHaveBeenCalled();
        // Only the preview belongs on the map until Back.
        expect(fake.dots()).toEqual([]);
        // The photos come from a file of their own that may be loaded before or after this, and have their own tests.
        const urls = server.asked.map(({ url }) => url).filter((url) => !url.includes('/photos?'));
        expect(urls.filter((url) => url.includes(uuid(3)))).toEqual([
            `/api/routes/${uuid(3)}?revision=12&part=0`,
            `/api/routes/${uuid(3)}/line?revision=12`,
            `/api/routes/${uuid(3)}/reports?revision=12`,
        ]);
        // The row's bounds, at once, and whole.
        expect(fake.moves.map((move) => [move.how, move.to])).toEqual([['fit', [10.06, 60, 10.12, 60.02]]]);

        await press(id(host, 'route-back'));
        expect(fake.moves.at(-1)!.how).toBe('ease');
        expect(fake.camera.zoom).toBe(14);
        await vi.waitFor(() => expect(fake.line()).toBeUndefined());
        expect(fake.dots()).toHaveLength(2);
        expect(searches()).toHaveLength(1);
    });

    it('opens a path pressed on the map that is not in the list, and has the paths only while the list is', async () => {
        const harness = setupMap();
        const fake = fakeMap();
        const path = {
            properties: { route: uuid(9), name: 'Gamle_stien' },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [10.3, 60.01],
                    [10.31, 60.011],
                ],
            },
        };
        Object.assign(fake.map, { queryRenderedFeatures: () => [path], setFilter: () => {} });
        map.fake = fake.live;
        server.tiles = true;
        const { host } = await mountFinder({ harness });
        document.body.append(host);
        await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeDefined());

        let answer!: (response: Response) => void;
        server.queue.push(new Promise<Response>((resolve) => (answer = resolve)));
        fake.fire('click', { point: fake.map.project([10.3, 60.01]) });
        await settle();

        // Under the map's name until the preview's own answer is there.
        expect(title(host)).toBe('Gamle stien');
        expect(server.asked.at(-1)!.url).toBe(`/api/routes/${uuid(9)}`);
        server.queue.push('offline');
        answer(reply(preview({ id: uuid(9), name: 'Gamle stien nord' })));
        await vi.waitFor(() => expect(title(host)).toBe('Gamle stien nord'));
        expect(id(host, 'route-preview')!.textContent).toContain('640');
        expect(id(host, 'route-preview')!.querySelector('[data-testid="route-credit"]')).not.toBeNull();

        await press(id(host, 'route-back'));
        harness.ctl.state.recorder.phase = 'recording';
        await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeUndefined(), { timeout: 2000 });
    });

    describe('a path of a route that has outings', () => {
        /** The path of route `n`, near the middle of the map. */
        const way = (n: number) => ({
            properties: { route: uuid(n), name: 'Gamle_stien' },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [10.3, 60.01],
                    [10.31, 60.011],
                ],
            },
        });
        const outing = (n: number, route: number, more: object = {}) => ({
            kind: 'outing',
            id: uuid(n),
            route_id: uuid(route),
            covers_route: true,
            finish: 'loop',
            total_m: 4200,
            ...more,
        });
        async function drawn(route: number, rows: unknown[]) {
            const fake = fakeMap();
            Object.assign(fake.map, { queryRenderedFeatures: () => [way(route)] });
            map.fake = fake.live;
            server.tiles = true;
            server.queue.push(reply(page(rows)));
            const { host } = await mountFinder({ harness: setupMap() });
            document.body.append(host);
            await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeDefined());
            const point = fake.map.project([10.3, 60.01]);
            /** What the set in front shows, of the two that take turns. */
            const lit = () => {
                const at = [0, 1].find((set) => fake.layers.get(`found-front-${set}`)?.['line-layer-opacity'] === 1);
                const states = at === undefined ? [] : [...(fake.states.get('found-routes') ?? [])];
                return states.flatMap(([route, state]) => (state[`front${at}`] ? [route] : []));
            };
            return {
                host,
                fake,
                click: () => fake.fire('click', { point }),
                hover: () => fake.fire('mousemove', { point }),
                lit,
            };
        }

        it('is the outing’s row: a press opens it, the pointer lifts it, and the row lights the path', async () => {
            const { host, fake, click, hover, lit } = await drawn(101, [row(1, outing(1, 101)), row(2)]);
            const its = () => id(host, `route-row-${uuid(1)}`)!;
            hover();
            await vi.waitFor(() => expect(its().classList.contains('trip-lifted')).toBe(true));
            expect(id(host, `route-row-${uuid(2)}`)!.classList.contains('trip-lifted')).toBe(false);
            click();
            await settle();
            expect(server.asked.at(-1)!.url).toContain(`/api/routes/${uuid(1)}`);
            expect(server.asked.some(({ url }) => url.includes(uuid(101)))).toBe(false);
            await press(id(host, 'route-back'));
            fake.fire('render');
            await vi.waitFor(() => expect(lit()).toEqual([]));
            its().dispatchEvent(new Event('pointerenter'));
            await vi.waitFor(() => expect(lit()).toEqual([uuid(1), uuid(101)]));
        });

        it('leads to the outing also where neither is in the list, and to a choice where there are several', async () => {
            const { host, fake, click, lit } = await drawn(109, [row(1)]);
            const told = (n: number, more: object = {}) => {
                const { id: of, covers_route, finish, total_m } = outing(n, 109, more) as Record<string, unknown>;
                return { id: of, covers_route, finish, total_m };
            };
            server.queue.push(
                reply(preview({ id: uuid(109), outings: [told(5)] })),
                reply(preview({ ...outing(5, 109), name: 'Runden' })),
            );
            click();
            await vi.waitFor(() => expect(title(host)).toBe('Runden'));
            expect(id(host, 'route-chooser')).toBeNull();
            expect(document.activeElement).toBe(id(host, 'route-preview-title'));
            await press(id(host, 'route-back'));
            fake.fire('render');

            server.queue.push(
                reply(preview({ id: uuid(109), outings: [told(5), told(6, { finish: 'one_way', total_m: 2100 })] })),
            );
            click();
            await vi.waitFor(() => expect(id(host, 'route-chooser')).not.toBeNull());
            const rows = [...host.querySelectorAll('[data-testid^="route-choice-"]')];
            expect(rows.map((one) => one.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
                expect.stringMatching(/^Gamle stien ?4,2 km.*Rundtur$/),
                expect.stringMatching(/^Gamle stien ?2,1 km.*Én vei$/),
            ]);
            await vi.waitFor(() => expect(document.activeElement).toBe(id(host, 'route-chooser-title')));
            // The path that was pressed is what is chosen about, before anything is pointed at.
            await vi.waitFor(() => expect(lit()).toEqual([uuid(109)]));
            rows[1]!.dispatchEvent(new Event('pointerenter'));
            await vi.waitFor(() => expect(lit()).toEqual([uuid(109)]));
        });

        // As a path without a name or a number is: its outing is in the list, and it never is.
        it('is offered beside an outing of a part of it in the list, and opens itself where it is chosen', async () => {
            const part = outing(1, 109, { covers_route: false });
            const { host, click, lit } = await drawn(109, [row(1, part)]);
            click();
            await vi.waitFor(() => expect(id(host, 'route-chooser')).not.toBeNull());
            expect(text(host, 'route-chooser-title')).toBe(nb['routes.here'].replace('{count}', '2'));
            const its = id(host, `route-choice-${uuid(109)}`)!;
            its.dispatchEvent(new Event('pointerenter'));
            await vi.waitFor(() => expect(lit()).toEqual([uuid(109)]));
            const { id: of, covers_route, finish, total_m } = part as Record<string, unknown>;
            server.queue.push(reply(preview({ id: uuid(109), outings: [{ id: of, covers_route, finish, total_m }] })));
            await press(its);
            await vi.waitFor(() => expect(id(host, 'route-preview-title')).not.toBeNull());
            expect(id(host, 'route-chooser')).toBeNull();
            expect(server.asked.some(({ url }) => url.includes(`/api/routes/${uuid(109)}`))).toBe(true);
        });

        it('restores the highlighted path in the chooser after previewing part of it', async () => {
            const { host, fake, click, lit } = await drawn(109, [row(1)]);
            const { id: of, covers_route, finish, total_m } = outing(5, 109, { covers_route: false });
            const outings = [{ id: of, covers_route, finish, total_m }];
            server.queue.push(reply(preview({ id: uuid(109), outings })));
            click();
            await vi.waitFor(() => expect(id(host, 'route-chooser')).not.toBeNull());
            await vi.waitFor(() => expect(lit()).toEqual([uuid(109)]));
            // The outing has no path of its own to light.
            const its = id(host, `route-choice-${uuid(5)}`)!;
            its.dispatchEvent(new Event('pointerenter'));
            await new Promise((resolve) => setTimeout(resolve, 120));
            expect(lit()).toEqual([uuid(109)]);
            server.queue.push(reply(preview({ ...outing(5, 109, { covers_route: false }), name: 'Delen' })));
            await press(its);
            await vi.waitFor(() => expect(title(host)).toBe('Delen'));
            expect(lit()).toEqual([]);
            await press(id(host, 'route-back'));
            fake.fire('render');
            await vi.waitFor(() => expect(id(host, 'route-chooser')).not.toBeNull());
            await vi.waitFor(() => expect(lit()).toEqual([uuid(109)]));
        });
    });

    it('keeps the preview and credit across closing and opening, and drops both when a walk starts', async () => {
        const harness = setupMap();
        await harness.store.putMeta('zone-offered', 'upload');
        const { host, fake, pressDot } = await drawn({ harness });
        await pressDot([3]);
        await vi.waitFor(() => expect(fake.line()).toBeDefined());
        const line = fake.line();
        const count = searches().length;
        await press(id(host, 'map-finder-close'));
        expect(text(host, 'route-selected-open')).toBe('Runde 3');
        expect(text(host, 'map-credits-day')).toBe('Turrutebasen, 15. des. 2026');
        await moveMap();
        await rested();
        expect(fake.line()).toEqual(line);
        expect(searches()).toHaveLength(count);
        await press(id(host, 'map-find'));
        expect(focused()).toBe('route-preview-title');
        await press(id(host, 'map-finder-close'));
        expect(id(host, 'route-selected-open')).not.toBeNull();
        await press(id(host, 'map-record'));
        await vi.waitFor(() => expect(id(host, 'map-pause')).not.toBeNull());
        await vi.waitFor(() => expect(id(host, 'route-selected-open')).toBeNull());
        expect(id(host, 'map-credits-day')).toBeNull();
        expect(fake.line()).toBeUndefined();
    });

    it('takes the paths off on the own view and once closed', async () => {
        const fake = fakeMap();
        map.fake = fake.live;
        server.tiles = true;
        const { host } = await mountFinder({ harness: setupMap() });
        document.body.append(host);
        const paths = () => !!fake.map.getSource('found-routes');
        await vi.waitFor(() => expect(paths()).toBe(true));

        await press(tab(host, 'mine'));
        await vi.waitFor(() => expect(paths()).toBe(false), { timeout: 2000 });
        await press(tab(host, 'public'));
        await vi.waitFor(() => expect(paths()).toBe(true));

        await press(id(host, 'map-finder-close'));
        await vi.waitFor(() => expect(paths()).toBe(false), { timeout: 2000 });
    });

    it('lists the results of one spot to choose by name, and Back goes a step at a time', async () => {
        const { host, fake, pressDot } = await drawn();

        await pressDot([1, 2]);

        expect(text(host, 'route-chooser-title')).toBe('2 på samme sted');
        expect(focused()).toBe('route-chooser-title');
        expect(id(host, 'route-search')!.closest('[hidden]')).not.toBeNull();
        expect(id(host, 'route-tabs')).toBeNull();
        expect(id(host, 'route-chooser')!.querySelector('[data-testid="route-credit"]')).not.toBeNull();

        await press(id(host, `route-choice-${uuid(2)}`));
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
        expect(id(host, 'route-chooser')).toBeNull();
        await press(id(host, 'route-back'));
        await vi.waitFor(() => expect(focused()).toBe(`route-choice-${uuid(2)}`));

        key(id(host, 'route-chooser-title')!, 'Escape');
        await vi.waitFor(() => expect(focused()).toBe(`route-row-${uuid(1)}`));
        expect(id(host, 'route-chooser')).toBeNull();
        expect(fake.camera.zoom).toBe(14);
        expect(id(host, 'map-finder')).not.toBeNull();
    });

    it('has one head for the chooser and what is opened from it, and Back takes one step at a time', async () => {
        const { host, pressDot } = await drawn();
        await pressDot([1, 2]);
        const heads = () => [...host.querySelectorAll('.map-finder h2')].map((head) => head.textContent!.trim());
        const panel = id(host, 'map-finder')!;
        const cross = panel.querySelector<HTMLElement>('.map-finder-title button')!;
        expect(heads()).toEqual(['2 på samme sted']);
        expect(cross.dataset.testid).toBe('route-chooser-back');

        await press(id(host, `route-choice-${uuid(2)}`));
        await vi.waitFor(() => expect(focused()).toBe('route-preview-title'));
        // The same ✕ now closes the panel. The arrow returns to the chooser.
        expect(heads()).toEqual(['Runde 2']);
        expect(id(host, 'map-finder-close')).toBe(cross);

        // A double press takes one step: its second press is the ✕ of what has just come under it.
        await press(id(host, 'route-back'));
        cross.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
        await settle();
        expect(id(host, 'route-chooser')).not.toBeNull();
        await vi.waitFor(() => expect(focused()).toBe(`route-choice-${uuid(2)}`));

        await later();
        await press(cross);
        await vi.waitFor(() => expect(focused()).toBe(`route-row-${uuid(1)}`));
        expect(heads()).toEqual([nb['nav.find']]);
        expect(cross.dataset.testid).toBe('map-finder-close');
    });

    it('ignores a stale hit on a hidden cluster and restores it with the camera on Back', async () => {
        const { host, fake, pressDot, dot } = await drawn();
        const hit = dot([1, 2]);
        const cluster = fake.features[0]!;
        await pressDot([3]);
        await vi.waitFor(() => expect(fake.line()).toBeDefined());

        fake.features.splice(0, Infinity, cluster);
        fake.fire('click', hit);
        await settle();
        expect(title(host)).toBe('Runde 3');
        expect(id(host, 'route-chooser')).toBeNull();
        await press(id(host, 'route-back'));
        await vi.waitFor(() => expect(fake.dots()).toHaveLength(2));
        await pressDot([1, 2]);
        await press(id(host, 'route-chooser-back'));

        expect(fake.camera.zoom).toBe(14);
    });

    it('asks after Back for what the person moved during a preview', async () => {
        const { host, fake, pressDot } = await drawn();
        await pressDot([3]);
        await vi.waitFor(() => expect(fake.line()).toBeDefined());
        fake.gesture({ zoom: 10 });
        await moveMap({ ...VIEW, west: 10.3, east: 10.37 });
        await rested();
        expect(searches()).toHaveLength(1);

        await press(id(host, 'route-back'));

        expect(fake.camera.zoom).toBe(10);
        await asked(2);
        expect(searches()[1]!.body!.box).toEqual([10.3, 60, 10.37, 60.02]);
    });

    it('says one route in the singular where the other of a spot is gone', async () => {
        const { host, pressDot } = await drawn();
        await pressDot([1, 2]);
        server.queue.push(reply({}, 404));
        await press(id(host, `route-choice-${uuid(2)}`));
        await vi.waitFor(() => expect(text(host, 'route-preview-state')).toBe(nb['routes.state.not_found']));
        await press(id(host, 'route-back'));
        expect(text(host, 'route-chooser-title')).toBe(nb['routes.here_one']);
    });

    it('asks about the map’s paths again when a new search is sent', async () => {
        const fake = fakeMap();
        map.fake = fake.live;
        server.tiles = true;
        await mountFinder();
        const asks = () => server.asked.filter((request) => request.url === '/api/routes/map').length;
        await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeDefined());
        const before = asks();
        await moveMap();
        await vi.waitFor(() => expect(asks()).toBe(before + 1), { timeout: 3000 });
    });

    it('asks about no paths for a search the gate refuses, as with a walk begun in another tab', async () => {
        const fake = fakeMap();
        map.fake = fake.live;
        server.tiles = true;
        const { host, ctl } = await mountFinder();
        const asks = () => server.asked.filter((request) => request.url === '/api/routes/map').length;
        await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeDefined());
        const before = [asks(), searches().length];
        // Nothing here is told of that walk: the gate reads it when asked.
        vi.spyOn(ctl, 'gateState').mockResolvedValue({ recording: true });
        await moveMap();
        await vi.waitFor(() => expect(id(host, 'route-reload')).not.toBeNull(), { timeout: 3000 });
        expect([asks(), searches().length]).toEqual(before);
    });

    it('draws the dot of the row under the pointer or with the focus stronger, and lifts the row of a dot', async () => {
        const { host, fake, dot, strong } = await drawn();
        const row3 = id(host, `route-row-${uuid(3)}`)!;

        // Rows that pass under a pointer, as when a wheel turns, are not told: the one it rests on is.
        row3.dispatchEvent(new Event('pointerenter'));
        await settle();
        expect(strong()).toEqual([false, false]);
        await vi.waitFor(() => expect(strong()).toEqual([false, true]));
        row3.dispatchEvent(new Event('pointerleave'));
        id(host, `route-row-${uuid(2)}`)!.focus();
        await vi.waitFor(() => expect(strong()).toEqual([true, false]));
        id(host, `route-row-${uuid(2)}`)!.blur();
        fake.fire('mousemove', dot([1, 2]));
        await new Promise((resolve) => setTimeout(resolve, 120));
        await settle();
        expect([1, 2, 3].map((n) => id(host, `route-row-${uuid(n)}`)!.classList.contains('trip-lifted'))).toEqual([
            true,
            true,
            false,
        ]);
    });

    it('has the dots only while the public view is shown, and nothing once the finder is closed', async () => {
        const { host, fake } = await drawn();

        await press(tab(host, 'mine'));
        await vi.waitFor(() => expect(fake.dots()).toHaveLength(0));
        await press(tab(host, 'public'));
        await vi.waitFor(() => expect(fake.dots()).toHaveLength(2));

        await press(id(host, 'map-finder-close'));
        await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull(), { timeout: 2000 });
        await vi.waitFor(() => expect(fake.sources.has('found-dots')).toBe(false));
        expect(fake.listening()).toBe(0);
    });

    it('is put back on the position when the panel took its room at the opening', async () => {
        const fake = fakeMap();
        // What the panel left of the map is north of the position.
        fake.camera.lat = 61;
        map.fake = fake.live;
        await mountFinder({ position: { lat: 60.01, lon: 10.095 } });

        expect(fake.moves).toMatchObject([{ how: 'jump', to: { center: [10.095, 60.01] } }]);
    });
});

describe('the panel’s one head', () => {
    const heads = (host: HTMLElement) => [...host.querySelectorAll('.map-finder h2')];
    const titles = (host: HTMLElement) => heads(host).map((head) => head.textContent!.trim());

    it('lets Back return to the list separately from closing the preview', async () => {
        const { host, ctl } = await mountFinder();
        document.body.append(host);
        expect(titles(host)).toEqual([nb['nav.find']]);
        const cross = id(host, 'map-finder-close')!;
        expect([cross.getAttribute('aria-label'), cross.getAttribute('title')]).toEqual([nb['nav.close'], null]);

        await press(id(host, `route-row-${uuid(2)}`));
        expect(titles(host)).toEqual(['Runde 2']);
        expect(heads(host)[0]!.getAttribute('data-testid')).toBe('route-preview-title');
        expect(focused()).toBe('route-preview-title');
        expect(id(host, 'map-finder-close')).toBe(cross);
        const back = id(host, 'route-back')!;
        // Its word is its name, and where it goes is told on top of that.
        expect([back.getAttribute('aria-label'), back.getAttribute('title'), back.textContent!.trim()]).toEqual([
            null,
            nb['routes.back'],
            nb['routes.community.all'],
        ]);
        expect(id(host, 'route-preview')!.querySelector('button.square')).toBeNull();

        back.focus();
        await press(back);
        expect(ctl.state.panel).toBe('finder');
        expect(id(host, 'route-preview')).toBeNull();
        expect(titles(host)).toEqual([nb['nav.find']]);
        await vi.waitFor(() => expect(focused()).toBe(`route-row-${uuid(2)}`));

        await later();
        await press(cross);
        expect(ctl.state.panel).toBe('none');
    });

    // A phone may count each of two quick taps as a first one, so `detail` alone does not tell a double tap.
    it('does nothing for a second tap just after Back has taken a step, whatever the tap is counted as', async () => {
        const { host, ctl } = await mountFinder();
        const cross = id(host, 'map-finder-close')!;
        const tap = async () => {
            (id(host, 'route-back') ?? cross).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
            await settle();
        };
        await press(id(host, `route-row-${uuid(1)}`));
        await tap();
        await tap();
        expect([ctl.state.panel, id(host, 'route-preview')]).toEqual(['finder', null]);
        // What is opened since has a ✕ of its own, which answers at once.
        await press(id(host, `route-row-${uuid(2)}`));
        await tap();
        expect([ctl.state.panel, id(host, 'route-preview')]).toEqual(['finder', null]);

        await later();
        await tap();
        expect(ctl.state.panel).toBe('none');
    });

    // After a press on plain text or on the map the focus is not in the panel, and the screen has the Escape.
    it('takes the panel’s step for Escape wherever the focus is, and closes only from the list', async () => {
        const { host, ctl } = await mountFinder();
        document.body.append(host);
        const escape = async () => {
            (document.activeElement as HTMLElement | null)?.blur();
            key(document.body, 'Escape');
            await settle();
        };
        await press(id(host, `route-row-${uuid(1)}`));
        await escape();
        expect([ctl.state.panel, id(host, 'route-preview')]).toEqual(['finder', null]);
        await escape();
        expect(ctl.state.panel).toBe('none');
    });

    it('takes one step for a double press, and Escape on the ✕ or the title takes the same step', async () => {
        const { host, ctl } = await mountFinder();
        document.body.append(host);
        const cross = id(host, 'map-finder-close')!;
        const click = async (detail: number) => {
            (id(host, 'route-back') ?? cross).dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
            await settle();
        };

        await press(id(host, `route-row-${uuid(1)}`));
        await click(1);
        await click(2);
        await click(3);
        expect([ctl.state.panel, id(host, 'route-preview')]).toEqual(['finder', null]);

        for (const on of [() => heads(host)[0]!, () => cross]) {
            await press(id(host, `route-row-${uuid(1)}`));
            key(on(), 'Escape');
            await settle();
            expect([ctl.state.panel, id(host, 'route-preview')]).toEqual(['finder', null]);
        }
    });

    it('says a long name whole, over lines of its own', async () => {
        const name = 'Den lange stien rundt hele Nordmarka og tilbake igjen langs vannet';
        server.queue.push(reply(page([row(1, { name })])));
        const { host } = await mountFinder();
        await press(id(host, `route-row-${uuid(1)}`));
        expect(titles(host)).toEqual([name]);
    });

    it('has the day of the data in the map’s credits while something of the catalogue is drawn', async () => {
        const fake = fakeMap();
        map.fake = fake.live;
        const { host } = await mountFinder();
        const day = () => text(host, 'map-credits-day');
        await vi.waitFor(() => expect(day()).toBe('Turrutebasen, 15. des. 2026'));
        await press(tab(host, 'mine'));
        expect(day()).toBeUndefined();
        await press(tab(host, 'public'));
        expect(day()).toBe('Turrutebasen, 15. des. 2026');
        await press(id(host, 'map-finder-close'));
        expect(day()).toBeUndefined();
    });

    it('closes with a second press on Find routes, which is told as open while it is', async () => {
        const { host, ctl } = await mountFinder();
        const find = id(host, 'map-find')!;
        expect(find.getAttribute('aria-expanded')).toBe('true');
        await later();
        await press(find);
        expect([ctl.state.panel, find.getAttribute('aria-expanded')]).toEqual(['none', 'false']);
    });

    it('does nothing for the second press of one gesture on Find routes', async () => {
        const harness = setupMap();
        await harness.ctl.init();
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        await settle();
        const click = async (detail: number) => {
            id(host, 'map-find')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
            await settle();
        };
        // A double click, and a double tap that a phone counts as two first ones.
        await click(1);
        await click(2);
        await click(1);
        expect(harness.ctl.state.panel).toBe('finder');
        await later();
        await click(1);
        await click(2);
        expect(harness.ctl.state.panel).toBe('none');
    });

    it('opens again at once with Find routes after it was closed by something else', async () => {
        const { host, ctl } = await mountFinder();
        await press(id(host, 'map-finder-close'));
        await press(id(host, 'map-find'));
        expect(ctl.state.panel).toBe('finder');
    });
});
