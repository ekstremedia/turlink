// The pages of `/admin` in jsdom: the door (password and passkey), the panel's frame, and the profile's way in.
// The server and the Inertia client are stood in for (`inertia-stub.ts`); who may reach what is `tests/admin.rs`.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import Confirm from '../../resources/js/pages/admin/Confirm.vue';
import Dashboard from '../../resources/js/pages/admin/Dashboard.vue';
import Profile from '../../resources/js/pages/account/Profile.vue';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import { inertia } from './inertia-stub';
import { PasskeyError } from '../../resources/js/account/passkeys';
import { mountPage, nextTick } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const passkeyApi = vi.hoisted(() => ({ supported: vi.fn(() => true), login: vi.fn(), add: vi.fn() }));
vi.mock('../../resources/js/account/passkeys', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../resources/js/account/passkeys')>()),
    passkeysSupported: passkeyApi.supported,
    loginWithPasskey: passkeyApi.login,
    addPasskey: passkeyApi.add,
}));

const LANGUAGES = [{ code: 'nb', name: 'Norsk bokmål', href: '/admin' }];
const MARI = { name: 'Mari Eksempel', username: 'mari', email: 'mari@example.com' };
const AUTH = { languages: LANGUAGES, auth: { user: MARI } };

beforeEach(() => {
    inertia.reset();
    inertia.page.props = { auth: AUTH.auth };
    localStorage.clear();
    passkeyApi.supported.mockReset().mockReturnValue(true);
    passkeyApi.login.mockReset();
    passkeyApi.add.mockReset();
    // jsdom has the dialog element but not its modal behaviour.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
    };
});

const passkeyButton = (host: HTMLElement) =>
    [...host.querySelectorAll('button')].find((button) => button.textContent!.includes(nb['admin.confirm.passkey']));
const confirmPage = async (passkeys: boolean, canReset = true) => {
    const host = mountPage(Confirm, { ...AUTH, passkeys, canReset });
    await nextTick();
    return host;
};

describe('the door', () => {
    const submit = async (host: HTMLElement, password: string) => {
        const input = host.querySelector<HTMLInputElement>('input[name="password"]')!;
        input.value = password;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await nextTick();
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await nextTick();
        return input;
    };

    it('offers the link for a forgotten password, where the site can send one', async () => {
        const link = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-action="forgot"]');
        expect(link(await confirmPage(false, false))).toBeNull();

        const host = await confirmPage(false);
        link(host)!.click();

        expect(link(host)!.textContent!.trim()).toBe(nb['account.forgot.title']);
        expect(inertia.visits).toHaveLength(1);
        expect(inertia.visits[0]).toMatchObject({ method: 'post', url: '/profile/password-link' });
    });

    it('keeps the username off screen for password managers and submits a silent fill', async () => {
        const host = await confirmPage(false);
        const email = host.querySelector<HTMLInputElement>('input[autocomplete="username"]');
        expect(email?.value).toBe(MARI.email);
        expect(email?.readOnly).toBe(false);
        expect(email?.tabIndex).toBe(-1);
        expect(email?.getAttribute('aria-hidden')).toBe('true');
        expect(email?.classList.contains('sr-only')).toBe(true);
        expect(
            host.querySelector('input:is(.keeper-ignore, [data-1p-ignore], [data-bwignore], [data-lpignore])'),
        ).toBeNull();
        const password = host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!;
        password.value = 'silently filled';
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await nextTick();
        expect(inertia.visits[0]!.data.password).toBe('silently filled');
        expect(inertia.visits[0]!.data).not.toHaveProperty('email');
        inertia.visits[0]!.refuse({ password: 'account.error.password_wrong' });
        await vi.waitFor(() => expect(password.value).toBe(''));
        expect(document.activeElement).toBe(password);
    });

    it('sends the password, and empties the field when it is refused', async () => {
        const host = await confirmPage(false);

        const input = await submit(host, 'correct-horse');

        expect(inertia.visits).toHaveLength(1);
        expect(inertia.visits[0]).toMatchObject({
            method: 'post',
            url: '/admin/confirm',
            data: { password: 'correct-horse' },
        });
        // It rests, and keeps the focus: one that is `disabled` loses it.
        const button = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        expect([button.disabled, button.getAttribute('aria-disabled')]).toEqual([false, 'true']);
        host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await nextTick();
        expect(inertia.visits).toHaveLength(1);

        inertia.visits[0]!.refuse({ password: 'account.error.password_wrong' });
        await vi.waitFor(() =>
            expect(host.querySelector('.field-error')?.textContent).toBe(nb['account.error.password_wrong']),
        );
        expect(input.value).toBe('');
    });

    it('stays in the language of its address', async () => {
        const host = mountPage(Confirm, { ...AUTH, passkeys: false, canReset: true }, { locale: 'en', messages: en });

        await submit(host, 'correct-horse');

        expect(inertia.visits[0]!.url).toBe('/en/admin/confirm');
    });

    it('says that a change was not saved when it was stopped for one', async () => {
        inertia.page.flash = { notice: 'admin.confirm.again' };

        const host = await confirmPage(false);

        expect(host.querySelector('[role="alert"]')!.textContent).toBe(nb['admin.confirm.again']);
    });

    it('puts the passkey first as the primary button whenever the account has one and the browser supports it', async () => {
        expect(passkeyButton(await confirmPage(false))).toBeUndefined();
        passkeyApi.supported.mockReturnValue(false);
        expect(passkeyButton(await confirmPage(true))).toBeUndefined();

        passkeyApi.supported.mockReturnValue(true);
        const host = await confirmPage(true);
        const primary = passkeyButton(host)!;
        const passwordSubmit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        expect(primary.classList.contains('primary')).toBe(true);
        expect(passwordSubmit.classList.contains('outline')).toBe(true);
        expect(primary.compareDocumentPosition(passwordSubmit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('asks to offer adding a passkey only when the account has none and the browser supports passkeys', async () => {
        await submit(await confirmPage(false), 'password');
        expect(inertia.visits[0]!.data.offer_passkey).toBe(true);

        await submit(await confirmPage(true), 'password');
        expect(inertia.visits[1]!.data.offer_passkey).toBe(false);

        passkeyApi.supported.mockReturnValue(false);
        await submit(await confirmPage(false), 'password');
        expect(inertia.visits[2]!.data.offer_passkey).toBe(false);
    });

    it('lets an administrator without a passkey skip, retry or continue after adding one', async () => {
        inertia.page.flash = { admin_continue: '/admin/brukere?page=2' };
        passkeyApi.add.mockRejectedValueOnce(new PasskeyError('cancelled')).mockResolvedValueOnce({});
        const host = await confirmPage(false);
        const link = () => host.querySelector('.admin-door a')!;
        const button = host.querySelector<HTMLButtonElement>('.admin-door button')!;
        expect(host.querySelector('input')).toBeNull();
        expect(link().getAttribute('href')).toBe('/admin/brukere?page=2');
        expect(link().textContent).toContain(nb['admin.confirm.skip']);
        button.click();
        await vi.waitFor(() =>
            expect(host.querySelector('[role="alert"]')?.textContent).toBe(nb['admin.confirm.not_added']),
        );
        button.click();
        await vi.waitFor(() =>
            expect(host.querySelector('[role="status"]')?.textContent).toContain(nb['admin.confirm.added']),
        );
        expect(passkeyApi.add).toHaveBeenCalledTimes(2);
        expect(passkeyApi.login).not.toHaveBeenCalled();
        expect(link().textContent).toContain(nb['admin.confirm.continue']);
        expect(document.activeElement).toBe(link());
    });

    it("runs the passkey ceremony at the door's address and goes where the server says", async () => {
        passkeyApi.login.mockResolvedValue('/admin/brukere?page=2');
        const host = await confirmPage(true);

        passkeyButton(host)!.click();

        await vi.waitFor(() => expect(inertia.visits).toHaveLength(1));
        expect(passkeyApi.login.mock.calls[0]![1]).toMatchObject({ at: '/admin/confirm/passkey' });
        expect(inertia.visits[0]!.url).toBe('/admin/brukere?page=2');
    });

    it.each([
        ['refused', 'account.error.passkey'],
        ['cancelled', 'account.error.passkey'],
        ['throttled', 'account.error.throttled'],
    ] as const)('says why a passkey did not open it: %s', async (reason, key) => {
        passkeyApi.login.mockRejectedValue(new PasskeyError(reason));
        const host = await confirmPage(true);

        passkeyButton(host)!.click();

        await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(nb[key]));
        expect(passkeyButton(host)!.getAttribute('aria-disabled')).toBe('false');
        expect(inertia.visits).toHaveLength(0);
    });
});

describe('the frame of the panel', () => {
    it('lists the modules and marks the one that is open', async () => {
        inertia.page.url = '/admin?x=1';

        const series = { from: '2026-10-01', accounts: [0], trips: [0], km: [0] };
        const figures = { accounts: 1, new: 0, active: 0, banned: 0 };
        const host = mountPage(Dashboard, {
            ...AUTH,
            figures,
            daily: series,
            monthly: series,
            counted_at: '2026-10-01T10:00:00.000Z',
            settings: { registration_open: true },
        });
        await nextTick();

        const nav = host.querySelector(`nav[aria-label="${nb['admin.nav.label']}"]`)!;
        const link = nav.querySelector('a')!;
        expect(link.getAttribute('href')).toBe('/admin');
        expect(link.textContent).toContain(nb['admin.nav.overview']);
        expect(link.getAttribute('aria-current')).toBe('page');
        expect(host.querySelector('h1')!.textContent).toBe(nb['admin.title']);
    });
});

describe('the way in from the profile', () => {
    const settings = { share_hide_ends_m: 200, share_gpx: false, accept_friend_requests: true };

    it('is drawn for an administrator and for nobody else', async () => {
        for (const [admin, expected] of [
            [true, '/admin'],
            [false, undefined],
        ] as const) {
            const host = mountPage(Profile, { ...AUTH, passkeys: [], signIns: [], settings, admin });
            await nextTick();

            const link = host.querySelector('[data-testid="profile-admin"]');
            expect(link?.getAttribute('href')).toBe(expected);
        }
    });
});
