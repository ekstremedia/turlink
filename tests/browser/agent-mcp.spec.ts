/** A real stdio client hands a fresh agent browser a session on the browser suite's throwaway database. */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
    chmodSync,
    copyFileSync,
    cpSync,
    existsSync,
    readdirSync,
    mkdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { Agent, request, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, type Browser, type Page } from '@playwright/test';
import { solveRegistration } from '../../bin/agent/registration';
import { agentDockerEnvironment, agentWorkspace } from './agent-workspace';
import { databaseMissing, databaseName, psqlConnection, readMarker } from './database';
import { openFinder, stopFollowing } from './follow-support';
import { steadyGeolocation } from './geolocation';
import { installMarkTestRoute, installNamedMarkTestRoute, markTestWaypoints } from './mark-fixture';
import { own, stop, test } from './owned';
import { signupProof } from './registration-support';
import { liveMapReady, mapCentre, sourceData, stubImagery, liveLayers } from './support';
import { projectOnScreen, seedTrip } from './trips-support';

// This spec opens one-use login URLs and uses ephemeral development sessions.
test.use({ trace: 'off' });

/** Playwright includes the requested URL in network errors. The handoff path is a credential. */
async function openPrivateHandoff<T>(open: () => Promise<T>): Promise<T> {
    try {
        return await open();
    } catch {
        throw new Error('The private browser handoff could not be opened.');
    }
}

/** A failed redirect can leave the credential in the page URL, so compare it without printing it. */
async function navigateHandoff(tab: Page, url: string, destination: string) {
    await openPrivateHandoff(async () => {
        const response = await tab.goto(url);
        if (response?.status() !== 200 || tab.url() !== destination)
            throw new Error('The handoff did not reach the expected profile.');
    });
}

test('one navigation opens a signed-in profile and a fresh browser can reuse the same account', async ({
    browser,
    page,
    baseURL,
}) => {
    test.skip(Boolean(process.env.TURLINK_URL), 'Only the disposable browser server gets MCP accounts.');
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const cwd = agentWorkspace();
    const client = new Client({ name: 'browser', version: '1' });
    try {
        writeFileSync(resolve(cwd, '.env'), `APP_ENV=local\nAPP_URL=${baseURL}\n`);
        await client.connect(
            new StdioClientTransport({ cwd, command: process.execPath, args: ['bin/agent/server.mjs'] }),
        );
        const open = async (tab: typeof page, locale: string) => {
            const reply = await client.callTool({ name: 'browser_login', arguments: { locale } });
            const [item] = CallToolResultSchema.parse(reply).content;
            if (item.type !== 'text' || reply.isError) throw new Error('The browser login tool refused the handoff.');
            const { url, username, mapUrl } = JSON.parse(item.text);
            await navigateHandoff(tab, url, `${baseURL}${locale === 'nb' ? '' : '/' + locale}/profil`);
            await expect(tab.locator('[data-detail="username"]')).toHaveText('@' + username);
            expect((await tab.context().cookies()).some((cookie) => cookie.name === 'turlink_browser')).toBe(false);
            const account = tab.waitForResponse(`${baseURL}/account/me`);
            await tab.goto(mapUrl);
            const me = await account;
            expect(me.status()).toBe(200);
            await tab.getByTestId('map-menu').click();
            await expect(tab.getByTestId('map-menu-profile')).toBeVisible();
            return (await me.json()).user.id;
        };
        const id = await open(page, 'nb');
        expect(id).toBeTruthy();
        const fresh = await browser.newPage();
        try {
            expect(await open(fresh, 'es')).toBe(id);
        } finally {
            await fresh.close();
        }
    } finally {
        await client.close();
        rmSync(cwd, { recursive: true, force: true });
    }
});

/** Only the disposable test database is eligible for the synchronization locks below. */
function databaseLock(cwd: string, databaseUrl: string) {
    if (!/^turlink_browser_\d+_\d+$/.test(databaseName(databaseUrl)))
        throw new Error('Expected a disposable database.');
    // The test workspace is private and always removed.
    const { url, env, remove } = psqlConnection(databaseUrl, cwd);
    const lock = spawn('psql', [url, '-XqAtw', '-v', 'ON_ERROR_STOP=1'], { env });
    const finished = once(lock, 'close').finally(remove);
    const signal = () =>
        Promise.race([
            once(lock.stdout, 'data'),
            finished.then(() => {
                throw new Error('Disposable database synchronization failed.');
            }),
        ]);
    return { lock, finished, signal };
}

/** Allow both registrations through validation, then release their competing inserts together. */
async function raceRegistrations(cwd: string, origin: string, databaseUrl: string) {
    const { lock, finished, signal } = databaseLock(cwd, databaseUrl);
    const ready = signal();
    lock.stdin.end(`
        BEGIN;
        LOCK TABLE users IN SHARE MODE;
        SELECT 'locked';
        -- Both inserts wait here only after a Node process has started and two passwords are hashed: 4 s was too short on a busy machine.
        SET LOCAL statement_timeout = '20s';
        DO $$ BEGIN
            WHILE (SELECT count(*) FROM pg_locks WHERE relation = 'users'::regclass
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                   AND mode = 'RowExclusiveLock' AND NOT granted) < 2 LOOP
                PERFORM pg_sleep(0.01);
            END LOOP;
        END $$;
        COMMIT;
    `);
    await ready;
    const { stdout } = await promisify(execFile)(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `
        import { login } from './bin/agent/session.mjs';
        import { pinMarkServer } from './bin/agent/dev-friend.mjs';
        const checkServer = await pinMarkServer(process.argv[1]);
        const register = () => login(process.argv[1], 'mark', { checkServer });
        const sessions = await Promise.all([register(), register()]);
        console.log(JSON.stringify(sessions.map(({ accountId, created, registrationRace, error }) =>
            ({ accountId, created, registrationRace, error }))));
    `,
            origin,
        ],
        { cwd, env: { ...process.env, ...agentDockerEnvironment(cwd) } },
    );
    expect((await finished)[0]).toBe(0);
    const sessions = JSON.parse(stdout);
    expect(sessions).toEqual(
        expect.arrayContaining([
            { accountId: expect.any(Number), created: true, registrationRace: false },
            { accountId: expect.any(Number), created: false, registrationRace: true },
        ]),
    );
    expect(sessions[0].accountId).toBe(sessions[1].accountId);
}

/** Pause the first transaction at a known write until the second is queued on its row lock. */
async function raceLockedWrites<T, U>(
    cwd: string,
    databaseUrl: string,
    table: 'trip_cells' | 'trip_shares' | 'blocks',
    first: () => Promise<T>,
    second: () => Promise<U>,
) {
    const { lock, finished, signal } = databaseLock(cwd, databaseUrl);
    const ready = signal();
    lock.stdin.write(`BEGIN; LOCK TABLE ${table} IN SHARE MODE; SELECT 1;\n`);
    await ready;
    const blocked = signal();
    const waiting = `SELECT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
    lock.stdin.end(`
        SET LOCAL statement_timeout = '20s';
        DO $$ BEGIN
            WHILE NOT EXISTS (${waiting}) LOOP PERFORM pg_sleep(0.01); END LOOP;
        END $$;
        SELECT 2;
        SET LOCAL statement_timeout = '4s';
        DO $$ BEGIN
            WHILE NOT EXISTS (SELECT 1 FROM pg_locks waiter, (${waiting}) first_writer
                WHERE NOT waiter.granted AND first_writer.pid = ANY(pg_blocking_pids(waiter.pid)))
            LOOP PERFORM pg_sleep(0.01); END LOOP;
        END $$;
        COMMIT;
    `);
    const [a, b, [exit]] = await Promise.all([first(), blocked.then(second), finished]);
    expect(exit).toBe(0);
    return [a, b] as const;
}

// Use a dedicated agent even when Node's global agent routes loopback through an environment proxy.
const direct = new Agent({ keepAlive: false });

/** Only the disposable app receives the fixture credentials. Never follow redirects. */
async function localApp(
    origin: string,
    path: '/up' | '/api/auth/login' | '/api/auth/altcha' | '/api/auth/register' | '/api/me',
    fields?: Record<string, string>,
    token?: string,
) {
    const body = fields && JSON.stringify(fields);
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request(
            {
                agent: direct,
                hostname: '127.0.0.1',
                port: new URL(origin).port,
                method: path === '/api/me' ? 'DELETE' : fields ? 'POST' : 'GET',
                path,
                signal: AbortSignal.timeout(5000),
                headers: {
                    ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
                    ...(token && { Authorization: 'Bearer ' + token }),
                },
            },
            resolve,
        );
        req.on('error', reject);
        req.end(body);
    });
    let data = '';
    response.setEncoding('utf8');
    for await (const chunk of response) data += chunk;
    return { status: response.statusCode, data };
}

/** Exercise deletion and verify the handle's owner through the normal account API, outside the CLI. */
async function accountLogin(origin: string, email: string, password: string) {
    const response = await localApp(origin, '/api/auth/login', { email, password });
    expect(response.status).toBe(200);
    return JSON.parse(response.data) as { token: string; user: { id: number; email: string; username: string } };
}

async function deleteMark(cwd: string, origin: string, accountId: number) {
    const seed = readFileSync(resolve(cwd, '.env.agent-mcp'));
    const derive = (field: string) => createHmac('sha256', seed).update(`${origin}/mark/${field}`).digest('hex');
    const password = derive('password');
    const { user, token } = await accountLogin(origin, `mark_${derive('email').slice(0, 32)}@example.com`, password);
    expect(user.id).toBe(accountId);
    expect(user.username).toBe('mark_skog');
    const removed = await localApp(origin, '/api/me', { password }, token);
    expect(removed.status).toBe(204);
}

interface MarkRunResult {
    history: Record<string, string>;
    pointsSent: number;
    httpRequests: number;
}

type MarkRun = (action: string, ...args: string[]) => Promise<MarkRunResult>;

interface MarkServer {
    cwd: string;
    origin: string;
    databaseUrl: string;
    run: MarkRun;
    interruptRelay: () => Promise<() => void>;
}

/** Start a separately owned DEV listener with a throwaway database and private synthetic routes. */
async function withMarkServer(
    check: (fixture: MarkServer) => Promise<void>,
    host: '127.0.0.1' | 'localhost' = '127.0.0.1',
    preview = false,
    relay = false,
) {
    test.setTimeout(150_000);
    test.skip(Boolean(process.env.TURLINK_URL), 'Only the disposable browser server gets a Mark account.');
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const database = readMarker()!;
    const cwd = agentWorkspace();
    const children: ChildProcess[] = [];
    let dropDatabase: (() => Promise<unknown>) | undefined;
    // Also the teardown's (`owned.ts`): a test that times out never reaches the `finally` below.
    const close = own(async () => {
        try {
            await Promise.all(children.map(stop));
            await dropDatabase?.();
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    });
    try {
        const socket = createServer().listen(0, '127.0.0.1');
        await once(socket, 'listening');
        const address = socket.address();
        if (!address || typeof address === 'string') throw new Error('Expected a local port');
        await new Promise<void>((done) => socket.close(() => done()));
        const origin = `http://${host}:${address.port}`;
        writeFileSync(resolve(cwd, '.env'), `APP_ENV=local\nAPP_URL=${origin}\n`);
        if (preview) {
            // Build in this disposable DEV checkout. The default browser and bundle suites keep the ordinary assets.
            mkdirSync(resolve(cwd, 'public'));
            for (const name of readdirSync('public')) {
                if (name !== 'build' && name !== 'hot')
                    symlinkSync(resolve('public', name), resolve(cwd, 'public', name));
            }
            for (const name of ['vite.config.ts', 'tsconfig.json', 'package.json', 'resources'])
                cpSync(name, resolve(cwd, name), { recursive: true });
            symlinkSync(resolve('node_modules'), resolve(cwd, 'node_modules'));
            await promisify(execFile)(resolve('node_modules/.bin/vp'), ['build', '--mode', 'mark-map'], { cwd });
        } else {
            for (const path of ['public', 'resources']) symlinkSync(resolve(path), resolve(cwd, path));
        }
        installMarkTestRoute(cwd);
        writeFileSync(resolve(cwd, 'bin/docker'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
        const exec = promisify(execFile);
        const serverEnv = { ...process.env, DATABASE_URL: database.url, SERVER_PORT: String(address.port) };
        const creating = exec('tests/browser/database.sh', ['create'], { env: serverEnv });
        dropDatabase = async () => {
            const made = (await creating.catch(() => null))?.stdout.trim();
            if (made) await exec('tests/browser/database.sh', ['drop', databaseName(made)], { env: serverEnv });
        };
        const databaseUrl = (await creating).stdout.trim();
        if (!databaseUrl) throw new Error('The Mark test needs its own disposable database.');
        const executable = resolve(cwd, 'target/release/turlink-web');
        mkdirSync(resolve(executable, '..'), { recursive: true });
        copyFileSync(resolve('target/release/turlink-web'), executable);
        // Mark has a fixed handle. Each attempt needs its own database even when Playwright repeats the test.
        const listener = relay ? createServer().listen(0, '127.0.0.1') : undefined;
        if (listener) await once(listener, 'listening');
        const relayAddress = listener?.address();
        if (listener) await new Promise<void>((done) => listener.close(() => done()));
        const port = relayAddress && typeof relayAddress !== 'string' ? String(relayAddress.port) : '';
        const env = {
            ...serverEnv,
            APP_ENV: 'local',
            APP_NAME: 'TurLink',
            APP_URL: origin,
            SATELLITE_ENABLED: 'true',
            APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
            CACHE_STORE: 'memory',
            DATABASE_URL: databaseUrl,
            SERVER_HOST: '127.0.0.1',
            SESSION_DRIVER: relay ? 'database' : 'memory',
            ...(relay && {
                QUEUE_CONNECTION: 'database',
                BROADCAST_CONNECTION: 'reverb',
                REVERB_APP_ID: randomUUID(),
                REVERB_APP_KEY: randomBytes(16).toString('hex'),
                REVERB_APP_SECRET: randomBytes(16).toString('hex'),
                REVERB_HOST: '127.0.0.1',
                REVERB_SERVER_HOST: '127.0.0.1',
                REVERB_PORT: port,
                REVERB_SERVER_PORT: port,
                REVERB_SCHEME: 'http',
                REVERB_APP_ALLOWED_ORIGINS: 'localhost,127.0.0.1',
                REVERB_APP_ACCEPT_CLIENT_EVENTS_FROM: 'none',
                FRIEND_MAIL_DEMO: 'false',
                TILES_PATH: 'tests/fixtures/tiles',
            }),
        };
        const start = (args: string[]) => {
            const child = spawn(executable, args, { cwd, env, stdio: 'ignore' });
            children.push(child);
            return child;
        };
        let broker = relay ? start(['reverb:start']) : undefined;
        const interruptRelay = async () => {
            if (!broker) throw new Error('The Mark relay is disabled.');
            const stopped = once(broker, 'exit');
            broker.kill();
            await stopped;
            return () => {
                broker = start(['reverb:start']);
            };
        };
        if (relay) start(['queue:work', 'database', '--queue=updates', '--sleep=1']);
        start([]);
        await expect
            .poll(async () =>
                localApp(origin, '/up').then(
                    (res) => res.status,
                    () => 0,
                ),
            )
            .toBe(200);
        const run: MarkRun = async (action, ...args) => {
            const { stdout } = await exec(process.execPath, ['bin/agent/dev-friend.mjs', action, ...args], {
                cwd,
                env: { ...process.env, ...agentDockerEnvironment(cwd) },
            });
            return JSON.parse(stdout);
        };
        await check({ cwd, origin, databaseUrl, run, interruptRelay });
    } finally {
        await close();
    }
}

test('MCP opens Mark separately and changes only the named peer’s direct fixture access', async ({ browser }) => {
    await markBrowser(browser, false);
});

test('MCP opens Mark separately and moves an accepted trail on an already open map', async ({ browser }) => {
    await markBrowser(browser, true);
});

/** Each walkthrough owns a fresh listener, database and login throttle. */
async function markBrowser(browser: Browser, live: boolean) {
    const check = async ({ cwd, origin, interruptRelay }: MarkServer) => {
        if (live) {
            // Lose one successful reply in this disposable MCP process, after the real transaction commits.
            const session = resolve(cwd, 'bin/agent/session.mjs');
            const source = readFileSync(session, 'utf8');
            const response = 'return { status, data: body ? parseJson(body, status) : undefined };';
            expect(source.includes(response)).toBe(true);
            writeFileSync(
                session,
                'let lost;\n' +
                    source.replace(
                        response,
                        `
                if (json?.operation && status === 201) {
                    if (!lost) {
                        lost = JSON.stringify(json);
                        throw new LocalSessionError('Simulated lost live acknowledgement.');
                    }
                    if (lost === JSON.stringify(json)) writeFileSync('replayed', 'yes');
                }
                ${response}
            `,
                    ),
            );
        }
        const client = new Client({ name: 'mark-browser', version: '1' });
        const markOrigin = origin.replace('localhost', '127.0.0.1');
        const primary = await browser.newPage({ baseURL: origin });
        const mark = await browser.newPage({ baseURL: markOrigin });
        const stranger = await browser.newPage({ baseURL: origin });
        const headers = { 'Sec-Fetch-Site': 'same-origin', Accept: 'application/json' };
        const call = async (name: string, args: Record<string, unknown>, isError = false) => {
            const reply = await client.callTool({ name, arguments: args });
            const [item] = CallToolResultSchema.parse(reply).content;
            if (item.type !== 'text') throw new Error('Expected a text reply');
            expect(Boolean(reply.isError), name).toBe(isError);
            return JSON.parse(item.text);
        };
        const login = (args = {}, isError = false) => call('browser_login', args, isError);
        const act = async (action: string, options = {}, isError = false) => {
            const result = await call('dev_friend', { action, ...options }, isError);
            const privateData =
                /https?:\/\/|turlink_session|@example\.com|[\da-f]{8}-[\da-f]{4}-|"(lat|lon|password|cookie|token|url|revision)"/;
            expect(privateData.test(JSON.stringify(result)), 'dev_friend exposed private data').toBe(false);
            return result;
        };
        const open = async (tab: typeof mark, persona?: string) => {
            const isMark = persona === 'mark';
            const base = isMark ? markOrigin + '/en' : origin;
            const { url, username, destination, mapUrl, gpxUrl } = await login({
                ...(persona && { persona }),
                ...(isMark && { locale: 'en' }),
            });
            expect(URL.parse(url)?.hostname).toBe(new URL(base).hostname);
            expect(destination === base + '/profil', 'Profile destination').toBe(true);
            expect(mapUrl === base + '/kart', 'Map destination').toBe(true);
            expect(gpxUrl === base + '/rediger-kart', 'GPX destination').toBe(true);
            await navigateHandoff(tab, url, base + '/profil');
            await expect(tab.locator('[data-detail="username"]')).toHaveText('@' + username);
            expect((await tab.context().cookies()).some((cookie) => cookie.name === 'turlink_browser')).toBe(false);
            return username;
        };
        try {
            await client.connect(
                new StdioClientTransport({
                    cwd,
                    command: process.execPath,
                    args: ['bin/agent/server.mjs'],
                    env: agentDockerEnvironment(cwd),
                }),
            );
            if (live) {
                const peer = await open(primary);
                expect(await open(stranger, 'secondary')).not.toBe(peer);
                await act('ensure');
                await open(mark, 'mark');
                installNamedMarkTestRoute(cwd);
                const walk = await call('mark_walk', { action: 'start', route: 'trollstien', atPercent: 50 });
                const display = '/account/live/' + walk.tripId;
                let subscriptions = 0;
                let disconnected = false;
                primary.on('websocket', (socket) => {
                    socket.on('framereceived', ({ payload }) => {
                        if (JSON.parse(String(payload)).event !== 'pusher_internal:subscription_succeeded') return;
                        subscriptions++;
                        socket.on('close', () => (disconnected = true));
                    });
                });
                await primary.goto('/kart');
                await liveMapReady(primary);
                await expect.poll(() => subscriptions).toBeGreaterThan(0);
                const badge = primary.getByTestId('map-friends-badge');
                const audience = async () =>
                    (await (await mark.request.get(`/account/trips/${walk.tripId}/live`)).json()).audience;
                expect(await act('request', { peer })).toMatchObject({
                    relationship: 'outgoing',
                    outcome: 'requested',
                });
                await expect(badge).toHaveText('1');
                expect(await audience()).toEqual([]);
                expect(await act('cancel', { peer })).toMatchObject({ outcome: 'cancelled' });
                await expect(badge).toHaveCount(0);

                const offer = { peer, liveTripId: walk.tripId };
                expect(await act('request-live', offer, true)).toMatchObject({
                    error: 'Simulated lost live acknowledgement.',
                });
                await expect(badge).toHaveText('1');
                const pending = await audience();
                expect(pending).toHaveLength(1);
                expect(await act('request-live', offer)).toMatchObject({
                    relationship: 'outgoing',
                    liveOffer: 'confirmed',
                });
                expect(existsSync(resolve(cwd, 'replayed'))).toBe(true);
                expect(await audience()).toEqual(pending);
                expect((await primary.request.get(display)).status()).toBe(404);
                expect((await stranger.request.get(display)).status()).toBe(404);
                expect(await act('cancel', { peer })).toMatchObject({ outcome: 'cancelled' });
                await expect(badge).toHaveCount(0);
                expect(await audience()).toEqual([]);
                const stopped = await call('mark_walk', { action: 'stop-sharing', tripId: walk.tripId });
                expect(stopped.liveSharing).toBe('resolved');
                await act('request-live', offer, true);
                expect(await audience()).toEqual([]);
                expect(await act('reoffer-live', { ...offer, after: stopped.after })).toMatchObject({
                    outcome: 'requested',
                    relationship: 'outgoing',
                    liveOffer: 'confirmed',
                });
                await expect(primary.getByTestId('map-friends-badge')).toHaveText('1');
                await primary.getByTestId('map-friends').click();
                const accept = primary.locator('[data-testid^="friend-accept-"]');
                await expect(accept).toBeVisible();
                await accept.click();
                await expect(primary.getByTestId('live-friend-marker')).toBeVisible();
                await expect(primary.getByTestId('map-friends-badge')).toHaveCount(0);
                const first = await primary.request.get(display);
                expect(first.status()).toBe(200);
                const seeded = await first.json();
                expect(seeded.chunks.length).toBeGreaterThan(0);
                expect(seeded.position).toBeTruthy();
                expect((await stranger.request.get(display)).status()).toBe(404);
                const trail = async () => {
                    const line = (await sourceData(primary, 'live-friend')) as { coordinates?: number[][][] } | null;
                    return line?.coordinates;
                };
                const rendered = async (position: { lat: number; lon: number }) => {
                    const points = (await trail())?.at(-1);
                    const last = points?.at(-1);
                    if (
                        !points ||
                        points.length < 2 ||
                        !last ||
                        Math.abs(last[0] - position.lon) > 1e-6 ||
                        Math.abs(last[1] - position.lat) > 1e-6
                    )
                        return false;
                    const target = await projectOnScreen(primary, position);
                    const box = await primary.getByTestId('live-friend-marker').boundingBox();
                    return (
                        !!box &&
                        Math.abs(box.y + box.height / 2 - target.y) < 2 &&
                        Math.abs(box.x + box.width / 2 - target.x) < 2
                    );
                };
                await expect.poll(() => rendered(seeded.position)).toBe(true);
                await primary.reload();
                await expect(primary.getByTestId('live-friend-marker')).toBeVisible();
                await expect.poll(trail, { message: 'The authorized trail should return on reload' }).toBeTruthy();
                const marker = primary.getByTestId('live-friend-marker');
                const card = primary.getByTestId('live-friend-card');
                const opacity = () =>
                    primary.getByTestId('map-canvas').evaluate((element) => {
                        const map = (element as any)[Symbol.for('turlink.live-map')].map;
                        return map.getLayer('live-friend') && map.getPaintProperty('live-friend', 'line-opacity');
                    });
                await expect.poll(opacity).toBe(0.65);
                await expect
                    .poll(() =>
                        primary.getByTestId('map-canvas').evaluate((element) => {
                            const map = (element as any)[Symbol.for('turlink.live-map')].map;
                            return (
                                map.getLayer('live-friend') && map.getPaintProperty('live-friend', 'line-gradient')[3]
                            );
                        }),
                    )
                    .toBeLessThan(0);
                await expect(card).toBeHidden();
                await primary.context().grantPermissions(['geolocation']);
                await primary.context().setGeolocation({ latitude: 61.49, longitude: 8.78, accuracy: 8 });
                const locate = primary.getByTestId('map-locate');
                await locate.click();
                await expect(locate).toHaveAttribute('data-state', 'follow');
                await primary.getByTestId('map-friends').click();
                const markRow = primary
                    .getByTestId('friends-list')
                    .locator('[data-friendship]')
                    .filter({ hasText: '@mark_skog' });
                const show = markRow.locator('[data-testid^="friend-show-"]');
                const more = markRow.locator('[data-testid^="friend-more-"]');
                await expect(more).toHaveAttribute('aria-expanded', 'false');
                await expect(markRow.getByTestId('live-hide')).toBeHidden();
                await more.click();
                await expect(more).toHaveAttribute('aria-expanded', 'true');
                await expect(markRow.getByTestId('live-hide')).toBeVisible();
                await show.click();
                await expect(primary.getByTestId('map-friends-panel')).toBeHidden();
                await expect(locate).toHaveAttribute('data-state', 'released');
                await marker.click();
                await expect(primary.getByTestId('live-friend-profile')).toBeVisible();
                await expect(card).toContainText('Mark Skog');
                await expect.poll(opacity).toBe(1);
                await primary.keyboard.press('Escape');
                await expect(primary.getByTestId('live-friend-profile')).toBeHidden();
                await expect(marker).toBeFocused();
                await expect(card).toBeHidden();
                await expect.poll(opacity).toBe(0.65);
                await primary.getByTestId('map-friends').click();
                await expect(show).toBeEnabled();
                await expect(more).toHaveAttribute('aria-expanded', 'false');
                await expect(markRow.getByTestId('live-hide')).toBeHidden();
                const original = await show.elementHandle();
                await show.hover();
                await show.focus();
                const start = await show.boundingBox();
                let releaseList!: () => void;
                const heldList = new Promise<void>((resolve) => (releaseList = resolve));
                await primary.route(
                    '**/account/live',
                    async (route) => {
                        await heldList;
                        await route.continue();
                    },
                    { times: 1 },
                );
                const listStarted = primary.waitForRequest('**/account/live');
                // One authenticated operation per tick keeps the disposable login bucket bounded.
                await primary.waitForTimeout(Math.max(0, Date.parse(walk.nextDueAt) - Date.now()));
                const advanced = await call('mark_walk', { action: 'advance' });
                expect(advanced.acknowledgedFixes).toBeGreaterThan(walk.acknowledgedFixes);
                try {
                    await listStarted;
                    await expect(marker).toHaveCount(0);
                    await expect(show).toBeFocused();
                    expect(await original?.evaluate((button) => button.isConnected)).toBe(true);
                    await expect(show).toHaveAttribute('aria-disabled', 'true');
                    expect(await show.boundingBox()).toEqual(start);
                } finally {
                    releaseList();
                }
                await primary.keyboard.press('Escape');
                const moved = await (await primary.request.get(display)).json();
                await expect.poll(() => rendered(moved.position), { timeout: 10_000 }).toBe(true);
                expect(moved.projection_version).toBeGreaterThan(seeded.projection_version);
                expect(JSON.stringify(moved.position) !== JSON.stringify(seeded.position)).toBe(true);

                const source = await primary.getByTestId('map-canvas').evaluateHandle((element) => {
                    const map = (element as any)[Symbol.for('turlink.live-map')].map;
                    const source = map.getSource('live-friend');
                    return () => source === map.getSource('live-friend');
                });
                await primary.waitForTimeout(Math.max(0, Date.parse(advanced.nextDueAt) - Date.now()));
                const updated = await call('mark_walk', { action: 'advance' });
                const freshFix = await (await primary.request.get(display)).json();
                await expect.poll(() => rendered(freshFix.position), { timeout: 10_000 }).toBe(true);
                expect(await source.evaluate((unchanged) => unchanged())).toBe(true);
                await source.dispose();

                const beforeGap = await trail();
                expect(beforeGap?.length).toBe(1);
                const paused = await call('mark_walk', { action: 'pause' });
                expect(paused.status).toBe('paused');
                expect(paused.acknowledgedFixes).toBe(updated.acknowledgedFixes);
                const resumed = await call('mark_walk', { action: 'resume' });
                expect(resumed.status).toBe('walking');
                expect(resumed.acknowledgedFixes).toBe(paused.acknowledgedFixes);
                // A line needs two fixes after the break. Miss their publication on this same open map.
                await primary.waitForTimeout(Math.max(0, Date.parse(resumed.nextDueAt) + 5_000 - Date.now()));
                const joined = subscriptions;
                const restart = await interruptRelay();
                await expect.poll(() => disconnected).toBe(true);
                const advancedAgain = await call('mark_walk', { action: 'advance' });
                expect(advancedAgain.acknowledgedFixes).toBeGreaterThanOrEqual(resumed.acknowledgedFixes + 2);
                restart();
                await expect.poll(() => subscriptions, { timeout: 15_000 }).toBeGreaterThan(joined);
                const continued = await (await primary.request.get(display)).json();
                expect(continued.position.t).toBeGreaterThan(moved.position.t + 10_000);
                expect(continued.projection_version).toBeGreaterThan(moved.projection_version);
                await expect.poll(() => rendered(continued.position), { timeout: 10_000 }).toBe(true);
                // The trail is out of sight while the server confirms the next position.
                let segments: Awaited<ReturnType<typeof trail>>;
                await expect.poll(async () => (segments = await trail())?.length, { timeout: 10_000 }).toBe(2);
                expect(JSON.stringify(segments?.[0]) === JSON.stringify(beforeGap?.[0])).toBe(true);
                expect((await stranger.request.get(display)).status()).toBe(404);
                // There is no accessible header in fullscreen when the focused marker goes away.
                await primary.getByTestId('map-layers').click();
                await primary.getByTestId('map-fullscreen').click();
                await expect(primary.locator('.map-screen')).toHaveClass(/immersive/);
                await marker.click();
                await expect(primary.getByTestId('live-friend-profile')).toBeVisible();
                await primary.keyboard.press('Escape');
                await expect(primary.getByTestId('live-friend-profile')).toBeHidden();
                await expect(primary.locator('.map-screen')).toHaveClass(/immersive/);
                await expect(marker).toBeFocused();
                await marker.click();
                await expect(primary.getByTestId('live-friend-profile')).toBeVisible();
                expect(await call('mark_walk', { action: 'stop-sharing', tripId: walk.tripId })).toMatchObject({
                    status: 'walking',
                    tripId: walk.tripId,
                });
                expect((await primary.request.get(display)).status()).toBe(404);
                await expect(primary.getByTestId('live-friend-marker')).toHaveCount(0, { timeout: 5_000 });
                await expect(primary.getByTestId('live-friend-profile')).toBeHidden();
                await expect
                    .poll(() =>
                        primary.evaluate(
                            // The map itself, which takes the arrow keys.
                            () => document.activeElement?.matches('[data-testid="map-canvas"] canvas'),
                        ),
                    )
                    .toBe(true);
                await expect.poll(() => sourceData(primary, 'live-friend')).toBeNull();
                expect(await liveLayers(primary)).not.toContain('live-friend');
                expect(await act('status', { peer })).toMatchObject({ relationship: 'accepted' });
                expect(await call('mark_walk', { action: 'finish' })).toMatchObject({ status: 'finished' });
                await mark.getByRole('button', { name: 'Log out', exact: true }).click();
                await expect.poll(async () => (await mark.request.get('/account/me')).status()).toBe(401);
                return;
            }

            expect(await act('status')).toMatchObject({
                status: 'unverified',
                username: 'mark_skog',
                fixtureCounts: {},
                fixtureCountsSource: 'unavailable',
            });
            expect(await login({ persona: 'mark' }, true)).toEqual({
                error: expect.stringContaining('make mark'),
            });
            expect(existsSync(resolve(cwd, '.env.agent-mcp'))).toBe(false);
            expect(existsSync(resolve(cwd, '.env.mark-state'))).toBe(false);

            const peer = await open(primary);
            expect(await open(stranger, 'secondary')).not.toBe(peer);
            expect(await login({ persona: 'mark' }, true)).toHaveProperty('error');
            expect(await act('ensure')).toMatchObject({ created: true, fixtureCounts: { uploaded: 3 } });
            const state = resolve(cwd, '.env.mark-state');
            const before = readFileSync(state, 'utf8');
            const lock = state + '.lock';
            writeFileSync(lock, String(process.pid), { mode: 0o600 });
            try {
                expect(await login({ persona: 'mark' }, true)).toEqual({
                    error: expect.stringContaining('locked'),
                });
            } finally {
                rmSync(lock);
            }
            const handoff = await login({ persona: 'mark' });
            const refusedNavigation = await login({ persona: 'mark' });
            const env = resolve(cwd, '.env');
            writeFileSync(env, 'APP_ENV=production\n');
            try {
                const refused = await openPrivateHandoff(() => mark.request.get(handoff.url, { maxRedirects: 0 }));
                expect(refused.status()).toBe(404);
                expect('set-cookie' in refused.headers()).toBe(false);
                expect('location' in refused.headers()).toBe(false);
                // A refused navigation can leave the browser sitting on a credential URL.
                let safeDiagnostic = false;
                try {
                    await navigateHandoff(mark, refusedNavigation.url, markOrigin + '/profil');
                } catch (error) {
                    safeDiagnostic =
                        error instanceof Error && error.message === 'The private browser handoff could not be opened.';
                }
                expect(safeDiagnostic).toBe(true);
            } finally {
                writeFileSync(env, `APP_ENV=local\nAPP_URL=${origin}\n`);
            }
            expect(await open(mark, 'mark')).toBe('mark_skog');
            expect((await (await mark.request.get('/account/me')).json()).user.username).toBe('mark_skog');
            expect((await mark.context().cookies()).find((cookie) => cookie.name === 'turlink_session')?.domain).toBe(
                '127.0.0.1',
            );
            expect(readFileSync(state, 'utf8') === before).toBe(true);
            expect((await (await primary.request.get('/account/me')).json()).user.username).toBe(peer);
            expect(await act('ensure')).toMatchObject({
                created: false,
                fixtureCounts: { finished: 3 },
                pointsSent: 0,
            });
            expect(
                (
                    await primary.request.post('/account/friends', {
                        headers,
                        data: { username: 'mark_skog' },
                    })
                ).status(),
            ).toBe(201);
            expect(await act('status', { peer })).toMatchObject({
                relationship: 'incoming',
                fixtureCounts: { finished: 3 },
            });
            expect(await act('cancel', { peer }, true)).toMatchObject({
                error: expect.stringContaining('incoming'),
                mutation: 'not-sent',
                fixtureCounts: { finished: 3 },
                fixtureCountsSource: 'saved',
            });
            expect(await act('demo', { peer })).toMatchObject({
                relationship: 'accepted',
                friendship: 'accepted',
                shares: { loop: 'created', 'out-and-back': 'created' },
            });
            const shared = async (tab = primary) => {
                const response = await tab.request.get('/account/trips/shared');
                expect(response.status()).toBe(200);
                return (await response.json()).trips;
            };
            const trips = await shared();
            expect(trips).toHaveLength(2);
            const loop = trips.find((trip: { cut: { start_m: number } }) => trip.cut.start_m === 200);
            expect((await stranger.request.get('/account/trips/' + loop.uuid)).status()).toBe(404);
            expect(await shared(stranger)).toEqual([]);
            expect(await act('share', { peer, walk: 'loop', hideEndsM: 330, gpx: true })).toMatchObject({
                outcome: 'updated',
                fixtureCounts: { finished: 3 },
                fixtureCountsSource: 'saved',
                httpRequests: 7,
            });
            expect(await shared()).toContainEqual(
                expect.objectContaining({
                    uuid: loop.uuid,
                    cut: { start_m: 330, end_m: 330, empty: false },
                    gpx: true,
                }),
            );
            expect(await act('inbox', { peer })).toMatchObject({ matching: 0, relationship: 'accepted' });

            installNamedMarkTestRoute(cwd);
            const walking = await call('mark_walk', {
                action: 'start',
                route: 'trollstien',
                atPercent: 50,
            });
            expect(walking).toMatchObject({
                username: 'mark_skog',
                status: 'walking',
                progressPercent: 50,
            });
            const active = '/account/trips/' + walking.tripId;
            const ownerTrack = await (await mark.request.get(active)).json();
            expect(ownerTrack.trip).toMatchObject({ access: 'owner', next_seq: walking.acknowledgedFixes });
            expect(ownerTrack.track.count).toBeGreaterThan(2);
            expect(ownerTrack.trip.ended_at_ms).toBeUndefined();
            expect((await primary.request.get(active)).status()).toBe(404);
            expect((await stranger.request.get(active)).status()).toBe(404);
            await primary.waitForTimeout(Math.max(0, Date.parse(walking.nextDueAt) - Date.now()));
            expect((await call('mark_walk', { action: 'advance' })).acknowledgedFixes).toBeGreaterThan(
                walking.acknowledgedFixes,
            );
            expect((await (await mark.request.get(active)).json()).track.count).toBeGreaterThan(ownerTrack.track.count);
            expect((await primary.request.get(active)).status()).toBe(404);
            await mark.getByRole('button', { name: 'Log out', exact: true }).click();
            await expect.poll(async () => (await mark.request.get('/account/me')).status()).toBe(401);
            expect((await (await primary.request.get('/account/me')).json()).user.username).toBe(peer);
            expect(await call('mark_walk', { action: 'finish' })).toMatchObject({
                status: 'finished',
                tripId: walking.tripId,
            });
            expect(await open(mark, 'mark')).toBe('mark_skog');
            expect((await (await mark.request.get(active)).json()).trip.ended_at_ms).toBeGreaterThan(0);
            expect((await primary.request.get(active)).status()).toBe(404);

            expect(await act('withdraw', { peer, walk: 'loop' })).toMatchObject({ outcome: 'withdrawn' });
            expect(await shared()).toHaveLength(1);
            expect(await act('remove', { peer })).toMatchObject({ relationship: 'absent', outcome: 'removed' });
            expect(await shared()).toEqual([]);

            await mark.getByRole('button', { name: 'Log out', exact: true }).click();
            await expect.poll(async () => (await mark.request.get('/account/me')).status()).toBe(401);
        } finally {
            await client.close();
            await Promise.all([primary.close(), mark.close(), stranger.close()]);
        }
    };
    await withMarkServer(check, 'localhost', false, live);
}

test('Mark setup finishes private walks on the disposable server and keeps account recovery', async ({ browser }) => {
    await withMarkServer(async ({ cwd, origin, databaseUrl, run }) => {
        expect(await run('status')).toMatchObject({ username: 'mark_skog', status: 'unverified' });
        await raceRegistrations(cwd, origin, databaseUrl);
        const first = await run('ensure');
        expect(first).toMatchObject({
            username: 'mark_skog',
            status: 'ready',
            stateCreated: true,
            history: { loop: 'uploaded', 'out-and-back': 'uploaded', private: 'uploaded' },
            tripRequests: 10,
            httpRequests: 15,
            pointsSent: 963,
        });
        const repeat = await run('ensure');
        expect(repeat).toMatchObject({
            username: 'mark_skog',
            status: 'ready',
            created: false,
            history: { loop: 'finished', 'out-and-back': 'finished', private: 'finished' },
            tripRequests: 3,
            httpRequests: 7,
            pointsSent: 0,
        });
        expect(await run('status')).toMatchObject({ username: 'mark_skog', status: 'ready', pointsSent: 0 });

        const saved = () =>
            JSON.parse(readFileSync(resolve(cwd, '.env.mark-state'), 'utf8'))[origin] as {
                accountId: number;
                fixtures: Record<string, { uuid: string; nextSeq: number; revision?: string }>;
            };
        const owner = await browser.newPage();
        try {
            await owner.goto(origin + '/logg-inn');
            const seed = readFileSync(resolve(cwd, '.env.agent-mcp'));
            const derive = (field: string) =>
                createHmac('sha256', seed).update(`${origin}/mark/${field}`).digest('hex');
            await owner.locator('input[name=email]').fill(`mark_${derive('email').slice(0, 32)}@example.com`);
            await owner.locator('input[name=password]').fill(derive('password'));
            await owner.locator('form button[type=submit]').click();
            await expect(owner.locator('[data-detail="username"]')).toHaveText('@mark_skog');

            const fixtures = saved().fixtures;
            const trips = await owner.request.get(origin + '/account/trips');
            expect(trips.status()).toBe(200);
            const { trips: list } = await trips.json();
            expect(list.map((trip: { name: string }) => trip.name)).toEqual([
                'Skog og mark',
                'Fram og tilbake',
                'For meg selv',
            ]);
            expect(list.reduce((sum: number, trip: { next_seq: number }) => sum + trip.next_seq, 0)).toBe(
                first.pointsSent,
            );
            const ownerPath = '/account/trips/' + fixtures.loop.uuid;
            const history = owner.waitForResponse(origin + ownerPath);
            await owner.goto(origin + '/turer/' + fixtures.loop.uuid);
            await expect(owner.getByTestId('trip-share')).toBeVisible();
            expect((await history).status()).toBe(200);
            const shares = await owner.request.get(origin + ownerPath + '/shares');
            expect(await shares.json()).toEqual({ shares: [] });

            const short = origin + '/account/trips/' + fixtures.private.uuid;
            const guard = await owner.request.get(short + '/unshared');
            const { revision } = await guard.json();
            const headers = { 'Sec-Fetch-Site': 'same-origin' };
            // These reach separate app requests. Either the code wins and deletion refuses, or the trip is already gone.
            const [grant, erase] = await Promise.all([
                owner.request.post(short + '/view', { headers }),
                owner.request.delete(short + '/unshared', { headers, data: { revision } }),
            ]);
            expect([
                [201, 412],
                [404, 204],
            ]).toContainEqual([grant.status(), erase.status()]);
            if (grant.status() === 201) expect((await owner.request.delete(short, { headers })).status()).toBe(204);
            expect((await run('ensure')).history.private).toBe('missing');
            expect((await run('repair')).history.private).toBe('uploaded');
            expect(saved().fixtures.private.uuid).not.toBe(fixtures.private.uuid);
            expect((await run('reset')).history.loop).toBe('replace');
            const reset = await run('reset', '--apply');
            expect(reset.history).toEqual({ loop: 'replaced', 'out-and-back': 'replaced', private: 'replaced' });
            const localSession = resolve(cwd, 'bin/agent/session.mjs');
            const source = readFileSync(localSession, 'utf8');
            const response = 'return { status, data: body ? parseJson(body, status) : undefined };';
            expect(source.includes(response)).toBe(true);
            // Lose the first 500-point response after the real database commits it.
            writeFileSync(
                localSession,
                source.replace(
                    response,
                    `
                if (method === 'POST' && json?.points?.length === 500 && status === 200)
                    throw new LocalSessionError('Simulated lost batch acknowledgement.');
                ${response}
            `,
                ),
            );
            try {
                await expect(run('ensure')).rejects.toThrow(/lost batch acknowledgement/);
            } finally {
                writeFileSync(localSession, source);
            }
            const afterLost = saved().fixtures['out-and-back'];
            expect(afterLost.nextSeq).toBe(0);
            const racing = origin + '/account/trips/' + afterLost.uuid;
            // Running batches update the line only. The first write to heat cells is in the guarded finish.
            const [recovered] = await raceLockedWrites(
                cwd,
                databaseUrl,
                'trip_cells',
                () => run('ensure'),
                async () => {
                    const edit = await owner.request.patch(racing, {
                        headers,
                        data: { name: 'Renamed while finishing' },
                    });
                    expect(edit.status()).toBe(200);
                },
            );
            expect(recovered.history['out-and-back']).toBe('uploaded');
            expect(recovered.pointsSent).toBe(first.pointsSent - 500 - 345);

            const ownRevision = saved().fixtures['out-and-back'].revision;
            expect(ownRevision).toMatch(/^[0-9a-f]{64}$/);
            const renamed = await (await owner.request.get(racing + '/unshared')).json();
            expect(renamed.trip.name).toBe('Renamed while finishing');
            expect(renamed.revision).not.toBe(ownRevision);
            expect((await run('reset')).history['out-and-back']).toBe('edited-or-incomplete');
            await run('reset', '--apply');
            expect((await (await owner.request.get(racing)).json()).trip.name).toBe('Renamed while finishing');
            expect((await owner.request.delete(racing, { headers })).status()).toBe(204);
            writeFileSync(
                localSession,
                source.replace(
                    response,
                    `
                if (method === 'POST' && json?.points?.length === 500 && status === 200)
                    throw new LocalSessionError('Simulated lost batch acknowledgement.');
                ${response}
            `,
                ),
            );
            try {
                await expect(run('repair')).rejects.toThrow(/lost batch acknowledgement/);
            } finally {
                writeFileSync(localSession, source);
            }
            const editable = origin + '/account/trips/' + saved().fixtures['out-and-back'].uuid;
            expect((await owner.request.patch(editable, { headers, data: { name: 'My manual edit' } })).status()).toBe(
                200,
            );
            expect((await run('ensure')).history['out-and-back']).toBe('edited');
            const stillEdited = (await (await owner.request.get(editable)).json()).trip;
            expect(stillEdited.name).toBe('My manual edit');
            expect(stillEdited.next_seq).toBe(500);
        } finally {
            await owner.close();
        }

        const before = saved();
        const oldIds = Object.values(before.fixtures).map(({ uuid }) => uuid);
        await deleteMark(cwd, origin, before.accountId);
        expect(await run('status')).toMatchObject({ status: 'unverified' });
        expect(saved()).toEqual(before);
        expect(await run('ensure')).toMatchObject({ created: true, stateCreated: true });
        const after = saved();
        expect(after.accountId).not.toBe(before.accountId);
        const reservations = Object.values(after.fixtures);
        expect(new Set(reservations.map(({ uuid }) => uuid)).size).toBe(3);
        for (const { uuid, nextSeq } of reservations) {
            expect(oldIds).not.toContain(uuid);
            expect(nextSeq).toBeGreaterThan(0);
        }

        await deleteMark(cwd, origin, after.accountId);
        const other = {
            name: 'Unrelated tester',
            username: 'mark_skog',
            email: 'other-tester@example.com',
            password: randomBytes(24).toString('hex'),
        };
        const challenge = await localApp(origin, '/api/auth/altcha');
        expect(challenge.status).toBe(200);
        const registration = await localApp(origin, '/api/auth/register', {
            ...other,
            altcha: await solveRegistration(JSON.parse(challenge.data)),
        });
        expect(registration.status).toBe(201);
        const { user } = JSON.parse(registration.data);
        await expect(run('ensure')).rejects.toThrow(/original worktree.*fresh disposable database/);
        expect(saved()).toEqual(after);
        expect((await accountLogin(origin, other.email, other.password)).user).toEqual(user);
    });
});

test('Mark plays one side of the demo and preserves manual direct shares on repeat', async ({ browser }) => {
    await withMarkServer(async ({ cwd, origin, run }) => {
        const peer = 'mark_test_peer';
        const page = await browser.newPage({ baseURL: origin });
        const headers = { 'Sec-Fetch-Site': 'same-origin', Accept: 'application/json' };
        const act = (action: string, ...options: string[]) => run(action, '--peer=' + peer, ...options);
        try {
            const registered = await page.request.post('/register', {
                headers,
                form: {
                    username: peer,
                    email: peer + '@example.com',
                    name: 'Synthetic walking partner',
                    altcha: await signupProof(page),
                    password: randomBytes(24).toString('hex'),
                },
                maxRedirects: 0,
            });
            expect([302, 303]).toContain(registered.status());
            expect(await act('demo')).toMatchObject({
                relationship: 'outgoing',
                outcome: 'requested',
                pointsSent: 963,
                httpRequests: 18,
            });
            await page.goto('/en/venner');
            await expect(page.getByTestId('friends-requests-in')).toContainText('mark_skog');
            expect(await act('demo')).toMatchObject({ relationship: 'outgoing', outcome: 'waiting', httpRequests: 8 });
            await expect(act('accept')).rejects.toThrow(/relationship: outgoing/);
            expect(await act('cancel')).toMatchObject({ relationship: 'absent', outcome: 'cancelled' });

            expect(await run('invites', '--invites=off')).toMatchObject({ invites: false, outcome: 'updated' });
            const ask = () => page.request.post('/account/friends', { headers, data: { username: 'mark_skog' } });
            const unavailable = await ask();
            expect(unavailable.status()).toBe(422);
            expect(await unavailable.json()).toMatchObject({ message: 'api.error.friend_unavailable' });
            expect(await run('invites', '--invites=on')).toMatchObject({ invites: true, outcome: 'updated' });
            expect((await ask()).status()).toBe(201);
            expect(await act('decline')).toMatchObject({ relationship: 'absent', outcome: 'declined' });
            expect((await (await page.request.get('/account/friends', { headers })).json()).friendships).toEqual([]);
            const incoming = await ask();
            expect(incoming.status()).toBe(201);
            const { friendship } = await incoming.json();
            expect(await act('status')).toMatchObject({ relationship: 'incoming', fixtureCounts: { finished: 3 } });
            expect(await act('demo')).toMatchObject({
                relationship: 'accepted',
                friendship: 'accepted',
                shares: { loop: 'created', 'out-and-back': 'created' },
                pointsSent: 0,
                httpRequests: 13,
            });
            const statusPath = '/account/trips/shared';
            const list = () => page.request.get(statusPath, { headers }).then((response) => response.json());
            const mark = JSON.parse(readFileSync(resolve(cwd, '.env.mark-state'), 'utf8'))[origin];
            const loopGpx = '/account/trips/' + mark.fixtures.loop.uuid + '/gpx';
            const outGpx = '/account/trips/' + mark.fixtures['out-and-back'].uuid + '/gpx';
            const sent = (await list()).trips;
            expect(sent).toHaveLength(2);
            expect(sent).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({ cut: { start_m: 200, end_m: 200, empty: false }, gpx: false }),
                    expect.objectContaining({ cut: { start_m: 500, end_m: 500, empty: false }, gpx: true }),
                ]),
            );
            expect((await page.request.get(loopGpx, { headers })).status()).toBe(403);
            expect((await page.request.get(outGpx, { headers })).status()).toBe(200);
            await page.goto('/en/kart');
            await expect(page.getByTestId('map-find-badge')).toHaveText('2');
            const viewed = page.waitForResponse(
                (response) =>
                    response.url().endsWith('/account/trips/shared/seen') && response.request().method() === 'POST',
            );
            await page.getByTestId('map-find').click();
            await page.getByTestId('route-tab-mine').click();
            expect((await viewed).status()).toBe(204);
            const sharedWithMe = page.getByTestId('map-finder-shared');
            await expect(sharedWithMe.getByTestId('map-trip-' + mark.fixtures.loop.uuid)).toContainText('Skog og mark');
            await expect(sharedWithMe.getByTestId('map-trip-' + mark.fixtures['out-and-back'].uuid)).toContainText(
                'Fram og tilbake',
            );
            await expect(page.getByTestId('map-find-badge')).toHaveCount(0);
            expect(await act('share', '--walk=loop', '--hide-ends-m=330')).toMatchObject({ outcome: 'updated' });
            expect(await act('demo')).toMatchObject({
                shares: { loop: 'kept', 'out-and-back': 'kept' },
                pointsSent: 0,
                httpRequests: 10,
            });
            expect((await list()).trips).toContainEqual(
                expect.objectContaining({
                    cut: { start_m: 330, end_m: 330, empty: false },
                    gpx: false,
                }),
            );

            expect(await act('share', '--walk=loop', '--gpx=on')).toMatchObject({ outcome: 'updated' });
            expect((await page.request.get(loopGpx, { headers })).status()).toBe(200);
            expect((await list()).trips).toContainEqual(
                expect.objectContaining({ cut: { start_m: 330, end_m: 330, empty: false }, gpx: true }),
            );

            const counter = randomUUID();
            await seedTrip(page, counter, 'A synthetic walk shared back', markTestWaypoints);
            const shared = await page.request.post(`/account/trips/${counter}/shares`, {
                headers,
                data: { kind: 'friend', friends: [friendship.id], hide_ends_m: 0, gpx: true },
            });
            expect(shared.status()).toBe(201);
            const inbox = {
                matching: 1,
                unseen: 1,
                badges: { sharedTrips: 1 },
                rights: [{ startM: 0, endM: 0, empty: false, gpx: true, count: 1 }],
            };
            expect(await act('inbox')).toMatchObject(inbox);
            expect(await act('inbox')).toMatchObject(inbox);
            expect(await act('seen')).toMatchObject({ outcome: 'seen', scope: 'account' });
            expect(await act('inbox')).toMatchObject({ matching: 1, unseen: 0, badges: { sharedTrips: 0 } });

            expect(await act('share', '--walk=private')).toMatchObject({ outcome: 'created' });
            expect((await list()).trips).toContainEqual(
                expect.objectContaining({
                    cut: { start_m: 200, end_m: 200, empty: true },
                    gpx: false,
                }),
            );
            expect(await act('withdraw', '--walk=private')).toMatchObject({ outcome: 'withdrawn' });
            expect(await act('remove')).toMatchObject({ relationship: 'absent', outcome: 'removed' });
            expect((await list()).trips).toEqual([]);
            expect(await act('block')).toMatchObject({ outcome: 'blocked' });
            expect((await ask()).status()).toBe(422);
            await expect(act('demo')).rejects.toThrow(/peer is unavailable/);
            expect(await act('unblock')).toMatchObject({ relationship: 'absent', outcome: 'unblocked' });
            expect((await list()).trips).toEqual([]);
            expect((await ask()).status()).toBe(201);
            expect(await act('request', '--cross')).toMatchObject({ relationship: 'accepted', outcome: 'accepted' });
            expect((await list()).trips).toEqual([]);

            const state = resolve(cwd, '.env.mark-state');
            const saved = readFileSync(state, 'utf8');
            const interrupted = JSON.parse(saved);
            delete interrupted[origin].fixtures.loop.revision;
            delete interrupted[origin].fixtures['out-and-back'].revision;
            writeFileSync(state, JSON.stringify(interrupted));
            try {
                await expect(act('demo')).rejects.toMatchObject({
                    code: 1,
                    stdout: expect.stringContaining('"outcome": "incomplete"'),
                });
                expect((await list()).trips).toEqual([]);
            } finally {
                writeFileSync(state, saved);
            }

            const markPage = await browser.newPage({ baseURL: origin });
            try {
                const seed = readFileSync(resolve(cwd, '.env.agent-mcp'));
                const derive = (field: string) =>
                    createHmac('sha256', seed).update(`${origin}/mark/${field}`).digest('hex');
                const signedIn = await markPage.request.post('/login', {
                    headers,
                    form: { email: `mark_${derive('email').slice(0, 32)}@example.com`, password: derive('password') },
                    maxRedirects: 0,
                });
                expect([302, 303]).toContain(signedIn.status());

                const peerFriendship = async () => {
                    const friends = await page.request.get('/account/friends', { headers });
                    expect(friends.status()).toBe(200);
                    return (await friends.json()).friendships[0];
                };
                const accepted = await peerFriendship();
                const loop = `/account/trips/${mark.fixtures.loop.uuid}`;
                const direct = loop + '/friend-share/' + accepted.id;
                const broad = await markPage.request.post(loop + '/shares', {
                    headers,
                    data: { kind: 'all_friends', hide_ends_m: 0, gpx: true },
                });
                expect(broad.status()).toBe(201);
                const [guarded, manual] = await Promise.all([
                    markPage.request.put(direct, {
                        headers,
                        data: {
                            username: peer,
                            expected: null,
                            revision: mark.fixtures.loop.revision,
                            hide_ends_m: 200,
                            gpx: true,
                        },
                    }),
                    markPage.request.post(loop + '/shares', {
                        headers,
                        data: { kind: 'friend', friends: [accepted.id], hide_ends_m: 700, gpx: false },
                    }),
                ]);
                expect([201, 412]).toContain(guarded.status());
                expect(manual.status()).toBe(201);
                expect((await list()).trips).toEqual([
                    expect.objectContaining({ cut: { start_m: 700, end_m: 700, empty: false }, gpx: false }),
                ]);
                expect((await page.request.get(loopGpx, { headers })).status()).toBe(403);
                expect(await act('withdraw', '--walk=loop')).toMatchObject({ outcome: 'withdrawn' });
                expect((await list()).trips).toEqual([
                    expect.objectContaining({ cut: { start_m: 0, end_m: 0, empty: false }, gpx: true }),
                ]);
                expect((await page.request.get(loopGpx, { headers })).status()).toBe(200);

                await act('remove');
                await act('request');
                const pending = await peerFriendship();
                const [accept, cancel] = await Promise.all([
                    page.request.post(`/account/friends/${pending.id}/accept`, { headers }),
                    markPage.request.delete(`/account/friends/${pending.id}/conditional`, {
                        headers,
                        data: { username: peer, action: 'cancel' },
                    }),
                ]);
                expect([
                    [200, 412],
                    [404, 204],
                ]).toContainEqual([accept.status(), cancel.status()]);
                expect((await peerFriendship())?.state ?? 'absent').toBe(accept.ok() ? 'accepted' : 'absent');
            } finally {
                await markPage.close();
            }
        } finally {
            await page.close();
        }
    });
});

test('ordinary friend grants serialize with guarded removal and blocking in either order', async ({ browser }) => {
    await withMarkServer(async ({ cwd, origin, databaseUrl }) => {
        const owner = await browser.newPage({ baseURL: origin });
        const peer = await browser.newPage({ baseURL: origin });
        const headers = { 'Sec-Fetch-Site': 'same-origin', Accept: 'application/json' };
        try {
            for (const [page, username] of [
                [owner, 'walk_owner'],
                [peer, 'walk_peer'],
            ] as const) {
                const signup = await page.request.post('/register', {
                    headers,
                    form: {
                        username,
                        email: username + '@example.com',
                        name: 'Synthetic walker',
                        altcha: await signupProof(page),
                        password: randomBytes(24).toString('hex'),
                    },
                    maxRedirects: 0,
                });
                expect([302, 303]).toContain(signup.status());
            }
            const uuid = randomUUID();
            await seedTrip(owner, uuid, 'Synthetic walk', markTestWaypoints);
            const trip = '/account/trips/' + uuid;
            for (const [action, edit] of [
                ['remove', false],
                ['block', false],
                ['remove', true],
                ['block', true],
            ] as const) {
                for (const grantFirst of [true, false]) {
                    const asked = await owner.request.post('/account/friends', {
                        headers,
                        data: { username: 'walk_peer' },
                    });
                    expect(asked.status()).toBe(201);
                    const { id } = (await asked.json()).friendship;
                    const pair = '/account/friends/' + id;
                    expect((await peer.request.post(pair + '/accept', { headers })).status()).toBe(200);
                    const create = () =>
                        owner.request.post(trip + '/shares', {
                            headers,
                            data: { kind: 'friend', friends: [id], hide_ends_m: 200, gpx: false },
                        });
                    const prior = edit ? await create() : undefined;
                    if (prior) expect(prior.status()).toBe(201);
                    const shareId = prior && (await prior.json()).shares[0].id;
                    const grant = edit
                        ? () => owner.request.patch(trip + '/shares/' + shareId, { headers, data: { gpx: true } })
                        : create;
                    const remove = () =>
                        action === 'remove'
                            ? peer.request.delete(pair + '/conditional', {
                                  headers,
                                  data: { username: 'walk_owner', action },
                              })
                            : peer.request.post('/account/blocks/conditional', {
                                  headers,
                                  data: {
                                      username: 'walk_owner',
                                      expected: { id, state: 'accepted', direction: 'incoming' },
                                  },
                              });
                    // Both ordinary writes and the friendship's cascading DELETE write trip_shares.
                    const [first, second] = await raceLockedWrites(
                        cwd,
                        databaseUrl,
                        'trip_shares',
                        grantFirst ? grant : remove,
                        grantFirst ? remove : grant,
                    );
                    const [made, removed] = grantFirst ? [first, second] : [second, first];
                    expect(removed.status()).toBe(action === 'remove' ? 204 : 201);
                    if (edit) {
                        expect(made.status()).toBe(grantFirst ? 200 : 404);
                        if (grantFirst) expect((await made.json()).share).toMatchObject({ id: shareId, gpx: true });
                    } else {
                        expect(made.status()).toBe(grantFirst ? 201 : 422);
                        if (!grantFirst)
                            expect((await made.json()).errors['friends.0']).toEqual(['api.error.not_friends']);
                    }
                    expect(
                        (await owner.request.get(trip + '/friend-share/' + id + '?username=walk_peer')).status(),
                    ).toBe(412);
                    expect(await (await owner.request.get(trip + '/shares')).json()).toEqual({ shares: [] });
                    expect((await peer.request.get(trip)).status()).toBe(404);
                    if (action === 'block') {
                        const { block } = await removed.json();
                        expect((await peer.request.delete('/account/blocks/' + block.id, { headers })).status()).toBe(
                            204,
                        );
                    }
                }
            }
            // After a guarded creation commits, an ordinary removal must see the new cut before cascading.
            const revision = (await (await owner.request.get(trip + '/unshared')).json()).revision;
            for (const grantFirst of [true, false]) {
                const asked = await owner.request.post('/account/friends', {
                    headers,
                    data: { username: 'walk_peer' },
                });
                expect(asked.status()).toBe(201);
                const { id } = (await asked.json()).friendship;
                const pair = '/account/friends/' + id;
                expect((await peer.request.post(pair + '/accept', { headers })).status()).toBe(200);
                const grant = () =>
                    owner.request.put(trip + '/friend-share/' + id, {
                        headers,
                        data: { username: 'walk_peer', expected: null, hide_ends_m: 300, gpx: false, revision },
                    });
                const remove = () => peer.request.delete(pair, { headers });
                const [first, second] = await raceLockedWrites(
                    cwd,
                    databaseUrl,
                    'trip_shares',
                    grantFirst ? grant : remove,
                    grantFirst ? remove : grant,
                );
                const [made, removed] = grantFirst ? [first, second] : [second, first];
                expect(made.status()).toBe(grantFirst ? 201 : 412);
                expect(removed.status()).toBe(204);
                expect((await peer.request.get(trip)).status()).toBe(404);
                const { lock, finished } = databaseLock(cwd, databaseUrl);
                // This database has one trip. No grant or cut can remain after its only friendship is removed.
                lock.stdin.end(`
                    DO $$ BEGIN
                        IF EXISTS (SELECT FROM trip_shares) OR EXISTS (SELECT FROM trip_cuts)
                           OR EXISTS (SELECT FROM trip_cut_cells) THEN RAISE EXCEPTION 'orphaned fixture grant or cut'; END IF;
                    END $$;
                `);
                expect((await finished)[0], 'ordinary removal leaves no direct grant, cut or cell').toBe(0);
            }
            // A repeat may return the original block or create a new one after an explicit unblock.
            const block = () =>
                peer.request.post('/account/blocks/conditional', {
                    headers,
                    data: { username: 'walk_owner', expected: null },
                });
            for (const blockFirst of [true, false]) {
                const initial = await block();
                expect(initial.status()).toBe(201);
                const { id } = (await initial.json()).block;
                const unblock = () => peer.request.delete('/account/blocks/' + id, { headers });
                const [first, second] = await raceLockedWrites(
                    cwd,
                    databaseUrl,
                    'blocks',
                    blockFirst ? block : unblock,
                    blockFirst ? unblock : block,
                );
                const [repeated, removed] = blockFirst ? [first, second] : [second, first];
                expect(repeated.status()).toBe(blockFirst ? 200 : 201);
                expect(removed.status()).toBe(204);
                const current = (await repeated.json()).block;
                const stored = (await (await peer.request.get('/account/blocks')).json()).blocks;
                if (blockFirst) {
                    expect(current.id).toBe(id);
                    expect(stored).toEqual([]);
                } else {
                    expect(current.id).not.toBe(id);
                    expect(stored).toEqual([current]);
                }
                expect((await (await peer.request.get('/account/friends')).json()).friendships).toEqual([]);
                expect((await peer.request.get(trip)).status()).toBe(404);
            }
        } finally {
            await owner.close();
            await peer.close();
        }
    });
});

test('DEV replay uses only the selected cut while the viewer records and clears on withdrawal', async ({ browser }) => {
    test.setTimeout(150_000);
    await withMarkServer(
        async ({ cwd, origin, run }) => {
            const peer = 'replay_walker';
            const context = await browser.newContext({
                baseURL: origin,
                // The replay starts paused for a person who asked for less motion (tried further down).
                reducedMotion: 'no-preference',
                permissions: ['geolocation'],
                geolocation: { latitude: 61.49, longitude: 8.78, accuracy: 6 },
            });
            await steadyGeolocation(context);
            const page = await context.newPage();
            const { foreign } = await stubImagery(page, origin);
            const failures: string[] = [];
            page.on('pageerror', (err) => failures.push(err.message));
            const headers = { 'Sec-Fetch-Site': 'same-origin', Accept: 'application/json' };
            try {
                const registration = await page.request.post('/register', {
                    headers,
                    form: {
                        username: peer,
                        email: peer + '@example.com',
                        name: 'Synthetic viewer',
                        altcha: await signupProof(page),
                        password: randomBytes(22).toString('hex'),
                    },
                    maxRedirects: 0,
                });
                expect([302, 303]).toContain(registration.status());
                await run('ensure');
                expect(
                    (
                        await page.request.post('/account/friends', { headers, data: { username: 'mark_skog' } })
                    ).status(),
                ).toBe(201);
                expect(await run('demo', '--peer=' + peer)).toMatchObject({ relationship: 'accepted' });
                await page.goto('/en/profil');
                await page.evaluate(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
                await page.goto('/en/kart');
                await liveMapReady(page);
                const state = JSON.parse(readFileSync(resolve(cwd, '.env.mark-state'), 'utf8'))[origin];
                const uuid = state.fixtures.loop.uuid;
                const select = async (id = uuid) => {
                    await openFinder(page);
                    await page.getByTestId('route-tab-mine').click();
                    await page
                        .getByTestId('map-finder-shared')
                        .getByTestId('map-trip-' + id)
                        .click();
                    await expect(page.getByTestId('mark-start')).toBeVisible();
                    return '/account/trips/' + id;
                };
                // Follow another shared route first. Replay must never borrow its line or stop it.
                const otherId = state.fixtures['out-and-back'].uuid;
                await select(otherId);
                await page.getByTestId('map-review-follow').click();
                const following = page.getByTestId('map-pair');
                await expect(following).toBeVisible();
                const route = async () => (await sourceData(page, 'follow-route'))?.geometry?.coordinates;
                await expect.poll(route).toBeDefined();
                const originalRoute = await route();
                const stillFollowing = async () => {
                    await expect(following).toBeVisible();
                    expect(await route()).toEqual(originalRoute);
                };
                const url = await select();
                const ordinary = await (await page.request.get(url)).json();
                expect(ordinary).not.toHaveProperty('mark_preview');
                const certified = await (await page.request.get(url, { headers: { 'X-Mark-Preview': '1' } })).json();
                expect(certified).toEqual({ ...ordinary, mark_preview: true });
                const expected = ordinary.track;
                const reads: number[] = [];
                page.on('request', (req) => {
                    if (req.url() === origin + url) reads.push(Date.now());
                });
                const trail = async () =>
                    (await sourceData(page, 'mark-replay'))?.features?.[0].geometry.coordinates[0] as
                        | number[][]
                        | undefined;
                const moving = async () =>
                    (await sourceData(page, 'mark-motion'))?.features?.[1].geometry.coordinates[0]?.at(-1);
                // Inspect the first DOM frame with a pick, and from `sample` until the next call every frame the map draws.
                const painted = await page.evaluateHandle(() => {
                    const host = document.querySelector('[data-map="host"]')! as unknown as Record<symbol, any>;
                    const map = host[Symbol.for('turlink.live-map')].map;
                    const frames: boolean[] = [];
                    let drawn: boolean[] = [];
                    const look = () =>
                        drawn.push(
                            ['mark-path', 'mark-recent'].every(
                                (id) => map.getLayer(id) && map.queryRenderedFeatures({ layers: [id] }).length > 0,
                            ) && !!document.querySelector('[data-testid="mark-pick"]'),
                        );
                    const sample = () => {
                        const seen = drawn;
                        drawn = [];
                        map.off('render', look).on('render', look);
                        return seen;
                    };
                    new MutationObserver((records) => {
                        for (const record of records)
                            for (const el of record.addedNodes) {
                                if (el instanceof HTMLElement && el.dataset.testid === 'mark-pick')
                                    frames.push(
                                        Boolean(
                                            map.getLayer('mark-recent') &&
                                            map.isSourceLoaded('mark-replay') &&
                                            map.isSourceLoaded('mark-motion') &&
                                            map.queryRenderedFeatures({ layers: ['mark-path'] }).length > 0 &&
                                            map.queryRenderedFeatures({ layers: ['mark-recent'] }).length > 0,
                                        ),
                                    );
                            }
                    }).observe(map.getContainer(), { childList: true, subtree: true });
                    return { frames, sample };
                });
                const launch = async () => {
                    await page.getByTestId('mark-start').press('Enter');
                    await expect(page.getByTestId('mark-pick')).toHaveText('MK');
                    await expect(page.getByTestId('mark-pause')).toBeFocused();
                    await expect.poll(trail).toBeDefined();
                };
                await launch();
                await stillFollowing();
                const first = (await trail())!;
                expect(first[0]).toEqual([expected.lon[0], expected.lat[0]]);
                expect(first.length / expected.count).toBeCloseTo(0.5, 1);
                const moved = async () => {
                    const position = await moving();
                    return !!position && position[0] !== first.at(-1)![0];
                };
                // The review fits its own route for 600 ms. Replay can already be ready during that fit.
                await expect
                    .poll(() =>
                        page.evaluate(() => {
                            const host = document.querySelector('[data-map="host"]')! as unknown as Record<symbol, any>;
                            return host[Symbol.for('turlink.live-map')].map.isMoving();
                        }),
                    )
                    .toBe(false);
                const camera = await mapCentre(page);
                await expect.poll(moved).toBe(true);
                const second = await moving();
                await expect.poll(moving).not.toEqual(second);
                expect(await mapCentre(page)).toEqual(camera);
                await page.getByTestId('mark-pause').click();
                await page.getByTestId('mark-restart').click();
                await expect.poll(moving).toEqual(first.at(-1));
                await page.getByTestId('mark-find').click();
                expect((await mapCentre(page))!.lon).toBeCloseTo(first.at(-1)![0], 5);
                await stillFollowing();
                await page.getByTestId('mark-speed').click();
                await page.getByTestId('mark-pause').press('Space');
                await page.getByTestId('map-layers').click();
                // A change of base layer keeps the style, so the pick and both strokes stay on in every frame, over the new base.
                await painted.evaluate((it) => void it.sample());
                await page.getByTestId('map-layer-satellite').click();
                // Read the order from one loaded style. The next replay fix can start a source update between reads.
                const strokes = ['imagery', 'mark-path', 'mark-recent'];
                await expect
                    .poll(async () => (await liveLayers(page)).filter((id) => strokes.includes(id)))
                    .toEqual(strokes);
                await expect(page.getByTestId('mark-pick')).toBeVisible();
                const satellite = await painted.evaluate((it) => it.sample());
                await page.getByTestId('map-layer-outdoor').click();
                await page.keyboard.press('Escape');
                await expect
                    .poll(() => liveLayers(page).then((ids) => ids.length > 0 && !ids.includes('imagery')))
                    .toBe(true);
                await expect(page.getByTestId('mark-pick')).toBeVisible();
                const outdoor = await painted.evaluate((it) => it.sample());
                for (const drawn of [satellite, outdoor]) {
                    expect(drawn.length).toBeGreaterThan(0);
                    expect(drawn).not.toContain(false);
                }
                expect(await painted.evaluate((it) => it.frames)).toEqual([true]);
                await stillFollowing();
                // Hold a fresh focus check. The old path must be gone until this specific reply arrives.
                let release!: () => void;
                const waiting = new Promise<void>((done) => (release = done));
                await page.route(
                    origin + url,
                    async (route) => {
                        await waiting;
                        await route.continue();
                    },
                    { times: 1 },
                );
                const renewed = page.waitForRequest(origin + url);
                await page.evaluate(() => window.dispatchEvent(new Event('focus')));
                await renewed;
                expect(await sourceData(page, 'mark-replay')).toBeNull();
                release();
                await expect(page.getByTestId('mark-pick')).toBeAttached();
                // Keep an old Shared response in flight while the selected permission goes away. The list is read as it
                // stood, and the share withdrawn, BEFORE the page asks: a check of the shared trips has two seconds before
                // the page hides them all, Follow's too (`sharedHint`, `trips/model.ts`), and the command takes about that.
                const old = await page.request.get('/account/trips/shared?limit=100');
                await run('withdraw', '--peer=' + peer, '--walk=loop');
                let releaseList!: () => void;
                const listGate = new Promise<void>((done) => (releaseList = done));
                let gotList!: () => void;
                const captured = new Promise<void>((done) => (gotList = done));
                await page.route(
                    '**/account/trips/shared?limit=*',
                    async (intercepted) => {
                        gotList();
                        await listGate;
                        await intercepted.fulfill({ response: old });
                    },
                    { times: 1 },
                );
                await openFinder(page);
                await page.getByTestId('route-tab-mine').click();
                await captured;
                const answered = page.waitForResponse('**/account/trips/shared?limit=*');
                try {
                    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
                    await expect(page.getByTestId('mark-failed')).toBeVisible();
                    await stillFollowing();
                } finally {
                    releaseList();
                }
                await (await answered).finished();
                await expect(page.getByTestId('map-trip-' + uuid)).toHaveCount(0);
                await page.keyboard.press('Escape');
                await stopFollowing(page);
                await run('demo', '--peer=' + peer);
                await page.getByTestId('mark-failed').click();
                expect(await sourceData(page, 'mark-replay')).toBeNull();

                await page.setViewportSize({ width: 375, height: 812 });
                await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
                await page.emulateMedia({ reducedMotion: 'reduce' });
                await select();
                await launch();
                await expect(page.getByTestId('mark-pause')).toHaveText('Resume');
                await expect(page.getByTestId('mark-find')).toBeInViewport();
                await page.getByTestId('mark-pause').click();
                await page.getByTestId('map-record').click();
                await page.getByTestId('map-zone-offer-skip').click();
                await expect(page.getByTestId('map-numbers')).toBeVisible();
                const own = () => sourceData(page, 'record-line').then((data) => data?.geometry?.coordinates);
                // The recorder's interval is two seconds. Send two real browser fixes in a different place.
                const fix = (latitude: number) =>
                    page.context().setGeolocation({ latitude, longitude: 8.78, accuracy: 6 });
                await page.waitForTimeout(2150);
                await fix(61.4906);
                await page.waitForTimeout(2150);
                await fix(61.4912);
                await expect
                    .poll(async () => (await own())?.[0]?.slice(-2))
                    .toEqual([
                        [8.78, 61.4906],
                        [8.78, 61.4912],
                    ]);
                const original = await own();
                await expect.poll(moved, { timeout: 9000 }).toBe(true);
                for (const [width, height] of [
                    [320, 568],
                    [568, 320],
                    [375, 812],
                ]) {
                    await page.setViewportSize({ width, height });
                    await expect(page.getByTestId('map-controller')).toBeInViewport({ ratio: 1 });
                    await page.getByTestId('mark-find').click();
                    await expect(page.getByTestId('mark-pick')).toBeInViewport({ ratio: 1 });
                    const visible = await page.getByTestId('mark-pick').evaluate((pick) => {
                        const box = pick.getBoundingClientRect();
                        return Array.from(document.querySelectorAll('.map-foot > *, .map-tools')).every((pane) => {
                            const r = pane.getBoundingClientRect();
                            return (
                                !r.width ||
                                !r.height ||
                                r.top >= box.bottom ||
                                r.bottom <= box.top ||
                                r.left >= box.right ||
                                r.right <= box.left
                            );
                        });
                    });
                    expect(visible).toBe(true);
                }
                expect(await own()).toEqual(original);
                expect(reads.length).toBeGreaterThanOrEqual(3);
                await expect(page.getByTestId('mark-pick')).toBeVisible();
                expect(await moved()).toBe(true);
                await run('withdraw', '--peer=' + peer, '--walk=loop');
                await expect(page.getByTestId('mark-pick')).toHaveCount(0, { timeout: 14000 });
                expect(await sourceData(page, 'mark-replay')).toBeNull();
                await expect(page.getByTestId('map-numbers')).toBeVisible();
                expect(await own()).toEqual(original);
                await page.getByTestId('map-finish').click();
                await page.getByTestId('map-finish-save').click();
                const saved = async () => (await (await page.request.get('/account/trips')).json()).trips;
                await expect.poll(async () => (await saved())[0]?.ended_at_ms).toBeTruthy();
                const walks = await saved();
                expect(walks).toHaveLength(1);
                const track = (await (await page.request.get('/account/trips/' + walks[0].uuid)).json()).track;
                expect(track.lon.map((lon: number, index: number) => [lon, track.lat[index]])).toEqual(original.flat());

                // A replay request can be first to consume the session's one deleted-account refusal.
                const held = () =>
                    page.evaluate(
                        () =>
                            new Promise<number>((resolve, reject) => {
                                const open = indexedDB.open('turlink-record');
                                open.onerror = () => reject(open.error);
                                open.onsuccess = () => {
                                    const db = open.result;
                                    const count = db.transaction('trips').objectStore('trips').count();
                                    count.onsuccess = () => resolve(count.result);
                                    count.onerror = () => reject(count.error);
                                    db.close();
                                };
                            }),
                    );
                expect(await held()).toBe(1);
                const other = await select(state.fixtures['out-and-back'].uuid);
                await launch();
                let deliver!: () => void;
                const pending = new Promise<void>((done) => (deliver = done));
                await page.route(
                    origin + other,
                    async (check) => {
                        await pending;
                        await check.fulfill({ status: 401, json: { message: 'api.error.account_deleted' } });
                    },
                    { times: 1 },
                );
                const dispatched = page.waitForRequest(origin + other);
                await page.evaluate(() => window.dispatchEvent(new Event('focus')));
                await dispatched;
                await page.getByTestId('mark-stop').click();
                // Another map tab can receive a plain upload refusal before this tab's one-shot
                // deletion. The captured account's walks still go after its shared hint has gone.
                const uploader = await page.context().newPage();
                await uploader.goto(origin + '/en/kart');
                await liveMapReady(uploader);
                // The preview consumed the one deletion message. The storage event can prompt /me
                // in the first tab, where this synthetic expired session must also look signed out.
                await page.route('**/account/me', (route) =>
                    route.fulfill({ status: 401, json: { message: 'api.error.unauthenticated' } }),
                );
                await uploader.route('**/account/trips/*', async (route) => {
                    if (route.request().method() === 'PUT')
                        await route.fulfill({ status: 401, json: { message: 'api.error.unauthenticated' } });
                    else await route.continue();
                });
                // The tabs share the device's walks, and either one's beat may be first to the ended one (the other's round
                // is skipped, or still running). From this tab the upload goes nowhere, so the server never takes the walk
                // past the refusal the other tab is to meet.
                await page.route('**/account/trips/*', (route) =>
                    route.request().method() === 'PUT' ? route.abort() : route.fallback(),
                );
                await uploader.getByTestId('map-record').click();
                await expect(uploader.getByTestId('map-numbers')).toBeVisible();
                await page.waitForTimeout(2150);
                await fix(61.4918);
                await page.waitForTimeout(2150);
                await fix(61.4924);
                await expect
                    .poll(async () => (await sourceData(uploader, 'record-line'))?.geometry?.coordinates?.[0]?.at(-1))
                    .toEqual([8.78, 61.4924]);
                // Sent at once, or else on a later beat of the tab (every five seconds).
                const upload = uploader.waitForResponse((r) => r.request().method() === 'PUT' && r.status() === 401, {
                    timeout: 15_000,
                });
                await uploader.getByTestId('map-finish').click();
                await uploader.getByTestId('map-finish-save').click();
                await (await upload).finished();
                await expect.poll(() => page.evaluate(() => localStorage.getItem('turlink-account-id'))).toBeNull();
                expect(await held()).toBe(2);
                await uploader.close();
                deliver();
                await expect(page.getByTestId('map-note-account-deleted')).toBeVisible();
                await expect(page.getByTestId('mark-pick')).toHaveCount(0);
                expect(await held()).toBe(0);
                expect(await page.evaluate(() => localStorage.getItem('turlink-account-id'))).toBeNull();
                await page.unroute('**/account/me');
                await page.unroute('**/account/trips/*');
                // Reverse the order. A newly opened tab's very first /me owns the deletion.
                // The existing tab's replay loses the hint before that first response arrives.
                await page.goto('/en/profil');
                await page.goto('/en/kart');
                await liveMapReady(page);
                await page.getByTestId('map-record').click();
                await expect(page.getByTestId('map-numbers')).toBeVisible();
                await page.waitForTimeout(2150);
                await fix(61.493);
                await page.waitForTimeout(2150);
                await fix(61.4936);
                await expect.poll(async () => (await own())?.[0]?.at(-1)).toEqual([8.78, 61.4936]);
                await page.getByTestId('map-finish').click();
                await page.getByTestId('map-finish-save').click();
                await expect.poll(held).toBe(1);
                await select(otherId);
                await launch();
                const newcomer = await context.newPage();
                let releaseInitial!: () => void;
                const initial = new Promise<void>((resolve) => (releaseInitial = resolve));
                await newcomer.route('**/account/me', async (route) => {
                    await initial;
                    await route.fulfill({ status: 401, json: { message: 'api.error.account_deleted' } });
                });
                const asked = newcomer.waitForRequest('**/account/me');
                await newcomer.goto(origin + '/en/kart');
                await asked;
                const generation = await page.evaluate(() => localStorage.getItem('turlink-account-generation'));
                await page.route(
                    origin + other,
                    (route) => route.fulfill({ status: 401, json: { message: 'api.error.unauthenticated' } }),
                    { times: 1 },
                );
                await page.evaluate(() => window.dispatchEvent(new Event('focus')));
                await expect.poll(() => page.evaluate(() => localStorage.getItem('turlink-account-id'))).toBeNull();
                expect(await page.evaluate(() => localStorage.getItem('turlink-mark-expired-generation'))).toBe(
                    generation,
                );
                expect(await held()).toBe(1);
                releaseInitial();
                await expect(newcomer.getByTestId('map-note-account-deleted')).toBeVisible();
                await expect.poll(held).toBe(0);
                await newcomer.close();

                // The list reader and the automatic CSRF refresh have no deletion UI of their own.
                // Both must deliver their 401 to the same session as an explicit replay check.
                for (const csrf of [false, true]) {
                    await page.goto('/en/profil');
                    await page.goto('/en/kart');
                    await liveMapReady(page);
                    expect(
                        await page.evaluate(() => localStorage.getItem('turlink-mark-expired-generation')),
                    ).toBeNull();
                    await expect
                        .poll(() => page.evaluate(() => localStorage.getItem('turlink-account-id')))
                        .not.toBeNull();
                    const deleted = { status: 401, json: { message: 'api.error.account_deleted' } };
                    let attempts = 0;
                    if (csrf) {
                        await page.route(
                            '**/account/trips/shared?limit=*',
                            async (route) => {
                                const response = await route.fetch();
                                const json = await response.json();
                                json.trips[0].new = true;
                                await route.fulfill({ response, json });
                            },
                            { times: 1 },
                        );
                        await page.route('**/account/trips/shared/seen', (route) => {
                            attempts++;
                            return route.fulfill({ status: 403, headers: { 'X-CSRF-Error': 'token-mismatch' } });
                        });
                        await page.route('**/account/me', (route) => route.fulfill(deleted), { times: 1 });
                    } else
                        await page.route('**/account/trips/shared?limit=*', (route) => route.fulfill(deleted), {
                            times: 1,
                        });
                    await page.getByTestId('map-find').click();
                    await page.getByTestId('route-tab-mine').click();
                    await expect(page.getByTestId('map-note-account-deleted')).toBeVisible();
                    expect(attempts).toBe(csrf ? 1 : 0);
                    expect(await page.evaluate(() => localStorage.getItem('turlink-account-id'))).toBeNull();
                }
                expect(foreign).toEqual([]);
                expect(failures).toEqual([]);
            } finally {
                await context.close();
            }
        },
        '127.0.0.1',
        true,
    );
});

test('DEV replay rejects lookalikes and cancels outstanding reads on a cross-tab removal and logout', async ({
    browser,
}) => {
    await withMarkServer(
        async ({ origin, cwd, run }) => {
            const context = await browser.newContext({ baseURL: origin });
            const page = await context.newPage();
            const account = await context.newPage();
            const owner = await browser.newPage({ baseURL: origin });
            const headers = { 'Sec-Fetch-Site': 'same-origin', Accept: 'application/json' };
            const preview = { 'X-Mark-Preview': '1' };
            const name = 'replay_peer';
            const password = randomBytes(22).toString('hex');
            const email = name + '@example.com';
            const { foreign } = await stubImagery(page, origin);
            try {
                const registered = await page.request.post('/register', {
                    headers,
                    form: { name: 'Viewer', username: name, email, password, altcha: await signupProof(page) },
                    maxRedirects: 0,
                });
                expect([302, 303]).toContain(registered.status());
                await run('ensure');
                const connect = async () => {
                    expect(
                        (
                            await page.request.post('/account/friends', {
                                headers,
                                data: { username: 'mark_skog' },
                            })
                        ).status(),
                    ).toBe(201);
                    expect(await run('demo', '--peer=' + name)).toMatchObject({ relationship: 'accepted' });
                };
                await connect();
                const file = resolve(cwd, '.env.mark-state');
                const saved = readFileSync(file, 'utf8');
                const state = JSON.parse(saved)[origin];
                const uuid = state.fixtures.loop.uuid;
                const path = '/account/trips/' + uuid;
                const certified = async (trip: string) => {
                    const reply = await page.request.get(trip, { headers: preview });
                    expect(reply.status()).toBe(200);
                    return (await reply.json()).mark_preview;
                };
                expect(await certified(path)).toBe(true);
                try {
                    chmodSync(file, 0o400);
                    expect(await certified(path)).toBeUndefined();
                    chmodSync(file, 0o600);
                    writeFileSync(file, JSON.stringify({ [origin]: { ...state, accountId: state.accountId + 1 } }));
                    expect(await certified(path)).toBeUndefined();
                    rmSync(file);
                    writeFileSync(file + '.copy', saved, { mode: 0o600 });
                    symlinkSync(file + '.copy', file);
                    expect(await certified(path)).toBeUndefined();
                } finally {
                    rmSync(file, { force: true });
                    writeFileSync(file, saved, { mode: 0o600 });
                }
                const { token } = await accountLogin(origin, email, password);
                const api = await page.request.get('/api/trips/' + uuid, {
                    headers: { ...preview, Authorization: 'Bearer ' + token },
                });
                expect(api.status()).toBe(200);
                expect(await api.json()).not.toHaveProperty('mark_preview');
                // Even an identical display name on a hand-made walk in Mark's account cannot qualify.
                const seed = readFileSync(resolve(cwd, '.env.agent-mcp'));
                const derive = (field: string) =>
                    createHmac('sha256', seed).update(`${origin}/mark/${field}`).digest('hex');
                const signedIn = await owner.request.post('/login', {
                    headers,
                    form: { email: `mark_${derive('email').slice(0, 32)}@example.com`, password: derive('password') },
                    maxRedirects: 0,
                });
                expect([302, 303]).toContain(signedIn.status());
                const mine = await owner.request.get(path, { headers: preview });
                expect(mine.status()).toBe(200);
                expect(await mine.json()).not.toHaveProperty('mark_preview');
                // The direct grant takes precedence over a more permissive all-friends grant.
                const broad = await owner.request.post(path + '/shares', {
                    headers,
                    data: { kind: 'all_friends', hide_ends_m: 0, gpx: true },
                });
                expect(broad.status()).toBe(201);
                const combined = await (await page.request.get(path, { headers: preview })).json();
                expect(combined).toMatchObject({
                    mark_preview: true,
                    trip: { gpx: false, cut: { start_m: 200, end_m: 200, empty: false } },
                });
                await run('share', '--peer=' + name, '--walk=private');
                expect(await certified('/account/trips/' + state.fixtures.private.uuid)).toBeUndefined();
                await run('withdraw', '--peer=' + name, '--walk=private');
                const manual = randomUUID();
                await seedTrip(owner, manual, 'Skog og mark', markTestWaypoints);
                const manualPath = '/account/trips/' + manual;
                expect(
                    (
                        await owner.request.post(manualPath + '/shares', {
                            headers,
                            data: { kind: 'all_friends', hide_ends_m: 0, gpx: false },
                        })
                    ).status(),
                ).toBe(201);
                expect(await certified(manualPath)).toBeUndefined();

                await account.goto('/en/venner');
                // The Spanish controls and review remain clickable in a short landscape viewport.
                await page.setViewportSize({ width: 568, height: 320 });
                await page.goto('/es/kart');
                await liveMapReady(page);
                await page.getByTestId('map-find').click();
                await page.getByTestId('route-tab-mine').click();
                await page
                    .getByTestId('map-finder-shared')
                    .getByTestId('map-trip-' + uuid)
                    .click();
                await expect(page.getByTestId('mark-start')).toHaveText('Simular a Mark');
                const review = await page.getByTestId('map-review').boundingBox();
                const start = await page.getByTestId('mark-start').boundingBox();
                expect(start!.x >= review!.x + review!.width || start!.y >= review!.y + review!.height).toBe(true);
                const exposed = async (id: string) => {
                    const button = page.getByTestId(id);
                    await expect(button).toBeInViewport({ ratio: 1 });
                    await button.click({ trial: true, timeout: 2000 });
                    expect(
                        await button.evaluate((el) => {
                            const r = el.getBoundingClientRect();
                            return [
                                [0.2, 0.5],
                                [0.8, 0.5],
                                [0.5, 0.2],
                                [0.5, 0.8],
                            ].every(([dx, dy]) =>
                                el.contains(document.elementFromPoint(r.x + r.width * dx, r.y + r.height * dy)),
                            );
                        }),
                        id,
                    ).toBe(true);
                };
                for (const id of [
                    'mark-start',
                    'map-review-close',
                    'map-review-play',
                    'map-review-follow',
                    'map-review-record',
                ])
                    await exposed(id);
                await page.getByTestId('mark-start').click();
                await expect(page.getByTestId('mark-pick')).toBeVisible();
                for (const id of [
                    'mark-find',
                    'mark-pause',
                    'mark-restart',
                    'mark-speed',
                    'mark-stop',
                    'map-find',
                    'map-record',
                ])
                    await exposed(id);
                await page.getByTestId('mark-stop').click();
                await page.setViewportSize({ width: 1120, height: 800 });
                const hold = async (follow = false) => {
                    await page.goto('/en/kart');
                    await liveMapReady(page);
                    const review = async () => {
                        await openFinder(page);
                        await page.getByTestId('route-tab-mine').click();
                        await page
                            .getByTestId('map-finder-shared')
                            .getByTestId('map-trip-' + uuid)
                            .click();
                    };
                    if (follow) {
                        await review();
                        await page.getByTestId('map-review-follow').click();
                        await expect(page.getByTestId('map-pair')).toBeVisible();
                        await review();
                        await page.getByTestId('mark-start').click();
                        await expect(page.getByTestId('mark-pick')).toBeVisible();
                        await page.getByTestId('mark-stop').click();
                        await expect(page.getByTestId('map-pair')).toBeVisible();
                    }
                    await review();
                    await page.getByTestId('mark-start').click();
                    await expect(page.getByTestId('mark-pick')).toBeVisible();
                    let release!: () => void;
                    const gate = new Promise<void>((done) => (release = done));
                    await page.route(
                        origin + path,
                        async (route) => {
                            const old = await route.fetch();
                            await gate;
                            await route.fulfill({ response: old });
                        },
                        { times: 1 },
                    );
                    const refresh = page.waitForRequest(origin + path);
                    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
                    await refresh;
                    await expect(page.getByTestId('mark-tools')).toBeVisible();
                    await expect(page.getByTestId('mark-pick')).toHaveCount(0);
                    return release;
                };
                // After Stop, the next Shared list can reveal a tighter cut for the route still followed.
                await page.goto('/en/kart');
                await liveMapReady(page);
                const reviewLoop = async () => {
                    await openFinder(page);
                    await page.getByTestId('route-tab-mine').click();
                    await page
                        .getByTestId('map-finder-shared')
                        .getByTestId('map-trip-' + uuid)
                        .click();
                };
                await reviewLoop();
                await page.getByTestId('map-review-follow').click();
                await reviewLoop();
                await page.getByTestId('mark-start').click();
                await expect(page.getByTestId('mark-pick')).toBeVisible();
                await page.getByTestId('mark-stop').click();
                await expect(page.getByTestId('map-pair')).toBeVisible();
                await page.route(
                    '**/account/trips/shared?limit=*',
                    async (route) => {
                        const response = await route.fetch();
                        const json = await response.json();
                        json.trips.find((trip: { uuid: string }) => trip.uuid === uuid).cut.start_m += 100;
                        await route.fulfill({ response, json });
                    },
                    { times: 1 },
                );
                await openFinder(page);
                await page.getByTestId('route-tab-mine').click();
                await expect(page.getByTestId('map-pair')).toHaveCount(0);
                await expect
                    .poll(() => sourceData(page, 'follow-route').then((data) => data?.geometry?.coordinates))
                    .toEqual([]);

                const release = await hold(true);
                try {
                    await account.locator('[data-testid^="friend-remove-"]').click();
                    await account.getByTestId('friend-confirm-yes').click();
                    await expect(page.getByTestId('mark-tools')).toHaveCount(0, { timeout: 2000 });
                    await expect(account.getByTestId('friends-empty')).toBeVisible();
                    await expect(page.getByTestId('map-pair')).toHaveCount(0);
                    await expect
                        .poll(() => sourceData(page, 'follow-route').then((data) => data?.geometry?.coordinates))
                        .toEqual([]);
                } finally {
                    release();
                }
                await connect();
                await expect(page.getByTestId('mark-failed')).toBeVisible();
                expect(await sourceData(page, 'mark-motion')).toBeNull();
                // Without BroadcastChannel a transient empty storage pulse must also cancel the initial review.
                await context.addInitScript(() =>
                    Object.defineProperty(window, 'BroadcastChannel', { value: undefined }),
                );
                await account.reload();
                await page.goto('/en/kart');
                await liveMapReady(page);
                let resumeReview!: () => void;
                const pendingReview = new Promise<void>((done) => (resumeReview = done));
                let observed!: () => void;
                const inFlight = new Promise<void>((done) => (observed = done));
                await page.route(
                    origin + path + '?max_points=*',
                    async (intercepted) => {
                        const old = await intercepted.fetch();
                        observed();
                        await pendingReview;
                        await intercepted.fulfill({ response: old });
                    },
                    { times: 1 },
                );
                await page.getByTestId('map-find').click();
                await page.getByTestId('route-tab-mine').click();
                await page
                    .getByTestId('map-finder-shared')
                    .getByTestId('map-trip-' + uuid)
                    .click();
                await inFlight;
                try {
                    await account.locator('[data-testid^="friend-remove-"]').click();
                    await account.getByTestId('friend-confirm-yes').click();
                    await expect(page.getByTestId('mark-failed')).toBeVisible({ timeout: 2000 });
                    await expect(account.getByTestId('friends-empty')).toBeVisible();
                } finally {
                    resumeReview();
                }
                expect(await page.evaluate(() => localStorage.getItem('turlink-mark-access'))).toBeNull();
                await connect();
                await expect(page.getByTestId('map-review')).toHaveCount(0);
                await expect(page.getByTestId('mark-start')).toHaveCount(0);
                const resolveRead = await hold();
                try {
                    await page.getByTestId('map-menu').click();
                    await page.getByTestId('map-menu-logout').click();
                    await expect(page.getByTestId('mark-tools')).toHaveCount(0, { timeout: 2000 });
                } finally {
                    resolveRead();
                }
                // Logging out loads a new page, and a question asked in that moment has no page to answer it.
                await expect
                    .poll(() => page.evaluate(() => localStorage.getItem('turlink-account-id')).catch(() => 'loading'))
                    .toBeNull();
                await expect(page.getByTestId('mark-pick')).toHaveCount(0);
                expect(foreign).toEqual([]);
                const answer = await page.request.post('/login', {
                    headers,
                    form: { email, password },
                    maxRedirects: 0,
                });
                expect([302, 303]).toContain(answer.status());
                const renameOwner = async (username: string) => {
                    const changed = await owner.request.patch('/account/me', { headers, data: { username } });
                    expect(changed.status()).toBe(200);
                };
                await renameOwner('another_walker');
                expect(await certified(path)).toBeUndefined();
                await renameOwner('mark_skog');
                expect(await certified(path)).toBe(true);
                const edited = await owner.request.patch(path, { headers, data: { name: 'Edited in DEV' } });
                expect(edited.status()).toBe(200);
                expect(await certified(path)).toBeUndefined();

                // The very first opted-in review also owns the one-time deletion notice.
                await page.goto('/en/profil');
                await page.goto('/en/kart');
                await liveMapReady(page);
                const second = state.fixtures['out-and-back'].uuid;
                await page.route(
                    origin + '/account/trips/' + second + '?max_points=*',
                    (check) =>
                        check.fulfill({
                            status: 401,
                            json: { message: 'api.error.account_deleted' },
                        }),
                    { times: 1 },
                );
                await page.getByTestId('map-find').click();
                await page.getByTestId('route-tab-mine').click();
                await page
                    .getByTestId('map-finder-shared')
                    .getByTestId('map-trip-' + second)
                    .click();
                await expect(page.getByTestId('map-note-account-deleted')).toBeVisible();
                await expect(page.getByTestId('mark-start')).toHaveCount(0);
            } finally {
                await context.close();
                await owner.close();
            }
        },
        '127.0.0.1',
        true,
    );
});
