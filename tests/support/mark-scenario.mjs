/** What the tests of Mark’s tools share: a disposable loopback app with a checkout of its own, and the driver and panel run in it. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { agentDockerEnvironment, agentWorkspace } from '../browser/agent-workspace.ts';
import { installMarkTestRoute, installNamedMarkTestRoute } from '../browser/mark-fixture.ts';
import { checkSignupProof, signupChallenge } from './registration.mjs';

export function tripReply(res, status, data) {
    res.writeHead(status).end(data === undefined ? undefined : JSON.stringify(data));
}

async function mockTrip(req, res, state, uuid, suffix, query) {
    const path = '/account/trips/' + uuid;
    const method = req.method;
    const params = new URLSearchParams(query);
    let batchLength;
    const write = method !== 'GET';
    const mutation = method + (suffix ? ' ' + suffix : '');
    state.tripRequests.push({ method, path, suffix });
    assert.equal(req.headers.cookie, 'turlink_session=synthetic');
    if (write) {
        assert.equal(req.headers['sec-fetch-site'], 'same-origin');
        if (state.failBefore === mutation) {
            delete state.failBefore;
            return res.destroy();
        }
    }
    const reply = (status, data) => {
        if (write && state.failAfter === mutation && (!state.failOnlyFullBatch || batchLength === 500)) {
            delete state.failAfter;
            return res.destroy();
        }
        if (state.omitRevisionOn === mutation && data) delete data.revision;
        tripReply(res, status, data);
    };
    let saved = state.fixtureTrips.get(uuid);
    const revision = () =>
        createHash('sha256')
            .update(JSON.stringify([saved.trip, saved.change]))
            .digest('hex');
    const generation = () =>
        createHash('sha256')
            .update(uuid + (saved.reincarnated ?? ''))
            .digest('hex');
    const pristine = () =>
        saved.trip.name === undefined &&
        saved.trip.ended_at_ms === undefined &&
        saved.trip.next_seq === saved.trip.totals.point_count &&
        !saved.editedMetadata;
    if (method === 'PUT' && !saved) {
        if (state.deleted.has(uuid)) return reply(404, {});
        let body = '';
        for await (const chunk of req) body += chunk;
        const { started_at_ms, activity, live_secret } = JSON.parse(body);
        saved = {
            trip: {
                uuid,
                access: 'owner',
                activity,
                started_at_ms,
                utc_offset_s: 0,
                next_seq: 0,
                totals: { point_count: 0 },
            },
            points: [],
            change: 0,
            ...(live_secret && { source: { secret: live_secret, epoch: 0, consent_epoch: 0, pulse: 0, prefix: 0 } }),
        };
        state.fixtureTrips.set(uuid, saved);
        const collision = state.putCollision;
        delete state.putCollision;
        if (collision === 'interrupted') {
            res.writeHead(200, { 'Content-Length': '1000' }).write('{"trip":');
            return setImmediate(() => res.destroy());
        }
        if (collision === 'malformed') return res.writeHead(200).end('{');
        return reply(collision ? 200 : 201, {
            trip: saved.trip,
            revision: revision(),
            pristine_upload: pristine(),
            generation: generation(),
        });
    }
    if (!saved) return reply(404, {});
    if (suffix?.startsWith('live')) {
        const source = saved.source;
        if (!source || saved.trip.ended_at_ms !== undefined) return reply(412, {});
        const { epoch, pulse, pair, until } = source;
        const server_ms = state.liveNow ?? Date.now();
        const version = createHash('sha256').update(String(epoch)).digest('hex');
        const answer = () => ({
            epoch: source.epoch,
            consent_epoch: source.consent_epoch,
            pulse: source.pulse,
            server_ms,
            source_until_ms: source.until ?? null,
            grant_until_ms: source.grantUntil ?? null,
            version,
            generation: generation(),
            active: !!source.pair && source.until > server_ms && source.grantUntil > server_ms,
            audience: source.pair ? [{ id: source.pair.id, state: source.pair.state }] : [],
        });
        if (method === 'GET') return reply(200, answer());
        let body = '';
        for await (const chunk of req) body += chunk;
        const payload = JSON.parse(body);
        if (method === 'DELETE') {
            if (payload.generation !== generation()) return reply(412, {});
            if (state.concurrentEmptyStops) {
                source.epoch += state.concurrentEmptyStops;
                delete state.concurrentEmptyStops;
                delete source.pair;
                delete source.until;
                delete source.grantUntil;
            }
            if (!source.pair && source.epoch > payload.epoch) return reply(204);
            if (
                payload.epoch !== source.epoch ||
                (payload.confirmation && payload.confirmation !== source.confirmation)
            )
                return reply(412, {});
            delete source.pair;
            delete source.until;
            delete source.grantUntil;
            source.epoch++;
            return reply(204);
        }
        if (suffix === 'live/requests') {
            (state.liveRequests ??= []).push(payload);
            if (source.receipt?.operation === payload.operation) {
                assert.ok(JSON.stringify(payload) === JSON.stringify(source.receipt), 'live receipt changed');
                if (state.declineOnReceipt) {
                    delete source.pair;
                    delete state.livePair;
                }
                return reply(201, { friendship_id: source.receiptId });
            }
            if (payload.username !== state.livePeer) return reply(422, { message: 'api.error.friend_unavailable' });
            if (state.livePair) return reply(422, { message: 'api.error.friend_unavailable' });
        }
        if (
            payload.live_secret !== source.secret ||
            payload.revision !== revision() ||
            payload.generation !== generation() ||
            payload.epoch !== epoch ||
            payload.version !== version ||
            payload.next_seq !== source.prefix ||
            source.prefix !== saved.trip.next_seq ||
            payload.eligible !== '0-' + (source.prefix - 1) ||
            payload.share_from_start !== true
        )
            return reply(412, {});
        if (suffix === 'live/lease') {
            assert.equal(payload.confirmation, source.confirmation);
            if (!pair || !until || until <= server_ms || source.grantUntil <= server_ms || payload.pulse !== pulse)
                return reply(412, {});
            source.pulse++;
            source.until = server_ms + 60_000;
            return reply(200, answer());
        }
        assert.equal(suffix, 'live/requests');
        assert.equal(payload.confirmation, payload.operation);
        source.receipt = payload;
        source.receiptId = 42;
        source.confirmation = payload.confirmation;
        source.consent_epoch = epoch + 1;
        source.epoch++;
        source.until = server_ms + 60_000;
        source.grantUntil = server_ms + 8 * 3_600_000;
        source.pair = state.livePair = {
            id: 42,
            state: 'pending',
            direction: 'outgoing',
            user: { username: state.livePeer },
        };
        return reply(201, { friendship_id: 42 });
    }
    if (method === 'GET') {
        if (suffix === 'unshared')
            return state.guardUnsupported
                ? reply(404, {})
                : reply(200, { trip: saved.trip, revision: revision(), has_shares: saved.shared === true });
        const { points } = saved;
        if (
            params.get('revision') === '1' &&
            params.has('max_points') &&
            points.length > Number(params.get('max_points'))
        )
            return reply(412, {});
        if (saved.oversized) return reply(200, { tooLarge: 'x'.repeat(2 * 1024 * 1024) });
        const track = {
            count: points.length,
            starts: points.filter((point) => point.new_segment).map(({ seq }) => seq),
        };
        for (const field of ['seq', 't', 'lat', 'lon', 'ele']) track[field] = points.map((point) => point[field]);
        const snapshot = {
            trip: saved.trip,
            track,
            has_sensors: points.some((point) => point.charging !== undefined),
            revision: revision(),
            pristine_upload: pristine(),
            generation: generation(),
        };
        for (const field of state.omitGuardFields ?? []) delete snapshot[field];
        return reply(200, snapshot);
    }
    if (method === 'PUT')
        return reply(200, {
            trip: saved.trip,
            revision: revision(),
            pristine_upload: pristine(),
            generation: generation(),
        });
    let body = '';
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    if (method === 'POST') {
        assert.equal(suffix, 'unshared/points');
        batchLength = payload.points.length;
        assert.ok(batchLength <= 500);
        const first = payload.points[0].seq;
        if (state.rollbackOnSecondBatch && first === 500) {
            delete state.rollbackOnSecondBatch;
            saved.points.length = 450;
            saved.trip.next_seq = 450;
            saved.trip.totals.point_count = 450;
        }
        if (first !== saved.trip.next_seq) {
            state.conflicts = (state.conflicts ?? 0) + 1;
            return reply(409, { message: 'api.error.trip_seq_gap', next_seq: saved.trip.next_seq });
        }
        if (state.deleteBeforeBatch && first > 0) {
            delete state.deleteBeforeBatch;
            saved.points.splice(12, 1);
            saved.trip.totals.point_count--;
        }
        if (params.get('revision') !== revision() || !pristine() || saved.shared) return reply(412, {});
        const accepted = payload.points.length;
        if (saved.source) {
            assert.ok(payload.live_secret === saved.source.secret, 'upload did not use the reserved live source');
            assert.equal(payload.live_revision, revision());
            if (payload.live_epoch !== undefined) assert.equal(payload.live_epoch, saved.source.consent_epoch);
            saved.source.prefix += accepted;
            saved.source.lastUploadEpoch = payload.live_epoch;
        }
        saved.points.push(...payload.points);
        saved.trip.next_seq += accepted;
        saved.trip.totals.point_count += accepted;
        state.pointsReceived += accepted;
        return reply(200, { accepted, next_seq: saved.trip.next_seq, revision: revision() });
    }
    if (method === 'PATCH') {
        assert.equal(suffix, 'unshared');
        if (state.editBeforeFinish) {
            delete state.editBeforeFinish;
            saved.trip.name = 'Developer edit';
        }
        if (
            params.get('revision') !== revision() ||
            Number(params.get('next_seq')) !== saved.trip.next_seq ||
            !pristine() ||
            saved.shared
        )
            return reply(412, {});
        Object.assign(saved.trip, payload);
        saved.change++;
        return reply(200, { trip: saved.trip, revision: revision() });
    }
    assert.equal(method, 'DELETE');
    assert.equal(suffix, 'unshared');
    if (state.guardUnsupported) return reply(404, {});
    if (saved.shared || (state.editBeforeDelete && (saved.change++, true)) || payload.revision !== revision())
        return reply(412, {});
    state.fixtureTrips.delete(uuid);
    state.deleted.add(uuid);
    reply(204);
}

/**
 * An `lsof` for the fixture's own listener: the two questions of `nativeListener` (bin/agent/checks.mjs) and no other,
 * and no answer once that process is gone. Only what the shell itself can do, so that a question starts one program.
 */
function cannedListener(cwd, { pid, port, executable }) {
    const root = realpathSync(cwd);
    const quoted = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
    writeFileSync(
        resolve(cwd, 'bin/lsof'),
        `#!/bin/sh
kill -0 ${pid} 2>/dev/null || exit 1
case "$*" in
    '-nP -a -i4TCP@127.0.0.1:${port} -sTCP:LISTEN -t') echo ${pid} ;;
    '-nP -a -p ${pid} -d cwd,txt -F0n')
        printf 'p${pid}\\0\\nfcwd\\0n%s\\0\\nftxt\\0n%s\\0\\n' ${quoted(root)} ${quoted(realpathSync(executable))} ;;
    *) echo "no canned answer for lsof $*" >&2; exit 1 ;;
esac
`,
        { mode: 0o700 },
    );
}

/**
 * A checkout with a mock app, and Mark's real tools in it. `lsof` answers from what the fixture knows of its listener,
 * as the tools ask it twice before every private request and the real one takes a tenth of a second. With
 * `realListener` the tools ask the system: for the tests of who listens.
 */
export async function scenario(
    t,
    {
        respond,
        otherCheckout = false,
        forwarder = false,
        debug = false,
        realListener = otherCheckout || forwarder || debug,
    } = {},
) {
    const cwd = agentWorkspace();
    const requests = [];
    const state = { fixtureTrips: new Map(), deleted: new Set(), tripRequests: [], pointsReceived: 0 };
    installMarkTestRoute(cwd);
    let account;
    const server = createServer(async (req, res) => {
        requests.push(req.url);
        if (await respond?.(req, res)) return;
        if (req.url === '/rediger-kart') return res.end('<script src="/build/assets/app.js"></script>');
        if (req.url === '/api/auth/altcha') {
            assert.equal(req.method, 'GET');
            assert.equal(req.headers.cookie, undefined);
            if (state.registrationClosed) return res.writeHead(404).end();
            return tripReply(res, 200, await signupChallenge());
        }
        if (req.url === '/account/me') {
            if (!req.headers.cookie) return res.writeHead(401).end('{"message":"api.error.unauthenticated"}');
            return res.end(JSON.stringify({ user: account && { id: 7, ...account, ...state.identity } }));
        }
        if (req.url === '/account/trips?limit=1') {
            assert.equal(req.headers.cookie, 'turlink_session=synthetic');
            return res.end(
                JSON.stringify({
                    trips: state.trips ?? [],
                    full: true,
                    server_time: '2026-12-18T12:00:00.000Z',
                    ...state.history,
                }),
            );
        }
        if (req.url === '/account/friends' && req.method === 'GET') {
            if (state.declineOnFriendRead) {
                delete state.declineOnFriendRead.pair;
                delete state.livePair;
                delete state.declineOnFriendRead;
            }
            return tripReply(res, 200, { friendships: state.livePair ? [state.livePair] : [] });
        }
        const trip =
            /^\/account\/trips\/([0-9a-f-]+)(?:\/(unshared\/points|unshared|points|live(?:\/requests|\/lease)?))?(?:\?(.*))?$/.exec(
                req.url,
            );
        if (trip) return mockTrip(req, res, state, ...trip.slice(1));
        assert.equal(req.method, 'POST');
        assert.equal(req.headers.origin, state.published ?? origin);
        assert.equal(req.headers['sec-fetch-site'], 'same-origin');
        let body = '';
        for await (const chunk of req) body += chunk;
        const fields = Object.fromEntries(new URLSearchParams(body));
        if (req.url === '/login') {
            if (account?.email !== fields.email || account.password !== fields.password)
                return res
                    .writeHead(422)
                    .end('{"message":"account.error.credentials","errors":{"email":["account.error.credentials"]}}');
        } else {
            assert.equal(req.url, '/register');
            if (state.registrationClosed) assert.equal(fields.altcha, undefined);
            else await checkSignupProof(fields.altcha);
            assert.equal(fields.username, 'mark_skog');
            assert.match(fields.email, /^mark_[0-9a-f]+@example\.com$/);
            if (state.refusal) return res.writeHead(state.refusal.status).end(state.refusal.body);
            if (state.collision || state.concurrent) {
                if (state.concurrent) account = fields;
                if (state.concurrent === 'interrupted') {
                    res.writeHead(422, { 'Content-Length': '900' }).write('{"errors":');
                    return setImmediate(() => res.destroy());
                }
                if (state.concurrent === 'malformed') return res.writeHead(422).end('{');
                if (state.concurrent === 'unknown') return res.writeHead(422).end('{"errors":{"username":"taken"}}');
                if (state.concurrent === 'insert') return res.writeHead(500).end();
                if (state.concurrent === 'mixed' || state.concurrent === 'both')
                    return res.writeHead(422).end(
                        JSON.stringify({
                            message: 'account.error.username_taken (and 1 more error)',
                            errors: {
                                username: ['account.error.username_taken'],
                                email: [
                                    state.concurrent === 'both'
                                        ? 'account.error.email_taken'
                                        : 'account.error.email_format',
                                ],
                            },
                        }),
                    );
                return res
                    .writeHead(422)
                    .end(
                        '{"message":"account.error.username_taken","errors":{"username":["account.error.username_taken"]}}',
                    );
            }
            account = fields;
            if (state.lostRegistrationReply) return res.destroy();
        }
        res.writeHead(302, { Location: '/profile', 'Set-Cookie': 'turlink_session=synthetic; HttpOnly' }).end();
    });
    const executable = resolve(cwd, 'target', debug ? 'debug' : 'release', 'turlink-web');
    mkdirSync(resolve(executable, '..'), { recursive: true });
    // A distinct inode keeps macOS’s executable lookup from conflating the mock and the real Node launcher.
    copyFileSync(process.execPath, executable);
    if (process.platform === 'darwin') {
        const libraries = resolve(process.execPath, '../../lib');
        if (existsSync(libraries)) symlinkSync(libraries, resolve(cwd, 'target/lib'));
    }
    // The test owns the listener from the fixture checkout while the parent inspects HTTP requests.
    const listener = spawn(
        forwarder ? process.execPath : executable,
        [
            '--input-type=module',
            '-e',
            `
        import { createServer } from 'node:net';
        const listener = createServer({ pauseOnConnect: true }, (socket) => process.send('socket', socket));
        listener.listen(0, '127.0.0.1', () => process.send(listener.address().port));
    `,
        ],
        { cwd: otherCheckout ? process.cwd() : cwd, argv0: executable, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
    );
    t.after(async () => {
        if (listener.exitCode === null && listener.signalCode === null) {
            const finished = once(listener, 'exit');
            listener.kill();
            await finished;
        }
        rmSync(cwd, { recursive: true, force: true });
    });
    const [port] = await Promise.race([
        once(listener, 'message'),
        once(listener, 'exit').then(() => {
            throw new Error('The loopback fixture exited before listening.');
        }),
    ]);
    listener.on('message', (_, socket) => {
        server.emit('connection', socket);
        socket.resume();
    });
    const origin = `http://127.0.0.1:${port}`;
    const path = (name) => resolve(cwd, name);
    mkdirSync(path('resources/wasm'), { recursive: true });
    copyFileSync('resources/wasm/turlink_core.wasm', path('resources/wasm/turlink_core.wasm'));
    const configure = (url = origin, env = 'local') => writeFileSync(path('.env'), `APP_ENV=${env}\nAPP_URL=${url}\n`);
    const manifest = (file = 'assets/app.js') => {
        mkdirSync(path('public/build'), { recursive: true });
        writeFileSync(path('public/build/manifest.json'), JSON.stringify({ 'resources/js/app.ts': { file } }));
    };
    const docker = (
        mount,
        { hostPort = new URL(origin).port, hostIp = '127.0.0.1', appPort = '8140/tcp', id = 'first' } = {},
    ) =>
        writeFileSync(
            path('docker'),
            JSON.stringify({ [appPort]: [{ HostPort: String(hostPort), HostIp: hostIp }] }) +
                '\n' +
                JSON.stringify(mount) +
                '\n' +
                id,
        );
    writeFileSync(
        path('bin/docker'),
        '#!/bin/sh\nif [ "$1" = context ]; then echo unix:///test.sock; else cat docker; fi\n',
        { mode: 0o700 },
    );
    if (!realListener) cannedListener(cwd, { pid: listener.pid, port, executable });
    const invoke = (env, action, ...args) =>
        promisify(execFile)(process.execPath, ['bin/agent/dev-friend.mjs', action, ...args], {
            cwd,
            env: { ...process.env, ...agentDockerEnvironment(cwd), ...env },
        });
    const command = (action, ...args) => invoke({}, action, ...args);
    const run = async (action, env = {}) => JSON.parse((await invoke(env, action)).stdout);
    return {
        origin,
        requests,
        state,
        path,
        configure,
        manifest,
        docker,
        command,
        run,
        replaceListener: async () => {
            const finished = once(listener, 'exit');
            listener.kill();
            await finished;
            server.listen(port, '127.0.0.1');
            await once(server, 'listening');
            t.after(() => server.close());
        },
        removeAccount: () => {
            account = undefined;
            state.fixtureTrips.clear();
            state.deleted.clear();
        },
    };
}

export async function markStdio(t, cwd) {
    const client = new Client({ name: 'mark-test', version: '1' });
    t.after(() => client.close());
    await client.connect(
        new StdioClientTransport({
            cwd,
            command: process.execPath,
            args: ['bin/agent/server.mjs'],
            env: agentDockerEnvironment(cwd),
        }),
    );
    return async (name, args) => {
        const {
            isError,
            content: [item],
        } = await client.callTool({ name, arguments: args });
        return { isError: Boolean(isError), result: JSON.parse(item.text), text: item.text };
    };
}

export async function walkDriver(t, cwd, ...args) {
    const child = spawn(process.execPath, ['bin/agent/mark-walk-cli.mjs', 'run', ...args], {
        cwd,
        env: { ...process.env, ...agentDockerEnvironment(cwd) },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const done = once(child, 'close');
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            child.kill('SIGCONT'); // A frozen one hears nothing until it wakes.
        }
        await done;
    });
    let error = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
        error += chunk;
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    return {
        async next() {
            const line = await lines.next();
            assert.equal(line.done, false, error);
            return JSON.parse(line.value);
        },
        stop() {
            child.kill('SIGINT');
        },
        freeze() {
            child.kill('SIGSTOP');
        },
        thaw() {
            child.kill('SIGCONT');
        },
        /** As the administrators' panel stops its driver. */
        terminate() {
            child.kill('SIGTERM');
        },
        async finished() {
            return { code: (await done)[0], error };
        },
    };
}

/** A prepared Mark with a named route, and his saved walk. */
export async function markWithRoute(t, options) {
    const mock = await scenario(t, options);
    mock.configure();
    mock.manifest();
    installNamedMarkTestRoute(mock.path('.'));
    await mock.run('ensure');
    const saved = () => JSON.parse(readFileSync(mock.path('.env.mark-state'), 'utf8'))[mock.origin].walk;
    return { ...mock, saved };
}

/** One command of the panel's list, run in the checkout `cwd` against `origin`: its exit code and its one line. */
export const panelCommand = (cwd, origin, ...args) => runPanel(cwd, origin, args);

/** As `panelCommand`, with a module the command's process takes in first (see `atStateLock`). */
export async function runPanel(cwd, origin, args, load) {
    const env = { ...process.env, ...agentDockerEnvironment(cwd) };
    const argv = [...(load ? ['--import', load] : []), 'bin/agent/mark-panel.mjs', ...args, `--origin=${origin}`];
    try {
        const { stdout } = await promisify(execFile)(process.execPath, argv, { cwd, env });
        return { code: 0, reply: JSON.parse(stdout) };
    } catch (error) {
        return { code: error.code, reply: JSON.parse(error.stdout) };
    }
}

export const answered = (outcome) => ({ code: 0, reply: { outcome } });

/** The server's `STOP_GRACE`, in ms: how long a stopped driver has before it is killed. */
const stopGrace = () =>
    Number(/const STOP_GRACE: i64 = (\d+);/.exec(readFileSync('src/support/mark.rs', 'utf8'))[1]) * 1000;

/** Stop `driver` as the panel does: it must end by itself, in time, and leave neither of Mark's locks. */
export async function stopsCleanly(driver, path) {
    const stopping = Date.now();
    driver.terminate();
    assert.equal((await driver.finished()).code, 0);
    assert.ok(Date.now() - stopping < stopGrace(), `${Date.now() - stopping} ms`);
    assert.equal(existsSync(path('.env.mark-state.walk.lock')), false);
    assert.equal(existsSync(path('.env.mark-state.lock')), false);
}
