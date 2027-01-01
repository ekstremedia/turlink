// The finder's favourite routes: the star of a route, and their list in their own tab (`route-finder-support.ts`).
import {
    map,
    VIEW,
    uuid,
    notice,
    summary,
    row,
    page,
    preview,
    server,
    held,
    reply,
    component,
    settle,
    id,
    press,
    text,
    focused,
    key,
    searches,
    scrolledTo,
    later,
    mountFinder,
    tab,
    chosen,
} from './route-finder-support';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import MapScreen from '../../resources/js/components/map/MapScreen.vue';
import { routeFinderSource } from '../../resources/js/components/map/route-finder-source';
import nb from '../../lang/nb.json';
import walkers from '../fixtures/api/walker-map.json';
import { fakeMap } from '../unit/fake-map';
import type { Reply } from '../../resources/js/record/sync';
import { accountOwner } from '../../resources/js/record/types';
import { GUEST_PAGE, accountWith, setupMap } from './map-support';
import { mountPage } from './mount';
import { answer, NOON } from '../unit/weather-support';
import { encodeRouteId, readView } from '../../resources/js/map/view-link';

describe('the favourite star', () => {
    const star = (host: HTMLElement) => id(host, 'route-favourite') as HTMLButtonElement | null;
    /** Whether the star is pressed, its tooltip, and its name: one that changed too would be heard as "remove, pressed". */
    const told = (host: HTMLElement) => [
        star(host)?.getAttribute('aria-pressed'),
        star(host)?.title,
        star(host)?.ariaLabel,
    ];
    const rowStar = (host: HTMLElement, n: number) => id(host, `route-row-${uuid(n)}`)!.querySelector('.route-starred');
    const off = ['false', nb['routes.favourite.add'], nb['routes.favourite.row']];
    const on = ['true', nb['routes.favourite.remove'], nb['routes.favourite.row']];
    const listed = (n: number) => ({ id: uuid(n), saved_at: '2026-12-20T08:00:00.000Z', result: summary(n) });

    /** A signed-in screen whose account server answers `favourites`, noting what it was asked. */
    function signedIn(favourites: (method: string, id?: string) => Reply | Promise<Reply>) {
        localStorage.setItem('turlink-account', '1');
        localStorage.setItem('turlink-account-id', '7');
        const harness = setupMap({ discovered: accountWith(0) });
        const calls: string[] = [];
        harness.api.favourites = async (method: string, id?: string) => {
            calls.push(id ? `${method} ${id}` : method);
            return favourites(method, id);
        };
        return { harness, calls };
    }
    const list = (...favourites: unknown[]): Reply => ({ status: 200, body: { favourites, notice } });

    it('stands beside ✕ on the panel, and keeps a guest’s favourite in the browser', async () => {
        const { host, ctl } = await mountFinder();
        document.body.append(host);
        expect(star(host)).toBeNull();
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(star(host)).not.toBeNull());
        expect(told(host)).toEqual(off);
        expect(star(host)!.nextElementSibling).toBe(id(host, 'map-finder-close'));
        expect(id(host, 'route-more')!.closest('.route-actions')).not.toBeNull();

        await press(star(host));
        expect(told(host)).toEqual(on);
        expect(JSON.parse(localStorage.getItem('turlink-favourites')!)).toMatchObject([{ id: uuid(1) }]);

        await press(id(host, 'route-back'));
        expect([star(host), ctl.state.panel]).toEqual([null, 'finder']);
        expect(rowStar(host, 1)).not.toBeNull();
        expect(id(host, `route-row-${uuid(1)}`)!.textContent).toContain(nb['routes.favourite.row']);
        expect(rowStar(host, 2)).toBeNull();

        await later();
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(told(host)).toEqual(on));
        await press(star(host));
        expect(told(host)).toEqual(off);
        await press(id(host, 'route-back'));
        expect(rowStar(host, 1)).toBeNull();
    });

    it('asks for an account’s list when the finder opens, not before, and saves through it', async () => {
        const { harness, calls } = signedIn((method) =>
            method === 'GET'
                ? list(listed(2))
                : method === 'PUT'
                  ? { status: 201, body: { favourite: listed(1), notice } }
                  : { status: 204 },
        );
        await harness.ctl.init();
        expect(calls).toEqual([]);
        const { host } = await mountFinder({ harness });
        await vi.waitFor(() => expect(rowStar(host, 2)).not.toBeNull());
        expect(calls).toEqual(['GET']);

        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(told(host)).toEqual(off));
        await press(star(host));
        await vi.waitFor(() => expect(calls).toEqual(['GET', `PUT ${uuid(1)}`]));
        expect(told(host)).toEqual(on);
        await press(star(host));
        await vi.waitFor(() => expect(calls.at(-1)).toBe(`DELETE ${uuid(1)}`));
        expect(told(host)).toEqual(off);
        expect(localStorage.getItem('turlink-favourites')).toBeNull();
    });

    it('goes back when saving fails, and the toast says so', async () => {
        let answer!: (reply: Reply) => void;
        const { harness } = signedIn((method) =>
            method === 'GET' ? list() : new Promise<Reply>((resolve) => (answer = resolve)),
        );
        const { host } = await mountFinder({ harness });
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(star(host)).not.toBeNull());
        await press(star(host));
        expect(told(host)).toEqual(on);
        await vi.waitFor(() => expect(answer).toBeDefined());
        answer({ status: 422, body: { message: 'api.error.favourites_full' } });
        await vi.waitFor(() => expect(text(host, 'map-toast')).toBe(nb['routes.favourite.full']));
        expect(told(host)).toEqual(off);
    });

    it('is not drawn while the account’s list could not be read, and comes once it can', async () => {
        let status = 0;
        const { harness, calls } = signedIn(() => (status ? list(listed(1)) : { status }));
        const { host } = await mountFinder({ harness });
        await vi.waitFor(() => expect(calls).toEqual(['GET']));
        await settle();
        status = 200;
        expect(star(host)).toBeNull();
        // Opening something asks again.
        await press(id(host, `route-row-${uuid(1)}`));
        await vi.waitFor(() => expect(told(host)).toEqual(on));
    });

    it('takes an account’s stars away when the page is no longer that account’s', async () => {
        const { harness } = signedIn(() => list(listed(1)));
        const { host, ctl } = await mountFinder({ harness });
        await vi.waitFor(() => expect(rowStar(host, 1)).not.toBeNull());
        ctl.state.account = GUEST_PAGE;
        await settle();
        // What was found is forgotten with the account: searched again, the same route has no star.
        await press(id(host, 'route-retry'));
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(1)}`)).not.toBeNull());
        expect(rowStar(host, 1)).toBeNull();
    });
});

describe('the favourites in their own tab', () => {
    /** A favourite as the list holds it; `n` is its route's number. */
    const kept = (n: number, more: object = {}) => ({
        id: uuid(n),
        saved_at: `2026-12-2${n}T08:00:00.000Z`,
        result: summary(n),
        notice,
        ...more,
    });
    const gone = (n: number) => ({ id: uuid(n), saved_at: '2026-12-10T08:00:00.000Z', gone: true, number: '12' });
    const keep = (...favourites: unknown[]) => localStorage.setItem('turlink-favourites', JSON.stringify(favourites));
    const stored = () => JSON.parse(localStorage.getItem('turlink-favourites')!) as Array<Record<string, unknown>>;
    const keptRows = (host: HTMLElement) =>
        [...host.querySelectorAll('[data-testid="map-finder-favourites"] li strong')].map((name) => name.textContent);
    const previews = () =>
        server.asked.filter((asked) => /\/api\/routes\/[0-9a-f-]{36}$/.test(asked.url.split('?')[0]!));
    const type = async (host: HTMLElement, value: string) => {
        const field = id(host, 'route-favourite-search') as HTMLInputElement;
        field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        await settle();
    };

    /** The finder, opened on their own tab as it was left, with no search of its own before it. */
    async function mine(harness = setupMap(), weather = false) {
        const screen = await mountFinder({ harness, weather });
        document.body.append(screen.host);
        await press(tab(screen.host, 'favourites'));
        await press(id(screen.host, 'map-finder-close'));
        await vi.waitFor(() => expect(id(screen.host, 'map-finder')).toBeNull());
        server.asked.length = 0;
        await press(id(screen.host, 'map-find'));
        await vi.waitFor(() => expect(id(screen.host, 'route-finder')).not.toBeNull());
        return screen;
    }
    const seen = (host: HTMLElement) => id(host, 'route-favourites-view')!.hidden;

    it('isolates a favourite line on hover, touch and focus, restoring the matches on leave or filtering', async () => {
        const fake = fakeMap();
        map.fake = fake.live;
        server.tiles = true;
        const walk = walkers.routes[0]!;
        server.walkers = [walk];
        keep({ id: walk.id, walker: true, saved_at: '2026-12-20T08:00:00.000Z' }, kept(1));
        const { host } = await mine();
        const front = () => {
            const at = [0, 1].find((set) => fake.layers.get('found-front-' + set)?.['line-layer-opacity'] === 1);
            return [...(fake.states.get('found-routes') ?? [])]
                .flatMap(([id, state]) => (state['front' + at] ? [id] : []))
                .sort((a, b) => String(a).localeCompare(String(b)));
        };
        const both = [walk.id, uuid(1)].sort((a, b) => a.localeCompare(b));
        await vi.waitFor(() => expect(front()).toEqual(both));
        const walker = id(host, 'route-kept-' + walk.id)!;
        const route = id(host, 'route-kept-' + uuid(1))!;
        walker.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
        await vi.waitFor(() => expect(front()).toEqual([walk.id]));
        walker.dispatchEvent(new Event('pointerleave'));
        await vi.waitFor(() => expect(front()).toEqual(both));
        route.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'touch' }));
        await vi.waitFor(() => expect(front()).toEqual([uuid(1)]));
        route.dispatchEvent(new Event('pointercancel'));
        await vi.waitFor(() => expect(front()).toEqual(both));
        walker.focus();
        await vi.waitFor(() => expect(front()).toEqual([walk.id]));
        await type(host, 'Runde');
        await vi.waitFor(() => expect(front()).toEqual([uuid(1)]));
        await type(host, '');
        await vi.waitFor(() => expect(front()).toEqual(both));
        expect(previews()).toEqual([]);
        expect(searches()).toEqual([]);
    });

    it('shows all guest favourites by name after a reload and forgets withdrawn walker details', async () => {
        map.fake = fakeMap().live;
        server.tiles = true;
        const walk = walkers.routes[0]!;
        const other = { ...walk, id: uuid(4), name: 'På tvers' };
        server.walkers = [walk, other];
        const saved = ({ id }: typeof walk) => ({ id, walker: true, saved_at: '2026-12-20T08:00:00.000Z' });
        keep(saved(walk), kept(1), saved(other));
        const { host, ctl } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toEqual([walk.name, 'Runde 1', other.name]));
        const first = id(host, `route-kept-${walk.id}`)!;
        expect(first.querySelector('svg path')).not.toBeNull();
        expect(first.textContent).toContain(nb['routes.grade.medium']);
        expect(first.textContent).toContain('km');
        await type(host, 'tvers');
        expect(keptRows(host)).toEqual([other.name]);
        await type(host, '');
        ctl.state.settings.routes = false;
        await settle();
        expect(keptRows(host)).toEqual([walk.name, 'Runde 1', other.name]);
        expect(previews()).toEqual([]);
        expect(searches()).toEqual([]);
        expect(stored()[0]).toEqual(saved(walk));
        server.walkers = [{ ...other, name: 'Ny sti' }];
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(keptRows(host)).toEqual([nb['routes.favourite.row'], 'Runde 1', 'Ny sti']));
        expect(id(host, `route-kept-${walk.id}`)!.textContent).not.toContain(walk.name);
        expect(stored()[2]).toEqual(saved(other));
    });

    it('are the first group, newest first, filtered by the field, with the guest’s line and whose data it is', async () => {
        keep(kept(2), kept(1, { result: summary(1, { name: 'Elvestien' }) }), gone(3));
        const { host } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 2', 'Elvestien', 'Rute 12']));
        const group = id(host, 'map-finder-favourites')!;
        expect(group.querySelector('h3')!.textContent).toBe(nb['routes.favourite.heading']);
        expect(group.closest('.map-finder-scroll')!.querySelector('.map-finder-group')).toBe(group);
        expect(text(host, 'route-favourites-guest')).toBe(nb['routes.favourite.guest']);
        expect(text(host, 'route-credit')).toContain('© Kartverket');
        expect(id(host, `route-lost-${uuid(3)}`)!.textContent).toContain(nb['routes.favourite.gone']);
        // A guest has no trip here, and the sentence that says so is not said over the favourites.
        expect(id(host, 'route-favourites-view')!.textContent).not.toContain(nb['map.trips.empty']);
        expect(id(host, 'route-favourites-empty')).toBeNull();

        await type(host, 'elve');
        expect(keptRows(host)).toEqual(['Elvestien']);
        expect(id(host, 'route-favourites-empty')).toBeNull();
        await type(host, 'nothing of the kind');
        expect(id(host, 'map-finder-favourites')).toBeNull();
        expect(text(host, 'route-favourites-empty')).toBe(nb['map.finder.empty']);
        // Nothing was asked for any of it: no search, and a guest's list is the browser's own.
        expect(server.asked).toEqual([]);
    });

    it('open with no search, over the view, which Back and Escape give back with its search and the row’s focus', async () => {
        keep(kept(1), kept(2));
        const { host, ctl } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(2));
        await type(host, 'runde');
        const list = scrolledTo(id(host, 'map-finder-favourites')!.closest('.map-finder-scroll')!, 70);

        for (const back of ['press', 'Escape']) {
            await later();
            await press(id(host, `route-kept-${uuid(1)}`));
            await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
            expect(seen(host)).toBe(true);
            expect(id(host, 'route-finder')!.hidden).toBe(false);
            expect(id(host, 'route-tabs')!.closest<HTMLElement>('.map-finder-title')!.style.display).toBe('none');
            expect(text(host, 'route-preview-title')).toBe('Runde 1');
            // Back's word is where it goes: to this tab, and not to all routes.
            expect(text(host, 'route-back')).toBe(nb['routes.favourite.heading']);
            expect(focused()).toBe('route-preview-title');
            expect(id(host, 'route-favourite')!.getAttribute('aria-pressed')).toBe('true');
            expect(text(host, 'map-credits-day')).toContain('15. des. 2026');
            list.scrollTop = 0;

            if (back === 'press') await press(id(host, 'route-back'));
            else {
                key(document.activeElement!, 'Escape');
                await settle();
            }
            expect(ctl.state.panel).toBe('finder');
            expect(id(host, 'route-preview')).toBeNull();
            expect(seen(host)).toBe(false);
            expect(id(host, 'route-finder')!.hidden).toBe(true);
            expect(chosen(host)).toEqual(['false', 'false', 'true']);
            expect((id(host, 'route-favourite-search') as HTMLInputElement).value).toBe('runde');
            expect(list.scrollTop).toBe(70);
            expect(focused()).toBe(`route-kept-${uuid(1)}`);
            expect(id(host, 'map-credits-day')).toBeNull();
        }
        // By its id alone, and nothing of the area.
        expect(searches()).toEqual([]);
        expect(previews().map(({ url }) => url)).toEqual([`/api/routes/${uuid(1)}`, `/api/routes/${uuid(1)}`]);
    });

    it('leave the first Escape to an open forecast, over this view too (R38, R46)', async () => {
        // A tab that has asked for no weather yet, at the made-up forecast's noon; the timers stay real.
        sessionStorage.clear();
        vi.useFakeTimers({ now: NOON, toFake: ['Date'] });
        const routes = window.fetch;
        vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
            if (!url.includes('weather')) return routes(url, init);
            return Response.json(url.endsWith('texts') ? nb : answer());
        });
        keep(kept(1));
        const { host } = await mine(setupMap(), true);
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(1));
        map.started[0]!.onSettled!({ ...VIEW, at: { lat: 60.01, lon: 10.09, zoom: 12 } } as never);
        await vi.waitFor(() => expect(id(host, 'map-weather')).not.toBeNull(), { timeout: 3000 });
        await press(id(host, `route-kept-${uuid(1)}`));
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
        // As a press gives it: a panel fetched now does not take the focus from what the person went on to.
        id(host, 'map-weather')!.focus();
        await press(id(host, 'map-weather'));
        await vi.waitFor(() => expect(id(host, 'map-weather-box')).not.toBeNull());

        // With the focus in the finder, which hears the key before the screen does.
        id(host, 'route-preview-title')!.focus();
        key(document.activeElement!, 'Escape');
        await settle();
        await vi.waitFor(() => expect(id(host, 'map-weather-box')).toBeNull());
        expect(id(host, 'route-preview')).not.toBeNull();

        id(host, 'route-preview-title')!.focus();
        key(document.activeElement!, 'Escape');
        await settle();
        expect(id(host, 'route-preview')).toBeNull();
        expect(seen(host)).toBe(false);
        vi.useRealTimers();
    });

    it('open the first with Enter, ahead of the person’s trips', async () => {
        keep(kept(2), kept(1));
        const { host } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(2));
        await type(host, 'runde 1');
        key(id(host, 'route-favourite-search')!, 'Enter');
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
        expect(text(host, 'route-preview-title')).toBe('Runde 1');
    });

    it('open the outing a row shows, and its route where the outing has lapsed', async () => {
        const outing = summary(5, { kind: 'outing', route_id: uuid(1), covers_route: true });
        keep(kept(1, { result: outing }));
        const { host } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(1));
        server.queue.push(reply({ message: 'api.error.not_found' }, 404));
        await press(id(host, `route-kept-${uuid(1)}`));
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
        expect(previews().map(({ url }) => url)).toEqual([`/api/routes/${uuid(5)}`, `/api/routes/${uuid(1)}`]);
        // The row is the route's from then on, and was never called gone.
        expect(stored()).toMatchObject([{ id: uuid(1), result: { id: uuid(1), kind: 'route' } }]);
    });

    it('marks a guest’s favourite as gone once the catalogue has nothing of it, and removes it on a press', async () => {
        keep(kept(1), kept(2));
        const { host } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(2));
        server.queue.push(reply({ message: 'api.error.not_found' }, 404));
        await press(id(host, `route-kept-${uuid(1)}`));
        await vi.waitFor(() => expect(text(host, 'route-preview-state')).toBe(nb['routes.state.not_found']));
        await later();
        await press(id(host, 'route-back'));
        expect(id(host, `route-kept-${uuid(1)}`)).toBeNull();
        expect(id(host, `route-lost-${uuid(1)}`)!.textContent).toContain('Runde 1');
        expect(stored()[0]).toMatchObject({ id: uuid(1), gone: true, name: 'Runde 1', result: { id: uuid(1) } });
        // Gone though its row is kept: nothing opens it, Enter neither.
        server.queue.push(reply(preview({ id: uuid(2), name: 'Runde 2' })));
        key(id(host, 'route-favourite-search')!, 'Enter');
        await vi.waitFor(() => expect(previews().at(-1)!.url).toBe(`/api/routes/${uuid(2)}`));
        await settle();
        await later();
        await press(id(host, 'route-back'));

        const remove = id(host, `route-remove-${uuid(1)}`)!;
        expect(remove.getAttribute('aria-label')).toBe(`${nb['routes.favourite.remove']}: Runde 1`);
        remove.focus();
        await press(remove);
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 2']));
        expect(focused()).toBe(`route-kept-${uuid(2)}`);
        expect(stored()).toHaveLength(1);
    });

    it('say that an account’s list cannot be fetched, with Try again, and call nothing gone', async () => {
        localStorage.setItem('turlink-account', '1');
        localStorage.setItem('turlink-account-id', '7');
        const harness = setupMap({ discovered: accountWith(0) });
        let status = 503;
        const calls: string[] = [];
        harness.api.favourites = async (method: string, ident?: string) => {
            calls.push(ident ? `${method} ${ident}` : method);
            if (method === 'DELETE') return { status: 204 };
            return status === 200 ? { status, body: { favourites: [kept(1), gone(3)], notice } } : { status };
        };
        const { host } = await mine(harness);
        await vi.waitFor(() => expect(text(host, 'route-favourites-unread')).toBe(nb['routes.favourite.unread']));
        expect(keptRows(host)).toEqual([]);
        expect(id(host, 'map-finder-favourites')!.textContent).not.toContain(nb['routes.favourite.gone']);

        status = 200;
        await press(id(host, 'route-favourites-retry'));
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 1', 'Rute 12']));
        expect(id(host, 'route-favourites-unread')).toBeNull();
        expect(id(host, 'route-favourites-guest')).toBeNull();
        await press(id(host, `route-remove-${uuid(3)}`));
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 1']));
        expect(calls.at(-1)).toBe(`DELETE ${uuid(3)}`);
    });

    const run = { kind: 'outing', route_id: uuid(1), follow: false, follow_reason: 'catalogue.follow.expired' };

    it('open the route where the outing a row shows has run out by date, and renew the row', async () => {
        keep(kept(1, { result: summary(5, { ...run, covers_route: true }) }));
        const { host } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(1));
        server.queue.push(reply(preview({ id: uuid(5), name: 'Runde 5', ...run, covers_route: false })));
        await press(id(host, `route-kept-${uuid(1)}`));
        await vi.waitFor(() => expect(text(host, 'route-preview-title')).toBe('Runde 1'));
        expect(previews().map(({ url }) => url)).toEqual([`/api/routes/${uuid(5)}`, `/api/routes/${uuid(1)}`]);
        await vi.waitFor(() =>
            expect(stored()).toMatchObject([{ id: uuid(1), result: { id: uuid(1), kind: 'route' } }]),
        );
    });

    it('open an outing saved under its own id as it is, run out or not', async () => {
        keep(kept(5, { result: summary(5, { ...run, covers_route: false }) }));
        const { host } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(1));
        server.queue.push(reply(preview({ id: uuid(5), name: 'Runde 5', ...run, covers_route: false })));
        await press(id(host, `route-kept-${uuid(5)}`));
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
        await settle();
        expect(text(host, 'route-preview-title')).toBe('Runde 5');
        expect(previews().map(({ url }) => url)).toEqual([`/api/routes/${uuid(5)}`]);
    });

    it('leave an outing that is pressed in the list itself, though its route is a favourite', async () => {
        keep(kept(1, { result: summary(5, { ...run, covers_route: true }) }));
        server.queue.push(reply(page([row(5, { ...run, covers_route: false })])));
        const { host } = await mountFinder({ rows: false });
        server.queue.push(reply(preview({ id: uuid(5), name: 'Runde 5', ...run, covers_route: false })));
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(5)}`)).not.toBeNull());
        await press(id(host, `route-row-${uuid(5)}`));
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
        await settle();
        expect(text(host, 'route-preview-title')).toBe('Runde 5');
        expect(previews().map(({ url }) => url.split('?')[0])).toEqual([`/api/routes/${uuid(5)}`]);
    });

    describe('beside a link that names a route (`r=`)', () => {
        /** `/kart` opened from a link to route or outing `n`, with nothing pressed. */
        async function linked(
            n: number,
            harness = setupMap(),
            address = `/kart#14.2/60.01/10.09&r=${encodeRouteId(uuid(n))}`,
        ) {
            history.replaceState(null, '', address);
            await harness.ctl.init();
            const host = mountPage(MapScreen, {
                ctl: harness.ctl,
                languages: [],
                tilesUrl: '/tiles',
                storage: 'device',
            });
            document.body.append(host);
            await settle();
            map.started.at(-1)?.onSettled?.(VIEW);
            await settle();
            return { host, ...harness };
        }
        afterEach(() => history.replaceState(null, '', '/kart'));

        it('frames the route named by an approval mail and consumes its query once, in every locale', async () => {
            const fake = fakeMap();
            map.fake = fake.live;
            const { host } = await linked(1, setupMap(), '/es/kart?r=' + uuid(1) + '&keep=yes');
            await vi.waitFor(() => expect(text(host, 'route-preview-title')).toBe('Runde 1'));
            await vi.waitFor(() => expect(fake.moves.map((move) => move.how)).toContain('fit'));
            expect(location.pathname + location.search).toBe('/es/kart?keep=yes');
        });

        it('keeps a linked camera and route ahead of the mail’s query', async () => {
            const fake = fakeMap();
            map.fake = fake.live;
            const { host } = await linked(
                1,
                setupMap(),
                `/kart?r=${uuid(2)}#14.2/60.01/10.09&r=${encodeRouteId(uuid(1))}`,
            );
            await vi.waitFor(() => expect(text(host, 'route-preview-title')).toBe('Runde 1'));
            expect(fake.moves.map((move) => move.how)).not.toContain('fit');
            expect(location.search).toBe('');
        });

        it.each(['invalid', uuid(1) + '&r=' + uuid(2)])('ignores a malformed approval link %s', async (query) => {
            const { ctl } = await linked(1, setupMap(), '/kart?r=' + query);
            expect(ctl.state.panel).toBe('none');
            expect(previews()).toHaveLength(0);
        });

        it('leave the outing it names as it is, run out or gone, though its route is a favourite', async () => {
            const outlived = summary(5, { ...run, covers_route: true });
            keep(kept(1, { result: outlived }));
            server.queue.push(reply(preview({ id: uuid(5), name: 'Runde 5', ...run, covers_route: false })));
            const { host } = await linked(5);
            await vi.waitFor(() => expect(text(host, 'route-preview-title')).toBe('Runde 5'));
            await settle();
            expect(previews().map(({ url }) => url.split('?')[0])).toEqual([`/api/routes/${uuid(5)}`]);

            server.asked.length = 0;
            keep(kept(1, { result: outlived }));
            server.queue.push(reply({ message: 'api.error.not_found' }, 404));
            const { host: other } = await linked(5);
            await vi.waitFor(() => expect(text(other, 'route-preview-state')).toBe(nb['routes.state.not_found']));
            await settle();
            expect(previews().map(({ url }) => url.split('?')[0])).toEqual([`/api/routes/${uuid(5)}`]);
        });

        it('says in the heading that a link’s route is not there', async () => {
            server.queue.push(reply({ message: 'api.error.not_found' }, 404));
            const { host } = await linked(5);
            await vi.waitFor(() => expect(text(host, 'route-preview-title')).toBe(nb['routes.preview.missing']));
        });

        it('retries a linked preview interrupted as the guest becomes a confirmed account', async () => {
            const answer = held();
            const { host, ctl } = await linked(1);
            await vi.waitFor(() => expect(server.asked.some(({ url }) => url === '/api/routes/' + uuid(1))).toBe(true));
            ctl.state.account = accountWith(0) as typeof ctl.state.account;
            answer(reply(preview()));
            await vi.waitFor(() => expect(text(host, 'route-preview-title')).toBe('Runde 1'));
            expect(server.asked.filter(({ url }) => url === '/api/routes/' + uuid(1))).toHaveLength(2);
        });

        it('leave what it opened when the page learns who is signed in', async () => {
            const harness = setupMap();
            const { host, ctl } = await linked(1, harness);
            await vi.waitFor(() => expect(id(host, 'route-favourite')).not.toBeNull());
            expect(ctl.state.account.owner).toBe('guest');
            ctl.state.account = accountWith(0) as typeof ctl.state.account;
            await settle();
            expect(text(host, 'route-preview-title')).toBe('Runde 1');
        });

        it('are named by the address too while one is on show', async () => {
            keep(kept(1));
            const camera = { lat: 60.01, lon: 10.09, zoom: 14, bearing: 0, pitch: 0, mode: '2d' };
            map.fake = { ...(fakeMap().live as object), camera: () => camera };
            const { host } = await mine();
            await vi.waitFor(() => expect(keptRows(host)).toHaveLength(1));
            expect(readView(location.hash).view?.route ?? null).toBeNull();
            await press(id(host, `route-kept-${uuid(1)}`));
            await vi.waitFor(() => expect(readView(location.hash).view?.route).toBe(uuid(1)), { timeout: 2000 });
            await press(id(host, 'route-back'));
            await vi.waitFor(() => expect(readView(location.hash).view?.route).toBeNull(), { timeout: 2000 });
        });
    });

    it('opens a walker’s route once, though it names itself as its route', async () => {
        const walkers = { kind: 'outing', route_id: uuid(1), community_revision: '4' };
        localStorage.setItem('turlink-account', '1');
        localStorage.setItem('turlink-account-id', '7');
        const harness = setupMap({ discovered: accountWith(0) });
        const favourites = [kept(1, { result: summary(1, walkers) }), kept(2)];
        let reads = 0;
        harness.api.favourites = async () => {
            reads++;
            return { status: 200, body: { favourites, notice } };
        };
        const { host } = await mine(harness);
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 1', 'Runde 2']));
        const before = reads;
        // The same answer for each time it is asked: one is all it takes.
        for (let more = 0; more < 5; more++) server.queue.push(reply(preview(walkers)));
        await press(id(host, `route-kept-${uuid(1)}`));
        await vi.waitFor(() => expect(id(host, 'route-favourite')).not.toBeNull());
        await settle();
        expect(previews()).toHaveLength(1);
        expect(reads).toBe(before);
    });

    it('come with the route views, also when those are fetched again by Try again', async () => {
        keep(kept(1));
        const refusals: Array<(why: Error) => void> = [];
        const harness = setupMap();
        await harness.ctl.init();
        routeFinderSource.component = () => new Promise((_, reject) => refusals.push(reject));
        const host = mountPage(MapScreen, { ctl: harness.ctl, languages: [], tilesUrl: '/tiles', storage: 'device' });
        document.body.append(host);
        await settle();
        await press(id(host, 'map-find'));
        refusals.forEach((refuse) => refuse(new Error('gone')));
        await vi.waitFor(() => expect(id(host, 'map-finder-routes-retry')).not.toBeNull());
        expect(id(host, 'map-finder-favourites')).toBeNull();

        routeFinderSource.component = component;
        await press(id(host, 'map-finder-routes-retry'));
        await vi.waitFor(() => expect(tab(host, 'favourites')).not.toBeNull());
        await press(tab(host, 'favourites'));
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 1']));
        expect(seen(host)).toBe(false);
        await press(id(host, `route-kept-${uuid(1)}`));
        await vi.waitFor(() => expect(id(host, 'route-preview-reason')).not.toBeNull());
    });

    it('do not end the following of the walker while a walk is recorded', async () => {
        keep(kept(1));
        const { host, ctl } = await mine();
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(1));
        ctl.state.recorder = { ...ctl.state.recorder, phase: 'recording' };
        ctl.state.locate = 'follow';
        await press(id(host, `route-kept-${uuid(1)}`));
        expect(seen(host)).toBe(true);
        expect(ctl.state.locate).toBe('follow');
    });

    it('of the last account are not eased out on the next one’s page', async () => {
        localStorage.setItem('turlink-account', '1');
        localStorage.setItem('turlink-account-id', '7');
        const harness = setupMap({ discovered: accountWith(0) });
        harness.api.favourites = async () => ({ status: 200, body: { favourites: [kept(1)], notice } });
        const { host, ctl } = await mine(harness);
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 1']));
        // As a browser that moves: a row that is taken away stays until its animation is over, here never.
        const running = [{ finished: new Promise(() => {}), id: '', cancel() {} }];
        Object.defineProperty(Element.prototype, 'getAnimations', { value: () => running, configurable: true });
        try {
            ctl.state.account = GUEST_PAGE;
            await settle();
            expect(keptRows(host)).toEqual([]);
        } finally {
            Reflect.deleteProperty(Element.prototype, 'getAnimations');
        }
    });

    /** A signed-in finder on their own tab whose account list cannot be read until `account.up` is set. */
    async function unreadList() {
        localStorage.setItem('turlink-account', '1');
        localStorage.setItem('turlink-account-id', '7');
        const harness = setupMap({ discovered: accountWith(0) });
        const account = { up: false, calls: 0 };
        harness.api.favourites = async () => {
            account.calls++;
            return account.up ? { status: 200, body: { favourites: [kept(1)], notice } } : { status: 0 };
        };
        const screen = await mine(harness);
        await vi.waitFor(() => expect(id(screen.host, 'route-favourites-unread')).not.toBeNull());
        await settle();
        account.up = true;
        return { ...screen, account };
    }
    const reconnect = async () => {
        window.dispatchEvent(new Event('online'));
        await settle();
    };

    it('are asked for again when the network returns, but not during a walk', async () => {
        const { host, ctl, account } = await unreadList();
        const asked = account.calls;
        const gate = vi.spyOn(ctl, 'gateState').mockResolvedValue({ recording: true } as never);
        await reconnect();
        expect(account.calls).toBe(asked);
        gate.mockRestore();
        await reconnect();
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 1']));
        expect(account.calls).toBe(asked + 1);
    });

    it('are not asked for by the network’s return once the finder is gone', async () => {
        const { host, account } = await unreadList();
        const asked = account.calls;
        await press(id(host, 'map-finder-close'));
        await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull(), { timeout: 2000 });
        await reconnect();
        expect(account.calls).toBe(asked);
    });

    it.each([
        ['logs out', GUEST_PAGE],
        ['signs in as another', { ...accountWith(0), owner: accountOwner(8) }],
    ])('close what one opened, line and all, when the page %s, though no search was made', async (_, next) => {
        localStorage.setItem('turlink-account', '1');
        localStorage.setItem('turlink-account-id', '7');
        const fake = fakeMap();
        map.fake = fake.live;
        const harness = setupMap({ discovered: accountWith(0) });
        harness.api.favourites = async () => ({ status: 200, body: { favourites: [kept(1)], notice } });
        const { host, ctl } = await mine(harness);
        await vi.waitFor(() => expect(keptRows(host)).toHaveLength(1));
        await press(id(host, `route-kept-${uuid(1)}`));
        await vi.waitFor(() => expect(fake.map.getSource('found-route')).toBeDefined());
        expect(searches()).toEqual([]);

        ctl.state.account = next as typeof ctl.state.account;
        await settle();
        expect(id(host, 'route-preview')).toBeNull();
        expect(id(host, 'route-favourite')).toBeNull();
        await vi.waitFor(() => expect(fake.map.getSource('found-route')).toBeUndefined(), { timeout: 2000 });
        expect(searches()).toEqual([]);
    });

    it('say nothing of a list that a walk in another tab holds back, and read it once that is over', async () => {
        localStorage.setItem('turlink-account', '1');
        localStorage.setItem('turlink-account-id', '7');
        const harness = setupMap({ discovered: accountWith(0) });
        let calls = 0;
        harness.api.favourites = async () => {
            calls++;
            return { status: 200, body: { favourites: [kept(1)], notice } };
        };
        await harness.ctl.init();
        // As another tab's walk is seen: this one records nothing.
        const gate = vi.spyOn(harness.ctl, 'gateState').mockResolvedValue({ recording: true } as never);
        const { host } = await mountFinder({ harness, rows: false });
        document.body.append(host);
        await press(tab(host, 'favourites'));
        await settle();
        expect([calls, id(host, 'map-finder-favourites')]).toEqual([0, null]);

        gate.mockRestore();
        await press(id(host, 'map-finder-close'));
        await vi.waitFor(() => expect(id(host, 'map-finder')).toBeNull(), { timeout: 2000 });
        await press(id(host, 'map-find'));
        await vi.waitFor(() => expect(keptRows(host)).toEqual(['Runde 1']));
    });

    it('explain how to save the first favourite', async () => {
        const { host } = await mine();
        await settle();
        expect(id(host, 'map-finder-favourites')).toBeNull();
        expect(text(host, 'route-favourites-empty')).toContain(nb['routes.favourite.empty']);
    });
});
