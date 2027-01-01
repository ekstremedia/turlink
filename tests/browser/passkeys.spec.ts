// Passkeys in the BUILT app, with a real browser and a virtual authenticator (Chrome's DevTools `WebAuthn` domain:
// a software device that answers `navigator.credentials.create` and `get` the way a phone or a security key does,
// with real keys and a signature counter). The server is the release binary, so what is tested is the whole way:
// the profile's button, the browser's ceremony, the options and the answer over fetch with the CSRF header, the
// server's checks, and the login that follows.
//
// The relying party is `localhost` (`database.ts` says why the suite's address is that and not an IP). Like the
// account journeys these need a database and skip without one; every account is one of its own.
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { axeViolations, faults, judge, lowContrast, nameOf, tabThrough } from './accessibility';
import { PASSWORD, register as registerAccount } from './accounts-support';
import { grant } from './administrator';
import { databaseMissing, readMarker } from './database';
import { watchForProblems } from './support';

let clients = 0;

test.beforeEach(async ({ baseURL, context }, testInfo) => {
    // A skip here, with the reason; a failure on CI (`databaseMissing` says why).
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    // WebAuthn refuses an IP address as a relying party: a suite pointed at `http://127.0.0.1:...` (TURLINK_URL)
    // cannot run these, and says so instead of failing in the browser's ceremony.
    test.skip(
        isIP(new URL(baseURL!).hostname) !== 0,
        `passkeys need a domain name as the relying party and the base URL is an IP address (${baseURL}): use http://localhost:<port>`,
    );
    // Other browser scenarios also start conditional ceremonies on /logg-inn. Each test gets its own address budget.
    const address = `2001:db8:1::${testInfo.workerIndex.toString(16)}:${(++clients).toString(16)}`;
    await context.setExtraHTTPHeaders({ 'X-Forwarded-For': address });
});

const texts: Record<string, Record<string, string>> = {};
/** A text of the site in a language, read from the language file, so that the tests say what a visitor reads. */
function t(code: 'nb' | 'en', key: string, values: Record<string, string> = {}): string {
    texts[code] ??= JSON.parse(readFileSync(`lang/${code}.json`, 'utf8'));
    const text = texts[code]![key];
    if (text === undefined) throw new Error(`no text ${key} in ${code}`);
    return Object.entries(values).reduce((out, [name, value]) => out.replace(`{${name}}`, value), text);
}

let made = 0;
const run = Date.now().toString(36);

/** An account no other test has (a username is at most 24 characters). */
function someone() {
    const username = `k${run}${(made++).toString(36)}${test.info().parallelIndex}`;
    return { name: 'Kari Passnøkkel', username, email: `${username}@example.com` };
}

/** A phone with a passkey in it: a platform authenticator that remembers the credential and checks the person. */
async function device(page: Page): Promise<{ cdp: CDPSession; id: string }> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
            protocol: 'ctap2',
            transport: 'internal',
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            automaticPresenceSimulation: true,
        },
    });
    return { cdp, id: authenticatorId };
}

const field = (page: Page, key: string) => page.getByLabel(t('nb', key), { exact: true });

const register = (page: Page, who: ReturnType<typeof someone>) => registerAccount(page, (key) => t('nb', key), who);

const section = (page: Page) => page.locator('section.passkeys');
const rows = (page: Page) => section(page).locator('li');
const notice = (page: Page) => page.getByRole('status').locator('.app-toast').first();

/** The dialog that asks before the passkey goes, opened from the bin of the first row. */
async function askToRemove(page: Page) {
    await rows(page)
        .first()
        .getByRole('button', { name: new RegExp(`^${t('nb', 'account.passkey.remove')}:`) })
        .click();
    const dialog = page.locator('dialog[open]');
    await expect(dialog).toContainText(t('nb', 'account.passkey.remove_text'));
    return dialog;
}

/** The dialog's own button: the passkey goes. */
const remove = async (page: Page) =>
    (await askToRemove(page)).getByRole('button', { name: t('nb', 'account.passkey.remove'), exact: true }).click();

/** The browser says it has no autofill for passkeys, so that the login page waits for the button and for nothing else. */
const withoutAutofill = (page: Page) =>
    page.addInitScript(() => {
        PublicKeyCredential.isConditionalMediationAvailable = async () => false;
    });

/** The Nth `WebAuthn.getCredentials` of the device: what the authenticator itself holds. */
const held = async (cdp: CDPSession, authenticatorId: string) =>
    (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials;

/**
 * Nothing was reported broken, except the 409 that Inertia's "load this address" answers a logout with, and as many
 * 422s (the browser logs each refusal of a request) as the test caused on purpose.
 */
function expectNoProblems(problems: string[], baseURL: string, refusals = 0) {
    const logouts = problems.filter((problem) => problem.includes('status of 409'));
    const refused = problems.filter((problem) => problem.includes('status of 422'));
    expect(refused).toHaveLength(refusals);
    const left = new RegExp(`^request failed: ${baseURL}(/en)?/logout \\(`);
    expect(
        problems.filter((problem) => !logouts.includes(problem) && !refused.includes(problem) && !left.test(problem)),
    ).toEqual([]);
}

test('an administrator can add a passkey after a silent password fill and open the panel directly with any passkey', async ({
    page,
}) => {
    test.skip(!readMarker(), 'needs the throwaway database for admin:grant');
    await withoutAutofill(page);
    await device(page);
    const who = someone();
    await register(page, who);
    grant(who.username);

    const target = '/admin/brukere?page=2';
    await page.goto(target);
    await expect(page).toHaveURL('/admin/bekreft');
    // No visible email field; the username sits off screen for password managers.
    await expect(page.getByLabel(t('nb', 'account.field.email'), { exact: true })).toHaveCount(0);
    const open = page.getByRole('button', { name: t('nb', 'admin.confirm.passkey') });
    await expect(open).toHaveCount(0);
    const password = field(page, 'account.field.password');
    await expect(password).toHaveAttribute('autocomplete', 'current-password');
    // Some managers set the DOM value without an input event.
    await password.evaluate((input: HTMLInputElement, value) => (input.value = value), PASSWORD);
    await page.getByRole('button', { name: t('nb', 'admin.confirm.submit'), exact: true }).click();
    const add = page.getByRole('button', { name: t('nb', 'admin.confirm.add'), exact: true });
    await expect(add).toBeFocused();
    await expect(page.getByRole('link', { name: t('nb', 'admin.confirm.skip') })).toHaveAttribute('href', target);
    await add.click();
    await expect(page.getByRole('status')).toContainText(t('nb', 'admin.confirm.added'));
    await page.getByRole('link', { name: t('nb', 'admin.confirm.continue') }).click();
    await expect(page).toHaveURL(target);

    await page.goto('/profil');
    await page.getByRole('button', { name: t('nb', 'account.profile.logout') }).click();
    await expect(page).toHaveURL('/');
    await page.goto('/logg-inn');
    await page.getByRole('button', { name: t('nb', 'account.login.passkey') }).click();
    await expect(page).toHaveURL('/profil');
    await page.goto('/admin');
    await expect(page).toHaveURL('/admin/bekreft');
    await expect(open).toBeVisible();
    await open.click();
    await expect(page).toHaveURL('/admin');
});

test('register, add a passkey from the offer, rename it, log in with the button and remove it', async ({
    page,
    baseURL,
}) => {
    const problems = watchForProblems(page, baseURL!);
    await withoutAutofill(page);
    const { cdp, id } = await device(page);
    const who = someone();

    // Right after registering the profile offers a passkey, once, and the section is there for later.
    await register(page, who);
    const offer = page.locator('aside.passkey-offer');
    await expect(offer).toBeVisible();
    await expect(section(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(0);
    await expect(section(page).getByText(t('nb', 'account.passkey.none'))).toBeVisible();

    // Adding: the device makes the key, the server keeps its public half, and the list and the notice show it.
    await offer.getByRole('button', { name: t('nb', 'account.passkey.add') }).click();
    await expect(notice(page)).toHaveText(t('nb', 'account.notice.passkey_added'));
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText(t('nb', 'account.passkey.default_name', { number: '1' }));
    await expect(rows(page).first()).toContainText(t('nb', 'account.passkey.never_used'));
    await expect(offer).toBeHidden();
    const [made] = await held(cdp, id);
    expect(made).toMatchObject({ isResidentCredential: true, rpId: 'localhost' });

    // The same device cannot be added twice: the server excluded it, and the page says one thing.
    await section(page)
        .getByRole('button', { name: t('nb', 'account.passkey.add') })
        .click();
    await expect(page.getByRole('alert')).toHaveText(t('nb', 'account.error.passkey_exists'));
    await expect(rows(page)).toHaveCount(1);

    // Renaming happens in place, and the new name is the server's.
    const first = rows(page).first();
    await first.getByRole('button', { name: new RegExp(`^${t('nb', 'account.passkey.rename')}:`) }).click();
    await expect(field(page, 'account.passkey.rename_label')).toBeFocused();
    await field(page, 'account.passkey.rename_label').fill('Kari sin telefon');
    await first.getByRole('button', { name: t('nb', 'account.passkey.save') }).click();
    await expect(first).toContainText('Kari sin telefon');
    await expect(notice(page)).toHaveText(t('nb', 'account.notice.passkey_renamed'));
    // The field is gone: the focus is back on the button that opened it, not at the top of the page.
    await expect(
        first.getByRole('button', { name: new RegExp(`^${t('nb', 'account.passkey.rename')}:`) }),
    ).toBeFocused();

    // Log out, and log in from the login page with the passkey alone: no email, no password.
    await page.getByRole('button', { name: t('nb', 'account.profile.logout') }).click();
    await expect(page).toHaveURL('/');
    await page.goto('/logg-inn');
    await expect(field(page, 'account.field.email')).toHaveAttribute('autocomplete', 'username webauthn');
    await page.getByRole('button', { name: t('nb', 'account.login.passkey') }).click();
    await expect(page).toHaveURL('/profil');
    await expect(page.locator('[data-detail="email"]')).toHaveText(who.email);
    expect(await page.evaluate(() => localStorage.getItem('turlink-account'))).not.toBeNull();
    // The server wrote down the use, and the device counted it.
    await expect(rows(page).first()).toContainText(t('nb', 'account.passkey.used', { date: '' }).trim());
    expect((await held(cdp, id))[0]!.signCount).toBeGreaterThan(made!.signCount);

    // A visitor who is signed in is not shown the login page, passkey or no.
    await page.goto('/logg-inn');
    await expect(page).toHaveURL('/profil');

    // Removing the only passkey is allowed, and from then on the device's key is useless: the one answer.
    await remove(page);
    await expect(rows(page)).toHaveCount(0);
    await expect(notice(page)).toHaveText(t('nb', 'account.notice.passkey_removed'));
    // Its row is gone: the focus is on "Add a passkey".
    await expect(section(page).getByRole('button', { name: t('nb', 'account.passkey.add') })).toBeFocused();
    await page.getByRole('button', { name: t('nb', 'account.profile.logout') }).click();
    await expect(page).toHaveURL('/');
    await page.goto('/logg-inn');
    await page.getByRole('button', { name: t('nb', 'account.login.passkey') }).click();
    await expect(page.getByRole('alert')).toHaveText(t('nb', 'account.error.passkey'));
    await expect(page).toHaveURL('/logg-inn');
    expect(await page.evaluate(() => localStorage.getItem('turlink-account'))).toBeNull();

    // The password was never taken away.
    await field(page, 'account.field.email').fill(who.email);
    await field(page, 'account.field.password').fill(PASSWORD);
    await page.getByRole('button', { name: t('nb', 'account.login.submit'), exact: true }).click();
    await expect(page).toHaveURL('/profil');

    // One refusal: the button's request for the passkey that had been removed.
    expectNoProblems(problems, baseURL!, 1);
});

test('the login page logs in by itself when the browser offers the passkey, and stops asking for one that was removed', async ({
    page,
    baseURL,
}) => {
    const problems = watchForProblems(page, baseURL!);
    const { cdp, id } = await device(page);
    const who = someone();
    await register(page, who);
    await page
        .locator('aside.passkey-offer')
        .getByRole('button', { name: t('nb', 'account.passkey.add') })
        .click();
    await expect(rows(page)).toHaveCount(1);
    await page.getByRole('button', { name: t('nb', 'account.profile.logout') }).click();
    await expect(page).toHaveURL('/');

    // The request that waits from the moment the page opens is answered by the device (a person would pick the
    // passkey in the email field's list): the visitor is in without touching the form.
    await page.goto('/logg-inn');
    await expect(page).toHaveURL('/profil');
    await expect(page.locator('[data-detail="email"]')).toHaveText(who.email);
    expect((await held(cdp, id))[0]!.signCount).toBeGreaterThan(0);

    // The server forgets the passkey; the device still offers it. The page says the one thing, tries a few
    // times more at most, and the form below it still works.
    await remove(page);
    await expect(rows(page)).toHaveCount(0);
    await page.getByRole('button', { name: t('nb', 'account.profile.logout') }).click();
    await expect(page).toHaveURL('/');
    const asked: string[] = [];
    page.on('request', (request) => request.method() === 'POST' && asked.push(new URL(request.url()).pathname));
    await page.goto('/logg-inn');
    await expect(page.getByRole('alert')).toHaveText(t('nb', 'account.error.passkey'));
    await expect.poll(() => asked.filter((path) => path === '/login/passkey').length).toBe(3);
    await page.waitForTimeout(500);
    expect(asked.filter((path) => path === '/login/passkey')).toHaveLength(3);
    await expect(page).toHaveURL('/logg-inn');

    await field(page, 'account.field.email').fill(who.email);
    await field(page, 'account.field.password').fill(PASSWORD);
    await page.getByRole('button', { name: t('nb', 'account.login.submit'), exact: true }).click();
    await expect(page).toHaveURL('/profil');

    // The three refused picks of the removed passkey.
    expectNoProblems(problems, baseURL!, 3);
});

test('the login page waits for a passkey in the email field, and the button takes over from it', async ({ page }) => {
    // A device with nothing on it: the waiting request finds no passkey and the button's own request neither.
    await device(page);
    await page.goto('/logg-inn');

    await page.getByRole('button', { name: t('nb', 'account.login.passkey') }).click();
    await expect(page.getByRole('alert')).toHaveText(t('nb', 'account.error.passkey'));
    await expect(field(page, 'account.field.email')).toBeEditable();
});

test('a browser without WebAuthn sees no button and no section', async ({ page }) => {
    // The page is the one the browser gets; only the API is missing, as in an old or locked-down browser.
    await page.addInitScript(() => {
        Reflect.deleteProperty(window, 'PublicKeyCredential');
    });
    const who = someone();

    await page.goto('/logg-inn');
    await expect(page.getByRole('button', { name: t('nb', 'account.login.submit'), exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: t('nb', 'account.login.passkey') })).toHaveCount(0);

    await register(page, who);
    await expect(page.locator('[data-detail="email"]')).toHaveText(who.email);
    await expect(section(page)).toHaveCount(0);
    await expect(page.locator('aside.passkey-offer')).toHaveCount(0);
});

test('the profile of another language speaks it: the ceremony routes are under the prefix too', async ({ page }) => {
    await device(page);
    const who = someone();
    await page.goto('/en/opprett-konto');
    await page.getByLabel(t('en', 'account.field.name'), { exact: true }).fill(who.name);
    await page.getByLabel(t('en', 'account.field.username'), { exact: true }).fill(who.username);
    await page.getByLabel(t('en', 'account.field.email'), { exact: true }).fill(who.email);
    await page.getByLabel(t('en', 'account.field.password'), { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: t('en', 'account.register.submit') }).click();
    await expect(page).toHaveURL('/en/profil');

    const requests: string[] = [];
    page.on('request', (request) => request.method() === 'POST' && requests.push(new URL(request.url()).pathname));
    await page
        .locator('aside.passkey-offer')
        .getByRole('button', { name: t('en', 'account.passkey.add') })
        .click();
    await expect(notice(page)).toHaveText(t('en', 'account.notice.passkey_added'));
    await expect(rows(page).first()).toContainText(t('en', 'account.passkey.default_name', { number: '1' }));
    expect(requests).toEqual(['/en/profile/passkeys/options', '/en/profile/passkeys']);
    requests.length = 0;

    await page.getByRole('button', { name: t('en', 'account.profile.logout') }).click();
    await expect(page).toHaveURL('/en');
    // The login page waits for the passkey by itself, and its two requests are under the prefix too.
    await page.goto('/en/logg-inn');
    await expect(page).toHaveURL('/en/profil');
    expect(requests).toEqual(['/en/logout', '/en/login/passkey/options', '/en/login/passkey']);
});

// ---------------------------------------------------------------------------------------------
// A recent sign-in before adding a passkey
// ---------------------------------------------------------------------------------------------

/**
 * A browser brought back by its own cookie: signed in, and nothing said about who is at it. It is how a device
 * that has been away for more than the session's two hours looks, without waiting ten minutes.
 */
async function comeBack(page: Page) {
    await page.context().clearCookies({ name: 'turlink_session' });
    await page.reload();
}

const confirmation = (page: Page) => page.getByRole('dialog', { name: t('nb', 'account.confirm.title') });

test('a browser that comes back says who it is before it adds a passkey, with the password and then with a passkey', async ({
    page,
    baseURL,
}) => {
    const problems = watchForProblems(page, baseURL!);
    const { cdp, id } = await device(page);
    await register(page, someone());
    await page
        .locator('aside.passkey-offer')
        .getByRole('button', { name: t('nb', 'account.passkey.offer_later') })
        .click();
    await comeBack(page);
    const add = section(page).getByRole('button', { name: t('nb', 'account.passkey.add') });
    const dialog = confirmation(page);
    const password = dialog.getByLabel(t('nb', 'account.field.password'), { exact: true });

    // The server will not start: the page asks, with the cursor in the password, and offers no passkey to an
    // account that has none.
    await add.click();
    await expect(dialog).toBeVisible();
    await expect(password).toBeFocused();
    await expect(dialog.getByRole('button', { name: t('nb', 'account.confirm.passkey') })).toHaveCount(0);

    // Every way out puts the focus back on the button.
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(add).toBeFocused();
    for (const name of [t('nb', 'account.passkey.cancel'), t('nb', 'nav.close')]) {
        await add.click();
        await dialog.getByRole('button', { name, exact: true }).click();
        await expect(dialog).toBeHidden();
        await expect(add).toBeFocused();
    }
    await expect(rows(page)).toHaveCount(0);

    // A wrong password stays in the dialog.
    await add.click();
    await password.fill('not the password');
    await password.press('Enter');
    await expect(dialog.getByText(t('nb', 'account.error.password_wrong'))).toBeVisible();
    await expect(password).toBeFocused();
    await expect(password).toHaveValue('');

    // The right one goes on to the new passkey by itself.
    await password.fill(PASSWORD);
    await dialog.getByRole('button', { name: t('nb', 'account.confirm.submit') }).click();
    await expect(dialog).toBeHidden();
    await expect(notice(page)).toHaveText(t('nb', 'account.notice.passkey_added'));
    await expect(rows(page)).toHaveCount(1);
    await expect(add).toBeFocused();

    // Back again, now with a passkey: it can say who this is, and then one more press makes the next one. A new
    // device stands in for the one that would get it, as a device holds one passkey of an account.
    await comeBack(page);
    await add.click();
    await dialog.getByRole('button', { name: t('nb', 'account.confirm.passkey') }).click();
    const again = dialog.getByRole('button', { name: t('nb', 'account.passkey.add') });
    await expect(again).toBeFocused();
    await expect(dialog.getByRole('status')).toHaveText(t('nb', 'account.confirm.done'));
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: id });
    await device(page);
    await again.click();
    await expect(rows(page)).toHaveCount(2);
    await expect(add).toBeFocused();

    // What the browser logs for the two answers that were not a yes: the 423s and the 422.
    const locked = problems.filter((problem) => problem.includes('status of 423'));
    expect(locked).toHaveLength(5);
    expectNoProblems(
        problems.filter((problem) => !locked.includes(problem)),
        baseURL!,
        1,
    );
});

test('on a phone the offer asks too, and the focus stays where the person can see it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 780 });
    await device(page);
    await register(page, someone());
    const offer = page.locator('aside.passkey-offer');
    const button = offer.getByRole('button', { name: t('nb', 'account.passkey.add') });
    await expect(offer).toBeVisible();
    // The offer is a one-time flash, which a reload would lose: the session goes without one.
    await page.context().clearCookies({ name: 'turlink_session' });

    await button.click();
    await expect(confirmation(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();

    await button.click();
    await confirmation(page).getByLabel(t('nb', 'account.field.password'), { exact: true }).fill(PASSWORD);
    await confirmation(page)
        .getByRole('button', { name: t('nb', 'account.confirm.submit') })
        .click();
    await expect(offer).toBeHidden();
    // The list and its button are folded away: the focus is on the heading that folds them out.
    await expect(section(page).getByRole('button', { name: t('nb', 'account.passkey.title') })).toBeFocused();
});

// ---------------------------------------------------------------------------------------------
// Accessibility: the rules are those of accessibility.spec.ts (names, a visible focus, 44 px targets, 4.5:1 text).
// ---------------------------------------------------------------------------------------------

test.describe('accessibility of the passkey screens, in both themes', () => {
    test.setTimeout(120_000);

    for (const theme of ['dark', 'light'] as const) {
        test(`${theme}: every stop is named, shows the focus and is 44 px, and the text is 4.5:1`, async ({ page }) => {
            await device(page);
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);

            // The login page with its passkey button and a refusal showing.
            await page.goto('/logg-inn');
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            await page.getByRole('button', { name: t('nb', 'account.login.passkey') }).click();
            await expect(page.getByRole('alert')).toBeVisible();
            await check(page, '/logg-inn');

            // The profile with the offer, then with a passkey in the list, then while one is being renamed.
            await register(page, someone());
            await expect(page.locator('aside.passkey-offer')).toBeVisible();
            await check(page, '/profil (offer)');

            await page
                .locator('aside.passkey-offer')
                .getByRole('button', { name: t('nb', 'account.passkey.add') })
                .click();
            await expect(rows(page)).toHaveCount(1);
            await check(page, '/profil (list)');

            // The bin asks first; Escape leaves the passkey where it was and the focus on the bin.
            await askToRemove(page);
            await judge(page, '/profil (remove a passkey)', { dialog: true, fewest: 1 });
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            await page.keyboard.press('Escape');
            await expect(
                rows(page).getByRole('button', { name: new RegExp(`^${t('nb', 'account.passkey.remove')}:`) }),
            ).toBeFocused();
            await expect(rows(page)).toHaveCount(1);

            await rows(page)
                .first()
                .getByRole('button', { name: new RegExp(`^${t('nb', 'account.passkey.rename')}:`) })
                .click();
            await check(page, '/profil (rename)');

            // And the dialog that asks who it is, with its passkey button.
            await comeBack(page);
            await section(page)
                .getByRole('button', { name: t('nb', 'account.passkey.add') })
                .click();
            const password = confirmation(page).getByLabel(t('nb', 'account.field.password'), { exact: true });
            await expect(password).toBeFocused();
            // Down the dialog from its close button: the password, its eye, the link, the passkey and the two buttons.
            // The next Tab leaves a modal dialog for the browser's own controls.
            await confirmation(page)
                .getByRole('button', { name: t('nb', 'nav.close') })
                .focus();
            const stops = await tabThrough(page, { from: 'dialog' });
            expect(stops.filter((stop) => stop.inDialog).length, '/profil (confirm) has controls to reach').toBe(6);
            expect(stops.map((stop) => nameOf(stop)).filter(Boolean).length).toBe(stops.length);
            expect(faults(stops), '/profil (confirm)').toEqual([]);
            expect(await lowContrast(page, 'dialog[open]'), '/profil (confirm)').toEqual([]);
            expect(await axeViolations(page, 'dialog[open]'), '/profil (confirm)').toEqual([]);
        });
    }

    async function check(page: Page, where: string) {
        const stops = await tabThrough(page, { from: 'top' });
        expect(stops.length, `${where} has controls to reach`).toBeGreaterThan(5);
        expect(stops.map((stop) => nameOf(stop)).filter(Boolean).length, where).toBe(stops.length);
        expect(faults(stops), where).toEqual([]);
        expect(await lowContrast(page, 'body'), where).toEqual([]);
        expect(await axeViolations(page), where).toEqual([]);
    }
});
