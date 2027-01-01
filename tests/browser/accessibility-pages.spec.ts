// Every page as somebody meets it who zooms a window of 1280 x 1024 to 400 %: 320 x 256 px (WCAG 1.4.10). Nothing may reach
// out to the side or be cut when the text is spaced out (1.4.12), fields and icons stand out from what is behind them
// (1.4.11), the first stop of the Tab key skips to the content (2.4.1), and no two pages of a visit share a title (2.4.2).
// A new page is added to a list here (`docs/accessibility.md`). What a page opens, its dialogs and panels, belongs to the
// spec of that screen, with `judge`.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { clippedWhenSpaced, faintControls, reach, sideways, sidewaysWhenSpaced } from './accessibility';
import { documentationAddress, PASSWORD, register } from './accounts-support';
import { administrator } from './administrator';
import { databaseMissing, readMarker } from './database';

test.use({ viewport: { width: 320, height: 256 } });

const nb: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));

/** The pages anybody can open. The map and the GPX tool are judged in all their states in `accessibility.spec.ts`. */
const OPEN = [
    '/',
    '/kart',
    '/ruter',
    '/rediger-kart',
    '/om',
    '/kilder',
    '/oppdateringer',
    '/personvern',
    '/vilkar',
    '/tilgjengelighet',
];
const DOOR = ['/logg-inn', '/opprett-konto', '/glemt-passord', '/finnes-ikke'];
const OWN = ['/profil', '/profil/rediger', '/venner', '/statistikk'];
const ADMIN = ['/admin', '/admin/brukere', '/admin/brukere/ny', '/admin/turforslag', '/admin/logg'];

/** Opens each page and holds it to the above, in both themes. Every fault is named before the test fails. */
async function sweep(page: Page, addresses: string[]) {
    const faults: string[] = [];
    const titles = new Map<string, string>();
    for (const address of addresses) {
        await page.goto(address);
        await expect(page.locator('h1').first(), address).toBeAttached();
        const title = await page.title();
        if (titles.has(title)) faults.push(`${address}: has the title of ${titles.get(title)}, "${title}"`);
        titles.set(title, address);

        faults.push(...(await sideways(page)).map((fault) => `${address}: ${fault}`));
        faults.push(...(await sidewaysWhenSpaced(page)).map((fault) => `${address}: wide when spaced: ${fault}`));
        faults.push(...(await clippedWhenSpaced(page)).map((fault) => `${address}: cut when spaced: ${fault}`));
        for (const theme of ['light', 'dark']) {
            await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
            faults.push(...(await faintControls(page)).map((fault) => `${address}, ${theme}: too faint: ${fault}`));
        }

        // The skip link is the first stop, and what it leads to is past the header, without a trace in the address.
        const before = page.url();
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await page.keyboard.press('Tab');
        if (!(await page.evaluate(() => document.activeElement!.matches('.skip')))) {
            faults.push(`${address}: the first stop is not the skip link`);
            continue;
        }
        await page.keyboard.press('Enter');
        const landed = await page.evaluate(() => ({
            page: document.activeElement === document.body,
            header: Boolean(document.activeElement!.closest('header, nav')),
        }));
        if (landed.page || landed.header) faults.push(`${address}: the skip link leads nowhere past the header`);
        if (page.url() !== before) faults.push(`${address}: the skip link changed the address`);
    }
    expect(faults).toEqual([]);
}

for (const [language, prefix] of [
    ['Bokmål', ''],
    ['Spanish, the longest words', '/es'],
]) {
    test(`the open pages at 400 %, ${language}`, async ({ page }) => {
        await sweep(
            page,
            OPEN.map((address) => (address === '/' ? prefix || '/' : prefix + address)),
        );
    });

    test(`the way in and a page that is not there at 400 %, ${language}`, async ({ page }) => {
        await sweep(
            page,
            DOOR.map((address) => prefix + address),
        );
    });
}

test.describe('signed in', () => {
    test.beforeEach(() => {
        const missing = databaseMissing();
        test.skip(missing !== null, missing ?? '');
    });

    test('your own pages at 400 %', async ({ page }) => {
        await register(page, (key) => nb[key]!);
        await sweep(page, OWN);
    });

    test('a profile is changed, left and entered again at 400 % with the keyboard alone', async ({ page }) => {
        const username = await register(page, (key) => nb[key]!);
        const saved = () =>
            page.waitForResponse((r) => r.url().endsWith('/account/me') && r.request().method() === 'PATCH');

        // A field that saves itself: Enter is enough, and the keyboard stays in it.
        await reach(page, '[name="weight_kg"]');
        await page.keyboard.type('71,5');
        const [weight] = await Promise.all([saved(), page.keyboard.press('Enter')]);
        expect(weight.ok()).toBe(true);
        await expect(page.locator('[name="weight_kg"]')).toBeFocused();
        const [requests] = await Promise.all([
            saved(),
            reach(page, '[role="switch"]', { back: true }).then(() => page.keyboard.press('Space')),
        ]);
        expect(requests.ok()).toBe(true);

        // A dialog is left with Escape, and the focus is back where it was opened.
        await reach(page, '.me-out.remove');
        await page.keyboard.press('Enter');
        await expect(page.locator('dialog[open]')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('.me-out.remove')).toBeFocused();

        await reach(page, '.me-edit', { back: true });
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL('/profil/rediger');
        // The new page is read from its heading, which has the focus and is not left under the edge of the window.
        await expect(page.locator('main h1')).toBeFocused();
        await expect(page.locator('main h1')).toBeInViewport({ ratio: 1 });
        await reach(page, '[name="name"]');
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type('Kari Tastatur');
        await reach(page, 'main [type="submit"]');
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL('/profil');
        await expect(page.locator('h1')).toHaveText('Kari Tastatur');

        await reach(page, '.me-out:not(.remove)');
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL('/');
        await page.goto('/logg-inn');
        await reach(page, '[name="email"]');
        await page.keyboard.type(`${username}@example.com`);
        await reach(page, '[name="password"]');
        await page.keyboard.type('wrong');
        await page.keyboard.press('Enter');
        await expect(page.locator('.field-error').first()).toBeVisible();
        await expect(page.locator('main [aria-invalid="true"]').first()).toBeFocused();
        await reach(page, '[name="password"]');
        await page.keyboard.press('ControlOrMeta+A');
        await page.keyboard.type(PASSWORD);
        await reach(page, 'main [type="submit"]');
        await page.keyboard.press('Enter');
        await expect(page).toHaveURL('/profil');
    });

    test('an account is made at 400 % with the keyboard alone', async ({ page }) => {
        await page.context().setExtraHTTPHeaders({
            'X-Forwarded-For': documentationAddress(test.info().workerIndex, 23),
        });
        const username = `tast${Date.now().toString(36)}${test.info().parallelIndex}`;
        await page.goto('/opprett-konto');
        for (const [name, text] of [
            ['name', 'Kari Tastatur'],
            ['username', username],
            ['email', `${username}@example.com`],
            ['password', PASSWORD],
        ]) {
            await reach(page, `[name="${name}"]`);
            await page.keyboard.press('ControlOrMeta+A');
            await page.keyboard.type(text!);
        }
        // Refused, the form stays where it was: the field that has the focus is in sight, with what is wrong with it.
        const password = page.locator('[name="password"]');
        await password.fill('kort');
        await page.keyboard.press('Enter');
        await expect(password).toHaveAttribute('aria-invalid', 'true', { timeout: 30_000 });
        await expect(password).toBeFocused();
        await expect(password).toBeInViewport({ ratio: 1 });
        await expect(page.locator('.field-row', { has: password }).locator('.field-error')).toBeInViewport({
            ratio: 1,
        });
        await password.fill(PASSWORD);
        if (await page.locator('[name="terms_version"]').count()) {
            await reach(page, '[name="terms_version"]');
            await page.keyboard.press('Space');
        }
        await reach(page, 'main [type="submit"]');
        await page.keyboard.press('Enter');
        // The proof of work and the password's hash each take a core.
        await expect(page).toHaveURL('/profil', { timeout: 30_000 });
    });

    test('the administrators’ pages at 400 %', async ({ page }) => {
        test.skip(readMarker() === null, 'no throwaway database of the suite to grant an administrator in');
        await administrator(page);
        await sweep(page, ADMIN);
    });
});
