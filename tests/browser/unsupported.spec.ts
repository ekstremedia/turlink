// A browser the /rediger-kart tool cannot run in is told so in the language of the address, not left with a blank page: no
// WebAssembly (the core that reads GPX), no module scripts (the app) or no scripts at all. The check is an inline script in
// the document's shell, so it runs where the app's bundle cannot. What the tool can do WITHOUT is also pinned: a browser
// with no Worker reads on the main thread and is not turned away, and one with no WebGL still gets the numbers and the graph
// (the map says so; that case is in map.spec.ts).
import { expect, test } from '@playwright/test';
import { fixture, openPage, status, totals, ZONE } from './support';

const SENTENCES = [
    { path: '/rediger-kart', text: 'GPX-verktøyet trenger JavaScript og WebAssembly.' },
    { path: '/nn/rediger-kart', text: 'GPX-verktøyet treng JavaScript og WebAssembly.' },
    { path: '/en/rediger-kart', text: 'The GPX tool needs JavaScript and WebAssembly.' },
    { path: '/es/rediger-kart', text: 'La herramienta GPX necesita JavaScript y WebAssembly.' },
];

for (const { path, text } of SENTENCES) {
    test(`${path}: without WebAssembly the visitor reads why, in the page's language, and no tool is shown`, async ({
        page,
    }) => {
        await page.addInitScript(() => {
            delete (window as unknown as Record<string, unknown>).WebAssembly;
        });
        await page.goto(path);

        const message = page.getByRole('alert').filter({ hasText: text });
        await expect(message).toBeVisible();
        await expect(message).toContainText('Chrome, Firefox, Safari');
        // No half-working tool beside it.
        await expect(page.getByRole('heading', { level: 1 })).toHaveCount(0);
        await expect(page.locator('input[type="file"]')).toBeHidden();
        await expect(page.locator('#app')).toBeHidden();
    });
}

test('with scripts switched off the same sentence is shown, from the document alone', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, baseURL });
    const page = await context.newPage();
    await page.goto('/en/rediger-kart');

    await expect(page.locator('#tl-unsupported')).toBeVisible();
    await expect(page.locator('#tl-unsupported')).toHaveText(/needs JavaScript and WebAssembly/);
    await context.close();
});

test('a browser that supports the tool never sees the sentence', async ({ page }) => {
    await openPage(page, '/es/rediger-kart');

    await expect(page.locator('#tl-unsupported')).toBeHidden();
    // It is in the document all the same, for the browsers that need it.
    await expect(page.locator('#tl-unsupported')).toHaveCount(1);
});

test('without Worker the tool still reads a file, on the main thread, and shows no sentence', async ({ page }) => {
    await page.addInitScript(() => {
        delete (window as unknown as Record<string, unknown>).Worker;
    });
    await openPage(page);

    await expect(page.locator('#tl-unsupported')).toBeHidden();
    await page.getByRole('button', { name: ZONE }).setInputFiles(fixture('loop'));
    await expect(status(page)).toContainText('loop.gpx', { timeout: 30_000 });
    await expect(totals(page, 'distance')).toBeVisible();
});

test('without WebGL the numbers and the graphs stay, and the map says why in the page’s language', async ({ page }) => {
    await page.addInitScript(() => {
        const canvas = HTMLCanvasElement.prototype as any;
        const getContext = canvas.getContext;
        // A stand-in that refuses the contexts a map needs.
        canvas.getContext = function (type: string, ...rest: unknown[]) {
            return /webgl/.test(type) ? null : getContext.call(this, type, ...(rest as []));
        };
    });
    await openPage(page, '/en/rediger-kart');
    await page.getByRole('button', { name: 'Try the example trip' }).click();

    await expect(page.locator('[data-map="no-webgl"]')).toContainText('does not support WebGL');
    await expect(totals(page, 'distance')).toBeVisible();
    await expect(page.locator('[data-graph-id="elevation"] [data-graph="plot"]')).toBeVisible();
});
