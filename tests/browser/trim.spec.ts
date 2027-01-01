// "Trim turen" on `/kart` in the BUILT app, in a real browser: a made-up trip that is a
// walk north and then a drive east, put on the server the way the app does it. The trimmer offers to take the drive off; the
// person moves the end back over the drive and a step more, saves, and after a reload the trip is the walk alone. And a walk recorded in
// this browser, which keeps the whole of it: its line and numbers are the cut ones, also after a reload. And a walk that ends
// with a drive, which is said after Save and leads to the trimmer (R45).
//
// The test makes its own account (the suite's throwaway database; it skips without one).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { judge } from './accessibility';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { nextFix, steadyGeolocation, walkingClock } from './geolocation';
import { emptyCatalogue, liveMapReady, showOwnWalks, sourceData, watchForProblems, type Place } from './support';
import { START, projectOnScreen, seedTrip } from './trips-support';

test.setTimeout(120_000);

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string): string => texts[key]!;

test.use({
    permissions: ['geolocation'],
    geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
    reducedMotion: 'reduce',
});

// The finder's public view asks for marked routes when it opens; these tests are about the walks.
test.beforeEach(({ page }) => emptyCatalogue(page));

/** Forty steps of 12 m north on foot, then twelve of 150 m east by car, a point every 10 s. */
const METRE = 1 / 111_195;
const WALK: Place[] = Array.from({ length: 41 }, (_, i) => ({ lat: START.lat + i * 12 * METRE, lon: START.lon }));
const TURN = WALK.at(-1)!;
const PLACES: Place[] = [
    ...WALK,
    ...Array.from({ length: 12 }, (_, i) => ({
        lat: TURN.lat,
        lon: TURN.lon + ((i + 1) * 150 * METRE) / Math.cos((TURN.lat * Math.PI) / 180),
    })),
];

/** A phone, a low phone, phones on their side, an iPad mini on its side and a desktop. */
const SIZES = [
    { name: '390', width: 390, height: 844 },
    { name: '390-low', width: 390, height: 568 },
    { name: '667', width: 667, height: 375 },
    { name: '740', width: 740, height: 360 },
    { name: '800', width: 800, height: 360 },
    { name: '1133', width: 1133, height: 744 },
    { name: '1440', width: 1440, height: 900 },
];

/** Navigating back to the map can cancel the previous view's line refresh after saving or trimming a walk. */
function watchReview(page: Page, baseURL: string) {
    let reloading = false;
    const problems = watchForProblems(
        page,
        baseURL,
        (request) =>
            reloading && request.method() === 'GET' && new URL(request.url()).pathname === '/account/trips/lines',
    );
    async function openReview(uuid: string) {
        reloading = true;
        await page.goto('/kart');
        reloading = false;
        await liveMapReady(page);
        await page.getByTestId('map-find').click();
        await page.getByTestId('route-tab-mine').click();
        await page.getByTestId(`map-trip-${uuid}`).click();
        await expect(page.getByTestId('map-review-distance')).toBeVisible();
    }
    return { problems, openReview };
}

async function openTrimmer(page: Page, uuid: string) {
    await page.getByTestId(`map-trip-menu-${uuid}`).click();
    await page.getByTestId(`map-trip-trim-${uuid}`).click();
    await expect(page.getByTestId('map-trim')).toBeVisible();
    // The numbers come with the core.
    await expect(page.getByTestId('trim-kept-distance')).not.toHaveText('–');
}

/** Moves the end back over every point of the drive, to where the walk ends. */
async function cutDrive(page: Page) {
    for (let i = WALK.length; i < PLACES.length; i++) await page.getByTestId('trim-to-back').click();
}

/** How many places the kept or the cut part of the trimmer's line has on the map. */
const drawn = async (page: Page, part: 'kept' | 'cut') => {
    const data = await sourceData(page, 'trip-trim');
    const line = data?.features?.find((feature) => (feature.properties as Record<string, unknown>).part === part);
    return ((line?.geometry.coordinates ?? []) as unknown[][]).flat().length;
};

/** The points the server holds of the trip, by number. */
const held = async (page: Page, uuid: string): Promise<number[]> =>
    (await (await page.request.get(`/account/trips/${uuid}?fields=seq`)).json()).track.seq;

test('a walk that ends in a drive: the handle, an adjustment, the save, and it stays after a reload', async ({
    page,
    baseURL,
}, testInfo) => {
    test.setTimeout(240_000);
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Tur og hjemkjøring', PLACES, Date.now() - 86_400_000, { heights: false });
    const { problems, openReview } = watchReview(page, baseURL!);

    await openReview(uuid);
    const distance = page.getByTestId('map-review-distance');
    await expect(distance).toHaveText(/^2,[23]\d\s*km$/);

    for (const size of SIZES) {
        await page.setViewportSize(size);
        await openTrimmer(page, uuid);
        await expect(page.getByTestId('map-trim-save')).toBeDisabled();
        await cutDrive(page);
        await expect.poll(() => drawn(page, 'cut')).toBeGreaterThan(1);
        expect(await drawn(page, 'kept')).toBeGreaterThan(1);
        // The review's own line is off the map, so the cut end is not drawn solid under the dashes.
        expect((await sourceData(page, 'review-line'))?.geometry?.coordinates?.length ?? 0).toBe(0);
        // Where the strip scrolls, the press has scrolled it; the picture is of how it opens.
        await page.getByTestId('trim').evaluate((strip) => (strip.scrollTop = 0));
        // The map's tiles come for the new frame.
        await page.waitForTimeout(1500);
        await page.screenshot({ path: testInfo.outputPath(`trim-${size.name}.png`) });
        // Both ends of the trip are on the screen, under neither the card nor the trimmer.
        const card = (await page.getByTestId('map-review').boundingBox())!;
        const foot = (await page.locator('.map-review-controller').boundingBox())!;
        expect(foot.y, `${size.name}: the trimmer lies over the card`).toBeGreaterThanOrEqual(card.y + card.height);
        for (const place of [PLACES[0]!, PLACES.at(-1)!]) {
            await expect
                .poll(async () => {
                    const at = await projectOnScreen(page, place);
                    const under = [card, foot].some(
                        (box) => at.x > box.x && at.x < box.x + box.width && at.y > box.y && at.y < box.y + box.height,
                    );
                    return !under && at.x > 0 && at.x < size.width && at.y > 0 && at.y < size.height;
                }, `${size.name}: an end of the trip is hidden`)
                .toBe(true);
        }
        await page.getByTestId('map-trim-cancel').click();
        await expect(page.getByTestId('map-trim')).toHaveCount(0);
        await expect(distance).toHaveText(/^2,[23]\d\s*km$/);
    }
    expect(await held(page, uuid)).toHaveLength(PLACES.length);

    await openTrimmer(page, uuid);
    await cutDrive(page);
    await expect(page.getByTestId('trim-lost-to')).toContainText('Kuttes');
    const walked = await drawn(page, 'kept');
    await page.getByTestId('trim-to-back').click();
    await expect.poll(() => drawn(page, 'kept')).toBeLessThan(walked);
    // What a press on a step button came to is said, in the region that was there before.
    await expect(page.getByTestId('trim-said')).toHaveText(
        `${t('trim.to')}. ${await page.getByTestId('trim-lost-to').innerText()}`,
    );
    // The ring of a handle is on its thumb, which the walk of Tab cannot see.
    await judge(page, 'the trimmer', { apart: /trim-handle/ });
    for (const which of ['from', 'to']) {
        const handle = page.getByTestId(`trim-handle-${which}`);
        await handle.focus();
        await page.keyboard.press('Shift');
        const ring = await handle.evaluate((input) => getComputedStyle(input, '::-webkit-slider-thumb').outlineWidth);
        expect(ring, `the ${which} handle shows its focus`).toBe('3px');
    }
    await page.getByTestId('map-trim-save').click();
    await expect(page.getByTestId('map-trim-confirm')).toContainText(t('trim.confirm'));
    await judge(page, 'the question before a cut', { dialog: true, fewest: 0 });
    await page.getByTestId('map-trim-confirm-yes').click();
    await expect(page.getByTestId('map-trim')).toHaveCount(0);
    await expect(distance).toHaveText(/^0,4\d\s*km$/);
    const seq = await held(page, uuid);
    // The start was not moved; the end is a step before the turn.
    expect(seq[0]).toBe(0);
    expect(seq.at(-1)).toBeGreaterThan(30);
    expect(seq.at(-1)).toBeLessThan(WALK.length);

    await openReview(uuid);
    await expect(distance).toHaveText(/^0,4\d\s*km$/);
    await expect
        .poll(async () => (await sourceData(page, 'review-line'))?.geometry?.coordinates?.flat().length)
        .toBeLessThanOrEqual(seq.length);
    expect(problems).toEqual([]);
});

test('the focus waits on the menu while the track is fetched, also in the lowest window, and then goes to a handle', async ({
    page,
}) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Tur og hjemkjøring', PLACES, Date.now() - 86_400_000, { heights: false });
    let letGo = () => {};
    const held = new Promise<void>((go) => (letGo = go));
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-find').click();
    await showOwnWalks(page);
    await page.getByTestId(`map-trip-${uuid}`).click();
    await expect(page.getByTestId('map-review')).toBeVisible();
    // 400 % of a window of 1280 x 1024: there the trimmer takes the card's place, and not before it is there.
    await page.setViewportSize({ width: 320, height: 256 });
    await page.route('**/account/trips/**', async (route) => {
        await held;
        await route.fallback();
    });
    const menu = page.getByTestId(`map-trip-menu-${uuid}`);
    await menu.focus();
    await page.keyboard.press('Enter');
    await page.getByTestId(`map-trip-trim-${uuid}`).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText(t('map.trips.trim_fetching'))).toBeAttached();
    await expect(menu).toBeFocused();
    await expect(menu).toBeVisible();
    letGo();
    await expect(page.getByTestId('trim-handle-from')).toBeFocused();
});

test('a walk recorded in this browser, sent and then cut, shows the cut line and numbers after a reload', async ({
    page,
    context,
    baseURL,
}) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await steadyGeolocation(context);
    await walkingClock(context);
    // The shortest gap between fixes, so that the walk does not take a minute.
    await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
    await register(page, t);
    const { problems, openReview } = watchReview(page, baseURL!);
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-record').click();
    const offer = page.getByTestId('map-zone-offer-skip');
    await offer.waitFor({ state: 'visible', timeout: 3_000 }).then(
        () => offer.click(),
        () => undefined,
    );
    for (let i = 1; i <= 10; i++) {
        await nextFix(page, { latitude: START.lat + i * 12 * METRE, longitude: START.lon, accuracy: 8 });
    }
    await page.getByTestId('map-finish').click();
    await page.getByTestId('map-finish-save').click();
    await expect(page.getByTestId('map-numbers')).toHaveCount(0);

    // The walk is sent and ended.
    type Listed = { uuid: string; ended_at_ms: number | null };
    const sent = async (): Promise<Listed | undefined> =>
        (await (await page.request.get('/account/trips')).json()).trips.find((trip: Listed) => trip.ended_at_ms);
    await expect.poll(sent, { timeout: 30_000 }).toBeTruthy();
    const { uuid } = (await sent())!;
    const whole = (await held(page, uuid)).length;
    expect(whole).toBeGreaterThan(6);

    await openReview(uuid);
    const distance = page.getByTestId('map-review-distance');
    const before = await distance.textContent();
    await page.getByTestId(`map-trip-menu-${uuid}`).click();
    await page.getByTestId(`map-trip-trim-${uuid}`).click();
    await expect(page.getByTestId('trim-profile')).toBeVisible();
    for (let i = 0; i < 4; i++) await page.getByTestId('trim-handle-to').press('ArrowLeft');
    await page.getByTestId('map-trim-save').click();
    await expect(page.getByTestId('map-trim-kept-here')).toContainText(t('trim.kept_here'));
    await page.getByTestId('map-trim-confirm-yes').click();
    await expect(page.getByTestId('map-trim')).toHaveCount(0);
    await expect(distance).not.toHaveText(before!);
    const after = await distance.textContent();
    expect(await held(page, uuid)).toHaveLength(whole - 4);

    await openReview(uuid);
    await expect(distance).toHaveText(after!);
    await expect
        .poll(async () => (await sourceData(page, 'review-line'))?.geometry?.coordinates?.flat().length)
        .toBe(whole - 4);
    expect(problems).toEqual([]);
});

test('a recording that ends in a drive says so after Save, and opens the trimmer with the drive taken off', async ({
    page,
    context,
    baseURL,
}) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await steadyGeolocation(context);
    await walkingClock(context);
    await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
    await register(page, t);
    const problems = watchForProblems(page, baseURL!);
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-record').click();
    const offer = page.getByTestId('map-zone-offer-skip');
    await offer.waitFor({ state: 'visible', timeout: 3_000 }).then(
        () => offer.click(),
        () => undefined,
    );
    // A fix each 2 s: 8 steps of 3 m on foot, then 18 of 30 m, which is 50 km/h for more than half a minute.
    let north = 0;
    for (let i = 0; i < 26; i++) {
        north += i < 8 ? 3 : 30;
        await nextFix(page, { latitude: START.lat + north * METRE, longitude: START.lon, accuracy: 8 });
    }
    // Saved with no network: it says so all the same, and the button waits for the walk to be sent.
    await context.setOffline(true);
    await page.getByTestId('map-finish').click();
    await page.getByTestId('map-finish-save').click();

    const note = page.getByTestId('map-note-trim');
    await expect(note).toContainText(t('map.note.ends_in_drive'));
    const button = page.getByTestId('map-note-trim-open');
    await expect(button).toBeDisabled();
    await expect(button).toHaveText(t('map.trips.trim_waiting'));
    await context.setOffline(false);
    await expect(button).toBeEnabled({ timeout: 60_000 });
    await button.click();

    await expect(page.getByTestId('map-trim')).toBeVisible();
    await expect(page.getByTestId('map-trim-save')).toBeEnabled();
    await expect(page.getByTestId('trim-lost-to')).toContainText('Kuttes');
    await expect.poll(() => drawn(page, 'cut')).toBeGreaterThan(1);
    await expect(note).toHaveCount(0);
    // Nothing is saved: the server still has the drive, and Cancel leaves it there.
    await page.getByTestId('map-trim-cancel').click();
    const trips = (await (await page.request.get('/account/trips')).json()).trips;
    expect((await held(page, trips[0].uuid)).length).toBeGreaterThan(20);
    // The requests that failed while offline are the upload's and the map's: none is for code the note needed.
    expect(problems.filter((problem) => /\/build\//.test(problem))).toEqual([]);
});
