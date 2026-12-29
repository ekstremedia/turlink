#!/usr/bin/env node
/**
 * Makes `resources/radar/seen.png`: where in Norway MET's weather radars cannot see, for the radar on the map
 * (`src/support/radar/`).
 *
 * MET's grid says 0.0 both where it is dry and at places the radar never sees, and has nothing that tells them apart. Its
 * Nowcast does: `radar_coverage` is `no coverage` there. So the Nowcast is asked once for a net of places, and what it says is
 * kept as a picture with one pixel for each block of 5 by 5 cells of the grid: white is "not seen", black is seen, and grey is
 * outside Norway and was not asked for. First every second block each way (10 km), then the blocks between two that differ.
 *
 * Make it again with `--fresh` when MET gets a radar or takes one down (the server's log says so). Every answer is kept in
 * `target/`, so that a run that stopped goes on where it was, and only `--fresh` throws the old ones away. It asks MET some
 * thousand times, a new one every fifth of a second, which is what `laravel-yr` keeps to as well. `--check` asks 200 blocks
 * again and says how many differ from the picture, which it leaves alone.
 *
 * Usage (`YR_USER_AGENT` says who asks, as MET requires):
 *   node --env-file=.env bin/radar-mask.mjs [--check] [--fresh]
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { inNorway } from '../resources/js/map/coverage.ts';

/** MET's grid: cells of 1 km, `column` east from `WEST` and `row` south from `NORTH`, in metres of its Lambert projection. */
export const GRID = { columns: 1694, rows: 2134, west: -796_000, north: 1_125_000, cell: 1_000 };
/** The sides of a block, in cells. */
export const BLOCK = 5;
export const COLUMNS = Math.ceil(GRID.columns / BLOCK);
export const ROWS = Math.ceil(GRID.rows / BLOCK);

const PICTURE = fileURLToPath(new URL('../resources/radar/seen.png', import.meta.url));
const ANSWERS = fileURLToPath(new URL('../target/radar-mask.jsonl', import.meta.url));
const NOWCAST = 'https://api.met.no/weatherapi/nowcast/2.0/complete';
const BETWEEN_MS = 200;
const AGAIN = 200;

const RADIUS = 6_371_000;
const LAT = (63 * Math.PI) / 180;
const LON = 15;
const CONE = Math.sin(LAT);
const reach = (lat) => Math.tan(Math.PI / 4 + lat / 2) ** CONE;
const SCALE = (RADIUS * Math.cos(LAT) * reach(LAT)) / CONE;
const ORIGIN = SCALE / reach(LAT);

/** The `[lat, lon]` of the middle of a cell: the inverse of `+proj=lcc +lat_0=63 +lon_0=15 +lat_1=63 +lat_2=63 +R=6.371e+06`. */
export function placeOf(column, row) {
    const x = GRID.west + column * GRID.cell;
    const y = ORIGIN - (GRID.north - row * GRID.cell);
    const lat = 2 * Math.atan((SCALE / Math.hypot(x, y)) ** (1 / CONE)) - Math.PI / 2;
    return [(lat * 180) / Math.PI, LON + (Math.atan2(x, y) * 180) / Math.PI / CONE];
}

/** The place a block is asked for: its middle cell. (The grid's edge cuts one cell off the last blocks, never the middle.) */
export const middleOf = (block) => placeOf((block % COLUMNS) * BLOCK + 2, Math.floor(block / COLUMNS) * BLOCK + 2);

/** The blocks of the net that say what lies between them: a block's own neighbours in it, by which of its two numbers are odd. */
function around(block) {
    const [column, row] = [block % COLUMNS, Math.floor(block / COLUMNS)];
    const columns = column % 2 ? [column - 1, column + 1] : [column];
    const rows = row % 2 ? [row - 1, row + 1] : [row];
    return rows.flatMap((r) => columns.filter((c) => c < COLUMNS && r < ROWS).map((c) => r * COLUMNS + c));
}

/** Every second block each way. */
export const inNet = (block) => (block % COLUMNS) % 2 === 0 && Math.floor(block / COLUMNS) % 2 === 0;

/**
 * Whether a block between those of the net is unseen, by what `unseen` (block to boolean) knows of its neighbours: `undefined`
 * where they differ or none of them was asked, and it must be asked itself.
 */
export function between(block, unseen) {
    const said = new Set(around(block).flatMap((other) => (unseen.has(other) ? [unseen.get(other)] : [])));
    return said.size === 1 ? [...said][0] : undefined;
}

/** A line of the picture: four blocks to a byte, after the byte that says how it is packed. */
const STRIDE = 1 + Math.ceil(COLUMNS / 4);
/** Where a block is in the lines: its byte, and how far up in that. */
const spot = (block) => [
    Math.floor(block / COLUMNS) * STRIDE + 1 + ((block % COLUMNS) >> 2),
    6 - 2 * ((block % COLUMNS) & 3),
];

/** A picture of two bits for each block: white where `white` has it, black in the rest of `asked`, and grey where nobody asked. */
export function draw(white, asked) {
    const lines = Buffer.alloc(STRIDE * ROWS);
    const [unseen, known] = [new Set(white), new Set(asked)];
    for (let block = 0; block < COLUMNS * ROWS; block++) {
        const [at, up] = spot(block);
        lines[at] |= (unseen.has(block) ? 3 : known.has(block) ? 0 : 1) << up;
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(COLUMNS, 0);
    header.writeUInt32BE(ROWS, 4);
    header[8] = 2;
    const chunk = (name, data) => {
        const body = Buffer.concat([Buffer.from(name, 'latin1'), data]);
        const [length, check] = [Buffer.alloc(4), Buffer.alloc(4)];
        length.writeUInt32BE(data.length);
        check.writeUInt32BE(crc32(body));
        return Buffer.concat([length, body, check]);
    };
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(lines, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/** The white blocks of a picture `draw` made. */
export function read(picture) {
    const packed = [];
    for (let at = 8; at < picture.length; at += 12 + picture.readUInt32BE(at)) {
        const name = picture.toString('latin1', at + 4, at + 8);
        if (name === 'IDAT') packed.push(picture.subarray(at + 8, at + 8 + picture.readUInt32BE(at)));
    }
    const lines = inflateSync(Buffer.concat(packed));
    const white = new Set();
    for (let block = 0; block < COLUMNS * ROWS; block++) {
        const [at, up] = spot(block);
        if (((lines[at] >> up) & 3) === 3) white.add(block);
    }
    return white;
}

/**
 * Whether MET's Nowcast says that the radar does not see a block. A radar that is down for now (`temporarily unavailable`) does see
 * the place. An answer that is neither ends the run: a guess would become a claim on the map.
 */
async function ask(block, agent) {
    const [lat, lon] = middleOf(block).map((degrees) => degrees.toFixed(4));
    const response = await fetch(`${NOWCAST}?lat=${lat}&lon=${lon}`, {
        headers: { 'User-Agent': agent },
        signal: AbortSignal.timeout(20_000),
    });
    // The Nowcast ends at the borders of its own area, where it has no radar either.
    if (response.status === 422) return true;
    if (!response.ok) throw new Error(`MET answered ${response.status} for ${lat}, ${lon}`);
    const coverage = (await response.json()).properties?.meta?.radar_coverage;
    if (coverage === 'no coverage') return true;
    if (coverage === 'ok' || coverage === 'temporarily unavailable') return false;
    throw new Error(`MET answered with the coverage "${coverage}" for ${lat}, ${lon}`);
}

/** Asks for each of `blocks`, a new one every `BETWEEN_MS`, and hands every answer to `take`. */
async function askAll(blocks, agent, take) {
    const running = new Set();
    let failed = null;
    for (const [i, block] of blocks.entries()) {
        if (failed) break;
        const one = ask(block, agent)
            // One more try for a line that broke; what MET refuses, it refuses again, and that ends the run.
            .catch(async (error) => {
                if (error.message.startsWith('MET answered')) throw error;
                await new Promise((resolve) => setTimeout(resolve, 5_000));
                return ask(block, agent);
            })
            .then((unseen) => take(block, unseen))
            .catch((error) => (failed ??= error))
            .finally(() => running.delete(one));
        running.add(one);
        if (i % 500 === 499) console.log(`  ${i + 1} of ${blocks.length}`);
        await new Promise((resolve) => setTimeout(resolve, BETWEEN_MS));
    }
    await Promise.all(running);
    if (failed) throw failed;
}

async function main(args) {
    const agent = process.env.YR_USER_AGENT;
    if (!agent) throw new Error('YR_USER_AGENT must say who asks. Run it as node --env-file=.env bin/radar-mask.mjs');
    const norway = Array.from({ length: COLUMNS * ROWS }, (_, block) => block).filter((block) => {
        const [lat, lon] = middleOf(block);
        return inNorway(lon, lat);
    });

    if (args.includes('--check')) {
        const white = read(readFileSync(PICTURE));
        const some = norway.toSorted(() => Math.random() - 0.5).slice(0, AGAIN);
        const differ = [];
        await askAll(some, agent, (block, unseen) => unseen !== white.has(block) && differ.push(block));
        console.log(`${differ.length} of ${some.length} blocks differ from the picture.`);
        for (const block of differ)
            console.log(
                `  ${middleOf(block)
                    .map((degrees) => degrees.toFixed(2))
                    .join(', ')}`,
            );
        return;
    }

    if (args.includes('--fresh')) rmSync(ANSWERS, { force: true });
    mkdirSync(dirname(ANSWERS), { recursive: true });
    const kept = existsSync(ANSWERS) ? readFileSync(ANSWERS, 'utf8').split('\n').filter(Boolean) : [];
    const unseen = new Map(kept.map((line) => JSON.parse(line)));
    const take = (block, is) => {
        unseen.set(block, is);
        appendFileSync(ANSWERS, `${JSON.stringify([block, is])}\n`);
    };
    const net = norway.filter((block) => inNet(block) && !unseen.has(block));
    console.log(`${net.length} blocks 10 km apart`);
    await askAll(net, agent, take);
    const rest = norway.filter((block) => !inNet(block));
    const unsure = rest.filter((block) => between(block, unseen) === undefined && !unseen.has(block));
    console.log(`${unsure.length} blocks between them that must be asked`);
    // What the net says of the others is read before the answers for these come in between.
    const inferred = rest.filter((block) => !unseen.has(block) && between(block, unseen) === true);
    await askAll(unsure, agent, take);

    const white = [...inferred, ...norway.filter((block) => unseen.get(block))];
    mkdirSync(dirname(PICTURE), { recursive: true });
    writeFileSync(PICTURE, draw(white, norway));
    console.log(
        `${white.length} of ${norway.length} blocks in Norway are not seen. Written to resources/radar/seen.png`,
    );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
