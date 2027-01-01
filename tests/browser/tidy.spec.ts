// A walk through the pages, in five sizes, one of them with letters twice as large (`docs/design.md`): no word cut, nothing over anything, and no
// page wider than its window. `untidy` (`tidy.ts`) measures; what is asked of each state is only that it is there.
//
//     TURLINK_SHOTS=<folder> npx playwright test tests/browser/tidy.spec.ts --reporter=line
//
// writes a picture of every state too, in light and dark: the walk to take, and look at, after a change that can be seen.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { administrator } from './administrator';
import { databaseMissing, readMarker } from './database';
import { steadyGeolocation } from './geolocation';
import { HERE, MARKED, NETWORK, outings, ROUND, uuid } from './outings-support';
import { liveMapReady, mapReady } from './support';
import { SIZES, sized, untidyDown, type Size } from './tidy';
import { routeFrom, seedTrip, START } from './trips-support';
import { weather } from './weather-support';

const nb = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;
const SHOTS = process.env.TURLINK_SHOTS;

test.use({ permissions: ['geolocation'], geolocation: HERE, reducedMotion: 'reduce' });
test.beforeEach(({ context }) => steadyGeolocation(context));

/** A walk of one size: `look` measures the state the page is in and keeps what it finds, and `end` says all of it at once. */
async function walk(page: Page, size: Size) {
    await sized(page, size);
    const found: string[] = [];
    return {
        look: async (state: string, within?: string) => {
            found.push(...(await untidyDown(page, within)).map((fault) => `${state}: ${fault}`));
            if (!SHOTS) return;
            for (const colorScheme of ['dark', 'light'] as const) {
                await page.emulateMedia({ colorScheme });
                await page.screenshot({
                    path: `${SHOTS}/${state}-${size.tag}${colorScheme === 'dark' ? '-dark' : ''}.png`,
                });
            }
        },
        end: () => expect(found).toEqual([]),
    };
}
const press = (page: Page, id: string) => page.getByTestId(id).and(page.locator(':visible')).first().click();

// Every page offers the same two choices before the content, even at double text size.
async function checkHeader(page: Page) {
    const tools = page.locator('header .reading-tools');
    await expect(tools.locator('summary')).toBeVisible();
    await expect(tools.locator('.lang a')).toHaveCount(4);
    await expect(tools.locator('[data-theme-switch]')).toBeVisible();
}

for (const size of SIZES) {
    test(`the open pages, ${size.tag}`, async ({ page }) => {
        const { look, end } = await walk(page, size);
        for (const [state, path] of [
            ['front', '/'],
            ['about', '/om'],
            ['routes', '/ruter'],
            ['sources', '/kilder'],
            ['changelog', '/oppdateringer'],
            ['privacy', '/personvern'],
            ['terms', '/vilkar'],
            ['accessibility', '/tilgjengelighet'],
            ['login', '/logg-inn'],
            ['register', '/opprett-konto'],
            ['forgot', '/glemt-passord'],
            ['reset', '/nytt-passord/dead?email=nobody%40example.com'],
            ['gone', '/t/AAAAAAAAAAAAAAAAAAAAAA'],
            ['nowhere', '/nowhere'],
            ['gpx', '/rediger-kart'],
        ] as const) {
            await page.goto(path);
            await expect(page.locator('h1').first()).toBeAttached();
            await checkHeader(page);
            await look(state);
        }
        end();
    });

    test(`the map, ${size.tag}`, async ({ page, baseURL }) => {
        test.setTimeout(90_000);
        const { look, end } = await walk(page, size);
        await weather(page, baseURL!, { full: true });
        await outings(page, [ROUND, MARKED, NETWORK]);
        await page.goto('/kart');
        await liveMapReady(page);
        await checkHeader(page);
        await look('map');
        await press(page, 'map-layers');
        await look('layers', '#map-layers-menu');
        await page.keyboard.press('Escape');
        await press(page, 'map-menu');
        await look('menu', 'dialog[open]');
        await press(page, 'map-menu-settings');
        await look('settings', 'dialog[open]');
        await page.keyboard.press('Escape');
        await press(page, 'map-weather');
        await expect(page.locator('.wx-day')).toBeVisible();
        await look('weather');
        await press(page, 'map-weather-close');

        await press(page, 'map-find');
        await expect(page.getByTestId(`route-row-${uuid(ROUND.n)}`)).toBeVisible();
        await look('finder');
        await press(page, `route-row-${uuid(ROUND.n)}`);
        await expect(page.getByTestId('route-follow')).toBeVisible();
        await look('route');
        await press(page, 'route-follow');
        await expect(page.getByTestId('map-pair')).toBeVisible();
        await look('following');
        await press(page, 'map-layers');
        await look('following-layers', '#map-layers-menu');
        await page.keyboard.press('Escape');
        await press(page, 'map-pair-route');
        await look('following-sheet');
        await press(page, 'map-pair-route');
        await press(page, 'map-record');
        await expect(page.getByTestId('map-zone-offer')).toBeVisible();
        await look('before-recording', 'dialog[open]');
        await press(page, 'map-zone-offer-skip');
        await press(page, 'map-pair-walk');
        await look('walk-sheet');
        await press(page, 'map-finish');
        await look('finish', 'dialog[open]');
        await press(page, 'map-finish-discard');
        await expect(page.getByTestId('map-discard-dialog')).toBeVisible();
        await look('discard', 'dialog[open]');
        end();
    });

    test(`what an account has, ${size.tag}`, async ({ page }) => {
        test.setTimeout(90_000);
        const { look, end } = await walk(page, size);
        await register(page, (key) => nb[key]!, { name: 'Kari Kartleser' });
        const uuid = randomUUID();
        await seedTrip(
            page,
            uuid,
            'Morgentur over åsen',
            routeFrom(START, 60).map(({ lon }, i) => ({ lon, lat: START.lat + i * 0.00018 })),
        );
        for (const [state, path] of [
            ['profile', '/profil'],
            ['profile-edit', '/profil/rediger'],
            ['friends', '/venner'],
            ['stats', '/statistikk'],
            ['trip', `/turer/${uuid}`],
        ] as const) {
            await page.goto(path);
            await expect(page.locator('h1').first()).toBeAttached();
            // The trip's page has its heading before it has the trip.
            if (state === 'trip') await mapReady(page);
            await checkHeader(page);
            await look(state);
        }
        await press(page, 'trip-share');
        // Said only once the sheet has what it is about.
        await expect(page.getByTestId('share-link-intro')).toBeVisible();
        await look('share', 'dialog[open]');
        end();
    });

    test(`the administrators' pages, ${size.tag}`, async ({ page }) => {
        const missing = databaseMissing() ?? (readMarker() ? null : 'no throwaway database of the suite');
        test.skip(missing !== null, missing ?? '');
        const { look, end } = await walk(page, size);
        await administrator(page);
        for (const [state, path] of [
            ['admin', '/admin'],
            ['admin-users', '/admin/brukere'],
            ['admin-new', '/admin/brukere/ny'],
            ['admin-log', '/admin/logg'],
            ['admin-reviews', '/admin/turforslag'],
        ] as const) {
            await page.goto(path);
            await expect(page.locator('h1').first()).toBeAttached();
            await checkHeader(page);
            await look(state);
        }
        end();
    });
}
