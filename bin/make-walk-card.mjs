// Redraw the reusable ground of a live walk's social card with `node bin/make-walk-card.mjs`.
// The contours are decorative, identical on every walk. Only the server draws the published line.
import { readFileSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { chromium } from '@playwright/test';

const width = 1200;
const height = 630;
const file = 'resources/map/walk-card.png';

// Render the same brand as the site. Only its coverage is needed for the palette below.
const mark = readFileSync('resources/js/components/ui/BrandMark.vue', 'utf8').match(/<svg[^>]*>([\s\S]*?)<\/svg/)[1];
const font = readFileSync('public/fonts/manrope-700.woff2').toString('base64');
const browser = await chromium.launch({ executablePath: process.env.CHROME });
const coverage = await (async () => {
    try {
        const page = await browser.newPage({ viewport: { width, height } });
        await page.setContent(`<style>
            @font-face{font-family:Manrope;font-weight:700;src:url(data:font/woff2;base64,${font})}
            body{background:black;margin:0;display:flex;align-items:center;justify-content:center;gap:12px;height:126px;
                 font:700 48px Manrope;letter-spacing:-.035em;color:white;--logo-cut:black}
            svg{width:70px}
        </style><svg viewBox="0 0 50 40" fill="none">${mark}</svg>TurLink`);
        await page.evaluate(() => document.fonts.ready);
        const image = await page.screenshot({ clip: { x: 450, y: 0, width: 300, height: 126 } });
        return await page.evaluate(async (image) => {
            const picture = new Image();
            picture.src = 'data:image/png;base64,' + image;
            await picture.decode();
            const canvas = document.createElement('canvas');
            const pen = canvas.getContext('2d');
            pen.drawImage(picture, 0, 0);
            return Array.from(pen.getImageData(0, 0, 300, 126).data.filter((_, index) => index % 4 === 0));
        }, image.toString('base64'));
    } finally {
        await browser.close();
    }
})();

// Curved bands and index contours fade into the centre, leaving the walk on quiet ground.
function terrain(x, y) {
    const u = x + 28 * Math.sin(y / 67) + 8 * Math.sin((2 * y + x) / 43);
    const v = y + 35 * Math.sin(x / 96) + 12 * Math.sin((x - y) / 39);
    return (
        (Math.sin(u / 123) + Math.cos(v / 113) + 0.5 * Math.sin((u + v) / 69) + 0.25 * Math.cos((u - 2 * v) / 102)) * 8
    );
}
const palette = [];
function shades(from, to) {
    for (let n = 0; n < 16; n++) palette.push(...from.map((v, i) => Math.round(v + ((to[i] - v) * n) / 15)));
}
shades([8, 31, 25], [53, 104, 83]);
shades([12, 42, 34], [255, 191, 92]);
shades([12, 42, 34], [245, 248, 242]);
const rows = Buffer.alloc((width + 1) * height);
for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
        const z = terrain(x, y);
        const band = Math.round(z);
        const edge = Math.min(1, Math.abs(x - width / 2) / 480);
        const slope = Math.hypot(terrain(x + 1, y) - z, terrain(x, y + 1) - z);
        const line = Math.max(0, 1 - Math.abs(z - band) / Math.max(0.001, slope));
        const fill = 2 + Math.floor((band + 20) / 12);
        let ink = Math.round(fill + line * (band % 5 === 0 ? 10 : 6) * (0.32 + 0.68 * edge));
        if (x >= 450 && x < 750 && y < 126) {
            const alpha = coverage[y * 300 + x - 450];
            if (alpha) ink = (x < 555 ? 16 : 32) + Math.round(alpha / 17);
        }
        rows[y * (width + 1) + 1 + x] = ink;
    }
}

// An indexed PNG leaves room for the route colours. The server can copy these rows unchanged.
function chunk(type, data) {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const size = Buffer.alloc(4);
    const check = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, check]);
}
const header = Buffer.alloc(13);
header.writeUInt32BE(width);
header.writeUInt32BE(height, 4);
header.set([8, 3], 8);
writeFileSync(
    file,
    Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'),
        chunk('IHDR', header),
        chunk('PLTE', Buffer.from(palette)),
        chunk('IDAT', deflateSync(rows, { level: 9 })),
        chunk('IEND', Buffer.alloc(0)),
    ]),
);
