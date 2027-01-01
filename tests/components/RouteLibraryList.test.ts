// The two account collections share one dialog. All records here are local summaries.
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { nextTick } from 'vue';
import nb from '../../lang/nb.json';
import type { RouteApi } from '../../resources/js/record/api';
import RouteLibrary from '../../resources/js/route-library/RouteLibrary.vue';
import { mountPage } from './mount';

const api = vi.hoisted(() => vi.fn<RouteApi['routes']>());
const socket = vi.hoisted(() => ({ hint: undefined as undefined | (() => Promise<void>), stop: vi.fn() }));
vi.mock('../../resources/js/record/updates', () => ({
    listen: (_api: unknown, _current: unknown, reconcile: (fresh: () => boolean) => Promise<void>) => {
        socket.hint = () => reconcile(() => true);
        return socket.stop;
    },
}));
vi.mock('../../resources/js/community', () => ({ loadCommunityTexts: async (i: unknown) => i }));
vi.mock('../../resources/js/route-library/account', () => ({
    libraryAccount: async () => ({ id: 4, api: { routes: api }, current: () => true }),
}));

const row = { title: 'Forest loop', id: 'forest', revision: 3, updated_at: '2026-11-27T12:00:00Z' };
const pending = {
    ...row,
    status: 'pending',
    published: false,
    reason: null,
    distance_m: 3500,
    preview: [
        [10, 60],
        [10.01, 60.01],
        [10.02, 60],
    ],
};
const lake = { ...pending, id: 'lake', title: 'Lake', status: 'accepted', published: true };
const button = (host: Element, id: string) => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;

beforeEach(() => {
    api.mockReset();
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
    };
});

it('keeps the library heading while switching collections and labels each route with its own date and status', async () => {
    api.mockResolvedValueOnce({ status: 200, body: { plans: [{ ...row, distance_m: 3500 }] } });
    const host = mountPage(RouteLibrary, { request: 'library', tilesUrl: '/tiles' });
    const active = () => host.querySelector('[aria-pressed="true"]')?.textContent?.trim();
    await vi.waitFor(() => expect(active()).toBe(nb['community.editor.plans']));
    expect(host.querySelector('h2')?.textContent).toBe(nb['gpx.picture.library']);
    expect(host.querySelector<HTMLTimeElement>('[data-testid="open-plan"] time')?.dateTime).toBe(row.updated_at);
    api.mockResolvedValueOnce({
        status: 200,
        body: {
            open: true,
            terms: 'v1',
            routes: [pending, lake],
        },
    });
    host.querySelector<HTMLButtonElement>('[aria-pressed="false"]')!.click();
    await vi.waitFor(() => expect(active()).toBe(nb['community.editor.submissions']));
    expect(host.querySelector('h2')?.textContent).toBe(nb['gpx.picture.library']);
    const [first, second] = host.querySelectorAll('article');
    expect(first?.getAttribute('aria-label')).toBe(row.title);
    expect(first?.querySelector('time')?.dateTime).toBe(row.updated_at);
    expect(first?.querySelector('.plan-status')?.textContent?.trim()).toBe(nb['community.editor.status.pending']);
    expect(first?.querySelector('a')).toBeNull();
    expect(first?.querySelector('[data-testid="suggestion-trace"] path')?.getAttribute('d')).toMatch(/^M.+L.+L/);
    expect(first?.textContent).toContain('3,50\u00a0km');
    expect(second?.querySelector('.plan-status')?.textContent?.trim()).toBe(nb['community.editor.status.accepted']);
    expect(second?.querySelector('a')?.getAttribute('href')).toBe('/kart/?r=lake');
    expect(api).toHaveBeenCalledTimes(2);
});

it('keeps deletion separate from editing and confirms only the selected submission', async () => {
    const removed = { ...pending, title: 'Meadow', id: 'meadow', status: 'removed' };
    const inbox = { open: true, terms: 'v1', routes: [pending, removed] };
    api.mockResolvedValueOnce({ status: 200, body: inbox });
    const host = mountPage(RouteLibrary, { request: 'submissions', tilesUrl: '/tiles' });
    await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(2));
    const [first, second] = host.querySelectorAll('article');
    expect(first!.textContent).toContain(nb['community.editor.edit']);
    expect(first!.textContent).not.toContain(nb['community.editor.withdraw']);
    expect(second!.textContent).not.toContain(nb['community.editor.edit']);
    const actions = button(first!, 'suggestion-actions');
    actions.click();
    await nextTick();
    expect(actions.getAttribute('aria-expanded')).toBe('true');
    expect(first!.textContent).toContain(nb['community.editor.withdraw']);
    actions.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();
    expect(actions.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(actions);
    actions.click();
    await nextTick();
    first!.querySelector('h3')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await nextTick();
    expect(actions.getAttribute('aria-expanded')).toBe('false');
    expect(first!.textContent).not.toContain(nb['community.editor.delete']);
    button(second!, 'suggestion-actions').click();
    await nextTick();
    expect(second!.textContent).not.toContain(nb['community.editor.withdraw']);
    Array.from(second!.querySelectorAll('button'))
        .find((b) => b.textContent?.trim() === nb['community.editor.delete'])!
        .click();
    await nextTick();
    expect(host.textContent).toContain(nb['community.editor.delete_public']);
    expect(host.textContent).toContain('Meadow');
    expect(api).toHaveBeenCalledOnce();
    api.mockResolvedValueOnce({ status: 204 }).mockResolvedValueOnce({
        status: 200,
        body: { ...inbox, routes: [pending] },
    });
    host.querySelector<HTMLButtonElement>('form button.primary')!.click();
    await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(1));
    expect(api).toHaveBeenNthCalledWith(2, 'DELETE', 'contributed-routes/meadow', { revision: 3 });
    expect(host.textContent).toContain(row.title);
});

it('counts the live edition and the latest decision, and filters and pages without more requests', async () => {
    const rejected = { ...lake, id: 'brook', title: 'Brook', status: 'rejected', reason: 'Bridge closed' };
    const routes = [pending, lake, rejected, { ...pending, id: 'river', title: 'River' }];
    api.mockResolvedValueOnce({ status: 200, body: { open: true, terms: 'v1', routes } });
    const host = mountPage(RouteLibrary, { request: 'submissions', tilesUrl: '/tiles' });
    const filter = (name: string) => button(host, 'suggestion-filter-' + name);
    const titles = () => Array.from(host.querySelectorAll('article'), (a) => a.getAttribute('aria-label'));
    await vi.waitFor(() => expect(filter('all')?.textContent).toContain('4'));
    expect(filter('pending').textContent).toContain('2');
    expect(filter('published').textContent).toContain('2');
    expect(filter('other').textContent).toContain('1');
    expect(titles()).toEqual([pending.title, lake.title, rejected.title]);
    button(host, 'suggestion-older').click();
    await nextTick();
    expect(titles()).toEqual(['River']);
    button(host, 'suggestion-newer').click();
    await nextTick();
    expect(titles()[0]).toBe(pending.title);
    filter('other').click();
    await nextTick();
    expect(titles()).toEqual([rejected.title]);
    expect(host.textContent).toContain(rejected.reason);
    expect(host.textContent).toContain(nb['community.editor.live']);
    filter('published').click();
    await nextTick();
    expect(titles()).toEqual([lake.title, rejected.title]);
    expect(filter('published').getAttribute('aria-pressed')).toBe('true');
    filter('pending').click();
    await nextTick();
    expect(titles()).toEqual([pending.title, 'River']);
    expect(api).toHaveBeenCalledOnce();
});

it('shows a decision in the open list, and leaves a filter that has nothing more', async () => {
    const inbox = (routes: object[]) => ({ status: 200, body: { open: true, terms: 'v1', routes } });
    api.mockResolvedValueOnce(inbox([pending, lake]));
    const host = mountPage(RouteLibrary, { request: 'submissions', tilesUrl: '/tiles' });
    await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(2));
    await vi.waitFor(() => expect(socket.hint).toBeDefined());
    button(host, 'suggestion-filter-pending').click();
    await nextTick();
    expect(host.querySelectorAll('article')).toHaveLength(1);
    api.mockResolvedValueOnce(inbox([{ ...pending, status: 'accepted', published: true }, lake]));
    await socket.hint!();
    await nextTick();
    const [first] = host.querySelectorAll('article');
    expect(host.querySelectorAll('article')).toHaveLength(2);
    expect(first!.querySelector('.plan-status')?.textContent?.trim()).toBe(nb['community.editor.status.accepted']);
    // An answer that failed leaves the list alone.
    api.mockResolvedValueOnce({ status: 500 });
    await socket.hint!();
    await nextTick();
    expect(host.querySelectorAll('article')).toHaveLength(2);
});

it('says how many of the private routes a search found, and tells no match from no routes', async () => {
    const plan = { ...row, distance_m: 3500 };
    api.mockResolvedValueOnce({ status: 200, body: { plans: [plan, { ...plan, id: 'lake', title: 'Lake' }] } });
    const host = mountPage(RouteLibrary, { request: 'library', tilesUrl: '/tiles' });
    await vi.waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(2));
    const field = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    // There before the words: a region that is born with them is passed over.
    const said = host.querySelector('article')!.parentElement!.querySelector('p[role="status"]')!;
    expect(said.textContent!.trim()).toBe('');
    const search = async (words: string) => {
        field.value = words;
        field.dispatchEvent(new Event('input'));
        await nextTick();
        return said.textContent!.trim();
    };
    expect(await search('lak')).toBe('Antall treff: 1');
    expect(said.classList).toContain('sr-only');
    expect(await search('xyz')).toBe(nb['community.editor.no_match']);
    expect(said.classList).not.toContain('sr-only');
    expect(host.textContent).not.toContain(nb['community.editor.no_plans']);
    expect(await search('')).toBe('');
});
