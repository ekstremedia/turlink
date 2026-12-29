/**
 * The strip's key on the map shows the colours the server draws the radar's pictures in (R54): `--radar-*` in
 * `resources/css/map-tokens.css` and `PALETTE` in `src/support/radar/picture.rs` are the same. The veil that the pictures have where no radar
 * sees is not in the key: no client draws it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('the key has the colours of the pictures', () => {
    const palette = read('src/support/radar/picture.rs').match(/const PALETTE[^=]+= \[\n([\s\S]+?)\n\];/)[1];
    const drawn = [...palette.matchAll(/\[(\d+), (\d+), (\d+), (\d+)\]/g)].map((colour) => colour.slice(1).map(Number));
    const tokens = Object.fromEntries(
        [...read('resources/css/map-tokens.css').matchAll(/--radar-([\w-]+): #([\da-f]{8});/g)].map(([, name, hex]) => [
            name,
            [...Buffer.from(hex, 'hex')],
        ]),
    );
    // The last is what nobody has asked about: it cannot be seen, and is not taken for dry (`UNKNOWN` in the same file).
    // The last is white: over the light map it changes no shade, and black would show where the picture ends.
    const veil = drawn[4];
    assert.deepEqual(drawn, [[0, 0, 0, 0], tokens[1], tokens[2], tokens[3], veil, [255, 255, 255, 1]]);
    assert.deepEqual(Object.keys(tokens), ['1', '2', '3']);
    // A pixel is told by its opacity (`STRONG` in `resources/js/radar/model.ts`): the veil is light, precipitation is not.
    for (const level of [1, 2, 3]) assert.ok(tokens[level][3] >= 128, `--radar-${level} is too light`);
    assert.ok(veil[3] > 1 && veil[3] < 128, 'what no radar sees cannot be told from the rest');
});
