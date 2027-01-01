// On a trip's map one finger scrolls the page, so everything else took two fingers or a mouse. Buttons among the map's own do it
// with single presses (WCAG 2.5.1 and 2.5.7): zoom at once, and the pad that moves and turns the map once it is asked for.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { register } from './accounts-support';
import { axeViolations, faintControls, TARGET } from './accessibility';
import { databaseMissing } from './database';
import { inViewer, mapReady, mapStill, openPage, openTrip, pressRoute, showEditing } from './support';
import { routeFrom, seedTrip, START } from './trips-support';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
test.setTimeout(60_000);

const look = (page: Page) =>
    inViewer(page, (viewer) => {
        const map = viewer.getMap();
        const { lng, lat } = map.getCenter();
        return { lon: lng, lat, zoom: map.getZoom(), bearing: map.getBearing() };
    }) as Promise<{ lon: number; lat: number; zoom: number; bearing: number }>;

const toggle = (page: Page) => page.getByTestId('trip-pad-switch');
const pad = (page: Page) => page.getByTestId('map-pad');

/** What lies on another control or outside the map, of everything that stands on it. */
const crowded = (page: Page) =>
    page.locator('[data-map="host"]').evaluate((host) => {
        const map = host.getBoundingClientRect();
        const parts = [
            ...host.parentElement!.querySelectorAll(
                '.kart3d-rail, .map-pad, .kart3d-dock, .kart3d-credits, .maplibregl-ctrl-attrib, .drawing-dock, .point-dock:not([inert]), .map-history, .map-notes p',
            ),
        ]
            .filter((part) => part.checkVisibility({ visibilityProperty: true }))
            .map((part) => ({ name: part.classList[0], box: part.getBoundingClientRect() }));
        return parts.flatMap(({ name, box }, at) => [
            ...(box.top < map.top || box.bottom > map.bottom || box.left < map.left || box.right > map.right
                ? [`${name} leaves the map`]
                : []),
            ...parts
                .slice(at + 1)
                .filter(
                    ({ box: other }) =>
                        box.left < other.right - 1 &&
                        other.left < box.right - 1 &&
                        box.top < other.bottom - 1 &&
                        other.top < box.bottom - 1,
                )
                .map((other) => `${name} lies on ${other.name}`),
        ]);
    });

test('a finger zooms, moves and turns the map with single presses, and the pad is there again next time', async ({
    page,
}) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await mapStill(page);
    const rail = page.locator('.kart3d-rail');
    const was = await look(page);
    await rail.getByRole('button', { name: 'Zoom inn' }).tap();
    await expect.poll(async () => (await look(page)).zoom).toBeCloseTo(was.zoom + 1, 5);

    await expect(pad(page)).toHaveCount(0);
    await expect(toggle(page)).toHaveAccessibleName('Knapper for å flytte kartet');
    await toggle(page).tap();
    await expect(toggle(page)).toHaveAttribute('aria-pressed', 'true');
    const press = (name: string) => pad(page).getByRole('button', { name, exact: true }).tap();
    await press('Flytt opp');
    await expect.poll(async () => (await look(page)).lat).toBeGreaterThan(was.lat);
    await press('Flytt til høyre');
    await expect.poll(async () => (await look(page)).lon).toBeGreaterThan(was.lon);
    await press('Zoom ut');
    await expect.poll(async () => (await look(page)).zoom).toBeCloseTo(was.zoom, 5);
    await press('Drei mot venstre');
    await expect.poll(async () => (await look(page)).bearing).toBeCloseTo(45, 5);
    await press('Nord opp');
    await expect.poll(async () => (await look(page)).bearing).toBeCloseTo(0, 5);

    await page.reload();
    await openTrip(page, 'loop');
    await expect(pad(page)).toBeVisible();
    await toggle(page).tap();
    await expect(pad(page)).toHaveCount(0);
});

const tiltNumber = (page: Page) => pad(page).getByRole('status');
const pitchOf = (page: Page) => inViewer(page, (viewer) => viewer.getMap().getPitch()) as Promise<number>;
/** Collects what the tilt's number turns to from now on, which is what a screen reader reads out. */
async function listen(page: Page) {
    await tiltNumber(page).evaluate((element) => {
        const said: string[] = [];
        Object.assign(window, { said });
        new MutationObserver(() => said.push(element.textContent!)).observe(element, {
            characterData: true,
            childList: true,
            subtree: true,
        });
    });
    return () => page.evaluate(() => (window as unknown as { said: string[] }).said);
}

test('a trip in 3D has tilt buttons beside the other controls on a narrow phone', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await openPage(page);
    await openTrip(page, 'loop');
    await mapStill(page);
    await toggle(page).tap();
    await toggle(page).press('3');
    const tilt = pad(page).getByTestId('map-tilt-down');
    await expect(tilt).toBeVisible();
    await mapStill(page);
    await expect.poll(() => crowded(page)).toEqual([]);
    const pitch = () => pitchOf(page);
    const before = await pitch();
    await tilt.tap();
    await expect.poll(pitch).toBeCloseTo(before - 10);

    // A screen reader reads the number out as it changes: once when the map rests, and not each degree on the way.
    await mapStill(page);
    await expect(tiltNumber(page)).toHaveText(`${Math.round(before - 10)}°`);
    const said = await listen(page);
    await pad(page).getByTestId('map-tilt-up').tap();
    await expect.poll(said).toEqual([`${Math.round(before)}°`]);

    // The key for flat and 3D takes the tilt buttons away from under the focus.
    await tilt.focus();
    await page.keyboard.press('3');
    await expect(tilt).toHaveCount(0);
    await expect(pad(page).getByRole('button', { name: 'Zoom inn' })).toBeFocused();
});

// Without a graphics card the flyover hardly moves. The pipeline has the rule itself in tests/unit/trip-map.test.ts.
test('a flyover in 3D tells its tilt where it starts and where it stops', { tag: '@slow-3d' }, async ({ page }) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await mapStill(page);
    await toggle(page).tap();
    await toggle(page).press('3');
    await expect(tiltNumber(page)).toBeVisible();
    await mapStill(page);
    const said = await listen(page);
    const position = () => inViewer(page, (viewer) => viewer.getFlyover()?.position?.join() ?? '') as Promise<string>;
    await inViewer(page, (viewer) => void viewer.play());
    const places = new Set<string>();
    await expect.poll(async () => places.add(await position()).size).toBeGreaterThan(2);
    expect((await said()).length).toBeLessThanOrEqual(1);
    await inViewer(page, (viewer) => viewer.pause());
    await mapStill(page);
    await expect(tiltNumber(page)).toHaveText(`${Math.round(await pitchOf(page))}°`);
    expect((await said()).length).toBeLessThanOrEqual(2);
});

test('a place is put where the map is moved to with the buttons, which can be asked for while it is placed', async ({
    page,
}) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    await mapStill(page);
    await page.getByTestId('add-place').tap();
    await page.getByTestId('kind-parking').tap();
    await expect(page.locator('.map-host[data-placing]')).toBeVisible();
    // Only the switch is left of the map's own buttons.
    await expect(page.locator('.kart3d-rail button:visible')).toHaveCount(1);
    await toggle(page).tap();
    await mapStill(page);
    const was = await look(page);
    await pad(page).getByRole('button', { name: 'Flytt opp' }).tap();
    await expect.poll(async () => (await look(page)).lat).toBeGreaterThan(was.lat);
    await mapStill(page);
    const middle = await look(page);
    await page.getByTestId('place-done').tap();
    await expect(page.locator('.map-host[data-placing]')).toHaveCount(0);
    const places = (await inViewer(page, (viewer) =>
        viewer
            .getMap()
            .getSource('trip-waypoints')
            .serialize()
            .data.features.map((one: { geometry: { coordinates: number[] } }) => one.geometry.coordinates),
    )) as number[][];
    expect(places).toEqual([[expect.closeTo(middle.lon, 5), expect.closeTo(middle.lat, 5)]]);
});

test('kart3d’s letters are left alone while the focus is on the editor’s tools', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    await page.locator('.drawing-dock [data-edit="tool-pan"]').focus();
    await page.keyboard.press('3');
    await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-mode', '2d');
    await toggle(page).focus();
    await page.keyboard.press('3');
    await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-mode', '3d');
});

for (const [width, height] of [
    [1280, 800],
    [1000, 700],
    [844, 390],
    [568, 320],
    [390, 844],
    [320, 568],
    [320, 256],
]) {
    test(`the buttons are whole, ${TARGET} px and over nothing at ${width} x ${height}`, async ({ page }) => {
        await page.setViewportSize({ width, height });
        await openPage(page);
        await openTrip(page, 'loop');
        await expect(page.getByTestId('gpx-layers')).toBeVisible();
        await expect.poll(() => crowded(page), 'the trip').toEqual([]);
        await toggle(page).tap();
        await expect(pad(page)).toBeVisible();
        await expect.poll(() => crowded(page), 'the trip with the pad').toEqual([]);
        for (const button of await page.locator(':is(.kart3d-rail, .map-pad) button:visible').all()) {
            const size = (await button.boundingBox())!;
            expect(Math.min(size.width, size.height)).toBeGreaterThanOrEqual(TARGET);
        }
        expect(await axeViolations(page, '.map-host')).toEqual([]);
        expect(await faintControls(page, '[data-testid="map-pad"]')).toEqual([]);

        // With a point chosen the map has the editor's tools on the other side.
        await showEditing(page);
        await expect(page.locator('.drawing-dock')).toBeVisible();
        // A window of 256 px, which is 1,280 px at 400 %, shows too little of the map at a time for a press on the route.
        if (height > 256) {
            await pressRoute(page);
            const more = page.locator('.drawing-dock [data-edit="more"][aria-expanded="false"]:visible');
            if (await more.count()) await more.tap();
            await expect(page.locator('.point-dock:not([inert])')).toBeVisible();
        }
        await expect.poll(() => crowded(page), 'editing with the pad').toEqual([]);
        // The row that tilts a 3D map takes its own room.
        if (height > 256) {
            await toggle(page).press('3');
            await expect(pad(page).getByTestId('map-tilt-up')).toBeVisible();
            await mapStill(page);
            await expect.poll(() => crowded(page), 'editing in 3D with the pad').toEqual([]);
            await toggle(page).press('3');
            await expect(pad(page).getByTestId('map-tilt-up')).toHaveCount(0);
            await mapStill(page);
        }
        await toggle(page).tap();
        await expect(pad(page)).toHaveCount(0);
        await expect.poll(() => crowded(page), 'editing').toEqual([]);
    });
}

test('a saved walk has them too, and while it is corrected', async ({ page }) => {
    const missing = databaseMissing();
    test.skip(missing !== null, missing ?? '');
    const words = JSON.parse(readFileSync('lang/nb.json', 'utf8')) as Record<string, string>;
    await page.goto('/opprett-konto');
    await register(page, (key) => words[key]!);
    const walk = randomUUID();
    await seedTrip(page, walk, 'Lake', routeFrom(START, 39));
    await page.goto(`/turer/${walk}`);
    await mapReady(page);
    await toggle(page).tap();
    await expect(pad(page)).toBeVisible();
    await page.getByTestId('correct-walk').tap();
    await expect(page.locator('.drawing-dock')).toBeVisible();
    for (const [width, height] of [
        [320, 568],
        [390, 844],
        [844, 390],
        [1280, 800],
    ]) {
        await page.setViewportSize({ width: width!, height: height! });
        await mapStill(page);
        await expect.poll(() => crowded(page), `${width} x ${height} with the pad`).toEqual([]);
        await toggle(page).tap();
        await expect(pad(page)).toHaveCount(0);
        await expect.poll(() => crowded(page), `${width} x ${height}`).toEqual([]);
        await toggle(page).tap();
    }
});
