// Browser tests for the /rediger-kart page's shell: it boots Inertia, mounts the Vapor components inside it
// and shows them in the language of the address. Component tests cannot show that the build and the
// page wire up; this does. Opening files is in `viewer.spec.ts`.
import { expect, test } from '@playwright/test';
import { TILES_CACHE } from '../../resources/js/sw/names';
import { openPage, openTrip, watchForProblems, ZONE, ZONE_ES } from './support';
import { untidy } from './tidy';

test('the page mounts its Vapor components inside Inertia', async ({ page, baseURL }) => {
    const problems = watchForProblems(page, baseURL!);

    await page.goto('/rediger-kart');

    // The page is rendered by the client (no SSR), so the controls exist only once JavaScript ran.
    await expect(page.getByRole('button', { name: 'Prøv eksempelturen' })).toBeVisible();
    await expect(page.getByLabel(ZONE)).toBeAttached();

    expect(problems).toEqual([]);
});

// The welcome screen in each language: its heading, the tool's name in the toolbar, the document's title, the
// example row and the zone's name.
const languages = [
    {
        path: '/rediger-kart',
        lang: 'nb',
        heading: 'Åpne en GPX-fil',
        tool: 'GPX-verktøy',
        title: 'Åpne og rediger GPX-filer på kartet',
        example: 'Prøv eksempelturen',
        zone: ZONE,
        draw: 'Lag en ny rute',
    },
    {
        path: '/nn/rediger-kart',
        lang: 'nn',
        heading: 'Opne ei GPX-fil',
        tool: 'GPX-verktøy',
        title: 'Opne og rediger GPX-filer på kartet',
        example: 'Prøv eksempelturen',
        zone: 'Vel GPX-fil eller slepp fila her',
        draw: 'Lag ei ny rute',
    },
    {
        path: '/en/rediger-kart',
        lang: 'en',
        heading: 'Open a GPX file',
        tool: 'GPX tool',
        title: 'Open and edit GPX files on a map',
        example: 'Try the example trip',
        zone: 'Choose a GPX file or drop the file here',
        draw: 'Create a new route',
    },
    {
        path: '/es/rediger-kart',
        lang: 'es',
        heading: 'Abrir un archivo GPX',
        tool: 'Herramienta GPX',
        title: 'Abre y edita archivos GPX en un mapa',
        example: 'Probar la ruta de ejemplo',
        zone: ZONE_ES,
        draw: 'Crear una ruta nueva',
    },
];

for (const { path, lang, heading, tool, title, example, zone, draw } of languages) {
    test(`${path} is shown in ${lang}`, async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);

        await page.goto(path);

        await expect(page.locator('html')).toHaveAttribute('lang', lang);
        await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
        await expect(page.getByRole('banner').locator('strong')).toHaveText(tool);
        await expect(page.getByRole('button', { name: example })).toBeVisible();
        await expect(page.getByRole('button', { name: draw })).toBeVisible();
        await expect(page.getByLabel(zone)).toBeAttached();
        await expect(page).toHaveTitle(new RegExp(`^${title} · `));

        expect(problems).toEqual([]);
    });
}

test('the welcome screen has its parts: the toolbar, the panel with its zone and rows, the privacy line', async ({
    page,
}) => {
    await page.goto('/rediger-kart');

    const toolbar = page.getByRole('banner');
    await expect(toolbar.getByRole('link', { name: 'TurLink, hjem' })).toHaveAttribute('href', '/');
    await expect(toolbar.getByRole('button', { name: 'Hjelp' })).toBeVisible();
    await expect(toolbar.getByRole('button', { name: 'Bruk lyst tema' })).toBeVisible();
    const panel = page.locator('.open-panel');
    await expect(panel.getByRole('heading', { level: 1 })).toHaveText('Åpne en GPX-fil');
    await expect(panel).toContainText('Utforsk sporet, rett GPS-feil og se høydeprofilen.');
    await expect(panel).toContainText(
        'Filen åpnes lokalt. Du velger selv om du vil lagre eller dele en rute på TurLink.',
    );
    // The zone is a label around a real file input, still reachable and still named.
    await expect(panel.getByLabel(ZONE)).toHaveAttribute('type', 'file');
    // Nothing of a trip is there before one is opened.
    await expect(page.locator('[data-total]')).toHaveCount(0);
    await expect(page.locator('.work')).toHaveCount(0);
});

test('the whole GPX welcome panel and languages fit on laptops and phones with every entry available', async ({
    page,
}) => {
    await page.setViewportSize({ width: 1728, height: 882 });
    await openPage(page);
    await page.evaluate(() => document.fonts.ready);
    const panel = page.locator('.open-panel');
    const firstVisit = await panel.boundingBox();
    await openTrip(page, 'loop');
    await page.locator('[data-tool="save"]').click();
    await page.locator('[data-project="name"]').fill('Runde');
    await page.locator('[data-project="submit"]').click();
    await expect(page.locator('dialog[open]')).toHaveCount(0);

    // The welcome screen also offers account routes and removal of tiles kept on an earlier visit.
    await page.evaluate(async (name) => {
        localStorage.setItem('turlink-account', '1');
        const cache = await caches.open(name);
        await cache.put('/__tiles__/sample', new Response('tile'));
    }, TILES_CACHE);
    for (const { path } of languages) {
        await openPage(page, path);
        await expect(page.locator('[data-open="projects"]')).toBeVisible();
        await expect(page.locator('[data-keep="tiles-offer"]')).toBeVisible();
        await expect(page.locator('[data-open="library"]')).toBeVisible();
        await expect(page.locator('.open-item:visible')).toHaveCount(6);
        await page.evaluate(() => document.fonts.ready);
        for (const [width, height] of [
            [1728, 882],
            [1280, 720],
            [920, 640],
            [680, 820],
            [390, 844],
            [375, 667],
            [360, 740],
        ]) {
            await page.setViewportSize({ width, height });
            const size = `${path} at ${width} × ${height}`;
            if (width === 1728) expect(await panel.boundingBox(), size).toEqual(firstVisit);
            expect.soft(await page.evaluate(() => document.documentElement.scrollHeight), size).toBe(height);
            await expect(panel, size).toBeInViewport({ ratio: 1 });
            await expect(page.locator('.toolbar .lang > summary'), size).toBeInViewport({ ratio: 1 });
            await expect(page.locator('.toolbar [data-theme-switch]'), size).toBeInViewport({ ratio: 1 });
            if (width <= 390) {
                const toolbar = await page.locator('.toolbar').boundingBox();
                const top = (await panel.boundingBox())!.y - toolbar!.height;
                expect.soft(top, size).toBeLessThanOrEqual(16);
                const upload = await page.locator('.drop-zone').boundingBox();
                expect.soft(upload!.height, size).toBeLessThanOrEqual(72);
                expect.soft(upload!.height, size).toBeGreaterThanOrEqual(44);
            }
            expect.soft(await untidy(page), size).toEqual([]);
        }
    }
});

test('"Help" opens what the site says about itself, with a way into the example trip', async ({ page }) => {
    await page.goto('/rediger-kart');
    await page.getByRole('button', { name: 'Hjelp' }).click();

    const help = page.getByRole('dialog', { name: 'Om TurLink' });
    await expect(help).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(help).toBeHidden();
    // The focus comes back to the button that opened it.
    await expect(page.getByRole('button', { name: 'Hjelp' })).toBeFocused();

    await page.getByRole('button', { name: 'Hjelp' }).click();
    await help.getByRole('button', { name: 'Prøv eksempelturen', exact: true }).click();

    await expect(help).toBeHidden();
    await expect(page.locator('[data-viewer="status"]')).toContainText('Åpnet Eksempelturen');
});

test('Help keeps the example and navigation visible on a landscape phone', async ({ page }) => {
    await page.setViewportSize({ width: 740, height: 360 });
    await openPage(page, '/es/rediger-kart');
    await page.locator('[data-tool="help"]').click();
    const help = page.getByRole('dialog');
    await page.evaluate(() => document.fonts.ready);
    await expect(help.locator('[data-tool="help-example"]')).toBeInViewport({ ratio: 1 });
    await expect(help.getByRole('link', { name: 'Buscar rutas en el mapa' })).toBeInViewport({ ratio: 1 });
    await expect(help.getByRole('link', { name: 'Preguntas frecuentes' })).toBeInViewport({ ratio: 1 });
});

test('Help keeps the map and FAQ links readable at twice the text size', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openPage(page, '/es/rediger-kart');
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    await page.locator('[data-tool="help"]').click();
    const help = page.getByRole('dialog');
    await expect(help.getByRole('link', { name: 'Buscar rutas en el mapa' })).toHaveAttribute('href', '/es/kart/');
    await expect(help.getByRole('link', { name: 'Preguntas frecuentes' })).toHaveAttribute('href', '/es/om');
    await page.evaluate(() => document.fonts.ready);
    for (const item of [help, ...(await help.locator('.btn').all())]) {
        expect(await item.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
});

test('the toolbar links to the profile only on a device that has logged in (the same hint as the landing page)', async ({
    page,
}) => {
    await page.goto('/rediger-kart');
    await expect(page.getByRole('link', { name: 'Min profil' })).toBeHidden();

    await page.evaluate(() => localStorage.setItem('turlink-account', '1'));
    await page.reload();

    await expect(page.getByRole('link', { name: 'Min profil' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Min profil' })).toHaveAttribute('href', '/profil');
});

test('the theme switch of the toolbar is the site’s: it switches, remembers and changes the page’s colour', async ({
    page,
}) => {
    await page.goto('/rediger-kart');
    const toolbar = page.getByRole('banner');
    const colour = () => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
    expect(await colour()).toBe('rgb(8, 31, 25)');

    await toolbar.getByRole('button', { name: 'Bruk lyst tema' }).click();

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    expect(await colour()).toBe('rgb(233, 240, 232)');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#e9f0e8');
    expect(await page.evaluate(() => localStorage.getItem('turlink-theme'))).toBe('light');
    // Remembered: the next visit starts light, with no dark flash (the script runs in the head).
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await expect(toolbar.getByRole('button', { name: 'Bruk mørkt tema' })).toBeVisible();
});

test('the language switcher links to the same page in each language, and stores nothing', async ({
    page,
    context,
    baseURL,
}) => {
    const problems = watchForProblems(page, baseURL!);

    await openPage(page);
    const nav = page.locator('.toolbar .lang');
    const toggle = nav.locator('summary');
    await expect(toggle).toHaveAccessibleName('Språk: Norsk bokmål');
    await toggle.click();
    await expect(nav.getByRole('link')).toHaveText(['Norsk bokmål', 'Nynorsk', 'English', 'Español']);
    await expect(nav.getByRole('link', { name: 'Norsk bokmål' })).toHaveAttribute('aria-current', 'page');

    await nav.getByRole('link', { name: 'English' }).click();

    await expect(page).toHaveURL('/en/rediger-kart');
    await expect(page.getByRole('button', { name: 'Try the example trip' })).toBeVisible();
    await expect(toggle).toHaveAccessibleName('Language: English');
    await toggle.click();
    await expect(nav.getByRole('link', { name: 'English' })).toHaveAttribute('aria-current', 'page');

    // Nothing about the choice is kept: no cookie, no browser storage.
    expect(await context.cookies()).toEqual([]);
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);

    // The way back is a link too, and the page there is Bokmål again.
    await nav.getByRole('link', { name: 'Norsk bokmål' }).click();
    await expect(page).toHaveURL('/rediger-kart');
    await expect(page.getByRole('button', { name: 'Prøv eksempelturen' })).toBeVisible();

    expect(problems).toEqual([]);
});

test.describe('the landing page without JavaScript', () => {
    test.use({ javaScriptEnabled: false });

    test('is in its language and leads to the tool in that language', async ({ page }) => {
        await page.goto('/es');
        await expect(page.locator('html')).toHaveAttribute('lang', 'es');

        // The main button leads to the map, and the tool is one click away in the line at the foot.
        await page.getByRole('navigation', { name: 'Más' }).getByRole('link', { name: 'Herramienta GPX' }).click();

        await expect(page).toHaveURL('/es/rediger-kart');
    });

    test('switches language with a plain link', async ({ page }) => {
        await page.goto('/');

        // The list opens without a script: it is a `details`.
        await page.locator('summary', { hasText: 'Språk' }).click();
        await page.getByRole('link', { name: 'Nynorsk' }).click();

        await expect(page).toHaveURL('/nn');
        await expect(page.locator('html')).toHaveAttribute('lang', 'nn');
        await expect(page.getByRole('link', { name: 'Opne kartet' })).toHaveAttribute('href', '/nn/kart/');
    });
});

test('an unknown address shows the error page in Bokmål, as its language attribute says', async ({ page }) => {
    const response = await page.goto('/no-such-page');

    expect(response?.status()).toBe(404);
    await expect(page.locator('html')).toHaveAttribute('lang', 'nb');
    const drawing = page.locator('main .walk-contours[aria-hidden="true"]');
    await expect(drawing).toHaveCSS('mask-image', /linear-gradient/);
    await expect(drawing.locator('use').last()).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('main').getByRole('heading')).toHaveText('Fant ikke siden.');
    await expect(page.getByRole('main').getByRole('link', { name: 'Hjem' })).toHaveAttribute('href', '/');
});

test('an unknown address offers Home and Map together on a phone in every language', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    for (const [prefix, home, map] of [
        ['', 'Hjem', 'Kart'],
        ['/nn', 'Heim', 'Kart'],
        ['/en', 'Home', 'Map'],
        ['/es', 'Inicio', 'Mapa'],
    ]) {
        const response = await page.goto(prefix + '/no-such-page');
        expect(response?.status()).toBe(404);
        const main = page.getByRole('main');
        const start = main.getByRole('link', { name: home, exact: true });
        const open = main.getByRole('link', { name: map, exact: true });
        await expect(start).toHaveAttribute('href', prefix || '/');
        await expect(open).toHaveAttribute('href', prefix + '/kart/');
        await page.evaluate(() => document.fonts.ready);
        await expect(open).toBeInViewport({ ratio: 1 });
        expect((await open.boundingBox())!.y).toBe((await start.boundingBox())!.y);
        expect(await untidy(page)).toEqual([]);
    }
    await page.getByRole('main').getByRole('link', { name: 'Mapa' }).click();
    await expect(page).toHaveURL(/\/es\/kart(?:#.*)?$/);
});

// The server writes the page's first words, and Vue draws them again when its script has come. They must stand where they stood.
for (const [width, height] of [
    [375, 667],
    [390, 844],
    [1280, 720],
    [1280, 860],
    [1728, 882],
] as const) {
    test(`the words the server wrote stay where they are when the tool takes over, ${width} × ${height}`, async ({
        page,
    }) => {
        await page.setViewportSize({ width, height });
        const places = async () => {
            await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
            await page.evaluate(() => document.fonts.ready);
            expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(height);
            const found = [];
            for (const words of ['Åpne en GPX-fil', 'Utforsk sporet', 'Filen åpnes lokalt']) {
                const box = await page.locator('.open-panel').getByText(words).boundingBox();
                found.push([words, Math.round(box!.x), Math.round(box!.y)]);
            }
            const flag = (await page.locator('.toolbar .lang summary').boundingBox())!;
            found.push(['flag', Math.round(flag.x), Math.round(flag.y)]);
            return found;
        };

        // The moment before: the stylesheet is there and the script is not.
        await page.route('**/*.js', (route) => route.abort());
        await page.goto('/rediger-kart');
        await expect(page.getByRole('button', { name: 'Prøv eksempelturen' })).toHaveCount(0);
        const before = await places();

        await page.unroute('**/*.js');
        await page.reload();
        await expect(page.getByRole('button', { name: 'Prøv eksempelturen' })).toBeVisible();
        expect(await places()).toEqual(before);
    });
}

test('without scripts the tool says first that it needs them, and the map says what it is', async ({
    browser,
    baseURL,
}) => {
    const context = await browser.newContext({
        baseURL,
        javaScriptEnabled: false,
        viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();

    await page.goto('/rediger-kart');
    const sentence = await page.locator('#tl-unsupported').boundingBox();
    const heading = await page.getByRole('heading', { name: 'Åpne en GPX-fil' }).boundingBox();
    expect(sentence!.y).toBeGreaterThanOrEqual(0);
    expect(sentence!.y + sentence!.height).toBeLessThan(heading!.y);
    await page.locator('.toolbar .lang > summary').click();
    await page.getByRole('link', { name: 'English' }).click();
    await expect(page).toHaveURL('/en/rediger-kart');
    await page.getByRole('link', { name: 'Find trails on the map' }).click();
    await expect(page).toHaveURL('/en/kart/');
    await page.getByRole('link', { name: 'Try the GPX tool' }).click();
    await expect(page).toHaveURL('/en/rediger-kart');

    await page.goto('/kart');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Finn turruter i Norge og ta opp turen din');
    await page.getByRole('link', { name: 'Om TurLink' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Hva er TurLink?');
    await context.close();
});
