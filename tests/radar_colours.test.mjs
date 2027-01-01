/**
 * The strip's key on the map shows the colours the server draws the radar's pictures in (R54): `--radar-*` in
 * `resources/css/map-tokens.css` and `PALETTE` in `src/support/radar/picture.rs` are the same. The veil that the pictures have where no radar
 * sees is not in the key: no client draws it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

/** `--radar-*` by name: red, green, blue and opacity. */
const tokens = Object.fromEntries(
    [...read('resources/css/map-tokens.css').matchAll(/--radar-([\w-]+): #([\da-f]{8});/g)].map(([, name, hex]) => [
        name,
        [...Buffer.from(hex, 'hex')],
    ]),
);

test('the key has the colours of the pictures', () => {
    const palette = read('src/support/radar/picture.rs').match(/const PALETTE[^=]+= \[\n([\s\S]+?)\n\];/)[1];
    const drawn = [...palette.matchAll(/\[(\d+), (\d+), (\d+), (\d+)\]/g)].map((colour) => colour.slice(1).map(Number));
    // The last is what nobody has asked about: it cannot be seen, and is not taken for dry (`UNKNOWN` in the same file).
    // The last is white: over the light map it changes no shade, and black would show where the picture ends.
    const veil = drawn[4];
    assert.deepEqual(drawn, [[0, 0, 0, 0], tokens[1], tokens[2], tokens[3], veil, [255, 255, 255, 1]]);
    assert.deepEqual(Object.keys(tokens), ['1', '2', '3']);
    // A pixel is told by its opacity (`STRONG` in `resources/js/radar/model.ts`): the veil is light, precipitation is not.
    for (const level of [1, 2, 3]) assert.ok(tokens[level][3] >= 128, `--radar-${level} is too light`);
    assert.ok(veil[3] > 1 && veil[3] < 128, 'what no radar sees cannot be told from the rest');
});

/** What a screen shows of `colour` over `ground`, as WCAG's relative luminance. */
function luminance(colour, ground) {
    const opacity = colour[3] / 255;
    const [red, green, blue] = [0, 1, 2].map((at) => {
        const shown = (colour[at] * opacity + ground[at] * (1 - opacity)) / 255;
        return shown <= 0.04045 ? shown / 12.92 : ((shown + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
const contrast = (one, other) => (Math.max(one, other) + 0.05) / (Math.min(one, other) + 0.05);

test('the three strengths are told apart without their hues', () => {
    // A blue and a purple of the same lightness are one colour to somebody who is colour blind, and heavy rain is what a walker
    // most needs to see (WCAG 1.4.1). The grounds: the map's paper, the key's, forest, water and bare rock.
    for (const ground of ['e8eedd', 'f4f8ee', 'c3d9b0', 'b9d8e8', 'd9d6cb']) {
        const under = [...Buffer.from(ground, 'hex')];
        const [light, moderate, heavy] = [1, 2, 3].map((level) => luminance(tokens[level], under));
        assert.ok(contrast(light, moderate) >= 2, `light and moderate over #${ground}`);
        assert.ok(contrast(moderate, heavy) >= 3, `moderate and heavy over #${ground}`);
        assert.ok(light > moderate && moderate > heavy, 'more rain is darker');
    }
});
