// A coding agent is stopped when it starts a whole test suite, and nobody else is (bin/agent/whole-suite.sh).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isFocused, MOST_FILES } from '../bin/agent/focus.ts';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const AGENTS = ['CLAUDECODE', 'CODEX_THREAD_ID', 'ANTIGRAVITY_AGENT'];
/** As nobody in particular, whoever runs this test. */
const person = { ...process.env };
for (const name of [...AGENTS, 'GITHUB_ACTIONS', 'TURLINK_FULL_SUITE']) delete person[name];
const run = (command, args, env = {}) =>
    spawnSync(command, args, { cwd, env: { ...person, ...env }, encoding: 'utf8', timeout: 60_000 });
const asks = (env) => run('sh', ['bin/agent/whole-suite.sh', 'npm test'], env);

test('Claude Code, Codex and Antigravity are stopped, and told what to run', () => {
    for (const agent of AGENTS) {
        const { status, stderr } = asks({ [agent]: '1' });
        assert.equal(status, 1, agent);
        assert.match(stderr, /Stopped: npm test .*\n[^]*cargo test --test[^]*TURLINK_FULL_SUITE=1/);
        // Each kind of test has its example, or the agent that was stopped has nothing to run instead.
        for (const example of [
            'cargo test --test ',
            'node --test tests/',
            'npx vp test run tests/',
            'npx playwright test tests/',
        ])
            assert.ok(stderr.includes(`\n  ${example}`), example);
    }
});

test('a person, GitHub and an agent that was asked for everything are not', () => {
    for (const env of [
        {},
        { CLAUDECODE: '1', GITHUB_ACTIONS: 'true' },
        { CODEX_THREAD_ID: 'x', TURLINK_FULL_SUITE: '1' },
    ]) {
        const { status, stderr } = asks(env);
        assert.deepEqual([status, stderr], [0, '']);
    }
});

test('a run is focused when it names files or tests, and not when that is all of them', () => {
    const files = (count) => Array.from({ length: count }, (_, at) => `tests/unit/${at}.test.ts`);
    for (const args of [
        ['tests/unit/zones.test.ts'],
        ['tests/browser/record.spec.ts:12', '--reporter=line'],
        ['--project=app', '--grep', '@slow-3d'],
        ['-t', 'a zone'],
        ['--testNamePattern=a zone'],
        ['--list'],
        ['tests/browser/big.spec.ts', '--project=big', '--no-deps'],
        files(MOST_FILES),
    ])
        assert.ok(isFocused(args), args.join(' '));
    for (const args of [
        [],
        ['--coverage'],
        ['--reporter', 'line'],
        ['--project=app'],
        ['tests/components'],
        // Playwright runs the whole of `app` before these.
        ['tests/browser/big.spec.ts'],
        ['tests/browser/speed.spec.ts', '--project=speed'],
        files(MOST_FILES + 1),
    ])
        assert.ok(!isFocused(args), args.join(' '));
});

test('a retry needs a selection even in a fresh checkout with no last-run file', () => {
    assert.ok(!isFocused(['--last-failed']));
    assert.ok(!isFocused(['--project=app', '--last-failed']));
    assert.ok(!isFocused(['--last-failed', '--last-failed-file', 'previous.test.json']));
    assert.ok(isFocused(['tests/browser/record.spec.ts', '--last-failed']));
    assert.ok(isFocused(['--last-failed', '--list']));
});

test('a title can select a timing project and pull in the entire app', () => {
    for (const project of [['--project', 'speed'], ['--project=big'], ['--project', 'app', 'speed'], []]) {
        const args = [...project, '--grep', 'usable preview'];
        assert.ok(!isFocused(args), args.join(' '));
        assert.ok(isFocused([...args, '--no-deps']), args.join(' '));
    }
    assert.ok(isFocused(['--project', 'app', '-g', 'a walk']));
    assert.ok(!isFocused(['--project=speed', '--grep=usable preview']));
    assert.ok(!isFocused(['--grep', 'speed.spec.ts']));
    assert.ok(isFocused(['--grep', '@slow-3d']));
    assert.ok(isFocused(['--project=speed', '--no-deps']));
});

test('the WebKit check suggested by check_plan runs on its own', () => {
    assert.ok(isFocused(['--project=webkit']));
    assert.ok(isFocused(['--project', 'webkit']));
    assert.ok(!isFocused(['--project=webkit', '--project=app']));
    assert.ok(!isFocused(['--project', 'webkit', 'app']));
});

test('every command that starts a suite asks first', () => {
    const agent = { CODEX_THREAD_ID: 'x' };
    for (const [command, ...args] of [
        ['npm', 'test'],
        ['npx', 'vp', 'test', 'run'],
        ['npx', 'playwright', 'test'],
        ['bash', 'bin/rust-tests.sh', '--no-fail-fast'],
    ]) {
        const { status, stderr } = run(command, args, agent);
        assert.notEqual(status, 0, [command, ...args].join(' '));
        assert.match(stderr, /Stopped: /, [command, ...args].join(' '));
    }
    // Not run here: a stop that failed would start everything.
    const makefile = readFileSync(new URL('../Makefile', import.meta.url), 'utf8');
    for (const target of ['verify', 'test'])
        assert.match(
            makefile,
            new RegExp(`^${target}:[^\\n]*\\n\\t@bin/agent/whole-suite\\.sh 'make ${target}'\\n`, 'm'),
        );
});

test('no guide tells an agent to run what is stopped', () => {
    const guides = run('git', ['ls-files', '*.md', ':!CHANGELOG.md']).stdout.trim().split('\n');
    const command = /(?:npm run test:(?:components|browser) --|npx vp test|npx playwright test) ([^`#\n]+)/g;
    const found = guides.flatMap((guide) =>
        [...readFileSync(`${cwd}/${guide}`, 'utf8').matchAll(command)].map(([, args]) => [guide, args.trim()]),
    );
    assert.ok(found.length > 10, 'the commands of the guides are found');
    for (const [guide, args] of found)
        // The coverage of everything is for a person who asks for it.
        assert.ok(args === '--coverage' || isFocused(args.split(/\s+/)), `${guide}: ${args}`);
});

test('a focused run goes through', () => {
    const agent = { CLAUDECODE: '1' };
    const list = run('npx', ['playwright', 'test', 'tests/browser/tidy.spec.ts', '--list'], agent);
    assert.match(list.stdout, /in 1 file/, list.stderr);
    const unit = run('npx', ['vp', 'test', 'run', 'tests/unit/zones.test.ts'], agent);
    assert.equal(unit.status, 0, unit.stderr);
    assert.doesNotMatch(unit.stderr, /Stopped/);
});
