/**
 * The `make routes-*` targets and `bin/routes.sh` behind them: what they hand the program, which program they run
 * where, and what counts as a failure. Run for real in a throwaway checkout, with a `cargo` and a binary of our own
 * that write down what they were given; no database is asked and nothing is fetched.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';

const root = join(import.meta.dirname, '..');
const folders = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const dev = [
    'APP_ENV=local',
    'APP_URL=http://localhost:8140',
    'DATABASE_URL=postgres://someone:s3cret@127.0.0.1:5440/trails?sslmode=disable',
];

/** A checkout with the script, the guards it shares with make, an `.env`, and stubs for what it may run. */
function checkout({ env = dev, production = false } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'turlink-routes-make-'));
    folders.push(dir);
    for (const folder of ['bin/lib', 'stubs', 'target/release']) mkdirSync(join(dir, folder), { recursive: true });
    copyFileSync(join(root, 'bin/routes.sh'), join(dir, 'bin/routes.sh'));
    chmodSync(join(dir, 'bin/routes.sh'), 0o755);
    // Which checkout is the live one is read from Supervisor's file: here a file of the test's own.
    const supervisor = join(dir, 'supervisor.conf');
    const shared = readFileSync(join(root, 'bin/lib/workspace.sh'), 'utf8');
    assert.match(shared, /^native_config=.*$/m);
    writeFileSync(
        join(dir, 'bin/lib/workspace.sh'),
        shared.replace(/^native_config=.*$/m, `native_config=${supervisor}`),
    );
    if (production) writeFileSync(supervisor, `[program:turlink-web]\ndirectory=${dir}\n`);
    writeFileSync(join(dir, '.env'), env.join('\n') + '\n');
    for (const [at, name] of [
        ['stubs/cargo', 'cargo'],
        ['target/release/turlink-web', 'binary'],
    ]) {
        writeFileSync(
            join(dir, at),
            `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(join(dir, 'ran.json'))},
    JSON.stringify({ by: ${JSON.stringify(name)}, argv: process.argv.slice(2), file: process.env.file ?? null }));
process.exit(Number(process.env.STUB_STATUS ?? 0));
`,
        );
        chmodSync(join(dir, at), 0o755);
    }

    return dir;
}

function make(dir, args, env = {}) {
    const environment = { ...process.env, ...env, PATH: join(dir, 'stubs') + delimiter + process.env.PATH };
    delete environment.MAKEFLAGS;
    delete environment.MAKELEVEL;
    if (!('DATABASE_URL' in env)) delete environment.DATABASE_URL;
    rmSync(join(dir, 'ran.json'), { force: true });
    const result = spawnSync('make', ['-f', join(root, 'Makefile'), ...args], {
        cwd: dir,
        env: environment,
        encoding: 'utf8',
    });
    const ran = existsSync(join(dir, 'ran.json')) ? JSON.parse(readFileSync(join(dir, 'ran.json'), 'utf8')) : null;

    return { status: result.status, output: result.stdout + result.stderr, ran };
}

const cargo = ['run', '--release', '--locked', '--'];

test('each target hands the program its command', () => {
    const dir = checkout();
    for (const [args, command] of [
        [['routes-check'], ['routes:sync', '--dry-run']],
        [['routes-sync'], ['routes:sync']],
        [
            ['routes-sync', 'reference=ticket 5'],
            ['routes:sync', '--reference=ticket 5'],
        ],
        [['routes-status'], ['routes:status']],
        [
            ['routes-find', 'words=Runde "1" 50%'],
            ['routes:find', 'Runde "1" 50%'],
        ],
        [
            ['routes-find', 'words=Runde', 'area=-1,59,1,60'],
            ['routes:find', 'Runde', '--area=-1,59,1,60'],
        ],
        [
            ['routes-status', 'check=1'],
            ['routes:status', '--check'],
        ],
        [
            ['routes-publish', 'generation=3', 'reference=r', 'reasons=activity_drop:walking corrections=1'],
            ['routes:publish', '3', '--reference=r', '--override=activity_drop:walking', '--override=corrections=1'],
        ],
        [
            ['routes-publish', 'generation=3', 'reference=r'],
            ['routes:publish', '3', '--reference=r'],
        ],
        [
            ['routes-rollback', 'reference=r'],
            ['routes:rollback', '--reference=r'],
        ],
        [
            ['routes-resume', 'reference=r'],
            ['routes:resume', '--reference=r'],
        ],
        [
            ['routes-close', 'reference=r'],
            ['routes:close', '--reference=r'],
        ],
        [
            ['routes-reopen', 'reference=r'],
            ['routes:reopen', '--reference=r'],
        ],
        [
            ['routes-suspend', 'outing=u', 'reference=r'],
            ['routes:suspend', 'u', '--reference=r'],
        ],
        [
            ['routes-lift', 'outing=u', 'reference=r'],
            ['routes:lift', 'u', '--reference=r'],
        ],
        [
            ['routes-suspend', 'route=u', 'reference=r'],
            ['routes:suspend', '--route=u', '--reference=r'],
        ],
        [
            ['routes-lift', 'route=u', 'reference=r'],
            ['routes:lift', '--route=u', '--reference=r'],
        ],
        [
            ['routes-imports', 'state=off', 'reference=r'],
            ['routes:imports', 'off', '--reference=r'],
        ],
        [
            ['routes-follow', 'state=on', 'reference=r'],
            ['routes:follow', 'on', '--reference=r'],
        ],
    ]) {
        const run = make(dir, args);
        assert.equal(run.status, 0, run.output);
        assert.deepEqual(run.ran.argv, [...cargo, ...command], args.join(' '));
    }
});

test('what is given reaches the program as one literal argument, and only from the command line', () => {
    const dir = checkout();
    const marker = join(dir, 'expanded');
    for (const value of [
        '/tmp/a folder/national.zip',
        "/tmp/it's here.zip",
        `$(shell touch ${marker})`,
        `$(touch ${marker})`,
        `x'; touch ${marker}; '`,
        '$HOME/*.zip',
    ]) {
        assert.equal(make(dir, ['routes-check', 'file=' + value]).ran.argv.at(-1), '--file=' + value, value);
        assert.equal(make(dir, ['routes-close', 'reference=' + value]).ran.argv.at(-1), '--reference=' + value);
        assert.equal(make(dir, ['routes-suspend', 'outing=' + value]).ran.argv.at(-1), value);
        assert.equal(make(dir, ['routes-find', 'words=' + value]).ran.argv.at(-1), value);
        assert.equal(existsSync(marker), false, value);
    }

    // What the caller's environment has is no argument, and the one given does not reach the program's.
    const inherited = make(dir, ['routes-sync'], { file: '/tmp/inherited.zip', reference: 'inherited' });
    assert.deepEqual(inherited.ran.argv, [...cargo, 'routes:sync']);
    assert.equal(make(dir, ['routes-check', 'file=/tmp/given.zip']).ran.file, null);
    const unexported = readFileSync(join(root, 'Makefile'), 'utf8')
        .match(/^unexport .*$/m)[0]
        .split(' ');
    for (const name of [
        'file',
        'check',
        'reference',
        'generation',
        'reasons',
        'outing',
        'state',
        'words',
        'area',
        'dir',
    ]) {
        assert.ok(unexported.includes(name), name);
    }
});

test('the practice archives are written into the named directory alone, the same bytes every time', () => {
    const dir = checkout();
    copyFileSync(join(root, 'bin/routes-practice.sh'), join(dir, 'bin/routes-practice.sh'));
    chmodSync(join(dir, 'bin/routes-practice.sh'), 0o755);
    const listing = (folder) => readdirSync(folder, { recursive: true }).sort((a, b) => (a < b ? -1 : 1));
    const before = listing(dir);
    const out = mkdtempSync(join(tmpdir(), 'turlink-routes-practice-'));
    folders.push(out);
    const names = [
        'damaged.zip',
        'fewer-walks.zip',
        'first.zip',
        'renamed-again.zip',
        'renamed.zip',
        'renumbered.zip',
        'without-cycling.zip',
    ];

    // Neither the path's spaces and quotes nor what looks like a command is run.
    const marker = join(out, 'expanded');
    const [one, two] = ["a folder/it's here", `$(touch ${marker})`].map((name) => join(out, name));
    for (const folder of [one, two]) {
        const made = make(dir, ['routes-practice', 'dir=' + folder]);
        assert.equal(made.status, 0, made.output);
        assert.ok(made.output.includes(`seven made-up archives are in ${realpathSync(folder)}\n`), made.output);
        assert.deepEqual(listing(folder), names);
    }
    assert.equal(existsSync(marker), false);
    for (const name of names) assert.ok(readFileSync(join(one, name)).equals(readFileSync(join(two, name))), name);
    // Made again over what is there, and a link of that name is replaced, not written through.
    const other = join(out, 'not-mine');
    writeFileSync(other, 'kept');
    rmSync(join(one, 'first.zip'));
    symlinkSync(other, join(one, 'first.zip'));
    assert.equal(make(dir, ['routes-practice', 'dir=' + one]).status, 0);
    assert.equal(readFileSync(other, 'utf8'), 'kept');
    assert.ok(readFileSync(join(one, 'first.zip')).equals(readFileSync(join(two, 'first.zip'))));
    assert.deepEqual(listing(dir), before);

    // Without a directory, or with one only the environment names, nothing is written.
    for (const run of [
        make(dir, ['routes-practice']),
        make(dir, ['routes-practice'], { dir: join(out, 'inherited') }),
        make(dir, ['routes-practice', 'dir=']),
    ]) {
        assert.notEqual(run.status, 0, run.output);
        assert.match(run.output, /usage: bin\/routes-practice\.sh <directory>/);
    }
    assert.equal(existsSync(join(out, 'inherited')), false);
    assert.deepEqual(listing(dir), before);
});

test('an answer that asks for no repair is not a failure, and says what it means', () => {
    const dir = checkout();
    for (const [status, words] of [
        [0, null],
        [3, 'nothing new'],
        [4, 'held: a candidate waits'],
        [5, 'pinned: a rollback holds'],
        [6, 'closed: the catalogue is closed'],
        [7, 'off: imports are switched off'],
        [75, 'busy: another run has the lock'],
    ]) {
        const run = make(dir, ['routes-sync'], { STUB_STATUS: String(status) });
        assert.equal(run.status, 0, `${status}: ${run.output}`);
        if (words) assert.match(run.output, new RegExp(`routes: ${words}`));
    }
    for (const status of [1, 2, 8, 101]) {
        const run = make(dir, ['routes-sync'], { STUB_STATUS: String(status) });
        assert.notEqual(run.status, 0, String(status));
        assert.match(run.output, new RegExp(`Error ${status}\\b`));
    }
    // Anything else was asked to change something: what it did not do, it did not do, and says so in words too.
    for (const args of [
        ['routes-publish', 'generation=1', 'reference=r'],
        ['routes-close', 'reference=r'],
        ['routes-imports', 'state=off', 'reference=r'],
        ['routes-rollback', 'reference=r'],
    ]) {
        for (const [status, words] of [
            [4, 'held: a candidate waits'],
            [6, 'closed: the catalogue is closed'],
            [75, 'busy: another run has the lock'],
        ]) {
            const run = make(dir, args, { STUB_STATUS: String(status) });
            assert.notEqual(run.status, 0, `${args[0]} ${status}`);
            assert.match(run.output, new RegExp(`routes: ${words}`));
            assert.match(run.output, new RegExp(`Error ${status}\\b`));
        }
    }
});

test('it says first which database it reaches, without the account or the password', () => {
    const dir = checkout();
    const run = make(dir, ['routes-status']);
    assert.match(run.output, /routes: DEV checkout on \S+, APP_ENV local, database 127\.0\.0\.1:5440\/trails\n/);
    assert.doesNotMatch(run.output, /s3cret|someone/);
    // As the program reads it: the environment goes before the file.
    const other = make(dir, ['routes-status'], { DATABASE_URL: 'postgres://a:b@db.example:5432/other' });
    assert.match(other.output, /database db\.example:5432\/other\n/);
});

test('the production checkout runs the built program, and another kind of checkout runs nothing', () => {
    const env = ['APP_ENV=production', 'APP_URL=https://turlink.no', 'DATABASE_URL=postgres://t@127.0.0.1/turlink'];
    const live = checkout({ env, production: true });
    const run = make(live, ['routes-close', 'reference=r']);
    assert.equal(run.status, 0, run.output);
    assert.deepEqual(run.ran, { by: 'binary', argv: ['routes:close', '--reference=r'], file: null });
    assert.match(run.output, /routes: PROD checkout/);
    rmSync(join(live, 'target/release/turlink-web'));
    const unbuilt = make(live, ['routes-status']);
    assert.notEqual(unbuilt.status, 0);
    assert.match(unbuilt.output, /refusing: there is no built program/);
    assert.equal(unbuilt.ran, null);

    // A production .env where nothing says that this is the live checkout.
    const copied = make(checkout({ env }), ['routes-close', 'reference=r']);
    assert.notEqual(copied.status, 0);
    assert.match(copied.output, /refusing:/);
    assert.equal(copied.ran, null);
});

// What the runbook gives a person to recognise. Each is in the runbook and in what the program or the site says, so
// that neither changes without the other. `<…>` stands for what the program fills in.
test('the answers the runbook quotes are the ones that are given', () => {
    const read = (at) => readFileSync(join(root, at), 'utf8');
    const runbook = read('docs/route-catalogue.md').split('\n## Runbook\n')[1].replace(/\s+/g, ' ');
    // Rust joins a line that ends in a backslash to the next, without the next one's indentation.
    const written = [
        'src/console/route_catalogue.rs',
        'src/console/route_publication.rs',
        'src/support/route_catalogue/find.rs',
        'src/support/route_catalogue/questions.rs',
        'src/support/route_catalogue/status.rs',
        'bin/routes.sh',
        'lang/en.json',
    ]
        .map(read)
        .join('\n')
        .replace(/\\\n\s*/g, '');
    const said = [written.replace(/\{[^{}\n]*\}/g, '<>'), written.replace(/\{[^{}\n]*\}/g, '')];
    for (const quote of [
        'Rolled back, and pinned there.',
        'The pin is lifted.',
        'Outing <id> is suspended.',
        'Outing <id> is no longer suspended.',
        'Route <id> is suspended.',
        'Route <id> is no longer suspended.',
        'is already suspended. Nothing is recorded, and what it closes stays closed.',
        'It is not in what is shown: withdrawn.',
        'Not suspended, and over some of the same segments. Suspend each that is the same way:',
        'Still suspended, and over some of the same segments.',
        'The review holds.',
        'Stored version <n> of outing <id>.',
        'reviews published under sequence <n>',
        "What is published was made by other rules than this program's and is not shown: run routes:sync.",
        'The map has no paths of this version for what is published: run routes:tiles.',
        'not overridden <reason>',
        'is identity <identity>? shared segments ',
        'held back by a person',
        'correction of route <id>',
        'not synced',
        'needs somebody: nothing',
        'routes: nothing new',
        'Nothing found',
        'routes.state.unavailable',
        'The routes are not available right now.',
        'catalogue.follow.off',
    ]) {
        assert.ok(runbook.includes(quote), `not in the runbook: ${quote}`);
        const form = quote.replace(/<[^<>]*>/g, '<>');
        assert.ok(
            said.some((text) => text.includes(form)),
            `not said by the program: ${quote}`,
        );
    }
    // And the steps that the program sends a person to are there under that name.
    const headings = read('docs/route-catalogue.md').match(/^### \d+\. .+$/gm);
    const pointers = [...written.matchAll(/\\?"(\d+\. [A-Z][^"\\]+)\\?"/g)].map((found) => found[1]);
    assert.ok(pointers.length >= 3, pointers.join());
    for (const pointer of pointers) assert.ok(headings.includes(`### ${pointer}`), `no such step: ${pointer}`);
});
