// Making and changing an account in `/admin`, in jsdom: what each control sends, what it shows for each answer and
// where a new password is kept. The server is a stubbed `fetch` and the Inertia client `inertia-stub.ts`; what the
// server does with the requests is `tests/admin_accounts.rs`.
import { dismissDialog } from './dialog';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import Dashboard from '../../resources/js/pages/admin/Dashboard.vue';
import User from '../../resources/js/pages/admin/User.vue';
import UserCreate from '../../resources/js/pages/admin/UserCreate.vue';
import nb from '../../lang/nb.json';
import { inertia } from './inertia-stub';
import { easing, mountPage, nextTick, unmountPages } from './mount';
import { ACCOUNT_CHANGED } from '../../resources/js/account';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const AUTH = {
    languages: [{ code: 'nb', name: 'Norsk bokmål', href: '/admin' }],
    auth: { user: { name: 'Mari', username: 'mari', email: 'mari@example.com' } },
};

/** The requests sent with `fetch`, each waiting for the test to answer it. */
let requests: Array<{ method: string; url: string; body: unknown; answer: (status: number, data?: object) => void }>;

beforeEach(() => {
    inertia.reset();
    requests = [];
    // jsdom has the dialog element but not its modal behaviour: the two methods the component calls.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
    vi.stubGlobal(
        'fetch',
        vi.fn(
            (url: string, init: RequestInit) =>
                new Promise((resolve, reject) => {
                    init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
                    requests.push({
                        method: init.method!,
                        url,
                        body: JSON.parse(init.body as string),
                        answer: (status, data = {}) => resolve({ status, json: () => Promise.resolve(data) }),
                    });
                }),
        ),
    );
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

/** Lets an answer reach the page. */
async function settle() {
    for (let turn = 0; turn < 6; turn++) await nextTick();
}

const input = (host: ParentNode, name: string) => host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
const control = (host: HTMLElement, field: string) => host.querySelector<HTMLElement>(`[data-field="${field}"]`)!;
const button = (host: ParentNode, label: string) =>
    [...host.querySelectorAll('button')].find((candidate) => candidate.textContent!.trim() === label)!;
const action = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
const resting = (host: HTMLElement, name: string) => action(host, name).getAttribute('aria-disabled');
const saved = (host: HTMLElement, field: string) =>
    control(host, field).querySelector('[role="status"]')!.textContent!.trim();
const failure = (host: HTMLElement, field: string) =>
    control(host, field).querySelector('[role="alert"]')!.textContent!.trim();

/** What the server answers when the administrator's two hours are over. */
const CLOSED = { message: 'admin.confirm.again', confirm: '/admin/bekreft', passkeys: false, messages: {} };
/** The dialog that asks. */
async function theDoor(host: HTMLElement) {
    await settle();
    const door = host.querySelector('[data-dialog="door"]')!.closest('dialog')!;
    expect(door.open).toBe(true);
    return door;
}

async function type(element: HTMLInputElement, text: string) {
    element.value = text;
    element.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
}

const enter = (element: HTMLInputElement) =>
    element.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
const leave = (element: HTMLInputElement) => element.dispatchEvent(new FocusEvent('blur'));

async function accountPage(more: Record<string, unknown> = {}) {
    const host = mountPage(User, {
        ...AUTH,
        account: {
            id: 7,
            name: 'Ola Eksempel',
            username: 'ola',
            email: 'ola@example.com',
            created_at: '2026-10-25T23:30:00Z',
            last_seen_at: null,
            trips: 0,
            status: 'open',
        },
        counts: { friends: 0, passkeys: 0, sign_ins: 0 },
        sign_ins: [],
        editable: true,
        settings: { accept_friend_requests: true, share_gpx: false },
        ban_note: null,
        ...more,
    });
    // The dialog of the door is a file of its own.
    await vi.dynamicImportSettled();
    await nextTick();
    return host;
}

describe('a field that saves itself', () => {
    it('sends one request for Enter followed by leaving the field, with the value it replaces', async () => {
        const host = await accountPage();
        const name = input(host, 'name');
        await type(name, 'Ola Ny ');

        enter(name);
        leave(name);
        await settle();

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
            method: 'PATCH',
            url: '/admin/users/7',
            body: { name: 'Ola Ny ', was: { name: 'Ola Eksempel' } },
        });
        requests[0]!.answer(200, { value: 'Ola Ny' });
        await settle();

        expect(requests).toHaveLength(1);
        expect(name.value).toBe('Ola Ny');
        expect(saved(host, 'name')).toContain(nb['admin.user.saved']);
        // Into the page's props too, which the heading reads and Back shows.
        expect(inertia.replaced).toEqual({ 'account.name': 'Ola Ny' });
    });

    it('sends nothing for a value that is already saved', async () => {
        const host = await accountPage();

        enter(input(host, 'email'));
        leave(input(host, 'email'));
        await settle();

        expect(requests).toHaveLength(0);
    });

    it('saves the old value back on Undo, by the same rules', async () => {
        const host = await accountPage();
        await type(input(host, 'username'), 'ola_ny');
        leave(input(host, 'username'));
        requests[0]!.answer(200, { value: 'ola_ny' });
        await settle();

        action(control(host, 'username'), 'undo').click();
        await settle();

        expect(requests[1]!.body).toEqual({ username: 'ola', was: { username: 'ola_ny' } });
        requests[1]!.answer(200, { value: 'ola' });
        await settle();
        expect(input(host, 'username').value).toBe('ola');
    });

    it('puts the focus in the field that Undo changed, for the button goes as it is pressed', async () => {
        const host = await accountPage();
        await type(input(host, 'username'), 'ola_ny');
        leave(input(host, 'username'));
        requests[0]!.answer(200, { value: 'ola_ny' });
        await settle();
        input(host, 'share_gpx').click();
        requests[1]!.answer(200, { value: true });
        await settle();

        for (const field of ['username', 'share_gpx']) {
            const undo = action(control(host, field), 'undo');
            undo.focus();
            undo.click();
            await settle();
            expect(document.activeElement).toBe(input(host, field));
        }
    });

    it.each([
        [
            'leaves a refused value to be mended',
            422,
            { errors: { username: ['account.error.username_taken'] } },
            'taken',
        ],
        ['leaves what was typed when no answer comes', 500, {}, 'failed'],
        ['shows what another administrator saved', 409, { current: 'ola_annen' }, 'conflict'],
    ])('%s, and says why at the field', async (_name, status, data, why) => {
        const host = await accountPage();
        await type(input(host, 'username'), 'ola_ny');
        leave(input(host, 'username'));

        requests[0]!.answer(status, data);
        await settle();

        const key = why === 'taken' ? 'account.error.username_taken' : (`admin.user.${why}` as keyof typeof nb);
        const field = input(host, 'username');
        expect(field.value).toBe(why === 'conflict' ? 'ola_annen' : 'ola_ny');
        expect(failure(host, 'username')).toBe(nb[key as keyof typeof nb]);
        expect(saved(host, 'username')).toBe('');
        expect(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent!.trim()).toBe(
            nb[key as keyof typeof nb],
        );
        // What stands there after a conflict is right: it is the server's.
        expect(field.getAttribute('aria-invalid')).toBe(why === 'conflict' ? null : 'true');

        field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        await settle();
        expect(field.value).toBe(why === 'conflict' ? 'ola_annen' : 'ola');
        expect(failure(host, 'username')).toBe('');
        expect(field.hasAttribute('aria-describedby')).toBe(false);
    });

    it('sends what was typed next when the answer to a save never comes', async () => {
        vi.useFakeTimers();
        const host = await accountPage();
        const name = input(host, 'name');
        await type(name, 'Ola Ny');
        leave(name);
        await type(name, 'Ola Nyest');
        leave(name);
        await vi.advanceTimersByTimeAsync(20_000);

        expect(requests.map(({ body }) => body)).toEqual([
            { name: 'Ola Ny', was: { name: 'Ola Eksempel' } },
            { name: 'Ola Nyest', was: { name: 'Ola Eksempel' } },
        ]);
        // The first had reached the server after all: the page shows what is there, and says so.
        requests[1]!.answer(409, { current: 'Ola Ny' });
        await vi.advanceTimersByTimeAsync(0);
        expect(name.value).toBe('Ola Ny');
        expect(failure(host, 'name')).toBe(nb['admin.user.conflict']);
    });

    it.each([
        ['tries again without an answer', 0, {}, 2],
        ['tries again after a server that failed', 502, {}, 2],
        ['does not send a refused value again', 422, { errors: { name: ['account.error.name'] } }, 1],
    ])('%s when the field is left once more', async (_name, status, data, sent) => {
        vi.useFakeTimers();
        const host = await accountPage();
        const name = input(host, 'name');
        await type(name, 'Ola Ny');
        leave(name);
        if (status) requests[0]!.answer(status, data);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(failure(host, 'name')).not.toBe('');

        name.focus();
        leave(name);
        await vi.advanceTimersByTimeAsync(0);
        expect(requests.map(({ body }) => body)).toEqual(
            Array(sent).fill({ name: 'Ola Ny', was: { name: 'Ola Eksempel' } }),
        );
    });

    it('asks for the password over the page when the door has closed, and sends the same again', async () => {
        const host = await accountPage();
        await type(input(host, 'name'), 'Ola Ny');
        leave(input(host, 'name'));
        requests[0]!.answer(423, CLOSED);
        const door = await theDoor(host);

        expect(door.textContent).toContain(nb['admin.confirm.expired']);
        expect(input(host, 'name').value).toBe('Ola Ny');
        const password = input(door, 'password');
        await type(password, 'feil');
        enter(password);
        await settle();
        expect(requests[1]).toMatchObject({ method: 'POST', url: '/admin/confirm', body: { password: 'feil' } });
        requests[1]!.answer(422, { errors: { password: ['account.error.password_wrong'] } });
        await settle();
        expect(door.querySelector('.field-error')!.textContent).toBe(nb['account.error.password_wrong']);
        expect([password.value, document.activeElement]).toEqual(['', password]);

        await type(password, 'riktig');
        enter(password);
        await settle();
        requests[2]!.answer(200, { redirect: '/admin' });
        await settle();
        expect(host.querySelector('dialog[open]')).toBeNull();
        expect(requests[3]).toMatchObject({ method: 'PATCH', url: requests[0]!.url, body: requests[0]!.body });
        requests[3]!.answer(200, { value: 'Ola Ny' });
        await settle();
        expect(saved(host, 'name')).toContain(nb['admin.user.saved']);
        expect(inertia.visits).toHaveLength(0);
    });

    it('leaves what was typed when the administrator does not confirm, and asks anew the next time', async () => {
        const host = await accountPage();
        await type(input(host, 'name'), 'Ola Ny');
        enter(input(host, 'name'));
        // The dialog takes the focus from the field, which saves on that too.
        leave(input(host, 'name'));
        requests[0]!.answer(423, CLOSED);
        const door = await theDoor(host);
        await type(input(door, 'password'), 'halvveis');
        dismissDialog(door, 'escape');
        await settle();

        expect(host.querySelector('dialog[open]')).toBeNull();
        expect(input(host, 'name').value).toBe('Ola Ny');
        expect(failure(host, 'name')).toBe(nb['admin.user.failed']);
        expect(requests).toHaveLength(1);
        // Nobody has judged what stands there, and the words say "Try again": going on from the field does.
        leave(input(host, 'name'));
        await settle();
        expect(requests).toHaveLength(2);
        requests[1]!.answer(423, CLOSED);
        expect(input(await theDoor(host), 'password').value).toBe('');
    });

    it('asks once for two changes that are stopped together', async () => {
        const host = await accountPage();
        await type(input(host, 'name'), 'Ola Ny');
        leave(input(host, 'name'));
        input(host, 'share_gpx').click();
        for (const request of requests) request.answer(423, CLOSED);
        const door = await theDoor(host);
        await type(input(door, 'password'), 'riktig');
        enter(input(door, 'password'));
        await settle();
        requests[2]!.answer(200, { redirect: '/admin' });
        await settle();

        expect(requests.slice(3).map(({ body }) => body)).toEqual(requests.slice(0, 2).map(({ body }) => body));
    });

    it('saves a switch when it is pressed, and puts it back when that fails', async () => {
        const host = await accountPage();
        const gpx = input(host, 'share_gpx');

        gpx.click();
        await settle();

        expect(requests[0]!.body).toEqual({ share_gpx: true, was: { share_gpx: false } });
        requests[0]!.answer(500);
        await settle();
        expect(gpx.checked).toBe(false);
        expect(failure(host, 'share_gpx')).toBe(nb['admin.user.failed']);
    });
});

describe('the actions on an account', () => {
    it('bans with the same note after the door was opened again', async () => {
        const host = await accountPage();
        action(host, 'ban').click();
        await nextTick();
        const note = host.querySelector<HTMLTextAreaElement>('dialog[open] textarea')!;
        await type(note as unknown as HTMLInputElement, 'Søppel');
        note.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        // Kept from Inertia, which would show the answer in a window of its own.
        expect(inertia.visits[0]!.httpException!(423, CLOSED)).toBe(false);
        const door = await theDoor(host);
        await type(input(door, 'password'), 'riktig');
        enter(input(door, 'password'));
        await settle();
        requests[0]!.answer(200, { redirect: '/admin' });
        await settle();

        expect(inertia.visits[1]).toMatchObject({
            method: 'post',
            url: '/admin/users/7/ban',
            data: { note: 'Søppel' },
        });
        inertia.visits[1]!.accept();
        await settle();
        expect(host.querySelector('dialog[open]')).toBeNull();
    });

    it('puts the focus on a new password, which is its name, when the button that asked for it goes', async () => {
        const host = await accountPage();
        action(host, 'password').click();
        await nextTick();
        const ask = button(host, nb['admin.user.new_password_confirm']);
        ask.focus();
        ask.click();
        await settle();
        requests[0]!.answer(200, { password: 'Zx4tQ9mB2rLp7KdW' });
        await settle();

        const named = document.activeElement!.getAttribute('aria-labelledby')!.split(' ');
        expect(named.map((id) => document.getElementById(id)!.textContent)).toEqual([
            nb['admin.password.label'],
            'Zx4tQ9mB2rLp7KdW',
        ]);
    });

    it('are not offered for one that cannot be changed', async () => {
        const host = await accountPage({ editable: false });

        expect(host.textContent).toContain(nb['admin.user.protected']);
        expect(host.querySelector('input')).toBeNull();
        expect(host.querySelector('[data-action]')).toBeNull();
        expect(host.querySelector('[data-detail="email"] dd')!.textContent).toBe('ola@example.com');
    });

    it('shows a new password once, after being asked, and forgets it when closed', async () => {
        const host = await accountPage();
        action(host, 'password').click();
        await nextTick();
        expect(requests).toHaveLength(0);

        button(host, nb['admin.user.new_password_confirm']).click();
        await settle();
        expect(requests[0]).toMatchObject({ method: 'POST', url: '/admin/users/7/password' });
        requests[0]!.answer(200, { password: 'Zx4tQ9mB2rLp7KdW' });
        await settle();

        const shown = () => host.querySelector('[data-testid="new-password"]');
        expect(shown()!.textContent).toBe('Zx4tQ9mB2rLp7KdW');
        expect(inertia.visits.map((visit) => visit.method)).toEqual(['reload']);
        button(host, nb['admin.user.close']).click();
        await settle();
        expect(shown()).toBeNull();
        action(host, 'password').click();
        await settle();
        expect(shown()).toBeNull();
    });

    it.each([
        ['the password', 200, { password: 'Zx4tQ9mB2rLp7KdW' }, 'Zx4tQ9mB2rLp7KdW'],
        ['that it failed', 500, {}, nb['admin.user.password_unknown']],
    ])('opens again with %s when it was closed while the request was out', async (_name, status, data, shown) => {
        const host = await accountPage();
        action(host, 'password').click();
        await nextTick();
        button(host, nb['admin.user.new_password_confirm']).click();
        await settle();

        button(host, nb['admin.user.cancel']).click();
        await settle();
        expect(host.querySelector('dialog[open]')).toBeNull();
        requests[0]!.answer(status, data);
        await settle();

        expect(host.querySelector('dialog[open]')!.textContent).toContain(shown);
    });

    it.each([false, true])('ignores a password reply from the previous sign-in (asked again: %s)', async (again) => {
        const host = await accountPage();
        const ask = async () => {
            action(host, 'password').click();
            await nextTick();
            button(host, nb['admin.user.new_password_confirm']).click();
            await settle();
        };
        await ask();
        window.dispatchEvent(new Event(ACCOUNT_CHANGED));
        await settle();
        expect(host.querySelector('dialog[open]')).toBeNull();
        if (again) await ask();
        requests[0]!.answer(200, { password: 'previous' });
        await settle();
        expect(host.querySelector('[data-testid="new-password"]')).toBeNull();
        expect(inertia.visits).toHaveLength(0);
        if (!again) return expect(host.querySelector('dialog[open]')).toBeNull();
        expect(requests).toHaveLength(2);
        expect(button(host, nb['admin.user.new_password_confirm']).getAttribute('aria-disabled')).toBe('true');
        requests[1]!.answer(200, { password: 'current' });
        await settle();
        expect(host.querySelector('[data-testid="new-password"]')?.textContent).toBe('current');
    });

    it('never shows the previous password on reopening during the fade', async () => {
        const host = await accountPage();
        action(host, 'password').click();
        await nextTick();
        button(host, nb['admin.user.new_password_confirm']).click();
        await settle();
        requests[0]!.answer(200, { password: 'once' });
        await settle();
        const motion = easing();
        try {
            button(host, nb['admin.user.close']).click();
            await settle();
            expect(host.querySelector('[data-testid="new-password"]')?.textContent).toBe('once');
            action(host, 'password').click();
            await settle();
            expect(host.querySelector('[data-testid="new-password"]')).toBeNull();
        } finally {
            await motion.end();
            motion.stop();
        }
    });

    it('signs the person out with one visit at a time', async () => {
        const host = await accountPage();

        action(host, 'sign-out').click();
        await nextTick();
        action(host, 'sign-out').click();

        expect(inertia.visits).toHaveLength(1);
        expect(inertia.visits[0]).toMatchObject({ method: 'delete', url: '/admin/users/7/sessions' });
        // It rests, and keeps the focus.
        expect([action(host, 'sign-out').disabled, resting(host, 'sign-out')]).toEqual([false, 'true']);
        inertia.visits[0]!.accept();
        await nextTick();
        expect(resting(host, 'sign-out')).toBe('false');
    });

    it('says the same notice again when a change is made twice', async () => {
        vi.useFakeTimers();
        const host = await accountPage();
        const notice = () => host.querySelector('.page-toasts .app-toast');
        for (let time = 1; time <= 2; time++) {
            inertia.page.flash = { notice: 'admin.notice.signed_out' };
            await settle();

            expect(notice()?.textContent).toBe(nb['admin.notice.signed_out']);
            // Long enough for the notice to have gone, as between two presses a while apart.
            await vi.advanceTimersByTimeAsync(7000);
            expect(notice()).toBeNull();
        }
        vi.useRealTimers();
    });

    it('writes nothing into the page that is current when a late answer is not its own', async () => {
        const host = await accountPage();
        await type(input(host, 'name'), 'Ola Ny');
        leave(input(host, 'name'));
        unmountPages();

        requests[0]!.answer(200, { value: 'Ola Ny' });
        await settle();

        expect(inertia.replaced).toEqual({});
    });

    it('keeps a refused ban note on dismissal, clears it on Cancel and after acceptance', async () => {
        const host = await accountPage();
        const open = async () => {
            action(host, 'ban').click();
            await nextTick();
            return host.querySelector<HTMLTextAreaElement>('dialog[open] textarea')!;
        };
        const note = await open();
        const dialog = note.closest('dialog')!;
        await type(note as unknown as HTMLInputElement, 'Til vurdering');
        dialog.querySelector<HTMLButtonElement>('[type="submit"]')!.click();
        inertia.visits[0]!.refuse({ note: 'admin.user.ban_note_long' });
        await settle();
        for (const way of ['close', 'escape', 'backdrop'] as const) {
            dismissDialog(dialog, way);
            await settle();
            expect((await open()).value).toBe('Til vurdering');
        }
        dialog.querySelector<HTMLButtonElement>('.outline')!.click();
        await settle();
        expect((await open()).value).toBe('');
        await type(note as unknown as HTMLInputElement, 'Ny');
        dialog.querySelector<HTMLButtonElement>('[type="submit"]')!.click();
        inertia.visits[1]!.accept();
        await settle();
        expect((await open()).value).toBe('');
    });

    it('asks before banning, with a note that may be left empty, and says when it was refused', async () => {
        const host = await accountPage();
        action(host, 'ban').click();
        await nextTick();
        expect(inertia.visits).toHaveLength(0);
        const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!;
        expect(dialog.textContent).toContain(nb['admin.user.ban_text']);
        const note = dialog.querySelector<HTMLTextAreaElement>('textarea[name="note"]')!;
        const send = () =>
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

        send();
        expect(inertia.visits[0]).toMatchObject({ method: 'post', url: '/admin/users/7/ban', data: { note: '' } });
        inertia.visits[0]!.refuse({ note: 'admin.user.ban_note_long' });
        await settle();
        expect(dialog.querySelector('.field-error')!.textContent!.trim()).toBe(nb['admin.user.ban_note_long']);
        expect(note.getAttribute('aria-invalid')).toBe('true');

        await type(note as unknown as HTMLInputElement, 'Søppel');
        send();
        expect(inertia.visits[1]!.data).toEqual({ note: 'Søppel' });
        inertia.visits[1]!.accept();
        await settle();
        expect(host.querySelector('dialog[open]')).toBeNull();
    });

    it('shows the note of a banned account and unbans it with one press', async () => {
        const host = await accountPage({
            account: {
                id: 7,
                name: 'Ola Eksempel',
                username: 'ola',
                email: 'ola@example.com',
                created_at: '2026-10-25T23:30:00Z',
                last_seen_at: null,
                trips: 0,
                status: 'banned',
            },
            ban_note: 'Søppel',
        });

        expect(host.querySelector('[data-detail="note"] dd')!.textContent).toBe('Søppel');
        expect(action(host, 'ban')).toBeNull();
        action(host, 'unban').click();
        action(host, 'unban').click();
        expect(inertia.visits).toHaveLength(1);
        expect(inertia.visits[0]).toMatchObject({ method: 'delete', url: '/admin/users/7/ban' });
        inertia.visits[0]!.accept();
        // A banned account's devices are signed out already: deleting it does not clear them.
        action(host, 'delete').click();
        await nextTick();
        expect(host.querySelector('dialog[open]')!.textContent).toContain(nb['admin.user.delete_banned_text']);
    });

    it('asks for the username before deleting, and says when it was wrong', async () => {
        const host = await accountPage();
        action(host, 'delete').click();
        await nextTick();
        expect(host.textContent).toContain('Skriv inn brukernavnet ola for å bekrefte.');
        const confirm = host.querySelector<HTMLDialogElement>('dialog[open]')!;
        const username = confirm.querySelector<HTMLInputElement>('input[name="username"]')!;
        await type(username, 'kari');

        confirm.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await nextTick();

        expect(inertia.visits[0]).toMatchObject({
            method: 'delete',
            url: '/admin/users/7',
            data: { username: 'kari' },
        });
        inertia.visits[0]!.refuse({ username: 'admin.user.delete_mismatch' });
        await settle();
        expect(confirm.querySelector('.field-error')!.textContent).toBe(nb['admin.user.delete_mismatch']);
        dismissDialog(confirm, 'escape');
        await settle();
        action(host, 'delete').click();
        await settle();
        expect(host.querySelector<HTMLInputElement>('dialog[open] input[name="username"]')!.value).toBe('');
        expect(confirm.querySelector('.field-error')).toBeNull();
    });
});

describe('making an account', () => {
    async function createPage() {
        const host = mountPage(UserCreate, AUTH);
        await nextTick();
        await type(input(host, 'name'), 'Kari Prøve');
        await type(input(host, 'username'), 'kari_prove');
        await type(input(host, 'email'), 'kari@example.com');
        enter(input(host, 'name'));
        await settle();
        return host;
    }

    it('sends the three fields once, and shows the password the server chose', async () => {
        const host = await createPage();
        enter(input(host, 'name'));
        await settle();

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
            method: 'POST',
            url: '/admin/users',
            body: { name: 'Kari Prøve', username: 'kari_prove', email: 'kari@example.com' },
        });
        requests[0]!.answer(201, { id: 12, username: 'kari_prove', password: 'Zx4tQ9mB2rLp7KdW' });
        await settle();

        expect(host.querySelector('[data-testid="new-password"]')!.textContent).toBe('Zx4tQ9mB2rLp7KdW');
        expect(host.textContent).toContain('Kontoen @kari_prove er opprettet.');
        expect(host.querySelector('a[href="/admin/brukere/12"]')).not.toBeNull();
        expect(inertia.visits).toHaveLength(0);

        button(host, nb['admin.create.another']).click();
        await settle();
        expect(host.querySelector('[data-testid="new-password"]')).toBeNull();
        expect(input(host, 'username').value).toBe('');
    });

    it('shows what the server refused under its field', async () => {
        const host = await createPage();

        requests[0]!.answer(422, { errors: { email: ['account.error.email_taken'] } });
        await settle();

        const error = input(host, 'email').closest('.field')!.querySelector('.field-error');
        expect(error!.textContent).toBe(nb['account.error.email_taken']);
        expect(input(host, 'email').value).toBe('kari@example.com');
    });

    it.each([
        ['was refused', 429, nb['admin.create.failed']],
        ['got no answer', 0, nb['admin.create.unknown']],
        ['was answered by a server that failed', 502, nb['admin.create.unknown']],
        ['made an account whose answer was cut off', 201, nb['admin.create.unknown']],
    ])('says what it knows when the request %s', async (_name, status, words) => {
        const host = await createPage();

        requests[0]!.answer(status, status === 201 ? null! : {});
        await settle();

        expect(host.querySelector('[role="alert"]:not(:empty)')!.textContent).toBe(words);
        expect(host.querySelector('[data-testid="new-password"]')).toBeNull();
    });
});

describe('the registration switch on the front page', () => {
    async function frontPage(open: boolean, pending = false) {
        const series = { from: '2026-10-01', accounts: [0], trips: [0], km: [0] };
        const host = mountPage(Dashboard, {
            ...AUTH,
            figures: { accounts: 1, new: 0, active: 0, banned: 0 },
            daily: series,
            monthly: series,
            counted_at: '2026-10-01T10:00:00.000Z',
            settings: { registration_open: open, notices_pending: pending },
        });
        await nextTick();
        return host;
    }

    it('explains why registration remains closed even with the switch on', async () => {
        const host = await frontPage(true, true);
        expect(host.textContent).toContain(nb['admin.settings.notices_pending']);
        expect(host.textContent).not.toContain(nb['admin.settings.registration_note']);
    });

    it('closes registration when it is pressed, and opens it again on Undo', async () => {
        const host = await frontPage(true);
        const box = input(host, 'registration_open');
        expect(box.checked).toBe(true);

        box.click();
        await settle();
        expect(requests[0]).toMatchObject({
            method: 'PATCH',
            url: '/admin/settings',
            body: { registration_open: false },
        });
        requests[0]!.answer(200, { value: false });
        await settle();
        expect(box.checked).toBe(false);
        expect(saved(host, 'registration_open')).toContain(nb['admin.user.saved']);
        expect(inertia.replaced).toEqual({ 'settings.registration_open': false });

        control(host, 'registration_open').querySelector<HTMLButtonElement>('[data-action="undo"]')!.click();
        await settle();
        expect(requests[1]!.body).toMatchObject({ registration_open: true });
    });

    it('goes back and says so when the change was not saved', async () => {
        const host = await frontPage(false);
        const box = input(host, 'registration_open');

        box.click();
        await settle();
        requests[0]!.answer(500, {});
        await settle();

        expect(box.checked).toBe(false);
        expect(failure(host, 'registration_open')).toBe(nb['admin.user.failed']);
    });
});
