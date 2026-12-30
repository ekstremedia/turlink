/** Mark’s setup and sign-in through the real CLI, against a disposable loopback app and checkout. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { devFriend } from '../bin/agent/dev-friend.mjs';
import { solveRegistration } from '../bin/agent/registration.ts';
import { accountJson } from '../bin/agent/session.mjs';
import { scenario } from './support/mark-scenario.mjs';
import { signupChallenge } from './support/registration.mjs';

function reservations(state, origin) {
    const { fixtureVersion, initializedAt, fixtures } = state[origin];
    assert.equal(fixtureVersion, 1);
    assert.ok(Number.isFinite(Date.parse(initializedAt)));
    assert.deepEqual(Object.keys(fixtures).sort(), ['loop', 'out-and-back', 'private']);
    const ids = Object.values(fixtures).map(({ uuid, nextSeq, reservedAt }) => {
        assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.ok(nextSeq > 0);
        assert.equal(reservedAt, initializedAt);
        return uuid;
    });
    assert.equal(new Set(ids).size, 3);
    return ids;
}

test('invalid shared devFriend arguments reject asynchronously', async () => {
    await assert.rejects(devFriend('request', {}), /make help/);
});

test('status stays unprovisioned and setup reuses one verified account until the database resets', async (t) => {
    const { requests, path, configure, manifest, run, origin, removeAccount } = await scenario(t, {
        realListener: true,
    });
    configure();
    manifest();
    const initial = await run('status');
    assert.equal(initial.status, 'unverified');
    assert.equal(initial.simulated, true);
    assert.ok(!existsSync(path('.env.agent-mcp')));
    assert.ok(!existsSync(path('.env.mark-state')));
    const probes = requests.length;
    const first = await run('ensure');
    assert.equal(first.created, true);
    assert.equal(first.simulated, true);
    assert.equal(first.httpRequests, requests.length - probes);
    const before = readFileSync(path('.env.mark-state'), 'utf8');
    assert.equal((await run('ensure')).created, false);
    assert.equal(readFileSync(path('.env.mark-state'), 'utf8'), before);
    assert.equal((await run('status')).status, 'ready');
    assert.equal(requests.filter((request) => request === '/register').length, 1);
    for (const name of ['.env.agent-mcp', '.env.mark-state']) assert.equal(statSync(path(name)).mode & 0o777, 0o600);
    const previous = JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'));
    assert.equal(previous[origin].accountId, 7);
    const previousIds = reservations(previous, origin);
    previous[origin].fixtures.loop.nextSeq = 500;
    writeFileSync(path('.env.mark-state'), JSON.stringify(previous));
    removeAccount();
    assert.equal((await run('status')).status, 'unverified');
    assert.equal((await run('ensure')).created, true);
    const current = JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'));
    assert.equal(current[origin].accountId, 7);
    assert.ok(reservations(current, origin).every((id) => !previousIds.includes(id)));
    assert.equal(requests.filter((request) => request === '/register').length, 2);
});

test('only a complete single credentials refusal can start registration', async (t) => {
    const key = 'account.error.credentials';
    let refusal;
    const { configure, manifest, command, requests } = await scenario(t, {
        respond(req, res) {
            if (req.url !== '/login') return false;
            res.writeHead(422).end(JSON.stringify(refusal));
            return true;
        },
    });
    configure();
    manifest();
    for (refusal of [
        { message: key, errors: { email: { 0: key } } },
        { message: key, errors: { email: [key, 'account.error.throttled'] } },
        { message: key, errors: { email: [key], password: ['account.error.password_required'] } },
        { message: 'account.error.throttled', errors: { email: [key] } },
        { errors: { email: [key] } },
    ]) {
        await assert.rejects(command('ensure'), /Sign-in failed/);
        assert.ok(!requests.includes('/api/auth/altcha'));
        assert.ok(!requests.includes('/register'));
    }
});

test('a refused or unsupported challenge cannot send a signup or mark it pending', async (t) => {
    let fail;
    const { configure, manifest, requests, path, run, command, removeAccount } = await scenario(t, {
        respond(req, res) {
            if (!fail || req.url !== '/api/auth/altcha') return false;
            fail(res);
            return true;
        },
    });
    configure();
    manifest();
    await run('ensure');
    const record = path('.env.mark-state');
    const original = readFileSync(record);
    removeAccount();
    const challenge = await signupChallenge();
    for (fail of [
        (res) => res.writeHead(429).end(),
        (res) => res.writeHead(302, { Location: '/elsewhere' }).end(),
        (res) => res.writeHead(200).end('invalid'),
        (res) => res.end(JSON.stringify({ ...challenge, parameters: { ...challenge.parameters, cost: 2001 } })),
        (res) => res.end(JSON.stringify({ ...challenge, parameters: { ...challenge.parameters, keyLength: 8 } })),
        (res) => res.end(JSON.stringify({ ...challenge, parameters: { ...challenge.parameters, keySignature: '' } })),
    ]) {
        requests.length = 0;
        await assert.rejects(command('ensure'), /throttled|challenge|valid JSON/);
        assert.deepEqual(requests, ['/rediger-kart', '/account/me', '/login', '/api/auth/altcha']);
        assert.deepEqual(readFileSync(record), original);
    }
});

test('stopping setup before or during ALTCHA produces no proof', async (t) => {
    const challenge = await signupChallenge();
    const controller = new AbortController();
    // The solver starts right after it listens for a stop, so this one arrives while it works.
    const { signal } = controller;
    const listen = t.mock.method(signal, 'addEventListener', (...args) => {
        EventTarget.prototype.addEventListener.apply(signal, args);
        queueMicrotask(() => controller.abort());
    });
    await assert.rejects(solveRegistration(challenge, signal), { name: 'AbortError' });
    assert.equal(listen.mock.callCount(), 1);
    await assert.rejects(solveRegistration(challenge, controller.signal), { name: 'AbortError' });
});

test('the developer site can still set up Mark while public registration is closed', async (t) => {
    const { configure, manifest, state, run } = await scenario(t);
    configure();
    manifest();
    state.registrationClosed = true;
    assert.equal((await run('ensure')).created, true);
});

test('Node’s environment proxy never receives the account requests', async (t) => {
    let proxyRequests = 0;
    const proxy = createServer((_req, res) => {
        proxyRequests++;
        res.writeHead(502).end();
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(() => proxy.close());
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const { requests, configure, manifest, run } = await scenario(t);
    configure();
    manifest();
    assert.equal(
        (
            await run('ensure', {
                NODE_USE_ENV_PROXY: '1',
                HTTP_PROXY: proxyUrl,
                http_proxy: proxyUrl,
                NO_PROXY: '',
                no_proxy: '',
            })
        ).created,
        true,
    );
    assert.equal(proxyRequests, 0);
    assert.ok(requests.includes('/register'));
});

test('setup discards stale progress even if registration succeeded after the last response was lost', async (t) => {
    const { origin, state, path, configure, manifest, run, command, removeAccount } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const record = path('.env.mark-state');
    const previous = JSON.parse(readFileSync(record, 'utf8'));
    const previousIds = reservations(previous, origin);
    previous[origin].fixtures.loop.nextSeq = 500;
    writeFileSync(record, JSON.stringify(previous));
    removeAccount();
    state.lostRegistrationReply = true;
    await assert.rejects(command('ensure'), /did not finish the request/);
    assert.equal((await run('status')).status, 'needs-setup');
    assert.equal((await run('ensure')).stateCreated, true);
    const current = JSON.parse(readFileSync(record, 'utf8'));
    assert.equal(current[origin].accountId, previous[origin].accountId);
    assert.ok(reservations(current, origin).every((id) => !previousIds.includes(id)));
});

test('a two-field uniqueness collision retries once and rechecks identity and history even with the same ID', async (t) => {
    const { origin, state, requests, path, configure, manifest, run, command, removeAccount } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const record = path('.env.mark-state');
    const previous = JSON.parse(readFileSync(record, 'utf8'));
    const previousIds = reservations(previous, origin);
    previous[origin].fixtures.loop.nextSeq = 500;
    writeFileSync(record, JSON.stringify(previous));
    removeAccount();
    requests.length = 0;
    state.concurrent = 'both';
    state.trips = [{ uuid: '8ab5c2ab-c8d5-4fd1-a549-ccca0e859b54' }];
    await assert.rejects(command('ensure'), /already owns trips/);
    assert.deepEqual(requests, [
        '/rediger-kart',
        '/account/me',
        '/login',
        '/api/auth/altcha',
        '/register',
        '/login',
        '/account/me',
        '/account/trips?limit=1',
    ]);
    const current = JSON.parse(readFileSync(record, 'utf8'));
    assert.deepEqual(current[origin], { ...previous[origin], registrationPending: true });
    assert.equal((await run('status')).status, 'recovery-required');
    await assert.rejects(command('ensure'), /already owns trips/);
    assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), current);
    state.trips = [];
    const recovered = await run('ensure');
    assert.equal(recovered.created, false);
    assert.equal(recovered.stateCreated, true);
    assert.ok(reservations(JSON.parse(readFileSync(record, 'utf8')), origin).every((id) => !previousIds.includes(id)));
});

test('unreadable registration refusals keep old progress pending through a concurrent reset', async (t) => {
    const { origin, state, path, configure, manifest, run, command, removeAccount } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const read = () => JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'));
    for (const mode of ['interrupted', 'malformed', 'unknown']) {
        const previous = reservations(read(), origin);
        removeAccount();
        state.concurrent = mode;
        await assert.rejects(command('ensure'), /did not finish|valid JSON|Registration failed/);
        assert.equal(read()[origin].registrationPending, true);
        assert.equal((await run('status')).status, 'needs-setup');
        assert.equal((await run('ensure')).stateCreated, true);
        assert.ok(reservations(read(), origin).every((id) => !previous.includes(id)));
    }
});

test('a mixed 422 after same-ID recreation preserves prior reservations until an explicit empty-history check', async (t) => {
    const { origin, state, requests, path, configure, manifest, run, command, removeAccount } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const record = path('.env.mark-state');
    const read = () => JSON.parse(readFileSync(record, 'utf8'));
    const previous = read();
    const previousIds = reservations(previous, origin);
    previous[origin].fixtures.loop.nextSeq = 500;
    writeFileSync(record, JSON.stringify(previous));
    removeAccount();
    state.concurrent = 'mixed';
    await assert.rejects(command('ensure'), /Registration failed/);
    assert.deepEqual(requests.slice(-3), ['/login', '/api/auth/altcha', '/register']);
    const pending = { ...previous[origin], registrationPending: true };
    assert.deepEqual(read()[origin], pending);
    state.trips = [{ uuid: previousIds[0] }];
    await assert.rejects(command('ensure'), /already owns trips/);
    assert.deepEqual(read()[origin], pending);
    state.trips = [];
    assert.equal((await run('status')).status, 'needs-setup');
    assert.deepEqual(read()[origin], pending);
    assert.equal((await run('ensure')).stateCreated, true);
    assert.equal(read()[origin].accountId, previous[origin].accountId);
    assert.ok(reservations(read(), origin).every((id) => !previousIds.includes(id)));
});

test('a malformed credentials reply on a collision retry cannot restore stale progress', async (t) => {
    const { origin, state, requests, path, configure, manifest, run, command, removeAccount } = await scenario(t, {
        respond(req, res) {
            if (!state.concurrent || req.url !== '/login' || requests.at(-2) !== '/register') return false;
            const key = 'account.error.credentials';
            res.writeHead(422).end(JSON.stringify({ message: key, errors: { email: [key, null] } }));
            return true;
        },
    });
    configure();
    manifest();
    await run('ensure');
    const read = () => JSON.parse(readFileSync(path('.env.mark-state'), 'utf8'));
    const previousIds = reservations(read(), origin);
    removeAccount();
    state.concurrent = true;
    await assert.rejects(command('ensure'), /Sign-in failed/);
    assert.equal(read()[origin].registrationPending, true);
    assert.equal((await run('ensure')).stateCreated, true);
    assert.ok(reservations(read(), origin).every((id) => !previousIds.includes(id)));
});

test('an insert race permits one verified sign-in and requires a complete history before recovery', async (t) => {
    const { state, requests, path, configure, manifest, run, command } = await scenario(t);
    configure();
    manifest();
    state.concurrent = 'insert';
    for (const history of [
        { full: false },
        { full: undefined },
        { full: 'true' },
        { next_cursor: 'more' },
        { next_cursor: null },
        { deleted: [] },
        { server_time: 'invalid' },
        { trips: {} },
    ]) {
        state.history = history;
        await assert.rejects(command('ensure'), /Could not verify Mark’s trip history/);
        assert.ok(!existsSync(path('.env.mark-state')));
    }
    assert.deepEqual(requests.slice(2, 8), [
        '/login',
        '/api/auth/altcha',
        '/register',
        '/login',
        '/account/me',
        '/account/trips?limit=1',
    ]);
    assert.equal(requests.filter((route) => route === '/register').length, 1);
    state.history = undefined;
    assert.equal((await run('ensure')).stateCreated, true);
});

test('saved fixture IDs, timestamps and the supported version are validated before sign-in', async (t) => {
    const { origin, path, configure, manifest, run, command, requests } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const record = path('.env.mark-state');
    const original = readFileSync(record, 'utf8');
    requests.length = 0;
    for (const invalidate of [
        (entry) => {
            entry.fixtureVersion = 2;
        },
        (entry) => {
            entry.initializedAt = '2026-12-18T00:00:00+00:00';
        },
        (entry) => {
            entry.fixtures.loop.reservedAt = '2026-02-30T00:00:00.000Z';
        },
        (entry) => {
            entry.fixtures.loop.uuid = entry.fixtures.private.uuid;
        },
        (entry) => {
            entry.fixtures.loop.uuid = '8ab5c2ab-c8d5-3fd1-a549-ccca0e859b54';
        },
    ]) {
        const invalid = JSON.parse(original);
        invalidate(invalid[origin]);
        const bytes = JSON.stringify(invalid);
        writeFileSync(record, bytes);
        await assert.rejects(command('ensure'), /saved state/);
        assert.equal(readFileSync(record, 'utf8'), bytes);
    }
    assert.ok(requests.every((req) => req === '/rediger-kart' || req === '/account/me'));
});

test('refuses collisions, lost state with history, and mismatched verified identities', async (t) => {
    const { requests, state, path, configure, manifest, run, command } = await scenario(t);
    configure();
    manifest();
    state.collision = true;
    await assert.rejects(command('ensure'), /original worktree.*fresh disposable database/);
    assert.deepEqual(requests.slice(-4), ['/login', '/api/auth/altcha', '/register', '/login']);
    assert.ok(!existsSync(path('.env.mark-state')));
    state.collision = false;
    state.concurrent = true;
    assert.equal((await run('ensure')).created, false);
    const before = readFileSync(path('.env.mark-state'));
    state.identity = { id: '7' };
    await assert.rejects(command('ensure'), /synthetic account/);
    assert.deepEqual(readFileSync(path('.env.mark-state')), before);
    state.identity = { id: 8 };
    await assert.rejects(command('ensure'), /account ID changed/);
    await assert.rejects(command('status'), /account ID changed/);
    assert.deepEqual(readFileSync(path('.env.mark-state')), before);
    state.identity = undefined;
    rmSync(path('.env.mark-state'));
    state.trips = [{ uuid: '8ab5c2ab-c8d5-4fd1-a549-ccca0e859b54' }];
    assert.equal((await run('status')).status, 'recovery-required');
    await assert.rejects(command('ensure'), /Restore.*\.env\.mark-state/);
    assert.ok(!existsSync(path('.env.mark-state')));
    assert.equal(requests.filter((request) => request === '/register').length, 2);
});

test('definite registration refusals preserve prior state and ambiguous server errors stay pending', async (t) => {
    const { state, requests, path, configure, manifest, run, command, removeAccount } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const record = path('.env.mark-state');
    const old = JSON.stringify(JSON.parse(readFileSync(record, 'utf8')));
    writeFileSync(record, old);
    removeAccount();
    const secret = 'synthetic-private-body';
    for (const [status, body, diagnostic] of [
        [
            422,
            JSON.stringify({
                message: 'account.error.altcha',
                errors: { altcha: ['account.error.altcha'] },
            }),
            /Registration failed \(HTTP 422\)/,
        ],
        [
            422,
            JSON.stringify({
                message: 'account.error.name_required',
                errors: { name: ['account.error.name_required'] },
            }),
            /Registration failed \(HTTP 422\)/,
        ],
        [
            422,
            JSON.stringify({
                message: 'account.error.registration_closed',
                errors: { email: ['account.error.registration_closed'] },
            }),
            /Registration is closed\. Open it on \/admin\./,
        ],
        [429, secret, /throttled/],
    ]) {
        state.refusal = { status, body };
        await assert.rejects(command('ensure'), (error) => {
            assert.match(error.stderr, diagnostic);
            assert.ok(!error.stderr.includes(secret));
            return true;
        });
        assert.deepEqual(requests.slice(-3), ['/login', '/api/auth/altcha', '/register']);
        assert.equal(readFileSync(record, 'utf8'), old);
    }
    state.refusal = undefined;
    state.collision = true;
    await assert.rejects(command('ensure'), /original worktree.*fresh disposable database/);
    assert.deepEqual(requests.slice(-4), ['/login', '/api/auth/altcha', '/register', '/login']);
    assert.equal(readFileSync(record, 'utf8'), old);
    state.refusal = { status: 500, body: secret };
    await assert.rejects(command('ensure'), /Registration failed \(HTTP 500\)/);
    assert.deepEqual(requests.slice(-4), ['/login', '/api/auth/altcha', '/register', '/login']);
    const pending = Object.values(JSON.parse(readFileSync(record, 'utf8')))[0];
    assert.equal(pending.registrationPending, true);
});

test('status and setup refuse unsafe private files and report a missing seed without replacing state', async (t) => {
    const { requests, path, configure, manifest, run, command } = await scenario(t);
    configure();
    manifest();
    await run('ensure');
    const record = path('.env.mark-state');
    const seed = path('.env.agent-mcp');
    const savedState = readFileSync(record);
    const savedSeed = readFileSync(seed);
    const sentinel = 'synthetic-private-file-contents';
    for (const file of [record, seed]) {
        const original = readFileSync(file);
        chmodSync(file, 0o644);
        await assert.rejects(command('ensure'), /private 0600/);
        chmodSync(file, 0o600);
        assert.deepEqual(readFileSync(file), original);
        const target = path('private-target');
        writeFileSync(target, sentinel, { mode: 0o600 });
        rmSync(file);
        symlinkSync(target, file);
        await assert.rejects(command('ensure'), (error) => {
            assert.match(error.stderr, /permissions/);
            assert.ok(!error.stderr.includes(sentinel));
            return true;
        });
        assert.equal(readFileSync(target, 'utf8'), sentinel);
        rmSync(file);
        writeFileSync(file, original, { mode: 0o600 });
    }
    writeFileSync(record, `{${sentinel}`);
    await assert.rejects(command('ensure'), (error) => {
        assert.match(error.stderr, /saved state/);
        assert.ok(!error.stderr.includes(sentinel));
        return true;
    });
    assert.equal(readFileSync(record, 'utf8'), `{${sentinel}`);
    writeFileSync(record, savedState);
    writeFileSync(seed, sentinel);
    await assert.rejects(command('status'), /private 0600|Invalid seed/);
    assert.equal(readFileSync(seed, 'utf8'), sentinel);
    writeFileSync(seed, savedSeed);
    rmSync(seed);
    assert.match((await run('status')).next, /Restore \.env\.agent-mcp.*original worktree/);
    await assert.rejects(command('ensure'), /original worktree.*fresh disposable database/);
    assert.ok(!existsSync(seed));
    assert.deepEqual(readFileSync(record), savedState);
    assert.equal(requests.filter((route) => route === '/register').length, 1);
});

test('competing commands cannot register or replace state while one setup is active', async (t) => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { requests, path, configure, manifest, run, command } = await scenario(t, {
        async respond(req) {
            if (req.url !== '/register') return false;
            entered.resolve();
            await resume.promise;
            return false;
        },
    });
    configure();
    manifest();
    const first = run('ensure');
    try {
        await Promise.race([entered.promise, first]);
        await assert.rejects(command('ensure'), /state is locked/);
        assert.ok(!existsSync(path('.env.mark-state')));
    } finally {
        resume.resolve();
        await first;
    }
    assert.equal(requests.filter((request) => request === '/register').length, 1);
    assert.ok(!existsSync(path('.env.mark-state.lock')));
    assert.equal((await run('ensure')).created, false);
});

test('auth refusals preserve retry timing, redact diagnostics and never follow redirects', async (t) => {
    let response;
    const secret = 'synthetic-credential-and-location';
    const { requests, path, configure, manifest, run, command } = await scenario(t, {
        respond(req, res) {
            if (response === 'account-json' && req.url === '/account/me' && req.headers.cookie) {
                res.end(`{${secret}`);
                return true;
            }
            if (req.url !== '/login') return false;
            switch (response) {
                case 'throttled':
                    res.writeHead(429, { 'Retry-After': '17' }).end(secret);
                    break;
                case 'redirect':
                    res.writeHead(302, { Location: `http://localhost:1024/${secret}` }).end();
                    break;
                case 'oversized':
                    res.writeHead(422).end(secret.repeat(70000));
                    break;
                case 'credentials-json':
                    res.writeHead(422).end(`{${secret}`);
                    break;
                case 'upgrade':
                    req.socket.write(
                        `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${secret}\r\n\r\n`,
                    );
                    break;
                case 'premature':
                    res.writeHead(422, { 'Content-Length': '900' }).write(secret);
                    setImmediate(() => res.destroy());
                    break;
                case 'timeout':
                    break;
                default:
                    return false;
            }
            return true;
        },
    });
    configure();
    manifest();
    await run('ensure');
    const before = readFileSync(path('.env.mark-state'));
    requests.length = 0;
    for (const [mode, diagnostic] of [
        ['throttled', /Retry after 17 seconds/],
        ['redirect', /different origin/],
        ['oversized', /oversized response/],
        ['credentials-json', /valid JSON/],
        ['account-json', /valid JSON/],
        ['upgrade', /upgrade the HTTP connection/],
        ['premature', /did not finish/],
        ['timeout', /did not finish/],
    ]) {
        response = mode;
        await assert.rejects(command('ensure'), (error) => {
            assert.match(error.stderr, diagnostic);
            assert.ok(!error.stderr.includes(secret));
            return true;
        });
        assert.deepEqual(readFileSync(path('.env.mark-state')), before);
    }
    assert.equal(requests.filter((route) => route === '/login').length, 8);
    assert.ok(requests.every((route) => ['/rediger-kart', '/account/me', '/login'].includes(route)));
});

test('the session helper sends typed JSON and allows requests only under the local account mount', async (t) => {
    const json = { count: 7, valid: true };
    const { origin, requests } = await scenario(t, {
        async respond(req, res) {
            assert.equal(req.method, 'PATCH');
            assert.equal(req.headers.origin, origin);
            assert.equal(req.headers['sec-fetch-site'], 'same-origin');
            assert.equal(req.headers.cookie, 'turlink_session=synthetic');
            assert.equal(req.headers['content-type'], 'application/json');
            let body = '';
            for await (const chunk of req) body += chunk;
            assert.deepEqual(JSON.parse(body), json);
            res.end(body);
            return true;
        },
    });
    const session = { origin, cookie: 'turlink_session=synthetic', accountId: 7 };
    const options = { method: 'PATCH', json };
    assert.deepEqual(await accountJson(origin, session, '/account/me', options), { status: 200, data: json });
    for (const target of ['https://example.com/account/me', '/account/../login', '/login'])
        await assert.rejects(accountJson(origin, session, target, options), /same-origin account request/);
    const otherOrigin = origin.replace('127.0.0.1', 'localhost');
    await assert.rejects(accountJson(otherOrigin, session, '/account/me', options), /same-origin account request/);
    assert.deepEqual(requests, ['/account/me']);
});
