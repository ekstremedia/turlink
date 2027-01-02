// Draws the place icons of the map for the pictures that the server makes, in mails and for shared links. The source is
// `resources/js/place-icons.ts`, so that a parking place looks the same everywhere. Run it by hand (`npm run
// place-icons`) after changing an icon or a colour. The result is committed, so neither a build nor the server needs a
// browser, and `tests/place-icons.test.mjs` fails when it is out of date.
//
//   resources/map/place-icons.png    one white icon after the other on black, each `size` pixels square
//   resources/map/place-icons.json   their order and colours, and which drawings they were made from
//
// The drawing is done by Chromium (`$CHROME`, the headless shell, or Playwright's own), so it needs no image library.
import { writeFileSync } from 'node:fs';
import { format } from 'node:util';
import { chromium } from '@playwright/test';
import { placeIcons, SIZE } from './lib/place-icons.mjs';

const icons = placeIcons();
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
try {
    const page = await browser.newPage();
    const url = await page.evaluate(
        ({ kinds, paths, size }) => {
            const canvas = document.createElement('canvas');
            canvas.width = size * kinds.length;
            canvas.height = size;
            const pen = canvas.getContext('2d');
            pen.fillRect(0, 0, canvas.width, size);
            pen.strokeStyle = '#ffffff';
            pen.lineCap = pen.lineJoin = 'round';
            pen.scale(size / 24, size / 24);
            kinds.forEach((kind, i) => {
                pen.save();
                pen.translate(24 * i, 0);
                // As on the map (`placeBadge`).
                pen.lineWidth = kind === 'parking' ? 3.4 : 2.2;
                pen.stroke(new Path2D(paths[i]));
                pen.restore();
            });
            return canvas.toDataURL('image/png');
        },
        { ...icons, size: SIZE },
    );
    writeFileSync('resources/map/place-icons.png', Buffer.from(url.split(',')[1], 'base64'));
    const { kinds, colours, source } = icons;
    writeFileSync(
        'resources/map/place-icons.json',
        JSON.stringify({ size: SIZE, source, kinds, colours }, null, 4) + '\n',
    );
    console.log(format('resources/map/place-icons.png and .json, %d icons', kinds.length));
} finally {
    await browser.close();
}
