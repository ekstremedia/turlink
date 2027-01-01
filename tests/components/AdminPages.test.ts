// The pages of `/admin` that show things, in jsdom: the dashboard's figures and graphs, the users table (its headers,
// filters, search and pages, and what each asks the server for), one account's page and the log. The server and the
// Inertia client are stood in for (`inertia-stub.ts`); what the server answers is `tests/admin_pages.rs`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { defineComponent, h, reactive } from 'vue';
import Actions from '../../resources/js/pages/admin/Actions.vue';
import Dashboard from '../../resources/js/pages/admin/Dashboard.vue';
import User from '../../resources/js/pages/admin/User.vue';
import Users from '../../resources/js/pages/admin/Users.vue';
import nb from '../../lang/nb.json';
import { inertia } from './inertia-stub';
import { easing, mountPage, nextTick } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const LANGUAGES = [{ code: 'nb', name: 'Norsk bokmål', href: '/admin' }];
const AUTH = { languages: LANGUAGES, auth: { user: { name: 'Mari', username: 'mari', email: 'mari@example.com' } } };

beforeEach(() => {
    inertia.reset();
    // jsdom has the dialog element but not its modal behaviour: the two methods the component calls.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});
afterEach(() => vi.useRealTimers());

/** An element's words, with any run of white space (the no-break space of a thousand too) as one space. */
const text = (element: Element | null) => element!.textContent!.replace(/\s+/g, ' ').trim();
const written = (value: number) => new Intl.NumberFormat('nb').format(value).replace(/\s/g, ' ');
const all = (host: HTMLElement, selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];

const OLA = {
    id: 7,
    name: 'Ola Eksempel',
    username: 'ola',
    email: 'ola@example.com',
    created_at: '2026-10-25T23:30:00Z',
    last_seen_at: null as string | null,
    trips: 1234,
    status: 'banned',
};

interface Filters {
    q: string;
    filter: string;
    sort: string;
    dir: string;
}

const NEWEST: Filters = { q: '', filter: 'all', sort: 'created', dir: 'desc' };

async function usersPage(filters: Partial<Filters> = {}, more: Record<string, unknown> = {}) {
    const host = mountPage(Users, {
        ...AUTH,
        rows: [OLA],
        total: 60,
        page: 2,
        pages: 3,
        filters: { ...NEWEST, ...filters },
        ...more,
    });
    await nextTick();
    return host;
}

const sortButton = (host: HTMLElement, key: string) => host.querySelector<HTMLButtonElement>(`[data-sort="${key}"]`)!;

describe('the users table', () => {
    it('shows each account, with a link to its page and its dates in Norwegian time', async () => {
        const host = await usersPage();

        expect(text(host.querySelector<HTMLInputElement>('input[type="search"]')!.labels![0]!)).toBe(
            nb['admin.users.search'],
        );
        const cells = all(host, 'tbody [role="cell"]:not([data-select])');
        expect(cells.map((cell) => cell.dataset.label)).toEqual([
            nb['account.field.name'],
            nb['account.field.username'],
            nb['account.field.email'],
            nb['admin.users.created'],
            nb['admin.users.last_seen'],
            nb['admin.users.trips'],
            nb['admin.users.status'],
            nb['admin.user.actions'],
        ]);
        expect(cells[0]!.querySelector('a')!.getAttribute('href')).toBe('/admin/brukere/7');
        expect(text(cells[1]!)).toBe('@ola');
        // 23:30 UTC on the 25th is the 26th in Norway.
        expect(text(cells[3]!)).toContain('26.');
        expect(text(cells[4]!)).toBe(nb['admin.users.never']);
        expect(text(cells[5]!)).toBe(written(1234));
        expect(text(cells[6]!)).toBe(nb['admin.status.banned']);
        expect(text(host.querySelector('[role="status"]'))).toBe('Totalt: 60 · Side 2 av 3');
    });

    it('marks the column the list is ordered by, and only that one', async () => {
        const host = await usersPage({ sort: 'name', dir: 'asc' });

        const headers = all(host, '[role="columnheader"]:not([data-select])');
        expect(headers.map((header) => header.getAttribute('aria-sort'))).toEqual([
            'ascending',
            null,
            null,
            null,
            null,
            null,
            null,
            null,
        ]);
        // Every column but the menus'.
        expect(headers.map((header) => header.querySelector('button')?.dataset.sort)).toEqual([
            'name',
            'username',
            'email',
            'created',
            'last_seen',
            'trips',
            'status',
            undefined,
        ]);
    });

    it.each([
        // A new column starts in its own direction; the current one turns around. Defaults stay out of the address.
        [NEWEST, 'name', '/admin/brukere?sort=name'],
        [NEWEST, 'created', '/admin/brukere?dir=asc'],
        [{ ...NEWEST, sort: 'name', dir: 'asc' }, 'name', '/admin/brukere?sort=name&dir=desc'],
        [{ ...NEWEST, sort: 'name', dir: 'desc' }, 'name', '/admin/brukere?sort=name'],
        [{ ...NEWEST, sort: 'name', dir: 'desc' }, 'created', '/admin/brukere'],
        [{ ...NEWEST, q: 'ola', filter: 'new' }, 'email', '/admin/brukere?q=ola&filter=new&sort=email'],
        [NEWEST, 'trips', '/admin/brukere?sort=trips'],
        [{ ...NEWEST, sort: 'trips' }, 'trips', '/admin/brukere?sort=trips&dir=asc'],
        [NEWEST, 'last_seen', '/admin/brukere?sort=last_seen'],
        [NEWEST, 'status', '/admin/brukere?sort=status'],
    ])('orders from %o by %s at %s, from the first page', async (filters, key, address) => {
        const host = await usersPage(filters);

        sortButton(host, key).click();

        expect(inertia.visits.map((visit) => visit.url)).toEqual([address]);
        expect(inertia.visits[0]!.options!.only).toEqual(['rows', 'total', 'page', 'pages', 'filters', 'languages']);
    });

    it('filters from the first page and marks the filter in use', async () => {
        const host = await usersPage({ filter: 'banned', q: 'ola' });
        const pressed = all(host, '[data-filter]').map((button) => button.getAttribute('aria-pressed'));
        expect(pressed).toEqual(['false', 'false', 'false', 'true', 'false']);

        host.querySelector<HTMLButtonElement>('[data-filter="active"]')!.click();
        host.querySelector<HTMLButtonElement>('[data-filter="all"]')!.click();

        expect(inertia.visits.map((visit) => visit.url)).toEqual([
            '/admin/brukere?q=ola&filter=active',
            '/admin/brukere?q=ola',
        ]);
    });

    it('sends a search when the typing rests, in place of the address it had', async () => {
        vi.useFakeTimers();
        const host = await usersPage({ filter: 'new' });
        const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;

        for (const typed of ['o', 'ol', 'ola & co ']) {
            input.value = typed;
            input.dispatchEvent(new Event('input'));
            vi.advanceTimersByTime(299);
        }
        expect(inertia.visits).toHaveLength(0);
        vi.advanceTimersByTime(1);

        expect(inertia.visits.map((visit) => visit.url)).toEqual(['/admin/brukere?q=ola+%26+co&filter=new']);
        expect(inertia.visits[0]!.options!.replace).toBe(true);
    });

    it('sends it at once on Enter, and never twice', async () => {
        vi.useFakeTimers();
        const host = await usersPage();
        const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;

        input.value = 'kari';
        input.dispatchEvent(new Event('input'));
        host.querySelector('form')!.dispatchEvent(new Event('submit'));
        vi.advanceTimersByTime(1000);

        expect(inertia.visits.map((visit) => visit.url)).toEqual(['/admin/brukere?q=kari']);
    });

    it.each([
        ['a row', 'tbody a'],
        ['a page', '.admin-pager a'],
    ])('drops a search still waiting when %s is followed', async (_, link) => {
        vi.useFakeTimers();
        const host = await usersPage();
        const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;

        input.value = 'kari';
        input.dispatchEvent(new Event('input'));
        host.querySelector<HTMLAnchorElement>(link)!.click();
        vi.advanceTimersByTime(1000);

        // The visit the link started is not replaced by a search a moment later.
        expect(inertia.visits).toHaveLength(0);
    });

    it('builds a second choice on the first, before the server has answered it', async () => {
        const host = await usersPage({ q: 'ola' });

        host.querySelector<HTMLButtonElement>('[data-filter="banned"]')!.click();
        sortButton(host, 'name').click();
        sortButton(host, 'name').click();
        await nextTick();

        expect(inertia.visits.map((visit) => visit.url)).toEqual([
            '/admin/brukere?q=ola&filter=banned',
            '/admin/brukere?q=ola&filter=banned&sort=name',
            '/admin/brukere?q=ola&filter=banned&sort=name&dir=desc',
        ]);
        // The pages too are of the list last asked for.
        expect(host.querySelector('.admin-pager a[rel="next"]')!.getAttribute('href')).toBe(
            '/admin/brukere?q=ola&filter=banned&sort=name&dir=desc&page=3',
        );
    });

    it('never overwrites what is being typed, and takes the address when it changes by itself', async () => {
        vi.useFakeTimers();
        const shown = reactive({ ...AUTH, rows: [OLA], total: 1, page: 1, pages: 1, filters: { ...NEWEST } });
        const host = mountPage(defineComponent(() => () => h(Users as never, shown)));
        const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
        const type = (text: string) => {
            input.value = text;
            input.dispatchEvent(new Event('input'));
        };
        const answer = async (q: string) => {
            shown.filters = { ...NEWEST, q };
            await nextTick();
        };

        type('ol');
        vi.advanceTimersByTime(300);
        type('ola ');
        // The answer to the first search arrives while the next is being typed.
        await answer('ol');
        expect(input.value).toBe('ola ');
        vi.advanceTimersByTime(300);
        expect(inertia.visits.map((visit) => visit.url)).toEqual(['/admin/brukere?q=ol', '/admin/brukere?q=ola']);
        await answer('ola');
        expect(input.value).toBe('ola ');

        // Back: the address has another search, which the field takes, and nothing typed before is sent over it.
        type('olav');
        await answer('');
        expect(input.value).toBe('');
        vi.advanceTimersByTime(1000);
        expect(inertia.visits).toHaveLength(2);
    });

    it('links to the pages before and after, keeping what is chosen', async () => {
        const host = await usersPage({ q: 'ola', sort: 'name', dir: 'asc' });

        const links = all(host, '.admin-pager a').map((link) => link.getAttribute('href'));
        expect(links).toEqual(['/admin/brukere?q=ola&sort=name', '/admin/brukere?q=ola&sort=name&page=3']);
        expect(text(host.querySelector('.admin-pager span'))).toBe('Side 2 av 3');
    });

    it('says so when nothing matches, and has no pages of nothing', async () => {
        const host = await usersPage({ q: 'ingen' }, { rows: [], total: 0, page: 1, pages: 1 });

        expect(host.textContent).toContain(nb['admin.users.empty']);
        expect(host.querySelector('.admin-pager')).toBeNull();
        expect(host.querySelectorAll('tbody tr')).toHaveLength(0);
    });
});

describe('selecting accounts in the users table', () => {
    const KARI = { ...OLA, id: 8, name: 'Kari Eksempel', username: 'kari', status: 'open' };
    const MARI = { ...OLA, id: 1, name: 'Mari Admin', username: 'mari', status: 'admin' };
    const three = () => usersPage({}, { rows: [OLA, MARI, KARI], total: 3, page: 1, pages: 1 });

    const boxes = (host: HTMLElement) => all(host, 'tbody [data-select] input') as HTMLInputElement[];
    const header = (host: HTMLElement) => host.querySelector<HTMLInputElement>('thead [data-select] input')!;
    const press = async (element: HTMLElement) => {
        element.click();
        await nextTick();
    };
    const remove = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-action="delete-selected"]');

    it('says whom and how many it deletes until its dialog has gone, also when they are no longer selected', async () => {
        const host = await three();
        await press(boxes(host)[0]!);
        await press(boxes(host)[2]!);
        await press(remove(host)!);
        const dialog = host.querySelector('dialog[open]')!;
        expect(text(dialog.querySelector('h2'))).toBe('Slett valgte (2)');
        await press(boxes(host)[0]!);
        await press(boxes(host)[2]!);
        expect(remove(host)).toBeNull();
        expect(text(dialog.querySelector('h2'))).toBe('Slett valgte (2)');
        expect(text(dialog.querySelector('.admin-whom'))).toBe('@ola, @kari');
    });

    it('ticks one, some or all, and never a protected account', async () => {
        const host = await three();
        expect(boxes(host).map((box) => [box.getAttribute('aria-label'), box.disabled])).toEqual([
            ['Velg @ola', false],
            ['Velg @mari', true],
            ['Velg @kari', false],
        ]);
        expect(remove(host)).toBeNull();

        await press(boxes(host)[0]!);
        expect([header(host).checked, header(host).indeterminate]).toEqual([false, true]);
        expect(text(host.querySelector('[role="status"]'))).toBe('Totalt: 3 · 1 valgt');
        expect(text(remove(host))).toBe('Slett valgte (1)');

        await press(header(host));
        expect(boxes(host).map((box) => box.checked)).toEqual([true, false, true]);
        expect([header(host).checked, header(host).indeterminate]).toEqual([true, false]);
        expect(text(remove(host))).toBe('Slett valgte (2)');

        await press(boxes(host)[2]!);
        expect(boxes(host).map((box) => box.checked)).toEqual([true, false, false]);
        const clear = host.querySelector<HTMLElement>('[data-action="clear"]')!;
        clear.focus();
        await press(clear);
        expect(boxes(host).some((box) => box.checked)).toBe(false);
        // The button goes with what was ticked.
        expect(document.activeElement).toBe(header(host));
        expect(remove(host)).toBeNull();

        await press(header(host));
        await press(header(host));
        expect(boxes(host).some((box) => box.checked)).toBe(false);
    });

    it('names who is deleted, sends them with the number typed, and says when it was wrong', async () => {
        const host = await three();
        await press(header(host));
        await press(remove(host)!);
        const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!;
        expect(dialog.textContent).toContain('@ola, @kari');
        expect(dialog.textContent).toContain('Skriv inn 2 for å bekrefte.');
        expect(inertia.visits).toHaveLength(0);
        const count = dialog.querySelector<HTMLInputElement>('input[name="count"]')!;
        const send = (typed: string) => {
            count.value = typed;
            count.dispatchEvent(new Event('input', { bubbles: true }));
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        };

        send('3');
        expect(inertia.visits[0]).toMatchObject({
            method: 'delete',
            url: '/admin/users',
            data: { ids: [7, 8], count: '3' },
        });
        inertia.visits[0]!.refuse({ count: 'admin.users.count_mismatch' });
        await nextTick();
        await nextTick();
        expect(dialog.querySelector('.field-error')!.textContent).toBe(nb['admin.users.count_mismatch']);

        send('2');
        expect(inertia.visits[1]!.data).toEqual({ ids: [7, 8], count: '2' });
        inertia.visits[1]!.accept();
        await nextTick();
        await nextTick();
        expect(host.querySelector('dialog[open]')).toBeNull();
    });

    it('requires a new confirmation when the next selection has the same count as a successful deletion', async () => {
        const host = await three();
        await press(boxes(host)[0]!);
        await press(remove(host)!);
        const count = () => host.querySelector<HTMLInputElement>('dialog[open] input[name="count"]')!;
        count().value = '1';
        count().dispatchEvent(new Event('input', { bubbles: true }));
        count().form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        expect(inertia.visits[0]!.data).toEqual({ ids: [7], count: '1' });
        inertia.visits[0]!.accept();
        await nextTick();
        await press(boxes(host)[0]!);
        await press(boxes(host)[2]!);
        await press(remove(host)!);
        expect(count().value).toBe('');
    });

    it('forgets an account that leaves the list, and keeps one that only moves', async () => {
        const shown = reactive({
            ...AUTH,
            rows: [OLA, KARI],
            total: 2,
            page: 1,
            pages: 1,
            filters: { ...NEWEST },
        });
        const host = mountPage(defineComponent(() => () => h(Users as never, shown)));
        await nextTick();
        await press(header(host));

        shown.rows = [KARI, OLA];
        await nextTick();
        expect(boxes(host).map((box) => box.checked)).toEqual([true, true]);
        shown.rows = [KARI];
        await nextTick();
        await nextTick();
        expect(text(remove(host))).toBe('Slett valgte (1)');
    });

    it('has no checkboxes in the log', () => {
        const host = mountPage(Actions, { ...AUTH, rows: [], total: 0, page: 1, pages: 1 });

        expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    });
});

describe('the menu of a row in the users table', () => {
    const KARI = { ...OLA, id: 8, name: 'Kari Eksempel', username: 'kari', status: 'open' };
    const cogs = (host: HTMLElement) => all(host, '[data-action="menu"]');
    const entries = (host: HTMLElement) => all(host, '.admin-menu li > *');
    const open = async (host: HTMLElement, row: number) => {
        cogs(host)[row]!.click();
        await nextTick();
        await nextTick();
    };

    it('offers what the account can have done to it now', async () => {
        const mari = { ...OLA, id: 1, username: 'mari', status: 'admin' };
        const host = await usersPage({}, { rows: [OLA, KARI, mari] });
        expect(cogs(host).map((cog) => cog.getAttribute('aria-label'))).toEqual([
            'Valg for @ola',
            'Valg for @kari',
            'Valg for @mari',
        ]);
        expect(entries(host)).toHaveLength(0);

        const offered: (string | undefined)[][] = [];
        for (const row of [0, 1, 2]) {
            await open(host, row);
            expect(cogs(host)[row]!.getAttribute('aria-expanded')).toBe('true');
            expect(entries(host)[0]!.getAttribute('href')).toBe(`/admin/brukere/${[7, 8, 1][row]}`);
            offered.push(entries(host).map((entry) => entry.dataset.action));
            await open(host, row);
        }
        expect(offered).toEqual([
            [undefined, 'password', 'sign-out', 'unban', 'delete'],
            [undefined, 'password', 'sign-out', 'ban', 'delete'],
            [undefined],
        ]);
    });

    it('fades on its way out, out of reach, and is there again when it is wanted meanwhile', async () => {
        const { end, stop } = easing();
        try {
            const host = await usersPage({}, { rows: [KARI] });
            await open(host, 0);
            const list = host.querySelector('.admin-menu ul')!;
            await open(host, 0);
            expect([list.isConnected, list.hasAttribute('inert')]).toEqual([true, true]);
            await open(host, 0);
            expect(list.hasAttribute('inert')).toBe(false);
            await open(host, 0);
            await end();
            expect(entries(host)).toHaveLength(0);
        } finally {
            stop();
        }
    });

    it('keeps separate ban notes for each account even when the table shares one dialog', async () => {
        const host = await usersPage({}, { rows: [{ ...OLA, status: 'open' }, KARI] });
        const ban = async (row: number) => {
            await open(host, row);
            host.querySelector<HTMLElement>('.admin-menu [data-action="ban"]')!.click();
            await nextTick();
            return host.querySelector<HTMLTextAreaElement>('dialog[open] textarea')!;
        };
        for (const row of [0, 1]) {
            const note = await ban(row);
            expect(note.value).toBe('');
            note.value = 'Note ' + row;
            note.dispatchEvent(new Event('input'));
            note.closest('dialog')!.close();
            await nextTick();
        }
        expect((await ban(0)).value).toBe('Note 0');
    });

    it('starts the action on its own row and gives the focus back to the cog', async () => {
        const host = await usersPage({}, { rows: [OLA, KARI] });
        document.body.append(host);
        await open(host, 1);
        host.querySelector<HTMLElement>('.admin-menu [data-action="delete"]')!.click();
        await nextTick();
        expect(entries(host)).toHaveLength(0);
        expect(host.querySelector('dialog[open]')!.textContent).toContain(
            'Skriv inn brukernavnet kari for å bekrefte.',
        );
        expect(inertia.visits).toHaveLength(0);
        host.querySelector<HTMLElement>('dialog[open] .btn.outline')!.click();
        await nextTick();

        await open(host, 0);
        host.querySelector<HTMLElement>('.admin-menu [data-action="unban"]')!.click();
        await nextTick();
        expect(inertia.visits.map((visit) => [visit.method, visit.url])).toEqual([['delete', '/admin/users/7/ban']]);
        expect(document.activeElement).toBe(cogs(host)[0]);
    });

    it('closes on Escape and on a press elsewhere', async () => {
        const host = await usersPage({}, { rows: [OLA, KARI] });
        document.body.append(host);

        await open(host, 0);
        entries(host)[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await nextTick();
        expect(entries(host)).toHaveLength(0);
        expect(document.activeElement).toBe(cogs(host)[0]);

        await open(host, 0);
        host.querySelector('h1')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        await nextTick();
        expect(entries(host)).toHaveLength(0);
    });
});

const series = (from: string, length: number) => ({
    from,
    accounts: Array.from({ length }, (_, index) => (index === length - 1 ? 3 : 0)),
    trips: Array.from({ length }, (_, index) => index % 5),
    km: Array.from({ length }, () => 0.1),
});

async function dashboard() {
    const host = mountPage(Dashboard, {
        ...AUTH,
        figures: { accounts: 1500, new: 4, active: 12, banned: 1 },
        daily: series('2026-09-28', 30),
        monthly: series('2025-11-01', 12),
        counted_at: '2026-10-27T12:00:00.000Z',
        settings: { registration_open: true },
    });
    await nextTick();
    return host;
}

const graph = (host: HTMLElement, title: string) =>
    all(host, '[role="slider"]').find((slider) => slider.getAttribute('aria-label') === title)!;
const press = async (element: HTMLElement, key: string) => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, cancelable: true }));
    await nextTick();
};

describe('the dashboard', () => {
    it('shows four figures that open the list they count', async () => {
        const host = await dashboard();

        const figures = all(host, '[data-figure]').map((link) => [
            link.getAttribute('href'),
            text(link.querySelector('strong')),
        ]);
        expect(figures).toEqual([
            ['/admin/brukere', written(1500)],
            ['/admin/brukere?filter=new', '4'],
            ['/admin/brukere?filter=active', '12'],
            ['/admin/brukere?filter=banned', '1'],
        ]);
        // 12:00 UTC is 13:00 in Norway in winter.
        expect(host.textContent).toContain('13:00');
    });

    it('draws thirty days, and twelve months when asked, with the total of each', async () => {
        const host = await dashboard();
        const rows = () => host.querySelector('.admin-graph tbody')!.querySelectorAll('tr').length;
        const totals = () => all(host, '.admin-graph .case-note').map(text);
        expect(all(host, '[role="slider"]').map((slider) => slider.getAttribute('aria-label'))).toEqual([
            nb['admin.graph.accounts'],
            nb['admin.graph.trips'],
            nb['admin.graph.distance'],
        ]);
        expect(rows()).toBe(30);
        expect(totals()).toEqual(['3 til sammen', '60 til sammen', '3 til sammen']);

        all(host, '.admin-choices button')[1]!.click();
        await nextTick();

        expect(rows()).toBe(12);
        expect(all(host, '.admin-choices button').map((button) => button.getAttribute('aria-pressed'))).toEqual([
            'false',
            'true',
        ]);
        expect(totals()).toEqual(['3 til sammen', '21 til sammen', '1,2 til sammen']);
        expect(text(host.querySelector('.admin-graph tbody th'))).toBe('november 2025');
    });

    it('reads one day at a time with the keyboard, today first', async () => {
        const host = await dashboard();
        const accounts = graph(host, nb['admin.graph.accounts']);
        const reading = () => accounts.getAttribute('aria-valuetext');

        expect(accounts.tabIndex).toBe(0);
        expect([accounts.getAttribute('aria-valuenow'), accounts.getAttribute('aria-valuemax')]).toEqual(['30', '30']);
        expect(reading()).toBe('27. oktober 2026: 3');
        await press(accounts, 'ArrowLeft');
        expect(reading()).toBe('26. oktober 2026: 0');
        expect(accounts.querySelector('.graph-tip')!.textContent).toBe(reading());
        await press(accounts, 'Home');
        expect(reading()).toBe('28. september 2026: 0');
        // The ends stop.
        await press(accounts, 'ArrowLeft');
        expect(accounts.getAttribute('aria-valuenow')).toBe('1');
        await press(accounts, 'End');
        await press(accounts, 'ArrowRight');
        expect(accounts.getAttribute('aria-valuenow')).toBe('30');
        // Away on Escape (WCAG 1.4.13), and back with the next key.
        await press(accounts, 'Escape');
        expect(accounts.querySelector('.graph-tip')).toBeNull();
        await press(accounts, 'ArrowLeft');
        expect(accounts.querySelector('.graph-tip')!.textContent).toBe(reading());
    });

    it('reads the newest month after a switch from a late day, and the newest day after switching back', async () => {
        const host = await dashboard();
        const accounts = graph(host, nb['admin.graph.accounts']);
        const [days, months] = all(host, '.admin-choices button');
        const reading = () => [
            accounts.getAttribute('aria-valuenow'),
            accounts.getAttribute('aria-valuemax'),
            accounts.getAttribute('aria-valuetext'),
        ];

        await press(accounts, 'ArrowLeft');
        months!.click();
        await nextTick();
        expect(reading()).toEqual(['12', '12', 'oktober 2026: 3']);
        expect(accounts.querySelector('.graph-tip')).toBeNull();

        await press(accounts, 'Home');
        days!.click();
        await nextTick();
        expect(reading()).toEqual(['30', '30', '27. oktober 2026: 3']);
    });

    it('has a bar for every value above zero, on an axis from zero with whole halves', async () => {
        const host = await dashboard();
        const accounts = graph(host, nb['admin.graph.accounts']);

        const bars = [...accounts.querySelectorAll('path')].map((path) => path.getAttribute('d'));
        expect(bars).toHaveLength(30);
        expect(bars.filter(Boolean)).toHaveLength(1);
        const axis = [...accounts.querySelectorAll('g text')].map((label) => label.textContent);
        expect(axis).toEqual(['4', '2', '0']);
        // Today's date ends at the edge of the plot: centred on the last bar, half of it was outside the card.
        const dates = [...accounts.querySelectorAll('svg > text')];
        expect(dates.map((date) => date.getAttribute('text-anchor')).at(-1)).toBe('end');
        expect(dates.at(-1)!.getAttribute('x')).toBe('600');
    });

    it('gives the same numbers as a table', async () => {
        const host = await dashboard();

        const table = host.querySelector('.admin-graph details')!;
        expect(text(table.querySelector('summary'))).toBe(nb['admin.graph.table']);
        const last = [...table.querySelectorAll('tbody tr')].at(-1)!;
        expect([text(last.querySelector('th')), text(last.querySelector('td'))]).toEqual(['27. oktober 2026', '3']);
    });
});

describe("an account's page", () => {
    it('shows who it is, what it has and where it is signed in', async () => {
        inertia.page.url = '/admin/brukere/7';
        const host = mountPage(User, {
            ...AUTH,
            account: { ...OLA, status: 'open', last_seen_at: '2026-10-27T12:00:00Z' },
            counts: { friends: 2, passkeys: 1, sign_ins: 51 },
            sign_ins: [{ name: null, created_at: '2026-10-01T10:00:00Z', last_used_at: null }],
        });
        await nextTick();

        const detail = (key: string) => text(host.querySelector(`[data-detail="${key}"] dd`));
        expect(text(host.querySelector('h1'))).toBe('Ola Eksempel');
        expect([detail('username'), detail('status'), detail('friends'), detail('sign_ins')]).toEqual([
            '@ola',
            nb['admin.status.open'],
            '2',
            '51',
        ]);
        expect(detail('last_seen')).toContain('13:00');
        expect(host.textContent).toContain(nb['admin.user.unnamed']);
        expect(host.textContent).toContain('Bare de 1 sist brukte vises.');
        const nav = host.querySelector('.admin-nav [aria-current="page"]')!;
        expect(nav.getAttribute('href')).toBe('/admin/brukere');
    });
});

describe('the log', () => {
    it('names the accounts and fields, and a deleted one by its number', async () => {
        const entry = { id: 1, created_at: '2026-10-27T12:00:00Z', admin_id: 1, admin: 'mari', user_id: 7 };
        const host = mountPage(Actions, {
            ...AUTH,
            rows: [
                { ...entry, id: 2, action: 'delete', account: null, fields: [] },
                {
                    ...entry,
                    action: 'update',
                    account: 'ola',
                    fields: ['email', 'name', 'accept_friend_requests', 'share_gpx'],
                },
            ],
            total: 2,
            page: 1,
            pages: 1,
        });
        await nextTick();

        const rows = all(host, 'tbody [role="row"]').map((row) =>
            [...row.querySelectorAll('[role="cell"]')].slice(1).map(text),
        );
        expect(rows).toEqual([
            ['@mari', nb['admin.action.delete'], 'Slettet konto (#7)', ''],
            [
                '@mari',
                nb['admin.action.update'],
                '@ola',
                `${nb['account.field.email']}, ${nb['account.field.name']}, Venneforespørsler, GPX-nedlasting`,
            ],
        ]);
        expect(host.querySelector('tbody a')!.getAttribute('href')).toBe('/admin/brukere/7');
        expect(host.querySelector('[aria-sort], [data-sort]')).toBeNull();
    });
});
