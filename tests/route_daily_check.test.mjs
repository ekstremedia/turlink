// The daily check of the route catalogue (deployment/route-catalogue/daily-check.sh.example), which is off: run here
// against a stub of the program in a temporary folder. Nothing is fetched and no database is asked.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const root = join(import.meta.dirname, '..');
const script = join(root, 'deployment/route-catalogue/daily-check.sh.example');
const folders = [];
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })));

const ROUTE = '0b6f4f0e-1111-4222-8333-944455556666';

/** What `routes:sync` answers: its status, its standard output and its standard error. */
const answers = {
    published: [0, 'outcome: published\n  sequence     2\n  generation   1\n', ''],
    unpruned: [
        0,
        'outcome: published\n  sequence     2\n  generation   1\n',
        `routes:sync could not prune: database (53100) at route ${ROUTE}\n`,
    ],
    unchanged: [3, 'outcome: unchanged\n  what is shown stays as it is\n', ''],
    held: [
        4,
        `outcome: held\n  generation   2\n  held for     review_lost:${ROUTE}\n  held for     region_drop:6E66N\n` +
            `  held for     corrections=2\n  nothing public has changed; publish it with\n  route ${ROUTE}\n`,
        '',
    ],
    pinned: [5, 'outcome: pinned\n', ''],
    closed: [6, 'outcome: closed\n', ''],
    off: [7, 'outcome: off\n  imports are off\n', ''],
    refused: [1, 'outcome: refused\n  generation   3\n  refused for  family_missing:cycle\n', ''],
    busy: [75, 'outcome: busy\n', 'routes:sync busy: busy\n'],
    noRequest: [1, 'outcome: failed\n', 'routes:sync failed: request_failed\n'],
    cutShort: [1, 'outcome: failed\n', 'routes:sync failed: download_truncated\n'],
    serverDown: [1, 'outcome: failed\n', 'routes:sync failed: http_status (503)\n'],
    throttled: [1, 'outcome: failed\n', 'routes:sync failed: http_status (429)\n'],
    gone: [1, 'outcome: failed\n', 'routes:sync failed: http_status (404)\n'],
    database: [1, 'outcome: failed\n', 'routes:sync failed: database (08006) at feature 12\n'],
    crashed: [101, '', `thread panicked at ${ROUTE}, 59.9,10.7\n`],
};

/** A checkout with a stub for the program, which gives the next answer of `plan` at each call and records it. */
function scratch(plan) {
    const dir = mkdtempSync(join(tmpdir(), 'turlink-daily-check-'));
    folders.push(dir);
    for (const folder of ['checkout', 'tmp', 'answers']) mkdirSync(join(dir, folder));
    plan.forEach((name, index) => {
        const [status, out, err] = name === 'hangs' ? [0, '', ''] : answers[name];
        const at = join(dir, 'answers', String(index + 1));
        writeFileSync(`${at}.status`, String(status));
        writeFileSync(`${at}.out`, out);
        writeFileSync(`${at}.err`, err);
        if (name === 'hangs') writeFileSync(`${at}.hangs`, '');
    });
    const program = join(dir, 'turlink-web');
    writeFileSync(
        program,
        `#!/usr/bin/env bash
dir=${JSON.stringify(dir)}
printf '%s|%s\\n' "$PWD" "$*" >>"$dir/calls"
n=$(wc -l <"$dir/calls" | tr -d ' ')
[ -e "$dir/answers/$n.status" ] || n=${plan.length}
if [ -e "$dir/answers/$n.hangs" ]; then echo $$ >"$dir/pid"; exec sleep 60; fi
cat "$dir/answers/$n.out"
cat "$dir/answers/$n.err" >&2
exit "$(cat "$dir/answers/$n.status")"
`,
    );
    chmodSync(program, 0o755);

    return { dir, program };
}

function check({ dir, program }, env = {}, path = process.env.PATH) {
    const result = spawnSync('bash', [script], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
            PATH: path,
            TMPDIR: join(dir, 'tmp'),
            TURLINK_DIR: join(dir, 'checkout'),
            TURLINK_BIN: program,
            TURLINK_LOG_DIR: join(dir, 'log'),
            RETRY_DELAY: '0',
            MIN_FREE_MB: '1',
            ...env,
        },
    });
    const read = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '');

    return {
        status: result.status,
        stdout: result.stdout,
        stderr: result.stderr,
        calls: read('calls').split('\n').filter(Boolean),
        // Without the time and the seconds, which differ from run to run.
        log: read('log/routes-check.log')
            .split('\n')
            .filter(Boolean)
            .map((line) => line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ /, '').replace(/ seconds=\d+/, '')),
    };
}

test('it calls the locked sync once, in the checkout, and keeps its files to itself', () => {
    const at = scratch(['published']);
    const run = check(at);

    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.calls.length, 1);
    assert.match(run.calls[0], /checkout\|routes:sync --reference daily check \d{4}-\d\d-\d\d$/);
    assert.deepEqual(run.log, ['attempt=1 outcome=published status=0']);
    assert.equal(statSync(join(at.dir, 'log')).mode & 0o777, 0o700);
    assert.equal(statSync(join(at.dir, 'log/routes-check.log')).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(at.dir, 'tmp')), [], 'what the program said is not kept');
});

for (const [name, status, line] of [
    ['unchanged', 3, 'outcome=unchanged status=3'],
    ['held', 4, 'outcome=held status=4 holds=corrections,region_drop,review_lost'],
    ['pinned', 5, 'outcome=pinned status=5'],
    ['closed', 6, 'outcome=closed status=6'],
    ['off', 7, 'outcome=off status=7'],
    ['refused', 1, 'outcome=refused status=1 holds=family_missing'],
    ['gone', 1, 'outcome=failed status=1 reason=http_status'],
    ['database', 1, 'outcome=failed status=1 reason=database'],
    ['crashed', 101, 'outcome=failed status=101 reason=no_outcome'],
]) {
    test(`${name} is told apart, is not tried again and names no route or place`, () => {
        const run = check(scratch([name]));

        assert.equal(run.status, status, run.stderr);
        assert.equal(run.calls.length, 1);
        assert.deepEqual(run.log, [`attempt=1 ${line}`]);
        assert.doesNotMatch(run.log.join() + run.stdout + run.stderr, /[0-9a-f]{8}-|6E66N|59\.9|cycle/);
    });
}

test('a busy run and a file that did not come are tried again, and no more often than said', () => {
    for (const name of ['busy', 'noRequest', 'cutShort', 'serverDown', 'throttled']) {
        const run = check(scratch([name]));
        assert.equal(run.calls.length, 3, name);
        assert.equal(run.status, name === 'busy' ? 75 : 1, name);
        assert.equal(run.log.length, 3, name);
        assert.match(run.log[2], /^attempt=3 /, name);
    }

    const run = check(scratch(['busy', 'noRequest', 'published', 'published']), { ATTEMPTS: '5' });
    assert.equal(run.status, 0);
    assert.equal(run.calls.length, 3);
    assert.deepEqual(run.log, [
        'attempt=1 outcome=busy status=75 reason=busy',
        'attempt=2 outcome=failed status=1 reason=request_failed',
        'attempt=3 outcome=published status=0',
    ]);

    assert.equal(check(scratch(['busy']), { ATTEMPTS: '1' }).calls.length, 1);
});

test('a run over its time is stopped, is not tried again and says timeout', () => {
    const at = scratch(['hangs']);
    const run = check(at, { TIME_LIMIT: '1' });

    assert.equal(run.status, 124, run.stderr);
    assert.equal(run.calls.length, 1);
    assert.deepEqual(run.log, ['attempt=1 outcome=timeout status=124']);
    const pid = Number(readFileSync(join(at.dir, 'pid'), 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the program is gone');
});

test('a prune that failed is in the log by its code, beside what the run came to', () => {
    const run = check(scratch(['unpruned']));
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.log, ['attempt=1 outcome=published status=0 prune=database']);
});

test('nothing is run with too little room, as root, or with a setting that is wrong', () => {
    const full = check(scratch(['published']), { MIN_FREE_MB: '999999999' });
    assert.equal(full.status, 1);
    assert.deepEqual(full.calls, []);
    assert.deepEqual(full.log, ['attempt=1 outcome=failed status=1 reason=disk_limit']);

    // A disk that answers with no number has no room either.
    for (const answer of ['', 'Filesystem\\n', '-']) {
        const blind = scratch(['published']);
        mkdirSync(join(blind.dir, 'bin'));
        writeFileSync(join(blind.dir, 'bin/df'), `#!/bin/sh\nprintf 'head\\na b c ${answer}\\n'\n`);
        chmodSync(join(blind.dir, 'bin/df'), 0o755);
        const run = check(blind, {}, `${join(blind.dir, 'bin')}:${process.env.PATH}`);
        assert.equal(run.status, 1, JSON.stringify(answer));
        assert.deepEqual(run.calls, [], JSON.stringify(answer));
        assert.deepEqual(run.log, ['attempt=1 outcome=failed status=1 reason=disk_limit'], JSON.stringify(answer));
    }

    const at = scratch(['published']);
    mkdirSync(join(at.dir, 'bin'));
    writeFileSync(join(at.dir, 'bin/id'), '#!/bin/sh\necho 0\n');
    chmodSync(join(at.dir, 'bin/id'), 0o755);
    const root = check(at, {}, `${join(at.dir, 'bin')}:${process.env.PATH}`);
    assert.equal(root.status, 2);
    assert.match(root.stderr, /does not run as root/);
    assert.deepEqual(root.calls, []);

    for (const env of [
        { TURLINK_DIR: '' },
        { TURLINK_LOG_DIR: '' },
        { TURLINK_BIN: '/nowhere/turlink-web' },
        { ATTEMPTS: '0' },
        { ATTEMPTS: '6' },
        { TIME_LIMIT: 'soon' },
    ]) {
        const run = check(scratch(['published']), env);
        assert.equal(run.status, 2, JSON.stringify(env));
        assert.deepEqual(run.calls, [], JSON.stringify(env));
    }
});

test('a log over 1 MiB is put aside', () => {
    const at = scratch(['unchanged']);
    mkdirSync(join(at.dir, 'log'), { mode: 0o700 });
    writeFileSync(join(at.dir, 'log/routes-check.log'), 'x'.repeat(1048577), { mode: 0o644 });
    const run = check(at);

    assert.deepEqual(run.log, ['attempt=1 outcome=unchanged status=3']);
    assert.equal(statSync(join(at.dir, 'log/routes-check.log.1')).size, 1048577);
    assert.equal(statSync(join(at.dir, 'log/routes-check.log')).mode & 0o777, 0o600);
});

test('it is off: each file is an example by name, and nothing of the project runs or installs one', () => {
    const files = readdirSync(join(root, 'deployment/route-catalogue'));
    assert.equal(files.length, 3);
    for (const file of files) assert.match(file, /\.example$/);
    for (const file of ['Makefile', 'bin/deploy.sh', 'bin/routes.sh', 'package.json']) {
        assert.doesNotMatch(readFileSync(join(root, file), 'utf8'), /daily-check|turlink-routes-check/, file);
    }
});
