// Draws the map's own icon sprite: a PNG plus the JSON index MapLibre reads, at 1x and 2x.
//
//   node resources/map/sprite.mjs        (or: npm run map, which also writes the style)
//
// The icons are drawn here as plain shapes on a 16 x 16 grid, so the sprite has no third-party
// artwork and no licence of its own, and no image tool is needed to change one. Output:
// public/map/sprites/outdoor.{json,png} and outdoor@2x.{json,png}, referenced by the style
// (resources/map/style.mjs). The PNG bytes depend on the zlib version, so tests check the
// sprite's structure and not a byte-for-byte rebuild.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, crc32 } from 'node:zlib';

/** The icon grid, in drawing units. Each icon is drawn inside it with a 1 unit margin. */
export const GRID = 16;

const INK = [0x5a, 0x3e, 0x2b, 255];
const WHITE = [255, 255, 255, 255];
const RED = [0xc0, 0x39, 0x2b, 255];
const BLUE = [0x2a, 0x6f, 0xb0, 255];
const GREEN = [0x3d, 0x7a, 0x3a, 255];

/**
 * The icons: name -> shapes, painted in order. A shape is a `polygon` (points in grid units,
 * even-odd fill), a `circle` or a `ring`, each with a colour.
 */
export const ICONS = {
    // A summit: a mountain with a lighter snow cap.
    peak: [
        {
            polygon: [
                [8, 2],
                [15, 14],
                [1, 14],
            ],
            color: INK,
        },
        {
            polygon: [
                [8, 2],
                [10.4, 6.2],
                [8.6, 5.4],
                [7.6, 6.4],
                [5.6, 6],
            ],
            color: WHITE,
        },
    ],
    // A staffed or unstaffed cabin: a house with a door.
    hut: [
        {
            polygon: [
                [8, 2],
                [15, 8],
                [13, 8],
                [13, 14],
                [3, 14],
                [3, 8],
                [1, 8],
            ],
            color: RED,
        },
        {
            polygon: [
                [6.5, 14],
                [6.5, 9.5],
                [9.5, 9.5],
                [9.5, 14],
            ],
            color: WHITE,
        },
    ],
    // A tent.
    camp: [
        {
            polygon: [
                [8, 2.5],
                [15, 14],
                [1, 14],
            ],
            color: GREEN,
        },
        {
            polygon: [
                [8, 7.5],
                [11, 14],
                [5, 14],
            ],
            color: WHITE,
        },
    ],
    // A shelter: a roof on two posts.
    shelter: [
        {
            polygon: [
                [1, 8],
                [8, 2],
                [15, 8],
            ],
            color: RED,
        },
        {
            polygon: [
                [3, 8],
                [4.5, 8],
                [4.5, 14],
                [3, 14],
            ],
            color: INK,
        },
        {
            polygon: [
                [11.5, 8],
                [13, 8],
                [13, 14],
                [11.5, 14],
            ],
            color: INK,
        },
    ],
    // A viewpoint: an eye.
    viewpoint: [
        {
            polygon: [
                [1, 8],
                [4, 4.5],
                [8, 3.5],
                [12, 4.5],
                [15, 8],
                [12, 11.5],
                [8, 12.5],
                [4, 11.5],
            ],
            color: BLUE,
        },
        { circle: [8, 8, 3.2], color: WHITE },
        { circle: [8, 8, 1.7], color: BLUE },
    ],
    // Parking: a blue square with a P.
    parking: [
        {
            polygon: [
                [1.5, 1.5],
                [14.5, 1.5],
                [14.5, 14.5],
                [1.5, 14.5],
            ],
            color: BLUE,
        },
        {
            polygon: [
                [5, 3.5],
                [9.2, 3.5],
                [11.5, 5.2],
                [11.5, 7.6],
                [9.2, 9.3],
                [7, 9.3],
                [7, 12.5],
                [5, 12.5],
            ],
            color: WHITE,
        },
        {
            polygon: [
                [7, 5.2],
                [8.8, 5.2],
                [9.5, 6.4],
                [8.8, 7.6],
                [7, 7.6],
            ],
            color: BLUE,
        },
    ],
    // Information: a white i on a blue disc.
    info: [
        { circle: [8, 8, 6.5], color: BLUE },
        { circle: [8, 4.8, 1.2], color: WHITE },
        {
            polygon: [
                [7, 7],
                [9, 7],
                [9, 12],
                [7, 12],
            ],
            color: WHITE,
        },
    ],
};

/** Points of a circle, so circles go through the same polygon test as everything else. */
function circlePolygon([cx, cy, r], steps = 48) {
    return Array.from({ length: steps }, (_, i) => {
        const angle = (i / steps) * Math.PI * 2;

        return [cx + Math.cos(angle) * r, cy + Math.sin(angle) * r];
    });
}

/** Even-odd point-in-polygon test. */
function contains(polygon, x, y) {
    let inside = false;

    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [xi, yi] = polygon[i];
        const [xj, yj] = polygon[j];

        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
            inside = !inside;
        }
    }

    return inside;
}

/**
 * Rasterises one icon to RGBA, `scale` pixels per grid unit, with 4 x 4 samples per pixel for
 * smooth edges. Returns `{ width, height, rgba }`.
 */
export function render(shapes, scale) {
    const size = GRID * scale;
    const rgba = new Uint8Array(size * size * 4);
    const samples = 4;
    const polygons = shapes.map((shape) => ({
        points: (shape.polygon ?? circlePolygon(shape.circle)).map(([x, y]) => [x * scale, y * scale]),
        color: shape.color,
    }));

    for (let py = 0; py < size; py++) {
        for (let px = 0; px < size; px++) {
            // Accumulate premultiplied colour over the sub-samples, shape by shape.
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 0;

            for (let sy = 0; sy < samples; sy++) {
                for (let sx = 0; sx < samples; sx++) {
                    const x = px + (sx + 0.5) / samples;
                    const y = py + (sy + 0.5) / samples;
                    let top = null;

                    for (const polygon of polygons) {
                        if (contains(polygon.points, x, y)) {
                            top = polygon.color;
                        }
                    }
                    if (top) {
                        r += top[0];
                        g += top[1];
                        b += top[2];
                        a += 1;
                    }
                }
            }

            const offset = (py * size + px) * 4;
            const covered = samples * samples;

            if (a > 0) {
                rgba[offset] = Math.round(r / a);
                rgba[offset + 1] = Math.round(g / a);
                rgba[offset + 2] = Math.round(b / a);
                rgba[offset + 3] = Math.round((a / covered) * 255);
            }
        }
    }

    return { width: size, height: size, rgba };
}

/** A PNG file from RGBA pixels (8 bits per channel, no interlacing). */
export function encodePng(width, height, rgba) {
    const chunk = (type, data) => {
        const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
        const length = Buffer.alloc(4);
        const checksum = Buffer.alloc(4);

        length.writeUInt32BE(data.length);
        checksum.writeUInt32BE(crc32(body));

        return Buffer.concat([length, body, checksum]);
    };
    const header = Buffer.alloc(13);

    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA, deflate, no filter method, not interlaced

    // Every scanline starts with a filter byte; 0 means the bytes are stored as they are.
    const rows = Buffer.alloc((width * 4 + 1) * height);

    for (let y = 0; y < height; y++) {
        rows.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
    }

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(rows, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}

/**
 * The sprite at `pixelRatio`: all icons in one row, 1 px apart, and the index of where each is.
 * `index` is what MapLibre reads from `<name>.json`; `png` is `<name>.png`.
 */
export function buildSprite(pixelRatio) {
    const names = Object.keys(ICONS);
    const cell = GRID * pixelRatio;
    const gap = pixelRatio;
    const width = names.length * (cell + gap);
    const rgba = new Uint8Array(width * cell * 4);
    const index = {};

    names.forEach((name, i) => {
        const icon = render(ICONS[name], pixelRatio);
        const x = i * (cell + gap);

        for (let row = 0; row < cell; row++) {
            rgba.set(icon.rgba.subarray(row * cell * 4, (row + 1) * cell * 4), (row * width + x) * 4);
        }
        index[name] = { x, y: 0, width: cell, height: cell, pixelRatio };
    });

    return { index, png: encodePng(width, cell, rgba) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const out = join(dirname(fileURLToPath(import.meta.url)), '../../public/map/sprites');

    mkdirSync(out, { recursive: true });
    for (const [suffix, ratio] of [
        ['', 1],
        ['@2x', 2],
    ]) {
        const { index, png } = buildSprite(ratio);

        writeFileSync(join(out, `outdoor${suffix}.json`), `${JSON.stringify(index, null, 2)}\n`);
        writeFileSync(join(out, `outdoor${suffix}.png`), png);
    }
    console.log(`wrote ${out}`);
}
