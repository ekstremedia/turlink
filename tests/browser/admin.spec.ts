// The administrators' panel in the BUILT app: an account made through the real form, made an administrator with the
// command that does it, through the door, then the dashboard's figures and graphs, the users table (search, order,
// filter, Back, the menu of a row, several accounts deleted at once), one account's page, an account made, changed and
// deleted, and the log, at a desktop's and a phone's
// width, with axe and the contrast check in both themes. It needs the suite's throwaway database (`account.spec.ts`
// says when there is none).
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, judge, lowContrast } from './accessibility';
import { register } from './accounts-support';
import { administrator, grant } from './administrator';
import { databaseMissing, readMarker } from './database';
import { watchForProblems } from './support';

test.beforeEach(() => {
    const missing = databaseMissing();
    // `admin:grant` needs the database's address, which only the suite's own server says.
    const elsewhere = readMarker() === null ? 'no throwaway database of the suite to grant an administrator in' : null;
    test.skip((missing ?? elsewhere) !== null, missing ?? elsewhere ?? '');
});

const nb: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string) => {
    const text = nb[key];
    if (text === undefined) throw new Error(`no text ${key} in nb`);
    return text;
};

/** What no page of the panel may have: a text key on screen, a sideways scroll, a failed rule of axe or faint text. */
async function sound(page: Page) {
    await expect(page.locator('main')).not.toContainText(/\b(admin|account)\.[a-z_]+/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    for (const theme of ['light', 'dark']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page), theme).toEqual([]);
        expect(await lowContrast(page), theme).toEqual([]);
    }
}

/** Makes an account for someone, finds it, changes it, takes the change back and deletes it. */
async function lifecycle(page: Page) {
    const username = `k${Date.now().toString(36)}${test.info().parallelIndex}`;
    const field = (key: string) => page.getByLabel(t(key), { exact: true });
    const password = page.getByTestId('new-password');

    await page.goto('/admin/brukere');
    await page.getByRole('link', { name: t('admin.users.create') }).click();
    await expect(page).toHaveURL('/admin/brukere/ny');
    await field('account.field.name').fill('Kari Prøve');
    await field('account.field.username').fill(username);
    await field('account.field.email').fill(`${username}@example.com`);
    await page.getByRole('button', { name: t('admin.create.submit'), exact: true }).click();
    await expect(password).toHaveText(/^\w{16}$/);
    const first = await password.textContent();
    await sound(page);
    // Shown once: the page asked for again is the empty form.
    await page.reload();
    await expect(password).toHaveCount(0);
    await expect(field('account.field.username')).toHaveValue('');

    // Found by its username, and opened.
    await page.goto('/admin/brukere');
    await page.locator('input[type="search"]').fill(username);
    await expect(page.locator('tbody [role="row"]')).toHaveCount(1);
    await page.getByRole('link', { name: 'Kari Prøve' }).click();
    await expect(page).toHaveURL(/\/admin\/brukere\/\d+$/);

    // A name saves on Enter and can be taken back; a switch saves when pressed.
    const name = field('account.field.name');
    const row = page.locator('[data-field="name"]');
    await name.fill('Kari Endret');
    await name.press('Enter');
    await expect(row.getByRole('status')).toContainText(t('admin.user.saved'));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kari Endret');
    // Away and Back: the saved name, not the one the page first came with.
    await page.getByRole('link', { name: t('admin.nav.log') }).click();
    await expect(page).toHaveURL('/admin/logg');
    await page.goBack();
    await expect(name).toHaveValue('Kari Endret');
    await page.reload();
    await expect(name).toHaveValue('Kari Endret');
    await name.fill('Kari Igjen');
    await name.blur();
    await row.getByRole('button', { name: t('admin.user.undo') }).click();
    await expect(name).toHaveValue('Kari Endret');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kari Endret');
    const gpx = field('admin.user.share_gpx');
    const was = await gpx.isChecked();
    await gpx.click();
    await expect(page.locator('[data-field="share_gpx"]').getByRole('status')).toContainText(t('admin.user.saved'));
    await page.reload();
    await expect(gpx).toBeChecked({ checked: !was });
    await sound(page);

    // A new password, after being asked; then signed out everywhere.
    await page.locator('[data-action="password"]').click();
    await page.getByRole('button', { name: t('admin.user.new_password_confirm') }).click();
    await expect(password).toHaveText(/^\w{16}$/);
    expect(await password.textContent()).not.toBe(first);
    // The words, not the dialog's own cross, which has the same name.
    await page.getByRole('dialog').getByText(t('admin.user.close'), { exact: true }).click();
    await expect(password).toHaveCount(0);
    await page.locator('[data-action="sign-out"]').click();
    await expect(page.getByText(t('admin.notice.signed_out'))).toBeVisible();

    // Banned after a dialog with a note, shown only here; unbanned with one press.
    const status = page.locator('[data-detail="status"] dd');
    await page.locator('[data-action="ban"]').click();
    const banning = page.getByRole('dialog', { name: t('admin.user.ban') });
    await banning.getByLabel(t('admin.user.ban_note'), { exact: true }).fill('Første linje.\nAndre linje.');
    await sound(page);
    await banning.getByRole('button', { name: t('admin.user.ban'), exact: true }).click();
    await expect(status).toHaveText(t('admin.status.banned'));
    await expect(banning).toHaveCount(0);
    await expect(page.locator('[data-detail="note"] dd')).toHaveText('Første linje.\nAndre linje.', {
        useInnerText: true,
    });
    await sound(page);
    await page.locator('[data-action="unban"]').click();
    await expect(status).toHaveText(t('admin.status.open'));
    await expect(page.locator('[data-detail="note"]')).toHaveCount(0);

    // Deleting asks for the username.
    await page.locator('[data-action="delete"]').click();
    const dialog = page.getByRole('dialog', { name: t('admin.user.delete') });
    const confirm = dialog.getByLabel(t('account.field.username'), { exact: true });
    await confirm.fill('someone_else');
    await dialog.getByRole('button', { name: t('admin.user.delete') }).click();
    await expect(dialog.getByText(t('admin.user.delete_mismatch'))).toBeVisible();
    await sound(page);
    await confirm.fill(username);
    await dialog.getByRole('button', { name: t('admin.user.delete') }).click();
    await expect(page).toHaveURL('/admin/brukere');
    await expect(page.getByText(t('admin.notice.deleted'))).toBeVisible();
    await page.locator('input[type="search"]').fill(username);
    await expect(page.getByText(t('admin.users.empty'))).toBeVisible();
}

/** Bans and deletes from the menu of a row, then deletes the rest of the list together, and stays on the list all along. */
async function fromTheTable(page: Page) {
    const prefix = `v${Date.now().toString(36)}${test.info().parallelIndex}`;
    for (const name of ['Anna', 'Berit', 'Carl', 'Dina']) {
        const status = await page.evaluate(
            async (body) => {
                const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
                const made = await fetch('/admin/users', { method: 'POST', headers, body: JSON.stringify(body) });
                // Read to its end: an answer left unread is a request that failed, to `watchForProblems`.
                await made.text();
                return made.status;
            },
            {
                name: `${name} Prøve`,
                username: `${prefix}_${name[0]!.toLowerCase()}`,
                email: `${prefix}_${name}@example.com`,
            },
        );
        expect(status).toBe(201);
    }
    const list = `/admin/brukere?q=${prefix}&sort=name`;
    const rows = page.locator('tbody [role="row"]');
    const row = (name: string) => rows.filter({ hasText: name });
    const cog = (name: string) => row(name).locator('[data-action="menu"]');
    const choose = async (name: string, action: string) => {
        await cog(name).click();
        await page.locator(`.admin-menu [data-action="${action}"]`).click();
    };
    await page.goto(list);
    await expect(rows).toHaveCount(4);

    // Every column orders the list, by its header.
    await page.locator('[data-sort="trips"]').click();
    await expect(page).toHaveURL(`/admin/brukere?q=${prefix}&sort=trips`);
    await expect(rows).toHaveCount(4);
    await page.goto(list);

    await cog('Berit').click();
    await sound(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('.admin-menu ul')).toHaveCount(0);
    await expect(cog('Berit')).toBeFocused();

    await choose('Berit', 'ban');
    const banning = page.getByRole('dialog', { name: t('admin.user.ban') });
    await expect(banning).toContainText(`@${prefix}_b`);
    await banning.getByRole('button', { name: t('admin.user.ban'), exact: true }).click();
    await expect(row('Berit').locator('.admin-status')).toHaveText(t('admin.status.banned'));
    await expect(page).toHaveURL(list);
    await expect(cog('Berit')).toBeFocused();

    await choose('Anna', 'delete');
    const deleting = page.getByRole('dialog', { name: t('admin.user.delete') });
    await deleting.getByLabel(t('account.field.username'), { exact: true }).fill(`${prefix}_a`);
    await deleting.getByRole('button', { name: t('admin.user.delete') }).click();
    await expect(rows).toHaveCount(3);
    await expect(page).toHaveURL(list);

    // Two of the three, then all: the number typed must be the number selected.
    await row('Carl').getByRole('checkbox').check();
    await row('Dina').getByRole('checkbox').check();
    const remove = page.locator('[data-action="delete-selected"]');
    await expect(remove).toHaveText(t('admin.users.delete_selected').replace('{count}', '2'));
    await sound(page);
    await page.getByRole('checkbox', { name: t('admin.table.select_all') }).click();
    await remove.click();
    const all = page.getByRole('dialog');
    for (const letter of ['b', 'c', 'd']) await expect(all).toContainText(`@${prefix}_${letter}`);
    const count = all.getByLabel(t('admin.users.count'), { exact: true });
    await count.fill('2');
    await count.press('Enter');
    await expect(all.getByText(t('admin.users.count_mismatch'))).toBeVisible();
    await sound(page);
    await count.fill('3');
    await count.press('Enter');
    await expect(page.getByText(t('admin.users.empty'))).toBeVisible();
    await expect(page.getByText(t('admin.notice.deleted_selected'))).toBeVisible();
    await expect(page).toHaveURL(list);
}

test('the door, with the link for a forgotten password, before and after it is sent', async ({ page }) => {
    const username = await register(page, t);
    grant(username);
    await page.goto('/admin');
    const forgot = page.getByRole('button', { name: t('account.forgot.title'), exact: true });
    await expect(forgot).toBeVisible();
    await judge(page, '/admin (door)');

    await forgot.click();
    await expect(page.getByRole('status')).toContainText(`${username}@example.com`);
    await judge(page, '/admin (door, link sent)');
});

for (const [device, width] of [
    ['desktop', 1100],
    ['phone', 375],
] as const) {
    test(`${device}: accounts changed and deleted from the users table`, async ({ page, baseURL }) => {
        await page.setViewportSize({ width, height: 800 });
        // As in the test below: the contrast check needs colours that change at once.
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const problems = watchForProblems(page, baseURL!);
        await administrator(page);
        await fromTheTable(page);
        expect(problems).toEqual([]);
    });

    test(`${device}: the panel, and an account from made to deleted`, async ({ page, baseURL }) => {
        await page.setViewportSize({ width, height: 800 });
        // Colours change at once when the theme does: the contrast check would otherwise read them halfway.
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const problems = watchForProblems(page, baseURL!);
        const who = await administrator(page);

        // The dashboard: four figures, three graphs read by keyboard, and the same numbers as tables.
        await expect(page.locator('[data-figure]')).toHaveCount(4);
        const accounts = page.getByRole('slider', { name: t('admin.graph.accounts') });
        await accounts.focus();
        await page.keyboard.press('Home');
        await expect(accounts).toHaveAttribute('aria-valuenow', '1');
        await page.keyboard.press('End');
        await expect(accounts).toHaveAttribute('aria-valuenow', '30');
        await page.getByRole('button', { name: t('admin.graph.months') }).click();
        await expect(accounts).toHaveAttribute('aria-valuemax', '12');
        await page.locator('.admin-graph summary').first().click();
        await expect(page.locator('.admin-graph').first().locator('tbody tr')).toHaveCount(12);
        await sound(page);

        // A figure opens the list it counts.
        await page.locator('[data-figure="new"]').click();
        await expect(page).toHaveURL('/admin/brukere?filter=new');
        await expect(page.locator('[data-filter="new"]')).toHaveAttribute('aria-pressed', 'true');

        // Search: the address follows the typing in place, and keeps the filter.
        const search = page.locator('input[type="search"]');
        await search.fill(who.username);
        await expect(page).toHaveURL(`/admin/brukere?q=${who.username}&filter=new`);
        await expect(search).toBeFocused();
        await expect(page.locator('tbody [role="row"]')).toHaveCount(1);

        // Order, then Back to the order before it.
        await page.locator('[data-sort="name"]').click();
        await expect(page).toHaveURL(`/admin/brukere?q=${who.username}&filter=new&sort=name`);
        await expect(page.getByRole('columnheader', { name: t('account.field.name'), exact: true })).toHaveAttribute(
            'aria-sort',
            'ascending',
        );
        await page.goBack();
        await expect(page).toHaveURL(`/admin/brukere?q=${who.username}&filter=new`);
        await sound(page);

        // One account's page.
        await page.getByRole('link', { name: 'Ada Administrator' }).click();
        await expect(page).toHaveURL(/\/admin\/brukere\/\d+$/);
        await expect(page.locator('[data-detail="username"] dd')).toHaveText(`@${who.username}`);
        await expect(page.locator('[data-detail="status"] dd')).toHaveText(t('admin.status.admin'));
        await sound(page);

        await lifecycle(page);

        // The log, which now has those actions.
        await page.getByRole('link', { name: t('admin.nav.log') }).click();
        await expect(page).toHaveURL('/admin/logg');
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(t('admin.log.title'));
        await sound(page);

        expect(problems).toEqual([]);
    });
}
