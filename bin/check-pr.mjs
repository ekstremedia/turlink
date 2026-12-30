/** Check the contribution locally or against the current pull request on GitHub. No dependencies or credentials. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const read = (path) => readFileSync(path, 'utf8');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trimEnd();

/** Derive the required headings and confirmations from the repository template. */
export function checkDescription(body) {
    const template = read('.github/pull_request_template.md');
    const text = (body ?? '').replaceAll('\r', '').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    const errors = [];
    const sections = new Map();
    for (const section of text.split(/^## +/m).slice(1)) {
        const [title, ...lines] = section.split('\n');
        sections.set(title.trim(), lines.join('\n').trim());
    }
    for (const [, name] of template.matchAll(/^## (.+)$/gm)) {
        const answer = sections.get(name);
        if (!answer || /^(?:n\/?a|none|todo|tbd|not applicable|[-.]+)[.!]?$/i.test(answer)) {
            errors.push(`Fill in “${name}”. Explain anything that does not apply.`);
        }
    }
    const checks = sections.get('Checklist') ?? '';
    for (const [, item] of template.matchAll(/^- \[ \] (.+)$/gm)) {
        if (!checks.split('\n').some((line) => line.replace(/^- \[X\] /, '- [x] ').trim() === '- [x] ' + item)) {
            errors.push(`Confirm in the checklist: ${item}`);
        }
    }
    return errors;
}

function entries(changelog) {
    const section = changelog.split(/^## /m).find((part) => part.startsWith('Unreleased\n'));
    return (section ?? '')
        .split('\n')
        .filter((line) => /^- +\S/.test(line))
        .map((line) => line.trimEnd());
}

/** Look only at developer notes. Published release notes are a separate list. */
export function hasNewEntry(before, after) {
    const previous = new Set(entries(before));
    return entries(after).some((line) => !previous.has(line));
}

/** GitHub returns reviews oldest first. A comment alone does not change the last decision. */
export function needsApproval(pull, reviews) {
    const { id: owner } = pull.base.repo.owner;
    if (pull.user.id === owner && pull.head.repo?.id === pull.base.repo.id) return false;
    const decision = reviews.findLast((review) => review.user?.id === owner && review.state !== 'COMMENTED');
    return decision?.state !== 'APPROVED' || decision.commit_id !== pull.head.sha;
}

function check(file) {
    const hosted = file === '--github';
    const metadata = (name) => JSON.parse(read(process.env.RUNNER_TEMP + '/' + name + '.json'));
    const pull = hosted ? metadata('pull') : null;
    const errors = checkDescription(hosted ? pull.body : read(file));
    // Actions checks out GitHub's test merge. Its first parent is the base and its second is the submitted revision.
    const base = hosted ? 'HEAD^1' : git('merge-base', 'HEAD', process.argv[3] ?? 'origin/main');
    if (!hasNewEntry(git('show', base + ':CHANGELOG.md'), read('CHANGELOG.md'))) {
        errors.push('Add a bullet under ## Unreleased in CHANGELOG.md.');
    }
    if (hosted && git('rev-parse', 'HEAD^2') !== pull.head.sha) {
        errors.push('The branch changed. Check the run on the latest commit.');
    } else if (hosted && needsApproval(pull, metadata('reviews').flat())) {
        errors.push('Waiting for the repository owner to approve the latest commit on GitHub.');
    }
    return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const errors = check(process.argv[2]);
    for (const error of errors) console.error(error);
    if (errors.length) process.exitCode = 1;
}
