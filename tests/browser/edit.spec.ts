// Browser tests for editing the open trip, in the BUILT app with the real core in its worker and the real map:
// edit and undo back to the untouched file, every pointer action by keyboard and by buttons, the map's handles
// dragged with a mouse and with a finger, a point added on the line, the 3D view, the break between segments,
// the languages, and that editing asks the network for nothing. The 100,000-point timing is in big.spec.ts.
import { expect, test, type Page } from '@playwright/test';
import {
    besidesMap,
    fixture,
    graph,
    inViewer,
    logRequests,
    mapReady,
    openPage,
    openTrip,
    plot,
    showEditing,
    pointCount,
    showOverview,
    totals,
    watchForProblems,
    ZONE,
} from './support';

// A real map in software WebGL on a CI machine is slow; a trip needs room.
test.setTimeout(90_000);

const tool = (page: Page, name: string) => page.locator(`[data-edit="${name}"]`);
const announcement = (page: Page) => tool(page, 'announcement');
const readout = (page: Page) => tool(page, 'readout');

/** Turns editing on and selects a point by pointing at the graph `fraction` of the way along it. */
async function startEditing(page: Page, fraction = 0.5) {
    // The Edit button is in the toolbar at every width; the tools are the inspector's, under the map below 920 px.
    await tool(page, 'toggle').click();
    await expect(tool(page, 'tools')).toBeVisible();
    await plot(page).scrollIntoViewIfNeeded();
    const box = (await plot(page).boundingBox())!;
    await page.mouse.click(box.x + box.width * fraction, box.y + box.height / 2);
    await expect(readout(page)).toContainText('Punkt');
}

/** The number of the selected point and where it is, as the readout writes them. */
async function selectedPoint(page: Page) {
    const text = (await readout(page).getAttribute('title'))!.replace(/\u00a0/g, ' ');
    // Bokmål writes the coordinates with a decimal comma, and names them so that comma is not taken for the separator.
    const found = text.match(/Punkt (\d+) av (\d+): bredde (-?[\d,]+), lengde (-?[\d,]+)/);
    if (!found) throw new Error(`no point in the readout: ${text}`);
    const degrees = (text: string) => Number(text.replace(',', '.'));
    return { number: +found[1]!, count: +found[2]!, lat: degrees(found[3]!), lon: degrees(found[4]!) };
}

/** Every coordinate of the route kart3d draws, as the map has it now. */
const routeLines = (page: Page) =>
    inViewer(page, (v) => v.getMap().getSource('kart3d-route').serialize().data.features[0].geometry);

/** Everything the page draws on the map for editing: the features of its source. */
const features = (page: Page) =>
    inViewer(page, (v) => v.getMap().getSource('trip-edit')?.serialize().data.features ?? []) as Promise<
        Array<{ properties: { index: number; role: string; kind?: string }; geometry: { type: string } }>
    >;

/** The handles: the points among them. */
const handles = async (page: Page) => (await features(page)).filter((feature) => feature.geometry.type === 'Point');

/** Where a point is on the page, in CSS pixels, after the map has been centred on it at a zoom where handles show. */
async function centreOn(page: Page, lon: number, lat: number) {
    // A pointer outside the window moves nothing: the map is brought into view first, then measured.
    await page.locator('[data-map="host"]').scrollIntoViewIfNeeded();
    await inViewer(
        page,
        (v, place) => {
            v.getMap().jumpTo({ center: [place.lon, place.lat], zoom: 17 });
        },
        { lon, lat },
    );
    await inViewer(
        page,
        (v) => new Promise<void>((done) => (v.getMap().loaded() ? done() : v.getMap().once('idle', () => done()))),
    );
    return inViewer(
        page,
        (v, place) => {
            const map = v.getMap();
            const point = map.project([place.lon, place.lat]);
            const box = map.getCanvas().getBoundingClientRect();
            return { x: box.left + point.x, y: box.top + point.y };
        },
        { lon, lat },
    );
}

test('restores the full map and the selected handle after losing WebGL in 2D', async ({ page }) => {
    await openPage(page);
    await openTrip(page, 'loop');
    await startEditing(page);
    const selected = await selectedPoint(page);
    const at = await centreOn(page, selected.lon, selected.lat);
    const layers = await inViewer(page, (v): string[] =>
        v
            .getMap()
            .getStyle()
            .layers.map((layer: { id: string }) => layer.id),
    );
    expect(layers).toContain('trip-edit-handles');
    await inViewer(page, async (v) => {
        const map = v.getMap();
        const lost = map.getCanvas().getContext('webgl2').getExtension('WEBGL_lose_context');
        const restored = new Promise<void>((done) => map.once('webglcontextrestored', () => done()));
        map.once('webglcontextlost', () => setTimeout(() => lost.restoreContext()));
        lost.loseContext();
        await restored;
    });
    await expect
        .poll(
            () =>
                inViewer(page, (v) =>
                    v
                        .getMap()
                        .getStyle()
                        ?.layers.map((layer: { id: string }) => layer.id),
                ),
            { timeout: 15000 },
        )
        .toEqual(expect.arrayContaining(layers));
    await expect.poll(async () => (await handles(page)).some((f) => f.properties.role === 'selected')).toBe(true);
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    await page.mouse.move(at.x + 27, at.y - 17);
    await page.mouse.up();
    await expect(tool(page, 'undo')).toBeEnabled();
});

test.describe('edit and undo', () => {
    test('trim the end, see before and after and the map follow, and undo to the untouched file', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await openTrip(page, 'loop');
        const distance = await totals(page, 'distance').innerText();
        const ascent = await totals(page, 'ascent').innerText();
        const before = await routeLines(page);
        await expect(page.locator('[data-edit="compare"]')).toHaveCount(0);

        await startEditing(page, 0.4);
        await tool(page, 'trim-end').click();

        await expect(announcement(page)).toContainText('Slutten er kuttet');
        // Before and after, the file as it was opened beside what is left of it (the totals are the overview's: below).
        const compare = page.locator('[data-edit="compare"]');
        await expect(compare).toBeVisible();
        await expect(compare.locator('[data-compare="distance"] [data-compare-cell="edited"]')).not.toHaveText(
            distance,
        );
        await expect(compare.locator('[data-compare="distance"] [data-compare-cell="original"]')).toHaveText(distance);
        await expect(compare.locator('[data-compare="distance"] [data-compare-cell="change"]')).toHaveText(/^−/);
        await expect(compare.locator('[data-compare="ascent"] [data-compare-cell="original"]')).toHaveText(ascent);
        // The map drew the shorter line (kart3d simplifies for drawing, so compare ends, not counts).
        await expect
            .poll(async () => (await routeLines(page)).coordinates[0].length)
            .toBeLessThan(before.coordinates[0].length);
        // The cursor is still on the graph: the visitor's place was kept through the edit.
        await expect(readout(page)).toContainText('Punkt');

        // The overview's totals are the edited trip's.
        await showOverview(page);
        await expect(totals(page, 'distance')).not.toHaveText(distance);
        await showEditing(page);

        await page.keyboard.press('Control+z');

        await expect(compare).toHaveCount(0);
        await expect.poll(() => routeLines(page)).toEqual(before);
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        await expect(totals(page, 'ascent')).toHaveText(ascent);
        await showEditing(page);

        await page.keyboard.press('Control+Shift+z');
        await expect(compare).toBeVisible();
        await showOverview(page);
        await expect(totals(page, 'distance')).not.toHaveText(distance);
        await showEditing(page);
        await page.keyboard.press('Control+y');
        // Nothing to redo: said, not silent.
        await expect(announcement(page)).toHaveText('Det er ingenting å angre eller gjøre om.');
        expect(problems).toEqual([]);
    });

    test('three kinds of edit are three steps, and one button takes them all back', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        const distance = await totals(page, 'distance').innerText();
        const count = await pointCount(page).innerText();
        await startEditing(page, 0.3);

        await tool(page, 'nudge-north').click();
        await tool(page, 'delete').click();
        await tool(page, 'insert').click();
        await expect(announcement(page)).toContainText('Nytt punkt lagt til');
        await tool(page, 'trim-start').click();
        await expect(page.locator('[data-edit="compare"]')).toBeVisible();

        await expect(tool(page, 'clear')).toHaveCount(0);
        await expect(tool(page, 'reset')).toHaveAccessibleName('Tilbake til originalen');
        await tool(page, 'reset').click();

        await expect(announcement(page)).toHaveText('Tilbake til originalen.');
        await expect(pointCount(page)).toHaveText(count);
        await expect(page.locator('[data-edit="compare"]')).toHaveCount(0);
        await expect(tool(page, 'undo')).toBeDisabled();
        await expect(tool(page, 'redo')).toBeEnabled();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        for (const id of ['undo', 'redo', 'reset']) await expect(tool(page, id)).toHaveCount(0);
        await page.keyboard.press('Control+Shift+z');
        await showEditing(page);
        await expect(pointCount(page)).toHaveText(count);
        await expect(tool(page, 'undo')).toBeDisabled();
        await expect(tool(page, 'redo')).toBeEnabled();
    });

    test('opening another file starts again: editing off, no history, the new file’s own numbers', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        await tool(page, 'delete').click();
        await expect(page.locator('[data-edit="compare"]')).toBeVisible();

        await openTrip(page, 'two-segments');

        await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'false');
        await expect(page.locator('[data-mode="overview"]')).toHaveAttribute('aria-pressed', 'true');
        await expect(tool(page, 'tools')).toHaveCount(0);
        await expect(page.locator('[data-edit="compare"]')).toHaveCount(0);
        // The new file opens in Overview, without history controls.
        await expect(tool(page, 'undo')).toHaveCount(0);
        await expect(tool(page, 'redo')).toHaveCount(0);
    });

    test('asks the network for nothing: an edit, an undo and a redo are made on the device', async ({ page }) => {
        const requests = logRequests(page);
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        requests.clear();

        await tool(page, 'delete').click();
        await expect(page.locator('[data-edit="compare"]')).toBeVisible();
        await page.keyboard.press('Control+z');
        await page.keyboard.press('Control+Shift+z');
        await expect(announcement(page)).toContainText('Gjort om');

        expect(besidesMap(requests.entries)).toEqual([]);
    });

    test('leaves a planned route and a file of waypoints without tools', async ({ page }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles('tests/fixtures/gpx/route-only.gpx');
        await expect(totals(page, 'distance')).toBeVisible();

        await expect(tool(page, 'toggle')).toHaveCount(0);
        await expect(page.getByRole('heading', { name: 'Rediger sporet' })).toHaveCount(0);
    });
});

test.describe('with the keyboard', () => {
    test('moves a point with the arrow keys, a metre a press and ten with Shift, and says by how much', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        const start = await selectedPoint(page);
        const group = tool(page, 'point');

        await group.focus();
        await page.keyboard.press('ArrowUp');
        await expect(announcement(page)).toHaveText(`Punkt ${start.number} flyttet 1 m nord.`);
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Shift+ArrowRight');
        await expect(announcement(page)).toHaveText(`Punkt ${start.number} flyttet 10 m øst.`);

        // The readout is numeric and follows the point: three metres north is 3/111 320 of a degree.
        await expect.poll(async () => (await selectedPoint(page)).lat - start.lat).toBeCloseTo(3 / 111_320, 5);
        await expect.poll(async () => (await selectedPoint(page)).lon).toBeGreaterThan(start.lon);
        // The point is marked as moved in the readout.
        await expect(tool(page, 'marks')).toHaveText('flyttet');

        // Four presses of the keys, one point: one step to take back.
        await page.keyboard.press('Control+z');
        await expect(tool(page, 'undo')).toBeDisabled();
        await expect(tool(page, 'marks')).toHaveCount(0);
        await expect.poll(async () => (await selectedPoint(page)).lat).toBe(start.lat);
    });

    test('deletes, adds a point after, and walks from point to point', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        const start = await selectedPoint(page);
        await tool(page, 'point').focus();

        await page.keyboard.press('PageDown');
        await expect(readout(page)).toContainText(`Punkt ${start.number + 1} av`);
        await page.keyboard.press('PageUp');
        await page.keyboard.press('Delete');
        await expect(readout(page)).toContainText(`av ${start.count - 1}:`);
        await expect(announcement(page)).toHaveText(`Punkt ${start.number} slettet.`);
        await page.keyboard.press('Insert');
        await expect(readout(page)).toContainText(`Punkt ${start.number + 1} av ${start.count}:`);
        await expect(tool(page, 'marks')).toHaveText('lagt til, høyde beregnet');
    });

    test('is reachable with Tab, and every control has a name', async ({ page, browserName }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);

        for (const name of [
            'toggle',
            'undo',
            'redo',
            'reset',
            'tool-select',
            'tool-translate',
            'tool-add',
            'nudge-north',
            'delete',
            'insert',
            'trim-start',
            'trim-end',
        ]) {
            const control = tool(page, name);
            const label = ((await control.getAttribute('aria-label')) ?? (await control.innerText())).trim();
            expect(label, name).not.toBe('');
        }
        await expect(tool(page, 'undo')).toBeDisabled();
        const focused = () => page.evaluate(() => document.activeElement?.getAttribute('data-edit') ?? '');
        // Safari on macOS includes buttons in the tab order with Option+Tab.
        const tab = browserName === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab';
        // Tab skips what is disabled (undo, redo and back to the original have nothing to do yet): backwards from the first
        // tool it does not land on them, and forwards it goes through the dock in visual order.
        await tool(page, 'tool-select').focus();
        await page.keyboard.press('Shift+' + tab);
        expect(['undo', 'redo', 'reset']).not.toContain(await focused());
        await tool(page, 'tool-select').focus();
        const order: string[] = [];
        for (let i = 0; i < 4; i++) {
            await page.keyboard.press(tab);
            order.push(await focused());
        }
        expect(order).toEqual(['tool-translate', 'tool-add', 'tool-draw', 'tool-freehand']);
    });

    test('leaves the keys alone while a text box has the focus', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        await tool(page, 'delete').click();
        await expect(tool(page, 'undo')).toBeEnabled();
        await page.evaluate(() => {
            const input = document.createElement('input');
            input.id = 'scratch';
            document.body.append(input);
            input.focus();
        });

        await page.keyboard.press('Control+z');

        await expect(tool(page, 'undo')).toBeEnabled();
    });
});

test.describe('on the map', () => {
    test('shows a handle for the selected point and its two neighbours, and a few more only when zoomed in', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        const point = await selectedPoint(page);

        await expect.poll(async () => (await handles(page)).length).toBe(3);
        const roles = (await handles(page)).map((feature) => feature.properties.role).sort();
        expect(roles).toEqual(['neighbour', 'neighbour', 'selected']);

        await centreOn(page, point.lon, point.lat);
        await expect.poll(async () => (await handles(page)).length).toBeGreaterThan(3);
        expect((await handles(page)).length).toBeLessThanOrEqual(300);
    });

    test('drags a point with the mouse: one edit when it lets go, the point where it was put, the map not moved', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        const point = await selectedPoint(page);
        const at = await centreOn(page, point.lon, point.lat);
        const centre = await inViewer(page, (v) => v.getMap().getCenter().toArray());

        await page.mouse.move(at.x, at.y);
        await page.mouse.down();
        await page.mouse.move(at.x + 30, at.y - 20, { steps: 5 });
        await page.mouse.move(at.x + 60, at.y - 40, { steps: 5 });
        // Under way: the trip is as it was and a dashed line shows where the point would go.
        await expect(tool(page, 'undo')).toBeDisabled();
        await expect
            .poll(async () => (await features(page)).some((feature) => feature.properties.kind === 'preview'))
            .toBe(true);
        await page.mouse.up();

        await expect(announcement(page)).toHaveText(`Punkt ${point.number} flyttet.`);
        await expect(tool(page, 'undo')).toBeEnabled();
        const moved = await selectedPoint(page);
        expect(Math.abs(moved.lon - point.lon) + Math.abs(moved.lat - point.lat)).toBeGreaterThan(1e-5);
        // Where the pointer was let go.
        const dropped = await inViewer(
            page,
            (v, pixel) => {
                const box = v.getMap().getCanvas().getBoundingClientRect();
                return v
                    .getMap()
                    .unproject([pixel.x - box.left, pixel.y - box.top])
                    .toArray();
            },
            { x: at.x + 60, y: at.y - 40 },
        );
        expect(moved.lon).toBeCloseTo(dropped[0], 5);
        expect(moved.lat).toBeCloseTo(dropped[1], 5);
        // The map did not pan with it.
        expect(await inViewer(page, (v) => v.getMap().getCenter().toArray())).toEqual(centre);

        await page.keyboard.press('Control+z');
        await expect.poll(async () => (await selectedPoint(page)).lat).toBe(point.lat);
        await expect(tool(page, 'undo')).toBeDisabled();
    });

    test('drags a point with a finger, through the same pointer events', async ({ browser, baseURL }) => {
        const context = await browser.newContext({ hasTouch: true, viewport: { width: 900, height: 900 }, baseURL });
        const page = await context.newPage();
        try {
            await openPage(page);
            await openTrip(page, 'loop');
            await startEditing(page);
            const point = await selectedPoint(page);
            const at = await centreOn(page, point.lon, point.lat);
            const client = await context.newCDPSession(page);
            const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) =>
                client.send('Input.dispatchTouchEvent', {
                    type,
                    touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }],
                });

            // A finger lands a few pixels off: a handle is taken from farther than a mouse can. Above the handle, because
            // the play dock starts just under the map's middle at this size (the graph row has the height its axes need).
            await touch('touchStart', at.x + 14, at.y - 8);
            for (let step = 1; step <= 6; step++) await touch('touchMove', at.x + 14 + step * 8, at.y - 8 - step * 6);
            await touch('touchEnd', at.x + 14 + 48, at.y - 8 - 36);

            await expect(announcement(page)).toHaveText(`Punkt ${point.number} flyttet.`);
            // What an edit did must be heard, at 900 px too: the region is in the accessibility tree (a `display: none` one
            // would not be, and would say nothing).
            await expect(announcement(page)).toBeVisible();
            await expect(page.getByRole('status').filter({ hasText: `Punkt ${point.number} flyttet.` })).toHaveCount(1);
            expect(await announcement(page).evaluate((region) => getComputedStyle(region).display)).not.toBe('none');
        } finally {
            await context.close();
        }
    });

    test('adds a point on the line with the add tool, where the visitor pointed, and takes it back', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page);
        const point = await selectedPoint(page);
        // Chosen before the map is measured: pressing the button scrolls the page.
        await tool(page, 'tool-add').click();
        const at = await centreOn(page, point.lon, point.lat);
        // Halfway between the selected point and the next, a few pixels off the line.
        const next = await inViewer(
            page,
            (v, place) => {
                const map = v.getMap();
                const box = map.getCanvas().getBoundingClientRect();
                const source = map.getSource('trip-edit').serialize().data.features;
                const neighbour = source.find((feature: any) => feature.properties.index === place.index + 1);
                const pixel = map.project(neighbour.geometry.coordinates);
                return { x: box.left + pixel.x, y: box.top + pixel.y };
            },
            { index: point.number - 1 },
        );

        await page.mouse.click((at.x + next.x) / 2, (at.y + next.y) / 2 + 4);

        await expect(announcement(page)).toContainText('Nytt punkt lagt til');
        await expect(readout(page)).toContainText(`av ${point.count + 1}:`);
        await page.keyboard.press('Control+z');
        await expect(readout(page)).toContainText(`av ${point.count}:`);
    });

    test(
        'shows no handles in 3D, says so, and still edits with the buttons and keys',
        { tag: '@slow-3d' },
        async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'loop');
            await startEditing(page);
            await expect.poll(async () => (await handles(page)).length).toBe(3);

            // One toggle for the view: pressed is 3D.
            const view = page.getByRole('button', { name: 'Visning: 3D' });
            await view.click();

            await expect(page.locator('[data-map="edit-2d-only"]')).toBeVisible();
            await expect.poll(async () => (await handles(page)).length).toBe(0);
            await tool(page, 'trim-end').click();
            // The trip got shorter (the comparison with the original says by how much; the totals are the overview's).
            await expect(page.locator('[data-compare="distance"] [data-compare-cell="change"]')).toHaveText(/^−/);

            await view.click();
            await expect(page.locator('[data-map="edit-2d-only"]')).toHaveCount(0);
            await expect.poll(async () => (await handles(page)).length).toBeGreaterThan(0);
        },
    );
});

test.describe('the graph and the break', () => {
    test('keeps the break between two segments through every edit, and the graph shows it', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'two-segments');
        await expect(page.getByText('Antall brudd: 1.')).toBeVisible();
        const distance = await totals(page, 'distance').innerText();
        await startEditing(page, 0.2);

        await tool(page, 'nudge-east').click();
        await tool(page, 'insert').click();
        await tool(page, 'delete').click();

        await expect(page.getByText('Antall brudd: 1.')).toBeVisible();
        await expect.poll(async () => (await routeLines(page)).coordinates.length).toBe(2);
        await expect(graph(page).locator('[data-break]')).toHaveCount(1);
        await tool(page, 'reset').click();
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
    });

    // A split says that the track is broken, and an added point that its height is computed: notes under the graph. When they
    // took their room from the map, each of these edits resized it, which draws all of it again.
    for (const [width, height] of [
        [1280, 720],
        [900, 900],
        [390, 844],
    ] as const) {
        test(`the map stays as it is while the graph’s notes come and go, at ${width}x${height}`, async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'loop');
            await startEditing(page);
            await page.setViewportSize({ width, height });
            const map = () =>
                page.locator('.work > .map').evaluate((cell) => {
                    const { top, height } = cell.getBoundingClientRect();
                    return { top: top + scrollY, height };
                });
            const before = await map();

            await tool(page, 'point').focus();
            for (const [key, said] of [
                ['s', /Sporet er delt/],
                ['Control+z', /Angret/],
                ['Insert', /Nytt punkt/],
                ['s', /Sporet er delt/],
                ['m', /slått sammen/],
                ['Control+z', /Angret/],
            ] as const) {
                await page.keyboard.press(key);
                await expect(announcement(page)).toHaveText(said);
                expect(await map(), key).toEqual(before);
                // What the notes need, the graph's panel gives: nothing in it is drawn over them.
                const over = await page.locator('.work > .chart').evaluate((panel) => {
                    const plot = panel.querySelector('.x-axis')?.getBoundingClientRect();
                    const note = panel.querySelector('.graph-note')?.getBoundingClientRect();
                    return plot && note && note.height > 0 && plot.height > 0 ? plot.bottom - note.top : 0;
                });
                expect(over, key).toBeLessThanOrEqual(1);
            }
        });
    }

    test('selects the point under the graph’s cursor, and the graph follows a point chosen with the keys', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await startEditing(page, 0.25);
        const start = await selectedPoint(page);
        const before = await plot(page).getAttribute('aria-valuenow');

        await tool(page, 'point').focus();
        for (let i = 0; i < 20; i++) await page.keyboard.press('PageDown');

        await expect(readout(page)).toContainText(`Punkt ${start.number + 20} av`);
        await expect.poll(() => plot(page).getAttribute('aria-valuenow')).not.toBe(before);
    });
});

test.describe('in each language', () => {
    for (const [path, toggle, undo, done] of [
        ['/nn/rediger-kart', 'Rediger', 'Angre', 'Redigering er på.'],
        ['/en/rediger-kart', 'Edit', 'Undo', 'Editing is on.'],
        ['/es/rediger-kart', 'Editar', 'Deshacer', 'La edición está activada.'],
    ] as const) {
        test(`${path}: the tools and what they say`, async ({ page }) => {
            await openPage(page, path);
            // The drop zone's name is in the page's language: the file input is found by what it is.
            await page.locator('input[type="file"]').setInputFiles(fixture('loop'));
            await mapReady(page);

            await expect(tool(page, 'toggle')).toHaveText(toggle);
            // No history yet and editing off: no undo button. Turned on, it is a title's icon button with the word for a name.
            await expect(tool(page, 'undo')).toHaveCount(0);
            await tool(page, 'toggle').click();

            await expect(announcement(page)).toHaveText(done);
            await expect(tool(page, 'undo')).toHaveText(undo);
            await expect(tool(page, 'undo')).toHaveAccessibleName(undo);
        });
    }
});
