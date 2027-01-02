// The server draws the same place icons as the map, from a picture that is made by hand and committed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { placeIcons, SIZE } from '../bin/lib/place-icons.mjs';

test('the icons for mails and shared links are made from the icons of the map', () => {
    const made = JSON.parse(readFileSync('resources/map/place-icons.json', 'utf8'));
    const { kinds, colours, source } = placeIcons();
    assert.deepEqual(made, { size: SIZE, source, kinds, colours }, 'run `npm run place-icons`');
    const png = readFileSync('resources/map/place-icons.png');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [SIZE * kinds.length, SIZE]);
});

test('a place the server accepts has an icon', () => {
    const rust = readFileSync('src/http/handlers/api/route_plans.rs', 'utf8');
    const accepted = rust.slice(
        rust.indexOf('self.kind.as_str()'),
        rust.indexOf('.name', rust.indexOf('self.kind.as_str()')),
    );
    const kinds = [...accepted.matchAll(/"([a-z]+)"/g)].map(([, kind]) => kind);
    assert.deepEqual(new Set(kinds), new Set(placeIcons().kinds));
});
