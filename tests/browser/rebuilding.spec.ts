// A build in one checkout must never make the other browser tests wait for it.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect } from '@playwright/test';
import { freePort, own, stop, test } from './owned';

/** A private checkout lets one test set build markers without changing the developer's site. */
async function site(environment: 'production' | 'local') {
    const port = await freePort();
    const origin = 'http://127.0.0.1:' + port;
    const cwd = mkdtempSync('target/rebuilding-');
    own(async () => rmSync(cwd, { recursive: true, force: true }));
    for (const folder of ['resources', 'public']) symlinkSync(resolve(folder), join(cwd, folder));
    const builds = join(cwd, 'storage/app/rebuilding');
    mkdirSync(builds, { recursive: true });
    const job = join(builds, 'job.test');
    writeFileSync(job, '');
    const server = spawn(resolve('target/release/turlink-web'), [], {
        cwd,
        stdio: 'inherit',
        env: {
            ...process.env,
            APP_ENV: environment,
            APP_URL: origin,
            SERVER_HOST: '127.0.0.1',
            SERVER_PORT: port,
            APP_KEY: 'base64:' + randomBytes(32).toString('base64'),
            SESSION_DRIVER: 'memory',
            CACHE_STORE: 'memory',
            DATABASE_URL: '',
            YR_ENABLED: 'false',
            RADAR_ENABLED: 'false',
            WARNINGS_ENABLED: 'false',
        },
    });
    own(() => stop(server));
    await expect
        .poll(() =>
            fetch(origin + '/up').then(
                (r) => r.status,
                () => 0,
            ),
        )
        .toBe(200);

    return { origin, builds, job };
}

test('production serves pages even if a build marker is present', async ({ request }) => {
    const { origin } = await site('production');
    const response = await request.get(origin + '/kilder', { headers: { accept: 'text/html' } });
    expect(response.status()).toBe(200);
    expect(await response.text()).toContain('class="guide-code"');
});

test('a rebuild waits through a disconnect and opens the original page, query and fragment', async ({
    page,
    request,
}) => {
    const { origin, builds, job } = await site('local');
    const destination = origin + '/en/kilder?from=local%20test#top';
    const response = await page.goto(destination);
    expect(response?.status()).toBe(503);
    expect(response?.headers()['cache-control']).toContain('no-store');
    expect(response?.headers()['retry-after']).toBeTruthy();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByRole('heading')).toHaveText('TurLink is rebuilding');
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBeGreaterThan(0);
    const html = { headers: { accept: 'text/html' } };
    expect((await request.get(origin + '/up', html)).status()).toBe(200);
    const probe = await request.head(origin + '/', { headers: { 'X-TurLink-Rebuild': '1' } });
    expect(probe.status()).toBe(503);
    const inertia = await request.get(destination, { headers: { 'X-Inertia': 'true' } });
    expect(inertia.status()).toBe(409);
    expect(inertia.headers()['x-inertia-location']).toBe('/en/kilder?from=local%20test');
    expect((await request.get(origin + '/api/missing', html)).status()).toBe(404);
    expect((await request.post(origin + '/kilder', html)).status()).not.toBe(503);
    expect((await request.get(origin + '/kilder', html)).status()).toBe(503);
    const waiting = await page.waitForResponse((r) => r.url() === origin + '/' && r.request().method() === 'HEAD');
    expect(waiting.status()).toBe(503);
    await page.route(origin + '/', (route) => route.abort(), { times: 1 });
    await page.waitForEvent('requestfailed', (r) => r.url() === origin + '/');
    await expect(page).toHaveURL(destination);
    const stale = join(builds, 'job.abandoned');
    writeFileSync(stale, '');
    utimesSync(stale, 1, 1);
    rmSync(job);
    await expect(page.locator('#top .guide-code')).toBeVisible({ timeout: 10000 });
    await expect(page).toHaveURL(destination);
});
