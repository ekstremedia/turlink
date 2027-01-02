// Browser tests for the map under the totals: the trip in 2D and 3D, tied to the elevation graph and to
// playback. They drive the BUILT app and the real map (MapLibre and kart3d in WebGL) with the committed
// tile fixtures, through the page's own controls where a visitor has them and through the viewer where
// the test needs a number the screen does not give. Frame rates are not tested here (a lab run records
// them; see docs/map-tiles.md): only what must be true on any machine.
import { expect, test, type Page } from '@playwright/test';
import {
    besidesMap,
    fixture,
    inViewer,
    isCoreRequest,
    isMapRequest,
    logRequests,
    mapReady,
    mapSettled,
    metres,
    openPage,
    openTrip,
    placeAt,
    plot,
    readout,
    readSegments,
    showEditing,
    totals,
    touchDrag,
    watchForProblems,
    ZONE,
    ZONE_ES,
    facts,
} from './support';

// Software WebGL on a CI machine is slow; a map needs room.
test.setTimeout(90_000);

const mode = (page: Page) => inViewer(page, (v) => v.getState().mode);
const terrain = (page: Page) => inViewer(page, (v) => v.getState().terrain);
const flyover = (page: Page) => inViewer(page, (v) => v.getFlyover());
const cursor = (page: Page) => inViewer(page, (v) => v.getCursor());

/** A pointer at `fraction` of the graph's width, on its middle line. */
async function pointAt(page: Page, fraction: number) {
    // The graph is under the map, and a pointer outside the window moves nothing.
    await plot(page).scrollIntoViewIfNeeded();
    const box = (await plot(page).boundingBox())!;
    await page.mouse.move(box.x + box.width * fraction, box.y + box.height / 2);
}

test.describe('the first view', () => {
    test('has the whole trip in view, flat, with the credits and the controls in the visitor’s language', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);

        await openTrip(page, 'jotunheimen');

        // Every point of the trip is inside the view, and the view is not far wider than the trip.
        const { box } = readSegments('jotunheimen');
        const view = await inViewer(page, (v) => {
            const b = v.getMap().getBounds();
            return { west: b.getWest(), east: b.getEast(), south: b.getSouth(), north: b.getNorth() };
        });
        expect(view.west).toBeLessThanOrEqual(box.west);
        expect(view.east).toBeGreaterThanOrEqual(box.east);
        expect(view.south).toBeLessThanOrEqual(box.south);
        expect(view.north).toBeGreaterThanOrEqual(box.north);
        expect((box.north - box.south) / (view.north - view.south)).toBeGreaterThan(0.4);

        expect(await mode(page)).toBe('2d');
        await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-mode', '2d');
        // The credits the licences ask for are on the map, not in a menu.
        await expect(
            page
                .locator('[data-map="host"]')
                .getByText(/OpenStreetMap/)
                .first(),
        ).toBeVisible();
        await expect(
            page
                .locator('[data-map="host"]')
                .getByText(/Mapterhorn/)
                .first(),
        ).toBeVisible();
        // kart3d's controls speak the page's language.
        await expect(page.getByRole('button', { name: 'Visning: 3D' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Vis hele ruta' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Spill av' })).toBeVisible();
        // A trip in Norway carries no note about detail, and no other note either.
        await expect(page.locator('[data-map="notes"] p')).toHaveCount(0);
        expect(problems).toEqual([]);
    });

    // A phone: kart3d's line of credits wrapped over three lines and, with its controls, covered most of the map. There the
    // credits are a button in the corner, shut until it is asked, by a finger, a pointer or a key.
    test('keeps its credits behind a named 44 px button on a phone, and they open by press and by key', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await page.setViewportSize({ width: 390, height: 844 });
        await openPage(page);
        await openTrip(page, 'jotunheimen');

        const host = page.locator('[data-map="host"]');
        await expect(host.locator('.kart3d-credits')).toHaveCount(0);
        const credits = host.locator('.maplibregl-ctrl-attrib');
        const button = credits.locator('summary');
        const text = credits.getByText(/OpenStreetMap/);
        await expect(button).toHaveAttribute('aria-label', 'Kartdata');
        await expect(text).toBeHidden();
        const target = (await button.boundingBox())!;
        expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);

        await button.click();
        await expect(text).toBeVisible();
        await expect(credits).toContainText('Mapterhorn');
        // Once, and without the style's English label.
        expect((await credits.innerText()).match(/Mapterhorn/g)).toHaveLength(1);
        await expect(credits).not.toContainText('Terrain:');
        // Open, the text is beside kart3d's controls and above its dock, not under them.
        const open = (await credits.boundingBox())!;
        // The play controls are not on a phone's map (R49): the row under it has them.
        await expect(host.locator('.kart3d-dock')).toBeHidden();
        for (const part of ['.kart3d-rail']) {
            const other = (await host.locator(part).boundingBox())!;
            const apart =
                open.x + open.width <= other.x + 1 ||
                open.y + open.height <= other.y + 1 ||
                other.x + other.width <= open.x + 1;
            expect(apart, `${part} ${JSON.stringify([open, other])}`).toBe(true);
        }
        await button.press('Enter');
        await expect(text).toBeHidden();
        await button.press('Enter');
        await expect(text).toBeVisible();
        expect(problems).toEqual([]);
    });

    test('fills its cell of the trip view at every width, and the details sheet lies over its controls', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'jotunheimen');

        // The map is the viewer's own root, which the map's CSS makes `position: relative`: it has to be sized, or it is a
        // map of 0 px that draws nothing (the view then equals the trip's bounds to the last digit).
        for (const [width, height] of [
            [1440, 900],
            [820, 1180],
            [390, 844],
        ] as const) {
            await page.setViewportSize({ width, height });
            const host = (await page.locator('[data-map="host"]').boundingBox())!;
            const cell = (await page.locator('section.map').boundingBox())!;
            expect(host.height, `${width} px: the map's height`).toBeGreaterThan(150);
            expect(host.height).toBeCloseTo(cell.height, 0);
            expect(host.width).toBeCloseTo(cell.width, 0);
        }

        // What is on top at the middle of each of the map's controls: the control itself, or the sheet. Hit-testing is
        // what a finger does; a control that merely paints under the sheet (a z-index above it) would still be hit.
        const topAt = () =>
            page.evaluate(() => {
                const sheet = document.querySelector('.inspector')!.getBoundingClientRect();
                // The controls on screen: a panel that is shut keeps its buttons in the page, out of sight.
                const shown = [...document.querySelectorAll<HTMLElement>('[data-map="host"] button')].filter(
                    (control) => {
                        const box = control.getBoundingClientRect();
                        return (
                            control.checkVisibility() &&
                            box.width > 0 &&
                            box.x >= 0 &&
                            box.y >= 0 &&
                            box.right <= innerWidth &&
                            box.bottom <= innerHeight
                        );
                    },
                );
                return shown.map((control) => {
                    const box = control.getBoundingClientRect();
                    const x = box.x + box.width / 2;
                    const y = box.y + box.height / 2;
                    const hit = document.elementFromPoint(x, y);
                    return {
                        label: control.getAttribute('aria-label') ?? control.textContent,
                        underSheet: y >= sheet.top && y <= sheet.bottom && x >= sheet.left && x <= sheet.right,
                        isControl: hit === control || control.contains(hit),
                        isSheet: Boolean(hit?.closest('.inspector')),
                    };
                });
            });

        // Sheet down: every control is what a finger hits.
        const down = await topAt();
        expect(down.length).toBeGreaterThan(2);
        expect(down.filter((control) => !control.isControl)).toEqual([]);

        // Below 920 px (the viewport is 390 px now) the sheet lifts over the map: a control under it is hit by the
        // sheet, not by the control, and the sheet's own button, which puts it down again, is still reachable.
        await page.locator('[data-trip="details"]').click();
        await expect(page.locator('[data-trip="details"]')).toHaveAttribute('aria-expanded', 'true');
        const up = await topAt();
        expect(up.filter((control) => control.underSheet).length).toBeGreaterThan(0);
        expect(up.filter((control) => control.underSheet && !control.isSheet)).toEqual([]);
        await page.locator('[data-trip="details"]').click();
        await expect(page.locator('[data-trip="details"]')).toHaveAttribute('aria-expanded', 'false');
    });

    test('the controls speak Nynorsk, English and Spanish with the page', async ({ page }) => {
        for (const [path, label, play] of [
            ['/nn/rediger-kart', 'Visning: 3D', 'Spel av'],
            ['/en/rediger-kart', 'View: 3D', 'Play'],
            ['/es/rediger-kart', 'Vista: 3D', 'Reproducir'],
        ] as const) {
            await openPage(page, path);
            await page.getByRole('button', { name: /eksempel|example|ejemplo/i }).click();
            await mapReady(page);

            await expect(page.getByRole('button', { name: label })).toBeVisible();
            await expect(page.getByRole('button', { name: play, exact: true })).toBeVisible();
        }
    });

    test('draws the route as one line per segment, and none across a gap', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'two-segments');

        const lines = await inViewer(
            page,
            (v) => v.getMap().getSource('kart3d-route').serialize().data.features[0].geometry,
        );
        expect(lines.type).toBe('MultiLineString');
        expect(lines.coordinates).toHaveLength(2);
        // The gap is 2.5 km; no step inside a line comes near it.
        for (const line of lines.coordinates as Array<Array<[number, number]>>) {
            for (let i = 1; i < line.length; i++) {
                const step = metres(
                    { lon: line[i - 1]![0], lat: line[i - 1]![1] },
                    { lon: line[i]![0], lat: line[i]![1] },
                );
                expect(step).toBeLessThan(200);
            }
        }
    });
});

test.describe('a track of single points', () => {
    test('is not an empty map: each point is a dot and the camera is on them', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        // Three segments of one point each, about 3 km apart: the file has a track and no line to draw.
        const file = `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk>
            <trkseg><trkpt lat="61.50" lon="8.80"><ele>1000</ele></trkpt></trkseg>
            <trkseg><trkpt lat="61.52" lon="8.85"><ele>1010</ele></trkpt></trkseg>
            <trkseg><trkpt lat="61.51" lon="8.82"><ele>1005</ele></trkpt></trkseg></trk></gpx>`;

        await page
            .getByLabel(ZONE)
            .setInputFiles({ name: 'dots.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(file) });

        await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30_000 });
        await expect
            .poll(() => inViewer(page, (v) => Boolean(v.getMap()?.getLayer('trip-points-circle'))), { timeout: 30_000 })
            .toBe(true);
        // The camera was moved to the dots (it is not on the whole of Norway, as it would be left): they are all in view.
        await expect
            .poll(() =>
                inViewer(page, (v) => {
                    const b = v.getMap().getBounds();
                    return (
                        [8.8, 8.85, 8.82].every((lon) => lon > b.getWest() && lon < b.getEast()) &&
                        [61.5, 61.52, 61.51].every((lat) => lat > b.getSouth() && lat < b.getNorth()) &&
                        b.getEast() - b.getWest() < 1
                    );
                }),
            )
            .toBe(true);
        expect(problems).toEqual([]);
    });
});

test.describe('2D and 3D', () => {
    test('switch freely, with the page’s own controls', { tag: '@slow-3d' }, async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await openTrip(page, 'meridian-line');

        // One toggle: pressed is 3D.
        const toggle = page.getByRole('button', { name: 'Visning: 3D' });
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await toggle.click();
        await expect.poll(() => mode(page)).toBe('3d');
        await expect.poll(() => terrain(page), { timeout: 30_000 }).toBe('ok');
        await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-mode', '3d');
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('[data-map="no-3d"]')).toHaveCount(0);

        await toggle.click();
        await expect.poll(() => mode(page)).toBe('2d');
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await toggle.click();
        await expect.poll(() => mode(page)).toBe('3d');

        // The graph below still works while the map is in 3D.
        await plot(page).focus();
        await page.keyboard.press('End');
        await expect(readout(page)).toContainText('590 m');
        await expect(plot(page)).toHaveAttribute('aria-valuetext', /590 m/);
        expect(problems).toEqual([]);
    });

    test('with the terrain refused, 3D is said to be unavailable and the 2D map stays usable', async ({
        page,
        baseURL,
    }) => {
        // Every range of the terrain archive answers 404: the page must say why there is no 3D, in words, and not break.
        await page.route('**/tiles/terrain-*.pmtiles*', (route) => route.fulfill({ status: 404 }));
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await openTrip(page, 'meridian-line');

        await page.getByRole('button', { name: 'Visning: 3D' }).click();

        await expect(page.locator('[data-map="no-3d"]')).toContainText('3D er ikke tilgjengelig akkurat nå');
        await expect.poll(() => terrain(page)).toBe('unavailable');
        await expect.poll(() => mode(page)).toBe('2d');
        // The flat map still shows the route and answers the graph.
        await plot(page).focus();
        await page.keyboard.press('End');
        await expect.poll(() => cursor(page)).not.toBeNull();
        await expect(page.locator('[data-map="failed"]')).toHaveCount(0);
        // The refusal is the only error the browser reports (it logs each 404), and the page itself throws nothing.
        expect(problems.filter((problem) => !/Failed to load resource/.test(problem))).toEqual([]);
    });

    test('without WebGL, says the map cannot be shown and keeps the numbers and the graph', async ({ page }) => {
        await page.addInitScript(() => {
            const canvas = HTMLCanvasElement.prototype as any;
            const getContext = canvas.getContext;
            // A stand-in that refuses the contexts a map needs.
            canvas.getContext = function (type: string, ...rest: unknown[]) {
                return /webgl/.test(type) ? null : getContext.call(this, type, ...(rest as []));
            };
        });
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('meridian-line'));

        await expect(page.locator('[data-map="no-webgl"]')).toContainText('støtter ikke WebGL');
        // One line says it: no extra "no 3D" beside it.
        await expect(page.locator('[data-map="no-3d"]')).toHaveCount(0);
        await expect(totals(page, 'distance')).toHaveText('11,1 km');
        await plot(page).focus();
        await page.keyboard.press('End');
        await expect(plot(page)).toHaveAttribute('aria-valuetext', 'Høyde 590 m etter 11,1 km');
        await expect(readout(page)).toHaveText('11,1 km · 590 m');
    });
});

test.describe('the graph and the map are one cursor', () => {
    test('a point on the graph is marked on the map, at the same distance', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'meridian-line');
        const total = facts['meridian-line']!.facts.distanceM as number;

        await pointAt(page, 0.5);
        await expect.poll(async () => (await cursor(page))?.distance ?? 0).toBeGreaterThan(total * 0.47);
        const half = (await cursor(page))!;
        expect(half.distance).toBeLessThan(total * 0.53);

        // The marker is on the map: its source holds one point, where the viewer says the cursor is.
        const marker = await inViewer(
            page,
            (v) => v.getMap().getSource('kart3d-route-cursor').serialize().data.features,
        );
        expect(marker).toHaveLength(1);
        // (Degrees to 1e-6, about a tenth of a metre: the same place, not the same bits.)
        expect(marker[0].geometry.coordinates[0]).toBeCloseTo(half.position[0], 6);
        expect(marker[0].geometry.coordinates[1]).toBeCloseTo(half.position[1], 6);

        // The keyboard moves it too, and Home clears the distance to zero, not away.
        await plot(page).focus();
        await page.keyboard.press('End');
        await expect.poll(async () => (await cursor(page))?.distance).toBeCloseTo(total, -1);
        await page.keyboard.press('Home');
        await expect.poll(async () => (await cursor(page))?.distance).toBeCloseTo(0, 0);
    });

    test('moving the cursor does not move the camera', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'meridian-line');
        const view = () => inViewer(page, (v) => ({ c: v.getMap().getCenter().toArray(), z: v.getMap().getZoom() }));
        const before = await view();

        await pointAt(page, 0.2);
        await pointAt(page, 0.9);
        await expect.poll(async () => (await cursor(page))?.distance ?? 0).toBeGreaterThan(8000);

        const after = await view();
        // Where the camera looks, to a tenth of a metre, and the zoom to a thousandth: not moved, whatever the float noise.
        expect(after.c[0]).toBeCloseTo(before.c[0], 6);
        expect(after.c[1]).toBeCloseTo(before.c[1], 6);
        expect(after.z).toBeCloseTo(before.z, 3);
    });

    test('playback moves the cursor on the graph, and a pause leaves it where the marker stopped', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'meridian-line');
        const total = facts['meridian-line']!.facts.distanceM as number;
        // Fast, so a few seconds are enough: 8 times the base rate.
        await inViewer(page, (v) => v.setSpeed(8));

        await page.getByRole('button', { name: 'Spill av' }).click();
        await expect.poll(async () => Number(await plot(page).getAttribute('aria-valuenow'))).toBeGreaterThan(200);
        const first = Number(await plot(page).getAttribute('aria-valuenow'));
        await expect
            .poll(async () => Number(await plot(page).getAttribute('aria-valuenow')))
            .toBeGreaterThan(first + 100);

        await page.getByRole('button', { name: 'Pause' }).click();
        const stopped = (await flyover(page)).progress_m as number;
        // The graph says where the marker stopped, within 1 % of the trip. (Polled: the last frame is told to the
        // graph a moment after the pause, and the poll ends as soon as it has been.)
        await expect
            .poll(async () => Math.abs(Number(await plot(page).getAttribute('aria-valuenow')) - stopped))
            .toBeLessThan(total * 0.01);
        await expect(plot(page)).toHaveAttribute('aria-valuetext', /^Høyde \d+ m etter /);
        await expect(readout(page)).toContainText(/^\d.* · \d/);

        // A stop hides kart3d's marker while the graph keeps its cursor: the map's marker is put where that one is.
        const kept = Number(await plot(page).getAttribute('aria-valuenow'));
        await page.getByRole('button', { name: 'Stopp', exact: true }).click();
        await expect.poll(async () => Math.round((await cursor(page))?.distance ?? -1)).toBeCloseTo(kept, -1);
    });

    test('on an out-and-back, the same place on the way back is a later distance, and the map knows which pass', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'out-and-back');
        const { segments } = readSegments('out-and-back');
        const total = facts['out-and-back']!.facts.distanceM as number;

        // A quarter of the way out and a quarter of the way home are one place, three quarters of the distance apart.
        await pointAt(page, 0.25);
        await expect.poll(async () => (await cursor(page))?.distance ?? 0).toBeGreaterThan(total * 0.22);
        const out = (await cursor(page))!;
        await pointAt(page, 0.75);
        await expect.poll(async () => (await cursor(page))?.distance ?? 0).toBeGreaterThan(total * 0.72);
        const back = (await cursor(page))!;

        expect(back.distance - out.distance).toBeGreaterThan(total * 0.4);
        expect(
            metres({ lon: out.position[0], lat: out.position[1] }, { lon: back.position[0], lat: back.position[1] }),
        ).toBeLessThan(total * 0.02);
        // Each is where the file is at that distance.
        for (const hit of [out, back]) {
            const expected = placeAt(segments, hit.distance);
            expect(metres(expected, { lon: hit.position[0], lat: hit.position[1] })).toBeLessThan(total * 0.01);
        }

        // And the other way: the playhead on the way home puts the graph's cursor on the way home, not on the way out.
        await inViewer(page, (v, metresAlong) => v.seek(metresAlong), back.distance);
        await expect
            .poll(async () => Number(await plot(page).getAttribute('aria-valuenow')))
            .toBeGreaterThan(total * 0.7);
        expect(Number(await plot(page).getAttribute('aria-valuenow'))).toBeLessThan(total * 0.8);
    });

    test('at a break between segments the marker jumps across: no frame is drawn inside the gap', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'two-segments');
        const { segments } = readSegments('two-segments');
        const first = segments[0]!;
        const firstLength = first.slice(1).reduce((sum, p, i) => sum + metres(first[i]!, p), 0);
        // Every point the marker is drawn at must be on one of the segments' points: the gap itself is 2.5 km of nothing.
        const spacing = Math.max(...segments.flatMap((s) => s.slice(1).map((p, i) => metres(s[i]!, p))));
        await inViewer(page, (v) => {
            const frames: Array<[number, number]> = [];
            const cuts: number[] = [];
            (window as any).__frames = frames;
            (window as any).__cuts = cuts;
            v.on('frame', (f: { position: [number, number] } | null) => f && frames.push(f.position));
            v.on('cut', (c: { at_m: number }) => cuts.push(c.at_m));
            v.setSpeed(8);
        });
        // Start 100 m before the gap, so the crossing is a moment away.
        await inViewer(page, (v, at) => v.seek(at), firstLength - 100);

        await page.getByRole('button', { name: 'Spill av' }).click();
        await expect
            .poll(() => page.evaluate(() => (window as any).__cuts.length), { timeout: 30_000 })
            .toBeGreaterThan(0);

        const { frames, cuts } = await page.evaluate(() => ({
            frames: (window as any).__frames as Array<[number, number]>,
            cuts: (window as any).__cuts as number[],
        }));
        expect(cuts).toHaveLength(1);
        expect(cuts[0]).toBeCloseTo(firstLength, -1);
        expect(frames.length).toBeGreaterThan(3);
        const places = segments.flat();
        for (const [lon, lat] of frames) {
            const nearest = Math.min(...places.map((p) => metres(p, { lon, lat })));
            expect(nearest, `a frame at ${lon},${lat} lies in the gap`).toBeLessThan(spacing);
        }
    });

    test('after the visitor moves the map, the camera stays where they put it until «Følg»', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'meridian-line');
        await inViewer(page, (v) => v.setSpeed(2));
        await page.getByRole('button', { name: 'Spill av' }).click();
        await expect.poll(async () => (await flyover(page)).playing).toBe(true);

        // The visitor drags the map.
        const box = (await page.locator('[data-map="host"] canvas').first().boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + 120, box.y + box.height / 2 + 60, { steps: 6 });
        await page.mouse.up();
        await expect.poll(async () => (await flyover(page)).following).toBe(false);
        await expect(page.getByRole('button', { name: 'Følg' })).toBeVisible();

        // While the marker goes on, the camera does not come after it. (Wait out the drag's own glide first.)
        const center = () => inViewer(page, (v) => v.getMap().getCenter().toArray());
        // The drag glides a moment after the button is released; it is the visitor's own movement, so let it end.
        await expect.poll(() => inViewer(page, (v) => v.getMap().isMoving())).toBe(false);
        const parked = await center();
        const progress = (await flyover(page)).progress_m as number;
        await expect.poll(async () => (await flyover(page)).progress_m as number).toBeGreaterThan(progress + 50);
        const now = await center();
        expect(now[0]).toBeCloseTo(parked[0]!, 6);
        expect(now[1]).toBeCloseTo(parked[1]!, 6);

        await page.getByRole('button', { name: 'Følg' }).click();
        await expect.poll(async () => (await flyover(page)).following).toBe(true);
    });
});

// A map that takes every wheel turn and every finger is a trap on a page longer than the map: the one finger
// that scrolls the page on a phone would grab the map instead. kart3d's map is given MapLibre's cooperative
// gestures (`cooperateWithPage`): one finger and the plain wheel belong to the page.
test.describe('the page can be scrolled past the map', () => {
    const centre = (page: Page) => inViewer(page, (v) => v.getMap().getCenter().toArray());
    const zoom = (page: Page) => inViewer(page, (v) => v.getMap().getZoom());
    const scrolled = (page: Page) => page.evaluate(() => window.scrollY);
    /**
     * The middle of the part of the map that is on the screen, where a finger or a wheel would be. (Not the
     * map's own middle: with the new totals above it the map can reach below the fold of a short window.)
     */
    async function middleOfMap(page: Page) {
        const box = (await page.locator('[data-map="host"]').boundingBox())!;
        const top = Math.max(box.y, 0);
        const bottom = Math.min(box.y + box.height, page.viewportSize()!.height);
        return { x: box.x + box.width / 2, y: (top + bottom) / 2 };
    }

    test.describe('on a phone', () => {
        // A Pixel 7: 412 x 915 CSS pixels, touch, the mobile user agent.
        test.use({
            viewport: { width: 412, height: 915 },
            deviceScaleFactor: 2.625,
            isMobile: true,
            hasTouch: true,
            userAgent:
                'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
        });

        test('a one-finger swipe up over the map scrolls the page and leaves the map where it was', async ({
            page,
        }) => {
            await openPage(page);
            await openTrip(page, 'meridian-line');
            const where = await middleOfMap(page);
            // The trip view fills the screen on a phone (the map, the numbers and the graph are one screen), and what the
            // page has beyond it is the footer: a short stretch, which is all the swipe has to move.
            expect(
                await page.evaluate(() => document.documentElement.scrollHeight - innerHeight),
                'the page is no longer than the screen: there is nothing to scroll',
            ).toBeGreaterThan(60);
            const before = { centre: await centre(page), zoom: await zoom(page), scrolled: await scrolled(page) };

            // The page scrolls only if the map leaves the finger to it.
            await touchDrag(page, where, { y: -60 });

            await expect.poll(() => scrolled(page)).toBeGreaterThan(before.scrolled + 30);
            const after = { centre: await centre(page), zoom: await zoom(page) };
            expect(after.centre[0]).toBeCloseTo(before.centre[0]!, 6);
            expect(after.centre[1]).toBeCloseTo(before.centre[1]!, 6);
            expect(after.zoom).toBeCloseTo(before.zoom, 3);
        });

        test('has cooperative gestures on, with the hint in the page’s language', async ({ page }) => {
            await openPage(page);
            await openTrip(page, 'meridian-line');

            expect(await inViewer(page, (v) => v.getMap().cooperativeGestures.isEnabled())).toBe(true);
            await expect(page.locator('.maplibregl-mobile-message')).toHaveText('Bruk to fingre for å flytte kartet');
        });
    });

    test('a turn of the wheel over the map scrolls the page; with Ctrl (⌘ on a Mac) it zooms the map', async ({
        page,
    }) => {
        // Leave more than 50 px to scroll below the toolbar and the trip view’s 560 px minimum.
        await page.setViewportSize({ width: 1000, height: 540 });
        await openPage(page);
        await openTrip(page, 'meridian-line');
        const where = await middleOfMap(page);
        const before = { zoom: await zoom(page), scrolled: await scrolled(page) };
        expect(await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)).toBeGreaterThan(
            before.scrolled + 50,
        );
        await page.mouse.move(where.x, where.y);

        await page.mouse.wheel(0, 200);

        await expect.poll(() => scrolled(page)).toBeGreaterThan(before.scrolled + 50);
        expect(await zoom(page)).toBeCloseTo(before.zoom, 3);

        // With the key held, the same turn is the map's. (The map has moved on the screen, so aim again.)
        const key = await page.evaluate(() => (navigator.userAgent.includes('Mac') ? 'Meta' : 'Control'));
        const again = await middleOfMap(page);
        await page.mouse.move(again.x, again.y);
        await page.keyboard.down(key);
        await page.mouse.wheel(0, -300);
        await page.keyboard.up(key);

        await expect.poll(() => zoom(page)).toBeGreaterThan(before.zoom + 0.05);
    });
});

// The notes sit just above kart3d's play controls, whatever their height, and never over a control. Drawn under the
// controls they would reach nobody but a screen reader.
test.describe('the notes on the map', () => {
    const note = (page: Page, id: string) => page.locator(`[data-map="notes"] [data-map="${id}"]`);

    /** One line for each note that lies on a control, leaves the map, is drawn under something or takes a pointer. */
    const misplaced = (page: Page) =>
        page.locator('section.map').evaluate((map) => {
            const cell = map.getBoundingClientRect();
            const controls = [
                ...map.querySelectorAll(
                    '.kart3d-dock, .kart3d-rail, .kart3d-follow, .kart3d-credits, .maplibregl-ctrl-attrib, .drawing-dock, .point-dock:not([inert])',
                ),
            ].filter((control) => control.checkVisibility());
            return [...map.querySelectorAll<HTMLElement>('[data-map="notes"] p')].flatMap((note) => {
                const name = note.dataset.map;
                const box = note.getBoundingClientRect();
                const found = controls
                    .filter((control) => {
                        const other = control.getBoundingClientRect();
                        return (
                            box.left < other.right - 1 &&
                            other.left < box.right - 1 &&
                            box.top < other.bottom - 1 &&
                            other.top < box.bottom - 1
                        );
                    })
                    .map((control) => `${name} lies on ${control.classList[0]}`);
                if (box.top < cell.top || box.left < cell.left || box.bottom > cell.bottom || box.right > cell.right) {
                    found.push(`${name} leaves the map`);
                }
                if (getComputedStyle(note).pointerEvents !== 'none') found.push(`${name} takes a pointer`);
                // A note takes no pointer, so a hit test looks through it: it is let be hit while asked.
                note.style.pointerEvents = 'auto';
                const hidden = [
                    [0.03, 0.5],
                    [0.5, 0.15],
                    [0.5, 0.5],
                    [0.5, 0.85],
                    [0.97, 0.5],
                ].some(
                    ([x, y]) =>
                        !note.contains(document.elementFromPoint(box.left + box.width * x!, box.top + box.height * y!)),
                );
                note.style.pointerEvents = '';
                if (hidden) found.push(`${name} is drawn under something`);
                return found;
            });
        });

    /**
     * Measure from the highest visible row at the foot of the map. Editing replaces playback with the drawing tools.
     * A phone without either row has only the credits line or the edge of the map.
     */
    const aboveDock = (page: Page) =>
        page.locator('section.map').evaluate((map) => {
            const rows = [...map.querySelectorAll('.drawing-dock, .kart3d-dock, .kart3d-credits')]
                .filter((part) => part.checkVisibility())
                .map((part) => part.getBoundingClientRect().top);
            const top = Math.min(map.getBoundingClientRect().bottom, ...rows);
            return top - map.querySelector('[data-map="notes"]')!.getBoundingClientRect().bottom;
        });

    /** The notes are clear of everything and just above what is at the map's foot. */
    async function expectNotesClear(page: Page, at: string) {
        await expect.poll(() => misplaced(page), at).toEqual([]);
        await expect.poll(() => aboveDock(page), at).toBeGreaterThanOrEqual(0);
        expect(await aboveDock(page), at).toBeLessThanOrEqual(12);
    }

    for (const [width, height] of [
        [390, 844],
        [360, 800],
        // Over 640 px the credits are a line; to 919 px a map has no play controls under the notes.
        [660, 844],
        [844, 1000],
        [1280, 800],
    ] as const) {
        test(`sit at the foot of the map, above any play controls, at ${width} x ${height}: outside Norway, offline and editing`, async ({
            page,
            context,
        }) => {
            await page.setViewportSize({ width, height });
            await openPage(page);
            await openTrip(page, 'spain');
            await expect(note(page, 'low-detail')).toBeVisible();
            await expectNotesClear(page, 'outside Norway');

            await context.setOffline(true);
            await expect(note(page, 'offline')).toBeVisible();
            await expectNotesClear(page, 'outside Norway and offline');
            await page.locator('[data-edit="toggle"]').click();
            await expectNotesClear(page, 'editing outside Norway, offline');
            if (width < 400) {
                await page.locator('[data-edit="more"]').click();
                await expect(page.locator('.point-dock')).not.toHaveAttribute('inert');
                await expectNotesClear(page, 'both toolbars open, outside Norway and offline');
            }
            await context.setOffline(false);

            // A trip the fixtures have terrain for, so that 3D can be had.
            await openPage(page);
            await openTrip(page, 'meridian-line');
            await page.locator('[data-edit="toggle"]').click();
            await page.getByRole('button', { name: 'Visning: 3D' }).click();
            await expect.poll(() => terrain(page), { timeout: 30_000 }).toBe('ok');
            await expect(note(page, 'edit-2d-only')).toBeVisible();
            await expectNotesClear(page, 'editing in 3D');
            await context.setOffline(true);
            await expect(note(page, 'offline')).toBeVisible();
            await expectNotesClear(page, 'editing in 3D, offline');
        });
    }

    // The play controls would take much of a phone's editing map. They are hidden there, nothing plays there, and the play row
    // under the map (R49) is back when editing is done. Over 640 px the map has the credits as a line and no play controls.
    for (const width of [390, 660, 900]) {
        test(`an editing map ${width} px wide has no play controls, and nothing plays on it`, async ({ page }) => {
            await page.setViewportSize({ width, height: 844 });
            await openPage(page);
            await openTrip(page, 'meridian-line');
            const dock = page.locator('.kart3d-dock');
            const playing = () => inViewer(page, (v) => v.getFlyover().playing as boolean);
            await page.getByRole('button', { name: 'Spill av' }).click();
            await expect.poll(playing).toBe(true);

            await page.locator('[data-edit="toggle"]').click();

            await expect(dock).toBeHidden();
            await expect(page.getByTestId('trip-play-row')).toBeHidden();
            await expect(page.locator('.kart3d-credits')).toHaveCount(width > 640 ? 1 : 0);
            await expect.poll(playing).toBe(false);
            await page.locator('[data-map="host"] canvas').first().focus();
            await page.keyboard.press('k');
            await page.keyboard.press(' ');
            expect(await playing()).toBe(false);

            await page.locator('[data-mode="overview"]').click();
            await expect(page.getByTestId('trip-play-row')).toBeVisible();
            await page.locator('[data-map="host"] canvas').first().focus();
            await page.keyboard.press('k');
            await expect.poll(playing).toBe(true);
        });
    }

    // Safari before 26 and older Firefox have no CSS anchors: the rule is made unreadable, as it is to them.
    test('stay on the map and above any play controls in a browser without CSS anchors', async ({ page }) => {
        await page.route('**/build/assets/*.css', async (route) => {
            const response = await route.fetch();
            await route.fulfill({ response, body: (await response.text()).replaceAll('anchor(', 'no-anchor(') });
        });
        for (const width of [390, 1280]) {
            await page.setViewportSize({ width, height: 844 });
            await openPage(page);
            await openTrip(page, 'spain');
            await expect(note(page, 'low-detail')).toBeVisible();
            await expect.poll(() => misplaced(page), `${width} px`).toEqual([]);
            expect(await aboveDock(page), `${width} px`).toBeGreaterThanOrEqual(0);
        }
    });

    // On a wide screen: below 920 px «Følg» is in the row under the map (R49, trip-phone.spec.ts).
    test('make room for «Følg», which kart3d shows just above the play controls', async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 800 });
        await openPage(page);
        await openTrip(page, 'spain');
        await page.getByRole('button', { name: 'Spill av' }).click();
        const canvas = (await page.locator('[data-map="host"] canvas').first().boundingBox())!;
        await page.mouse.move(canvas.x + canvas.width / 2, canvas.y + 60);
        await page.mouse.down();
        await page.mouse.move(canvas.x + canvas.width / 2 + 60, canvas.y + 100, { steps: 5 });
        await page.mouse.up();
        await expect(page.locator('.kart3d-follow')).toBeVisible();

        await expect.poll(() => misplaced(page)).toEqual([]);
    });

    test('sit at the foot of the map where the terrain is refused and 3D cannot be had', async ({ page }) => {
        await page.route('**/tiles/terrain-*.pmtiles*', (route) => route.fulfill({ status: 404 }));
        await page.setViewportSize({ width: 390, height: 844 });
        await openPage(page);
        await openTrip(page, 'meridian-line');

        await page.getByRole('button', { name: 'Visning: 3D' }).click();

        await expect(note(page, 'no-3d')).toBeVisible();
        await expectNotesClear(page, 'no 3D');
    });

    // Without WebGL kart3d lays its own panel, which says so too, over the whole map: ours lies under that, as before.
    test('are clear of the play controls where there is no map (no WebGL)', async ({ page }) => {
        await page.addInitScript(() => {
            const canvas = HTMLCanvasElement.prototype as any;
            const getContext = canvas.getContext;
            canvas.getContext = function (type: string, ...rest: unknown[]) {
                return /webgl/.test(type) ? null : getContext.call(this, type, ...(rest as []));
            };
        });
        await page.setViewportSize({ width: 390, height: 844 });
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('meridian-line'));

        await expect(note(page, 'no-webgl')).toBeVisible({ timeout: 30_000 });
        await expect.poll(() => misplaced(page)).toEqual(['no-webgl is drawn under something']);
    });
});

test.describe('outside Norway', () => {
    test('says in the page’s language that the map has little detail there', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'spain');

        await expect(page.locator('[data-map="low-detail"]')).toContainText('Utenfor Norge');
        // The map is still there: the line is drawn, on the world at low detail.
        expect(await mode(page)).toBe('2d');
    });

    test('and in Spanish', async ({ page }) => {
        await openPage(page, '/es/rediger-kart');
        await page.getByLabel(ZONE_ES).setInputFiles(fixture('spain'));
        await mapReady(page);

        await expect(page.locator('[data-map="low-detail"]')).toContainText('Fuera de Noruega');
    });

    test('is not said of a trip in Norway, and goes when the next file is in Norway', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'spain');
        await expect(page.locator('[data-map="low-detail"]')).toBeVisible();

        await openTrip(page, 'meridian-line');

        await expect(page.locator('[data-map="low-detail"]')).toHaveCount(0);
    });
});

test('the map controls stay in one centred column opposite the editing tools', async ({ page }) => {
    // About 575 px of map. Both kart3d and the GPX layer picker used to split the column here.
    await page.setViewportSize({ width: 1280, height: 880 });
    await openPage(page);
    await openTrip(page, 'loop');
    await expect(page.getByTestId('gpx-layers')).toBeVisible();
    const rail = page.locator('.kart3d-rail');
    const overview = (await rail.boundingBox())!;
    expect(overview.width).toBe(56);

    await showEditing(page);
    const tools = page.locator('.point-dock');
    await expect(tools).toBeVisible();
    await expect(tools).not.toHaveAttribute('inert');
    const left = (await tools.boundingBox())!;
    const right = (await rail.boundingBox())!;
    const map = (await page.locator('[data-map="host"]').boundingBox())!;
    // The editor has "the whole route" among its own tools: the column is a button shorter, where it was and still one.
    expect(right).toMatchObject({ x: overview.x, width: overview.width, height: overview.height - 44 });
    expect(right.width).toBe(left.width);
    expect(map.x + map.width - right.x - right.width).toBeCloseTo(left.x - map.x);
    expect(right.y + right.height / 2).toBeCloseTo(left.y + left.height / 2);
    expect(Math.abs(right.y + right.height / 2 - map.y - map.height / 2)).toBeLessThanOrEqual(10);
    for (const property of ['background-color', 'border', 'border-radius', 'box-shadow', 'padding']) {
        await expect(rail).toHaveCSS(
            property,
            await tools.evaluate((el, key) => getComputedStyle(el).getPropertyValue(key), property),
        );
    }
});

test('both sets of tools clear the drawing dock and the full credits as a desktop map narrows', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openPage(page);
    await openTrip(page, 'loop');
    await showEditing(page);
    await expect(page.locator('.point-dock')).toBeVisible();
    for (const [width, height] of [
        [1024, 600],
        [740, 360],
        [360, 640],
        [320, 568],
    ] as const) {
        await page.setViewportSize({ width, height });
        const left = (await page.locator('.point-dock').boundingBox())!;
        const right = (await page.locator('.kart3d-rail').boundingBox())!;
        const dock = (await page.locator('.drawing-dock').boundingBox())!;
        const credits = (await page.locator('.kart3d-credits').boundingBox())!;
        expect(left.x + left.width).toBeLessThanOrEqual(right.x);
        expect(Math.max(left.y + left.height, right.y + right.height)).toBeLessThanOrEqual(dock.y);
        expect(dock.y + dock.height).toBeLessThanOrEqual(credits.y);
    }
});

test.describe('"Show my position"', () => {
    const button = (page: Page) => page.getByRole('button', { name: 'Vis posisjonen min' });
    const zoom = (page: Page) => inViewer(page, (v) => v.getMap().getZoom()) as Promise<number>;

    test('goes to the visitor, marks the place and is one of the map’s 44 px buttons', async ({
        page,
        context,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        const { box } = readSegments('jotunheimen');
        const here = { lon: box.west, lat: box.south };
        await context.grantPermissions(['geolocation']);
        await context.setGeolocation({ latitude: here.lat, longitude: here.lon });
        await openPage(page);
        await openTrip(page, 'jotunheimen');
        // Opening a trip asks for no position and marks none.
        await expect(page.locator('[data-map="position"]')).toHaveCount(0);

        const target = (await button(page).boundingBox())!;
        expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);
        await button(page).click();

        await expect(page.getByRole('img', { name: 'Min posisjon' })).toBeVisible();
        await expect.poll(() => zoom(page)).toBeCloseTo(15, 1);
        const centre = await inViewer(page, (v) => v.getMap().getCenter());
        expect([centre.lng, centre.lat]).toEqual([expect.closeTo(here.lon, 4), expect.closeTo(here.lat, 4)]);
        expect(problems).toEqual([]);
    });

    for (const [width, height] of [
        [1440, 900],
        [1024, 600],
        [390, 844],
    ] as const) {
        test(`has room in the map's column of buttons at ${width} x ${height}, and says when there is no position`, async ({
            page,
        }) => {
            await page.setViewportSize({ width, height });
            await openPage(page);
            await openTrip(page, 'loop');

            // Every button of the column is inside the map and none lies on another, or on the play controls.
            const faults = await page.locator('[data-map="host"]').evaluate((host) => {
                const map = host.getBoundingClientRect();
                const parts = [...host.querySelectorAll('.kart3d-rail button, .kart3d-dock')]
                    .filter((part) => part.checkVisibility())
                    .map((part) => ({ name: part.className, box: part.getBoundingClientRect() }));
                return parts.flatMap(({ name, box }, i) => [
                    ...(box.top < map.top || box.bottom > map.bottom || box.left < map.left || box.right > map.right
                        ? [`${name} is outside`]
                        : []),
                    ...(box.width < 44 || box.height < 44 ? [`${name} is too small`] : []),
                    ...parts
                        .slice(i + 1)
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
            expect(faults).toEqual([]);

            // No permission in this browser: the map stays, and the page says why.
            const before = await zoom(page);
            await button(page).click();
            await expect(page.locator('[data-map="no-position"]')).toContainText('Fant ikke posisjonen din.');
            expect(await zoom(page)).toBe(before);
        });
    }
});

test.describe('contour lines', () => {
    test('are drawn from the terrain tiles where the zoom is close enough', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'jotunheimen');

        // The fixture holds terrain only around the example trip, so look at the middle of it, close.
        const { segments } = readSegments('jotunheimen');
        const middle = segments[0]![Math.floor(segments[0]!.length / 2)]!;
        await inViewer(page, (v, at) => v.getMap().jumpTo({ center: [at.lon, at.lat], zoom: 12.5 }), middle);

        await expect
            .poll(
                () =>
                    inViewer(
                        page,
                        (v) => v.getMap().queryRenderedFeatures({ layers: ['contour-minor', 'contour-major'] }).length,
                    ),
                { timeout: 30_000 },
            )
            .toBeGreaterThan(0);
    });

    // Every contour tile reads the terrain around it: at z11.5 all of the fixture's reach past what it holds.
    test('are drawn where the terrain has no tile next to the one they are made from', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await openTrip(page, 'jotunheimen');
        const { segments } = readSegments('jotunheimen');
        const middle = segments[0]![Math.floor(segments[0]!.length / 2)]!;

        await inViewer(page, (v, at) => v.getMap().jumpTo({ center: [at.lon, at.lat], zoom: 11.5 }), middle);
        await mapSettled(page);

        await expect
            .poll(
                () =>
                    inViewer(
                        page,
                        (v) => v.getMap().queryRenderedFeatures({ layers: ['contour-minor', 'contour-major'] }).length,
                    ),
                { timeout: 30_000 },
            )
            .toBeGreaterThan(0);
        // A tile that is not there is not a fault: nothing is written to the console for it.
        expect(problems).toEqual([]);
    });

    test('are drawn on the map of a second file too, opened after the first map has finished loading', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await openTrip(page, 'jotunheimen');
        // The first map has its contours and is at rest. Replacing it now takes MapLibre's workers away with it (the last
        // map was removed), and the second map's workers are new ones, which had no contour script and no terrain address.
        await mapSettled(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('jotunheimen'));
        await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown');
        await mapReady(page);
        const { segments } = readSegments('jotunheimen');
        const middle = segments[0]![Math.floor(segments[0]!.length / 2)]!;
        await inViewer(page, (v, at) => v.getMap().jumpTo({ center: [at.lon, at.lat], zoom: 12.5 }), middle);
        await mapSettled(page);

        await expect
            .poll(
                () =>
                    inViewer(
                        page,
                        (v) => v.getMap().queryRenderedFeatures({ layers: ['contour-minor', 'contour-major'] }).length,
                    ),
                { timeout: 30_000 },
            )
            .toBeGreaterThan(0);
        // The workers refuse a contour tile they cannot read ("URL scheme dem-contour is not supported", logged as a
        // console error); a real failure of the page still shows here, as it does in every other test.
        expect(problems).toEqual([]);
    });

    // A browser short of memory ends a hidden page's workers without a word (iOS), and MapLibre makes new ones when the
    // page is shown again. They know nothing of where the terrain is until they are told again.
    test('come back when the browser has ended MapLibre’s workers and new ones are made', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await page.addInitScript(() => {
            const made: Worker[] = [];
            const Native = window.Worker;
            window.Worker = class extends Native {
                constructor(url: string | URL, options?: WorkerOptions) {
                    super(url, options);
                    if (String(url).includes('maplibre')) made.push(this);
                }
            };
            Object.assign(window, { mapWorkers: made });
        });
        const workers = () => page.evaluate(() => (window as unknown as { mapWorkers: Worker[] }).mapWorkers.length);
        // The lines 50 m apart from the others, which only the tiles of this view's own zoom have: where those are missing
        // the map shows a lower zoom's lines, 100 m apart.
        const contours = () =>
            inViewer(
                page,
                (v): number =>
                    v
                        .getMap()
                        .queryRenderedFeatures({ layers: ['contour-minor'] })
                        .filter((line: { properties: { ele: number } }) => line.properties.ele % 100 !== 0).length,
            );
        await openPage(page);
        await openTrip(page, 'jotunheimen');
        const { segments } = readSegments('jotunheimen');
        const middle = segments[0]![Math.floor(segments[0]!.length / 2)]!;
        await inViewer(page, (v, at) => v.getMap().jumpTo({ center: [at.lon, at.lat], zoom: 12.5 }), middle);
        await expect.poll(contours, { timeout: 30_000 }).toBeGreaterThan(0);
        await mapSettled(page);
        const before = await workers();
        // MapLibre builds the style anew on the new workers, and tells of it as of a graphics context that came back.
        await inViewer(page, (v) => {
            v.getMap().once('webglcontextrestored', () => Object.assign(window, { rebuilt: true }));
        });

        await page.evaluate(() => {
            for (const worker of (window as unknown as { mapWorkers: Worker[] }).mapWorkers) worker.terminate();
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await expect.poll(() => page.evaluate(() => 'rebuilt' in window), { timeout: 30_000 }).toBe(true);
        expect(await workers()).toBeGreaterThan(before);
        await mapSettled(page);

        // In the same view: the lines whose tiles the new workers were asked for before they knew the terrain.
        await expect.poll(contours, { timeout: 30_000 }).toBeGreaterThan(0);
        // Those first requests are refused, which the browser writes to the console; nothing else goes wrong.
        expect(problems.filter((problem) => !problem.includes('dem-contour'))).toEqual([]);
    });
});

test.describe('what the map asks for', () => {
    test('is a file of ours each time: the style, the map’s code, glyphs, sprites and ranges of two archives', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        const requests = logRequests(page);

        await openTrip(page, 'jotunheimen');
        await page.getByRole('button', { name: 'Visning: 3D' }).click();
        await expect.poll(() => terrain(page), { timeout: 30_000 }).toBe('ok');
        await page.waitForLoadState('networkidle');

        // Only the core and the map's own files are fetched for a local fixture.
        expect(besidesMap(requests.entries).filter((entry) => !isCoreRequest(entry))).toEqual([]);
        expect(requests.entries.filter(isCoreRequest)).toHaveLength(1);
        const map = requests.entries.filter(isMapRequest);
        expect(map.every(({ method, body }) => method === 'GET' && body === null)).toBe(true);
        const kinds = new Set(map.map(({ path }) => path.split('?')[0]!.split('/').slice(1, 3).join('/')));
        for (const kind of ['map/outdoor.json', 'tiles/basemap-2026-12.pmtiles', 'tiles/terrain-2026-12.pmtiles']) {
            expect(kinds, `no request for ${kind}`).toContain(kind);
        }
        // Only the page's own origin: watchForProblems records any other host (a data: URL is the placeholder
        // basemap's own tile, which is no request, and is not counted).
        expect(problems).toEqual([]);
    });

    test('and another host asked from a worker is seen, since the map’s code asks from workers', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        // `.invalid` never resolves (RFC 2606): even if the stub missed it, no real host would be asked.
        const probe = 'https://worker-probe.invalid/probe';
        await page.route(probe, (route) =>
            route.fulfill({ body: 'stub', headers: { 'access-control-allow-origin': '*' } }),
        );
        await openPage(page);

        const answer = await page.evaluate(
            (url) =>
                new Promise<string>((resolve) => {
                    const code = `fetch(${JSON.stringify(url)}).then((r) => r.text(), String).then(postMessage)`;
                    const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
                    worker.onmessage = (event) => {
                        worker.terminate();
                        resolve(event.data as string);
                    };
                }),
            probe,
        );

        expect(answer).toBe('stub');
        await expect.poll(() => problems).toEqual([`other host: ${probe}`]);
    });
});
