// The finder's list while the map is moved: when it is asked for again, what the line under the field says meanwhile, and what
// keeps its place and its focus (`route-finder-support.ts`).
import {
    map,
    VIEW,
    uuid,
    row,
    page,
    server,
    reply,
    settle,
    id,
    press,
    text,
    focused,
    searches,
    lineSays,
    lineButton,
    ELSEWHERE,
    moveMap,
    asked,
    rested,
    held,
    typeName,
    scrolledTo,
    mountFinder,
    tab,
    says,
} from './route-finder-support';
import { describe, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';

describe('a new answer', () => {
    const scroller = (host: HTMLElement) =>
        host.querySelector('[data-testid="route-public"] .route-list .map-finder-scroll')!;

    it('starts at its top, but not when the rest is added to it', async () => {
        server.queue.push(reply(page([row(1)], true)));
        const rest = held();
        const { host } = await mountFinder();
        const list = scrolledTo(scroller(host), 500);
        rest(reply(page([row(2)])));
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(2)}`)).not.toBeNull());
        await settle();
        expect(list.scrollTop).toBe(500);

        // After a move, where none of the rows in sight is among the new ones (jsdom lays nothing out).
        server.queue.push(reply(page([row(3), row(2)])));
        await moveMap();
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(3)}`)).not.toBeNull(), { timeout: 3000 });
        await settle();
        expect(list.scrollTop).toBe(0);

        list.scrollTop = 500;
        server.queue.push(reply(page([row(4)])));
        typeName(host, 'Runde');
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(4)}`)).not.toBeNull(), { timeout: 2000 });
        await settle();
        expect(list.scrollTop).toBe(0);
    });

    it('that came while a route was open starts at its top too, where Back would give the old depth', async () => {
        const { host } = await mountFinder();
        const list = scrolledTo(scroller(host), 500);
        const answer = held();
        await moveMap();
        await asked(2);
        await press(id(host, `route-row-${uuid(1)}`));
        answer(reply(page([row(3), row(1)])));
        await settle();
        await press(id(host, 'route-back'));
        expect(list.scrollTop).toBe(0);
    });

    it('guesses a block out of sight by the rows as they are drawn', async () => {
        const { host } = await mountFinder();
        // Two 62 px rows with one line of facts each. The source belongs to the full details.
        expect(host.querySelector<HTMLElement>('.route-block')!.style.getPropertyValue('--high')).toBe('124px');
    });
});

describe('the line under the field', () => {
    /** Each text the status has had since it was watched. */
    function watched(host: HTMLElement) {
        const status = id(host, 'route-state')!;
        const said: string[] = [];
        new MutationObserver(() => said.push(status.textContent!.trim())).observe(status, {
            childList: true,
            characterData: true,
            subtree: true,
        });
        return said;
    }

    it('keeps the count while a search is on its way, and after half a second says that it is fetching', async () => {
        const { host } = await mountFinder();
        const said = watched(host);
        const answer = held();
        await moveMap();
        await asked(2);
        await settle();
        expect(lineSays(host)).toBe('2 ruter i dette området');
        await vi.waitFor(() => expect(lineSays(host)).toBe(nb['routes.state.searching']), { timeout: 2000 });
        // The rows stay where they are, and a screen reader is told nothing for the asking.
        expect(id(host, `route-row-${uuid(1)}`)).not.toBeNull();
        expect(id(host, 'route-results')!.getAttribute('aria-busy')).toBe('true');
        answer(reply(page([row(1), row(2)])));
        await vi.waitFor(() => expect(lineSays(host)).toBe('2 ruter i dette området'));
        expect(id(host, 'route-results')!.getAttribute('aria-busy')).toBe('false');
        expect(said).toEqual([]);
    });

    it('leaves a list that is the same as it was, and says a count once when it has changed', async () => {
        const { host } = await mountFinder();
        const said = watched(host);
        const first = id(host, `route-row-${uuid(1)}`)!;
        const list = host.querySelector('.route-list .map-finder-scroll')!;
        const top = scrolledTo(list, 40);
        await moveMap();
        await asked(2);
        await settle();
        expect([id(host, `route-row-${uuid(1)}`), top.scrollTop, said.length]).toEqual([first, 40, 0]);
        server.queue.push(reply(page([row(1)])));
        await moveMap(VIEW);
        await vi.waitFor(() => expect(lineSays(host)).toBe('1 rute i dette området'), { timeout: 3000 });
        expect(said).toEqual(['1 rute i dette området']);
    });

    it('says a failed search over a kept list, with Try again at its end', async () => {
        const { host } = await mountFinder();
        document.body.append(host);
        server.queue.push('offline');
        await moveMap();
        await vi.waitFor(() => expect(lineSays(host)).toBe(nb['routes.state.offline']), { timeout: 3000 });

        expect(lineButton(host)).toEqual(['route-retry', nb['routes.retry']]);
        expect(host.querySelectorAll('[data-testid="route-retry"]')).toHaveLength(1);
        expect(text(host, 'route-state')).toBe(nb['routes.state.offline']);
        expect(id(host, 'route-state')!.getAttribute('role')).toBe('status');
        // The rows of before stay, without their count.
        expect(id(host, `route-row-${uuid(2)}`)).not.toBeNull();

        // Under the sheet of activities it is not drawn: its corner would show at the sheet's own.
        await press(id(host, 'route-activities'));
        expect(lineButton(host)).toBeNull();
        await press(id(host, 'route-activities'));

        const again = id(host, 'route-retry')!;
        again.focus();
        await press(again);
        expect(focused()).toBe('route-line');
        await vi.waitFor(() => expect(lineSays(host)).toBe('2 ruter i dette området'));
        expect(searches()[2]!.body).toEqual(searches()[1]!.body);
        expect(lineButton(host)).toBeNull();
    });

    it('calls off a search on its way only when the next one starts', async () => {
        const late = held();
        const { host } = await mountFinder({ rows: false });
        await asked(1);
        await settle();
        await moveMap();
        await asked(2);
        expect(searches()[1]!.body!.box).toEqual([10.2, 60, 10.27, 60.02]);
        late(reply(page([row(3)])));
        await settle();
        expect(id(host, `route-row-${uuid(3)}`)).toBeNull();
        expect(id(host, `route-row-${uuid(1)}`)).not.toBeNull();
    });

    it('asks by itself when the map is zoomed in after "too many", however little', async () => {
        server.queue.push(reply({ message: 'api.error.search_too_broad' }, 409));
        const { host } = await mountFinder({ rows: false });
        await says(host, nb['routes.state.too_broad']);
        expect([lineSays(host), lineButton(host)]).toEqual([nb['routes.state.too_broad'], null]);
        await moveMap({ ...VIEW, west: 10.0607, east: 10.1293, south: 60.0002, north: 60.0198 });
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(1)}`)).not.toBeNull(), { timeout: 3000 });
    });

    it('waits what the server asked for, then asks once for the view as it is', async () => {
        const { host } = await mountFinder();
        server.queue.push(reply({}, 429, { 'retry-after': '3' }));
        await moveMap();
        const wait = nb['routes.state.throttled'].replace('{seconds}', '3');
        await vi.waitFor(() => expect(lineSays(host)).toBe(wait), { timeout: 3000 });
        expect((id(host, 'route-retry') as HTMLButtonElement).disabled).toBe(true);
        await moveMap({ ...VIEW, west: 10.4, east: 10.47 });
        await rested();
        expect(searches()).toHaveLength(2);
        await vi.waitFor(() => expect(searches()).toHaveLength(3), { timeout: 4000 });
        expect(searches()[2]!.body!.box).toEqual([10.4, 60, 10.47, 60.02]);
    });

    it('says the state itself where there are no rows, with its button and the credit under it', async () => {
        server.queue.push(reply(page([])));
        const { host } = await mountFinder({ rows: false });
        await says(host, nb['routes.state.empty']);
        expect(lineSays(host)).toBe(nb['routes.state.empty']);
        expect(id(host, 'route-area')).toBeNull();
        expect(id(host, 'route-line')!.contains(id(host, 'route-state'))).toBe(true);
        const scroller = host.querySelector('[data-testid="route-public"] .route-list .map-finder-scroll')!;
        expect([...scroller.children].map((child) => (child as HTMLElement).dataset.testid)).toEqual([
            'route-widen',
            'route-end',
        ]);
    });

    it('asks nothing while a walk is stored as running', async () => {
        const screen = await mountFinder();
        await screen.store.putTrip({
            ...(await import('../unit/record-support')).tripRecord('w', 'guest'),
            running: true,
        });
        await press(id(screen.host, 'map-finder-close'));
        await press(id(screen.host, 'map-find'));
        await says(screen.host, nb['routes.state.recording_stored']);
        const before = searches().length;
        await moveMap();
        await rested();
        expect([searches().length, lineSays(screen.host)]).toEqual([before, nb['routes.state.recording_stored']]);
    });
});

describe('when the map shows another area that cannot be asked about', () => {
    it('says that the network is away in the count’s place, over the rows that stay', async () => {
        const { host } = await mountFinder();
        window.dispatchEvent(new Event('offline'));
        await settle();
        expect(lineSays(host)).toBe('2 ruter i dette området');
        await moveMap();
        await vi.waitFor(() => expect(lineSays(host)).toBe(nb['routes.state.offline']));
        expect([text(host, 'route-state'), id(host, `route-row-${uuid(2)}`) !== null]).toEqual([
            nb['routes.state.offline'],
            true,
        ]);
        expect(lineButton(host)).toBeNull();
        // Back on the area the rows are of: its count, though the network is still away.
        await moveMap(VIEW);
        await vi.waitFor(() => expect(lineSays(host)).toBe('2 ruter i dette området'));
        await moveMap();
        await vi.waitFor(() => expect(lineSays(host)).toBe(nb['routes.state.offline']));
        // Back, and no search has begun: the words stay, in the line and as they are read out, and no old count returns.
        window.dispatchEvent(new Event('online'));
        await settle();
        expect([searches().length, lineSays(host), text(host, 'route-state')]).toEqual([
            1,
            nb['routes.state.offline'],
            nb['routes.state.offline'],
        ]);
        await asked(2);
        await vi.waitFor(() => expect(lineSays(host)).toBe('2 ruter i dette området'));
    });

    it('says how long is to be waited, where a wait holds the search back', async () => {
        const { host } = await mountFinder();
        server.queue.push(reply(page([row(1), row(2)], true)), reply({}, 429, { 'retry-after': '30' }));
        await moveMap({ ...VIEW, west: 10.3, east: 10.37 });
        await vi.waitFor(() => expect(searches()).toHaveLength(2), { timeout: 3000 });
        host.querySelector('.route-list .map-finder-scroll')!.dispatchEvent(new Event('scroll'));
        await vi.waitFor(() => expect(id(host, 'route-rest')).not.toBeNull(), { timeout: 3000 });
        expect(lineSays(host)).toBe(nb['routes.area.view']);
        await moveMap();
        await vi.waitFor(() => expect(lineSays(host)).toBe(nb['routes.state.throttled']!.replace('{seconds}', '30')));
        expect(searches()).toHaveLength(3);
    });

    it('keeps the words of a wait that is over until a search has begun', async () => {
        const { host } = await mountFinder();
        server.queue.push(reply(page([row(1), row(2)], true)), reply({}, 429, { 'retry-after': '2' }));
        await moveMap({ ...VIEW, west: 10.3, east: 10.37 });
        await vi.waitFor(() => expect(searches()).toHaveLength(2), { timeout: 3000 });
        host.querySelector('.route-list .map-finder-scroll')!.dispatchEvent(new Event('scroll'));
        await vi.waitFor(() => expect(id(host, 'route-rest')).not.toBeNull(), { timeout: 3000 });
        await moveMap();
        const wait = nb['routes.state.throttled']!.replace('{seconds}', '2');
        await vi.waitFor(() => expect(lineSays(host)).toBe(wait));
        // The wait ends while the map is not at rest: nothing is asked, and no old count returns.
        map.fake = { map: { isMoving: () => true } };
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        expect([searches().length, lineSays(host), text(host, 'route-state')]).toEqual([3, wait, wait]);
        map.fake = null;
        await moveMap({ ...VIEW, west: 10.4, east: 10.47 });
        await asked(4);
    }, 15_000);
});

describe('the area that is left of full screen', () => {
    it('is what is asked about, once the map has its new size, not the one that filled the screen', async () => {
        const screen = await mountFinder();
        document.body.append(screen.host);
        await press(id(screen.host, 'map-layers'));
        await press(id(screen.host, 'map-fullscreen'));
        await moveMap();

        // The way back takes the screen's own time: the map is over its old room until that is up, and is resized then.
        const room = (left: number) => ({ top: 0, left, right: 1280, bottom: 800 }) as DOMRect;
        const canvas = screen.host.querySelector<HTMLElement>('.map-canvas')!;
        canvas.animate = vi.fn();
        vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(room(0));
        vi.spyOn(screen.host.querySelector('.map-terrain')!, 'getBoundingClientRect').mockReturnValue(room(392));
        const left = { ...VIEW, west: 10.25, east: 10.3 };
        map.fake = { resize: () => map.started[0]!.onSettled!(left) };
        // Longer than searches stand apart, so that the way back alone decides when the next one is made.
        await rested();
        await press(id(screen.host, 'map-fullscreen'));

        await asked(2);
        await rested();
        expect(searches().map((search) => (search.body!.box as number[])[0])).toEqual([10.06, 10.25]);
    });
});

describe('focus on a button that goes by itself', () => {
    it('is handed to the line from the button under it', async () => {
        const screen = await mountFinder({ rows: false });
        await vi.waitFor(() => expect(id(screen.host, 'route-results')).not.toBeNull());
        server.queue.push('offline');
        typeName(screen.host, 'Aker');
        await vi.waitFor(() => expect(id(screen.host, 'route-retry')).not.toBeNull(), { timeout: 2000 });
        expect(id(screen.host, 'route-results')).toBeNull();
        document.body.append(screen.host);
        id(screen.host, 'route-retry')!.focus();
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(id(screen.host, 'route-results')).not.toBeNull(), { timeout: 3000 });
        expect(focused()).toBe('route-line');
    });

    it.each([true, false])('comes back to Try again when that fails once more, with rows: %s', async (rows) => {
        const { host } = await mountFinder(rows ? undefined : { rows: false });
        document.body.append(host);
        await vi.waitFor(() => expect(id(host, 'route-results')).not.toBeNull());
        server.queue.push('offline');
        if (rows) await moveMap();
        else typeName(host, 'Aker');
        await vi.waitFor(() => expect(id(host, 'route-retry')).not.toBeNull(), { timeout: 3000 });
        for (let turn = 0; turn < 2; turn++) {
            const asked = searches().length;
            server.queue.push('offline');
            id(host, 'route-retry')!.focus();
            await press(id(host, 'route-retry'));
            expect(focused()).toBe('route-line');
            await vi.waitFor(() => expect(searches().length).toBeGreaterThan(asked), { timeout: 3000 });
            await vi.waitFor(() => expect(focused()).toBe('route-retry'), { timeout: 3000 });
        }
    });

    it('is handed to the line from the button under the rows, and never taken from elsewhere', async () => {
        const { host } = await mountFinder();
        document.body.append(host);
        const stops = async (view: typeof VIEW) => {
            server.queue.push(reply(page([row(1)], true)), reply({}, 500));
            await moveMap(view);
            await vi.waitFor(() => expect(searches().at(-1)!.body!.box).toEqual([view.west, 60, view.east, 60.02]), {
                timeout: 3000,
            });
            await settle();
            host.querySelector('.route-list .map-finder-scroll')!.dispatchEvent(new Event('scroll'));
            await vi.waitFor(() => expect(id(host, 'route-rest')).not.toBeNull(), { timeout: 3000 });
        };
        await stops(ELSEWHERE);
        id(host, 'route-rest')!.focus();
        await moveMap(VIEW);
        await vi.waitFor(() => expect(id(host, 'route-rest')).toBeNull(), { timeout: 3000 });
        expect(focused()).toBe('route-line');

        await stops(ELSEWHERE);
        id(host, 'route-search')!.focus();
        await moveMap(VIEW);
        await vi.waitFor(() => expect(id(host, 'route-rest')).toBeNull(), { timeout: 3000 });
        expect(focused()).toBe('route-search');
    });
});

describe('when the map is not followed', () => {
    it.each([
        [
            'the person’s own view is on show',
            (host: HTMLElement) => press(tab(host, 'mine')),
            (host: HTMLElement) => press(tab(host, 'public')),
        ],
        [
            'the network is away',
            async () => void window.dispatchEvent(new Event('offline')),
            async () => void window.dispatchEvent(new Event('online')),
        ],
        ['the page is out of sight', async () => hide(true), async () => hide(false)],
    ])('while %s, and asks once it is over', async (_, start, end) => {
        const { host } = await mountFinder();
        await start(host);
        await settle();
        await moveMap({ ...VIEW, west: 10.3, east: 10.37 });
        await moveMap();
        await rested();
        expect(searches()).toHaveLength(1);
        await end(host);
        await asked(2);
        expect(searches()[1]!.body!.box).toEqual([10.2, 60, 10.27, 60.02]);
    });

    function hide(hidden: boolean) {
        Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        if (!hidden) Reflect.deleteProperty(document, 'hidden');
    }

    it('while a pointer is down on the list: its rows are not swapped before it is up', async () => {
        const { host } = await mountFinder();
        const list = host.querySelector('.route-list .map-finder-scroll')!;
        list.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        server.queue.push(reply(page([row(3)])));
        await moveMap();
        await asked(2);
        await rested();
        expect(id(host, `route-row-${uuid(3)}`)).toBeNull();
        window.dispatchEvent(new Event('pointerup'));
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(3)}`)).not.toBeNull());
    });

    it('while another button than the main one is down on the list: its rows are swapped', async () => {
        const { host } = await mountFinder();
        const list = host.querySelector('.route-list .map-finder-scroll')!;
        list.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 }));
        server.queue.push(reply(page([row(3)])));
        await moveMap();
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(3)}`)).not.toBeNull(), { timeout: 2000 });
    });

    it('while a release is lost, for no longer than three seconds', async () => {
        const { host } = await mountFinder();
        const list = host.querySelector('.route-list .map-finder-scroll')!;
        list.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
        server.queue.push(reply(page([row(3)])));
        await moveMap();
        await asked(2);
        await new Promise((resolve) => setTimeout(resolve, 2000));
        expect(id(host, `route-row-${uuid(3)}`)).toBeNull();
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(3)}`)).not.toBeNull(), { timeout: 2000 });
    });

    it('with the rest of a long answer, until the list is scrolled near its end', async () => {
        const { host } = await mountFinder();
        server.queue.push(reply(page([row(3)], true)));
        held();
        await moveMap();
        await vi.waitFor(() => expect(id(host, `route-row-${uuid(3)}`)).not.toBeNull(), { timeout: 3000 });
        expect(searches()).toHaveLength(2);
        host.querySelector('.route-list .map-finder-scroll')!.dispatchEvent(new Event('scroll'));
        await vi.waitFor(() => expect(searches()).toHaveLength(3), { timeout: 400 });
    });
});
