// The live route layer, the list and the steps from a press on a line to the card and its details.
// `route-finder-support.ts` supplies the server and the map screen.
import {
    map,
    screens,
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
    narrowWindow,
    tab,
} from './route-finder-support';
import { describe, expect, it, vi } from 'vite-plus/test';
import MapScreen from '../../resources/js/components/map/MapScreen.vue';
import { routeFinderSource } from '../../resources/js/components/map/route-finder-source';
import { shareSheetSource } from '../../resources/js/components/map/share-sheet-source';
import { routeSelection } from '../../resources/js/routes/selection';
import nb from '../../lang/nb.json';
import { fakeMap } from '../unit/fake-map';
import { setupMap } from './map-support';
import { easing, mountPage, unmountPages } from './mount';
import walker from '../fixtures/api/walker-preview.json';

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

    async function escape() {
        key(document.body, 'Escape');
        await settle();
    }

    it('takes Escape on the activities before the card beside them', async () => {
        const { host, pressDot } = await drawn();
        await pressDot([1, 2]);
        const activities = id(host, 'route-activities')!;
        await press(activities);
        const choice = id(host, 'route-activity-skiing')!;
        choice.focus();
        key(choice, 'Escape');
        await settle();
        expect(activities.getAttribute('aria-expanded')).toBe('false');
        expect(focused()).toBe('route-activities');
        expect(id(host, 'route-card')).not.toBeNull();
        key(activities, 'Escape');
        await settle();
        expect(id(host, 'route-card')).toBeNull();
        expect(id(host, 'map-finder')).not.toBeNull();
    });

    it('leaves the focused card in place while Escape dismisses map overlays', async () => {
        const { host, pressDot } = await drawn();
        await pressDot([1, 2]);
        const ui = screens.at(-1)!;
        const title = id(host, 'route-preview-title')!;
        ui.layersOpen = true;
        await settle();
        title.focus();
        key(title, 'Escape');
        await settle();
        expect(ui.layersOpen).toBe(false);
        expect(id(host, 'route-card')).not.toBeNull();
        ui.weatherOpen = true;
        await settle();
        title.focus();
        key(title, 'Escape');
        await settle();
        expect(ui.weatherOpen).toBe(false);
        expect(id(host, 'route-card')).not.toBeNull();
        expect(document.activeElement).toBe(title);
    });

    it('describes a standalone card, its current choice and the open heading without a hidden tab', async () => {
        narrowWindow();
        const { host, pressDot } = await drawn();
        document.title = 'Kart · TurLink';
        const view = host.querySelector('#map-finder-view')!;
        const title = () => id(host, 'route-preview-title')!;
        expect(view.getAttribute('role')).toBe('tabpanel');
        await pressDot([1, 2]);
        expect(title().tagName).toBe('BUTTON');
        expect(view.hasAttribute('role')).toBe(false);
        expect(view.hasAttribute('aria-labelledby')).toBe(false);
        await press(id(host, 'route-next'));
        await press(id(host, 'route-pages'));
        expect(view.hasAttribute('role')).toBe(false);
        const current = id(host, 'route-pick')!.querySelectorAll('[aria-current="true"]');
        expect([...current]).toEqual([id(host, `route-choice-${uuid(2)}`)]);
        await press(current[0]);
        await press(title());
        expect(view.hasAttribute('role')).toBe(false);
        expect(title().tagName).toBe('H2');
        // It takes the focus to be read out, and is no stop of the Tab key: there is nothing to press.
        expect(title().tabIndex).toBe(-1);
        expect(document.activeElement).toBe(title());
        // The tab and the history say which route is open, and the map's own name is back after it.
        expect(document.title).toBe(`${title().textContent!.trim()} · TurLink`);
        await escape();
        expect(document.title).toBe('Kart · TurLink');
        expect(title().tagName).toBe('BUTTON');
        await escape();
        expect(view.getAttribute('role')).toBe('tabpanel');
        expect(view.getAttribute('aria-labelledby')).toBe('map-finder-tab-public');
    });

    it('opens a lone dot, frames its route and reads reports on the first press', async () => {
        const { host, fake, pressDot } = await drawn();
        server.queue.push(reply(preview({ id: uuid(3), name: 'Runde 3' })));
        await pressDot([3]);
        await vi.waitFor(() => expect(title(host)).toBe('Runde 3'));
        expect(id(host, 'route-card')).toBeNull();
        expect(id(host, 'route-open')).not.toBeNull();
        expect(focused()).toBe('route-preview-title');
        await vi.waitFor(() => expect(fake.line()).toBeDefined());
        expect(fake.dots()).toEqual([]);
        const reads = server.asked
            .map(({ url }) => url)
            .filter((url) => url.includes(uuid(3)) && !url.includes('/photos?'));
        expect(reads.sort()).toEqual([
            `/api/routes/${uuid(3)}`,
            `/api/routes/${uuid(3)}/line?revision=12`,
            `/api/routes/${uuid(3)}/reports?revision=12`,
        ]);
        expect(fake.moves.map((move) => [move.how, move.to])).toEqual([['fit', [10.06, 60, 10.12, 60.02]]]);

        await escape();
        expect(fake.moves.at(-1)!.how).toBe('ease');
        expect(fake.camera.zoom).toBe(14);
        expect(id(host, 'route-card')).toBeNull();
        expect(id(host, 'map-finder')).not.toBeNull();
        await vi.waitFor(() => expect(fake.line()).toBeUndefined());
        expect(fake.dots()).toHaveLength(2);
        expect(searches()).toHaveLength(1);
    });

    const at: [number, number] = [10.3, 60.01];
    const path = (n: number) => ({
        properties: { route: uuid(n), name: 'Gamle_stien_' + n, activity: 'walking', length_m: n * 1000 },
        geometry: { type: 'LineString', coordinates: [at, [10.31, 60.011]] },
    });

    it('waits for the base map, then opens a path from the map without asking for a list', async () => {
        const fake = fakeMap();
        map.fake = fake.live;
        server.tiles = true;
        const { ctl } = setupMap();
        await ctl.init();
        const host = mountPage(MapScreen, { ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        document.body.append(host);
        await vi.waitFor(() => expect(map.started).toHaveLength(1));
        await settle();
        const layerReads = () =>
            server.asked.filter(({ url }) => ['/api/routes/map', '/api/routes/walkers'].includes(url));
        expect(layerReads()).toEqual([]);
        map.started[0]!.onSettled!(VIEW);
        await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeDefined());
        await vi.waitFor(() =>
            expect(
                layerReads()
                    .map(({ url }) => url)
                    .sort(),
            ).toEqual(['/api/routes/map', '/api/routes/walkers']),
        );
        expect(id(host, 'map-finder')).toBeNull();
        fake.features.push(path(1));
        const point = fake.map.project(at);
        fake.fire('click', { point });
        await vi.waitFor(() => expect(id(host, 'route-open')).not.toBeNull());
        expect(id(host, 'route-card')).toBeNull();
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
        expect(id(host, 'route-back')).toBeNull();
        await press(id(host, 'map-finder-close'));
        await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull());
        expect(fake.map.getSource('found-routes')).toBeDefined();
        expect(searches()).toEqual([]);
    });

    it.each(['fails', 'stalls', 'finishes during retry'])(
        'restores paths when the first map text request %s and the finder recovers',
        async (how) => {
            const fake = fakeMap();
            map.fake = fake.live;
            server.tiles = true;
            const texts = vi.fn(async () => nb);
            let finish: (() => void) | undefined;
            let fresh: (() => void) | undefined;
            if (how === 'fails') texts.mockRejectedValueOnce(new Error('unavailable'));
            else
                texts.mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            finish = () => resolve({ ...nb, 'routes.activity.walking': 'Old' });
                        }),
                );
            if (how === 'finishes during retry')
                texts.mockImplementationOnce(
                    () =>
                        new Promise((resolve) => {
                            fresh = () => resolve(nb);
                        }),
                );
            shareSheetSource.texts = texts;
            const { ctl } = setupMap();
            await ctl.init();
            const host = mountPage(MapScreen, {
                ctl,
                languages: [],
                tilesUrl: '/tiles',
                storage: 'device',
            });
            await vi.waitFor(() => expect(map.started).toHaveLength(1));
            map.started[0]!.onSettled!(VIEW);
            await settle();
            expect(texts).toHaveBeenCalledTimes(1);
            expect(fake.map.getSource('found-routes')).toBeUndefined();

            // The failed chunk offers Retry now, without waiting for the stalled request's deadline.
            const component = routeFinderSource.component;
            if (finish) routeFinderSource.component = () => Promise.reject(new Error('gone'));
            await press(id(host, 'map-find'));
            if (finish) {
                await vi.waitFor(() => expect(id(host, 'map-finder-routes-retry')).not.toBeNull());
                routeFinderSource.component = component;
                await press(id(host, 'map-finder-routes-retry'));
                if (fresh) {
                    finish();
                    await settle();
                    expect(fake.map.getSource('found-routes')).toBeUndefined();
                    fresh();
                }
            }
            const row = () => id(host, `route-row-${uuid(1)}`);
            await vi.waitFor(() => expect(row()).not.toBeNull());
            await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeDefined());
            if (!fresh) finish?.();
            await settle();
            expect(texts).toHaveBeenCalledTimes(2);
            expect(routeSelection(ctl).state.activity).toBe(nb['routes.activity.walking']);
            expect(server.asked.filter(({ url }) => url === '/api/routes/walkers')).toHaveLength(1);
            await press(row());
            await vi.waitFor(() => expect(fake.line()).toBeDefined());
        },
    );

    /** A press in the map beside a list containing other routes or outings on the same path. */
    async function paths(routes: number[], rows: unknown[] = [row(1)]) {
        const fake = fakeMap();
        map.fake = fake.live;
        server.tiles = true;
        server.queue.push(reply(page(rows)));
        const screen = await mountFinder();
        document.body.append(screen.host);
        await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeDefined());
        fake.features.push(...routes.map(path));
        const point = fake.map.project(at);
        const click = async () => {
            fake.fire('click', { point });
            await settle();
        };
        const hover = () => fake.fire('mousemove', { point });
        const lit = () => {
            const at = [0, 1].find((set) => fake.layers.get(`found-front-${set}`)?.['line-layer-opacity'] === 1);
            const states = at === undefined ? [] : [...(fake.states.get('found-routes') ?? [])];
            return states.flatMap(([route, state]) => (state[`front${at}`] ? [route] : []));
        };
        return { ...screen, fake, click, hover, lit };
    }

    function paste(hash: string) {
        window.dispatchEvent(new HashChangeEvent('hashchange', { newURL: location.origin + '/kart' + hash }));
    }
    it.each(['#find', '#12/61.7/8.4&find'])(
        'an explicit finder link %s returns from a card to the list',
        async (hash) => {
            const { ctl, host, click } = await paths([2, 3]);
            await press(id(host, 'map-finder-close'));
            await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull());
            paste('#12/61.7/8.4');
            await settle();
            await click();
            await vi.waitFor(() => expect(id(host, 'route-card')).not.toBeNull());
            paste(hash);
            await vi.waitFor(() => expect(routeSelection(ctl).state.step).toBe('list'));
            expect(id(host, 'route-card')).toBeNull();
            expect(id(host, 'map-finder')).not.toBeNull();
            expect(routeSelection(ctl).state.hits).toEqual([]);
        },
    );
    it.each(['route-card', 'route-pick', 'route-open'])(
        'a camera-only link clears a %s without opening a list',
        async (step) => {
            const { ctl, host, click } = await paths(
                step === 'route-pick' ? [2, 3, 4, 5, 6, 7] : step === 'route-card' ? [2, 3] : [2],
            );
            await press(id(host, 'map-finder-close'));
            await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull());
            const before = searches().length;
            server.queue.push(reply(preview({ id: uuid(2) })));
            await click();
            await vi.waitFor(() => expect(id(host, step)).not.toBeNull());
            paste('#12/61.7/8.4');
            await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull());
            expect(routeSelection(ctl).state.hits).toEqual([]);
            expect(searches()).toHaveLength(before);
        },
    );
    it('a camera-only link clears a card above a list and keeps the list', async () => {
        const { ctl, host, click } = await paths([2, 3]);
        await click();
        expect(id(host, 'route-card')).not.toBeNull();
        paste('#12/61.7/8.4');
        await vi.waitFor(() => expect(id(host, 'route-card')).toBeNull());
        expect(id(host, 'map-finder')).not.toBeNull();
        expect(routeSelection(ctl).state.step).toBe('list');
        expect(routeSelection(ctl).state.hits).toEqual([]);
    });

    /** The same trail belongs to both a marked route and one of the map's walk layers. */
    async function mixed(shared: boolean, whileReviewing?: () => void) {
        const screen = await paths([9]);
        const { ctl, fake } = screen;
        const line: [number, number][] = [at, [10.31, 60.011]];
        const walk = { uuid: uuid(5), name: 'Kveldstur', shared, lines: [line], startedAtMs: 1000, distanceM: 650 };
        Object.assign(fake.live as object, {
            walksAt: () => [{ id: walk.uuid, name: walk.name, shared, walk: true, lines: walk.lines, px: 0 }],
        });
        ctl.state.settings.tracks = true;
        ctl.state.settings.heat = ctl.state.settings.heatFriends = shared;
        await settle();
        const refresh = (lines: [number, number][][]) => {
            const walks = lines.length ? [{ ...walk, lines }] : [];
            if (shared)
                ctl.trips.state.heat = {
                    status: 'ready',
                    trails: walks.length ? [{ walks, parts: lines.map((line) => ({ n: 1, line })) }] : [],
                };
            else ctl.trips.state.ghosts = walks;
        };
        refresh(walk.lines);
        await settle();
        const selection = routeSelection(ctl);
        // The synthetic track has no backing trip. Keep the review loading while returning to the picker.
        if (!shared)
            vi.spyOn(ctl.trips, 'openReview').mockImplementation(async (uuid) => {
                ctl.openPanel('none');
                ctl.trips.state.review = { uuid, status: 'loading', trip: null, progress: 0, playing: false };
            });
        await screen.click();
        if (shared) expect(text(screen.host, 'route-pages')).toBe('1 av 2 her');
        else {
            expect(ctl.trips.state.review?.uuid).toBe(walk.uuid);
            expect(id(screen.host, 'route-card')).toBeNull();
            expect(selection.state.reviewChoices?.label).toBe('2 på samme sted');
            whileReviewing?.();
            selection.state.reviewChoices!.show();
            await settle();
            expect(ctl.trips.state.review).toBeNull();
            expect(selection.state.reviewChoices).toBeNull();
            if (!whileReviewing) expect(id(screen.host, 'route-pick')).not.toBeNull();
        }
        return { ...screen, refresh, walk, selection };
    }
    it.each([false, true])(
        'rechecks published alternatives when leaving a personal review (withdrawn %s)',
        async (withdrawn) => {
            const walk = {
                id: uuid(9),
                name: 'Sammen ved bekken',
                grade: 'easy',
                activity: 'walking',
                total_m: 640,
                community_revision: '12',
                walker_path: [at, [10.31, 60.011]],
            };
            server.walkers = [walk];
            const { host, selection } = await mixed(false, () => {
                if (withdrawn) server.walkers = [];
            });
            if (withdrawn) {
                await vi.waitFor(() => expect(selection.state.hits).toHaveLength(0));
                expect(id(host, 'route-choice-' + walk.id)).toBeNull();
            } else {
                await vi.waitFor(() => expect(text(host, 'route-choice-' + walk.id)).toContain(walk.name));
                expect(selection.state.hits[1]?.lines).toEqual([walk.walker_path]);
            }
        },
    );
    it.each([true, false])(
        'keeps a public route open across walk refreshes and drops revoked pages (shared %s)',
        async (shared) => {
            const { host, refresh, walk, selection } = await mixed(shared);
            server.queue.push(reply(preview({ id: uuid(9), name: 'Hele stien' })));
            await press(id(host, shared ? 'route-next' : 'route-choice-' + uuid(9)));
            await press(id(host, 'route-preview-title'));
            await vi.waitFor(() => expect(id(host, 'route-open')).not.toBeNull());
            refresh([...walk.lines]);
            await settle();
            expect(id(host, 'route-open')).not.toBeNull();
            expect(text(host, 'route-pages')).toBe('2 av 2 her');
            refresh([]);
            expect(selection.state.hits.map((item) => item.id)).toEqual([uuid(9)]);
            await settle();
            expect(title(host)).toBe('Hele stien');
            expect(id(host, 'route-open')).not.toBeNull();
            expect(id(host, 'route-pages')).toBeNull();
            await escape();
            expect(title(host)).toBe('Hele stien');
            expect(id(host, 'route-pages')).toBeNull();
        },
    );
    it('does not restore a withdrawn heatmap walk after reviewing my own walk', async () => {
        const { ctl, host, refresh, selection, walk } = await mixed(true);
        const mine = { id: uuid(7), name: 'Morgentur', walk: true as const, lines: walk.lines };
        selection.state.hits = [mine, ...selection.state.hits];
        selection.choose();
        await settle();
        vi.spyOn(ctl.trips, 'openReview').mockImplementation(async (uuid) => {
            ctl.openPanel('none');
            ctl.trips.state.review = { uuid, status: 'loading', trip: null, progress: 0, playing: false };
        });
        await press(id(host, 'route-choice-' + mine.id));
        expect(ctl.trips.state.review?.uuid).toBe(mine.id);
        refresh([]);
        selection.state.reviewChoices!.show();
        await settle();
        expect(selection.state.hits.map((item) => item.id)).toEqual([mine.id, uuid(9)]);
        expect(id(host, 'route-choice-' + walk.uuid)).toBeNull();
    });
    it('replaces the selected shared cut and closes the card when the walk is withdrawn', async () => {
        const { host, refresh, selection } = await mixed(true);
        const shorter: [number, number][][] = [[at, [10.301, 60.011]]];
        refresh(shorter);
        expect(selection.current()?.lines).toEqual(shorter);
        await settle();
        expect(id(host, 'route-card')).not.toBeNull();
        refresh([]);
        expect(selection.state.hits).toEqual([]);
        await settle();
        expect(id(host, 'route-card')).toBeNull();
    });

    it('leaves a picture of a card that closes, and none of a walk that is withdrawn', async () => {
        const { host, refresh, selection } = await mixed(true);
        const picture = () => host.querySelector('.route-still');
        const motion = easing();
        try {
            selection.close();
            await settle();
            expect(picture()?.textContent).toContain('Kveldstur');
            // It is nobody's to find or to press.
            expect(picture()!.querySelector('[data-testid]')).toBeNull();
            expect(picture()!.closest('[inert]')).not.toBeNull();
            await motion.end();
            expect(picture()).toBeNull();
        } finally {
            motion.stop();
        }
        refresh([]);
        await settle();
        expect(host.textContent).not.toContain('Kveldstur');
    });
    it('takes a withdrawn walk off the screen at once, also where a card would have slid out', async () => {
        const { host, refresh } = await mixed(true);
        expect(text(host, 'route-card')).toContain('Kveldstur');
        const motion = easing();
        try {
            refresh([]);
            await settle();
            expect(host.querySelector('.route-still')).toBeNull();
            expect(host.textContent).not.toContain('Kveldstur');
        } finally {
            motion.stop();
        }
    });

    it('excludes a boat crossing from a trail on the card as in the opened details', async () => {
        const { host, click } = await paths([2, 3]);
        server.queue.push(
            reply(preview({ id: uuid(2), name: 'Sjøstien', length_m: 3600, crossing: 'part', crossing_m: 700 })),
        );
        await click();
        await vi.waitFor(() => expect(title(host)).toBe('Sjøstien'));
        expect(text(host, 'route-card')).toContain('2,9 km');
        await press(id(host, 'route-preview-title'));
        expect(text(host, 'route-details-length')).toContain('2,9 km');
    });
    it('subtracts the crossing once and restores the pressed section on Back from the whole route or another section', async () => {
        const { host, fake, click } = await paths([]);
        const feature = path(2);
        Object.assign(feature.properties, { part: 0, parts: 2, position: 1, length_m: 1200 });
        fake.features.push(feature, path(3));
        const answer = preview({
            id: uuid(2),
            name: 'Øystien',
            shape: 'sections',
            sections: 2,
            length_m: undefined,
            mapped_m: 3900,
            crossing: 'part',
            crossing_m: 600,
        });
        server.queue.push(
            reply({
                ...answer,
                sections: [
                    {
                        section: 0,
                        shape: 'line',
                        length_m: 1800,
                        crossing: 'part',
                        crossing_m: 600,
                        follow: false,
                        lines: answer.preview.lines,
                    },
                    { section: 1, shape: 'line', length_m: 2700, follow: false, lines: answer.preview.lines },
                ],
            }),
        );
        await click();
        await vi.waitFor(() => expect(title(host)).toBe('Øystien'));
        expect(text(host, 'route-card')).toContain('1,2 km');
        const pin = fake.sources.get('route-contact')!.data;
        await press(id(host, 'route-preview-title'));
        expect(text(host, 'route-whole')).toContain('3,9 km');
        expect(text(host, 'route-details-length')).toContain('1,2 km');

        // The compact card always describes the section at the original press.
        for (const another of [false, true]) {
            await press(id(host, 'route-whole'));
            if (another) await press(id(host, 'route-part-1'));
            expect(text(host, 'route-details-length')).toContain(another ? '2,7 km' : '3,9 km');
            await escape();
            expect(text(host, 'route-card')).toContain('1,2 km');
            expect(text(host, 'route-card')).toContain('Del 1');
            expect(fake.sources.get('route-contact')!.data).toEqual(pin);
            await press(id(host, 'route-preview-title'));
            expect(text(host, 'route-details-length')).toContain('1,2 km');
        }
        expect(server.asked.filter(({ url }) => url === `/api/routes/${uuid(2)}`)).toHaveLength(1);
    });
    it('omits the length of a boat crossing with no walking at all', async () => {
        const { host, click } = await paths([2, 3]);
        server.queue.push(
            reply(preview({ id: uuid(2), name: 'Båten', length_m: 3100, crossing: 'all', crossing_m: 3100 })),
        );
        await click();
        await vi.waitFor(() => expect(title(host)).toBe('Båten'));
        expect(text(host, 'route-card')).not.toMatch(/\d+ (?:km|m)/);
    });

    it('names an unlisted path at once, then shows its preview even when the fine line fails', async () => {
        const { host, fake, click, ctl } = await paths([9]);
        let answer!: (response: Response) => void;
        server.queue.push(new Promise<Response>((resolve) => (answer = resolve)));
        await click();
        expect(title(host)).toBe('Gamle stien 9');
        expect(server.asked.at(-1)!.url).toBe(`/api/routes/${uuid(9)}`);
        server.queue.push('offline');
        answer(reply(preview({ id: uuid(9), name: 'Gamle stien nord' })));
        await vi.waitFor(() => expect(title(host)).toBe('Gamle stien nord'));
        expect(fake.moves.map((move) => move.how)).toEqual(['fit']);
        expect(id(host, 'route-preview')!.textContent).toContain('640');
        expect(id(host, 'route-preview')!.querySelector('[data-testid="route-credit"]')).not.toBeNull();
        expect(server.asked.filter(({ url }) => url === `/api/routes/${uuid(9)}`)).toHaveLength(1);
        ctl.state.recorder.phase = 'recording';
        await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeUndefined(), { timeout: 2000 });
    });

    describe('a path of a route that has outings', () => {
        const outing = (n: number, route: number, more: object = {}) => ({
            kind: 'outing',
            id: uuid(n),
            route_id: uuid(route),
            covers_route: true,
            finish: 'loop',
            total_m: 4200,
            ...more,
        });

        it('lifts the outing and the path together, but opens exactly what was pressed', async () => {
            const one = outing(1, 101);
            const { host, fake, click, hover, lit } = await paths([101], [row(1, one), row(2)]);
            const its = () => id(host, `route-row-${uuid(1)}`)!;
            hover();
            await vi.waitFor(() => expect(its().classList.contains('trip-lifted')).toBe(true));
            expect(id(host, `route-row-${uuid(2)}`)!.classList.contains('trip-lifted')).toBe(false);
            fake.fire('mouseout');
            await vi.waitFor(() => expect(lit()).toEqual([]));
            its().dispatchEvent(new Event('pointerenter'));
            await vi.waitFor(() => expect(lit()).toEqual([uuid(1), uuid(101)]));
            its().dispatchEvent(new Event('pointerleave'));
            server.queue.push(reply(preview({ id: uuid(101), name: 'Hele stien' })));
            await click();
            await vi.waitFor(() => expect(title(host)).toBe('Hele stien'));
            expect(server.asked.some(({ url }) => url.includes(uuid(1)))).toBe(false);
            await escape();
            server.queue.push(reply(preview({ ...one, name: 'Runden' })));
            await press(its());
            await vi.waitFor(() => expect(title(host)).toBe('Runden'));
            expect(id(host, 'route-open')).not.toBeNull();
        });

        it.each([1, 2])(
            'keeps the pressed path when its answer mentions %i covering outings outside the list',
            async (count) => {
                const { host, click } = await paths([109]);
                const outings = [5, 6]
                    .slice(0, count)
                    .map((n) => ({ id: uuid(n), covers_route: true, finish: 'loop', total_m: 4200 }));
                server.queue.push(reply(preview({ id: uuid(109), name: 'På stien', outings })));
                await click();
                await vi.waitFor(() => expect(title(host)).toBe('På stien'));
                expect(id(host, 'route-pages')).toBeNull();
                expect(focused()).toBe('route-preview-title');
                await press(id(host, 'route-preview-title'));
                expect(id(host, 'route-preview-reason')).not.toBeNull();
                expect(server.asked.some(({ url }) => outings.some(({ id }) => url.includes(id)))).toBe(false);
            },
        );

        it('keeps an outing of only part of the path separate from that path', async () => {
            const part = outing(1, 109, { covers_route: false });
            const { host, click } = await paths([109], [row(1, part)]);
            await click();
            expect(id(host, 'route-pages')).toBeNull();
            expect(server.asked.some(({ url }) => url.includes(`/api/routes/${uuid(109)}`))).toBe(true);
            await escape();
            expect(id(host, `route-row-${uuid(1)}`)).not.toBeNull();
        });
    });

    it('clears the selection on close, makes no list search when panning, and hides paths on recording', async () => {
        const { host, fake, click, store } = await paths([3]);
        await store.putMeta('zone-offered', 'upload');
        await click();
        await press(id(host, 'route-preview-title'));
        await vi.waitFor(() => expect(fake.line()).toBeDefined());
        const count = searches().length;
        await press(id(host, 'map-finder-close'));
        expect(id(host, 'route-selected-open')).toBeNull();
        await moveMap();
        await rested();
        expect(fake.line()).toBeUndefined();
        expect(searches()).toHaveLength(count);
        expect(fake.map.getSource('found-routes')).toBeDefined();
        await press(id(host, 'map-find'));
        expect(id(host, 'route-search')).not.toBeNull();
        expect(id(host, 'route-open')).toBeNull();
        await press(id(host, 'map-finder-close'));
        await press(id(host, 'map-record'));
        await vi.waitFor(() => expect(id(host, 'map-pause')).not.toBeNull());
        await vi.waitFor(() => expect(fake.map.getSource('found-routes')).toBeUndefined(), { timeout: 2000 });
        expect(id(host, 'map-credits-day')).toBeNull();
    });

    it('keeps the same path source under Mine and after closing the list, until routes are switched off', async () => {
        const { host, fake, ctl } = await paths([3]);
        const pathsSource = () => fake.map.getSource('found-routes');
        const source = pathsSource();
        await press(tab(host, 'mine'));
        expect(pathsSource()).toBe(source);
        await press(tab(host, 'public'));
        expect(pathsSource()).toBe(source);
        await press(id(host, 'map-finder-close'));
        expect(pathsSource()).toBe(source);
        ctl.state.settings.routes = false;
        await vi.waitFor(() => expect(pathsSource()).toBeUndefined(), { timeout: 2000 });
    });

    it('opens the row beside a map card without retaining its pager or previous trail', async () => {
        const actual = window.matchMedia.bind(window);
        vi.stubGlobal('matchMedia', (query: string) => {
            const media = actual(query);
            if (query.includes('1112px')) Object.defineProperty(media, 'matches', { value: true });
            return media;
        });
        const { host, click } = await paths([3, 9]);
        await click();
        expect(id(host, 'map-finder')!.classList).toContain('route-beside');
        expect(text(host, 'route-pages')).toBe('1 av 2 her');
        server.queue.push(reply(preview({ name: 'Fra listen' })));
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(title(host)).toBe('Fra listen'));
        expect(id(host, 'route-open')).not.toBeNull();
        expect(id(host, 'route-pages')).toBeNull();
        await escape();
        expect(id(host, 'route-card')).toBeNull();
        expect(id(host, 'route-open')).toBeNull();
        expect(focused()).toBe(`route-row-${uuid(1)}`);
    });

    it.each(['withdrawn', 'replaced'])('forgets a walker route on a different page when it is %s', async (change) => {
        const walk = {
            id: uuid(3),
            name: 'Langs elva',
            grade: 'easy',
            activity: 'walking',
            total_m: 640,
            community_revision: '12',
            walker_path: [at, [10.31, 60.011]],
        };
        server.walkers = [walk];
        const { host, click, ctl } = await paths([3, 9]);
        const reads = () => server.asked.filter(({ url }) => url === '/api/routes/walkers').length;
        await vi.waitFor(() => expect(reads()).toBe(1));
        await settle();
        server.queue.push(reply(preview({ id: walk.id, name: walk.name })));
        await click();
        await vi.waitFor(() => expect(title(host)).toBe(walk.name));
        await press(id(host, 'route-next'));
        expect(text(host, 'route-pages')).toBe('2 av 2 her');
        // A refresh of the same edition leaves the selection alone.
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(reads()).toBe(2));
        await settle();
        expect(text(host, 'route-pages')).toBe('2 av 2 her');
        server.walkers = change === 'withdrawn' ? [] : [{ ...walk, community_revision: '13' }];
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(ctl.state.panel).toBe('none'));
        expect(id(host, 'route-card')).toBeNull();
    });

    it('wraps through lines already in view without moving, fetching each line just once', async () => {
        const { host, fake, click } = await paths([9, 4]);
        server.queue.push(reply(preview({ id: uuid(4), name: 'Kort' })));
        await click();
        expect(text(host, 'route-pages')).toBe('1 av 2 her');
        await vi.waitFor(() => expect(title(host)).toBe('Kort'));
        server.queue.push(reply(preview({ id: uuid(9), name: 'Lang' })));
        await press(id(host, 'route-previous'));
        await vi.waitFor(() => expect(title(host)).toBe('Lang'));
        expect(text(host, 'route-pages')).toBe('2 av 2 her');
        await press(id(host, 'route-next'));
        expect(title(host)).toBe('Kort');
        expect(server.asked.filter(({ url }) => url.includes('/line?'))).toHaveLength(2);
        expect(fake.moves).toEqual([]);
        expect(searches()).toHaveLength(1);
        const reports = () => server.asked.filter(({ url }) => url.includes('/reports?')).map(({ url }) => url);
        expect(reports()).toEqual([]);
        await click();
        await vi.waitFor(() => expect(reports()).toEqual([`/api/routes/${uuid(4)}/reports?revision=12`]));
        expect(id(host, 'route-open')).not.toBeNull();
    });

    it.each([false, true])('brings the paged section into view unless panned again (pan %s)', async (pan) => {
        const { host, fake, click } = await paths([]);
        const second = path(9);
        Object.assign(second.properties, { part: 1, parts: 2, position: 1 });
        fake.features.push(path(4), second);
        server.queue.push(reply(preview({ id: uuid(4), name: 'Kort' })));
        await click();
        await vi.waitFor(() => expect(title(host)).toBe('Kort'));
        fake.camera.lat = 62;
        fake.fire('movestart', {});
        fake.fire('moveend', {});
        let answer!: (response: Response) => void;
        server.queue.push(new Promise<Response>((resolve) => (answer = resolve)));
        await press(id(host, 'route-next'));
        if (pan) fake.fire('movestart', {});
        const next = preview({ id: uuid(9), name: 'Lang', shape: 'sections', sections: 2, axis: 'we' });
        const west = [
            [10.06, 60],
            [10.07, 60.01],
        ];
        answer(
            reply({
                ...next,
                sections: [next.preview.lines, [west]].map((lines, section) => ({
                    section,
                    position: 2 - section,
                    shape: 'line',
                    length_m: 300,
                    follow: false,
                    lines,
                })),
            }),
        );
        await vi.waitFor(() => expect(title(host)).toBe('Lang'));
        expect(fake.moves.map(({ how, to }) => [how, to])).toEqual(pan ? [] : [['fit', [10.06, 60, 10.07, 60.01]]]);
        expect(text(host, 'route-card')).toContain('Del 1');
        const strip = id(host, 'route-part-strip')!;
        strip.focus();
        key(strip, 'End');
        await settle();
        expect(text(host, 'route-open')).toContain('Del 2');
        expect(focused()).toBe('route-part-strip');
        key(strip, 'Home');
        await settle();
        expect(strip.getAttribute('aria-valuenow')).toBe('1');
        expect(searches()).toHaveLength(1);
    });

    it('lets the counter show all the names and Escape take one step back to the same card', async () => {
        const { host, pressDot } = await drawn();
        await pressDot([1, 2]);
        await press(id(host, 'route-next'));
        await press(id(host, 'route-pages'));
        expect(id(host, 'route-pick')!.querySelector('h2')!.textContent).toBe('2 på samme sted');
        const selected = `route-choice-${uuid(2)}`;
        expect(id(host, selected)!.classList).toContain('trip-lifted');
        expect(focused()).toBe(selected);
        await escape();
        expect(text(host, 'route-pages')).toBe('2 av 2 her');
        await press(id(host, 'route-pages'));
        await press(id(host, `route-choice-${uuid(1)}`));
        expect(text(host, 'route-pages')).toBe('1 av 2 her');
        expect(focused()).toBe('route-preview-title');
        await escape();
        expect(id(host, 'route-card')).toBeNull();
        expect(id(host, 'map-finder')).not.toBeNull();
    });

    it('goes straight to a short list above five hits, ordered by length, with no framing until opening', async () => {
        const { host, click, fake, lit } = await paths([9, 4, 7, 3, 5, 8]);
        await click();
        expect(id(host, 'route-pick')!.querySelector('h2')!.textContent).toBe('6 på samme sted');
        const items = [...host.querySelectorAll('[data-testid^="route-choice-"]')];
        expect(items.map((item) => item.getAttribute('data-testid'))).toEqual(
            [3, 4, 5, 7, 8, 9].map((n) => 'route-choice-' + uuid(n)),
        );
        expect(items[0]!.textContent).toContain('Gamle stien 3');
        for (const pointerType of ['mouse', 'touch']) {
            items[3]!.dispatchEvent(new PointerEvent('pointerenter', { pointerType }));
            await vi.waitFor(() => expect(lit()).toEqual([uuid(7)]));
            expect(items[0]!.getAttribute('aria-current')).toBe('true');
            expect(fake.moves).toEqual([]);
            items[3]!.dispatchEvent(
                new PointerEvent(pointerType === 'touch' ? 'pointercancel' : 'pointerleave', { pointerType }),
            );
            await vi.waitFor(() => expect(lit()).toEqual([uuid(3)]));
        }
        await press(items[3]);
        expect(text(host, 'route-pages')).toBe('4 av 6 her');
        expect(fake.moves).toEqual([]);
        await press(id(host, 'route-preview-title'));
        await vi.waitFor(() => expect(fake.moves[0]?.how).toBe('fit'));
        expect(text(host, 'route-pages')).toBe('4 av 6 her');
        await escape();
        expect(id(host, 'route-card')).not.toBeNull();
        await escape();
        expect(fake.camera.zoom).toBe(14);
    });

    it('asks after returning to the list for what the person moved while inspecting a route', async () => {
        const { host, fake, pressDot } = await drawn();
        await pressDot([3]);
        await vi.waitFor(() => expect(fake.line()).toBeDefined());
        fake.gesture({ zoom: 10 });
        await moveMap({ ...VIEW, west: 10.3, east: 10.37 });
        await rested();
        expect(searches()).toHaveLength(1);
        await escape();
        expect(fake.camera.zoom).toBe(10);
        expect(id(host, 'route-card')).toBeNull();
        await asked(2);
        expect(searches()[1]!.body!.box).toEqual([10.3, 60, 10.37, 60.02]);
    });

    it('can still page past a route which has disappeared', async () => {
        const { host, pressDot } = await drawn();
        await pressDot([1, 2]);
        server.queue.push(reply({}, 404));
        await press(id(host, 'route-next'));
        await press(id(host, 'route-preview-title'));
        await vi.waitFor(() => expect(text(host, 'route-preview-state')).toBe(nb['routes.state.not_found']));
        // The button to the other route keeps the focus, though that route opens with a heading to read.
        id(host, 'route-previous')!.focus();
        await press(id(host, 'route-previous'));
        expect(document.activeElement).toBe(id(host, 'route-previous'));
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
        expect(title(host)).toBe('Runde 1');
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

    it('drops list dots on leaving the public view and stops listening only when the map goes', async () => {
        const { host, fake } = await drawn();

        await press(tab(host, 'mine'));
        await vi.waitFor(() => expect(fake.dots()).toHaveLength(0));
        await press(tab(host, 'public'));
        await vi.waitFor(() => expect(fake.dots()).toHaveLength(2));

        await press(id(host, 'map-finder-close'));
        await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull(), { timeout: 2000 });
        await vi.waitFor(() => expect(fake.sources.has('found-dots')).toBe(false));
        expect(fake.listening()).toBeGreaterThan(0);
        unmountPages();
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

describe('the list and card headings', () => {
    const heads = (host: HTMLElement) => [...host.querySelectorAll('.map-finder h2')];
    const titles = (host: HTMLElement) => heads(host).map((head) => head.textContent!.trim());

    it('returns to the list via its count, independently of Close', async () => {
        const { host, ctl } = await mountFinder();
        document.body.append(host);
        expect(titles(host)).toEqual([nb['nav.find']]);
        const cross = id(host, 'map-finder-close')!;
        expect([cross.getAttribute('aria-label'), cross.getAttribute('title')]).toEqual([nb['nav.close'], null]);

        server.queue.push(reply(preview({ id: uuid(2), name: 'Runde 2' })));
        await press(id(host, `route-row-${uuid(2)}`));
        expect(text(host, 'route-preview-title')).toBe('Runde 2');
        expect(id(host, 'route-tabs')!.closest<HTMLElement>('.map-finder-title')!.style.display).toBe('none');
        expect(focused()).toBe('route-preview-title');
        const close = id(host, 'map-finder-close')!;
        expect(close.closest('.route-panel')).toBe(id(host, 'route-open'));
        expect(close.getAttribute('aria-label')).toBe(nb['nav.close']);
        const back = id(host, 'route-back')!;
        expect(back.textContent!.trim()).toBe('2 ruter');
        // The preview owns its More menu. Close and the star live in the shared card head.
        expect(
            [...id(host, 'route-preview')!.querySelectorAll('button.square')].map((one) =>
                one.getAttribute('data-testid'),
            ),
        ).toEqual(['route-more']);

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
        // A different route has its own Back action, which answers at once.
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
            // All presses of the gesture land together, away from the subsequent row press.
            (id(host, 'route-back') ?? cross).dispatchEvent(
                new MouseEvent('click', { bubbles: true, detail, clientX: 150 }),
            );
            await settle();
        };

        await press(id(host, `route-row-${uuid(1)}`));
        await click(1);
        await click(2);
        await click(3);
        expect([ctl.state.panel, id(host, 'route-preview')]).toEqual(['finder', null]);

        for (const on of [() => id(host, 'route-preview-title')!, () => id(host, 'map-finder-close')!]) {
            await press(id(host, `route-row-${uuid(1)}`));
            key(on(), 'Escape');
            await settle();
            expect([ctl.state.panel, id(host, 'route-preview')]).toEqual(['finder', null]);
        }
    });

    it('keeps the entire long name in the card title', async () => {
        const name = 'Den lange stien rundt hele Nordmarka og tilbake igjen langs vannet';
        server.queue.push(reply(page([row(1, { name })])), reply(preview({ name })));
        const { host } = await mountFinder();
        await press(id(host, `route-row-${uuid(1)}`));
        expect(text(host, 'route-preview-title')).toBe(name);
    });

    it('shows the catalogue date while its list dots are drawn on a site without route tiles', async () => {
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

    it('returns to the list with a second press on Find routes, which is told as open while it is', async () => {
        const { host, ctl } = await mountFinder();
        const find = id(host, 'map-find')!;
        expect(find.getAttribute('aria-expanded')).toBe('true');
        await press(id(host, `route-row-${uuid(1)}`));
        expect(id(host, 'route-open')).not.toBeNull();
        await later();
        await press(find);
        expect([ctl.state.panel, find.getAttribute('aria-expanded')]).toEqual(['finder', 'true']);
        expect(id(host, 'route-open')).toBeNull();
        await press(id(host, 'map-finder-close'));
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
        expect(harness.ctl.state.panel).toBe('finder');
    });

    it('opens again at once with Find routes after it was closed by something else', async () => {
        const { host, ctl } = await mountFinder();
        await press(id(host, 'map-finder-close'));
        await press(id(host, 'map-find'));
        expect(ctl.state.panel).toBe('finder');
    });

    it.each(['row', 'link'])(
        'checks a walker preview opened by %s for withdrawal, ignoring older replies',
        async (via) => {
            const fake = fakeMap();
            map.fake = fake.live;
            const walk = row(1, {
                ...walker.result,
                id: uuid(1),
                route_id: uuid(1),
                walker_path: walker.preview.lines[0],
            });
            server.walkers = [walk];
            server.queue.push(reply(page([walk])));
            const { host, ctl } = await mountFinder();
            const overview = '/api/routes/walkers';
            const reads = () => server.asked.filter(({ url }) => url === overview).length;
            await vi.waitFor(() => expect(reads()).toBe(1));
            await settle();

            // An overview started before this edition was approved may arrive after its preview.
            const fetch = globalThis.fetch;
            const delayed = Promise.withResolvers<Response>();
            const older = vi.fn(() => delayed.promise);
            vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
                url === overview ? older() : fetch(url, init),
            );
            window.dispatchEvent(new Event('online'));
            await vi.waitFor(() => expect(older).toHaveBeenCalledOnce());
            const community = { ...walker.community, places: [] };
            server.queue.push(reply({ ...walker, community, id: walk.id, result: walk }));
            if (via === 'row') await press(id(host, `route-row-${walk.id}`));
            else screens.at(-1)!.linkRoute = { id: walk.id, seq: 1 };
            await vi.waitFor(() => expect(fake.line()).toBeDefined());
            expect(routeSelection(ctl).state.hits).toHaveLength(0);
            delayed.resolve(reply({ routes: [] }));
            await settle();
            expect(text(host, 'route-preview-title')).toBe(walk.name);

            vi.stubGlobal('fetch', fetch);
            window.dispatchEvent(new Event('online'));
            await vi.waitFor(() => expect(reads()).toBe(2));
            await settle();
            expect(text(host, 'route-preview-title')).toBe(walk.name);
            server.walkers = [];
            window.dispatchEvent(new Event('online'));
            await vi.waitFor(() => expect(ctl.state.panel).toBe('none'));
            expect(id(host, 'route-open')).toBeNull();
            await vi.waitFor(() => expect(fake.line()).toBeUndefined());
        },
    );
});
