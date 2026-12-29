/**
 * What Vite's dev server (`npm run dev`, `laravel dev`) does with the frontend that a build does differently.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLogger, createServer } from 'vite';

// Both servers stay in middleware mode without a listener or HMR. Only this test process needs serve mode in CI.
if (process.env.CI) process.env.LARAVEL_BYPASS_ENV_CHECK = '1';

// Pre-bundled, the import has no URL to give: the map chunk fails to load and no map is drawn.
test('the dev server hands the map its contour worker by URL', async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'turlink-vite-'));
    const server = await createServer({
        cacheDir,
        logLevel: 'silent',
        appType: 'custom',
        server: { middlewareMode: true, ws: false, watch: null },
    });
    t.after(async () => {
        await server.close();
        rmSync(cacheDir, { recursive: true, force: true });
    });
    const { code } = await server.transformRequest('/resources/js/map/protocols.ts');
    assert.match(code, /from "[^"]*add-protocol-worker\.js\?url"/);
});

// Loading the app for Node failed at every start: Vue's build for it has no Vapor.
test('the dev server does not prepare to render pages on the server', async (t) => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'turlink-vite-'));
    const said = [];
    const customLogger = createLogger('info');
    for (const level of ['info', 'warn', 'warnOnce', 'error']) customLogger[level] = (message) => said.push(message);
    const server = await createServer({
        cacheDir,
        customLogger,
        appType: 'custom',
        server: { middlewareMode: true, ws: false, watch: null },
    });
    t.after(async () => {
        await server.close();
        rmSync(cacheDir, { recursive: true, force: true });
    });
    assert.deepEqual(
        said.filter((message) => /ssr/i.test(message)),
        [],
    );
});
