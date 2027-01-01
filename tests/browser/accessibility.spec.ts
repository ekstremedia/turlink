// Accessibility of everything on /rediger-kart outside the map's canvas, in the BUILT app: the page is tabbed
// through in each of its four languages, with a trip open, editing on, the drawing tools out and a suggestion
// listed, and every stop must be there to see, carry a name in the page's own language, show where the focus is and
// be big enough to hit with a finger. Then what moves the focus away from a control (an edit that disables the
// button that made it) is checked, and so are the contrast of the colours the page marks things with and the
// absence of motion for a visitor who asked for none.
//
// The rules that matter to this page are written out, each with the number it comes from (`accessibility.ts`), and
// axe-core is run over the page as a second opinion (a development dependency). The same checks judge the landing page
// below, and the account pages in `account.spec.ts` and `passkeys.spec.ts`. The jsdom twin of the names check is
// `tests/components/Accessibility.test.ts`.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { TARGET, axeViolations, faults, lowContrast, nameOf, tabThrough, type Stop } from './accessibility';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { steadyGeolocation } from './geolocation';
import { routeFrom, seedTrip } from './trips-support';
import {
    fixture,
    graphTab,
    liveLayers,
    liveMapReady,
    mapCentre,
    mapReady,
    openExport,
    openPage,
    openTrip,
    plot,
    pressRoute,
    stubImagery,
    zoneMade,
} from './support';

test.setTimeout(120_000);

const LANGUAGES = [
    { code: 'nb', path: '/rediger-kart', example: 'Prøv eksempelturen' },
    { code: 'nn', path: '/nn/rediger-kart', example: 'Prøv eksempelturen' },
    { code: 'en', path: '/en/rediger-kart', example: 'Try the example trip' },
    { code: 'es', path: '/es/rediger-kart', example: 'Probar la ruta de ejemplo' },
] as const;

/** Opens the synthetic trip with a spike and puts the page in its busiest state: editing on and the drawing tools out. */
async function busyPage(page: Page) {
    await page.locator('#gpx-file').setInputFiles(fixture('jotunheimen'));
    await mapReady(page);
    await page.locator('[data-edit="toggle"]').click();
    await page.locator('[data-edit="tool-draw"]').click();
    await expect(page.locator('[data-edit="draw"]')).toBeVisible();
    // The trip has one spike, so a suggestion is listed too.
    await expect(page.locator('[data-suggest="item"]')).toHaveCount(1);
}

for (const language of LANGUAGES) {
    for (const theme of ['dark', 'light'] as const) {
        test(`${language.code}, ${theme}: every stop of the page is visible, named, shows the focus and is a target of ${TARGET} px`, async ({
            page,
        }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await openPage(page, language.path);
            await busyPage(page);

            // From the top of the document, so that the toolbar and the inspector are judged too.
            const stops = await tabThrough(page, { from: 'top' });
            // The page has a lot of controls: a count that falls means a stretch of the page that cannot be reached any more.
            expect(
                stops.length,
                stops.map((stop) => `${stop.tag} ${stop.where} ${nameOf(stop)}`).join('\n'),
            ).toBeGreaterThan(35);
            expect(faults(stops)).toEqual([]);
            // The tabs are one stop for the whole list (the roving tabindex), and the toolbar's menu and export are stops.
            expect(stops.filter((stop) => stop.where.includes('graphTab='))).toHaveLength(1);
            expect(stops.some((stop) => stop.where.includes('tool=export'))).toBe(true);
            expect(await lowContrast(page)).toEqual([]);
            expect(await axeViolations(page)).toEqual([]);
        });
    }
}

/**
 * Editing as a visitor does it: the example trip open, the Edit button of the toolbar pressed, a point chosen and one
 * edit made (so that undo, redo and "back to the original" have a step to work on), the select tool in use. On a phone the
 * profile starts folded while editing, so a point is chosen there by pressing the route on the map.
 */
async function editingPage(page: Page, example: string) {
    await page.getByRole('button', { name: example }).click();
    await mapReady(page);
    await page.locator('[data-edit="toggle"]').click();
    await expect(page.locator('[data-edit="tools"]')).toBeVisible();
    if (await plot(page).isVisible()) {
        const box = (await plot(page).boundingBox())!;
        await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
    } else {
        await pressRoute(page);
    }
    // A point has a number in its readout, in every language ("no point selected" has none).
    await expect(page.locator('[data-edit="readout"]')).toContainText(/\d/);
    await page.locator('[data-edit="nudge-north"]').click();
    await expect(page.locator('[data-edit="undo"]')).toBeEnabled();
    const more = page.locator('[data-edit="more"]');
    if ((await more.getAttribute('aria-expanded')) === 'false') await more.click();
}

/** What every stop of the editing view must be, and the stops it must have: the switch, the tools, the point, "Done". */
function expectEditingStops(stops: Awaited<ReturnType<typeof tabThrough>>) {
    expect(mapFaults(stops)).toEqual([]);
    // A map button also carries its translated tooltip in data-caption.
    const where = stops.map(({ where }) => where.match(/\bedit=\S+/)?.[0] ?? where);
    for (const wanted of [
        'mode=overview',
        'edit=toggle',
        'edit=undo',
        'edit=tool-select',
        'edit=tool-translate',
        'edit=tool-add',
        'edit=tool-draw',
        'edit=point',
        'edit=previous',
        'edit=next',
        'edit=nudge-north',
        'edit=trim-start',
        'edit=split',
        'edit=delete',
        'edit=finish',
    ]) {
        expect(where, `${wanted} is a stop of the editing view`).toContain(wanted);
    }
    // In the order of the page: the switch in the toolbar, then the tools, then the point, and "Done" at the foot.
    const at = (name: string) => where.indexOf(name);
    expect(at('edit=toggle')).toBeLessThan(at('edit=tool-select'));
    expect(at('edit=tool-select')).toBeLessThan(at('edit=point'));
    expect(at('edit=point')).toBeLessThan(at('edit=finish'));
}

for (const language of LANGUAGES) {
    for (const theme of ['dark', 'light'] as const) {
        test(`${language.code}, ${theme}: editing a point: the switch, the tools, the point's card and "Done" are stops that are visible, named, ringed and ${TARGET} px, and the text is 4.5:1`, async ({
            page,
        }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await openPage(page, language.path);
            await editingPage(page, language.example);

            expectEditingStops(await tabThrough(page, { from: 'top' }));
            expect(await lowContrast(page)).toEqual([]);
        });
    }
}

for (const [label, viewport] of [
    ['390 px', { width: 390, height: 844 }],
    ['820 px', { width: 820, height: 1180 }],
] as const) {
    test.describe(`editing at ${label}`, () => {
        test.use({ viewport });

        for (const theme of ['dark', 'light'] as const) {
            test(`${theme}: the tools under the map are stops of ${TARGET} px with a ring and a name, "Done" is in reach, and the text is 4.5:1`, async ({
                page,
            }) => {
                await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
                await openPage(page);
                await editingPage(page, 'Prøv eksempelturen');

                expectEditingStops(await tabThrough(page, { from: 'top' }));
                // A map as narrow as a phone's has its credits behind a button (`mapFaults`), so its name is read here.
                if (viewport.width === 390) {
                    await expect(page.locator('.maplibregl-ctrl-attrib-button')).toHaveAccessibleName('Kartdata');
                }
                expect(await lowContrast(page)).toEqual([]);
                // "Done" is on screen without scrolling the page (it stays at the foot of the tools when they scroll).
                const done = (await page.locator('[data-edit="finish"]').boundingBox())!;
                expect(done.y + done.height).toBeLessThanOrEqual(viewport.height);
                expect(done.height).toBeGreaterThanOrEqual(TARGET);
            });
        }
    });
}

test('"Done" turns editing off and puts the focus on the Edit button, and the live region says so', async ({
    page,
}) => {
    await openPage(page);
    await editingPage(page, 'Prøv eksempelturen');

    await page.locator('[data-edit="finish"]').focus();
    await page.keyboard.press('Enter');

    await expect(page.locator('[data-edit="toggle"]')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('[data-mode="overview"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-edit="toggle"]')).toBeFocused();
    await expect(page.locator('[data-edit="announcement"]')).toHaveText('Redigering er av.');
    await expect(page.locator('[data-edit="tools"]')).toHaveCount(0);
});

test('the Overview/Edit switch is a group of two buttons, named, and one of them is pressed', async ({ page }) => {
    await openPage(page);
    await page.getByRole('button', { name: 'Prøv eksempelturen' }).click();
    await mapReady(page);

    const group = page.getByRole('group', { name: 'Oversikt eller redigering' });
    await expect(group.getByRole('button')).toHaveText(['Oversikt', 'Rediger']);
    await expect(group.getByRole('button', { name: 'Oversikt' })).toHaveAttribute('aria-pressed', 'true');
    await expect(group.getByRole('button', { name: 'Rediger' })).toHaveAttribute('aria-pressed', 'false');
    for (const button of await group.getByRole('button').all()) {
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(TARGET);
    }
});

/** A remembered account adds a profile link to the toolbar and the route library above the three opening actions. */
const welcomeOrder = (account: boolean) => [
    'skip', // past the header (`views/app.html`)
    expect.stringContaining('brand'),
    ...(account ? [expect.stringContaining('when-account')] : []),
    'tool=help',
    expect.stringContaining('square'), // the language menu
    expect.any(String), // the theme switch
    'sr-only', // the drop zone's own input
    ...(account ? ['open=library'] : []),
    'open=draw',
    'open=walks',
    'open=example',
];

for (const language of LANGUAGES) {
    for (const theme of ['dark', 'light'] as const) {
        test(`${language.code}, ${theme}: the welcome screen is nine stops, each visible, named, ringed and ${TARGET} px, and its text is 4.5:1`, async ({
            page,
        }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await openPage(page, language.path);
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

            const stops = await tabThrough(page, { from: 'top' });
            expect(stops.map((stop) => stop.where)).toEqual(welcomeOrder(false));
            expect(faults(stops)).toEqual([]);
            expect(await lowContrast(page, 'body')).toEqual([]);
        });
    }
}

test('the signed-in welcome screen adds reachable profile and route library controls', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('turlink-account', '1'));
    await openPage(page);

    const stops = await tabThrough(page, { from: 'top' });

    const profile = stops.filter((stop) => stop.where.includes('when-account'));
    expect(profile).toHaveLength(1);
    expect(nameOf(profile[0]!)).toBe('Min profil');
    expect(profile[0]!.ring).not.toBe('');
    expect(Math.min(profile[0]!.width, profile[0]!.height)).toBeGreaterThanOrEqual(TARGET);
    expect(stops.map((stop) => stop.where)).toEqual(welcomeOrder(true));
    expect(nameOf(stops.find((stop) => stop.where === 'open=library')!)).toBe('Mine ruter');
    expect(faults(stops)).toEqual([]);
    expect(await lowContrast(page, 'body')).toEqual([]);
});

test('the drop zone shows the focus of its hidden input, and Enter on the rows works', async ({ page }) => {
    await openPage(page);
    const zone = page.locator('.drop-zone');
    await expect(zone).toHaveCSS('outline-style', 'none');

    for (let stop = 0; stop < 6; stop++) await page.keyboard.press('Tab');
    await expect(page.locator('.drop-zone input')).toBeFocused();
    // The label draws the ring, since the input itself is not on screen.
    await expect(zone).not.toHaveCSS('outline-style', 'none');
    const box = (await zone.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(TARGET);

    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Lag en ny rute' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Importer en tur jeg har gått' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Prøv eksempelturen' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('[data-viewer="status"]')).toContainText('Åpnet Eksempelturen');
});

test('the first stop goes past the header, in the language the page has now, and leaves the address alone', async ({
    page,
}) => {
    await page.goto('/rediger-kart#et-merke');
    await expect(page.locator('.drop-zone')).toBeVisible();
    // Out of sight until the Tab key meets it, and then first on the page.
    const skip = page.locator('.skip');
    await expect(skip).toHaveCSS('opacity', '0');
    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await expect(skip).toHaveText('Hopp til innholdet');
    await expect(skip).toHaveCSS('opacity', '1');
    await page.keyboard.press('Enter');
    await expect(page.locator('main')).toBeFocused();
    await expect(skip).toHaveCSS('opacity', '0');
    expect(new URL(page.url()).hash).toBe('#et-merke');
    await page.keyboard.press('Tab');
    await expect(page.locator('.drop-zone input')).toBeFocused();

    // The link stands outside what Vue draws, and a change of language fetches no new document.
    await page.locator('.lang summary').click();
    await page.getByRole('link', { name: 'English' }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(skip).toHaveText(JSON.parse(readFileSync('lang/en.json', 'utf8'))['common.skip']);
});

test('on the map the first stop goes past the header to what there is to do', async ({ page }) => {
    await page.goto('/kart');
    await expect(page.getByTestId('map-find')).toBeVisible();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('map-find')).toBeFocused();
});

test('a new page takes the focus to its title, and so does the way back', async ({ page }) => {
    await page.goto('/logg-inn');
    // The first page of a visit is left as it was opened.
    await expect(page.getByRole('heading', { level: 1, name: 'Logg inn' })).toBeVisible();
    await expect(page.locator('h1')).not.toBeFocused();
    await page.locator('main').getByRole('link', { name: 'Opprett konto' }).press('Enter');
    await expect(page).toHaveURL(/opprett-konto$/);
    await expect(page.locator('main h1')).toBeFocused();
    await expect(page.locator('main h1')).toHaveCSS('outline-style', 'none');
    await page.goBack();
    await expect(page).toHaveURL(/logg-inn$/);
    await expect(page.locator('main h1')).toBeFocused();
});

test('a visitor who asked for no motion sees none on the welcome screen either', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openPage(page);
    await page.locator('.drop-zone').hover();

    const running = await page.evaluate(() =>
        document
            .getAnimations()
            .filter((animation) => animation.playState === 'running')
            .map((animation) => animation.id || animation.constructor.name),
    );
    expect(running).toEqual([]);
    expect(
        await page
            .locator('.open-item')
            .first()
            .evaluate((el) => getComputedStyle(el).transitionDuration),
    ).toMatch(/^0(\.0+)?s$/);
});

test('the offer to continue a kept trip: its two buttons are stops with names, a ring and a size', async ({ page }) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await page.locator('[data-edit="toggle"]').click();
    await plot(page).scrollIntoViewIfNeeded();
    const box = (await plot(page).boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
    await page.locator('[data-edit="trim-end"]').click();
    await expect(page.locator('[data-keep="state"]')).toContainText('Lagret på denne enheten');

    // The next visit: nothing is open, and the page offers the trip back.
    await page.reload();
    await expect(page.locator('[data-keep="offer"]')).toBeVisible();
    const stops = await tabThrough(page);
    const offer = stops.filter((stop) => /keep=(restore|remove-offer)/.test(stop.where));
    expect(offer.map(nameOf)).toEqual([expect.stringMatching(/\S/), expect.stringMatching(/\S/)]);
    expect(faults(stops)).toEqual([]);
});

// The landing page (a plain view with three inline scripts) in its four languages and both themes: every stop of
// the header, the page and the footer is named, ringed and 44 px, the text is 4.5:1 over the photograph and the
// gradient, and axe finds nothing. The language list is judged open. The page of questions and answers is held to the same.
for (const language of LANGUAGES) {
    for (const theme of ['dark', 'light'] as const) {
        test(`the landing page, ${language.code}, ${theme}: stops, contrast and axe`, async ({ page }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await page.goto(language.path.replace(/\/?rediger-kart$/, '') || '/');
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            await expect(page.locator('html')).toHaveAttribute('lang', language.code);

            const github = page.locator('footer').getByRole('link', { name: /GitHub/ });
            await expect(github.locator('svg')).toBeVisible();
            await expect(github).toHaveAttribute('title', /GitHub/);

            const stops = await tabThrough(page, { from: 'top' });
            // The way past the header, brand, account, flag, theme, map and eight footer links.
            expect(stops.length, stops.map((stop) => `${stop.tag} ${stop.where} ${nameOf(stop)}`).join('\n')).toBe(14);
            expect(faults(stops)).toEqual([]);
            expect(await lowContrast(page, 'body')).toEqual([]);
            expect(await axeViolations(page)).toEqual([]);
        });

        test(`the notices, ${language.code}, ${theme}: readable on a phone and on paper`, async ({ page }) => {
            await page.setViewportSize({ width: 320, height: 700 });
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            for (const documentName of ['personvern', 'vilkar']) {
                await page.goto(language.path.replace(/rediger-kart$/, documentName));
                await expect(page.locator('html')).toHaveAttribute('lang', language.code);
                await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
                await expect(page.locator('main h1')).toBeVisible();
                await expect(page.locator('main time')).toBeVisible();
                expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
                expect(faults(await tabThrough(page, { from: 'top' }))).toEqual([]);
                expect(await lowContrast(page, 'body')).toEqual([]);
                expect(await axeViolations(page)).toEqual([]);
                await page.emulateMedia({ media: 'print' });
                await expect(page.locator('footer')).toBeHidden();
                await expect(page.locator('main time')).toBeVisible();
                await expect(page.locator('main h2').last()).toBeVisible();
                await page.emulateMedia({ media: 'screen' });
            }
        });

        test(`what is new, ${language.code}, ${theme}: stops, contrast and axe on a phone and a wide screen`, async ({
            page,
        }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await page.goto(language.path.replace(/rediger-kart$/, 'oppdateringer'));
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
            await expect(page.locator('.release').first()).toBeVisible();
            expect(faults(await tabThrough(page, { from: 'top' }))).toEqual([]);
            expect(await axeViolations(page)).toEqual([]);
            for (const width of [320, 1440]) {
                await page.setViewportSize({ width, height: 800 });
                expect(await lowContrast(page, 'body'), `${width}`).toEqual([]);
                expect(await page.evaluate(() => document.documentElement.scrollWidth), `${width}`).toBe(width);
            }
        });

        test(`the questions and answers, ${language.code}, ${theme}: stops, contrast and axe`, async ({ page }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await page.goto(language.path.replace(/rediger-kart$/, 'om'));
            await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

            const stops = await tabThrough(page, { from: 'top' });
            // The way past the header, brand, account, language, theme, map, GPX tool, route suggestions, route source,
            // the source code and nine footer links.
            expect(stops.length, stops.map((stop) => `${stop.tag} ${stop.where} ${nameOf(stop)}`).join('\n')).toBe(19);
            expect(faults(stops)).toEqual([]);
            expect(await axeViolations(page)).toEqual([]);
            for (const width of [320, 390, 1440]) {
                await page.setViewportSize({ width, height: 800 });
                expect(await lowContrast(page, 'body'), `${width}`).toEqual([]);
                const { scrollWidth, clientWidth } = await page.evaluate(() => ({
                    scrollWidth: document.documentElement.scrollWidth,
                    clientWidth: document.documentElement.clientWidth,
                }));
                expect(scrollWidth, `${width}: nothing to scroll sideways`).toBe(clientWidth);
            }
        });
    }
}

for (const theme of ['dark', 'light'] as const) {
    test(`the landing page flag opens four named language links below the header controls, ${theme}`, async ({
        page,
    }) => {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
        await page.goto('/en');
        const menu = page.locator('header details.lang');
        const trigger = menu.locator('summary');
        await expect(trigger).toHaveAccessibleName(/Language.*English/);
        await expect(trigger.locator('[data-flag] svg')).toBeVisible();
        const label = await trigger.evaluate((node) => {
            const copy = node.cloneNode(true) as HTMLElement;
            copy.querySelector('.sr-only')?.remove();
            return copy.textContent?.trim();
        });
        expect(label).toBe('');
        await expect(menu.locator('ul')).toBeHidden();
        await expect(page.locator('footer .lang, footer [data-theme-switch]')).toHaveCount(0);
        await trigger.press('Enter');
        const links = menu.getByRole('link');
        await expect(links).toHaveText(['Norsk bokmål', 'Nynorsk', 'English', 'Español']);
        await page.keyboard.press('Tab');
        await expect(links.first()).toBeFocused();
        for (const [width, height, scale] of [
            [320, 568, 100],
            [375, 667, 100],
            [390, 844, 200],
            [1440, 900, 100],
        ]) {
            await page.setViewportSize({ width, height });
            await page.evaluate((size) => (document.documentElement.style.fontSize = size + '%'), scale);
            await page.evaluate(() => document.fonts.ready);
            const boxes = await links.evaluateAll((all) => all.map((el) => el.getBoundingClientRect().toJSON()));
            const flag = (await trigger.boundingBox())!;
            for (const [i, box] of boxes.entries()) {
                expect(box.width).toBeGreaterThanOrEqual(TARGET);
                expect(box.height).toBeGreaterThanOrEqual(TARGET);
                expect(box.top).toBeGreaterThanOrEqual(i ? boxes[i - 1].bottom : flag.y + flag.height);
                expect(box.left).toBeGreaterThanOrEqual(0);
                expect(box.right).toBeLessThanOrEqual(width);
                expect(box.bottom).toBeLessThanOrEqual(height);
            }
            expect(await lowContrast(page, '.lang ul')).toEqual([]);
        }
        expect(await axeViolations(page, 'header')).toEqual([]);
    });
}

test('the language links are four named links, the current one marked', async ({ page }) => {
    await openPage(page, '/en/rediger-kart');
    await page.locator('.toolbar .lang > summary').click();
    const links = page.locator('.toolbar .lang a');
    await expect(links).toHaveText(['Norsk bokmål', 'Nynorsk', 'English', 'Español']);
    await expect(links.nth(2)).toHaveAttribute('aria-current', 'page');
    for (const [i, lang] of ['nb', 'nn', 'en', 'es'].entries())
        await expect(links.nth(i)).toHaveAttribute('lang', lang);
});

test.describe('the focus is not dropped when a control goes away or turns itself off', () => {
    const body = (page: Page) =>
        page.evaluate(() => document.activeElement === document.body || document.activeElement === null);

    test('a button that disables itself while its edit is made keeps the focus', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await page.locator('[data-edit="toggle"]').click();
        await plot(page).scrollIntoViewIfNeeded();
        const box = (await plot(page).boundingBox())!;
        await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
        await expect(page.locator('[data-edit="readout"]')).toContainText('Punkt');

        // The nudge buttons are disabled while an edit is being made: the one that was pressed is among them.
        const east = page.locator('[data-edit="nudge-east"]');
        await east.focus();
        await page.keyboard.press('Enter');
        await expect(page.locator('[data-edit="announcement"]')).toContainText('flyttet 1 m');
        await expect(east).toBeEnabled();
        expect(await body(page)).toBe(false);
        await expect(east).toBeFocused();

        // Undo disables itself when the last step is taken back.
        const undo = page.locator('[data-edit="undo"]');
        await undo.focus();
        await page.keyboard.press('Enter');
        await expect(undo).toBeDisabled();
        expect(await body(page)).toBe(false);

        // Deleting the point turns the point's own buttons off for a moment and sometimes for good (nothing is selected).
        const redo = page.locator('[data-edit="redo"]');
        await expect(redo).toBeEnabled();
        await redo.focus();
        await page.keyboard.press('Enter');
        await expect(redo).toBeDisabled();
        expect(await body(page)).toBe(false);
    });

    test('"Reset" and "Remove from this device" leave the focus on a control that is still there', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await page.locator('[data-edit="toggle"]').click();
        await plot(page).scrollIntoViewIfNeeded();
        const box = (await plot(page).boundingBox())!;
        await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
        await page.locator('[data-edit="trim-end"]').click();
        await expect(page.locator('[data-keep="state"]')).toContainText('Lagret på denne enheten');

        const reset = page.locator('[data-edit="reset"]');
        await reset.focus();
        await page.keyboard.press('Enter');
        await expect(reset).toBeDisabled();
        expect(await body(page)).toBe(false);

        // Removing what is kept removes the button itself, from the export dialog, and the dialog closes: the focus goes
        // back to the toolbar's button that opened it.
        await openExport(page);
        const remove = page.locator('[data-keep="remove"]');
        await remove.focus();
        await page.keyboard.press('Enter');
        // The copy cannot come back, so the visitor is asked first; the answer "Cancel" leaves everything as it was and
        // the focus on the button that asked.
        const asked = page.locator('dialog[open] [data-keep="confirm-text"]');
        await expect(asked).toBeVisible();
        await page.locator('dialog[open] [data-keep="confirm-cancel"]').click();
        // The question is inside the export dialog, which stays open: only the question closes.
        await expect(asked).toBeHidden();
        await expect(page.locator('dialog[open] [data-export="button"]')).toBeVisible();
        await expect(remove).toBeFocused();
        await page.keyboard.press('Enter');
        await page.locator('dialog[open] [data-keep="confirm-remove"]').click();
        await expect(remove).toHaveCount(0);
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        expect(await body(page)).toBe(false);
        await expect(page.locator('[data-tool="export"]')).toBeFocused();
    });
});

// The dialogs (the file menu, the export, the question before a kept copy is removed, Help) are tabbed through as the
// page is: Tab goes round in each, and every stop in the ring is named, ringed and 44 px, and its text is 4.5:1.
for (const theme of ['dark', 'light'] as const) {
    test.describe(`the open dialogs, ${theme}`, () => {
        test.beforeEach(async ({ page }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
        });

        /** Judges the dialog that is open: its ring of stops, and the contrast of its text. */
        async function judge(page: Page, expected: string[]) {
            const dialog = page.locator('dialog[open]').last();
            await expect(dialog).toBeVisible();
            const stops = await tabThrough(page, { from: 'dialog' });
            const found = stops.map((stop) => stop.where);
            for (const want of expected) {
                expect(
                    found.some((where) => where.includes(want)),
                    `${want} is a stop of the dialog: ${found.join(', ')}`,
                ).toBe(true);
            }
            expect(faults(stops)).toEqual([]);
            // Tab did not run out of the dialog into the page behind it (it may leave the page for the browser's own
            // controls at the end of the ring: that ends the walk).
            expect(stops.length).toBeGreaterThan(0);
            expect(stops.filter((stop) => !stop.inDialog).map((stop) => stop.where)).toEqual([]);
            expect(await lowContrast(page, 'dialog[open]')).toEqual([]);
        }

        test('Help, from the welcome screen', async ({ page }) => {
            await openPage(page);
            await page.locator('[data-tool="help"]').click();
            await judge(page, ['tool=help-example']);
        });

        test('the file menu', async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'loop');
            await page.locator('[data-tool="files"]:visible, [data-tool="files-more"]:visible').first().click();
            await judge(page, ['menu=pick', 'menu=draw', 'menu=example', 'menu=help']);

            // Help, from the menu.
            await page.locator('[data-menu="help"]').click();
            await judge(page, ['tool=help-example']);
        });

        test('the export, with a kept copy, and the question before it is removed', async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'loop');
            await page.locator('[data-edit="toggle"]').click();
            await plot(page).scrollIntoViewIfNeeded();
            const box = (await plot(page).boundingBox())!;
            await page.mouse.click(box.x + box.width * 0.4, box.y + box.height / 2);
            await page.locator('[data-edit="trim-end"]').click();
            await expect(page.locator('[data-keep="state"]')).toContainText('Lagret på denne enheten');

            await openExport(page);
            await judge(page, ['export=button', 'keep=remove']);

            await page.locator('[data-keep="remove"]').click();
            await expect(page.locator('dialog[open] [data-keep="confirm-text"]')).toBeVisible();
            await judge(page, ['keep=confirm-cancel', 'keep=confirm-remove']);
        });
    });
}

test('the text is 4.5:1 against what is behind it, with a trip open, a tool pressed and a suggestion looked at', async ({
    page,
}) => {
    await openPage(page);
    await busyPage(page);
    // A pressed tool is the accent on its selected tint; the suggestion the keyboard is on has the same tint behind it.
    await page.locator('[data-suggest="accept"]').focus();
    await expect(page.locator('[data-suggest="item"]')).toHaveClass(/bg-selected/);
    expect(await lowContrast(page)).toEqual([]);
});

test('in the light theme too, with a trip open: every stop is judged and the text is 4.5:1', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('turlink-theme', 'light'));
    await openPage(page);
    await busyPage(page);

    expect(faults(await tabThrough(page, { from: 'top' }))).toEqual([]);
    expect(await lowContrast(page)).toEqual([]);
});

test('a visitor who asked for no motion sees none from the page, with a trip open', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openPage(page);
    await busyPage(page);

    await page.locator('[data-graph=toggle]').click();
    await expect(page.locator('[data-graph=slider]')).toBeVisible();
    // Not a CSS animation or transition running (the map's camera has no animation either: the page asks for none).
    const running = await page.evaluate(() =>
        document
            .getAnimations()
            .filter((animation) => animation.playState === 'running')
            .map((animation) => animation.id || animation.constructor.name),
    );
    expect(running).toEqual([]);
});

test.describe('the trip view on a phone (390 px)', () => {
    test.use({ viewport: { width: 390, height: 844 } });

    for (const theme of ['dark', 'light'] as const) {
        test(`${theme}: the toolbar, the details sheet and the tabs are stops of ${TARGET} px with a ring and a name, and the text is 4.5:1`, async ({
            page,
        }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await openPage(page);
            await page.getByRole('button', { name: 'Prøv eksempelturen' }).click();
            await expect(page.locator('[data-total]').first()).toBeVisible();

            // The sheet is down: what the inspector shows is the name, three metrics and the graphs, and the toolbar's
            // controls include export, the file menu, language and theme.
            let stops = await tabThrough(page, { from: 'top' });
            expect(mapFaults(stops)).toEqual([]);
            await expect(page.locator('.maplibregl-ctrl-attrib-button')).toHaveAccessibleName('Kartdata');
            expect(stops.some((stop) => stop.where.includes('tool=export'))).toBe(true);
            expect(stops.some((stop) => stop.where.includes('tool=files-more'))).toBe(true);
            expect(stops.some((stop) => stop.where === 'tool=files')).toBe(false);
            expect(await lowContrast(page)).toEqual([]);

            // The sheet is up: the rest of the inspector is reachable, and every metric is on screen.
            await page.locator('[data-trip="details"]').click();
            await expect(page.locator('[data-trip="details"]')).toHaveAttribute('aria-expanded', 'true');
            await expect(page.locator('[data-total="pause"]')).toBeVisible();
            stops = await tabThrough(page, { from: 'top' });
            expect(faults(stops)).toEqual([]);
            expect(stops.some((stop) => stop.where.includes('speed') || stop.where.includes('edit='))).toBe(true);
            // Tab stays in the sheet: the chart and the map behind it are inert, so none of their stops is on the way.
            expect(stops.some((stop) => stop.where.includes('graphTab='))).toBe(false);
            await expect(page.locator('.chart')).toHaveAttribute('inert', '');
            await expect(page.locator('section.map')).toHaveAttribute('inert', '');
            expect(await lowContrast(page)).toEqual([]);

            // Escape puts it down again, and the focus goes to the button that lifts it (the control that had it is hidden now).
            await page.locator('[data-edit="toggle"]').focus();
            await page.keyboard.press('Escape');
            await expect(page.locator('[data-trip="details"]')).toHaveAttribute('aria-expanded', 'false');
            await expect(page.locator('[data-total="pause"]')).toBeHidden();
            await expect(page.locator('[data-trip="details"]')).toBeFocused();
            await expect(page.locator('.chart')).not.toHaveAttribute('inert', '');
        });
    }

    test('the file menu and the export open in dialogs that fit the phone and close with Escape', async ({ page }) => {
        await openPage(page);
        await page.getByRole('button', { name: 'Prøv eksempelturen' }).click();
        await expect(page.locator('[data-total]').first()).toBeVisible();

        await page.locator('[data-tool="files-more"]').click();
        const menu = page.locator('dialog[open]');
        // The rows that are drawn: the profile link is the account's, hidden for a visitor who has not logged in.
        const rows = await menu.locator('[data-menu]:visible').all();
        expect(rows.length).toBeGreaterThanOrEqual(4);
        for (const row of rows) {
            expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(TARGET);
        }
        const box = (await menu.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(390);
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(page.locator('[data-tool="files-more"]')).toBeFocused();

        await page.locator('[data-tool="export"]').click();
        await expect(page.locator('dialog[open] [data-export="button"]')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(page.locator('[data-tool="export"]')).toBeFocused();
    });
});

test('the graph tabs are one stop, move with the arrow keys, and show the graph they name', async ({ page }) => {
    await openPage(page);
    await openTrip(page, 'sensors-v1');
    const tabs = page.locator('[role="tab"]');
    await expect(tabs).toHaveCount(5);

    await graphTab(page, 'elevation').focus();
    await expect(graphTab(page, 'elevation')).toHaveAttribute('tabindex', '0');
    await expect(graphTab(page, 'speed')).toHaveAttribute('tabindex', '-1');
    await page.keyboard.press('ArrowRight');
    await expect(graphTab(page, 'speed')).toBeFocused();
    await expect(graphTab(page, 'speed')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('[role="tabpanel"]')).toHaveAttribute('data-graph-id', 'speed');
    await page.keyboard.press('End');
    await expect(graphTab(page, 'temperature')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(graphTab(page, 'elevation')).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(graphTab(page, 'temperature')).toBeFocused();
    await page.keyboard.press('Home');
    await expect(graphTab(page, 'elevation')).toBeFocused();

    // Tab leaves the list for the graph itself: the chosen tab is the only stop of the list.
    await page.keyboard.press('Tab');
    await expect(plot(page, 'elevation')).toBeFocused();
    expect(await tabs.evaluateAll((all) => all.map((tab) => (tab as HTMLElement).tabIndex))).toEqual([
        0, -1, -1, -1, -1,
    ]);
});

// The map screen (`/kart`), in its four languages and both themes: every stop of the idle screen is visible, named
// in the page's language, ringed and 44 px, its text is 4.5:1 and axe finds nothing; then each of its menus and panels open,
// the walk's bar with its numbers, the finish dialog with its discard question and the leave question of a walk being
// recorded, the tool column's targets, and full screen for a visitor who asked for no motion.
const MAP_SCREENS = LANGUAGES.map((language) => ({
    ...language,
    path: `${language.path.replace(/\/?rediger-kart$/, '')}/kart`,
}));

test.describe('the map screen', () => {
    test.use({
        permissions: ['geolocation'],
        geolocation: { latitude: 61.5, longitude: 8.3, accuracy: 8 },
    });
    test.beforeEach(({ context }) => steadyGeolocation(context));

    for (const screen of MAP_SCREENS) {
        for (const theme of ['dark', 'light'] as const) {
            test(`${screen.code}, ${theme}: every stop of the idle screen is visible, named, ringed and ${TARGET} px, the text is 4.5:1, and axe finds nothing`, async ({
                page,
            }) => {
                await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
                await page.goto(screen.path);
                await expect(page.locator('html')).toHaveAttribute('lang', screen.code);
                await expect(page.getByTestId('map-record')).toBeVisible();
                await liveMapReady(page);

                const stops = await tabThrough(page, { from: 'top' });
                // The account, the layers, the locate button, My trips, record and the map's credits at the least.
                expect(
                    stops.length,
                    stops.map((stop) => `${stop.tag} ${stop.where} ${nameOf(stop)}`).join('\n'),
                ).toBeGreaterThanOrEqual(6);
                expect(faults(stops)).toEqual([]);
                // The credits are the button at first (R42): it is one of the stops, by its name.
                const texts = JSON.parse(readFileSync(`lang/${screen.code}.json`, 'utf8'));
                await expect(page.getByTestId('map-credits-button')).toHaveAccessibleName(
                    `${texts['map.credits.label']}: ${texts['map.credits.outdoor']}`,
                );
                expect(await lowContrast(page, 'main')).toEqual([]);
                expect(await axeViolations(page)).toEqual([]);
            });
        }
    }

    for (const theme of ['dark', 'light'] as const) {
        test(`${theme}: the menu, the layers panel, the finder and the settings, open, are judged as the page is`, async ({
            page,
        }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await page.goto('/kart');
            await expect(page.getByTestId('map-record')).toBeVisible();
            await liveMapReady(page);

            // The text and the names first: the Tab key goes on to the rest of the page, which shuts a panel it leaves.
            const judge = async (what: string, from: 'top' | 'dialog' = 'top') => {
                expect(await lowContrast(page, 'main'), what).toEqual([]);
                expect(await axeViolations(page), what).toEqual([]);
                const stops = await tabThrough(page, { from });
                // A dialog may have the one stop (the About dialog's Close).
                expect(stops.length, what).toBeGreaterThan(from === 'dialog' ? 0 : 1);
                expect(faults(stops), what).toEqual([]);
                return stops.map((stop) => stop.where).join('\n');
            };

            await page.getByTestId('map-layers').click();
            await expect(page.getByTestId('map-layers-menu')).toBeVisible();
            // From the button on, as from a dialog's: the panel's own controls are the next stops, and it shuts when they are behind.
            const stops = await judge('the layers panel', 'dialog');
            for (const id of [
                'map-layer-outdoor',
                'map-tracks',
                'map-layer-contours',
                'map-layer-peaks',
                'map-fullscreen',
            ])
                expect(stops).toContain(id);
            await expect(page.getByTestId('map-layers-menu')).toBeHidden();

            await page.getByTestId('map-layers').click();
            await page.getByTestId('map-fullscreen').click();
            await expect(page.locator('.map-screen')).toHaveClass(/immersive/);
            await judge('full screen');
            await page.getByTestId('map-fullscreen').click();
            await expect(page.locator('.map-screen')).not.toHaveClass(/immersive/);

            await page.getByTestId('map-find').click();
            await expect(page.getByTestId('map-finder')).toBeVisible();
            await judge('the finder');
            await page.getByTestId('map-finder-close').click();

            await page.getByTestId('map-menu').click();
            await expect(page.getByTestId('map-menu-dialog')).toBeVisible();
            await judge('the menu', 'dialog');
            await page.getByTestId('map-menu-about').click();
            await judge('the About dialog', 'dialog');
            await page.keyboard.press('Escape');

            await page.getByTestId('map-menu').click();
            await page.getByTestId('map-menu-settings').click();
            await expect(page.getByTestId('map-settings')).toBeVisible();
            await judge('the settings', 'dialog');
            await page.keyboard.press('Escape');
            await expect(page.getByTestId('map-settings')).toBeHidden();
        });

        // The account's trips. The finder with its groups and drawings, the footprints, the review's two cards with the
        // handle and the trip's menu, and the follow bar are judged as the idle screen is: every stop named, ringed and 44 px
        // (the markers' own mark is 33 px; the press target around it is 44), the text 4.5:1, axe finding nothing.
        test(`${theme}: the finder with its rows, the footprints, the review, its menu and the follow bar are judged as the page is`, async ({
            page,
        }) => {
            const missing = databaseMissing();
            test.skip(missing !== null, missing ?? '');
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await register(page, (key) => nb[key]!);
            const uuid = randomUUID();
            await seedTrip(page, uuid, 'Kontrollert tur', routeFrom({ lat: 61.5, lon: 8.3 }));
            await page.goto('/kart');
            await expect(page.getByTestId('map-record')).toBeVisible();
            await liveMapReady(page);

            const judge = async (what: string) => {
                const stops = await tabThrough(page, { from: 'top' });
                expect(stops.length, what).toBeGreaterThan(1);
                expect(faults(stops), what).toEqual([]);
                expect(await lowContrast(page, 'main'), what).toEqual([]);
                expect(await axeViolations(page), what).toEqual([]);
            };

            await judge('the idle screen with the footprints');
            await page.getByTestId('map-find').click();
            await page.getByTestId('route-tab-mine').click();
            await expect(page.getByTestId(`map-trip-${uuid}`)).toBeVisible();
            await judge('the finder with its rows');
            await page.getByTestId(`map-trip-${uuid}`).click();
            await expect(page.getByTestId('map-review')).toBeVisible();
            await judge('the review');
            await page.getByTestId(`map-trip-menu-${uuid}`).click();
            await judge('the review with the trip’s menu');
            // A press outside the menu closes it (and presses what is there).
            await page.getByTestId('map-review-follow').click();
            await expect(page.getByTestId('map-pair')).toBeVisible();
            await judge('the bar of a followed route');
            await page.getByTestId('map-pair-route').click();
            await expect(page.getByTestId('map-route-sheet')).toBeVisible();
            await page.getByTestId('map-goal-end').click();
            await judge('the route’s sheet, with a goal');
        });

        test(`${theme}: the walk’s bar with its numbers, the finish dialog, its discard question and the pause reminder are judged as the page is`, async ({
            page,
            context,
        }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
            await page.goto('/kart');
            await liveMapReady(page);
            await page.getByTestId('map-record').click();
            await page.getByTestId('map-zone-offer-skip').click();
            await expect(page.getByTestId('map-numbers')).toBeVisible();
            // Fixes, so that the walk is long enough to save (the form has its name field then) and the line has a shape.
            for (const metres of [60, 120, 180, 240]) {
                await context.setGeolocation({ latitude: 61.5 + metres / 111_195, longitude: 8.3, accuracy: 8 });
                await page.waitForTimeout(2_300);
            }

            // Recording: the walk's bar, every stop a target with a name.
            const stops = await tabThrough(page, { from: 'top' });
            for (const testid of ['map-pause', 'map-finish']) {
                expect(
                    stops.some((item) => item.where.includes(`testid=${testid}`)),
                    stops.map((item) => `${item.where} ${nameOf(item)}`).join('\n'),
                ).toBe(true);
            }
            expect(faults(stops)).toEqual([]);
            expect(await lowContrast(page, 'main')).toEqual([]);
            expect(await axeViolations(page)).toEqual([]);

            // Paused: the same panes with Continue and a paused card.
            await page.getByTestId('map-pause').click();
            await expect(page.getByTestId('map-status')).toHaveAttribute('data-state', 'paused');
            expect(await lowContrast(page, 'main')).toEqual([]);
            expect(await axeViolations(page)).toEqual([]);
            await page.getByTestId('map-pause').click();

            // The finish dialog and its one confirmation.
            await page.getByTestId('map-finish').click();
            await expect(page.getByTestId('map-finish-dialog')).toBeVisible();
            await expect(page.getByTestId('map-finish-name')).toBeVisible();
            await judgeDialog(page);
            await page.getByTestId('map-finish-discard').click();
            await expect(page.getByTestId('map-discard-dialog')).toBeVisible();
            // The focus starts on Back, the last stop of the question: begin the walk of Tab at the first.
            await expect(page.getByTestId('map-discard-back')).toBeFocused();
            await page.getByTestId('map-discard-confirm').focus();
            await judgeDialog(page);
            await page.getByTestId('map-discard-back').click();
            await page.getByTestId('map-finish-back').click();
            await expect(page.getByTestId('map-finish-dialog')).toHaveCount(0);

            // The question before a link would leave the page.
            await page.getByTestId('map-menu').click();
            await page.getByTestId('map-menu-gpx').click();
            await expect(page.getByTestId('map-leave')).toBeVisible();
            await judgeDialog(page);
            await page.getByTestId('map-leave-stay').click();
            await expect(page.getByTestId('map-leave')).toHaveCount(0);
        });
    }

    // Never under 44 px, on any screen, a phone on its side included.
    const VIEWPORTS = [
        [390, 844],
        [1440, 900],
        [844, 420],
        [667, 375],
    ] as const;

    test('the navbar, the bar, the tools, the layers panel and the menu have targets of 44 px, on a short screen too', async ({
        page,
    }) => {
        for (const [width, height] of VIEWPORTS) {
            await page.setViewportSize({ width, height });
            await page.goto('/kart');
            await liveMapReady(page);
            const hits = async (...testids: string[]) => {
                for (const testid of testids) {
                    const box = (await page.getByTestId(testid).boundingBox())!;
                    expect(Math.round(box.width), `${testid} at ${width}x${height}`).toBeGreaterThanOrEqual(44);
                    expect(Math.round(box.height), `${testid} at ${width}x${height}`).toBeGreaterThanOrEqual(44);
                }
            };
            await hits('map-home', 'map-locate', 'map-menu', 'map-find', 'map-record', 'map-draw');
            await hits('map-layers', 'map-3d', 'map-view-share', 'map-credits-button');
            // A low screen has the zoom buttons in the layers panel, where the tools have no room for them.
            const low = height <= 480;
            if (!low) await hits('map-zoom-in', 'map-zoom-out');
            await page.getByTestId('map-layers').click();
            if (low) await hits('map-layers-zoom-in', 'map-layers-zoom-out');
            await hits(
                'map-layer-outdoor',
                'map-layer-satellite',
                'map-tracks',
                'map-layer-heatmap',
                'map-layer-contours',
                'map-layer-huts',
                'map-layer-peaks',
                'map-fullscreen',
            );
            await page.keyboard.press('Escape');
            await page.getByTestId('map-menu').click();
            await hits('map-menu-login', 'map-menu-gpx', 'map-menu-settings', 'map-menu-about');
            await hits('map-language-nb', 'map-language-es', 'map-theme');
        }
    });

    test('the controller’s buttons have their 44 px, on a short screen too, and nothing of the screen covers them', async ({
        page,
    }) => {
        await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
        for (const [width, height] of VIEWPORTS) {
            await page.setViewportSize({ width, height });
            await page.goto('/kart');
            await liveMapReady(page);
            await page.getByTestId('map-record').click();
            const skip = page.getByTestId('map-zone-offer-skip');
            await skip.waitFor({ state: 'visible', timeout: 3_000 }).then(
                () => skip.click(),
                () => undefined,
            );
            await expect(page.getByTestId('map-controller')).toBeVisible();
            for (const testid of ['map-pause', 'map-finish']) {
                const control = page.getByTestId(testid);
                const box = (await control.boundingBox())!;
                expect(Math.round(box.height), `${testid} at ${width}x${height}`).toBeGreaterThanOrEqual(44);
                expect(Math.round(box.width), `${testid} at ${width}x${height}`).toBeGreaterThanOrEqual(44);
                // The press lands on the button itself, not on a pane over it.
                await control.click({ trial: true });
            }
            // End the walk the quick way (Discard) so the next size starts clean.
            await page.getByTestId('map-finish').click();
            await page.getByTestId('map-finish-discard').click();
            await page.getByTestId('map-discard-confirm').click();
            await expect(page.getByTestId('map-numbers')).toHaveCount(0);
        }
    });

    test('full screen takes the navbar away and Escape brings it back; nothing on the screen moves with a transition for a visitor who asked for no motion', async ({
        page,
    }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto('/kart');
        await liveMapReady(page);
        await page.getByTestId('map-layers').click();
        await page.getByTestId('map-fullscreen').click();
        await expect(page.getByTestId('map-header')).toBeHidden();
        await page.keyboard.press('Escape');
        await expect(page.getByTestId('map-header')).toBeVisible();
        // No transition on anything the screen draws (the menus, the buttons, the switches).
        const moving = await page
            .locator('.map-screen *')
            .evaluateAll((all) => all.filter((el) => parseFloat(getComputedStyle(el).transitionDuration) > 0).length);
        expect(moving).toBe(0);
    });
});

/**
 * `faults` for the trip map on a phone, whose credits are behind MapLibre's own button (`/kart` has its own, R42): it is a
 * `summary`, which the name check (Playwright's snapshot of the focused element) cannot name; its name is asserted on the
 * element itself where the screen is judged, and axe judges it.
 */
function mapFaults(stops: Stop[]) {
    return faults(stops).filter((fault) => fault !== 'summary (maplibregl-ctrl-attrib-button) has no name');
}

/** An open dialog is judged as the page is: its stops, the text on it and axe. */
async function judgeDialog(page: Page) {
    const stops = await tabThrough(page, { from: 'dialog' });
    expect(stops.length).toBeGreaterThan(0);
    expect(faults(stops)).toEqual([]);
    expect(await axeViolations(page)).toEqual([]);
}

// ---------------------------------------------------------------------------------------------------------------------
// The map screen's dialogs, the placing of a zone, its notes and the Satellite layer, in both themes. What a dialog or a note
// says is the component tests' (`tests/components/MapScreen.test.ts`); here each is open in the real browser, with the colours
// it is drawn in, and judged: a name and a ring on every stop, 44 px, focus kept inside a dialog, text 4.5:1, and axe.

const DEVICE = 'turlink-record';
/** Where the made-up walks are: a public fixture's neighbourhood, never a person's place. */
const HERE = { latitude: 61.5, longitude: 8.3 };

interface Seeded {
    uuid: string;
    owner: string;
    running?: boolean;
    /** Minutes ago the walk began; its fixes are one every 5 s for `fixes` fixes, the last one `lastAgoMin` minutes ago. */
    startedAgoMin: number;
    lastAgoMin: number;
    fixes: number;
    /** Metres each fix is from the one before it; 0 is a walk that stands still. */
    stepM?: number;
    /** A walk that is paused, since this many minutes (it is running, and its clock is stopped). */
    pausedAgoMin?: number;
}

/** Puts walks into the device's own IndexedDB, as the recorder would have left them, for a screen that needs a history to open on. */
async function seedDevice(page: Page, walks: Seeded[]) {
    const now = Date.now();
    const records = walks.map((walk) => {
        const lastMs = now - walk.lastAgoMin * 60_000;
        const fixes = Array.from({ length: walk.fixes }, (_, n) => ({
            n,
            t: lastMs - (walk.fixes - 1 - n) * 5_000,
            lat: HERE.latitude + (n * (walk.stepM ?? 0)) / 111_195,
            lon: HERE.longitude,
            hidden: false,
        }));
        return {
            fixes,
            record: {
                uuid: walk.uuid,
                owner: walk.owner,
                startedAtMs: now - walk.startedAgoMin * 60_000,
                running: walk.running ?? false,
                ...(walk.running ? {} : { endedAtMs: lastMs }),
                ...(walk.pausedAgoMin === undefined ? {} : { pausedAtMs: now - walk.pausedAgoMin * 60_000 }),
                utcOffsetS: 3600,
                lang: 'nb',
                nextN: walk.fixes,
                lastFixMs: lastMs,
                distanceM: 0,
                runMs: 0,
                created: false,
                nextSeq: 0,
                endSent: false,
                pendingDeletes: [],
            },
        };
    });
    await page.evaluate(
        async ({ name, records }) => {
            const database = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open(name, 1);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            const transaction = database.transaction(['trips', 'fixes', 'queue'], 'readwrite');
            for (const { record, fixes } of records) {
                transaction.objectStore('trips').put(record);
                fixes.forEach((fix, position) => {
                    transaction.objectStore('fixes').put(fix, [record.uuid, fix.n]);
                    transaction
                        .objectStore('queue')
                        .put({ n: fix.n, point: { t: fix.t, lat: fix.lat, lon: fix.lon } }, [record.uuid, position]);
                });
            }
            await new Promise<void>((resolve, reject) => {
                transaction.oncomplete = () => resolve();
                transaction.onerror = () => reject(transaction.error);
            });
            database.close();
        },
        { name: DEVICE, records },
    );
}

/**
 * Opens /kart on a device that already has `walks`. They are put there from the front page, which doesn't read the
 * device: a /kart that is still reading it could find them first, and give the one pause reminder before the test
 * looks.
 */
async function openMapWith(page: Page, walks: Seeded[]) {
    // The recorder makes the database, with its stores; it is listed once they are there.
    await page.goto('/kart');
    await expect
        .poll(() => page.evaluate(async (name) => (await indexedDB.databases()).some((d) => d.name === name), DEVICE))
        .toBe(true);
    await page.goto('/');
    await seedDevice(page, walks);
    await page.goto('/kart');
}

/** Delete the recorder's database while the browser is on a page that doesn't open it. */
async function emptyDevice(page: Page) {
    await page.evaluate(
        (name) =>
            new Promise<void>((resolve, reject) => {
                const request = indexedDB.deleteDatabase(name);
                request.onsuccess = () => resolve();
                request.onerror = () => reject(request.error);
                request.onblocked = () => reject(new Error('The recorder still has the database open'));
            }),
        DEVICE,
    );
}

/** The text and stops of what is open (a dialog or the screen), judged. */
async function judgeOpen(page: Page, what: string, from: 'top' | 'dialog', within: string) {
    const stops = await tabThrough(page, { from });
    expect(stops.length, what).toBeGreaterThan(0);
    expect(faults(stops), what).toEqual([]);
    expect(await lowContrast(page, within), what).toEqual([]);
    expect(await axeViolations(page), what).toEqual([]);
}

/** The texts of the page in Bokmål, so that the test says what a visitor reads. */
const nb: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));

test.describe('the map screen: dialogs, placing a zone, notes and the Satellite layer', () => {
    test.use({
        permissions: ['geolocation'],
        geolocation: { latitude: HERE.latitude, longitude: HERE.longitude, accuracy: 8 },
    });
    test.beforeEach(({ context }) => steadyGeolocation(context));

    for (const theme of ['dark', 'light'] as const) {
        test(`${theme}: each of the seven dialogs, open, is judged as the page is`, async ({ page, context }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));

            /** A fresh device, opened on /kart; `seed` puts a history on it before the screen reads it. */
            const open = async (seed: Seeded[] = []) => {
                // An earlier scenario can leave a walk that opens its resume dialog in place of the Record button.
                await page.goto('/');
                await emptyDevice(page);
                if (seed.length > 0) return openMapWith(page, seed);
                await page.goto('/kart');
                await expect(page.getByTestId('map-record')).toBeVisible();
            };
            const judgeDialogIn = async (testid: string, what: string) => {
                await expect(page.getByTestId(testid)).toBeVisible();
                await judgeOpen(page, what, 'dialog', 'dialog[open]');
            };
            const finished = (n: number): Seeded => ({
                uuid: `00000000-0000-4000-8000-00000000000${n}`,
                owner: 'guest',
                startedAgoMin: 600 - n * 60,
                lastAgoMin: 590 - n * 60,
                fixes: 3,
                stepM: 40,
            });

            // 1. The first recording offers a hidden zone.
            await open();
            await page.getByTestId('map-record').click();
            await judgeDialogIn('map-zone-offer', 'the zone offer');

            // 2. A guest's fourth trip warns before the oldest goes.
            await open([finished(1), finished(2), finished(3)]);
            await page.getByTestId('map-record').click();
            await judgeDialogIn('map-guest-limit', 'the guest limit');

            // 3. A walk left running for hours asks whether to continue.
            await open([
                {
                    uuid: '00000000-0000-4000-8000-0000000000a1',
                    owner: 'guest',
                    running: true,
                    startedAgoMin: 300,
                    lastAgoMin: 120,
                    fixes: 5,
                    stepM: 30,
                },
            ]);
            await judgeDialogIn('map-resume', 'the resume question');

            // 4. A walk that has stood still asks whether it is forgotten, at the next position the browser gives. Its stretch is
            // 25 minutes of fixes and the last one is 6 minutes old, so the new fix is the one that makes it 30 (a page that
            // is opened on a stretch already past 30 minutes counts it as asked about, `recorder.load`).
            await open([
                {
                    uuid: '00000000-0000-4000-8000-0000000000b1',
                    owner: 'guest',
                    running: true,
                    startedAgoMin: 40,
                    lastAgoMin: 6,
                    fixes: 300,
                    stepM: 0,
                },
            ]);
            // The browser's own position is given once, at the start of the context; a new one is what the walk reads next.
            await expect(page.getByTestId('map-numbers')).toBeVisible();
            await context.setGeolocation({ latitude: HERE.latitude, longitude: HERE.longitude, accuracy: 7 });
            await expect(page.getByTestId('map-still')).toBeVisible({ timeout: 20_000 });
            await judgeDialogIn('map-still', 'the still question');

            // 4b. A walk paused for more than half an hour reminds the person once (R13); Continue is the first answer.
            await open([
                {
                    uuid: '00000000-0000-4000-8000-0000000000c1',
                    owner: 'guest',
                    running: true,
                    startedAgoMin: 80,
                    lastAgoMin: 45,
                    fixes: 5,
                    stepM: 30,
                    pausedAgoMin: 45,
                },
            ]);
            await judgeDialogIn('map-paused-reminder', 'the pause reminder');

            // 5. Everything on this device: asked for in the settings.
            await open();
            await page.getByTestId('map-menu').click();
            await page.getByTestId('map-menu-settings').click();
            await page.getByTestId('map-remove-all').click();
            await judgeDialogIn('map-remove-all-confirm', 'remove everything');

            // 6. The first sign-in with trips from before: asks whether to move them. The one that needs an account.
            const missing = databaseMissing();
            test.skip(missing !== null, missing ?? '');
            await open();
            await register(page, (key) => nb[key]!);
            await openMapWith(page, [finished(1)]);
            await judgeDialogIn('map-adopt', 'the adoption question');
        });

        test(`${theme}: placing a zone, the notes of a walk, and the Satellite layer are judged as the page is`, async ({
            page,
            context,
            baseURL,
        }) => {
            const { foreign } = await stubImagery(page, baseURL!);
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await page.addInitScript(() => localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })));
            await page.goto('/kart');
            await expect(page.getByTestId('map-record')).toBeVisible();
            await liveMapReady(page);

            // The zone being placed: a crosshair, the size and the two buttons over the map.
            await page.getByTestId('map-record').click();
            await page.getByTestId('map-zone-offer-add').click();
            await page.getByTestId('map-zone-add').click();
            await expect(page.getByTestId('map-zone-placing')).toBeVisible();
            await judgeOpen(page, 'placing a zone', 'top', 'main');

            // With the keyboard alone: one step back from the bar is the map, which says what it shows and takes the arrow keys.
            await page.locator('.map-placing-bar').focus();
            await page.keyboard.press('Shift+Tab');
            await expect(page.locator('.map-canvas canvas')).toBeFocused();
            await expect(page.locator('.map-canvas canvas')).toHaveAccessibleDescription(
                new RegExp(nb['map.about.keys']!.replaceAll(/[\\^$.*+?()[\]{}|]/g, '\\$&')),
            );
            const before = (await mapCentre(page))!;
            await page.keyboard.press('ArrowRight');
            await expect.poll(async () => (await mapCentre(page))!.lon).toBeGreaterThan(before.lon);
            // One press does what a drag does (WCAG 2.5.7): the place that is pressed comes to the crosshair.
            const cross = (await page.locator('.map-crosshair').boundingBox())!;
            const [x, y] = [cross.x + cross.width / 2 - 90, cross.y + cross.height / 2 - 40];
            await page.waitForTimeout(400);
            const pressed = await page.getByTestId('map-canvas').evaluate(
                (host, [x, y]) => {
                    const { map } = (host as any)[Symbol.for('turlink.live-map')];
                    const { left, top } = host.getBoundingClientRect();
                    const { lng, lat } = map.unproject([x! - left, y! - top]);
                    return { lon: lng as number, lat: lat as number };
                },
                [x, y],
            );
            await page.mouse.click(x, y);
            await expect.poll(async () => (await mapCentre(page))!.lon).toBeCloseTo(pressed.lon, 4);
            expect((await mapCentre(page))!.lat).toBeCloseTo(pressed.lat, 4);

            await page.getByTestId('map-zone-confirm').click();
            await expect(page.getByTestId('map-zone-radius-1')).toBeFocused();
            await judgeOpen(page, 'the settings with a hidden zone', 'dialog', 'dialog[open]');
            await page.getByTestId('map-zone-remove-1').press('Enter');
            await expect(page.getByTestId('map-zone-question')).toBeVisible();
            await judgeOpen(
                page,
                'the question about a zone',
                'dialog',
                'dialog[open]:has([data-testid="map-zone-question"])',
            );
            await page.keyboard.press('Escape');
            await expect(page.getByTestId('map-zone-remove-1')).toBeFocused();
            await zoneMade(page);

            // A walk with the network gone: the browser's note and the offline note are on the screen together.
            await page.getByTestId('map-record').click();
            await expect(page.getByTestId('map-numbers')).toBeVisible();
            await context.setOffline(true);
            await expect(page.getByTestId('map-browser-note')).toBeVisible();
            await expect(page.getByRole('status').getByText(nb['map.note.offline']!)).toBeVisible();
            await judgeOpen(page, 'the notes of a walk', 'top', 'main');
            await context.setOffline(false);

            // The Satellite layer: the controls are drawn over a photograph, on surfaces of their own.
            await page.getByTestId('map-layers').click();
            await page.getByTestId('map-layer-satellite').click();
            await expect(page.getByTestId('map-layer-satellite')).toHaveAttribute('data-state', 'on');
            await expect.poll(() => liveLayers(page).then((layers) => layers.includes('imagery'))).toBe(true);
            await judgeOpen(page, 'the layers menu over Satellite', 'top', 'main');
            await page.getByTestId('map-layers').click();
            await judgeOpen(page, 'the screen over Satellite', 'top', 'main');
            // The imagery came from the shared stub, and nothing went to another host.
            expect(foreign).toEqual([]);
        });
    }
});
