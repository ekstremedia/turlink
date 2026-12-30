// Runs once before the browser tests. Playwright's own errors for a missing browser, a missing
// front-end build or a server running somebody else's build are easy to misread (a launch
// failure, or a page that stays empty), so check them here and say what to do.
import { existsSync, readFileSync } from 'node:fs';
import { chromium, type FullConfig } from '@playwright/test';
import { clearStaleMarker } from './database';
import { checkServedBuild } from './served-build';

/** Cannot start Chromium: a missing download, a wrong `$CHROME` or missing system libraries. */
async function checkBrowser() {
    // Launching is the one check that cannot disagree with the tests.
    try {
        const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
        await browser.close();
    } catch (error) {
        throw new Error(
            'Cannot start headless Chromium for the browser tests.\n' +
                "Install Playwright's headless shell with: npx playwright install --only-shell chromium\n" +
                '(on Linux add --with-deps for its system libraries). In the Docker stack the image has both:\n' +
                'after a change to the image run `make build`, `make up`, then `docker compose exec turlink npm ci`\n' +
                '(the node_modules volume keeps the old packages). Or set CHROME to a Chromium-based headless browser.',
            { cause: error },
        );
    }
}

/**
 * The map tests need WebGL (software rendering is enough: SwiftShader in the Docker image, a Mac's GPU
 * through `$CHROME`). Without it they would wait for a map that never comes and fail one by one on
 * timeouts, so say it once, here, with what to do.
 */
async function checkWebgl() {
    const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
    try {
        const page = await browser.newPage();
        const renderer = await page.evaluate(() => {
            const gl = document.createElement('canvas').getContext('webgl2');
            if (!gl) return null;
            const info = gl.getExtension('WEBGL_debug_renderer_info');
            return info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'unknown renderer';
        });
        if (renderer === null) {
            throw new Error(
                'The browser has no WebGL 2, which the map tests (tests/browser/map.spec.ts) need.\n' +
                    'On a Mac set CHROME to a launcher that starts the headless shell with --enable-gpu --use-angle=metal;\n' +
                    'on Linux the headless shell brings SwiftShader, so check that it is the one `npx playwright install\n' +
                    '--only-shell chromium` fetched, and that --disable-gpu or --disable-webgl is not set in its launcher.',
            );
        }
    } finally {
        await browser.close();
    }
}

/** The app must be serving this checkout's `public/build`: see `checkServedBuild`. */
async function checkBuild(baseURL: string) {
    const manifestPath = ['public/build/manifest.json', 'public/build/.vite/manifest.json'].find(existsSync);
    const response = await fetch(`${baseURL}/rediger-kart`);
    checkServedBuild({
        manifest: manifestPath && readFileSync(manifestPath, 'utf8'),
        baseURL,
        status: response.status,
        html: await response.text(),
    });
}

export default async function globalSetup(config: FullConfig) {
    // The server is already up (Playwright starts it first), so a marker of a LIVE server is this run's own; one whose
    // server is gone was left by a run that died, and must not be mistaken for this run's database.
    clearStaleMarker();
    await checkBrowser();
    await checkWebgl();
    await checkBuild(config.projects[0].use.baseURL!);
}
