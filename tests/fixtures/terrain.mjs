/**
 * Heights from TurLink's own terrain tiles, for the example trip.
 *
 *     node tests/fixtures/terrain.mjs          write tests/fixtures/example-terrain.json
 *
 * The example trip's path is a random walk (`generate.mjs`), so before this its heights were an
 * invented smooth profile (984-1650 m) with no relation to the ground under the path: in 3D the line
 * would float above the valley or sink into the hill. Here the height of every point is read from the
 * committed terrain fixture (`tests/fixtures/tiles/terrain-*.pmtiles`, Terrarium-encoded WebP,
 * z12 at the highest), so the trip sits on the terrain the map shows.
 *
 * Reading a WebP needs a decoder, and `generate.mjs` is synchronous and reads nothing but the
 * seed. So the sampling is this separate, asynchronous step, and its answer is committed as
 * `example-terrain.json`, one height per point; `generate.mjs` reads that file. `tests/fixtures.test.mjs`
 * runs the sampling again and fails if the committed file differs, so the file is always what the
 * tiles and the path say, on any machine: nothing here depends on the clock or the platform (the maths
 * is `asinh`, `tan`, `floor` and arithmetic, which V8 computes itself, and heights are rounded to 0.1 m).
 *
 * The decoder is `@jsquash/webp` (libwebp as WebAssembly, no native binary), which kart3d also uses.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import decodeWebp, { init as initDecoder } from '@jsquash/webp/decode.js';
import { PMTiles } from 'pmtiles';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/** Where the sampled heights are committed, relative to the repository root. */
export const TERRAIN_TABLE_PATH = 'tests/fixtures/example-terrain.json';
const TILES_DIR = 'tests/fixtures/tiles';

let decoderReady;
/** Loads the WebAssembly decoder once. Its glue code cannot find its own file from every layout, so it is handed over compiled. */
function ensureDecoder() {
    decoderReady ??= (async () => {
        const wasm = createRequire(import.meta.url).resolve('@jsquash/webp/codec/dec/webp_dec.wasm');
        await initDecoder(await WebAssembly.compile(readFileSync(wasm)));
    })();
    return decoderReady;
}

/** The newest `terrain-YYYY-MM.pmtiles` in the fixture directory. */
export function terrainArchive() {
    const names = readdirSync(join(ROOT, TILES_DIR)).filter((name) => /^terrain-\d{4}-\d{2}\.pmtiles$/.test(name));
    if (names.length === 0) throw new Error(`no terrain-*.pmtiles in ${TILES_DIR}`);
    return { name: names.sort().at(-1), path: join(ROOT, TILES_DIR, names.sort().at(-1)) };
}

/** A PMTiles reader over a file read into memory (the fixtures are 2 MB). */
function archiveOf(path) {
    const file = readFileSync(path);
    return new PMTiles({
        getKey: () => path,
        getBytes: async (offset, length) => ({
            data: file.buffer.slice(file.byteOffset + offset, file.byteOffset + offset + length),
        }),
    });
}

/** Elevation in metres from a Terrarium pixel. */
const terrarium = (data, at) => data[at] * 256 + data[at + 1] + data[at + 2] / 256 - 32768;

/**
 * The height at each `{ lat, lon }` of `points`, in metres rounded to 0.1, read from the terrain at
 * the archive's highest zoom and interpolated between the four nearest pixels. A point whose tile is
 * not in the archive is an error: the example trip must lie inside the fixture.
 */
export async function sampleHeights(points, archivePath = terrainArchive().path) {
    await ensureDecoder();
    const archive = archiveOf(archivePath);
    const { maxZoom } = await archive.getHeader();
    const tiles = new Map();

    async function tile(x, y) {
        const key = `${x}/${y}`;
        if (!tiles.has(key)) {
            const found = await archive.getZxy(maxZoom, x, y);
            if (!found) throw new Error(`the terrain fixture has no tile z${maxZoom}/${x}/${y}`);
            const image = await decodeWebp(found.data);
            tiles.set(key, image);
        }
        return tiles.get(key);
    }

    const scale = 2 ** maxZoom;
    const heights = [];
    for (const { lat, lon } of points) {
        // Web Mercator: the tile and the position inside it, in pixels.
        const x = ((lon + 180) / 360) * scale;
        const y = ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * scale;
        const { width, height, data } = await tile(Math.floor(x), Math.floor(y));
        // Pixel centres are half a pixel in; step back half a pixel to interpolate between four of them.
        const u = (x - Math.floor(x)) * width - 0.5;
        const v = (y - Math.floor(y)) * height - 0.5;
        const [u0, v0] = [Math.floor(u), Math.floor(v)];
        const [fu, fv] = [u - u0, v - v0];
        const pixel = (col, row) =>
            terrarium(
                data,
                (Math.min(height - 1, Math.max(0, row)) * width + Math.min(width - 1, Math.max(0, col))) * 4,
            );
        const top = pixel(u0, v0) * (1 - fu) + pixel(u0 + 1, v0) * fu;
        const bottom = pixel(u0, v0 + 1) * (1 - fu) + pixel(u0 + 1, v0 + 1) * fu;
        heights.push(Math.round((top * (1 - fv) + bottom * fv) * 10) / 10);
    }
    return heights;
}

/** The committed table, as text: the heights wrapped at 16 a line so a change reads as a diff. */
export function renderTable(heights, archiveName) {
    const lines = [];
    for (let i = 0; i < heights.length; i += 16) lines.push(`        ${heights.slice(i, i + 16).join(', ')}`);
    return `{
    "about": "One height in metres for each point of the example trip (tests/fixtures/gpx/jotunheimen.gpx), read from the terrain fixture by tests/fixtures/terrain.mjs. Do not edit by hand: run \\"node tests/fixtures/terrain.mjs\\".",
    "terrain": "${archiveName}",
    "count": ${heights.length},
    "heights": [
${lines.join(',\n')}
    ]
}
`;
}

/** Writes the table for the example trip's points as `generate.mjs` makes them. */
async function main() {
    const { exampleTripPoints } = await import('./generate.mjs');
    const { name, path } = terrainArchive();
    const heights = await sampleHeights(exampleTripPoints({ spiked: false }), path);
    writeFileSync(join(ROOT, TERRAIN_TABLE_PATH), renderTable(heights, name));
    console.log(`wrote ${TERRAIN_TABLE_PATH}: ${heights.length} heights from ${name}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
