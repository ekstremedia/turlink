/**
 * The production stylesheet must depend only on UI source files.
 *
 * Tailwind generates a rule for every class-like token it finds in the files it scans. With
 * automatic detection that includes plans, docs and agent skills, so a word such as `bg-blue-500` in
 * Markdown grew the built CSS. These tests run the same compile-and-scan steps as
 * `@tailwindcss/vite` over the real `resources/css/app.css`, so they fail when a class that only
 * appears outside `resources/js` and `resources/views` can reach the stylesheet.
 */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compile } from '@tailwindcss/node';
import { Scanner } from '@tailwindcss/oxide';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const appCss = join(root, 'resources/css/app.css');

/** Compile `css` at `base`, scan the sources it declares, and return the scanned files and built CSS. */
async function build(css, base, projectRoot, extra = []) {
    const compiler = await compile(css, { base, onDependency: () => {} });
    // Mirrors @tailwindcss/vite: `source(none)` means no automatic root, only the `@source` entries.
    const sources = (
        compiler.root === 'none'
            ? []
            : compiler.root === null
              ? [{ base: projectRoot, pattern: '**/*', negated: false }]
              : [{ ...compiler.root, negated: false }]
    ).concat(compiler.sources);
    const scanner = new Scanner({ sources });
    const candidates = scanner.scan();
    return { files: scanner.files, css: compiler.build([...candidates, ...extra]) };
}

test('class discovery reads only resources/js and resources/views', async () => {
    const { files } = await build(readFileSync(appCss, 'utf8'), join(root, 'resources/css'), root);
    const scanned = files.map((file) => relative(root, file).split(sep).join('/'));

    // The error page lives in resources/js and the landing page in resources/views.
    assert.ok(scanned.includes('resources/js/pages/Error.vue'), 'the error page is scanned');
    assert.ok(scanned.includes('resources/views/landing.html'), 'the landing view is scanned');
    const strays = scanned.filter((file) => !file.startsWith('resources/js/') && !file.startsWith('resources/views/'));
    assert.deepEqual(strays, [], 'no file outside the UI directories is scanned');
});

test('the `outline` of the outline buttons (`btn outline`) is ours, not Tailwind’s outline utility', async () => {
    // Tailwind reads the word as its own utility (`outline-style: solid; outline-width: 1px`), which lands in a later
    // layer than the buttons' rules and drew a one-pixel ring in the text colour around every such button.
    const { css } = await build(readFileSync(appCss, 'utf8'), join(root, 'resources/css'), root);

    assert.match(readFileSync(join(root, 'resources/js/components/StudioToolbar.vue'), 'utf8'), /class="btn outline"/);
    assert.doesNotMatch(css, /\.outline\s*\{[^}]*outline-width/);
    assert.match(css, /\.btn\.outline\s*\{/, 'the button rule is still there');
});

test('a word of a comment is not built as a utility that nothing uses', async () => {
    // The class scan reads every word of the UI's files. These are words of their comments and code (a `filter` over an
    // array, a focus `ring`), and no element has one as a class: each cost the stylesheet a rule, three of them a list of
    // `@property` declarations too.
    const { css } = await build(readFileSync(appCss, 'utf8'), join(root, 'resources/css'), root);

    for (const word of ['blur', 'container', 'filter', 'resize', 'ring', 'table', 'transform']) {
        assert.doesNotMatch(css, new RegExp(`(^|[\\s{},])\\.${word}\\s*\\{`), word);
    }
});

test('no colour is called `base`: `text-base` stays a font size only, asked for by name, whether or not a component uses it', async () => {
    // A theme colour named `base` made `text-base` a text colour too (the page's background colour), which turned the
    // headings of the trip cards pale on their white surface. No component uses `text-base` now, so the class
    // is asked for by name: the rule must be right when one does.
    const { css } = await build(readFileSync(appCss, 'utf8'), join(root, 'resources/css'), root, ['text-base']);

    const rules = (css.match(/\.text-base\s*\{[^}]*\}/g) ?? []).join('\n');
    assert.match(rules, /font-size/, 'text-base is still a font size');
    assert.doesNotMatch(rules, /(^|[;{\s])color\s*:/, 'text-base sets no text colour');
});

test('a class used only outside the UI directories does not reach the built CSS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'turlink-tailwind-'));
    try {
        // A copy of the real stylesheet in a miniature project, so no repository file is touched.
        mkdirSync(join(dir, 'resources/css'), { recursive: true });
        mkdirSync(join(dir, 'resources/js'), { recursive: true });
        mkdirSync(join(dir, 'resources/views'), { recursive: true });
        mkdirSync(join(dir, 'plans'), { recursive: true });
        mkdirSync(join(dir, 'deployment'), { recursive: true });
        // The whole directory: app.css imports tokens.css and base.css from beside it.
        cpSync(join(root, 'resources/css'), join(dir, 'resources/css'), { recursive: true });
        symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
        writeFileSync(join(dir, 'resources/js/ui.vue'), '<div class="bg-teal-500" />');
        writeFileSync(join(dir, 'resources/views/page.html'), '<p class="text-fuchsia-500">hi</p>');
        writeFileSync(join(dir, 'plans/plan.md'), 'Mention bg-blue-500 and program:turlink-web here.');
        writeFileSync(join(dir, 'deployment/notes.txt'), 'bg-red-500');

        const { css } = await build(readFileSync(appCss, 'utf8'), join(dir, 'resources/css'), dir);

        assert.match(css, /\.bg-teal-500/, 'a class in resources/js is built');
        assert.match(css, /\.text-fuchsia-500/, 'a class in resources/views is built');
        assert.doesNotMatch(css, /bg-blue-500/);
        assert.doesNotMatch(css, /program\\?:turlink-web/);
        assert.doesNotMatch(css, /bg-red-500/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
