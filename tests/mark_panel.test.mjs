/**
 * The commands the administrators' panel runs for Mark (`bin/agent/mark-panel.mjs`): where they refuse to run,
 * and who holds his lock files; and that a restart's time limits fit each other. Nothing here needs a running app;
 * the commands that do are tried against one in `tests/mark_tools.test.mjs`.
 */
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs, { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { listenerLimit, probeLimit } from '../bin/agent/checks.mjs';
import { driverPatience } from '../bin/agent/dev-friend.mjs';
import { lockContents, lockState } from '../bin/agent/mark-lock.mjs';
import { agentDockerEnvironment, agentWorkspace } from './browser/agent-workspace.ts';

const origin = 'http://127.0.0.1:1234';
const state = '.env.mark-state.lock';
const walk = '.env.mark-state.walk.lock';

/** A DEV checkout whose `.env` names an app that is not running. */
function checkout(t) {
    const cwd = agentWorkspace();
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const path = (name) => resolve(cwd, name);
    const configure = (url = origin, env = 'local') => writeFileSync(path('.env'), `APP_ENV=${env}\nAPP_URL=${url}\n`);
    configure();

    /** A command's one line of output, and whether it succeeded. */
    const command = async (script, ...args) => {
        const run = promisify(execFile)(process.execPath, [`bin/agent/${script}`, ...args], {
            cwd,
            env: { ...process.env, ...agentDockerEnvironment(cwd) },
        });
        const [code, { stdout }] = await run.then(
            (result) => [0, result],
            (error) => [error.code, error],
        );
        assert.equal(stdout.trimEnd().split('\n').length, 1, stdout);
        return { code, reply: JSON.parse(stdout) };
    };
    const panel = (...args) => command('mark-panel.mjs', ...args);
    /** The panel's driver, as the server starts it. */
    const drive = (...args) => command('mark-walk-cli.mjs', 'run', `--parent=${process.pid}`, ...args);

    return { path, configure, panel, drive, at: (name, url = origin) => panel(name, `--origin=${url}`) };
}

test('the panel’s driver drives only the app that started it', async (t) => {
    const { path, drive } = checkout(t);
    for (const claimed of [[], ['--origin=http://127.0.0.1:1235']]) {
        const { code, reply } = await drive(...claimed);
        assert.equal(code, 1);
        assert.match(reply.error, /APP_URL in \.env differs/);
        assert.equal(existsSync(path(walk)), false);
    }
    // The right address gets as far as the app itself, which is not running.
    const { reply } = await drive(`--origin=${origin}`);
    assert.doesNotMatch(reply.error, /differs|could not finish/);
});

test('a start and a press are given the time Mark’s tools may take', () => {
    const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const source = read('src/support/mark.rs');
    const firstWord = Number(/const FIRST_WORD: i64 = (\d+);/.exec(source)[1]);
    // The longest a command beside the driver may run, and the longest one of all (setup).
    const limits =
        /fn time_limit[^]*?Self::Friend[^]*?=> \{\s*(\d+)\.seconds\(\)[^]*?Self::Setup => (\d+)\.seconds\(\)/;
    const [, command, setup] = limits.exec(source).map(Number);
    // A starting driver outwaits a command, and then has as long again to sign in and walk.
    assert.ok(command * 1000 <= driverPatience.start);
    assert.ok(driverPatience.start / 1000 + command <= firstWord);
    // A request ends after 30 seconds unless its route says otherwise: the browser would be told of a failure
    // while the press went on.
    const routes = read('src/routes/admin.rs');
    const request = Number(/const PRESS_LIMIT: i64 = (\d+);/.exec(routes)[1]);
    assert.match(routes, /Timeout::after\(PRESS_LIMIT\.seconds\(\)\)/);
    // The slowest press: a setup behind another one.
    assert.ok(request > 2 * setup && request > firstWord + setup);
    // The page that opens a browser as Mark waits for the answer as long as the server works on it.
    const page = /const PRESS_LIMIT_MS = ([\d_]+);/.exec(read('resources/js/pages/admin/Mark.vue'))[1];
    assert.equal(Number(page.replaceAll('_', '')), request * 1000);
});

test('a restart leaves the driver the time to pause the walk', () => {
    const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    const grace = Number(/const STOP_GRACE: i64 = (\d+);/.exec(read('src/support/mark.rs'))[1]);
    // The server's `SERVER_SHUTDOWN_TIMEOUT`, which nothing here changes from its default.
    const shutdown = 20;
    for (const file of ['docker-compose.yml', '.env.example'])
        assert.doesNotMatch(read(file), /SERVER_SHUTDOWN_TIMEOUT/);
    // What a stopped driver still waits for is cut off after `pause`, and it then pauses in the state alone. The rest
    // is for a busy machine to start and end processes in.
    assert.ok((driverPatience.pause + driverPatience.halt) / 1000 <= grace - 5);
    // A program a busy Mac stalls for seconds still gets to answer who listens.
    assert.ok(probeLimit >= 5_000 && listenerLimit >= 15_000);
    assert.ok(grace < shutdown);
    // Supervisor stops the programs one after another, each within its own limit, and Docker waits for them all.
    const programs = read('docker/supervisor/supervisord.conf');
    const server = Number(/\[program:server\][^[]*?^stopwaitsecs=(\d+)$/m.exec(programs)[1]);
    assert.ok(shutdown < server);
    const all = [...programs.matchAll(/^stopwaitsecs=(\d+)$/gm)].reduce((sum, [, wait]) => sum + Number(wait), 0);
    const service = /^ {4}turlink:\n(?: {8}.*\n|\s*\n)*/m.exec(read('docker-compose.yml'))[0];
    assert.ok(Number(/^ {8}stop_grace_period: (\d+)s$/m.exec(service)?.[1]) > all, `more than ${all} s`);
});

test('status of a Mark who is not set up asks nothing and writes nothing', async (t) => {
    const { path, at } = checkout(t);
    const { code, reply } = await at('status');
    assert.equal(code, 0);
    assert.deepEqual(Object.keys(reply).sort(), ['locks', 'routes', 'setup', 'unlogged']);
    assert.equal(reply.unlogged, false);
    assert.equal(reply.setup, false);
    assert.deepEqual(reply.locks, { driver: 'free', state: 'free' });
    assert.ok(reply.routes.every((route) => /^[a-z]+$/.test(route)));
    assert.equal(existsSync(path('.env.mark-state')), false);
    assert.equal(existsSync(path('.env.agent-mcp')), false);
});

test('every command refuses production, SERVER-DEV, another app and an unknown name', async (t) => {
    const { path, configure, at, panel } = checkout(t);
    const refused = async (message) => {
        for (const command of ['status', 'setup', 'finish', 'stop-sharing', 'claim', 'unlock', 'account', 'request']) {
            const { code, reply } = await at(command);
            assert.equal(code, 1, command);
            assert.deepEqual(Object.keys(reply), ['error'], command);
            assert.match(reply.error, message, command);
        }
    };
    configure(origin, 'production');
    await refused(/DEV checkout/);
    configure();
    // SERVER-DEV: a Supervisor program beside an otherwise local configuration.
    writeFileSync(path('supervisor.conf'), 'directory=..\n');
    await refused(/DEV checkout/);
    rmSync(path('supervisor.conf'));
    configure('http://127.0.0.1:1235');
    await refused(/APP_URL in \.env differs/);
    configure();

    assert.match((await panel('status')).reply.error, /APP_URL in \.env differs/);
    for (const command of ['reset', 'constructor', 'status extra']) {
        const { reply } = await panel(...command.split(' '), `--origin=${origin}`);
        assert.match(reply.error, /^Choose status/, command);
    }
    // An option it does not know is not echoed back.
    assert.deepEqual((await panel('status', '--force')).reply, { error: 'Mark’s tool could not finish.' });
});

test('only a lock whose process is gone is cleared', async (t) => {
    const { path, at } = checkout(t);
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    const cases = [
        [`${gone}\n${hostname()}\n`, 'stale'],
        [`${process.pid}\n${hostname()}\n`, 'running'],
        // Written on the host beside a container, or in one: its process ids mean nothing here.
        [`${gone}\nanother-host\n`, 'unproven'],
        [`${gone}\n`, 'unproven'],
        ['', 'unproven'],
        [`-1\n${hostname()}\n`, 'unproven'],
    ];
    for (const [contents, expected] of cases) {
        writeFileSync(path(walk), contents);
        assert.deepEqual((await at('status')).reply.locks, { driver: expected, state: 'free' }, contents);
        const cleared = expected === 'stale' ? 1 : 0;
        assert.deepEqual((await at('unlock')).reply, { cleared }, contents);
        assert.equal(existsSync(path(walk)), expected !== 'stale', contents);
        rmSync(path(walk), { force: true });
    }

    for (const file of [walk, state]) writeFileSync(path(file), `${gone}\n${hostname()}\n`);
    assert.deepEqual((await at('unlock')).reply, { cleared: 2 });
});

test('a lock whose process number was taken again after a restart is stale', (t) => {
    const { path } = checkout(t);
    const read = fs.readFileSync;
    let started;
    // `/proc` as Linux has it, with a name that itself holds spaces and a parenthesis; a Mac has none.
    fs.readFileSync = (file, ...rest) => {
        if (file !== `/proc/${process.pid}/stat`) return read(file, ...rest);
        if (started === undefined) throw Object.assign(new Error('no /proc'), { code: 'ENOENT' });
        return `${process.pid} (node) (x) S ${'0 '.repeat(18)}${started} 0\n`;
    };
    syncBuiltinESMExports();
    t.after(() => {
        fs.readFileSync = read;
        syncBuiltinESMExports();
    });
    const reads = (contents) => {
        writeFileSync(path(walk), contents);
        return lockState(path(walk));
    };

    started = '5551';
    const written = lockContents();
    assert.equal(written, `${process.pid}\n${hostname()}\n5551\n`);
    assert.equal(reads(written), 'running');
    started = '9002';
    assert.equal(reads(written), 'stale');
    // A lock that does not say when its process started is read as before, and so is a number alone.
    assert.equal(reads(`${process.pid}\n${hostname()}\n`), 'running');
    assert.equal(reads(`${process.pid}\n`), 'unproven');
    started = undefined;
    assert.equal(reads(written), 'running');
    assert.equal(lockContents(), `${process.pid}\n${hostname()}\n`);
});
