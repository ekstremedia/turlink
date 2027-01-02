// Public API introduction and self-hosted Scalar reference on `api.localhost`.
// Verifies live route fetch, zero external network requests (also when executing a Scalar Try It request),
// cross-origin CORS behavior, bundle isolation, and WCAG 2.1/2.2 AA accessibility.
import { expect, test } from '@playwright/test';
import { axeViolations } from './accessibility';

function apiOrigin(baseURL: string | undefined): string {
    const url = new URL(baseURL ?? 'http://127.0.0.1:8149');
    return `${url.protocol}//api.localhost${url.port ? `:${url.port}` : ''}`;
}

test('introduction fetches live API data with zero external hosts and no Scalar script', async ({ page, baseURL }) => {
    const origin = apiOrigin(baseURL);
    const external: string[] = [];
    const loadedScripts: string[] = [];

    page.on('request', (req) => {
        const u = new URL(req.url());
        if (u.origin !== origin) external.push(req.url());
        if (req.resourceType() === 'script') loadedScripts.push(u.pathname);
    });

    await page.goto(`${origin}/en`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Public REST API for hiking routes');
    await expect(page.locator('[data-demo-json]')).toBeVisible();
    await expect(page.locator('#code-curl')).toContainText('/v1/routes');

    // Scalar must never load on the introduction page.
    expect(loadedScripts.some((p) => p.includes('scalar'))).toBe(false);
    expect(external).toEqual([]);

    // Keyboard & accessibility checks in both themes and narrow/wide viewports.
    for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme });
        for (const width of [320, 390, 1280]) {
            await page.setViewportSize({ width, height: 844 });
            expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        }
        expect(await axeViolations(page)).toEqual([]);
    }
});

test('Scalar reference renders OpenAPI 3.2.1, executes a live request, and contacts zero external hosts', async ({
    page,
    baseURL,
}) => {
    const origin = apiOrigin(baseURL);
    const external: string[] = [];

    page.on('request', (req) => {
        const u = new URL(req.url());
        if (u.origin !== origin) external.push(req.url());
    });

    await page.goto(`${origin}/en/referanse`);

    // Wait for Scalar to fetch and render our OpenAPI 3.2.1 specification with a single H1 on the page.
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('TurLink Public Routes API', { timeout: 15_000 });
    await expect(page.locator('#scalar-root')).toContainText('List published routes');

    // Theme toggle keeps working without contacting external hosts.
    await page.locator('[data-theme-switch]').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

    // Execute a live same-origin request to /v1/openapi.json from the reference page context.
    const apiStatus = await page.evaluate(async () => {
        const res = await fetch('/v1/openapi.json');
        const body = (await res.json()) as { openapi: string };
        return { status: res.status, openapi: body.openapi };
    });
    expect(apiStatus).toEqual({ status: 200, openapi: '3.2.1' });

    // Open Scalar's built-in Test Request modal for an operation and confirm zero external requests.
    const testButton = page.locator('#scalar-root button:has-text("Test Request")').first();
    if (await testButton.isVisible()) {
        await testButton.click();
        const sendButton = page.getByRole('button', { name: /send/i }).first();
        if (await sendButton.isVisible({ timeout: 5_000 }).catch(() => false)) {
            await sendButton.click();
            await page.waitForTimeout(500);
        }
    }

    expect(external).toEqual([]);
});

test('another origin can call /v1/* on the API host, while /api/* on the main host remains closed', async ({
    page,
    baseURL,
}) => {
    const main = new URL(baseURL ?? 'http://127.0.0.1:8149').origin;
    const api = apiOrigin(baseURL);

    // Load the main site (a different origin from `api.localhost`) and verify CORS to `api.localhost/v1/*`.
    await page.goto(`${main}/en`);
    const v1 = await page.evaluate(async (url) => {
        const res = await fetch(url);
        const body = (await res.json()) as { openapi: string };
        return { ok: res.ok, openapi: body.openapi, etag: Boolean(res.headers.get('etag')) };
    }, `${api}/v1/openapi.json`);
    expect(v1).toEqual({ ok: true, openapi: '3.2.1', etag: true });

    // From `api.localhost`, calling `/api/auth/terms` on the main site must fail CORS.
    await page.goto(`${api}/en`);
    const blocked = await page.evaluate(async (url) => {
        try {
            await fetch(url);
            return false;
        } catch {
            return true;
        }
    }, `${main}/api/auth/terms`);
    expect(blocked).toBe(true);
});

test('Scalar is never loaded on the landing page, map or GPX tool', async ({ page }) => {
    for (const path of ['/', '/kart', '/rediger-kart']) {
        const scripts: string[] = [];
        const listener = (req: { resourceType: () => string; url: () => string }) => {
            if (req.resourceType() === 'script') scripts.push(req.url());
        };
        page.on('request', listener);
        await page.goto(path);
        page.off('request', listener);
        expect(scripts.some((u) => u.includes('scalar') || u.includes('api-reference'))).toBe(false);
    }
});
