// Draws the app icons of the GPX tool, `public/icons/gpx-*.png`, from the same mark as `public/favicon.svg`: a dashed
// route between two points on TurLink's amber. Run it by hand (`npm run icons`) after changing the mark; the PNGs are
// committed, so nothing in a build or a deploy needs a browser.
//
// Two shapes, because the two uses differ:
//   * `any` (192 and 512 pixels): the rounded square of the favicon on a transparent ground, for places that show the
//     icon as it is;
//   * `maskable` (512 pixels): amber to the very edge, with the mark smaller, because the system cuts it to a circle,
//     a squircle or a square and keeps only the middle 80 %: the mark stays inside that circle.
//
// The drawing is done by Chromium (`$CHROME`, the headless shell, or Playwright's own), so it needs no image library.
import { mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';

const AMBER = '#f4b860';
const INK = '#0b1d16';

/** The mark on a 32 x 32 grid, scaled around its middle by `scale` (the maskable icon draws it smaller). */
const mark = (scale) => `
    <g transform="translate(16 16) scale(${scale}) translate(-16 -16)">
        <path d="M8 23c3-1 4-5 8-6s5-5 8-8" fill="none" stroke="${INK}" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="0.5 4"/>
        <circle cx="8" cy="23" r="2.75" fill="${INK}"/>
        <circle cx="24" cy="9" r="2.75" fill="${INK}"/>
    </g>`;

const icons = [
    { file: 'gpx-192.png', size: 192, ground: `<rect width="32" height="32" rx="8" fill="${AMBER}"/>`, scale: 1 },
    { file: 'gpx-512.png', size: 512, ground: `<rect width="32" height="32" rx="8" fill="${AMBER}"/>`, scale: 1 },
    { file: 'gpx-maskable-512.png', size: 512, ground: `<rect width="32" height="32" fill="${AMBER}"/>`, scale: 0.8 },
];

mkdirSync('public/icons', { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
try {
    for (const { file, size, ground, scale } of icons) {
        const page = await browser.newPage({ viewport: { width: size, height: size } });
        await page.setContent(
            `<style>html,body{margin:0;background:transparent}svg{display:block}</style>` +
                `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 32 32">${ground}${mark(scale)}</svg>`,
        );
        await page.screenshot({ path: `public/icons/${file}`, omitBackground: true });
        await page.close();
        console.log(`public/icons/${file}`);
    }
} finally {
    await browser.close();
}
