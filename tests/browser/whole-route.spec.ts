// "Show the whole route" in the editor, in the BUILT app with the real map and the committed terrain fixture: one press brings
// the line, the file's other routes and every place into the part of the map that no tool lies over, with the map turned and
// in 3D, on a computer, a phone and in full screen. It is the one button for that, and the camera's move is no edit.
import { expect, test, type Page } from '@playwright/test';
import {
    inViewer,
    mapStill,
    openPage,
    pressRoute,
    readSegments,
    showEditing,
    showOverview,
    type Place,
} from './support';

test.setTimeout(90_000);

const edit = (page: Page, name: string) => page.locator(`[data-edit="${name}"]`);
const whole = (page: Page) => page.getByRole('button', { name: 'Vis hele ruta', exact: true });

const [walked] = readSegments('jotunheimen').segments;
/** Made-up ground inside the terrain fixture: a short line, with the places and a planned route well off it. */
const line = walked!.slice(1000, 1100).filter((_, i) => i % 5 === 0);
const middle = line[10]!;
const off = (north: number, east: number): Place => ({ lat: middle.lat + north, lon: middle.lon + east });
const places = [off(0.009, 0), off(-0.009, 0), off(0, -0.018)];
const route = [off(0, 0.012), off(0.002, 0.018)];
const at = ({ lat, lon }: Place) => `lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"`;
const gpx = `<?xml version="1.0"?><gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
${places.map((place, i) => `<wpt ${at(place)}><name>Sted ${i + 1}</name></wpt>`).join('')}
<rte>${route.map((place) => `<rtept ${at(place)}/>`).join('')}</rte>
<trk><trkseg>${line.map((place) => `<trkpt ${at(place)}/>`).join('')}</trkseg></trk></gpx>`;

async function openEditor(page: Page) {
    await openPage(page);
    await page
        .getByLabel('Velg GPX-fil eller slipp filen her')
        .setInputFiles({ name: 'places.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(gpx) });
    await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30_000 });
    await showEditing(page);
    await expect(edit(page, 'dock')).toBeVisible();
    await expect.poll(() => inViewer(page, (v) => v.getState().ready), { timeout: 30_000 }).toBe(true);
    await mapStill(page);
}

/** What the map shows of the file that a tool lies over, or that is off the map: nothing, when all is in the free part. */
const hidden = (page: Page) =>
    inViewer(
        page,
        (viewer, wanted) => {
            const map = viewer.getMap();
            const canvas = map.getCanvas();
            const box = canvas.getBoundingClientRect();
            return wanted.filter(({ lat, lon }) => {
                const { x, y } = map.project([lon, lat]);
                // A place's marker is some 24 px across: its whole face is to be seen.
                return [-12, 12].some((dx) =>
                    [-12, 12].some((dy) => document.elementFromPoint(box.left + x + dx, box.top + y + dy) !== canvas),
                );
            });
        },
        [...places, ...route, ...line],
    );

/** Turns the map and goes far off, so that nothing of the file is in sight. */
async function lookAway(page: Page, bearing: number) {
    await inViewer(
        page,
        (v, [turned, { lon, lat }]) => v.getMap().jumpTo({ center: [lon + 0.3, lat], zoom: 14, bearing: turned }),
        [bearing, middle] as const,
    );
    await mapStill(page);
    expect((await hidden(page)).length).toBeGreaterThan(0);
}

async function pressWhole(page: Page, bearing: number) {
    await whole(page).click();
    await mapStill(page);
    await expect.poll(() => hidden(page)).toEqual([]);
    expect(await inViewer(page, (v) => v.getMap().getBearing())).toBeCloseTo(bearing, 3);
}

for (const [screen, viewport] of [
    ['a computer', { width: 1280, height: 800 }],
    ['a phone', { width: 390, height: 844 }],
    ['the narrowest phone', { width: 360, height: 740 }],
] as const) {
    test(`one press shows every place on ${screen}, with the map turned, in 3D and in full screen`, async ({
        page,
    }) => {
        await page.setViewportSize(viewport);
        await openEditor(page);
        // One button for it: the map library's own is away while the editor has one.
        await expect(whole(page)).toHaveCount(1);
        await expect(page.locator('.kart3d-fit')).toBeHidden();
        // One edit, to see that the camera adds no step of undo to it.
        const points = page.locator('.trip-title .muted-line');
        const before = await points.textContent();
        await pressRoute(page);
        await page.keyboard.press('Control+k');
        await page.getByRole('searchbox').fill('Slett punktet');
        await page.getByRole('searchbox').press('Enter');
        await expect(points).not.toHaveText(before!);
        await mapStill(page);

        await lookAway(page, 110);
        await pressWhole(page, 110);

        await page.locator('.kart3d-mode').click();
        await expect.poll(() => inViewer(page, (v) => v.getState().terrain), { timeout: 30_000 }).toBe('ok');
        await mapStill(page);
        const pitch = await inViewer(page, (v) => v.getMap().getPitch());
        expect(pitch).toBeGreaterThan(20);
        await lookAway(page, -130);
        await pressWhole(page, -130);
        expect(await inViewer(page, (v) => v.getMap().getPitch())).toBeCloseTo(pitch, 3);

        await page.locator('.kart3d-fullscreen').click();
        await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
        await mapStill(page);
        await lookAway(page, 45);
        await pressWhole(page, 45);

        // Still the one step there was: one press takes it back, and there is nothing more to undo.
        await edit(page, 'map-undo').click();
        await expect(points).toHaveText(before!);
        await expect(edit(page, 'map-undo')).toBeDisabled();
    });
}

test('outside the editor the map has its own button again', async ({ page }) => {
    await openEditor(page);
    await expect(page.locator('.kart3d-fit')).toBeHidden();
    await showOverview(page);
    await expect(page.locator('.kart3d-fit')).toBeVisible();
    await expect(whole(page)).toHaveCount(1);
});
