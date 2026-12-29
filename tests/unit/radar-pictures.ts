// A made-up precipitation radar for the unit, component and browser tests: a list as our server answers it, and a small picture with
// the palette of `src/support/radar/picture.rs`.
import { crc32, deflateSync } from 'node:zlib';

/** 03:12 in Norway on 26 December: the newest picture is from 03:05, seven minutes ago. */
export const NOW = Date.parse('2026-12-26T02:12:00Z');
const MINUTE = 60_000;

/** Red, green, blue and opacity, by what a pixel says: dry, light, moderate, heavy, not seen, and outside Norway. */
const PALETTE = [
    [0, 0, 0, 0],
    [61, 155, 224, 191],
    [26, 84, 166, 209],
    [122, 31, 156, 224],
    [107, 112, 118, 46],
    [255, 255, 255, 1],
];

const chunk = (name: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(name, 'latin1'), data]);
    const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    length.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, sum]);
};

/** A picture `width` by `height`, as the server writes them: four bits for each pixel, and a palette. */
export function png(width: number, height: number, pixel: (x: number, y: number) => number): ArrayBuffer {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header.set([4, 3, 0, 0, 0], 8);
    const row = 1 + Math.ceil(width / 2);
    const lines = Buffer.alloc(row * height);
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++) lines[y * row + 1 + (x >> 1)]! |= pixel(x, y) << (x % 2 ? 0 : 4);
    const file = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', header),
        chunk('PLTE', Uint8Array.from(PALETTE.flatMap((colour) => colour.slice(0, 3)))),
        chunk('tRNS', Uint8Array.from(PALETTE.map((colour) => colour[3]!))),
        chunk('IDAT', deflateSync(lines)),
        chunk('IEND', new Uint8Array()),
    ]);
    return new Uint8Array(file).buffer;
}

/** The chunks of a PNG, each with whether its number is right. */
export function chunksOf(file: ArrayBuffer) {
    const bytes = Buffer.from(file);
    const chunks: Array<{ name: string; data: Buffer; sound: boolean }> = [];
    for (let at = 8; at < bytes.length;) {
        const length = bytes.readUInt32BE(at);
        const data = bytes.subarray(at + 8, at + 8 + length);
        chunks.push({
            name: bytes.toString('latin1', at + 4, at + 8),
            data,
            sound: crc32(bytes.subarray(at + 4, at + 8 + length)) === bytes.readUInt32BE(at + 8 + length),
        });
        at += length + 12;
    }
    return chunks;
}

/** The bounds of the made-up pictures: ten degrees each way, a pixel for each tenth of a degree of longitude. */
const BOUNDS = [5, 58, 15, 66];

export const urlAt = (minutes: number, now = NOW) =>
    `/api/radar/${new Date(now - minutes * MINUTE).toISOString().replace(/[-:]|\.\d+/g, '')}.png`;

/** The pictures from `minutes` ago, oldest first. */
export const picturesAt = (...minutes: number[]) => picturesFrom(NOW, minutes);
const picturesFrom = (now: number, minutes: number[]) =>
    minutes.map((ago) => ({ time: new Date(now - ago * MINUTE).toISOString(), url: urlAt(ago, now) }));

const HOUR = [67, 62, 57, 52, 47, 42, 37, 32, 27, 22, 17, 12, 7];

export const answer = (more: Record<string, unknown> = {}, now = NOW) => ({
    state: 'ok',
    pictures: picturesFrom(now, HOUR),
    bounds: BOUNDS,
    next: new Date(now + 4 * MINUTE).toISOString(),
    ...more,
});
