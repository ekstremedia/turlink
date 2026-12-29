// The satellite style in a real browser: Esri's imagery with only tracks and labels on top.
//
// The imagery host is the one foreign host the site names, and a test must never reach it: every request to it is
// answered here with a stub tile, and a request to any other origin is refused and fails the test. The style under test
// is the committed file, fetched from the real server as the map page fetches it. In the first test the map is a second
// plain MapLibre map made from the class the trip view already loaded, so the same worker, the same PMTiles protocol and
// the same tile fixtures draw it as draw the outdoor style.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { STUB, inViewer, liveMapReady, logRequests, mapReady, mapSettled, openPage, stubImagery } from './support';
import { steadyGeolocation } from './geolocation';

// Software WebGL on a CI machine is slow; a map needs room.
test.setTimeout(90_000);

/** The tile that holds a place at a zoom, as Web Mercator numbers it: `x` from the west, `y` from the north. */
function tileOf(lon: number, lat: number, zoom: number) {
    const n = 2 ** zoom;
    const rad = (lat * Math.PI) / 180;
    return {
        x: Math.floor(((lon + 180) / 360) * n),
        y: Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n),
    };
}

test('draws Esri’s imagery from a stub, row before column, without the red path overlay', async ({ page, baseURL }) => {
    const problems: string[] = [];
    page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`));
    page.on('console', (message) => message.type() === 'error' && problems.push(`console: ${message.text()}`));
    const { imagery, foreign } = await stubImagery(page, baseURL!);
    const requests = logRequests(page);

    // The outdoor map first: choosing it asks Esri for nothing.
    await openPage(page);
    await page.getByRole('button', { name: 'Prøv eksempelturen' }).click();
    await mapReady(page);
    await mapSettled(page);
    expect(imagery, 'the outdoor map asked for imagery').toEqual([]);
    const styleFetches = () => requests.entries.filter(({ path }) => path === '/map/satellite.json').length;
    expect(styleFetches(), 'the outdoor map fetched the satellite style').toBe(0);

    // Gjendesheim has labels and paths in the fixture, so the pixels can distinguish the two.
    const centre = { lon: 8.8126, lat: 61.4943 };
    const zoom = 15;

    // The satellite style as the server sends it, with our own addresses made absolute as the map page will.
    const drawn = await inViewer(
        page,
        async (viewer, view) => {
            const origin = location.origin;
            const response = await fetch('/map/satellite.json');
            const style = await response.json();
            style.sources.basemap.url = style.sources.basemap.url.replace('pmtiles://', `pmtiles://${origin}`);
            style.sprite = origin + style.sprite;
            style.glyphs = origin + style.glyphs;

            const host = Object.assign(document.createElement('div'), { id: 'satellite-test' });
            Object.assign(host.style, { position: 'fixed', inset: '0 auto auto 0', width: '800px', height: '600px' });
            document.body.append(host);
            const MapClass = viewer.getMap().constructor;
            const map = new MapClass({
                container: host,
                style,
                center: [view.lon, view.lat],
                zoom: view.zoom,
                fadeDuration: 0,
                interactive: false,
                canvasContextAttributes: { preserveDrawingBuffer: true },
            });
            (window as unknown as Record<string, unknown>).satelliteMap = map;
            await new Promise((resolve) => map.once('idle', resolve));

            // Check the pixels of the imagery and labels. Red pixels can also be part of a hut icon,
            // so check the path features themselves against the source tiles.
            const canvas = map.getCanvas();
            const copy = Object.assign(document.createElement('canvas'), {
                width: canvas.width,
                height: canvas.height,
            });
            const context = copy.getContext('2d')!;
            context.drawImage(canvas, 0, 0);
            const { data } = context.getImageData(0, 0, copy.width, copy.height);
            let photograph = 0;
            let label = 0;
            for (let i = 0; i < data.length; i += 4) {
                const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
                if (
                    Math.abs(r - view.stub[0]) < 4 &&
                    Math.abs(g - view.stub[1]) < 4 &&
                    Math.abs(b - view.stub[2]) < 4
                ) {
                    photograph++;
                } else if (r > 235 && g > 235 && b > 235) {
                    label++;
                }
            }
            return {
                pixels: data.length / 4,
                photograph,
                pathsInTiles: map.querySourceFeatures('basemap', {
                    sourceLayer: 'transportation',
                    filter: ['==', ['get', 'class'], 'path'],
                }).length,
                pathsOnMap: map.queryRenderedFeatures({ filter: ['==', ['get', 'class'], 'path'] }).length,
                label,
                outdoor: viewer
                    .getMap()
                    .getStyle()
                    .layers.map((layer: { id: string }) => layer.id),
                order: map.getStyle().layers.map((layer: { id: string }) => layer.id),
                credit: host.querySelector('.maplibregl-ctrl-attrib')?.textContent ?? '',
            };
        },
        { ...centre, zoom, stub: [...STUB] },
    );

    // The imagery came from the stub, row before column: the tile that holds the middle of the view is asked for
    // as z/y/x, and no request has the two the other way round. MapLibre counts zoom in 512 px tiles, so its zoom 15 is
    // level 16 of a 256 px source: the level asked for is what says the source is 256 px.
    const level = zoom + 1;
    const want = tileOf(centre.lon, centre.lat, level);
    expect(imagery.length).toBeGreaterThan(0);
    expect(imagery.map(({ path }) => path)).toContain(
        `/ArcGIS/rest/services/World_Imagery/MapServer/tile/${level}/${want.y}/${want.x}`,
    );
    expect(imagery.filter(({ z, first, second }) => z === level && first === want.x && second === want.y)).toEqual([]);

    // Labels stay over the photographs, with no path layer on either map.
    expect(drawn.photograph).toBeGreaterThan(drawn.pixels * 0.5);
    expect(drawn.label).toBeGreaterThan(20);
    expect(drawn.pathsInTiles).toBeGreaterThan(0);
    expect(drawn.pathsOnMap).toBe(0);
    for (const layers of [drawn.outdoor, drawn.order]) {
        expect(layers).toContain('track');
        for (const id of ['trail', 'trail-casing', 'steps']) expect(layers).not.toContain(id);
    }
    expect(drawn.order.indexOf('imagery')).toBeLessThan(drawn.order.indexOf('track'));
    expect(drawn.credit).toContain(
        'Tiles © Esri · Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community',
    );
    expect(drawn.credit).toContain('OpenStreetMap contributors');

    // Nothing else left the origin: the stub answered Esri, and no other host was named.
    await page.evaluate(() => (window as unknown as { satelliteMap: { remove(): void } }).satelliteMap.remove());
    expect(foreign).toEqual([]);
    expect(styleFetches(), 'the satellite style was fetched once, when it was chosen').toBe(1);
    expect(problems).toEqual([]);
});

/** Chooses a base layer from the layers menu, and closes the menu. */
async function chooseLayer(page: Page, layer: 'outdoor' | 'satellite') {
    await page.getByTestId('map-layers').click();
    await page.getByTestId(`map-layer-${layer}`).click();
    await expect(page.getByTestId(`map-layer-${layer}`)).toHaveAttribute('data-state', 'on');
    await page.keyboard.press('Escape');
}

test('saved and shared layers stay on Outdoor until this browser permits the provider', async ({ page, baseURL }) => {
    const { imagery, foreign } = await stubImagery(page, baseURL!, false);
    const requests = logRequests(page);
    const styles = () => requests.entries.filter(({ path }) => path === '/map/satellite.json');
    await page.addInitScript(() => {
        if (!localStorage.getItem('turlink-record'))
            localStorage.setItem('turlink-record', JSON.stringify({ layer: 'satellite', creditsRead: true }));
    });
    await page.goto('/map#14/61.5/8.8&satellite');
    await liveMapReady(page);
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layer-outdoor')).toHaveAttribute('data-state', 'on');
    await page.getByTestId('map-layer-satellite').click();
    await expect(page.getByTestId('map-satellite-notice')).toContainText('Esri');
    const details = page.getByTestId('map-satellite-notice').getByRole('link');
    await expect(details).toHaveAttribute('href', '/privacy#satellite');
    const opened = page.waitForEvent('popup');
    await details.click();
    const privacy = await opened;
    await expect(privacy).toHaveURL('/privacy#satellite');
    await expect(privacy.locator('#satellite')).toBeInViewport();
    expect(await privacy.evaluate(() => window.opener === null && document.referrer === '')).toBe(true);
    await privacy.close();
    await expect(page.getByTestId('map-satellite-notice')).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('turlink-esri-v1'))).toBeNull();
    await page.getByTestId('map-satellite-cancel').click();
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layer-outdoor')).toHaveAttribute('data-state', 'on');
    expect(styles()).toHaveLength(0);
    expect(imagery).toHaveLength(0);
    await page.getByTestId('map-layer-satellite').click();
    await page.getByTestId('map-satellite-allow').click();
    await expect.poll(() => imagery.length).toBeGreaterThan(0);
    await page.reload();
    await liveMapReady(page);
    await page.getByTestId('map-layers').click();
    await expect(page.getByTestId('map-layer-satellite')).toHaveAttribute('data-state', 'on');
    await page.getByTestId('map-layer-outdoor').click();
    await expect(page.getByTestId('map-layer-outdoor')).toHaveAttribute('data-state', 'on');
    const count = styles().length;
    await page.evaluate(() => {
        location.hash = '#13/61.5/8.8&satellite';
    });
    await expect(page.getByTestId('map-layer-outdoor')).toHaveAttribute('data-state', 'on');
    expect(styles()).toHaveLength(count);
    expect(foreign).toEqual([]);
});

test('the map screen’s credits stand open for Satellite until OK, and are a button that opens them again', async ({
    page,
    baseURL,
}) => {
    const { foreign } = await stubImagery(page, baseURL!);
    await page.goto('/map');
    await liveMapReady(page);
    const [box, ok, button] = ['box', 'ok', 'button'].map((part) => page.getByTestId(`map-credits-${part}`)) as [
        Locator,
        Locator,
        Locator,
    ];
    const choose = (layer: 'outdoor' | 'satellite') => chooseLayer(page, layer);

    // Outdoor: the credits in short, which are the button.
    await expect(button).toBeVisible();
    await expect(box).toBeHidden();
    await expect(button).toContainText('© OpenStreetMap');
    await expect(button).not.toContainText('Esri');

    // Satellite: Esri's credit is on the map with its photographs, and a drag of the map leaves it there.
    await choose('satellite');
    await expect(box).toContainText('Esri');
    await expect(box).toContainText('OpenStreetMap contributors');
    const size = page.viewportSize()!;
    await page.mouse.move(size.width / 2, size.height / 2);
    await page.mouse.down();
    await page.mouse.move(size.width / 2 + 80, size.height / 2 + 40, { steps: 6 });
    await page.mouse.up();
    await expect(box).toBeVisible();

    // OK is remembered: the button from now on, which names Esri, also after a reload.
    await ok.click();
    await expect(box).toBeHidden();
    await expect(button).toContainText('© Esri');
    await page.reload();
    await liveMapReady(page);
    await expect(button).toBeVisible();
    await expect(button).toContainText('© Esri');
    await expect(box).toBeHidden();

    // Opened by hand it stays open over the change to Outdoor, whose credits it then has.
    await button.click();
    await expect(box).toContainText('Esri');
    await choose('outdoor');
    await expect(box).toBeVisible();
    await expect(box).not.toContainText('Esri');
    await expect(box).toContainText('Mapterhorn');
    expect(foreign).toEqual([]);
});

/** The panes that `part` lies over, and whether it is inside the window. */
const covers = (part: Locator) =>
    part.evaluate((element) => {
        const a = element.getBoundingClientRect();
        const inside = a.left >= 0 && a.top >= 0 && a.right <= innerWidth && a.bottom <= innerHeight;
        const panes = '.map-tools, .map-header, .map-bar, .maplibregl-ctrl-scale, .map-finder, .map-walk-notes';
        return [
            ...(inside ? [] : ['outside the window']),
            ...[...document.querySelectorAll<HTMLElement>(panes)]
                .filter((pane) => {
                    const b = pane.getBoundingClientRect();
                    const apart = a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
                    // On a strip of map over the finder the tools are away, and what is away covers nothing.
                    return b.width > 0 && !apart && getComputedStyle(pane).visibility !== 'hidden';
                })
                .map((pane) => pane.className),
        ];
    });

const SIZES = [
    ['a phone', 390, 844],
    ['a narrow phone', 320, 568],
    ['a phone on its side', 740, 360],
    ['a laptop', 1280, 800],
] as const;

for (const [name, width, height] of SIZES)
    test(`the credits on ${name}: no ring and no selection by mouse, a ring by keyboard, and clear of every pane`, async ({
        page,
        baseURL,
    }) => {
        await stubImagery(page, baseURL!);
        await page.setViewportSize({ width, height });
        // The box takes its place at once, so that it can be measured.
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.goto('/map');
        await liveMapReady(page);
        const box = page.getByTestId('map-credits-box');
        const button = page.getByTestId('map-credits-button');
        const ring = (part: Locator) =>
            part.evaluate((element) => {
                const { outlineStyle, boxShadow } = getComputedStyle(element);
                return { outlineStyle, blue: boxShadow.includes('rgb(0, 150, 255)') };
            });

        expect(await covers(button)).toEqual([]);
        await button.click();
        await expect(box).toBeVisible();
        expect(await covers(box)).toEqual([]);
        const ok = page.getByTestId('map-credits-ok');
        await expect(ok).toBeFocused();
        expect(await ring(ok)).toEqual({ outlineStyle: 'none', blue: false });
        // The text ends before OK, or over it on a narrow phone.
        const [text, press] = await Promise.all([page.locator('.map-credits-text').boundingBox(), ok.boundingBox()]);
        expect(text!.x + text!.width <= press!.x || text!.y + text!.height <= press!.y).toBe(true);

        await ok.click();
        await expect(button).toBeFocused();
        expect(await ring(button)).toEqual({ outlineStyle: 'none', blue: false });
        // The keyboard's own ring is the site's.
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        await expect(button).toBeFocused();
        expect((await ring(button)).outlineStyle).toBe('solid');

        // Two fast presses select none of the text, whichever of the two is there after them, and neither does a drag from one.
        await button.dblclick();
        expect(await page.evaluate(() => String(getSelection()))).toBe('');
        if (await box.isHidden()) await button.click();
        const from = (await ok.boundingBox())!;
        await page.mouse.move(from.x + 10, from.y + 10);
        await page.mouse.down();
        await page.mouse.move(from.x - 90, from.y + 5, { steps: 5 });
        await page.mouse.up();
        expect(await page.evaluate(() => String(getSelection()))).toBe('');
        if (await box.isVisible()) await ok.click();

        // Satellite's are longer.
        await chooseLayer(page, 'satellite');
        await expect(box).toContainText('Esri');
        expect(await covers(box)).toEqual([]);
        await ok.click();
        expect(await covers(button)).toEqual([]);

        // The finder takes the map's room, and the credits stay clear of it and of the tools.
        await page.getByTestId('map-find').click();
        await expect(page.getByTestId('map-finder')).toBeVisible();
        expect(await covers(button)).toEqual([]);
    });

test.describe('with a walk', () => {
    test.use({ permissions: ['geolocation'], geolocation: { latitude: 61.6365, longitude: 8.3135, accuracy: 8 } });
    test.beforeEach(({ context }) => steadyGeolocation(context));

    for (const [name, width, height] of SIZES)
        test(`the credits on ${name} are clear of a recording, in full screen and with text twice as large`, async ({
            page,
            baseURL,
        }) => {
            await stubImagery(page, baseURL!);
            await page.setViewportSize({ width, height });
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await page.goto('/map');
            await liveMapReady(page);
            const box = page.getByTestId('map-credits-box');
            const button = page.getByTestId('map-credits-button');
            /** The box of Satellite's credits, the longest, and then the button: what each lies over. */
            const bothClear = async (what: string) => {
                await button.click();
                await expect(box).toContainText('Esri');
                expect(await covers(box), `the box ${what}`).toEqual([]);
                // OK can be reached however long the text is.
                await expect(page.getByTestId('map-credits-ok')).toBeInViewport({ ratio: 1 });
                await page.getByTestId('map-credits-ok').click();
                expect(await covers(button), `the button ${what}`).toEqual([]);
            };
            await chooseLayer(page, 'satellite');
            await page.getByTestId('map-credits-ok').click();

            await page.getByTestId('map-layers').click();
            await page.getByTestId('map-fullscreen').click();
            await expect(page.locator('.map-screen')).toHaveClass(/immersive/);
            await bothClear('in full screen');
            await page.getByTestId('map-fullscreen').click();

            await page.getByTestId('map-record').click();
            // The first walk on a device offers a hidden zone, once.
            await page.getByTestId('map-zone-offer-skip').click();
            await expect(page.getByTestId('map-numbers')).toBeVisible();
            await bothClear('during a recording');

            // The browser's own text size, as a person sets it: the em of a media query follows it, which a style on the page does not do.
            const browser = await page.context().newCDPSession(page);
            await browser.send('Page.setFontSizes', { fontSizes: { standard: 32 } });
            await expect
                .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
                .toBe('32px');
            await bothClear('with large text');
        });
});
