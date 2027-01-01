// Simulated Mark's page in `/admin`, in jsdom: which buttons each state offers, what they send, what a failed tool
// looks like and when the menu has his entry. The Inertia client is `inertia-stub.ts`; what the server does with the
// presses is `tests/admin_mark.rs`, and the whole walk `tests/browser/admin-mark.spec.ts`.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { h, shallowRef } from 'vue';
import Mark from '../../resources/js/pages/admin/Mark.vue';
import nb from '../../lang/nb.json';
import { inertia } from './inertia-stub';
import { mountPage, nextTick, unmountPages } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

beforeEach(() => {
    inertia.reset();
    inertia.page.url = '/admin/mark';
    inertia.page.props = { mark_menu: 'Mark' };
});

const idle = {
    setup: true,
    mover: 'nobody',
    walk: { status: 'idle', route: null, progress_percent: null },
    stored: null,
    audience: [],
    routes: ['trollstien', 'keiservarden'],
    lock: null,
    failure: null,
    friends: [] as { id: number; username: string; state: string }[],
    browser: false,
};
const walking = {
    ...idle,
    mover: 'panel',
    walk: { status: 'walking', route: 'keiservarden', progress_percent: 25.55, trip_id: 'a-trip' },
    stored: { fixes: 40, distance_m: 1234 },
    audience: [
        { username: 'kari', now: true },
        { username: 'ola', now: false },
    ],
    routes: [],
};

function page(mark: Record<string, unknown>) {
    return mountPage(Mark, { languages: [{ code: 'nb', name: 'Norsk bokmål', href: '/admin/mark' }], mark });
}

const actions = (host: HTMLElement) =>
    [...host.querySelectorAll<HTMLElement>('[data-action]')].map((button) => button.dataset.action);
const press = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-action="${name}"]`)!.click();
const detail = (host: HTMLElement, key: string) =>
    [...host.querySelectorAll(`[data-detail="${key}"] dd`)].map((value) => value.textContent!.trim());

describe('Mark’s page', () => {
    it('shows the walk, its progress and who sees it', () => {
        const host = page(walking);

        expect(detail(host, 'mover')).toEqual(['Dette panelet']);
        expect(detail(host, 'walk')).toEqual(['Går']);
        expect(detail(host, 'route')).toEqual(['keiservarden']);
        expect(detail(host, 'progress')).toEqual(['25,6 %']);
        expect(detail(host, 'fixes')).toEqual(['40']);
        expect(detail(host, 'distance')).toEqual(['1,2 km']);
        // Ola's offer may still wait, or his access may have lapsed: the line is true of both.
        expect(detail(host, 'sharing')).toEqual(['@kari kan se turen', '@ola kan ikke se turen nå']);
        expect(host.querySelector('a[href="/kart/"]')).not.toBeNull();
    });

    it('asks for itself again while the tab is shown and nothing is being sent', () => {
        vi.useFakeTimers();
        const host = page(walking);
        const reloads = () => inertia.visits.filter((visit) => visit.method === 'reload');

        vi.advanceTimersByTime(5000);
        expect(reloads().map((visit) => visit.data)).toEqual([{ only: ['mark'] }]);
        reloads()[0]!.accept();

        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        vi.advanceTimersByTime(5000);
        hidden.mockRestore();
        press(host, 'pause');
        vi.advanceTimersByTime(5000);
        expect(reloads()).toHaveLength(1);

        inertia.visits.at(-1)!.accept();
        vi.advanceTimersByTime(5000);
        expect(reloads()).toHaveLength(2);
        // The door has closed: what the page asks by itself asks nobody for a password.
        expect(inertia.visits.at(-1)!.httpException!(423, {})).toBe(false);
        expect(host.querySelector('dialog[open]')).toBeNull();
        unmountPages();
        vi.advanceTimersByTime(5000);
        expect(reloads()).toHaveLength(2);
        vi.useRealTimers();
    });

    it('sends a press when the look under way is over, so that the notice of the press is not lost', async () => {
        vi.useFakeTimers();
        const host = page(walking);
        vi.advanceTimersByTime(5000);
        const [look] = inertia.visits.splice(0);
        expect(look!.method).toBe('reload');
        press(host, 'pause');
        await vi.advanceTimersByTimeAsync(0);
        expect(inertia.visits).toEqual([]);
        look!.accept();
        await vi.advanceTimersByTimeAsync(0);
        expect(inertia.visits.map(({ method, url }) => [method, url])).toEqual([['delete', '/admin/mark/driver']]);
        unmountPages();
        vi.useRealTimers();
    });

    it('leaves the answer to a press on the page for at least five seconds', () => {
        vi.useFakeTimers();
        const host = page(walking);
        const reloads = () => inertia.visits.filter((visit) => visit.method === 'reload');

        press(host, 'pause');
        vi.advanceTimersByTime(4900);
        inertia.visits.at(-1)!.accept();
        vi.advanceTimersByTime(4900);
        expect(reloads()).toHaveLength(0);
        vi.advanceTimersByTime(5000);
        expect(reloads()).toHaveLength(1);
        unmountPages();
        vi.useRealTimers();
    });

    it('lets the other buttons rest while a press is being answered', async () => {
        const host = page(walking);

        press(host, 'pause');
        await nextTick();

        const end = host.querySelector<HTMLButtonElement>('[data-action="end"]')!;
        expect([end.disabled, end.getAttribute('aria-disabled')]).toEqual([false, 'true']);
    });

    it.each([
        ['pause', 'delete', '/admin/mark/driver'],
        ['end', 'delete', '/admin/mark/walk'],
        ['stop-sharing', 'delete', '/admin/mark/sharing'],
    ])('sends %s where it belongs, once', (name, method, url) => {
        const host = page(walking);

        press(host, name);
        press(host, name);

        expect(inertia.visits.map((visit) => [visit.method, visit.url])).toEqual([[method, url]]);
    });

    it('offers no start and no resume while an interrupted run’s lock is in the way', () => {
        const paused = { ...walking, mover: 'nobody', walk: { ...walking.walk, status: 'paused' }, lock: 'stale' };

        expect(actions(page(paused))).toEqual(['setup', 'end', 'stop-sharing', 'unlock', 'open-as']);
        unmountPages();
        const unbegun = page({ ...idle, lock: 'stale' });
        expect(actions(unbegun)).toEqual(['setup', 'unlock', 'open-as']);
        expect(unbegun.textContent).toContain('Fjern den før du går videre.');
    });

    it('offers what each mover and walk allow', () => {
        expect(actions(page(walking))).toEqual(['pause', 'end', 'stop-sharing', 'open-as']);
        const paused = { ...walking, mover: 'nobody', walk: { ...walking.walk, status: 'paused' } };
        expect(actions(page(paused))).toEqual(['setup', 'resume', 'end', 'stop-sharing', 'open-as']);
        // A terminal's walk is stopped there; its sharing can be stopped here.
        const terminal = page({ ...walking, mover: 'terminal' });
        expect(actions(terminal)).toEqual(['stop-sharing', 'open-as']);
        expect(terminal.textContent).toContain('Ctrl-C');
        const stale = page({ ...paused, lock: 'stale' });
        expect(actions(stale)).toContain('unlock');
        const unproven = page({ ...paused, mover: 'terminal', lock: 'unproven' });
        expect(actions(unproven)).not.toContain('unlock');
        expect(unproven.textContent).toContain('.env.mark-state.walk.lock');
    });

    it('starts a new walk on the chosen route and starting point', async () => {
        const host = page(idle);
        const select = host.querySelector<HTMLSelectElement>('select[name="route"]')!;
        const by = host.querySelector<HTMLSelectElement>('select[name="by"]')!;
        const amount = host.querySelector<HTMLInputElement>('input[name="amount"]')!;
        const submit = async () => {
            host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await nextTick();
        };

        await submit();
        expect(inertia.visits[0]).toMatchObject({ method: 'post', url: '/admin/mark/driver' });
        expect(inertia.visits[0]!.data).toEqual({ route: 'trollstien', at_percent: 0, minutes: null });
        inertia.visits[0]!.accept();

        select.value = 'keiservarden';
        select.dispatchEvent(new Event('change'));
        by.value = 'minutes';
        by.dispatchEvent(new Event('change'));
        amount.value = '12.5';
        amount.dispatchEvent(new Event('input'));
        await submit();
        expect(inertia.visits[1]!.data).toEqual({ route: 'keiservarden', at_percent: null, minutes: 12.5 });

        // An empty field is no starting point, not zero.
        inertia.visits[1]!.accept();
        amount.value = '';
        amount.dispatchEvent(new Event('input'));
        await submit();
        expect(inertia.visits[2]!.data).toEqual({ route: 'keiservarden', at_percent: null, minutes: null });
        inertia.visits[2]!.refuse({ at_percent: 'admin.mark.start_point' });
        await nextTick();
        expect(amount.getAttribute('aria-invalid')).toBe('true');
        expect(host.textContent).toContain('Velg en rute og ett startpunkt.');
    });

    it('has no form for a walk that is not over, or before Mark is set up', () => {
        const start = (host: HTMLElement) => host.querySelector('[data-action="start"]');
        expect(start(page(walking))).toBeNull();
        expect(start(page({ ...idle, setup: false }))).toBeNull();
        expect(start(page({ ...idle, walk: { ...idle.walk, status: 'finished' } }))).not.toBeNull();
    });

    it('shows why a tool failed, with its own sentence marked as English', () => {
        inertia.page.flash = { mark_failure: { reason: 'refused', detail: 'Start the app first.' } };
        const refused = page(idle).querySelector('[role="alert"]')!;
        expect(refused.textContent).toContain('Marks verktøy sa nei:');
        expect(refused.querySelector('[lang="en"]')!.textContent).toBe('Start the app first.');

        inertia.page.flash = {};
        const stopped = page({ ...idle, failure: { reason: 'timed_out', detail: null } });
        expect(stopped.querySelector('[role="alert"]')!.textContent).toContain('brukte for lang tid');
    });

    it('has Mark in the menu only when the server sends his entry', () => {
        const entry = (host: HTMLElement) => host.querySelector('.admin-nav a[href="/admin/mark"]');
        expect(entry(page(idle))?.textContent).toBe('Mark');

        inertia.page.props = {};
        expect(entry(page(idle))).toBeNull();
    });
});

/** Answers the page's own requests, and records them. */
function server(...answers: [number, unknown][]) {
    const fetch = vi.fn(async () => {
        const [status, body] = answers.shift() ?? [0, null];
        return new Response(JSON.stringify(body), { status });
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
}

/** The tab `window.open` gives, with a document of its own. */
function newTab() {
    const tab = { document: document.implementation.createHTMLDocument(), close: vi.fn(), opener: window as unknown };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    return tab;
}

const settled = () => new Promise((done) => setTimeout(done));

describe('Mark’s friends', () => {
    const friends = [
        { id: 3, username: 'per', state: 'incoming' },
        { id: 2, username: 'ola', state: 'outgoing' },
        { id: 1, username: 'kari', state: 'accepted' },
    ];

    it('offers each waiting request what its direction allows', () => {
        const host = page({ ...idle, friends });
        const of = (username: string) => actions(host.querySelector<HTMLElement>(`[data-friend="${username}"]`)!);

        expect([of('per'), of('ola'), of('kari')]).toEqual([['accept', 'decline'], ['cancel'], []]);
    });

    it.each([
        ['per', 'accept', 'put', '/admin/mark/friends/3'],
        ['per', 'decline', 'delete', '/admin/mark/friends/3'],
        ['ola', 'cancel', 'delete', '/admin/mark/friends/2'],
    ])('sends %s’s %s once', (username, name, method, url) => {
        const host = page({ ...idle, friends });
        const button = host.querySelector<HTMLElement>(`[data-friend="${username}"] [data-action="${name}"]`)!;

        button.click();
        button.click();

        expect(inertia.visits.map((visit) => [visit.method, visit.url])).toEqual([[method, url]]);
    });

    async function pick(host: HTMLElement) {
        vi.useFakeTimers();
        const search = host.querySelector<HTMLInputElement>('input[name="peer"]')!;
        search.value = 'ka';
        search.dispatchEvent(new Event('input'));
        await vi.advanceTimersByTimeAsync(300);
        vi.useRealTimers();
        await settled();
        host.querySelector<HTMLElement>('[data-account="kari"]')!.click();
        await nextTick();
    }

    const share = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[name="share_live"]');

    it('says how many accounts the search found, in a region that is there before it', async () => {
        server([200, { rows: [{ id: 7, username: 'kari', name: 'Kari' }] }], [200, { rows: [] }]);
        const host = page({ ...idle, friends });
        const regions = [...host.querySelectorAll('[role="status"]')];
        const words = () => regions.map((region) => region.textContent!.trim()).filter(Boolean);
        expect(words()).toEqual([]);

        await pick(host);
        expect(words()).toEqual([nb['admin.mark.find_count'].replace('{count}', '1')]);
        host.querySelector('form[role="search"]')!.dispatchEvent(new Event('submit', { cancelable: true }));
        await settled();
        expect(words()).toEqual([nb['admin.mark.find_none']]);
    });

    it('sends a request to the account picked, sharing the walk only when that is ticked', async () => {
        const fetch = server([200, { rows: [{ id: 7, username: 'kari', name: 'Kari' }] }]);
        const host = page({ ...walking, friends: [], browser: false });

        await pick(host);

        expect(fetch).toHaveBeenCalledWith('/admin/mark/accounts?q=ka', expect.objectContaining({ method: 'GET' }));
        expect(share(host)!.checked).toBe(false);
        expect(share(host)!.parentElement!.textContent).toContain('@kari får se den');
        press(host, 'request');
        expect(inertia.visits[0]).toMatchObject({ method: 'post', url: '/admin/mark/friends' });
        expect(inertia.visits[0]!.data).toEqual({ user_id: 7, share_live: false });
        inertia.visits[0]!.accept();

        share(host)!.click();
        await nextTick();
        press(host, 'request');
        expect(inertia.visits[1]!.data).toEqual({ user_id: 7, share_live: true });
        await nextTick();
        // The next request starts unticked again.
        expect(share(host)!.checked).toBe(false);
    });

    it('unticks the sharing when the walk it was ticked for ends or gives way to another', async () => {
        server([200, { rows: [{ id: 7, username: 'kari', name: 'Kari' }] }]);
        const mark = shallowRef({ ...walking, friends: [], browser: false });
        // A page of its own around Mark's, so that a poll's new props can be given to it.
        const host = mountPage({ render: () => h(Mark as never, { languages: [], mark: mark.value }) });
        const walk = async (change: Record<string, unknown>) => {
            mark.value = { ...mark.value, walk: { ...walking.walk, ...change } };
            await nextTick();
        };
        const tick = async () => {
            share(host)!.click();
            await nextTick();
            expect(share(host)!.checked).toBe(true);
        };
        await pick(host);

        await tick();
        // A pause, and the same walk's next poll, leave the choice alone.
        await walk({ status: 'paused' });
        expect(share(host)!.checked).toBe(true);
        // Another walk, seen without the moment between the two.
        await walk({ trip_id: 'another-trip' });
        expect(share(host)!.checked).toBe(false);

        await tick();
        await walk({ status: 'finished' });
        expect(share(host)).toBeNull();
        await walk({});
        expect(share(host)!.checked).toBe(false);
        press(host, 'request');
        expect(inertia.visits.at(-1)!.data).toEqual({ user_id: 7, share_live: false });
    });

    it('offers no sharing without a walk under way', async () => {
        server([200, { rows: [{ id: 7, username: 'kari', name: 'Kari' }] }]);
        const host = page(idle);

        await pick(host);

        expect(share(host)).toBeNull();
    });

    it('shows the tool’s next step after a reply that was lost', () => {
        inertia.page.flash = {
            mark_failure: { reason: 'refused', detail: 'Lost.', next: 'Check the friendship before retrying.' },
        };

        expect(page(idle).textContent).toContain('Check the friendship before retrying.');
    });
});

describe('a browser as Mark', () => {
    it('posts the link’s secret from a tab of its own, never in an address', async () => {
        const fetch = server([200, { url: 'http://127.0.0.1:8140/mark-browser', token: 'a-secret' }]);
        const tab = newTab();
        const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
        const host = page(idle);

        press(host, 'open-as');
        // Opened by the press itself, before the server has answered.
        expect(window.open).toHaveBeenCalledWith('', '_blank');
        await settled();

        expect(fetch).toHaveBeenCalledWith('/admin/mark/browser', expect.objectContaining({ method: 'POST' }));
        const form = tab.document.querySelector('form')!;
        expect([form.method, form.action]).toEqual(['post', 'http://127.0.0.1:8140/mark-browser']);
        expect(form.querySelector<HTMLInputElement>('input[name="token"]')!.value).toBe('a-secret');
        expect(submit).toHaveBeenCalledOnce();
        expect(tab.opener).toBeNull();
        expect(host.innerHTML).not.toContain('a-secret');
        expect(inertia.visits).toEqual([]);
        submit.mockRestore();
    });

    it.each([
        [409, { message: 'admin.mark.browser_here' }, 'på localhost'],
        [409, { failure: { reason: 'refused', detail: 'Start the app first.' } }, 'Start the app first.'],
        [500, { message: 'Server Error' }, 'Kunne ikke åpne som Mark'],
    ])('closes the tab and says why after a %s', async (status, body, said) => {
        server([status, body]);
        const tab = newTab();
        const host = page(idle);

        press(host, 'open-as');
        await settled();
        await nextTick();

        expect(tab.close).toHaveBeenCalledOnce();
        expect(host.querySelector('[role="alert"]')!.textContent).toContain(said);
    });

    it('waits as long as Mark’s tools may take, one press after another', async () => {
        vi.useFakeTimers();
        let answer!: (answer: Response) => void;
        const fetch = vi.fn(
            (_url: string, { signal }: RequestInit) =>
                new Promise<Response>((resolve, reject) => {
                    answer = resolve;
                    signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                }),
        );
        vi.stubGlobal('fetch', fetch);
        const tab = newTab();
        const submit = vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {});
        try {
            press(page(idle), 'open-as');
            await vi.advanceTimersByTimeAsync(5 * 60_000);
            answer(Response.json({ url: 'http://127.0.0.1:8140/mark-browser', token: 'a-secret' }));
            await vi.advanceTimersByTimeAsync(0);

            expect(tab.close).not.toHaveBeenCalled();
            expect(submit).toHaveBeenCalledOnce();
        } finally {
            submit.mockRestore();
            vi.useRealTimers();
        }
    });

    it('closes the empty tab before it asks who it is, for the question is on the page behind', async () => {
        const closed = { confirm: '/admin/bekreft', passkeys: false, messages: {} };
        const fetch = server(
            [423, closed],
            [200, { redirect: '/admin' }],
            [409, { message: 'admin.mark.browser_here' }],
        );
        const tab = newTab();
        // jsdom has the dialog element but not its modal behaviour.
        HTMLDialogElement.prototype.showModal = HTMLDialogElement.prototype.close = () => {};
        const host = page(idle);
        await vi.dynamicImportSettled();

        press(host, 'open-as');
        await settled();
        expect(tab.close).toHaveBeenCalledOnce();
        const door = host.querySelector('[data-dialog="door"]')!;
        door.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
        await settled();

        expect(fetch.mock.calls.map(([url]: unknown[]) => url)).toEqual([
            '/admin/mark/browser',
            '/admin/confirm',
            '/admin/mark/browser',
        ]);
        expect(window.open).toHaveBeenCalledTimes(2);
    });

    it('asks the server for no link when the tab is stopped', async () => {
        const fetch = server();
        vi.spyOn(window, 'open').mockReturnValue(null);
        const host = page(idle);

        press(host, 'open-as');
        await nextTick();

        expect(fetch).not.toHaveBeenCalled();
        expect(host.querySelector('[role="alert"]')!.textContent).toContain('stoppet den nye fanen');
    });

    it('signs him out only while the panel has a browser signed in', () => {
        expect(actions(page(idle))).not.toContain('sign-out');
        const host = page({ ...idle, browser: true });
        expect(detail(host, 'browser')).toEqual(['Innlogget']);

        press(host, 'sign-out');

        expect(inertia.visits.map((visit) => [visit.method, visit.url])).toEqual([['delete', '/admin/mark/browser']]);
    });
});
