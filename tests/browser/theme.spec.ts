// The theme: the device's until the visitor chooses one, applied before the first paint by the theme's inline script
// (resources/views/partials/theme.html), switched by the header's button and remembered. The same script serves the landing
// page and the Vue pages. It also carries the signed-in hint that lets a cacheable page show "My profile" without a
// session. Every spec runs in a dark device (`playwright.config.ts`) unless it says otherwise.
import { expect, test } from '@playwright/test';
import { watchForProblems } from './support';

const theme = (page: import('@playwright/test').Page) => page.locator('html').getAttribute('data-theme');
const background = (page: import('@playwright/test').Page) =>
    page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);

test('a new visitor follows the device, also when it changes with the page open', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/');
    expect(await theme(page)).toBe('light');
    expect(await background(page)).toBe('rgb(233, 240, 232)');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#e9f0e8');

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await background(page)).toBe('rgb(8, 31, 25)');
    expect(await page.evaluate(() => localStorage.getItem('turlink-theme'))).toBeNull();
});

test('a chosen theme stays when the device says the other', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('turlink-theme', 'dark'));
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto('/en');
    expect(await theme(page)).toBe('dark');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.emulateMedia({ colorScheme: 'light' });
    expect(await theme(page)).toBe('dark');
});

test('a dark device gets the dark theme until the visitor switches, and the choice is remembered', async ({
    page,
    baseURL,
}) => {
    const problems = watchForProblems(page, baseURL!);
    await page.goto('/');

    expect(await theme(page)).toBe('dark');
    expect(await background(page)).toBe('rgb(8, 31, 25)');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#081f19');

    // In the dark the button leads to the light theme and says so.
    await page.getByRole('button', { name: 'Bruk lyst tema' }).click();
    expect(await theme(page)).toBe('light');
    expect(await background(page)).toBe('rgb(233, 240, 232)');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#e9f0e8');
    expect(await page.evaluate(() => localStorage.getItem('turlink-theme'))).toBe('light');

    // The switch made the page ask for the light theme's photo; let it arrive, or the reload cancels the request
    // and the watcher reports it as failed.
    await page.waitForLoadState('networkidle');
    // The stored choice is applied by the next document before anything is painted: no dark flash to wait out.
    await page.reload();
    expect(await theme(page)).toBe('light');
    await page.getByRole('button', { name: 'Bruk mørkt tema' }).click();
    expect(await theme(page)).toBe('dark');
    expect(await page.evaluate(() => localStorage.getItem('turlink-theme'))).toBe('dark');
    await page.waitForLoadState('networkidle');
    expect(problems).toEqual([]);
});

test('a theme chosen on the landing page is the theme of the tool', async ({ page }) => {
    await page.goto('/en');
    await page.getByRole('button', { name: 'Use the light theme' }).click();

    await page.goto('/en/rediger-kart');
    expect(await theme(page)).toBe('light');
});

test('the landing page works with scripts switched off: dark, and the languages still open', async ({
    browser,
    baseURL,
}) => {
    // Without the script nothing reads the device's setting: the server's own `dark` stands, on a light device too.
    const context = await browser.newContext({
        javaScriptEnabled: false,
        colorScheme: 'light',
        baseURL,
        viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    await page.goto('/en');

    expect(await page.locator('html').getAttribute('data-theme')).toBe('dark');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Hiking map of Norway – find and share hikes');
    // What is seen stands still on its first word: the words change by script (front-page.spec.ts).
    await expect(page.locator('.say [data-words] > :first-child')).toHaveText('Enjoy your');
    await expect(page.locator('.say > span:last-of-type')).toHaveText('walk.');

    await expect(page.getByRole('link', { name: 'Log in' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'My profile' })).toBeHidden();

    // The browser opens the flag menu and follows the links without JavaScript.
    const languages = page.locator('header details.lang');
    await expect(languages.locator('summary [data-flag="gb"]')).toBeVisible();
    await expect(languages.locator('ul')).toBeHidden();
    await languages.locator('summary').click();
    await expect(languages.getByRole('link')).toHaveCount(4);
    await languages.getByRole('link', { name: 'Español' }).click();
    await expect(page).toHaveURL('/es');
    await expect(languages.locator('summary [data-flag="es"]')).toBeVisible();
    await expect(languages.locator('a[aria-current]')).toHaveAttribute('lang', 'es');
    // And the page's words are in the document of the tool and the map too, before any script.
    for (const [path, heading] of [
        ['/en/om', 'What is TurLink?'],
        ['/en/rediger-kart', 'Open a GPX file'],
        ['/en/kart', 'Find hiking trails in Norway and record your walk'],
    ] as const) {
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 }), path).toHaveText(heading);
    }
    await context.close();
});

test('the header keeps Log in or the profile alongside the language flag', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/en');
    const header = page.locator('header');
    await expect(header.getByRole('link', { name: 'Log in' })).toBeVisible();
    await expect(header.getByRole('link', { name: 'My profile' })).toBeHidden();

    await page.evaluate(() => localStorage.setItem('turlink-account', '1'));
    await page.reload();
    await expect(header.getByRole('link', { name: 'My profile' })).toBeVisible();
    await expect(header.getByRole('link', { name: 'My profile' })).toHaveAttribute('href', '/en/profil');
    await expect(header.getByRole('link', { name: 'Log in' })).toBeHidden();
});

test('"About TurLink" is a page of its own, one press from the front page and with a way on to the map', async ({
    page,
}) => {
    await page.goto('/');
    await page.getByRole('link', { name: 'Om TurLink' }).click();
    await page.waitForURL('**/om');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Hva er TurLink?');
    await expect(page.getByRole('link', { name: 'Åpne kartet' })).toHaveAttribute('href', '/kart/');
    await expect(page.getByRole('link', { name: 'Åpne GPX-verktøyet' })).toHaveAttribute('href', '/rediger-kart');
});

test('the landing page is one screen on every device: nothing to scroll, in no language', async ({ page }) => {
    for (const [width, height] of [
        [320, 568],
        [390, 664],
        [744, 1133],
        [820, 1180],
        [1024, 768],
        [1440, 900],
    ] as const) {
        await page.setViewportSize({ width, height });
        for (const path of ['/', '/nn', '/en', '/es']) {
            await page.goto(path);
            const over = await page.evaluate(() => {
                const { scrollWidth, clientWidth, scrollHeight, clientHeight } = document.documentElement;
                return [scrollWidth - clientWidth, scrollHeight - clientHeight];
            });
            expect(over, `${path} at ${width}x${height}`).toEqual([0, 0]);
        }
    }
});

test('the live viewer and the rest of the site ease a theme press without freezing the page', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
    for (const path of ['/en/w', '/en/logg-inn', '/en/rediger-kart', '/en/teknologi']) {
        await page.goto(path);
        const toggle = page.locator('[data-theme-switch]:visible').first();
        await expect(toggle).toBeVisible();
        const start = await background(page);
        const colours = () =>
            page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--surface').trim());
        const surface = await colours();
        await toggle.click();
        await expect
            .poll(
                () =>
                    page.evaluate(() =>
                        document.documentElement.getAnimations().some((a) => {
                            const duration = Number(a.effect?.getTiming().duration);
                            return duration >= 1000 && duration <= 2000;
                        }),
                    ),
                { timeout: 900 },
            )
            .toBe(true);
        await page.waitForTimeout(340);
        const middle = await background(page);
        const partway = await colours();
        expect(middle).not.toBe(start);
        expect(partway).not.toBe(surface);
        await page.evaluate(() => Promise.all(document.documentElement.getAnimations().map((a) => a.finished)));
        expect(await background(page)).not.toBe(middle);
        expect(await colours()).not.toBe(partway);
        // The stored choice resolves before first paint. Only a press starts a transition.
        await page.reload();
        expect(await page.evaluate(() => document.documentElement.getAnimations().length)).toBe(0);
    }
});

test('the wordmark and the switch follow the page ink in both directions and keep their hover feedback', async ({
    page,
}) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
    await page.goto('/en/w');
    const toggle = page.locator('[data-theme-switch]');
    for (const theme of ['light', 'dark']) {
        await toggle.click();
        const { samples, hover } = await toggle.evaluate(async (button) => {
            const root = document.documentElement;
            const fade = root.getAnimations();
            const duration = (property: string) => {
                const style = getComputedStyle(button);
                const times = style.transitionDuration.split(', ');
                const index = style.transitionProperty.split(', ').indexOf(property);
                return Number.parseFloat(times[index % times.length]!);
            };
            const samples = [];
            for (const part of fade) part.pause();
            // Sample the same frame on slow and fast devices. A second transition on the
            // link or button would still be chasing an earlier value of the palette.
            for (const time of [300, 750, 1300]) {
                for (const part of fade) part.currentTime = time;
                await new Promise(requestAnimationFrame);
                const icon = button.querySelector(`.when-${root.dataset.theme} svg`)!;
                samples.push({
                    ink: getComputedStyle(root).color,
                    wordmark: getComputedStyle(document.querySelector('.brand')!).color,
                    icon: getComputedStyle(icon).color,
                    scale: duration('scale'),
                });
            }
            for (const part of fade) part.finish();
            return { samples, hover: duration('background-color') };
        });
        expect(new Set(samples.map(({ ink }) => ink)).size, theme).toBe(3);
        for (const sample of samples) {
            expect(sample.wordmark).toBe(sample.ink);
            expect(sample.icon).toBe(sample.ink);
            expect(sample.scale).toBeGreaterThan(0);
        }
        expect(hover).toBeGreaterThan(0);
    }
});

test('the live viewer honours reduced motion and lets a second press reverse the theme', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
    await page.goto('/en/w');
    const toggle = page.locator('[data-theme-switch]');
    const initial = await background(page);
    await toggle.click();
    await page.waitForTimeout(240);
    await toggle.click();
    await expect.poll(() => background(page)).toBe(initial);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await toggle.click();
    expect(await background(page)).toBe('rgb(233, 240, 232)');
    expect(await page.evaluate(() => document.documentElement.getAnimations().length)).toBe(0);
});
