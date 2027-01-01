// In a low or narrow window the chip, the notes, the tools, the buttons for moving the map, the credits and the cards take turns on
// the map, and what steps aside leaves the Tab order too. Each state is opened at five sizes, from 1280 px at 400 % to a phone on its
// side, and gone through with the Tab key: whatever has the focus is in sight (WCAG 2.4.11), and the words of the map's own parts
// are read whole (1.4.10). Where the parts stand is `map-layout.spec.ts`'s.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { databaseMissing } from './database';
import { openHalf } from './follow-support';
import { nextFix, steadyGeolocation, walkingClock } from './geolocation';
import { HERE, MARKED, outings, ROUND, uuid, type Made } from './outings-support';
import { askForPad, emptyCatalogue, liveMapReady, showOwnWalks } from './support';
import { routeFrom, seedTrip, START } from './trips-support';
import { nowcast, weather } from './weather-support';

const texts: Record<string, string> = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
const t = (key: string): string => texts[key]!;
const SHOTS = process.env.TURLINK_SHOTS;

const SIZES = [
    [320, 256],
    [320, 568],
    [390, 844],
    [740, 360],
    // A wide window that is lower than any phone: 1280 x 512 at 200 %.
    [640, 256],
] as const;
type Size = readonly [number, number];

/** Enough routes for a list that is longer than the window. */
const MANY: Made[] = Array.from({ length: 12 }, (_, at) => ({ ...(at % 2 ? MARKED : ROUND), n: 11 + at }));

/**
 * What something else lies over, of the control that has the focus and of the words on the map. Nothing may hide a control, and a
 * quarter of its edge is as much as may be lost to a round corner or to a list's own scrolling.
 */
const covered = (page: Page) =>
    page.evaluate(() => {
        const name = (one: Element) => one.closest<HTMLElement>('[data-testid]')!.dataset.testid!;
        const seen = (one: Element) => one.checkVisibility({ opacityProperty: true, visibilityProperty: true });
        /** The points of a box where something that is neither `own` nor what it stands in is on top. */
        const over = (own: Element, box: DOMRect) => {
            const found: string[] = [];
            for (const x of [0.06, 0.25, 0.5, 0.75, 0.94])
                for (const y of [0.15, 0.5, 0.85]) {
                    const hit = document.elementFromPoint(box.left + box.width * x, box.top + box.height * y);
                    // The way past the header is there only while it has the focus, and a toast goes by itself.
                    if (hit?.closest('.skip, .app-toast')) continue;
                    if (!hit || !(own.contains(hit) || hit.contains(own))) found.push(hit ? name(hit) : 'the edge');
                }
            return found;
        };
        const problems: string[] = [];
        const focus = document.activeElement!;
        if (!focus.matches('body, canvas, .sr-only')) {
            // A box or a range is drawn by what it stands in.
            const own = focus.matches('input') ? (focus.closest('label, .control') ?? focus.parentElement!) : focus;
            if (!seen(own)) problems.push(`${name(focus)} has the focus and is not seen`);
            // A link in a sentence can be on two lines, which are two boxes, and the first may be an empty one at a line's end.
            const [box] = [...own.getClientRects()].sort((a, b) => b.width * b.height - a.width * a.height);
            const on = over(own, box ?? own.getBoundingClientRect());
            if (on.length > 3) problems.push(`${name(focus)} has the focus under ${[...new Set(on)].join(', ')}`);
        }
        const scale = document.querySelector<HTMLElement>('.map-scale > *');
        if (scale) scale.style.pointerEvents = 'auto';
        for (const part of document.querySelectorAll('.map-weather, .map-note, .map-bar, .map-credits-button')) {
            if (!seen(part) || part.closest('[inert]')) continue;
            const walker = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const own = node.parentElement!;
                // Some words are for a screen reader alone, and may have no size.
                const told = own.getBoundingClientRect().width > 2;
                if (!node.textContent!.trim() || !told || !seen(own) || own.closest('.sr-only, [inert]')) continue;
                const range = document.createRange();
                range.selectNodeContents(node);
                const scrolls = own
                    .closest('.map-note:has(.walk-summary), .map-credits-sources')
                    ?.getBoundingClientRect();
                for (const box of range.getClientRects()) {
                    // What is scrolled out of its own box is not lost.
                    if (scrolls && (box.top < scrolls.top || box.bottom > scrolls.bottom)) continue;
                    // A button's own ground may be a parent of its words, but another button's is not.
                    const on = over(own, box);
                    if (on.length) problems.push(`"${node.textContent!.trim()}" under ${[...new Set(on)].join(', ')}`);
                }
            }
        }
        if (scale) scale.style.pointerEvents = '';
        return [...new Set(problems)];
    });

/** Goes through the state with the Tab key, from the top until the focus leaves the page, and says what was covered on the way. */
async function through(page: Page, what: string, found: Record<string, string[]>) {
    await page.waitForTimeout(150);
    if (SHOTS) {
        const { width, height } = page.viewportSize()!;
        await page.screenshot({ path: `${SHOTS}/turns-${width}x${height}-${what.replace(/\W+/g, '-')}.png` });
    }
    const problems = new Set(await covered(page));
    await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.tabIndex = -1;
        document.body.prepend(probe);
        probe.focus();
        probe.remove();
    });
    for (let stop = 0; stop < 70; stop++) {
        await page.keyboard.press('Tab');
        // The page answers the focus: a panel grows or shuts, and a list scrolls.
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        if (await page.evaluate(() => document.activeElement === document.body)) break;
        for (const problem of await covered(page)) problems.add(problem);
    }
    if (problems.size) found[what] = [...problems];
}

/** The map with the rain of the next hour on the chip, opened at a size where it can start, and then the window's own. */
async function openMap(page: Page, baseURL: string, [width, height]: Size, address = '/kart#14/61.6365/8.3135') {
    await page.setViewportSize({ width: 390, height: 844 });
    await weather(page, baseURL, { full: true, rain: () => nowcast({ dry: 4 }) });
    await page.goto(address);
    await liveMapReady(page);
    await expect(page.getByTestId('map-weather')).toBeVisible();
    await page.setViewportSize({ width, height });
}

/** The words that reach out of their own control, and those that are broken in the middle. */
const outside = (page: Page, controls: string) =>
    page.evaluate((controls) => {
        const all = [...document.querySelectorAll(controls)].filter((one) => one.checkVisibility());
        return all.flatMap((control) => {
            const box = control.getBoundingClientRect();
            const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
            const bad: string[] = [];
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                for (const word of node.textContent!.matchAll(/\S+/g)) {
                    const range = document.createRange();
                    range.setStart(node, word.index);
                    range.setEnd(node, word.index + word[0].length);
                    const lines = [...range.getClientRects()];
                    if (lines.some(({ left, right }) => left < box.left - 0.5 || right > box.right + 0.5))
                        bad.push(`${word[0]} reaches out`);
                    if (new Set(lines.map(({ top }) => Math.round(top))).size > 1) bad.push(`${word[0]} is broken`);
                }
            }
            return bad;
        });
    }, controls);

for (const path of ['/kart', '/es/kart'])
    test(`the words of the bar and of the layers stay whole on ${path}, set wide apart too`, async ({
        page,
        baseURL,
    }) => {
        await emptyCatalogue(page);
        await openMap(page, baseURL!, [390, 844], path);
        const found: Record<string, string[]> = {};
        const bar = async (what: string) => {
            for (const [width, height] of [...SIZES, [360, 360], [400, 480], [360, 640]] as const) {
                await page.setViewportSize({ width, height });
                // The two beside the button have no edge of their own: they may only not reach under it.
                const bad = [...(await covered(page)), ...(await outside(page, '.map-dock .map-record'))];
                if (bad.length) found[`${what} ${width}x${height}`] = bad;
            }
        };
        await bar('bar');
        await page.setViewportSize({ width: 740, height: 360 });
        await page.getByTestId('map-layers').click();
        await expect(page.getByTestId('map-layers-menu')).toBeVisible();
        const broken = await outside(page, '.map-layers-menu .map-layer');
        if (broken.length) found.layers = broken;
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/turns-740x360-layers${path.replaceAll('/', '-')}.png` });
        await page.keyboard.press('Escape');
        // As far apart as WCAG 1.4.12 has them.
        await page.addStyleTag({
            content:
                '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important }',
        });
        await bar('bar, set apart');
        await page.setViewportSize({ width: 320, height: 256 });
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/turns-320x256-apart${path.replaceAll('/', '-')}.png` });
        expect(found).toEqual({});
    });

for (const size of SIZES) {
    const [width, height] = size;
    test.describe(`${width}x${height}`, () => {
        test.setTimeout(120_000);
        // The smallest is a desktop's window at 400 %, and the others are phones.
        test.use({ hasTouch: width !== 320 || height !== 256, reducedMotion: 'reduce', geolocation: HERE });
        test.beforeEach(({ context }) => steadyGeolocation(context));

        for (const pad of [false, true]) {
            const moving = pad ? ', with the buttons for moving the map' : '';

            test(`the map, a position that is refused${moving}`, async ({ page, baseURL }) => {
                const found: Record<string, string[]> = {};
                await emptyCatalogue(page);
                await openMap(page, baseURL!, size);
                if (pad) await askForPad(page);
                await through(page, `rest${pad ? ' pad' : ''}`, found);
                await page.getByTestId('map-credits-button').press('Enter');
                await through(page, `credits${pad ? ' pad' : ''}`, found);
                await page.locator('.map-credits-box button').first().press('Enter');
                await page.getByTestId('map-locate').press('Enter');
                await expect(page.getByTestId('map-permission-note')).toBeVisible();
                await through(page, `refused${pad ? ' pad' : ''}`, found);
                expect(found).toEqual({});
            });

            test(`the list, a route’s card and its page${moving}`, async ({ page, baseURL }) => {
                const found: Record<string, string[]> = {};
                await outings(page, MANY);
                await openMap(page, baseURL!, size);
                if (pad) await askForPad(page);
                await page.getByTestId('map-find').press('Enter');
                const row = page.getByTestId(`route-row-${uuid(11)}`);
                await expect(row).toBeVisible();
                // The first stop in the panel makes it as high as the window (`MapFinder.vue`).
                await through(page, `list${pad ? ' pad' : ''}`, found);
                await row.press('Enter');
                await expect(page.getByTestId('route-follow')).toBeVisible();
                await through(page, `route${pad ? ' pad' : ''}`, found);
                expect(found).toEqual({});
            });

            test.describe('with a position', () => {
                test.use({ permissions: ['geolocation'] });

                test(`a walk being recorded${moving}`, async ({ page, baseURL }) => {
                    const found: Record<string, string[]> = {};
                    await emptyCatalogue(page);
                    await openMap(page, baseURL!, size);
                    if (pad) await askForPad(page);
                    await page.getByTestId('map-record').press('Enter');
                    await page.getByTestId('map-zone-offer-skip').press('Enter');
                    await expect(page.getByTestId('map-browser-note')).toBeVisible();
                    await through(page, `recording${pad ? ' pad' : ''}`, found);
                    await page.getByTestId('map-browser-note').locator('.map-note-close').press('Enter');
                    await expect(page.getByTestId('map-browser-note')).toHaveCount(0);
                    await expect(page.getByTestId('map-weather')).toBeVisible();
                    expect(found).toEqual({});
                });

                test(`a followed route, its sheet and details, and the walk’s${moving}`, async ({ page, baseURL }) => {
                    const found: Record<string, string[]> = {};
                    await outings(page, MANY);
                    await openMap(page, baseURL!, size);
                    if (pad) await askForPad(page);
                    await page.getByTestId('map-find').press('Enter');
                    await page.getByTestId(`route-row-${uuid(11)}`).press('Enter');
                    await page.getByTestId('route-follow').press('Enter');
                    await expect(page.getByTestId('map-pair')).toBeVisible();
                    await through(page, `following${pad ? ' pad' : ''}`, found);
                    await openHalf(page, 'route');
                    await through(page, `route sheet${pad ? ' pad' : ''}`, found);
                    await page.getByTestId('map-follow-name').press('Enter');
                    await expect(page.getByTestId('map-follow-details')).toBeVisible();
                    await through(page, `details${pad ? ' pad' : ''}`, found);
                    await page.getByTestId('map-follow-details-close').press('Enter');
                    await page.getByTestId('map-record').press('Enter');
                    await page.getByTestId('map-zone-offer-skip').press('Enter');
                    await openHalf(page, 'walk');
                    await through(page, `walk sheet${pad ? ' pad' : ''}`, found);
                    expect(found).toEqual({});
                });

                test(`a walk of one’s own, trimmed, and one just saved${moving}`, async ({
                    page,
                    context,
                    baseURL,
                }) => {
                    const missing = databaseMissing();
                    test.skip(missing !== null, missing ?? '');
                    const found: Record<string, string[]> = {};
                    await page.setViewportSize({ width: 390, height: 844 });
                    await emptyCatalogue(page);
                    await register(page, t);
                    const trip = randomUUID();
                    await seedTrip(page, trip, 'Prøveturen rundt det lange vannet', routeFrom(START, 30));
                    await walkingClock(context);
                    await page.addInitScript(() =>
                        localStorage.setItem('turlink-record', JSON.stringify({ interval: 2 })),
                    );
                    await openMap(page, baseURL!, size);
                    if (pad) await askForPad(page);
                    await page.getByTestId('map-find').press('Enter');
                    await showOwnWalks(page);
                    await page.getByTestId(`map-trip-${trip}`).press('Enter');
                    await expect(page.getByTestId('map-review-controller')).toBeVisible();
                    await through(page, `own walk${pad ? ' pad' : ''}`, found);
                    await page.getByTestId(`map-trip-menu-${trip}`).press('Enter');
                    await page.getByTestId(`map-trip-trim-${trip}`).press('Enter');
                    await expect(page.getByTestId('map-trim-cancel')).toBeVisible();
                    await through(page, `trimming${pad ? ' pad' : ''}`, found);
                    // The trimmer gives its place and the focus back to the card.
                    await page.getByTestId('map-trim-cancel').press('Enter');
                    await expect(page.getByTestId('map-trim')).toHaveCount(0);
                    expect(await page.evaluate(() => !!document.activeElement!.closest('.map-review'))).toBe(true);
                    await page.getByTestId('map-review-close').press('Enter');
                    await page.getByTestId('map-record').press('Enter');
                    await page.getByTestId('map-zone-offer-skip').press('Enter');
                    for (let step = 1; step <= 3; step++)
                        await nextFix(page, { ...HERE, latitude: HERE.latitude + step * 0.0004 });
                    await page.getByTestId('map-finish').press('Enter');
                    await page.getByTestId('map-finish-save').press('Enter');
                    await expect(page.getByTestId('map-note-publish')).toBeVisible();
                    await through(page, `saved${pad ? ' pad' : ''}`, found);
                    expect(found).toEqual({});
                });
            });
        }
    });
}

/** Starts a walk, puts the last note away, and loses the position while `what` has the focus: a note comes by itself. */
async function losePosition(page: Page, what: Locator) {
    await page.getByTestId('map-record').press('Enter');
    await page.getByTestId('map-zone-offer-skip').press('Enter');
    await page.getByTestId('map-browser-note').locator('.map-note-close').press('Enter');
    await expect(page.locator('.map-walk-notes .map-note')).toHaveCount(0);
    await what.focus();
    await page.context().setGeolocation(null);
    await expect(page.locator('.map-walk-notes')).toContainText(t('map.note.no_position'), { timeout: 15_000 });
    // As long as a part takes to step aside.
    await page.waitForTimeout(400);
}

for (const size of [
    [320, 256],
    [320, 568],
    [390, 400],
    [390, 600],
] as const)
    test.describe(`a note that comes by itself at ${size.join('x')}`, () => {
        test.use({ permissions: ['geolocation'], geolocation: HERE, reducedMotion: 'reduce' });
        for (const part of ['map-pad', 'map-weather', 'map-credits-button'])
            test(`leaves the focus in ${part}, which steps aside when the focus has gone`, async ({
                page,
                context,
                baseURL,
            }) => {
                await steadyGeolocation(context);
                await emptyCatalogue(page);
                await openMap(page, baseURL!, size);
                const pad = await askForPad(page);
                const what = part === 'map-pad' ? pad.getByRole('button').last() : page.getByTestId(part);
                await losePosition(page, what);
                await expect(what).toBeFocused();
                if (SHOTS) await page.screenshot({ path: `${SHOTS}/turns-${size.join('x')}-kept-${part}.png` });
                // In sight, and over whatever it shares its place with: the note is behind it, and looks out at its round corners.
                const whole = await what.evaluate((one) => {
                    const { left, top, width, height } = one.getBoundingClientRect();
                    return [0.02, 0.5, 0.98].every(
                        (at) =>
                            one.contains(document.elementFromPoint(left + width * at, top + height / 2)) &&
                            one.contains(document.elementFromPoint(left + width / 2, top + height * at)),
                    );
                });
                expect(whole).toBe(true);
                await page.locator('.map-walk-notes .map-note-close').focus();
                if (part === 'map-pad') await expect(pad).toBeHidden();
                await page.waitForTimeout(400);
                expect(await covered(page)).toEqual([]);
            });
    });

for (const size of [
    [320, 256],
    [360, 300],
    [320, 568],
] as const)
    test(`a refused position is said once at ${size.join('x')}, and nothing lies over how to allow it`, async ({
        page,
        baseURL,
    }) => {
        await emptyCatalogue(page);
        await openMap(page, baseURL!, size);
        const words = t('map.note.no_permission');
        for (let press = 0; press < 2; press++) {
            await page.getByTestId('map-locate').press('Enter');
            const note = page.getByTestId('map-permission-note');
            await expect(note).toBeVisible();
            // The browser's answer brings the note. A press after it is answered too: in the toast, or for a screen reader alone
            // where that has no room.
            await expect(
                page.locator('.map-toast-region, [data-testid="map-heard"]').filter({ hasText: words }),
            ).toHaveCount(press);
            await page.waitForTimeout(400);
            const on = await note.evaluate((one) => {
                const { left, top, right, bottom } = one.getBoundingClientRect();
                return [...document.querySelectorAll('.app-toast')]
                    .map((toast) => toast.getBoundingClientRect())
                    .some((box) => box.left < right && box.right > left && box.top < bottom && box.bottom > top);
            });
            expect(on).toBe(false);
        }
    });

test.describe('the sheet of a followed route', () => {
    test.use({ permissions: ['geolocation'], geolocation: HERE, reducedMotion: 'reduce' });
    for (const [width, height, letters] of [
        [320, 256, 16],
        [360, 300, 16],
        [740, 360, 32],
        [390, 844, 32],
    ] as const)
        test(`leaves the weather free of the credits at ${width}x${height}, letters of ${letters} px`, async ({
            page,
            context,
            baseURL,
        }) => {
            await steadyGeolocation(context);
            const browser = await context.newCDPSession(page);
            await browser.send('Page.setFontSizes', { fontSizes: { standard: letters } });
            await outings(page, MANY);
            await openMap(page, baseURL!, [width, height]);
            await page.getByTestId('map-find').press('Enter');
            await page.getByTestId(`route-row-${uuid(11)}`).press('Enter');
            await page.getByTestId('route-follow').press('Enter');
            await openHalf(page, 'route');
            // One line more, as with a warning on the map.
            await page
                .locator('.map-credits-button > span')
                .first()
                .evaluate((one) => one.prepend('Varsel: Varsom.no', document.createElement('br')));
            await page.waitForTimeout(400);
            const apart = await page.evaluate(() => {
                const chip = document.querySelector('.map-weather')!.getBoundingClientRect();
                const credits = document.querySelector('.map-credits-button')!;
                if (!credits.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return 'hidden';
                const range = document.createRange();
                range.selectNodeContents(credits);
                return [...range.getClientRects()].every((box) => box.top >= chip.bottom || box.left >= chip.right);
            });
            expect(apart).toBe(height > 400 ? true : 'hidden');
            await page.getByTestId('map-pair-route').press('Enter');
            await expect(page.getByTestId('map-credits-button')).toBeVisible();
        });
});

for (const [width, height, room] of [
    [375, 667, true],
    [390, 664, true],
    [360, 640, false],
    [390, 844, true],
    [320, 568, false],
] as const)
    test(`the buttons for moving the map ${room ? 'stand in the strip' : 'have no room'} between a walk’s card and its controls at ${width}x${height}`, async ({
        page,
        baseURL,
    }) => {
        const missing = databaseMissing();
        test.skip(missing !== null, missing ?? '');
        await page.setViewportSize({ width: 390, height: 844 });
        await emptyCatalogue(page);
        await register(page, t);
        const trip = randomUUID();
        await seedTrip(page, trip, 'Prøveturen', routeFrom(START, 30));
        await openMap(page, baseURL!, [width, height]);
        const pad = await askForPad(page);
        await page.getByTestId('map-find').press('Enter');
        await showOwnWalks(page);
        await page.getByTestId(`map-trip-${trip}`).press('Enter');
        await expect(page.getByTestId('map-review-controller')).toBeVisible();
        // As long as they take to step aside.
        await page.waitForTimeout(400);
        await expect(pad).toBeVisible({ visible: room });
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/turns-${width}x${height}-walk-pad.png` });
        if (!room) return;
        const on = await pad.evaluate((one) => {
            const { left, top, right, bottom } = one.getBoundingClientRect();
            return [
                ...document.querySelectorAll(
                    '.map-review, .map-review-controller, .map-tools, .map-credits-button, .map-header',
                ),
            ]
                .filter((other) => {
                    const box = other.getBoundingClientRect();
                    return box.left < right && box.right > left && box.top < bottom && box.bottom > top;
                })
                .map((other) => other.className);
        });
        expect(on).toEqual([]);
    });
