/** The label that shows on GitHub's list which pull requests merge by themselves (auto-merge-label.yml). */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows/auto-merge-label.yml', 'utf8'));
const { label } = workflow.jobs;

test('it may label a pull request and do nothing else, and runs nothing of it', () => {
    assert.deepEqual(workflow.on, { pull_request_target: { types: ['auto_merge_enabled', 'auto_merge_disabled'] } });
    assert.deepEqual(workflow.permissions, {});
    assert.deepEqual(Object.keys(workflow.jobs), ['label']);
    assert.deepEqual(label.permissions, { 'pull-requests': 'write' });
    // No action, so no checkout. Nothing a contributor wrote reaches the shell: a number alone does.
    assert.equal(label.steps.length, 1);
    assert.equal(label.steps[0].uses, undefined);
    assert.deepEqual(label.steps[0].env, {
        GH_TOKEN: '${{ github.token }}',
        NUMBER: '${{ github.event.pull_request.number }}',
    });
    assert.doesNotMatch(label.steps[0].run, /\$\{\{/);
});

/** What the step writes to GitHub, with a `gh` that answers as told. */
function written(t, { on, labels = '', fails = false }) {
    const dir = mkdtempSync(join(tmpdir(), 'auto-merge-label-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const gh = `#!/bin/sh
case "$*" in
    "api repos/o/r/pulls/7 "*) ${fails ? 'exit 1' : `echo ${on}`} ;;
    "api repos/o/r/issues/7/labels?per_page=100 "*) printf '${labels}' ;;
    *) echo "$*" >> "${dir}/written" ;;
esac
`;
    writeFileSync(join(dir, 'gh'), gh);
    writeFileSync(join(dir, 'written'), '');
    chmodSync(join(dir, 'gh'), 0o755);
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', NUMBER: '7' };
    const { status } = spawnSync('bash', ['-e', '-c', label.steps[0].run], { env, encoding: 'utf8' });
    return [status, readFileSync(join(dir, 'written'), 'utf8').trim()];
}

test('the label follows what is so now, not which event came', (t) => {
    const add = 'api repos/o/r/issues/7/labels --silent -f labels[]=auto-merge';
    const remove = 'api repos/o/r/issues/7/labels/auto-merge --silent -X DELETE';
    assert.deepEqual(written(t, { on: true }), [0, add]);
    assert.deepEqual(written(t, { on: false, labels: 'bug\\nauto-merge\\n' }), [0, remove]);
    // Nothing to take away: GitHub would answer 404.
    assert.deepEqual(written(t, { on: false, labels: 'bug\\nno-auto-merge\\n' }), [0, '']);
    assert.deepEqual(written(t, { fails: true }), [1, '']);
});
