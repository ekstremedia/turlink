/**
 * No link of our own passes through a redirect. The old addresses are the rows of `src/support/moved.rs`, and the tool's
 * first one, which still serves the page. None of them may stand in a link, a visit, a `Redirect::to`, a language switcher
 * or a mail in the code, the views, the texts or the agents' tools. Comments and Rust's own test modules are not read.
 * `tests/public_pages.rs` holds the same rule against the pages that the server renders.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (path) => readFileSync(join(root, path), 'utf8');

/** What keeps an old word and is no link to a page: the file, the code as it stands there, and why. */
const KEPT = [
    // The forms still post where they did, so that a tab open during a deploy keeps working.
    ['resources/js/pages/account/Login.vue', "form.post(path('/login')", 'POST /login'],
    ['resources/js/pages/account/Register.vue', "form.post(path('/register')", 'POST /register'],
    ['resources/js/pages/account/ForgotPassword.vue', "form.post(path('/forgot-password')", 'POST'],
    ['resources/js/pages/account/ProfileEdit.vue', "form.put(path('/profile')", 'PUT /profile'],
    ['resources/js/pages/account/Profile.vue', "form.delete(path('/profile')", 'DELETE /profile'],
    ['resources/js/pages/admin/Confirm.vue', "router.post( path('/admin/confirm')", 'POST'],
    ['resources/js/components/admin/DoorDialog.vue', "adminRequest('POST', path('/admin/confirm')", 'POST'],
    ['resources/js/pages/admin/Users.vue', "deletion.delete(path('/admin/users')", 'DELETE'],
    ['resources/js/pages/admin/UserCreate.vue', "adminRequest('POST', path('/admin/users')", 'POST'],
    ['resources/js/pages/admin/User.vue', 'path(`/admin/users/${props.account.id}`)', 'PATCH and under it'],
    ['resources/js/components/admin/AccountActions.vue', 'path(`/admin/users/${account.value?.id}`)', 'under it'],
    ['src/routes/web.rs', '.post( &at("/register")', 'the route of the form'],
    ['src/routes/web.rs', '.post( &at("/login")', 'the route of the form'],
    ['src/routes/web.rs', '.post( &at("/forgot-password")', 'the route of the form'],
    ['src/routes/web.rs', 'route.put( &at("/profile")', 'the route of the form'],
    ['src/routes/web.rs', '.delete( &at("/profile")', 'the route of the form'],
    ['src/http/middleware/registration.rs', 'request.path() != "/register"', 'the guard knows Mark by his POST'],
    ['bin/agent/session.mjs', "localRequest(origin, '/login'", 'POST /login'],
    ['bin/agent/session.mjs', "localRequest(origin, '/register'", 'POST /register'],
    // The API kept its paths: the apps and the web map read them.
    ['src/routes/community_public.rs', '.get("/routes/{id}/author"', 'under /api'],
    ['resources/js/gpx/walk-import.ts', "'/gpx?plan=1'", 'the end of GET trips/{uuid}/gpx'],
    // The folder of the map's own files, `public/map/`.
    ['resources/map/style.mjs', "mapUrl = '/map'", 'files, not the page'],
    ['resources/map/style.mjs', "option('--map-url', '/map')", 'files, not the page'],
    // What has to know the old address to serve it.
    ['src/http/middleware/password_reset.rs', '"/reset-password/"', 'a token is not remembered there either'],
    ['src/http/handlers/gpx.rs', 'FIRST_PATH: &str = "/gpx"', 'installed copies of the tool stay here'],
    ['resources/js/pages/Gpx.vue', "location.pathname === i18n.path('/gpx')", 'the tool knows its first address'],
    [
        'resources/js/sw/names.ts',
        "OLD_PAGE_SCOPES = { nb: '/gpx', nn: '/nn/gpx', en: '/en/gpx', es: '/es/gpx' }",
        'the worker goes on serving installed copies',
    ],
    // Advice to agents that names an endpoint, or an address that is out in the world.
    ['bin/agent/guide.mjs', 'PUT /profile', 'the endpoint'],
    ['bin/agent/guide.mjs', '`/map?r=<uuid>` of older emails', 'links already sent, which must keep working'],
];

/** Files where every address is one of the API, under `/api` and `/account`, or is the table itself. */
const KEPT_WHOLE = ['src/routes/trips.rs', 'src/support/moved.rs'];

/** The old addresses: the first of each row of the table, and the tool's first one. */
function oldAddresses() {
    const table = read('src/support/moved.rs');
    const rows = [...table.matchAll(/\b(?:open|private)\("([^"]+)", "[^"]+"\)/g)].map((row) => row[1]);
    const size = Number(/MOVED: \[Moved; (\d+)\]/.exec(table)?.[1]);
    assert.equal(rows.length, size, 'every row of MOVED is read');
    return [...rows, '/gpx'];
}

/**
 * An address as a whole, in any language: what is before it starts a string, an attribute or a URL, and what is after it ends
 * it, so that `/login/passkey`, `/map/outdoor.json` and `/api/trips/…` are not taken for pages. A `{name}` of the table
 * stands for a value, a placeholder or nothing, where the code adds the value to the string. In the middle of an address it
 * also stands for a value joined in: `'/routes/' + id + '/author'`.
 */
function addressPattern(addresses) {
    const value = String.raw`(?:\$\{(?:[^{}]|\{[^{}]*\})*\}|\{[^{}]*\}|[\w%+-]+)?`;
    const joined = String.raw`["'\x60]\s*\+\s*[^"'\x60\n]+?\s*\+\s*["'\x60]`;
    const part = (name, index, parts) => {
        if (!name.startsWith('{')) return name;
        return index < parts.length - 1 ? `(?:${joined}|${value})` : value;
    };
    const any = addresses
        .map((address) => address.split('/').map(part))
        .map((parts) => parts.join('/'))
        .join('|');
    const before = String.raw`^|[\s"'\x60(=\[>:]|turlink\.no|localhost:\d+|["'\x60]\$?\{[^{}]*\}`;
    const after = String.raw`$|[\s"'\x60?#)<\]\\,;|]|[.:](?:\s|$)`;
    return new RegExp(`(?<=${before})(?:/(?:nn|en|es))?(?:${any})(?=${after})`, 'g');
}

/** `text` with `pattern` taken out, and as many lines as before. */
const blank = (text, pattern) => text.replace(pattern, (found) => found.replace(/[^\n]/g, ''));

/** The file without what no browser, reader or mail is given: comments, and a Rust file's tests. */
function code(path) {
    let text = read(path);
    if (path.endsWith('.rs')) {
        text = blank(text, /^#\[cfg\(test\)\]\nmod [\s\S]*/m);
    }
    if (path.endsWith('.html')) {
        text = blank(text, /\{#[\s\S]*?#\}/g);
    }
    text = blank(text, /^[ \t]*<!--[\s\S]*?-->/gm);
    text = blank(text, /^[ \t]*\/\*[\s\S]*?\*\//gm);
    return blank(text, /^[ \t]*\/\/.*$/gm);
}

/** A kept piece of code, however the formatter has broken its lines. */
const fragment = (kept) =>
    new RegExp(
        kept
            .split(' ')
            .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('\\s*'),
        'g',
    );

function files(folder) {
    return readdirSync(join(root, folder), { recursive: true })
        .map((name) => join(folder, String(name)))
        .filter((path) => /\.(rs|ts|js|mjs|vue|html|css|json)$/.test(path));
}

test('no link, visit, redirect, language switcher or mail of ours has an old address', () => {
    const old = addressPattern(oldAddresses());
    const read = ['src', 'resources', 'lang', 'bin/agent'].flatMap(files).filter((path) => !KEPT_WHOLE.includes(path));
    for (const [path] of KEPT) {
        assert.ok(read.includes(path), `${path} is kept in the list and is not there`);
    }

    const found = [];
    for (const path of read) {
        let text = code(path);
        for (const [file, kept] of KEPT) {
            if (file === path) {
                assert.match(text, fragment(kept), `${path} no longer has ${kept}: take it off the list`);
                text = blank(text, fragment(kept));
            }
        }
        text.split('\n').forEach((line, index) => {
            for (const [address] of line.matchAll(old)) {
                found.push(`${path}:${index + 1}: ${address}`);
            }
        });
    }
    assert.deepEqual(found, [], 'link straight to the new address, or add the endpoint to KEPT with the reason');
});

test('an old address is found however it is written, and an endpoint is not taken for one', () => {
    const old = addressPattern(oldAddresses());
    for (const link of [
        '<a href="/map">',
        "path('/en/login')",
        'router.visit(`${prefix}/trips/${uuid}#suggest`)',
        "router.visit('/trips/' + uuid)",
        'Redirect::to(locale.path("/friends"))',
        '{ "nn": "/nn/about" }',
        'format!("{SITE_URL}/map?r={id}")',
        'format!("{base}/reset-password/{token}")',
        'https://turlink.no/es/gpx#draw',
        '<a href={{ "/admin/users" }}>',
        'path(`/routes/${route.id}/author`)',
        "path('/routes/' + props.anchor + '/author')",
        "path('/routes/' + encodeURIComponent(id) + '/author')",
    ]) {
        assert.equal(link.match(old)?.length, 1, link);
    }
    for (const kept of [
        "path('/kart')",
        "post(path('/login/passkey'))",
        "fetch('/map/outdoor.json')",
        "path('/map/share-texts')",
        "path('/profile/passkeys')",
        '`/api/trips/${uuid}`',
        '`/account/trips/${uuid}/gpx`',
        'path(`/admin/users/${id}/ban`)',
        "import './map.css'",
        "from '../map/live'",
    ]) {
        assert.equal(kept.match(old), null, kept);
    }
});

test('Vue links into the map use the browser address, including route and shared walk links', () => {
    const pages = files('resources/js').filter((file) => file.endsWith('.vue'));
    const direct = pages.filter((file) =>
        /['"\x60](?:\/(?:nn|en|es))?\/kart(?:[?#'"\x60]|\/['"\x60])/.test(code(file)),
    );
    assert.deepEqual(direct, []);
    for (const page of ['components/SiteHeader', 'pages/SharedTrip', 'pages/RouteAuthor', 'pages/account/Profile']) {
        assert.match(code('resources/js/' + page + '.vue'), /path\(BROWSER_MAP\)/);
    }
});
