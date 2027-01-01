// A contributor's public page asks for a friendship with one button. It goes once the request is sent, and a person who
// pressed it with the keyboard must not be left at the top of the page.
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import RouteAuthor from '../../resources/js/pages/RouteAuthor.vue';
import { inertia } from './inertia-stub';
import { mountPage, nextTick, unmountPages } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const send = vi.fn<typeof fetch>();
const mount = () =>
    mountPage(RouteAuthor, {
        languages: [],
        anchor: 'route',
        author: 'walker',
        gravatar: null,
        viewerId: 7,
        friend: 'ask',
        stats: { routes: 1, distance_m: 1200, ascent_m: null, edits: 0 },
        filters: { q: '', sort: 'date', dir: 'desc', page: 1, edits_page: 1 },
        routes: [],
        matched: 0,
        edits: [],
        perPage: 20,
    });
const button = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-testid="author-add"]')!;
const link = (host: HTMLElement) => host.querySelector('[data-testid="author-relationship"]');

/** Presses the button and waits for the request to be on its way. The answer is what the test gives. */
async function ask(host: HTMLElement) {
    let answer!: (response: Response) => void;
    send.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    button(host).focus();
    button(host).click();
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    return answer;
}

beforeEach(() => {
    inertia.reset();
    vi.stubGlobal('fetch', send.mockReset());
});
afterEach(() => {
    unmountPages();
    vi.unstubAllGlobals();
});

it('keeps the focus on the button while the request is out, and sends one request', async () => {
    const host = mount();
    await ask(host);

    expect(button(host).getAttribute('aria-disabled')).toBe('true');
    expect(button(host).disabled).toBe(false);
    expect(document.activeElement).toBe(button(host));
    button(host).click();
    await nextTick();
    expect(send).toHaveBeenCalledTimes(1);
});

it('moves the focus to the link that takes the button’s place', async () => {
    const host = mount();
    const answer = await ask(host);
    answer(Response.json({ friendship: {} }, { status: 201 }));

    await vi.waitFor(() => expect(link(host)).toBeTruthy());
    expect(link(host)!.textContent).toContain(nb['contributor.sent']);
    await vi.waitFor(() => expect(document.activeElement).toBe(link(host)));
});

it('leaves the focus where the person took it in the meantime', async () => {
    const host = mount();
    const answer = await ask(host);
    const search = host.querySelector<HTMLInputElement>('[data-testid="author-search"]')!;
    search.focus();
    answer(Response.json({ friendship: {} }, { status: 201 }));

    await vi.waitFor(() => expect(link(host)).toBeTruthy());
    await nextTick();
    expect(document.activeElement).toBe(search);
});

it('says what went wrong once, in the region that was there before', async () => {
    const host = mount();
    const region = host.querySelector('.author-friend')!;
    expect(region.getAttribute('aria-live')).toBe('polite');
    const answer = await ask(host);
    answer(Response.json({ message: 'api.error.friend_unavailable' }, { status: 422 }));

    await vi.waitFor(() => expect(region.textContent).toContain(nb['api.error.friend_unavailable']));
    // A `role="alert"` inside the region was read out twice.
    expect(region.querySelector('[role="alert"]')).toBeNull();
    expect(button(host).getAttribute('aria-disabled')).toBe('false');
    expect(document.activeElement).toBe(button(host));
});
