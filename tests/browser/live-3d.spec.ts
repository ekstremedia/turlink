// `/kart` in 3D, in the BUILT app and a real browser: the live map is kart3d's map viewer, so the 3D button gives it
// real terrain. Plain MapLibre without a terrain only slants the flat tiles.
//
//   * the map starts flat: no terrain, no tilt;
//   * the page's own 3D button (`map-3d`) turns the terrain on and tilts the map, from the terrain archive's own tiles,
//     with the style's hillshade out of the way (kart3d draws its own) and the walk's layers still on the map;
//   * the 2D button takes both away;
//   * the Satellite layer and back keep the terrain on (a new style would wipe it).
//
// It never reaches an outside host: the shared stub answers Esri's tiles and refuses every other origin, and the spec fails on any
// request, console error or page error of its own.
import { expect, test, type Page } from '@playwright/test';
import { withoutForecast } from './outings-support';
import { emptyCatalogue, liveMapReady, stubImagery, watchForProblems } from './support';

test.beforeEach(({ context }) => withoutForecast(context));
test.beforeEach(({ page }) => emptyCatalogue(page));

// Software WebGL on a CI machine is slow; a map needs room.
test.setTimeout(90_000);

/** What the live map (`LIVE_KEY` in `resources/js/map/live-map.ts`) is, read in the page: the terrain, the tilt, the hillshade. */
const view = (page: Page) =>
    page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any> | null;
        const map = host?.[Symbol.for('turlink.live-map')]?.map;
        const terrain = map.getTerrain() as { source: string } | null;
        return {
            terrain: terrain ? { source: terrain.source, kind: map.getSource(terrain.source)?.type as string } : null,
            pitch: map.getPitch() as number,
            hillshade: map.getLayoutProperty('hillshade', 'visibility') as string | undefined,
            layers: map.getStyle().layers.map((layer: { id: string }) => layer.id) as string[],
        };
    });

/** The page's 3D button: `aria-pressed` and `data-state` `on` when the map is in 3D. kart3d's own controls are off. */
const modeButton = (page: Page) => page.getByTestId('map-3d');

test('a manual switch dissolves the last painted map without blocking gestures or keeping another canvas', async ({
    page,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    const problems = watchForProblems(page, baseURL!);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/kart');
    await liveMapReady(page);
    // The flat style starts drawing its hillshade after the first idle event.
    await expect.poll(async () => (await view(page)).hillshade, { timeout: 30_000 }).toBe('visible');

    const frame = '.maplibregl-canvas + canvas[aria-hidden="true"]';
    // Inspect the same task as the press, even on a machine slower than the dissolve.
    const press = () =>
        modeButton(page).evaluate((button, selector) => {
            (button as HTMLElement).click();
            const cover = document.querySelector<HTMLCanvasElement>(selector);
            if (!cover) return null;
            const pixel = cover.getContext('2d')!.getImageData(cover.width / 2, cover.height / 2, 1, 1).data;
            return {
                events: getComputedStyle(cover).pointerEvents,
                opaque: pixel[3] === 255,
                painted: pixel[0]! + pixel[1]! + pixel[2]! > 0,
            };
        }, frame);
    expect(await press()).toEqual({ events: 'none', opaque: true, painted: true });
    await expect(page.locator(frame)).toHaveCount(0);
    await expect.poll(async () => (await view(page)).pitch).toBeGreaterThan(0);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await press()).toBeNull();
    await expect(modeButton(page)).toHaveAttribute('data-state', 'off');
    expect(foreign).toEqual([]);
    expect(problems).toEqual([]);
});

test('starts flat, gets real terrain and a tilt from the 3D button, and is flat again from 2D', async ({
    page,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    const problems = watchForProblems(page, baseURL!);
    await page.goto('/kart');
    await liveMapReady(page);

    // Flat to begin with: nothing to fetch before the first picture, and a pitch of 0.
    const flat = await view(page);
    expect(flat.terrain, 'a map in 2D has no terrain').toBeNull();
    expect(flat.pitch).toBe(0);
    await expect(modeButton(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(modeButton(page)).toHaveAttribute('data-state', 'off');
    // One set of controls and one credits control, ours: kart3d's rail and credits line are off.
    await expect(page.locator('.kart3d-rail')).toHaveCount(0);
    await expect(page.locator('.kart3d-credits')).toHaveCount(0);
    await expect(page.getByTestId('map-credits')).toHaveCount(1);

    await modeButton(page).click();
    await expect(modeButton(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(modeButton(page)).toHaveAttribute('data-state', 'on');
    // The terrain is a raster-dem source of the map (and not only the hillshade's), and the camera is tilted: kart3d eases it there.
    await expect
        .poll(async () => (await view(page)).terrain?.kind, { message: 'the terrain was not set' })
        .toBe('raster-dem');
    await expect.poll(async () => (await view(page)).pitch, { message: 'the map did not tilt' }).toBeGreaterThan(0);
    const tilted = await view(page);
    // kart3d draws its own hillshade in 3D: the style's would be a second shade on the same slopes.
    expect(tilted.hillshade).toBe('none');
    // What the page draws is still on the map, over the terrain.
    expect(tilted.layers).toEqual(expect.arrayContaining(['record-line', 'my-tracks', 'heat-cells', 'position-ring']));

    await modeButton(page).click();
    await expect.poll(async () => (await view(page)).terrain, { message: 'the terrain was not taken away' }).toBeNull();
    await expect.poll(async () => (await view(page)).pitch, { message: 'the map did not level' }).toBe(0);
    expect((await view(page)).hillshade).toBe('visible');
    await expect(modeButton(page)).toHaveAttribute('data-state', 'off');
    await expect(page.getByTestId('map-credits')).toHaveCount(1);

    expect(foreign).toEqual([]);
    expect(problems).toEqual([]);
});

test(
    'keeps its terrain and its tilt through Satellite and back to Outdoor',
    { tag: '@slow-3d' },
    async ({ page, baseURL }) => {
        const { foreign } = await stubImagery(page, baseURL!);
        await page.goto('/kart');
        await liveMapReady(page);
        await modeButton(page).click();
        await expect.poll(async () => (await view(page)).pitch).toBeGreaterThan(0);

        const choose = async (layer: 'outdoor' | 'satellite') => {
            await page.getByTestId('map-layers').click();
            await page.getByTestId(`map-layer-${layer}`).click();
            await expect(page.getByTestId(`map-layer-${layer}`)).toHaveAttribute('data-state', 'on');
            await page.keyboard.press('Escape');
        };

        await choose('satellite');
        await expect.poll(async () => (await view(page)).layers).toContain('imagery');
        let now = await view(page);
        expect(now.terrain?.kind, 'Satellite keeps kart3d’s terrain (a new style would wipe it)').toBe('raster-dem');
        expect(now.pitch).toBeGreaterThan(0);
        expect(now.layers).toContain('record-line');

        await choose('outdoor');
        await expect.poll(async () => (await view(page)).layers).not.toContain('imagery');
        now = await view(page);
        expect(now.terrain?.kind).toBe('raster-dem');
        expect(now.pitch).toBeGreaterThan(0);
        expect(now.layers).toContain('landcover');
        expect(foreign).toEqual([]);
    },
);

test('in 3D the view the page judges against the hidden zones is the whole tilted footprint, and fit and the middle keep the tilt', async ({
    page,
    baseURL,
}) => {
    await stubImagery(page, baseURL!);
    await page.goto('/kart');
    await liveMapReady(page);

    /** The map's bounds, its centre, the centre of the screen as a place, the pitch and `centreOfMap`, read in the page. */
    const geometry = () =>
        page.evaluate(() => {
            const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
            const live = host[Symbol.for('turlink.live-map')];
            const map = live.map;
            const bounds = map.getBounds();
            const middle = map.unproject([map.getContainer().clientWidth / 2, map.getContainer().clientHeight / 2]);
            return {
                height: bounds.getNorth() - bounds.getSouth(),
                width: bounds.getEast() - bounds.getWest(),
                south: bounds.getSouth() as number,
                north: bounds.getNorth() as number,
                centre: map.getCenter() as { lng: number; lat: number },
                middle: middle as { lng: number; lat: number },
                asked: live.centreOfMap() as { lat: number; lon: number },
                pitch: map.getPitch() as number,
                atRest: !map.isMoving() && (map.loaded() as boolean),
            };
        });

    const flat = await geometry();
    await modeButton(page).click();
    // The tilt is eased, and MapLibre raises the camera's target to the ground only as the ease goes: on the way the screen's
    // middle is up to a kilometre or so from the map's centre. Judge the view the camera comes to rest in. The terrain and its
    // contours are drawn in software here: 3 to 7 seconds with three browsers at work.
    await expect
        .poll(
            async () => {
                const now = await geometry();
                return now.pitch > 0 && now.atRest;
            },
            { timeout: 20_000 },
        )
        .toBe(true);
    const tilted = await geometry();
    // The footprint of a tilted view is larger than the flat one: the box that is judged is never smaller than what is on screen.
    expect(tilted.height).toBeGreaterThan(flat.height);
    // The middle of the screen is the map's centre and `centreOfMap` (where a zone is put) says so.
    expect(tilted.middle.lat).toBeCloseTo(tilted.centre.lat, 3);
    expect(tilted.middle.lng).toBeCloseTo(tilted.centre.lng, 3);
    expect(tilted.asked).toEqual({ lat: tilted.centre.lat, lon: tilted.centre.lng });

    // Fit with nothing drawn goes back to the start view and leaves the tilt alone.
    await page.evaluate(() => {
        const host = document.querySelector('[data-map="host"]') as unknown as Record<symbol, any>;
        host[Symbol.for('turlink.live-map')].fit();
    });
    await expect.poll(async () => (await geometry()).pitch).toBeGreaterThan(0);
    await expect(modeButton(page)).toHaveAttribute('aria-pressed', 'true');
});

test('a terrain that does not come is kart3d’s status line, in the page’s language and clear of the panes, and not "the map could not be loaded"', async ({
    page,
    baseURL,
}) => {
    await stubImagery(page, baseURL!);
    await page.route('**/tiles/terrain-*.pmtiles*', (route) => route.fulfill({ status: 404 }));
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/kart');
    await liveMapReady(page);

    await modeButton(page).click();
    const pill = page.locator('.kart3d-status');
    await expect(pill).toBeVisible();
    await expect(pill).toContainText('Terrenget er utilgjengelig');
    // 3D falls back to flat, and the button says so.
    await expect(modeButton(page)).toHaveAttribute('aria-pressed', 'false');
    // Nothing of ours covers it: not the navbar, the tools or the bar.
    const pillBox = (await pill.boundingBox())!;
    for (const id of ['map-header', 'map-tools', 'map-dock']) {
        const other = (await page.getByTestId(id).boundingBox())!;
        const apart =
            pillBox.y + pillBox.height <= other.y ||
            other.y + other.height <= pillBox.y ||
            pillBox.x + pillBox.width <= other.x ||
            other.x + other.width <= pillBox.x;
        expect(apart, `${id} lies over the status line`).toBe(true);
    }
    // The page's own note is for the map's tiles, not for kart3d's terrain.
    await page.waitForTimeout(2000);
    await expect(page.getByTestId('map-tiles-note')).toHaveCount(0);
});
