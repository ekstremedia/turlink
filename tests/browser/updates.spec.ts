// Real private subscriptions. Only the isolated fixture can stop processes or edit database sessions.
import nb from '../../lang/nb.json' with { type: 'json' };
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { createServer as httpServer } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { promisify } from 'node:util';
import { expect, type Browser, type BrowserContext, type Page, type Request } from '@playwright/test';
import { judge } from './accessibility';
import { BASE_URL, databaseMissing, databaseName, readMarker } from './database';
import { openFinder, openHalf } from './follow-support';
import { withoutForecast } from './outings-support';
import { own, stop, test } from './owned';
import { grant } from './administrator';
import { submit } from './review-support';
import { signupProof } from './registration-support';
import { jumpTo, liveMapReady, sourceData } from './support';
import { untidy } from './tidy';
import { xsrf, seedTrip, routeFrom, START, projectOnScreen } from './trips-support';

test.use({ trace: 'off' });
test.setTimeout(90_000);

const exec = promisify(execFile);
const random = () => randomBytes(16).toString('hex');

async function freePort() {
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const address = socket.address();
    if (!address || typeof address === 'string') throw new Error('No loopback port');
    await new Promise<void>((done) => socket.close(() => done()));
    return String(address.port);
}

/**
 * How long a page has to load its modules and subscribe: about a second alone, five on a busy machine. Shorter than the 20 s
 * after which the page gives up a silent connection and makes another, so a first attempt that hangs still fails the test.
 */
const JOINING = { timeout: 15_000 };

/** `work`, or a failure when it takes longer than `ms`. */
const within = <T>(ms: number, work: Promise<T>) =>
    Promise.race([
        work,
        new Promise<never>((_done, fail) => setTimeout(() => fail(new Error(`not done in ${ms} ms`)), ms).unref()),
    ]);

/** A separate database, listener, Reverb namespace and database queue, even alongside other browser specs. */
async function fixture(mailPort?: string) {
    const port = await freePort();
    let broker = await freePort();
    while (broker === port) broker = await freePort();
    const origin = `http://localhost:${port}`;
    const env = {
        ...process.env,
        APP_ENV: mailPort ? 'testing' : 'local',
        APP_NAME: 'TurLink',
        FRIEND_MAIL_DEMO: mailPort ? 'true' : 'false',
        ...(mailPort
            ? {
                  FRIEND_MAIL_TEST_CATCHER: 'true',
                  MAIL_MAILER: 'smtp',
                  MAIL_HOST: '127.0.0.1',
                  MAIL_PORT: mailPort,
                  MAIL_ENCRYPTION: 'none',
                  MAIL_USERNAME: '',
              }
            : {}),
        APP_URL: origin,
        SERVER_HOST: '127.0.0.1',
        SERVER_PORT: port,
        APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
        CACHE_STORE: 'memory',
        BCRYPT_ROUNDS: '4',
        SESSION_DRIVER: 'database',
        SESSION_LIFETIME: '120',
        TILES_PATH: 'tests/fixtures/tiles',
        QUEUE_CONNECTION: 'database',
        BROADCAST_CONNECTION: 'reverb',
        REVERB_APP_ID: random(),
        REVERB_APP_KEY: random(),
        REVERB_APP_SECRET: random(),
        REVERB_HOST: '127.0.0.1',
        REVERB_SERVER_HOST: '127.0.0.1',
        REVERB_PORT: broker,
        REVERB_SERVER_PORT: broker,
        REVERB_SCHEME: 'http',
        REVERB_APP_ALLOWED_ORIGINS: 'localhost,127.0.0.1',
        REVERB_APP_ACCEPT_CLIENT_EVENTS_FROM: 'none',
        DATABASE_URL: readMarker()!.url,
    };
    const children: ChildProcess[] = [];
    const creating = exec('tests/browser/database.sh', ['create'], { env });
    // Owned before the database exists: a test that times out while it is migrated leaves it to the teardown.
    const close = own(async () => {
        await Promise.all(children.map(stop));
        const made = await creating.catch(() => null);
        if (made?.stdout.trim()) {
            await exec('tests/browser/database.sh', ['drop', databaseName(made.stdout.trim())], { env });
        }
    });
    env.DATABASE_URL = (await creating).stdout.trim();
    if (!/^turlink_browser_\d+_\d+$/.test(databaseName(env.DATABASE_URL))) {
        throw new Error('Expected a fresh disposable database.');
    }
    function start(args: string[], environment = env) {
        const child = spawn('target/release/turlink-web', args, { env: environment, stdio: 'ignore' });
        children.push(child);
        return child;
    }
    const worker = (publisher = broker) =>
        start(['queue:work', 'database', '--queue=updates', '--sleep=1'], {
            ...env,
            REVERB_PORT: publisher,
            REVERB_SERVER_PORT: publisher,
        });
    const reverb = () => start(['reverb:start']);
    start([]);
    return {
        origin,
        broker,
        grantAdmin: (username: string) => grant(username, env.DATABASE_URL),
        worker,
        reverb,
        async sql(statement: string) {
            const db = new URL(env.DATABASE_URL);
            const password = decodeURIComponent(db.password);
            db.password = '';
            const result = await exec('psql', [db.href, '-XqAtw', '-v', 'ON_ERROR_STOP=1', '-c', statement], {
                env: { ...process.env, PGPASSWORD: password },
            });
            return result.stdout.trim();
        },
        close,
    };
}

type Stack = Awaited<ReturnType<typeof fixture>>;

/** Register synthetic accounts with a separate token so cleanup still works after session revocation. */
function people(browser: Browser, origin: string) {
    const cleanup: (() => Promise<void>)[] = [];
    return {
        async person() {
            const page = await browser.newPage({ baseURL: origin, reducedMotion: 'reduce' });
            await withoutForecast(page.context());
            const username = 'ws_' + random().slice(0, 16);
            const password = random();
            const email = username + '@example.com';
            const account = await page.request.post('/api/auth/register', {
                data: { name: 'Synthetic tester', username, email, password, altcha: await signupProof(page) },
                maxRedirects: 0,
            });
            expect(account.status()).toBe(201);
            const { token, user } = await account.json();
            let deleted = false;
            async function remove() {
                if (deleted) return;
                const response = await page.request.delete('/api/me', {
                    headers: { Authorization: 'Bearer ' + token },
                    data: { password },
                });
                expect(response.status()).toBe(204);
                deleted = true;
            }
            cleanup.push(async () => {
                try {
                    await remove();
                } finally {
                    await page.close();
                }
            });
            async function login(view: Page) {
                const answer = await view.request.post('/login', {
                    form: { email, password },
                    headers: { 'Sec-Fetch-Site': 'same-origin' },
                    maxRedirects: 0,
                });
                expect(answer.status()).toBe(302);
                // Start signed in on a page without its own subscription, including for tests that open a raw socket.
                await view.goto('/profil/rediger');
                await expect(view).toHaveURL(origin + '/profil/rediger');
            }
            await login(page);
            async function anotherSession() {
                const other = await browser.newPage({ baseURL: origin });
                await withoutForecast(other.context());
                cleanup.push(() => other.close());
                await login(other);
                return other;
            }
            return { page, username, id: Number(user.id), remove, anotherSession };
        },
        close: () => Promise.all(cleanup.map((finish) => finish())),
    };
}

function observe(page: Page) {
    const paths: string[] = [];
    const sockets: string[] = [];
    let pongs = 0;
    const waiting = new Set<Request>();
    let channel: string | undefined;
    const frames: { event: string; data: string; channel?: string }[] = [];
    page.on('request', (request) => {
        const path = new URL(request.url()).pathname;
        if (!path.startsWith('/account/')) return;
        paths.push(path);
        waiting.add(request);
    });
    page.on('requestfinished', (request) => waiting.delete(request));
    page.on('requestfailed', (request) => waiting.delete(request));
    page.on('websocket', (connection) => {
        sockets.push(connection.url());
        channel = undefined;
        const newest = sockets.length;
        connection.on('close', () => {
            if (newest === sockets.length) channel = undefined;
        });
        connection.on('framesent', ({ payload }) => {
            if (JSON.parse(String(payload)).event === 'pusher:pong') pongs++;
        });
        connection.on('framereceived', ({ payload }) => {
            const frame = JSON.parse(String(payload));
            frames.push(frame);
            if (newest === sockets.length && frame.event === 'pusher_internal:subscription_succeeded')
                channel = frame.channel;
        });
    });
    return {
        paths,
        pongs: () => pongs,
        sockets,
        frames,
        /** The account's requests that have no answer yet. */
        waiting: () => waiting.size,
        joined: () => frames.filter((frame) => frame.event === 'pusher_internal:subscription_succeeded').length,
        /** The channel the newest socket has joined, while it is open. */
        channel: () => channel,
        changes: () => frames.filter((frame) => frame.event === 'changed'),
    };
}

async function exercise(browser: Browser, origin: string, stack?: Stack) {
    const group = people(browser, origin);
    try {
        const sender = await group.person();
        const recipient = await group.person();
        const third = await group.person();
        const view = recipient.page;
        const map = observe(view);
        const friends = observe(sender.page);
        await view.goto('/kart');
        await sender.page.goto('/venner');
        await expect.poll(map.joined, { ...JOINING, message: 'map subscribed' }).toBe(1);
        await expect.poll(friends.joined, { ...JOINING, message: 'Friends subscribed' }).toBe(1);
        expect(map.sockets).toEqual([origin.replace('http:', 'ws:') + '/updates']);
        const channel = map.frames.find((frame) => frame.channel)!.channel;
        const data = { channel_name: channel, socket_id: '123.456' };
        const denied = await third.page.request.post('/account/updates/auth', {
            headers: { 'X-XSRF-TOKEN': await xsrf(third.page) },
            data,
        });
        expect(denied.status()).toBe(403);
        expect(await denied.json()).toEqual({ message: 'Forbidden' });
        expect(denied.headers()['x-csrf-error']).toBeUndefined();
        expect(denied.headers()['cache-control']).toMatch(/private.*no-store/);
        const noCsrf = await view.request.post('/account/updates/auth', { data });
        expect(noCsrf.status()).toBe(403);
        expect(noCsrf.headers()['x-csrf-error']).toBe('token-mismatch');
        await sender.page.getByTestId('friend-add-toggle').click();
        const field = sender.page.getByTestId('friends-add-field');
        await field.fill(recipient.username);
        const response = sender.page.waitForResponse(
            (res) => res.url().endsWith('/account/friends') && res.request().method() === 'POST',
        );
        const started = Date.now();
        await sender.page.getByTestId('friends-add').click();
        expect((await response).status()).toBe(201);
        const committed = Date.now();
        await expect(view.getByTestId('map-friends-badge')).toHaveText('1');
        const visible = Date.now();
        const toast = view.getByTestId('friend-request-toast');
        await expect(toast).toHaveText('Ny venneforespørsel');
        expect(await toast.evaluate((element) => element.getAnimations().length)).toBe(0);
        expect(map.changes()).toEqual([{ event: 'changed', data: '{}', channel }]);
        expect(map.paths).not.toContain('/account/friends');
        // Wait until the initial map view has asked for its trip lines before measuring idle requests.
        await expect.poll(() => map.paths).toContain('/account/trips/lines');
        const reads = map.paths.length;
        const frames = map.frames.length;
        // The opt-in serving DEV run spans one heartbeat. Keep ordinary isolated tests short.
        const idle = stack ? 2100 : 65_000;
        await view.waitForTimeout(idle);
        console.log(
            'request through visible',
            visible - started,
            'ms, committed response through visible',
            visible - committed,
            'ms, idle',
            idle,
            'ms, account reads',
            map.paths.length - reads,
            'frames',
            map.frames.length - frames,
        );
        expect(map.paths).toHaveLength(reads);
        expect(map.frames.slice(frames).map((frame) => frame.event)).toEqual(stack ? [] : ['pusher:ping']);
        expect(map.pongs()).toBe(stack ? 0 : 1);
        expect(map.sockets).toHaveLength(1);
    } finally {
        await group.close();
    }
}

test('a private request updates both open map badges over the verified socket', async ({ browser }) => {
    if (process.env.TURLINK_URL) {
        test.skip(BASE_URL !== 'http://localhost:8140', 'Only the normal DEV listener runs the synthetic demo.');
        await exercise(browser, BASE_URL);
        return;
    }
    await isolated(browser, async (stack) => {
        stack.worker();
        await exercise(browser, stack.origin, stack);
    });
});

test('admin reviews follow submissions and decisions in another tab over the private socket', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const admin = await group.person();
        const sender = await group.person();
        stack.grantAdmin(admin.username);
        const first = admin.page;
        const opened = first.waitForEvent('popup');
        await first.evaluate(() => {
            window.open('/profil/rediger', '_blank');
        });
        const second = await opened;
        const events = observe(second);
        const url = '/admin/turforslag?q=' + sender.username + '&dir=desc';
        await first.goto(url);
        await second.goto(url);
        await expect.poll(events.joined, JOINING).toBe(1);
        const map = await admin.anotherSession();
        const mapEvents = observe(map);
        await map.goto('/kart');
        await expect.poll(mapEvents.joined, JOINING).toBe(1);
        const shortcut = map.getByTestId('map-admin');
        const badge = map.getByTestId('map-admin-badge');
        await expect(shortcut).toHaveAttribute('href', '/admin/turforslag');
        await expect(badge).toHaveCount(0);
        await sender.page.goto('/kart');
        await expect(sender.page.getByTestId('map-friends')).toBeVisible();
        await expect(sender.page.getByTestId('map-admin')).toHaveCount(0);
        const title = 'Synthetic forest walk';
        await submit(sender.page, title);
        await expect(second.locator('.review-open', { hasText: title })).toBeVisible({ timeout: 15000 });
        await expect(first.locator('.review-open', { hasText: title })).toBeVisible({ timeout: 15000 });
        await expect(badge).toHaveText('1', { timeout: 15000 });
        await expect(badge).toHaveClass(/comes/);
        for (const width of [320, 360, 375, 440, 500, 744, 800, 864, 920, 1100, 1440]) {
            await map.setViewportSize({ width, height: 850 });
            await expect(shortcut).toBeInViewport({ ratio: 1 });
            const friends = (await map.getByTestId('map-friends').boundingBox())!;
            const box = (await shortcut.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(friends.x + friends.width - 1);
            await expect(map.getByTestId('map-menu')).toBeInViewport({ ratio: 1 });
            if (width >= 744) {
                const bar = (await map.locator('.map-bar').boundingBox())!;
                const controls = (await map.locator('.map-header-end').boundingBox())!;
                expect(bar.x + bar.width).toBeLessThanOrEqual(controls.x);
            }
            await shortcut.click({ trial: true });
        }
        await first.locator('tbody input[type=checkbox]').check();
        await first.locator('.review-selection .primary').click();
        await first.getByRole('dialog').locator('.primary').click();
        await expect(second.locator('.review-open', { hasText: title })).toHaveCount(0, { timeout: 15000 });
        await expect(second.getByRole('searchbox')).toHaveValue(sender.username);
        await expect(badge).toHaveCount(0, { timeout: 15000 });
        await shortcut.click();
        await expect(map).toHaveURL(stack.origin + '/admin/turforslag');
        await map.close();
        expect(events.changes().length).toBeGreaterThanOrEqual(2);
        await second.close();
    });
});

/** What was green in the page since now. It lasts a moment, which a look now and then can miss. */
async function approvals(page: Page) {
    await page.evaluate(() => {
        const green = ((window as unknown as { green: string[] }).green = []) as string[];
        const look = () => {
            for (const part of document.querySelectorAll('.just-approved, .route-suggested.approved'))
                green.push(part.className.replace(' arrives', ''));
        };
        new MutationObserver(look).observe(document.body, {
            subtree: true,
            childList: true,
            attributeFilter: ['class'],
        });
    });
    return () => page.evaluate(() => (window as unknown as { green: string[] }).green);
}

test('an approved photo turns green on every open map of its route, and an approved name takes the old one’s place', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const [admin, sender, walker] = [await group.person(), await group.person(), await group.person()];
        stack.grantAdmin(admin.username);
        const route = await submit(sender.page, 'Synthetic ridge');
        const version = await stack.sql(`SELECT latest_version FROM contributed_routes WHERE id='${route}'`);
        await admin.page.goto('/admin/turforslag');
        const decide = async (path: string, data: object) => {
            const answer = await admin.page.request.post('/admin/reviews/' + path, {
                headers: { 'X-XSRF-TOKEN': await xsrf(admin.page) },
                data,
            });
            expect(answer.status()).toBe(200);
        };
        await decide('routes', { ids: [Number(version)], action: 'approve_selected' });
        const photo = await stack.sql(
            `INSERT INTO route_photos(owner_id,kind,target,subject,edition,image,thumbnail,lon,lat,method,review)
             VALUES (${sender.id},'route','community','${route}',${version},'a','b',10.001,60.002,'manual','pending')
             RETURNING id`,
        );
        // One who has nothing to do with the photo sees it come. The sender's is there, in review.
        const [own, other] = [sender.page, walker.page];
        const events = [observe(own), observe(other)];
        for (const [i, page] of [own, other].entries()) {
            await page.goto('/kart?r=' + route);
            await expect(page.getByTestId('route-preview')).toBeVisible();
            // The account's own channel, and the route's.
            await expect.poll(events[i]!.joined, JOINING).toBe(2);
        }
        const waiting = own.locator('.route-photo-marker.awaiting-review');
        await expect(waiting).toBeVisible({ timeout: 15_000 });
        await expect(other.locator('.route-photo-marker')).toHaveCount(0);
        const seen = await approvals(own);
        await decide('photos', { id: photo, action: 'approve' });
        await expect(other.locator('.route-photo-marker')).toBeVisible();
        await expect.poll(seen).toContain('route-photo-marker just-approved');
        await expect(own.locator('.route-photo-marker')).toHaveClass('route-photo-marker');
        await expect(own.getByTestId('photo-carousel').locator('.photo-status')).toHaveCount(0);

        // A new version, sent in by somebody else, is shown without a press.
        const edit = await (await other.request.get(`/account/contributed-routes/${route}/edit`)).json();
        await stack.sql(
            `WITH next AS (
                INSERT INTO contributed_route_versions(route_id,revision,snapshot,title,folded,activity,geom,preview,
                    follow_line,locale,terms,submitted_by,base_revision)
                SELECT route_id,revision+1,snapshot || jsonb_build_object('title','Synthetic summit','places',
                        snapshot->'places' || '[{"kind":"bench","name":"Test bench","note":"A view","lat":60.003,"lon":10.004}]'::jsonb),
                    'Synthetic summit',
                    'synthetic summit',activity,geom,preview,follow_line,locale,terms,${walker.id},revision
                  FROM contributed_route_versions WHERE id=${edit.version_id} RETURNING id)
             UPDATE contributed_routes SET latest_version=(SELECT id FROM next) WHERE id='${route}'`,
        );
        const next = await stack.sql(`SELECT latest_version FROM contributed_routes WHERE id='${route}'`);
        // Its place waits on the map of the one who sent it and of an administrator, and opens like any other.
        const bench = (page: Page) =>
            page.getByRole('button', { name: 'Test bench', exact: true }).and(page.getByTestId('route-place-pin'));
        for (const { sockets } of events) expect(sockets).toHaveLength(1);
        const [mine, reviewer] = [other, admin.page];
        for (const page of [mine, reviewer]) {
            await page.goto('/kart?r=' + route);
            await expect(bench(page)).toHaveClass(/awaiting-review/, { timeout: 15_000 });
        }
        await expect(own.getByTestId('route-place-pin').first()).toBeVisible();
        await expect(bench(own)).toHaveCount(0);
        await bench(mine).hover();
        // Over the weather and all else that stands on the map.
        expect(await mine.getByTestId('route-place-tooltip').evaluate((tip) => tip.matches(':popover-open'))).toBe(
            true,
        );
        await bench(mine).click();
        const dialog = mine.getByTestId('route-place-dialog');
        await expect(dialog.getByRole('status')).toHaveText(nb['photos.pending']);
        await expect.poll(events[1]!.joined, JOINING).toBe(4);
        const turned = await approvals(mine);
        await decide('routes', { ids: [Number(next)], action: 'approve_selected' });
        await expect
            .poll(turned)
            .toEqual(expect.arrayContaining(['route-suggested approved', 'route-place-pin just-approved']));
        await expect(dialog.getByRole('status')).toBeEmpty();
        await expect(dialog).toBeVisible();
        await expect(bench(mine)).not.toHaveClass(/approv/);
        for (const page of [own, other]) await expect(bench(page)).toBeVisible();
        for (const page of [own, other]) {
            await expect(page.getByTestId('route-preview-title')).toHaveText('Synthetic summit');
        }
    });
});

test('a new route in review is on the map of its sender and of an administrator, and turns public where it is open', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const [admin, sender, walker] = [await group.person(), await group.person(), await group.person()];
        stack.grantAdmin(admin.username);
        const route = await submit(sender.page, 'Synthetic ridge');
        const events = observe(sender.page);
        for (const { page } of [admin, sender, walker]) {
            await page.goto('/kart#14/60.001/10.001');
            await liveMapReady(page);
            await openFinder(page);
        }
        const row = (page: Page) => page.getByTestId('route-row-' + route);
        for (const { page } of [admin, sender]) {
            await expect(row(page).locator('.route-source')).toHaveText(nb['photos.pending']);
        }
        await expect(walker.page.getByTestId('route-line')).not.toHaveText('');
        await expect(row(walker.page)).toHaveCount(0);
        await row(sender.page).click();
        const review = sender.page.getByTestId('route-preview-review');
        await expect(review).toHaveText(nb['photos.pending']);
        await expect(sender.page.getByTestId('route-place-pin')).toHaveCount(1);
        await expect(sender.page.getByTestId('route-follow')).toHaveCount(0);
        // The account's own channel, and the route's.
        await expect.poll(events.joined, JOINING).toBe(2);
        const turned = await approvals(sender.page);
        await expect(sender.page.getByTestId('route-decision')).toHaveCount(0);
        await row(admin.page).click();
        await expect(admin.page.getByTestId('route-in-queue')).toHaveAttribute(
            'href',
            '/admin/turforslag?route=' + route,
        );
        // The link leads straight to the route in the queue, with nothing more to press.
        const again = await browser.newContext({ storageState: await admin.page.context().storageState() });
        const queue = await again.newPage();
        await queue.goto(new URL('/admin/turforslag?route=' + route, admin.page.url()).href);
        await expect(queue.getByRole('dialog')).toContainText('Synthetic ridge');
        await again.close();
        await admin.page.getByTestId('route-approve').click();
        await expect(admin.page.getByTestId('route-follow')).toBeVisible();
        await expect.poll(turned).toContain('route-suggested approved');
        await expect(sender.page.getByTestId('route-follow')).toBeVisible();
        await expect(review).toHaveCount(0);
        // Back in the list it is one of the public ones, once.
        await sender.page.keyboard.press('Escape');
        await expect(row(sender.page).locator('.route-source')).toHaveText(nb['routes.community.walkers']);
    });
});

test('Profile and Friends update an incoming request in two open tabs without a refresh', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const friends = recipient.page;
        const listEvents = observe(friends);
        await friends.goto('/venner');
        await expect.poll(listEvents.joined, JOINING).toBe(1);
        const opened = friends.waitForEvent('popup');
        await friends.evaluate(() => {
            window.open('about:blank');
        });
        const profile = await opened;
        const badgeEvents = observe(profile);
        await profile.setViewportSize({ width: 375, height: 667 });
        await profile.goto('/profil');
        await expect.poll(badgeEvents.joined, JOINING).toBe(1);
        const badge = profile.getByTestId('profile-friends-badge');
        const incoming = friends.getByTestId('friends-requests-in');
        await expect(badge).toHaveCount(0);
        await expect(incoming).toHaveCount(0);

        await request(sender, recipient);
        await expect(incoming).toContainText(sender.username);
        await expect(badge).toHaveText('1');
        await expect(badge).toBeVisible();
        expect(listEvents.changes()).toHaveLength(1);
        expect(badgeEvents.changes()).toHaveLength(1);
        await expect(friends.getByTestId('friends-activity')).toHaveCount(0);
        expect(listEvents.paths).not.toContain('/account/activity');

        // An outstanding request must also count on a fresh visit, before any new change arrives.
        await profile.reload();
        await expect.poll(badgeEvents.joined, JOINING).toBe(2);
        await expect(badge).toHaveText('1');
        await incoming.locator('[data-testid^="friend-accept-"]').click();
        await expect(friends.getByTestId('friends-list')).toContainText(sender.username);
        await expect(incoming).toHaveCount(0);
        await expect(badge).toHaveCount(0);
    });
});

test('new requests animate the Friends badge and toast without moving focus or replaying on reload', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const recipient = await group.person();
        const senders = [await group.person(), await group.person()];
        const { page } = recipient;
        const events = observe(page);
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/en/kart');
        await page.addStyleTag({ content: 'html { font-size: 200% }' });
        await expect.poll(events.joined, JOINING).toBe(1);
        const button = page.getByTestId('map-friends');
        const badge = page.getByTestId('map-friends-badge');
        const toasts = page.getByTestId('friend-request-toast');
        await button.focus();
        // Observe the actual transitions from before the response, even on a busy renderer.
        const motion = await page.evaluateHandle(() => {
            const started = { badges: 0, fromRight: 0, glided: false, exits: [] as string[] };
            document.addEventListener('transitionrun', (event) => {
                const part = event.target as HTMLElement;
                if (part.dataset.testid === 'map-friends-badge' && event.propertyName === 'scale') started.badges++;
                if (part.dataset.testid !== 'friend-request-toast') return;
                if (part.inert) started.exits.push(event.propertyName);
                else if (event.propertyName === 'translate') {
                    if (part.getBoundingClientRect().right > innerWidth - 12) started.fromRight++;
                    if (part.nextElementSibling?.getAnimations().some((animation) => animation.id === 'glide'))
                        started.glided = true;
                }
            });
            return started;
        });
        const arrivals: string[] = [];
        for (const [index, sender] of senders.entries()) {
            await request(sender, recipient);
            await expect(badge).toHaveText(String(index + 1));
            await expect(toasts).toHaveText(Array<string>(index + 1).fill('New friend request'));
            arrivals.unshift((await toasts.first().getAttribute('data-row'))!);
            await expect.poll(() => motion.jsonValue()).toMatchObject({ badges: index + 1, fromRight: index + 1 });
            await expect(button).toBeFocused();
        }
        expect(new Set(arrivals).size).toBe(2);
        expect((await motion.jsonValue()).glided).toBe(true);
        for (const colorScheme of ['dark', 'light'] as const) {
            if (colorScheme === 'light') await page.setViewportSize({ width: 1280, height: 800 });
            await page.emulateMedia({ colorScheme });
            await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
            await expect
                .poll(() =>
                    toasts.evaluateAll(([newest, older]) => {
                        if (!newest || !older) return null;
                        const header = document.querySelector('.map-header')!;
                        const first = newest.getBoundingClientRect();
                        const second = older.getBoundingClientRect();
                        return {
                            order: [newest, older].map((row) => row.getAttribute('data-row')),
                            themed: [newest, older].every(
                                (row) =>
                                    getComputedStyle(row).backgroundColor === getComputedStyle(header).backgroundColor,
                            ),
                            below: first.top - header.getBoundingClientRect().bottom,
                            right: [first, second].map((box) => innerWidth - box.right),
                            apart: second.top > first.bottom && second.bottom <= innerHeight,
                        };
                    }),
                )
                .toEqual({ order: arrivals, themed: true, below: 12, right: [66, 66], apart: true });
        }
        // The toolbar shares this corner in landscape too.
        await page.setViewportSize({ width: 740, height: 360 });
        const tools = (await page.getByTestId('map-tools').boundingBox())!;
        const lower = (await toasts.last().boundingBox())!;
        expect(lower.x + lower.width).toBeLessThan(tools.x);
        await toasts.last().focus();
        await expect(toasts.last()).toBeFocused();
        await expect(toasts).toHaveCount(0, { timeout: 7500 });
        await expect(button).toBeFocused();
        expect((await motion.jsonValue()).exits).toEqual(['opacity', 'opacity']);
        await page.reload();
        await expect(badge).toHaveText('2');
        await expect(toasts).toHaveCount(0);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.addStyleTag({ content: 'html { font-size: 200% }' });
        expect(await untidy(page, '.map-header')).toEqual([]);
        expect(events.paths).not.toContain('/account/friends');
    });
});

test('pressing a request toast opens the incoming list and leaves the decision to the recipient', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const recipient = await group.person();
        const { page } = recipient;
        const events = observe(page);
        await page.setViewportSize({ width: 390, height: 568 });
        await page.goto('/en/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        const toast = page.getByTestId('friend-request-toast');
        const panel = page.getByTestId('map-friends-panel');
        const incoming = panel.getByTestId('friends-requests-in');
        const badge = page.getByTestId('map-friends-badge');
        for (const byKeyboard of [false, true]) {
            const sender = await group.person();
            await request(sender, recipient);
            await expect(toast).toBeVisible();
            await expect(toast).toHaveRole('button');
            await expect(toast).toHaveAttribute('aria-haspopup', 'dialog');
            if (byKeyboard) await toast.press('Enter');
            else await toast.click();
            await expect(toast).toHaveCount(0);
            await expect(incoming.getByRole('heading')).toBeFocused();
            await expect(incoming.getByRole('heading')).toBeInViewport();
            const accept = incoming
                .locator('li')
                .filter({ hasText: sender.username })
                .getByRole('button', { name: /^Accept/ });
            await expect(accept).toBeEnabled();
            await expect(badge).toHaveText(byKeyboard ? '2' : '1');
            if (byKeyboard) {
                await accept.click();
                await expect(panel.getByTestId('friends-list')).toContainText(sender.username);
                await expect(badge).toHaveText('1');
            }
            await page.keyboard.press('Escape');
            await expect(panel).toBeHidden();
            await expect(page.getByTestId('map-friends')).toBeFocused();
        }
    });
});

type Person = Awaited<ReturnType<ReturnType<typeof people>['person']>>;

async function request(sender: Person, recipient: Person) {
    const { page } = sender;
    const response = await page.request.post('/account/friends', {
        headers: { 'X-XSRF-TOKEN': await xsrf(page) },
        data: { username: recipient.username },
    });
    expect(response.status()).toBe(201);
}

/** A subscriber that never cooperates with client teardown. Keep the connection alive on /profil/rediger. */
async function hold(page: Page) {
    const events = observe(page);
    const connection = await page.evaluateHandle(async () => {
        const { channel } = await (await fetch('/account/updates')).json();
        const socket = new WebSocket(new URL('/updates', location.href));
        socket.onmessage = async ({ data }) => {
            const frame = JSON.parse(data);
            if (frame.event === 'pusher:connection_established') {
                const { socket_id } = JSON.parse(frame.data);
                const grant = await fetch('/account/updates/auth', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ socket_id, channel_name: channel }),
                });
                const { auth } = await grant.json();
                socket.send(JSON.stringify({ event: 'pusher:subscribe', data: { channel, auth } }));
            }
        };
        return { socket, channel };
    });
    await expect.poll(events.joined, JOINING).toBe(1);
    await connection.evaluate(({ socket, channel }) =>
        socket.send(JSON.stringify({ event: 'client-changed', channel, data: {} })),
    );
    await expect
        .poll(() =>
            events.frames.some((frame) => frame.event === 'pusher:error' && JSON.parse(frame.data).code === 4301),
        )
        .toBe(true);
    return {
        events,
        channel: await connection.evaluate(({ channel }) => channel),
        open: () => connection.evaluate(({ socket }) => socket.readyState === WebSocket.OPEN),
    };
}

async function isolated(
    browser: Browser,
    run: (stack: Stack, group: ReturnType<typeof people>, broker: ChildProcess) => Promise<void>,
    mailPort?: string,
) {
    test.skip(Boolean(process.env.TURLINK_URL), 'Only disposable listeners can run fault tests.');
    const missing = databaseMissing();
    test.skip(!!missing, missing ?? '');
    const stack = await fixture(mailPort);
    const group = people(browser, stack.origin);
    // The accounts are deleted through the server, which a test that failed may have left unable to answer: the wait
    // is bounded, so that the processes and the database are still removed.
    const closeGroup = own(() => within(15_000, group.close()));
    try {
        const broker = stack.reverb();
        await expect
            .poll(() =>
                fetch(stack.origin + '/up').then(
                    (res) => res.status,
                    () => 0,
                ),
            )
            .toBe(200);
        await expect
            .poll(() => handshake(new URL(stack.origin).port, new URL(stack.origin).host, stack.origin).catch(() => 0))
            .toBe(101);
        await run(stack, group, broker);
    } finally {
        try {
            await closeGroup();
        } finally {
            await stack.close();
        }
    }
}

test('queued work survives a worker outage and skips still-open revoked subscribers', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const sender = await group.person();
        const revoked = [];
        for (const reason of ['logout', 'expiry', 'deletion']) {
            const recipient = await group.person();
            revoked.push(await hold(recipient.page));
            await request(sender, recipient);
            if (reason === 'logout') {
                const response = await recipient.page.request.post('/logout', {
                    headers: { 'X-XSRF-TOKEN': await xsrf(recipient.page) },
                    maxRedirects: 0,
                });
                expect(response.status()).toBe(302);
            } else if (reason === 'expiry') {
                expect(
                    await stack.sql(
                        `UPDATE sessions SET last_activity = now() - interval '3 hours' WHERE user_id = ${recipient.id} RETURNING 1`,
                    ),
                ).toBe('1');
            } else {
                await recipient.remove();
            }
        }
        const current = await group.person();
        const active = await hold(current.page);
        await request(sender, current);
        const pending = () => stack.sql("SELECT count(*) FROM jobs WHERE queue = 'updates'");
        expect(await pending()).toBe('4');
        expect(active.events.changes()).toHaveLength(0);
        stack.worker();
        await expect.poll(pending).toBe('0');
        await expect.poll(() => active.events.changes().length).toBe(1);
        for (const receiver of revoked) {
            expect(await receiver.open()).toBe(true);
            expect(receiver.events.changes()).toHaveLength(0);
        }
    });
});

test('subscribe race, visibility, manual refresh during broker loss and reconnect all recover authorized rows', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group, broker) => {
        stack.worker();
        const first = await group.person();
        const second = await group.person();
        const third = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        await page.route(
            '**/account/updates/auth',
            async (route) => {
                const response = await route.fetch();
                await gate;
                await route.fulfill({ response });
            },
            { times: 1 },
        );
        await page.goto('/venner');
        await expect.poll(() => events.paths).toContain('/account/updates/auth');
        await request(first, recipient);
        await expect.poll(() => stack.sql("SELECT count(*) FROM jobs WHERE queue = 'updates'")).toBe('0');
        expect(events.changes()).toHaveLength(0);
        release();
        const rows = page.getByTestId('friends-requests-in');
        await expect(rows).toContainText(first.username);
        await expect.poll(events.joined, JOINING).toBe(1);
        await stop(broker);
        await request(second, recipient);
        await page.getByTestId('friends-refresh').click();
        await expect(rows).toContainText(second.username);
        await request(third, recipient);
        await expect(rows).not.toContainText(third.username);
        stack.reverb();
        await expect.poll(events.joined, { timeout: 12000 }).toBeGreaterThan(1);
        await expect(rows).toContainText(third.username);
        const reads = () => events.paths.filter((path) => path === '/account/friends').length;
        const before = reads();
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await expect.poll(reads).toBeGreaterThan(before);
    });
});

/** Browsers set Origin themselves. A raw handshake can also prove refusal before upgrade for duplicate headers. */
async function handshake(port: string, host: string, ...origins: string[]) {
    const socket = createConnection(Number(port), '127.0.0.1');
    try {
        await once(socket, 'connect');
        socket.write(
            [
                'GET /updates HTTP/1.1',
                'Host: ' + host,
                'Connection: Upgrade',
                'Upgrade: websocket',
                'Sec-WebSocket-Version: 13',
                'Sec-WebSocket-Key: ' + randomBytes(16).toString('base64'),
                ...origins.map((origin) => 'Origin: ' + origin),
                '',
                '',
            ].join('\r\n'),
        );
        const [data] = await once(socket, 'data');
        return Number(String(data).split(' ')[1]);
    } finally {
        socket.destroy();
    }
}

test('exact origin before upgrade, guest silence, no public publisher or forged subscription', async ({ browser }) => {
    await isolated(browser, async ({ origin }, group) => {
        const { host, port } = new URL(origin);
        const ipv4 = '127.0.0.1:' + port;
        for (const headers of [
            [],
            ['null'],
            [origin, origin],
            ['https://' + host],
            ['http://' + ipv4],
            ['http://localhost:1'],
            ['http://wrong.invalid:' + port],
        ]) {
            expect(await handshake(port, host, ...headers)).toBe(403);
        }
        for (const forged of ['localhost:1', '127.0.0.1:1']) {
            expect(await handshake(port, forged, 'http://' + forged)).toBe(403);
        }
        expect(await handshake(port, ipv4, origin)).toBe(403);
        expect(await handshake(port, ipv4, 'http://' + ipv4)).toBe(101);
        const page = await browser.newPage({ baseURL: origin });
        try {
            const guest = observe(page);
            await page.goto('/kart');
            await expect(page.getByTestId('map-record')).toBeVisible();
            expect(guest.sockets).toHaveLength(0);
            expect(guest.paths).not.toContain('/account/updates');
            const owner = await group.person();
            const channel = (await (await owner.page.request.get('/account/updates')).json()).channel;
            const result = await page.evaluate(
                (channel) =>
                    new Promise<string[]>((done) => {
                        const socket = new WebSocket(new URL('/updates', location.href));
                        const events: string[] = [];
                        socket.onmessage = ({ data }) => {
                            const frame = JSON.parse(data);
                            events.push(frame.event);
                            if (events.length === 1) {
                                socket.send(
                                    JSON.stringify({
                                        event: 'pusher:subscribe',
                                        data: { channel, auth: 'wrong:grant' },
                                    }),
                                );
                            } else {
                                socket.close();
                                done(events);
                            }
                        };
                    }),
                channel,
            );
            expect(result).toEqual(['pusher:connection_established', 'pusher:error']);
            expect(
                (
                    await page.request.post('/apps/test/events', { headers: { 'Sec-Fetch-Site': 'same-origin' } })
                ).status(),
            ).toBe(404);
        } finally {
            await page.close();
        }
    });
});

test('a deferred database refusal never reaches a real subscriber before or after rollback', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const viewer = await group.person();
        const receiver = await hold(viewer.page);
        await stack.sql(`
            CREATE FUNCTION refuse_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                PERFORM pg_sleep(2);
                RAISE EXCEPTION 'synthetic deferred refusal';
            END $$;
            CREATE CONSTRAINT TRIGGER refuse AFTER INSERT ON friendships DEFERRABLE INITIALLY DEFERRED
            FOR EACH ROW EXECUTE FUNCTION refuse_at_commit();
        `);
        const pending = sender.page.request.post('/account/friends', {
            headers: { 'X-XSRF-TOKEN': await xsrf(sender.page) },
            data: { username: viewer.username },
        });
        await expect
            .poll(() =>
                stack.sql(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'",
                ),
            )
            .toBe('1');
        expect(receiver.events.changes()).toHaveLength(0);
        const failed = await pending;
        expect(failed.status()).toBe(500);
        expect(failed.headers()['x-update-scope']).toMatch(/^[a-f0-9]{24}$/);
        expect(
            await stack.sql(
                "SELECT (SELECT count(*) FROM friendships) + (SELECT count(*) FROM jobs WHERE queue='updates') + (SELECT count(*) FROM social_activity) + (SELECT count(*) FROM update_outbox)",
            ),
        ).toBe('0');
        await stack.sql('DROP TRIGGER refuse ON friendships');
        await request(sender, viewer);
        await expect.poll(() => receiver.events.changes().length).toBe(1);
    });
});

test('an invalidation during panel opening survives the older read and preserves the draft and focus', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const viewer = await group.person();
        const sender = await group.person();
        const page = viewer.page;
        const events = observe(page);
        await page.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        let release!: () => void;
        let captured!: () => void;
        const waiting = new Promise<void>((done) => (release = done));
        const ready = new Promise<void>((done) => (captured = done));
        await page.route(
            '**/account/friends',
            async (route) => {
                const response = await route.fetch();
                captured();
                await waiting;
                await route.fulfill({ response });
            },
            { times: 1 },
        );
        await page.getByTestId('map-friends').click();
        await ready;
        await page.getByTestId('friend-add-toggle').click();
        const field = page.getByTestId('friends-add-field');
        await field.fill('private_draft');
        await request(sender, viewer);
        await expect.poll(() => events.changes().length).toBe(1);
        release();
        await expect(page.getByTestId('friends-requests-in')).toContainText(sender.username);
        await expect(field).toHaveValue('private_draft');
        await expect(field).toBeFocused();
        expect(events.sockets).toHaveLength(1);
    });
});

test('a remembered login after expiry renews the private scope and receives the next request', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        await page.goto('/venner');
        await expect.poll(events.joined, JOINING).toBe(1);
        await expect.poll(() => events.paths).toContain('/account/friends');
        await page.waitForLoadState('networkidle');
        expect(
            await stack.sql(
                `UPDATE sessions SET last_activity = now() - interval '3 hours' WHERE user_id = ${recipient.id} RETURNING 1`,
            ),
        ).toBe('1');
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await expect.poll(events.joined, JOINING).toBe(2);
        const scopes = events.frames
            .filter((frame) => frame.event === 'pusher_internal:subscription_succeeded')
            .map((frame) => frame.channel);
        expect(scopes[0]).not.toBe(scopes[1]);
        await request(sender, recipient);
        await expect(page.getByTestId('friends-requests-in')).toContainText(sender.username);
        expect(events.changes()).toEqual([{ event: 'changed', data: '{}', channel: scopes[1] }]);
    });
});

for (const loss of ['logout', 'lease'])
    test(loss + ' while a previous session is publishing stops the next send', async ({ browser }) => {
        await isolated(browser, async (stack, group) => {
            const sender = await group.person();
            const recipient = await group.person();
            const pages = [recipient.page, await recipient.anotherSession()];
            const held = await Promise.all(pages.map(hold));
            // Only the worker goes through this test relay. Stop the first real publish before its HTTP response.
            let release!: () => void;
            const gate = new Promise<void>((resolve) => (release = resolve));
            const targets: string[] = [];
            const relay = httpServer(async (req, reply) => {
                try {
                    let body = '';
                    for await (const chunk of req) body += chunk;
                    // The separate wake-up for the actor can also go through this relay.
                    for (const channel of JSON.parse(body).channels) {
                        if (held.some((session) => session.channel === channel)) targets.push(channel);
                    }
                    await gate;
                    const published = await fetch('http://127.0.0.1:' + stack.broker + req.url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body,
                        redirect: 'error',
                    });
                    reply.writeHead(published.status).end(await published.text());
                } catch {
                    reply.writeHead(503).end();
                }
            }).listen(0, '127.0.0.1');
            try {
                await once(relay, 'listening');
                const address = relay.address();
                if (!address || typeof address === 'string') throw new Error('No relay port');
                await request(sender, recipient);
                stack.worker(String(address.port));
                await expect.poll(() => targets.length).toBe(1);
                const first = held.findIndex((item) => item.channel === targets[0]);
                expect(first).toBeGreaterThanOrEqual(0);
                if (loss === 'lease') {
                    const replacement = randomUUID();
                    expect(
                        await stack.sql(
                            `UPDATE update_outbox SET lease='${replacement}' WHERE lease IS NOT NULL AND ${recipient.id}=ANY(recipients) RETURNING 1`,
                        ),
                    ).toBe('1');
                    release();
                    await expect.poll(() => held[first]!.events.changes().length).toBe(1);
                    await expect.poll(() => stack.sql("SELECT count(*) FROM jobs WHERE queue = 'updates'")).toBe('0');
                    expect(await stack.sql(`SELECT count(*) FROM update_outbox WHERE lease='${replacement}'`)).toBe(
                        '1',
                    );
                    expect(targets).toHaveLength(1);
                    return;
                }
                const other = pages[1 - first]!;
                const response = await other.request.post('/logout', {
                    headers: { 'X-XSRF-TOKEN': await xsrf(other) },
                    maxRedirects: 0,
                });
                expect(response.status()).toBe(302);
                release();
                await expect.poll(() => stack.sql("SELECT count(*) FROM jobs WHERE queue = 'updates'")).toBe('0');
                await expect.poll(() => held[first]!.events.changes().length).toBe(1);
                expect(await held[1 - first]!.open()).toBe(true);
                expect(held[1 - first]!.events.changes()).toHaveLength(0);
                expect(targets).toHaveLength(1);
            } finally {
                release();
                relay.close();
                relay.closeAllConnections();
            }
        });
    });

test('an unavailable queue still returns a committed request to its sender', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const sender = await group.person();
        const recipient = await group.person();
        const receiver = await hold(recipient.page);
        await stack.sql('ALTER TABLE jobs RENAME TO unavailable_jobs');
        try {
            await request(sender, recipient);
            const answer = await recipient.page.request.get('/account/friends');
            expect((await answer.json()).friendships).toHaveLength(1);
        } finally {
            await stack.sql('ALTER TABLE unavailable_jobs RENAME TO jobs');
        }
        stack.worker();
        await expect.poll(() => receiver.events.changes().length).toBe(1);
        await expect.poll(() => stack.sql('SELECT count(*) FROM update_outbox')).toBe('0');
    });
});

test('a transient passive list failure retries the hint without a second request', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        await page.goto('/venner');
        await expect.poll(events.joined, JOINING).toBe(1);
        await expect.poll(() => events.paths).toContain('/account/friends');
        let failures = 0;
        await page.route(
            '**/account/friends',
            async (route) => {
                failures++;
                await route.fulfill({ status: 503, body: '' });
            },
            { times: 1 },
        );
        await request(sender, recipient);
        await expect(page.getByTestId('friends-requests-in')).toContainText(sender.username);
        expect(failures).toBe(1);
        expect(events.changes()).toHaveLength(1);
    });
});

test('a visible map recovers the socket after ordinary HTTP renews its session', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        await page.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        await page.waitForLoadState('networkidle');
        expect(
            await stack.sql(
                `UPDATE sessions SET last_activity = now() - interval '3 hours' WHERE user_id = ${recipient.id} RETURNING 1`,
            ),
        ).toBe('1');
        await page.getByTestId('map-friends').click();
        await expect(page.getByTestId('friend-add-toggle')).toBeVisible();
        // Requests sent side by side each renew the session, and the socket follows every one of them. It is back when
        // nothing is under way and the newest socket has joined on the session the browser kept.
        const current = async () => (await (await page.request.get('/account/updates')).json()).channel;
        await expect
            .poll(async () => events.joined() > 1 && !events.waiting() && events.channel() === (await current()), {
                ...JOINING,
                message: 'joined on the session that was kept',
            })
            .toBe(true);
        await request(sender, recipient);
        // Those joins may have used up the page's allowance of automatic reads, and the next one waits for its turn.
        await expect(page.getByTestId('friends-requests-in')).toContainText(sender.username, JOINING);
        await expect.poll(() => events.changes().length).toBe(1);
    });
});

test('a restored map binds the replacement generation for the same owner', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        await page.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        await page.evaluate(() => {
            window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
            const key = 'turlink-account-generation';
            localStorage.setItem(key, String(Number(localStorage.getItem(key)) + 1));
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        });
        await expect.poll(events.joined, JOINING).toBe(2);
        await request(sender, recipient);
        await expect(page.getByTestId('map-friends-badge')).toHaveText('1');
        expect(events.changes()).toHaveLength(1);
    });
});

test('the built map retries an interrupted lazy socket import and receives the next request', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        let interrupted = 0;
        await page.route(
            /\/build\/assets\/updates-[^/]+\.js$/,
            async (route) => {
                interrupted++;
                await route.abort('failed');
            },
            { times: 1 },
        );
        await page.goto('/kart');
        await expect.poll(() => interrupted).toBe(1);
        await expect.poll(events.joined, JOINING).toBe(1);
        await request(sender, recipient);
        await expect(page.getByTestId('map-friends-badge')).toHaveText('1');
    });
});

async function sensor(owner: Page) {
    const device = owner.context();
    await device.grantPermissions(['geolocation']);
    // setGeolocation replaces the provider and reports an interruption between readings on some browser builds.
    // Supply a continuous sensor stream. All recorder, storage, upload and permission code runs unmodified.
    await owner.addInitScript(() => {
        const watchers = new Map<number, PositionCallback>();
        // A stationary device can answer a fresh location request without firing another watch event.
        navigator.geolocation.getCurrentPosition = (callback) => {
            window.addEventListener(
                'test-current-fix',
                (event) =>
                    callback({ timestamp: Date.now(), coords: (event as CustomEvent).detail } as GeolocationPosition),
                { once: true },
            );
        };
        let next = 0;
        navigator.geolocation.watchPosition = (callback) => {
            watchers.set(++next, callback);
            return next;
        };
        navigator.geolocation.clearWatch = (key) => {
            watchers.delete(key);
        };
        window.addEventListener('test-fix', (event) => {
            const coords = (event as CustomEvent).detail;
            for (const deliver of watchers.values()) deliver({ timestamp: Date.now(), coords } as GeolocationPosition);
        });
    });
    const fix = (offset: number, current = false) =>
        owner.evaluate(
            ({ current, ...detail }) =>
                window.dispatchEvent(new CustomEvent(current ? 'test-current-fix' : 'test-fix', { detail })),
            {
                current,
                latitude: START.lat + offset,
                longitude: START.lon,
                accuracy: 8,
                altitude: null,
                altitudeAccuracy: null,
                speed: null,
                heading: null,
            },
        );
    await owner.evaluate(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
    return fix;
}

// Only confirmed map friends have a disclosure. Each control must belong to the intended row.
async function openFriendActions(page: Page, username: string) {
    const row = page
        .getByTestId('friends-list')
        .locator('[data-friendship]')
        .filter({ hasText: '@' + username });
    const more = row.locator('[data-testid^="friend-more-"]');
    const remove = row.locator('[data-testid^="friend-remove-"]');
    const hide = row.getByTestId('live-hide');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await expect(remove).toBeHidden();
    await expect(hide).toBeHidden();
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(remove).toBeVisible();
    return { more, remove, hide };
}

test('an unavailable live overlay module cannot disable ordinary friendship notifications', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const view = recipient.page;
        let missing = 0;
        const chunk = /\/build\/assets\/live-friends-[^/]+\.js$/;
        await view.route(chunk, async (route) => {
            missing++;
            await route.abort('failed');
        });
        const fix = await sensor(view);
        const events = observe(view);
        await view.goto('/kart');
        await expect.poll(() => missing).toBeGreaterThan(0);
        await expect.poll(events.joined, JOINING).toBe(1);
        await request(sender, recipient);
        await expect(view.getByTestId('map-friends-badge')).toHaveText('1');
        await view.getByTestId('map-friends').click();
        const idleRetry = view.getByTestId('map-live-retry');
        await expect(idleRetry).toBeVisible({ timeout: 10000 });
        await view.locator('[data-testid^="friend-accept-"]').click();
        await openFriendActions(view, sender.username);
        await idleRetry.press('Enter');
        await expect(view.getByTestId('friend-add-toggle')).toBeFocused();
        await expect.poll(() => missing, { timeout: 10000 }).toBeGreaterThanOrEqual(6);
        await view.keyboard.press('Escape');
        await view.getByTestId('map-record').click();
        await view.getByTestId('map-zone-offer-skip').click();
        const retry = view.getByTestId('map-live-model-retry');
        await expect(retry).toBeVisible({ timeout: 10000 });
        await view.unroute(chunk);
        await retry.press('Enter');
        await expect(view.getByTestId('map-live-share')).toBeFocused({ timeout: 10000 });

        // Recover a real publication while its optional model and the two withdrawal
        // routes are unavailable. All other account and browser storage paths stay real.
        await expect(view.getByTestId('map-numbers')).toBeVisible();
        await fix(0);
        await view.waitForTimeout(2250);
        await fix(0.00015);
        await expect.poll(() => stack.sql('SELECT count(*) FROM trip_points'), { timeout: 25000 }).toBe('2');
        await view.getByTestId('map-live-share').click();
        await view.locator('[data-testid^="live-recipient-"]').check({ timeout: 10000 });
        await expect(view.getByTestId('live-all')).toHaveCount(0);
        await view.getByTestId('live-confirm').click();
        await expect.poll(() => stack.sql('SELECT count(*) FROM live_grants')).toBe('1');
        await expect(view.getByTestId('live-audience')).toContainText('Deles senest til');
        await view.keyboard.press('Escape');
        await view.route(chunk, (route) => route.abort('failed'));
        await view.route('**/account/trips/**', (route) =>
            route.request().method() === 'DELETE' ? route.abort('failed') : route.continue(),
        );
        await view.addInitScript(() => {
            const save = Object.getOwnPropertyDescriptor(Storage.prototype, 'setItem')!.value;
            Storage.prototype.setItem = function (key, value) {
                if (key.startsWith('turlink-stop-notices-')) throw new DOMException('Full', 'QuotaExceededError');
                save.call(this, key, value);
            };
        });
        await view.setViewportSize({ width: 320, height: 530 });
        await view.reload();
        await expect(retry).toBeVisible({ timeout: 10000 });
        const stop = view.getByTestId('map-live-stop');
        await expect(stop).toBeVisible({ timeout: 10000 });
        const reachable = async () => {
            for (const button of [stop, retry]) {
                const covered = await button.evaluate((target) => {
                    const box = target.getBoundingClientRect();
                    const samples = [0.1, 0.5, 0.9];
                    return samples.flatMap((x) =>
                        samples.flatMap((y) => {
                            const top = document.elementFromPoint(box.x + box.width * x, box.y + box.height * y);
                            return target.contains(top)
                                ? []
                                : [top?.closest('button')?.dataset.testid ?? top?.className];
                        }),
                    );
                });
                expect(covered).toEqual([]);
            }
        };
        await reachable();
        await stop.click({ timeout: 10000 });
        const warning = view.getByTestId('map-live-controls').locator('p.map-note');
        await expect(warning).toHaveText('Venter på bekreftelse på stopp');
        for (const theme of ['dark', 'light']) {
            await view.evaluate((value) => {
                document.documentElement.dataset.theme = value;
            }, theme);
            await expect(warning).toBeInViewport({ ratio: 1 });
            await expect(stop).toBeInViewport({ ratio: 1 });
            await reachable();
            const contrast = await warning.evaluate((element) => {
                const css = getComputedStyle(element);
                function luminance(value: string) {
                    const [red, green, blue] = value
                        .match(/\d+/g)!
                        .map((x) => Number(x) / 255)
                        .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
                    return red! * 0.2126 + green! * 0.7152 + blue! * 0.0722;
                }
                if (!css.backgroundColor.startsWith('rgb(')) return 0;
                const foreground = luminance(css.color);
                const background = luminance(css.backgroundColor);
                return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
            });
            expect(contrast).toBeGreaterThanOrEqual(4.5);
        }
        await view.getByTestId('map-finish').click();
        await view.getByTestId('map-finish-discard').click();
        await view.getByTestId('map-discard-confirm').click();
        await expect(view.getByTestId('live-withdrawing')).toBeVisible();
        await view.reload();
        await expect(view.getByTestId('live-withdrawing')).toBeVisible({ timeout: 10000 });
    });
});

test('unavailable live controls leave ordinary map friendship actions usable', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        await request(sender, recipient);
        await page.route(/\/build\/assets\/LiveWalks-[^/]+\.js$/, (route) => route.abort('failed'));
        await page.goto('/en/kart');
        await liveMapReady(page);
        await page.getByTestId('map-friends').click();
        const retry = page.getByTestId('map-live-retry');
        await expect(retry).toBeVisible();
        await expect(page.getByTestId('friend-add-toggle')).toBeVisible();
        await retry.press('Enter');
        await expect(page.getByTestId('friend-add-toggle')).toBeFocused();
        await page.locator('[data-testid^="friend-accept-"]').click();
        const { more, remove } = await openFriendActions(page, sender.username);
        await remove.press('Escape');
        await expect(remove).toBeHidden();
        await expect(more).toBeFocused();
        await more.press('Escape');
        await expect(page.getByTestId('map-friends-panel')).toBeHidden();
        await page.context().grantPermissions(['geolocation']);
        await page.context().setGeolocation({ latitude: START.lat, longitude: START.lon });
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await page.getByTestId('map-live-share').click();
        await expect(page.getByTestId('friend-add-toggle')).toBeVisible();
        await expect(retry).toBeVisible();
        await expect(page.getByTestId('live-offer')).toHaveCount(0);
    });
});

for (const connected of [true, false])
    test(`a cross-tab account wait covers every Friends reconciliation read during cooldown (socket ${connected})`, async ({
        browser,
    }) => {
        await isolated(browser, async (stack, group) => {
            stack.worker();
            const { page, id } = await group.person();
            const events = observe(page);
            if (!connected) await page.route('**/account/updates', (route) => route.fulfill({ status: 204 }));
            await page.goto('/en/kart');
            await liveMapReady(page);
            await expect.poll(() => events.paths.includes('/account/updates')).toBe(true);
            await expect.poll(events.joined, JOINING).toBe(connected ? 1 : 0);
            if (connected) await expect.poll(() => events.paths.includes('/account/live')).toBe(true);
            const popup = page.waitForEvent('popup');
            await page.evaluate(() => {
                window.open('/en/venner');
            });
            const other = await popup;
            try {
                await other.waitForLoadState('networkidle');
                // Refused once. The other tab asks again as the wait ends, and a second refusal there would start a second wait
                // in the middle of this tab's reads.
                await other.route(
                    '**/account/friends',
                    (route) =>
                        route.fulfill({
                            status: 429,
                            headers: { 'Retry-After': '3', 'X-RateLimit-Limit': '120' },
                            json: { message: 'account.error.throttled' },
                        }),
                    { times: 1 },
                );
                await other.getByTestId('friends-refresh').click();
                const key = 'turlink-wait-' + id;
                const deadline = () => page.evaluate((key) => Number(localStorage.getItem(key)), key);
                await expect.poll(deadline).toBeGreaterThan(Date.now());
                const until = await deadline();
                const times: Array<{ path: string; at: number }> = [];
                const snapshots: number[] = [];
                page.on('response', (response) => {
                    if (new URL(response.url()).pathname === '/account/live') snapshots.push(response.status());
                });
                page.on('request', (req) => {
                    const path = new URL(req.url()).pathname;
                    if (req.method() === 'GET' && path.startsWith('/account/')) times.push({ path, at: Date.now() });
                });
                await page.getByTestId('map-friends').click();
                await page.getByTestId('friends-refresh').click();
                await expect(page.getByTestId('friend-add-toggle')).toBeVisible();
                await expect
                    .poll(() => times.map((r) => r.path), { timeout: 12000 })
                    .toEqual(
                        expect.arrayContaining(['/account/live', '/account/friends', '/account/blocks', '/account/me']),
                    );
                expect(times.filter((r) => r.at < until - 20)).toEqual([]);
                await expect.poll(() => snapshots).toContain(200);
                if (!connected) expect(events.joined()).toBe(0);
            } finally {
                await other.close();
            }
        });
    });

test('a private business refusal renews a visible Friends subscription', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        await page.goto('/venner');
        await expect.poll(events.joined, JOINING).toBe(1);
        await page.waitForLoadState('networkidle');
        expect(
            await stack.sql(
                `UPDATE sessions SET last_activity = now() - interval '3 hours' WHERE user_id = ${recipient.id} RETURNING 1`,
            ),
        ).toBe('1');
        await page.getByTestId('friend-add-toggle').click();
        await page.getByTestId('friends-add-field').fill('nobody_synthetic');
        const refusal = page.waitForResponse((res) => res.url().endsWith('/account/friends') && res.status() === 422);
        await page.getByTestId('friends-add').click();
        const response = await refusal;
        expect(response.headers()['cache-control']).toContain('no-store');
        expect(response.headers()['x-update-scope']).toMatch(/^[a-f0-9]{24}$/);
        await expect.poll(events.joined, JOINING).toBe(2);
        await request(sender, recipient);
        await expect(page.getByTestId('friends-requests-in')).toContainText(sender.username);
        expect(events.changes()).toHaveLength(1);
    });
});

test('a prolonged socket chunk outage recovers on reconnect without reloading the document', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        let interrupted = 0;
        await page.route(
            /\/build\/assets\/updates-[^/]+\.js$/,
            async (route) => {
                interrupted++;
                await route.abort('failed');
            },
            { times: 3 },
        );
        await page.goto('/venner');
        await expect.poll(() => interrupted, { timeout: 8000 }).toBe(3);
        await page.waitForLoadState('networkidle');
        expect(events.sockets).toHaveLength(0);
        await page.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect.poll(events.joined, JOINING).toBe(1);
        await request(sender, recipient);
        await expect(page.getByTestId('friends-requests-in')).toContainText(sender.username);
        expect(events.changes()).toHaveLength(1);
    });
});

test('activity and effective cuts stay current on two maps and Friends, without passive seen writes', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const owner = await group.person();
        const friend = await group.person();
        const third = await group.person();
        const peers = await friend.anotherSession();
        const map = friend.page;
        const connections = [owner.page, map, peers].map(observe);
        await Promise.all([owner.page.goto('/venner'), map.goto('/kart'), peers.goto('/kart')]);
        await expect.poll(() => connections.map((c) => c.joined()), JOINING).toEqual([1, 1, 1]);
        await request(owner, friend);
        await expect(map.getByTestId('map-friends-badge')).toHaveText('1');
        await map.getByTestId('map-friends').click();
        const feed = map.getByTestId('friends-activity');
        await expect(feed).toContainText(owner.username);
        await feed.locator('[data-testid^="activity-read-"]').click();
        await expect(feed.locator('[data-testid^="activity-read-"]')).toHaveCount(0);
        await expect(peers.getByTestId('map-friends-badge')).toHaveText('1');
        await map.locator('[data-testid^="friend-accept-"]').click();
        await expect(peers.getByTestId('map-friends-badge')).toHaveCount(0);
        await expect(owner.page.getByTestId('friends-list')).toContainText(friend.username);
        await expect(feed).toHaveCount(0);
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Synthetic walk', routeFrom(START));
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const path = '/account/trips/' + uuid + '/shares';
        const grant = await owner.page.request.post(path, { headers, data: { kind: 'all_friends', hide_ends_m: 100 } });
        expect(grant.status()).toBe(201);
        await expect(feed).toContainText(owner.username);
        await expect(peers.getByTestId('map-find-badge')).toHaveText('1');
        expect(connections.flatMap((c) => c.paths)).not.toContain('/account/trips/shared/seen');
        await peers.getByTestId('map-find').click();
        await peers.getByTestId('route-tab-mine').click();
        await peers.getByTestId('map-trip-' + uuid).click();
        await expect(peers.getByTestId('map-review-title')).toHaveText('Synthetic walk');
        await expect(map.getByTestId('map-find-badge')).toHaveCount(0);
        await peers.getByTestId('map-review-follow').click();
        await expect(peers.getByTestId('map-pair')).toBeVisible();
        await request(third, friend);
        await expect(peers.getByTestId('map-friends-badge')).toHaveText('1');
        await expect(peers.getByTestId('map-pair')).toBeVisible();
        await stack.sql(
            "SET turlink.updates='on'; UPDATE trip_shares SET expires_at=now()+interval '2 seconds' WHERE kind='all_friends'",
        );
        await expect(peers.getByTestId('map-pair')).toHaveCount(0, { timeout: 8000 });
        await expect(feed).not.toContainText(owner.username);
        await owner.remove();
        await expect(map.getByTestId('friends-list')).not.toContainText(owner.username);
        expect(connections[1]!.paths).not.toContain('/account/trips/shared/seen');
    });
});

test('a failed activity read recovers online and page restoration cannot bring back a withdrawn review', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const owner = await group.person();
        const viewer = await group.person();
        const map = viewer.page;
        const events = observe(map);
        await request(owner, viewer);
        await map.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        await map.route('**/account/activity', (route) => route.abort());
        await map.getByTestId('map-friends').click();
        const feed = map.getByTestId('friends-activity');
        await expect(feed.getByRole('alert')).toHaveText(nb['friends.activity_failed']);
        await map.unroute('**/account/activity');
        await map.evaluate(() => window.dispatchEvent(new Event('online')));
        await expect(feed).toContainText(owner.username);
        await map.locator('[data-testid^="friend-accept-"]').click();
        await expect(map.getByTestId('friends-list')).toContainText(owner.username);
        await map.keyboard.press('Escape');
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'History walk', routeFrom(START));
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const path = '/account/trips/' + uuid + '/shares';
        const grant = await owner.page.request.post(path, { headers, data: { kind: 'all_friends', hide_ends_m: 100 } });
        expect(grant.status()).toBe(201);
        await expect(map.getByTestId('map-find-badge')).toHaveText('1');
        await map.getByTestId('map-find').click();
        await map.getByTestId('route-tab-mine').click();
        await map.getByTestId('map-trip-' + uuid).click();
        await expect(map.getByTestId('map-review-title')).toHaveText('History walk');
        await map.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
        await expect(map.getByTestId('map-review-title')).toHaveCount(0);
        const withdrawal = await owner.page.request.delete(path + '/' + (await grant.json()).shares[0].id, { headers });
        expect(withdrawal.status()).toBe(204);
        await map.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
        await expect.poll(events.joined, JOINING).toBe(2);
        await map.getByTestId('map-find').click();
        await map.getByTestId('route-tab-mine').click();
        await expect(map.getByTestId('map-trip-' + uuid)).toHaveCount(0);
        await expect(map.getByTestId('map-review-title')).toHaveCount(0);
        expect(events.paths.filter((path) => path === '/account/trips/shared/seen')).toHaveLength(1);
    });
});

test('the owner page refreshes its friend picker only while sharing and drops a removed selection', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const owner = await group.person();
        const friend = await group.person();
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Picker walk', routeFrom(START));
        const events = observe(owner.page);
        await owner.page.goto('/turer/' + uuid);
        await expect(owner.page.getByTestId('trip-share')).toBeVisible();
        expect(events.sockets).toHaveLength(0);
        await owner.page.getByTestId('trip-share').click();
        await expect.poll(events.joined, JOINING).toBe(1);
        await expect(owner.page.getByTestId('share-friends-none')).toBeVisible();
        await request(owner, friend);
        await request(friend, owner);
        const form = owner.page.getByTestId('share-friends-form');
        await expect(form).toContainText(friend.username);
        await form.getByTestId('share-friend-picker').getByRole('checkbox').check();
        const pair = (await (await friend.page.request.get('/account/friends')).json()).friendships[0];
        const remove = await friend.page.request.delete('/account/friends/' + pair.id, {
            headers: { 'X-XSRF-TOKEN': await xsrf(friend.page) },
        });
        expect(remove.status()).toBe(204);
        await expect(owner.page.getByTestId('share-friends-none')).toBeVisible();
        await expect(form).toHaveCount(0);
        await owner.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
        await expect(owner.page.getByTestId('share-sheet')).not.toBeVisible();
        await owner.page.evaluate(() => {
            localStorage.setItem(
                'turlink-account-generation',
                String(Number(localStorage.getItem('turlink-account-generation')) + 1),
            );
            window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
        });
        await expect(owner.page.getByTestId('trip-share')).toHaveCount(0);
        await expect(owner.page.getByTestId('trip-gpx')).toHaveCount(0);
        await expect(owner.page.getByTestId('share-sheet')).toHaveCount(0);
        await expect(owner.page.locator('[data-trip-page="gone"]')).toBeVisible();
    });
});

/** Only this disposable database participates. The advisory lock marks the point just before commit. */
async function pausedTransaction(stack: Stack) {
    await expect
        .poll(() =>
            stack.sql(
                "SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND objid=9385 AND granted",
            ),
        )
        .toBe('1');
}

test('a grant commits after a finder snapshot and before an overlapping acceptance', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const owner = await group.person();
        const viewer = await group.person();
        const later = await group.person();
        await request(owner, viewer);
        await request(viewer, owner);
        await request(owner, later);
        const waiting = (await (await later.page.request.get('/account/friends')).json()).friendships[0];
        const first = randomUUID(),
            second = randomUUID();
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const grant = (uuid: string) =>
            owner.page.request.post('/account/trips/' + uuid + '/shares', {
                headers,
                data: { kind: 'all_friends', hide_ends_m: 0 },
            });
        for (const uuid of [first, second]) await seedTrip(owner.page, uuid, 'Race walk', routeFrom(START));
        expect((await grant(first)).status()).toBe(201);
        await stack.sql(`CREATE FUNCTION pause_new_grant() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(9385); PERFORM pg_sleep(2); RETURN NULL; END $$;
          CREATE TRIGGER z_pause AFTER INSERT ON trip_shares FOR EACH ROW EXECUTE FUNCTION pause_new_grant()`);
        const pending = grant(second);
        await pausedTransaction(stack);
        const list = await (await viewer.page.request.get('/account/trips/shared')).json();
        expect(list.trips.map((row: { uuid: string }) => row.uuid)).toEqual([first]);
        const accept = later.page.request.post('/account/friends/' + waiting.id + '/accept', {
            headers: { 'X-XSRF-TOKEN': await xsrf(later.page) },
        });
        await expect
            .poll(() =>
                stack.sql(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
                ),
            )
            .toBe('1');
        expect((await pending).status()).toBe(201);
        expect((await accept).status()).toBe(200);
        const acknowledged = await viewer.page.request.post('/account/trips/shared/seen', {
            headers: { 'X-XSRF-TOKEN': await xsrf(viewer.page), 'X-Seen-Through': String(list.seen_through) },
        });
        expect(acknowledged.status()).toBe(204);
        const count = async (person: Person) =>
            (await (await person.page.request.get('/account/me')).json()).badges.shared_trips;
        expect(await count(viewer)).toBe(1);
        expect(await count(later)).toBe(2);
        const feed = await (await later.page.request.get('/account/activity')).json();
        expect(feed.items).toEqual([]);
        // A visible grant must remain seen even with a writer clock ahead of the reader.
        await stack.sql(
            `UPDATE trip_shares SET created_at=clock_timestamp()+interval '2 seconds' WHERE trip_id=(SELECT id FROM trips WHERE uuid='${first}')`,
        );
        const current = await (await viewer.page.request.get('/account/trips/shared')).json();
        expect(
            current.trips.filter((row: { new: boolean }) => row.new).map((row: { uuid: string }) => row.uuid),
        ).toEqual([second]);
    });
});

test('a pending activity retired in another transaction gets the same missing response on mark', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        const sender = await group.person();
        const viewer = await group.person();
        await request(sender, viewer);
        const item = (await (await viewer.page.request.get('/account/activity')).json()).items[0];
        const retiring = stack.sql(
            'BEGIN;DELETE FROM friendships;SELECT pg_advisory_xact_lock(9385);SELECT pg_sleep(1);COMMIT',
        );
        await pausedTransaction(stack);
        const read = await viewer.page.request.post('/account/activity/' + item.id + '/read', {
            headers: { 'X-XSRF-TOKEN': await xsrf(viewer.page) },
        });
        await retiring;
        expect(read.status()).toBe(404);
        expect(await stack.sql('SELECT count(*) FROM activity_reads')).toBe('0');
    });
});

test('a later friendship inherits an expiry and a closed finder never acknowledges it', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const owner = await group.person();
        const later = await group.person();
        const third = await group.person();
        const events = observe(later.page);
        const unrelated = observe(third.page);
        await Promise.all([later.page.goto('/kart'), third.page.goto('/kart')]);
        await expect.poll(() => [events.joined(), unrelated.joined()], JOINING).toEqual([1, 1]);
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Inherited walk', routeFrom(START));
        const grant = await owner.page.request.post('/account/trips/' + uuid + '/shares', {
            headers: { 'X-XSRF-TOKEN': await xsrf(owner.page) },
            data: { kind: 'all_friends' },
        });
        expect(grant.status()).toBe(201);
        await request(owner, later);
        await stack.sql(
            "SET turlink.updates='on'; UPDATE trip_shares SET expires_at=clock_timestamp()+interval '4 seconds' WHERE kind='all_friends'",
        );
        await request(later, owner);
        await expect(later.page.getByTestId('map-friends-badge')).toHaveCount(0);
        await expect(later.page.getByTestId('map-find-badge')).toHaveText('1');
        await expect(later.page.getByTestId('map-find-badge')).toHaveCount(0, { timeout: 9000 });
        expect(events.paths).not.toContain('/account/trips/shared/seen');
        expect(unrelated.changes()).toEqual([]);
    });
});

test('exhausted passive reads conceal retired friend requests until the same viewer recovers', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const sender = await group.person();
        const viewer = await group.person();
        const page = viewer.page;
        await request(sender, viewer);
        const events = observe(page);
        await page.goto('/venner');
        await expect.poll(events.joined, JOINING).toBe(1);
        await expect(page.getByTestId('friends-requests-in')).toContainText(sender.username);
        const id = (await (await sender.page.request.get('/account/friends')).json()).friendships[0].id;
        await page.route('**/account/friends', (route) => route.abort());
        const cancel = await sender.page.request.delete('/account/friends/' + id, {
            headers: { 'X-XSRF-TOKEN': await xsrf(sender.page) },
        });
        expect(cancel.status()).toBe(204);
        await expect(page.getByTestId('friends-retry')).toBeVisible({ timeout: 9000 });
        await expect(page.getByTestId('friends-requests-in')).toHaveCount(0);
        await expect(page.locator('[data-testid^="friend-accept-"]')).toHaveCount(0);
        await page.unroute('**/account/friends');
        await page.getByTestId('friends-retry').click();
        await expect(page.getByTestId('friends-refresh')).toBeVisible();
        await expect(page.getByTestId('friends-requests-in')).toHaveCount(0);
    });
});

test('owner deletion waits before a concurrent grant takes its owner foreign key', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const owner = await group.person();
        const viewer = await group.person();
        await request(owner, viewer);
        await request(viewer, owner);
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Erase race', routeFrom(START));
        await stack.sql(`CREATE FUNCTION pause_before_grant() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(9385); PERFORM pg_sleep(2); RETURN NEW; END $$;
          CREATE TRIGGER pause BEFORE INSERT ON trip_shares FOR EACH ROW EXECUTE FUNCTION pause_before_grant()`);
        const grant = owner.page.request.post('/account/trips/' + uuid + '/shares', {
            headers: { 'X-XSRF-TOKEN': await xsrf(owner.page) },
            data: { kind: 'all_friends' },
        });
        await pausedTransaction(stack);
        const deletion = owner.remove();
        await expect
            .poll(() =>
                stack.sql(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
                ),
            )
            .toBe('1');
        expect((await grant).status()).toBe(201);
        await deletion;
        expect((await (await viewer.page.request.get('/account/activity')).json()).items).toEqual([]);
        expect((await viewer.page.request.get('/account/trips/' + uuid)).status()).toBe(404);
    });
});

test('a worker losing the broker retries the committed friend request without its enqueue job', async ({ browser }) => {
    await isolated(browser, async (stack, group, broker) => {
        const sender = await group.person();
        const recipient = await group.person();
        const page = recipient.page;
        const events = observe(page);
        await page.goto('/venner');
        await expect.poll(events.joined, JOINING).toBe(1);
        await stop(broker);
        await request(sender, recipient);
        await stack.sql("DELETE FROM jobs WHERE queue='updates'");
        stack.worker();
        await expect
            .poll(() => stack.sql('SELECT count(*) FROM update_outbox WHERE attempts>0 AND lease IS NULL'))
            .toBe('2');
        stack.reverb();
        await expect.poll(() => stack.sql('SELECT count(*) FROM update_outbox'), { timeout: 10000 }).toBe('0');
        await expect(page.getByTestId('friends-requests-in')).toContainText(sender.username);
        await expect(page.getByTestId('friends-requests-in').locator('li')).toHaveCount(1);
    });
});

for (const lost of [true, false])
    test(`without the socket a crossed request refreshes activity and the finder (reply lost = ${lost})`, async ({
        browser,
    }) => {
        await isolated(browser, async (_stack, group) => {
            const owner = await group.person();
            const viewer = await group.person();
            const page = viewer.page;
            const events = observe(page);
            const uuid = randomUUID();
            await seedTrip(owner.page, uuid, 'Offline walk', routeFrom(START));
            const grant = await owner.page.request.post('/account/trips/' + uuid + '/shares', {
                headers: { 'X-XSRF-TOKEN': await xsrf(owner.page) },
                data: { kind: 'all_friends', hide_ends_m: 0 },
            });
            expect(grant.status()).toBe(201);
            await request(owner, viewer);
            await page.route(/\/build\/assets\/updates-[^/]+\.js$/, (route) => route.abort());
            await page.goto('/kart');
            await expect(page.getByTestId('map-friends-badge')).toHaveText('1');
            await page.getByTestId('map-find').click();
            await page.getByTestId('route-tab-mine').click();
            const reads = () => events.paths.filter((path) => path === '/account/trips/shared').length;
            await expect.poll(reads).toBe(1);
            await page.getByTestId('map-finder-close').click();
            await page.getByTestId('map-friends').click();
            await expect(page.getByTestId('friends-activity')).toContainText(owner.username);
            if (lost)
                await page.route('**/account/friends', async (route) => {
                    if (route.request().method() !== 'POST') return route.continue();
                    expect((await route.fetch()).status()).toBe(201);
                    await route.abort();
                });
            await page.getByTestId('friend-add-toggle').click();
            await page.getByTestId('friends-add-field').fill(owner.username);
            await page.getByTestId('friends-add').click();
            await expect.poll(reads).toBe(2);
            await expect(page.getByTestId('friends-activity')).toHaveCount(0);
            expect(events.paths).not.toContain('/account/trips/shared/seen');
            await page.keyboard.press('Escape');
            await page.getByTestId('map-find').click();
            await page.getByTestId('route-tab-mine').click();
            await page.getByTestId('map-trip-' + uuid).click();
            await expect(page.getByTestId('map-review-title')).toHaveText('Offline walk');
            await page.evaluate(() => window.dispatchEvent(new Event('offline')));
            await expect(page.getByTestId('map-review-title')).toHaveCount(0);
            expect(events.sockets).toHaveLength(0);
        });
    });

test('a late direct detail cannot restore a wider route after group fallback and manual recovery works offline from the broker', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group, broker) => {
        const owner = await group.person();
        const viewer = await group.person();
        const page = viewer.page;
        const events = observe(page);
        await request(owner, viewer);
        await request(viewer, owner);
        const pair = (await (await owner.page.request.get('/account/friends')).json()).friendships[0].id;
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Fallback walk', routeFrom(START));
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const path = '/account/trips/' + uuid + '/shares';
        const groupGrant = await owner.page.request.post(path, {
            headers,
            data: { kind: 'all_friends', hide_ends_m: 100, gpx: false },
        });
        expect(groupGrant.status()).toBe(201);
        await page.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        const row = page.getByTestId('map-trip-' + uuid);
        await expect(row).toBeVisible();
        const direct = await owner.page.request.post(path, {
            headers,
            data: { kind: 'friend', friends: [pair], hide_ends_m: 0, gpx: true, expected_grants: 'none' },
        });
        expect(direct.status()).toBe(201);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let wide = false;
        await page.route(
            '**/account/trips/' + uuid + '?*',
            async (route) => {
                const response = await route.fetch();
                wide = (await response.json()).trip.gpx;
                await gate;
                await route.fulfill({ response });
            },
            { times: 1 },
        );
        await row.click();
        await expect.poll(() => wide).toBe(true);
        expect(
            (await owner.page.request.delete(path + '/' + (await direct.json()).shares[0].id, { headers })).status(),
        ).toBe(204);
        const checked = page.waitForResponse((r) => r.url().includes('/account/trips/shared?'));
        stack.worker();
        const list = await (await checked).json();
        expect(list.trips[0].gpx).toBe(false);
        await page.evaluate(
            () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
        );
        release();
        await expect(page.getByText('Turen kunne ikke åpnes. Prøv igjen om litt.')).toBeVisible();
        await expect(page.getByTestId('map-review-title')).toHaveCount(0);
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        await row.click();
        await expect(page.getByTestId('map-review-title')).toHaveText('Fallback walk');
        await page.getByTestId('map-review-follow').click();
        await expect(page.getByTestId('map-pair')).toBeVisible();
        await stop(broker);
        await page.getByTestId('map-friends').click();
        await expect(page.getByTestId('friends-list')).toContainText(owner.username);
        expect(
            (
                await owner.page.request.delete(path + '/' + (await groupGrant.json()).shares[0].id, { headers })
            ).status(),
        ).toBe(204);
        const reread = page.waitForResponse((r) => r.url().includes('/account/trips/shared?'));
        await page.getByTestId('friends-refresh').click();
        expect((await (await reread).json()).trips).toEqual([]);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-pair')).toHaveCount(0);
    });
});

test('losing the broker during a received withdrawal hides the shared review and Follow', async ({ browser }) => {
    await isolated(browser, async (stack, group, broker) => {
        const owner = await group.person();
        const viewer = await group.person();
        const page = viewer.page;
        await request(owner, viewer);
        await request(viewer, owner);
        const uuid = randomUUID();
        const name = 'Withdrawn synthetic walk';
        await seedTrip(owner.page, uuid, name, routeFrom(START));
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const path = '/account/trips/' + uuid + '/shares';
        const grant = await owner.page.request.post(path, { headers, data: { kind: 'all_friends', hide_ends_m: 100 } });
        expect(grant.status()).toBe(201);
        const { id } = (await grant.json()).shares[0];
        await sensor(page);
        const events = observe(page);
        const socket = page.waitForEvent('websocket');
        await page.goto('/kart');
        const subscription = await socket;
        await expect.poll(events.joined, JOINING).toBe(1);
        await liveMapReady(page);
        const review = page.getByTestId('map-review-title');
        const follow = page.getByTestId('map-pair');
        const row = page.getByTestId('map-trip-' + uuid);
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        await row.click();
        await expect(review).toHaveText(name);
        await page.getByTestId('map-review-follow').click();
        await expect(follow).toBeVisible();
        await openHalf(page, 'route');
        await page.getByTestId('map-follow-about').click();
        await expect(review).toHaveText(name);
        const reviewStart = async () => (await sourceData(page, 'review-line'))?.geometry?.coordinates?.[0]?.[0]?.[1];
        const followStart = async () => (await sourceData(page, 'follow-route'))?.geometry?.coordinates?.[0]?.[0]?.[1];
        await expect.poll(reviewStart).toBeGreaterThan(START.lat);
        await expect.poll(followStart).toBeGreaterThan(START.lat);
        // Retire setup notifications so the next delivered hint is the withdrawal.
        await stack.sql("DELETE FROM update_outbox; DELETE FROM jobs WHERE queue='updates'");
        const list = '**/account/trips/shared?*';
        let release!: () => void;
        const gate = new Promise<void>((done) => (release = done));
        let held = false;
        await page.route(
            list,
            async (route) => {
                const response = await route.fetch();
                held = response.status() === 200 && (await response.json()).trips.length === 0;
                await gate;
                await route.fulfill({ response });
            },
            { times: 1 },
        );
        const concealed = async () => {
            await expect(review).toHaveCount(0);
            await expect(follow).toHaveCount(0);
            await expect.poll(reviewStart).toBeUndefined();
            await expect.poll(followStart).toBeUndefined();
        };
        try {
            expect((await owner.page.request.delete(path + '/' + id, { headers })).status()).toBe(204);
            stack.worker();
            await expect.poll(() => events.changes().some((frame) => frame.data === '{}')).toBe(true);
            await expect.poll(() => held).toBe(true);
            await expect(review).toHaveText(name);
            // The review has the bar's place, and the route is on the map.
            expect(await followStart()).toBeGreaterThan(START.lat);

            const disconnected = subscription.waitForEvent('close');
            await stop(broker);
            await disconnected;
            expect(await page.evaluate(() => navigator.onLine)).toBe(true);
            await concealed();

            const late = page.waitForResponse(list);
            release();
            expect((await (await late).json()).trips).toEqual([]);
            await concealed();
        } finally {
            release();
        }
        stack.reverb();
        await expect.poll(events.joined, { timeout: 15000 }).toBeGreaterThan(1);
        await concealed();
    });
});

test('an unrelated live position preserves Follow while recording until the finished share is withdrawn', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        const owner = await group.person();
        const viewer = await group.person();
        const liveFriend = await group.person();
        const page = viewer.page;
        await request(owner, viewer);
        await request(viewer, owner);
        await request(liveFriend, viewer);
        await request(viewer, liveFriend);
        const pair = (await (await liveFriend.page.request.get('/account/friends')).json()).friendships[0].id;
        const uuid = randomUUID();
        const name = 'Shared synthetic route';
        await seedTrip(owner.page, uuid, name, routeFrom(START));
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const path = '/account/trips/' + uuid + '/shares';
        const grant = await owner.page.request.post(path, { headers, data: { kind: 'all_friends', hide_ends_m: 100 } });
        expect(grant.status()).toBe(201);
        const { id } = (await grant.json()).shares[0];

        const live = '/account/trips/' + randomUUID();
        const liveHeaders = { 'X-XSRF-TOKEN': await xsrf(liveFriend.page) };
        const live_secret = randomBytes(32).toString('base64url');
        const started_at_ms = Date.now() - 5_000;
        const created = await liveFriend.page.request.put(live + '?revision=1', {
            headers: liveHeaders,
            data: { started_at_ms, live_secret },
        });
        expect(created.status()).toBe(201);
        const { generation, revision } = await created.json();
        const { epoch, version } = await (await liveFriend.page.request.get(live + '/live')).json();
        const liveGrant = await liveFriend.page.request.put(live + '/live', {
            headers: liveHeaders,
            data: {
                mode: 'selected',
                friends: [pair],
                live_secret,
                generation,
                revision,
                epoch,
                version,
                next_seq: 0,
                share_from_start: true,
            },
        });
        expect(liveGrant.status()).toBe(200);
        const { epoch: live_epoch } = await liveGrant.json();
        const liveRead = live.replace('/account/trips/', '/account/live/');
        expect((await (await page.request.get(liveRead)).json()).position).toBeNull();

        await sensor(page);
        const events = observe(page);
        await page.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        await liveMapReady(page);
        const list = page.waitForResponse('**/account/trips/shared?*');
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        const before = (await list).headers()['x-shared-revision'];
        await page.getByTestId('map-trip-' + uuid).click();
        await expect(page.getByTestId('map-review-title')).toHaveText(name);
        await page.getByTestId('map-review-follow').click();
        const follow = page.getByTestId('map-pair');
        const followed = async () => (await sourceData(page, 'follow-route'))?.geometry?.coordinates?.length ?? 0;
        await expect(follow).toContainText(name);
        await expect.poll(followed).toBeGreaterThan(0);
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        const recorder = page.getByTestId('map-screen');
        await expect(recorder).toHaveAttribute('data-walk', 'recording');
        await expect(follow).toBeVisible();
        const reads: string[] = [];
        page.on('request', (request) => {
            const { pathname, searchParams } = new URL(request.url());
            if (
                request.method() === 'GET' &&
                (pathname.startsWith('/account/trips') ||
                    pathname.startsWith('/account/live') ||
                    searchParams.has('bbox'))
            )
                reads.push(pathname);
        });
        await jumpTo(page, START, 13);
        await stack.sql("DELETE FROM update_outbox; DELETE FROM jobs WHERE queue='updates'");

        const account = page.waitForResponse('**/account/me');
        const position = await liveFriend.page.request.post(live + '/points', {
            headers: liveHeaders,
            data: {
                points: [{ seq: 0, t: Date.now(), lat: START.lat, lon: START.lon }],
                live_secret,
                live_revision: revision,
                live_epoch,
            },
        });
        expect(position.status()).toBe(200);
        stack.worker();
        const same = await account;
        expect(same.status()).toBe(200);
        await same.finished();
        await expect.poll(() => events.changes().some((frame) => frame.data === '{}')).toBe(true);
        expect(Boolean((await (await page.request.get(liveRead)).json()).position)).toBe(true);
        await expect(follow).toContainText(name);
        await expect.poll(followed).toBeGreaterThan(0);
        expect(before).toMatch(/^[a-f0-9]{64}$/);
        expect(same.headers()['x-shared-revision'] === before).toBe(true);

        const rechecked = page.waitForResponse('**/account/me');
        expect((await owner.page.request.delete(path + '/' + id, { headers })).status()).toBe(204);
        const changed = await rechecked;
        expect(changed.status()).toBe(200);
        await expect(follow).toHaveCount(0);
        await expect.poll(followed).toBe(0);
        await expect(recorder).toHaveAttribute('data-walk', 'recording');
        expect(changed.headers()['x-shared-revision']).toBeUndefined();
        expect(reads).toEqual([]);
    });
});

test('activity announces new names once, wraps at 320px and retains focus and older pages after a mark', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        const viewer = await group.person();
        const page = viewer.page;
        const events = observe(page);
        await page.setViewportSize({ width: 320, height: 720 });
        await page.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        await page.getByTestId('map-friends').click();
        const live = page.getByTestId('activity-announcement');
        await expect(live).toHaveText('');
        await stack.sql(`SET turlink.updates='on'; WITH peers AS (
            INSERT INTO users (username,email,name,password,created_at,updated_at)
            SELECT 'source_'||i, 'source_'||i||'@example.com',repeat('F',80),'unused',now(),now()
            FROM generate_series(1,22) i RETURNING id
        )
        INSERT INTO friendships(requester_id,addressee_id,created_at,updated_at)
        SELECT id,${viewer.id},now(),now() FROM peers`);
        stack.worker();
        const feed = page.getByTestId('friends-activity');
        await expect(live).toContainText('source_');
        await expect(feed.locator('li')).toHaveCount(20);
        expect(await feed.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
        // An existing action keeps keyboard focus during an unsolicited refresh and after the row moves.
        const focused = feed.locator('li').nth(1).getByRole('button');
        const focusId = (await focused.getAttribute('data-testid'))!;
        const survivor = feed.getByTestId(focusId);
        await survivor.focus();
        let resume!: () => void;
        const paused = new Promise<void>((done) => (resume = done));
        await page.route(
            '**/account/activity',
            async (route) => {
                await paused;
                await route.continue();
            },
            { times: 1 },
        );
        // Removing the newest request shifts an old one onto page one. Neither this nor recovery is an arrival.
        await stack.sql(
            `SET turlink.updates='on';DELETE FROM friendships WHERE id=(SELECT relationship FROM social_activity ORDER BY id DESC LIMIT 1)`,
        );
        try {
            await expect(survivor).toHaveAttribute('aria-disabled', 'true');
            await expect(survivor).toBeFocused();
        } finally {
            resume();
        }
        await expect(survivor).toHaveAttribute('aria-disabled', 'false');
        await expect(survivor).toBeFocused();
        await expect(live).toHaveText('');
        // Fails until the retry is pressed: a late update hint also reads the list, and would take the button away first.
        await feed.evaluate((element) => {
            element.addEventListener('click', () => (element.dataset.retried = 'true'), { capture: true, once: true });
        });
        await page.route('**/account/activity', async (route) =>
            (await feed.getAttribute('data-retried')) ? route.continue() : route.abort(),
        );
        await page.getByTestId('friends-refresh').click();
        await expect(feed.getByRole('alert')).toHaveText(nb['friends.activity_failed']);
        await feed.getByRole('button').click();
        await expect(feed.locator('li')).toHaveCount(20);
        await page.unroute('**/account/activity');
        await expect(live).toHaveText('');
        await feed.locator(':scope > button').click();
        await expect(feed.locator('li')).toHaveCount(21);
        const last = feed.locator('li').last();
        const read = page.waitForResponse((r) => r.url().includes('/account/activity?before='));
        await last.getByRole('button').click();
        await read;
        await expect(last.locator('[data-read]')).toBeFocused();
        await expect(feed.locator('li')).toHaveCount(21);
        const withdrawn = Number(await last.locator('[data-read]').getAttribute('data-read'));
        await stack.sql(
            `SET turlink.updates='on';DELETE FROM friendships WHERE id=(SELECT relationship FROM social_activity WHERE id=${withdrawn})`,
        );
        await expect(feed.locator('li')).toHaveCount(20);
        await expect(feed).toBeFocused();
        await feed.locator('li').first().getByRole('button').focus();
        await stack.sql("SET turlink.updates='on'; DELETE FROM friendships");
        await expect(feed).toHaveCount(0);
        await expect(page.getByTestId('friend-add-toggle')).toBeFocused();
    });
});

test('conditional cancellation cannot undo acceptance while the accepting transaction commits', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const sender = await group.person();
        const viewer = await group.person();
        await request(sender, viewer);
        const pair = (await (await viewer.page.request.get('/account/friends')).json()).friendships[0].id;
        await stack.sql(`CREATE FUNCTION pause_accept() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(9385); PERFORM pg_sleep(2); RETURN NULL; END $$;
          CREATE TRIGGER z_pause AFTER UPDATE OF state ON friendships FOR EACH ROW EXECUTE FUNCTION pause_accept()`);
        const path = '/account/friends/' + pair + '/conditional';
        const accept = viewer.page.request.post(path + '/accept', {
            headers: { 'X-XSRF-TOKEN': await xsrf(viewer.page) },
            data: { username: sender.username },
        });
        await pausedTransaction(stack);
        const cancel = sender.page.request.delete(path, {
            headers: { 'X-XSRF-TOKEN': await xsrf(sender.page) },
            data: { username: viewer.username, action: 'cancel' },
        });
        await expect
            .poll(() =>
                stack.sql(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
                ),
            )
            .toBe('1');
        expect((await accept).status()).toBe(200);
        expect((await cancel).status()).toBe(412);
        expect(
            (await (await sender.page.request.get('/account/activity')).json()).items.map(
                (row: { kind: string }) => row.kind,
            ),
        ).toEqual(['accepted']);
    });
});

test('recipient deletion redacts a direct grant that commits while the cascade waits', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const owner = await group.person();
        const viewer = await group.person();
        await request(owner, viewer);
        await request(viewer, owner);
        const pair = (await (await viewer.page.request.get('/account/friends')).json()).friendships[0].id;
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Erase direct walk', routeFrom(START));
        await stack.sql(`CREATE FUNCTION pause_direct_grant() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(9385); PERFORM pg_sleep(2); RETURN NULL; END $$;
          CREATE TRIGGER z_pause AFTER INSERT ON trip_shares FOR EACH ROW EXECUTE FUNCTION pause_direct_grant()`);
        const grant = owner.page.request.post('/account/trips/' + uuid + '/shares', {
            headers: { 'X-XSRF-TOKEN': await xsrf(owner.page) },
            data: { kind: 'friend', friends: [pair] },
        });
        await pausedTransaction(stack);
        const deletion = viewer.remove();
        await expect
            .poll(() =>
                stack.sql(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
                ),
            )
            .toBe('1');
        expect((await grant).status()).toBe(201);
        await deletion;
        expect(
            await stack.sql(
                `SELECT count(*) FROM social_activity WHERE ${viewer.id}=ANY(recipients) OR ${pair}=ANY(pairs)`,
            ),
        ).toBe('0');
    });
});

/** The lengths a trip has a stored cut for, and of those the ones with cells. */
async function storedCuts(stack: Stack, uuid: string) {
    const trip = `(SELECT id FROM trips WHERE uuid='${uuid}')`;
    const lengths = (table: string) =>
        stack.sql(
            `SELECT COALESCE(string_agg(DISTINCT hide_ends_m::text,',' ORDER BY hide_ends_m::text),'') FROM ${table} WHERE trip_id=${trip}`,
        );
    return { cuts: await lengths('trip_cuts'), cells: await lengths('trip_cut_cells') };
}

/** Until one transaction of this database waits for a lock another one holds. */
async function someoneWaits(stack: Stack) {
    await expect
        .poll(() =>
            stack.sql(
                "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
            ),
        )
        .toBe('1');
}

for (const shared of [false, true])
    test(`recipient deletion leaves no cut of a grant that commits while it waits (another uses it = ${shared})`, async ({
        browser,
    }) => {
        await isolated(browser, async (stack, group) => {
            const [owner, viewer, other] = [await group.person(), await group.person(), await group.person()];
            const pairs = new Map<string, number>();
            for (const friend of [viewer, other]) {
                await request(owner, friend);
                await request(friend, owner);
                const list = await (await friend.page.request.get('/account/friends')).json();
                pairs.set(friend.username, list.friendships[0].id);
            }
            const uuid = randomUUID();
            await seedTrip(owner.page, uuid, 'Orphan cut', routeFrom(START));
            const share = async (friend: typeof viewer, metres: number) =>
                owner.page.request.post('/account/trips/' + uuid + '/shares', {
                    headers: { 'X-XSRF-TOKEN': await xsrf(owner.page) },
                    data: { kind: 'friend', friends: [pairs.get(friend.username)], hide_ends_m: metres },
                });
            const kept = shared ? 20 : 30;
            expect((await share(other, kept)).status()).toBe(201);
            await stack.sql(`CREATE FUNCTION pause_direct_grant() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN PERFORM pg_advisory_xact_lock(9385); PERFORM pg_sleep(2); RETURN NULL; END $$;
              CREATE TRIGGER z_pause AFTER INSERT ON trip_shares FOR EACH ROW EXECUTE FUNCTION pause_direct_grant()`);
            const grant = share(viewer, 20);
            await pausedTransaction(stack);
            const deletion = viewer.remove();
            await someoneWaits(stack);
            expect((await grant).status()).toBe(201);
            await deletion;
            expect(await storedCuts(stack, uuid)).toEqual({ cuts: String(kept), cells: String(kept) });
        });
    });

// The owner shares at a length that already has a cut, while the only friend who used it leaves. Held before it looks at the
// cuts, the owner's transaction comes last and has to make the cut again. Held at its commit, the friend's comes last and
// has to leave the cut alone.
for (const held of ['before it looks at the cuts', 'at its commit'])
    test(`a share that relies on a stored cut survives the friend who used it leaving, held ${held}`, async ({
        browser,
    }) => {
        await isolated(browser, async (stack, group) => {
            const [owner, leaver, reader] = [await group.person(), await group.person(), await group.person()];
            const pairs = new Map<string, number>();
            for (const friend of [leaver, reader]) {
                await request(owner, friend);
                await request(friend, owner);
                const list = await (await friend.page.request.get('/account/friends')).json();
                pairs.set(friend.username, list.friendships[0].id);
            }
            const uuid = randomUUID();
            await seedTrip(owner.page, uuid, 'Kept cut', routeFrom(START));
            const share = async (friend: typeof reader) =>
                owner.page.request.post('/account/trips/' + uuid + '/shares', {
                    headers: { 'X-XSRF-TOKEN': await xsrf(owner.page) },
                    data: { kind: 'friend', friends: [pairs.get(friend.username)], hide_ends_m: 20 },
                });
            expect((await share(leaver)).status()).toBe(201);
            const when =
                held === 'at its commit' ? ['CONSTRAINT TRIGGER', 'DEFERRABLE INITIALLY DEFERRED'] : ['TRIGGER', ''];
            await stack.sql(`CREATE FUNCTION pause_reliant() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN PERFORM pg_advisory_xact_lock(9385); PERFORM pg_sleep(2); RETURN NULL; END $$;
              CREATE ${when[0]} z_pause AFTER INSERT ON trip_shares ${when[1]} FOR EACH ROW EXECUTE FUNCTION pause_reliant()`);
            const grant = share(reader);
            await pausedTransaction(stack);
            const left = await leaver.page.request.delete('/account/friends/' + pairs.get(leaver.username), {
                headers: { 'X-XSRF-TOKEN': await xsrf(leaver.page) },
            });
            expect(left.status()).toBe(204);
            expect((await grant).status()).toBe(201);
            expect(await storedCuts(stack, uuid)).toEqual({ cuts: '20', cells: '20' });
            const listed = await (await reader.page.request.get('/account/trips/shared')).json();
            expect(listed.trips.map((trip: { uuid: string }) => trip.uuid)).toEqual([uuid]);
        });
    });

test('an empty friend cut stays visible without dates or geometry until explicitly acknowledged', async ({
    browser,
}) => {
    await isolated(browser, async (_stack, group) => {
        const owner = await group.person();
        const viewer = await group.person();
        await request(owner, viewer);
        await request(viewer, owner);
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Private ends', routeFrom(START, 2));
        const grant = await owner.page.request.post('/account/trips/' + uuid + '/shares', {
            headers: { 'X-XSRF-TOKEN': await xsrf(owner.page) },
            data: { kind: 'all_friends', hide_ends_m: 2000 },
        });
        expect(grant.status()).toBe(201);
        const events = observe(viewer.page);
        await viewer.page.goto('/kart');
        await expect(viewer.page.getByTestId('map-find-badge')).toHaveText('1');
        expect(events.paths).not.toContain('/account/trips/shared/seen');
        await viewer.page.getByTestId('map-find').click();
        await viewer.page.getByTestId('route-tab-mine').click();
        const row = viewer.page.getByTestId('map-trip-' + uuid);
        await expect(row).toBeDisabled();
        await expect(row).toContainText('Ruten er ikke tilgjengelig');
        await expect(row).not.toContainText('1970');
        await expect(viewer.page.getByTestId('map-find-badge')).toHaveCount(0);
        expect(events.paths.filter((path) => path === '/account/trips/shared/seen')).toHaveLength(1);
        expect(events.paths).not.toContain('/account/trips/' + uuid);
    });
});

test('the map rechecks a timed-out write and discards the owner picker, selection and links on suspension', async ({
    browser,
}) => {
    await isolated(browser, async (_stack, group) => {
        const owner = await group.person();
        const viewer = await group.person();
        await request(owner, viewer);
        await request(viewer, owner);
        const uuid = randomUUID();
        const page = owner.page;
        await seedTrip(page, uuid, 'Map picker', routeFrom(START));
        await page.goto('/kart');
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        await page.getByTestId('map-trip-' + uuid).click();
        const open = async () => {
            if (new URL(page.url()).pathname.startsWith('/turer/')) return page.getByTestId('trip-share').click();
            await page.getByTestId('map-trip-menu-' + uuid).click();
            await page.getByTestId('map-trip-share-' + uuid).click();
            await expect(page.getByTestId('share-make')).toBeVisible();
        };
        await open();
        const picker = page.getByTestId('share-friend-picker').getByRole('checkbox');
        await picker.check();
        const path = '/account/trips/' + uuid + '/shares';
        let posted = 0;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        await page.route('**' + path, async (route) => {
            if (route.request().method() !== 'POST') return route.continue();
            posted++;
            const response = await route.fetch();
            await gate;
            await route.fulfill({ response }).catch(() => {});
        });
        try {
            await page.getByTestId('share-make').click();
            await expect(page.getByTestId('share-make')).toBeDisabled();
            await expect(page.getByTestId('share-links').locator('li')).toHaveCount(1, { timeout: 22000 });
            await expect(page.getByTestId('share-error')).toContainText('Vi fikk ikke bekreftet');
            expect(posted).toBe(1);
        } finally {
            release();
        }
        await page.unroute('**' + path);
        await page.getByTestId('share-make').click();
        await expect(page.getByTestId('share-url')).toBeVisible();
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
        await expect(page.getByTestId('share-sheet')).toBeHidden();
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
        await expect(page.getByTestId('share-url')).toHaveCount(0);
        const fresh = page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === 'GET');
        await open();
        expect((await fresh).status()).toBe(200);
        await expect(picker).not.toBeChecked();
        await expect(page.getByTestId('share-url')).toHaveCount(0);
    });
});

test('a lost read acknowledgement drains a real intervening request and a reopened panel stays quiet', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        stack.worker();
        const viewer = await group.person();
        const sender = await group.person();
        const next = await group.person();
        const page = viewer.page;
        const events = observe(page);
        await page.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        await page.getByTestId('map-friends').click();
        await request(sender, viewer);
        const feed = page.getByTestId('friends-activity');
        const live = page.getByTestId('activity-announcement');
        await expect(live).toContainText(sender.username);
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        let status = 0;
        await page.route(
            '**/account/activity/*/read',
            async (route) => {
                status = (await route.fetch()).status();
                await gate;
                await route.abort();
            },
            { times: 1 },
        );
        try {
            await feed.locator('[data-testid^="activity-read-"]').click();
            await expect.poll(() => status).toBe(204);
            await request(next, viewer);
            await expect(page.getByTestId('friends-requests-in')).toContainText(next.username);
            await expect(feed).not.toContainText(next.username);
        } finally {
            release();
        }
        await expect(feed).toContainText(next.username);
        await expect(live).toContainText(next.username);
        const rows = feed.getByRole('listitem');
        await expect(rows.filter({ hasText: sender.username }).locator('span[data-read]')).toHaveCount(1);
        await expect(rows.filter({ hasText: next.username }).getByRole('button')).toHaveCount(1);
        expect(events.paths.filter((path) => path.endsWith('/read'))).toHaveLength(1);
        await page.keyboard.press('Escape');
        await expect(feed).toHaveCount(0);
        await page.getByTestId('map-friends').click();
        await expect(feed).toContainText(next.username);
        await expect(live).toHaveText('');
    });
});

for (const reverse of [false, true])
    test(`expiry between two recipients rolls back the entire conditional share (reverse = ${reverse})`, async ({
        browser,
    }) => {
        await isolated(browser, async (stack, group) => {
            const owner = await group.person();
            for (let i = 0; i < 2; i++) {
                const viewer = await group.person();
                await request(owner, viewer);
                await request(viewer, owner);
            }
            const [first, second] = (await (await owner.page.request.get('/account/friends')).json()).friendships;
            const uuid = randomUUID();
            await seedTrip(owner.page, uuid, 'Conditional walk', routeFrom(START));
            const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
            const grant = (friends: number[], expected: string) =>
                owner.page.request.post('/account/trips/' + uuid + '/shares', {
                    headers,
                    data: { kind: 'friend', friends, hide_ends_m: 200, gpx: false, expected_grants: expected },
                });
            const original = (await (await grant([second.id], 'none')).json()).shares[0].id;
            await stack.sql(`CREATE FUNCTION pause_first_write() RETURNS trigger LANGUAGE plpgsql AS $$
           BEGIN PERFORM pg_sleep(1.5); RETURN NULL; END $$;
           CREATE TRIGGER pause_first_write AFTER INSERT ON trip_shares FOR EACH ROW EXECUTE FUNCTION pause_first_write();
           UPDATE trip_shares SET expires_at=clock_timestamp()+interval '1 second'`);
            const reply = await grant(reverse ? [second.id, first.id] : [first.id, second.id], original + ':200:false');
            expect(reply.status()).toBe(412);
            expect(await stack.sql('SELECT id FROM trip_shares WHERE expires_at < clock_timestamp()')).toBe(original);
            expect(await stack.sql('SELECT count(*) FROM trip_shares')).toBe('1');
        });
    });

for (const first of [true, false])
    test(`the finder without the broker removes withdrawn friend heat (first opening = ${first})`, async ({
        browser,
    }) => {
        await isolated(browser, async (_stack, group, broker) => {
            const owner = await group.person();
            const viewer = await group.person();
            await request(owner, viewer);
            await request(viewer, owner);
            const uuid = randomUUID();
            await seedTrip(owner.page, uuid, 'Heat walk', routeFrom(START));
            const path = '/account/trips/' + uuid + '/shares';
            const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
            const grant = await owner.page.request.post(path, {
                headers,
                data: { kind: 'all_friends', hide_ends_m: 0 },
            });
            expect(grant.status()).toBe(201);
            await stop(broker);
            const page = viewer.page;
            await page.goto('/kart');
            await liveMapReady(page);
            await jumpTo(page, START, 13);
            if (!first) {
                await page.getByTestId('map-find').click();
                await page.getByTestId('route-tab-mine').click();
                await expect(page.getByTestId('map-trip-' + uuid)).toBeVisible();
                await page.getByTestId('map-finder-close').click();
            }
            await page.getByTestId('map-layers').click();
            await page.getByTestId('map-layer-heatmap').click();
            await page.getByTestId('map-heat-friends').click();
            const cells = async () => (await sourceData(page, 'heat-cells'))?.features?.length ?? 0;
            await expect.poll(cells).toBeGreaterThan(0);
            await page.getByTestId('map-layers').click();
            expect(
                (await owner.page.request.delete(path + '/' + (await grant.json()).shares[0].id, { headers })).status(),
            ).toBe(204);
            await page.getByTestId('map-find').click();
            await page.getByTestId('route-tab-mine').click();
            await expect(page.getByTestId('map-trip-' + uuid)).toHaveCount(0);
            await expect.poll(cells).toBe(0);
        });
    });

test('a later finder read trims receipts from concurrent tabs back to sixteen', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const viewer = await group.person();
        await stack.sql(`INSERT INTO shared_list_receipts(viewer,through_at,visible)
          SELECT ${viewer.id},statement_timestamp()-n*interval '1 second',pg_current_snapshot() FROM generate_series(1,16) n;
          CREATE FUNCTION overlap_lists() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$;
          CREATE TRIGGER overlap_lists BEFORE INSERT ON shared_list_receipts FOR EACH ROW EXECUTE FUNCTION overlap_lists()`);
        const count = async () =>
            Number(await stack.sql(`SELECT count(*) FROM shared_list_receipts WHERE viewer=${viewer.id}`));
        const read = async () => expect((await viewer.page.request.get('/account/trips/shared')).status()).toBe(200);
        await Promise.all([read(), read(), read(), read()]);
        const concurrent = await count();
        console.info('Finder receipts after four simultaneous reads', concurrent);
        expect(concurrent).toBeLessThanOrEqual(19);
        await read();
        expect(await count()).toBe(16);
    });
});

for (const held of ['trip_shares', 'update_outbox'])
    test(`expiry while a new covering share is held starts a fresh unread interval (${held})`, async ({ browser }) => {
        await isolated(browser, async (stack, group) => {
            const owner = await group.person();
            const viewer = await group.person();
            await request(owner, viewer);
            await request(viewer, owner);
            const uuid = randomUUID();
            await seedTrip(owner.page, uuid, 'Coverage gap', routeFrom(START));
            const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
            const path = '/account/trips/' + uuid;
            const pair = (await (await owner.page.request.get('/account/friends')).json()).friendships[0].id;
            expect(
                (
                    await owner.page.request.post(path + '/shares', {
                        headers,
                        data: { kind: 'friend', friends: [pair], hide_ends_m: 0 },
                    })
                ).status(),
            ).toBe(201);
            const activity = async () => (await (await viewer.page.request.get('/account/activity')).json()).items;
            const previous = (await activity())[0].id;
            expect(
                (
                    await viewer.page.request.post('/account/activity/' + previous + '/read', {
                        headers: { 'X-XSRF-TOKEN': await xsrf(viewer.page) },
                    })
                ).status(),
            ).toBe(204);
            expect((await activity())[0].read).toBe(true);
            await stack.sql(`CREATE FUNCTION hold_group() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_advisory_xact_lock(9385); PERFORM pg_sleep(2); RETURN NULL; END $$;
            CREATE TRIGGER z_pause AFTER INSERT ON ${held} FOR EACH ROW EXECUTE FUNCTION hold_group();
            UPDATE trip_shares SET expires_at=clock_timestamp()+interval '1 second'`);
            const grant = owner.page.request.post(path + '/shares', {
                headers,
                data: { kind: 'all_friends', hide_ends_m: 100 },
            });
            await pausedTransaction(stack);
            await expect
                .poll(async () => (await viewer.page.request.get(path)).status(), { intervals: [100] })
                .toBe(404);
            expect(await activity()).toEqual([]);
            expect((await grant).status()).toBe(201);
            const fresh = await activity();
            expect(fresh).toHaveLength(1);
            expect(fresh[0].id).not.toBe(previous);
            expect(fresh[0].read).toBe(false);
        });
    });

test('a persistently failing middle session never starves later sessions or replays earlier ones', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        const viewer = await group.person();
        const pages = [viewer.page, await viewer.anotherSession(), await viewer.anotherSession()];
        const held = await Promise.all(pages.map(hold));
        const targets: string[] = [];
        let retry = true;
        const relay = httpServer(async (req, reply) => {
            let body = '';
            for await (const chunk of req) body += chunk;
            const [target] = JSON.parse(body).channels;
            targets.push(target);
            if (retry && targets[1] === target) {
                reply.writeHead(503).end();
                return;
            }
            const published = await fetch('http://127.0.0.1:' + stack.broker + req.url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
            });
            reply.writeHead(published.status).end(await published.text());
        }).listen(0, '127.0.0.1');
        try {
            await once(relay, 'listening');
            const address = relay.address();
            if (!address || typeof address === 'string') throw new Error('No relay port');
            await stack.sql(`INSERT INTO update_outbox(recipients) VALUES (ARRAY[${viewer.id}])`);
            stack.worker(String(address.port));
            await expect.poll(() => targets.length).toBeGreaterThanOrEqual(4);
            expect(new Set(targets.slice(0, 3)).size).toBe(3);
            expect(targets[3]).toBe(targets[1]);
            expect(held.find((session) => session.channel === targets[1])!.events.changes()).toHaveLength(0);
            retry = false;
            await expect
                .poll(() => held.map((session) => session.events.changes().length), { timeout: 9000 })
                .toEqual([1, 1, 1]);
            await expect.poll(() => stack.sql('SELECT count(*) FROM update_outbox')).toBe('0');
        } finally {
            relay.close();
            relay.closeAllConnections();
        }
    });
});

test('a conditional edit rolls back when deferred publication crosses the deadline', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const owner = await group.person();
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Deferred edit', routeFrom(START));
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const path = '/account/trips/' + uuid + '/shares';
        const grant = await owner.page.request.post(path, {
            headers,
            data: { kind: 'all_friends', hide_ends_m: 500, gpx: false },
        });
        const id = (await grant.json()).shares[0].id;
        await stack.sql(`UPDATE trip_shares SET expires_at=clock_timestamp()+interval '1 second';
          CREATE FUNCTION pause_publication() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_sleep(1.5); RETURN NULL; END $$;
          CREATE TRIGGER pause_publication AFTER INSERT ON update_outbox FOR EACH ROW EXECUTE FUNCTION pause_publication()`);
        const edit = await owner.page.request.patch(path + '/' + id, {
            headers,
            data: { expected_hide_ends_m: 500, expected_gpx: false, hide_ends_m: 0 },
        });
        expect(edit.status()).toBe(412);
        expect(await stack.sql('SELECT hide_ends_m FROM trip_shares')).toBe('500');
    });
});

test('an existing finite grant expires after publication is enabled without creating old activity', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        const owner = await group.person();
        const viewer = await group.person();
        await request(owner, viewer);
        await request(viewer, owner);
        const uuid = randomUUID();
        await seedTrip(owner.page, uuid, 'Before transport', routeFrom(START));
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        expect(
            (
                await owner.page.request.post('/account/trips/' + uuid + '/shares', {
                    headers,
                    data: { kind: 'all_friends' },
                })
            ).status(),
        ).toBe(201);
        await stack.sql(`SET turlink.updates='off';
            DELETE FROM jobs; DELETE FROM social_activity; DELETE FROM update_outbox;
            UPDATE trip_shares SET expires_at=clock_timestamp()+interval '4 seconds'`);
        expect(await stack.sql('SELECT count(*) FROM update_outbox')).toBe('0');
        const events = observe(viewer.page);
        await viewer.page.goto('/kart');
        await expect.poll(events.joined, JOINING).toBe(1);
        await expect(viewer.page.getByTestId('map-find-badge')).toHaveText('1');
        stack.worker();
        await expect(viewer.page.getByTestId('map-find-badge')).toHaveCount(0, { timeout: 8500 });
        expect(await stack.sql('SELECT count(*) FROM social_activity')).toBe('0');
        expect(events.changes()).toHaveLength(1);
    });
});

test('the DEV invitation recovers status and focus on both narrow Friends surfaces', async ({ browser }) => {
    await isolated(
        browser,
        async (stack, group) => {
            const viewer = await group.person();
            const page = viewer.page;
            await page.setViewportSize({ width: 320, height: 720 });
            const fits = (section: HTMLElement) =>
                section.scrollWidth <= section.clientWidth &&
                Array.from(section.querySelectorAll('button')).every(
                    (button) => button.getBoundingClientRect().right <= section.getBoundingClientRect().right,
                );
            await page.goto('/es/venner');
            await expect(page.getByTestId('friends-empty')).toBeVisible();
            await expect(page.getByTestId('friends-invite-preview')).toHaveCount(0);
            await page.getByTestId('friends-invite').click();
            const preview = page.getByTestId('friends-invite-preview');
            const status = page.getByTestId('friends-invite-status');
            const send = preview.getByTestId('friends-invite-send');
            const check = preview.getByTestId('friends-invite-check');
            await expect(preview).toContainText('Prueba TurLink');
            await expect(preview).toContainText('invitation@turlink.invalid');
            await expect(preview).toContainText('https://turlink.no/es');
            expect(await page.getByTestId('friends-invitation').evaluate(fits)).toBe(true);
            expect(await stack.sql('SELECT count(*) FROM friend_mail_deliveries')).toBe('0');

            const misplaced = await page.request.post('/account/friend-invitation/es', {
                headers: { 'X-Expected-Account': String(viewer.id), 'Sec-Fetch-Site': 'cross-site' },
            });
            expect(misplaced.status()).toBe(403);
            await page.route(
                '**/account/friend-invitation/es',
                async (route) => {
                    expect(route.request().method()).toBe('POST');
                    expect((await route.fetch()).status()).toBe(202);
                    await route.abort();
                },
                { times: 1 },
            );
            await send.focus();
            await page.keyboard.press('Enter');
            await expect(status).toContainText('No se pudo comprobar la entrega');
            await expect(check).toBeFocused();
            await expect(send).toHaveCount(0);

            await page.route('**/account/friend-invitation/es', (route) => route.fulfill({ status: 429 }), {
                times: 1,
            });
            await page.keyboard.press('Enter');
            await expect(status).toContainText('Demasiados');
            await expect(check).toBeFocused();
            await page.route('**/account/friend-invitation/es', (route) => route.fulfill({ status: 404 }), {
                times: 1,
            });
            await page.keyboard.press('Enter');
            await expect(status).toHaveText('El correo de prueba no está disponible.');
            await expect(check).toBeFocused();
            await page.keyboard.press('Enter');
            await expect(status).toHaveText('La invitación está en cola.');
            await stack.sql("UPDATE friend_mail_deliveries SET state='failed'");
            await page.keyboard.press('Enter');
            await expect(status).toHaveText('No se pudo entregar la invitación.');
            await expect(status).toBeFocused();

            await stack.sql("UPDATE friend_mail_deliveries SET state='uncertain'");
            await page.route(
                '**/es/map/friends-texts',
                async (route) => {
                    const response = await route.fetch();
                    const messages = await response.json();
                    delete messages['friends_invite.uncertain'];
                    await route.fulfill({ response, json: messages });
                },
                { times: 1 },
            );
            await page.goto('/es/kart');
            await page.getByTestId('map-friends').click();
            const panel = page.getByTestId('map-friends-panel');
            const retry = panel.getByTestId('map-friends-retry');
            await expect(retry).toBeVisible();
            await retry.click();
            await expect(panel.getByTestId('friends-empty')).toBeVisible();
            await panel.getByTestId('friends-invite').click();
            await expect(panel.getByTestId('friends-invite-preview')).toContainText('Prueba TurLink');
            await expect(panel.getByTestId('friends-invite-status')).toContainText('Es posible que');
            await expect(panel.getByTestId('friends-invite-send')).toHaveCount(0);
            expect(await panel.getByTestId('friends-invitation').evaluate(fits)).toBe(true);
            expect(await stack.sql("SELECT count(*) FROM friend_mail_deliveries WHERE locale='es'")).toBe('1');
        },
        await freePort(),
    );
});

test('a duplicate live offer replays its receipt when a queued deletion wins the owner lock', async ({ browser }) => {
    await isolated(browser, async (stack, group) => {
        const owner = await group.person();
        const peer = await group.person();
        const deleting = await owner.anotherSession();
        const retrying = await owner.anotherSession();
        const path = '/account/trips/' + randomUUID();
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const live_secret = randomBytes(32).toString('base64url');
        const created = await owner.page.request.put(path + '?revision=1', {
            headers,
            data: { started_at_ms: Date.now(), live_secret },
        });
        expect(created.status()).toBe(201);
        const { generation, revision } = await created.json();
        const { epoch, version } = await (await owner.page.request.get(path + '/live')).json();
        const data = {
            username: peer.username,
            operation: randomUUID(),
            live_secret,
            generation,
            revision,
            epoch,
            version,
            next_seq: 0,
            share_from_start: true,
        };
        const offer = path + '/live/requests';
        const removeHeaders = { 'X-XSRF-TOKEN': await xsrf(deleting) };
        const retryHeaders = { 'X-XSRF-TOKEN': await xsrf(retrying) };
        const waiting = () =>
            stack.sql(
                "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
            );
        // Hold the original receipt uncommitted. Both waiters must pass their initial read before it commits.
        await stack.sql(`CREATE FUNCTION pause_offer() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN PERFORM pg_advisory_xact_lock(9385); PERFORM pg_sleep(3); RETURN NULL; END $$;
          CREATE TRIGGER z_pause AFTER INSERT ON live_grants FOR EACH ROW EXECUTE FUNCTION pause_offer()`);
        const original = owner.page.request.post(offer, { headers, data });
        await pausedTransaction(stack);
        const deletion = deleting.request.delete(path, { headers: removeHeaders });
        await expect.poll(waiting).toBe('1');
        const duplicate = retrying.request.post(offer, { headers: retryHeaders, data });
        await expect.poll(waiting).toBe('2');
        const first = await original;
        expect(first.status()).toBe(201);
        expect((await deletion).status()).toBe(204);
        const replay = await duplicate;
        expect(replay.status()).toBe(201);
        expect(await replay.json()).toEqual(await first.json());
        expect(await stack.sql('SELECT count(*) FROM friendships')).toBe('1');
        expect(await stack.sql('SELECT count(*) FROM live_grants')).toBe('0');
        expect(await stack.sql('SELECT count(*) FROM live_request_receipts')).toBe('1');
        expect(
            (await owner.page.request.post(offer, { headers, data: { ...data, operation: randomUUID() } })).status(),
        ).toBe(404);
    });
});

async function serveRecorder(context: BrowserContext) {
    // Serve only the recorder modules to this isolated context. No page exposes a test API.
    const modules = readdirSync('resources/js/record');
    await context.route('**/__record/**', async (route) => {
        const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
        if (name === 'index')
            return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Recorder test</title>' });
        if (name === 'geometry')
            return route.fulfill({
                contentType: 'text/javascript',
                body: stripTypeScriptTypes(readFileSync('resources/js/trips/geometry.ts', 'utf8')),
            });
        // The folder decides, not a list here: one import that a list forgets fails every test that loads the module.
        if (!modules.includes(name + '.ts')) return route.abort();
        const code = readFileSync('resources/js/record/' + name + '.ts', 'utf8');
        await route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(code) });
    });
}

test('two independent tabs show the committed upload setting on startup and recovery without storage events', async ({
    browser,
}) => {
    await isolated(browser, async (_stack, group) => {
        const { page } = await group.person();
        await serveRecorder(page.context());
        const opened = page.waitForEvent('popup');
        await page.evaluate(() => {
            window.open('/__record/index');
        });
        const other = await opened;
        await other.waitForLoadState();
        const settings = await other.evaluateHandle(async () => {
            const base = location.origin + '/__record/record/';
            const { idbStore, recordUploadMode } = await import(base + 'store');
            const { createSyncLock, uploadsAllowed } = await import(base + 'browser');
            createSyncLock();
            if (!(await uploadsAllowed())) throw new Error('initial upload permit');
            const store = await idbStore();
            localStorage.setItem('turlink-record', JSON.stringify({ upload: 'live' }));
            return (mode: string) => recordUploadMode(store, mode);
        });
        await settings.evaluate((choose) => choose('after'));
        await page.goto('/kart');
        await page.getByTestId('map-menu').click();
        await page.getByTestId('map-menu-settings').click();
        const upload = page.getByTestId('map-setting-upload');
        await expect(upload).toHaveValue('after');
        await settings.evaluate((choose) => choose('live'));
        await expect(upload).toHaveValue('live');
        await settings.evaluate((choose) => choose('never'));
        await other.close();
        await expect(upload).toHaveValue('never');
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem('turlink-record')!).upload)).toBe('live');
    });
});

test('two independent tabs serialize a zone commit through dispatch and release before the network answers', async ({
    page,
    context,
}) => {
    await serveRecorder(context);
    const other = await context.newPage();
    await Promise.all([page.goto('/__record/index'), other.goto('/__record/index')]);
    const control = await page.evaluateHandle(async () => {
        const base = location.origin + '/__record/record/';
        const { dispatch } = await import(base + 'dispatch');
        const { idbStore } = await import(base + 'store');
        const store = await idbStore();
        let validate!: () => void;
        let respond!: () => void;
        const wait = new Promise<void>((resolve) => (validate = resolve));
        const network = new Promise<void>((resolve) => (respond = resolve));
        let sent = false;
        const result = dispatch(
            async () => {
                await wait;
                return (await store.zones()).length === 0;
            },
            async () => {
                sent = true;
                await network;
                return { status: 200 };
            },
        );
        return { validate, respond, sent: () => sent, result };
    });
    const lock = (queue: 'held' | 'pending') =>
        page.evaluate(
            async (queue) =>
                (await navigator.locks.query())[queue]?.some((entry) => entry.name === 'turlink-record-privacy'),
            queue,
        );
    await expect.poll(() => lock('held')).toBe(true);
    const saved = other.evaluate(async () => {
        const base = location.origin + '/__record/record/';
        const { idbStore } = await import(base + 'store');
        const store = await idbStore();
        await store.putZone({ id: 1, lat: 60, lon: 10, radius: 300, shift: { bearing: 180, fraction: 0.45 } });
    });
    await expect.poll(() => lock('pending')).toBe(true);
    await control.evaluate((it) => it.validate());
    await saved;
    expect(await control.evaluate((it) => it.sent())).toBe(true);
    await control.evaluate((it) => it.respond());
    expect(await control.evaluate((it) => it.result)).toEqual({ status: 200 });
});

for (const locks of [true, false])
    test(`two independent tabs reject a legacy v1 zone commit during the final read, Web Locks ${locks}`, async ({
        page,
        context,
    }) => {
        await serveRecorder(context);
        const other = await context.newPage();
        await Promise.all([page.goto('/__record/index'), other.goto('/__record/index')]);
        const race = await page.evaluateHandle(async (locks) => {
            if (!locks) Object.defineProperty(navigator, 'locks', { value: undefined });
            const base = location.origin + '/__record/record/';
            const { idbStore } = await import(base + 'store');
            const { createSync } = await import(base + 'sync');
            const { createSyncLock } = await import(base + 'browser');
            const store = await idbStore();
            await store.putTrip({
                uuid: 'legacy',
                owner: 'a7',
                running: true,
                created: true,
                nextSeq: 0,
                pendingDeletes: [],
            });
            await store.queueAppend('legacy', { n: 0, point: { lat: 60, lon: 10, t: 1000 } });
            let resume!: () => void;
            let captured!: () => void;
            const wait = new Promise<void>((resolve) => (resume = resolve));
            const ready = new Promise<void>((resolve) => (captured = resolve));
            const zones = store.zones;
            store.zones = async () => {
                const snapshot = await zones();
                if ((await store.trip('legacy')).maybeSentTo) {
                    captured();
                    await wait;
                }
                return snapshot;
            };
            let sent = false;
            const sync = createSync({
                store,
                owner: () => 'a7',
                mode: () => 'live',
                now: Date.now,
                lock: createSyncLock(),
                gate: async (_: unknown, zones: unknown[]) => () => zones.length > 0,
                api: {
                    points: async () => {
                        sent = true;
                        return { status: 0 };
                    },
                },
            });
            const done = sync.flush();
            return { ready, resume, done, sent: () => sent };
        }, locks);
        await race.evaluate((it) => it.ready);
        await other.evaluate(
            () =>
                new Promise<void>((resolve, reject) => {
                    const open = indexedDB.open('turlink-record', 1);
                    open.onerror = () => reject(open.error);
                    open.onsuccess = () => {
                        const transaction = open.result.transaction('zones', 'readwrite');
                        transaction
                            .objectStore('zones')
                            .put({ id: 1, lat: 60, lon: 10, radius: 300, shift: { bearing: 0, fraction: 0.4 } });
                        transaction.oncomplete = () => {
                            open.result.close();
                            resolve();
                        };
                    };
                }),
        );
        await race.evaluate((it) => it.resume());
        await race.evaluate((it) => it.done);
        expect(await race.evaluate((it) => it.sent())).toBe(false);
    });

for (const scenario of [
    'stop',
    'never',
    'after',
    'later confirmation',
    'final consent',
    'final lease',
    'final points',
    'final points retry',
    'stop at quota',
    'stop on read-only storage',
    'blocked never',
    'blocked after',
] as const)
    test(`two independent tabs cancel first consent on ${scenario} when localStorage refuses writes`, async ({
        page,
        context,
    }) => {
        const action = scenario.endsWith('never') ? 'never' : scenario.endsWith('after') ? 'after' : 'stop';
        await serveRecorder(context);
        const second = await context.newPage();
        const open = async (tab: Page, seed: boolean) => {
            await tab.goto('/__record/index');
            return tab.evaluateHandle(async (seed) => {
                const base = location.origin + '/__record/record/';
                const { idbStore, recordUploadMode } = await import(base + 'store');
                const { createSync } = await import(base + 'sync');
                const { createSyncLock, createTabLock } = await import(base + 'browser');
                if (seed && !(await createTabLock().acquire())) throw new Error('recording lock');
                const store = await idbStore();
                if (seed)
                    await store.putTrip({
                        uuid: 'walk',
                        owner: 'a7',
                        running: true,
                        created: true,
                        nextSeq: 0,
                        pendingDeletes: [],
                        device: { secret: 'test', generation: 'g', revision: 'r', confirmed: 0 },
                    });
                Storage.prototype.setItem = () => {
                    throw new DOMException('full', 'QuotaExceededError');
                };
                const calls: string[] = [];
                let atFinal!: () => void;
                let continueSend!: () => void;
                const ready = new Promise<void>((resolve) => (atFinal = resolve));
                const proceed = new Promise<void>((resolve) => (continueSend = resolve));
                let retryPoints = false;
                const { dispatch } = await import(base + 'dispatch');
                let online = true;
                let now = Date.now();
                const put = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'put')!;
                const remove = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, 'delete')!;
                let resume!: () => void;
                const blocked = new Promise<void>((done) => (resume = done));
                const writable = () => {
                    Object.defineProperty(IDBObjectStore.prototype, 'put', put);
                    Object.defineProperty(IDBObjectStore.prototype, 'delete', remove);
                };
                let release!: () => void;
                let started!: () => void;
                const scanning = new Promise<void>((resolve) => (started = resolve));
                const held = new Promise<void>((resolve) => (release = resolve));
                const sync = createSync({
                    store,
                    owner: () => 'a7',
                    mode: () => 'live',
                    now: () => now,
                    lock: createSyncLock(),
                    gate: async () => {
                        started();
                        await held;
                        return () => false;
                    },
                    api: {
                        points: async (_: string, _points: unknown, _origin: unknown, check: unknown) => {
                            if (retryPoints) {
                                calls.push('csrf');
                                return (
                                    (await dispatch(check, async () => {
                                        calls.push('retry');
                                        return { status: 0 };
                                    })) ?? { status: 0, retryCancelled: true }
                                );
                            }
                            calls.push('points');
                            return { status: 200, body: { accepted: 1, next_seq: 1, revision: 'next' } };
                        },
                        live: async (_: string, action: string) => {
                            calls.push(action);
                            if (!online) return { status: 0 };
                            if (action === 'audience' || action === 'replace')
                                return {
                                    status: 200,
                                    body: {
                                        generation: 'g',
                                        audience: [{ id: 7, state: 'accepted' }],
                                        version: 'new',
                                        epoch: 1,
                                        consent_epoch: 1,
                                        active: true,
                                        pulse: 0,
                                    },
                                };
                            return { status: action === 'stop' ? 204 : 200 };
                        },
                    },
                });
                return {
                    calls,
                    ready,
                    continueSend,
                    arm: (retry: boolean) => {
                        retryPoints = retry;
                        const submit = store.atDispatch;
                        let remaining = retry ? 2 : 1;
                        store.atDispatch = async (...args: unknown[]) => {
                            if (--remaining === 0) {
                                atFinal();
                                await proceed;
                            }
                            return submit(...args);
                        };
                    },
                    fence: async () => {
                        const trip = await store.trip('walk');
                        return {
                            cancelled: trip.cancelledConsent,
                            preparing: trip.publication?.preparing,
                            stopping: trip.publication?.stopping,
                            permit: await store.meta('live-permit-walk'),
                        };
                    },
                    delayStop: () => {
                        const exclusive = sync.exclusive.bind(sync);
                        sync.exclusive = async (work: unknown) => {
                            atFinal();
                            await proceed;
                            return exclusive(work);
                        };
                        return sync.stopSharing('walk');
                    },
                    choose: () => recordUploadMode(store, 'live'),
                    flush: () => sync.flush(),
                    queue: () => store.queueAppend('walk', { n: 0, point: { t: now, lat: 60, lon: 10 } }),
                    hold: () => sync.exclusive(() => blocked),
                    resume,
                    restore: () => {
                        writable();
                        online = true;
                    },
                    offlineAndFull: (readOnly: boolean) => {
                        online = false;
                        const reject = () => {
                            throw new DOMException('full', 'QuotaExceededError');
                        };
                        IDBObjectStore.prototype.put = reject;
                        if (readOnly) IDBObjectStore.prototype.delete = reject;
                    },
                    reconnect: (restored: boolean) => {
                        online = true;
                        if (restored) writable();
                        now += 21000;
                        return sync.zonesChanged();
                    },
                    scanning,
                    release,
                    share: () =>
                        sync.shareWalk(
                            'walk',
                            { epoch: 0, version: 'v', generation: 'g' },
                            { mode: 'selected', friends: [7] },
                        ),
                    stop: () => sync.stopSharing('walk'),
                    verify: () => sync.zonesChanged(),
                    mode: async (value: string) => {
                        await recordUploadMode(store, value).catch(() => {});
                        await sync.zonesChanged();
                        return { status: 204 };
                    },
                    zone: async (enabled: boolean) =>
                        enabled
                            ? store.putZone({
                                  id: 1,
                                  lat: 60,
                                  lon: 10,
                                  radius: 300,
                                  shift: { bearing: 180, fraction: 0.45 },
                              })
                            : store.deleteZone(1),
                    capture: async () => {
                        const { createRecorder } = await import(base + 'recorder');
                        let accept!: (fix: unknown) => void;
                        const t = 1000;
                        const recorder = createRecorder({
                            store,
                            owner: () => 'a7',
                            uuid: () => 'position',
                            now: () => t,
                            geo: {
                                watch: (callback: (fix: unknown) => void) => {
                                    accept = callback;
                                    return () => {};
                                },
                            },
                            wake: { acquire: async () => {}, release: () => {} },
                            lock: { acquire: async () => true, release: () => {} },
                            distance: () => 0,
                            settings: () => ({ interval: 5 }),
                            lang: () => 'en',
                            utcOffsetS: () => 0,
                        });
                        await recorder.start();
                        accept({ t, lat: 60, lon: 10 });
                        await recorder.idle();
                        return {
                            captured: (await store.fixes('position'))[0].hidden,
                            queued: await store.queueLength('position'),
                        };
                    },
                };
            }, seed);
        };
        const recorder = await open(page, true);
        const owner = await open(second, false);
        if (scenario === 'later confirmation') {
            const stopped = owner.evaluate((it) => it.delayStop());
            await owner.evaluate((it) => it.ready);
            expect((await recorder.evaluate((it) => it.fence())).cancelled).toBeTruthy();
            await recorder.evaluate((it) => it.release());
            expect((await recorder.evaluate((it) => it.share())).status).toBe(200);
            await owner.evaluate((it) => it.continueSend());
            expect((await stopped).status).toBe(412);
            await recorder.evaluate((it) => it.reconnect(true));
            expect(await recorder.evaluate((it) => it.calls)).toEqual(['replace', 'audience', 'lease']);
            expect(await owner.evaluate((it) => it.calls)).toEqual([]);
            return;
        }
        if (scenario.startsWith('final')) {
            await recorder.evaluate((it) => it.release());
            if (scenario !== 'final consent') expect((await recorder.evaluate((it) => it.share())).status).toBe(200);
            if (scenario.includes('points')) await recorder.evaluate((it) => it.queue());
            await recorder.evaluate((it, retry) => it.arm(retry), scenario.endsWith('retry'));
            const sending = recorder.evaluate((it, step) => {
                if (step === 'final consent') return it.share();
                return step === 'final lease' ? it.reconnect(true) : it.flush();
            }, scenario);
            await recorder.evaluate((it) => it.ready);
            expect((await owner.evaluate((it) => it.fence())).permit).toBeTruthy();
            const stopping = owner.evaluate((it) => it.stop());
            await expect
                .poll(() => owner.evaluate((it) => it.fence()))
                .toMatchObject({
                    cancelled: expect.any(String),
                    preparing: false,
                    stopping: true,
                    permit: undefined,
                });
            await recorder.evaluate((it) => it.continueSend());
            await sending;
            expect((await stopping).status).toBe(204);
            const calls = [...(await recorder.evaluate((it) => it.calls)), ...(await owner.evaluate((it) => it.calls))];
            expect(calls).toEqual(
                scenario === 'final consent'
                    ? ['stop']
                    : scenario === 'final lease'
                      ? ['replace', 'audience', 'stop']
                      : scenario.endsWith('retry')
                        ? ['replace', 'csrf', 'stop']
                        : ['replace', 'stop'],
            );
            return;
        }
        // Both stores refuse all changes while consent waits to enter sync.
        const held = recorder.evaluate((it) => it.hold());
        await expect
            .poll(() =>
                page.evaluate(async () =>
                    (await navigator.locks.query()).held?.some((lock) => lock.name === 'turlink-sync'),
                ),
            )
            .toBe(true);
        const waiting = recorder.evaluate((it) => it.share());
        await expect
            .poll(() =>
                page.evaluate(async () =>
                    (await navigator.locks.query()).held?.some((lock) => lock.name?.startsWith('turlink-live-')),
                ),
            )
            .toBe(true);
        await owner.evaluate((it) => it.offlineAndFull(true));
        const cancelled = owner.evaluate((it, action) => (action === 'stop' ? it.stop() : it.mode(action)), action);
        await expect
            .poll(() =>
                second.evaluate(async () =>
                    (await navigator.locks.query()).pending?.some((lock) => lock.name === 'turlink-sync'),
                ),
            )
            .toBe(true);
        await recorder.evaluate((it) => it.resume());
        await held;
        await cancelled;
        expect((await waiting).status).toBe(412);
        await owner.evaluate((it) => it.restore());
        if (action !== 'stop') await owner.evaluate((it) => it.mode('live'));
        const grant = recorder.evaluate((it) => it.share());
        await recorder.evaluate((it) => it.scanning);
        const stop = owner.evaluate((it, action) => (action === 'stop' ? it.stop() : it.mode(action)), action);
        await expect
            .poll(() =>
                second.evaluate(async () =>
                    (await navigator.locks.query()).pending?.some((lock) => lock.name === 'turlink-sync'),
                ),
            )
            .toBe(true);
        await recorder.evaluate((it) => it.release());
        expect((await stop).status).toBe(204);
        expect((await grant).status).toBe(412);
        expect(await recorder.evaluate((it) => it.calls)).toEqual([]);
        if (action !== 'stop') {
            expect((await recorder.evaluate((it) => it.share())).status).toBe(412);
            await owner.evaluate((it) => it.mode('live'));
        }
        if (action === 'stop') {
            await owner.evaluate((it) => it.zone(true));
            const capture = await recorder.evaluate((it) => it.capture());
            await owner.evaluate((it) => it.zone(false));
            expect(capture).toEqual({ captured: true, queued: 0 });
        }
        // The interrupted decision is retired. Only the recording tab can make a fresh decision.
        expect((await recorder.evaluate((it) => it.share())).status).toBe(200);
        await owner.evaluate((it) => it.verify());
        expect(await owner.evaluate((it) => it.calls)).toEqual([]);
        if (scenario === 'stop at quota' || scenario === 'stop on read-only storage') {
            const readOnly = scenario === 'stop on read-only storage';
            await owner.evaluate((it, all) => it.offlineAndFull(all), readOnly);
            await recorder.evaluate((it, all) => it.offlineAndFull(all), readOnly);
            expect((await owner.evaluate((it) => it.stop())).status).toBe(0);
            await second.close();
            await recorder.evaluate((it) => it.reconnect(true));
            const calls = await recorder.evaluate((it) => it.calls);
            expect(calls).not.toContain('lease');
            expect(calls.at(-1)).toBe('stop');
            await recorder.evaluate((it) => it.queue());
            await recorder.evaluate((it) => it.flush());
            expect((await recorder.evaluate((it) => it.calls)).at(-1)).toBe('points');
        } else if (action !== 'stop') {
            // Neither store can tell the survivor to stop ordinary GPS, even once
            // the live grant has been withdrawn and writes work again.
            await recorder.evaluate((it) => it.queue());
            await owner.evaluate((it) => it.offlineAndFull(true));
            await recorder.evaluate((it) => it.offlineAndFull(true));
            if (scenario.startsWith('blocked')) {
                const fence = await page.evaluateHandle(() => {
                    let release!: () => void;
                    const gate = new Promise<void>((resolve) => (release = resolve));
                    const done = navigator.locks.request('turlink-record-privacy', () => gate);
                    return { release, done };
                });
                await owner.evaluate((it, mode) => {
                    void it.mode(mode);
                }, action);
                await expect
                    .poll(() =>
                        page.evaluate(async () =>
                            (await navigator.locks.query()).pending?.some(
                                (lock) => lock.name === 'turlink-record-privacy',
                            ),
                        ),
                    )
                    .toBe(true);
                expect(
                    await page.evaluate(async () =>
                        (await navigator.locks.query()).held?.some(
                            (lock) => lock.name === 'turlink-upload-permit' && lock.mode === 'shared',
                        ),
                    ),
                ).toBe(false);
                await second.close();
                await fence.evaluate((it) => it.release());
                await fence.evaluate((it) => it.done);
            } else {
                await owner.evaluate((it, mode) => it.mode(mode), action);
                await second.close();
            }
            await recorder.evaluate((it) => it.reconnect(true));
            await recorder.evaluate((it) => it.flush());
            await recorder.evaluate((it) => it.flush());
            const calls = await recorder.evaluate((it) => it.calls);
            expect(calls).not.toContain('lease');
            expect(calls).not.toContain('points');
            expect(calls.at(-1)).toBe('stop');
            const third = await context.newPage();
            const newcomer = await open(third, false);
            await newcomer.evaluate((it) => it.release());
            await newcomer.evaluate((it) => it.flush());
            expect(await newcomer.evaluate((it) => it.calls)).toEqual([]);
            // Delay the adopter's donor check after its provisional permit appears.
            // The donor must not close on that provisional acknowledgement.
            const adopted = await page.evaluateHandle(() => {
                const query = navigator.locks.query.bind(navigator.locks);
                let verified = false;
                navigator.locks.query = async () => {
                    const snapshot = await query();
                    if (snapshot.held?.filter((lock) => lock.name === 'turlink-upload-permit').length === 2) {
                        navigator.locks.query = query;
                        await new Promise((resolve) => setTimeout(resolve, 60));
                        verified = true;
                        return query();
                    }
                    return snapshot;
                };
                return () => verified;
            });
            await newcomer.evaluate((it) => it.choose());
            expect(await adopted.evaluate((verified) => verified())).toBe(true);
            await third.close();
            await recorder.evaluate((it) => it.flush());
            expect((await recorder.evaluate((it) => it.calls)).at(-1)).toBe('points');
        } else {
            await owner.evaluate((it) => it.release());
            await owner.evaluate((it) => it.reconnect(true));
            expect(await owner.evaluate((it) => it.calls)).toEqual([]);
            await recorder.evaluate((it) => it.reconnect(true));
            expect(await recorder.evaluate((it) => it.calls)).toEqual(['replace', 'audience', 'lease']);
            await page.close();
            // The browser lets go of a closed page's locks a moment later, and until then the walk still has its recorder.
            await expect
                .poll(() =>
                    second.evaluate(async () =>
                        (await navigator.locks.query()).held?.some((lock) => lock.name === 'turlink-recording'),
                    ),
                )
                .toBe(false);
            await owner.evaluate((it) => it.reconnect(true));
            expect(await owner.evaluate((it) => it.calls)).toEqual(['stop']);
        }
    });

test('a verified append overlapping withdrawal cannot revive the old snapshot through a late worker', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        const owner = await group.person();
        const peer = await group.person();
        const deleting = await owner.anotherSession();
        await request(owner, peer);
        await request(peer, owner);
        const pair = (await (await owner.page.request.get('/account/friends')).json()).friendships[0].id;
        const uuid = randomUUID();
        const path = '/account/trips/' + uuid;
        const get = '/account/live/' + uuid;
        const headers = { 'X-XSRF-TOKEN': await xsrf(owner.page) };
        const removeHeaders = { 'X-XSRF-TOKEN': await xsrf(deleting) };
        const live_secret = randomBytes(32).toString('base64url');
        const started_at_ms = Date.now() - 5000;
        const created = await owner.page.request.put(path + '?revision=1', {
            headers,
            data: { started_at_ms, live_secret },
        });
        expect(created.status()).toBe(201);
        const { generation, revision } = await created.json();
        const { epoch, version } = await (await owner.page.request.get(path + '/live')).json();
        const grant = await owner.page.request.put(path + '/live', {
            headers,
            data: {
                mode: 'selected',
                friends: [pair],
                live_secret,
                generation,
                revision,
                epoch,
                version,
                next_seq: 0,
                share_from_start: true,
            },
        });
        expect(grant.status()).toBe(200);
        const before = await (await peer.page.request.get(get)).json();
        expect(before.position).toBeNull();
        const cursor =
            get + '/changes?source=' + before.source + '&epoch=' + before.epoch + '&since=' + before.projection_version;
        const subscriber = await hold(peer.page);
        // A sequence change is visible across transactions. Release the append only
        // after PostgreSQL shows the independent withdrawal waiting on the writer.
        await stack.sql(`DELETE FROM update_outbox; DELETE FROM jobs;
            CREATE SEQUENCE release_append;
            CREATE FUNCTION hold_append() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              PERFORM pg_advisory_xact_lock(9385);
              WHILE NOT (SELECT is_called FROM release_append) LOOP
                IF clock_timestamp() > statement_timestamp() + interval '15 seconds' THEN RAISE EXCEPTION 'append barrier timed out'; END IF;
                PERFORM pg_sleep(0.02);
              END LOOP;
              RETURN NULL;
            END $$;
            CREATE TRIGGER hold_append AFTER INSERT ON live_chunks FOR EACH ROW EXECUTE FUNCTION hold_append()`);
        const append = owner.page.request.post(path + '/points', {
            headers,
            data: {
                points: [{ seq: 0, t: started_at_ms, lat: 60, lon: 10 }],
                live_secret,
                live_revision: revision,
                live_epoch: before.epoch,
            },
        });
        await pausedTransaction(stack);
        const withdraw = deleting.request.delete(path + '/live', {
            headers: removeHeaders,
            data: { generation, epoch: before.epoch },
        });
        try {
            await expect
                .poll(() =>
                    stack.sql(
                        "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
                    ),
                )
                .toBe('1');
            const snapshot = await (await peer.page.request.get(cursor)).json();
            expect(snapshot.position).toBeNull();
            expect(snapshot.chunks).toEqual([]);
            expect(snapshot.projection_version).toBe(before.projection_version);
        } finally {
            await stack.sql("SELECT nextval('release_append')");
        }
        expect((await append).status()).toBe(200);
        expect((await withdraw).status()).toBe(204);
        expect((await peer.page.request.get(get)).status()).toBe(404);
        expect(
            await stack.sql('SELECT count(*) FROM live_sources WHERE dirty_at IS NOT NULL OR position IS NOT NULL'),
        ).toBe('0');
        expect(await stack.sql('SELECT count(*) FROM live_chunks')).toBe('0');
        stack.worker();
        await expect.poll(() => subscriber.events.changes().length).toBeGreaterThan(0);
        await expect.poll(() => stack.sql('SELECT count(*) FROM update_outbox')).toBe('0');
        expect((await peer.page.request.get(cursor)).status()).toBe(404);
        expect((await (await peer.page.request.get('/account/live')).json()).walks).toEqual([]);
    });
});

test('a real recording offers its trail without another GPS fix and withdraws it after an offline stop', async ({
    browser,
}) => {
    test.setTimeout(150_000);
    await isolated(browser, async (stack, group, broker) => {
        stack.worker();
        const { page: owner, username: ownerName } = await group.person();
        const { page: viewer, username, id: viewerId } = await group.person();
        const device = owner.context();
        const fix = await sensor(owner);
        // Give a denied detail a response body that never finishes. The status alone revokes the marker.
        await viewer.addInitScript(() => {
            const send = window.fetch.bind(window);
            window.fetch = async (...args) => {
                const response = await send(...args);
                if (response.status !== 404 || !new URL(response.url).pathname.startsWith('/account/live/'))
                    return response;
                return new Response(new ReadableStream(), { status: 404 });
            };
        });
        // No subscription and no new fixes needed at acceptance. HTTP alone must open the exact walk.
        await viewer.route('**/account/updates', (route) => route.fulfill({ status: 204 }));
        const events = observe(viewer);
        await Promise.all([owner.goto('/en/kart'), viewer.goto('/en/kart')]);
        await liveMapReady(viewer);
        await owner.getByTestId('map-record').click();
        await owner.getByTestId('map-zone-offer-skip').click();
        await expect(owner.getByTestId('map-numbers')).toBeVisible();
        await fix(0);
        await owner.waitForTimeout(2250);
        await fix(0.00015);
        await owner.waitForTimeout(2250);
        await owner.getByTestId('map-pause').click();
        await expect(owner.getByTestId('map-pause')).toHaveAttribute('data-state', 'paused');
        await owner.getByTestId('map-pause').click();
        await expect(owner.getByTestId('map-pause')).toHaveAttribute('data-state', 'recording');
        await fix(0.0003);
        await expect.poll(() => stack.sql('SELECT count(*) FROM trip_points'), { timeout: 25000 }).toBe('3');
        await owner.getByTestId('map-live-share').click();
        await owner.getByTestId('friend-add-toggle').click();
        const offer = owner.getByTestId('live-offer');
        await expect(offer).toBeVisible();
        await expect(offer).not.toBeChecked();
        await offer.check();
        await owner.keyboard.press('Escape');
        await owner.getByTestId('map-live-share').click();
        await expect(offer).not.toBeChecked();
        await owner.getByTestId('friends-add-field').fill(username);
        await offer.check();
        await owner.getByTestId('friends-add').click();
        await expect(owner.getByTestId('live-audience')).toContainText('Awaiting a reply');
        // "Stop sharing" has air above it.
        const air = await owner
            .getByTestId('live-audience')
            .locator('> .danger')
            .evaluate(
                (stop) =>
                    stop.getBoundingClientRect().top - stop.previousElementSibling!.getBoundingClientRect().bottom,
            );
        expect(air).toBeGreaterThanOrEqual(12);
        await owner.keyboard.press('Escape');
        await expect(owner.getByTestId('map-live-stop')).toBeVisible();
        await viewer.getByTestId('map-friends').click();
        const accept = viewer.locator('[data-testid^="friend-accept-"]');
        await expect(accept).toBeVisible();
        const observeFits = (page: Page) =>
            page.getByTestId('map-canvas').evaluateHandle((element) => {
                const map = (element as any)[Symbol.for('turlink.live-map')].map;
                const log = { fits: 0 };
                const fit = map.fitBounds.bind(map);
                map.fitBounds = (...args: unknown[]) => {
                    log.fits++;
                    return fit(...args);
                };
                return log;
            });
        const camera = await observeFits(viewer);
        const start = events.paths.length;
        const marker = viewer.getByTestId('live-friend-marker');
        let releaseBadges!: () => void;
        const lateBadges = new Promise<void>((done) => (releaseBadges = done));
        await viewer.route(
            '**/account/me',
            async (route) => {
                await lateBadges;
                await route.continue();
            },
            { times: 1 },
        );
        const pendingBadges = viewer.waitForRequest('**/account/me');
        const acceptance = '**/account/friends/*/conditional/accept';
        const acceptanceStarted = viewer.waitForRequest(acceptance).then(() => performance.now());
        const answered = viewer
            .waitForResponse(acceptance)
            .then((response) => ({ status: response.status(), at: performance.now() }));
        await accept.click();
        const receipt = await answered;
        expect(receipt.status).toBe(200);
        console.log('Acceptance HTTP to headers (ms)', (receipt.at - (await acceptanceStarted)).toFixed(2));
        await pendingBadges;
        try {
            // The page asks by itself without a socket, so a friend it has just read is not disconnected.
            await expect(marker.locator('small')).toHaveText(/ago/);
            await expect(marker.locator('small')).not.toHaveText(/Disconnected/);
            await expect.poll(() => camera.evaluate((log) => log.fits)).toBe(1);
            await expect(viewer.getByTestId('map-friends-panel')).toBeHidden();
        } finally {
            releaseBadges();
        }
        await expect(accept).toBeHidden();
        expect(
            await stack.sql(
                "SELECT jsonb_array_length(seg.value) FROM live_chunks CROSS JOIN LATERAL jsonb_array_elements(display->'segments') seg",
            ),
        ).toBe('2\n1');
        await expect
            .poll(() =>
                viewer
                    .getByTestId('map-canvas')
                    .evaluate(
                        (element) => !!(element as any)[Symbol.for('turlink.live-map')].map.getLayer('live-friend'),
                    ),
            )
            .toBe(true);
        const reads = events.paths.slice(start).filter((path) => path.startsWith('/account/live'));
        // The list and the one trail. The page's own question, every ten seconds, can fall in between.
        expect(reads.length).toBeGreaterThanOrEqual(2);
        expect(reads.length).toBeLessThanOrEqual(4);
        const geometry = async (page = viewer) => {
            const data = (await sourceData(page, 'live-friend')) as { coordinates?: number[][][] } | null;
            return data?.coordinates?.map((line) =>
                line.map(([lon, lat]) => [Number(lon.toFixed(6)), Number(lat.toFixed(6))]),
            );
        };
        const point = (offset: number) => [Number(START.lon.toFixed(6)), Number((START.lat + offset).toFixed(6))];
        const first = [point(0), point(0.00015)];
        await expect.poll(geometry).toEqual([first]);
        const markerOffset = async (offset: number, page = viewer) => {
            const projected = await projectOnScreen(page, { lon: START.lon, lat: START.lat + offset });
            const box = await page.getByTestId('live-friend-marker').boundingBox();
            return box ? Math.abs(box.y + box.height / 2 - projected.y) : Infinity;
        };
        await expect.poll(() => markerOffset(0.0003)).toBeLessThan(2);
        await fix(0.00045);
        await expect
            .poll(() => stack.sql('SELECT count(*) FROM trip_points WHERE seq >= 0'), { timeout: 25000 })
            .toBe('4');
        await expect
            .poll(
                () => stack.sql('SELECT count(*) FROM live_sources WHERE dirty_at IS NULL AND position IS NOT NULL'),
                { timeout: 15000 },
            )
            .toBe('1');
        await viewer.getByTestId('map-friends').click();
        const segmented = [first, [point(0.0003), point(0.00045)]];
        await expect.poll(geometry).toEqual(segmented);
        await expect.poll(() => markerOffset(0.00045)).toBeLessThan(2);
        await viewer.keyboard.press('Escape');
        // Asking for lost tiles again changes the base layer's parts in place, so the trail never leaves the map.
        const kept = await viewer.getByTestId('map-canvas').evaluate((element) => {
            const live = (element as any)[Symbol.for('turlink.live-map')];
            live.reload();
            return !!live.map.getLayer('live-friend');
        });
        expect(kept).toBe(true);
        await expect.poll(geometry).toEqual(segmented);
        // A graphics context that is lost and restored is what makes the style again, and the trail must be on the new one.
        const restored = await viewer.getByTestId('map-canvas').evaluate(async (element) => {
            const { map } = (element as any)[Symbol.for('turlink.live-map')];
            const loaded = new Promise<void>((done) => map.once('style.load', () => done()));
            const context = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
            map.once('webglcontextlost', () => setTimeout(() => context.restoreContext()));
            context.loseContext();
            await loaded;
            return !!map.getLayer('live-friend');
        });
        expect(restored).toBe(true);
        await expect.poll(geometry).toEqual(segmented);
        expect(await camera.evaluate((log) => log.fits)).toBe(1);
        // The acceptance receipt has two extra joins and an exact friendship predicate.
        const friendship = Number(
            (await stack.sql(`SELECT friendship_id FROM live_grants WHERE viewer_id=${viewerId}`)).trim(),
        );
        expect(Number.isSafeInteger(friendship) && friendship > 0).toBe(true);
        const receiptPlan = await stack.sql(`EXPLAIN (ANALYZE, COSTS OFF)
            SELECT g.friendship_id,t.uuid,s.display_id AS source,a.epoch
            FROM live_access(statement_timestamp()) a
            JOIN live_grants g ON g.trip_id=a.trip_id AND g.viewer_id=a.viewer_id AND g.epoch=a.epoch
            JOIN trips t ON t.id=a.trip_id JOIN live_sources s ON s.trip_id=a.trip_id
            WHERE a.viewer_id=${viewerId} AND g.friendship_id=${friendship} LIMIT 2`);
        console.log(
            'Acceptance receipt query',
            receiptPlan.split('\n').filter((line) => line.includes('Index Scan') || line.includes('Execution Time')),
        );
        const plan =
            await stack.sql(`EXPLAIN (ANALYZE, COSTS OFF) SELECT g.friendship_id FROM live_access(statement_timestamp()) a
            JOIN live_grants g ON g.trip_id=a.trip_id AND g.viewer_id=a.viewer_id AND g.epoch=a.epoch
            WHERE a.viewer_id=${viewerId} ORDER BY a.trip_id DESC LIMIT 100`);
        console.log(
            'live list relationship join',
            plan.split('\n').filter((line) => line.includes('live_grants') || line.includes('Execution Time')),
        );
        const fps = await viewer.getByTestId('map-canvas').evaluate(async (element) => {
            const map = (element as any)[Symbol.for('turlink.live-map')].map;
            const started = performance.now();
            let frames = 0;
            while (performance.now() - started < 1500) {
                await new Promise(requestAnimationFrame);
                map.panBy([1, 0], { duration: 0 });
                frames++;
            }
            return Math.round((1000 * frames) / (performance.now() - started));
        });
        console.log('Live map pan FPS', fps, 'acceptance HTTP reads', reads.length);
        await viewer.getByTestId('map-friends').click();
        const viewerActions = await openFriendActions(viewer, ownerName);
        await viewerActions.hide.click();
        await expect(viewerActions.more).toHaveAttribute('aria-expanded', 'false');
        await expect(marker).toHaveCount(0);
        await viewer.route('**/account/live/*', (route) => route.fulfill({ status: 404 }), { times: 1 });
        const denied = viewer.waitForResponse(
            (response) => response.status() === 404 && new URL(response.url()).pathname.startsWith('/account/live/'),
        );
        await viewer.getByTestId('live-show').click();
        await denied;
        await expect(viewer.getByTestId('live-show')).toHaveCount(0);
        await expect(marker).toHaveCount(0);
        expect(await camera.evaluate((log) => log.fits)).toBe(1);
        await viewer.getByTestId('friends-refresh').click();
        await viewer.locator('[data-testid^="friend-show-"]').click();
        await expect(marker).toBeVisible();
        await expect.poll(() => camera.evaluate((log) => log.fits)).toBe(2);
        await device.setOffline(true);
        await owner.getByTestId('map-live-stop').click();
        await expect(owner.getByTestId('map-live-share')).toHaveAccessibleName('Stop awaiting confirmation');
        await expect(owner.getByTestId('map-live-controls')).toContainText('Stop awaiting confirmation');
        await device.setOffline(false);
        await expect.poll(() => stack.sql('SELECT count(*) FROM live_grants'), { timeout: 15000 }).toBe('0');
        await expect(owner.getByTestId('map-live-stop')).toBeHidden();
        await viewer.getByTestId('map-friends').click();
        await expect(marker).toHaveCount(0);
        await expect(viewer.getByTestId('live-show')).toHaveCount(0);
        expect(await camera.evaluate((log) => log.fits)).toBe(2);

        // A new explicit selection is independent of the earlier offer. Its arrival never moves the viewer's map.
        await owner.getByTestId('map-live-share').click();
        const who = owner.locator('[data-testid^="live-recipient-"]');
        await expect(who).not.toBeChecked();
        await who.check();
        await owner.getByTestId('live-confirm').click();
        await expect(owner.getByTestId('live-audience')).toContainText('Sharing ends by');
        await viewer.getByTestId('friends-refresh').click();
        await expect(marker).toBeVisible();
        expect(await camera.evaluate((log) => log.fits)).toBe(2);

        // Standalone acceptance must offer an explicit, localized navigation with no location or identity in its URL.
        const peer = await group.person();
        await owner.getByTestId('friends-add-field').fill(peer.username);
        await offer.check();
        await owner.getByTestId('friends-add').click();
        await expect(owner.getByTestId('live-audience')).toContainText('Awaiting a reply');
        await owner.keyboard.press('Escape');
        const visitFromFriends = async (page: Page, move = false) => {
            await page.goto('/en/venner');
            await page.locator('[data-testid^="friend-accept-"]').click();
            const show = page.getByTestId('friends-show-on-map');
            await expect(show).toBeVisible();
            await page.getByTestId('friends-refresh').click();
            await expect(show).toBeVisible();
            let release!: () => void;
            const held = new Promise<void>((done) => (release = done));
            await page.route(
                '**/account/me',
                async (route) => {
                    await held;
                    await route.continue();
                },
                { times: 1 },
            );
            await show.click();
            await expect(page).toHaveURL(stack.origin + '/en/kart');
            await liveMapReady(page);
            const observed = await observeFits(page);
            if (move) {
                const center = () =>
                    page
                        .getByTestId('map-canvas')
                        .evaluate((element) => (element as any)[Symbol.for('turlink.live-map')].map.getCenter().lng);
                const before = await center();
                await page.getByTestId('map-canvas').locator('canvas.maplibregl-canvas').press('ArrowRight');
                await expect.poll(center).not.toBe(before);
            }
            release();
            await expect(page.getByTestId('map-friends-panel')).toHaveCount(0);
            await expect(page.getByTestId('live-friend-marker')).toBeVisible();
            return observed;
        };
        const peerCamera = await visitFromFriends(peer.page);
        await expect.poll(() => peerCamera.evaluate((log) => log.fits)).toBe(1);
        await expect
            .poll(() =>
                peer.page
                    .getByTestId('map-canvas')
                    .evaluate(
                        (element) => !!(element as any)[Symbol.for('turlink.live-map')].map.getLayer('live-friend'),
                    ),
            )
            .toBe(true);
        // A connected viewer follows new positions automatically while the panel stays closed.
        await fix(0.0006);
        await expect.poll(() => markerOffset(0.0006, peer.page), { timeout: 25000 }).toBeLessThan(2);
        expect(await peerCamera.evaluate((log) => log.fits)).toBe(1);
        await peer.page.getByTestId('map-friends').click();
        const peerActions = await openFriendActions(peer.page, ownerName);
        await peerActions.hide.click();
        await expect(peerActions.more).toHaveAttribute('aria-expanded', 'false');
        await expect(peer.page.getByTestId('live-friend-marker')).toHaveCount(0);
        const early = await group.person();
        await owner.getByTestId('map-live-share').click();
        await owner.getByTestId('friends-add-field').fill(early.username);
        await offer.check();
        await owner.getByTestId('friends-add').click();
        await expect(owner.getByTestId('live-audience')).toContainText('Awaiting a reply');
        await owner.keyboard.press('Escape');
        // Editing the audience advances the epoch but it remains the same hidden walk.
        await peer.page.getByTestId('friends-refresh').click();
        await expect(peer.page.getByTestId('live-show')).toBeEnabled();
        await expect(peer.page.getByTestId('live-friend-marker')).toHaveCount(0);
        await peer.page.getByTestId('live-show').click();
        await expect(peer.page.getByTestId('live-friend-marker')).toBeVisible();
        await peer.page.keyboard.press('Escape');
        // Simulate 100 newer walks with no fixes. Real policy still authorizes the exact receipt by detail.
        await early.page.route('**/account/live', async (route) => {
            const response = await route.fetch();
            const { walks } = await response.json();
            if (!walks?.[0]) return route.fulfill({ response });
            await route.fulfill({
                response,
                json: {
                    walks: Array.from({ length: 100 }, (_, i) => ({
                        ...walks[0],
                        friendship_id: 100000 + i,
                        source: randomUUID(),
                        uuid: randomUUID(),
                        position: null,
                    })),
                },
            });
        });
        const earlyCamera = await visitFromFriends(early.page, true);
        expect(await earlyCamera.evaluate((log) => log.fits)).toBe(0);
        await early.page.getByTestId('map-friends').click();
        const available = early.page.locator(
            '[data-testid^="friend-show-"]:enabled, [data-testid="live-show"]:enabled',
        );
        await expect(available).toHaveCount(1, { timeout: 10000 });
        await available.click({ timeout: 10000 });
        await expect.poll(() => earlyCamera.evaluate((log) => log.fits)).toBe(1);
        await expect(early.page.getByTestId('map-friends-panel')).toBeHidden();
        await early.page.getByTestId('map-friends').click();
        const earlyActions = await openFriendActions(early.page, ownerName);
        await earlyActions.hide.click({ timeout: 10000 });
        await expect(earlyActions.more).toHaveAttribute('aria-expanded', 'false');
        await expect(early.page.getByTestId('live-friend-marker')).toHaveCount(0);
        await expect(available).toHaveCount(1, { timeout: 10000 });
        await available.click({ timeout: 10000 });
        await expect.poll(() => earlyCamera.evaluate((log) => log.fits)).toBe(2);
        await expect(early.page.getByTestId('live-friend-marker')).toBeVisible();
        // A real connected acceptance can race its own notification. Recheck the same receipt and fit it once.
        const direct = await group.person();
        const authorized = peer.page.waitForResponse(
            (response) => new URL(response.url()).pathname.startsWith('/account/live/') && response.status() === 200,
            { timeout: 25000 },
        );
        await owner.getByTestId('map-live-share').click();
        await owner.getByTestId('friends-add-field').fill(direct.username);
        await offer.check();
        await owner.getByTestId('friends-add').click();
        await expect(owner.getByTestId('live-audience')).toContainText('Awaiting a reply');
        await owner.keyboard.press('Escape');
        // The earlier viewer keeps the selected line after the audience edit, without a new fit.
        await authorized;
        await expect
            .poll(() =>
                peer.page
                    .getByTestId('map-canvas')
                    .evaluate(
                        (element) => !!(element as any)[Symbol.for('turlink.live-map')].map.getLayer('live-friend'),
                    ),
            )
            .toBe(true);
        expect(await peerCamera.evaluate((log) => log.fits)).toBe(2);
        const stream = observe(direct.page);
        await direct.page.goto('/en/kart');
        await liveMapReady(direct.page);
        await expect.poll(() => stream.joined(), JOINING).toBe(1);
        const directCamera = await observeFits(direct.page);
        await direct.page.getByTestId('map-friends').click();
        await direct.page.locator('[data-testid^="friend-accept-"]').click();
        await expect.poll(() => directCamera.evaluate((log) => log.fits), { timeout: 15000 }).toBe(1);
        await expect(direct.page.getByTestId('map-friends-panel')).toBeHidden();
        await expect(direct.page.getByTestId('live-friend-marker')).toBeVisible();
        // Lose the real socket while acceptance is outstanding. Its revoked camera action cannot
        // suppress the successful write's fresh HTTP snapshot, even with no subsequent GPS fix.
        const lost = await group.person();
        await owner.getByTestId('map-live-share').click();
        await owner.getByTestId('friends-add-field').fill(lost.username);
        await offer.check();
        await owner.getByTestId('friends-add').click();
        await expect(owner.getByTestId('live-audience')).toContainText('Awaiting a reply');
        await owner.keyboard.press('Escape');
        const lostEvents = observe(lost.page);
        const sent = lost.page.waitForEvent('websocket');
        await lost.page.goto('/en/kart');
        const subscription = await sent;
        await liveMapReady(lost.page);
        await expect.poll(lostEvents.joined, JOINING).toBe(1);
        const lostCamera = await observeFits(lost.page);
        await lost.page.getByTestId('map-friends').click();
        let proceed!: () => void;
        const delayed = new Promise<void>((done) => (proceed = done));
        await lost.page.route('**/account/friends/*/conditional/accept', async (route) => {
            await delayed;
            await route.continue();
        });
        const accepting = lost.page.waitForRequest('**/account/friends/*/conditional/accept');
        await lost.page.locator('[data-testid^="friend-accept-"]').click();
        await accepting;
        const disconnected = subscription.waitForEvent('close');
        await stop(broker);
        await disconnected;
        proceed();
        await expect(lost.page.getByTestId('live-friend-marker').locator('small')).toHaveText(/Disconnected/);
        await expect
            .poll(() => geometry(lost.page))
            .toEqual([first, expect.arrayContaining([point(0.0003), point(0.0006)])]);
        expect(await lostCamera.evaluate((log) => log.fits)).toBe(0);
        stack.reverb();
        await expect.poll(stream.joined, { timeout: 15000 }).toBeGreaterThan(1);
        await expect(direct.page.getByTestId('live-friend-marker')).toBeVisible();

        // A badge read held after removal cannot keep a revoked marker visible on the disconnected map.
        await viewer.getByTestId('friends-refresh').click();
        await expect(marker).toBeVisible();
        const removal = await openFriendActions(viewer, ownerName);
        await removal.remove.click();
        let release!: () => void;
        const held = new Promise<void>((done) => (release = done));
        await viewer.route(
            '**/account/me',
            async (route) => {
                await held;
                await route.continue();
            },
            { times: 1 },
        );
        const badges = viewer.waitForRequest('**/account/me');
        await viewer.getByTestId('friend-confirm-yes').click();
        await badges;
        try {
            await expect(marker).toHaveCount(0);
        } finally {
            release();
        }
        await device.setOffline(true);
        await owner.getByTestId('map-live-stop').click();
        await owner.getByTestId('map-finish').click();
        await owner.getByTestId('map-finish-save').click();
        await expect(owner.getByTestId('map-numbers')).toHaveCount(0);
        await expect(owner.getByTestId('live-withdrawing')).toBeVisible();
        await expect(owner.getByTestId('live-withdrawing')).toHaveClass(/map-note/);
        await device.setOffline(false);
        await expect.poll(() => stack.sql('SELECT count(*) FROM live_grants'), { timeout: 15000 }).toBe('0');
        await expect(owner.getByTestId('live-withdrawing')).toBeHidden();
        await expect(peer.page.getByTestId('live-friend-marker')).toHaveCount(0, { timeout: 10000 });
        expect(await directCamera.evaluate((log) => log.fits)).toBe(1);
    });
});

test('Share in the recording bar can upload just this walk with Never selected, without publishing it', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        const { page } = await group.person();
        const fix = await sensor(page);
        await page.goto('/kart');
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-offer-upload').selectOption('never');
        await page.getByTestId('map-zone-offer-skip').click();
        const bar = page.getByTestId('map-controller');
        const share = bar.getByTestId('map-live-share');
        await expect(share).toHaveAccessibleName('Del denne turen');
        await expect(page.getByTestId('map-live-controls')).toHaveCount(0);
        await fix(0);
        await expect(bar.getByTestId('map-time')).toBeVisible();
        for (const [width, height] of [
            [320, 568],
            [375, 667],
            [744, 1133],
            [1728, 882],
        ] as const) {
            await page.setViewportSize({ width, height });
            const bounds = await bar
                .locator('button')
                .evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().toJSON()));
            const [first, pause, finish] = bounds;
            expect(bounds).toHaveLength(3);
            expect(first.width).toBeGreaterThanOrEqual(44);
            expect(first.height).toBeGreaterThanOrEqual(44);
            expect(first.top).toBe(pause.top);
            expect(first.height).toBe(pause.height);
            expect(pause.left - first.right).toBe(finish.left - pause.right);
            expect(pause.left).toBeGreaterThanOrEqual(first.right);
        }
        await share.press('Enter');
        await expect(page.getByTestId('live-upload-settings')).toBeVisible();
        await page.getByTestId('live-upload-settings').click();
        const setting = page.getByTestId('map-setting-upload');
        await expect(setting).toBeFocused();
        await expect(setting).toHaveValue('never');
        await page.keyboard.press('Escape');
        await page.waitForTimeout(2250);
        await fix(0.00015);
        await bar.getByTestId('map-pause').click();
        await share.press('Enter');
        const once = page.getByTestId('live-upload-once');
        await expect(once).toBeVisible();
        await expect(page.getByTestId('live-public')).toHaveCount(0);
        expect(await stack.sql('SELECT count(*) FROM trip_points')).toBe('0');
        await once.press('Enter');
        await expect(page.getByTestId('live-public')).toBeVisible({ timeout: 10000 });
        await expect(page.getByTestId('live-audience').locator('h2').first()).toBeFocused();
        await expect.poll(() => stack.sql('SELECT count(*) FROM trip_points')).toBe('2');
        expect(await stack.sql('SELECT count(*) FROM live_grants')).toBe('0');
        expect(await stack.sql('SELECT count(*) FROM live_sources WHERE public_digest IS NOT NULL')).toBe('0');
        await page.getByTestId('live-public').locator('summary').click();
        await expect(page.getByTestId('live-public-confirm')).toBeDisabled();
        await judge(page, 'the live panel with the choices of a link', { dialog: true });
        await page.getByTestId('live-public-stats').check();
        await page.getByTestId('live-public-confirm').click();
        await expect(page.getByTestId('live-public-copy')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(share).toBeFocused();
        await page.getByTestId('map-live-stop').click();
        await expect(page.getByTestId('map-live-stop')).toBeHidden();
        await bar.getByTestId('map-finish').click();
        await page.getByTestId('map-finish-save').click();
        await page.getByTestId('map-record').click();
        await share.click();
        await expect(once).toBeVisible();
        expect(await page.evaluate(() => JSON.parse(localStorage.getItem('turlink-record')!).upload)).toBe('never');
    });
});

test('a public walk link made before the first GPS fix shows a stationary walker and closes on Stop', async ({
    browser,
}) => {
    await isolated(browser, async (stack, group) => {
        const { page, username } = await group.person();
        const fix = await sensor(page);
        await page.addInitScript(() => {
            let copied = '';
            Object.defineProperty(navigator, 'clipboard', {
                value: { writeText: async (text: string) => (copied = text), readText: async () => copied },
            });
        });
        await page.goto('/en/kart');
        await page.getByTestId('map-record').click();
        await expect(page.getByTestId('map-offer-upload')).toHaveValue('live');
        // The map got a position before recording. Its watch does not repeat it while we stand still.
        await fix(0);
        await expect(page.getByTestId('map-position')).toBeVisible();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-status')).toHaveText('Waiting for GPS');
        await page.getByTestId('map-controller').getByTestId('map-live-share').click();
        const settings = page.getByTestId('live-public').locator('summary');
        await expect(settings).toBeVisible({ timeout: 10000 });
        await settings.click();
        expect(await stack.sql('SELECT count(*) FROM live_sources WHERE public_digest IS NOT NULL')).toBe('0');
        await page.getByTestId('live-public-position').check();
        await page.getByTestId('live-public-confirm').click();
        await page.getByTestId('live-public-copy').click();
        const url = await page.evaluate(() => navigator.clipboard.readText());
        expect(url.startsWith(stack.origin + '/en/w#')).toBe(true);
        await page.keyboard.press('Escape');
        const viewer = await browser.newPage();
        try {
            await viewer.goto(url);
            await expect(viewer.locator('.walk-heading h1')).toHaveText('Follow the walk');
            await expect(viewer.locator('body')).not.toContainText('@' + username);
            await expect(viewer.getByTestId('walk-friend')).toHaveCount(0);
            await expect(viewer.locator('.walk-state')).toHaveText('Connected');
            const waiting = viewer.getByText('The first update from the walker will appear here automatically.');
            await expect(waiting).toBeVisible();
            await expect(viewer.locator('.walk-map')).toHaveCount(0);
            expect(await stack.sql('SELECT count(*) FROM trip_points')).toBe('0');
            await fix(0, true);
            await expect.poll(() => stack.sql('SELECT count(*) FROM trip_points'), { timeout: 10000 }).toBe('1');
            await expect(viewer.locator('.walk-map .maplibregl-marker')).toBeVisible({ timeout: 30000 });
            await expect(waiting).toHaveCount(0);
            await page.getByTestId('map-live-stop').click();
            await expect(viewer.locator('.walk-sheet h1')).toHaveText('No longer available', { timeout: 12000 });
            await expect(viewer.locator('.walk-map')).toHaveCount(0);
        } finally {
            await viewer.close();
        }
    });
});

test('public walk link follows the recorder without login and closes on Stop', async ({ browser }) => {
    test.setTimeout(150_000);
    await isolated(browser, async (stack, group) => {
        const { page, username } = await group.person();
        const fix = await sensor(page);
        // Keep both destinations inside the disposable browser, away from the system clipboard and share sheet.
        type Sent = { copied?: string; shared?: string };
        await page.addInitScript(() => {
            const sent = window as Window & Sent;
            Object.defineProperty(navigator, 'clipboard', {
                value: { writeText: async (text: string) => (sent.copied = text) },
            });
            Object.defineProperty(navigator, 'share', {
                value: async (data: ShareData) => (sent.shared = data.url),
            });
        });
        await page.goto('/en/kart');
        await page.getByTestId('map-record').click();
        await page.getByTestId('map-zone-offer-skip').click();
        await expect(page.getByTestId('map-numbers')).toBeVisible();
        await fix(0);
        await page.waitForTimeout(2250);
        await fix(0.00015);
        await expect.poll(() => stack.sql('SELECT count(*) FROM trip_points'), { timeout: 25000 }).toBe('2');
        await page.getByTestId('map-live-share').click();
        const settings = page.getByTestId('live-public').locator('summary');
        await settings.click();
        await expect(page.getByTestId('live-public-path')).not.toBeChecked();
        await expect(page.getByTestId('live-public-name')).not.toBeChecked();
        await expect(page.getByTestId('live-public-username')).not.toBeChecked();
        await expect(page.getByTestId('live-public-position')).not.toBeChecked();
        for (const field of ['path', 'position', 'stats', 'graphs', 'username']) {
            await page.getByTestId('live-public-' + field).check();
        }
        await expect(page.getByTestId('live-public-card')).not.toBeChecked();
        const publish = page.waitForResponse((r) => r.url().endsWith('/live/public') && r.request().method() === 'PUT');
        await page.getByTestId('live-public-confirm').click();
        const { public_short_code: short, public_code: legacy } = await (await publish).json();
        expect(/^[A-Za-z0-9_-]{22}$/.test(short)).toBe(true);
        expect(/^[a-f0-9]{64}$/.test(legacy)).toBe(true);
        const url = stack.origin + '/en/w#' + short;
        const open = page.getByTestId('live-public-open');
        const address = page.getByTestId('live-public-url');
        await expect(open).toBeVisible({ timeout: 10000 });
        await expect(page.getByTestId('live-public-path')).toBeHidden();
        await expect(address).toBeInViewport({ ratio: 1 });
        expect((await address.textContent())?.includes(url)).toBe(true);
        expect((await open.getAttribute('href')) === url).toBe(true);
        await expect(open).toHaveAttribute('target', '_blank');
        await expect(page.getByTestId('live-public-route')).toHaveCount(0);
        if (process.env.TURLINK_SHOTS) {
            for (const [width, height] of [
                [1280, 800],
                [390, 844],
                [820, 1180],
            ] as const) {
                await page.setViewportSize({ width, height });
                await expect(open).toBeInViewport({ ratio: 1 });
                await page.screenshot({
                    path: `target/live-owner-${width}.png`,
                    style: '.live-link-address { color: transparent !important; }',
                });
            }
        }
        await page.getByTestId('live-public-copy').click();
        const copied = page.locator('[role="status"] .app-toast[data-testid="live-public-copied-toast"]');
        await expect(copied).toBeVisible();
        await page.getByTestId('map-friends-panel').evaluate((panel) => {
            const dialog = panel.closest('dialog')!;
            dialog.scrollTop = dialog.scrollHeight;
        });
        await expect(copied).toBeInViewport({ ratio: 1 });
        await page.getByTestId('live-public-share').click();
        const sent = await page.evaluate(() => {
            const { copied, shared } = window as Window & Sent;
            return { copied, shared };
        });
        expect(sent.copied === url && sent.shared === url).toBe(true);
        const { page: visitor } = await group.person();
        const viewer = await browser.newPage({ viewport: { width: 375, height: 720 }, colorScheme: 'light' });
        const previous = await browser.newPage();
        let exposed = false;
        for (const tab of [viewer, previous, visitor]) {
            tab.on('request', (request) => {
                exposed ||= request.url().includes(short) || request.url().includes(legacy);
            });
        }
        try {
            viewer.setDefaultTimeout(8000);
            const shell = await viewer.goto(url, { waitUntil: 'domcontentloaded' });
            expect(shell?.headers()['cache-control']).toContain('no-store');
            expect(shell?.headers()['referrer-policy']).toBe('no-referrer');
            expect(shell?.headers()['x-robots-tag']).toBe('noindex');
            await expect(viewer.locator('.walk-stats')).toContainText('Distance');
            await expect(viewer.locator('.walk-map canvas')).toBeVisible();
            await expect(viewer.locator('body')).not.toContainText('Synthetic tester');
            await expect(viewer.locator('.walk-heading')).toContainText('@' + username);
            await expect(viewer.getByTestId('walk-friend')).toBeVisible();
            expect(await viewer.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await expect(viewer.locator('.walk-map .maplibregl-marker')).toBeVisible();
            await viewer.getByRole('button', { name: 'Full screen' }).click({ timeout: 5000 });
            await expect(viewer.locator('.walk-map.expanded')).toBeVisible();
            await viewer.keyboard.press('Escape');
            await expect(viewer.locator('.walk-map.expanded')).toHaveCount(0);
            await expect
                .poll(() =>
                    viewer
                        .locator('.walk-map canvas')
                        .evaluate((canvas) => canvas.clientWidth === canvas.closest('.walk-map')?.clientWidth),
                )
                .toBe(true);
            await viewer.route('**/api/public-walk**', (route) => route.abort());
            await expect(viewer.locator('.walk-stats')).toHaveCount(0, { timeout: 18000 });
            await expect(viewer.locator('.walk-map')).toHaveCount(0);
            await viewer.unroute('**/api/public-walk**');
            await expect(viewer.locator('.walk-stats')).toBeVisible({ timeout: 10000 });
            await settings.click();
            await page.getByTestId('live-public-position').uncheck();
            await page.getByTestId('live-public-path').uncheck();
            await page.getByTestId('live-public-confirm').click();
            await expect(viewer.locator('.walk-map')).toHaveCount(0, { timeout: 12000 });
            await expect(viewer.locator('.walk-stats')).toBeVisible();
            expect((await open.getAttribute('href')) === url).toBe(true);
            await previous.goto(stack.origin + '/en/live#' + legacy);
            await expect(previous.locator('.walk-stats')).toContainText('Distance');
            await expect(previous.locator('.walk-map')).toHaveCount(0);
            await expect(previous.getByTestId('walk-viewers')).toContainText('2');
            await expect(viewer.getByTestId('walk-viewers')).toContainText('2', { timeout: 9000 });
            await expect(page.getByTestId('live-public-viewers')).toContainText('2', { timeout: 25000 });
            // Keep the signed-in visitor out of the two-viewer checks above. This account and the walker
            // belong to separate browser contexts on the disposable listener.
            await visitor.setViewportSize({ width: 375, height: 720 });
            await visitor.goto(url);
            await expect(visitor.locator('.walk-heading')).toContainText('@' + username);
            const friend = visitor.getByTestId('walk-friend');
            const google = visitor.getByTestId('walk-google');
            await expect(friend).toBeVisible();
            await expect(google).toHaveCount(0);
            // Resume sharing the position with the name. The existing page gets both on the next poll.
            await settings.click();
            await page.getByTestId('live-public-position').check();
            await page.getByTestId('live-public-name').check();
            await page.getByTestId('live-public-confirm').click();
            await expect(google).toBeVisible({ timeout: 12000 });
            await expect(visitor.locator('.walk-heading h1')).toHaveText('Synthetic tester');
            await expect(visitor.locator('.walk-heading')).not.toContainText('@' + username, { useInnerText: true });
            const one = (await friend.boundingBox())!;
            const two = (await google.boundingBox())!;
            expect([one.width, one.height, two.width, two.height]).toEqual([44, 44, 44, 44]);
            expect(one.y).toBe(two.y);
            if (process.env.TURLINK_SHOTS) await visitor.screenshot({ path: 'target/live-actions-375.png' });
            await friend.click();
            const dialog = visitor.getByRole('dialog', { name: 'Add friend' });
            await expect(dialog).toContainText('@' + username);
            const sentRequest = visitor.waitForResponse(
                (response) =>
                    response.url() === stack.origin + '/account/friends' && response.request().method() === 'POST',
            );
            await expect(dialog.getByTestId('walk-friend-confirm')).toHaveText('Send invite');
            await dialog.getByTestId('walk-friend-confirm').click();
            expect((await sentRequest).status()).toBe(201);
            await expect(dialog).toContainText('The request to @' + username + ' was sent.');
            await visitor.keyboard.press('Escape');
            await viewer.setViewportSize({ width: 1240, height: 800 });
            await viewer.emulateMedia({ colorScheme: 'dark' });
            await settings.click();
            await page.getByTestId('live-public-revoke').click();
            await expect(address).toHaveCount(0);
            await expect(open).toHaveCount(0);
            for (const tab of [viewer, previous, visitor]) {
                await expect(tab.locator('.walk-stats')).toHaveCount(0, { timeout: 12000 });
                await expect(tab.locator('.walk-sheet h1')).not.toHaveText('Follow the walk');
                await expect(tab.getByTestId('walk-friend')).toHaveCount(0);
                await expect(tab.locator('.walk-sheet')).not.toContainText('@' + username);
            }
            expect(exposed).toBe(false);
        } finally {
            await Promise.all([viewer.close(), previous.close()]);
        }
    });
});
