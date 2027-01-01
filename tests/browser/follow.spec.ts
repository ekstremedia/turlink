// Following a route on `/kart` in the BUILT app (R27): the real WebAssembly core measures a made-up walk against a
// made-up trip of the account, and the page shows what the core says. A route of about a kilometre north from the
// middle of the example trip's box is put on the account; the browser's geolocation is then moved along it, off it and
// back, the way a walker would.
//
//   * Follow closes the review and draws the route (the `follow-route` source); its half of the bar is in the actions' place, with Record trip;
//   * the route is something to look at: the bar says that one is on it, or how far off it, and nothing is told of either;
//   * whoever chooses an end as the goal is told how far it is, and when they leave the route (two fixes over 50 m off it) and are back on it
//     (two within 40 m), and the goal goes by itself where it is reached;
//   * it can be walked either way, and round a loop;
//   * the walk that is recorded meanwhile has its own half, and goes on when the route is stopped.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { bar, ends, openHalf, says, stopFollowing } from './follow-support';
import { nextFix, steadyGeolocation, walkingClock } from './geolocation';
import { liveMapReady, sourceData, type Place } from './support';
import { START, STEP_DEG, routeFrom, seedTrip } from './trips-support';

test.setTimeout(120_000);

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string): string => {
    const text = texts[key];
    if (text === undefined) throw new Error(`no text ${key}`);
    return text;
};

test.use({
    permissions: ['geolocation'],
    geolocation: { latitude: START.lat, longitude: START.lon, accuracy: 8 },
    reducedMotion: 'reduce',
});

// `moveTo` moves the emulated position, on every test's own context.
test.beforeEach(({ context }) => steadyGeolocation(context));

/** The place `step` steps along the route (a step is 0.0009 degrees, 100 m), `east` degrees of longitude to the side of it. */
const along = (step: number, east = 0): Place => ({ lat: START.lat + step * STEP_DEG, lon: START.lon + east });
const moveTo = (context: BrowserContext, place: Place) =>
    context.setGeolocation({ latitude: place.lat, longitude: place.lon, accuracy: 8 });

async function follow(page: Page, uuid: string) {
    await page.getByTestId('map-find').click();
    await page.getByTestId('route-tab-mine').click();
    await page.getByTestId(`map-trip-${uuid}`).click();
    await page.getByTestId('map-review-follow').click();
    await expect(bar(page)).toBeVisible();
}

test('a loop has a way home both ways round, and the goal is not reached where the walk begins', async ({
    page,
    context,
}) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await register(page, t);
    const uuid = randomUUID();
    // About a kilometre: three steps north, 0.004 degrees east, back south and home along the parallel the start is on.
    await seedTrip(page, uuid, 'Rundturen', [along(0), along(3), along(3, 0.004), along(0, 0.004), along(0)]);
    await page.goto('/kart');
    await liveMapReady(page);
    await moveTo(context, along(1));
    await follow(page, uuid);
    await openHalf(page, 'route');
    await expect.poll(async () => (await ends(page))[0]).toBe(100);
    const [back, on] = await ends(page);
    expect(back + on).toBeGreaterThan(950);
    for (const end of ['start', 'end'])
        await expect(page.getByTestId(`map-goal-${end}`)).toContainText(t('map.follow.end_start'));

    await page.getByTestId('map-follow-name').click();
    const details = page.getByRole('complementary', { name: 'Rundturen' });
    await expect(details).toContainText(t('map.numbers.ascent'));
    await expect(details).toContainText(t('map.numbers.time'));
    await expect(details.getByTestId('map-profile')).toHaveAttribute('data-state', 'drawn');
    await details.getByRole('button', { name: t('nav.close') }).click();
    await expect(page.getByTestId('map-route-sheet')).toBeVisible();

    // On round it, the way that is longest.
    await page.getByTestId('map-goal-end').click();
    await expect.poll(() => says(page)).toBe('920 m til start');
    for (const [step, east, most] of [
        [2, 0, 850],
        [3, 0.002, 650],
        [1, 0.004, 350],
        [0, 0.0015, 100],
    ] as const) {
        await moveTo(context, along(step, east));
        await expect.poll(async () => (await ends(page))[1]).toBeLessThan(most);
    }
    await moveTo(context, along(0, 0.0001));
    await expect.poll(() => says(page)).toBe(t('map.follow.on_route'));
    await expect(page.getByTestId('map-goal-end')).toHaveAttribute('aria-pressed', 'false');
});

test('the bar says that one is on the route or how far off it, and of a goal how far it is and when they stray', async ({
    page,
    context,
}) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Fjellrunden', routeFrom(START));
    await page.goto('/kart');
    await expect(page.getByTestId('map-record')).toBeVisible();
    await liveMapReady(page);
    const dock = (await page.locator('.map-bar').boundingBox())!;

    await follow(page, uuid);
    await expect(page.getByTestId('map-review')).toHaveCount(0);
    // In the actions' place, and no larger: the map has all that it had.
    await expect(page.getByTestId('map-dock')).toHaveCount(0);
    await expect(bar(page).getByTestId('map-record')).toBeVisible();
    const after = (await page.locator('.map-bar').boundingBox())!;
    expect(after.y).toBeCloseTo(dock.y, 0);
    await expect
        .poll(async () => (await sourceData(page, 'follow-route'))?.geometry?.coordinates?.length ?? 0)
        .toBeGreaterThan(0);

    await moveTo(context, along(5));
    await expect.poll(() => says(page)).toBe(t('map.follow.on_route'));
    // Some 200 m to the side, twice: the bar has it, and nobody is told.
    await moveTo(context, along(5, 0.004));
    await page.waitForTimeout(300);
    await moveTo(context, along(5, 0.0041));
    await expect.poll(() => says(page)).toMatch(/^2[12]0 m til ruten$/);
    await expect(page.getByTestId('map-follow-off')).toHaveCount(0);

    // Back on it, half way: as far to each end, and one of them is the goal.
    await moveTo(context, along(6));
    await page.waitForTimeout(300);
    await moveTo(context, along(5));
    await openHalf(page, 'route');
    await expect.poll(() => ends(page)).toEqual([500, 500]);
    await page.getByTestId('map-goal-end').click();
    await expect.poll(() => says(page)).toBe('500 m til slutt');
    await expect(page.getByTestId('map-follow-tell')).toHaveAttribute('aria-checked', 'true');

    await moveTo(context, along(6, 0.004));
    await page.waitForTimeout(300);
    await moveTo(context, along(6, 0.0041));
    await expect(page.getByTestId('map-follow-off')).toHaveText(t('map.follow.off_route'));
    await moveTo(context, along(7));
    await page.waitForTimeout(300);
    await moveTo(context, along(7.1));
    await expect(page.getByText(t('map.follow.back_on_route'))).toBeVisible();

    // At the end the goal goes by itself, and with it what it had turned on.
    await moveTo(context, along(9.5));
    await page.waitForTimeout(300);
    await moveTo(context, along(10));
    await expect.poll(() => says(page)).toBe(t('map.follow.on_route'));
    await expect(page.getByTestId('map-follow-tell')).toHaveAttribute('aria-checked', 'false');

    // Home the same way: the other end is the goal now.
    await page.getByTestId('map-goal-start').click();
    await moveTo(context, along(6));
    await expect.poll(() => says(page)).toBe('600 m til start');

    await stopFollowing(page);
    await expect(page.getByTestId('map-dock')).toBeVisible();
    await expect.poll(async () => (await sourceData(page, 'follow-route'))?.geometry?.coordinates?.length ?? 0).toBe(0);
});

test('the walk has a half of its own, says nothing of the route in its sheet, and goes on when the route is stopped', async ({
    page,
    context,
}) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    await walkingClock(context);
    await register(page, t);
    const uuid = randomUUID();
    await seedTrip(page, uuid, 'Fjellrunden', routeFrom(START));
    await page.goto('/kart');
    await liveMapReady(page);
    await follow(page, uuid);
    await page.getByTestId('map-record').click();
    await page.getByTestId('map-zone-offer-skip').click();
    await expect(page.getByTestId('map-pair-walk')).toBeVisible();
    // A detour: 30 m on at a time, and never on the route.
    const fix = (step: number) => {
        const { lat, lon } = along(step, 0.004);
        return nextFix(page, { latitude: lat, longitude: lon, accuracy: 6 }, 20_000);
    };
    for (let n = 0; n <= 8; n++) await fix(n * 0.3);

    await expect.poll(() => says(page)).toMatch(/^2[12]0 m fra ruten$/);
    await expect(page.getByTestId('map-pair-numbers')).toContainText('0,24');
    await openHalf(page, 'walk');
    await expect(page.getByTestId('map-route-sheet')).toHaveCount(0);
    await expect(page.getByTestId('map-distance')).toHaveText('0,24\u00a0km');
    await expect(page.getByTestId('map-walk-sheet')).not.toContainText(/rute/i);

    await stopFollowing(page);
    await expect(page.getByTestId('map-status')).toHaveAttribute('data-state', 'recording');
    await fix(2.7);
    await expect(page.getByTestId('map-distance')).toHaveText('0,27\u00a0km');
});
