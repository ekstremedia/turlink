// A local edit never uploads the file or its independent places. Both kinds of change go through one undo journal.
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import {
    fixture,
    inViewer,
    mapReady,
    mapStill,
    metres,
    placementTarget,
    openPage,
    openTrip,
    pressDownload,
    showEditing,
    pointCount,
    showOverview,
    touchDrag,
    ZONE,
} from './support';

const markers = (page: Page) =>
    inViewer(page, (v): number => v.getMap().getSource('trip-waypoints')?.serialize().data.features.length ?? 0);

/** Check the badge MapLibre actually drew, including its registered icon. */
async function expectBadge(page: Page, kind: 'parking' | 'toilet') {
    await expect
        .poll(() =>
            inViewer(page, (v) => {
                const map = v.getMap();
                const layer = 'trip-waypoints-circle';
                if (map.getLayer(layer)?.type !== 'symbol') return [];
                return map
                    .queryRenderedFeatures({ layers: [layer] })
                    .map(({ properties }: { properties: { icon: string } }) => properties.icon)
                    .filter((icon: string) => icon && map.hasImage(icon));
            }),
        )
        .toContain('trip-place-' + kind);
}

/** Cooperative gestures reserve a single finger for scrolling. Move two contacts together to pan. */
async function panWithTwoFingers(page: Page, { x, y }: { x: number; y: number }) {
    const client = await page.context().newCDPSession(page);
    try {
        for (let i = 0; i <= 8; i++) {
            await client.send('Input.dispatchTouchEvent', {
                type: i === 0 ? 'touchStart' : 'touchMove',
                touchPoints: [
                    { id: 1, x: x + i * 6, y: y - 24 },
                    { id: 2, x: x + i * 6, y: y + 24 },
                ],
            });
        }
        await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
        await client.detach();
    }
}

async function exportedGpx(page: Page) {
    const [download] = await Promise.all([page.waitForEvent('download'), pressDownload(page)]);
    return readFileSync((await download.path())!, 'utf8');
}

test('selecting text across the dialog edge keeps it open and a backdrop click preserves the draft', async ({
    page,
}) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    const write = page.getByTestId('write-walk');
    const name = page.getByTestId('walk-name');
    await write.click();
    await name.fill('Follow the path to the lake');
    const field = (await name.boundingBox())!;
    const dialog = page.locator('dialog[open]');
    const box = (await dialog.boundingBox())!;
    const y = field.y + field.height / 2;
    await page.mouse.move(field.x + 20, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 10, y, { steps: 10 });
    await page.mouse.up();
    await expect(name).toBeVisible();
    await page.mouse.click(box.x + 5, y);
    await expect(name).toBeVisible();
    await page.mouse.click(box.x - 20, y);
    await expect(name).toBeHidden();
    await write.click();
    await expect(name).toHaveValue('Follow the path to the lake');
});

for (const width of [1280, 390, 320]) {
    test.describe('route details at ' + width, () => {
        test.use({ viewport: { width, height: 820 }, hasTouch: width !== 1280 });
        test('the place picker stays by its button with every kind available and no modal backdrop', async ({
            page,
        }) => {
            await openPage(page);
            await openTrip(page, 'loop');
            await showEditing(page);
            const add = page.getByTestId('add-place');
            const picker = page.getByTestId('place-picker');
            await add.click();
            await expect(picker).toBeVisible();
            await expect(picker).toHaveRole('group');
            await expect(page.locator(':modal')).toHaveCount(0);
            await expect(add).toHaveAttribute('aria-expanded', 'true');
            expect(
                await picker.evaluate((el) => getComputedStyle(el.closest('[popover]')!, '::backdrop').backdropFilter),
            ).toBe('none');
            await expect(picker).toBeInViewport({ ratio: 0.99 });
            const anchor = (await add.boundingBox())!;
            const box = (await picker.boundingBox())!;
            const gap = width === 1280 ? anchor.y - box.y - box.height : box.y - anchor.y - anchor.height;
            expect(gap).toBeGreaterThanOrEqual(-1);
            expect(gap).toBeLessThan(24);
            expect(anchor.x + anchor.width / 2).toBeGreaterThan(box.x);
            expect(anchor.x + anchor.width / 2).toBeLessThan(box.x + box.width);
            await expect(picker.locator('button[data-testid^="kind-"]')).toHaveCount(15);
            await expect(picker.getByRole('button', { name: 'Flere', exact: true })).toHaveCount(0);
            await page.keyboard.press('ArrowDown');
            await expect(page.getByTestId('kind-water')).toBeFocused();
            await page.keyboard.press('Escape');
            await expect(picker).toBeHidden();
            await expect(add).toHaveAttribute('aria-expanded', 'false');
            await expect(add).toBeFocused();
            await add.click();
            await picker.getByTestId('kind-other').click();
            await expect(picker).toBeHidden();
            await expect(page.getByTestId('placing-place')).toBeVisible();
        });

        test('the map toolbar places a toilet at a click or tap, while dragging only pans', async ({
            page,
            browserName,
        }) => {
            await openPage(page);
            await openTrip(page, 'loop');
            await showEditing(page);
            // Check visibility before Playwright can scroll any panel to reach the button.
            const add = page.locator('[data-map="host"] [data-edit="add-place"]');
            await expect(page.getByTestId('add-place')).toHaveCount(1);
            await expect(add).toBeInViewport({ ratio: 0.95 });
            const toilet = page.getByTestId('kind-toilet');
            if (width === 1280) {
                await add.click();
                await toilet.click();
            } else {
                await add.tap();
                await toilet.tap();
            }
            const placing = page.getByTestId('placing-place');
            await expect(placing).toBeVisible();
            const from = await placementTarget(page);
            const centre = () => inViewer(page, (v): number => v.getMap().getCenter().lng);
            const before = await centre();
            // WebKit supports a real tap but has no CDP multi-touch input.
            if (width !== 1280 && browserName === 'chromium') await panWithTwoFingers(page, from);
            else {
                await page.mouse.move(from.x, from.y);
                await page.mouse.down();
                await page.mouse.move(from.x + 50, from.y, { steps: 8 });
                await page.mouse.up();
            }
            await expect.poll(centre).not.toBe(before);
            const target = await placementTarget(page);
            await expect(placing).toBeVisible();
            expect(await markers(page)).toBe(0);

            if (width === 1280) await page.mouse.click(target.x, target.y);
            else await page.touchscreen.tap(target.x, target.y);
            await expect(placing).toBeHidden();
            await expect.poll(() => markers(page)).toBe(1);
            await expectBadge(page, 'toilet');
            const gpx = await exportedGpx(page);
            expect(gpx).toContain('<sym>toilet</sym>');
            const [, lat, lon] = gpx.match(/<wpt lat="([^"]+)" lon="([^"]+)"/) ?? [];
            expect(metres(target, { lat: Number(lat), lon: Number(lon) })).toBeLessThan(2);
            await page.keyboard.press('Escape');
            const undo = page.locator('[data-edit="undo"]');
            await undo.click();
            await expect.poll(() => markers(page)).toBe(0);
            await expect(undo).toBeDisabled();
        });

        test('a place can be named, moved, deleted, undone and downloaded with the route', async ({ page }) => {
            const uploads: string[] = [];
            page.on('request', (r) => {
                if (!['GET', 'HEAD'].includes(r.method())) uploads.push(r.method());
            });
            await openPage(page);
            await openTrip(page, 'loop');
            await showEditing(page);
            const button = (id: string) => page.getByTestId(id);
            const press = (id: string) => (width === 1280 ? button(id).click() : button(id).tap());
            const initial = await markers(page);
            await press('write-walk');
            await button('walk-name').fill('Path & lake');
            await button('walk-description').fill('Follow <blue> marks.');
            await press('apply-text');
            await press('add-place');
            await press('kind-parking');
            await expect(page.locator('[data-edit="finish"]')).toBeHidden();
            await expect(button('place-done')).toBeInViewport();
            await press('place-done');
            await expect(page.locator('[data-edit="finish"]')).toBeVisible();
            await expect.poll(() => markers(page)).toBe(initial + 1);
            await expectBadge(page, 'parking');
            await press('manage-parking');
            await button('place-form').locator('input').fill('Trail head');
            await button('place-form').locator('textarea').fill('Gate at 8');
            await press('update-place');
            await press('manage-parking');
            await press('move-place');
            await page.keyboard.press('ArrowRight');
            await press('place-done');
            await press('manage-parking');
            await press('remove-place');
            await expect.poll(() => markers(page)).toBe(initial);
            await page.locator('[data-edit=undo]').click();
            await expect.poll(() => markers(page)).toBe(initial + 1);
            await showOverview(page);
            await expect(button('add-place')).toHaveCount(0);
            await expect(page.locator('#gpx-trip-title')).toHaveText('Path & lake');
            await expect(page.locator('.trip-description')).toHaveText('Follow <blue> marks.');
            const gpx = await exportedGpx(page);
            for (const text of [
                'Path &amp; lake',
                'Follow &lt;blue&gt; marks.',
                'Trail head',
                'Gate at 8',
                '<sym>parking</sym>',
            ])
                expect(gpx).toContain(text);
            expect(uploads).toEqual([]);
        });
    });
}

test('an outside press dismisses the place picker without drawing a point', async ({ page }) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    const draw = page.locator('[data-edit="tool-draw"]');
    await draw.click();
    await expect(draw).toHaveAttribute('aria-pressed', 'true');
    const before = (await pointCount(page).textContent())!.trim();
    const at = await placementTarget(page);
    await page.getByTestId('add-place').click();
    const picker = page.getByTestId('place-picker');
    await expect(picker).toBeVisible();
    await page.mouse.click(at.x, at.y);
    await expect(picker).toBeHidden();
    await expect(draw).toHaveAttribute('aria-pressed', 'true');
    await expect(pointCount(page)).toHaveText(before);
    await expect(page.locator('[data-edit="undo"]')).toBeDisabled();
    // A second press should reach the drawing tool. One undo must restore the original.
    await page.mouse.click(at.x + 40, at.y);
    await page.locator('[data-edit="undo"]').click();
    await expect(pointCount(page)).toHaveText(before);
    await expect(page.locator('[data-edit="undo"]')).toBeDisabled();
});

test('the place picker stays on the map when the panels are hidden', async ({ page }) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    await page.keyboard.press('Control+k');
    await page.getByRole('searchbox').fill('Bare kart');
    await page.getByRole('searchbox').press('Enter');
    await expect(page.locator('[data-edit="panels"]')).toBeVisible();
    await page.getByTestId('add-place').click();
    await page.getByTestId('kind-water').click();
    await expect(page.getByTestId('place-done')).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('placing-place')).toHaveCount(0);
    await expect(page.getByTestId('add-place')).toBeVisible();
    expect(await markers(page)).toBe(0);
});

test('fullscreen keeps the map clear for placing a marker while drawing', async ({ page }) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    await page.locator('[data-edit="tool-draw"]').click();
    await page.locator('.kart3d-fullscreen').click();
    await page.getByTestId('add-place').click();
    await page.getByTestId('kind-parking').click();
    const placing = page.getByTestId('placing-place');
    await expect(placing).toBeInViewport();
    await expect(placing).toHaveJSProperty('popover', 'manual');
    await page.getByTestId('place-done').click({ trial: true });
    expect(await placing.evaluate((el) => getComputedStyle(el, '::backdrop').backdropFilter)).toBe('none');
    const point = await placementTarget(page);
    await page.mouse.click(point.x, point.y);
    await expectBadge(page, 'parking');
    await expect(page.locator('[data-edit="tool-draw"]')).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-edit="map-undo"]').click();
    await expect.poll(() => markers(page)).toBe(0);
    await expect(page.locator('[data-edit="map-undo"]')).toBeDisabled();
});

test('the pin and the navigation controls fit side by side on a short phone', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    const add = page.getByTestId('add-place');
    await expect(add).toBeInViewport();
    await expect
        .poll(() =>
            add.evaluate((el) => {
                const box = el.getBoundingClientRect();
                return el.contains(document.elementFromPoint(box.right - 4, box.top + box.height / 2));
            }),
        )
        .toBe(true);
});

/** A point halfway along the straight meridian fixture, even when the rendered line is simplified. */
async function onMeridian(page: Page) {
    await mapStill(page);
    return inViewer(page, (v) => {
        const map = v.getMap();
        const { type, coordinates } = map.getSource('kart3d-route').serialize().data.features[0].geometry;
        const line = type === 'MultiLineString' ? coordinates[0] : coordinates;
        const start = map.project(line[0]);
        const end = map.project(line.at(-1));
        const box = map.getCanvas().getBoundingClientRect();
        return { x: Math.round(box.left + start.x), y: Math.round(box.top + (start.y + end.y) / 2) };
    });
}

test('a note beyond the first page edits the original waypoint without duplicating it', async ({ page }) => {
    const other = '<wpt lat="61.01" lon="8.8"><sym>water</sym></wpt>';
    const last = '<wpt lat="61.05" lon="8.8"><ele>175</ele><desc>Old note</desc><sym>Parking Area</sym></wpt>';
    const gpx = readFileSync(fixture('meridian-line'), 'utf8').replace('<trk>', other.repeat(300) + last + '<trk>');
    await openPage(page);
    await page.getByLabel(ZONE).setInputFiles({
        name: 'many.gpx',
        mimeType: 'application/gpx+xml',
        buffer: Buffer.from(gpx),
    });
    await mapReady(page);
    await showEditing(page);
    await expectBadge(page, 'parking');
    await expect(page.getByTestId('manage-Parking Area')).toHaveCount(0);
    const at = await onMeridian(page);
    await page.mouse.click(at.x, at.y);
    const note = page.getByTestId('place-form').locator('textarea');
    await expect(note).toHaveValue('Old note');
    await note.fill('New note');
    await page.getByTestId('update-place').click();
    await expect(note).toBeHidden();
    const result = await exportedGpx(page);
    expect(result.match(/<wpt /g)).toHaveLength(301);
    expect(result).not.toContain('Old note');
    expect(result).toContain('<desc>New note</desc>');
    expect(result).toContain('<sym>Parking Area</sym>');
});

for (const width of [1280, 390]) {
    test.describe('moving places at ' + width, () => {
        test.use({ viewport: { width, height: 820 }, hasTouch: width === 390 });
        test('show an off-route waypoint from the list, dialog or overview without moving it', async ({ page }) => {
            const stops =
                '<wpt lat="61.02" lon="8.805"><name>West</name><sym>parking</sym></wpt>' +
                '<wpt lat="61.06" lon="8.797"><name>East</name><sym>toilet</sym></wpt>';
            const file = readFileSync(fixture('meridian-line'), 'utf8').replace('<trk>', stops + '<trk>');
            await openPage(page);
            await page.getByLabel(ZONE).setInputFiles({
                name: 'stops.gpx',
                mimeType: 'application/gpx+xml',
                buffer: Buffer.from(file),
            });
            await mapReady(page);
            const centred = async (lon: number, lat: number) => {
                await mapStill(page);
                const camera = await inViewer(page, (v) => {
                    const map = v.getMap();
                    const { lng, lat } = map.getCenter();
                    return { lon: lng, lat, zoom: map.getZoom() };
                });
                expect(metres(camera, { lon, lat })).toBeLessThan(1);
                expect(camera.zoom).toBeGreaterThanOrEqual(16);
                await expect(page.getByTestId('placing-place')).toHaveCount(0);
            };
            await showEditing(page);
            const west = page.getByTestId('show-parking');
            // The kind is in the picture alone, so the name says it.
            await expect(west).toHaveAccessibleName('Vis på kartet · Parkering: West');
            await west.click();
            await centred(8.805, 61.02);
            await page.getByTestId('manage-toilet').click();
            const note = page.getByTestId('place-form').locator('textarea');
            await note.fill('Keep this draft');
            await page.getByTestId('show-place').click();
            await expect(note).toBeHidden();
            await centred(8.797, 61.06);
            await page.getByTestId('resume-place').click();
            await expect(note).toHaveValue('Keep this draft');
            await page.keyboard.press('Escape');
            await expect(page.locator('[data-edit="undo"]')).toBeDisabled();
            await showOverview(page);
            const sheet = page.locator('[data-trip="details"]');
            if (width === 390) await sheet.click();
            await page.locator('[data-places="waypoints"] button').filter({ hasText: 'West' }).click();
            if (width === 390) await expect(sheet).toHaveAttribute('aria-expanded', 'false');
            await centred(8.805, 61.02);
            expect(await markers(page)).toBe(2);
        });

        test('a draft icon survives Escape without changing the imported waypoint until saved', async ({ page }) => {
            const stop =
                '<wpt lat="61.05" lon="8.8"><ele>175</ele><name>North</name><desc>Gate</desc><sym>Parking Area</sym></wpt>';
            const file = readFileSync(fixture('meridian-line'), 'utf8').replace('<trk>', stop + '<trk>');
            await openPage(page);
            await page.getByLabel(ZONE).setInputFiles({
                name: 'marker.gpx',
                mimeType: 'application/gpx+xml',
                buffer: Buffer.from(file),
            });
            await mapReady(page);
            await showEditing(page);
            const original = page.getByTestId('manage-Parking Area');
            const form = page.getByTestId('place-form');
            await original.click();
            await expect(form.getByTestId('edit-place-icon')).toBeVisible();
            await form.getByTestId('edit-place-icon').click();
            await expect(form.getByTestId('kind-parking')).toHaveAttribute('aria-pressed', 'true');
            await form.getByTestId('kind-toilet').click();
            await expect(form.locator('input')).toHaveValue('North');
            await expect(form.locator('textarea')).toHaveValue('Gate');
            await expect(page.getByTestId('placing-place')).toHaveCount(0);
            await page.keyboard.press('Escape');
            await expect(form).toBeHidden();
            await expectBadge(page, 'parking');
            await original.click();
            await form.getByTestId('edit-place-icon').click();
            await expect(form.getByTestId('kind-toilet')).toHaveAttribute('aria-pressed', 'true');
            await page.keyboard.press('Escape');
            await page.getByTestId('update-place').click();
            await expectBadge(page, 'toilet');
            await page.locator('[data-edit="undo"]').click();
            await expect(original).toBeVisible();
            await expectBadge(page, 'parking');
            await page.locator('[data-edit="redo"]').click();
            await expectBadge(page, 'toilet');
            await showOverview(page);
            const gpx = await exportedGpx(page);
            expect(gpx.match(/<wpt /g)).toHaveLength(1);
            expect(gpx).toContain('<name>North</name>');
            expect(gpx).toContain('<desc>Gate</desc>');
            expect(gpx).toContain('<sym>toilet</sym>');
            expect(gpx).toMatch(/<wpt lat="61\.050*" lon="8\.80*">\s*<ele>175(?:\.0+)?<\/ele>/);
        });

        test('a note belongs to the tapped icon through undo, export and reopening', async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'meridian-line');
            await showEditing(page);
            const form = page.getByTestId('place-form');
            const note = form.locator('textarea');
            const tap = async () => {
                const at = await onMeridian(page);
                if (width === 390) await page.touchscreen.tap(at.x, at.y);
                else await page.mouse.click(at.x, at.y);
            };
            await page.getByTestId('add-place').click();
            await page.getByTestId('kind-parking').click();
            await expect(page.getByTestId('placing-place')).toBeVisible();
            await tap();
            await expectBadge(page, 'parking');
            const row = page.getByTestId('manage-parking');
            await expect(row).toContainText('Merknad');
            await page.locator('[data-edit="tool-pan"]').click();
            await tap();
            await note.fill('Gate A & B');
            await page.getByTestId('update-place').click();
            await expect(row).toContainText('Gate A & B');
            await page.locator('[data-edit="undo"]').click();
            await expect(row).toContainText('Merknad');
            await page.locator('[data-edit="redo"]').click();
            await expect(row).toContainText('Gate A & B');
            await page.locator('[data-edit="tool-translate"]').click();
            await tap();
            await expect(note).toHaveValue('Gate A & B');
            await note.fill('Discard this');
            await page.keyboard.press('Escape');
            await expect(form).toBeHidden();
            await showOverview(page);
            await tap();
            await expect(form).toBeHidden();
            const gpx = await exportedGpx(page);
            expect(gpx).toContain('<desc>Gate A &amp; B</desc>');
            expect(gpx).not.toContain('Discard this');
            await openPage(page);
            await page.getByLabel(ZONE).setInputFiles({
                name: 'notes.gpx',
                mimeType: 'application/gpx+xml',
                buffer: Buffer.from(gpx),
            });
            await mapReady(page);
            await showEditing(page);
            await expectBadge(page, 'parking');
            await tap();
            await expect(note).toHaveValue('Gate A & B');
        });

        test('Flytt separates a parking icon from the route underneath, with one undo per drag', async ({
            page,
            browserName,
        }) => {
            await openPage(page);
            await openTrip(page, 'meridian-line');
            await showEditing(page);
            for (const kind of ['parking', 'toilet'] as const) {
                await page.getByTestId('add-place').click();
                await page.getByTestId('kind-' + kind).click();
                await expect(page.getByTestId('placing-place')).toBeVisible();
                const at = kind === 'parking' ? await onMeridian(page) : await placementTarget(page);
                if (width === 390) await page.touchscreen.tap(at.x, at.y);
                else await page.mouse.click(at.x, at.y);
                await expectBadge(page, kind);
            }
            await page.locator('[data-edit="tool-translate"]').click();
            const scene = () =>
                inViewer(page, (v) => {
                    const map = v.getMap();
                    const [parking, toilet] = map.getSource('trip-waypoints').serialize().data.features;
                    return {
                        parking: parking.geometry.coordinates,
                        toilet: toilet.geometry.coordinates,
                        line: map.getSource('kart3d-route').serialize().data.features[0].geometry.coordinates,
                    };
                });
            const drag = async (dx: number) => {
                const at = await onMeridian(page);
                if (width === 390 && browserName === 'chromium') return touchDrag(page, at, { x: dx });
                await page.mouse.move(at.x, at.y);
                await page.mouse.down();
                await page.mouse.move(at.x + dx, at.y, { steps: 8 });
                await page.mouse.up();
            };
            const before = await scene();
            if (width === 1280) {
                const at = await onMeridian(page);
                await page.mouse.move(at.x, at.y);
                await page.mouse.down();
                await page.mouse.move(at.x + 60, at.y, { steps: 4 });
                await expect(page.locator('.moving-place')).toBeVisible();
                expect(await scene()).toEqual(before);
                await page.keyboard.press('Escape');
                await page.mouse.up();
                await expect(page.locator('.moving-place')).toHaveCount(0);
                expect(await scene()).toEqual(before);
            }
            await drag(58);
            await expect.poll(async () => (await scene()).parking[0]).toBeGreaterThan(before.parking[0]);
            const moved = await scene();
            expect(moved.toilet).toEqual(before.toilet);
            expect(moved.line).toEqual(before.line);

            // The same spot is now bare line. Moving it must leave both places where they were.
            await drag(-48);
            await expect.poll(async () => (await scene()).line).not.toEqual(before.line);
            expect(await scene()).toMatchObject({ parking: moved.parking, toilet: moved.toilet });
            const undo = page.locator('[data-edit="undo"]');
            await undo.click();
            await expect.poll(scene).toEqual(moved);
            await undo.click();
            await expect.poll(scene).toEqual(before);
        });
    });
}
