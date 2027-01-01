// New routes in review, in the finder of the one who sent them and of an admin. Synthetic routes and a fake map.
import { describe, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import type { Reply } from '../../resources/js/record/sync';
import { accountWith, GUEST_PAGE, setupMap } from './map-support';
import { fakeMap } from '../unit/fake-map';
import {
    id,
    lineSays,
    map,
    moveMap,
    mountFinder,
    page,
    press,
    preview,
    reply,
    row,
    searches,
    server,
    settle,
    text,
    typeName,
    uuid,
} from './route-finder-support';

vi.mock('../../resources/js/route-library/account', () => ({ libraryAccount: async () => null }));

const more = {
    id: uuid(9),
    kind: 'outing',
    community_revision: '93',
    name: 'Ny tur',
    route_id: uuid(9),
    finish: 'one_way',
    total_m: 640,
    follow_reason: 'catalogue.follow.in_review',
};
const line = [
    [10.07, 60.01],
    [10.08, 60.011],
];
const waiting = { ...row(9, more), walker_path: line };
const community = {
    author: 'lina',
    licence: 'CC0',
    description: 'Fin tur',
    duration_s: null,
    ascent_m: null,
    months: [],
    suitable: [],
    access: '',
    changes: '',
    credit: null,
    places: [{ name: 'Benken', note: null, kind: 'bench', lat: 60.01, lon: 10.07 }],
};
const opened = { ...preview(more), revision: '93', waiting: true, community, lines: [line] };
const published = { ...preview({ ...more, follow: true, follow_reason: undefined }), revision: '93', community };
const [testid, KEY] = ['route-row-' + uuid(9), 'route-preview-review'];

/** The finder of somebody signed in, and what their account answers. */
async function finder(rows: object[], admin = false, offline = false) {
    const discovered = accountWith(0);
    if (admin && discovered.kind === 'account') discovered.me.admin = true;
    const harness = setupMap({ discovered });
    localStorage.setItem('turlink-account', '1');
    localStorage.setItem('turlink-account-id', '7');
    harness.api.favourites = async () => ({ status: 200, body: { favourites: [] } });
    const world = { rows, offline, one: { status: 200, body: opened } as Reply, asked: [] as string[] };
    Object.assign(harness.api, {
        routes: async (_: string, path: string) => {
            world.asked.push(path);
            if (world.offline) throw new TypeError('offline');
            return path === 'routes-in-review' ? { status: 200, body: { routes: world.rows } } : world.one;
        },
    });
    const { host } = await mountFinder({ harness });
    await settle();
    return { host, world, ctl: harness.ctl };
}
const decided = () => window.dispatchEvent(new CustomEvent('turlink:route', { detail: { id: uuid(9) } }));

describe('a new route in review', () => {
    it.each(['signed out', 'demoted', 'declined', 'edited'])(
        'drops a private preview and its drawing when %s',
        async (change) => {
            const fake = fakeMap();
            map.fake = fake.live;
            server.waiting = [waiting];
            server.one = opened;
            const { host, world, ctl } = change === 'demoted' ? await finder([], true) : await finder([waiting]);
            fake.features.push({
                properties: { route: uuid(9), name: more.name, waiting: true },
                geometry: { type: 'LineString', coordinates: line },
            });
            fake.fire('click', { point: fake.map.project([10.07, 60.01]) });
            await vi.waitFor(() => expect(text(host, 'route-preview-title')).toBe('Ny tur'));
            expect(id(host, 'route-open')).not.toBeNull();
            if (change === 'signed out') ctl.state.account = GUEST_PAGE;
            else if (change === 'demoted') ctl.state.account = accountWith(0);
            else {
                world.rows = change === 'edited' ? [{ ...waiting, community_revision: '94' }] : [];
                decided();
            }
            await vi.waitFor(() => expect(ctl.state.panel).toBe('none'));
            expect(id(host, 'route-open')).toBeNull();
            expect(id(host, 'route-card')).toBeNull();
            expect(id(host, 'route-pick')).toBeNull();
            expect(fake.sources.has('route-contact')).toBe(false);
        },
    );

    it('stands first for its sender, by what it waits for, and is no part of what is counted', async () => {
        const { host, world } = await finder([waiting]);
        const [first] = host.querySelectorAll('.route-rows .map-trip');
        expect(first?.getAttribute('data-testid')).toBe(testid);
        expect(first?.querySelector('.route-source.in-review')?.textContent).toBe(nb['photos.pending']);
        expect(lineSays(host)).toContain('2');
        expect(world.asked).toEqual(['routes-in-review']);
        // The public search is asked as always and is told nothing of it.
        expect(JSON.stringify(searches())).not.toContain(uuid(9));
    });

    it('is read behind the review door by an admin', async () => {
        server.waiting = [waiting];
        const { host, world } = await finder([], true);
        expect(id(host, testid)).not.toBeNull();
        expect(world.asked).toEqual([]);
    });

    it('is asked for by nobody who is signed out', async () => {
        const { host } = await mountFinder();
        expect(id(host, 'route-in-review')).toBeNull();
        expect(server.asked.some(({ url }) => /review/.test(url))).toBe(false);
    });

    it('is listed where the map shows it, and by its name from anywhere', async () => {
        const { host } = await finder([waiting]);
        await moveMap();
        await vi.waitFor(() => expect(id(host, testid)).toBeNull());
        typeName(host, 'ny TUR');
        await vi.waitFor(() => expect(id(host, testid)).not.toBeNull());
        typeName(host, 'noe annet');
        await vi.waitFor(() => expect(id(host, testid)).toBeNull());
    });

    it('opens like a route, with nothing to follow, share or keep, and turns green when it is approved', async () => {
        const { host, world } = await finder([waiting]);
        await press(id(host, testid));
        await vi.waitFor(() => expect(text(host, KEY)).toBe(nb['photos.pending']));
        expect(text(host, 'route-description')).toBe('Fin tur');
        expect(text(host, 'route-preview-reason')).toBe(nb['catalogue.follow.in_review']);
        for (const none of ['route-follow', 'route-more', 'route-star', 'route-messages'])
            expect(id(host, none)).toBeNull();
        expect(world.asked).toEqual(['routes-in-review', 'routes-in-review/' + uuid(9)]);
        // Its address would open nothing for anybody else.
        expect(location.search).not.toContain(uuid(9));

        world.rows = [];
        server.queue.push(reply(published));
        decided();
        await vi.waitFor(() => expect(text(host, KEY)).toBe(nb['photos.approved']));
        expect(id(host, 'route-more')).not.toBeNull();
        expect(id(host, 'route-follow')).not.toBeNull();
        await vi.waitFor(() => expect(id(host, KEY)).toBeNull(), { timeout: 3000 });
    });

    it('links to individual review when the photos have descriptions', async () => {
        server.waiting = [waiting];
        server.one = { ...opened, has_photo_texts: true };
        const { host } = await finder([], true);
        await press(id(host, testid));
        await vi.waitFor(() => expect(id(host, 'route-in-queue')).not.toBeNull());
        expect(id(host, 'route-approve')).toBeNull();
    });

    it('is published from where it is read by an admin, or opened in the queue', async () => {
        server.waiting = [waiting];
        server.one = opened;
        const { host } = await finder([], true);
        await press(id(host, testid));
        await vi.waitFor(() => expect(id(host, 'route-approve')).not.toBeNull());
        const link = id(host, 'route-in-queue') as HTMLAnchorElement;
        expect(link.getAttribute('href')).toBe('/admin/turforslag?route=' + uuid(9));

        // The sender has sent another version since: it is read again, and nothing is published unseen.
        server.decision = 409;
        server.one = { ...opened, revision: '94' };
        await press(id(host, 'route-approve'));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['routes.review.stale']));
        expect(server.decided).toEqual([{ ids: [93], action: 'approve_selected' }]);
        await settle();

        server.decision = 200;
        server.queue.push(reply({ ...published, revision: '94' }));
        await press(id(host, 'route-approve'));
        await vi.waitFor(() => expect(text(host, KEY)).toBe(nb['photos.approved']));
        expect(server.decided[1]).toEqual({ ids: [94], action: 'approve_selected' });
        expect(id(host, 'route-decision')).toBeNull();
        expect(id(host, 'route-follow')).not.toBeNull();
    });

    it('cannot be decided on by its sender', async () => {
        const { host } = await finder([waiting]);
        await press(id(host, testid));
        await vi.waitFor(() => expect(text(host, KEY)).toBe(nb['photos.pending']));
        expect(id(host, 'route-decision')).toBeNull();
    });

    it('is asked for again when the network is back', async () => {
        const { host, world } = await finder([waiting], false, true);
        expect(id(host, testid)).toBeNull();
        world.offline = false;
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(id(host, testid)).not.toBeNull());
        window.dispatchEvent(new Event('online'));
        await settle();
        expect(world.asked).toEqual(['routes-in-review', 'routes-in-review']);
    });

    it('is there until the public list has it', async () => {
        const { host, world } = await finder([waiting]);
        world.rows = [];
        let give!: (response: Response) => void;
        server.queue.push(new Promise<Response>((resolve) => (give = resolve)));
        decided();
        await settle();
        expect(host.querySelectorAll(`[data-testid="${testid}"]`)).toHaveLength(1);
        give(reply(page([row(9, { ...more, follow: true }), row(1), row(2)])));
        await vi.waitFor(() => expect(id(host, 'route-in-review')).toBeNull());
        expect(host.querySelectorAll(`[data-testid="${testid}"]`)).toHaveLength(1);
    });

    it('says that it is gone when it was declined while it was open', async () => {
        const { host, world } = await finder([waiting]);
        await press(id(host, testid));
        await vi.waitFor(() => expect(text(host, KEY)).toBe(nb['photos.pending']));
        world.rows = [];
        server.queue.push(reply({ message: 'api.error.not_found' }, 404));
        decided();
        await vi.waitFor(() => expect(text(host, 'route-preview-state')).toBe(nb['routes.state.not_found']));
        expect(id(host, KEY)).toBeNull();
    });
});
