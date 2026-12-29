// Draws `public/images/share.jpg`, the picture X, Facebook, LinkedIn, Slack and the rest show beside a link to TurLink
// (`Locale::preview`): the front page's photograph with the logo on it. 1200 x 630, the shape they all ask for. A JPEG,
// because not every reader of link previews takes WebP. No words but the name: the same picture serves four languages, and
// the service writes the title beside it.
//
// Run it by hand (`npm run share-image`) after a change of photograph or logo; the picture is committed. Browsers keep
// `/images/` for a month and the services keep a preview for as long as they like, so a changed picture needs a new name
// here and in `Locale::preview`.
//
// The drawing is done by Chromium (`$CHROME`, the headless shell, or Playwright's own), as the icons' is.
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';

const FILE = 'public/images/share.jpg';
const data = (path, type) => `data:${type};base64,${readFileSync(path).toString('base64')}`;

const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
    await page.setContent(`
        <style>
            @font-face { font-family: Manrope; font-weight: 700; src: url(${data('public/fonts/manrope-700.woff2', 'font/woff2')}) }
            body {
                margin: 0; width: 1200px; height: 630px; color: #f5f3ea; font: 700 104px/1 Manrope; letter-spacing: -0.03em;
                background:
                    linear-gradient(90deg, #081f19b3, #081f1959 45%, transparent 72%),
                    url(${data('public/images/dusk.webp', 'image/webp')}) 78% 50% / cover;
            }
            div { position: absolute; left: 72px; top: 50%; translate: 0 -50%; display: flex; align-items: center; gap: 26px }
            svg { width: 150px }
        </style>
        <div>
            <svg viewBox="0 0 50 40" fill="none">
                <path d="M2 34 19 5l9 15.5 5.7-9.5L47 34H31L19 14 7.5 34Z" fill="currentColor"/>
                <path d="m30.5 25 3.2-5 5.5 9.4H33Z" fill="#0b2a21"/>
                <circle cx="39.5" cy="6.5" r="3.7" fill="currentColor"/>
                <path d="M13 34c4.5-6.2 10.6-3.7 6.4-8.5-1.8-2 .2-3.6 2-4.7-1 1.9-.8 2.9.9 4.1 6.3 4.4.6 6.3-1.6 9.1Z" fill="currentColor"/>
            </svg>TurLink
        </div>`);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: FILE, type: 'jpeg', quality: 84 });
    console.log(FILE);
} finally {
    await browser.close();
}
