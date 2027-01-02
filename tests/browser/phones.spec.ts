// What only a finger, a turned screen or a low window shows, over the BUILT app: a line that
// is framed clear of the panes however the device is held, panels whose every row is seen on a phone on its side, no focus ring after
// a tap, and a list that says it could not be read. Where the controls stand is `map-layout.spec.ts`'s.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { openHalf } from './follow-support';
import { nextFix, steadyGeolocation, walkingClock } from './geolocation';
import { HERE, outings, ROUND, uuid } from './outings-support';
import { emptyCatalogue, jumpTo, liveMapReady } from './support';
import { START, projectOnScreen, routeFrom, seedTrip } from './trips-support';
import { weather } from './weather-support';

test.setTimeout(120_000);
test.use({
    permissions: ['geolocation'],
    geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
    hasTouch: true,
    isMobile: true,
});
test.beforeEach(({ context }) => steadyGeolocation(context));

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string): string => texts[key]!;
const PLACES = routeFrom(START, 60);
const ENDS = [PLACES[0]!, PLACES.at(-1)!];

async function account(page: Page) {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Prøveturen', PLACES);
    await emptyCatalogue(page);
    return uuid;
}
async function mine(page: Page) {
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-find').click();
    await page.getByTestId('route-tab-mine').click();
}

/** The ends of the trip that are outside the window, or under the header or a pane. */
const hidden = async (page: Page) => {
    const boxes = await page
        .locator('.map-header, .map-review, .map-review-controller')
        .evaluateAll((all) => all.map((one) => one.getBoundingClientRect().toJSON() as DOMRect));
    const { width, height } = page.viewportSize()!;
    const at = await Promise.all(ENDS.map((place) => projectOnScreen(page, place)));
    return at.filter(
        ({ x, y }) =>
            x < 0 ||
            y < 0 ||
            x > width ||
            y > height ||
            boxes.some((box) => x > box.left && x < box.right && y > box.top && y < box.bottom),
    ).length;
};

test('a reviewed trip and the trimmer’s line stay in sight when the device is turned, and a map that was moved is left alone', async ({
    page,
}) => {
    await page.setViewportSize({ width: 820, height: 1180 });
    const uuid = await account(page);
    await mine(page);
    await page.getByTestId(`map-trip-${uuid}`).click();
    await expect(page.getByTestId('map-review-distance')).toBeVisible();
    const everyWay = async (what: string) => {
        for (const [width, height] of [
            [1180, 820],
            [820, 1180],
            [800, 360],
            [360, 800],
        ] as const) {
            await page.setViewportSize({ width, height });
            await expect.poll(() => hidden(page), { message: `${what} ${width}x${height}` }).toBe(0);
        }
    };
    await everyWay('review');
    // At the tablet breakpoint the profile moves into the card. Both ends must clear its full height.
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    await page.setViewportSize({ width: 744, height: 1024 });
    await expect(page.locator('.map-review > .map-review-controller')).toBeVisible();
    await expect.poll(() => hidden(page)).toBe(0);
    await page.evaluate(() => document.documentElement.style.removeProperty('font-size'));
    await page.getByTestId(`map-trip-menu-${uuid}`).click();
    await page.getByTestId(`map-trip-trim-${uuid}`).click();
    await expect(page.getByTestId('trim-kept-distance')).not.toHaveText('–');
    await everyWay('trimmer');
    await page.getByTestId('map-trim-cancel').click();

    // The person looks elsewhere: a turn does not bring the trip back.
    const zoom = () =>
        page.evaluate(() => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            return host[Symbol.for('turlink.live-map')].map.getZoom() as number;
        });
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layers-zoom-out').click();
    const looked = await zoom();
    await page.setViewportSize({ width: 800, height: 360 });
    await page.waitForTimeout(700);
    expect(await zoom()).toBeCloseTo(looked, 5);
});

/** Follows the stand-in catalogue's first route from the finder. */
async function follow(page: Page) {
    await outings(page);
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-find').click();
    await page.locator('[data-testid^="route-row-"]').first().click();
    await page.getByTestId('route-follow').click();
    await expect(page.getByTestId('map-pair')).toBeVisible();
}
/** How many points of the followed line are outside the map, or under the bar, its sheet or the forecast. */
const under = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        const map = host[Symbol.for('turlink.live-map')].map;
        const held = map.getSource('follow-route')._data;
        const data = held.geojson ?? held;
        const lines = (data.features ?? [data]).map((one: any) => (one.geometry ?? one).coordinates);
        const places = lines.flat(Infinity) as number[];
        const ground = map.getCanvas().getBoundingClientRect();
        const panes = [...document.querySelectorAll('.map-bar, .map-sheet, .wx-panel')].map((pane) =>
            pane.getBoundingClientRect(),
        );
        let count = 0;
        for (let i = 0; i < places.length; i += 2) {
            const at = map.project([places[i], places[i + 1]]);
            const [x, y] = [at.x + ground.x, at.y + ground.y];
            const covered = panes.some(
                ({ left, right, top, bottom }) => x > left && x < right && y > top && y < bottom,
            );
            if (y < 56 || y > innerHeight || covered) count++;
        }
        return places.length ? count : -1;
    });

for (const [width, height] of [
    [390, 844],
    [844, 390],
    [1440, 900],
] as const)
    test(`${width}x${height}: a route is shown whole and clear of the bar when it is followed, and by "Show the whole route" however far the map was moved`, async ({
        page,
    }) => {
        await page.setViewportSize({ width, height });
        await follow(page);
        await expect.poll(() => under(page)).toBe(0);
        await jumpTo(page, { lat: START.lat + 0.5, lon: START.lon }, 12);
        await expect.poll(() => under(page)).toBeGreaterThan(0);
        await openHalf(page, 'route');
        await page.getByTestId('map-follow-whole').tap();
        await expect(page.getByTestId('map-route-sheet')).toHaveCount(0);
        await expect.poll(() => under(page)).toBe(0);
    });

test('a route followed from the finder is framed clear of the forecast that is open beside it', async ({
    page,
    context,
    baseURL,
}) => {
    await context.setGeolocation(HERE);
    await weather(page, baseURL!, { full: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await outings(page);
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-find').click();
    await page.locator('[data-testid^="route-row-"]').first().click();
    await page.getByTestId('map-weather').click();
    await expect(page.getByTestId('map-weather-box')).toBeVisible();
    // With the keyboard: a press beside the forecast closes it.
    await page.getByTestId('route-follow').press('Enter');
    await expect(page.getByTestId('map-pair')).toBeVisible();
    await expect(page.getByTestId('map-weather-box')).toBeVisible();
    await expect.poll(() => under(page)).toBe(0);
});

const cut = (page: Page, part: string) => page.locator(part).evaluate((box) => box.scrollHeight - box.clientHeight);

test('the menu and the layers panel show every row on a phone on its side', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 360 });
    await account(page);
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-menu').click();
    await expect(page.locator('dialog[open]')).toBeInViewport({ ratio: 1 });
    expect(await cut(page, 'dialog[open]')).toBeLessThanOrEqual(0);
    await expect(page.getByTestId('map-theme')).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layers-menu')).toBeInViewport({ ratio: 1 });
    expect(await cut(page, '.map-layers-menu')).toBeLessThanOrEqual(0);
});

test('the signed-in menu keeps the language and theme controls in sight in landscape', async ({ page }) => {
    await account(page);
    for (const [width, height] of [
        [480, 320],
        [568, 320],
        [740, 360],
    ] as const) {
        await page.setViewportSize({ width, height });
        await page.goto('/es/kart');
        await liveMapReady(page);
        await page.getByTestId('map-menu').click();
        await expect(page.getByTestId('map-menu-stats')).toBeVisible();
        const menu = page.locator('dialog[open]');
        await expect(menu).toBeInViewport({ ratio: 1 });
        const pane = (await menu.boundingBox())!;
        const header = (await page.getByTestId('map-header').boundingBox())!;
        expect(pane.y - header.y - header.height).toBe(12);
        expect(width - pane.x - pane.width).toBe(12);
        expect(await cut(page, 'dialog[open]')).toBe(0);
        expect(await menu.evaluate((pane) => pane.scrollWidth - pane.clientWidth)).toBe(0);
        for (const id of ['map-language-nb', 'map-language-es', 'map-theme'])
            await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
    }
});

/** That a button is whole in the window, and in the dialog or the sheet it belongs to. */
const inSight = (page: Page) => async (id: string, within: string) => {
    await expect(page.getByTestId(id)).toBeInViewport({ ratio: 1 });
    const under = await page.getByTestId(id).evaluate((button, box) => {
        const room = button.closest(box)!.getBoundingClientRect();
        return button.getBoundingClientRect().bottom - room.bottom;
    }, within);
    expect(under, id).toBeLessThanOrEqual(0);
};

test('a phone on its side has the answers of a question and of the walk’s sheet in sight, and no tool cut over the forecast', async ({
    page,
    baseURL,
}) => {
    const whole = inSight(page);
    await page.setViewportSize({ width: 740, height: 360 });
    await weather(page, baseURL!, { full: true });
    await outings(page, [ROUND]);
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-weather').click();
    await expect(page.getByTestId('map-tools')).toBeHidden();
    await page.getByTestId('map-weather-close').click();
    await expect(page.getByTestId('map-tools')).toBeVisible();

    await page.getByTestId('map-find').click();
    await page.getByTestId(`route-row-${uuid(ROUND.n)}`).click();
    await page.getByTestId('route-follow').click();
    await page.getByTestId('map-record').click();
    for (const id of ['map-zone-offer-add', 'map-zone-offer-skip']) await whole(id, 'dialog');
    await page.getByTestId('map-zone-offer-skip').click();
    await page.getByTestId('map-pair-walk').click();
    for (const id of ['map-pause', 'map-finish']) await whole(id, '.map-sheet');
});

test('on its side a phone keeps every main answer in sight, and what stands at the map’s top in one line', async ({
    page,
    context,
    baseURL,
}) => {
    const whole = inSight(page);
    await walkingClock(context);
    const top = (selector: string) => page.locator(selector).evaluate((one) => one.getBoundingClientRect().top);
    // A walk that climbs, so that its sheet has a profile.
    await page.addInitScript(() => {
        Object.defineProperties(GeolocationCoordinates.prototype, {
            altitude: { get: () => 100 + (window.positionsGiven ?? 0) * 5 },
            altitudeAccuracy: { get: () => 3 },
        });
    });
    await page.setViewportSize({ width: 740, height: 360 });
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await register(page, t);
    const trip = randomUUID();
    await seedTrip(page, trip, 'Prøveturen', PLACES);
    await page.goto(`/turer/${trip}`);
    await page.getByTestId('trip-share').click();
    await expect(page.getByTestId('share-link-intro')).toBeVisible();
    await whole('share-make', 'dialog');

    await weather(page, baseURL!, { full: true });
    await outings(page, [ROUND]);
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-menu').click();
    await expect(page.getByTestId('map-tools')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('map-tools')).toBeVisible();
    await page.getByTestId('map-find').click();
    await page.getByTestId(`route-row-${uuid(ROUND.n)}`).click();
    await whole('route-follow', '.map-finder');
    await page.getByTestId('route-follow').click();

    // The two tools that are left over a followed route have room beside the forecast.
    await page.getByTestId('map-weather').click();
    await expect(page.getByTestId('map-weather-close')).toBeVisible();
    await expect(page.getByTestId('map-tools')).toBeVisible();
    await page.getByTestId('map-weather-close').click();

    await page.getByTestId('map-record').click();
    for (const id of ['map-zone-offer-add', 'map-zone-offer-skip']) await whole(id, 'dialog');
    // At 400 % zoom (WCAG 1.4.10) and with the browser's letters at 200 % the answers do not lie over the setting.
    const browser = await page.context().newCDPSession(page);
    const upload = page.getByTestId('map-offer-upload');
    for (const [width, height, letters] of [
        [320, 256, 16],
        [740, 360, 32],
        [740, 360, 16],
    ] as const) {
        await browser.send('Page.setFontSizes', { fontSizes: { standard: letters } });
        await page.setViewportSize({ width, height });
        await page.locator('dialog[open] .modal-head button').focus();
        await page.keyboard.press('Tab');
        await expect(upload).toBeFocused();
        const seen = () =>
            upload.evaluate((select) => {
                const { left, top, width, height } = select.getBoundingClientRect();
                return [0.1, 0.5, 0.9].every(
                    (y) => document.elementFromPoint(left + width / 2, top + height * y) === select,
                );
            });
        await expect.poll(seen, `${width}x${height}, ${letters}`).toBe(true);
    }
    await page.getByTestId('map-zone-offer-skip').click();
    await page.getByTestId('map-pair-walk').click();
    for (const step of [1, 2, 3, 4, 5, 6])
        await nextFix(page, { latitude: START.lat + step * 0.0001, longitude: START.lon, accuracy: 5 }, 9_000);
    await expect(page.locator('.map-sheet [data-testid="map-profile"]')).toBeAttached();
    for (const id of ['map-pause', 'map-finish']) await whole(id, '.map-sheet');
    const sheet = page.locator('.map-sheet-walk');
    expect(await sheet.evaluate((one) => one.scrollWidth - one.clientWidth)).toBe(0);
    await expect.poll(async () => (await top('.map-tools')) - (await top('.map-menu-alone'))).toBe(0);
});

test('large letters keep the settings and the numbers of a finished walk inside their dialogs', async ({ page }) => {
    await emptyCatalogue(page);
    await page.goto('/kart');
    await liveMapReady(page);
    const browser = await page.context().newCDPSession(page);
    const box = page.locator('dialog[open]');
    /** With the browser's own letters at `letters` px: how far what the dialog holds reaches out at its side. */
    const out = async (width: number, height: number, letters: number) => {
        await browser.send('Page.setFontSizes', { fontSizes: { standard: letters } });
        await page.setViewportSize({ width, height });
        return box.evaluate((one) => one.scrollWidth - one.clientWidth);
    };
    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-settings').click();
    await expect(page.getByTestId('map-zone-add')).toBeAttached();
    expect(await out(320, 568, 32)).toBe(0);
    expect(await out(740, 360, 16)).toBe(0);
    await page.keyboard.press('Escape');
    await expect(box).toHaveCount(0);

    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    await page.getByTestId('map-finish').click();
    const tops = () =>
        page
            .locator('.map-stats-dialog > div')
            .evaluateAll((all) => new Set(all.map((one) => one.getBoundingClientRect().top)).size);
    await expect.poll(tops).toBe(1);
    expect(await out(740, 360, 32)).toBe(0);
    expect(await tops()).toBeGreaterThan(1);
});

// The warnings put a group of their own in the panel (R52). A wide phone has three columns and shows every row; a short one has
// two, with the warnings over the map's details, and scrolls to the rest.
test('the layers panel with the warnings keeps its rows whole on a phone on its side', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 360 });
    await account(page);
    await page.route(
        (url) => url.pathname.startsWith('/api/warnings'),
        (route) => route.abort('internetdisconnected'),
    );
    await page.route(
        (url) => url.pathname === '/es/kart',
        async (route) => {
            const response = await route.fetch();
            const body = await response.text();
            await route.fulfill({ response, body: body.replace('"warnings":false', '"warnings":true') });
        },
    );
    // Spanish has the longest words of the three days and of the map's details.
    await page.goto('/es/kart');
    await liveMapReady(page);
    await page.getByTestId('map-layers').click();
    await page.getByTestId('map-layer-avalanche').click();
    for (const [width, height, scrolls] of [
        [667, 375, true],
        [800, 360, false],
        [932, 430, false],
    ] as const) {
        await page.setViewportSize({ width, height });
        const panel = page.getByTestId('map-layers-menu');
        await expect(panel).toBeInViewport({ ratio: 1 });
        if (process.env.TURLINK_SHOTS)
            await page.screenshot({ path: `${process.env.TURLINK_SHOTS}/layers-side-${width}.png` });
        if (!scrolls)
            await expect
                .poll(() => cut(page, '.map-layers-menu'), { message: `cut at ${width}` })
                .toBeLessThanOrEqual(0);
        // No control lies on another, and none has more to say than it has room for.
        const bad = await panel.evaluate((menu) => {
            const buttons = [...menu.querySelectorAll('button')].filter((one) => one.offsetParent);
            const name = (one: Element) => one.getAttribute('data-testid') ?? one.textContent!.trim();
            const box = menu.getBoundingClientRect();
            return buttons.flatMap((one, at) => {
                const a = one.getBoundingClientRect();
                const over = buttons.slice(at + 1).filter((other) => {
                    const b = other.getBoundingClientRect();
                    return a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
                });
                return [
                    ...over.map((other) => `${name(one)} over ${name(other)}`),
                    ...(one.scrollWidth > one.clientWidth ? [`${name(one)} too narrow`] : []),
                    ...(a.left < box.left || a.right > box.right ? [`${name(one)} outside`] : []),
                ];
            });
        });
        expect(bad, `at ${width} x ${height}`).toEqual([]);
    }
});

test('a dialog opened with a finger shows no focus ring, and one opened with a key does', async ({ page }) => {
    await page.goto('/kart');
    await liveMapReady(page);
    const ring = () => page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle);
    await page.getByTestId('map-menu').tap();
    await expect(page.locator('dialog[open]')).toBeVisible();
    expect(await ring()).toBe('none');
    await page.keyboard.press('Escape');
    // Closed, and heard of by the page (`AppDialog.vue`): a key pressed sooner than that opens nothing.
    await expect(page.locator('dialog.pane[inert]:not([open])')).toHaveCount(1);
    await page.getByTestId('map-menu').press('Enter');
    await expect(page.locator('dialog[open]')).toBeVisible();
    expect(await ring()).toBe('solid');
});

test('trips that could not be read are not called “none nearby”, and are asked for again', async ({ page }) => {
    const uuid = await account(page);
    const failing = (url: URL) => /^\/account\/trips(\/lines)?$/.test(url.pathname);
    await page.route(failing, (route) => route.fulfill({ status: 503, body: '{}' }));
    await mine(page);
    await expect(page.getByTestId('map-finder-unread')).toContainText(t('map.finder.unread'));
    await expect(page.getByTestId('map-finder-none-nearby')).toHaveCount(0);
    await page.unroute(failing);
    await page.getByTestId('map-finder-retry').click();
    await expect(page.getByTestId(`map-trip-${uuid}`)).toBeVisible();
    await expect(page.getByTestId('map-finder-unread')).toHaveCount(0);
});

test('says so when only the trips that friends shared could not be read, and asks for them again', async ({ page }) => {
    const uuid = await account(page);
    const failing = (url: URL) => url.pathname === '/account/trips/shared';
    await page.route(failing, (route) => route.fulfill({ status: 503, body: '{}' }));
    await mine(page);
    await expect(page.getByTestId('map-finder-unread')).toContainText(t('map.finder.shared_unread'));
    await expect(page.getByTestId(`map-trip-${uuid}`)).toBeVisible();
    await page.unroute(failing);
    await page.getByTestId('map-finder-retry').click();
    await expect(page.getByTestId('map-finder-unread')).toHaveCount(0);
    await expect(page.getByTestId(`map-trip-${uuid}`)).toBeVisible();
});

test('a row of the finder keeps the focus when its line comes and it moves to the trips nearby', async ({ page }) => {
    const uuid = await account(page);
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    await page.route(
        (url) => url.pathname === '/account/trips/lines',
        async (route) => {
            await held;
            await route.continue();
        },
    );
    await mine(page);
    const row = page.getByTestId('map-finder-mine').getByTestId(`map-trip-${uuid}`);
    await row.focus();
    release();
    await expect(page.getByTestId('map-finder-nearby').getByTestId(`map-trip-${uuid}`)).toBeFocused();
    await expect(row).toHaveCount(0);
    // Without a row that has it, the focus is left where it is.
    await page.getByTestId('map-finder-search').focus();
    await page.getByTestId('map-finder-search').fill('zzz');
    await expect(page.getByTestId('map-finder-empty')).toBeVisible();
    await expect(page.getByTestId('map-finder-search')).toBeFocused();
});

test('a trip opened from the finder with the keyboard has the focus on its name', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const uuid = await account(page);
    await mine(page);
    await page.getByTestId(`map-trip-${uuid}`).press('Enter');
    await expect(page.getByTestId('map-review-title')).toBeFocused();
    expect(await page.locator('.map-screen').evaluate((screen) => screen.scrollTop)).toBe(0);
});

test('with twice as large text the review’s menu and the friends’ panel are inside the window', async ({ page }) => {
    const uuid = await account(page);
    for (const [width, height] of [
        [390, 844],
        [820, 1180],
    ] as const) {
        await page.setViewportSize({ width, height });
        await mine(page);
        await page.addStyleTag({ content: 'html { font-size: 200% }' });
        await page.getByTestId(`map-trip-${uuid}`).click();
        await page.getByTestId(`map-trip-menu-${uuid}`).click();
        const menu = (await page.locator('.map-review-menu-list').boundingBox())!;
        expect(menu.x, `the menu at ${width}`).toBeGreaterThanOrEqual(0);
        await page.getByTestId('map-review-close').click();
        await page.getByTestId('map-friends').click();
        const panel = page.locator('dialog[open]');
        await expect(panel).toBeVisible();
        expect((await panel.boundingBox())!.x, `the friends at ${width}`).toBeGreaterThanOrEqual(0);
    }
});

test('the landing page keeps the brand, account link, one flag and theme icon in one row', async ({ page }) => {
    for (const path of ['/', '/nn', '/en', '/es']) {
        await page.goto(path);
        for (const [width, height, scale] of [
            [320, 568, 100],
            [375, 667, 100],
            [390, 844, 200],
            [1440, 900, 100],
        ]) {
            await page.setViewportSize({ width, height });
            await page.evaluate((size) => (document.documentElement.style.fontSize = size + '%'), scale);
            await page.evaluate(() => document.fonts.ready);
            for (const signedIn of [false, true]) {
                await page.evaluate((on) => document.documentElement.toggleAttribute('data-account', on), signedIn);
                const where = `${path} at ${width}px, ${scale}%, signed in ${signedIn}`;
                const boxes = await page
                    .locator('header :is(a:not(.skip), summary, button):visible')
                    .evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON()));
                expect(boxes, where).toHaveLength(4);
                for (const [i, box] of boxes.entries()) {
                    const control = `${where} · ${['brand', 'account', 'flag', 'theme'][i]}`;
                    expect.soft(box.width, control).toBeGreaterThanOrEqual(44);
                    expect.soft(box.height, control).toBeGreaterThanOrEqual(44);
                    expect.soft(box.left, control).toBeGreaterThanOrEqual(i ? boxes[i - 1].right : 0);
                    expect.soft(box.right, control).toBeLessThanOrEqual(width);
                    expect.soft(box.top + box.height / 2, control).toBeCloseTo(boxes[0].top + boxes[0].height / 2, 0);
                }
            }
        }
    }
});

test('on a phone all nine footer links wrap below the map button without overlapping, and none stands alone', async ({
    page,
}) => {
    const boxes = (parts: string) =>
        page.locator(parts).evaluateAll((all) =>
            all.map((one) => {
                const { left, right, top, bottom, width, height } = one.getBoundingClientRect();
                return { left, right, top, bottom, width, height };
            }),
        );
    const visits = [320, 360, 375, 390].flatMap((width) =>
        ['/', '/nn', '/en', '/es'].map((at) => [width, at] as const),
    );
    for (const [width, at] of visits) {
        const path = `${at} at ${width} px`;
        await page.setViewportSize({ width, height: 800 });
        await page.goto(at);
        await page.evaluate(() => document.fonts.ready);
        const foot = await boxes('.quiet-foot nav > a');
        expect(foot).toHaveLength(9);
        const rows = Object.values(Object.groupBy(foot, ({ top }) => Math.round(top)));
        // Three lines where the words are long or the phone is narrow, two on the others.
        const long = at === '/es' || (at === '/en' && width < 390);
        expect(rows.length, path).toBeLessThanOrEqual(width < 375 || long ? 3 : 2);
        for (const row of rows) expect(row!.length, path).toBeGreaterThanOrEqual(2);
        const [button] = await boxes('.quiet-main .btn');
        expect(foot[0]!.top - button!.top).toBeGreaterThanOrEqual(56);
        for (const [i, one] of foot.entries()) {
            expect(Math.min(one.width, one.height), path).toBeGreaterThanOrEqual(44);
            expect(one.left, path).toBeGreaterThanOrEqual(0);
            expect(one.right, path).toBeLessThanOrEqual(width);
            expect(one.bottom, path).toBeLessThanOrEqual(800);
            const previous = foot[i - 1];
            if (!previous) continue;
            if (one.top === previous.top) expect(one.left - previous.right, path).toBeGreaterThanOrEqual(8.9);
            else expect(one.top, path).toBeGreaterThanOrEqual(previous.bottom);
        }
    }
});

test('a phone can reach all four languages next to the theme switch in the GPX toolbar', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto('/rediger-kart');
    await expect(page.locator('.toolbar [data-theme-switch]')).toBeInViewport({ ratio: 1 });
    await page.locator('.toolbar .lang > summary').tap();
    const languages = page.locator('.toolbar .lang a');
    await expect(languages).toHaveCount(4);
    for (const link of await languages.all()) await expect(link).toBeInViewport({ ratio: 1 });
});

test('the page of a dead share link has the brand and one main button', async ({ page }) => {
    await page.goto(`/t/${'Y'.repeat(22)}`);
    await expect(page.locator('.brand')).toBeVisible();
    await expect(page.locator('.btn.primary')).toHaveText(t('share.page.home'));
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(t('share.page.unavailable_title'));
});
