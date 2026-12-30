/** Check the private reporting route before a new form can invite someone to post a real walk. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const folder = new URL('../.github/ISSUE_TEMPLATE/', import.meta.url);
const read = (name) => parse(readFileSync(new URL(name, folder), 'utf8'));
const security = 'https://github.com/ekstremedia/turlink/blob/main/SECURITY.md';

test('the chooser offers a private contact and directs public reports through the forms', () => {
    const config = read('config.yml');
    assert.equal(config.blank_issues_enabled, false);
    assert.ok(config.contact_links.some(({ url }) => url === security));
});

test('people can report a mobile bug here without access to a private app repository', () => {
    const { contact_links } = read('config.yml');
    for (const { url } of contact_links) assert.doesNotMatch(url, /ekstremedia\/turlink-(?:android|ios)\//);
    assert.match(read('bug.yml').description, /mobile apps/i);
});

test('every form explains privacy before asking for input', () => {
    const files = readdirSync(folder).filter((name) => name !== 'config.yml');
    for (const name of ['bug.yml', 'feature.yml', 'question.yml']) assert.ok(files.includes(name), name);
    for (const name of files) {
        const { body, labels } = read(name);
        assert.equal(body[0].type, 'markdown', name);
        assert.ok(body[0].attributes.value.includes(security), name);
        assert.match(body[0].attributes.value, /share links/i, name);
        assert.ok(labels.includes('needs-triage'), name);
        assert.ok(
            body.some((field) => field.validations?.required),
            name,
        );
    }
});

test('bug reports and ideas must name the platforms they are about', () => {
    for (const name of ['bug.yml', 'feature.yml']) {
        const choice = read(name).body.find(({ type }) => type === 'dropdown');
        assert.deepEqual(choice?.attributes.options, ['Website', 'API', 'Android', 'iPhone or iPad'], name);
        assert.equal(choice.attributes.multiple, true, name);
        assert.equal(choice.validations?.required, true, name);
    }
});
