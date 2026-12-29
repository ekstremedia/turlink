/** `make worktree-remove` (`bin/worktree.sh`): what it takes and what it never does, in a scratch repository. */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
    dbUrl,
    install,
    listen,
    processes,
    roles,
    running,
    scratch,
    setting,
    until,
    write,
} from './support/worktree-scratch.mjs';

test('make worktree-remove refuses while anything would be lost, or when the answer is not yes', async (t) => {
    const { root, main, tool, git, make, ok, read, databases, site } = await scratch(t);
    const directory = site('trial');
    const before = { processes: running(directory), databases: databases() };
    const untouched = (step) => {
        assert.ok(existsSync(join(directory, '.env')), step);
        assert.deepEqual(running(directory), before.processes, step);
        assert.deepEqual(databases(), before.databases, step);
        assert.doesNotMatch(read('psql.log'), /DROP/, step);
    };
    const refuses = (message, input = 'y\n', name = 'trial') => {
        const run = make(tool, 'worktree-remove', { args: [`name=${name}`], input });
        assert.notEqual(run.status, 0, String(message));
        assert.match(run.stderr, message);
        untouched(String(message));
        return run;
    };

    for (const answer of ['n\n', '\n', 'Y es\n', '']) refuses(/nothing was removed/, answer);
    refuses(/there is no worktree/, 'y\n', 'nothing');
    refuses(/is not the name of a worktree/, 'y\n', '../turlink-web');

    writeFileSync(join(directory, 'new.txt'), 'x');
    refuses(/uncommitted changes/);
    rmSync(join(directory, 'new.txt'));
    writeFileSync(join(directory, 'package-lock.json'), '{ }\n');
    refuses(/uncommitted changes/);
    git(directory, 'commit', '-q', '-am', 'Change');
    refuses(/1 commit\(s\) .* are not pushed/);
    git(directory, 'push', '-q', 'origin', 'feat/trial');

    git(main, 'worktree', 'lock', directory);
    refuses(/is locked/);
    git(main, 'worktree', 'unlock', directory);

    git(main, 'worktree', 'add', '-q', '-b', 'feat/inner', join(directory, 'target/inner'));
    refuses(/another worktree is inside/);
    git(main, 'worktree', 'remove', '--force', join(directory, 'target/inner'));

    writeFileSync(join(root, 'postgres.down'), '');
    refuses(/Postgres .* does not answer/);
    rmSync(join(root, 'postgres.down'));

    // Something that is not the script's holds the port: the site stops, and nothing is dropped or removed.
    ok(tool, 'site-stop', { args: ['name=trial'] });
    const other = await listen(Number(setting(directory, 'SERVER_PORT')));
    t.after(() => other.close());
    before.processes = {};
    refuses(/something else still listens/);
});

test('work made while the question waits is seen, and nothing is removed', async (t) => {
    const { tool, start, read, databases, site } = await scratch(t);
    const directory = site('trial');
    const before = { processes: running(directory), databases: databases() };
    const removal = start(tool, 'worktree-remove', { args: ['name=trial'] });
    await until(() => removal.output().includes('Remove all this?'));
    writeFileSync(join(directory, 'new.txt'), 'x');
    removal.child.stdin.end('y\n');
    assert.notEqual(await removal.status, 0);
    assert.match(removal.output(), /uncommitted changes/);
    assert.deepEqual(running(directory), before.processes);
    assert.deepEqual(databases(), before.databases);
    assert.doesNotMatch(read('psql.log'), /DROP/);
});

test('a database that another checkout takes while the question waits is kept', async (t) => {
    const { main, tool, start, databases, site } = await scratch(t);
    const directory = site('trial');
    const removal = start(tool, 'worktree-remove', { args: ['name=trial'] });
    await until(() => removal.output().includes('Remove all this?'));
    writeFileSync(join(main, '.env'), `DATABASE_URL=${dbUrl('turlink_wtrial')}\n`);
    removal.child.stdin.end('y\n');
    assert.equal(await removal.status, 0, removal.output());
    assert.match(removal.output(), /kept turlink_wtrial: another checkout's \.env holds it now/);
    assert.deepEqual(databases(), ['postgres', 'turlink', 'turlink_1', 'turlink_wtrial']);
    assert.equal(existsSync(directory), false);
});

test('a removal that a drop stops halfway keeps the directory, and the next run finishes it', async (t) => {
    const { root, tool, make, ok, databases, site } = await scratch(t);
    const directory = site('trial');
    writeFileSync(join(root, 'drop.fails'), 'turlink_wtrial_test');
    const run = make(tool, 'worktree-remove', { args: ['name=trial'], input: 'y\n' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /could not drop turlink_wtrial_test; .* run make worktree-remove again/);
    assert.ok(existsSync(join(directory, '.env')));
    assert.deepEqual(databases(), ['postgres', 'turlink', 'turlink_1', 'turlink_wtrial_test']);
    ok(tool, 'worktree-remove', { args: ['name=trial'], input: 'y\n' });
    assert.equal(existsSync(directory), false);
    assert.deepEqual(databases(), ['postgres', 'turlink', 'turlink_1']);
});

test('a directory that git can delete only part of is said to be left', async (t) => {
    const { tool, make, databases, site } = await scratch(t);
    const directory = site('trial');
    // Ignored, so nothing to lose, and git cannot delete what is in it.
    const stuck = join(directory, 'target/stuck');
    write(join(stuck, 'file'), 'x');
    chmodSync(stuck, 0o500);
    // Writable again before the scratch directory is removed, whatever the assertions say.
    try {
        const run = make(tool, 'worktree-remove', { args: ['name=trial'], input: 'y\n' });
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /git removed only part of .*databases dropped.*delete what is left of it by hand/);
        assert.ok(existsSync(join(stuck, 'file')));
        assert.deepEqual(databases(), ['postgres', 'turlink', 'turlink_1']);
        assert.deepEqual(running(directory), {});
    } finally {
        chmodSync(stuck, 0o700);
    }
});

test('a numbered copy that another checkout names, however its line is written, is not dropped', async (t) => {
    const { root, main, tool, make, databases, site } = await scratch(t);
    site('trial');
    const name = 'turlink_wtrial_2';
    writeFileSync(join(root, 'databases'), [...databases(), name, ''].join('\n'));
    for (const [file, line] of [
        ['.env', `DATABASE_URL=${dbUrl(name)}`],
        ['.env', `DATABASE_URL=${dbUrl(name)}?sslmode=disable`],
        ['.env', `DATABASE_URL=postgres://turlink:secret@[::1]:5440/${name}`],
        ['.env', `DATABASE_URL=postgresql://other@db.internal/${name}`],
        ['.env', `export DATABASE_URL="${dbUrl(name)}"`],
        ['.env', `DATABASE_URL = '${dbUrl(name)}'`],
        ['.env.testing', `DATABASE_URL=${dbUrl(name)}?sslmode=disable`],
    ]) {
        for (const other of ['.env', '.env.testing']) rmSync(join(main, other), { force: true });
        writeFileSync(join(main, file), `${line}\n`);
        const run = make(tool, 'worktree-remove', { args: ['name=trial'], input: 'n\n' });
        assert.match(run.stdout, /database {3}turlink_wtrial\n/, line);
        assert.doesNotMatch(run.stdout, new RegExp(`database   ${name}\n`), line);
    }
});

test("make worktree-remove takes the processes, the databases, the tests' copies and the directory", async (t) => {
    const { root, main, tool, git, ok, read, databases, site } = await scratch(t);
    const worktrees = git(main, 'worktree', 'list');
    const kept = site('other');
    const others = running(kept);
    const directory = site('trial');
    const foreign = [
        'turlink_wtrialx',
        'turlink_wtrial_more',
        'turlink_wtrial_1x',
        'turlink_wtrial_unit',
        'turlink_wtrial_unit_more_1',
        'turlink_browser_8149_1',
        'turlink_wother_1',
    ];
    const copies = [
        'turlink_wtrial_1',
        'turlink_wtrial_test_1',
        'turlink_wtrial_test_12',
        // The unit tests' own, and the copies of a numbered copy: a removed worktree left fifteen of them.
        'turlink_wtrial_test_unit_3',
        'turlink_wtrial_test_1_7',
        'turlink_wtrial_test_1_unit_2',
    ];
    writeFileSync(join(root, 'databases'), [...databases(), ...foreign, ...copies, ''].join('\n'));
    const doomed = ['turlink_wtrial', 'turlink_wtrial_test', ...copies];
    const expected = databases().filter((name) => !doomed.includes(name));

    // A list of databases in the caller's shell is not the server's.
    const run = ok(tool, 'worktree-remove', {
        args: ['name=trial'],
        input: 'y\n',
        extra: { databases: 'turlink_wtrial_9' },
    });
    assert.doesNotMatch(run.stdout, /turlink_wtrial_9/);
    for (const name of doomed) assert.match(run.stdout, new RegExp(`database   ${name}\n`));
    for (const role of roles) assert.match(run.stdout, new RegExp(`process    ${role} `));
    assert.match(run.stdout, /The branch feat\/trial stays\./);

    assert.equal(existsSync(directory), false);
    assert.deepEqual(databases(), expected);
    assert.equal(read('psql.log').match(/DROP DATABASE/g).length, doomed.length);
    assert.deepEqual(processes(directory + '/'), []);
    assert.deepEqual(running(kept), others);
    assert.equal(git(main, 'branch', '--list', 'feat/trial'), 'feat/trial');

    // The branch is used again, and the same names are free.
    site('trial');
    ok(tool, 'worktree-remove', { args: ['name=trial'], input: 'yes\n' });
    ok(tool, 'worktree-remove', { args: ['name=other'], input: 'y\n' });
    assert.equal(git(main, 'worktree', 'list'), worktrees);
});

test('make worktree-remove works from inside the worktree it removes', async (t) => {
    const { root, git, ok, site, databases } = await scratch(t);
    const directory = site('trial');
    // Committed and pushed, as a branch that has the script.
    install(root, directory);
    git(directory, 'add', '.');
    git(directory, 'commit', '-q', '-m', 'The script');
    git(directory, 'push', '-q', 'origin', 'feat/trial');
    ok(directory, 'worktree-remove', { input: 'y\n' });
    assert.equal(existsSync(directory), false);
    assert.deepEqual(databases(), ['postgres', 'turlink', 'turlink_1']);
});

test('a database that is not a name of the script, or is another checkout’s, is never dropped', async (t) => {
    const { root, tool, make, ok, read, databases, site } = await scratch(t);
    const neighbour = site('neighbour');
    const directory = site('trial');
    ok(tool, 'site-stop', { args: ['name=trial'] });
    writeFileSync(join(root, 'databases'), [...databases(), 'turlink_test', ''].join('\n'));
    const before = databases();
    const edits = [
        [dbUrl('turlink'), dbUrl('turlink_test'), /kept {7}the database \.env names: not a turlink_w… one on/],
        [dbUrl('turlink_wneighbour'), dbUrl('turlink_1'), /turlink_wneighbour: another checkout's \.env holds it too/],
    ];
    // Declined after reading the list, then accepted: the last round removes the directory.
    for (const [index, [url, testing, message]] of edits.entries()) {
        writeFileSync(join(directory, '.env'), `DATABASE_URL=${url}\nSERVER_PORT=1\n`);
        writeFileSync(join(directory, '.env.testing'), `DATABASE_URL=${testing}\n`);
        const last = index === edits.length - 1;
        const run = make(tool, 'worktree-remove', { args: ['name=trial'], input: last ? 'y\n' : 'n\n' });
        assert.equal(run.status === 0, last, run.stderr);
        assert.match(run.stdout, message);
        assert.doesNotMatch(run.stdout, /database   /);
    }
    assert.equal(existsSync(directory), false);
    assert.deepEqual(databases(), before);
    assert.doesNotMatch(read('psql.log'), /DROP/);
    assert.equal(Object.keys(running(neighbour)).length, 4);
});
