/**
 * The height lookup of a drawn route (`resources/js/map/terrain-heights.ts`) on the REAL terrain fixture: the same tiles the map
 * and the example trip's heights come from, decoded by the same WebP decoder the fixtures use.
 *
 * `tests/fixtures/terrain.mjs` is the reference: it reads the example trip's heights from the committed archive with its own
 * copy of the maths, and `tests/fixtures.test.mjs` pins its table. If the page's lookup gave a different height at the same
 * place, a drawn point would sit at another height than a recorded one in the same spot, so here every point of the example
 * trip must come out the same to the decimetre. Node runs the TypeScript source as it is (types are stripped).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import decodeWebp, { init as initDecoder } from '@jsquash/webp/decode.js';
import { PMTiles } from 'pmtiles';
import { createHeightSource } from '../resources/js/map/terrain-heights.ts';
import { exampleTripPoints } from './fixtures/generate.mjs';
import { sampleHeights, terrainArchive } from './fixtures/terrain.mjs';

const { path } = terrainArchive();
const file = readFileSync(path);
const archive = new PMTiles({
    getKey: () => path,
    getBytes: async (offset, length) => ({
        data: file.buffer.slice(file.byteOffset + offset, file.byteOffset + offset + length),
    }),
});
await initDecoder(
    await WebAssembly.compile(
        readFileSync(createRequire(import.meta.url).resolve('@jsquash/webp/codec/dec/webp_dec.wasm')),
    ),
);

/** The zoom the page reads at is the archive's highest (`TERRAIN_MAXZOOM`); here it is read from the archive itself. */
const ZOOM = (await archive.getHeader()).maxZoom;

/** A tile fetcher over the fixture, counting what it is asked for, as `engine.ts`'s does over the page's reader. */
function fixtureTiles() {
    const asked = [];
    return {
        asked,
        fetchTile: async (z, x, y) => {
            asked.push(`${z}/${x}/${y}`);
            const found = await archive.getZxy(z, x, y);
            return found ? decodeWebp(found.data) : null;
        },
    };
}

const tripPoints = exampleTripPoints({ spiked: false });

test('the zoom the lookup reads at is the highest the fixture has', async () => {
    assert.equal((await archive.getHeader()).maxZoom, ZOOM);
    assert.ok(ZOOM > 0);
});

test('every fifth point of the example trip gets the height the fixture table has for it', async () => {
    const points = tripPoints.filter((_, i) => i % 5 === 0);
    const expected = await sampleHeights(points, path);
    const { fetchTile } = fixtureTiles();
    const source = createHeightSource(fetchTile, ZOOM);

    const found = [];
    for (const { lon, lat } of points) found.push(await source.heightAt(lon, lat));

    assert.deepEqual(found, expected);
});

test('asks for each tile once, however many points fall in it', async () => {
    const { fetchTile, asked } = fixtureTiles();
    const source = createHeightSource(fetchTile, ZOOM);

    await Promise.all(tripPoints.slice(0, 600).map(({ lon, lat }) => source.heightAt(lon, lat)));
    const after = source.requests;
    await Promise.all(tripPoints.slice(0, 600).map(({ lon, lat }) => source.heightAt(lon, lat)));

    assert.equal(source.requests, after, 'the second pass asked for nothing');
    assert.equal(asked.length, after);
    assert.equal(new Set(asked).size, asked.length, 'no tile twice');
    assert.ok(after >= 1 && after <= 4, `a 600-point stretch lies in a few tiles, not ${after}`);
});

test('has no height at a place the archive has no tile for: unknown, not zero', async () => {
    const { fetchTile } = fixtureTiles();
    const source = createHeightSource(fetchTile, ZOOM);

    // Oslo and the middle of the Atlantic: the fixture covers a corner of Jotunheimen only.
    assert.equal(await source.heightAt(10.75, 59.91), null);
    assert.equal(await source.heightAt(-30, 40), null);
    assert.equal(await source.heightAt(Number.NaN, 61.5), null);
    assert.equal(await source.heightAt(8.8, 95), null);
});
