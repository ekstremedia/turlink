// The choices of the layers panel in the BUILT app (R25a of docs/map-screen.md): what a person pressed is there after a reload, and
// signed in it is there on the next device too. Two browser contexts are the two devices: nothing is shared between them but the
// account. A guest's choices stay in the browser, and a choice the server could not be told is not lost.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { PASSWORD, register } from './accounts-support';
import { databaseMissing } from './database';
import { liveMapReady } from './support';

test.setTimeout(90_000);
test.use({ reducedMotion: 'reduce' });

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string): string => {
    const text = texts[key];
    if (text === undefined) throw new Error(`no text ${key}`);
    return text;
};

const SWITCHES = {
    routes: 'map-routes',
    tracks: 'map-tracks',
    contours: 'map-layer-contours',
    huts: 'map-layer-huts',
    peaks: 'map-layer-peaks',
};
type Switch = keyof typeof SWITCHES;

/** Opens the map with its layers panel. */
async function openPanel(page: Page) {
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layers-menu')).toBeVisible();
}
/** Waits until every switch of the open panel stands as `expected` says. */
async function stands(page: Page, expected: Record<Switch, boolean>) {
    for (const [name, on] of Object.entries(expected))
        await expect(page.getByTestId(SWITCHES[name as Switch]), name).toHaveAttribute('aria-checked', String(on));
}
/** Presses a switch and waits for the account to have it. */
async function choose(page: Page, name: Switch) {
    const saved = page.waitForResponse((r) => r.url().endsWith('/account/me') && r.request().method() === 'PATCH');
    await page.getByTestId(SWITCHES[name]).click();
    expect((await saved).status()).toBe(200);
}

const DEFAULTS = { routes: true, tracks: true, contours: true, huts: true, peaks: true };

test('what one device chooses, the account’s next device shows', async ({ page, browser, baseURL }) => {
    test.skip(databaseMissing() !== null, databaseMissing() ?? '');
    const username = await register(page, t);
    await openPanel(page);
    await stands(page, DEFAULTS);
    for (const name of ['contours', 'huts', 'tracks', 'routes'] as const) await choose(page, name);
    const chosen = { ...DEFAULTS, contours: false, huts: false, tracks: false, routes: false };
    await stands(page, chosen);

    const context = await browser.newContext({ baseURL, reducedMotion: 'reduce' });
    try {
        const other = await context.newPage();
        // Before the login the new device is a guest's, with the defaults.
        await openPanel(other);
        await stands(other, DEFAULTS);
        await other.goto('/logg-inn');
        await other.getByLabel(t('account.field.email'), { exact: true }).fill(`${username}@example.com`);
        await other.getByLabel(t('account.field.password'), { exact: true }).fill(PASSWORD);
        await other.getByRole('button', { name: t('account.login.submit') }).click();
        await expect(other).not.toHaveURL(/logg-inn/);
        await openPanel(other);
        await stands(other, chosen);

        // And back the other way: one press there, one reload here, and the rest is as it was.
        await choose(other, 'peaks');
        await openPanel(page);
        await stands(page, { ...chosen, peaks: false });
        await expect(page).toHaveURL(/&-peaks(?:&|$)/);
    } finally {
        await context.close();
    }
});

test('a choice the server could not be told is kept, and told at the next visit', async ({ page }) => {
    test.skip(databaseMissing() !== null, databaseMissing() ?? '');
    await register(page, t);
    await openPanel(page);
    await choose(page, 'peaks');

    // The write is lost on its way, and the tab goes.
    await page.route('**/account/me', (route) =>
        route.request().method() === 'PATCH' ? route.abort() : route.continue(),
    );
    const lost = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/account/me') && r.method() === 'PATCH');
    await page.getByTestId(SWITCHES.peaks).click();
    await stands(page, DEFAULTS);
    await lost;
    // The page tries again by itself: the way opens only once it has gone.
    await page.goto('about:blank');
    await page.unroute('**/account/me');

    // The next visit replays the choice even though the account still has peaks turned off.
    const told = page.waitForRequest((r) => r.url().endsWith('/account/me') && r.method() === 'PATCH');
    await openPanel(page);
    expect((await told).postDataJSON()).toEqual({ settings: { map: { peaks: true } } });
    await stands(page, DEFAULTS);
});

test('a guest’s choices stay in the browser', async ({ page }) => {
    const asked: string[] = [];
    page.on('request', (request) => {
        if (new URL(request.url()).pathname.startsWith('/account')) asked.push(request.url());
    });
    await openPanel(page);
    await page.getByTestId(SWITCHES.peaks).click();
    await page.getByTestId(SWITCHES.contours).click();
    await openPanel(page);
    await stands(page, { ...DEFAULTS, peaks: false, contours: false });
    expect(asked).toEqual([]);
});
