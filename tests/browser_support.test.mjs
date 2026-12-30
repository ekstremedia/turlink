/** The browser suite's refusals: what it says when its prerequisites are missing or wrong. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
// Node strips the types and runs the TypeScript file as it is.
import { documentationAddress } from './browser/accounts-support.ts';
import { checkServedBuild } from './browser/served-build.ts';
import { watchForProblems } from './browser/support.ts';

test('the watcher accepts local blob images and rejects requests from other origins', () => {
    const heard = {};
    const problems = watchForProblems({ on: (event, handler) => (heard[event] = handler) }, 'http://localhost:8249/');
    for (const url of ['blob:http://localhost:8249/id', 'data:image/png;base64,', 'http://localhost:8249/gpx']) {
        heard.request({ url: () => url });
    }
    assert.deepEqual(problems, []);
    for (const url of ['blob:https://example.org/id', 'http://localhost:8248/gpx']) {
        heard.request({ url: () => url });
        assert.deepEqual(problems.pop(), `other host: ${url}`);
    }
});

/** What the watcher of a page makes of one request that failed. */
function problemsOfFailed(url, errorText, method = 'GET') {
    const heard = {};
    const page = { on: (event, handler) => (heard[event] = handler) };
    const problems = watchForProblems(page, 'http://localhost:8249');
    heard.requestfailed({ url: () => url, method: () => method, failure: () => ({ errorText }) });
    return problems;
}

// MapLibre calls off the tiles of a view that the camera has left, the finder's paths like any other: a jump of the camera
// while some are on their way is not a fault. Any other failure of the same tile is one.
test('a route tile that the map called off is no problem, and one that failed is', () => {
    const tile = 'http://localhost:8249/api/routes/map/711e5efc6d854a5eb6e4c30bb0c259de/12/2142/1151';
    assert.deepEqual(problemsOfFailed(tile, 'net::ERR_ABORTED'), []);
    for (const reason of ['net::ERR_CONNECTION_REFUSED', 'net::ERR_FAILED', 'net::ERR_EMPTY_RESPONSE']) {
        assert.deepEqual(problemsOfFailed(tile, reason), [`request failed: ${tile} (${reason})`]);
    }
    // Only a tile: what else is under that address, and a tile's address elsewhere, stay reported when called off.
    for (const url of [
        'http://localhost:8249/api/routes/map/711e5efc6d854a5eb6e4c30bb0c259de',
        'http://localhost:8249/api/routes/search',
        'http://localhost:8249/api/trips/map/12/2142/1151',
    ]) {
        assert.equal(problemsOfFailed(url, 'net::ERR_ABORTED').length, 1, url);
    }
});

// A test that leaves a page, or closes a route's preview, calls off the reads that page had on their way.
test('a read that a page left behind is no problem, and one that failed is', () => {
    const photos = 'http://localhost:8249/api/routes/0d6f0d0e-7a43-4a2c-9a39-000000000002/photos';
    const reads = [
        `${photos}?revision=7`,
        ...['updates', 'live'].map((name) => `http://localhost:8249/account/${name}`),
    ];
    for (const url of reads) {
        assert.deepEqual(problemsOfFailed(url, 'net::ERR_ABORTED'), []);
        assert.equal(problemsOfFailed(url, 'net::ERR_CONNECTION_REFUSED').length, 1, url);
    }
    // What is sent, and any other read, stays reported.
    assert.equal(problemsOfFailed('http://localhost:8249/account/live', 'net::ERR_ABORTED', 'POST').length, 1);
    for (const url of [photos, 'http://localhost:8249/account/me', 'http://localhost:8249/account/updates/auth']) {
        assert.equal(problemsOfFailed(url, 'net::ERR_ABORTED').length, 1, url);
    }
});

// Registering is limited to 20 an hour for an address, so two workers must never be handed the same one.
test('every worker registers from documentation addresses no other worker uses', () => {
    const handed = [];
    for (let worker = 0; worker < 32; worker++) {
        for (let made = 0; made < 24; made++) handed.push(documentationAddress(worker, made));
    }
    assert.equal(new Set(handed).size, handed.length);
    for (const address of handed) assert.match(address, /^(192\.0\.2|198\.51\.100|203\.0\.113)\.(\d{1,3})$/);
    assert.ok(handed.every((address) => Number(address.split('.')[3]) <= 255));
    // A worker restarted after a failure has a new number, and still one of the 32 sets.
    assert.equal(documentationAddress(33, 0), documentationAddress(1, 0));
});

const manifest = JSON.stringify({ 'resources/js/app.ts': { file: 'assets/app-abc123.js' } });
const served = {
    manifest,
    baseURL: 'http://127.0.0.1:8149',
    status: 200,
    html: '<script src="/build/assets/app-abc123.js">',
};

function refuses(overrides, message) {
    assert.throws(() => checkServedBuild({ ...served, ...overrides }), message);
}

test("a server that serves the manifest's entry file is accepted", () => {
    checkServedBuild(served);
});

test('a missing manifest says to build the front end', () => {
    refuses({ manifest: undefined }, /not built.*npm run build/s);
});

test('a manifest that is not JSON, or lacks the app entry, is its own error, not a TypeError', () => {
    refuses({ manifest: '<html>' }, /not valid JSON/);
    refuses({ manifest: '{}' }, /no entry for resources\/js\/app\.ts/);
    refuses({ manifest: JSON.stringify({ 'resources/js/app.ts': {} }) }, /no entry for resources\/js\/app\.ts/);
});

test('a non-2xx answer from the tool names the status and the usual cause of a 400', () => {
    refuses({ status: 400, html: 'Bad Request' }, /HTTP 400.*APP_URL/s);
    refuses({ status: 500, html: '' }, /HTTP 500/);
});

test('a server with another build is refused, naming the file it should serve', () => {
    refuses(
        { html: '<script src="/build/assets/app-old.js">' },
        /does not serve this checkout's build.*app-abc123\.js/s,
    );
});

/** Runs `body` from an empty directory (so no marker of a suite on this machine is read) with the given environment. */
function withoutDatabaseMarker(env, body) {
    const before = { cwd: process.cwd(), CI: process.env.CI, TURLINK_URL: process.env.TURLINK_URL };
    const scratch = mkdtempSync(join(tmpdir(), 'no-marker-'));
    try {
        process.chdir(scratch);
        for (const name of ['CI', 'TURLINK_URL']) {
            if (env[name] === undefined) delete process.env[name];
            else process.env[name] = env[name];
        }
        return body();
    } finally {
        process.chdir(before.cwd);
        for (const name of ['CI', 'TURLINK_URL']) {
            if (before[name] === undefined) delete process.env[name];
            else process.env[name] = before[name];
        }
        rmSync(scratch, { recursive: true });
    }
}

test('the account specs skip without a database on a developer machine, and fail on CI', () => {
    // Node strips the types and runs the TypeScript file as it is.
    return import('./browser/database.ts').then(({ databaseMissing, NO_DATABASE }) => {
        assert.equal(
            withoutDatabaseMarker({}, () => databaseMissing()),
            NO_DATABASE,
            'locally the spec skips with the reason',
        );
        assert.throws(
            () => withoutDatabaseMarker({ CI: 'true' }, () => databaseMissing()),
            /no database.*must run, not skip/s,
            'on CI a skip would hide that the journeys never ran',
        );
        for (const CI of [undefined, 'true']) {
            assert.equal(
                withoutDatabaseMarker({ CI, TURLINK_URL: 'http://localhost:9' }, () => databaseMissing()),
                null,
                "a server named by TURLINK_URL is the caller's to have set up",
            );
        }
    });
});

// start-app.sh runs from the checkout root two levels above itself, so a copy in a scratch
// tree sees a root of its own: with or without a binary.
function scratchCheckout(binary) {
    const root = mkdtempSync(join(tmpdir(), 'start-app-'));
    mkdirSync(join(root, 'tests/browser'), { recursive: true });
    for (const script of ['start-app.sh', 'database.sh']) {
        copyFileSync(new URL(`./browser/${script}`, import.meta.url), join(root, 'tests/browser', script));
        chmodSync(join(root, 'tests/browser', script), 0o755);
    }
    if (binary) {
        mkdirSync(join(root, 'target/release'), { recursive: true });
        writeFileSync(join(root, 'target/release/turlink-web'), binary, { mode: 0o755 });
    }
    return root;
}

test('start-app.sh refuses without a release binary and says how to build it', () => {
    const root = scratchCheckout();
    try {
        const run = spawnSync(join(root, 'tests/browser/start-app.sh'), { encoding: 'utf8' });
        assert.equal(run.status, 1);
        assert.match(run.stderr, /target\/release\/turlink-web is missing.*cargo build --release/s);
    } finally {
        rmSync(root, { recursive: true });
    }
});

test('start-app.sh runs the release binary in place of itself', () => {
    const root = scratchCheckout('#!/bin/sh\necho "started with $SERVER_PORT"\n');
    try {
        const run = spawnSync(join(root, 'tests/browser/start-app.sh'), {
            encoding: 'utf8',
            env: { ...process.env, SERVER_PORT: '9', DATABASE_URL: '' },
        });
        assert.equal(run.status, 0);
        assert.equal(run.stdout.trim(), 'started with 9');
    } finally {
        rmSync(root, { recursive: true });
    }
});

/** What the server would be started with: the binary prints the settings the suite is meant to make for it. */
const REPORTS = '#!/bin/sh\necho "$SESSION_DRIVER|$CACHE_STORE|${APP_KEY%%:*}|${#APP_KEY}|$DATABASE_URL|$1"\n';

/**
 * A stand-in for `psql` that writes down what it was asked, so that a test can see which database was made, and what
 * it was given to log in with: the password file's name, its permissions and its line.
 */
function fakePsql(root) {
    mkdirSync(join(root, 'bin'));
    writeFileSync(
        join(root, 'bin/psql'),
        `#!/bin/sh
printf '%s\\n' "$*" >> "${root}/psql.log"
if [ -n "$PGPASSFILE" ]; then
    printf '%s %s %s\\n' "$PGPASSFILE" "$(ls -l "$PGPASSFILE" | cut -c1-10)" "$(cat "$PGPASSFILE")" >> "${root}/pgpass.log"
fi
`,
        { mode: 0o755 },
    );
    return join(root, 'bin');
}

/** Every password file `psql` was given: private, with the expected line, and gone once the script ended. */
function assertPrivatePasswordFiles(root, line) {
    const given = readFileSync(join(root, 'pgpass.log'), 'utf8').trim().split('\n');
    for (const entry of given) {
        const [path, mode, ...content] = entry.split(' ');
        assert.equal(mode, '-rw-------', path);
        assert.equal(content.join(' '), line);
        assert.equal(spawnSync('test', ['-e', path]).status, 1, `${path} was left behind`);
    }
}

/** A PATH that has what the scripts use and no `psql` (a machine that has none; this one may have it in /usr/bin). */
function toolsWithoutPsql(root) {
    const directory = join(root, 'tools');
    mkdirSync(directory);
    for (const tool of ['bash', 'sed', 'tail', 'tr', 'head', 'base64', 'dirname', 'mkdir', 'rm', 'env', 'cat']) {
        // The system's own: a wrapper that is first on someone's PATH may not work alone in this directory.
        const env = { PATH: '/usr/bin:/bin' };
        const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8', env }).stdout.trim();
        symlinkSync(found, join(directory, tool));
    }
    return directory;
}

test('start-app.sh makes the server independent of .env: memory sessions, a fresh key, and what the caller set wins', () => {
    const root = scratchCheckout(REPORTS);
    try {
        // No database is named: none is made, none is reported, and the script says why.
        const env = { PATH: '/usr/bin:/bin', DATABASE_URL: '' };
        const made = spawnSync(join(root, 'tests/browser/start-app.sh'), { encoding: 'utf8', env });
        assert.equal(made.status, 0, made.stderr);
        const [sessions, cache, scheme, length, database] = made.stdout.trim().split('|');
        assert.deepEqual([sessions, cache, scheme, database], ['memory', 'memory', 'base64', '']);
        assert.equal(length, String('base64:'.length + 44), 'a 32-byte key, base64 encoded');
        assert.match(made.stderr, /no DATABASE_URL.*the account tests skip/);
        assert.equal(spawnSync('test', ['-e', join(root, 'target/browser-database-8149')]).status, 1);

        const chosen = spawnSync(join(root, 'tests/browser/start-app.sh'), {
            encoding: 'utf8',
            env: { ...env, SESSION_DRIVER: 'database', CACHE_STORE: 'redis', APP_KEY: 'base64:abc' },
        });
        assert.equal(chosen.stdout.trim(), 'database|redis|base64|10||');

        // A database is named but there is no `psql` to make the throwaway with: a skip, said aloud, and the server
        // does not run on the developer's database.
        const unreachable = spawnSync(join(root, 'tests/browser/start-app.sh'), {
            encoding: 'utf8',
            env: { PATH: toolsWithoutPsql(root), DATABASE_URL: 'postgres://dev:secret@db.example:5432/turlink' },
        });
        assert.equal(unreachable.status, 0, unreachable.stderr);
        assert.match(unreachable.stderr, /psql is not installed.*the account tests skip/);
        assert.equal(unreachable.stdout.trim().split('|')[4], '', 'the server is not run on the developer database');
    } finally {
        rmSync(root, { recursive: true });
    }
});

test('start-app.sh runs the server on a throwaway database made beside the one it was given, and marks it', () => {
    const root = scratchCheckout(REPORTS);
    try {
        const bin = fakePsql(root);
        const run = spawnSync(join(root, 'tests/browser/start-app.sh'), {
            encoding: 'utf8',
            env: {
                PATH: `${bin}:/usr/bin:/bin`,
                SERVER_PORT: '8149',
                DATABASE_URL: 'postgres://dev:secret@db.example:5432/turlink?sslmode=disable',
            },
        });

        // The binary is run twice by the script: `migrate --force` against the new database, then the server.
        assert.equal(run.status, 0, run.stderr);
        const name = /turlink_browser_8149_\d+/.exec(run.stdout.trim().split('\n').at(-1))?.[0];
        assert.ok(name, run.stdout);
        const url = `postgres://dev:secret@db.example:5432/${name}`;
        assert.equal(run.stdout.trim().split('\n').at(-1), `memory|memory|base64|51|${url}|`);
        // (database.sh sends the migration's output to stderr, so that stdout stays the URL alone.)
        assert.match(run.stderr, new RegExp(`\\|${url}\\|migrate\\n`));
        // The admin connection is to the `postgres` database of the same server, and the name is quoted. The password is
        // in no argument (every process on the machine can read those): it is in a private file that goes away.
        const log = readFileSync(join(root, 'psql.log'), 'utf8');
        assert.match(
            log,
            new RegExp(`postgres://dev@db\\.example:5432/postgres -v ON_ERROR_STOP=1 -q -c CREATE DATABASE "${name}"`),
        );
        assert.doesNotMatch(log, /secret/);
        assertPrivatePasswordFiles(root, '*:*:postgres:*:secret');
        // Nor does the script say it (the line above is the stand-in binary repeating its environment).
        assert.doesNotMatch(run.stderr.replace(/^.*\|migrate$/gm, ''), /secret/);
        // The marker is per port and holds the URL and the process that will use it (the script becomes the server).
        assert.match(
            readFileSync(join(root, 'target/browser-database-8149'), 'utf8').trim(),
            new RegExp(`^${url} \\d+$`),
        );

        // Every start makes a database of its own, so a marker left by a run that died cannot name another run's.
        const again = spawnSync(join(root, 'tests/browser/start-app.sh'), {
            encoding: 'utf8',
            env: {
                PATH: `${bin}:/usr/bin:/bin`,
                SERVER_PORT: '8149',
                DATABASE_URL: 'postgres://dev:secret@db.example:5432/turlink',
            },
        });
        assert.notEqual(/turlink_browser_8149_\d+/.exec(again.stdout)?.[0], name);

        // Dropping it again is the teardown's one call, which names the database from the marker (its own
        // environment may have another port).
        const environment = {
            PATH: `${bin}:/usr/bin:/bin`,
            SERVER_PORT: '9999',
            DATABASE_URL: 'postgres://dev:secret@db.example:5432/turlink',
        };
        const dropped = spawnSync(join(root, 'tests/browser/database.sh'), ['drop', name], {
            encoding: 'utf8',
            env: environment,
        });
        assert.equal(dropped.status, 0, dropped.stderr);
        assert.match(
            readFileSync(join(root, 'psql.log'), 'utf8').trim().split('\n').at(-1),
            new RegExp(
                `^postgres://dev@db\\.example:5432/postgres -v ON_ERROR_STOP=1 -q -c DROP DATABASE IF EXISTS "${name}" WITH \\(FORCE\\)$`,
            ),
        );
        assert.doesNotMatch(dropped.stderr, /secret/);
        assertPrivatePasswordFiles(root, '*:*:postgres:*:secret');
    } finally {
        rmSync(root, { recursive: true });
    }
});

test('start-app.sh reads the database from .env.testing when the environment names none', () => {
    const root = scratchCheckout(REPORTS);
    try {
        const bin = fakePsql(root);
        writeFileSync(
            join(root, '.env.testing'),
            // The first assignment is the one checked by make verify and used by the Rust tests.
            'APP_ENV=testing\nDATABASE_URL="postgres://t:t@127.0.0.1:5432/turlink_test"\nDATABASE_URL=\n',
        );
        const run = spawnSync(join(root, 'tests/browser/start-app.sh'), {
            encoding: 'utf8',
            env: { PATH: `${bin}:/usr/bin:/bin`, SERVER_PORT: '8150', DATABASE_URL: '' },
        });

        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /postgres:\/\/t:t@127\.0\.0\.1:5432\/turlink_browser_8150_\d+\|\n/);
    } finally {
        rmSync(root, { recursive: true });
    }
});

test('start-app.sh fails loudly, and starts no server, when a database is named and cannot be made', () => {
    const root = scratchCheckout(REPORTS);
    try {
        // A `psql` that cannot reach the server it is told to, and repeats what it was told in its complaint.
        mkdirSync(join(root, 'bin'));
        writeFileSync(join(root, 'bin/psql'), '#!/bin/sh\necho "psql: connection refused: $*" >&2\nexit 2\n', {
            mode: 0o755,
        });
        const run = spawnSync(join(root, 'tests/browser/start-app.sh'), {
            encoding: 'utf8',
            env: {
                PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
                DATABASE_URL: 'postgres://dev:secret@db.example:5432/turlink',
            },
        });

        assert.notEqual(run.status, 0, 'a configuration that is wrong must not look like a suite that passed');
        assert.match(run.stderr, /connection refused/);
        assert.match(run.stderr, /database server named by DATABASE_URL did not accept the statement/);
        assert.doesNotMatch(run.stderr, /secret/);
        assert.equal(run.stdout, '', 'the server was not started');
        assert.equal(spawnSync('test', ['-e', join(root, 'target/browser-database-8149')]).status, 1);
    } finally {
        rmSync(root, { recursive: true });
    }
});

test('start-app.sh fails loudly, and drops the new database again, when it cannot be migrated', () => {
    const root = scratchCheckout('#!/bin/sh\necho "migration failed" >&2\nexit 1\n');
    try {
        const bin = fakePsql(root);
        const run = spawnSync(join(root, 'tests/browser/start-app.sh'), {
            encoding: 'utf8',
            env: { PATH: `${bin}:/usr/bin:/bin`, DATABASE_URL: 'postgres://dev:secret@db.example:5432/turlink' },
        });

        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /the migrations failed on turlink_browser_8149_\d+/);
        assert.doesNotMatch(run.stderr, /secret/);
        assertPrivatePasswordFiles(root, '*:*:postgres:*:secret');
        // Not left behind: the last statement of the script is the drop.
        assert.match(
            readFileSync(join(root, 'psql.log'), 'utf8').trim().split('\n').at(-1),
            /DROP DATABASE IF EXISTS "turlink_browser_8149_\d+" WITH \(FORCE\)/,
        );
    } finally {
        rmSync(root, { recursive: true });
    }
});

test('database.sh decodes the password of the URL and escapes it for the password file', () => {
    const root = scratchCheckout(REPORTS);
    try {
        const bin = fakePsql(root);
        const dropped = spawnSync(join(root, 'tests/browser/database.sh'), ['drop', 'turlink_browser_8149_123'], {
            encoding: 'utf8',
            // `p@ss:w\rd%x`, as a URL has to write it.
            env: {
                PATH: `${bin}:/usr/bin:/bin`,
                DATABASE_URL: 'postgres://dev:p%40ss%3Aw%5Crd%25x@db.example:5432/turlink',
            },
        });
        assert.equal(dropped.status, 0, dropped.stderr);
        assert.match(readFileSync(join(root, 'psql.log'), 'utf8'), /^postgres:\/\/dev@db\.example:5432\/postgres -v /);
        assertPrivatePasswordFiles(root, String.raw`*:*:postgres:*:p@ss\:w\\rd%x`);
    } finally {
        rmSync(root, { recursive: true });
    }
});

test('the specs give psql a URL without the password, and the password in a private file', async () => {
    const { psqlConnection } = await import('./browser/database.ts');
    const { url, env, remove } = psqlConnection('postgres://dev:se%3Acret@db.example:5432/turlink_browser_8149_1');
    try {
        assert.equal(url, 'postgres://dev@db.example:5432/turlink_browser_8149_1');
        assert.equal(statSync(env.PGPASSFILE).mode & 0o777, 0o600);
        assert.equal(readFileSync(env.PGPASSFILE, 'utf8'), '*:*:turlink_browser_8149_1:*:se\\:cret\n');
        assert.equal(env.PGPASSWORD, undefined);
    } finally {
        remove();
    }
    assert.equal(spawnSync('test', ['-e', env.PGPASSFILE]).status, 1);
    // Without a password there is nothing to write.
    const bare = psqlConnection('postgres://dev@db.example:5432/turlink_browser_8149_1');
    assert.equal(bare.env.PGPASSFILE, process.env.PGPASSFILE);
    bare.remove();
});

test('database.sh makes and drops only databases named turlink_browser_<port>_<number>, and quotes the name', () => {
    const root = scratchCheckout(REPORTS);
    try {
        const bin = fakePsql(root);
        const env = { PATH: `${bin}:/usr/bin:/bin`, DATABASE_URL: 'postgres://dev:secret@db.example:5432/turlink' };
        const database = join(root, 'tests/browser/database.sh');

        // A port that is not a number would end up in SQL: refused, and psql is never run.
        const created = spawnSync(database, ['create'], {
            encoding: 'utf8',
            env: { ...env, SERVER_PORT: '1"; DROP DATABASE turlink; --' },
        });
        assert.equal(created.status, 2);
        assert.match(created.stderr, /refusing/);

        for (const name of [
            '',
            'turlink',
            'turlink_test',
            'turlink_browser_',
            'turlink_browser_8149',
            'turlink_browser_8149_x',
            'turlink_browser_1_2"; DROP DATABASE x; --',
            'xturlink_browser_1_2',
        ]) {
            const refused = spawnSync(database, ['drop', name], { encoding: 'utf8', env });
            assert.equal(refused.status, 2, `drop '${name}'`);
            assert.match(refused.stderr, /refusing/);
        }
        assert.equal(spawnSync('test', ['-e', join(root, 'psql.log')]).status, 1, 'psql was never run');

        const dropped = spawnSync(database, ['drop', 'turlink_browser_8149_123'], { encoding: 'utf8', env });
        assert.equal(dropped.status, 0, dropped.stderr);
        assert.match(
            readFileSync(join(root, 'psql.log'), 'utf8'),
            /DROP DATABASE IF EXISTS "turlink_browser_8149_123" WITH/,
        );
    } finally {
        rmSync(root, { recursive: true });
    }
});
