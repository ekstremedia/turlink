// "Signed-in devices" on My profile in the BUILT app, with browsers that are really apart: each has its own
// cookies, so that ending one is seen by that one on its next request and by no other. What a route refuses is in
// `tests/sign_ins.rs`, and what the list shows row by row in `tests/components/Account.test.ts`.
//
// Like the account journeys these need a database and skip without one; every account is made up.
import { readFileSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { judge } from './accessibility';
import { PASSWORD, register } from './accounts-support';
import { databaseMissing } from './database';

test.beforeEach(() => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
});

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string, values: Record<string, string> = {}) =>
    Object.entries(values).reduce((said, [name, value]) => said.replace(`{${name}}`, value), texts[key]!);

let clients = 0;
/** An address of the test's own: signing in is limited per address, and the whole suite runs from one. */
const address = () => ({
    'X-Forwarded-For': `2001:db8:2::${test.info().workerIndex.toString(16)}:${(++clients).toString(16)}`,
});

const rows = (page: Page) => page.locator('.me-devices li');
const rowButton = (page: Page) =>
    page.locator('.me-devices li').getByRole('button', { name: new RegExp(`^${t('account.profile.logout')}:`) });
const endOthers = (page: Page) => page.getByRole('button', { name: t('account.sign_ins.end_others'), exact: true });

async function logIn(page: Page, email: string) {
    await page.goto('/logg-inn');
    await page.getByLabel(t('account.field.email'), { exact: true }).fill(email);
    await page.getByLabel(t('account.field.password'), { exact: true }).fill(PASSWORD);
    await page.getByRole('button', { name: t('account.login.submit'), exact: true }).click();
    await expect(page).toHaveURL('/profil');
}

/** Another browser, with cookies of its own, that has not been anywhere yet. */
async function another(browser: Browser, baseURL: string) {
    const context = await browser.newContext({
        baseURL,
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
        extraHTTPHeaders: address(),
    });
    return context.newPage();
}

test('two browsers end one another from the list on the profile', async ({ page: first, browser, baseURL }) => {
    const email = `${await register(first, t)}@example.com`;
    const second = await another(browser, baseURL!);
    await logIn(second, email);

    // Each sees both, and has a "Log out" for the other one only.
    await first.reload();
    for (const page of [first, second]) {
        await expect(rows(page)).toHaveCount(2);
        await expect(rows(page).first()).toContainText(t('account.sign_ins.this_device'));
        await expect(rowButton(page)).toHaveCount(1);
    }

    // The first ends the second from its row.
    await rowButton(first).click();
    await expect(first.getByRole('status')).toHaveText(t('account.notice.signed_out'));
    await expect(rows(first)).toHaveCount(1);
    await second.reload();
    await expect(second).toHaveURL('/logg-inn');

    // Back again, the second ends the first, from the button that ends every other one and its dialog.
    await logIn(second, email);
    await expect(rows(second)).toHaveCount(2);
    await endOthers(second).click();
    const dialog = second.getByRole('dialog', { name: t('account.sign_ins.end_others') });
    await expect(dialog).toContainText(t('account.sign_ins.others_one', { count: '1' }));
    await dialog.getByRole('button', { name: t('account.profile.logout'), exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(second.getByRole('status')).toHaveText(t('account.notice.signed_out_others'));
    await expect(rows(second)).toHaveCount(1);

    await first.goto('/profil');
    await expect(first).toHaveURL('/logg-inn');
    await second.reload();
    await expect(second).toHaveURL('/profil');
    await second.context().close();
});

test('the list, its fold and its dialog pass the accessibility checks in both themes', async ({ page }) => {
    test.setTimeout(180_000);
    const email = `${await register(page, t)}@example.com`;
    // Five apps beside this browser: a sixth row is what "Show all" is for.
    for (let phone = 1; phone <= 5; phone++) {
        const answer = await page.request.post('/api/auth/login', {
            data: { email, password: PASSWORD, device: `Telefon ${phone}` },
            headers: address(),
        });
        expect(answer.status()).toBe(200);
    }
    await page.reload();
    await expect(rows(page)).toHaveCount(5);
    await expect(page.getByRole('button', { name: t('account.sign_ins.show_all', { count: '6' }) })).toBeVisible();
    await judge(page, '/profil (sign-ins)');

    await endOthers(page).click();
    await expect(page.getByRole('dialog', { name: t('account.sign_ins.end_others') })).toBeVisible();
    await judge(page, '/profil (end every other)', { dialog: true, fewest: 1 });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();

    // On a phone the list is folded under its heading, and is judged both ways.
    await page.setViewportSize({ width: 390, height: 780 });
    const fold = page.getByRole('button', { name: t('account.sign_ins.title') });
    await expect(rows(page).first()).toBeHidden();
    await judge(page, '/profil (folded, 390 px)');
    await fold.click();
    await expect(rows(page).first()).toBeVisible();
    await judge(page, '/profil (unfolded, 390 px)');
});
