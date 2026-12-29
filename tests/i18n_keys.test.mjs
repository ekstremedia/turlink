/**
 * Every translation key the code asks for exists, every key in the files is asked for, and a page's
 * browser code only asks for keys its server handler sends.
 *
 * `tests/locales.rs` proves the four `lang/*.json` files agree with each other; this proves the
 * code agrees with them. A typo such as `t('gpx.titel')` would otherwise show as the raw key on the
 * page, and a key sent but never shown would cost bytes in every document.
 *
 * It reads source text with regular expressions, so it sees only the usual call shapes and
 * misses the rest:
 *   - Rust: `.t("key")` (`Locale::t`) and `messages(&["prefix.", ...])`, and the keys a handler
 *     names for the page to translate: `.message("key")` and `invalid = "key"` on a rule,
 *     `invalid!(field => "key")` after validation, `field.reject("key")` in a rule of our own (`src/rules.rs`),
 *     `flash("notice", "key")`
 *   - templates (`resources/views`): `t["key"]`
 *   - TypeScript and Vue: `t('key')` and `has('key')`
 * A key built at run time is invisible except in the form `` `prefix.${value}` ``, which counts as
 * "every key under `prefix.`". Write a key any other way and this test does not see it: keep to
 * the shapes above (the test for the shapes is the one at the bottom, so a changed convention
 * fails loudly instead of silently checking nothing).
 *
 * The client check follows a page's imports of components (`./X.vue`, `../components/X.vue`) and
 * matches the page's component name (`inertia::render("Gpx", ...)`, or the `Some("Error")` of
 * `error_page`) with the `messages(&[...])` prefixes of the Rust file that renders it.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (path) => readFileSync(join(root, path), 'utf8');
const bokmal = new Set(Object.keys(JSON.parse(read('lang/nb.json'))));

/** Paths (relative to the repository) of the files under `dir` that end in one of `extensions`. */
function filesUnder(dir, extensions) {
    return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return filesUnder(path, extensions);
        return extensions.some((extension) => entry.name.endsWith(extension)) ? [path] : [];
    });
}

const matches = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1]);

/**
 * The keys a Rust handler names without translating them: the server answers a text key and the page
 * translates it (`account.error.*` in a validation message, `account.notice.*` flashed after a save).
 */
const NAMED_IN_RUST = [
    /\.message\(\s*"([^"]+)"/g,
    /\binvalid\s*=\s*"([^"]+)"/g,
    /\binvalid!\([^)]*?=>\s*"([^"]+)"/g,
    /\.reject\(\s*"([^"]+)"/g,
    /\bflash\(\s*"[a-z_]+"\s*,\s*"([^"]+)"/g,
    // `text_key("key")` (`support::locale`): a key the server sends untranslated outside a validation error,
    // such as the `401` and `429` of `/api`.
    /\btext_key\(\s*"([^"]+)"/g,
    // `errors.add(path, "key")` of an `InvalidInput` a handler builds by hand (a query read as text, a list whose
    // items are checked one by one): the path may be built (`format!("friends.{i}")`), the key is the string.
    /\berrors\.add\(\s*[^,]+,\s*"([^"]+)"/g,
];

/** The keys a source file asks for: exact keys, and prefixes of keys built at run time. */
function keysIn(path) {
    const text = read(path);
    const patterns = path.endsWith('.rs')
        ? [/\.t\(\s*"([^"]+)"/g, ...NAMED_IN_RUST]
        : path.endsWith('.html')
          ? [/\bt\[\s*["']([^"']+)["']\s*\]/g]
          : [/\b(?:t|has)\(\s*'([^']+)'/g, /\b(?:t|has)\(\s*"([^"]+)"/g];
    return {
        keys: patterns.flatMap((pattern) => matches(text, pattern)),
        // `error.${status}` asks for every key under `error.`.
        prefixes: path.endsWith('.rs') ? [] : matches(text, /`([a-z][a-z_]*(?:\.[a-z_]+)*\.)\$\{/g),
    };
}

/** The prefixes a Rust file sends to the browser or the template, including shared review texts. */
function sentPrefixes(path) {
    const text = read(path);
    const lists = matches(text, /messages\(\s*&\[([^\]]*)\]/g);
    if (text.includes('messages(&prefixes)')) {
        lists.push(...matches(text, /let mut prefixes = vec!\[([^\]]*)\]/g));
        if (/prefixes\.extend_from_slice\((?:super::reviews::)?SNAPSHOT_PREFIXES\)/.test(text)) {
            const reviews = read('src/http/handlers/admin/reviews.rs');
            lists.push(...matches(reviews, /const SNAPSHOT_PREFIXES[^=]*=\s*&\[([^\]]*)\]/g));
        }
    }
    return lists.flatMap((list) => matches(list, /"([^"]*)"/g));
}

const sources = [
    ...filesUnder('src', ['.rs']),
    ...filesUnder('resources/views', ['.html']),
    ...filesUnder('resources/js', ['.ts', '.vue']),
];
const used = sources.map((path) => ({ path, ...keysIn(path) }));
// The guide uses a stable fragment to look up each translated title, explanation and reading link.
const topics = JSON.parse(read('resources/sources.json'));
used.push({
    path: 'resources/sources.json',
    keys: topics.flatMap((topic) => [
        `sources.${topic.id}`,
        ...topic.entries.flatMap(({ id, links }) => [
            `sources.${id}.title`,
            `sources.${id}.text`,
            ...links.map(([key]) => key),
        ]),
    ]),
    prefixes: [],
});
// The release manifest is the allowlist for the public history, including notes awaiting deployment.
const history = JSON.parse(read('resources/changelog.json'));
used.push({
    path: 'resources/changelog.json',
    keys: [...history.web, ...history.published.flatMap((release) => release.notes)],
    prefixes: [],
});

test('the checks see the code they are meant to check', () => {
    // If a refactor changes how texts are asked for, these would drop to zero and every other
    // test here would pass over nothing.
    const where = (needle) =>
        used.filter(({ path, keys, prefixes }) => path.includes(needle) && (keys.length || prefixes.length));
    assert.ok(where('src/http/handlers/landing.rs').length, 'no key found in the landing handler');
    assert.ok(where('resources/views/landing.html').length, 'no key found in the landing template');
    assert.ok(where('resources/views/tech_stack.html').length, 'no key found in the tech_stack template');
    assert.ok(where('resources/views/tech_stack_locked.html').length, 'no key found in the tech_stack_locked template');
    assert.ok(where('src/support/tech_stack.rs').length, 'no key found in tech_stack facts');
    assert.ok(where('resources/js/pages/Gpx.vue').length, 'no key found in the Gpx page');
    assert.ok(where('resources/js/pages/Error.vue').length, 'no key found in the Error page');
    assert.ok(where('src/http/handlers/registrations.rs').length, 'no named key found in the register handler');
    assert.ok(where('src/rules.rs').length, 'no key found in the validation rules of our own');
    assert.ok(where('src/http/handlers/sessions.rs').length, 'no named key found in the login handler');
    assert.ok(where('src/http/handlers/profile.rs').length, 'no named key found in the profile handler');
    assert.ok(
        used.some(({ prefixes }) => prefixes.includes('error.')),
        'no run-time key prefix found',
    );
});

test('every key the code asks for is in lang/nb.json', () => {
    const missing = used.flatMap(({ path, keys }) =>
        keys.filter((key) => !bokmal.has(key)).map((key) => `${path}: ${key}`),
    );
    assert.deepEqual(missing, [], 'keys used in code but not in lang/nb.json');
});

test('every key built at run time has a key to build', () => {
    const empty = used.flatMap(({ path, prefixes }) =>
        prefixes
            .filter((prefix) => ![...bokmal].some((key) => key.startsWith(prefix)))
            .map((prefix) => `${path}: ${prefix}`),
    );
    assert.deepEqual(empty, [], 'prefixes that match no key in lang/nb.json');
});

test('every key in lang/nb.json is used somewhere', () => {
    const exact = new Set(used.flatMap(({ keys }) => keys));
    const prefixes = used.flatMap(({ prefixes }) => prefixes);
    const unused = [...bokmal].filter((key) => !exact.has(key) && !prefixes.some((prefix) => key.startsWith(prefix)));
    assert.deepEqual(unused, [], 'keys in lang/nb.json that no code asks for');
});

/** Every file `path` imports as a component, itself included, following `./` and `../` imports of `.vue` files. */
function withComponents(path, seen = new Set()) {
    if (seen.has(path)) return seen;
    seen.add(path);
    for (const target of matches(read(path), /from\s+'(\.{1,2}\/[^']+\.vue)'/g)) {
        withComponents(relative(root, resolve(root, dirname(path), target)), seen);
    }
    return seen;
}

/**
 * The Rust file that renders the Inertia page `component` (its path under `resources/js/pages`, without
 * `.vue`: `Gpx`, `account/Login`): its handler, or the error page's middleware.
 */
function senderOf(component) {
    const rust = filesUnder('src', ['.rs']);
    const sender = rust.filter((path) => {
        const text = read(path);
        return new RegExp(`render\\(\\s*"${component}"`).test(text) || text.includes(`Some("${component}")`);
    });
    assert.equal(sender.length, 1, `expected one Rust file to render the ${component} page, found ${sender}`);
    return sender[0];
}

/**
 * The keys a Rust handler takes out of its prefixes again: the two pages of a server trip wrap their `messages(&[...])`
 * in `without_drawn_route_texts`, whose list is in `trip_pages.rs`. No other exclusion is known here.
 */
function withheldBy(path) {
    if (!/without_drawn_route_texts\(\s*locale\.messages\(/.test(read(path))) return [];
    const list = /const DRAWN_ROUTE_TEXTS[^=]*=\s*\[([^\]]*)\]/.exec(read('src/http/handlers/trip_pages.rs'));
    assert.ok(list, 'DRAWN_ROUTE_TEXTS not found in trip_pages.rs');
    return matches(list[1], /"([^"]*)"/g);
}

test("a page's browser code asks only for keys its server handler sends", () => {
    const problems = [];
    for (const page of filesUnder('resources/js/pages', ['.vue'])) {
        const component = relative('resources/js/pages', page).replace('.vue', '');
        const sent = sentPrefixes(senderOf(component));
        const withheld = withheldBy(senderOf(component));
        if (!sent.length) problems.push(`${component}: ${senderOf(component)} sends no messages(&[...])`);

        for (const file of withComponents(page)) {
            const { keys, prefixes } = keysIn(file);
            for (const key of keys.filter((key) => !sent.some((prefix) => key.startsWith(prefix)))) {
                problems.push(`${file} asks for ${key}, but ${component} sends only ${sent.join(', ')}`);
            }
            for (const key of keys.filter((key) => withheld.includes(key))) {
                problems.push(`${file} asks for ${key}, which ${component} leaves out`);
            }
            for (const prefix of prefixes.filter((prefix) => !sent.some((one) => prefix.startsWith(one)))) {
                problems.push(`${file} builds keys under ${prefix}, but ${component} sends only ${sent.join(', ')}`);
            }
        }
    }
    assert.deepEqual(problems, []);
});

test('a key a handler names for its page to translate is one some page is sent', () => {
    // `account.notice.registered` is flashed by the register handler and shown on the profile page, which the profile
    // handler sends: so the check is against every prefix sent, and it finds a key no page would be given.
    const sent = used.filter(({ path }) => path.endsWith('.rs')).flatMap(({ path }) => sentPrefixes(path));
    const problems = [];
    for (const path of filesUnder('src/http/handlers', ['.rs'])) {
        const text = read(path);
        for (const key of NAMED_IN_RUST.flatMap((pattern) => matches(text, pattern))) {
            if (!sent.some((prefix) => key.startsWith(prefix)))
                problems.push(`${path} names ${key}, which no page is sent`);
        }
    }
    assert.deepEqual(problems, []);
});

test('the landing template asks only for keys its handler passes to it', () => {
    const handler = 'src/http/handlers/landing.rs';
    const sent = sentPrefixes(handler);
    assert.ok(sent.length, 'the landing handler passes no messages(&[...])');

    const { keys } = keysIn('resources/views/landing.html');
    const problems = keys.filter((key) => !sent.some((prefix) => key.startsWith(prefix)));
    assert.deepEqual(problems, [], `keys the template uses but ${handler} does not pass (${sent.join(', ')})`);
});

test('the tech-stack templates ask only for keys their own handler action passes', () => {
    const handler = 'src/http/handlers/tech_stack.rs';
    const text = read(handler);
    const prefixesIn = (fnName) => {
        const block = new RegExp(`fn ${fnName}\\b[\\s\\S]*?messages\\(\\s*&\\[([^\\]]*)\\]`).exec(text);
        assert.ok(block, `${fnName} in ${handler} passes no messages(&[...])`);
        return matches(block[1], /"([^"]*)"/g);
    };

    for (const [view, fnName] of [
        ['resources/views/tech_stack_locked.html', 'locked_page'],
        ['resources/views/tech_stack.html', 'open_page'],
    ]) {
        const sent = prefixesIn(fnName);
        const { keys } = keysIn(view);
        const problems = keys.filter((key) => !sent.some((prefix) => key.startsWith(prefix)));
        assert.deepEqual(problems, [], `keys ${view} uses but ${fnName} does not pass (${sent.join(', ')})`);
    }
});
