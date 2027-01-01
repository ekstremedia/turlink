// Leaving the reset page (`pages/account/ResetPassword.vue`). Its address holds the token, so it is served with
// `Referrer-Policy: no-referrer`, and that holds for the whole document: an Inertia visit made from it sends no
// `Referer`, and a form refused afterwards is sent "back" to the last page the session saw, which is the emailed
// link. Every way out of the page is therefore a full page load. Only a browser can show that; what the server
// answers is in `tests/password_resets.rs`.
//
// The link is read from the log of a server of the test's own, so that it needs no mailbox: the `log` mailer
// writes the message there. Every account here is made up.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { expect, type Browser, type Page } from '@playwright/test';
import { judge, reach } from './accessibility';
import { PASSWORD, register } from './accounts-support';
import { databaseMissing, databaseName, readMarker } from './database';
import { freePort, own, stop, test } from './owned';

test.beforeEach(() => {
    const missing = databaseMissing();
    // `TURLINK_URL` names a server whose log these tests cannot read, and no marker of a database of their own.
    test.skip(missing !== null || !readMarker(), missing ?? 'these tests start a server of their own');
});

const exec = promisify(execFile);
const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string) => texts[key]!;
const field = (page: Page, key: string) => page.getByLabel(t(key), { exact: true });
const press = (page: Page, key: string) => page.getByRole('button', { name: t(key), exact: true }).click();

/** A server with a database of its own, sessions in it as on the site, and mail written to its output. */
async function site(browser: Browser) {
    const port = await freePort();
    const origin = `http://localhost:${port}`;
    const env = {
        ...process.env,
        APP_ENV: 'local',
        APP_NAME: 'TurLink',
        APP_URL: origin,
        APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
        SERVER_HOST: '127.0.0.1',
        SERVER_PORT: port,
        SESSION_DRIVER: 'database',
        CACHE_STORE: 'memory',
        QUEUE_CONNECTION: 'sync',
        MAIL_MAILER: 'log',
        LOG_CHANNEL: 'stderr',
        LOG_LEVEL: 'info',
        BCRYPT_ROUNDS: '4',
        TILES_PATH: 'tests/fixtures/tiles',
        DATABASE_URL: readMarker()!.url,
    };
    const creating = exec('tests/browser/database.sh', ['create'], { env });
    let server: ReturnType<typeof spawn> | undefined;
    // Owned before the database exists: a test that times out while it is migrated leaves it to the teardown.
    own(async () => {
        if (server) await stop(server);
        const made = await creating.catch(() => null);
        if (made?.stdout.trim()) {
            await exec('tests/browser/database.sh', ['drop', databaseName(made.stdout.trim())], { env });
        }
    });
    env.DATABASE_URL = (await creating).stdout.trim();
    if (!/^turlink_browser_\d+_\d+$/.test(databaseName(env.DATABASE_URL))) {
        throw new Error('Expected a fresh disposable database.');
    }
    server = spawn('target/release/turlink-web', [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    server.stdout!.on('data', (data) => (log += data));
    server.stderr!.on('data', (data) => (log += data));
    await expect
        .poll(() =>
            fetch(`${origin}/up`).then(
                (answer) => answer.ok,
                () => false,
            ),
        )
        .toBe(true);

    /** A browser of its own on this site. */
    async function visitor() {
        const context = await browser.newContext({ baseURL: origin, reducedMotion: 'reduce', serviceWorkers: 'block' });
        own(() => context.close());
        return context.newPage();
    }

    let read = 0;
    /** The path of the newest link the server has mailed since the last one read. */
    async function mailedLink() {
        // A message holds its link more than once (the button and the plain text).
        const links = () => [...new Set(log.match(/\/nytt-passord\/[\w-]+\?email=[\w%]+/g))];
        await expect.poll(() => links().length).toBeGreaterThan(read);
        read = links().length;
        return links().at(-1)!;
    }

    /** Asks for a link in a browser of its own and gives back the path the email would open. */
    async function linkFor(email: string) {
        const page = await visitor();
        await page.goto('/glemt-passord');
        await field(page, 'account.field.email').fill(email);
        await press(page, 'account.forgot.submit');
        await expect(page.getByRole('status')).toHaveText(t('account.forgot.sent'));
        return mailedLink();
    }

    /** Registers an account and leaves its browser behind. */
    async function account(username: string) {
        await register(await visitor(), t, { username });
        return `${username}@example.com`;
    }

    return { visitor, account, linkFor, mailedLink };
}

async function logIn(page: Page, email: string, password: string) {
    await page.goto('/logg-inn');
    await field(page, 'account.field.email').fill(email);
    await field(page, 'account.field.password').fill(password);
    await press(page, 'account.login.submit');
}

test('from Log in to a new password, with each page on the way judged in both themes', async ({ browser }) => {
    test.setTimeout(180_000);
    const { visitor, account, linkFor, mailedLink } = await site(browser);
    const email = await account('forgot_it');
    const other = await account('someone_else');
    const page = await visitor();

    // The address typed on Log in comes along, and is not put in the web address.
    await page.goto('/logg-inn');
    await field(page, 'account.field.email').fill(email);
    await page.getByRole('link', { name: t('account.forgot.title'), exact: true }).click();
    await expect(page).toHaveURL('/glemt-passord');
    await expect(field(page, 'account.field.email')).toHaveValue(email);
    await press(page, 'account.forgot.submit');
    await expect(page.getByRole('status')).toHaveText(t('account.forgot.sent'));
    await judge(page, '/glemt-passord (sent)');

    await page.goto(await mailedLink());
    await expect(field(page, 'account.field.email')).toHaveValue(email);
    await judge(page, '/nytt-passord');
    await field(page, 'account.reset.password').fill(`${PASSWORD} anew`);
    await press(page, 'account.reset.submit');

    await expect(page).toHaveURL('/profil');
    await expect(page.getByRole('status')).toHaveText(t('account.notice.password_reset'));
    await press(page, 'account.profile.logout');
    await expect(page).toHaveURL('/');

    // The old password is gone, and the new one is the account's.
    await logIn(page, email, PASSWORD);
    await expect(page.getByText(t('account.error.credentials'), { exact: true })).toBeVisible();
    await logIn(page, email, `${PASSWORD} anew`);
    await expect(page).toHaveURL('/profil');

    // A link for another account than the one signed in says whose password it changes, and who stays signed in.
    await page.goto(await linkFor(other));
    await expect(
        page.getByText(
            t('account.reset.other_account').replace('{current}', 'forgot_it').replace('{account}', 'someone_else'),
        ),
    ).toBeVisible();
    await judge(page, '/nytt-passord (another account)');
});

test('a forgotten password is replaced with the keyboard alone at 320 by 256', async ({ browser }) => {
    const { visitor, account, mailedLink } = await site(browser);
    const email = await account('tastatur');
    const page = await visitor();
    await page.setViewportSize({ width: 320, height: 256 });
    await page.goto('/logg-inn');
    await reach(page, 'a[href="/glemt-passord"]');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/glemt-passord');
    await reach(page, '[name="email"]');
    await page.keyboard.type(email);
    await reach(page, 'main [type="submit"]');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toHaveText(t('account.forgot.sent'));

    // A password that is too short brings the focus back to the field that is to be put right.
    await page.goto(await mailedLink());
    await reach(page, '[name="password"]');
    await page.keyboard.type('short');
    await page.keyboard.press('Enter');
    await expect(field(page, 'account.reset.password')).toHaveAttribute('aria-invalid', 'true');
    await expect(field(page, 'account.reset.password')).toBeFocused();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type(`${PASSWORD} anew`);
    await reach(page, 'main [type="submit"]');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/profil');
    await expect(page.getByRole('status')).toHaveText(t('account.notice.password_reset'));
});

test('a dead link leads to a new one, and a mistyped address is refused on that page', async ({ browser }) => {
    const { visitor } = await site(browser);
    const page = await visitor();
    await page.goto('/nytt-passord/dead?email=nobody%40example.com');

    await page.getByRole('link', { name: t('account.reset.again'), exact: true }).click();
    await field(page, 'account.field.email').fill('mari@');
    await press(page, 'account.forgot.submit');

    await expect(page.getByText(t('account.error.email_format'), { exact: true })).toBeVisible();
    await expect(page).toHaveURL('/glemt-passord');
});

test('Log in from a live link refuses a wrong password on Log in', async ({ browser }) => {
    const { visitor, account, linkFor } = await site(browser);
    const email = await account('leaves_by_login');
    const link = await linkFor(email);
    const page = await visitor();
    await page.goto(link);

    await page.getByRole('link', { name: t('nav.login'), exact: true }).click();
    await field(page, 'account.field.email').fill(email);
    await field(page, 'account.field.password').fill('not-the-password');
    await press(page, 'account.login.submit');

    await expect(page.getByText(t('account.error.credentials'), { exact: true })).toBeVisible();
    await expect(page).toHaveURL('/logg-inn');
});

test('a refused password stays on the link, whatever another tab has loaded since', async ({ browser }) => {
    const { visitor, account, linkFor } = await site(browser);
    const link = await linkFor(await account('two_tabs'));
    const page = await visitor();
    await page.goto(link);
    // The same browser, so the same session, which now remembers this page as the last one.
    await (await page.context().newPage()).goto('/logg-inn');

    await field(page, 'account.reset.password').fill('short');
    await press(page, 'account.reset.submit');

    await expect(page.getByText(t('account.error.password_short'), { exact: true })).toBeVisible();
    await expect(page).toHaveURL(link);
});

test('after a reset the profile says so, and a refused change stays where it was made', async ({ browser }) => {
    const { visitor, account, linkFor } = await site(browser);
    await account('name_is_taken');
    const link = await linkFor(await account('resets_here'));
    const page = await visitor();
    await page.goto(link);

    await field(page, 'account.reset.password').fill(`${PASSWORD} again`);
    await press(page, 'account.reset.submit');

    await expect(page).toHaveURL('/profil');
    await expect(page.getByRole('status')).toHaveText(t('account.notice.password_reset'));
    await page.getByRole('link', { name: t('account.profile.edit'), exact: true }).click();
    await field(page, 'account.field.username').fill('name_is_taken');
    await page.getByRole('button', { name: t('account.edit.submit'), exact: true }).click();

    await expect(page.getByText(t('account.error.username_taken'), { exact: true })).toBeVisible();
    await expect(page).toHaveURL('/profil/rediger');
});

test('a signed-in person is sent the link from where the password is asked for, and keeps what was typed', async ({
    browser,
}) => {
    const { visitor, mailedLink } = await site(browser);
    const page = await visitor();
    await register(page, t, { username: 'forgot_inside' });
    const sent = t('account.forgot.sent_own').replace('{email}', 'forgot_inside@example.com');
    await page.getByRole('link', { name: t('account.profile.edit'), exact: true }).click();

    // A new address: the password field comes, and with it the way for someone who has forgotten it.
    await field(page, 'account.field.email').fill('elsewhere@example.com');
    await page.getByRole('button', { name: t('account.edit.submit'), exact: true }).click();
    await expect(page.getByText(t('account.error.password_required'), { exact: true })).toBeVisible();
    const form = page.locator('form').first();
    await form.getByRole('button', { name: t('account.forgot.title'), exact: true }).click();

    await expect(form.getByRole('status')).toHaveText(sent);
    await expect(page).toHaveURL('/profil/rediger');
    await expect(field(page, 'account.field.email')).toHaveValue('elsewhere@example.com');
    expect(await mailedLink()).toContain('email=forgot%5Finside%40example%2Ecom');

    await field(page, 'account.edit.password').fill(PASSWORD);
    await page.getByRole('button', { name: t('account.edit.submit'), exact: true }).click();
    await expect(page).toHaveURL('/profil');
    await expect(page.locator('[data-detail="email"]')).toHaveText('elsewhere@example.com');

    // The delete dialog stays open and says it there.
    await page.getByRole('button', { name: t('account.profile.delete'), exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: t('account.forgot.title'), exact: true }).click();

    await expect(dialog.getByRole('status')).toHaveText(sent.replace('forgot_inside@', 'elsewhere@'));
    await expect(page).toHaveURL('/profil');
});
