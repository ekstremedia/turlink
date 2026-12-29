/**
 * The picture of where the weather radars cannot see (`bin/radar-mask.mjs`): that a block of it is the ground MET's grid has
 * there, that only blocks between two that differ are asked for, and that the picture says what was put in it. Nothing asks MET.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import { between, BLOCK, COLUMNS, draw, GRID, inNet, middleOf, placeOf, read, ROWS } from '../bin/radar-mask.mjs';
import { inNorway } from '../resources/js/map/coverage.ts';
import { chunksOf } from './unit/radar-pictures.ts';

/** `[column, row, lat, lon]` as MET's own file has them. */
const CELLS = [
    [0, 0, 71.78062, -8.08534],
    [1693, 0, 71.4483, 40.72637],
    [0, 2133, 53.31408, 3.10552],
    [1693, 2133, 53.13918, 28.36295],
    [500, 1200, 62.20715, 9.28397],
];

test('a cell is where the file says it is', () => {
    for (const [column, row, lat, lon] of CELLS) {
        const [north, east] = placeOf(column, row);
        assert.ok(Math.abs(north - lat) < 2e-5 && Math.abs(east - lon) < 5e-5, `${column}, ${row}: ${north}, ${east}`);
    }
});

test('a block is asked for by its middle cell, which is on the grid in the last one too', () => {
    assert.deepEqual(middleOf(0), placeOf(2, 2));
    assert.deepEqual(middleOf(COLUMNS + 1), placeOf(BLOCK + 2, BLOCK + 2));
    assert.deepEqual(middleOf(COLUMNS * ROWS - 1), placeOf(1692, 2132));
    assert.ok(1692 < GRID.columns && 2132 < GRID.rows);
});

test('a block between others is asked for only where they differ or say nothing', () => {
    const [left, right, below] = [0, 2, 2 * COLUMNS];
    const beside = 1;
    const under = COLUMNS;
    const middle = COLUMNS + 1;
    assert.ok([left, right, below].every(inNet) && ![beside, under, middle].some(inNet));
    assert.equal(between(beside, new Map()), undefined);
    assert.equal(
        between(
            beside,
            new Map([
                [left, true],
                [right, true],
            ]),
        ),
        true,
    );
    assert.equal(
        between(
            beside,
            new Map([
                [left, false],
                [right, false],
            ]),
        ),
        false,
    );
    assert.equal(
        between(
            beside,
            new Map([
                [left, true],
                [right, false],
            ]),
        ),
        undefined,
    );
    assert.equal(
        between(
            under,
            new Map([
                [left, true],
                [below, false],
            ]),
        ),
        undefined,
    );
    // At the edge of Norway one neighbour can be all there is.
    assert.equal(between(middle, new Map([[below, true]])), true);
    assert.equal(
        between(
            middle,
            new Map([
                [left, false],
                [right, false],
                [below, true],
            ]),
        ),
        undefined,
    );
});

/** Check the PNG structure and checksums, then compare the rows that different zlib versions can pack differently. */
function rowsOf(picture) {
    const chunks = chunksOf(Uint8Array.from(picture).buffer);
    assert.deepEqual(
        chunks.map((chunk) => chunk.name),
        ['IHDR', 'IDAT', 'IEND'],
    );
    assert.ok(chunks.every((chunk) => chunk.sound));
    assert.equal(chunks[2].data.length, 0);
    return inflateSync(chunks[1].data);
}

test('the picture gives back the blocks it was drawn from', () => {
    const white = [0, 7, 8, COLUMNS - 1, COLUMNS, 40_000, COLUMNS * ROWS - 1];
    const picture = draw(white, [1, 2, ...white]);
    assert.deepEqual([...read(picture)], white);
    assert.deepEqual([picture.readUInt32BE(16), picture.readUInt32BE(20), picture[24]], [COLUMNS, ROWS, 2]);
    // The first four blocks: not seen, seen, seen, and one that nobody asked about.
    assert.equal(rowsOf(picture)[1], 0b11_00_00_01);
});

test('the picture in the repository has grey for what is outside Norway alone', () => {
    const picture = readFileSync(new URL('../resources/radar/seen.png', import.meta.url));
    const norway = Array.from({ length: COLUMNS * ROWS }, (_, block) => block).filter((block) => {
        const [lat, lon] = middleOf(block);
        return inNorway(lon, lat);
    });
    const expected = draw(read(picture), norway);
    // The signature and the complete IHDR chunk precede the compressed rows.
    assert.deepEqual(picture.subarray(0, 33), expected.subarray(0, 33));
    assert.deepEqual(rowsOf(picture), rowsOf(expected));
});
