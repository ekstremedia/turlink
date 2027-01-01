// The owner's ridge in the built app. Five uploaded recordings exercise the real fold including a
// short walk next to a long one. The long history uses only synthetic rows in the suite's database.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, judge, lowContrast, tabThrough } from './accessibility';
import { register } from './accounts-support';
import { databaseMissing, psqlConnection, readMarker } from './database';
import { liveMapReady, touchDrag } from './support';
import { SIZES, untidyDown } from './tidy';
import { START, routeFrom, seedTrip, captureWalk, setWeight } from './trips-support';

const nb: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const en: Record<string, string> = JSON.parse(readFileSync('lang/en.json', 'utf8'));
const t = (key: string) => nb[key]!;
const shots = process.env.TURLINK_SHOTS;
test.setTimeout(120_000);
test.beforeEach(() => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
});

/** A 20 m leg every 10 seconds stays below the car threshold. */
async function walk(page: Page, day: number, steps: number, month = 10) {
    const uuid = randomUUID();
    const line = routeFrom(START, steps).map(({ lon }, i) => ({ lon, lat: START.lat + i * 0.00018 }));
    await seedTrip(page, uuid, `Tur ${day}`, line, Date.UTC(2025, month, day, 15, 45), { heights: (i) => 720 + i / 2 });
    return uuid;
}

async function five(page: Page) {
    await register(page, t);
    for (const [day, legs] of [
        [3, 114],
        [9, 340],
        [10, 16],
        [18, 130],
        [25, 72],
    ] as const) {
        await walk(page, day, legs);
    }
    await page.getByTestId('profile-stats').click();
    await expect(page.getByTestId('stats-ridge')).toHaveAttribute('aria-valuemax', '4');
}

/** Exercise dark and light at a phone's and a desktop's width, and at more widths when pictures are asked for. */
async function inspect(page: Page, state: string) {
    for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
        await page.evaluate(() => document.fonts.ready);
        const sizes = [
            { width: 390, height: 844, letters: 1 },
            ...(shots
                ? [
                      { width: 320, height: 568, letters: 1 },
                      { width: 453, height: 747, letters: 1 },
                      { width: 1920, height: 1080, letters: 1 },
                      ...SIZES.filter((size) => size.tag !== 'w' && size.tag !== 'mx'),
                  ]
                : []),
            ...SIZES.filter((size) => size.tag === 'mx' || size.tag === 'w'),
        ];
        for (const { width, height, letters } of sizes) {
            await page.evaluate((scale) => {
                document.documentElement.style.fontSize = scale === 1 ? '' : `${scale * 100}%`;
            }, letters);
            const label = `${state}-${width}${letters > 1 ? '-large' : ''}-${colorScheme}`;
            await page.setViewportSize({ width, height });
            expect.soft(await untidyDown(page), label).toEqual([]);
            if (shots) await page.screenshot({ path: `${shots}/stats-${label}.png`, fullPage: true });
        }
        expect.soft(await axeViolations(page), `${state}, ${colorScheme}`).toEqual([]);
        expect.soft(await lowContrast(page), `${state}, ${colorScheme}`).toEqual([]);
    }
}

test('signed-in entry points lead to the empty calendar and a way back to the map', async ({ page }) => {
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-menu').click();
    await expect(page.getByTestId('map-menu-login')).toBeVisible();
    await expect(page.getByTestId('map-menu-stats')).toHaveCount(0);
    await register(page, t);
    await expect(page.getByTestId('profile-stats')).toHaveAttribute('href', '/statistikk');
    await page.goto('/kart');
    await liveMapReady(page);
    await page.getByTestId('map-menu').click();
    await page.getByTestId('map-menu-stats').click();
    await expect(page.getByText(t('stats.none'))).toBeVisible();
    await expect(page.locator('main a[href="/kart/"]')).toBeVisible();
    await expect(page.getByTestId('stats-ridge')).toHaveCount(0);
});

test('the numbers line up below their labels and changing language keeps the period and measure', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await register(page, t);
    await walk(page, 25, 72);
    await page.goto('/statistikk#2025');
    const ridge = page.getByTestId('stats-ridge');
    await expect(ridge).toHaveAccessibleName(t('stats.distance'));
    await page.evaluate(() => document.fonts.ready);
    const cells = await page.locator('button[data-testid^="stats-metric-"]').evaluateAll((buttons) =>
        buttons.map((button) => ({
            row: button.getBoundingClientRect().top,
            label: button.querySelector('span')!.getBoundingClientRect().bottom,
            value: button.querySelector('strong')!.getBoundingClientRect().top,
        })),
    );
    const first = cells.filter((cell) => cell.row === cells[0]!.row);
    expect.soft(first.length).toBeGreaterThan(1);
    expect.soft(first.filter((cell) => cell.value < cell.label)).toEqual([]);
    expect.soft(new Set(first.map((cell) => Math.round(cell.value))).size).toBe(1);

    await page.getByTestId('stats-metric-1').click();
    await expect(ridge).toHaveAccessibleName(t('stats.time'));
    await page.locator('.lang > summary').click();
    await page.locator('.lang a[hreflang="en"]').click();
    await expect(page).toHaveURL(/\/en\/statistikk#2025$/);
    await expect(page.getByTestId('stats-year')).toHaveAttribute('aria-pressed', 'true');
    await expect.soft(page.getByTestId('stats-year')).toHaveText(en['stats.year']!);
    await expect.soft(page.getByTestId('stats-metric-0')).toContainText(en['stats.distance']!);
    await expect.soft(ridge).toHaveAccessibleName(en['stats.time']!);
    await expect.soft(ridge).toHaveAccessibleDescription(en['stats.by_week']!);
});

test('a peak opens without moving the ridge or touching its focus ring at twice the text size', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await five(page);
    await page.evaluate(async () => {
        document.documentElement.style.fontSize = '200%';
        await document.fonts.ready;
    });
    const ridge = page.getByTestId('stats-ridge');
    const top = () => ridge.evaluate((node) => node.getBoundingClientRect().top + window.scrollY);
    const before = await top();
    await ridge.press('Home');
    const action = page.getByTestId('stats-peak-open');
    await expect(action).toBeVisible();
    expect(await top()).toBeCloseTo(before, 0);
    const bottom = await action.evaluate((node) => node.getBoundingClientRect().bottom + window.scrollY);
    expect(before - bottom).toBeGreaterThanOrEqual(12);
    await ridge.press('Escape');
    await expect(action).toHaveCount(0);
    expect(await top()).toBeCloseTo(before, 0);
});

test('five walks, keyboard selection, measures and browser history', async ({ page }) => {
    await five(page);
    const slider = page.getByTestId('stats-ridge');
    const value = page.getByTestId('stats-value');
    const open = page.getByTestId('stats-peak-open');
    await inspect(page, 'five-month');
    const controls = (await tabThrough(page)).filter((stop) => stop.where.includes('testid=stats-'));
    expect(controls.some((stop) => stop.where.includes('stats-ridge'))).toBe(true);
    expect(controls.filter((stop) => !stop.visible || !stop.ring)).toEqual([]);
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(30);
    const total = await value.innerText();
    if (shots) {
        // Match the press-to-first-frame measurement in speed.spec.ts. Retain the samples
        // separately from the functional checks, whose workers can share a busy machine.
        const timings = await page.evaluate(async () => {
            const samples: number[] = [];
            for (const i of [1, 0, 1, 0, 1, 0]) {
                const button = document.querySelector<HTMLButtonElement>(`[data-testid="stats-metric-${i}"]`)!;
                const displayed = () => document.querySelector('[data-testid="stats-value"]')!.textContent;
                const before = displayed();
                const start = performance.now();
                button.click();
                await new Promise<void>((resolve) => {
                    const frame = () => {
                        if (displayed() !== before || performance.now() - start > 1000) resolve();
                        else requestAnimationFrame(frame);
                    };
                    requestAnimationFrame(frame);
                });
                samples.push(performance.now() - start);
            }
            return samples;
        });
        console.log('Statistics measure change (ms)', timings);
    }
    await page.getByTestId('stats-metric-1').click();
    await expect(value).not.toHaveText(total);
    await expect(page.getByTestId('stats-metric-0')).toBeFocused();
    await page.getByTestId('stats-metric-0').click();
    await expect(value).toHaveText(total);
    await page.mouse.move(1, 1);
    await slider.press('Home');
    await slider.press('ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuenow', '1');
    await expect(slider).toHaveAttribute('aria-valuetext', /9\. november 2025 .*6,8/);
    await slider.press('ArrowRight');
    await expect(slider).toHaveAttribute('aria-valuenow', '2');
    await expect(slider).toHaveAttribute('aria-valuetext', /10\. november 2025 .*320/);
    await expect(open).toBeVisible();
    if (shots) await inspect(page, 'five-selected');
    await slider.press('Escape');
    await expect(open).toBeHidden();
    await slider.press('End');
    await slider.press('Enter');
    await expect(page).toHaveURL(/#2025-11-25$/);
    await expect(page.getByRole('link', { name: /Tur 25/ })).toBeVisible();
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(24);
    if (shots) await inspect(page, 'five-day');
    await page.getByTestId('stats-prev').click();
    await expect(page).toHaveURL(/#2025-11-18$/);
    await page.goBack();
    await expect(page).toHaveURL(/#2025-11-25$/);
    await page.goBack();
    await expect(page).toHaveURL(/#2025-11$/);
    await page.getByTestId('stats-next').click();
    await expect(page.getByText(t('stats.empty'))).toBeVisible();
    await expect(slider).toHaveCount(0);
    await page.getByTestId('stats-prev').click();
    await page.getByTestId('stats-year').click();
    await expect(page).toHaveURL(/#2025$/);
    await inspect(page, 'five-year');
    await slider.press('End');
    await slider.press('Enter');
    await expect(page).toHaveURL(/#2025-11$/);
    await page.getByTestId('stats-day').click();
    await expect(page).toHaveURL(/#2025-11-25$/);
    await page.getByTestId('stats-prev').click();
    await page.getByTestId('stats-month').click();
    await page.getByTestId('stats-day').click();
    await expect(page).toHaveURL(/#2025-11-18$/);
});

test('optional profile measurements persist, adjust active calories and can be cleared', async ({ page }) => {
    await five(page);
    const add = page.getByRole('link', { name: t('stats.add_weight') });
    const energy = page.getByTestId('stats-metric-4');
    const estimate = page.getByTestId('stats-value');
    await expect(energy).toHaveCount(0);
    await add.click();
    const input = (name: string) => page.locator(`#body-measurements input[name="${name}"]`);
    const weight = input('weight_kg');
    const height = input('height_cm');
    async function save(name: 'weight_kg' | 'height_cm', text: string, expected: number | null) {
        const field = input(name);
        await field.fill(text);
        const patch = page.waitForResponse((r) => r.url().endsWith('/account/me') && r.request().method() === 'PATCH', {
            timeout: 15_000,
        });
        await field.press('Enter');
        const saved = await patch;
        expect(saved.ok()).toBe(true);
        expect(saved.request().postDataJSON()).toEqual({ settings: { [name]: expected } });
    }
    await save('height_cm', '175', 175);
    await save('weight_kg', '71,5', 71.5);
    await page.reload();
    await expect(height).toHaveValue('175');
    await expect(weight).toHaveValue('71,5');
    await weight.fill('71,55');
    await weight.press('Enter');
    await expect(weight).toHaveAttribute('aria-invalid', 'true');
    // What was typed stays to be put right, and the keyboard with it.
    await expect(weight).toHaveValue('71,55');
    await expect(weight).toBeFocused();
    await expect(page.locator('#body-measurements').getByRole('alert')).toHaveText(
        t('account.settings.weight_invalid'),
    );
    await page.getByTestId('profile-stats').click();
    await expect(page.getByText(t('stats.estimate'))).toBeVisible();
    await energy.click();
    await expect(estimate).toHaveText(/≈\s*\d[\d\s]*kcal/);
    await expect(page.getByTestId('stats-ridge')).toHaveAccessibleName(t('stats.calories'));
    const first = await estimate.innerText();
    await page.mouse.move(1, 1);
    await inspect(page, 'five-calories');

    await page.goto('/profil#body-measurements');
    await save('weight_kg', '83.5', 83.5);
    await save('height_cm', '180', 180);
    await page.getByTestId('profile-stats').click();
    await energy.click();
    await expect(estimate).not.toHaveText(first);
    await page.goto('/profil#body-measurements');
    await save('weight_kg', '', null);
    await save('height_cm', '', null);
    await page.reload();
    await expect(height).toHaveValue('');
    await expect(weight).toHaveValue('');
    await page.getByTestId('profile-stats').click();
    await expect(add).toBeVisible();
    await expect(energy).toHaveCount(0);
});

test.describe('touch selection', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
    test('drag reads walked days, the separate line opens one and an hour never opens another page', async ({
        page,
    }) => {
        await five(page);
        const slider = page.getByTestId('stats-ridge');
        await slider.scrollIntoViewIfNeeded();
        const { x, y, width, height } = (await slider.boundingBox())!;
        await touchDrag(page, { x: x + 3, y: y + height / 2 }, { x: width - 6 });
        await expect(slider).toHaveAttribute('aria-valuenow', '4');
        await expect(page).toHaveURL(/#2025-11$/);
        await page.getByTestId('stats-peak-open').tap();
        await expect(page).toHaveURL(/#2025-11-25$/);
        await slider.tap();
        await expect(page.getByTestId('stats-peak-open')).toBeHidden();
        await expect(page).toHaveURL(/#2025-11-25$/);
    });
});

test('older details can be retried and the next day reuses the loaded month', async ({ page }) => {
    await register(page, t);
    await walk(page, 5, 44, 9);
    await walk(page, 15, 88, 9);
    await walk(page, 25, 33);
    const reads: string[] = [];
    await page.route('**/account/stats/months/*', async (route) => {
        reads.push(new URL(route.request().url()).pathname);
        if (reads.length === 1) await route.fulfill({ status: 503, json: {} });
        else await route.continue();
    });
    await page.goto('/statistikk#2025-10-05');
    const retry = page.getByTestId('stats-retry');
    await expect(page.getByRole('status').getByText(t('stats.failed'))).toBeVisible();
    await judge(page, '/statistikk (a day that did not load)', { fewest: 5 });
    await retry.press('Enter');
    await expect(page.getByRole('link', { name: /Tur 5/ })).toBeVisible();
    // The button went with the failure: the keyboard is on what came in its place.
    await expect(page.getByTestId('stats-ridge')).toBeFocused();
    await page.getByTestId('stats-next').press('Enter');
    await expect(page.getByRole('link', { name: /Tur 15/ })).toBeVisible();
    await expect(page.getByTestId('stats-next')).toBeFocused();
    await expect(page.getByRole('status').filter({ hasText: /^15\. oktober 2025: / })).toHaveCount(1);
    expect(reads).toEqual(['/account/stats/months/2025-10', '/account/stats/months/2025-10']);
});

test('changing day cancels an older read and returning after an account change hides private history', async ({
    page,
}) => {
    await register(page, t);
    await walk(page, 5, 44, 9);
    await walk(page, 25, 33);
    const delayed = Promise.withResolvers<void>();
    const path = '**/account/stats/months/2025-10';
    await page.route(path, async (route) => {
        await delayed.promise;
        await route.continue();
    });
    const request = page.waitForRequest(path);
    await page.goto('/statistikk#2025-10-05');
    const pending = await request;
    const cancelled = page.waitForEvent('requestfailed', { predicate: (r) => r === pending, timeout: 10_000 });
    try {
        await page.getByTestId('stats-next').click();
    } finally {
        delayed.resolve();
    }
    await cancelled;
    await expect(page.getByRole('link', { name: /Tur 25/ })).toBeVisible();

    // A restored page may have missed the other tab's storage event while it was frozen.
    await page.evaluate(() => {
        const generation = 'turlink-account-generation';
        localStorage.setItem(generation, String(Number(localStorage.getItem(generation)) + 1));
        window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    const calendar = page.getByTestId('stats-page');
    await expect(calendar.getByRole('link')).toHaveAttribute('href', '/logg-inn');
    await expect(calendar).not.toContainText('Tur 25');
    await expect(page.getByTestId('stats-ridge')).toHaveCount(0);
});

test('an excluded trip stays out after reload, and a failed save restores the switch', async ({ page }) => {
    await register(page, t);
    const uuid = await walk(page, 20, 45);
    const endpoint = `/account/trips/${uuid}`;
    await page.goto(`/turer/${uuid}`);
    const choice = page.getByTestId('trip-stats');
    await expect(choice).toHaveRole('switch');
    await expect(choice).toHaveAttribute('aria-checked', 'true');
    const saved = page.waitForResponse((r) => r.url().endsWith(endpoint) && r.request().method() === 'PATCH');
    await choice.click();
    expect((await saved).status()).toBe(200);
    await page.reload();
    await expect(choice).toHaveAttribute('aria-checked', 'false');
    await page.route(endpoint, (route) =>
        route.request().method() === 'PATCH' ? route.fulfill({ status: 503, json: {} }) : route.continue(),
    );
    await choice.click();
    await expect(page.getByText(t('trip.page.stats_failed'))).toBeVisible();
    await expect(choice).toHaveAttribute('aria-checked', 'false');
    await page.goto('/statistikk');
    await expect(page.getByText(t('stats.none'))).toBeVisible();
});

/** Fill two years without hundreds of uploads competing for the account's minute limit. */
function twoYears(username: string) {
    const marker = readMarker();
    if (!marker) throw new Error('no throwaway database');
    const { url, env, remove } = psqlConnection(marker.url);
    try {
        execFileSync('psql', [url, '-w', '-v', 'ON_ERROR_STOP=1', '-v', `walker=${username}`], {
            env,
            input: `WITH calendar AS (
                SELECT date_trunc('month', current_date) - n * interval '1 month'
                    + d * interval '1 day' + interval '15 hours' AS started,
                    380 + (n * 1531 + d * 793) % 8200 AS metres
                FROM generate_series(1, 24) n CROSS JOIN unnest(ARRAY[1, 4, 8, 9, 13, 16, 21, 26]) d
            ), walks AS (
                INSERT INTO trips (uuid, user_id, name, started_at, ended_at, distance_m, created_at, updated_at)
                SELECT gen_random_uuid(), users.id, 'Ettermiddagstur', started, started + interval '1 hour', metres, now(), now()
                FROM calendar CROSS JOIN users WHERE username=:'walker'
                RETURNING id,user_id,started_at,distance_m
            )
            INSERT INTO trip_hours (trip_id,user_id,day,hour,distance_m,moving_s,steps,ascent_m,highest_m)
            SELECT id,user_id,(started_at AT TIME ZONE 'UTC')::date,15,distance_m,3600,
                   round(distance_m*1.25)::bigint,round(distance_m/20),600+round(distance_m/20) FROM walks;`,
            stdio: 'pipe',
        });
    } finally {
        remove();
    }
}

test('two years of walks show the all-time records and open a year with the mouse', async ({ page }) => {
    test.skip(!readMarker(), 'the synthetic history needs a throwaway database');
    const username = await register(page, t);
    twoYears(username);
    await page.goto('/es/statistikk#all');
    const ridge = page.getByTestId('stats-ridge');
    await expect(ridge).toHaveAttribute('aria-valuemax', '23');
    await expect(page.getByTestId('stats-records')).toBeVisible();
    await inspect(page, 'two-years');
    const records = page.getByTestId('stats-records');
    await expect(records.locator('a[href^="/es/turer/"]')).toHaveCount(2);
    await records.locator('a[href^="#"]').first().click();
    await expect(page).toHaveURL(/\/es\/statistikk#\d{4}-\d{2}-\d{2}$/);
    await expect(page.getByRole('link', { name: /Ettermiddagstur/ })).toBeVisible();
    await page.getByTestId('stats-all').click();
    await expect(ridge).toHaveAttribute('aria-valuemax', '23');
    // Pick a whole year in the middle, where several months contribute.
    await ridge.click({ position: { x: (await ridge.boundingBox())!.width / 2, y: 40 } });
    await expect(page).toHaveURL(/\/es\/statistikk#\d{4}$/);
    await expect(page.getByTestId('stats-records')).toBeHidden();
    await inspect(page, 'two-years-year');
});

test('one finished walk in the owner view and sharing sheet', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await register(page, t);
    await setWeight(page);
    const uuid = randomUUID();
    const radians = (i: number) => (2 * Math.PI * i) / 300;
    const loop = Array.from({ length: 301 }, (_, i) => ({
        lat: START.lat - 0.008 + 0.006 * Math.sin(radians(i)) + 0.0006 * Math.cos(3 * radians(i)),
        lon: START.lon - 0.034 + 0.012 * Math.cos(radians(i)) + 0.001 * Math.sin(5 * radians(i)),
    }));
    await seedTrip(page, uuid, 'Rundtur', loop, Date.UTC(2025, 10, 9, 15), {
        heights: (i) => 720 + 54 * (1 - Math.cos(radians(i))),
        steps: (i) => 19 * i,
    });
    await page.goto('/turer/' + uuid + '#share');
    await expect(page.getByTestId('share-preview')).toBeVisible();
    await expect(page.locator('#gpx-trip-title')).toBeAttached();
    const shared = page.getByTestId('share-walk-summary');
    const overview = page.getByTestId('trip-walk-summary');
    await expect(shared).toContainText(t('trip.page.private_stats'));
    await expect(shared).toContainText(t('stats.steps'));
    await expect(shared).toContainText(/5\s*700/);
    await expect(shared).toContainText(/≈ \d+ kcal/);
    const readings = await shared.locator('strong').allTextContents();
    expect(readings).toHaveLength(5);
    await captureWalk(page, 'share');
    await page.getByTestId('share-preview').click();
    await expect(page.getByTestId('reader-preview')).toBeVisible();
    await expect(overview).toHaveCount(0);
    await expect(shared).toHaveCount(0);
    await page.getByTestId('preview-back').click();
    await expect(shared).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('share-sheet')).toBeHidden();
    await expect(overview.locator('strong')).toHaveText(readings);
    await captureWalk(page, 'walk');
    await page.goto('/statistikk#2025-11-09');
    for (const [i, reading] of readings.entries())
        await expect(page.getByTestId(i ? 'stats-metric-' + i : 'stats-value')).toContainText(reading);
});

test('a missing weight links to the profile in the walk and sharing sheet', async ({ page }) => {
    await register(page, t);
    const uuid = await walk(page, 8, 90);
    for (const locale of ['es', 'nn']) {
        await page.goto('/' + locale + '/turer/' + uuid + '#share');
        const sheet = page.getByTestId('share-walk-summary');
        const link = sheet.locator('a');
        await expect(link).toHaveAttribute('href', '/' + locale + '/profil#body-measurements');
        expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await captureWalk(page, 'share', locale);
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('share-sheet')).toBeHidden();
        await expect(page.locator('.stats-choice a')).toHaveAttribute(
            'href',
            '/' + locale + '/profil#body-measurements',
        );
        await captureWalk(page, 'walk', locale);
    }
});
