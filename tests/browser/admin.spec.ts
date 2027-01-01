// The administrators' panel in the BUILT app: an account made through the real form, made an administrator with the
// command that does it, through the door, then the dashboard's figures and graphs, the users table (search, order,
// filter, Back, the menu of a row, several accounts deleted at once), one account's page, an account made, changed and
// deleted, and the log, at a desktop's and a phone's
// width, with axe and the contrast check in both themes, and the door that closes behind an open page. It needs the suite's throwaway database (`account.spec.ts`
// says when there is none).
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, doubleLetters, judge, lowContrast, neverHidden, reach, sideways } from './accessibility';
import { PASSWORD, register } from './accounts-support';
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
    // The form and its button are gone: the focus is on what came, and is read out.
    await expect(page.getByRole('group', { name: t('admin.password.label') })).toBeFocused();
    const first = await password.textContent();
    await judge(page, 'an account that was made');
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
    await row.getByRole('button', { name: t('admin.user.undo') }).press('Enter');
    await expect(name).toHaveValue('Kari Endret');
    await expect(name).toBeFocused();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Kari Endret');
    const gpx = field('admin.user.share_gpx');
    const was = await gpx.isChecked();
    await gpx.click();
    await expect(page.locator('[data-field="share_gpx"]').getByRole('status')).toContainText(t('admin.user.saved'));
    await page.reload();
    await expect(gpx).toBeChecked({ checked: !was });
    await judge(page, "an account's page");

    // A new password, after being asked; then signed out everywhere.
    await page.locator('[data-action="password"]').click();
    await page.getByRole('button', { name: t('admin.user.new_password_confirm') }).press('Enter');
    await expect(password).toHaveText(/^\w{16}$/);
    await expect(page.getByRole('group', { name: t('admin.password.label') })).toBeFocused();
    // The cross and the button: the walk starts on the one and ends on the other.
    await judge(page, 'a new password', { dialog: true, fewest: 0 });
    expect(await password.textContent()).not.toBe(first);
    // The words, not the dialog's own cross, which has the same name.
    await page.getByRole('dialog').getByText(t('admin.user.close'), { exact: true }).click();
    await expect(password).toHaveCount(0);
    await page.locator('[data-action="sign-out"]').press('Enter');
    await expect(page.getByText(t('admin.notice.signed_out'))).toBeVisible();
    await expect(page.locator('[data-action="sign-out"]')).toBeFocused();

    // Banned after a dialog with a note, shown only here; unbanned with one press.
    const status = page.locator('[data-detail="status"] dd');
    await page.locator('[data-action="ban"]').click();
    const banning = page.getByRole('dialog', { name: t('admin.user.ban') });
    await banning.getByLabel(t('admin.user.ban_note'), { exact: true }).fill('Første linje.\nAndre linje.');
    await judge(page, 'banning', { dialog: true });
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
    await expect(confirm).toBeFocused();
    await judge(page, 'deleting, with the wrong name', { dialog: true });
    await confirm.fill(username);
    await dialog.getByRole('button', { name: t('admin.user.delete') }).click();
    await expect(page).toHaveURL('/admin/brukere');
    await expect(page.getByText(t('admin.notice.deleted'))).toBeVisible();
    await page.locator('input[type="search"]').fill(username);
    await expect(page.getByText(t('admin.users.empty'))).toBeVisible();
}

/** Makes four accounts, and gives what the usernames of all four begin with. */
async function fourAccounts(page: Page) {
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
    return prefix;
}

/** Bans and deletes from the menu of a row, then deletes the rest of the list together, and stays on the list all along. */
async function fromTheTable(page: Page) {
    const prefix = await fourAccounts(page);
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
    await judge(page, 'the users table with two of them ticked');
    // The bar that came with them hides nothing that has the focus (WCAG 2.4.11), and "Clear" goes with what was ticked.
    await row('Carl').getByRole('checkbox').focus();
    await reach(page, `tbody [role="row"]:last-child [data-action="menu"]`);
    await reach(page, `tbody [role="row"]:first-child [data-select] input`, { back: true });
    const everyone = page.getByRole('checkbox', { name: t('admin.table.select_all') });
    await page.locator('[data-action="clear"]').press('Enter');
    await expect(everyone).toBeFocused();
    await everyone.press('Space');
    await remove.click();
    const all = page.getByRole('dialog');
    for (const letter of ['b', 'c', 'd']) await expect(all).toContainText(`@${prefix}_${letter}`);
    const count = all.getByLabel(t('admin.users.count'), { exact: true });
    await count.fill('2');
    await count.press('Enter');
    await expect(all.getByText(t('admin.users.count_mismatch'))).toBeVisible();
    await judge(page, 'deleting several, with the wrong number', { dialog: true });
    await count.fill('3');
    await count.press('Enter');
    await expect(page.getByText(t('admin.users.empty'))).toBeVisible();
    await expect(page.getByText(t('admin.notice.deleted_selected'))).toBeVisible();
    await expect(page).toHaveURL(list);
    // The rows and the button are gone: on to the line that says how many are left.
    await expect(page.locator('[data-list-start]')).toBeFocused();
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

/**
 * The two hours are over: the server asks again of a browser that is not on this machine, and an open door there is the same
 * proof as one that has not run out. `tests/admin.rs` moves the clock.
 */
const expire = (page: Page) => page.context().setExtraHTTPHeaders({ 'X-Forwarded-For': '203.0.113.77' });

test('the door closes behind an open page: it asks over the page, and nothing typed is lost', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { username } = await administrator(page);
    const made = `d${username.slice(1)}`;
    await page.goto('/admin/brukere/ny');
    const field = (key: string) => page.getByLabel(t(key), { exact: true });
    await field('account.field.name').fill('Kari Prøve');
    await field('account.field.username').fill(made);
    await field('account.field.email').fill(`${made}@example.com`);
    await expire(page);
    await field('account.field.email').press('Enter');

    const door = page.getByRole('dialog', { name: t('admin.confirm.title') });
    const password = door.getByLabel(t('account.field.password'), { exact: true });
    await expect(password).toBeFocused();
    await judge(page, 'the door over a page', { dialog: true });
    await password.fill('not the password');
    await password.press('Enter');
    await expect(door.getByText(t('account.error.password_wrong'))).toBeVisible();
    await expect(password).toBeFocused();
    await expect(password).toHaveValue('');
    // Not now: what was typed stands there, and the page says that nothing was done.
    await page.keyboard.press('Escape');
    await expect(door).toHaveCount(0);
    await expect(field('account.field.username')).toHaveValue(made);
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(1);

    await page.getByRole('button', { name: t('admin.create.submit'), exact: true }).press('Enter');
    await password.fill(PASSWORD);
    await password.press('Enter');
    await expect(page.getByTestId('new-password')).toHaveText(/^\w{16}$/);
    await expect(door).toHaveCount(0);
    await expect(page).toHaveURL('/admin/brukere/ny');
});

// Spanish has the longest words. The table gives way to cards as early as the reader's letters ask for it.
for (const [width, height] of [
    [390, 844],
    [768, 1024],
    [1280, 800],
] as const) {
    test(`with letters twice as large nothing leaves the page at ${width} px`, async ({ page }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        const { username } = await administrator(page);
        await page.setViewportSize({ width, height });
        await doubleLetters(page);

        await page.goto(`/es/admin/brukere?q=${username}`);
        await expect(page.locator('tbody [role="row"]')).toHaveCount(1);
        expect(await sideways(page), 'the accounts').toEqual([]);
        await page.getByRole('link', { name: 'Ada Administrator' }).click();
        await expect(page).toHaveURL(/brukere\/\d+$/);
        expect(await sideways(page), 'one account').toEqual([]);

        await page.goto('/es/admin');
        const graph = page.locator('.graph-plot').first();
        await graph.focus();
        for (const key of ['Home', 'End']) {
            await page.keyboard.press(key);
            const [plot, tip, drawing] = await Promise.all(
                [graph, graph.locator('.graph-tip'), graph.locator('svg')].map((part) => part.boundingBox()),
            );
            expect(tip!.x, key).toBeGreaterThanOrEqual(plot!.x - 1);
            expect(tip!.x + tip!.width, key).toBeLessThanOrEqual(plot!.x + plot!.width + 1);
            // On two lines it still covers none of the bars.
            expect(tip!.y + tip!.height, key).toBeLessThanOrEqual(drawing!.y + 1);
        }
        expect(await sideways(page), 'the dashboard').toEqual([]);
    });
}

// The bar with what can be done to the ticked accounts grows as its buttons wrap, and the page keeps as much free (WCAG 2.4.11).
test('with letters twice as large the bar of the ticked accounts hides nothing that gets the focus', async ({
    page,
}) => {
    test.setTimeout(90_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await administrator(page);
    await page.setViewportSize({ width: 360, height: 740 });
    await doubleLetters(page);
    const prefix = await fourAccounts(page);
    await page.goto(`/es/admin/brukere?q=${prefix}&sort=name`);
    await expect(page.locator('tbody [role="row"]')).toHaveCount(4);
    await page.locator('tbody [data-select] input').first().check();
    const bar = page.locator('.admin-selection');
    await expect(bar).toBeVisible();
    // Higher than what was once kept free for it.
    expect((await bar.boundingBox())!.height).toBeGreaterThan(144);
    await neverHidden(page, 'the accounts');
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
        await judge(page, 'the dashboard');
        // The reading has room of its own over the bars, and goes on Escape (WCAG 1.4.13).
        await accounts.focus();
        const reading = accounts.locator('.graph-tip');
        const [tip, drawing] = [await reading.boundingBox(), await accounts.locator('svg').boundingBox()];
        expect(tip!.y).toBeGreaterThanOrEqual((await accounts.boundingBox())!.y);
        expect(tip!.y + tip!.height).toBeLessThanOrEqual(drawing!.y + 1);
        await page.keyboard.press('Escape');
        await expect(reading).toHaveCount(0);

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
        await judge(page, 'the log');

        expect(problems).toEqual([]);
    });
}
