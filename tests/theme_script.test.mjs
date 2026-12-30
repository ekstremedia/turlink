/**
 * The one inline script of a page (`resources/views/partials/theme.html`), run as it is against a made-up document: which
 * theme the page is painted in. It follows the device until the visitor chooses, a saved choice wins
 * over the device, and a browser that refuses storage or has no `matchMedia` still gets a theme. The same script in a real
 * browser is `tests/browser/theme.spec.ts`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const source = readFileSync(new URL('../resources/views/partials/theme.html', import.meta.url), 'utf8');
const script = JSDOM.fragment(source).querySelector('script').textContent;

/** Runs the script in a page of its own. `light` is the device's setting, `null` a browser without `matchMedia`. */
function page({ light = false, stored = {}, blocked = false } = {}) {
    const root = { dataset: { theme: 'dark' } };
    const meta = { content: '#081f19' };
    const listeners = {};
    const media = {
        matches: light === true,
        addEventListener: (type, listener) => (listeners[`media.${type}`] = listener),
    };
    const refuse = () => {
        throw new Error('storage is blocked');
    };
    const store = { ...stored };
    const window = {};
    if (light !== null) window.matchMedia = () => media;
    const document = {
        documentElement: root,
        querySelector: () => meta,
        addEventListener: (type, listener) => (listeners[type] = listener),
    };
    const context = { window, document, matchMedia: window.matchMedia };
    Object.defineProperty(context, 'localStorage', {
        get: () =>
            blocked
                ? refuse()
                : { getItem: (key) => store[key] ?? null, setItem: (key, value) => (store[key] = value) },
    });
    vm.runInNewContext(script, context);
    return {
        theme: () => root.dataset.theme,
        colour: () => meta.content,
        stored: () => store['turlink-theme'],
        /** The device goes light or dark while the page is open. */
        device(value) {
            media.matches = value;
            listeners['media.change']?.();
        },
        /** A press of the theme button. */
        press() {
            listeners.click({ target: { closest: () => ({}) } });
        },
    };
}

test('a new visitor gets the theme of the device, and the browser chrome its colour', () => {
    assert.equal(page({ light: false }).theme(), 'dark');
    assert.equal(page({ light: false }).colour(), '#081f19');
    assert.equal(page({ light: true }).theme(), 'light');
    assert.equal(page({ light: true }).colour(), '#e9f0e8');
    // Nothing is stored for a visitor who has chosen nothing.
    assert.equal(page({ light: true }).stored(), undefined);
});

test('a page that is open follows the device when it changes', () => {
    const open = page({ light: false });
    open.device(true);
    assert.equal(open.theme(), 'light');
    open.device(false);
    assert.equal(open.theme(), 'dark');
});

test('a saved choice wins over the device, and stays when the device changes', () => {
    for (const [choice, light] of [
        ['dark', true],
        ['light', false],
    ]) {
        const open = page({ light, stored: { 'turlink-theme': choice } });
        assert.equal(open.theme(), choice);
        open.device(!light);
        open.device(light);
        assert.equal(open.theme(), choice);
    }
});

test('a stored value that is neither theme is no choice', () => {
    assert.equal(page({ light: true, stored: { 'turlink-theme': 'system' } }).theme(), 'light');
});

test('the button switches from what is shown, remembers it, and the device no longer decides', () => {
    const open = page({ light: true });
    open.press();
    assert.equal(open.theme(), 'dark');
    assert.equal(open.stored(), 'dark');
    open.device(false);
    open.device(true);
    assert.equal(open.theme(), 'dark');
    open.press();
    assert.equal(open.theme(), 'light');
    assert.equal(open.stored(), 'light');
});

test('without storage the page follows the device, and a press still holds for the page', () => {
    const open = page({ light: true, blocked: true });
    assert.equal(open.theme(), 'light');
    open.press();
    assert.equal(open.theme(), 'dark');
    open.device(true);
    assert.equal(open.theme(), 'dark');
});

test('a browser without matchMedia gets the dark theme', () => {
    assert.equal(page({ light: null }).theme(), 'dark');
});

test('the script stays under the landing page limit of 700 bytes', () => {
    assert.ok(script.length < 699, `${script.length} bytes`);
});
