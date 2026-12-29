/** Only explicitly reviewed keys can enter the public history. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { publish } from '../bin/publish-changelog.mjs';

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));

test('public records name a shipped channel and version with short translated bullets', () => {
    const { web, published } = read('resources/changelog.json');
    const tags = new Set();
    for (const { channel, date, version, notes } of published) {
        assert.ok(['web', 'google-play', 'app-store'].includes(channel));
        assert.equal(new Date(date).toISOString().slice(0, 10), date);
        if (channel === 'web') {
            assert.match(version, /^v\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/);
            assert.equal(version.slice(1, 11).replaceAll('.', '-'), date);
        } else assert.match(version, /^\d+\.\d+(?:\.\d+)?$/);
        assert.ok(notes.length);
        assert.ok(!tags.has(channel + version));
        tags.add(channel + version);
    }
    const keys = [...web, ...published.flatMap(({ notes }) => notes)];
    assert.equal(new Set(keys).size, keys.length);
    for (const language of ['nb', 'nn', 'en', 'es']) {
        const messages = read(`lang/${language}.json`);
        for (const key of keys) {
            assert.match(key, /^changelog\.note\.[a-z0-9_]+$/);
            assert.ok(messages[key]?.trim() && messages[key].length <= 180, key);
            assert.doesNotMatch(messages[key], /https?:|[<>\n]|#\d+|@/);
        }
    }
});

test('only the first successful tag claims each web note, including after retries', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'changelog-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'tags');
    const source = join(dir, 'notes');
    const first = 'changelog.note.first';
    const second = 'changelog.note.second';
    writeFileSync(source, JSON.stringify({ web: [first], published: [] }));
    for (const tag of ['v0.1.0-18', 'v2026.02.29', 'v2026.12.30-beta']) {
        assert.throws(() => publish(tag, file, source));
    }
    publish('v2026.12.29', file, source);
    publish('v2026.12.29', file, source);
    writeFileSync(source, JSON.stringify({ web: [first, second] }));
    publish('v2026.12.29.2', file, source);
    assert.deepEqual(read(file), { [first]: 'v2026.12.29', [second]: 'v2026.12.29.2' });
    writeFileSync(file, '[]');
    assert.throws(() => publish('v2026.12.30', file, source));
    assert.deepEqual(read(file), []);
});

test('the deployment log lists only the bullets published by this run', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'release-notes-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    for (const dir of ['resources', 'storage/app', 'lang']) mkdirSync(join(cwd, dir), { recursive: true });
    const key = 'changelog.note.first';
    writeFileSync(join(cwd, 'resources/changelog.json'), JSON.stringify({ web: [key], published: [] }));
    writeFileSync(join(cwd, 'lang/nb.json'), JSON.stringify({ [key]: 'Se turene dine.', other: 'Internal' }));
    const run = () =>
        execFileSync(process.execPath, [join(process.cwd(), 'bin/publish-changelog.mjs'), 'v2026.12.29'], {
            cwd,
            encoding: 'utf8',
        });
    assert.equal(run(), '- Se turene dine.\n');
    assert.equal(run(), '');
});
