// A contributed preview is pinned to its version, including copy and report actions.
import { describe, it, expect, vi } from 'vite-plus/test';
import {
    id,
    press,
    text,
    reply,
    uuid,
    preview,
    server,
    mountFinder,
    focused,
    held,
    row,
    page,
    searches,
} from './route-finder-support';
import { previewAnswer } from '../../resources/js/routes/contract';
import { backdrop } from './dialog';
import { nextTick } from './mount';
import { accountWith, setupMap } from './map-support';
import { shareSheetSource } from '../../resources/js/components/map/share-sheet-source';
import nb from '../../lang/nb.json';

const post = vi.hoisted(() => vi.fn());
vi.mock('../../resources/js/route-library/account', () => ({
    libraryAccount: async () => ({ id: 7, current: () => true, api: { routes: post } }),
}));

const route = {
    ...preview({
        kind: 'outing',
        community_revision: '93',
        name: 'Syntetisk tur',
        route_id: uuid(1),
        finish: 'one_way',
        total_m: 640,
    }),
    revision: '93',
    community: {
        author: null,
        licence: 'CC0',
        description: '<b>tekst</b>',
        duration_s: 3600,
        ascent_m: 15,
        month: '2025-03',
        months: [3, 4],
        suitable: ['children'],
        access: 'Ta bussen',
        changes: '',
        credit: null,
        places: [{ name: null, note: 'Ved elva', kind: 'parking', lat: 60.01, lon: 10.07 }],
    },
    notice: {
        source_url: '',
        licence_url: 'https://creativecommons.org/publicdomain/zero/1.0/',
        attribution: 'TurLink',
    },
};
const authorUrl = '/api/routes/' + uuid(1) + '/author';
const recent = authorUrl + '?limit=4';
const authorReads = () => server.asked.map(({ url }) => url).filter((url) => url.startsWith(authorUrl));
const published = {
    id: uuid(3),
    title: '<b>Runden</b>',
    published_at: '2026-12-12T10:00:00Z',
    distance_m: 870,
    ascent_m: 80,
    activity: 'walking',
    grade: 'easy',
    licence: 'CC0',
    drawing: [[0, 0, 240, 240]],
};

async function open(account: boolean | 'admin' = false, details: object = {}) {
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
    };
    const discovered = accountWith(0);
    if (account === 'admin' && discovered.kind === 'account') discovered.me.admin = true;
    const harness = setupMap(account ? { discovered } : {});
    if (account) {
        localStorage.setItem('turlink-account', '1');
        localStorage.setItem('turlink-account-id', '7');
        harness.api.favourites = async () => ({ status: 200, body: { favourites: [] } });
    }
    server.queue.push(
        reply({
            ...page([row(1, { community_revision: '93', walker_elsewhere: true }), row(2)]),
            in_area: 1,
            total: 2,
        }),
    );
    const { host } = await mountFinder({ harness });
    const names = [...host.querySelectorAll('.route-rows .route-source')].map((badge) => badge.textContent);
    expect(names).toEqual([nb['routes.community.walkers']]);
    server.queue.push(reply({ ...route, community: { ...route.community, ...details } }));
    await press(id(host, 'route-row-' + uuid(1)));
    await vi.waitFor(() => expect(host.querySelector('.walker-details')).not.toBeNull());
    return host;
}

describe('walker routes', () => {
    it('links only to a published route page on this site', async () => {
        const page = '/ruter/syntetisk-tur-0000000000000000000001';
        const host = await open(false, { page });
        expect(id(host, 'route-page')?.getAttribute('href')).toBe(page);
        for (const unsafe of ['https://example.test', '//example.test', '/ruter/../konto']) {
            expect(previewAnswer({ ...route, community: { ...route.community, page: unsafe } })).toBe(false);
        }
    });

    it('keeps the preview usable when the uploader still needs a notice', async () => {
        expect(id(await open(), 'route-page')).toBeNull();
    });

    it('reserves room for a source badge only on the walker’s short row before drawing the block', async () => {
        server.queue.push(reply(page([row(1), row(2, { community_revision: '93' })])));
        const { host } = await mountFinder();
        expect(host.querySelectorAll('.route-source')).toHaveLength(1);
        expect(id(host, 'route-row-' + uuid(1))!.querySelector('.route-source')).toBeNull();
        expect(id(host, 'route-row-' + uuid(2))!.querySelector('.route-source')?.textContent).toBe(
            nb['routes.community.walkers'],
        );
        const blockHeights = [...host.querySelectorAll<HTMLElement>('.route-block')].map((block) =>
            block.style.getPropertyValue('--high'),
        );
        expect(blockHeights).toEqual(['82px', '62px']);
    });

    it('credits the walker and dates the walk just below the title, before the figures and description', async () => {
        const host = await open(true, { author: 'lina', can_contact: true, ascent_m: 34.75, duration_s: 3900 });
        const panel = id(host, 'route-preview')!;
        const author = id(host, 'route-author')!;
        const button = id(author, 'route-author-open')!;
        expect(button).toBeInstanceOf(HTMLButtonElement);
        expect(button.textContent).toContain('lina');
        expect(button.querySelector('.walker-avatar')?.textContent?.trim()).toBe('L');
        expect(author.textContent).toContain(nb['routes.preview.walker']);
        expect(author.querySelector('time')?.dateTime).toBe('2025-03');
        expect(author.querySelector('.walker-avatar img')).toBeNull();
        const stats = id(panel, 'route-details')!;
        expect(stats.querySelectorAll('dl > div')).toHaveLength(3);
        expect(text(stats, 'route-details-length')).toContain('640 m');
        expect(text(stats, 'route-details-ascent')).toContain('35 m');
        expect(text(stats, 'route-details-time')).toContain('1 t 5 min');
        const order = ['title', 'author', 'details', 'messages', 'description', 'places'].map((what) =>
            id(host, what === 'title' ? 'route-preview-title' : `route-${what}`)!,
        );
        for (const [at, part] of order.slice(1).entries())
            expect(order[at]!.compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(panel.querySelector('a[href*="creativecommons.org"]')?.textContent?.trim()).toBe('CC0\u00a0(ny fane)');
    });

    it('shows the initial while the guest waits for the named walker’s picture', async () => {
        const host = await open(false, { author: 'lina', can_contact: true, gravatar: uuid(42) });
        const badge = host.querySelector('.walker-avatar')!;
        const photo = badge.querySelector('img')!;
        expect(badge.textContent?.trim()).toBe('L');
        expect(photo.hidden).toBe(true);
        photo.dispatchEvent(new Event('load'));
        await vi.waitFor(() => expect(photo.hidden).toBe(false));
        expect(badge.textContent?.trim()).toBe('');
    });

    it('shows the initial if no Gravatar was found', async () => {
        const host = await open(false, { author: 'lina', can_contact: true, gravatar: uuid(42) });
        const badge = host.querySelector('.walker-avatar')!;
        const photo = badge.querySelector('img')!;
        expect(photo?.getAttribute('src')).toBe('/avatars/' + uuid(42));
        expect(photo.alt).toBe('');
        photo.dispatchEvent(new Event('error'));
        await vi.waitFor(() => expect(badge.querySelector('img')).toBeNull());
        expect(badge.textContent?.trim()).toBe('L');
    });

    it.each([
        { author: null, can_contact: true },
        { author: 'lina', can_contact: false },
        { author: 'lina', can_contact: undefined },
    ])('keeps an anonymous or historic byline private and inactive %o', async (credit) => {
        const host = await open(false, { ...credit, gravatar: uuid(42) });
        expect(text(host, 'route-author')).toContain(credit.author ?? nb['routes.community.anonymous']);
        expect(id(host, 'route-author-open')).toBeNull();
        expect(host.querySelector('.walker-avatar img')).toBeNull();
        expect(authorReads()).toEqual([]);
    });

    it('lists the four newest routes for a guest and links to the full list without paging the dialog', async () => {
        const host = await open(false, { author: 'lina', can_contact: true });
        const button = id(host, 'route-author-open')!;
        expect(button.querySelector('.walker-avatar')).not.toBeNull();
        expect(button.textContent).toContain('lina');
        expect(authorReads()).toEqual([]);
        // This route is in the search results too. Open it directly, without the search's old revision or part.
        const older = {
            ...published,
            id: uuid(2),
            title: 'Brua',
            published_at: '2026-12-01T10:00:00Z',
            ascent_m: null,
        };
        // An older server can still answer with a whole page. The current route need not be among the latest four.
        const routes = [published, older, ...[4, 5, 1].map((n) => ({ ...older, id: uuid(n), title: 'Tur ' + n }))];
        server.queue.push(reply({ author: 'lina', routes, more: true }));
        await press(button);
        const dialog = () => id(host, 'route-author-dialog');
        await vi.waitFor(() => expect(dialog()?.closest('dialog')?.open).toBe(true));
        const rows = () => [...dialog()!.querySelectorAll('button[data-testid="author-route"]')];
        await vi.waitFor(() => expect(rows()).toHaveLength(4));
        expect(rows()[0]!.textContent).toContain(published.title);
        expect(rows()[0]!.querySelector('b')).toBeNull();
        expect(rows()[1]!.textContent).toContain(older.title);
        expect(rows()[3]!.textContent).toContain('Tur 5');
        expect(dialog()!.querySelector('[aria-current]')).toBeNull();
        // The day and the licence are drawn with the name.
        expect(text(rows()[0] as HTMLElement, 'route-row-source')).toBe('12. des. 2026 · CC0');
        expect(id(dialog()!, 'author-routes-more')).toBeNull();
        expect(id(dialog()!, 'author-routes-all')?.getAttribute('href')).toBe('/ruter/' + uuid(1) + '/forfatter');
        expect(authorReads()).toEqual([recent]);

        server.queue.push(
            reply({
                ...route,
                result: { ...route.result, id: older.id, route_id: older.id, name: older.title },
                community: { ...route.community, author: 'lina', can_contact: true },
            }),
        );
        await press(rows()[1]);
        await vi.waitFor(() => expect(text(host, 'route-preview-title')).toBe(older.title));
        await vi.waitFor(() => expect(id(host, 'route-details')).not.toBeNull());
        expect(server.asked.map(({ url }) => url)).toContain('/api/routes/' + older.id);
        expect(dialog()?.closest('dialog')?.open).toBeFalsy();
    });

    it('withholds the list and the page link when the byline no longer matches', async () => {
        const host = await open(false, { author: 'lina', can_contact: true });
        server.queue.push(reply({ author: 'someone_else', routes: [published], more: false }));
        await press(id(host, 'route-author-open'));
        await vi.waitFor(() => expect(id(host, 'author-routes-retry')).not.toBeNull());
        expect(id(host, 'author-route')).toBeNull();
        expect(id(host, 'author-routes-all')).toBeNull();
    });

    it('keeps the route in place if the author list fails and retries only on request', async () => {
        const host = await open(true, { author: 'lina', can_contact: true });
        const title = text(host, 'route-preview-title');
        server.queue.push(reply({}, 503));
        await press(id(host, 'route-author-open'));
        await vi.waitFor(() => expect(id(host, 'author-routes-retry')).not.toBeNull());
        expect(id(host, 'author-route')).toBeNull();
        expect(text(host, 'route-preview-title')).toBe(title);
        expect(authorReads()).toEqual([recent]);
        // The button stays with the focus while it asks, also when that fails again.
        const retry = id(host, 'author-routes-retry')!;
        const answer = held();
        retry.focus();
        await press(retry);
        expect(retry.getAttribute('aria-disabled')).toBe('true');
        expect(document.activeElement).toBe(retry);
        answer(reply({}, 503));
        await vi.waitFor(() => expect(retry.getAttribute('aria-disabled')).toBeNull());
        expect(document.activeElement).toBe(retry);
        server.queue.push(reply({ author: 'lina', routes: [published, { ...published, id: uuid(1) }], more: false }));
        await press(retry);
        await vi.waitFor(() => expect(text(host, 'author-route')).toContain(published.title));
        expect(id(host, 'author-routes-retry')).toBeNull();
        expect(document.activeElement).toBe(id(host, 'author-route'));
        // The one that is open is the current one, on the button that is read.
        const current = id(host, 'route-author-dialog')!.querySelectorAll('[aria-current="true"]');
        expect([...current].map((one) => one.tagName)).toEqual(['BUTTON']);
        expect(current[0]!.textContent).toContain(nb['routes.author.current']);
        expect(id(host, 'author-routes-all')?.getAttribute('href')).toBe('/ruter/' + uuid(1) + '/forfatter');
        expect(authorReads()).toEqual([recent, recent, recent]);
    });

    it('opens Friends with just the author, waits for an explicit request and returns to the route', async () => {
        const host = await open(true, { author: 'lina', can_contact: true });
        shareSheetSource.texts = async () => nb;
        const writes: string[] = [];
        const original = fetch;
        vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
            if (!url.startsWith('/account/')) return original(url, init);
            if (init?.method && init.method !== 'GET') writes.push(url);
            if (url === '/account/me')
                return reply({ user: { id: 7 }, badges: { friend_requests: 0, shared_trips: 0 } });
            return reply(url === '/account/friends' ? { friendships: [] } : { blocks: [] });
        });
        const field = () => id(host, 'friends-add-field') as HTMLInputElement;
        const close = () =>
            press(id(host, 'map-friends-panel')!.closest('dialog')!.querySelector('.modal-head button'));
        const befriend = async () => {
            await press(id(host, 'route-more'));
            await press(id(host, 'route-friend'));
        };
        await befriend();
        await vi.waitFor(() => expect(field()?.value).toBe('lina'));
        expect(document.activeElement).toBe(field());
        expect(id(host, 'live-offer')).toBeNull();
        await close();
        // The menu it was asked for in is gone: the focus is on the button that opened that.
        expect(document.activeElement).toBe(id(host, 'route-more'));
        await press(id(host, 'map-friends'));
        await vi.waitFor(() => expect(id(host, 'friend-add-toggle')?.getAttribute('aria-expanded')).toBe('false'));
        expect(field()).toBeNull();
        await press(id(host, 'friend-add-toggle'));
        await vi.waitFor(() => expect(field().readOnly).toBe(false));
        expect(field().value).toBe('');
        field().value = 'earlier_draft';
        field().dispatchEvent(new Event('input', { bubbles: true }));
        await close();
        await befriend();
        await vi.waitFor(() => expect(field().value).toBe('lina'));
        await close();
        await press(id(host, 'map-friends'));
        await vi.waitFor(() => expect(field().value).toBe('earlier_draft'));
        expect(writes).toEqual([]);
    });

    it.each([
        [false, 'lina', true],
        [true, 'Kari', true],
        [true, 'lina', false],
        [true, 'lina', undefined],
        [true, null, true],
    ] as const)(
        'offers no friend action for viewer %s, author %s and availability %s',
        async (account, author, can_contact) => {
            const host = await open(account, { author, can_contact });
            await press(id(host, 'route-more'));
            expect(id(host, account ? 'route-copy' : 'route-more-login')).not.toBeNull();
            expect(id(host, 'route-friend')).toBeNull();
            expect(id(host, 'route-admin')).toBeNull();
        },
    );

    it('links admins to the review even without a public name and omits unavailable measures', async () => {
        const host = await open('admin', { ascent_m: null, duration_s: null, places: [] });
        await press(id(host, 'route-more'));
        const link = id(host, 'route-admin')!;
        expect(link.getAttribute('href')).toBe('/admin/turforslag?route=' + uuid(1));
        expect(link.getAttribute('target')).toBe('_blank');
        expect(link.getAttribute('rel')).toContain('noopener');
        expect(id(host, 'route-friend')).toBeNull();
        expect(id(host, 'route-details-ascent')).toBeNull();
        expect(id(host, 'route-details-time')).toBeNull();
        // None is no news: neither "0 places" nor a row that holds none.
        expect(id(host, 'route-places')).toBeNull();
        expect(id(host, 'route-details')!.textContent).not.toMatch(/\b0\b/);
    });

    it('shows reviewed observations separately from a published route, without interpreting markup', async () => {
        server.reports = [
            {
                category: 'danger',
                observed_on: '2026-12-23',
                expires_on: null,
                lon: null,
                lat: null,
                message: '<b>Is</b>',
            },
        ];
        const host = await open();
        await vi.waitFor(() =>
            expect(host.querySelector('.walker-note.is-hazard')?.textContent).toContain('<b>Is</b>'),
        );
        expect(host.querySelector('.walker-note b')).toBeNull();
        expect(host.querySelector('.walker-note time')?.getAttribute('datetime')).toBe('2026-12-23');
    });

    it('shows the public calendar date without shifting it to the browser time zone', async () => {
        const host = await open(false, { month: undefined, walked_on: '2024-02-29' });
        const date = host.querySelector('[data-testid="route-author"] time[datetime="2024-02-29"]');
        expect(date?.textContent).toContain('29. februar 2024');
    });

    it('keeps the source when searching and uses the version on the row for the preview', async () => {
        const host = await open();
        expect(searches()[0]!.body?.source).toBe('all');
        expect(server.asked.map((call) => call.url)).toContain('/api/routes/' + uuid(1) + '?revision=93');
        expect(server.asked.map((call) => call.url)).toContain('/api/routes/' + uuid(1) + '/reports?revision=93');
        expect(text(host, 'route-author')).toContain(nb['routes.community.anonymous']);
        expect(text(host, 'route-author')).toContain(nb['routes.community.walked'].replace('{month}', 'mars 2025'));
        expect(text(host, 'route-places')).toContain('Parkering');
        expect(text(host, 'route-places')).toContain('Ved elva');
        expect(text(host, 'route-description')).toBe('<b>tekst</b>');
        expect(id(host, 'route-preview')!.querySelector('b')).toBeNull();
        expect(id(host, 'route-report-signin')!.getAttribute('href')).toBe('/logg-inn');
        await press(id(host, 'route-more'));
        expect(id(host, 'route-more-login')!.getAttribute('href')).toBe('/logg-inn');
        expect(id(host, 'route-copy')).toBeNull();
        expect(id(host, 'route-amend')).toBeNull();
        expect(id(host, 'route-report-open')).toBeNull();
        await press(id(host, 'route-back'));
        await press(id(host, 'route-activities'));
        const source = id(host, 'route-source') as HTMLSelectElement;
        source.value = 'walkers';
        source.dispatchEvent(new Event('change', { bubbles: true }));
        await vi.waitFor(() => expect(searches().at(-1)?.body?.source).toBe('walkers'), { timeout: 2500 });
    });
    it('submits only an explicit report and offers copying the approved version', async () => {
        const host = await open(true);
        post.mockResolvedValueOnce({ status: 409 });
        await press(id(host, 'route-more'));
        expect(id(host, 'route-amend')!.getAttribute('href')).toBe('/rediger-kart#amend=' + uuid(1) + '.93');
        await press(id(host, 'route-copy'));
        await vi.waitFor(() =>
            expect(post).toHaveBeenCalledWith('POST', 'route-plans', { copy_id: uuid(1), copy_revision: '93' }),
        );
        // The menu stays and says why, where the press was.
        expect(id(host, 'route-more-menu')!.querySelector('[role="alert"]')!.textContent).toBe(
            nb['routes.community.changed'],
        );
        expect(id(host, 'route-more-report')).toBeNull();
        const menu = id(host, 'route-more-menu')!.closest('dialog')!;
        // A click without a press and release on the backdrop must leave the menu open.
        menu.dispatchEvent(new MouseEvent('click'));
        await nextTick();
        expect(menu.open).toBe(true);
        expect(id(host, 'route-more')!.getAttribute('aria-expanded')).toBe('true');
        backdrop(menu);
        await nextTick();
        expect(menu.open).toBe(false);
        expect(id(host, 'route-more')!.getAttribute('aria-expanded')).toBe('false');
        const messages = id(host, 'route-messages')!;
        await press(id(messages, 'route-report-open'));
        await vi.waitFor(() => expect(id(host, 'route-report-message')).not.toBeNull());
        expect(id(host, 'route-messages-toggle')).toBeNull();
        expect(id(host, 'route-report-dialog')!.hasAttribute('open')).toBe(true);
        expect(id(host, 'route-more-menu')!.closest('dialog')!.open).toBe(false);
        expect(document.activeElement).toBe(id(host, 'route-report-category'));
        const message = id(host, 'route-report-message') as HTMLTextAreaElement;
        message.value = 'Stein i stien';
        message.dispatchEvent(new Event('input', { bubbles: true }));
        const category = id(host, 'route-report-category') as HTMLSelectElement;
        category.value = 'privacy';
        category.dispatchEvent(new Event('change', { bubbles: true }));
        await vi.waitFor(() => expect(host.textContent).toContain(nb['routes.community.private']));
        post.mockResolvedValueOnce({ status: 201 });
        await press(id(host, 'route-report-submit'));
        await vi.waitFor(() => expect(text(host, 'route-report-sent')).toBe(nb['routes.community.sent']));
        expect(post).toHaveBeenCalledWith(
            'POST',
            'route-reports',
            {
                route_id: uuid(1),
                revision: '93',
                category: 'privacy',
                audience: 'turlink',
                photo_ids: [],
                message: 'Stein i stien',
                observed_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
                locale: 'nb',
            },
            expect.any(Function),
        );
    });

    it('opens directly with walkers selected and keeps a private draft across a dismissal', async () => {
        const host = await open(true);
        await press(id(host, 'route-report-open'));
        await vi.waitFor(() => expect(id(host, 'route-report-message')).not.toBeNull());
        const dialog = id(host, 'route-report-dialog')!;
        expect(dialog.querySelector<HTMLInputElement>('input:checked')?.value).toBe('walkers');
        expect(dialog.textContent).toContain(nb['routes.community.emergency']);
        dialog.querySelector<HTMLInputElement>('input[value="turlink"]')!.click();
        const message = id(host, 'route-report-message') as HTMLTextAreaElement;
        message.value = 'Stein i stien';
        message.dispatchEvent(new Event('input', { bubbles: true }));
        dialog.querySelector<HTMLButtonElement>('.modal-head button')!.click();
        await vi.waitFor(() => expect(dialog.hasAttribute('open')).toBe(false));
        expect(document.activeElement).toBe(id(host, 'route-report-open'));
        await press(id(host, 'route-report-open'));
        await vi.waitFor(() => expect(dialog.hasAttribute('open')).toBe(true));
        expect((id(host, 'route-report-message') as HTMLTextAreaElement).value).toBe('Stein i stien');
        expect(dialog.querySelector<HTMLInputElement>('input:checked')?.value).toBe('turlink');
        post.mockResolvedValueOnce({ status: 201 });
        await press(id(host, 'route-report-submit'));
        await vi.waitFor(() =>
            expect(post).toHaveBeenCalledWith(
                'POST',
                'route-reports',
                expect.objectContaining({
                    audience: 'turlink',
                    category: 'info',
                    message: 'Stein i stien',
                }),
                expect.any(Function),
            ),
        );
    });

    it('leaves Escape to the open menu, and the route stays', async () => {
        const host = await open(true);
        await press(id(host, 'route-more'));
        const pressed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        id(host, 'route-copy')!.dispatchEvent(pressed);
        await nextTick();
        // The browser closes the dialog by it, which it does only where nobody has taken the key.
        expect([pressed.defaultPrevented, !!id(host, 'route-preview')]).toEqual([false, true]);
        const menu = id(host, 'route-more-menu')!.closest('dialog')!;
        menu.close();
        menu.dispatchEvent(new Event('close'));
        await nextTick();
        expect(menu.open).toBe(false);
        expect(id(host, 'route-more')!.getAttribute('aria-expanded')).toBe('false');
        expect(id(host, 'route-preview')).not.toBeNull();
    });

    it('closes the menu when the window changes, as its button is then somewhere else', async () => {
        const host = await open(true);
        await press(id(host, 'route-more'));
        const menu = () => id(host, 'route-more-menu')!.closest('dialog')!;
        expect(menu().open).toBe(true);
        dispatchEvent(new Event('resize'));
        await vi.waitFor(() => expect(id(host, 'route-more-menu')?.closest('dialog')?.open ?? false).toBe(false));
    });

    it('does not take the person to a copy that comes after the panel was closed', async () => {
        const host = await open(true);
        let answer: (reply: object) => void = () => {};
        post.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
        const went = vi.fn();
        const { href, origin, pathname, search, hash } = window.location;
        vi.stubGlobal('location', { href, origin, pathname, search, hash, assign: went });
        await press(id(host, 'route-more'));
        await press(id(host, 'route-copy'));
        await vi.waitFor(() => expect(id(host, 'route-copy')!.getAttribute('aria-disabled')).toBe('true'));
        await press(id(host, 'map-finder-close'));
        answer({ status: 201, body: { id: uuid(9) } });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(went).not.toHaveBeenCalled();
    });

    it('refuses too many photos before any upload and leaves the draft open', async () => {
        const host = await open(true);
        await press(id(host, 'route-report-open'));
        await vi.waitFor(() => expect(id(host, 'route-report-photos')).not.toBeNull());
        const picker = id(host, 'route-report-photos')!;
        Object.defineProperty(picker, 'files', { value: Array(4).fill(new File([], 'synthetic.png')) });
        picker.dispatchEvent(new Event('change'));
        await vi.waitFor(() => expect(text(host, 'route-report-error')).toBe(nb['routes.community.photo_limit']));
        expect(id(host, 'route-report-dialog')!.hasAttribute('open')).toBe(true);
    });

    it('returns focus to the report button on cancellation and submission', async () => {
        const host = await open(true);
        const write = async () => {
            await press(id(host, 'route-report-open'));
            await vi.waitFor(() => expect(document.activeElement).toBe(id(host, 'route-report-category')));
        };
        await write();
        id(host, 'route-report-cancel')!.focus();
        await press(id(host, 'route-report-cancel'));
        await vi.waitFor(() => expect(document.activeElement).toBe(id(host, 'route-report-open')));

        // The box that tells of it is there before it has anything to tell.
        const regions = () => [...host.querySelectorAll('[role="status"]')];
        const before = regions();
        await write();
        const message = id(host, 'route-report-message') as HTMLTextAreaElement;
        message.value = 'Stein i stien';
        message.dispatchEvent(new Event('input', { bubbles: true }));
        message.focus();
        await nextTick();
        post.mockResolvedValueOnce({ status: 201 });
        await press(id(host, 'route-report-submit'));
        await vi.waitFor(() => expect(id(host, 'route-report-sent')).not.toBeNull());
        expect(before).toContain(id(host, 'route-report-sent')!.closest('[role="status"]'));
        await vi.waitFor(() => expect(document.activeElement).toBe(id(host, 'route-report-open')));
    });

    it('has a heading for each of its rows, so that one can go from one to the next', async () => {
        const host = await open();
        const headings = [...id(host, 'route-preview')!.querySelectorAll('h3')].map((one) => one.textContent);
        expect(headings.some((one) => one!.includes(nb['routes.preview.place']))).toBe(true);
        expect(headings).toContain(nb['routes.community.history']);
        expect(headings).toHaveLength(3);
    });

    it('shows the latest editor separately and reads older editions only on request, even as a guest', async () => {
        const host = await open(false, { revision: 4, author: 'author', editor: 'editor' });
        const history = '/api/routes/' + uuid(1) + '/history';
        const reads = () => server.asked.map(({ url }) => url).filter((url) => url.startsWith(history));
        const toggle = id(host, 'route-history-toggle')!;
        expect(text(host, 'route-author')).toContain('author');
        expect(toggle.textContent).toContain('editor');
        expect(reads()).toEqual([]);
        const entry = {
            revision: 4,
            editor: 'editor',
            published_at: '2026-12-19T12:00:00Z',
            changes: '<b>Parking</b>',
        };
        server.queue.push(reply({ more: true, revisions: [entry] }));
        await press(toggle);
        await vi.waitFor(() => expect(text(host, 'route-history')).toContain(entry.changes));
        expect(id(host, 'route-history')!.querySelector('b')).toBeNull();
        expect(reads()).toEqual([history]);
        server.queue.push(reply({ more: false, revisions: [{ ...entry, revision: 1, editor: null, changes: '' }] }));
        await press(id(host, 'route-history-more'));
        await vi.waitFor(() => expect(text(host, 'route-history')).toContain(nb['routes.community.anonymous']));
        expect(id(host, 'route-history-more')).toBeNull();
        await press(toggle);
        await press(toggle);
        expect(reads()).toEqual([history, history + '?before=4']);
    });

    it('refuses to mix edits from a newer publication into an older preview', async () => {
        const host = await open(true, { revision: 2 });
        server.queue.push(
            reply({
                more: false,
                revisions: [
                    { revision: 3, editor: 'other', published_at: '2026-12-19T12:00:00Z', changes: 'Newer text' },
                ],
            }),
        );
        await press(id(host, 'route-history-toggle'));
        await vi.waitFor(() => expect(text(host, 'route-history')).toContain(nb['routes.community.history_error']));
        expect(text(host, 'route-history')).not.toContain('Newer text');

        // Trying again keeps the button and the focus until there is something else to have it.
        const retry = id(host, 'route-history-more')!;
        const answer = held();
        retry.focus();
        await press(retry);
        expect([retry.textContent!.trim(), retry.getAttribute('aria-disabled')]).toEqual([nb['routes.retry'], 'true']);
        expect(document.activeElement).toBe(retry);
        answer(
            reply({
                more: false,
                revisions: [{ revision: 2, editor: null, published_at: '2026-12-19T12:00:00Z', changes: 'New bridge' }],
            }),
        );
        await vi.waitFor(() => expect(id(host, 'route-history-more')).toBeNull());
        await vi.waitFor(() => expect(focused()).toBe('route-version-0'));
    });

    it('marks what a walker wrote in another language than the page’s, and nothing where that is not known', async () => {
        const note = { category: 'info', observed_on: '2026-12-23', expires_on: null, lon: null, lat: null };
        server.reports = [
            { ...note, message: 'The bridge is gone', locale: 'en' },
            { ...note, message: 'Is på stien', locale: 'nb' },
            { ...note, message: 'Vått', locale: undefined },
        ];
        const host = await open(false, { locale: 'nn', changes: 'Ny bru' });
        const lang = (element: Element | null) => element!.getAttribute('lang');
        await vi.waitFor(() => expect(id(host, 'route-message-2')).not.toBeNull());
        expect([0, 1, 2].map((n) => lang(id(host, `route-message-${n}`)!.querySelector('p')))).toEqual([
            'en',
            null,
            null,
        ]);
        expect(lang(id(host, 'route-description'))).toBe('nn');
        expect(lang(id(host, 'route-place-open')!.querySelector('small'))).toBe('nn');
        const words = (said: string) =>
            [...id(host, 'route-preview')!.querySelectorAll('p, span')].filter(
                (one) => one.textContent!.trim() === said,
            );
        expect(words('Ta bussen').map(lang)).toEqual(['nn']);
        expect(words('Ny bru').map(lang)).toEqual(['nn']);
    });

    it('says what kind of place it is where the name does not', async () => {
        const place = { note: null, lat: 60.01, lon: 10.07 };
        const host = await open(false, {
            places: [
                { ...place, name: 'Nordre', kind: 'parking' },
                { ...place, name: null, kind: 'water', lat: 60.011 },
            ],
        });
        const rows = [...host.querySelectorAll('[data-testid="route-place-open"]')];
        expect(rows.map((one) => one.textContent!.trim())).toEqual(['Parkering: Nordre', nb['trip.story.water']]);
    });

    it('opens a place without a name from the list, with the same note and kind as the pin', async () => {
        const host = await open();
        expect(id(host, 'route-profile')).toBeNull();
        await press(id(host, 'route-places-toggle'));
        await press(id(host, 'route-place-open'));
        expect(text(host, 'route-place-dialog')).toContain('Parkering');
        expect(text(host, 'route-place-dialog')).toContain('Ved elva');
        expect(id(host, 'route-place-locate')?.getAttribute('aria-label')).toContain('Parkering');
        await press(id(host, 'route-place-zoom'));
        expect(id(host, 'route-place-dialog')?.hasAttribute('open')).toBeFalsy();
    });

    it('rejects a malformed or unordered profile before drawing it', () => {
        const check = (profile: unknown) => previewAnswer({ ...route, community: { ...route.community, profile } });
        expect(
            check([
                [0, -3],
                [500, 6],
            ]),
        ).toBe(true);
        expect(check([[0, 0]])).toBe(false);
        expect(
            check([
                [1, 1],
                [1, 2],
            ]),
        ).toBe(false);
        expect(
            check([
                [100, 3],
                [25, 4],
            ]),
        ).toBe(false);
        expect(
            check([
                [0, 1],
                [1, Infinity],
            ]),
        ).toBe(false);
        expect(check(Array.from({ length: 193 }, (_, i) => [i, 1]))).toBe(false);
    });

    it('reads height by distance across an unevenly sampled route and clears it on exit', async () => {
        const host = await open(false, {
            profile: [
                [0, 20],
                [160, 100],
                [640, 40],
            ],
        });
        const handle = id(host, 'route-profile-handle') as HTMLInputElement;
        expect(text(host, 'route-profile-readout')).toContain('100');
        vi.spyOn(handle, 'getBoundingClientRect').mockReturnValue(new DOMRect(5, 0, 200, 80));
        handle.dispatchEvent(new MouseEvent('pointermove', { clientX: 130 }));
        await nextTick();
        expect(text(host, 'route-profile-readout')).toContain('400 m');
        expect(text(host, 'route-profile-readout')).toContain('70 m');
        handle.dispatchEvent(new MouseEvent('pointerleave'));
        await nextTick();
        expect(text(host, 'route-profile-readout')).toContain('100');
    });

    it('opens a row in place and closes it again, and what is closed is out of reach', async () => {
        const host = await open(false, {
            places: [
                { name: 'Bandet', note: null, kind: 'viewpoint', lat: 60.01, lon: 10.07 },
                { name: null, note: 'Ved elva', kind: 'parking', lat: 60.01, lon: 10.07 },
            ],
        });
        const toggle = id(host, 'route-places-toggle')!;
        const body = host.querySelector<HTMLElement>('#' + CSS.escape(toggle.getAttribute('aria-controls')!))!;
        expect(toggle.textContent).toContain('2 steder langs ruta');
        expect(toggle.textContent).toContain('Bandet, Parkering');
        const now = () => [toggle.getAttribute('aria-expanded'), body.hasAttribute('inert')];
        expect(now()).toEqual(['false', true]);
        await press(toggle);
        await vi.waitFor(() => expect(now()).toEqual(['true', false]));
        await press(toggle);
        await vi.waitFor(() => expect(now()).toEqual(['false', true]));
    });

    it('says that nobody has written, and asks whether one has seen something', async () => {
        const quiet = await open();
        await vi.waitFor(() => expect(text(quiet, 'route-messages')).toContain(nb['routes.preview.no_messages']));
        expect(text(quiet, 'route-messages')).toContain(nb['routes.preview.ask']);
        expect(id(quiet, 'route-messages-toggle')).toBeNull();
    });

    it('tells of a hazard first in the closed row, though something newer was written', async () => {
        const report = { expires_on: null, lon: null, lat: null };
        server.reports = [
            { ...report, category: 'info', observed_on: '2026-12-24', message: 'Fint føre' },
            { ...report, category: 'danger', observed_on: '2026-12-23', message: 'Is' },
        ];
        const warned = await open();
        await vi.waitFor(() => expect(text(warned, 'route-messages-toggle')).toContain('(2)'));
        expect(text(warned, 'route-messages-toggle')).toContain(nb['routes.community.danger']);
        expect(text(warned, 'route-messages-toggle')).toContain('23. des. 2026');
    });

    it('does not say that nobody has written where the messages could not be had', async () => {
        const answers = fetch;
        vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
            url.includes('/reports?') ? new Response('', { status: 500 }) : answers(url, init),
        );
        const host = await open();
        await vi.waitFor(() => expect(text(host, 'route-messages')).toContain(nb['routes.community.loadError']));
        expect(text(host, 'route-messages')).not.toContain(nb['routes.preview.no_messages']);
    });
});
