/** The contributor check must work on forks, without any secrets or a write token. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { checkDescription, hasNewEntry, needsApproval } from '../bin/check-pr.mjs';

const template = readFileSync('.github/pull_request_template.md', 'utf8');
const filled = template
    .replace('## What and why', '## What and why\nExplain how to run tests locally.')
    .replace('## How I checked it', '## How I checked it\nRan the commands in a clean worktree.')
    .replace('## Visual review', '## Visual review\nN/A — documentation only.')
    .replace('## Review and risks', '## Review and risks\nA second reader checked the setup. No known risks.')
    .replaceAll('[ ]', '[x]');

test('the untouched template fails and the completed template works with GitHub line endings', () => {
    assert.ok(checkDescription(template).length >= 4);
    assert.deepEqual(checkDescription(filled.replaceAll('\n', '\r\n')), []);
});

test('missing answers, comments, placeholders and unchecked confirmations cannot pass', () => {
    for (const bad of [
        filled.replace('## What and why', '## Other'),
        filled.replace('Ran the commands in a clean worktree.', '<!-- I will test it -->'),
        filled.replace('N/A — documentation only.', 'N/A'),
        filled.replace('A second reader checked the setup. No known risks.', 'TODO'),
        filled.replace('[x]', '[ ]'),
        filled.split('## Checklist')[0],
    ])
        assert.ok(checkDescription(bad).length);
});

test('the changelog needs a new bullet in Unreleased, not a moved line or a change to an old release', () => {
    const before = '# Changelog\n\n## Unreleased\n\n- First\n- Second\n\n## Previous\n- Old';
    assert.ok(hasNewEntry(before, before.replace('- First', '- New fix\n- First')));
    assert.ok(!hasNewEntry(before, before));
    assert.ok(!hasNewEntry(before, before.replace('- First', '- First.')));
    assert.ok(!hasNewEntry(before, before.replace('- First', '- First\n- First')));
    assert.ok(hasNewEntry(before, before.replace('- First', '- First\n  with a new detail\n- First')));
    assert.ok(!hasNewEntry(before, before.replace('- Old', '- Different')));
    assert.ok(!hasNewEntry(before, before.replace('- First\n- Second', '- Second\n- First')));
    assert.ok(!hasNewEntry(before, before.replace('- First', '-    ')));
});

const owner = { id: 1 };
const outsider = { id: 2 };
const pull = { user: outsider, base: { repo: { owner, id: 3 } }, head: { sha: 'latest', repo: { id: 4 } } };
const approve = { user: owner, state: 'APPROVED', commit_id: 'latest' };

test('only the owner opening a branch in this repository can proceed without their own approval', () => {
    assert.ok(needsApproval(pull, []));
    assert.ok(needsApproval({ ...pull, user: owner }, []));
    const local = { ...pull, head: { ...pull.head, repo: pull.base.repo } };
    assert.ok(needsApproval(local, []));
    assert.ok(!needsApproval({ ...local, user: owner }, []));
});

test('a new push, dismissal or request for changes requires fresh maintainer approval', () => {
    assert.ok(needsApproval(pull, [{ ...approve, user: outsider }]));
    assert.ok(needsApproval(pull, [{ ...approve, commit_id: 'previous' }]));
    assert.ok(needsApproval(pull, [{ ...approve, state: 'DISMISSED' }]));
    assert.ok(needsApproval(pull, [approve, { ...approve, state: 'CHANGES_REQUESTED' }]));
    assert.ok(!needsApproval(pull, [approve, { ...approve, state: 'COMMENTED' }]));
});

test('editing the body or review reruns only the read-only contribution check', () => {
    const workflow = parse(readFileSync('.github/workflows/pr-quality.yml', 'utf8'));
    assert.deepEqual(workflow.permissions, { contents: 'read', 'pull-requests': 'read' });
    assert.deepEqual(workflow.on, {
        pull_request: { types: ['opened', 'edited', 'synchronize', 'reopened', 'ready_for_review'] },
        pull_request_review: { types: ['submitted', 'dismissed', 'edited'] },
    });
    const job = workflow.jobs.contribution;
    assert.equal(job.name, 'Contribution');
    assert.equal(job.if, undefined);
    const checkout = job.steps.find((step) => step.uses?.startsWith('actions/checkout@'));
    assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(checkout.with['fetch-depth'], 2);
    for (const step of job.steps) assert.doesNotMatch(step.run ?? '', /\$\{\{/);
    const run = job.steps.at(-1).run;
    assert.match(run, /git show HEAD\^1:bin\/check-pr\.mjs/);
    assert.match(run, /node "\$checker" --github/);
});

test('the CLI checks the working tree locally and both parents of the test merge on Actions', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'contribution-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const write = (name, text) => writeFileSync(join(cwd, name), text);
    const git = (...args) =>
        execFileSync(
            'git',
            ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
            { cwd, encoding: 'utf8' },
        ).trim();
    const run = (...args) =>
        spawnSync(process.execPath, [resolve('bin/check-pr.mjs'), ...args], {
            cwd,
            encoding: 'utf8',
            env: { ...process.env, RUNNER_TEMP: cwd, OUTSIDE: 'true' },
        });
    git('init', '-q', '-b', 'main');
    mkdirSync(join(cwd, '.github'));
    copyFileSync('.github/pull_request_template.md', join(cwd, '.github/pull_request_template.md'));
    write('CHANGELOG.md', '## Unreleased\n');
    git('add', '.');
    git('commit', '-qm', 'Base');
    git('switch', '-qc', 'topic');
    write('pr.md', filled);
    assert.match(run('pr.md', 'main').stderr, /CHANGELOG/);
    write('CHANGELOG.md', '## Unreleased\n- A new feature\n');
    assert.equal(run('pr.md', 'main').status, 0);
    git('commit', '-qam', 'Add a feature');
    const sha = git('rev-parse', 'HEAD');
    git('switch', '-q', 'main');
    git('merge', '--no-ff', '-qm', 'Test merge', 'topic');
    write('pull.json', JSON.stringify({ ...pull, body: filled, head: { ...pull.head, sha } }));
    write('reviews.json', JSON.stringify([[approve]]));
    assert.match(run('--github').stderr, /approve/);
    write('reviews.json', JSON.stringify([[approve], [{ ...approve, commit_id: sha }]]));
    assert.equal(run('--github').status, 0);
    write('pull.json', JSON.stringify({ ...pull, body: filled }));
    assert.match(run('--github').stderr, /branch changed/);
});
