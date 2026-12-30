/** What the tests of bin/worktree.sh share: a scratch repository with a main checkout, a worktree and stubbed tools. */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const checkout = new URL('../../', import.meta.url);

export const roles = ['server', 'queue', 'updates', 'reverb'];

export const dbUrl = (name) => `postgres://turlink:secret@127.0.0.1:5440/${name}`;

export function listen(port = 0) {
    const server = createServer((socket) => socket.destroy());
    return new Promise((resolve, reject) => {
        server.on('error', reject);
        server.listen(port, '127.0.0.1', () => resolve(server));
    });
}

/** The files whose tests run beside each other. Each has ports of its own to take from. */
const files = ['worktree.test.mjs', 'worktree_refusals.test.mjs', 'worktree_remove.test.mjs'];

/**
 * A port base with its first ports, and their Reverb ports, free. It stays under the range the system hands out
 * (32768 up), with room for the 150 ports the script looks through and Reverb's 1000 above them.
 */
async function portBase() {
    const lane = files.indexOf(basename(process.argv[1]));
    assert.ok(lane >= 0, 'name the test file in `files`');
    for (;;) {
        const base = 20000 + lane * 3700 + Math.floor(Math.random() * 2500);
        const ports = [...Array(10).keys()].flatMap((index) => [base + index, base + 1000 + index]);
        const taken = await Promise.all(
            ports.map((port) =>
                listen(port).then(
                    (server) => new Promise((resolve) => server.close(() => resolve(false))),
                    () => true,
                ),
            ),
        );
        if (!taken.includes(true)) return base;
    }
}

/** Waits for something another process does. */
export async function until(done) {
    for (let attempt = 0; !done(); attempt++) {
        // Generous: on a machine that is busy building, a removal takes more than 30 s to ask.
        assert.ok(attempt < 2400, 'nothing happened in 2 minutes');
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

export function write(path, content, mode) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    if (mode) chmodSync(path, mode);
}

/** Keep a scratch path literal inside the generated scripts' double quotes. */
function shellPath(path) {
    return path.replace(/[\\`"$]/g, (character) => `\\${character}`);
}

/** The binary `cargo build` leaves: notes how it was started, then runs until it is stopped. */
export function application(directory) {
    const root = shellPath(directory);
    return `#!/bin/sh
echo "$1|$DATABASE_URL|\${APP_URL:-unset}" >> "${root}/app.log"
if [ -n "\${DEV_LOGIN_USER+set}\${DEV_LOGIN_DOCKER+set}" ]; then
    echo "\${1:-server}|\${DEV_LOGIN_USER-unset}|\${DEV_LOGIN_DOCKER-unset}" >> "${root}/login.log"
fi
[ "$1" = routes:tiles ] && [ -f "${root}/tiles.fails" ] && exit 1
[ "$1" = dev:accounts ] && [ -f "${root}/accounts.fails" ] && { echo 'unknown command' >&2; exit 2; }
case "$1" in migrate | dev:accounts | routes:tiles) exit 0 ;; esac
while :; do sleep 0.2; done
`;
}

function stubs(directory) {
    const bin = join(directory, 'stubs');
    const root = shellPath(directory);
    // What a shell may say about installing and building, as the two build stubs saw it.
    const buildSettings = `echo "\${NODE_ENV-} \${CARGO_TARGET_DIR-} \${CARGO_BUILD_TARGET_DIR-} \${CARGO_BUILD_BUILD_DIR-} \${CARGO_BUILD_TARGET-}" >> "${root}/settings.log"`;
    write(join(directory, 'application'), application(directory), 0o755);
    write(
        join(bin, 'psql'),
        `#!/bin/sh
for last; do :; done
printf '%s\\n' "$*" >> "${root}/psql.log"
[ -f "${root}/postgres.down" ] && exit 2
[ "$PGPASSWORD" = secret ] || exit 3
# Either would send the statement to another server.
[ -z "\${PGHOSTADDR+set}\${PGSERVICE+set}\${PGSERVICEFILE+set}" ] || exit 5
name=\${last#*'"'}
name=\${name%'"'*}
case "$last" in
-) grep -q 'INSERT INTO users' && echo ready ;;
'SELECT datname FROM pg_database') cat "${root}/databases" ;;
'CREATE DATABASE '*) echo "$name" >> "${root}/databases" ;;
'DROP DATABASE IF EXISTS '*)
    if [ -f "${root}/drop.fails" ] && [ "$(cat "${root}/drop.fails")" = "$name" ]; then
        rm "${root}/drop.fails"
        exit 1
    fi
    grep -vx "$name" "${root}/databases" > "${root}/databases.new"
    mv "${root}/databases.new" "${root}/databases" ;;
*) exit 4 ;;
esac
`,
        0o755,
    );
    write(
        join(bin, 'npm'),
        `#!/bin/sh
echo "$(basename "$PWD") $*" >> "${root}/npm.log"
${buildSettings}
# A test holds a setup here while it starts another beside it.
while [ -f "${root}/npm.holds" ]; do sleep 0.1; done
case "$1" in
ci) mkdir -p node_modules && touch node_modules/.package-lock.json ;;
run)
    [ "$2" != dev:vite ] || exit 0
    mkdir -p public/build && touch public/build/manifest.json public/build/gpx-sw.js ;;
esac
`,
        0o755,
    );
    write(
        join(bin, 'cargo'),
        `#!/bin/sh
echo "$(basename "$PWD") $*" >> "${root}/cargo.log"
${buildSettings}
if [ "$1" = clean ] && [ -f "${root}/clean.fails" ]; then
    rm "${root}/clean.fails"
    exit 1
fi
[ "$1" = build ] || exit 0
mkdir -p target/release
# As Cargo: a binary that is right already is left alone.
cmp -s "${root}/application" target/release/turlink-web || cp "${root}/application" target/release/turlink-web
`,
        0o755,
    );
    write(join(bin, 'node'), '#!/bin/sh\nexit 0\n', 0o755);
    write(
        join(bin, 'curl'),
        `#!/bin/sh
for last; do :; done
echo "$last" >> "${root}/curl.log"
case "$last" in
*/api/routes/map) [ -f "${root}/tiles.missing" ] || echo '{"tiles":"/api/routes/map/example/{z}/{x}/{y}"}' ;;
*/api/weather|*/api/weather/rain)
    case "$*" in *'Accept: application/json'*) ;; *) exit 1 ;; esac
    [ -f "${root}/\${last##*/}.off" ] && echo 404 || echo 422 ;;
*/kart)
    [ ! -f "${root}/map.fails" ] || exit 22
    if [ -f "${root}/map.off" ]; then
        echo '{"weather":false,"warnings":false,"radar":true,"satelliteEnabled":false,"other":"private-body"}'
    else
        echo '{"weather":true,"warnings":true,"radar":true,"satelliteEnabled":true}'
    fi ;;
*/mailpit/api/v1/info) [ ! -f "${root}/mail.on" ] || echo '{"Version":"v1"}' ;;
*/) [ -f "${root}/home.fails" ] && echo 500 || echo 200 ;;
esac
`,
        0o755,
    );
    // Every user of the machine can read a command's arguments.
    write(join(bin, 'env'), `#!/bin/sh\necho "$*" >> "${root}/env.log"\nexec /usr/bin/env "$@"\n`, 0o755);
    // The mode of the copies of .env as they are written.
    write(
        join(bin, 'cat'),
        `#!/bin/sh
case "$1" in *.env.new.tmp) ls -l "$1" | cut -c1-10 >> "${root}/modes.log" ;; esac
exec /bin/cat "$@"
`,
        0o755,
    );
    return bin;
}

/** The processes that have `text` in their command line: `[pid, command]`. */
export function processes(text) {
    // A busy machine's list, with whole command lines, is over the 1 MB that is the default.
    return execFileSync('ps', ['axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
        .split('\n')
        .filter((line) => line.includes(text))
        .map((line) => {
            const [, pid, command] = /^\s*(\d+) (.*)$/.exec(line);
            return [Number(pid), command];
        });
}

/**
 * A repository as it is while this script is new: `origin/main` does not have it, a feature worktree
 * (`turlink-web-tool`) does, and the main checkout has a `.env` with secrets nothing may copy.
 */
export async function scratch(t, prefix = 'worktree-') {
    const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    const main = join(root, 'turlink-web');
    const tool = join(root, 'turlink-web-tool');
    const redis = await listen();
    /** The runs made by `start`. */
    const beside = [];
    t.after(() => {
        // First what would keep the runner waiting, so that a failure below does not: the socket, and a run that
        // a failed test left at its question.
        redis.close();
        for (const child of beside) child.stdin.end();
        for (const [pid] of processes(root + '/')) {
            try {
                process.kill(pid);
            } catch {
                // Gone on its own.
            }
        }
        rmSync(root, { recursive: true, force: true });
    });
    const env = {
        PATH: `${stubs(root)}:/usr/bin:/bin`,
        HOME: root,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        TURLINK_REDIS_PORT: String(redis.address().port),
        TURLINK_SITE_PORT_BASE: String(await portBase()),
        TURLINK_PSQL_DIRS: '',
    };
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
    writeFileSync(join(root, 'databases'), 'postgres\nturlink\nturlink_1\n');

    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'origin.git')], { env });
    execFileSync('git', ['init', '-q', '-b', 'main', main], { env });
    for (const file of ['.env.example', '.gitignore']) copyFileSync(new URL(file, checkout), join(main, file));
    write(join(main, 'package-lock.json'), '{}\n');
    git(main, 'add', '.');
    git(main, 'commit', '-q', '-m', 'Start');
    git(main, 'remote', 'add', 'origin', join(root, 'origin.git'));
    git(main, 'push', '-q', '-u', 'origin', 'main');

    git(main, 'worktree', 'add', '-q', '--no-track', '-b', 'feat/tool', tool);
    install(root, tool);
    git(tool, 'add', '.');
    git(tool, 'commit', '-q', '-m', 'The script');
    git(tool, 'push', '-q', 'origin', 'feat/tool');

    write(
        join(main, '.env'),
        [
            'APP_ENV=local',
            'APP_KEY=base64:MAIN-CHECKOUT-KEY',
            'APP_URL=http://localhost:8140',
            `DATABASE_URL=${dbUrl('turlink')}`,
            'REDIS_DB=0',
            'MAIL_PASSWORD=MAIN-CHECKOUT-PASSWORD',
            '',
        ].join('\n'),
    );

    const make = (cwd, target, { args = [], input = '', extra = {} } = {}) => {
        const run = spawnSync('make', [target, ...args], {
            cwd,
            env: { ...env, ...extra },
            input,
            encoding: 'utf8',
            timeout: 90_000,
        });
        return { status: run.status, stdout: run.stdout, stderr: run.stderr, all: run.stdout + run.stderr };
    };
    const ok = (...args) => {
        const run = make(...args);
        assert.equal(run.status, 0, run.all);
        return run;
    };
    const read = (file) => (existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '');
    /** A `make` that runs beside the test, for what happens while it does. */
    const start = (cwd, target, { args = [] } = {}) => {
        const child = spawn('make', [target, ...args], { cwd, env });
        beside.push(child);
        let output = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => (output += data));
        const status = new Promise((resolve) => child.on('close', resolve));
        return { child, status, output: () => output };
    };
    return {
        root,
        main,
        tool,
        env,
        git,
        make,
        start,
        ok,
        read,
        base: Number(env.TURLINK_SITE_PORT_BASE),
        databases: () => read('databases').trim().split('\n'),
        /** A worktree of its own, from `origin/main`. */
        site: (name) => {
            ok(tool, 'worktree', { args: [`name=${name}`] });
            return join(root, `turlink-web-${name}`);
        },
    };
}

/** The script and what it needs, with the production marker pointed into the scratch directory. */
export function install(scratchRoot, directory) {
    const root = shellPath(scratchRoot);
    for (const file of ['Makefile', 'bin/worktree.sh', 'bin/lib/workspace.sh']) {
        write(join(directory, file), readFileSync(new URL(file, checkout), 'utf8'));
    }
    chmodSync(join(directory, 'bin/worktree.sh'), 0o755);
    // What it does between two real databases is in tests/sync_prod.rs. Here: when it is run, and with what.
    write(
        join(directory, 'bin/copy-account.sh'),
        `#!/bin/sh
echo "copy $*|$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT|\${PGHOSTADDR-}\${PGSERVICE-}\${PGSERVICEFILE-}" >> "${root}/app.log"
[ ! -f "${root}/copy.fails" ] || { echo 'copy-account: refused' >&2; exit 1; }
`,
        0o755,
    );
    write(
        join(directory, 'bin/copy-routes.sh'),
        `#!/bin/sh
echo "routes $*|$PGUSER:$PGPASSWORD@$PGHOST:$PGPORT|\${PGHOSTADDR-}\${PGSERVICE-}\${PGSERVICEFILE-}" >> "${root}/app.log"
[ ! -f "${root}/copy.fails" ] || { echo 'copy-routes: refused' >&2; exit 1; }
`,
        0o755,
    );
    const helpers = join(directory, 'bin/lib/workspace.sh');
    const moved = readFileSync(helpers, 'utf8').replace(
        /^native_config=.*$/m,
        () => `native_config="${root}/native.conf"`,
    );
    assert.match(moved, /native_config=.*native\.conf/);
    writeFileSync(helpers, moved);
}

export function setting(directory, key, file = '.env') {
    return new RegExp(`^${key}=(.*)$`, 'm').exec(readFileSync(join(directory, file), 'utf8'))?.[1];
}

/** `{ role: pid }` of the site processes of one worktree. */
export function running(directory) {
    const binary = join(directory, 'target/release/turlink-web');
    const names = {
        '': 'server',
        ' queue:work': 'queue',
        ' queue:work database --queue=updates --sleep=1': 'updates',
        ' reverb:start': 'reverb',
    };
    return Object.fromEntries(
        processes(binary).map(([pid, command]) => [names[command.slice(command.indexOf(binary) + binary.length)], pid]),
    );
}

/** A `.env` somebody wrote by hand, with a port and database of its own and live updates off. */
export function handMade(directory, { database, port, mode = 'local', url = dbUrl(database) }) {
    write(
        join(directory, '.env'),
        [
            '# Written by hand.',
            `APP_ENV=${mode}`,
            'APP_KEY=base64:HAND-MADE',
            `APP_URL=http://localhost:${port}`,
            port === null ? '' : `SERVER_PORT=${port}`,
            `DATABASE_URL=${url}`,
            'BROADCAST_CONNECTION=log',
            '',
        ].join('\n'),
    );
}
