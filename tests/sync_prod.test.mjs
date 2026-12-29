/**
 * What `bin/sync-prod.sh` refuses, and what it does with an answer from production that it cannot trust. The script
 * runs in a scratch checkout with stand-ins for `ssh` and `docker` that write down each call, so a test can say that
 * something was never run. No database and no network. The copy itself, with real `psql`, is `tests/sync_prod.rs`.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { commands } from '../bin/agent/discovery.mjs';

const SETTINGS = {
    APP_ENV: 'local',
    APP_URL: 'http://localhost:8140',
    PROD_SYNC_SSH: 'deploy@production.example',
    PROD_SYNC_PATH: '/srv/turlink-web',
    PROD_SYNC_USER: 'walker',
};

/** The copied tables of the one list, and the marked routes that the favourites name. */
const TABLES = [
    ...[...readFileSync('bin/sync-tables.txt', 'utf8').matchAll(/^copied +([a-z_]+)/gm)].map(([, table]) => table),
    'route_identities',
];

/** What the local database says about itself: the account, and `TABLE COLUMN REQUIRED`. */
const FACTS = `account 1
trips uuid t
trips name f
${TABLES.map((table) => `${table} id f\n`).join('')}`;

/** A whole answer: two trips, three points, no line, one plan, and one trip left out. */
const ANSWER = `COPY sync_trips (id, uuid, name) FROM stdin;
9001\tu1\tSecret name
9002\tu2\t\\N
\\.
COPY sync_trip_points (trip_id, seq) FROM stdin;
9001\t0
9001\t1
9002\t0
\\.
COPY sync_trip_lines (trip_id) FROM stdin;
\\.
COPY sync_route_plans (id) FROM stdin;
p1
\\.
-- account complete: trips=2 trip_points=3 trip_lines=0 route_plans=1 recording=1
`;

const BACKUP = 'storage/app/sync-prod-backup.sql.gz';

function checkout(
    t,
    {
        settings = {},
        supervisor,
        answer = ANSWER,
        facts = FACTS,
        ssh = 'cat "$root/answer"',
        dump = 'echo "a row of the local database"',
        running = 'postgres',
    } = {},
) {
    const root = mkdtempSync(join(tmpdir(), 'turlink-sync-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of ['bin/lib', 'stubs', 'tmp']) mkdirSync(join(root, dir), { recursive: true });
    cpSync('bin/sync-prod.sh', join(root, 'bin/sync-prod.sh'));
    cpSync('bin/sql', join(root, 'bin/sql'), { recursive: true });
    for (const file of ['bin/lib/account-copy.sh', 'bin/sync-tables.txt']) cpSync(file, join(root, file));
    const guard = readFileSync('bin/lib/workspace.sh', 'utf8');
    writeFileSync(
        join(root, 'bin/lib/workspace.sh'),
        guard.replace('/etc/supervisor/conf.d/turlink-web.conf', 'supervisor.conf'),
    );
    if (supervisor)
        writeFileSync(join(root, 'supervisor.conf'), `directory=${supervisor === 'here' ? root : supervisor}\n`);
    const env = Object.entries({ ...SETTINGS, ...settings }).filter(([, value]) => value !== undefined);
    writeFileSync(join(root, '.env'), env.map(([name, value]) => `${name}=${value}\n`).join(''));
    writeFileSync(join(root, 'answer'), answer);
    writeFileSync(join(root, 'facts'), facts);
    const stub = (name, body) => {
        writeFileSync(
            join(root, 'stubs', name),
            `#!/bin/bash\nroot='${root}'\necho "${name} $*" >>"$root/calls"\n${body}\n`,
        );
        chmodSync(join(root, 'stubs', name), 0o755);
    };
    stub('ssh', `cat >"$root/remote.sh"\n${ssh}`);
    // psql is asked for the facts, then gets a transaction: a trial ends in ROLLBACK, the real one in COMMIT.
    stub(
        'docker',
        `case "$*" in
        *' ps '*) printf '%s\\n' ${running} ;;
        *pg_dump*) ${dump} ;;
        *) input=$(cat); case "$input" in
            *BEGIN*COMMIT\\;) printf '%s' "$input" >"$root/applied" ;;
            *BEGIN*) printf '%s' "$input" >"$root/tried" ;;
            *) cat "$root/facts"; exit ;; esac
            printf 'new trips 2\\ngone trips 1\\ngone route_plans 3\\ntotal route_plans 1\\n' ;;
        esac`,
    );
    const options = {
        cwd: root,
        encoding: 'utf8',
        env: { PATH: `${join(root, 'stubs')}:${process.env.PATH}`, TMPDIR: join(root, 'tmp') },
    };
    const read = (name) => (existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8') : '');
    return {
        root,
        options,
        read,
        /** Run the script; nothing may be left on disk, whatever happened. */
        sync(args = ['--yes'], extra = {}) {
            const run = spawnSync('bash', ['bin/sync-prod.sh', ...args], {
                ...options,
                ...extra,
                env: { ...options.env, ...extra.env },
            });
            assert.deepEqual(readdirSync(join(root, 'tmp')), [], 'the work folder is removed');
            assert.ok(!existsSync(join(root, `${BACKUP}.new`)), 'no half of a backup is left');
            return {
                status: run.status,
                text: run.stdout + run.stderr,
                calls: read('calls'),
                applied: read('applied'),
                tried: read('tried'),
                backup: existsSync(join(root, BACKUP)) && gunzipSync(readFileSync(join(root, BACKUP))).toString(),
            };
        },
    };
}

/** A refusal: it says why, and neither production nor the local database was touched. */
function refuses(run, reason) {
    assert.notEqual(run.status, 0, run.text);
    assert.match(run.text, reason);
    assert.doesNotMatch(run.calls, /^ssh/m, 'production was not contacted');
    assert.equal(run.applied, '', 'nothing was written');
}

test('a whole answer is applied in one transaction and summed up without a name', (t) => {
    const run = checkout(t).sync();
    assert.equal(run.status, 0, run.text);
    assert.match(run.text, /2 trips, 3 points/);
    assert.match(run.text, /Trips +2 new, 0 changed, 0 the same/);
    assert.match(run.text, /Also +1 saved plan\n/);
    assert.match(run.text, /Went away +1 trip, 3 saved plans\n/);
    assert.match(run.text, /Left out +1 still recording/);
    assert.doesNotMatch(run.text, /Secret name/);
    assert.match(run.applied, /^\\set VERBOSITY sqlstate\nBEGIN;\nCREATE TEMP TABLE sync_trips /);
    assert.equal(run.applied.match(/^(BEGIN|COMMIT);$/gm).length, 2);
    assert.equal(run.tried, '', 'nobody is asked, so nothing is tried first');
});

test('the backup is made before anything is written, for this user alone', (t) => {
    const scratch = checkout(t);
    const run = scratch.sync();
    const calls = run.calls.split('\n').filter((call) => /pg_dump|psql/.test(call));
    assert.equal(calls.length, 3, 'the facts, the backup, the copy');
    assert.match(calls[1], /pg_dump .*--data-only --disable-triggers/);
    const tables = [...calls[1].matchAll(/-t public\.([a-z_]+)/g)].map(([, table]) => table);
    for (const table of ['users', 'trips', 'friendships', 'route_plans']) assert.ok(tables.includes(table), table);
    for (const table of ['route_tiles', 'jobs', 'migrations', 'public_contributed_routes'])
        assert.ok(!tables.includes(table), table);
    assert.equal(run.backup, `-- tables: ${tables.join(', ')}\na row of the local database\n`);
    assert.equal(statSync(join(scratch.root, BACKUP)).mode & 0o777, 0o600);
    assert.ok(readFileSync('.gitignore', 'utf8').includes(`/${BACKUP}\n`));

    // One that fails halfway leaves the last whole one, and stops the sync.
    const failing = checkout(t, { dump: 'echo half; exit 1' });
    mkdirSync(join(failing.root, 'storage/app'), { recursive: true });
    writeFileSync(join(failing.root, BACKUP), gzipSync('the last one'));
    const stopped = failing.sync();
    assert.notEqual(stopped.status, 0);
    assert.match(stopped.text, /backup could not be made\. The local database is unchanged\./);
    assert.equal(stopped.applied, '');
    assert.equal(stopped.backup, 'the last one');
});

test('--restore needs a backup of its own making, and never asks production', (t) => {
    const scratch = checkout(t);
    refuses(scratch.sync(['--restore', '--yes']), /there is no backup/);
    mkdirSync(join(scratch.root, 'storage/app'), { recursive: true });
    writeFileSync(join(scratch.root, BACKUP), gzipSync('DROP TABLE trips;\n'));
    refuses(scratch.sync(['--restore', '--yes']), /is no backup of make sync-prod/);

    writeFileSync(join(scratch.root, BACKUP), gzipSync('-- tables: users, trips\nCOPY …\n'));
    refuses(scratch.sync(['--restore'], { input: 'n\n' }), /cancelled/);
    const dry = scratch.sync(['--restore', '--dry-run']);
    assert.equal(dry.status, 0, dry.text);
    assert.equal(dry.applied, '');
    const run = scratch.sync(['--restore'], { input: 'y\n' });
    assert.equal(run.status, 0, run.text);
    assert.doesNotMatch(run.calls, /^ssh/m);
    assert.match(run.applied, /BEGIN;\nTRUNCATE users, trips;\n-- tables: users, trips\nCOPY …\nCOMMIT;$/);
});

test('only a local DEV checkout may run it', async (t) => {
    const production = { APP_ENV: 'production', APP_URL: 'https://turlink.no' };
    for (const [kind, options] of Object.entries({
        'SERVER-DEV': { supervisor: tmpdir() },
        PROD: { supervisor: 'here', settings: production },
        BLOCKED: { settings: production },
    })) {
        await t.test(kind, (t) => {
            for (const args of [['--yes'], ['--dry-run']]) {
                const run = checkout(t, options).sync(args);
                refuses(run, new RegExp(`refusing: this is a ${kind} checkout`));
                assert.equal(run.calls, '', 'docker was not asked either');
            }
        });
    }
});

test('a missing or malformed setting is named', async (t) => {
    const wrong = {
        PROD_SYNC_SSH: ['-oProxyCommand=touch', 'user@host;id', 'user@$(id)', 'a@b:22'],
        PROD_SYNC_PATH: ['relative/path', '/srv/$(id)', "/srv/it's", '/srv;id'],
        PROD_SYNC_USER: ['ab', 'Walker', "o'brien", 'wal;ker', 'a'.repeat(25)],
    };
    for (const [name, values] of Object.entries(wrong)) {
        await t.test(name, (t) => {
            refuses(checkout(t, { settings: { [name]: undefined } }).sync(), new RegExp(`${name} is not set`));
            const scratch = checkout(t);
            // The environment wins over .env. A second line must not slip past the pattern.
            for (const value of [...values, `${SETTINGS[name]}\nid`]) {
                refuses(scratch.sync(['--yes'], { env: { [name]: value } }), new RegExp(`${name} is malformed`));
            }
            assert.equal(scratch.read('calls'), '');
        });
    }
});

test('this machine is not production', (t) => {
    const scratch = checkout(t);
    for (const host of ['localhost', 'deploy@localhost', 'deploy@127.0.0.1', '127.0.1.1', '0.0.0.0']) {
        refuses(scratch.sync(['--yes'], { env: { PROD_SYNC_SSH: host } }), /points at this machine/);
    }
});

// The other tests give the script to bash themselves. This one starts it as people do.
test('make sync-prod ARGS=--dry-run prints the plan and runs nothing', (t) => {
    const { root, options, read } = checkout(t, { running: 'nothing' });
    cpSync('Makefile', join(root, 'Makefile'));
    const run = spawnSync('make', ['sync-prod', 'ARGS=--dry-run'], options);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /deploy@production\.example:\/srv\/turlink-web/);
    assert.match(run.stdout, /account walker/);
    assert.match(run.stdout, /Dry run: nothing was read or written/);
    assert.equal(read('calls'), '');
    assert.deepEqual(readdirSync(join(root, 'tmp')), []);
});

test('it needs the running stack, a migrated database and an account that exists here', (t) => {
    refuses(checkout(t, { running: 'redis turlink' }).sync(), /stack of this checkout is not running/);
    refuses(checkout(t, { facts: FACTS.replace('account 1', 'account 0') }).sync(), /no local account named walker/);
    refuses(
        checkout(t, { facts: FACTS.replace('route_plans id f\n', '') }).sync(),
        /no table route_plans\. Run make migrate/,
    );
});

test('it asks after a trial, and anything but y is a no', (t) => {
    const scratch = checkout(t);
    for (const input of ['', 'n\n', 'yes please\n']) {
        const run = scratch.sync([], { input });
        assert.notEqual(run.status, 0);
        assert.match(run.text, /Goes away +1 trip, 3 saved plans\n[^]*cancelled\. Nothing was changed\./);
        assert.match(run.tried, /\nROLLBACK;$/);
        assert.equal(run.applied, '');
        assert.equal(run.backup, false);
    }
    const run = scratch.sync([], { input: 'y\n' });
    assert.equal(run.status, 0, run.text);
    assert.equal(run.applied.replace(/COMMIT;$/, 'ROLLBACK;'), run.tried, 'what was tried is what is written');
});

test('an unknown flag stops it before anything else', (t) => {
    for (const flag of ['--mirror', '--include-recording']) {
        const run = checkout(t).sync([flag]);
        assert.equal(run.status, 2);
        assert.ok(run.text.includes(`unknown flag: ${flag}`));
        assert.equal(run.calls, '');
    }
});

test('an answer that is not whole never reaches the local database', async (t) => {
    const lines = ANSWER.split('\n');
    const answers = {
        empty: '',
        'cut in the middle of a row': ANSWER.slice(0, 60),
        'cut in the last table': lines.slice(0, 13).join('\n'),
        'without its last line': lines.slice(0, 14).join('\n') + '\n',
        'without its trips': ANSWER.slice(ANSWER.indexOf('COPY sync_trip_points')).replace('trips=2 ', ''),
        'without a table that it counts': ANSWER.replace('COPY sync_trip_lines (trip_id) FROM stdin;\n\\.\n', ''),
        'in another order': ANSWER.replace('sync_trip_lines (', 'sync_trips ('),
        'a row short': ANSWER.replace('9001\t1\n', ''),
        'a row too many': ANSWER.replace('9002\t0\n', '9002\t0\n9002\t1\n'),
        'behind a login banner': 'Welcome!\n' + ANSWER,
        'with a psql command in it': ANSWER.replace('COPY sync_trip_lines', '\\! id\nCOPY sync_trip_lines'),
        'with another table': ANSWER.replace('sync_trip_lines (', 'users ('),
        'with something after the end': ANSWER + 'DROP TABLE trips;\n',
    };
    for (const [name, answer] of Object.entries(answers)) {
        await t.test(name, (t) => {
            const run = checkout(t, { answer }).sync();
            assert.notEqual(run.status, 0);
            assert.match(run.text, /answer is incomplete\. Nothing local was changed\./);
            assert.equal(run.applied, '');
        });
    }
});

test('a failing ssh, an unknown account and a missing column say so and change nothing', (t) => {
    const cases = [
        [
            { ssh: 'cat "$root/answer"; echo "Permission denied" >&2; exit 255' },
            /Permission denied[^]*production could not be read/,
        ],
        [{ answer: '-- no such account\n' }, /production has no account named walker/],
        [{ facts: FACTS + 'trips needed t\n' }, /production has no trips\.needed/],
    ];
    for (const [options, reason] of cases) {
        const run = checkout(t, options).sync();
        assert.notEqual(run.status, 0);
        assert.match(run.text, reason);
        assert.match(run.text, /Nothing local was changed\./);
        assert.equal(run.applied, '');
    }
});

test('Ctrl-C removes what was received, which only this user could read', async (t) => {
    const { root, options, read } = checkout(t, { ssh: 'cat "$root/answer"; touch "$root/waiting"; sleep 20' });
    const child = spawn('bash', ['bin/sync-prod.sh', '--yes'], { ...options, detached: true, stdio: 'ignore' });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    while (!existsSync(join(root, 'waiting'))) await delay(20);
    const [folder] = readdirSync(join(root, 'tmp'));
    assert.equal(statSync(join(root, 'tmp', folder)).mode & 0o777, 0o700);
    assert.match(readFileSync(join(root, 'tmp', folder, 'production.sql'), 'utf8'), /Secret name/);

    // A terminal sends the signal to the whole group.
    assert.ok(child.pid);
    process.kill(-child.pid, 'SIGINT');
    assert.equal(await exited, 130);
    assert.deepEqual(readdirSync(join(root, 'tmp')), []);
    assert.equal(read('applied'), '');
});

test('what runs on production reads the listed tables and one id, and hides the password', (t) => {
    const scratch = checkout(t);
    assert.equal(scratch.sync().status, 0);
    const remote = scratch.read('remote.sh');

    // Run it as the server would, with a stand-in psql that has the columns of the local database, keeps what it is
    // sent, and shows its arguments and its environment.
    const server = join(scratch.root, 'server');
    mkdirSync(server);
    writeFileSync(
        join(server, '.env'),
        'DATABASE_URL="postgres://site_owner:p%40ss%2F%5Cn%25@127.0.0.1:5433/turlink?sslmode=disable"\n',
    );
    writeFileSync(
        join(scratch.root, 'stubs/psql'),
        `#!/bin/bash
root='${scratch.root}'
input=$(cat)
case "$input" in *pg_attribute*) sed 1d "$root/facts"; exit ;; esac
printf '%s\\n' "$input" >"$root/sent.sql"
printf "%s\\n" "args $*" "$PGUSER|$PGPASSWORD|$PGHOST|$PGPORT|$PGDATABASE|$PGOPTIONS"
`,
        { mode: 0o755 },
    );
    const run = spawnSync('bash', ['-s'], { ...scratch.options, input: remote.replace('/srv/turlink-web', server) });
    assert.equal(run.status, 0, run.stderr);
    const [args, environment] = run.stdout.trim().split('\n');
    assert.equal(environment, 'site_owner|p@ss/\\n%|127.0.0.1|5433|turlink|-c default_transaction_read_only=on');
    assert.doesNotMatch(args, /p@ss|p%40ss/);

    const sent = scratch.read('sent.sql');
    assert.match(sent, /^BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;$/m, 'one snapshot');
    const read = new Set([...sent.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE|TABLE) ([a-z_]+)/g)].map(([, table]) => table));
    assert.deepEqual(read, new Set(['stdin', 'users', ...TABLES]));
    assert.deepEqual(sent.match(/.*\busers\b.*/g), [
        "SELECT coalesce((SELECT id FROM users WHERE username = :'account'), 0) AS owner \\gset",
    ]);
    for (const line of sent.split('\n').filter((line) => line.startsWith('COPY ')))
        assert.match(line, /:owner/, 'every table is read for this account, or for the ids that are not its own');

    // A URL it cannot read is not repeated in the error.
    writeFileSync(join(server, '.env'), 'DATABASE_URL=turlink:hidden\n');
    const unreadable = spawnSync('bash', ['-s'], {
        ...scratch.options,
        input: remote.replace('/srv/turlink-web', server),
    });
    assert.equal(unreadable.status, 1);
    assert.match(unreadable.stderr, /DATABASE_URL in production's \.env is not/);
    assert.doesNotMatch(unreadable.stdout + unreadable.stderr, /hidden/);
});

test('the command is listed where people and agents look', () => {
    const help = spawnSync('make', ['help-maintainer'], { encoding: 'utf8' }).stdout;
    assert.match(help, /^ {2}sync-prod /m);
    const entry = commands('sync-prod').find(({ command }) => command === 'make sync-prod');
    assert.equal(entry.scope, 'docker');
    assert.match(entry.risk, /reads production[^]*not for agents/);
});
