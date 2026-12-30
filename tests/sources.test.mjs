// The repository guide and the public guide share IDs, reading links and wording.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) => readFileSync(file, 'utf8');
const topics = JSON.parse(read('resources/sources.json'));

test('one permalink per topic and source, with reading links to providers or local pages', () => {
    const ids = new Set(['top']);
    for (const topic of topics) {
        assert.ok(topic.entries.length);
        for (const { id } of [topic, ...topic.entries]) {
            assert.match(id, /^[a-z][a-z0-9-]*$/);
            assert.ok(!ids.has(id), `duplicate #${id}`);
            ids.add(id);
        }
        for (const { id, links } of topic.entries) {
            assert.ok(links.length, id);
            for (const [label, href] of links) {
                assert.ok(label.startsWith('sources.'), label);
                if (['kart', 'rediger-kart', 'vilkar', 'personvern#satellite'].includes(href)) continue;
                assert.equal(new URL(href).protocol, 'https:', href);
            }
        }
    }
    const links = [...read('README.md').matchAll(/\(docs\/sources\.md#([^)]+)\)/g)];
    assert.ok(links.length);
    for (const [, id] of links) assert.ok(ids.has(id), id);
});

test('the checked-in guide reflects the English copy, links and direct dependencies', () => {
    const current = execFileSync(process.execPath, ['bin/sources.mjs'], { encoding: 'utf8' });
    assert.ok(read('docs/sources.md') === current, 'Run npm run sources and include docs/sources.md');
});
