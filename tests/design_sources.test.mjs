/**
 * The plain views and the Vue pages are styled and drawn from the same files.
 *
 * The landing page inlines its CSS and icons (`src/support/design.rs` embeds them in the binary);
 * the Vue pages get theirs from the Vite build (`resources/css/app.css`, `resources/js/icons.ts`).
 * If either side grew a copy of its own, the two kinds of page would drift apart one colour at a
 * time. These tests fail when a side stops reading the shared file.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { brotliCompressSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import decodeWebp, { init as initDecoder } from '@jsquash/webp/decode.js';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const read = (path) => readFileSync(join(root, path), 'utf8');
const plainViews = [
    'resources/views/landing.html',
    'resources/views/about.html',
    'resources/views/tech_stack.html',
    'resources/views/tech_stack_locked.html',
    'resources/views/shared_trip.html',
];

test('the ridge beside the hiker stays put as daylight fades', async () => {
    await initDecoder(
        await WebAssembly.compile(
            readFileSync(createRequire(import.meta.url).resolve('@jsquash/webp/codec/dec/webp_dec.wasm')),
        ),
    );
    // The sharpest drop in green between sky and hillside marks the crest in either light.
    function crest({ data, width, height }, x) {
        let strongest = 0;
        let row = 0;
        for (let y = Math.floor(height * 0.42); y < height * 0.57; y++) {
            const at = 4 * (width * y + x) + 1;
            const drop = data[at - width * 4] - data[at + width * 4];
            if (drop > strongest) {
                strongest = drop;
                row = y;
            }
        }
        return row;
    }
    for (const size of ['', '-phone', '-hd']) {
        const photo = (name) => decodeWebp(readFileSync(join(root, `public/images/ridge-${name}${size}.webp`)));
        const [sunset, day] = await Promise.all([photo('sunset'), photo('daylight')]);
        assert.equal(day.width, sunset.width);
        assert.equal(day.height, sunset.height);

        // Sample the same stretch of skyline in all three crops. Allow for WebP rounding at the edge.
        for (let x = 950; x < 1370; x++) {
            const column = size === '-phone' ? x - 820 : Math.floor((x * day.width) / 1860);
            const shift = Math.abs(crest(day, column) - crest(sunset, column));
            assert.ok(shift <= 1, `${size || 'desktop'}: ridge moved ${shift} pixels at column ${column}`);
        }
    }
});

test('the example row of the tool has a thumbnail of its own, a few KB, and not the landing photograph', () => {
    // The 223 KB photograph is the landing page's background; a 38 px thumbnail must not make /rediger-kart download
    // it.
    const thumb = join(root, 'public/images/morning-thumb.webp');
    assert.ok(existsSync(thumb), 'public/images/morning-thumb.webp exists');
    assert.ok(statSync(thumb).size < 4_000, `the thumbnail is ${statSync(thumb).size} bytes`);
    assert.match(read('resources/css/studio.css'), /url\(\/images\/morning-thumb\.webp\)/);
    assert.doesNotMatch(read('resources/css/studio.css'), /morning\.webp/);
});

test('the contour field is text that compresses well: it stays under 25 KB with Brotli', () => {
    // The GPX welcome screen uses a large contour drawing that is sent compressed.
    const size = brotliCompressSync(readFileSync(join(root, 'public/images/contours.svg'))).length;
    assert.ok(size < 25_000, `contours.svg is ${size} bytes with Brotli`);
});

test('the shared drawing sets the same soft contour weights for inline pages and Vue', () => {
    const art = read('resources/contour-heart.svg');
    for (const [id, opacity] of Object.entries({ rings: 0.7, halo: 0.4, heart: 0.4 })) {
        assert.ok(art.includes(`id="${id}" opacity="${opacity}"`), id);
    }
});

test('the tokens and the shared parts are one file each, read by both kinds of page', () => {
    const app = read('resources/css/app.css');
    const design = read('src/support/design.rs');

    for (const file of ['tokens.css', 'base.css', 'theme.css', 'reading-tools.css']) {
        assert.match(app, new RegExp(`@import './${file.replace('.', '\\.')}'`), `app.css imports ${file}`);
        assert.ok(design.includes(`include_str!("../../resources/css/${file}")`), `design.rs embeds ${file}`);
    }
    // Load the ridge with the pages that use it, keeping it out of the common Vue stylesheet.
    for (const file of ['login.css', 'profile-frame.css']) {
        assert.ok(read(`resources/css/${file}`).includes("@import './ridge.css'"), `${file} imports ridge.css`);
    }
    for (const file of ['ridge.css', 'summit.css', 'page-contours.css', 'landing.css', 'about.css']) {
        assert.ok(design.includes(`include_str!("../../resources/css/${file}")`));
        assert.ok(!app.includes(file));
    }
    // The `/teknologi` rules belong only to the plain `/teknologi` views.
    assert.ok(design.includes('include_str!("../../resources/css/tech-stack.css")'));
    assert.ok(!app.includes('tech-stack.css'));
    // The quiet page is the landing page, Log in and My profile, so the other pages' stylesheet does not carry it.
    assert.ok(design.includes('include_str!("../../resources/css/quiet.css")'));
    assert.ok(!app.includes('quiet.css'));
});

test('every colour that changes with the theme participates in the fade', () => {
    const light = read('resources/css/tokens.css').split(":root[data-theme='light'] {")[1].split('}')[0];
    const theme = read('resources/css/theme.css');
    const transitions = theme
        .match(/transition-property:([^;]+);/)[1]
        .split(',')
        .map((name) => name.trim());
    for (const [, token] of light.matchAll(/(--[a-z-]+): (?:#|[0-9])/g)) {
        assert.ok(theme.includes(`@property ${token} {`), `register ${token}`);
        assert.ok(transitions.includes(token), `transition ${token}`);
    }
});

test('the colours are defined once', () => {
    const definesBase = [
        'tokens.css',
        'base.css',
        'quiet.css',
        'reading-tools.css',
        'ridge.css',
        'summit.css',
        'page-contours.css',
        'landing.css',
        'about.css',
        'tech-stack.css',
        'app.css',
    ].filter((file) => /--base:\s*#/.test(read(`resources/css/${file}`)));
    assert.deepEqual(definesBase, ['tokens.css']);
    for (const view of plainViews) {
        assert.ok(!/--base:\s*#/.test(read(view)), `${view} defines no colours`);
    }
    // `/teknologi` mixes every rock colour from tokens.css rather than writing hex literals.
    const techStackLiterals = [...read('resources/css/tech-stack.css').matchAll(/(?<![\w&])#[0-9a-fA-F]{3,8}\b/g)].map(
        (m) => m[0],
    );
    assert.deepEqual(techStackLiterals, [], 'tech-stack.css draws in a colour literal');
});

test('there is one motion: a curve and three lengths, written in tokens.css and nowhere else', () => {
    const tokens = read('resources/css/tokens.css');
    const token = (name) => new RegExp(`--${name}:\\s*([^;]+);`).exec(tokens)?.[1];
    assert.deepEqual(
        ['ease', 't-small', 't-pane', 't-screen'].map(token),
        // R43 of docs/map-screen.md: the app's own (`Motion.kt`), so that the two clients move alike.
        ['cubic-bezier(0.4, 0, 0.2, 1)', '180ms', '250ms', '320ms'],
    );

    // A script that moves something reads the same numbers.
    const script = read('resources/js/motion.ts');
    assert.match(script, /EASE = 'cubic-bezier\(0\.4, 0, 0\.2, 1\)'/);
    for (const [name, length] of [
        ['SMALL_MS', 180],
        ['PANE_MS', 250],
        ['SCREEN_MS', 320],
    ])
        assert.match(script, new RegExp(`${name} = ${length};`));

    for (const file of readdirSync(join(root, 'resources/css')).filter((name) => name.endsWith('.css'))) {
        const css = read(`resources/css/${file}`).replace(/\/\*[\s\S]*?\*\//g, '');
        for (const [rule] of css.matchAll(/(?:transition|animation)[a-z-]*:[^;}]+/g))
            assert.doesNotMatch(
                rule,
                /\d*\.?\d+m?s\b|cubic-bezier|ease-/,
                `${file} sets a time or a curve of its own: ${rule}`,
            );
    }
});

test('a file the shared CSS names exists, and is ours', () => {
    const css = [
        'tokens.css',
        'base.css',
        'quiet.css',
        'reading-tools.css',
        'ridge.css',
        'summit.css',
        'page-contours.css',
        'landing.css',
        'about.css',
        'tech-stack.css',
    ]
        .map((file) => read(`resources/css/${file}`))
        .join('\n');
    const addresses = [...css.matchAll(/url\(([^)]+)\)/g)].map((match) => match[1]);

    assert.ok(addresses.length >= 6, 'fonts, photos and the contour pattern');
    for (const address of addresses) {
        // Absolute on this host: the same text is read from /build/assets/ and from an inline <style>.
        assert.match(address, /^\/(fonts|images)\/[\w.-]+$/, address);
        assert.ok(existsSync(join(root, 'public', address)), `public${address} exists`);
    }
});

test('the shared icons are one file, read by both kinds of page; the editing tools’ icons are a second set, loaded with them', () => {
    assert.ok(read('src/support/design.rs').includes('include_str!("../../resources/icons.json")'));
    assert.match(read('resources/js/icons.ts'), /from '\.\.\/icons\.json'/);

    const icons = JSON.parse(read('resources/icons.json'));
    const names = Object.keys(icons);
    assert.deepEqual(names, [...names].sort(), 'the icons are listed in alphabetical order');

    // The editing tools' icons are registered by `edit-icons.ts` (imported by the tools, so by the lazily loaded trip
    // view), and so are not in the shared file that every page, the landing page included, carries.
    const lazy = [...read('resources/js/edit-icons.ts').matchAll(/^ {4}'?([a-z0-9-]+)'?:/gm)].map((m) => m[1]);
    assert.equal(
        lazy.length,
        26,
        'the point tools, drawing controls, eraser, route menu and whole route load with the editor',
    );
    assert.ok(lazy.includes('eraser'));
    assert.deepEqual(
        lazy.filter((name) => name in icons),
        [],
        'an icon of the editing tools is also in the shared file, which every page then carries',
    );
    assert.match(read('resources/js/components/EditToolbar.vue'), /^import '\.\.\/edit-icons';$/m);

    // Every icon the files loaded up front name is in the shared file: a lazily registered one would draw nothing there.
    const upFront = [
        'resources/js/pages/Gpx.vue',
        'resources/js/components/GpxOpener.vue',
        'resources/js/components/StudioToolbar.vue',
        'resources/js/components/RestoreOffer.vue',
        'resources/js/components/RestoreNotes.vue',
        'resources/js/components/UpdateNotice.vue',
        'resources/js/components/ReadingTools.vue',
        'resources/js/components/LanguageDisclosure.vue',
        'resources/js/components/SiteHeader.vue',
    ];
    for (const file of upFront) {
        const used = [...read(file).matchAll(/<AppIcon\b[^>]*?\sname="([a-z0-9-]+)"/g)].map((m) => m[1]);
        assert.deepEqual(
            used.filter((name) => !(name in icons)),
            [],
            `${file} draws an icon that is not in the shared file`,
        );
    }

    // Expand the shared partial to check its icons alongside each plain view's own requests.
    const include = '{% include "partials.reading_tools" %}';
    const tools = read('resources/views/partials/reading_tools.html');
    for (const view of plainViews) {
        const html = read(view);
        const header = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0];
        assert.ok(header?.includes(include), `${view} keeps language and theme in its header`);
        assert.equal(html.indexOf(include), html.lastIndexOf(include), `${view} includes the controls only once`);
        const asked = [...html.replace(include, tools).matchAll(/icon\("([a-z0-9-]+)"/g)].map((m) => m[1]);
        for (const name of ['sun', 'moon', 'check']) assert.ok(asked.includes(name), `${view} uses the ${name} icon`);
        assert.deepEqual(
            asked.filter((name) => !(name in icons)),
            [],
            `${view} asks for an icon that is not in resources/icons.json`,
        );
    }
});

test('a page says in its own document that it fades in: a stylesheet that arrives late says it too late', () => {
    // Chrome asks when the page takes over, before a slow stylesheet is there: 3 of 8 page changes lost their fade that way.
    const optIn =
        /@media \(prefers-reduced-motion: no-preference\) \{\s*@view-transition \{\s*navigation: auto;?\s*\}\s*\}/;
    assert.match(read('resources/views/app.html'), new RegExp(`<style>${optIn.source}</style>`));
    // The plain views have the stylesheet in the document.
    assert.match(read('resources/css/base.css'), optIn);
});

test('both root documents apply the stored theme before they paint', () => {
    for (const view of [...plainViews, 'resources/views/app.html']) {
        const html = read(view);
        // Only the Friends root binds its viewer before Inertia mounts.
        const root =
            view === 'resources/views/app.html'
                ? html.replace(
                      '{% if page.component == "account/Friends" %} data-friends-viewer="{{ page.props.viewerId }}"{% endif %}',
                      '',
                  )
                : html;
        assert.match(root, /<html lang="[^"]*" data-theme="dark">/, `${view} starts dark`);
        assert.ok(html.includes('{% include "partials.theme" %}'), `${view} includes the theme script`);
        assert.ok(
            html.indexOf('partials.theme') < html.search(/<style>|vite\(/),
            `${view}: the theme script runs before the styles`,
        );
    }
});

/**
 * The contrast of the colour tokens (WCAG 2.2 AA), worked out from the files that declare them (`tokens.css`, and
 * `weather.css` for the weather's own): each text colour
 * the CSS uses against each background it sits on, in both themes, and the colours that mark the focus and a pressed
 * control. The browser specs judge what is drawn (`tests/browser/accessibility.ts`); this is the table they stand on,
 * and it fails the moment a token is retuned into a pair that cannot be read.
 */
const tokens = (() => {
    const variables = (text) =>
        Object.fromEntries([...text.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
    // The map screen's own tokens (`map-tokens.css`, the same in both themes) are read with the rest.
    const mapOnly = variables(read('resources/css/map-tokens.css').match(/:root\s*\{([^}]*)\}/)[1]);
    const preview = variables(read('resources/js/mark/tokens.css').match(/\.map-terrain\s*\{([^}]*)\}/)[1]);
    // The weather's colours come with the chip (`weather.css`), switched by the same two selectors.
    const sheets = ['tokens.css', 'weather.css'].map((file) => read(`resources/css/${file}`));
    const theme = (block) => Object.assign({}, ...sheets.map((css) => variables(css.match(block)[1])));
    const dark = { ...theme(/:root\s*\{([^}]*)\}/), ...mapOnly, ...preview };
    return { dark, light: { ...dark, ...theme(/:root\[data-theme='light'\]\s*\{([^}]*)\}/) } };
})();

/** `#rgb`, `#rrggbb` or `#rrggbbaa` as [r, g, b, alpha]. */
function colour(hex) {
    const digits = hex.slice(1);
    const full = digits.length === 3 ? [...digits].map((c) => c + c).join('') : digits;
    const [r, g, b] = [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16));
    return [r, g, b, full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1];
}
/** A colour drawn over an opaque one. */
const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
const luminance = (rgb) => {
    const lin = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
};
/** The WCAG contrast ratio of a foreground (translucent ones are drawn over the background) on a background. */
function ratio(foreground, background) {
    const under = colour(background);
    const [a, b] = [luminance(over(colour(foreground), under)), luminance(under)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('the contrast arithmetic is right: black on white is 21:1, and a colour on itself 1:1', () => {
    assert.equal(ratio('#000000', '#ffffff').toFixed(2), '21.00');
    assert.equal(ratio('#102f26', '#102f26').toFixed(2), '1.00');
    assert.ok(
        ratio('#ffffff80', '#000000') < ratio('#ffffff', '#000000'),
        'a translucent colour is drawn over the background',
    );
});

for (const theme of ['dark', 'light']) {
    test(`${theme} theme: every text colour is 4.5:1 on the base, the surface and the raised surface`, () => {
        const t = tokens[theme];
        // The text colours of the CSS: body and headings, secondary and tertiary text, the accent of links and pressed
        // tools, the brand mark, and the two colours of what went well and what went wrong.
        for (const text of ['ink', 'muted', 'faint', 'accent', 'brand', 'positive', 'danger']) {
            for (const surface of ['base', 'surface', 'raised']) {
                const found = ratio(t[text], t[surface]);
                assert.ok(found >= 4.5, `${theme}: --${text} on --${surface} is ${found.toFixed(2)}:1`);
            }
        }
        // A pressed tool and the suggestion the keyboard is on: text over the selected tint, itself over a surface.
        const selected = over(colour(t.selected), colour(t.surface));
        const tint = `#${selected
            .slice(0, 3)
            .map((v) => Math.round(v).toString(16).padStart(2, '0'))
            .join('')}`;
        for (const text of ['ink', 'accent']) {
            assert.ok(
                ratio(t[text], tint) >= 4.5,
                `${theme}: --${text} on the selected tint is ${ratio(t[text], tint).toFixed(2)}:1`,
            );
        }
        // The primary button's label, and the ring that shows where the focus is (3:1 for a graphic, 1.4.11).
        assert.ok(
            ratio(t['primary-text'], t.primary) >= 4.5,
            `${theme}: the primary button's label is ${ratio(t['primary-text'], t.primary).toFixed(2)}:1`,
        );
        for (const surface of ['base', 'surface', 'raised']) {
            assert.ok(
                ratio(t.focus, t[surface]) >= 3,
                `${theme}: --focus on --${surface} is ${ratio(t.focus, t[surface]).toFixed(2)}:1`,
            );
        }
    });

    // A field is known by its border and nothing else, so the border is a graphic of its own (3:1, 1.4.11): read
    // from each rule that draws a field, against every background a field sits on. It is drawn over the field's own fill.
    test(`${theme} theme: the border of every field is 3:1 on what is around it`, () => {
        const t = tokens[theme];
        const fields = [
            ['base.css', '.control'],
            ['studio.css', ".share-field input[type='text']"],
            ['studio.css', '.map-field select'],
            ['tech-stack.css', '.lock-input'],
        ];
        for (const [file, selector] of fields) {
            const css = read(`resources/css/${file}`);
            const rules = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)];
            const token = rules
                .filter(([, selectors]) => selectors.split(/,|\*\//).some((one) => one.trim() === selector))
                .map(([, , body]) => /border: 1px solid var\(--([\w-]+)\)/.exec(body)?.[1])
                .find(Boolean);
            assert.ok(token, `${file}: ${selector} draws its border with a token`);
            for (const surface of ['base', 'surface', 'raised']) {
                const found = ratio(t[token], t[surface]);
                assert.ok(found >= 3, `${theme}: ${selector}'s --${token} on --${surface} is ${found.toFixed(2)}:1`);
            }
        }
    });

    // The weather (`weather.css`): the symbols are graphics on the surface the chip and the forecast stand on (3:1), and
    // the rain's colour is also the text of a sum of rain.
    test(`${theme} theme: the weather's colours can be read`, () => {
        const t = tokens[theme];
        for (const part of ['sun', 'moon', 'cloud', 'rain', 'snow']) {
            const found = ratio(t[part], t.surface);
            assert.ok(found >= 3, `${theme}: --${part} on --surface is ${found.toFixed(2)}:1`);
        }
        for (const surface of ['base', 'surface', 'raised']) {
            const found = ratio(t.rain, t[surface]);
            assert.ok(found >= 4.5, `${theme}: --rain on --${surface} is ${found.toFixed(2)}:1`);
        }
        // The forecast's chosen day is tinted (`--selected`): its words are still read, and the mark at its foot seen.
        const tinted = over(colour(t.selected), colour(t.surface));
        const tint = `#${tinted
            .slice(0, 3)
            .map((value) => Math.round(value).toString(16).padStart(2, '0'))
            .join('')}`;
        for (const [name, least] of [
            ['ink', 4.5],
            ['muted', 4.5],
            ['accent', 3],
        ]) {
            const found = ratio(t[name], tint);
            assert.ok(found >= least, `${theme}: --${name} on the chosen day is ${found.toFixed(2)}:1`);
        }
    });

    // The map screen's marks (`map.css`, `map/live-map.ts`), which draw their colours from these tokens and nowhere else.
    test(`${theme} theme: the map screen's colours can be read`, () => {
        const t = tokens[theme];
        // MK and the bright recent trail sit on the purple path in the local map preview.
        assert.ok(ratio(t['mark-paper'], t['mark-path']) >= 4.5);
        assert.ok(ratio(t['mark-tail'], t['mark-path']) >= 3);
        // The count on the account button's badge is text on the danger colour.
        assert.ok(
            ratio(t['on-danger'], t.danger) >= 4.5,
            `${theme}: the badge's count is ${ratio(t['on-danger'], t.danger).toFixed(2)}:1 on --danger`,
        );
        // Each mark is a graphic (3:1, 1.4.11) against the ring or casing it is set in, and the recording dot is told from the
        // record button it sits in by its own colour or by its ring, whichever the theme's primary colour allows.
        for (const mark of ['record', 'route', 'here', 'follow']) {
            assert.ok(
                ratio(t[mark], t.ring) >= 3,
                `${theme}: --${mark} on --ring is ${ratio(t[mark], t.ring).toFixed(2)}:1`,
            );
        }
        assert.ok(
            ratio(t.record, t.primary) >= 3 || ratio(t.ring, t.primary) >= 3,
            `${theme}: the recording dot and its ring are both lost on the record button`,
        );
        // The amber Record trip button's label, the danger button's label and "Discard" on the glass pane, and the credits' ink
        // on their paper (translucent over a map that can be dark, so the worst case is the paper drawn over black).
        const text = [
            ['record-button-text', 'record-button'],
            ['record-button-text', 'gold'],
            ['ring', 'yr-ink'],
        ];
        for (const [foreground, background] of text) {
            assert.ok(
                ratio(t[foreground], t[background]) >= 4.5,
                `${theme}: --${foreground} on --${background} is ${ratio(t[foreground], t[background]).toFixed(2)}:1`,
            );
        }
        const danger = read('resources/css/base.css').match(
            /\.btn\.danger\s*\{\s*background:\s*(#\w+);\s*color:\s*(#\w+)/,
        );
        assert.ok(danger, 'the danger button is in base.css');
        assert.ok(ratio(danger[2], danger[1]) >= 4.5, `${theme}: the danger button's label is below 4.5:1`);
        for (const surface of ['surface', 'raised']) {
            assert.ok(
                ratio(t.danger, t[surface]) >= 4.5,
                `${theme}: "Discard" in --danger on --${surface} is below 4.5:1`,
            );
        }
        const credits = `#${over(colour(t['map-credit']), colour('#000000'))
            .slice(0, 3)
            .map((v) => Math.round(v).toString(16).padStart(2, '0'))
            .join('')}`;
        assert.ok(ratio(t['map-credit-ink'], credits) >= 4.5, `${theme}: the credits' ink over black is below 4.5:1`);
        // The marks of My tracks and the walk's start are graphics against their white ring or casing (3:1), and the track's
        // marker carries a white icon (3:1) that turns dark on the amber of its hover.
        for (const mark of ['start', 'track', 'track-marker', 'friend-line']) {
            assert.ok(
                ratio(t[mark], t.ring) >= 3,
                `${theme}: --${mark} on --ring is ${ratio(t[mark], t.ring).toFixed(2)}:1`,
            );
        }
        // Every colour of the map is a token, not a literal in the stylesheet or the map's code.
        for (const file of [
            'resources/css/map.css',
            'resources/js/map/live-map.ts',
            'resources/css/live-friends.css',
            'resources/js/map/friends-overlay.ts',
        ]) {
            const literals = [...read(file).matchAll(/(?<![\w&])#[0-9a-fA-F]{3,8}\b/g)]
                .map((m) => m[0])
                // A shadow's veil is black at some opacity (`#0003`), which is no colour of the design.
                .filter((hex) => !/^#000[0-9a-f]{1,5}$/i.test(hex));
            assert.deepEqual(literals, [], `${file} draws in a colour literal`);
        }
    });
}

test('a dialog with fields keeps a draft or has a reason to start fresh', () => {
    // The test sees controls in the template and the shared field components, including forms in a slot.
    const exceptions = new Map([
        ['components/ConfirmSignIn.vue', 'Password or passkey confirmation'],
        ['components/EditDock.vue', 'Command search'],
        ['components/WalkImport.vue', 'Walk search'],
        ['components/map/MapDialogs.vue', 'Starting a recording must never restore dismissed consent to upload live'],
        ['components/map/SettingsPanel.vue', 'Saves settings immediately'],
        ['pages/account/Profile.vue', 'Password and confirmation of account deletion'],
        ['pages/admin/Users.vue', 'Count confirming account deletion'],
        [
            'route-library/WalkDate.vue',
            'Month and year navigate the calendar. Choosing a date updates its parent immediately',
        ],
    ]);
    for (const file of readdirSync(join(root, 'resources/js'), { recursive: true })) {
        if (!file.endsWith('.vue')) continue;
        const source = read('resources/js/' + file);
        const dialogs = source.match(/<AppDialog\b[\s\S]*?<\/AppDialog>/g) ?? [];
        if (!dialogs.some((dialog) => /<(?:form|input|textarea|select|TextField|TripTextFields)\b/.test(dialog)))
            continue;
        if (exceptions.delete(file)) continue;
        assert.match(source, /\buse(?:Dialog|Editor)Draft\b/, file + ' needs useDialogDraft or a documented exception');
    }
    assert.deepEqual([...exceptions.keys()], [], 'remove unused exceptions');
    assert.doesNotMatch(read('resources/js/components/ui/AppDialog.vue'), /dialog-draft/);
});
