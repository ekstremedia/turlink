// The account pages in the BUILT app, through the real forms: register, see the profile, edit it, log out, log in
// and delete the account, in two languages; what a refusal looks like; the "signed in" hint that lets the cacheable
// landing page show "My profile"; and the accessibility of the four pages in both themes.
//
// These pages need a database. The suite's own server has one (`tests/browser/start-app.sh` makes a throwaway one
// when it can: `psql` and a server to make it on); without one the tests skip and say so (and fail when `CI` is
// set: a green CI run must not have skipped the journeys), and every other browser test is unaffected. Each test makes its own account with a name no other has, so the tests run in parallel.
// With `TURLINK_URL` the specs write their made-up accounts to THAT server's database (see `database.sh`).
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, faults, judge, lowContrast, nameOf, tabThrough } from './accessibility';
import { documentationAddress, PASSWORD, register } from './accounts-support';
import { databaseMissing } from './database';
import { watchForProblems } from './support';

test.beforeEach(() => {
    // A skip here, with the reason; a failure on CI (`databaseMissing` says why).
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
});

const LANGUAGES = {
    nb: { prefix: '', name: 'Ola Nordmann', renamed: 'Ola Fjellvandrer' },
    es: { prefix: '/es', name: 'Marta Montañas', renamed: 'Marta Senderista' },
} as const;
/** The languages the journey runs in. */
type Code = keyof typeof LANGUAGES;

const texts: Record<string, Record<string, string>> = {};
/** A text of the site in a language: read from the language file, so that the tests say what a visitor reads. */
function t(code: Code | 'en' | 'nn', key: string, values: Record<string, string> = {}): string {
    texts[code] ??= JSON.parse(readFileSync(`lang/${code}.json`, 'utf8'));
    const text = texts[code]![key];
    if (text === undefined) throw new Error(`no text ${key} in ${code}`);
    return Object.entries(values).reduce((said, [name, value]) => said.replace(`{${name}}`, value), text);
}

let made = 0;
const run = Date.now().toString(36);

/** An account no other test has: the username is at most 24 characters (`b` and the run, a counter and the worker). */
function someone(code: Code) {
    const username = `b${run}${(made++).toString(36)}${test.info().parallelIndex}${code}`;
    return { ...LANGUAGES[code], username, email: `${username}@example.com` };
}

/** Fills a field by its label (exact: the show-password button is named "Show password" and also contains it). */
const field = (page: Page, code: Code, key: string) => page.getByLabel(t(code, key), { exact: true });

async function logIn(page: Page, code: Code, who: { prefix: string; email: string }, password = PASSWORD) {
    await page.goto(`${who.prefix}/logg-inn`);
    await field(page, code, 'account.field.email').fill(who.email);
    await field(page, code, 'account.field.password').fill(password);
    await page.getByRole('button', { name: t(code, 'account.login.submit'), exact: true }).click();
}

const hint = (page: Page) => page.evaluate(() => localStorage.getItem('turlink-account'));

for (const code of Object.keys(LANGUAGES) as Code[]) {
    test(`${code}: register, edit, log out, log in and delete the account`, async ({ page, baseURL }) => {
        // Leaving the profile immediately can cancel its read to discover the private badge channel.
        const problems = watchForProblems(
            page,
            baseURL!,
            (request) => request.method() === 'GET' && request.url() === new URL('/account/updates', baseURL).href,
        );
        const who = someone(code);

        // Registering leads to the profile, greets once, and the device now knows it is signed in.
        await register(page, (key) => t(code, key), who);
        await expect(page.locator('html')).toHaveAttribute('lang', code);
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(who.name);
        await expect(page).toHaveTitle(new RegExp(`^${t(code, 'account.profile.title')}`));
        await expect(page.getByRole('status')).toHaveText(t(code, 'account.notice.registered'));
        for (const [document, address] of [
            ['privacy', 'personvern'],
            ['terms', 'vilkar'],
        ]) {
            await expect(
                page.getByRole('link', { name: t(code, `nav.about_${document}`), exact: true }),
            ).toHaveAttribute('href', `${who.prefix}/${address}`);
        }
        await expect(page.locator('[data-detail="username"]')).toHaveText(`@${who.username}`);
        await expect(page.locator('[data-detail="email"]')).toHaveText(who.email);
        expect(await hint(page)).not.toBeNull();

        // A guest page is not for someone who is signed in.
        await page.goto(`${who.prefix}/logg-inn`);
        await expect(page).toHaveURL(`${who.prefix}/profil`);

        // The landing page is cached and knows nothing of the session: the device's hint is what shows "My profile".
        await page.goto(who.prefix || '/');
        const profileLink = page.getByRole('link', { name: t(code, 'nav.profile') });
        await expect(profileLink).toBeVisible();
        await expect(page.getByRole('link', { name: t(code, 'nav.login') })).toBeHidden();
        await profileLink.click();
        await expect(page).toHaveURL(`${who.prefix}/profil`);

        // Edit: the form starts as the profile is, a refusal says why, and a save leads back with a notice.
        await page.getByRole('link', { name: t(code, 'account.profile.edit') }).click();
        await expect(page).toHaveURL(`${who.prefix}/profil/rediger`);
        await expect(field(page, code, 'account.field.name')).toHaveValue(who.name);
        await field(page, code, 'account.field.username').fill('no');
        await page.getByRole('button', { name: t(code, 'account.edit.submit') }).click();
        await expect(page.getByText(t(code, 'account.error.username_format'))).toBeVisible();
        await expect(field(page, code, 'account.field.username')).toBeFocused();
        const updated = { ...someone(code), name: who.renamed };
        await field(page, code, 'account.field.username').fill(updated.username);
        await field(page, code, 'account.field.name').fill(updated.name);
        const current = field(page, code, 'account.edit.password');
        await expect(current).toBeHidden();
        await field(page, code, 'account.field.email').fill(updated.email);
        await current.fill('not the password');
        await page.getByRole('button', { name: t(code, 'account.edit.submit') }).click();
        await expect(page.getByText(t(code, 'account.error.password_wrong'))).toBeVisible();
        await expect(current).toHaveValue('');
        await current.fill(PASSWORD);
        await page.getByRole('button', { name: t(code, 'account.edit.submit') }).click();
        await expect(page).toHaveURL(`${who.prefix}/profil`);
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(updated.name);
        await expect(page.locator('[data-detail="username"]')).toHaveText(`@${updated.username}`);
        await expect(page.locator('[data-detail="email"]')).toHaveText(updated.email);
        await expect(page.getByRole('status')).toHaveText(t(code, 'account.notice.saved'));

        // The password has a form of its own on the edit page. This browser stays signed in (the logout below is a
        // write on the new session), and from here on the new password is the account's.
        const changed = `${PASSWORD}, changed`;
        await page.getByRole('link', { name: t(code, 'account.profile.edit') }).click();
        await field(page, code, 'account.change_password.current').fill(PASSWORD);
        await field(page, code, 'account.change_password.new').fill(changed);
        // The button once sat flush against the field above it.
        const air = await page
            .locator('[data-form="password"] > button')
            .evaluate(
                (button) =>
                    button.getBoundingClientRect().top - button.previousElementSibling!.getBoundingClientRect().bottom,
            );
        expect(air).toBeGreaterThanOrEqual(16);
        await page.getByRole('button', { name: t(code, 'account.change_password.submit') }).click();
        await expect(page).toHaveURL(`${who.prefix}/profil`);
        await expect(page.getByRole('status')).toHaveText(t(code, 'account.notice.password_changed'));

        // Log out: the landing page, in the same language, with the hint gone, and the profile is closed again.
        await page.getByRole('button', { name: t(code, 'account.profile.logout') }).click();
        await expect(page).toHaveURL(who.prefix || '/');
        expect(await hint(page)).toBeNull();
        await expect(page.getByRole('link', { name: t(code, 'nav.login') })).toBeVisible();
        await expect(page.getByRole('link', { name: t(code, 'nav.profile') })).toBeHidden();
        await page.goto(`${who.prefix}/profil`);
        await expect(page).toHaveURL(`${who.prefix}/logg-inn`);

        // A wrong password is refused with one answer, and the form keeps the email and drops the password.
        await logIn(page, code, updated, 'not the password');
        await expect(page.getByText(t(code, 'account.error.credentials'))).toBeVisible();
        await expect(field(page, code, 'account.field.email')).toHaveValue(updated.email);
        await expect(field(page, code, 'account.field.password')).toHaveValue('');
        expect(await hint(page)).toBeNull();

        // The new address signs in, and all three changes survive a new session.
        await logIn(page, code, updated, changed);
        await expect(page).toHaveURL(`${who.prefix}/profil`);
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(updated.name);
        await expect(page.locator('[data-detail="username"]')).toHaveText(`@${updated.username}`);
        await expect(page.locator('[data-detail="email"]')).toHaveText(updated.email);
        expect(await hint(page)).not.toBeNull();

        // Delete asks for the password: a wrong one changes nothing, the right one ends the account.
        await page.getByRole('button', { name: t(code, 'account.profile.delete') }).click();
        const dialog = page.getByRole('dialog', { name: t(code, 'account.delete.title') });
        await expect(dialog).toBeVisible();
        await dialog.getByLabel(t(code, 'account.field.password'), { exact: true }).fill('not the password');
        await dialog.getByRole('button', { name: t(code, 'account.profile.delete') }).click();
        await expect(dialog.getByText(t(code, 'account.error.password_wrong'))).toBeVisible();
        await expect(page).toHaveURL(`${who.prefix}/profil`);
        expect(await hint(page)).not.toBeNull();

        await dialog.getByLabel(t(code, 'account.field.password'), { exact: true }).fill(changed);
        await dialog.getByRole('button', { name: t(code, 'account.profile.delete') }).click();
        await expect(page).toHaveURL(who.prefix || '/');
        expect(await hint(page)).toBeNull();

        // The account is gone: its credentials no longer work.
        await logIn(page, code, updated, changed);
        await expect(page.getByText(t(code, 'account.error.credentials'))).toBeVisible();

        // The browser logs the 409 of Inertia's "load this address as a page" that answers logout and delete: those two.
        // A request may also be reported cancelled when the page is already leaving; nothing else is allowed.
        const answers409 = problems.filter((problem) => problem.includes('status of 409'));
        expect(answers409).toHaveLength(2);
        const left = new RegExp(`^request failed: ${baseURL}(${who.prefix})?/(logout|profile) \\(`);
        expect(problems.filter((problem) => !answers409.includes(problem) && !left.test(problem))).toEqual([]);
    });
}

test('the links below the headings switch between login and signup in the current language', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    for (const code of ['nb', 'nn', 'en', 'es'] as const) {
        const prefix = code === 'nb' ? '' : `/${code}`;
        await page.goto(`${prefix}/logg-inn`);
        const prompt = page.locator('form > h1 + .enter-switch');
        await expect(prompt).toContainText(t(code, 'account.login.no_account'));
        await page.evaluate(() => document.fonts.ready);
        const brand = page.locator('.quiet-head .brand');
        const position = await brand.boundingBox();
        const tools = page.locator('.quiet-head .reading-tools');
        await expect(tools.locator('.lang summary')).toBeInViewport({ ratio: 1 });
        await expect(tools.locator('[data-theme-switch]')).toBeInViewport({ ratio: 1 });
        const controls = await tools.boundingBox();
        await prompt.getByRole('link', { name: t(code, 'nav.register') }).click();
        await expect(page).toHaveURL(`${prefix}/opprett-konto`);
        await expect(page.locator('form .enter-intro')).toHaveCount(0);
        await expect(prompt).toContainText(t(code, 'account.register.has_account'));
        expect(await brand.boundingBox()).toEqual(position);
        expect(await tools.boundingBox()).toEqual(controls);
        await prompt.getByRole('link', { name: t(code, 'nav.login') }).click();
        await expect(page).toHaveURL(`${prefix}/logg-inn`);
        await expect(prompt).toContainText(t(code, 'account.login.no_account'));
        expect(await brand.boundingBox()).toEqual(position);
        expect(await tools.boundingBox()).toEqual(controls);
    }
});

test('login slides left for signup and returns from the left, unless motion is reduced', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/logg-inn');
    // Hold the snapshots as soon as the browser creates them, even if a slow frame takes longer than the slide.
    await page.evaluate(() => {
        const start = document.startViewTransition.bind(document);
        document.startViewTransition = (update) => {
            const transition = start(update);
            void transition.ready.then(() => {
                for (const animation of document.getAnimations()) {
                    animation.pause();
                    animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 2;
                }
            });
            return transition;
        };
    });
    for (const [from, to, address, direction] of [
        ['login', 'register', '/opprett-konto', -1],
        ['register', 'login', '/logg-inn', 1],
    ] as const) {
        await page.locator('.enter-switch a').click();
        await expect(page).toHaveURL(address);
        await page.waitForFunction(() =>
            document.getAnimations().some((animation) => animation.playState === 'paused'),
        );
        const motion = await page.evaluate(
            ({ from, to }) => {
                const offset = (pseudo: string) => getComputedStyle(document.documentElement, pseudo).translate;
                const layer = (name: string) =>
                    Number.parseInt(
                        getComputedStyle(document.documentElement, `::view-transition-group(${name})`).zIndex,
                    ) || 0;
                return {
                    old: offset(`::view-transition-old(auth-${from})`),
                    next: offset(`::view-transition-new(auth-${to})`),
                    background: offset('::view-transition-new(root)'),
                    aboveGround: ['brand', 'auth-login', 'auth-register'].every(
                        (name) => layer(name) > layer('auth-ground'),
                    ),
                };
            },
            { from, to },
        );
        expect(parseFloat(motion.old) * direction).toBeGreaterThan(0);
        expect(parseFloat(motion.next) * direction).toBeLessThan(0);
        expect(motion.background).toBe('none');
        expect(motion.aboveGround).toBe(true);
        await page.evaluate(() => document.getAnimations().forEach((animation) => animation.play()));
        await page.waitForFunction(() => document.getAnimations().length === 0);
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.locator('.enter-switch a').press('Enter');
    await expect(page.locator('input[name="name"]')).toBeVisible();
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});

test('ALTCHA runs locally on submit and a failed check can be retried without posting the form', async ({
    page,
    baseURL,
}) => {
    const who = someone('nb');
    const origin = new URL(baseURL!).origin;
    const external: string[] = [];
    let checks = 0;
    let registrations = 0;
    await page
        .context()
        .setExtraHTTPHeaders({ 'X-Forwarded-For': documentationAddress(test.info().workerIndex, made) });
    await page.context().route('**/*', (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.origin !== origin) {
            external.push(url.origin);
            return route.abort();
        }
        if (url.pathname === '/register' && request.method() === 'POST') registrations++;
        // Disconnect the first challenge only. The retry runs the real worker and reaches the real verifier.
        if (url.pathname === '/api/auth/altcha' && ++checks === 1) return route.abort('internetdisconnected');
        return route.continue();
    });

    await page.goto('/opprett-konto');
    await expect(page.locator('.enter-note')).toHaveText(t('nb', 'account.register.private'));
    await expect(page.locator('form')).not.toContainText(/altcha/i);
    await field(page, 'nb', 'account.field.username').fill(who.username);
    await field(page, 'nb', 'account.field.name').fill(who.name);
    await field(page, 'nb', 'account.field.email').fill(who.email);
    await field(page, 'nb', 'account.field.password').fill(PASSWORD);
    const terms = page.locator('input[name="terms_version"]');
    if (await terms.count()) await terms.check();
    const submit = page.getByRole('button', { name: t('nb', 'account.register.submit') });
    expect(checks).toBe(0);
    await submit.click();
    await expect(page.getByRole('alert')).toHaveText(t('nb', 'account.error.altcha'));
    expect(checks).toBe(1);
    expect(registrations).toBe(0);
    await expect(field(page, 'nb', 'account.field.email')).toHaveValue(who.email);

    await submit.click();
    await expect(page).toHaveURL('/profil', { timeout: 30_000 });
    expect(checks).toBe(2);
    expect(registrations).toBe(1);
    expect(external).toEqual([]);
});

test('leaving the signup name fills only an untouched empty username', async ({ page }) => {
    await page.goto('/opprett-konto');
    const name = field(page, 'nb', 'account.field.name');
    const username = field(page, 'nb', 'account.field.username');
    await name.fill('Åse Nord');
    await expect(username).toHaveValue('');
    await name.press('Tab');
    await expect(username).toBeFocused();
    await expect(username).toHaveValue('aasenord');
    for (const choice of ['walker_42', '']) {
        await username.fill(choice);
        await name.fill('Kari Eksempel');
        await name.press('Tab');
        await expect(username).toHaveValue(choice);
    }
});

test('a taken full-name suggestion gets four digits and signup uses its own fresh proof', async ({ page }) => {
    const occupied = someone('nb').username.padEnd(24, 'x');
    await register(page, (key) => t('nb', key), { username: occupied });
    await page.context().clearCookies();
    await page.goto('/opprett-konto');
    const name = field(page, 'nb', 'account.field.name');
    const username = field(page, 'nb', 'account.field.username');
    let challenges = 0;
    page.on('request', (request) => {
        if (new URL(request.url()).pathname === '/api/auth/altcha') challenges++;
    });
    const lookup = page.waitForResponse('**/api/auth/username');
    await name.fill(`${occupied.slice(0, 5).toUpperCase()} ${occupied.slice(5)}`);
    await name.press('Tab');
    const response = await lookup;
    expect(response.status()).toBe(200);
    const request = response.request();
    expect(request.method()).toBe('POST');
    expect(Object.keys(request.postDataJSON()).sort()).toEqual(['altcha', 'username']);
    expect(request.postDataJSON().username).toBe(occupied);
    await expect(username).toHaveValue(new RegExp(`^${occupied.slice(0, 20)}[0-9]{4}$`));
    expect(challenges).toBe(1);

    const offered = await username.inputValue();
    await field(page, 'nb', 'account.field.email').fill(someone('nb').email);
    await field(page, 'nb', 'account.field.password').fill(PASSWORD);
    const terms = page.locator('input[name="terms_version"]');
    if (await terms.count()) await terms.check();
    await page.getByRole('button', { name: t('nb', 'account.register.submit') }).click();
    await expect(page).toHaveURL('/profil', { timeout: 30_000 });
    await expect(page.locator('[data-detail="username"]')).toHaveText(`@${offered}`);
    expect(challenges).toBe(2);
});

test('an empty register form says what is missing, in the language of the page, and puts the cursor on the first field', async ({
    page,
}) => {
    await page.goto('/es/opprett-konto');
    await page.getByRole('button', { name: t('es', 'account.register.submit') }).click();

    for (const key of ['name_required', 'username_required', 'email_required', 'password_required']) {
        await expect(page.getByText(t('es', `account.error.${key}`))).toBeVisible();
    }
    await expect(field(page, 'es', 'account.field.name')).toBeFocused();
    await expect(field(page, 'es', 'account.field.name')).toHaveAttribute('aria-invalid', 'true');
    // The error is tied to its field, so that it is read when the field is reached.
    const describedBy = await field(page, 'es', 'account.field.name').getAttribute('aria-describedby');
    await expect(page.locator(`#${describedBy}`)).toHaveText(t('es', 'account.error.name_required'));
    expect(await hint(page)).toBeNull();
});

test('Register is all in sight without scrolling, on a phone and on a computer', async ({ page }) => {
    for (const [width, height, whole, path] of [
        [390, 844, true, '/opprett-konto'],
        [360, 740, true, '/opprett-konto'],
        [1280, 800, true, '/opprett-konto'],
        [1280, 800, true, '/en/opprett-konto'],
        [1366, 768, true, '/opprett-konto'],
        // The smallest iPhone with its browser's bars showing: the button is in sight, and the foot line a little below.
        [375, 667, false, '/opprett-konto'],
    ] as const) {
        await page.setViewportSize({ width, height });
        await page.goto(path);
        for (const part of ['h1', '.legal-line', '.field-group', 'main form button[type="submit"]'])
            await expect(page.locator(part).first(), `${part} at ${width}`).toBeInViewport({ ratio: 1 });
        const over = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
        if (whole) expect(over, `the page scrolls at ${width} x ${height}`).toBeLessThanOrEqual(0);
    }
});

test('what a refused form says stands on the page’s ground, and not on the photograph', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/opprett-konto');
    await field(page, 'nb', 'account.field.password').fill('1234567');
    await page.getByRole('button', { name: t('nb', 'account.register.submit') }).click();
    await expect(page.locator('.field-error').first()).toBeVisible();
    // The ground is the form's own, so it reaches as far down as the form does, however much is said.
    const [ground, last] = await page.evaluate(() => {
        const form = document.querySelector<HTMLElement>('main form')!;
        const before = getComputedStyle(form, '::before');
        const said = [...document.querySelectorAll('.field-error')].at(-1)!.getBoundingClientRect();
        return [form.getBoundingClientRect().bottom - Number.parseFloat(before.bottom), said.bottom];
    });
    // The last 4.5rem of it fade into the photograph.
    expect(last).toBeLessThan(ground! - 72);
});

test('the password can be shown and hidden, and a short one is refused', async ({ page }) => {
    await page.goto('/opprett-konto');
    const password = field(page, 'nb', 'account.field.password');
    await password.fill('1234567');
    await expect(password).toHaveAttribute('type', 'password');

    await page.getByRole('button', { name: t('nb', 'account.password.show') }).click();
    await expect(password).toHaveAttribute('type', 'text');
    await page.getByRole('button', { name: t('nb', 'account.password.hide') }).click();
    await expect(password).toHaveAttribute('type', 'password');

    await page.getByRole('button', { name: t('nb', 'account.register.submit') }).click();
    await expect(page.getByText(t('nb', 'account.error.password_short'))).toBeVisible();
});

test('the profile and its edit page are closed to a visitor who is not signed in', async ({ page }) => {
    for (const [path, goes] of [
        ['/profil', '/logg-inn'],
        ['/profil/rediger', '/logg-inn'],
        ['/en/profil', '/en/logg-inn'],
        ['/nn/profil/rediger', '/nn/logg-inn'],
    ]) {
        await page.goto(path!);
        await expect(page).toHaveURL(goes!);
    }
});

test('on a phone the account links are in the menu, and follow whether this device is signed in', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    const who = someone('nb');
    // An unknown address has the site header and no session, so its menu follows the hint on this device.
    const menu = page.locator('dialog[open]');
    const link = (key: string) => menu.getByRole('link', { name: t('nb', key) });
    const openMenu = async () => {
        await page.getByRole('button', { name: t('nb', 'nav.open_menu') }).click();
        await expect(menu).toBeVisible();
    };

    // A guest is offered the two ways in, and no profile.
    await page.goto('/finnes-ikke');
    await openMenu();
    await expect(link('nav.login')).toBeVisible();
    await expect(link('nav.register')).toBeVisible();
    await expect(link('nav.profile')).toBeHidden();
    await page.keyboard.press('Escape');

    // Signed in, the same menu offers the profile instead.
    await register(page, (key) => t('nb', key), who);
    await expect.poll(() => hint(page)).toBe('1');
    await page.goto('/finnes-ikke');
    await openMenu();
    await expect(link('nav.profile')).toBeVisible();
    await expect(link('nav.login')).toBeHidden();
    await expect(link('nav.register')).toBeHidden();
    await page.keyboard.press('Escape');

    // And after logging out, the two ways in are back.
    await page.goto('/profil');
    await page.getByRole('button', { name: t('nb', 'account.profile.logout') }).click();
    await expect(page).toHaveURL('/');
    await page.goto('/finnes-ikke');
    await openMenu();
    await expect(link('nav.login')).toBeVisible();
    await expect(link('nav.profile')).toBeHidden();
});

test('a field of the login form is its whole row, its error stands in the row, and the page does not widen a small phone', async ({
    page,
}) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto('/es/logg-inn');
    const email = field(page, 'es', 'account.field.email');
    const row = page.locator('.field-row').first();
    const box = (await row.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect((await email.boundingBox())!).toEqual(box);

    // On the label, in the row's corner: the caret lands in the field.
    await page.mouse.click(box.x + 20, box.y + 12);
    await expect(email).toBeFocused();

    await page.getByRole('button', { name: t('es', 'account.login.submit'), exact: true }).click();
    const error = row.locator('.field-error');
    await expect(error).toHaveText(t('es', 'account.error.email_required'));
    await expect(email).toBeFocused();
    await expect(email).toHaveAccessibleDescription(t('es', 'account.error.email_required'));
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
});

test('the Spanish site header keeps every action in reach at larger text sizes', async ({ page }) => {
    await page.goto('/es/nowhere');
    await page.locator('.mast').waitFor();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [530, 1180, 1280, 1920]) {
        await page.setViewportSize({ width, height: 800 });
        for (const scale of [100, 130, 200]) {
            for (const signedIn of [false, true]) {
                const right = await page.locator('.mast').evaluate(
                    (header, { scale, signedIn }) => {
                        document.documentElement.style.fontSize = scale + '%';
                        document.documentElement.toggleAttribute('data-account', signedIn);
                        return Math.max(
                            ...[...header.querySelectorAll('a, button, summary')]
                                .filter((control) => control.checkVisibility())
                                .map((control) => control.getBoundingClientRect().right),
                        );
                    },
                    { scale, signedIn },
                );
                expect(right, `${width} px, ${scale}%, signed in ${signedIn}`).toBeLessThanOrEqual(width);
            }
        }
    }
    await page.locator('.lang summary').click();
    await page.locator('.lang a[hreflang=en]').click();
    await expect(page).toHaveURL('/en/nowhere');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});

test('the English signup link fits below the login heading and leaves the header clear at 320 px', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/en/logg-inn');
    const signup = page.locator('form > h1 + .enter-switch').getByRole('link', { name: t('en', 'nav.register') });
    await expect(signup).toHaveAttribute('href', '/en/opprett-konto');
    await page.evaluate(() => document.fonts.ready);
    await expect(signup).toBeInViewport({ ratio: 1 });
    const title = (await page.locator('form > h1').boundingBox())!;
    expect((await signup.boundingBox())!.y).toBeGreaterThanOrEqual(title.y + title.height);

    const header = page.locator('.quiet-head');
    await expect(header.getByRole('link', { name: t('en', 'nav.register') })).toHaveCount(0);
    const brand = header.locator('.brand');
    const language = header.locator('.lang summary');
    const theme = header.locator('[data-theme-switch]');
    for (const control of [brand, language, theme]) await expect(control).toBeInViewport({ ratio: 1 });
    const mark = (await brand.boundingBox())!;
    expect(mark.x + mark.width).toBeLessThanOrEqual((await language.boundingBox())!.x);
});

test('the phone profile keeps theme and language in the header and changes language in place', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await register(page, (key) => t('nb', key), someone('nb'));
    const header = page.locator('header');
    await expect(page.locator('footer .lang, footer [data-theme-switch]')).toHaveCount(0);
    await header.getByRole('button', { name: t('nb', 'nav.theme_light') }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    await page.getByRole('button', { name: t('nb', 'account.sign_ins.title') }).click();
    await header.locator('.lang > summary').click();
    await header.locator('.lang a[hreflang="es"]').click();
    await expect(page).toHaveURL('/es/profil');
    await expect(header.getByRole('link', { name: t('es', 'nav.to_map') })).toHaveAttribute('href', '/es/kart');
    await expect(page.getByRole('button', { name: t('es', 'account.sign_ins.title') })).toHaveAttribute(
        'aria-expanded',
        'true',
    );
});

test('editing on a phone keeps the draft when changing theme and language from the header', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    const who = someone('nb');
    await register(page, (key) => t('nb', key), who);
    await page.getByRole('link', { name: t('nb', 'account.profile.edit') }).click();
    await field(page, 'nb', 'account.field.name').fill(who.renamed);
    const header = page.locator('header');
    await expect(page.locator('.lang')).toHaveCount(1);
    await expect(page.locator('[data-theme-switch]')).toHaveCount(1);
    await header.getByRole('button', { name: t('nb', 'nav.theme_light') }).click();
    await header.locator('.lang > summary').click();
    await header.locator('.lang a[hreflang="es"]').click();
    await expect(page).toHaveURL('/es/profil/rediger');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(field(page, 'es', 'account.field.name')).toHaveValue(who.renamed);
    const back = header.getByRole('link', { name: t('es', 'nav.profile') });
    await expect(back).toHaveAttribute('href', '/es/profil');
    await back.click();
    await expect(page).toHaveURL('/es/profil');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(who.name);
});

test('account pages fetch only the selected ridge photo on phones', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    // Routing turns off the cache so each direct visit has to ask for its photograph.
    const photos: string[] = [];
    await page.route('**/images/*.webp', (route) => {
        photos.push(new URL(route.request().url()).pathname);
        return route.continue();
    });
    for (const signedIn of [false, true]) {
        if (signedIn) await register(page, (key) => t('nb', key), someone('nb'));
        for (const colorScheme of ['dark', 'light'] as const) {
            // Changing the device theme on the previous page would request its other photo during navigation.
            await page.goto('about:blank');
            await page.emulateMedia({ colorScheme });
            const photo = colorScheme === 'dark' ? 'sunset' : 'daylight';
            for (const path of signedIn ? ['/profil', '/profil/rediger', '/venner'] : ['/opprett-konto', '/logg-inn']) {
                photos.length = 0;
                await page.goto(path, { waitUntil: 'networkidle' });
                await expect(page).toHaveURL(path);
                await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
                expect(photos, `${path} in ${colorScheme}`).toEqual([`/images/ridge-${photo}-phone.webp`]);
            }
        }
    }
});

test('a setting is saved the moment it is changed, survives a reload, and goes back when the server says no', async ({
    page,
}) => {
    const nb = (key: string, values = {}) => t('nb', key, values);
    await register(page, nb, someone('nb'));
    // By the name a screen reader says: the row's words, without the choices of the list that is in the row too.
    const list = (key: string) => page.getByRole('combobox', { name: nb(key), exact: true });
    const friends = page.getByRole('switch', { name: nb('account.settings.friends'), exact: true });
    const notice = page.getByRole('status').locator('.app-toast').first();

    // Three changes, and three requests with one setting in each.
    const sent: unknown[] = [];
    page.on('request', (request) => {
        if (request.method() === 'PATCH') sent.push(request.postDataJSON());
    });
    await list('account.settings.hide_ends').selectOption({ label: nb('account.settings.metres', { metres: '500' }) });
    await expect(notice).toHaveText(nb('account.settings.saved'));
    await list('account.settings.link_days').selectOption({ label: nb('account.settings.never') });
    // On the row's words: the whole row is the switch's label.
    await page.getByText(nb('account.settings.friends'), { exact: true }).click();
    await expect
        .poll(() => sent)
        .toEqual([
            { settings: { share_hide_ends_m: 500 } },
            { settings: { share_link_days: null } },
            { settings: { accept_friend_requests: false } },
        ]);
    const isSaved = async () => {
        await expect(list('account.settings.hide_ends')).toHaveValue('500');
        await expect(list('account.settings.link_days').locator('option:checked')).toHaveText(
            nb('account.settings.never'),
        );
        await expect(page.locator('[name="share_gpx"]')).toHaveCount(0);
        await expect(friends).not.toBeChecked();
    };
    await isSaved();
    // Back to the page from another, which Inertia draws from its history, and then from the server.
    await page.getByRole('link', { name: nb('account.profile.edit') }).click();
    await expect(page).toHaveURL('/profil/rediger');
    await page.goBack();
    await isSaved();
    await page.reload();
    await isSaved();

    // A refusal and a lost line: the switch goes back, and the reason stands under its row, tied to it.
    await page.route('**/account/me', (route) => route.abort());
    await friends.click();
    await expect(friends).not.toBeChecked();
    await expect(page.getByRole('alert')).toHaveText(nb('error.generic'));
    await expect(friends).toHaveAccessibleDescription(nb('error.generic'));
    await page.unroute('**/account/me');
    await page.context().clearCookies();
    await friends.click();
    await expect(page.getByRole('alert')).toHaveText(nb('api.error.unauthenticated'));
    await expect(friends).not.toBeChecked();
});

test('a setting is never saved for another account that has signed in to the browser meanwhile', async ({ page }) => {
    const nb = (key: string) => t('nb', key);
    const first = someone('nb');
    await register(page, nb, first);
    const other = await page.context().newPage();
    await other.goto('/profil');
    await other.getByRole('button', { name: nb('account.profile.logout') }).click();
    await expect(other).toHaveURL('/');
    const second = { ...someone('nb'), name: 'Per Prøvesen' };
    await register(other, nb, second);

    // The first page still shows the first account. A press there changes nothing, and shows who is signed in.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(first.name);
    const friends = page.getByRole('switch', { name: nb('account.settings.friends') });
    await friends.click();
    await expect(page.locator('[data-detail="username"]')).toHaveText(`@${second.username}`);
    await expect(friends).toBeChecked();
});

test('a long name and a long address do not widen the profile on a 320 px phone, and the passkeys fold out', async ({
    page,
}) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const nb = (key: string) => t('nb', key);
    const who = someone('nb');
    await register(page, nb, { ...who, name: `Kristoffer ${'Bjørnsen'.repeat(9)}` });
    await page.goto('/profil/rediger');
    const long = `${who.username}.${'w'.repeat(30)}@${'example'.repeat(6)}.com`;
    await field(page, 'nb', 'account.field.email').fill(long);
    await field(page, 'nb', 'account.edit.password').fill(PASSWORD);
    await page.getByRole('button', { name: nb('account.edit.submit') }).click();
    await expect(page.locator('[data-detail="email"]')).toHaveText(long);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);

    // The address is said again, inside a sentence, once the link for a forgotten password is sent to it.
    const forgot = { name: nb('account.forgot.title'), exact: true };
    const sent = nb('account.forgot.sent_own').replace('{email}', long);
    await page.goto('/profil/rediger');
    await page.getByRole('button', forgot).click();
    await expect(page.getByText(sent, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);

    // A modal dialog scrolls by itself, so what is too wide in it never widens the document.
    await page.goto('/profil');
    await page.getByRole('button', { name: nb('account.profile.delete'), exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', forgot).click();
    await expect(dialog.getByText(sent, { exact: true })).toBeVisible();
    expect(await dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
    await dialog.getByRole('button', { name: nb('account.delete.cancel'), exact: true }).click();
    await expect(dialog).toBeHidden();

    const fold = page.getByRole('button', { name: nb('account.passkey.title') });
    const add = page.getByRole('button', { name: nb('account.passkey.add') }).last();
    await expect(add).toBeHidden();
    await fold.click();
    await expect(add).toBeVisible();
    await expect(fold).toHaveAttribute('aria-expanded', 'true');
    await fold.click();
    await expect(add).toBeHidden();
    // Wider, the list is always there and has no button.
    await page.setViewportSize({ width: 800, height: 900 });
    await expect(add).toBeVisible();
    await expect(fold).toBeHidden();
});

test('the language links keep the page: the register form in another language is the same form', async ({ page }) => {
    await page.goto('/opprett-konto');
    const name = page.locator('input[name="name"]');
    await name.fill('Test walker');
    const trigger = page.locator('.lang > summary');
    const flag = () => trigger.evaluate((node) => getComputedStyle(node, '::before').backgroundImage);
    await expect(trigger).toHaveAccessibleName('Språk: Norsk bokmål');
    const norwegian = await flag();
    expect(norwegian).not.toBe('none');
    await trigger.click();
    const english = await page
        .getByRole('link', { name: 'English' })
        .evaluate((node) => getComputedStyle(node, '::before').backgroundImage);
    expect(english).not.toBe('none');
    expect(english).not.toBe(norwegian);
    await page.getByRole('link', { name: 'English' }).click();

    await expect(page).toHaveURL('/en/opprett-konto');
    await expect(name).toHaveValue('Test walker');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(trigger).toHaveAccessibleName('Language: English');
    expect(await flag()).toBe(english);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(t('en', 'account.register.title'));
});

// ---------------------------------------------------------------------------------------------
// Accessibility: the rules are those of accessibility.spec.ts (names, a visible focus, 44 px targets, 4.5:1 text).
// ---------------------------------------------------------------------------------------------

test.describe('accessibility of the four pages, in both themes', () => {
    test.setTimeout(120_000);

    for (const theme of ['dark', 'light'] as const) {
        test(`${theme}: every stop is named, shows the focus and is 44 px, and the text is 4.5:1`, async ({ page }) => {
            const who = someone('nb');
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);

            // The guest pages first, then the signed-in ones, each with some errors showing where the page has a form.
            for (const path of ['/opprett-konto', '/logg-inn']) {
                await page.goto(path);
                await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                await page.getByRole('button', { name: /^(Opprett konto|Logg inn)$/ }).click();
                await expect(page.locator('.field-error').first()).toBeVisible();
                await check(page, path);
            }

            await register(page, (key) => t('nb', key), who);
            await expect(page.getByRole('status')).toBeVisible();
            await check(page, '/profil');

            await page.goto('/profil/rediger');
            await check(page, '/profil/rediger');
        });
    }

    test('the password asked for a new address and for deleting, and the link for a forgotten one', async ({
        page,
    }) => {
        const who = someone('nb');
        await register(page, (key) => t('nb', key), who);
        const forgot = { name: t('nb', 'account.forgot.title'), exact: true };
        const sent = page.getByText(t('nb', 'account.forgot.sent_own', { email: who.email }), { exact: true });

        // A new address brings the password field and its link; the line under it once the link is sent.
        await page.goto('/profil/rediger');
        await field(page, 'nb', 'account.field.email').fill(`new.${who.email}`);
        await expect(field(page, 'nb', 'account.edit.password')).toBeVisible();
        await judge(page, '/profil/rediger (new address)', { fewest: 5 });
        await page.locator('form').first().getByRole('button', forgot).click();
        await expect(sent).toBeVisible();
        await judge(page, '/profil/rediger (link sent)', { fewest: 5 });

        // The delete dialog offers the same.
        await page.goto('/profil');
        await page.getByRole('button', { name: t('nb', 'account.profile.delete'), exact: true }).click();
        const dialog = page.getByRole('dialog', { name: t('nb', 'account.delete.title') });
        await dialog.getByRole('button', forgot).click();
        await expect(dialog.getByText(t('nb', 'account.forgot.sent_own', { email: who.email }))).toBeVisible();
        await judge(page, '/profil (delete)', { dialog: true });
    });

    // The guest pages in every language (they need no account): the same judgement, and the texts are the longest in Spanish.
    for (const [code, prefix] of [
        ['nb', ''],
        ['nn', '/nn'],
        ['en', '/en'],
        ['es', '/es'],
    ] as const) {
        for (const theme of ['dark', 'light'] as const) {
            test(`${code}, ${theme}: register, log in with its errors, and the forgotten password`, async ({
                page,
            }) => {
                await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
                // A refused register form counts against the 20 an hour of the browser's own address: here it is
                // judged as it opens (its errors are judged by the test above), the login form (30 a minute) with
                // its errors showing.
                await page.goto(`${prefix}/opprett-konto`);
                await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                await check(page, `${prefix}/opprett-konto`);

                await page.goto(`${prefix}/logg-inn`);
                await page.locator('main form button[type="submit"]').click();
                await expect(page.locator('.field-error').first()).toBeVisible();
                await check(page, `${prefix}/logg-inn`);

                // The forgotten password: the form, and what a dead link shows. Neither sends a mail.
                await page.goto(`${prefix}/glemt-passord`);
                await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                await check(page, `${prefix}/glemt-passord`);

                await page.goto(`${prefix}/nytt-passord/dead?email=nobody%40example.com`);
                await expect(page.getByRole('alert')).toBeVisible();
                // Five stops: the brand, the header's link, the button, the language and the theme.
                await check(page, `${prefix}/nytt-passord`, 4);
            });
        }
    }

    /** Every stop from the top of the document (the header too), then the colours, then axe over the whole page. */
    async function check(page: Page, where: string, fewest = 5) {
        const stops = await tabThrough(page, { from: 'top' });
        expect(stops.length, `${where} has controls to reach`).toBeGreaterThan(fewest);
        expect(stops.map((stop) => nameOf(stop)).filter(Boolean).length, where).toBe(stops.length);
        expect(faults(stops), where).toEqual([]);
        expect(await lowContrast(page, 'body'), where).toEqual([]);
        expect(await axeViolations(page), where).toEqual([]);
    }
});
