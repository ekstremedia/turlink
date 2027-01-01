// The account screens in jsdom: the form field, the site header, and the four pages (register, log in, my
// profile, edit profile) with the delete dialog. The server and the Inertia client are stood in for
// (`inertia-stub.ts`): what is tested is the page's side, namely what it sends, what it shows while the request is
// out and how it puts the server's text keys in its own language. A real browser over the real server is
// `tests/browser/account.spec.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { expectAutofill, expectNoAutofill } from './autofill';
import FieldRow from '../../resources/js/components/FieldRow.vue';
import QuietShell from '../../resources/js/components/QuietShell.vue';
import SiteHeader from '../../resources/js/components/SiteHeader.vue';
import TextField from '../../resources/js/components/TextField.vue';
import ForgotPassword from '../../resources/js/pages/account/ForgotPassword.vue';
import Login from '../../resources/js/pages/account/Login.vue';
import Profile from '../../resources/js/pages/account/Profile.vue';
import ProfileEdit from '../../resources/js/pages/account/ProfileEdit.vue';
import Register from '../../resources/js/pages/account/Register.vue';
import ResetPassword from '../../resources/js/pages/account/ResetPassword.vue';
import { h, ref, type Component } from 'vue';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import es from '../../lang/es.json';
import termsRefusal from '../fixtures/api/register-terms.json';
import { inertia } from './inertia-stub';
import { PasskeyError } from '../../resources/js/account/passkeys';
import type { SignIn } from '../../resources/js/account';
import { easing, mountPage, mountVapor, nextTick, unmountPages } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const registrationProof = vi.hoisted(() => vi.fn<(controller: AbortController) => Promise<string>>());
const availableUsername = vi.hoisted(() => vi.fn<(username: string, controller: AbortController) => Promise<string>>());
vi.mock('../../resources/js/account/registration', () => ({ registrationProof, availableUsername }));

// The browser's WebAuthn is not in jsdom: the pages are tested against the helper's answers, and the helper itself
// against a stubbed `navigator.credentials` (`tests/unit/passkeys.test.ts`). Without a test saying otherwise the
// browser has no passkeys, which is what jsdom is.
const passkeyApi = vi.hoisted(() => ({
    supported: vi.fn(() => false),
    autofill: vi.fn(async () => false),
    login: vi.fn(),
    add: vi.fn(),
    confirm: vi.fn(),
    password: vi.fn(),
}));
vi.mock('../../resources/js/account/passkeys', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../resources/js/account/passkeys')>()),
    passkeysSupported: passkeyApi.supported,
    autofillSupported: passkeyApi.autofill,
    loginWithPasskey: passkeyApi.login,
    addPasskey: passkeyApi.add,
    confirmWithPasskey: passkeyApi.confirm,
}));
vi.mock('../../resources/js/account/confirm', () => ({ confirmPassword: passkeyApi.password }));

const LANGUAGES = [{ code: 'nb', name: 'Norsk bokmål', href: '/register' }];
const MARI = { name: 'Mari Eksempel', username: 'mari', email: 'mari@example.com' };
/** What a new account has; a link that never expires has no `share_link_days`. */
const SETTINGS = { share_hide_ends_m: 200, share_gpx: false, share_link_days: 30, accept_friend_requests: true };

beforeEach(() => {
    registrationProof.mockReset();
    availableUsername.mockReset();
    passkeyApi.supported.mockReset().mockReturnValue(false);
    passkeyApi.autofill.mockReset().mockResolvedValue(false);
    passkeyApi.login.mockReset();
    passkeyApi.add.mockReset();
    passkeyApi.confirm.mockReset();
    passkeyApi.password.mockReset();
    inertia.reset();
    localStorage.clear();
    delete document.documentElement.dataset.account;
    // jsdom has the dialog element but not its modal behaviour: the two methods the component calls.
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});
afterEach(() => {
    document.documentElement.removeAttribute('data-account');
});

/** Types `text` into `input` as a person does. */
async function type(input: HTMLInputElement | null, text: string) {
    expect(input).not.toBeNull();
    input!.value = text;
    input!.dispatchEvent(new Event('input', { bubbles: true }));
    await nextTick();
}

const field = (host: HTMLElement, name: string) => host.querySelector<HTMLInputElement>(`input[name="${name}"]`);
const errorOf = (host: HTMLElement, name: string) =>
    host.querySelector(`input[name="${name}"]`)?.closest('.field, .field-row')?.querySelector('.field-error')
        ?.textContent ?? null;
const submitButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
const submit = async (host: HTMLElement) => {
    host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await nextTick();
};

describe('TextField', () => {
    const base = { name: 'email', label: 'E-post', icon: 'mail' };

    it('ties its label and, when there is one, its error to the input', () => {
        const host = mountVapor(TextField, { ...base, error: 'Dette ser ikke ut som en e-postadresse.' });
        const input = host.querySelector('input')!;
        const error = host.querySelector('.field-error')!;

        expect(host.querySelector('label')!.getAttribute('for')).toBe(input.id);
        expect(host.querySelector('label')!.textContent).toBe('E-post');
        expect(input.getAttribute('aria-invalid')).toBe('true');
        expect(input.getAttribute('aria-describedby')).toBe(error.id);
        expect(error.textContent).toBe('Dette ser ikke ut som en e-postadresse.');
        expect(host.querySelector('.field')!.classList.contains('invalid')).toBe(true);
    });

    it('has no error text, no `aria-invalid` and no description without an error', () => {
        const host = mountVapor(TextField, base);
        const input = host.querySelector('input')!;

        expect(host.querySelector('.field-error')).toBeNull();
        expect(input.hasAttribute('aria-invalid')).toBe(false);
        expect(input.hasAttribute('aria-describedby')).toBe(false);
        expect(input.required).toBe(true);
    });

    it('draws its icon in front of the input, hidden from screen readers', () => {
        const svg = mountVapor(TextField, base).querySelector('.control svg')!;

        expect(svg.getAttribute('aria-hidden')).toBe('true');
    });

    it('reports what is typed', async () => {
        const update = vi.fn();
        const host = mountVapor(TextField, { ...base, 'onUpdate:modelValue': update });

        await type(host.querySelector('input'), 'mari@example.com');

        expect(update).toHaveBeenCalledWith('mari@example.com');
    });

    it('shows and hides what is typed in a password, and names the button for what it will do', async () => {
        const host = mountVapor(TextField, {
            name: 'password',
            label: 'Passord',
            icon: 'lock-keyhole',
            type: 'password',
        });
        const input = host.querySelector('input')!;
        const toggle = host.querySelector<HTMLButtonElement>('.control button')!;

        expect(input.type).toBe('password');
        expect(toggle.type).toBe('button');
        expect(toggle.getAttribute('aria-label')).toBe('Vis passord');

        toggle.click();
        await nextTick();
        expect(input.type).toBe('text');
        expect(toggle.getAttribute('aria-label')).toBe('Skjul passord');

        toggle.click();
        await nextTick();
        expect(input.type).toBe('password');
    });

    it('has no such button on a field that is not a password', () => {
        expect(mountVapor(TextField, base).querySelector('.control button')).toBeNull();
    });

    it('says what the value must be under the field, tied to the input, until there is an error in its place', () => {
        const described = (host: HTMLElement) =>
            host.querySelector(`#${CSS.escape(host.querySelector('input')!.getAttribute('aria-describedby')!)}`)!;
        const props = { name: 'password', label: 'Passord', icon: 'lock-keyhole', hint: 'Minst 8 tegn' };

        expect(described(mountVapor(TextField, props)).textContent).toBe('Minst 8 tegn');
        const refused = mountVapor(TextField, { ...props, error: 'For kort' });
        expect(described(refused).textContent).toBe('For kort');
        expect(refused.textContent).not.toContain('Minst 8 tegn');
    });

    it('names the button in the language of the page', () => {
        const host = mountVapor(
            TextField,
            { name: 'password', label: 'Contraseña', icon: 'lock-keyhole', type: 'password' },
            { locale: 'es', messages: es },
        );

        expect(host.querySelector('.control button')!.getAttribute('aria-label')).toBe('Mostrar contraseña');
    });
});

describe('SiteHeader', () => {
    it('has both the guest links and the account link, and leaves the choice to the document', () => {
        const host = mountVapor(SiteHeader, { languages: LANGUAGES });
        const header = host.querySelector('header')!;

        expect(header.querySelector('a.when-guest[href="/logg-inn"]')?.textContent).toBe('Logg inn');
        expect(header.querySelector('a.when-guest[href="/opprett-konto"]')?.textContent).toBe('Opprett konto');
        expect(header.querySelector('a.when-account[href="/profil"]')?.textContent).toBe('Min profil');
        expect(header.querySelector('.brand')?.getAttribute('href')).toBe('/');
        expect(header.querySelector('[data-theme-switch]')).not.toBeNull();
    });

    it('has the account before the language and the theme, as the header of every other page has them', () => {
        const end = mountVapor(SiteHeader, { languages: LANGUAGES }).querySelector('.header-end')!;

        // A visitor meets what repeats in the same order everywhere (WCAG 3.2.3; landing.html, QuietShell.vue).
        const order = [...end.querySelectorAll('a[class], summary, [data-theme-switch], .burger')];
        expect(order.map((control) => control.classList[0])).toEqual([
            'login',
            'btn',
            'btn',
            'square',
            'square',
            'square',
        ]);
        expect(order[3]!.tagName).toBe('SUMMARY');
        expect(order[4]!.hasAttribute('data-theme-switch')).toBe(true);
    });

    it('links in the language of the page', () => {
        const header = mountVapor(SiteHeader, { languages: LANGUAGES }, { locale: 'es', messages: es }).querySelector(
            'header',
        )!;

        expect(header.querySelector('.brand')?.getAttribute('href')).toBe('/es');
        expect(header.querySelector('nav a[href="/es/rediger-kart"]')).not.toBeNull();
        // The map is one of the site's main places, in the header on every page that has one.
        expect(header.querySelector('nav a[href="/es/kart/"]')?.textContent).toBe('Mapa');
        expect(header.querySelector('a.when-guest[href="/es/logg-inn"]')).not.toBeNull();
        expect(header.querySelector('a.when-account[href="/es/profil"]')).not.toBeNull();
    });

    it('keeps the hint of this device true to what the server says of the visitor', async () => {
        inertia.page.props = { auth: { user: MARI } };
        mountVapor(SiteHeader, { languages: LANGUAGES });
        expect(localStorage.getItem('turlink-account')).toBe('1');
        expect(document.documentElement.dataset.account).toBe('');

        // Logged out elsewhere, or the account was deleted: the next page says so.
        inertia.page.props = { auth: { user: null } };
        await nextTick();
        expect(localStorage.getItem('turlink-account')).toBeNull();
        expect(document.documentElement.dataset.account).toBeUndefined();
    });

    it('leaves the hint alone on a page that shares no `auth` (the tool, which is the same for everyone)', () => {
        localStorage.setItem('turlink-account', '1');
        document.documentElement.dataset.account = '';
        inertia.page.props = {};

        mountVapor(SiteHeader, { languages: LANGUAGES });

        expect(localStorage.getItem('turlink-account')).toBe('1');
        expect(document.documentElement.dataset.account).toBe('');
    });

    it('opens the menu and the about text as dialogs, and closes them from their own button', async () => {
        const host = mountVapor(SiteHeader, { languages: LANGUAGES });
        const dialogs = host.querySelectorAll('dialog');
        const [menu, about] = [dialogs[0]!, dialogs[1]!];
        expect(menu.hasAttribute('open')).toBe(false);

        host.querySelector<HTMLButtonElement>('button.burger')!.click();
        await nextTick();
        expect(menu.hasAttribute('open')).toBe(true);
        expect(menu.querySelector('h2')!.textContent).toBe('Meny');
        // Home, Map, the GPX tool, and the three account links (one set shown by the device's hint).
        expect(menu.querySelectorAll('nav a').length).toBe(6);

        // About is opened from the menu: the menu goes away and one dialog is open at a time.
        [...menu.querySelectorAll('button')].find((button) => button.textContent === 'Om TurLink')!.click();
        await nextTick();
        expect(menu.hasAttribute('open')).toBe(false);
        expect(about.hasAttribute('open')).toBe(true);
        expect(about.querySelector('a.btn')!.getAttribute('href')).toBe('/rediger-kart#example');
        expect(about.querySelector('a[href="/personvern"]')?.textContent).toContain(nb['nav.about_privacy']);
        expect(about.querySelector('a[href="/vilkar"]')?.textContent).toContain(nb['nav.about_terms']);
        expect(about.querySelector('a[href="/tilgjengelighet"]')?.textContent).toContain(nb['nav.about_accessibility']);

        about.querySelector<HTMLButtonElement>('button[aria-label="Lukk"]')!.click();
        await nextTick();
        expect(about.hasAttribute('open')).toBe(false);
    });
});

describe('Register', () => {
    const mount = (locale = 'nb', open = true, termsVersion: string | null = null, altchaRequired = false) =>
        mountPage(
            Register,
            { languages: LANGUAGES, auth: { user: null }, open, termsVersion, altchaRequired },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );

    it.each([
        ['  Åse Nord ', 'aasenord'],
        ['A\u030Ase Nord', 'aasenord'],
        ['MØÆ ß', 'moaess'],
        ['Anne--Líse Nord', 'annelisenord'],
        ['...Straße_42...', 'strasse42'],
        ['ABCDEFGHIJKLMNOPQRSTUVW-xyz', 'abcdefghijklmnopqrstuvwx'],
        ['ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwx'],
        ['Bo Nord', 'bonord'],
        ['B Ø', ''],
        ['山田 太郎', ''],
        ['  ', ''],
    ])('suggests an editable username locally after leaving the name %s', async (name, expected) => {
        const host = mount();
        const input = field(host, 'name')!;
        const username = field(host, 'username')!;
        input.focus();
        await type(input, name);
        expect(username.value).toBe('');
        username.focus();
        await nextTick();
        expect(username.value).toBe(expected);
        expect(input.value).toBe(name);
        expect(availableUsername).not.toHaveBeenCalled();
        expect(registrationProof).not.toHaveBeenCalled();
        expect(inertia.visits).toHaveLength(0);
    });

    it('keeps a username the person entered or deliberately cleared', async () => {
        const host = mount('nb', true, null, true);
        const input = field(host, 'name')!;
        const username = field(host, 'username')!;
        for (const choice of ['walker_42', '']) {
            await type(username, choice);
            input.focus();
            await type(input, 'Mari Eksempel');
            username.focus();
            await nextTick();
            expect(username.value).toBe(choice);
        }
        expect(availableUsername).not.toHaveBeenCalled();
        registrationProof.mockResolvedValueOnce('signup-proof');
        await submit(host);
        expect(inertia.visits[0]!.data.username).toBe('');
    });

    it('shows the full-name suggestion immediately and fills an available alternative only while untouched', async () => {
        const host = mount('nb', true, null, true);
        const pending = Promise.withResolvers<string>();
        availableUsername.mockReturnValueOnce(pending.promise);
        const name = field(host, 'name')!;
        const username = field(host, 'username')!;
        name.focus();
        await type(name, 'Åse Nord');
        expect(availableUsername).not.toHaveBeenCalled();
        username.focus();
        await nextTick();
        expect(username.value).toBe('aasenord');
        expect(availableUsername).toHaveBeenCalledExactlyOnceWith('aasenord', expect.any(AbortController));
        pending.resolve('aasenord0482');
        await nextTick();
        await nextTick();
        expect(username.value).toBe('aasenord0482');
        name.focus();
        await type(name, 'Another name');
        username.focus();
        await nextTick();
        expect(username.value).toBe('aasenord0482');
        expect(availableUsername).toHaveBeenCalledTimes(1);
    });

    it.each(['edit', 'clear', 'rename', 'submit', 'leave'])(
        'cancels the username check on %s and ignores a late result',
        async (action) => {
            const host = mount('nb', true, null, true);
            const pending = Promise.withResolvers<string>();
            availableUsername.mockReturnValueOnce(pending.promise);
            const name = field(host, 'name')!;
            const username = field(host, 'username')!;
            name.focus();
            await type(name, 'Åse Nord');
            username.focus();
            await nextTick();
            const controller = availableUsername.mock.calls[0]![1];
            if (action === 'edit') await type(username, 'walker_42');
            if (action === 'clear') await type(username, '');
            if (action === 'rename') await type(name, 'Kari Nord');
            if (action === 'submit') {
                registrationProof.mockResolvedValueOnce('signup-proof');
                await submit(host);
                expect(inertia.visits[0]!.data).toMatchObject({ username: 'aasenord', altcha: 'signup-proof' });
            }
            if (action === 'leave') unmountPages();
            expect(controller.signal.aborted).toBe(true);
            const before = username.value;
            pending.resolve('aasenord0482');
            await nextTick();
            await nextTick();
            expect(username.value).toBe(before);
        },
    );

    it('skips very short suggestions and lets registration validate a local suggestion when offline', async () => {
        const host = mount('nb', true, null, true);
        const name = field(host, 'name')!;
        const username = field(host, 'username')!;
        name.focus();
        await type(name, 'Li');
        username.focus();
        await nextTick();
        expect(availableUsername).not.toHaveBeenCalled();
        availableUsername.mockRejectedValueOnce(new Error('offline'));
        name.focus();
        await type(name, 'Li Nord');
        username.focus();
        await nextTick();
        expect(username.value).toBe('linord');
        expect(host.querySelector('[role="alert"]')).toBeNull();
        registrationProof.mockResolvedValueOnce('signup-proof');
        await submit(host);
        expect(inertia.visits[0]!.data).toMatchObject({ username: 'linord', altcha: 'signup-proof' });
    });

    it('asks for one local check only on submit and sends a fresh result after a refusal', async () => {
        const host = mount('en', true, null, true);
        const pending = Promise.withResolvers<string>();
        registrationProof.mockReturnValueOnce(pending.promise).mockResolvedValueOnce('another-proof');
        expect(host.querySelector('.enter-note')!.textContent!.trim()).toBe(en['account.register.private']);
        expect(host.textContent).not.toMatch(/altcha/i);
        await type(field(host, 'email'), 'test@example.com');
        expect(registrationProof).not.toHaveBeenCalled();
        await submit(host);
        await submit(host);
        expect(registrationProof).toHaveBeenCalledTimes(1);
        expect(submitButton(host).disabled).toBe(true);
        expect(submitButton(host).textContent).toContain(en['account.register.checking']);
        expect(host.textContent).not.toMatch(/altcha/i);
        expect(inertia.visits).toHaveLength(0);
        pending.resolve('first-proof');
        await nextTick();
        expect(inertia.visits[0]!.data.altcha).toBe('first-proof');
        expect(submitButton(host).disabled).toBe(true);
        inertia.visits[0]!.refuse({ altcha: 'account.error.altcha' });
        await nextTick();
        expect(host.querySelector('[role="alert"]')!.textContent).toBe(en['account.error.altcha']);
        await submit(host);
        expect(inertia.visits[1]!.data).toMatchObject({ email: 'test@example.com', altcha: 'another-proof' });
    });

    it('keeps the form local after a failed check and lets the person retry', async () => {
        const host = mount('nb', true, null, true);
        registrationProof.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('fresh-proof');
        await type(field(host, 'username'), 'walker');
        await submit(host);
        await nextTick();
        expect(inertia.visits).toHaveLength(0);
        expect(host.querySelector('[role="alert"]')!.textContent).toBe(nb['account.error.altcha']);
        expect(submitButton(host).disabled).toBe(false);
        await submit(host);
        expect(inertia.visits[0]!.data).toMatchObject({ username: 'walker', altcha: 'fresh-proof' });
    });

    it('says that the account is being made in a region that is there from the start, and not inside the button', async () => {
        const host = mount('nb', true, null, true);
        registrationProof.mockReturnValueOnce(Promise.withResolvers<string>().promise);
        const region = host.querySelector('form [role="status"]')!;
        expect(region.textContent).toBe('');
        expect(region.closest('button')).toBeNull();
        expect(submitButton(host).querySelector('[aria-live], [role]')).toBeNull();

        await submit(host);

        expect(region.isConnected).toBe(true);
        expect(region.textContent).toBe(nb['account.register.checking']);
    });

    it('gives the focus back to the button when the local check fails', async () => {
        const host = mount('nb', true, null, true);
        registrationProof.mockRejectedValueOnce(new Error('offline'));
        submitButton(host).focus();
        submitButton(host).click();
        await nextTick();
        (document.activeElement as HTMLElement).blur();
        await settle();

        expect(document.activeElement).toBe(submitButton(host));
    });

    it('cancels the check when leaving and ignores a late result', async () => {
        const host = mount('nb', true, null, true);
        const pending = Promise.withResolvers<string>();
        registrationProof.mockReturnValueOnce(pending.promise);
        await submit(host);
        unmountPages();
        expect(registrationProof.mock.calls[0]![0].signal.aborted).toBe(true);
        pending.resolve('late-proof');
        await nextTick();
        expect(inertia.visits).toHaveLength(0);
    });

    it('links both documents without asking anyone to agree to a draft', () => {
        const host = mount('en');
        for (const document of ['personvern', 'vilkar']) {
            const link = host.querySelector(`form a[href="/en/${document}"]`)!;
            expect(
                link.compareDocumentPosition(host.querySelector('form input')!) & Node.DOCUMENT_POSITION_FOLLOWING,
            ).toBeTruthy();
            expect(link.getAttribute('target')).toBe('_blank');
            expect(link.getAttribute('rel')).toContain('noreferrer');
        }
        expect(host.querySelector('form input[type="checkbox"]')).toBeNull();
    });

    it('only submits the displayed terms version after a separate, affirmative choice', async () => {
        const host = mount('en', true, '2026-12-26');
        const checkbox = field(host, 'terms_version')!;
        expect(checkbox.checked).toBe(false);
        expect(checkbox.labels![0]!.textContent).toContain('2026-12-26');
        await submit(host);
        expect(inertia.visits[0]!.data.terms_version).toBe('');
        // Inertia shows the first message for each field. The API sends the whole list.
        inertia.visits[0]!.refuse({ terms_version: termsRefusal.errors.terms_version[0]! });
        await nextTick();
        await nextTick();
        expect(document.activeElement).toBe(checkbox);
        expect(checkbox.getAttribute('aria-describedby')).toBe('terms-error');
        expect(host.querySelector('#terms-error')!.textContent).toContain(en['account.error.terms']);
        checkbox.click();
        await submit(host);
        expect(inertia.visits[1]!.data.terms_version).toBe('2026-12-26');
        inertia.visits[1]!.refuse({});
        checkbox.click();
        await submit(host);
        expect(inertia.visits[2]!.data.terms_version).toBe('');
    });

    it.each([
        ['nb', true, nb, '/logg-inn'],
        ['nb', false, nb, '/logg-inn'],
        ['en', true, en, '/en/logg-inn'],
        ['en', false, en, '/en/logg-inn'],
    ] as const)('offers login below the signup heading in %s (open: %s)', (locale, open, messages, href) => {
        const host = mount(locale, open);
        const prompt = host.querySelector(`${open ? 'form' : '.enter-dead'} > h1 + .enter-switch`);
        expect(prompt).not.toBeNull();
        expect(prompt!.textContent).toContain(messages['account.register.has_account']);
        const link = prompt!.querySelector('a')!;
        expect(link.getAttribute('href')).toBe(href);
        expect(link.textContent!.trim()).toBe(messages['nav.login']);
        expect(host.querySelectorAll('.quiet-head > a')).toHaveLength(1);
        expect(host.querySelector('.quiet-head .brand')!.getAttribute('href')).toBe(locale === 'en' ? '/en' : '/');
    });

    it('explains why there is no form while registration is closed', () => {
        const host = mount('nb', false);

        expect(host.querySelector('h1')!.textContent).toBe('Opprett konto');
        expect(host.textContent).toContain(nb['account.error.registration_closed']);
        expect(host.querySelector('form')).toBeNull();
        expect(host.querySelector('input')).toBeNull();
    });

    it('has the four fields, each with its label, and a button that creates the account', () => {
        const host = mount();

        expect(host.querySelector('h1')!.textContent).toBe('Opprett konto');
        for (const [name, label, type, autocomplete] of [
            ['name', 'Navn', 'text', 'name'],
            ['username', 'Brukernavn', 'text', 'username'],
            ['email', 'E-post', 'email', 'email'],
            ['password', 'Passord', 'password', 'new-password'],
        ]) {
            const input = field(host, name!)!;
            expectAutofill(input, autocomplete!);
            expect(input.type, name).toBe(type);
            expect(input.closest('.field-row')!.querySelector('label')!.textContent, name).toBe(label);
        }
        // The keyboard writes a name with capitals, and nothing longer than the server takes.
        expect(field(host, 'name')!.getAttribute('autocapitalize')).toBe('words');
        expect(field(host, 'username')!.getAttribute('autocapitalize')).toBe('none');
        expect([field(host, 'name')!.maxLength, field(host, 'username')!.maxLength]).toEqual([95, 24]);
        expect(host.querySelector('.field-hint')!.textContent).toBe('Minst 8 tegn');
        expect(submitButton(host).textContent!.trim()).toBe('Opprett konto');
        // Texts and links, not browser bubbles in the browser's language.
        expect(host.querySelector('form')!.noValidate).toBe(true);
    });

    it('sends the four fields as typed to /register, and cannot be sent twice while it is out', async () => {
        const host = mount();
        await type(field(host, 'name'), 'Ola Eksempel');
        await type(field(host, 'username'), 'Ola_E');
        await type(field(host, 'email'), 'ola@example.com');
        await type(field(host, 'password'), 'correct-horse');

        await submit(host);

        expect(registrationProof).not.toHaveBeenCalled();
        expect(inertia.visits).toHaveLength(1);
        expect(inertia.visits[0]).toMatchObject({
            method: 'post',
            url: '/register',
            // As typed: the server lower-cases the handle and the address, which is its rule and not the page's.
            data: { name: 'Ola Eksempel', username: 'Ola_E', email: 'ola@example.com', password: 'correct-horse' },
        });
        expect(submitButton(host).disabled).toBe(true);

        inertia.visits[0]!.refuse({});
        await nextTick();
        expect(submitButton(host).disabled).toBe(false);
    });

    it('shows each error under its own field in the language of the page, and puts the focus on the first', async () => {
        const host = mount();
        await submit(host);

        inertia.visits[0]!.refuse({
            username: 'account.error.username_taken',
            password: 'account.error.password_short',
        });
        await nextTick();
        await nextTick();

        expect(errorOf(host, 'username')).toBe('Brukernavnet er opptatt.');
        expect(errorOf(host, 'password')).toBe('Passordet må ha minst 8 tegn.');
        expect(errorOf(host, 'name')).toBeNull();
        expect(errorOf(host, 'email')).toBeNull();
        const username = field(host, 'username')!;
        expect(username.getAttribute('aria-invalid')).toBe('true');
        expect(username.getAttribute('aria-describedby')).toBe(host.querySelector('.field-error')!.id);
        expect(document.activeElement).toBe(username);
    });

    it('speaks English when the page is in English', async () => {
        const host = mount('en');
        expect(host.querySelector('h1')!.textContent).toBe('Create account');

        await submit(host);
        expect(inertia.visits[0]!.url).toBe('/en/register');
        inertia.visits[0]!.refuse({ email: 'account.error.email_taken' });
        await nextTick();
        expect(errorOf(host, 'email')).toBe('An account with this email address already exists.');
    });

    it('shows a message that is not one of its keys as it came', async () => {
        const host = mount();
        await submit(host);

        inertia.visits[0]!.refuse({ email: 'The email must be a valid email address.' });
        await nextTick();

        expect(errorOf(host, 'email')).toBe('The email must be a valid email address.');
    });
});

describe('QuietShell', () => {
    const shell = (props = {}) => mountVapor(QuietShell, { languages: LANGUAGES, ...props });

    it('keeps the brand, languages and theme together in the header', () => {
        const host = shell();

        expect(host.querySelector('.quiet-head .brand')!.getAttribute('href')).toBe('/');
        expect(host.querySelectorAll('.quiet-head > a')).toHaveLength(1);
        expect(host.querySelectorAll('.quiet-head [data-theme-switch]')).toHaveLength(1);
        expect(host.querySelector('.quiet-foot .lang, .quiet-foot [data-theme-switch]')).toBeNull();
        const trigger = host.querySelector('.quiet-head .lang summary.square')!;
        expect(trigger.querySelector('.sr-only')!.textContent).toBe('Språk: Norsk bokmål');
        expect(trigger.querySelector('svg')).toBeNull();
    });

    it('keeps the hint of this device true to what the server says of the visitor, as the site header does', async () => {
        inertia.page.props = { auth: { user: MARI } };
        shell();
        expect(localStorage.getItem('turlink-account')).toBe('1');

        // An expired session: the login page is the first to know.
        inertia.page.props = { auth: { user: null } };
        await nextTick();
        expect(localStorage.getItem('turlink-account')).toBeNull();
        expect(document.documentElement.dataset.account).toBeUndefined();
    });

    it('opens the four languages as plain links and closes them on Escape and on a press outside', async () => {
        const all = ['nb', 'nn', 'en', 'es'].map((code) => ({ code, name: code.toUpperCase(), href: `/${code}` }));
        const host = shell({ languages: all });
        const list = host.querySelector<HTMLDetailsElement>('.lang')!;
        const links = [...list.querySelectorAll('a')];
        expect(links.map((a) => [a.getAttribute('href'), a.lang, a.hreflang])).toEqual(
            all.map(({ code, href }) => [href, code, code]),
        );
        expect(links.map((a) => a.getAttribute('aria-current'))).toEqual(['page', null, null, null]);
        expect(links.map((a) => a.textContent)).toEqual(all.map(({ name }) => name));
        expect(list.querySelectorAll('a svg')).toHaveLength(1);
        expect(links[0]!.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');

        const open = async () => {
            list.open = true;
            list.dispatchEvent(new Event('toggle'));
            await nextTick();
        };
        await open();
        links[1]!.focus();
        links[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await nextTick();
        expect(list.open).toBe(false);
        expect(document.activeElement).toBe(list.querySelector('summary'));

        await open();
        list.querySelector('ul')!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        await nextTick();
        expect(list.open).toBe(true);
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        await nextTick();
        expect(list.open).toBe(false);
    });
});

describe('FieldRow', () => {
    it('ties its label and its error to the input', async () => {
        const host = mountVapor(FieldRow, {
            name: 'email',
            label: 'E-post',
            type: 'email',
            autocomplete: 'username webauthn',
            error: 'Skriv en e-postadresse.',
        });
        const input = field(host, 'email')!;

        expect(host.querySelector('label')!.htmlFor).toBe(input.id);
        expect(input.getAttribute('aria-invalid')).toBe('true');
        const error = host.querySelector(`#${CSS.escape(input.getAttribute('aria-describedby')!)}`)!;
        expect(error.textContent).toBe('Skriv en e-postadresse.');
        expect(host.querySelector('.field-row')!.classList).toContain('invalid');
        expect(host.querySelector('button')).toBeNull();
    });

    it('says nothing of an error there is none of, and shows and hides what is typed in a password', async () => {
        const host = mountVapor(FieldRow, {
            name: 'password',
            label: 'Passord',
            type: 'password',
            autocomplete: 'current-password',
        });
        const input = field(host, 'password')!;
        expect(input.hasAttribute('aria-invalid')).toBe(false);
        expect(input.hasAttribute('aria-describedby')).toBe(false);

        const eye = host.querySelector('button')!;
        expect(eye.getAttribute('aria-label')).toBe(nb['account.password.show']);
        eye.click();
        await nextTick();
        expect(input.type).toBe('text');
        expect(eye.getAttribute('aria-label')).toBe(nb['account.password.hide']);
        // A password manager still knows the field for what it is.
        expect(input.getAttribute('autocomplete')).toBe('current-password');
    });

    it('says what a value must be, tied to the input, until there is an error in its place', () => {
        const row = { name: 'password', label: 'Passord', type: 'password', hint: 'Minst 8 tegn' };
        const said = (host: HTMLElement) =>
            host.querySelector(`#${CSS.escape(field(host, 'password')!.getAttribute('aria-describedby')!)}`)!
                .textContent;
        const hinted = mountVapor(FieldRow, row);
        expect(said(hinted)).toBe('Minst 8 tegn');
        expect(field(hinted, 'password')!.hasAttribute('aria-invalid')).toBe(false);

        const refused = mountVapor(FieldRow, { ...row, error: 'Passordet må ha minst 8 tegn.' });
        expect(said(refused)).toBe('Passordet må ha minst 8 tegn.');
        expect(refused.textContent).not.toContain('Minst 8 tegn');
    });

    it('asks password managers to leave a field alone that names no autocomplete', () => {
        const host = mountVapor(FieldRow, { name: 'email', label: 'E-post', type: 'email' });

        expectNoAutofill(field(host, 'email')!);
    });
});

describe('A refused field', () => {
    for (const [what, component] of Object.entries({ FieldRow, TextField })) {
        it(`is said at once where the focus already is, and only there (${what})`, async () => {
            const error = ref<string>();
            const host = mountPage({
                render: () =>
                    ['email', 'password'].map((name) =>
                        h(component as never, { name, label: name, type: 'text', icon: 'mail', error: error.value }),
                    ),
            });
            const said = (name: string) =>
                host.querySelector(`#${CSS.escape(field(host, name)!.getAttribute('aria-describedby')!)}`)!;
            field(host, 'password')!.focus();

            error.value = 'Feil passord.';
            await nextTick();

            // Enter in the field leaves the focus there, and a screen reader reads a description only as it arrives.
            expect([said('password').textContent, said('password').getAttribute('role')]).toEqual([
                'Feil passord.',
                'alert',
            ]);
            // The other one is read when the focus comes to it: two alerts at once would talk over each other.
            expect(said('email').hasAttribute('role')).toBe(false);
        });
    }
});

describe('Login', () => {
    const mount = (locale = 'nb', canRegister = true) =>
        mountPage(
            Login,
            { languages: LANGUAGES, canRegister, canReset: false, auth: { user: null } },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );

    it('has an email and a password field and a button that logs in', () => {
        const host = mount();

        expect(host.querySelector('h1')!.textContent).toBe('Logg inn');
        expect(field(host, 'email')!.type).toBe('email');
        expect(field(host, 'email')!.getAttribute('autocomplete')).toBe('username webauthn');
        expect(
            host.querySelector('input:is(.keeper-ignore, [data-1p-ignore], [data-bwignore], [data-lpignore])'),
        ).toBeNull();
        expect(field(host, 'password')!.getAttribute('autocomplete')).toBe('current-password');
        expect(host.querySelector('input[name="name"]')).toBeNull();
        expect(submitButton(host).textContent!.trim()).toBe('Logg inn');
    });

    it.each([
        ['nb', nb, '/opprett-konto'],
        ['en', en, '/en/opprett-konto'],
    ] as const)('offers signup below the login heading and before the fields in %s', (locale, messages, href) => {
        const host = mount(locale);
        const prompt = host.querySelector('form > h1 + .enter-switch');
        expect(prompt).not.toBeNull();
        expect(prompt!.nextElementSibling).toBe(host.querySelector('form .field-group'));
        expect(prompt!.textContent).toContain(messages['account.login.no_account']);
        const link = prompt!.querySelector('a')!;
        expect(link.getAttribute('href')).toBe(href);
        expect(link.textContent!.trim()).toBe(messages['nav.register']);
        expect(host.querySelectorAll('.quiet-head > a')).toHaveLength(1);
        expect(host.querySelector('.quiet-head .brand')!.getAttribute('href')).toBe(locale === 'en' ? '/en' : '/');
    });

    it('omits the signup prompt and link when registration is closed', () => {
        const host = mount('en', false);
        expect(host.querySelector('.enter-switch')).toBeNull();
        expect(host.querySelector('a[href="/en/register"]')).toBeNull();
        expect(host.querySelector('form')!.textContent).not.toContain(en['account.login.no_account']);
    });

    it('sends the email and the password to /login in the language of the page', async () => {
        const host = mount('en');
        await type(field(host, 'email'), 'mari@example.com');
        await type(field(host, 'password'), 'correct-horse');

        await submit(host);

        expect(inertia.visits[0]).toMatchObject({
            method: 'post',
            url: '/en/login',
            data: { email: 'mari@example.com', password: 'correct-horse' },
        });
        expect(submitButton(host).disabled).toBe(true);
    });

    it('shows the one answer for a wrong email or password on the email field and empties the password', async () => {
        const host = mount();
        await type(field(host, 'email'), 'mari@example.com');
        await type(field(host, 'password'), 'wrong-horse');
        await submit(host);

        inertia.visits[0]!.refuse({ email: 'account.error.credentials' });
        await nextTick();
        await nextTick();

        expect(errorOf(host, 'email')).toBe('E-postadressen eller passordet stemmer ikke.');
        expect(field(host, 'email')!.value).toBe('mari@example.com');
        expect(field(host, 'password')!.value).toBe('');
        expect(document.activeElement).toBe(field(host, 'email'));
        expect(submitButton(host).disabled).toBe(false);
    });

    it('says when there have been too many tries', async () => {
        const host = mount();
        await submit(host);

        inertia.visits[0]!.refuse({ email: 'account.error.throttled' });
        await nextTick();

        expect(errorOf(host, 'email')).toBe('For mange forsøk. Vent litt og prøv igjen.');
    });
});

describe('The forgotten password on Log in', () => {
    const mount = (canReset: boolean, locale = 'nb') =>
        mountPage(
            Login,
            { languages: LANGUAGES, canRegister: true, canReset, auth: { user: null } },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );
    const forgot = (host: HTMLElement) => host.querySelector<HTMLAnchorElement>('.enter-forgot a');

    it('is offered under the password, in the language of the page, only where the site can send the link', () => {
        const link = forgot(mount(true, 'en'))!;

        expect(link.getAttribute('href')).toBe('/en/glemt-passord');
        expect(link.textContent!.trim()).toBe(en['account.login.forgot']);
        expect(forgot(mount(false))).toBeNull();
    });

    it('brings the typed address along once, and not in the web address', async () => {
        // A listener makes the stub's link start a visit instead of navigating jsdom.
        inertia.before.add(() => {});
        const host = mount(true);
        await type(field(host, 'email'), 'mari@example.com');

        forgot(host)!.click();
        expect(forgot(host)!.getAttribute('href')).toBe('/glemt-passord');
        unmountPages();
        const props = { languages: LANGUAGES, auth: { user: null } };

        expect(field(mountPage(ForgotPassword, props), 'email')!.value).toBe('mari@example.com');
        expect(field(mountPage(ForgotPassword, props), 'email')!.value).toBe('');
    });
});

describe('ForgotPassword', () => {
    const mount = (auth: { user: typeof MARI | null } = { user: null }, locale = 'nb') =>
        mountPage(
            ForgotPassword,
            { languages: LANGUAGES, auth },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );

    it('asks for the email address alone, which the browser may fill in', () => {
        const host = mount();

        expect(host.querySelector('h1')!.textContent).toBe(nb['account.forgot.title']);
        expect(host.querySelectorAll('input')).toHaveLength(1);
        expectAutofill(field(host, 'email')!, 'email');
        expect(host.querySelector('[role="status"]')!.textContent!.trim()).toBe('');
    });

    it('sends the address to /forgot-password in the language of the page', async () => {
        const host = mount(undefined, 'en');
        await type(field(host, 'email'), 'mari@example.com');

        await submit(host);

        expect(inertia.visits[0]).toMatchObject({
            method: 'post',
            url: '/en/forgot-password',
            data: { email: 'mari@example.com' },
        });
        expect(submitButton(host).disabled).toBe(true);
    });

    it('says what happens if the address has an account, once the server has answered', () => {
        inertia.page.flash = { notice: 'account.forgot.sent' };

        const host = mount();

        expect(host.querySelector('[role="status"]')!.textContent!.trim()).toBe(nb['account.forgot.sent']);
    });

    it('shows what the server refused on the field and puts the focus there', async () => {
        const host = mount();
        await submit(host);

        inertia.visits[0]!.refuse({ email: 'account.error.email_format' });
        await nextTick();
        await nextTick();

        expect(errorOf(host, 'email')).toBe(nb['account.error.email_format']);
        expect(document.activeElement).toBe(field(host, 'email'));
    });

    it('takes the last answer away as it sends again, so that the same words are said anew', async () => {
        const host = mount();
        const region = host.querySelector('[role="status"]')!;
        const send = async () => {
            await submit(host);
            expect(region.textContent!.trim()).toBe('');
            inertia.page.flash = { notice: 'account.forgot.sent' };
            inertia.visits.at(-1)!.accept();
            await nextTick();
            expect(region.textContent!.trim()).toBe(nb['account.forgot.sent']);
        };

        await send();
        await send();
    });

    it('leads back to Log in, or to the profile of a browser that is signed in', () => {
        const link = (host: HTMLElement) => host.querySelector('.quiet-link')!.getAttribute('href');

        expect(link(mount())).toBe('/logg-inn');
        expect(link(mount({ user: MARI }))).toBe('/profil');
    });
});

describe('ResetPassword', () => {
    const PROPS = {
        languages: LANGUAGES,
        auth: { user: null },
        token: 'the-token',
        email: 'mari@example.com',
        account: 'mari',
        signedInAs: null,
    };
    const mount = (props: Record<string, unknown> = {}, locale = 'nb') =>
        mountPage(ResetPassword, { ...PROPS, ...props }, { locale, ...(locale === 'en' ? { messages: en } : {}) });

    it('lets a password manager save the new password for the address of the link', () => {
        const host = mount();
        const email = field(host, 'email')!;

        expect(email.value).toBe('mari@example.com');
        expect(email.readOnly).toBe(true);
        expect(email.getAttribute('autocomplete')).toBe('username');
        expect(field(host, 'password')!.getAttribute('autocomplete')).toBe('new-password');
        expect(field(host, 'password')!.readOnly).toBe(false);
        expect(
            host.querySelector('input:is(.keeper-ignore, [data-1p-ignore], [data-bwignore], [data-lpignore])'),
        ).toBeNull();
    });

    it('sends the token, the address and the password to /reset-password in the language of the page', async () => {
        const host = mount({}, 'en');
        await type(field(host, 'password'), 'battery-staple');

        await submit(host);

        expect(inertia.visits[0]).toMatchObject({
            method: 'post',
            url: '/en/reset-password',
            data: { token: 'the-token', email: 'mari@example.com', password: 'battery-staple' },
        });
        expect(submitButton(host).disabled).toBe(true);
    });

    it('says a dead link is dead before anything is typed, and leads to a new one', () => {
        const host = mount({ account: null }, 'en');

        expect(host.querySelector('form')).toBeNull();
        expect(host.querySelector('input')).toBeNull();
        expect(host.querySelector('[role="alert"]')!.textContent).toBe(en['account.error.reset_link']);
        const again = host.querySelector('a.btn')!;
        expect(again.getAttribute('href')).toBe('/en/glemt-passord');
        expect(again.textContent!.trim()).toBe(en['account.reset.again']);
    });

    it('says the same of a link that died while the page was open', async () => {
        const host = mount();
        await submit(host);

        inertia.visits[0]!.refuse({ email: 'account.error.reset_link' });
        await nextTick();

        expect(host.querySelector('form')).toBeNull();
        expect(host.querySelector('[role="alert"]')!.textContent).toBe(nb['account.error.reset_link']);
    });

    it.each([
        ['password', 'account.error.password_short'],
        ['email', 'account.error.banned'],
    ] as const)('shows what the server refused on the %s field', async (name, key) => {
        const host = mount();
        await submit(host);

        inertia.visits[0]!.refuse({ [name]: key });
        await nextTick();
        await nextTick();

        expect(errorOf(host, name)).toBe(nb[key]);
        expect(document.activeElement).toBe(field(host, name));
    });

    it('tells a browser signed in to another account whose password it chooses', () => {
        const host = mount({ auth: { user: { ...MARI, username: 'kari' } }, signedInAs: 'kari' });

        expect(host.querySelector('.enter-intro')!.textContent!.trim()).toBe(
            'Du er logget inn som @kari. Her velger du passord for @mari, og du blir værende på din egen konto.',
        );
        expect(host.querySelector('.quiet-link')!.getAttribute('href')).toBe('/profil');
        expect(mount().querySelector('.enter-intro')).toBeNull();
    });

    it('forgets whom the map remembered only when this browser is to be signed in anew', () => {
        const remembered = () => localStorage.getItem('turlink-account-id');
        localStorage.setItem('turlink-account-id', '7');

        mount({ auth: { user: { ...MARI, username: 'kari' } }, signedInAs: 'kari' });
        expect(remembered()).toBe('7');

        // A dead link changes nothing, and names no other account even in a browser signed in to one.
        mount({ auth: { user: MARI }, account: null });
        expect(remembered()).toBe('7');

        mount();
        expect(remembered()).toBeNull();
    });

    // The page's `Referrer-Policy` holds for its whole document, so an Inertia visit would take it along
    // (`tests/browser/password-reset.spec.ts`).
    it('leaves by full page loads: plain links, which the router does not take over', () => {
        // The stub's `Link` tells the listeners when the router takes a click over.
        let taken = 0;
        inertia.before.add(() => taken++);
        const links = (host: HTMLElement) => [...host.querySelectorAll<HTMLAnchorElement>('a.quiet-link, a.btn')];
        const ways = [
            ...links(mount({ account: null }, 'en')),
            ...links(mount({ auth: { user: MARI }, signedInAs: 'mari' })),
        ];

        expect(ways.map((link) => link.getAttribute('href'))).toEqual(['/en/logg-inn', '/en/glemt-passord', '/profil']);
        // A plain event exercises the router without asking jsdom to load a new document.
        for (const link of ways) {
            expect(link.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))).toBe(true);
        }
        expect(taken).toBe(0);
    });
});

describe('Profile', () => {
    const mount = (
        locale = 'nb',
        gravatar?: string,
        emailVerified = true,
        legacyGravatar = false,
        verificationPending = false,
        verificationOffered = true,
        gravatarOffered = true,
    ) =>
        mountPage(
            Profile,
            {
                languages: LANGUAGES,
                auth: { user: MARI },
                passkeys: [],
                signIns: [],
                settings: SETTINGS,
                viewerId: 7,
                gravatar,
                emailVerified,
                verificationOffered,
                verificationPending,
                gravatarOffered,
                legacyGravatar,
                canReset: true,
            },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );
    const dialog = (host: HTMLElement) => host.querySelector<HTMLDialogElement>('main > dialog')!;
    const button = (host: HTMLElement, text: string) =>
        // The page's own, not the one with the same words in the closed dialog.
        [...host.querySelectorAll<HTMLButtonElement>('button')].find(
            (candidate) => candidate.textContent!.trim() === text && !candidate.closest('dialog:not([open])'),
        )!;

    const detail = (host: HTMLElement, key: string) => host.querySelector(`[data-detail="${key}"]`)!;

    it('sends a code only after a press and binds the request to this account', async () => {
        const host = mount('en', undefined, false);
        expect(inertia.visits).toHaveLength(0);
        const send = button(host, en['account.verify.send']);
        send.click();
        await nextTick();
        expect(send.disabled).toBe(true);
        expect(inertia.visits[0]).toMatchObject({
            url: '/en/profile/email-code',
            method: 'post',
            data: {},
            options: { headers: { 'X-Expected-Account': '7' } },
        });
    });

    it('returns a code in the form body only and supports one-time code autofill', async () => {
        const host = mount('en', undefined, false, false, true);
        const confirm = button(host, en['account.verify.submit']);
        expect(confirm.disabled).toBe(true);
        const input = field(host, 'code');
        expect(input?.autocomplete).toBe('one-time-code');
        // A code that is pasted brings the spaces round it, and none of the code may be cut off for them.
        expect(input?.hasAttribute('maxlength')).toBe(false);
        await type(input, ' Example7 ');
        confirm.click();
        await nextTick();
        expect(inertia.visits[0]).toMatchObject({
            url: '/en/profile/email-verification',
            method: 'post',
            data: { code: 'Example7' },
        });
    });

    it('says a wrong code on the field, where it stays, and puts the cursor there', async () => {
        const host = mount('en', undefined, false, false, true);
        const input = field(host, 'code')!;
        await type(input, 'Example7');
        button(host, en['account.verify.submit']).click();
        await nextTick();
        inertia.visits[0]!.refuse({ code: 'account.error.code' });
        await nextTick();
        await nextTick();

        expect(input.getAttribute('aria-invalid')).toBe('true');
        const said = host.querySelector(`#${CSS.escape(input.getAttribute('aria-describedby')!)}`);
        expect(said?.textContent).toBe(en['account.error.code']);
        expect(document.activeElement).toBe(input);

        // A new try starts without the old answer.
        button(host, en['account.verify.submit']).click();
        await nextTick();
        expect(input.hasAttribute('aria-invalid')).toBe(false);
    });

    it('moves the focus to the address once it is confirmed, and back to the button when no answer comes', async () => {
        const host = mount('en', undefined, false, false, true);
        const resend = button(host, en['account.verify.resend']);
        resend.focus();
        resend.click();
        await nextTick();
        resend.blur();
        inertia.visits[0]!.networkError();
        await settle();
        expect(document.activeElement).toBe(resend);

        const form = host.querySelector<HTMLElement>('[data-testid="verify-email"]')!;
        await type(field(host, 'code'), 'Example7');
        const confirm = button(host, en['account.verify.submit']);
        confirm.focus();
        confirm.click();
        await nextTick();
        // The server's answer takes the form away.
        form.remove();
        inertia.visits[1]!.accept();
        await settle();
        expect(document.activeElement).toBe(detail(host, 'email').closest('a'));
    });

    it('hides verification when there is no delivery service', () => {
        const host = mount('en', undefined, false, false, false, false);
        expect(button(host, en['account.verify.send'])).toBeUndefined();
    });

    it('shows whom the page is about, and the things to do', () => {
        const host = mount();

        expect(host.querySelector('h1')!.textContent).toBe('Mari Eksempel');
        expect(host.querySelector('h1')!.className).toBe('');
        expect(detail(host, 'username').textContent).toBe('@mari');
        expect(detail(host, 'email').textContent).toBe('mari@example.com');
        expect(host.querySelector('.me-avatar')!.textContent).toBe('ME');
        expect(host.querySelector('.me-avatar')!.getAttribute('aria-hidden')).toBe('true');
        const edit = host.querySelector('.me-edit')!;
        expect(edit.getAttribute('href')).toBe('/profil/rediger');
        expect(edit.getAttribute('aria-label')).toBe('Rediger profil');
        expect(detail(host, 'email').closest('a')!.getAttribute('href')).toBe('/profil/rediger');
        expect(host.querySelector('.quiet-link')!.getAttribute('href')).toBe('/kart/');
        expect(host.querySelector('.quiet-link')!.textContent).toBe('Til kartet');
        expect(host.querySelector('[data-testid="profile-admin"]')).toBeNull();
        expect(button(host, 'Logg ut')).toBeDefined();
        expect(button(host, 'Slett profil')).toBeDefined();
    });

    it.each([
        ['Mari', 'M'],
        ['  åse  marie   ødegård ', 'ÅØ'],
        ['𝒜da 🥾', '𝒜🥾'],
    ])('draws the first letters of the first and the last word of "%s"', (name, letters) => {
        const host = mountPage(
            Profile,
            {
                languages: LANGUAGES,
                auth: { user: { ...MARI, name } },
                passkeys: [],
                signIns: [],
                settings: SETTINGS,
                viewerId: 7,
            },
            {},
        );

        expect(host.querySelector('.me-avatar')!.textContent).toBe(letters);
    });

    describe('Gravatar is optional and requires a verified address', () => {
        const key = 'e15a7a47-510b-4aa3-9a8b-5833b553bc13';
        const open = async (host: HTMLElement) => {
            host.querySelector<HTMLButtonElement>('[data-testid="profile-gravatar"]')!.click();
            await nextTick();
            return host.querySelector<HTMLDialogElement>('dialog[open]')!;
        };

        it('explains a site restriction without offering a disabled import or a verification detour', async () => {
            const host = mount('en', undefined, false, false, false, true, false);
            const settings = await open(host);
            expect(settings.textContent).toContain(en['account.gravatar.disabled']);
            expect(settings.textContent).not.toContain(en['account.gravatar.info']);
            expect(settings.textContent).not.toContain(en['account.gravatar.verify']);
            expect(settings.textContent).not.toContain(en['account.gravatar.use']);
            expect(inertia.visits).toHaveLength(0);
        });

        it('offers email verification before import and only sends a code on request', async () => {
            const host = mount('en', undefined, false);
            const settings = await open(host);
            expect(settings.textContent).toContain(en['account.gravatar.verify']);
            expect(settings.textContent).not.toContain(en['account.gravatar.info']);
            expect(inertia.visits).toHaveLength(0);
            settings.querySelector<HTMLButtonElement>('.primary')!.click();
            await nextTick();
            expect(settings.open).toBe(false);
            expect(inertia.visits[0]).toMatchObject({ url: '/en/profile/email-code', method: 'post' });
        });

        it('continues an outstanding verification without sending a replacement code', async () => {
            const host = mount('en', undefined, false, false, true);
            const settings = await open(host);
            expect(settings.textContent).toContain(en['account.gravatar.enter_code']);
            settings.querySelector<HTMLButtonElement>('.primary')!.click();
            await nextTick();
            expect(settings.open).toBe(false);
            expect(inertia.visits).toHaveLength(0);
        });

        it('explains when email verification itself is unavailable', async () => {
            const settings = await open(mount('en', undefined, false, false, false, false));
            expect(settings.textContent).toContain(en['account.gravatar.no_verification']);
            expect(settings.querySelector('.primary')).toBeNull();
            expect(inertia.visits).toHaveLength(0);
        });

        it('lets unverified owners delete a quarantined image without showing or fetching it', async () => {
            const host = mount('en', undefined, false, true);
            const settings = await open(host);
            expect(host.querySelector('.me-avatar img')).toBeNull();
            expect(settings.textContent).toContain(en['account.gravatar.title']);
            expect(settings.textContent).toContain(en['account.gravatar.verify']);
            expect(settings.textContent).toContain(en['account.gravatar.legacy']);
            expect(button(host, en['account.gravatar.use'])).toBeUndefined();
            expect(inertia.visits).toHaveLength(0);
            button(host, en['account.gravatar.discard']).click();
            expect(inertia.visits[0]).toMatchObject({ url: '/en/profile/gravatar', method: 'delete' });
        });

        it('keeps the initials until an imported picture loads and explains public use', async () => {
            const host = mount('en', key);
            const avatar = host.querySelector('.me-avatar')!;
            const image = avatar.querySelector('img')!;
            expect(avatar.textContent).toBe('ME');
            expect(image.hidden).toBe(true);
            image.dispatchEvent(new Event('load'));
            await nextTick();
            expect(avatar.textContent).toBe('');
            expect(image.hidden).toBe(false);
            const settings = await open(host);
            expect(settings.textContent).toContain(en['account.gravatar.title']);
            expect(settings.textContent).toContain(en['account.gravatar.info']);
            expect(button(host, en['account.gravatar.remove'])).toBeDefined();
            expect(button(host, en['account.gravatar.refresh'])).toBeDefined();
            expect(inertia.visits).toHaveLength(0);
        });

        it('leaves the picture off until re-enabled, sends no email and prevents a second press', async () => {
            const host = mount('en');
            expect(host.querySelector('img')).toBeNull();
            const settings = await open(host);
            expect(settings.textContent).toContain(en['account.gravatar.info']);
            expect(settings.textContent).toContain(en['account.gravatar.title']);
            expect(settings.textContent).not.toContain(MARI.email);
            expect(button(host, en['account.gravatar.remove'])).toBeUndefined();
            expect(inertia.visits).toHaveLength(0);
            const add = button(host, en['account.gravatar.use']);
            add.click();
            await nextTick();
            expect(add.disabled).toBe(true);
            add.click();
            expect(inertia.visits).toHaveLength(1);
            expect(inertia.visits[0]).toMatchObject({
                url: '/en/profile/gravatar',
                method: 'post',
                data: {},
                options: { headers: { 'X-Expected-Account': '7' } },
            });
            inertia.page.flash = { notice: 'account.gravatar.saved' };
            inertia.visits[0]!.accept();
            await nextTick();
            expect(settings.open).toBe(false);
            expect(host.querySelector('.page-toasts')!.textContent).toBe(en['account.gravatar.saved']);
        });

        it('still lets the owner refresh or turn off Gravatar when no picture is found', async () => {
            const host = mount('nb', key);
            const photo = host.querySelector<HTMLImageElement>('.me-avatar img')!;
            expect(photo.getAttribute('src')).toBe('/avatars/' + key);
            expect(photo.alt).toBe('');
            photo.dispatchEvent(new Event('error'));
            await nextTick();
            expect(host.querySelector('.me-avatar img')).toBeNull();
            expect(host.querySelector('.me-avatar')!.textContent).toBe('ME');
            const settings = await open(host);
            const remove = button(host, nb['account.gravatar.remove']);
            button(host, nb['account.gravatar.refresh']).click();
            await nextTick();
            expect(inertia.visits[0]).toMatchObject({ url: '/profile/gravatar', method: 'post' });
            expect(remove.disabled).toBe(true);
            inertia.visits[0]!.networkError();
            await nextTick();
            expect(settings.querySelector('[role="alert"]')!.textContent).toBe(nb['error.generic']);
            expect(remove.disabled).toBe(false);
            remove.click();
            expect(inertia.visits[1]).toMatchObject({
                url: '/profile/gravatar',
                method: 'delete',
                options: { headers: { 'X-Expected-Account': '7' } },
            });
            inertia.page.flash = { notice: 'account.gravatar.removed' };
            inertia.visits[1]!.accept();
            await nextTick();
            expect(settings.open).toBe(false);
            expect(host.querySelector('.page-toasts')!.textContent).toBe(nb['account.gravatar.removed']);
        });

        it('explains a rate limit and reloads a stale profile without repeating a write', async () => {
            const host = mount('en', key);
            const settings = await open(host);
            button(host, en['account.gravatar.refresh']).click();
            expect(inertia.visits[0]!.httpException!(429)).toBe(false);
            await nextTick();
            expect(settings.querySelector('[role="alert"]')!.textContent).toBe(en['account.error.throttled']);
            button(host, en['account.gravatar.remove']).click();
            expect(inertia.visits[1]!.httpException!(412)).toBe(false);
            expect(inertia.visits[2]).toMatchObject({ url: '/en/profil', method: 'get', options: { replace: true } });
        });

        it.each(['account.gravatar.missing', 'account.gravatar.unavailable'] as const)(
            'keeps the current image after %s',
            async (notice) => {
                const host = mount('en', key);
                await open(host);
                button(host, en['account.gravatar.refresh']).click();
                inertia.page.flash = { notice };
                inertia.visits[0]!.accept();
                await nextTick();
                expect(host.querySelector('.me-avatar img')!.getAttribute('src')).toBe('/avatars/' + key);
                expect(host.querySelector('.page-toasts')!.textContent).toBe(en[notice]);
            },
        );
    });

    it('sets a name of more than 24 characters smaller', () => {
        const named = (name: string) =>
            mountPage(
                Profile,
                {
                    languages: LANGUAGES,
                    auth: { user: { ...MARI, name } },
                    passkeys: [],
                    signIns: [],
                    settings: SETTINGS,
                    viewerId: 7,
                },
                {},
            ).querySelector('h1')!.className;

        expect(named('a'.repeat(24))).toBe('');
        expect(named('a'.repeat(25))).toBe('is-long');
    });

    it('leads an administrator to the panel', () => {
        const host = mountPage(
            Profile,
            {
                languages: LANGUAGES,
                auth: { user: MARI },
                passkeys: [],
                signIns: [],
                settings: SETTINGS,
                viewerId: 7,
                admin: true,
            },
            { locale: 'en', messages: en },
        );

        expect(host.querySelector('[data-testid="profile-admin"]')!.getAttribute('href')).toBe('/en/admin');
    });

    it('shows pending requests on the Friends shortcut with an exact accessible count', () => {
        const host = mountPage(
            Profile,
            {
                languages: LANGUAGES,
                auth: { user: MARI },
                passkeys: [],
                signIns: [],
                settings: SETTINGS,
                viewerId: 7,
                friendRequests: 12,
            },
            { locale: 'en', messages: en },
        );
        const friends = host.querySelector('[data-testid="profile-friends"]')!;
        expect(friends.querySelector('[data-testid="profile-friends-badge"]')?.textContent).toBe('9+');
        expect(friends.querySelector('[aria-live="polite"]')?.textContent).toContain('Pending friend requests (12)');
        expect(mount().querySelector('[data-testid="profile-friends-badge"]')).toBeNull();
    });

    it('groups friends, statistics and saved routes apart from account settings in the current language', () => {
        const nb = mount();
        const en = mount('en');

        const shortcuts = en.querySelector('nav.me-shortcuts')!;
        expect(shortcuts.querySelectorAll('a')).toHaveLength(3);
        expect(shortcuts.querySelector('[data-testid="profile-stats"]')!.getAttribute('href')).toBe('/en/statistikk');
        expect(nb.querySelector('.me-account [data-detail="email"]')).not.toBeNull();
        expect(nb.querySelector('[data-testid="profile-friends"]')!.getAttribute('href')).toBe('/venner');
        expect(nb.querySelector('[data-testid="profile-friends"]')!.textContent!.trim()).toBe('Venner');
        expect(shortcuts.querySelector('[data-testid="profile-friends"]')!.getAttribute('href')).toBe('/en/venner');
        expect(nb.querySelector('[data-testid="profile-plans"]')!.getAttribute('href')).toBe('/rediger-kart#library');
        expect(nb.querySelector('[data-testid="profile-plans"]')!.textContent!.trim()).toBe('Mine ruter');
        expect(shortcuts.querySelector('[data-testid="profile-plans"]')!.getAttribute('href')).toBe(
            '/en/rediger-kart#library',
        );
    });

    it('writes a name as text, never as markup', () => {
        const host = mountPage(
            Profile,
            {
                languages: LANGUAGES,
                auth: { user: { ...MARI, name: '<img src=x onerror=alert(1)>' } },
                passkeys: [],
                signIns: [],
                settings: SETTINGS,
                viewerId: 7,
            },
            {},
        );

        expect(host.querySelector('img')).toBeNull();
        expect(host.querySelector('h1')!.textContent).toBe('<img src=x onerror=alert(1)>');
    });

    describe('the settings', () => {
        const control = (host: HTMLElement, name: string) =>
            host.querySelector<HTMLSelectElement & HTMLInputElement>(`.me-sharing [name="${name}"]`)!;
        const labels = (element: HTMLSelectElement) => [...element.options].map((option) => option.textContent!.trim());
        const chosen = (element: HTMLSelectElement) => element.selectedOptions[0]!.textContent!.trim();
        const choose = async (element: HTMLSelectElement, label: string) => {
            element.selectedIndex = labels(element).indexOf(label);
            element.dispatchEvent(new Event('change', { bubbles: true }));
            await nextTick();
        };
        const showing = (settings: object, locale = 'nb') =>
            mountPage(
                Profile,
                {
                    languages: LANGUAGES,
                    auth: { user: MARI },
                    passkeys: [],
                    signIns: [],
                    settings,
                    viewerId: 7,
                    emailVerified: true,
                    gravatarOffered: true,
                    verificationOffered: true,
                    verificationPending: false,
                    canReset: true,
                },
                { locale, ...(locale === 'en' ? { messages: en } : {}) },
            );
        const answers = vi.fn();
        const bodies = () => answers.mock.calls.map(([, init]) => JSON.parse(init.body));
        const measurement = (host: HTMLElement, field: string) =>
            host.querySelector<HTMLInputElement>(`#body-measurements input[name="${field}"]`)!;
        const enter = async (input: HTMLInputElement, value: string) => {
            input.value = value;
            input.dispatchEvent(new Event('change', { bubbles: true }));
            await settle();
        };

        beforeEach(() => {
            answers.mockReset().mockImplementation(async () => new Response('{}', { status: 200 }));
            vi.stubGlobal('fetch', answers);
        });
        afterEach(() => vi.unstubAllGlobals());

        it('shows optional measurements in the profile language and saves or clears only the edited value', async () => {
            const host = showing({ ...SETTINGS, weight_kg: 71.4 });
            const weight = measurement(host, 'weight_kg');
            const height = measurement(host, 'height_cm');
            expect(weight.labels![0]!.textContent).toBe(nb['account.settings.weight']);
            expect(height.labels![0]!.textContent).toBe(nb['account.settings.height']);
            expectNoAutofill(weight);
            expectNoAutofill(height);
            expect(weight.value).toBe('71,4');
            expect(height.value).toBe('');
            await enter(weight, '71.4');
            expect(weight.value).toBe('71,4');
            expect(answers).not.toHaveBeenCalled();
            await enter(weight, '70,8');
            expect(host.querySelector('.page-toasts[role="status"]')!.textContent).toBe('Lagret');
            await enter(height, '168');
            await enter(weight, '');
            expect(bodies()).toEqual([
                { settings: { weight_kg: 70.8 } },
                { settings: { height_cm: 168 } },
                { settings: { weight_kg: null } },
            ]);
            expect(weight.value).toBe('');
            expect(height.value).toBe('168');
        });

        it('keeps what was typed when it is refused, with the reason tied to the field, and saves none of it', async () => {
            const host = showing({ ...SETTINGS, weight_kg: 77.8, height_cm: 177 }, 'en');
            const weight = measurement(host, 'weight_kg');
            const height = measurement(host, 'height_cm');
            for (const text of ['bad', '77.88', '501']) {
                await enter(weight, text);
                expect(weight.value).toBe(text);
                expect(weight.getAttribute('aria-invalid')).toBe('true');
                expect(host.querySelector('#' + weight.getAttribute('aria-describedby'))!.textContent).toBe(
                    en['account.settings.weight_invalid'],
                );
            }
            // Another wrong value has the same reason, and it is said anew.
            const reason = weight.closest('li')!.querySelector('[role="alert"]');
            await enter(weight, '9999');
            expect(weight.closest('li')!.querySelector('[role="alert"]')).not.toBeNull();
            expect(weight.closest('li')!.querySelector('[role="alert"]')).not.toBe(reason);
            await enter(height, '178.5');
            expect(height.value).toBe('178.5');
            expect(answers).not.toHaveBeenCalled();

            answers.mockRejectedValueOnce(new TypeError('Connection lost'));
            await enter(weight, '78');
            expect(weight.value).toBe('78');
            expect(weight.closest('li')!.querySelector('[role="alert"]')!.textContent).toBe(en['error.generic']);
            await enter(weight, '79.5');
            expect(weight.value).toBe('79.5');
            expect(weight.hasAttribute('aria-invalid')).toBe(false);
            expect(height.getAttribute('aria-invalid')).toBe('true');
        });

        it('starts with what the account has, and offers the choices in words, each row its control’s label', () => {
            const host = mount();

            expect(host.querySelector('.me-sharing h2')!.textContent).toBe('Deling');
            expect(
                [...host.querySelectorAll('.me-sharing label > span:first-child')].map((label) => label.textContent),
            ).toEqual(['Skjul start og slutt', 'Lenken varer', 'Venneforespørsler']);
            expect(labels(control(host, 'share_hide_ends_m'))).toEqual([
                'Skjules ikke',
                '200 m',
                '500 m',
                '1\u00a0000 m',
            ]);
            expect(chosen(control(host, 'share_hide_ends_m'))).toBe('200 m');
            expect(labels(control(host, 'share_link_days'))).toEqual([
                '1 dag',
                '7 dager',
                '30 dager',
                '90 dager',
                '365 dager',
                'For alltid',
            ]);
            expect(chosen(control(host, 'share_link_days'))).toBe('30 dager');
            const friends = control(host, 'accept_friend_requests');
            expect(friends.getAttribute('role')).toBe('switch');
            expect(friends.checked).toBe(true);
            expect(friends.labels).toHaveLength(1);
        });

        it('shows a value the app set that the screens do not offer, and "for ever" for a link without a number', () => {
            const other = showing({ ...SETTINGS, share_hide_ends_m: 300, share_link_days: 14 });
            expect(chosen(control(other, 'share_hide_ends_m'))).toBe('300 m');
            expect(chosen(control(other, 'share_link_days'))).toBe('14 dager');

            const never = showing({ share_hide_ends_m: 200, share_gpx: false, accept_friend_requests: true }, 'en');
            expect(chosen(control(never, 'share_link_days'))).toBe(en['account.settings.never']);
        });

        it('saves each setting by itself the moment it is changed, and says so every time', async () => {
            const host = showing({ ...SETTINGS, share_gpx: true });
            expect(host.querySelector('[name="share_gpx"]')).toBeNull();
            await choose(control(host, 'share_hide_ends_m'), '500 m');
            await settle();
            expect(host.querySelector('.page-toasts[role="status"]')!.textContent).toBe('Lagret');
            await choose(control(host, 'share_link_days'), 'For alltid');
            await settle();
            control(host, 'accept_friend_requests').click();
            await settle();

            expect(bodies()).toEqual([
                { settings: { share_hide_ends_m: 500 } },
                { settings: { share_link_days: null } },
                { settings: { accept_friend_requests: false } },
            ]);
            expect(answers.mock.calls[0]![1].headers['X-Expected-Account']).toBe('7');
            expect(inertia.visits).toHaveLength(0);
        });

        it('puts the old value back when it is refused, with the reason under the row, tied to its control', async () => {
            answers.mockImplementation(
                async () => new Response(JSON.stringify({ message: 'api.error.out_of_range' }), { status: 422 }),
            );
            const host = showing(SETTINGS, 'en');
            const hide = control(host, 'share_hide_ends_m');
            await choose(hide, '500 m');
            expect(chosen(hide)).toBe('500 m');

            // Reading the refusal body can outlast the Vue ticks that show the optimistic choice.
            await vi.waitFor(() => expect(chosen(hide)).toBe('200 m'));
            const reason = hide.closest('li')!.querySelector('[role="alert"]')!;
            expect(reason.textContent).toBe('The value is outside what is allowed.');
            expect(hide.getAttribute('aria-invalid')).toBe('true');
            expect(hide.getAttribute('aria-describedby')).toBe(reason.id);
            expect(host.querySelectorAll('.me-sharing [role="alert"]')).toHaveLength(1);
            expect(host.querySelector('.page-toasts[role="status"]')!.textContent).toBe('');
        });

        it('turns a switch back when there is no answer, and says that something went wrong', async () => {
            answers.mockRejectedValue(new TypeError('Failed to fetch'));
            const host = mount();
            const friends = control(host, 'accept_friend_requests');
            friends.click();
            expect(friends.checked).toBe(false);
            await settle();

            expect(friends.checked).toBe(true);
            expect(friends.closest('li')!.querySelector('[role="alert"]')!.textContent).toBe(nb['error.generic']);
        });
    });

    it('takes the hint away before the logout leaves, and puts it back if the server refuses', async () => {
        localStorage.setItem('turlink-account', '1');
        let hintWhenSent: string | null = 'not asked';
        inertia.onSend = () => (hintWhenSent = localStorage.getItem('turlink-account'));
        const host = mount();

        button(host, 'Logg ut').click();
        await nextTick();

        expect(inertia.visits[0]).toMatchObject({ method: 'post', url: '/logout' });
        // The answer is a full page load of the landing page, which reads the hint as it loads.
        expect(hintWhenSent).toBeNull();
        expect(localStorage.getItem('turlink-account')).toBeNull();

        inertia.visits[0]!.refuse({});
        expect(localStorage.getItem('turlink-account')).toBe('1');
    });

    it('cannot be pressed twice while the logout is out, and works again after a failure of any kind', async () => {
        localStorage.setItem('turlink-account', '1');
        const host = mount();

        button(host, 'Logg ut').click();
        await nextTick();
        expect(button(host, 'Logg ut').disabled).toBe(true);
        button(host, 'Logg ut').click();
        await nextTick();
        expect(inertia.visits).toHaveLength(1);

        // The device is offline: no answer at all. The account is still there, and so is the hint.
        inertia.visits[0]!.networkError();
        await nextTick();
        expect(button(host, 'Logg ut').disabled).toBe(false);
        expect(localStorage.getItem('turlink-account')).toBe('1');
        expect(host.querySelector('.quiet-foot [role="alert"]')!.textContent).toBe(nb['error.generic']);
    });

    it('gives the focus back to "Log out" when no answer comes', async () => {
        const host = mount();
        const logout = button(host, nb['account.profile.logout']);
        logout.focus();
        logout.click();
        await nextTick();
        logout.blur();

        inertia.visits[0]!.networkError();
        await settle();

        expect(document.activeElement).toBe(logout);
    });

    it('puts the hint back when the delete gets no answer, as it does when the server refuses', async () => {
        localStorage.setItem('turlink-account', '1');
        const host = mount();
        button(host, 'Slett profil').click();
        await nextTick();
        await type(field(dialog(host), 'password'), 'correct-horse');
        await submit(dialog(host));
        expect(localStorage.getItem('turlink-account')).toBeNull();

        inertia.visits[0]!.networkError();
        await nextTick();

        expect(localStorage.getItem('turlink-account')).toBe('1');
        expect(dialog(host).querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
        expect(dialog(host).querySelector('[role="alert"]')!.textContent).toBe(nb['error.generic']);
    });

    it('logs out in the language of the page', async () => {
        const host = mount('en');

        button(host, 'Log out').click();
        await nextTick();

        expect(inertia.visits[0]!.url).toBe('/en/logout');
    });

    it('asks before it deletes, in a dialog that wants the password', async () => {
        const host = mount();
        expect(dialog(host).hasAttribute('open')).toBe(false);

        button(host, 'Slett profil').click();
        await nextTick();

        const open = dialog(host);
        expect(open.hasAttribute('open')).toBe(true);
        expect(open.querySelector('h2')!.textContent).toBe('Slett profilen din?');
        expect(open.textContent).toContain('Skriv inn passordet ditt for å bekrefte.');
        // It is to start empty, so password managers keep away.
        expectNoAutofill(field(open, 'password')!, 'current-password');
        expect(open.querySelector<HTMLInputElement>('input[name="password"]')!.type).toBe('password');
        // Nothing has been sent yet.
        expect(inertia.visits).toHaveLength(0);

        [...open.querySelectorAll('button')].find((candidate) => candidate.textContent!.trim() === 'Avbryt')!.click();
        await nextTick();
        expect(open.hasAttribute('open')).toBe(false);
        expect(inertia.visits).toHaveLength(0);
    });

    it('sends the password to DELETE /profile, with the hint taken away first, and goes away on success', async () => {
        localStorage.setItem('turlink-account', '1');
        let hintWhenSent: string | null = 'not asked';
        inertia.onSend = () => (hintWhenSent = localStorage.getItem('turlink-account'));
        const host = mount();
        button(host, 'Slett profil').click();
        await nextTick();
        await type(field(dialog(host), 'password'), 'correct-horse');

        await submit(dialog(host));

        expect(inertia.visits[0]).toMatchObject({
            method: 'delete',
            url: '/profile',
            data: { password: 'correct-horse' },
        });
        expect(hintWhenSent).toBeNull();
        expect(dialog(host).querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    });

    it('shows a wrong password in the dialog, empties the field and keeps the hint: the account is still there', async () => {
        localStorage.setItem('turlink-account', '1');
        const host = mount();
        button(host, 'Slett profil').click();
        await nextTick();
        await type(field(dialog(host), 'password'), 'wrong-horse');
        await submit(dialog(host));

        inertia.visits[0]!.refuse({ password: 'account.error.password_wrong' });
        await nextTick();
        await nextTick();

        expect(dialog(host).hasAttribute('open')).toBe(true);
        expect(errorOf(dialog(host), 'password')).toBe('Passordet er feil.');
        expect(field(dialog(host), 'password')!.value).toBe('');
        expect(localStorage.getItem('turlink-account')).toBe('1');
        expect(document.activeElement).toBe(field(dialog(host), 'password'));
    });

    it('puts the focus on the password in the dialog, past a wrong code on the page behind it', async () => {
        const host = mountPage(
            Profile,
            {
                languages: LANGUAGES,
                auth: { user: MARI },
                passkeys: [],
                signIns: [],
                settings: SETTINGS,
                viewerId: 7,
                verificationOffered: true,
                verificationPending: true,
            },
            { messages: nb },
        );
        await type(field(host, 'code'), '123456');
        host.querySelector('[data-testid="verify-email"]')!.dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
        );
        inertia.visits[0]!.refuse({ code: 'account.error.code' });
        await nextTick();
        button(host, 'Slett profil').click();
        await nextTick();
        await submit(dialog(host));
        inertia.visits[1]!.refuse({ password: 'account.error.password_wrong' });
        await nextTick();
        await nextTick();

        expect(field(host, 'code')!.getAttribute('aria-invalid')).toBe('true');
        expect(document.activeElement).toBe(field(dialog(host), 'password'));
    });

    it('opens the dialog afresh each time: no old password, no old error', async () => {
        const host = mount();
        button(host, 'Slett profil').click();
        await nextTick();
        await type(field(dialog(host), 'password'), 'wrong-horse');
        await submit(dialog(host));
        inertia.visits[0]!.refuse({ password: 'account.error.password_wrong' });
        await nextTick();

        dialog(host).querySelector<HTMLButtonElement>('button[aria-label="Lukk"]')!.click();
        await nextTick();
        button(host, 'Slett profil').click();
        await nextTick();

        expect(field(dialog(host), 'password')!.value).toBe('');
        expect(errorOf(dialog(host), 'password')).toBeNull();
    });

    it('shows the notice the server flashed, once, in the language of the page', async () => {
        inertia.page.flash = { notice: 'account.notice.saved' };
        const host = mount('en');

        const notice = host.querySelector('.page-toasts')!;
        expect(notice.getAttribute('role')).toBe('status');
        await vi.waitFor(() => expect(notice.textContent).toBe('Your changes are saved.'));
        expect(notice.querySelectorAll('.app-toast')).toHaveLength(1);
    });

    it('shows no notice when nothing was flashed, or a flash that is not one of its texts', () => {
        for (const flash of [{}, { notice: 'something.else' }, { notice: 42 }]) {
            inertia.page.flash = flash;
            const notice = mount().querySelector('.page-toasts')!;

            expect(notice.querySelector('.app-toast')).toBeNull();
            expect(notice.textContent).toBe('');
        }
    });
});

const PASSKEYS = [
    { id: 4, name: 'Pixel 9', created_at: '2026-12-01T10:00:00Z', last_used_at: '2026-12-10T10:00:00Z' },
    { id: 9, name: 'Laptop', created_at: '2026-12-02T10:00:00Z', last_used_at: null },
];

/** Lets the promises of a mounted page settle (the support check, the waiting autofill request). */
const settle = async () => {
    for (let round = 0; round < 3; round++) await nextTick();
};

describe('Login with a passkey', () => {
    const mount = (locale = 'nb') =>
        mountPage(
            Login,
            { languages: LANGUAGES, auth: { user: null } },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );
    const passkeyButton = (host: HTMLElement) =>
        [...host.querySelectorAll<HTMLButtonElement>('button[type="button"]')].find((candidate) =>
            candidate.textContent!.includes('passnøkkel'),
        );
    const alert = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent ?? null;

    it('offers the saved passkeys in the autofill of the email field', () => {
        expect(field(mount(), 'email')!.getAttribute('autocomplete')).toBe('username webauthn');
    });

    it('shows no button and asks for nothing in a browser without WebAuthn', async () => {
        const host = mount();
        await settle();

        expect(passkeyButton(host)).toBeUndefined();
        expect(passkeyApi.login).not.toHaveBeenCalled();
        // The password form is as it was.
        expect(submitButton(host).textContent!.trim()).toBe('Logg inn');
    });

    it('shows the button, and no waiting request, where WebAuthn is there but the autofill is not', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount();
        await settle();

        expect(passkeyButton(host)).toBeDefined();
        expect(passkeyApi.login).not.toHaveBeenCalled();
    });

    it('waits in the autofill from the moment the page opens, and goes where the server says once one is picked', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login.mockResolvedValue('/profil');

        mount();
        await settle();

        expect(passkeyApi.login).toHaveBeenCalledTimes(1);
        expect(passkeyApi.login.mock.calls[0]![1]).toMatchObject({ conditional: true });
        expect(inertia.visits).toMatchObject([{ method: 'get', url: '/profil' }]);
        // The device remembers that someone is signed in, as after a password.
        expect(localStorage.getItem('turlink-account')).toBe('1');
    });

    it('asks at once from the button, and the waiting request makes way for it', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce('/en/profile');
        const host = mount('en');
        await settle();
        const waiting = passkeyApi.login.mock.calls[0]![1].signal as AbortSignal;
        expect(waiting.aborted).toBe(false);

        [...host.querySelectorAll<HTMLButtonElement>('button[type="button"]')]
            .find((candidate) => candidate.textContent!.includes('passkey'))!
            .click();
        await settle();

        expect(waiting.aborted).toBe(true);
        expect(passkeyApi.login.mock.calls[1]![1].conditional).toBeUndefined();
        expect(inertia.visits).toMatchObject([{ method: 'get', url: '/en/profile' }]);
    });

    it('cannot be pressed twice while the browser asks', async () => {
        passkeyApi.supported.mockReturnValue(true);
        let answer: (redirect: string) => void = () => {};
        passkeyApi.login.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
        const host = mount();
        await settle();

        passkeyButton(host)!.click();
        await settle();
        expect(passkeyButton(host)!.disabled).toBe(true);

        answer('/profil');
        await settle();
        expect(passkeyButton(host)!.disabled).toBe(false);
    });

    it('says one thing for every way it can fail, in the language of the page, and stays on the page', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount('en');
        await settle();

        for (const reason of ['cancelled', 'refused'] as const) {
            passkeyApi.login.mockRejectedValueOnce(new PasskeyError(reason));
            [...host.querySelectorAll<HTMLButtonElement>('button[type="button"]')]
                .find((candidate) => candidate.textContent!.includes('passkey'))!
                .click();
            await settle();

            expect(alert(host)).toBe(en['account.error.passkey']);
        }
        expect(inertia.visits).toHaveLength(0);
        expect(localStorage.getItem('turlink-account')).toBeNull();
    });

    it('says when there have been too many tries', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.login.mockRejectedValueOnce(new PasskeyError('throttled'));
        const host = mount();
        await settle();

        passkeyButton(host)!.click();
        await settle();

        expect(alert(host)).toBe(nb['account.error.throttled']);
    });

    it('says nothing of a request it cancelled itself, and waits again after a refused autofill answer', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login
            .mockRejectedValueOnce(new PasskeyError('refused'))
            .mockRejectedValueOnce(new PasskeyError('aborted'));

        const host = mount();
        await settle();

        // The refused answer is shown, and the page listens for the next pick; that one was aborted, which is silent.
        expect(passkeyApi.login).toHaveBeenCalledTimes(2);
        expect(alert(host)).toBe(nb['account.error.passkey']);
        expect(inertia.visits).toHaveLength(0);
    });

    it('says that the account is closed, also for a pick from the autofill, and does not wait again', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login.mockRejectedValue(new PasskeyError('banned'));

        const host = mount();
        await settle();
        await settle();

        expect(passkeyApi.login).toHaveBeenCalledTimes(1);
        expect(alert(host)).toBe(nb['account.error.banned']);
        expect(inertia.visits).toHaveLength(0);
    });

    it('is silent when the waiting request is throttled, and does not ask again', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login.mockRejectedValue(new PasskeyError('throttled'));

        const host = mount();
        await settle();
        await settle();

        expect(passkeyApi.login).toHaveBeenCalledTimes(1);
        expect(host.querySelector('[role="alert"]')).toBeNull();
    });

    it('is silent when the waiting request times out, and waits again, a few times at most', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login.mockRejectedValue(new PasskeyError('cancelled'));

        const host = mount();
        await settle();
        await settle();

        expect(passkeyApi.login).toHaveBeenCalledTimes(3);
        expect(host.querySelector('[role="alert"]')).toBeNull();
        expect(inertia.visits).toHaveLength(0);
    });

    it('clears the last message when the button is pressed, so that the same failure is announced again', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount();
        await settle();
        const text = () => host.querySelector('[role="alert"]')?.textContent ?? null;
        let fail: () => void = () => {};
        passkeyApi.login.mockRejectedValueOnce(new PasskeyError('refused'));
        passkeyButton(host)!.click();
        await settle();
        expect(text()).toBe(nb['account.error.passkey']);

        // The second press is out (the browser is asking): the old message is gone while it waits ...
        passkeyApi.login.mockImplementationOnce(
            () => new Promise((_, reject) => (fail = () => reject(new PasskeyError('refused')))),
        );
        passkeyButton(host)!.click();
        await settle();
        expect(text()).toBeNull();

        // ... and the same failure then puts the same text there again.
        fail();
        await settle();
        expect(text()).toBe(nb['account.error.passkey']);
    });

    it('gives up waiting after a few refused picks, so that a credential the server forgot cannot make it ask for ever', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login.mockRejectedValue(new PasskeyError('refused'));

        const host = mount();
        await settle();
        await settle();

        expect(passkeyApi.login).toHaveBeenCalledTimes(3);
        expect(host.querySelector('[role="alert"]')).not.toBeNull();
    });

    it('stops waiting when the page goes away', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login.mockImplementation(() => new Promise(() => {}));
        mount();
        await settle();
        const waiting = passkeyApi.login.mock.calls[0]![1].signal as AbortSignal;

        unmountPages();

        expect(waiting.aborted).toBe(true);
    });
});

describe('Profile passkeys', () => {
    const mount = (passkeys = PASSKEYS, locale = 'nb') =>
        mountPage(
            Profile,
            { languages: LANGUAGES, auth: { user: MARI }, passkeys, signIns: [], settings: SETTINGS, viewerId: 7 },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );
    const section = (host: HTMLElement) => host.querySelector('section.passkeys');
    const named = (host: HTMLElement, label: string) =>
        host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const addButton = (host: HTMLElement) => section(host)!.querySelector<HTMLButtonElement>('[data-action="add"]')!;
    const alert = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent ?? null;
    /** "Remove" in the question that is open. */
    const confirmRemoval = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('dialog[open] .btn.danger')!;

    it('has no section in a browser without WebAuthn', async () => {
        const host = mount();
        await settle();

        expect(section(host)).toBeNull();
        expect(host.textContent).not.toContain('Pixel 9');
    });

    it('lists each passkey with its name and when it was last used, or when it was added', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount(PASSKEYS, 'en');
        await settle();

        const rows = [...section(host)!.querySelectorAll('li')].map((row) => ({
            id: row.getAttribute('data-passkey'),
            lines: [...row.querySelectorAll('.key-name, small')].map((line) => line.textContent),
        }));
        expect(rows).toEqual([
            { id: '4', lines: ['Pixel 9', 'Last used Dec 10, 2026'] },
            { id: '9', lines: ['Laptop', 'Added Dec 2, 2026 · Not used yet'] },
        ]);
        expect(named(host, 'Rename: Pixel 9')).toBeDefined();
        expect(named(host, 'Remove: Laptop')).toBeDefined();
    });

    it('writes a name as text, never as markup', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount([{ ...PASSKEYS[0]!, name: '<img src=x onerror=alert(1)>' }]);
        await settle();

        expect(section(host)!.querySelector('img')).toBeNull();
        expect(section(host)!.querySelector('.key-name')!.textContent).toBe('<img src=x onerror=alert(1)>');
    });

    it('says so when there are none, and still offers to add one', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount([]);
        await settle();

        expect(section(host)!.querySelector('ul')).toBeNull();
        expect(section(host)!.textContent).toContain('Du har ingen passnøkler ennå.');
        // The moment the explanation helps.
        expect(section(host)!.textContent).toContain(nb['account.passkey.intro']);
        expect(addButton(host).getAttribute('aria-label')).toBe('Legg til passnøkkel');
    });

    it('says what a later visit did, after a setting was saved', async () => {
        passkeyApi.supported.mockReturnValue(true);
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(JSON.stringify({ settings: SETTINGS }), { status: 200 })),
        );
        const host = mount();
        await settle();
        const noticed = () => host.querySelector('.page-toasts .app-toast')?.textContent;
        host.querySelector<HTMLInputElement>('.me-sharing input[type="checkbox"]')!.click();
        await vi.waitFor(() => expect(noticed()).toBe(nb['account.settings.saved']));

        named(host, 'Fjern: Pixel 9').click();
        await nextTick();
        confirmRemoval(host).click();
        inertia.page.flash = { notice: 'account.notice.passkey_removed' };
        inertia.visits[0]!.accept();
        await settle();

        expect(noticed()).toBe(nb['account.notice.passkey_removed']);
        vi.unstubAllGlobals();
    });

    it('folds the list out from its heading, which says how many there are', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount();
        await settle();
        const fold = section(host)!.querySelector<HTMLButtonElement>('h2 button')!;
        const body = section(host)!.querySelector(`#${fold.getAttribute('aria-controls')}`)!;

        expect(fold.textContent!.replace(/\s+/g, ' ').trim()).toBe('Passnøkler2');
        expect(fold.getAttribute('aria-expanded')).toBe('false');
        expect(section(host)!.classList.contains('is-shut')).toBe(true);
        expect(body.contains(addButton(host))).toBe(true);
        fold.click();
        await nextTick();
        expect(fold.getAttribute('aria-expanded')).toBe('true');
        expect(section(host)!.classList.contains('is-shut')).toBe(false);
    });

    it('adds one: the device makes it, and the list is asked for again, and nothing else', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.add.mockResolvedValue({ ...PASSKEYS[1]! });
        const host = mount([], 'en');
        await settle();

        addButton(host).click();
        await nextTick();
        expect(addButton(host).disabled).toBe(true);
        await settle();

        expect(passkeyApi.add).toHaveBeenCalledTimes(1);
        expect(inertia.visits).toMatchObject([{ method: 'reload', data: { only: ['passkeys'] } }]);
        expect(addButton(host).disabled).toBe(false);
        expect(alert(host)).toBeNull();
    });

    it('says one thing when adding fails, in the language of the page, and does not reload', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount([], 'en');
        await settle();

        for (const reason of ['cancelled', 'refused'] as const) {
            passkeyApi.add.mockRejectedValueOnce(new PasskeyError(reason));
            addButton(host).click();
            await settle();
            expect(alert(host)).toBe(en['account.error.passkey']);
        }
        passkeyApi.add.mockRejectedValueOnce(new PasskeyError('throttled'));
        addButton(host).click();
        await settle();

        expect(alert(host)).toBe(en['account.error.throttled']);
        expect(inertia.visits).toHaveLength(0);
    });

    it('asks before it removes a passkey, and sends nothing when the answer is no', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount(PASSKEYS, 'en');
        await settle();

        named(host, 'Remove: Laptop').click();
        await nextTick();
        const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!;
        expect(dialog.querySelector('h2')!.textContent).toBe('Remove “Laptop”?');
        expect(dialog.textContent).toContain(en['account.passkey.remove_text']);

        dialog.querySelector<HTMLButtonElement>('.btn.outline')!.click();
        await settle();
        expect(host.querySelector('dialog[open]')).toBeNull();
        expect(inertia.visits).toHaveLength(0);
    });

    it('removes it with a DELETE to its own address, in the language of the page, once the answer is yes', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount(PASSKEYS, 'en');
        await settle();

        named(host, 'Remove: Laptop').click();
        await nextTick();
        confirmRemoval(host).click();
        confirmRemoval(host).click();

        expect(inertia.visits).toHaveLength(1);
        expect(inertia.visits).toMatchObject([{ method: 'delete', url: '/en/profile/passkeys/9' }]);
    });

    it('puts the focus on "Add a passkey" when a passkey is removed: its own row is gone', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount(PASSKEYS, 'en');
        await settle();
        named(host, 'Remove: Laptop').click();
        await nextTick();
        confirmRemoval(host).click();

        inertia.visits[0]!.accept();
        await settle();

        expect(host.querySelector('dialog[open]')).toBeNull();
        expect(document.activeElement).toBe(addButton(host));
    });

    it('says in the question that a removal failed, with the focus back on its button', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount(PASSKEYS, 'en');
        await settle();
        named(host, 'Remove: Laptop').click();
        await nextTick();
        const yes = confirmRemoval(host);
        yes.focus();
        yes.click();
        await nextTick();
        yes.blur();

        inertia.visits[0]!.networkError();
        await settle();

        expect(host.querySelector('dialog[open] [role="alert"]')!.textContent).toBe(en['error.generic']);
        expect(section(host)!.querySelector(':scope [role="alert"]')).toBeNull();
        expect(document.activeElement).toBe(yes);
    });

    it('renames in place: the form starts with the name, sends it with PUT and closes on success', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount();
        await settle();

        named(host, 'Gi nytt navn: Pixel 9').click();
        await nextTick();
        await settle();
        expectNoAutofill(field(host, 'name')!);
        expect(field(host, 'name')!.value).toBe('Pixel 9');
        expect(field(host, 'name')!.maxLength).toBe(60);
        expect(document.activeElement).toBe(field(host, 'name'));
        await type(field(host, 'name'), 'Marias telefon');
        await submit(host);

        expect(inertia.visits).toMatchObject([
            { method: 'put', url: '/profile/passkeys/4', data: { name: 'Marias telefon' } },
        ]);
        inertia.visits[0]!.accept();
        await settle();
        expect(field(host, 'name')).toBeNull();
        // The field is gone: the focus is back on the button that opened it.
        expect(document.activeElement).toBe(named(host, 'Gi nytt navn: Pixel 9'));
    });

    it('shows a refused name under its field, and cancelling closes the form without sending', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount();
        await settle();
        named(host, 'Gi nytt navn: Laptop').click();
        await nextTick();
        await type(field(host, 'name'), '');
        await submit(host);

        inertia.visits[0]!.refuse({ name: 'account.error.passkey_name' });
        await settle();
        expect(errorOf(host, 'name')).toBe(nb['account.error.passkey_name']);
        expect(field(host, 'name')!.getAttribute('aria-invalid')).toBe('true');

        [...host.querySelectorAll<HTMLButtonElement>('li button[type="button"]')]
            .find((candidate) => candidate.textContent!.trim() === 'Avbryt')!
            .click();
        await settle();
        expect(field(host, 'name')).toBeNull();
        expect(document.activeElement).toBe(named(host, 'Gi nytt navn: Laptop'));
        expect(inertia.visits).toHaveLength(1);
    });

    describe('the offer right after registering', () => {
        const offer = (host: HTMLElement) => host.querySelector('aside.passkey-offer');

        it('shows once for an account with no passkey, and starts the same ceremony', async () => {
            passkeyApi.supported.mockReturnValue(true);
            passkeyApi.add.mockResolvedValue(PASSKEYS[0]);
            inertia.page.flash = { passkey_offer: true };
            const host = mount([]);
            await settle();

            expect(offer(host)!.querySelector('h2')!.textContent).toBe('Logg inn raskere neste gang');
            offer(host)!.querySelector<HTMLButtonElement>('.btn.primary')!.click();
            await settle();

            expect(passkeyApi.add).toHaveBeenCalledTimes(1);
            expect(inertia.visits).toMatchObject([{ method: 'reload' }]);
        });

        it('goes away on "later", for as long as the page is open', async () => {
            passkeyApi.supported.mockReturnValue(true);
            inertia.page.flash = { passkey_offer: true };
            const host = mount([]);
            await settle();

            const later = offer(host)!.querySelector<HTMLButtonElement>('.btn.outline')!;
            later.focus();
            later.click();
            await nextTick();

            expect(offer(host)).toBeNull();
            expect(section(host)).not.toBeNull();
            // The focus goes on to what comes after the offer, not to the top of the page.
            expect(document.activeElement).toBe(host.querySelector('[data-testid="profile-friends"]'));
        });

        it.each([
            ['without the flash', {}, [], true],
            ['for an account that has a passkey', { passkey_offer: true }, PASSKEYS, true],
            ['in a browser without WebAuthn', { passkey_offer: true }, [], false],
            ['for a flash that is not the flag', { passkey_offer: 'yes' }, [], true],
        ])('is not shown %s', async (_name, flash, passkeys, supported) => {
            passkeyApi.supported.mockReturnValue(supported);
            inertia.page.flash = flash;
            const host = mount(passkeys);
            await settle();

            expect(offer(host)).toBeNull();
        });
    });
});

describe('Profile: a recent sign-in before adding a passkey', () => {
    const mount = (passkeys: typeof PASSKEYS = [], canReset = true) =>
        mountPage(Profile, {
            languages: LANGUAGES,
            auth: { user: MARI },
            passkeys,
            signIns: [],
            settings: SETTINGS,
            viewerId: 7,
            canReset,
        });
    const unconfirmed = () => new PasskeyError('unconfirmed');
    const addButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('.passkeys [data-action="add"]')!;
    const offerButton = (host: HTMLElement) =>
        host.querySelector<HTMLButtonElement>('aside.passkey-offer .btn.primary')!;
    const inside = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-dialog="confirm"]');
    const dialog = (host: HTMLElement) => inside(host)!.closest('dialog')!;
    const isOpen = (host: HTMLElement) => !!inside(host) && dialog(host).hasAttribute('open');
    const password = (host: HTMLElement) => field(inside(host)!, 'confirm_password');
    const action = (host: HTMLElement, name: string) =>
        inside(host)!.querySelector<HTMLButtonElement>(`[data-action="${name}"]`)!;
    const cancel = (host: HTMLElement) =>
        [...inside(host)!.querySelectorAll<HTMLButtonElement>('button')].find(
            (button) => button.textContent!.trim() === 'Avbryt',
        )!;
    const send = async (host: HTMLElement, text: string) => {
        await type(password(host), text);
        inside(host)!
            .querySelector('form')!
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await settle();
    };
    /** A promise the test settles when it likes: something under way. */
    const later = <T>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((done) => (resolve = done));
        return { promise, resolve };
    };
    /** The profile with the dialog open, after a press on "Add a passkey" that the server would not take. */
    const asked = async (passkeys: typeof PASSKEYS = [], canReset = true) => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.add.mockRejectedValueOnce(unconfirmed());
        const host = mount(passkeys, canReset);
        await settle();
        addButton(host).focus();
        addButton(host).click();
        await settle();
        return host;
    };

    it('draws no dialog, and no second password field, until the server asks', async () => {
        passkeyApi.supported.mockReturnValue(true);
        const host = mount();
        await settle();

        expect(inside(host)).toBeNull();
        expect(host.querySelector('input[name="confirm_password"]')).toBeNull();
    });

    it('asks in a dialog, not with an error, and puts the cursor in the password', async () => {
        const host = await asked();

        expect(isOpen(host)).toBe(true);
        expect(dialog(host).querySelector('h2')!.textContent).toBe(nb['account.confirm.title']);
        expect(inside(host)!.textContent).toContain(nb['account.confirm.text']);
        expect(host.querySelector('.passkeys [role="alert"]')).toBeNull();
        expect(document.activeElement).toBe(password(host));
        // A submitted password starts adding a passkey at once, so managers that fill and send keep away (docs/passkeys.md).
        expectNoAutofill(password(host)!, 'current-password');
        expect(inside(host)!.querySelector('[data-action="confirm-passkey"]')).toBeNull();
    });

    it('has the password first, then "Forgot your password?" and then the passkey', async () => {
        const host = await asked(PASSKEYS);

        const order = [...inside(host)!.querySelectorAll('input, [data-action="forgot"], [data-action]')].map(
            (element) => element.getAttribute('name') ?? element.getAttribute('data-action'),
        );
        expect([...new Set(order)]).toEqual(['confirm_password', 'forgot', 'confirm-passkey']);
    });

    it('sends the reset link from the dialog, and offers none where the site cannot send one', async () => {
        const host = await asked();
        action(host, 'forgot').click();
        await nextTick();
        expect(inertia.visits).toMatchObject([{ method: 'post', url: '/profile/password-link' }]);
        expect(isOpen(host)).toBe(true);

        unmountPages();
        document.body.innerHTML = '';
        const without = await asked([], false);
        expect(inside(without)!.querySelector('[data-action="forgot"]')).toBeNull();
    });

    it('goes on to the new passkey on the press that sent the password', async () => {
        const host = await asked();
        passkeyApi.password.mockResolvedValue(null);
        passkeyApi.add.mockResolvedValue(PASSKEYS[0]);

        await send(host, 'correct-horse');

        expect(passkeyApi.password).toHaveBeenCalledWith(expect.any(Function), 'correct-horse');
        expect(passkeyApi.add).toHaveBeenCalledTimes(2);
        expect(isOpen(host)).toBe(false);
        expect(inertia.visits).toMatchObject([{ method: 'reload', options: { only: ['passkeys'] } }]);
        inertia.visits[0]!.accept();
        await settle();
        expect(document.activeElement).toBe(addButton(host));
    });

    it.each([['account.error.password_wrong'], ['account.error.throttled'], ['error.generic']] as const)(
        'says why the password was not taken (%s), under an empty field that has the cursor',
        async (key) => {
            const host = await asked();
            passkeyApi.password.mockResolvedValue(key);

            await send(host, 'wrong-password');

            expect(isOpen(host)).toBe(true);
            expect(errorOf(inside(host)!, 'confirm_password')).toBe(nb[key]);
            expect(password(host)!.value).toBe('');
            expect(document.activeElement).toBe(password(host));
            expect(passkeyApi.add).toHaveBeenCalledTimes(1);
        },
    );

    it('sends the password once however often it is submitted', async () => {
        const host = await asked();
        passkeyApi.password.mockReturnValue(later().promise);

        await send(host, 'correct-horse');
        await send(host, 'correct-horse');

        expect(passkeyApi.password).toHaveBeenCalledTimes(1);
        expect(inside(host)!.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    });

    it.each([
        ['"Cancel"', (host: HTMLElement) => cancel(host).click()],
        ['the close button', (host: HTMLElement) => dialog(host).querySelector<HTMLButtonElement>('.square')!.click()],
        ['Escape', (host: HTMLElement) => dialog(host).close()],
    ] as const)('closes on %s, adds nothing and gives the focus back to the button', async (_name, leave) => {
        const host = await asked();

        leave(host);
        await settle();

        expect(isOpen(host)).toBe(false);
        expect(passkeyApi.add).toHaveBeenCalledTimes(1);
        expect(host.querySelector('.passkeys [role="alert"]')).toBeNull();
        expect(addButton(host).disabled).toBe(false);
        expect(document.activeElement).toBe(addButton(host));
    });

    it('does nothing with a password the server takes after the dialog was closed', async () => {
        const host = await asked();
        const answer = later<null>();
        passkeyApi.password.mockReturnValue(answer.promise);
        await send(host, 'correct-horse');

        cancel(host).click();
        await settle();
        answer.resolve(null);
        await settle();

        expect(passkeyApi.add).toHaveBeenCalledTimes(1);
        expect(isOpen(host)).toBe(false);
    });

    it('asks for one more press after a passkey has said who it is', async () => {
        const host = await asked(PASSKEYS);
        passkeyApi.confirm.mockResolvedValue(undefined);
        passkeyApi.add.mockResolvedValue(PASSKEYS[0]);

        action(host, 'confirm-passkey').click();
        await settle();

        expect(isOpen(host)).toBe(true);
        expect(passkeyApi.add).toHaveBeenCalledTimes(1);
        expect(password(host)).toBeNull();
        expect(inside(host)!.querySelector('[role="status"]')!.textContent).toBe(nb['account.confirm.done']);
        expect(action(host, 'add-confirmed').textContent!.trim()).toBe(nb['account.passkey.add']);
        expect(document.activeElement).toBe(action(host, 'add-confirmed'));

        action(host, 'add-confirmed').click();
        await settle();

        expect(passkeyApi.add).toHaveBeenCalledTimes(2);
        expect(isOpen(host)).toBe(false);
    });

    it('can still be cancelled after the passkey check, and starts over when opened again', async () => {
        const host = await asked(PASSKEYS);
        passkeyApi.confirm.mockResolvedValue(undefined);
        action(host, 'confirm-passkey').click();
        await settle();

        cancel(host).click();
        await settle();
        expect(passkeyApi.add).toHaveBeenCalledTimes(1);
        expect(document.activeElement).toBe(addButton(host));

        passkeyApi.add.mockRejectedValueOnce(unconfirmed());
        addButton(host).click();
        await settle();
        expect(password(host)).not.toBeNull();
    });

    it.each([
        [new PasskeyError('cancelled'), 'account.error.passkey'],
        [new PasskeyError('throttled'), 'account.error.throttled'],
    ] as const)('says why the passkey was not taken (%s), and leaves the focus on its button', async (error, key) => {
        const host = await asked(PASSKEYS);
        passkeyApi.confirm.mockRejectedValue(error);

        action(host, 'confirm-passkey').click();
        await settle();

        expect(inside(host)!.querySelector('[role="alert"]')!.textContent).toBe(nb[key]);
        expect(action(host, 'confirm-passkey').disabled).toBe(false);
        expect(document.activeElement).toBe(action(host, 'confirm-passkey'));
    });

    it('does nothing with a passkey check that ends after the dialog was closed', async () => {
        const host = await asked(PASSKEYS);
        const answer = later<void>();
        passkeyApi.confirm.mockReturnValue(answer.promise);
        action(host, 'confirm-passkey').click();
        await settle();

        cancel(host).click();
        await settle();
        answer.resolve();
        await settle();

        expect(isOpen(host)).toBe(false);
        expect(inside(host)!.querySelector('[data-action="add-confirmed"]')).toBeNull();
    });

    it('asks from the offer after registering too, and gives the focus back to the offer', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.add.mockRejectedValueOnce(unconfirmed());
        inertia.page.flash = { passkey_offer: true };
        const host = mount();
        await settle();

        offerButton(host).click();
        await settle();
        expect(isOpen(host)).toBe(true);

        cancel(host).click();
        await settle();
        expect(document.activeElement).toBe(offerButton(host));
    });

    it('keeps the list folded while the offer is there to say why', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.add.mockRejectedValueOnce(new PasskeyError('cancelled'));
        inertia.page.flash = { passkey_offer: true };
        const host = mount();
        await settle();

        offerButton(host).click();
        await settle();

        const said = host.querySelector('aside.passkey-offer [role="alert"]')!;
        expect(said.textContent).toBe(nb['account.error.passkey']);
        expect(host.querySelector('.passkeys')!.classList.contains('is-shut')).toBe(true);
    });

    it('unfolds the list to say why when "Forgot your password?" has taken the offer away', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.add.mockRejectedValueOnce(unconfirmed()).mockRejectedValueOnce(new PasskeyError('cancelled'));
        passkeyApi.password.mockResolvedValue(null);
        inertia.page.flash = { passkey_offer: true };
        const host = mount();
        await settle();
        offerButton(host).click();
        await settle();

        // What the server flashes for the link takes the place of the flash that held the offer.
        inertia.page.flash = { password_link: 'mari@example.com' };
        await send(host, 'correct-horse');

        const list = host.querySelector('.passkeys')!;
        expect(list.classList.contains('is-shut')).toBe(false);
        expect(list.querySelector('.me-fold')!.getAttribute('aria-expanded')).toBe('true');
        expect(list.querySelector('[role="alert"]')!.textContent).toBe(nb['account.error.passkey']);
        expect(document.activeElement).toBe(addButton(host));
    });

    // A screen reader reads a change in a live region, not a region that arrives with its words.
    it('has the live region in the dialog before the passkey has answered, and puts the words in it', async () => {
        const host = await asked(PASSKEYS, false);
        const region = inside(host)!.querySelector('[role="status"]')!;
        expect(region.textContent!.trim()).toBe('');
        passkeyApi.confirm.mockResolvedValue(undefined);

        action(host, 'confirm-passkey').click();
        await settle();

        expect(region.isConnected).toBe(true);
        expect(region.textContent!.trim()).toBe(nb['account.confirm.done']);
    });

    it.each([
        ['"Cancel"', (host: HTMLElement) => cancel(host).click()],
        ['the close button', (host: HTMLElement) => dialog(host).querySelector<HTMLButtonElement>('.square')!.click()],
        ['Escape', (host: HTMLElement) => dialog(host).close()],
        ['leaving the page', () => unmountPages()],
    ] as const)('takes the device’s own question away on %s', async (_name, leave) => {
        const host = await asked(PASSKEYS);
        passkeyApi.confirm.mockReturnValue(later().promise);
        action(host, 'confirm-passkey').click();
        await settle();
        const signal = passkeyApi.confirm.mock.calls[0]![1] as AbortSignal;
        expect(signal.aborted).toBe(false);

        leave(host);
        await settle();

        expect(signal.aborted).toBe(true);
    });

    it('gives the focus back to the button after a passkey that was not made', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.add.mockRejectedValueOnce(new PasskeyError('cancelled'));
        const host = mount();
        await settle();
        addButton(host).click();
        await settle();

        expect(inside(host)).toBeNull();
        expect(document.activeElement).toBe(addButton(host));
    });
});

describe('Profile sign-ins', () => {
    /** As the server sends them: this device first, then by last use. */
    const signIn = (number: number, over: Partial<SignIn> = {}): SignIn => ({
        id: `app-${number}`,
        kind: 'app',
        name: `Phone ${number}`,
        created_at: '2026-11-02T08:00:00.000Z',
        last_used_at: '2026-12-10T08:00:00.000Z',
        current: false,
        ...over,
    });
    const many = (count: number) => Array.from({ length: count }, (_, index) => signIn(index + 1));
    const mount = (signIns: SignIn[], locale: 'nb' | 'en' = 'en') =>
        mountPage(
            Profile,
            { languages: LANGUAGES, auth: { user: MARI }, passkeys: [], signIns, settings: SETTINGS, viewerId: 7 },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );
    const section = (host: HTMLElement) => host.querySelector<HTMLElement>('section.me-devices')!;
    const rows = (host: HTMLElement) => [...section(host).querySelectorAll<HTMLElement>('li')];
    const ids = (host: HTMLElement) => rows(host).map((row) => row.dataset.row);
    const action = (host: HTMLElement, name: string) =>
        section(host).querySelector<HTMLButtonElement>(`[data-action="${name}"]`);
    const dialog = (host: HTMLElement) => section(host).querySelector('dialog')!;
    const inDialog = (host: HTMLElement, text: string) =>
        [...dialog(host).querySelectorAll('button')].find((button) => button.textContent!.trim() === text)!;
    const noticed = (host: HTMLElement) => host.querySelector('.page-toasts .app-toast')?.textContent;

    it('says so when nothing is signed in, and offers nothing to end', () => {
        const host = mount([]);

        expect(rows(host)).toEqual([]);
        expect(section(host).textContent).toContain(en['account.sign_ins.none']);
        expect(action(host, 'all')).toBeNull();
        expect(action(host, 'end-others')).toBeNull();
    });

    it('names each with when it was last used, or when it signed in', () => {
        const host = mount([signIn(1), signIn(2, { name: undefined, last_used_at: undefined })]);

        const lines = rows(host).map((row) =>
            [...row.querySelectorAll('.key-name, small, button')].map((line) => line.textContent!.trim()),
        );
        expect(lines).toEqual([
            ['Phone 1', 'Last used Dec 10, 2026', 'Log out'],
            ['Unnamed app', 'Signed in Nov 2, 2026', 'Log out'],
        ]);
        expect(action(host, 'end')!.getAttribute('aria-label')).toBe('Log out: Phone 1');
    });

    const browser = (number: number, over: Partial<SignIn> = {}) =>
        signIn(number, { id: `browser-${number}`, kind: 'browser', ...over });

    it('counts and ends browsers like apps, also when no app is signed in', async () => {
        const host = mount([
            browser(1, { name: 'Firefox on Windows', current: true }),
            browser(2, { name: 'Safari on macOS' }),
        ]);

        action(host, 'end-others')!.click();
        await nextTick();
        expect(dialog(host).textContent).toContain('1 other device will be logged out.');
        inDialog(host, en['account.passkey.cancel']).click();
        await nextTick();
        action(host, 'end')!.click();

        expect(inertia.visits).toMatchObject([{ method: 'delete', url: '/en/profile/sign-ins/browser-2' }]);
    });

    /** What a row says under its name, and what its "Log out" is described by. */
    const under = (row: HTMLElement) => row.querySelector('small')!.textContent;
    const described = (row: HTMLElement) =>
        document.getElementById(row.querySelector('button')!.getAttribute('aria-describedby') ?? '')?.textContent;

    it('tells two browsers of one name apart by the day each signed in', () => {
        const chrome = { name: 'Chrome on macOS', last_used_at: '2026-12-10T08:00:00.000Z' };
        const host = mount([
            browser(1, { ...chrome, created_at: '2026-11-02T12:00:00.000Z' }),
            browser(2, { ...chrome, created_at: '2026-12-10T12:00:00.000Z' }),
        ]);

        expect(rows(host).map(under)).toEqual([
            'Signed in Nov 2, 2026 · Last used Dec 10, 2026',
            // Used the day it signed in: the second date would say nothing more.
            'Signed in Dec 10, 2026',
        ]);
        expect(rows(host).map(described)).toEqual(rows(host).map(under));
    });

    it('adds the time where two rows of one name signed in the same day', () => {
        const host = mount([
            browser(1, { name: 'Chrome on macOS', created_at: '2026-12-10T10:00:00.000Z' }),
            browser(2, { name: 'Chrome on macOS', created_at: '2026-12-10T11:30:00.000Z' }),
            browser(3, { name: 'Safari on macOS', created_at: '2026-12-10T11:30:00.000Z' }),
        ]);
        const time = (iso: string) =>
            new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

        expect(rows(host).map(under)).toEqual([
            `Signed in ${time('2026-12-10T10:00:00.000Z')}`,
            `Signed in ${time('2026-12-10T11:30:00.000Z')}`,
            'Signed in Dec 10, 2026',
        ]);
        expect(new Set(rows(host).map(described)).size).toBe(3);
    });

    it('adds the seconds where even the minute is shared', () => {
        const host = mount([
            browser(1, { name: 'Chrome on macOS', created_at: '2026-12-10T10:00:05.000Z' }),
            browser(2, { name: 'Chrome on macOS', created_at: '2026-12-10T10:00:40.000Z' }),
        ]);

        expect(new Set(rows(host).map(described)).size).toBe(2);
        expect(under(rows(host)[0]!)).toMatch(/:00:05/);
    });

    it('says when an app signed in too, once another row shares its name', () => {
        const host = mount([
            signIn(1, { name: 'Pixel 9' }),
            signIn(2, { name: 'Pixel 9', created_at: '2026-11-20T12:00:00.000Z' }),
        ]);

        expect(rows(host).map(under)).toEqual([
            'Signed in Nov 2, 2026 · Last used Dec 10, 2026',
            'Signed in Nov 20, 2026 · Last used Dec 10, 2026',
        ]);
    });

    it('marks this device, which has no "Log out" of its own, and does not count it', async () => {
        const host = mount([signIn(3, { current: true }), signIn(1)]);

        expect(rows(host)[0]!.querySelector('small')!.textContent).toBe('This device · Last used Dec 10, 2026');
        expect(rows(host)[0]!.querySelector('button')).toBeNull();
        expect(rows(host)[1]!.textContent).not.toContain(en['account.sign_ins.this_device']);
        action(host, 'end-others')!.click();
        await nextTick();
        expect(dialog(host).textContent).toContain('1 other device will be logged out.');
    });

    it('shows five as they are', () => {
        const host = mount(many(5));

        expect(ids(host)).toEqual(['app-1', 'app-2', 'app-3', 'app-4', 'app-5']);
        expect(action(host, 'all')).toBeNull();
    });

    it('shows the first five of more, and the rest after "Show all"', async () => {
        const host = mount(many(12));

        expect(ids(host)).toEqual(['app-1', 'app-2', 'app-3', 'app-4', 'app-5']);
        expect(action(host, 'all')!.textContent!.trim()).toBe('Show all (12)');
        action(host, 'all')!.click();
        await nextTick();

        expect(rows(host)).toHaveLength(12);
        expect(action(host, 'all')).toBeNull();
    });

    it('folds the list out from its heading, which says how many there are', async () => {
        const host = mount(many(7));
        const fold = section(host).querySelector<HTMLButtonElement>('h2 button')!;
        const body = section(host).querySelector(`#${fold.getAttribute('aria-controls')}`)!;

        expect(fold.textContent!.replace(/\s+/g, ' ').trim()).toBe('Signed-in devices7');
        expect(fold.getAttribute('aria-expanded')).toBe('false');
        expect(section(host).classList.contains('is-shut')).toBe(true);
        expect(body.querySelectorAll('li')).toHaveLength(5);
        fold.click();
        await nextTick();
        expect(fold.getAttribute('aria-expanded')).toBe('true');
        expect(section(host).classList.contains('is-shut')).toBe(false);
    });

    it('ends one at once, without a question, in the language of the page', async () => {
        const host = mount(many(2));

        action(host, 'end')!.click();
        await nextTick();

        expect(dialog(host).open).toBe(false);
        expect(inertia.visits).toMatchObject([{ method: 'delete', url: '/en/profile/sign-ins/app-1' }]);
        // One visit at a time.
        expect(action(host, 'end')!.disabled).toBe(true);
    });

    it('lets an ended row ease out, out of reach meanwhile, and then takes it away', async () => {
        const motion = easing();
        const list = ref(many(2));
        const host = mountPage(
            {
                setup: () => () =>
                    h(Profile as Component, {
                        languages: LANGUAGES,
                        auth: { user: MARI },
                        passkeys: [],
                        signIns: list.value,
                        settings: SETTINGS,
                        viewerId: 7,
                    }),
            },
            {},
        );

        try {
            list.value = [signIn(2)];
            await settle();
            expect(ids(host)).toEqual(['app-1', 'app-2']);
            expect(rows(host)[0]!.hasAttribute('inert')).toBe(true);
            await motion.end();

            expect(ids(host)).toEqual(['app-2']);
        } finally {
            motion.stop();
        }
    });

    it('asks before ending every other one: how many, and what a recording phone does', async () => {
        const host = mount(many(7));
        expect(dialog(host).open).toBe(false);

        action(host, 'end-others')!.click();
        await nextTick();

        expect(dialog(host).open).toBe(true);
        expect(dialog(host).textContent).toContain('7 other devices will be logged out.');
        expect(dialog(host).textContent).toContain(en['account.sign_ins.recording']);
        expect(inertia.visits).toHaveLength(0);
    });

    it('sends nothing when the question is cancelled', async () => {
        const host = mount(many(2));
        action(host, 'end-others')!.click();
        await nextTick();

        inDialog(host, en['account.passkey.cancel']).click();
        await nextTick();

        expect(dialog(host).open).toBe(false);
        expect(inertia.visits).toHaveLength(0);
    });

    it('ends every other one once it is confirmed, and closes when that is done', async () => {
        const host = mount(many(2));
        action(host, 'end-others')!.click();
        await nextTick();
        const confirm = dialog(host).querySelector<HTMLButtonElement>('[data-action="confirm"]')!;

        confirm.click();
        await nextTick();

        expect(inertia.visits).toMatchObject([{ method: 'delete', url: '/en/profile/sign-ins' }]);
        expect(confirm.disabled).toBe(true);
        expect(dialog(host).open).toBe(true);
        inertia.visits[0]!.accept();
        await nextTick();
        expect(dialog(host).open).toBe(false);
    });

    it.each([
        ['too many presses', 429, 'account.error.throttled'],
        ['the server failing', 500, 'error.generic'],
        ['no network', null, 'error.generic'],
    ] as const)(
        'says so after %s, in the list or in the open question, and can be pressed again',
        async (_, status, key) => {
            const host = mount(many(2));
            const fail = () => {
                const visit = inertia.visits.at(-1)!;
                // `false` is what keeps Inertia from putting its error page over this one.
                if (status) expect(visit.httpException!(status)).toBe(false);
                else visit.networkError();
            };
            const alerts = () => [...section(host).querySelectorAll('[role="alert"]')];

            action(host, 'end')!.click();
            fail();
            await nextTick();
            expect(alerts().map((alert) => alert.textContent!.trim())).toEqual([en[key]]);
            expect(action(host, 'end')!.disabled).toBe(false);

            action(host, 'end-others')!.click();
            await nextTick();
            // What the row's press said does not stand in the question.
            expect(alerts()).toEqual([]);
            dialog(host).querySelector<HTMLButtonElement>('[data-action="confirm"]')!.click();
            fail();
            await nextTick();
            expect(dialog(host).open).toBe(true);
            expect(alerts()).toHaveLength(1);
            expect(dialog(host).contains(alerts()[0]!)).toBe(true);
        },
    );

    it('asks for the list again when the row was gone already, and says nothing', async () => {
        const host = mount(many(2));

        action(host, 'end')!.click();
        expect(inertia.visits[0]!.httpException!(404)).toBe(false);
        await nextTick();

        expect(inertia.visits[1]).toMatchObject({ method: 'reload', data: { only: ['signIns'] } });
        expect(section(host).querySelector('[role="alert"]')).toBeNull();
    });

    it.each([
        ['account.notice.signed_out'],
        ['account.notice.signed_out_passkey'],
        ['account.notice.signed_out_others_passkey'],
    ] as const)('tells what the server says after it: %s', async (key) => {
        const host = mount(many(2));

        action(host, 'end')!.click();
        inertia.page.flash = { notice: key };
        inertia.visits[0]!.accept();
        await nextTick();
        await nextTick();

        expect(noticed(host)).toBe(en[key]);
    });

    it('tells of a sign-in ended after a setting was saved, not of the setting again', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(JSON.stringify({ settings: SETTINGS }), { status: 200 })),
        );
        const host = mount(many(2));
        host.querySelector<HTMLInputElement>('.me-sharing input[type="checkbox"]')!.click();
        await vi.waitFor(() => expect(noticed(host)).toBe(en['account.settings.saved']));

        action(host, 'end')!.click();
        inertia.page.flash = { notice: 'account.notice.signed_out_passkey' };
        inertia.visits[0]!.accept();
        await nextTick();
        await nextTick();

        expect(noticed(host)).toBe(en['account.notice.signed_out_passkey']);
        vi.unstubAllGlobals();
    });

    it('says the same notice again after a second sign-in is ended', async () => {
        vi.useFakeTimers();
        try {
            const host = mount(many(3));
            const endFirst = async () => {
                action(host, 'end')!.click();
                inertia.page.flash = { notice: 'account.notice.signed_out' };
                inertia.visits.at(-1)!.accept();
                await vi.advanceTimersByTimeAsync(0);
            };
            const shown = () => !!host.querySelector('.page-toasts .app-toast');

            await endFirst();
            expect(shown()).toBe(true);
            await vi.advanceTimersByTimeAsync(7000);
            expect(shown()).toBe(false);
            await endFirst();
            expect(shown()).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps "Saved" no longer than usual after a notice about passkeys', async () => {
        vi.useFakeTimers();
        vi.stubGlobal(
            'fetch',
            vi.fn(async () => new Response(JSON.stringify({ settings: SETTINGS }), { status: 200 })),
        );
        try {
            const host = mount(many(2));
            const notice = () => host.querySelector('.page-toasts .app-toast')?.textContent;
            action(host, 'end')!.click();
            inertia.page.flash = { notice: 'account.notice.signed_out_passkey' };
            inertia.visits[0]!.accept();
            await vi.advanceTimersByTimeAsync(11_000);
            expect(notice()).toBe(en['account.notice.signed_out_passkey']);

            host.querySelector<HTMLInputElement>('.me-sharing input[type="checkbox"]')!.click();
            await vi.advanceTimersByTimeAsync(100);
            expect(notice()).toBe(en['account.settings.saved']);
            expect(host.querySelectorAll('.page-toasts .app-toast')).toHaveLength(2);
            await vi.advanceTimersByTimeAsync(1000);
            expect(host.querySelectorAll('.page-toasts .app-toast')).toHaveLength(1);
            expect(notice()).toBe(en['account.settings.saved']);
            await vi.advanceTimersByTimeAsync(4000);
            expect(notice()).toBeUndefined();
        } finally {
            vi.useRealTimers();
            vi.unstubAllGlobals();
        }
    });

    // jsdom does not do two things a browser does to the focus here: a button that is disabled loses it, and a dialog that
    // closes gives it back to what had it when the dialog opened.
    describe('where the focus is left', () => {
        beforeEach(() => {
            let opener: Element | null = null;
            HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
                opener = document.activeElement;
                this.setAttribute('open', '');
            };
            HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
                this.removeAttribute('open');
                (opener as HTMLElement | null)?.focus();
                this.dispatchEvent(new Event('close'));
            };
        });
        const press = (button: HTMLButtonElement) => {
            button.focus();
            button.click();
        };
        const disabledAway = () => (document.activeElement as HTMLElement).blur();
        const heading = (host: HTMLElement) => section(host).querySelector('h2')!;
        const confirm = async (host: HTMLElement) => {
            press(action(host, 'end-others')!);
            await settle();
            press(action(host, 'confirm')!);
            await settle();
            disabledAway();
        };

        it('on the heading after a row is ended', async () => {
            const host = mount(many(2));
            press(action(host, 'end')!);
            await settle();
            disabledAway();

            inertia.visits[0]!.accept();
            await settle();

            expect(document.activeElement).toBe(heading(host));
        });

        it('on the heading after "Log out everywhere else", not where the closing dialog puts it', async () => {
            const host = mount(many(2));
            await confirm(host);

            inertia.visits[0]!.accept();
            await settle();

            expect(dialog(host).open).toBe(false);
            expect(document.activeElement).toBe(heading(host));
        });

        it('on the first row that "Show all" brought', async () => {
            const host = mount(many(7));

            press(action(host, 'all')!);
            await settle();

            expect(document.activeElement).toBe(rows(host)[5]!.querySelector('button'));
        });

        it('on the heading once a row that was gone already is out of the list', async () => {
            const host = mount(many(2));
            press(action(host, 'end')!);
            await settle();
            disabledAway();

            inertia.visits[0]!.httpException!(404);
            await settle();
            inertia.visits[1]!.accept();
            await settle();

            expect(document.activeElement).toBe(heading(host));
        });

        it('back on the pressed button after a failure', async () => {
            const host = mount(many(2));
            press(action(host, 'end')!);
            await settle();
            disabledAway();
            inertia.visits[0]!.httpException!(429);
            await settle();
            expect(document.activeElement).toBe(action(host, 'end'));

            await confirm(host);
            inertia.visits[1]!.networkError();
            await settle();
            expect(document.activeElement).toBe(action(host, 'confirm'));
        });
    });
});

describe('The forgotten password where a signed-in person is asked for it', () => {
    const PAGES = [
        ['the edit page, at the password it has now', ProfileEdit, {}, 'form[data-form="password"]'],
        [
            'the delete dialog',
            Profile,
            { passkeys: [], signIns: [], settings: SETTINGS, viewerId: 7 },
            'main > dialog form',
        ],
    ] as const;
    const mount = (component: unknown, props: Record<string, unknown>, canReset = true, locale = 'nb') =>
        mountPage(
            component,
            { languages: LANGUAGES, auth: { user: MARI }, canReset, ...props },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );
    const links = (within: Element) => [...within.querySelectorAll<HTMLButtonElement>('[data-action="forgot"]')];

    it.each(PAGES)('%s: sends the link and says to which address', async (_, component, props, where) => {
        const host = mount(component, props, true, 'en');
        const [link] = links(host.querySelector(where)!);
        expect(link!.textContent!.trim()).toBe(en['account.forgot.title']);
        // Beside a field of a form, a press must not send the form.
        expect(link!.type).toBe('button');
        const said = () => link!.closest('form')!.querySelector('[role="status"]')!;
        expect(said().textContent!.trim()).toBe('');

        link!.click();
        await nextTick();
        expect(inertia.visits).toHaveLength(1);
        expect(inertia.visits[0]).toMatchObject({ method: 'post', url: '/en/profile/password-link', data: {} });
        expect(link!.disabled).toBe(true);

        // The address is the server's answer, which may be newer than the page's.
        inertia.page.flash = { password_link: 'mari.ny@example.com' };
        inertia.visits[0]!.accept();
        await nextTick();

        expect(said().textContent!.trim()).toBe(
            en['account.forgot.sent_own'].replace('{email}', 'mari.ny@example.com'),
        );
        expect(link!.disabled).toBe(false);
    });

    it.each([
        ['too many presses', 429, 'account.error.throttled'],
        ['the server failing', 500, 'error.generic'],
        ['no network', null, 'error.generic'],
    ] as const)('says so in the status region after %s, and keeps the page', async (_, status, key) => {
        const host = mount(Profile, { passkeys: [], signIns: [], settings: SETTINGS, viewerId: 7 });
        const [link] = links(host.querySelector('main > dialog')!);
        const said = () => link!.closest('form')!.querySelector('[role="status"]')!.textContent!.trim();

        link!.click();
        const visit = inertia.visits[0]!;
        // `false` is what keeps Inertia from putting its error page in place of this one.
        if (status) expect(visit.httpException!(status)).toBe(false);
        else visit.networkError();
        await nextTick();

        expect(said()).toBe(nb[key]);
        expect(link!.disabled).toBe(false);

        // The next press starts from an empty region, so the same words are announced again.
        link!.click();
        await nextTick();
        expect(said()).toBe('');
    });

    it.each(PAGES)('%s: offers none where the site can send no link', (_, component, props) => {
        expect(links(mount(component, props, false))).toEqual([]);
    });

    it('stands at the new email address too, and each says only what its own press did', async () => {
        const host = mount(ProfileEdit, {});
        await type(field(host, 'email'), 'elsewhere@example.com');
        expect(links(host)).toHaveLength(2);

        links(host)[0]!.click();
        inertia.page.flash = { password_link: MARI.email };
        inertia.visits[0]!.accept();
        await nextTick();

        const said = [...host.querySelectorAll('[role="status"]')].map((region) => region.textContent!.trim());
        expect(said).toEqual([nb['account.forgot.sent_own'].replace('{email}', MARI.email), '']);
    });
});

describe('ProfileEdit', () => {
    const mount = (locale = 'nb') =>
        mountPage(
            ProfileEdit,
            { languages: LANGUAGES, auth: { user: MARI }, canReset: true },
            { locale, ...(locale === 'en' ? { messages: en } : {}) },
        );
    const profileForm = (host: HTMLElement) => host.querySelector('form')!;

    it('starts with what the profile holds now', () => {
        const host = mount();

        for (const name of ['name', 'username', 'email']) expectAutofill(field(host, name)!, name);
        expect(host.querySelector('h1')!.textContent).toBe('Rediger profil');
        expect(field(host, 'name')!.value).toBe('Mari Eksempel');
        expect(field(host, 'username')!.value).toBe('mari');
        expect(field(host, 'email')!.value).toBe('mari@example.com');
        // The password is changed by a form of its own, below.
        expect(host.querySelector('form')!.querySelector('input[type="password"]')).toBeNull();
        expect(submitButton(host).textContent!.trim()).toBe('Lagre endringer');
        expect(host.querySelector('.account-links a')!.getAttribute('href')).toBe('/profil');
    });

    it('sends the three fields to PUT /profile, and cannot be sent twice while it is out', async () => {
        const host = mount();
        await type(field(host, 'name'), 'Mari Ny');

        await submit(host);

        expect(inertia.visits[0]).toMatchObject({
            method: 'put',
            url: '/profile',
            data: { name: 'Mari Ny', username: 'mari', email: 'mari@example.com' },
        });
        // The settings have one place, the profile itself: a form that sent them too would write back old ones.
        expect(inertia.visits[0]!.data).not.toHaveProperty('settings');
        expect(host.querySelector('select, input[type="checkbox"]')).toBeNull();
        expect(submitButton(host).disabled).toBe(true);
    });

    it('saves in the language of the page, and cancels back to the profile in it', async () => {
        const host = mount('en');
        expect(host.querySelector('.quiet-head .quiet-link')!.getAttribute('href')).toBe('/en/profil');
        expect(host.querySelector('.quiet-head .quiet-link')!.textContent!.trim()).toBe(en['nav.profile']);
        expect(host.querySelector('.account-links a')!.getAttribute('href')).toBe('/en/profil');

        await submit(host);
        expect(inertia.visits[0]!.url).toBe('/en/profile');
    });

    it('asks for the password under the email address only while the address is another one', async () => {
        const host = mount();
        const asked = () => profileForm(host).querySelector<HTMLInputElement>('input[name="current_password"]');
        expect(asked()).toBeNull();

        // The same address in other casing and with a space is the account's own.
        await type(field(host, 'email'), ' Mari@Example.com ');
        expect(asked()).toBeNull();

        await type(field(host, 'email'), 'elsewhere@example.com');
        expectAutofill(asked()!, 'current-password');
        expect(asked()!.type).toBe('password');
        expect(host.querySelector(`label[for="${asked()!.id}"]`)!.textContent).toBe(nb['account.edit.password']);
        await type(asked(), 'correct-horse');
        await submit(host);
        expect(inertia.visits[0]!.data).toMatchObject({
            email: 'elsewhere@example.com',
            current_password: 'correct-horse',
        });
    });

    it('takes the field away with the old address, and sends no password then', async () => {
        const host = mount();
        await type(field(host, 'email'), 'elsewhere@example.com');
        await type(field(host, 'current_password'), 'correct-horse');

        await type(field(host, 'email'), 'mari@example.com');
        await submit(host);

        expect(profileForm(host).querySelector('input[type="password"]')).toBeNull();
        expect(inertia.visits[0]!.data.current_password).toBe('');
    });

    it.each(['account.error.password_required', 'account.error.password_wrong'] as const)(
        'shows the field and the refusal (%s), emptied and focused, whatever address the page knew',
        async (key) => {
            const host = mount();
            await submit(host);

            inertia.visits[0]!.refuse({ current_password: key });
            await nextTick();
            await nextTick();
            await nextTick();

            const asked = profileForm(host).querySelector<HTMLInputElement>('input[name="current_password"]')!;
            expect(asked.closest('.field')!.querySelector('.field-error')!.textContent).toBe(nb[key]);
            expect(asked.value).toBe('');
            expect(document.activeElement).toBe(asked);
        },
    );

    it('tells in words, on the field, that too many names or addresses were tried (the hour limit)', async () => {
        const host = mount('en');
        await type(field(host, 'username'), 'someone_else');
        await submit(host);

        inertia.visits[0]!.refuse({ username: 'account.error.throttled' });
        await nextTick();
        await nextTick();

        expect(errorOf(host, 'username')).toBe('Too many attempts. Wait a moment and try again.');
        expect(errorOf(host, 'email')).toBeNull();
        expect(document.activeElement).toBe(field(host, 'username'));
    });

    it('shows the server errors under their fields, in the language of the page', async () => {
        const host = mount();
        await submit(host);

        inertia.visits[0]!.refuse({
            username: 'account.error.username_format',
            email: 'account.error.email_taken',
        });
        await nextTick();
        await nextTick();

        expect(errorOf(host, 'username')).toBe(
            'Brukernavnet må ha 3–24 tegn: bokstavene a–z (uten æ, ø og å), tall eller understrek.',
        );
        expect(errorOf(host, 'email')).toBe('Det finnes allerede en konto med denne e-postadressen.');
        expect(errorOf(host, 'name')).toBeNull();
        expect(document.activeElement).toBe(field(host, 'username'));
    });

    it('says under the new password what it must be, also while it is being typed', async () => {
        const host = mount();
        const password = field(host, 'password')!;
        await type(password, 'kort');

        const hint = host.querySelector(`#${CSS.escape(password.getAttribute('aria-describedby')!)}`)!;
        expect(hint.textContent).toBe(nb['account.placeholder.new_password']);
        expect(password.placeholder).not.toBe(nb['account.placeholder.new_password']);
    });

    it('puts the focus in the form that was sent, past an old refusal in the other', async () => {
        const host = mount();
        await submit(host);
        inertia.visits[0]!.refuse({ email: 'account.error.email_format' });
        await nextTick();
        const form = host.querySelector<HTMLFormElement>('form[data-form="password"]')!;
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await nextTick();
        inertia.visits[1]!.refuse({ current_password: 'account.error.password_wrong' });
        await nextTick();
        await nextTick();

        expect(field(host, 'email')!.getAttribute('aria-invalid')).toBe('true');
        expect(document.activeElement).toBe(field(form, 'current_password'));
    });

    it('changes the password in a form of its own, and empties it when refused', async () => {
        const host = mount('en');
        const form = host.querySelector<HTMLFormElement>('form[data-form="password"]')!;
        await type(field(host, 'current_password'), 'the-old-one');
        await type(field(host, 'password'), 'short');

        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await nextTick();

        expect(inertia.visits).toHaveLength(1);
        expect(inertia.visits[0]).toMatchObject({
            method: 'put',
            url: '/en/profile/password',
            data: { current_password: 'the-old-one', password: 'short' },
        });
        expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);

        inertia.visits[0]!.refuse({ password: 'account.error.password_short' });
        await nextTick();
        await nextTick();

        expect(errorOf(host, 'password')).toBe(en['account.error.password_short']);
        expect([field(host, 'current_password')!.value, field(host, 'password')!.value]).toEqual(['', '']);
    });
});

describe('A form refused twice', () => {
    it.each([
        ['Login', Login, 'email', 'account.error.credentials'],
        ['Register', Register, 'email', 'account.error.email_taken'],
        ['ForgotPassword', ForgotPassword, 'email', 'account.error.email_format'],
        ['ResetPassword', ResetPassword, 'password', 'account.error.password_short'],
        ['ProfileEdit', ProfileEdit, 'email', 'account.error.email_format'],
    ] as const)('says the same fault anew on %s, where the focus already is', async (_, component, name, key) => {
        const props = { languages: LANGUAGES, open: true, altchaRequired: false, canRegister: true, canReset: true };
        const link = { token: 'x', email: MARI.email, account: 'mari', signedInAs: null };
        const host = mountPage(component as Component, { ...props, ...link, auth: { user: MARI } }, { messages: nb });
        const said = () => field(host, name)!.closest('.field, .field-row')!.querySelector('[role="alert"]');
        field(host, name)!.focus();
        await submit(host);
        inertia.visits[0]!.refuse({ [name]: key });
        await nextTick();
        const first = said();
        expect(first).not.toBeNull();

        // A live region is read as it comes: the old words go as the new try leaves.
        await submit(host);
        expect(said()).toBeNull();
        inertia.visits[1]!.refuse({ [name]: key });
        await nextTick();
        expect(said()).not.toBeNull();
        expect(said()).not.toBe(first);
    });
});

describe('A form that gets no answer', () => {
    const props = {
        languages: LANGUAGES,
        open: true,
        altchaRequired: false,
        canRegister: true,
        canReset: true,
        auth: { user: null },
    };
    const said = (host: HTMLElement) =>
        [...host.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent).filter(Boolean);

    it.each([
        ['Register', Register, {}],
        ['Login', Login, {}],
        ['ForgotPassword', ForgotPassword, {}],
        ['ResetPassword', ResetPassword, { token: 'x', email: MARI.email, account: 'mari', signedInAs: null }],
        ['ProfileEdit', ProfileEdit, { auth: { user: MARI } }],
    ])('says so on %s, and anew at the next try', async (_, component, more) => {
        const host = mountPage(component as Component, { ...props, ...more }, { messages: nb });
        await submit(host);
        inertia.visits[0]!.networkError();
        await nextTick();
        expect(said(host)).toEqual([nb['error.generic']]);
        expect(submitButton(host).disabled).toBe(false);
        await submit(host);
        expect(said(host)).toEqual([]);

        // The button is off while the request is out, and the browser drops the focus it had.
        inertia.visits[1]!.networkError();
        await nextTick();
        submitButton(host).focus();
        submitButton(host).click();
        await nextTick();
        submitButton(host).blur();
        inertia.visits[2]!.networkError();
        for (let i = 0; i < 6; i++) await nextTick();
        expect(document.activeElement).toBe(submitButton(host));
    });

    it('says nothing of the request the login page made by itself, and says it for the button', async () => {
        passkeyApi.supported.mockReturnValue(true);
        passkeyApi.autofill.mockResolvedValue(true);
        passkeyApi.login.mockRejectedValue(new PasskeyError('offline'));
        const host = mountPage(Login, props, { messages: nb });
        for (let i = 0; i < 6; i++) await nextTick();
        expect(said(host)).toEqual([]);
        expect(passkeyApi.login).toHaveBeenCalledTimes(1);
        const passkey = [...host.querySelectorAll<HTMLButtonElement>('button')].find((one) =>
            one.textContent!.includes(nb['account.login.passkey']),
        )!;
        passkey.focus();
        passkey.click();
        await nextTick();
        passkey.blur();
        for (let i = 0; i < 6; i++) await nextTick();
        expect(said(host)).toEqual([nb['error.generic']]);
        expect(document.activeElement).toBe(passkey);
    });
});

describe('the way to report what cannot be used', () => {
    it('is in the foot of the profile and of Log in, where somebody who cannot get in needs it', () => {
        const signedIn = { auth: { user: MARI }, passkeys: [], signIns: [], settings: SETTINGS, viewerId: 7 };
        const pages = [
            mountPage(Profile, { languages: LANGUAGES, ...signedIn, canReset: true }),
            mountPage(Login, { languages: LANGUAGES, canRegister: true, canReset: true }, { messages: nb }),
        ];
        for (const host of pages) {
            const link = host.querySelector('footer nav a[href$="/tilgjengelighet"]')!;
            expect(link.textContent!.trim()).toBe(nb['nav.about_accessibility']);
            expect(link.closest('nav')!.getAttribute('aria-label')).toBe(nb['nav.more']);
        }
    });
});
