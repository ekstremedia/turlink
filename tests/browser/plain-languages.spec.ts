// The plain pages translate the current document. With scripts off their regular links still work.
import { expect, test, type Page } from '@playwright/test';

async function choose(page: Page, language: string) {
    const menu = page.locator('details.lang');
    await menu.locator('summary').click();
    await menu.locator(`a[hreflang="${language}"]`).click();
}

test('the same front page keeps its photo, theme and word changes through language history', async ({ page }) => {
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(1000);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/');
    const photo = await page.locator('.ridge.sunset').elementHandle();
    const requests: string[] = [];
    page.on('request', (request) => {
        if (request.isNavigationRequest()) requests.push(request.url());
    });
    await page.locator('[data-theme-switch]').click();
    await choose(page, 'en');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    expect(requests).toEqual([]);
    await expect(page).toHaveURL('/en');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(page.locator('main h1')).toHaveText('Hiking map of Norway – find and share hikes');
    await expect(page.getByRole('link', { name: 'Open the map' })).toHaveAttribute('href', '/en/kart/');
    await expect(page.locator('link[rel=canonical]')).toHaveAttribute('href', 'https://turlink.no/en');
    await expect(page.locator('meta[property="og:locale"]')).toHaveAttribute('content', /^en_/);
    const trigger = page.locator('header .lang summary');
    await expect(trigger).toBeFocused();
    await expect(trigger.locator('[data-flag="gb"]')).toBeVisible();
    const word = page.locator('[data-words] span:not(.goes, .next)');
    const before = await word.innerText();
    await page.clock.runFor(3400);
    await expect(word).not.toHaveText(before);
    await page.goBack();
    await expect(page.locator('html')).toHaveAttribute('lang', 'nb');
    await expect(trigger).toContainText('Norsk bokmål');
    await expect(trigger.locator('[data-flag="no"]')).toBeVisible();
    await page.goForward();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(trigger.locator('[data-flag="gb"]')).toBeVisible();
    expect(await photo!.evaluate((node) => node.isConnected)).toBe(true);
    expect(requests).toEqual([]);
});

test('the Norwegian flag keeps both written languages distinct and returns focus to the header', async ({ page }) => {
    await page.goto('/');
    const menu = page.locator('header details.lang');
    const trigger = menu.locator('summary');
    await expect(trigger).toContainText('Norsk bokmål');
    await expect(trigger.locator('[data-flag="no"]')).toBeVisible();
    await trigger.press('Enter');
    await expect(menu.locator('a[aria-current]')).toHaveText('Norsk bokmål');
    await menu.getByRole('link', { name: 'Nynorsk' }).press('Enter');
    await expect(page).toHaveURL('/nn');
    await expect(trigger).toBeFocused();
    await expect(trigger).toContainText('Nynorsk');
    await expect(trigger.locator('[data-flag="no"]')).toBeVisible();
    await expect(menu.locator('ul')).toBeHidden();
    await expect(menu.locator('a[aria-current]')).toHaveText('Nynorsk');
});

for (const route of ['om', 'kilder']) {
    test(`${route} shows the chosen flag and opens a menu of named flags`, async ({ page }) => {
        await page.goto(`/en/${route}`);
        const menu = page.locator('header details.lang');
        const trigger = menu.locator('summary.square');
        await expect(trigger).toHaveAccessibleName(/Language.*English/);
        await expect(trigger.locator('[data-flag="gb"] svg')).toBeVisible();
        await trigger.press('Enter');
        const links = menu.getByRole('link');
        await expect(links).toHaveText(['Norsk bokmål', 'Nynorsk', 'English', 'Español']);
        await expect(links.locator('svg.flag[aria-hidden="true"]:visible')).toHaveCount(4);
        const selected = menu.locator('a[aria-current="page"]');
        await expect(selected.locator('svg:not(.flag)')).toBeVisible();
        await links.filter({ hasText: 'Nynorsk' }).click();
        await expect(page).toHaveURL(`/nn/${route}`);
        await expect(trigger.locator('[data-flag="no"] svg')).toBeVisible();
        await expect(trigger).toBeFocused();
        await expect(menu.locator('ul')).toBeHidden();
        await expect(selected).toHaveText('Nynorsk');
    });
}

test('the language menu closes with Escape, with a press outside it and when the focus leaves it', async ({ page }) => {
    await page.goto('/om');
    const menu = page.locator('header .lang');
    const trigger = menu.locator('summary');
    await trigger.press('Enter');
    await expect(menu).toHaveAttribute('open');
    await menu.getByRole('link', { name: 'English' }).focus();
    await page.keyboard.press('Escape');
    await expect(menu).not.toHaveAttribute('open');
    await expect(trigger).toBeFocused();

    await trigger.click();
    await expect(menu).toHaveAttribute('open');
    await page.locator('main h1').click();
    await expect(menu).not.toHaveAttribute('open');

    await trigger.click();
    await menu.getByRole('link', { name: 'Español' }).focus();
    await expect(menu).toHaveAttribute('open');
    await page.locator('[data-theme-switch]').focus();
    await expect(menu).not.toHaveAttribute('open');
});

test('the first link leads past the header, in the chosen language and without a trace in the address', async ({
    page,
}) => {
    await page.goto('/om');
    await choose(page, 'es');
    await expect(page).toHaveURL('/es/om');
    const skip = page.locator('.skip');
    await expect(skip).toHaveText('Saltar al contenido');
    await skip.focus();
    await expect(skip).toBeInViewport({ ratio: 1 });
    await expect(skip).toHaveCSS('opacity', '1');
    await page.keyboard.press('Enter');
    await expect(page.locator('main')).toBeFocused();
    await expect(page).toHaveURL('/es/om');
    await page.keyboard.press('Tab');
    await expect(page.locator('main a').first()).toBeFocused();
});

// A route's page has a foot of its own inside `main`. The language change looked for the first one on the page, failed, and
// left the menu open over an unchanged page.
test('a page with two feet changes language as the others do', async ({ page }) => {
    await page.route('**/*ruter*', async (route) => {
        const response = await route.fetch();
        const body = (await response.text()).replace('</main>', '<article><footer>CC-BY-4.0</footer></article></main>');
        await route.fulfill({ response, body });
    });
    await page.goto('/ruter');
    await choose(page, 'es');
    await expect(page).toHaveURL('/es/ruter');
    await expect(page.locator('main h1')).toHaveText('Rutas de la comunidad');
    await expect(page.locator('main footer')).toHaveText('CC-BY-4.0');
    await expect(page.locator('.quiet-foot nav a').first()).toHaveText('Herramienta GPX');
    await expect(page.locator('header .lang')).not.toHaveAttribute('open');
    await expect(page.locator('header .lang summary')).toBeFocused();
});

test('a failed header language switch reopens the menu for a retry', async ({ page }) => {
    await page.goto('/');
    await page.route('**/es', (route) => route.abort(), { times: 1 });
    await choose(page, 'es');
    await expect(page.locator('header .lang')).toHaveAttribute('open');
    await expect(page.locator('header .lang summary')).toBeFocused();
    await expect(page.locator('.lang a[aria-current]')).toHaveAttribute('lang', 'nb');
    await page.locator('.lang a[lang="es"]').click();
    await expect(page).toHaveURL('/es');
    await expect(page.locator('header .lang summary [data-flag="es"]')).toBeVisible();
});

test('the notices, questions and technology pages keep their address suffix and draft', async ({ page }) => {
    for (const [address, label] of [
        ['/om', '¿Qué es TurLink?'],
        ['/oppdateringer', 'Novedades'],
        ['/kilder#satellite', 'Detrás de TurLink'],
        ['/personvern#satellite', 'Privacidad en tus rutas'],
        ['/vilkar', 'Condiciones de uso'],
        ['/teknologi', 'Con qué está hecho TurLink'],
        ['/teknologi?locked', 'Esta página está bloqueada'],
    ] as const) {
        await page.goto(address === '/om' ? '/om?unrelated=1' : address);
        await expect(page.locator('header .reading-tools .lang summary')).toBeVisible();
        await expect(page.locator('header .reading-tools [data-theme-switch]')).toBeVisible();
        await expect(page.locator('footer .lang, footer [data-theme-switch]')).toHaveCount(0);
        const shell = await page.locator('.quiet').elementHandle();
        if (address.endsWith('?locked')) await page.locator('#lock-word').fill('draft');
        const title = await page.title();
        await choose(page, 'es');
        await expect(page.locator('main h1')).toHaveText(label);
        await expect(page).toHaveURL('/es' + address);
        if (address.endsWith('#satellite')) await expect(page.locator('#satellite')).toBeInViewport();
        expect(await shell!.evaluate((node) => node.isConnected)).toBe(true);
        await expect(page).not.toHaveTitle(title);
        await expect(page.locator('.lang [aria-current]')).toHaveAttribute('lang', 'es');
        await expect(page.locator('.lang summary [data-flag="es"] svg')).toBeVisible();
        await expect(page.locator('.lang')).not.toHaveAttribute('open');
        if (address.endsWith('?locked')) {
            await expect(page.locator('#lock-word')).toHaveValue('draft');
            await expect(page.locator('.lock-form')).toHaveAttribute('action', '/es/teknologi');
        }
    }
});

test('a slow language response cannot replace the later choice', async ({ page }) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route('**/en/om', async (route) => {
        const response = await route.fetch();
        await hold;
        await route.fulfill({ response });
    });
    await page.goto('/om');
    const first = page.waitForRequest('**/en/om');
    await choose(page, 'en');
    await first;
    await choose(page, 'nn');
    await expect(page.locator('main h1')).toHaveText('Kva er TurLink?');
    const done = page.waitForResponse('**/en/om');
    release();
    await done;
    await expect(page).toHaveURL('/nn/om');
    await expect(page.locator('html')).toHaveAttribute('lang', 'nn');
});

test('a pending translation keeps focus on the control the reader moved to', async ({ page }) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route('**/en/om', async (route) => {
        await hold;
        await route.continue();
    });
    await page.goto('/om');
    await choose(page, 'en');
    // WebKit’s default Tab order skips buttons. The swap must keep whichever control has focus.
    const theme = page.locator('[data-theme-switch]');
    await theme.focus();
    await expect(theme).toBeFocused();
    release();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(theme).toBeFocused();
    await page.goBack();
    await expect(page.locator('html')).toHaveAttribute('lang', 'nb');
    await expect(theme).toBeFocused();
});

test('a failed translation keeps the current page and its form available for another try', async ({ page }) => {
    await page.goto('/teknologi?locked');
    await page.locator('#lock-word').fill('a draft');
    await page.route('**/es/teknologi?locked', (route) => route.abort(), { times: 1 });
    await choose(page, 'es');
    await expect(page.locator('.lang')).toHaveAttribute('open');
    await expect(page).toHaveURL('/teknologi?locked');
    await expect(page.locator('#lock-word')).toHaveValue('a draft');
    await page.locator('.lang a[hreflang="es"]').click();
    await expect(page).toHaveURL('/es/teknologi?locked');
    await expect(page.locator('#lock-word')).toHaveValue('a draft');
});

test.describe('without JavaScript', () => {
    test.use({ javaScriptEnabled: false, viewport: { width: 320, height: 568 } });

    test('an unavailable trip has ordinary language links that never carry the share code', async ({ page }) => {
        const response = await page.goto('/t/invalid-share');
        expect(response?.status()).toBe(404);
        const menu = page.locator('header .lang');
        await expect(menu.locator('summary')).toHaveAccessibleName(/Norsk bokmål/);
        await choose(page, 'es');
        await expect(page).toHaveURL('/es/t/unavailable');
        await expect(page.locator('html')).toHaveAttribute('lang', 'es');
        await expect(page.locator('#shared-unavailable h1')).toBeVisible();
        await expect(menu.locator('summary')).toHaveAccessibleName(/Español/);
    });
});
