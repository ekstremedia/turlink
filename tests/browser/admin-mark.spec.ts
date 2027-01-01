// Simulated Mark from `/admin` in the BUILT app (`src/support/mark.rs`, `bin/agent/mark-panel.mjs`): he is set up
// and walked along a synthetic route with real child processes, on a disposable DEV checkout with a server and a
// database of its own. The walk goes on with the page closed, and a server that is restarted or killed leaves it
// paused. A second account accepts his request, sees the walk and loses it again, and the panel opens a browser as Mark
// beside the administrator's. Requests made to him are accepted and declined from the panel. Where the panel and its link are refused is `tests/admin_mark.rs`.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { own, stop as stopChild, test } from './owned';
import { axeViolations, judge, lowContrast, TARGET } from './accessibility';
import { register } from './accounts-support';
import { administrator, grant } from './administrator';
import { SIZES, sized, untidyDown } from './tidy';
import { agentDockerEnvironment, agentWorkspace } from './agent-workspace';
import { databaseMissing, databaseName, readMarker } from './database';
import { installNamedMarkTestRoute, markTestWaypoints } from './mark-fixture';
import { liveMapReady, sourceData, watchForProblems } from './support';
import { xsrf } from './trips-support';

const nb: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string) => {
    const text = nb[key];
    if (text === undefined) throw new Error(`no text ${key} in nb`);
    return text;
};

/** The map's message stays for `TOAST_MS`, which is as long as an expectation waits on its own. */
const toastGone = { timeout: 10_000 };

/** A free loopback port for one disposable listener. */
async function freePort() {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const { port } = socket.address() as { port: number };
    await new Promise((done) => socket.close(done));
    return port;
}

/** Only the automatic walk test needs a broker to deliver updates to an already open map. */
async function developerSite(updates = false, loginUser = '') {
    const cwd = agentWorkspace();
    const port = await freePort();
    let broker = await freePort();
    while (broker === port) broker = await freePort();
    const origin = `http://localhost:${port}`;
    writeFileSync(resolve(cwd, '.env'), `APP_ENV=local\nAPP_URL=${origin}\n`);
    for (const path of ['public', 'resources']) symlinkSync(resolve(path), resolve(cwd, path));
    installNamedMarkTestRoute(cwd);
    // No Docker here: the tools must find this checkout's own listener.
    writeFileSync(resolve(cwd, 'bin/docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const executable = resolve(cwd, 'target/release/turlink-web');
    mkdirSync(resolve(executable, '..'), { recursive: true });
    copyFileSync('target/release/turlink-web', executable);

    const exec = promisify(execFile);
    const serverEnv = { ...process.env, DATABASE_URL: readMarker()!.url, SERVER_PORT: String(port) };
    const database = (await exec('tests/browser/database.sh', ['create'], { env: serverEnv })).stdout.trim();
    if (!database) throw new Error('The Mark test needs its own disposable database.');
    const env = {
        ...serverEnv,
        ...agentDockerEnvironment(cwd),
        APP_ENV: 'local',
        DEV_LOGIN_USER: loginUser,
        DEV_LOGIN_DOCKER: 'false',
        // Names the session cookie Mark's tools look for.
        APP_NAME: 'TurLink',
        APP_URL: origin,
        // After the fixture environment, which blanks it for the tools.
        SERVER_PORT: serverEnv.SERVER_PORT,
        APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
        CACHE_STORE: 'memory',
        DATABASE_URL: database,
        SERVER_HOST: '127.0.0.1',
        // The administrator stays signed in across a restart, and the panel can end the sessions it opened.
        SESSION_DRIVER: 'database',
        TILES_PATH: resolve('tests/fixtures/tiles'),
        ...(updates && {
            QUEUE_CONNECTION: 'database',
            BROADCAST_CONNECTION: 'reverb',
            REVERB_APP_ID: randomBytes(12).toString('hex'),
            REVERB_APP_KEY: randomBytes(12).toString('hex'),
            REVERB_APP_SECRET: randomBytes(32).toString('hex'),
            REVERB_HOST: '127.0.0.1',
            REVERB_SERVER_HOST: '127.0.0.1',
            REVERB_PORT: String(broker),
            REVERB_SERVER_PORT: String(broker),
            REVERB_SCHEME: 'http',
            REVERB_APP_ALLOWED_ORIGINS: 'localhost,127.0.0.1',
            REVERB_APP_ACCEPT_CLIENT_EVENTS_FROM: 'none',
        }),
    };

    const workers = updates
        ? [['reverb:start'], ['queue:work', 'database', '--queue=updates', '--sleep=1']].map((args) =>
              spawn(executable, args, { cwd, env, stdio: 'ignore' }),
          )
        : [];
    let server: ChildProcess | undefined;
    const stop = async (signal: 'SIGTERM' | 'SIGKILL') => {
        if (!server || server.exitCode !== null || server.signalCode !== null) return;
        const exited = once(server, 'exit');
        server.kill(signal);
        await exited;
    };
    const start = async () => {
        server = spawn(executable, [], { cwd, env, stdio: 'ignore' });
        await expect
            .poll(() =>
                fetch(`${origin}/up`).then(
                    (response) => response.status,
                    () => 0,
                ),
            )
            .toBe(200);
    };
    const path = (name: string) => resolve(cwd, name);
    return {
        origin,
        database,
        path,
        start,
        stop,
        /** Mark's walk as his private state has it. */
        saved: () => JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'))[origin].walk,
        /** The process that is moving Mark, from the lock it holds. */
        driver: () => Number(readFileSync(path('.env.mark-state.walk.lock'), 'utf8').split('\n')[0]),
        remove: own(async () => {
            await stop('SIGTERM');
            await Promise.all(workers.map(stopChild));
            await exec('tests/browser/database.sh', ['drop', databaseName(database)], { env: serverEnv });
            rmSync(cwd, { recursive: true, force: true });
        }),
    };
}

const alive = (pid: number) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

const detail = (page: Page, key: string) => page.locator(`[data-detail="${key}"] dd`);
const action = (page: Page, name: string) => page.locator(`[data-action="${name}"]`);
const fixes = async (page: Page) => Number((await detail(page, 'fixes').textContent())!.replace(/\D/g, ''));

/** Observe only the explicit handoff. No map provider should see a test walk. */
async function watchDirections(page: Page) {
    const opened = await page.evaluateHandle(() => {
        const calls: unknown[][] = [];
        window.open = (...args) => {
            calls.push(args);
            return null;
        };
        return calls;
    });
    return async (button: string) => {
        expect(await opened.jsonValue()).toEqual([]);
        await expect(page.locator('a[href*="google.com/maps"]')).toHaveCount(0);
        await page.getByTestId(button).click();
        const calls = await opened.evaluate((values) => values.splice(0));
        expect(calls).toEqual([
            [
                expect.stringMatching(
                    /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=\d+\.\d+%2C\d+\.\d+&travelmode=driving$/,
                ),
                '_blank',
                'noopener,noreferrer',
            ],
        ]);
        const destination = new URL(String(calls[0]![0])).searchParams.get('destination')!;
        const [lat, lon] = destination.split(',').map(Number);
        // A third of the way around the rectangle puts Mark partway up its eastern side.
        expect(lat).toBeGreaterThan(markTestWaypoints[1]!.lat);
        expect(lat).toBeLessThan(markTestWaypoints[2]!.lat);
        expect(lon).toBeCloseTo(markTestWaypoints[1]!.lon, 5);
    };
}

/** No text key on screen, no sideways scroll, and axe and the contrast check in both themes. */
async function sound(page: Page) {
    await expect(page.locator('main')).not.toContainText(/\b(admin|account)\.[a-z_]+/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
    for (const theme of ['light', 'dark']) {
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(await axeViolations(page), theme).toEqual([]);
        expect(await lowContrast(page), theme).toEqual([]);
    }
}

async function expectWalking(page: Page) {
    await expect(detail(page, 'walk')).toHaveText(t('admin.mark.state.walking'), { timeout: 30_000 });
    await expect(detail(page, 'mover')).toHaveText(t('admin.mark.mover.panel'));
}

async function expectPaused(page: Page) {
    await expect(detail(page, 'walk')).toHaveText(t('admin.mark.state.paused'), { timeout: 30_000 });
    await expect(detail(page, 'mover')).toHaveText(t('admin.mark.mover.nobody'));
}

test('one local click opens the owner profile or the requested admin panel', async ({ browser }) => {
    test.setTimeout(90_000);
    test.skip(Boolean(process.env.TURLINK_URL), 'Only a disposable developer site gets the shortcut.');
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const username = 'local_walker';
    const site = await developerSite(false, username);
    // A late profile response can restore a cleared session cookie. Start each sign-in in a fresh browser context.
    const options = { baseURL: site.origin, reducedMotion: 'reduce' as const };
    const registration = await browser.newContext(options);
    const profile = await browser.newContext(options);
    const panel = await browser.newContext(options);
    try {
        await site.start();
        const setup = await registration.newPage();
        await register(setup, t, { username });
        await setup.close();
        const owner = await profile.newPage();
        await owner.goto('/logg-inn');
        const button = (key: string) => owner.getByRole('button', { name: t(key), exact: true });
        await expect(button('dev_login.panel')).toHaveCount(0);
        await owner.locator('input[name=email]').fill('somebody@example.com');
        await owner.locator('input[name=password]').fill('never-post-this');
        const post = owner.waitForRequest((r) => r.url() === site.origin + '/login/local');
        await button('dev_login.profile').click();
        expect((await post).postDataJSON()).toEqual({});
        await expect(owner).toHaveURL('/profil');
        expect((await profile.cookies()).some((cookie) => cookie.name === 'turlink_browser')).toBe(false);
        await owner.close();
        grant(username, site.database);
        for (const size of [
            ...SIZES,
            { width: 320, height: 568, letters: 1 },
            { width: 390, height: 844, letters: 1 },
            { width: 1920, height: 1080, letters: 1 },
        ]) {
            const page = await panel.newPage();
            if ('tag' in size) await sized(page, size);
            else await page.setViewportSize({ width: size.width, height: size.height });
            await page.goto('/es/logg-inn');
            await expect(page.locator('.local-login button')).toHaveCount(2);
            expect(await untidyDown(page)).toEqual([]);
            if (process.env.TURLINK_SHOTS) {
                for (const colorScheme of ['light', 'dark'] as const) {
                    await page.emulateMedia({ colorScheme });
                    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
                    await page.locator('.quiet').evaluate(async (shell) => {
                        const image = new Image();
                        image.src = getComputedStyle(shell, '::before').backgroundImage.slice(5, -2);
                        await image.decode();
                    });
                    await page.screenshot({
                        path: `${process.env.TURLINK_SHOTS}/local-${size.width}x${size.height}-${size.letters}-${colorScheme}.png`,
                        fullPage: true,
                    });
                }
            }
            await page.close();
        }
        const admin = await panel.newPage();
        await admin.goto('/admin/brukere?page=1');
        await expect(admin).toHaveURL('/logg-inn');
        await admin.getByRole('button', { name: t('dev_login.panel'), exact: true }).click();
        await expect(admin).toHaveURL('/admin/brukere?page=1');
    } finally {
        for (const context of [registration, profile, panel]) await context.close();
        await site.remove();
    }
});

test('an administrator walks Mark from the panel, and a restart leaves the walk paused', async ({ browser }) => {
    test.setTimeout(240_000);
    test.skip(Boolean(process.env.TURLINK_URL), 'Only a disposable server gets a Mark account.');
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const site = await developerSite();
    // Without motion a change of theme is measured where it ends, not halfway through its fade.
    const context = await browser.newContext({
        baseURL: site.origin,
        viewport: { width: 390, height: 844 },
        reducedMotion: 'reduce',
    });
    try {
        await site.start();
        const watched: string[][] = [];
        const openPage = async () => {
            const page = await context.newPage();
            // Leaving Mark's page may cancel the reload it had under way.
            watched.push(watchForProblems(page, site.origin, (request) => request.url().endsWith('/admin/mark')));
            return page;
        };
        const openMark = async () => {
            const page = await openPage();
            await page.goto('/admin/mark');
            return page;
        };
        let page = await openPage();
        await administrator(page, site.database);
        // Closed, as an `APP_ENV=development` site begins: the real tools still create Mark.
        const registration = page.getByLabel(t('admin.settings.registration_open'), { exact: true });
        const saved = page.waitForResponse((response) => response.url().endsWith('/admin/settings'));
        await registration.uncheck();
        expect((await saved).status()).toBe(200);
        await page.locator('.admin-nav').getByRole('link', { name: 'Mark', exact: true }).click();
        await expect(page).toHaveURL('/admin/mark');
        await expect(detail(page, 'prepared')).toHaveText(t('admin.mark.no'));

        await action(page, 'setup').click();
        await expect(detail(page, 'prepared')).toHaveText(t('admin.mark.yes'), { timeout: 90_000 });
        await expect(action(page, 'start')).toBeEnabled();
        await sound(page);
        await judge(page, 'Mark ready to walk');

        await page.getByLabel(t('admin.mark.route'), { exact: true }).selectOption('trollstien');
        await page.getByLabel(t('admin.mark.by_percent'), { exact: true }).fill('10');
        await action(page, 'start').click();
        await expectWalking(page);
        await expect(detail(page, 'route')).toHaveText('trollstien');
        await sound(page);
        await judge(page, 'Mark walking');
        const before = await fixes(page);
        const driver = site.driver();

        // The walk goes on with the page closed.
        await page.close();
        await expect.poll(() => site.saved().nextSeq, { timeout: 40_000 }).toBeGreaterThan(before + 1);
        page = await openMark();
        await expectWalking(page);
        expect(await fixes(page)).toBeGreaterThan(before);
        expect(site.driver()).toBe(driver);

        // He has offered the walk to nobody: there is nothing to stop.
        await action(page, 'stop-sharing').click();
        await expect(page.getByText(t('admin.notice.mark_not_shared'))).toBeVisible({ timeout: 30_000 });
        await action(page, 'pause').click();
        await expectPaused(page);
        expect(alive(driver)).toBe(false);
        await action(page, 'resume').click();
        await expectWalking(page);

        // A restart: the server stops its driver, which pauses the walk.
        const restarted = site.driver();
        await page.close();
        const stopping = Date.now();
        await site.stop('SIGTERM');
        // Nothing holds Mark's state here, so the driver pauses at once: a restart is not kept waiting.
        expect(Date.now() - stopping).toBeLessThan(8_000);
        expect(alive(restarted)).toBe(false);
        expect(site.saved().state).toBe('paused');
        expect(existsSync(site.path('.env.mark-state.walk.lock'))).toBe(false);
        await site.start();
        page = await openMark();
        await expectPaused(page);
        await action(page, 'resume').click();
        await expectWalking(page);

        // A killed server stops nothing: the driver sees that it is gone and pauses the walk itself.
        const orphan = site.driver();
        await page.close();
        await site.stop('SIGKILL');
        await expect.poll(() => alive(orphan), { timeout: 20_000 }).toBe(false);
        expect(site.saved().state).toBe('paused');

        // A driver that was killed leaves its lock, which the panel may clear.
        writeFileSync(site.path('.env.mark-state.walk.lock'), `${orphan}\n${hostname()}\n`, { mode: 0o600 });
        await site.start();
        page = await openMark();
        await expect(page.getByText(t('admin.mark.lock.stale'))).toBeVisible();
        // A driver would give up on the lock, so none is offered until it is cleared.
        await expect(action(page, 'resume')).toHaveCount(0);
        await action(page, 'unlock').click();
        await expect(page.getByText(t('admin.mark.lock.stale'))).toHaveCount(0);
        await action(page, 'resume').click();
        await expectWalking(page);

        await action(page, 'end').click();
        await expect(detail(page, 'walk')).toHaveText(t('admin.mark.state.finished'), { timeout: 30_000 });
        await expect(detail(page, 'mover')).toHaveText(t('admin.mark.mover.nobody'));
        await expect(page.getByRole('button', { name: t('admin.mark.start'), exact: true })).toBeVisible();
        await sound(page);

        await page.goto('/admin/logg');
        for (const name of ['setup', 'start', 'resume', 'pause', 'unlock', 'end'])
            await expect(page.getByRole('cell', { name: t(`admin.action.mark_${name}`) }).first()).toBeVisible();
        expect(watched.flat()).toEqual([]);
    } finally {
        await context.close();
        await site.remove();
    }
});

test('an administrator accepts one request made to Mark and declines another', async ({ browser }) => {
    test.setTimeout(240_000);
    test.skip(Boolean(process.env.TURLINK_URL), 'Only a disposable server gets a Mark account.');
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const site = await developerSite();
    const options = { baseURL: site.origin, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' as const };
    const contexts = await Promise.all([options, options, options].map((each) => browser.newContext(each)));
    const [context, first, second] = contexts;
    try {
        await site.start();
        const page = await context.newPage();
        const problems = watchForProblems(page, site.origin, (request) => request.url().endsWith('/admin/mark'));
        await administrator(page, site.database);
        await page.goto('/admin/mark');
        await action(page, 'setup').click();
        await expect(detail(page, 'prepared')).toHaveText(t('admin.mark.yes'), { timeout: 90_000 });

        /** A new account that asks Mark to be its friend; what it then lists of its friendships. */
        const asks = async (theirs: BrowserContext) => {
            const person = await theirs.newPage();
            const username = await register(person, t);
            const asked = await person.request.post('/account/friends', {
                data: { username: 'mark_skog' },
                headers: { 'X-XSRF-TOKEN': await xsrf(person) },
            });
            expect(asked.status()).toBe(201);
            const states = async () => {
                const { friendships } = await (await person.request.get('/account/friends')).json();
                return friendships.map((friendship: { state: string }) => friendship.state);
            };
            return { listed: page.locator(`[data-friend="${username}"]`), states };
        };
        const welcome = await asks(first);
        const unwanted = await asks(second);
        for (const person of [welcome, unwanted])
            await expect(person.listed).toContainText(t('admin.mark.friend.incoming'), { timeout: 15_000 });
        await sound(page);

        await welcome.listed.locator('[data-action="accept"]').click();
        await expect(page.getByText(t('admin.notice.mark_accepted'))).toBeVisible({ timeout: 90_000 });
        await expect(welcome.listed).toContainText(t('admin.mark.friend.accepted'));
        await expect(welcome.listed.getByRole('button')).toHaveCount(0);
        expect(await welcome.states()).toEqual(['accepted']);

        await unwanted.listed.locator('[data-action="decline"]').click();
        await expect(page.getByText(t('admin.notice.mark_declined'))).toBeVisible({ timeout: 90_000 });
        await expect(unwanted.listed).toHaveCount(0);
        expect(await unwanted.states()).toEqual([]);
        await sound(page);

        await page.goto('/admin/logg');
        for (const name of ['accept', 'decline'])
            await expect(page.getByRole('cell', { name: t(`admin.action.mark_${name}`) })).toHaveCount(1);
        expect(problems).toEqual([]);
    } finally {
        for (const each of contexts) await each.close();
        await site.remove();
    }
});

test('a friend sees Mark’s walk until sharing stops, and a browser opens as Mark beside the panel', async ({
    browser,
}) => {
    test.setTimeout(240_000);
    test.skip(Boolean(process.env.TURLINK_URL), 'Only a disposable server gets a Mark account.');
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const site = await developerSite();
    const options = { baseURL: site.origin, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' as const };
    const context = await browser.newContext(options);
    const theirs = await browser.newContext(options);
    try {
        await site.start();
        const page = await context.newPage();
        const problems = watchForProblems(page, site.origin, (request) => request.url().endsWith('/admin/mark'));
        await administrator(page, site.database);
        const friend = await theirs.newPage();
        const username = await register(friend, t);

        await page.goto('/admin/mark');
        await action(page, 'setup').click();
        await expect(detail(page, 'prepared')).toHaveText(t('admin.mark.yes'), { timeout: 90_000 });
        await page.getByLabel(t('admin.mark.route'), { exact: true }).selectOption('trollstien');
        await page.getByLabel(t('admin.mark.by_percent'), { exact: true }).fill('10');
        await action(page, 'start').click();
        await expectWalking(page);
        const trip = site.saved().uuid as string;

        // Requests while the driver is walking him. First a plain one: the walk is not offered with it.
        await page.getByRole('searchbox', { name: t('admin.mark.find') }).fill(username);
        await page.locator(`[data-account="${username}"]`).click();
        const share = page.getByLabel(t('admin.mark.share_live').replace('{username}', username));
        await expect(share).not.toBeChecked();
        await action(page, 'request').click();
        await expect(page.getByText(t('admin.notice.mark_requested'))).toBeVisible({ timeout: 90_000 });
        const listed = page.locator(`[data-friend="${username}"]`);
        await expect(listed).toContainText(t('admin.mark.friend.outgoing'));
        const sees = async () => (await friend.request.get(`/account/live/${trip}`)).status();
        await friend.goto('/kart');
        await liveMapReady(friend);
        await friend.getByTestId('map-friends').click();
        await expect(friend.locator('[data-testid^="friend-accept-"]')).toBeVisible();
        expect(await sees()).toBe(404);
        await listed.locator('[data-action="cancel"]').click();
        await expect(page.getByText(t('admin.notice.mark_cancelled'))).toBeVisible({ timeout: 90_000 });
        await expect(listed).toHaveCount(0);

        // Then one with the walk.
        await share.check();
        await sound(page);
        await action(page, 'request').click();
        await expect(page.getByText(t('admin.notice.mark_requested_live'))).toBeVisible({ timeout: 90_000 });
        await expect(listed).toContainText(t('admin.mark.friend.outgoing'));
        await expectWalking(page);

        await friend.goto('/kart');
        await liveMapReady(friend);
        await friend.getByTestId('map-friends').click();
        await friend.locator('[data-testid^="friend-accept-"]').click();
        await expect(friend.getByTestId('live-friend-marker')).toBeVisible({ timeout: 30_000 });
        expect(await sees()).toBe(200);
        await expect(listed).toContainText(t('admin.mark.friend.accepted'), { timeout: 15_000 });
        await expect(detail(page, 'sharing')).toHaveText(t('admin.mark.sharing_now').replace('{username}', username), {
            timeout: 15_000,
        });

        await action(page, 'stop-sharing').click();
        await expect(page.getByText(t('admin.notice.mark_stopped_sharing'))).toBeVisible({ timeout: 30_000 });
        await expect(detail(page, 'sharing')).toHaveText(t('admin.mark.sharing_none'));
        expect(await sees()).toBe(404);
        await expect(friend.getByTestId('live-friend-marker')).toHaveCount(0, { timeout: 90_000 });

        // A tab of his own on 127.0.0.1: two sessions side by side in one browser. Someone else is signed in there
        // first, and kept (the browser's own cookie).
        const marks = site.origin.replace('localhost', '127.0.0.1');
        const earlier = await context.newPage();
        await earlier.goto(`${marks}/logg-inn`);
        await earlier.getByLabel(t('account.field.email'), { exact: true }).fill(`${username}@example.com`);
        await earlier.getByLabel(t('account.field.password'), { exact: true }).fill('correct horse battery');
        await earlier.getByRole('button', { name: t('account.login.submit'), exact: true }).click();
        await expect(earlier).toHaveURL(`${marks}/profil`);
        expect((await context.cookies(marks)).map((cookie) => cookie.name)).toContain('turlink_browser');
        await earlier.close();
        await expect(detail(page, 'browser')).toHaveText(t('admin.mark.no'));
        const [asMark] = await Promise.all([context.waitForEvent('page'), action(page, 'open-as').click()]);
        // The tab is blank until the panel's tool has signed in as Mark, which may take its 60 s: wait as long as
        // for the other presses that run a tool.
        await expect(asMark).toHaveURL(`${marks}/profil`, { timeout: 90_000 });
        await expect(asMark.locator('main')).toContainText('mark_skog');
        await expect(detail(page, 'browser')).toHaveText(t('admin.mark.signed_in'), { timeout: 15_000 });
        await page.reload();
        await expect(detail(page, 'browser')).toHaveText(t('admin.mark.signed_in'));
        await sound(page);

        await action(page, 'sign-out').click();
        await expect(page.getByText(t('admin.notice.mark_signed_out'))).toBeVisible({ timeout: 30_000 });
        await expect(detail(page, 'browser')).toHaveText(t('admin.mark.no'));
        // A guest: not Mark, and not whoever was remembered there before him.
        await asMark.goto(`${marks}/profil`);
        await expect(asMark).toHaveURL(`${marks}/logg-inn`);
        await asMark.reload();
        await expect(asMark).toHaveURL(`${marks}/logg-inn`);
        // The administrator and the driver are as they were.
        await page.reload();
        await expectWalking(page);
        await action(page, 'end').click();
        await expect(detail(page, 'walk')).toHaveText(t('admin.mark.state.finished'), { timeout: 30_000 });

        await page.goto('/admin/logg');
        for (const name of ['request_live', 'stop_sharing', 'open_browser', 'sign_out'])
            await expect(page.getByRole('cell', { name: t(`admin.action.mark_${name}`) }).first()).toBeVisible();
        expect(problems).toEqual([]);
    } finally {
        await theirs.close();
        await context.close();
        await site.remove();
    }
});

test('walking Mark accepts friends and shares the whole walk with each open map until Stop', async ({ browser }) => {
    test.setTimeout(180_000);
    test.skip(Boolean(process.env.TURLINK_URL), 'Only a disposable server gets a Mark account.');
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const site = await developerSite(true);
    const options = { baseURL: site.origin, viewport: { width: 1280, height: 880 } };
    const admin = await browser.newContext(options);
    const other = await browser.newContext({ ...options, viewport: { width: 390, height: 844 } });
    const closed = await browser.newContext({ ...options, reducedMotion: 'reduce' });
    try {
        const external: string[] = [];
        for (const context of [admin, other, closed]) {
            await context.route('https://www.google.com/**', (route) => {
                external.push(route.request().method());
                return route.abort();
            });
        }
        await site.start();
        const panel = await admin.newPage();
        await administrator(panel, site.database);
        await panel.goto('/admin/mark');
        await action(panel, 'setup').click();
        await expect(detail(panel, 'prepared')).toHaveText(t('admin.mark.yes'), { timeout: 90_000 });
        await panel.getByLabel(t('admin.mark.route'), { exact: true }).selectOption('trollstien');
        await panel.getByLabel(t('admin.mark.by_percent'), { exact: true }).fill('33');
        await action(panel, 'start').click();
        await expectWalking(panel);
        const trip = site.saved().uuid as string;
        await action(panel, 'pause').click();
        await expectPaused(panel);
        await action(panel, 'resume').click();
        await expectWalking(panel);
        expect(site.saved().uuid).toBe(trip);
        const first = await admin.newPage();
        const second = await other.newPage();
        await register(second, t);
        const sees = async (page: Page) => (await page.request.get('/account/live/' + trip)).status();
        for (const page of [first, second]) {
            await page.goto('/kart');
            const drive = await watchDirections(page);
            await liveMapReady(page);
            await page.getByTestId('map-friends').click();
            expect(await sees(page)).toBe(404);
            await expect(page.getByTestId('friends-add-field')).toBeHidden();
            await page.getByTestId('friend-add-toggle').click();
            await page.getByTestId('friends-add-field').fill('mark_skog');
            await page.getByTestId('friends-add').click();
            await expect(page.getByTestId('friends-list')).toContainText('@mark_skog', { timeout: 20_000 });
            await expect(page.getByTestId('friend-accepted-toast')).toContainText('Mark Skog');
            await expect(page.getByTestId('friends-notice')).not.toContainText(
                t('friends.request_sent').replace('{name}', 'Mark Skog'),
            );
            await expect(page.getByTestId('live-friend-marker')).toHaveCount(1, { timeout: 15_000 });
            await expect.poll(() => sourceData(page, 'live-friend')).not.toBeNull();
            const friends = page.getByTestId('friends-list');
            await expect(friends.locator('[data-testid^="friend-online-"]')).toContainText(t('friends.live_online'));
            await expect(friends).toContainText(/0,[89]\s*km/);
            await expect(page.getByTestId('map-friends-live')).toHaveText('1');
            await expect(page.getByTestId('friend-accepted-toast')).toHaveCount(0, toastGone);
            await page.getByTestId('friends-refresh').click();
            await expect(page.getByTestId('friends-refresh')).toBeEnabled();
            await expect(page.getByTestId('friend-accepted-toast')).toHaveCount(0);
            const locate = friends.locator('[data-testid^="friend-show-"]');
            await expect(locate).toBeVisible();
            await expect(locate).toContainText(t('friends.live_show'));
            // The phone's dock is behind this modal. Check the actual hit target as well as the dialog's tab stops.
            const settings = page.getByTestId('friends-settings');
            await settings.click({ trial: true });
            expect((await settings.boundingBox())!.height).toBeGreaterThanOrEqual(TARGET);
            const profileBox = (await friends.locator('[data-testid^="friend-profile-"]').boundingBox())!;
            const statsBox = (await friends.locator('[data-testid^="friend-online-"]').boundingBox())!;
            expect(statsBox.x).toBeGreaterThanOrEqual(profileBox.x + profileBox.width);
            expect(statsBox.y).toBeLessThan(profileBox.y + profileBox.height);
            // Exercise both sides of the 45-second wording change without waiting for a live fix to age.
            const positions = await friends.locator('.friend-metrics > span:last-child').evaluate(
                (age, labels) => {
                    const button = age.closest('.friend-entry')!.querySelector('[data-testid^="friend-show-"]')!;
                    const current = age.textContent;
                    const tops = labels.map((label) => {
                        age.textContent = label;
                        return button.getBoundingClientRect().top;
                    });
                    age.textContent = current;
                    return tops;
                },
                [t('map.live.age').replace('{seconds}', '1'), t('map.live.stale').replace('{seconds}', '120')],
            );
            expect(positions[1]).toBe(positions[0]);
            await expect(friends.getByTestId('live-hide')).toBeHidden();
            await expect(friends.locator('[data-testid^="friend-more-"]')).toHaveAttribute('aria-expanded', 'false');
            await judge(page, 'Friends on the map', { dialog: true });
            const profile = page.getByTestId('live-friend-profile');
            await friends.locator('[data-testid^="friend-profile-"]').click();
            await expect(profile).toBeVisible();
            await expect(profile).toContainText('@mark_skog');
            await expect(page.locator('dialog[open]')).toHaveCount(0);
            await expect(page.getByTestId('map-friends-panel')).toBeHidden();
            const close = page.getByTestId('live-friend-close');
            await expect(close).toBeFocused();
            await expect
                .poll(async () => {
                    const box = await profile.boundingBox();
                    const map = await page.getByTestId('map-canvas').boundingBox();
                    if (!box || !map) return false;
                    if (page === first)
                        return box.x >= 0 && box.x < 32 && box.y < map.y + 32 && box.x + box.width < map.width / 2;
                    return box.y >= map.y + map.height - 1 && map.height > 350 && box.x + box.width <= 390;
                })
                .toBe(true);
            await close.click();
            await expect(profile).toBeHidden();
            await expect(page.getByTestId('map-friends')).toBeFocused();
            await page.getByTestId('map-friends').click();
            await drive('live-drive');
            await locate.click();
            await expect(page.getByTestId('map-friends-panel')).toBeHidden();
            await expect(page.getByTestId('live-friend-card')).toBeVisible();
            await expect(page.getByTestId('live-friend-card')).toContainText(/0,[89]\s*km/);
            // A populated GeoJSON source alone would also pass if the line stayed transparent.
            await expect
                .poll(() =>
                    page.locator('[data-map="host"]').evaluate((host) => {
                        const map = (host as any)[Symbol.for('turlink.live-map')].map;
                        // The line is away while a new position waits to be confirmed.
                        return (
                            !!map.getLayer('live-friend') &&
                            map.getPaintProperty('live-friend', 'line-opacity') === 1 &&
                            map.queryRenderedFeatures({ layers: ['live-friend'] }).length > 0
                        );
                    }),
                )
                .toBe(true);
            const marker = page.getByTestId('live-friend-marker');
            await marker.click();
            await expect(profile).toBeVisible();
            await expect(profile).toContainText('Mark Skog');
            await expect(profile).toContainText('@mark_skog');
            await expect(profile).toContainText(/0,[89]\s*km/);
            await expect(profile).toContainText(/For \d+ s siden/);
            await expect(profile).toContainText(t('map.live.drive_note'));
            await sound(page);
            await drive('live-friend-drive');
            // The selected friend stays visible while the person uses the map.
            const zoom = page.getByTestId('map-zoom-in');
            await zoom.click();
            await expect(profile).toBeVisible();
            await page.keyboard.press('Escape');
            await expect(profile).toBeHidden();
            await expect(page.getByTestId('live-friend-card')).toBeHidden();
            await expect(zoom).toBeFocused();
        }
        for (const page of [first, second]) {
            expect(await sees(page)).toBe(200);
            await page.getByTestId('map-friends').click();
            await expect(page.getByTestId('friends-list').locator('[data-testid^="friend-show-"]')).toBeVisible();
        }
        // The phone keeps the profile open while the other viewer watches the list.
        await second.getByTestId('friends-list').locator('[data-testid^="friend-profile-"]').click();
        await expect(second.getByTestId('live-friend-profile')).toBeVisible();
        // At 400 % it has more than one line to read in, its button is whole, and the map keeps a strip.
        for (const [width, height] of [
            [320, 256],
            [360, 300],
        ] as const) {
            await second.setViewportSize({ width, height });
            await expect
                .poll(async () => (await second.getByTestId('live-friend-profile').boundingBox())!.height)
                .toBeGreaterThan(150);
            await expect(second.getByTestId('live-friend-close')).toBeInViewport({ ratio: 1 });
            expect((await second.getByTestId('map-canvas').boundingBox())!.height).toBeGreaterThan(24);
        }
        await second.setViewportSize({ width: 390, height: 844 });
        await action(panel, 'stop-sharing').click();
        await expect(panel.getByText(t('admin.notice.mark_stopped_sharing'))).toBeVisible({ timeout: 30_000 });
        const before = await fixes(panel);
        await expect.poll(() => fixes(panel), { timeout: 20_000 }).toBeGreaterThan(before);
        for (const page of [first, second]) {
            expect(await sees(page)).toBe(404);
            await expect(page.getByTestId('live-friend-marker')).toHaveCount(0);
            await expect(page.getByTestId('live-friend-profile')).toBeHidden();
            await expect(page.getByTestId('live-drive')).toHaveCount(0);
            if (page === second) {
                await expect(page.getByTestId('map-friends')).toBeFocused();
                await page.getByTestId('map-friends').click();
            }
            await expect(page.getByTestId('map-friends-panel')).toBeVisible();
            await expect.poll(() => sourceData(page, 'live-friend')).toBeNull();
            await expect(page.getByTestId('friends-list')).toContainText('@mark_skog');
            await expect(page.getByTestId('friends-list').locator('[data-testid^="friend-show-"]')).toHaveCount(0);
            await expect(page.getByTestId('map-friends-live')).toHaveCount(0);
            await page.keyboard.press('Escape');
        }
        await action(panel, 'end').click();
        await expect(detail(panel, 'walk')).toHaveText(t('admin.mark.state.finished'), { timeout: 30_000 });

        // While idle he waits. The third viewer closes Friends before the new walk begins.
        const third = await closed.newPage();
        await register(third, t);
        await third.goto('/kart');
        await liveMapReady(third);
        await third.getByTestId('map-friends').click();
        await third.getByTestId('friend-add-toggle').click();
        await third.getByTestId('friends-add-field').fill('mark_skog');
        await third.getByTestId('friends-add').click();
        await expect(third.getByTestId('friends-requests-out')).toContainText('@mark_skog');
        await third.keyboard.press('Escape');
        await expect(third.getByTestId('map-friends-panel')).toBeHidden();

        // Stop applies to the walk itself. A fresh walk includes friends Mark already has.
        await action(panel, 'start').click();
        await expectWalking(panel);
        const next = site.saved().uuid as string;
        expect(next).not.toBe(trip);
        await expect(third.getByTestId('friend-accepted-toast')).toContainText('Mark Skog', { timeout: 20_000 });
        await expect(third.getByTestId('live-friend-marker')).toHaveCount(1);
        await expect(third.getByTestId('map-friends-live')).toHaveText('1');
        await expect(third.getByTestId('map-friends')).toHaveAccessibleName(
            t('map.menu.friends') + ', ' + t('map.menu.friends_live').replace('{count}', '1'),
        );
        await expect(third.getByTestId('friend-accepted-toast')).toHaveCount(0, toastGone);
        await third.getByTestId('map-friends').click();
        await expect(third.getByTestId('friends-list')).toContainText('@mark_skog');
        await expect(third.getByTestId('friend-accepted-toast')).toHaveCount(0);
        for (const page of [first, second]) {
            await expect
                .poll(async () => (await page.request.get('/account/live/' + next)).status(), { timeout: 18_000 })
                .toBe(200);
            await expect(page.getByTestId('friend-accepted-toast')).toHaveCount(0);
        }
        await action(panel, 'end').click();
        await expect(detail(panel, 'walk')).toHaveText(t('admin.mark.state.finished'), { timeout: 30_000 });
        for (const page of [first, second])
            expect((await page.request.get('/account/live/' + next)).status()).toBe(404);
        expect(external).toEqual([]);
    } finally {
        await admin.close();
        await other.close();
        await closed.close();
        await site.remove();
    }
});
