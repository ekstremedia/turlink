// Browser tests for the GPX viewer: the three ways in, every refusal, the promise that nothing
// leaves the page, and a phone-sized run. (The biggest files are in `big.spec.ts`.) They drive the
// built app with the synthetic fixtures; `tests/fixtures/manifest.json` says what is true of each file.
import { readFileSync } from 'node:fs';
import { devices, expect, test, type Browser } from '@playwright/test';
import { TRAPPING_MODULE, UNLINKABLE_MODULE } from '../wasm-fixtures';
import {
    besidesLoading,
    besidesMap,
    buildManifest,
    chooseSpeedStyle,
    fixture,
    graph,
    graphIds,
    graphInView,
    isCoreRequest,
    isMapRequest,
    isTripViewRequest,
    isTripViewStyle,
    isWorkerScript,
    logRequests,
    mapReady,
    mapSettled,
    openPage,
    plot,
    readout,
    showGraph,
    status,
    totals,
    watchForProblems,
    ZONE,
    ZONE_ES,
} from './support';

test.describe('opening a file', () => {
    test('by choosing it, with its totals and its graphs', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('meridian-line'));

        await expect(status(page)).toContainText('Åpnet meridian-line.gpx: 101 punkter.');
        // The file's own numbers (manifest): 11.1195 km, highest 590 m, 8000 s without a pause. The core
        // measures ascent and descent through a median filter and a 3 m threshold (the manifest's 640 m and
        // 150 m are the raw sums): 622.5 m and 132.5 m.
        await expect(totals(page, 'distance')).toHaveText('11,1 km');
        await expect(totals(page, 'ascent')).toHaveText('623 m');
        await expect(totals(page, 'descent')).toHaveText('133 m');
        await expect(totals(page, 'highest')).toHaveText('590 m');
        await expect(totals(page, 'duration')).toHaveText('2 t 13 min');
        await expect(totals(page, 'moving')).toHaveText('2 t 13 min');
        await expect(totals(page, 'pause')).toHaveText('0 s');
        // 11.1195 km in 8000 s: 5.0 km/h.
        await expect(totals(page, 'speed')).toHaveText('5 km/t');
        await expect.poll(() => graphIds(page)).toEqual(['elevation', 'speed']);
        await expect(graph(page).locator('path[data-run]')).toHaveCount(1);

        expect(problems).toEqual([]);
    });

    test('by dropping it anywhere on the page', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        const gpx = readFileSync(fixture('loop'), 'utf8');
        const transfer = await page.evaluateHandle((text) => {
            const data = new DataTransfer();
            data.items.add(new File([text], 'dropped.gpx', { type: 'application/gpx+xml' }));
            return data;
        }, gpx);

        // Dragging a file over the page lights the zone up and says what a drop will do. Crossing
        // into another element and leaving the first (`relatedTarget` null, as WebKit sends it)
        // must not turn it off...
        await page.dispatchEvent('main', 'dragenter', { dataTransfer: transfer });
        await page.dispatchEvent('h1', 'dragenter', { dataTransfer: transfer });
        await page.dispatchEvent('main', 'dragleave', { dataTransfer: transfer });
        await expect(page.getByText('Slipp filen for å åpne den')).toBeVisible();
        // ...and a drop on the heading, nowhere near the zone, opens it.
        await page.dispatchEvent('h1', 'drop', { dataTransfer: transfer });

        await expect(status(page)).toContainText('Åpnet dropped.gpx: 401 punkter.');
        await expect(totals(page, 'distance')).toBeVisible();
        await expect(page.getByText('Slipp filen for å åpne den')).toHaveCount(0);
        expect(problems).toEqual([]);
    });

    test('the example trip: the file, then the core that reads it, then the map’s own files', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        const requests = logRequests(page);

        await page.getByRole('button', { name: 'Prøv eksempelturen' }).click();

        await expect(status(page)).toContainText('Åpnet Eksempelturen: 1\u00a0357 punkter.');
        // Trollstien, by the core (`cargo run -p turlink-core --example stats -- public/examples/trollstien.gpx`): 4,133 m,
        // highest 246.3 m smoothed (R48), 5615 s from first to last point.
        await expect(totals(page, 'distance')).toHaveText('4,13 km');
        await expect(totals(page, 'highest')).toHaveText('246 m');
        await expect(totals(page, 'duration')).toHaveText('1 t 34 min');
        // Of the 5615 s, 1853 are pauses: the moving time is 3762 s, at 1.00 m/s.
        await expect(totals(page, 'pause')).toHaveText('31 min');
        await expect(totals(page, 'moving')).toHaveText('1 t 3 min');
        await expect(totals(page, 'speed')).toHaveText('3,6 km/t');
        // A watch recorded it, so it shows the sensors' graphs too.
        await expect.poll(() => graphIds(page)).toEqual(['elevation', 'speed', 'heart_rate', 'cadence']);
        await page.waitForLoadState('networkidle');
        // The example file, and the WebAssembly core that reads it: the page asked for nothing else of ours.
        const asked = besidesMap(requests.entries);
        expect(asked.filter((entry) => !isCoreRequest(entry))).toEqual([
            { method: 'GET', path: '/examples/trollstien.gpx', body: null },
        ]);
        expect(asked.filter(isCoreRequest)).toHaveLength(1);
        expect(problems).toEqual([]);
    });

    test('an address ending in #example opens the example trip by itself, once', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);

        // The landing page's "Try an example trip" is this address.
        await page.goto('/rediger-kart#example');

        await expect(status(page)).toContainText('Åpnet Eksempelturen: 1\u00a0357 punkter.');
        await expect(totals(page, 'distance')).toHaveText('4,13 km');
        // Used once and taken out of the address: a reload shows the tool, not the example over the visitor's own trip.
        expect(new URL(page.url()).hash).toBe('');
        // Let the map finish loading first: a reload in the middle cancels what it has in flight, which the watcher reports.
        // Not `networkidle`: the contour tiles are made in a worker, with no request, and the glyphs of their labels are
        // asked for when they are done, which can be after the half second that waits.
        await mapReady(page);
        await mapSettled(page);
        await page.reload();
        await expect(page.getByRole('button', { name: 'Prøv eksempelturen' })).toBeVisible();
        await expect(status(page)).toHaveText('');
        expect(problems).toEqual([]);
    });

    test('an address ending in #example opens it in the language of the address', async ({ page }) => {
        await page.goto('/en/rediger-kart#example');

        await expect(status(page)).toContainText('Opened Example trip:');
        expect(new URL(page.url()).pathname).toBe('/en/rediger-kart');
        expect(new URL(page.url()).hash).toBe('');
    });

    test('an address ending in #draw starts a route to draw by itself, once', async ({ page }) => {
        // The welcome panel's "Create a new route" does the same by hand (draw.spec.ts).
        await page.goto('/rediger-kart#draw');

        await expect(status(page)).toContainText('Tegner');
        await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30_000 });
        await expect(page.locator('[data-edit="tool-pan"]')).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('[data-edit="tool-draw"]')).toHaveAttribute('aria-pressed', 'false');
        expect(new URL(page.url()).hash).toBe('');
        // A reload does not start another one: the fragment is gone from the address.
        await page.reload();
        await expect(page.getByRole('button', { name: 'Lag en ny rute' })).toBeVisible();
        await expect(page.locator('[data-edit="tool-draw"]')).toHaveCount(0);
    });

    // `/gpx` is the tool's first address. It serves the page, which changes the address bar without a new request.
    test('the first address changes to the new one and keeps the query and the fragment', async ({ page }) => {
        const documents: string[] = [];
        page.on('request', (request) => {
            if (request.resourceType() === 'document') documents.push(new URL(request.url()).pathname);
        });

        await openPage(page, '/en/gpx?from=a%20b#eksempel');

        await expect(page).toHaveURL('/en/rediger-kart?from=a%20b#eksempel');
        expect(documents).toEqual(['/en/gpx']);
    });

    test('a start at the first address opens what it asks for at the new one', async ({ page }) => {
        await page.goto('/gpx#example');

        await expect(status(page)).toContainText('Åpnet Eksempelturen: 1\u00a0357 punkter.');
        await expect(page).toHaveURL('/rediger-kart');
    });

    // An installed copy from before the move stays where it was installed: a change of address would leave its scope.
    test('an installed copy keeps the first address, and its start works there', async ({ page }) => {
        await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));

        await page.goto('/gpx?from=home#example');

        await expect(status(page)).toContainText('Åpnet Eksempelturen: 1\u00a0357 punkter.');
        await expect(page).toHaveURL('/gpx?from=home');
    });

    test('an address ending in anything else opens nothing', async ({ page }) => {
        await openPage(page, '/rediger-kart#eksempel');

        await expect(status(page)).toHaveText('');
        expect(new URL(page.url()).hash).toBe('#eksempel');
    });

    test('shows a value the file cannot give as unknown, never as zero', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('no-heights'));
        await expect(totals(page, 'distance')).toBeVisible();
        for (const key of ['ascent', 'descent', 'highest']) {
            // A dash, read out as the word; the reason is the graph's note below, once.
            await expect(totals(page, key)).toHaveText('–ukjent');
        }
        await expect(totals(page, 'duration')).not.toContainText('Ukjent');
        await expect(page.getByText('Filen har ingen høyder, så det finnes ingen høydeprofil å vise.')).toBeVisible();
        // The speed graph stays: the file has times.
        await expect.poll(() => graphIds(page)).toEqual(['speed']);

        await page.getByLabel(ZONE).setInputFiles(fixture('no-times'));
        await expect(totals(page, 'duration')).toHaveText('Ukjent (filen har færre enn to tidspunkt)');
        for (const key of ['moving', 'pause', 'speed']) {
            await expect(totals(page, key)).toHaveText('Ukjent (filen har færre enn to tidspunkt)');
        }
        // A height is still there: a figure, not the dash of an unknown one.
        await expect(totals(page, 'highest')).toContainText(/\d/);
        await expect(plot(page)).toBeVisible();
        await expect.poll(() => graphIds(page)).toEqual(['elevation']);
    });

    test('one timed point gives no duration, moving time, pause or speed: unknown, not zero', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('one-timed-point'));

        await expect(totals(page, 'distance')).toHaveText('387 m');
        for (const key of ['duration', 'moving', 'pause', 'speed']) {
            await expect(totals(page, key)).toHaveText('Ukjent (filen har færre enn to tidspunkt)');
        }
        await expect.poll(() => graphIds(page)).toEqual(['elevation']);
    });

    test('draws a break between segments as a gap', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('two-segments'));

        // In every graph: two runs, one break, and the note about it once for them all. No line runs across the gap:
        // every drawn line is one `M` and then only `L`s.
        const lines: (string | null)[] = [];
        for (const id of ['elevation', 'speed'] as const) {
            await showGraph(page, id);
            await expect(graph(page, id).locator('path[data-run]')).toHaveCount(2);
            await expect(graph(page, id).locator('line[data-break]')).toHaveCount(1);
            await expect(page.getByText('Antall brudd: 1.')).toHaveCount(1);
            lines.push(
                ...(await page.locator('path[data-run]').evaluateAll((paths) => paths.map((p) => p.getAttribute('d')))),
            );
        }
        expect(lines).toHaveLength(4);
        for (const d of lines) expect(d!.match(/M/g)).toHaveLength(1);
    });

    test('replaces the open file with the next one', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));
        await expect(status(page)).toContainText('loop.gpx');
        await page.getByLabel(ZONE).setInputFiles(fixture('out-and-back'));

        await expect(status(page)).toContainText('out-and-back.gpx');
        await expect(status(page)).not.toContainText('loop.gpx');
    });
});

test.describe('the elevation graph', () => {
    test('is read with the keyboard, and the readout is text', async ({ page }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('meridian-line'));
        await expect(plot(page)).toBeVisible();

        // Tab from the controls: zone input, example button, then the graph.
        await plot(page).focus();
        // The sentence is the slider's value text (what a screen reader reads); the reading beside the tabs is the short form.
        await expect(plot(page)).toHaveAttribute('aria-valuetext', 'Høyde 100 m etter 0 m');
        await expect(readout(page)).toHaveText('0 m · 100 m');
        await expect(plot(page)).toHaveAttribute('aria-valuenow', '0');

        await page.keyboard.press('Shift+ArrowRight');
        // 10 % of 11,119.5 m is 1,112 m, nearest the point at 1,112 m (index 10), 100 + 10 * 10 m high.
        await expect(plot(page)).toHaveAttribute('aria-valuetext', 'Høyde 200 m etter 1,11 km');
        await expect(readout(page)).toHaveText('1,11 km · 200 m');

        await page.keyboard.press('End');
        await expect(plot(page)).toHaveAttribute('aria-valuetext', 'Høyde 590 m etter 11,1 km');
        await expect(readout(page)).toHaveText('11,1 km · 590 m');
        await expect(plot(page)).toHaveAttribute('aria-valuenow', '11120');
        await page.keyboard.press('ArrowRight');
        await expect(plot(page)).toHaveAttribute('aria-valuenow', '11120');

        await page.keyboard.press('Home');
        await expect(plot(page)).toHaveAttribute('aria-valuetext', 'Høyde 100 m etter 0 m');
    });

    test('follows the mouse', async ({ page }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('meridian-line'));
        // The graph is under the map: bring it into the window, or the mouse is moving outside it.
        await plot(page).scrollIntoViewIfNeeded();
        const box = (await plot(page).boundingBox())!;

        await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2);
        await expect(plot(page)).toHaveAttribute('aria-valuetext', /^Høyde \d+ m etter 5,\d+ km$/);
        await expect(readout(page)).toHaveText(/^5,\d+ km · \d+ m$/);
        await expect(graph(page).locator('[data-graph="dot"]')).toBeVisible();

        await page.mouse.move(box.x + box.width * 0.99, box.y + box.height / 2);
        await expect(plot(page)).toHaveAttribute('aria-valuetext', / etter 11 km$|etter 11,\d km$/);
    });
});

test.describe('the speed graph, the speed switch and the sensor graphs', () => {
    test('the speed graph reads in km/h, and the pace is chosen with a switch that redraws it', async ({ page }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('meridian-line'));
        await showGraph(page, 'speed');

        await plot(page, 'speed').focus();
        await page.keyboard.press('Shift+ArrowRight');
        await expect(plot(page, 'speed')).toHaveAttribute('aria-valuetext', /^Fart \d+ km\/t etter 1,11 km$/);
        await expect(readout(page)).toHaveText(/^1,11 km · \d+ km\/t$/);

        // The average, the graph and its readout change together; the choice is not stored anywhere.
        await chooseSpeedStyle(page, 'Tempo (min/km)');
        // 8000 s over 11.1195 km: 719 s a kilometre.
        await expect(totals(page, 'speed')).toHaveText('11:59 min/km');
        await expect.poll(() => graphIds(page)).toEqual(['elevation', 'pace']);
        // The tab the visitor was on is still the one in view, now with the pace, and the cursor stayed where it was
        // (1.11 km) through the switch: it belongs to the trip, not the graph.
        await expect.poll(() => graphInView(page)).toBe('pace');
        await expect(plot(page, 'pace')).toHaveAttribute('aria-valuetext', /^Tempo \d+:\d\d min\/km etter 1,11 km$/);
        await plot(page, 'pace').focus();
        await page.keyboard.press('Shift+ArrowRight');
        await expect(plot(page, 'pace')).toHaveAttribute('aria-valuetext', /^Tempo \d+:\d\d min\/km etter 2,22 km$/);
        await expect(page.getByText('Snitt-tempo i bevegelse')).toBeVisible();

        // The keyboard does it too: the radio group takes the arrow keys.
        await page.getByLabel('Tempo (min/km)').focus();
        await page.keyboard.press('ArrowUp');
        await expect(page.getByLabel('Fart (km/t)')).toBeChecked();
        await expect(totals(page, 'speed')).toHaveText('5 km/t');
        await expect.poll(() => graphIds(page)).toEqual(['elevation', 'speed']);
    });

    test('a graph moves the cursor of every other graph', async ({ page }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('sensors-v1'));
        await expect(plot(page)).toBeVisible();

        await showGraph(page, 'speed');
        await plot(page, 'speed').focus();
        await page.keyboard.press('Shift+ArrowRight');

        // Same distance on all of them (the cursor is by distance, not by time or point): each tab shows it.
        const valuenow: (string | null)[] = [];
        for (const id of ['elevation', 'speed', 'heart_rate', 'cadence', 'temperature'] as const) {
            await showGraph(page, id);
            valuenow.push(await plot(page, id).getAttribute('aria-valuenow'));
        }
        expect(new Set(valuenow).size).toBe(1);
        expect(valuenow[0]).not.toBe('0');
    });

    test('heart rate, cadence and temperature get a graph each, but only a file that has them', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('sensors-v1'));
        await expect.poll(() => graphIds(page)).toEqual(['elevation', 'speed', 'heart_rate', 'cadence', 'temperature']);
        await showGraph(page, 'heart_rate');
        await plot(page, 'heart_rate').focus();
        await page.keyboard.press('Shift+ArrowRight');
        await expect(plot(page, 'heart_rate')).toHaveAttribute('aria-valuetext', /^Puls \d+ slag\/min etter /);
        await showGraph(page, 'cadence');
        await plot(page, 'cadence').focus();
        await page.keyboard.press('End');
        await expect(plot(page, 'cadence')).toHaveAttribute('aria-valuetext', /^Kadens \d+ per min etter /);
        await showGraph(page, 'temperature');
        await plot(page, 'temperature').focus();
        await page.keyboard.press('End');
        await expect(plot(page, 'temperature')).toHaveAttribute(
            'aria-valuetext',
            /^Lufttemperatur -?\d+(,\d)? °C etter /,
        );

        // The next file has none of them, and the graphs go with it.
        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));
        await expect.poll(() => graphIds(page)).toEqual(['elevation', 'speed']);
    });

    test('the v2 namespace gives the same graphs as v1', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('sensors-v2'));

        await expect.poll(() => graphIds(page)).toEqual(['elevation', 'speed', 'heart_rate', 'cadence', 'temperature']);
    });
});

test.describe('routes and waypoints', () => {
    test('a planned route has distance and heights, a graph of heights, and no speed, time or pause', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('route-only'));

        await expect(page.getByRole('heading', { name: 'Tall for den planlagte ruten' })).toBeVisible();
        await expect(totals(page, 'distance')).toHaveText('12,5 km');
        await expect(totals(page, 'ascent')).toHaveText('149 m');
        await expect(totals(page, 'highest')).toHaveText('1\u00a0250 m');
        // Nothing the route cannot know is written as unknown: the rows are not there.
        for (const key of ['duration', 'moving', 'pause', 'speed']) await expect(totals(page, key)).toHaveCount(0);
        await expect.poll(() => graphIds(page)).toEqual(['elevation']);
        await expect(page.locator('[data-speed="switch"]')).toHaveCount(0);
        await expect(status(page)).toContainText('Åpnet route-only.gpx: 25 punkter.');
        await mapReady(page);
        expect(problems).toEqual([]);
    });

    test('a file with only waypoints opens: they are listed, there is no line, total or graph', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('waypoints-only'));

        await expect(status(page)).toContainText('Åpnet waypoints-only.gpx: 4 veipunkter.');
        const list = page.locator('[data-places="waypoints"] li');
        await expect(list).toHaveCount(4);
        // A name that needed XML escaping arrives as the text it was, and an unnamed one is called so.
        await expect(page.locator('[data-places="waypoints"]')).toContainText('&');
        await expect(page.locator('[data-places="waypoints"]')).toContainText('Veipunkt uten navn');
        await expect(page.locator('[data-total]')).toHaveCount(0);
        await expect(page.locator('[data-graph-id]')).toHaveCount(0);
        await expect(page.getByRole('alert')).toBeEmpty();
        await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30_000 });
        expect(problems).toEqual([]);
    });

    // Older recorders and hand-edited files are still in ISO-8859-1 or Windows-1252: the letters arrive as written.
    for (const [name, label, first, second] of [
        ['latin1', 'ISO-8859-1', 'Bjørnstad gard', 'Ærfugl & Åsen'],
        ['windows-1252', 'Windows-1252', 'Rast “ved elva”', 'Stein’s plass'],
    ]) {
        test(`a ${label} file opens with its letters right`, async ({ page, baseURL }) => {
            const problems = watchForProblems(page, baseURL!);
            await openPage(page);

            await page.getByLabel(ZONE).setInputFiles(fixture(name!));

            await expect(status(page)).toContainText(`Åpnet ${name}.gpx`);
            await expect(page.getByRole('alert')).toBeEmpty();
            await expect(totals(page, 'distance')).toBeVisible();
            const list = page.locator('[data-places="waypoints"]');
            await expect(list).toContainText(first!);
            await expect(list).toContainText(second!);
            // No replacement character anywhere on the page: nothing was lost on the way in.
            expect(await page.locator('body').innerText()).not.toContain('\ufffd');
            expect(problems).toEqual([]);
        });
    }

    test('waypoints beside a track are listed with it', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('waypoints'));

        await expect(totals(page, 'distance')).toBeVisible();
        await expect(page.locator('[data-places="waypoints"] li')).toHaveCount(5);
    });
});

test.describe('a file that cannot be shown', () => {
    // Each failure has its own message, in the visitor's language.
    const refusals: Array<[string, string, string | RegExp]> = [
        ['empty', 'empty', 'Filen er tom.'],
        ['malformed', 'malformed', 'Filen er ikke gyldig XML.'],
        ['doctype', 'doctype', 'Filen har en dokumenttypedeklarasjon (DOCTYPE)'],
        // Every DOCTYPE is refused, also one that declares nothing (kart3d opened that; the core does not).
        ['harmless-doctype', 'a DOCTYPE that declares nothing', 'Filen har en dokumenttypedeklarasjon (DOCTYPE)'],
        // A file in an encoding the core cannot read is told so, not called damaged.
        ['utf-16', 'UTF-16', 'Filen er lagret med en tegnkoding som ikke støttes'],
        ['not-gpx', 'not GPX', 'Dette er ikke en GPX-fil.'],
        ['invalid-coordinate', 'invalid coordinate', 'Filen har et sporpunkt med en ugyldig koordinat.'],
        ['no-points', 'no points', 'Filen har ingen punkter å vise: verken spor, ruter eller veipunkter.'],
    ];

    for (const [name, label, message] of refusals) {
        test(`${label}: ${message}`, async ({ page, baseURL }) => {
            const problems = watchForProblems(page, baseURL!);
            await openPage(page);

            await page.getByLabel(ZONE).setInputFiles(fixture(name));

            await expect(page.getByRole('alert')).toContainText(message);
            await expect(page.locator('[data-total]')).toHaveCount(0);
            expect(problems).toEqual([]);
        });
    }

    test('a core that cannot be fetched is said in words, and the next file tries again', async ({ page }) => {
        // The module's request fails (a network that dropped, a blocker): the page cannot read any file.
        let blocked = true;
        await page.route('**/build/assets/turlink_core-*.wasm', (route) =>
            blocked ? route.abort() : route.continue(),
        );
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));

        const alert = page.getByRole('alert');
        await expect(alert).toContainText('Nettleseren kunne ikke starte regnemodulen (WebAssembly)');
        // The file stays on the device, and the message says so.
        await expect(alert).toContainText('Filen er ikke sendt noe sted.');
        await expect(page.locator('[data-total]')).toHaveCount(0);

        // A second try, with the network back, works: the failure was not kept.
        blocked = false;
        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));
        await expect(totals(page, 'distance')).toBeVisible();
        await expect(alert).toBeEmpty();
    });

    test('a core that cannot be started is said in the language of the page', async ({ page }) => {
        // A module that needs an import the page never gives: fetched, compiled, and then it will not link.
        await page.route('**/build/assets/turlink_core-*.wasm', (route) =>
            route.fulfill({
                status: 200,
                contentType: 'application/wasm',
                body: Buffer.from(UNLINKABLE_MODULE),
            }),
        );
        await openPage(page, '/es/rediger-kart');

        await page.getByLabel(ZONE_ES).setInputFiles(fixture('loop'));

        await expect(page.getByRole('alert')).toContainText('El navegador no pudo iniciar el módulo de cálculo');
    });

    test('a core that panics is a failure of its own, and the page goes on', async ({ page }) => {
        await page.route('**/build/assets/turlink_core-*.wasm', (route) =>
            route.fulfill({
                status: 200,
                contentType: 'application/wasm',
                body: Buffer.from(TRAPPING_MODULE),
            }),
        );
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));

        await expect(page.getByRole('alert')).toContainText('Regnemodulen stoppet uventet mens den leste filen.');
        await expect(page.getByRole('alert')).toContainText('Filen er ikke sendt noe sted.');
        // Still alive: the example button works as before (it fails the same way, which is the point: no hang).
        await page.getByRole('button', { name: 'Prøv eksempelturen' }).click();
        await expect(page.getByRole('alert')).toContainText('Regnemodulen stoppet uventet');
    });

    test('a file over 20 MB is refused by its size, before it is read', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        const requests = logRequests(page);

        await page.getByLabel(ZONE).setInputFiles({
            name: 'huge.gpx',
            mimeType: 'application/gpx+xml',
            buffer: Buffer.alloc(20 * 1024 * 1024 + 1, ' '),
        });

        await expect(page.getByRole('alert')).toHaveText('Filen er større enn 20 MB og kan ikke åpnes her.');
        // Nothing but the page's own loading (the worker script may still be arriving) was requested.
        expect(besidesLoading(requests.entries)).toEqual([]);
        expect(problems).toEqual([]);
    });

    test('is cleared by the next file that opens', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(fixture('not-gpx'));
        await expect(page.getByRole('alert')).toContainText('Dette er ikke en GPX-fil.');
        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));

        await expect(totals(page, 'distance')).toBeVisible();
        await expect(page.getByRole('alert')).toBeEmpty();
    });

    test('says so in the language of the page', async ({ page }) => {
        await openPage(page, '/es/rediger-kart');

        await page.getByLabel(ZONE_ES).setInputFiles(fixture('not-gpx'));

        await expect(page.getByRole('alert')).toHaveText(
            'Esto no es un archivo GPX. Es un XML válido, pero no tiene formato GPX.',
        );
    });
});

test.describe('nothing leaves the page', () => {
    /** The entries loaded by a file and the local layer selector, with their static imports. */
    function openingAssets() {
        const manifest = buildManifest();
        const assets = (...roots: string[]) => {
            const paths = new Set<string>();
            function visit(key: string) {
                const entry = manifest[key]!;
                const path = `/build/${entry.file}`;
                if (paths.has(path)) return;
                paths.add(path);
                for (const sheet of entry.css ?? []) paths.add(`/build/${sheet}`);
                for (const dependency of entry.imports ?? []) visit(dependency);
            }
            roots.forEach(visit);
            return paths;
        };
        const opened = assets(
            'resources/js/components/TripView.vue',
            'resources/js/components/GpxSatellite.vue',
            // The buttons that move the map, which come when the map does.
            'resources/js/components/TripPad.vue',
            'resources/js/gpx/file-editor.ts',
            'resources/js/map/index.ts',
            'resources/js/map/edit-tools.ts',
        );
        // Some chunks are already on the welcome screen. Keep those in the comparison of the two visits.
        for (const path of assets(
            'resources/js/app.ts',
            'resources/js/pages/Gpx.vue',
            'resources/js/gpx/offline-client.ts',
        ))
            opened.delete(path);
        return opened;
    }

    /** Every request the page makes from the first byte, so nothing is missed because it came early. */
    const loadAndOpen = async (browser: Browser, baseURL: string, openAtOnce: boolean) => {
        const context = await browser.newContext({ baseURL });
        const page = await context.newPage();
        const problems = watchForProblems(page, baseURL);
        const requests = logRequests(page);
        await openPage(page);
        if (openAtOnce) {
            // At once: no waiting for the worker or for the network to go quiet. Whatever the page does
            // about the worker, it must already have done by now, because a file can be chosen.
            await page.getByLabel(ZONE).setInputFiles(fixture('waypoints'));
            await expect(totals(page, 'distance')).toBeVisible();
            // The second file replaces the map, and a map removed while its sprites are still arriving cancels those
            // requests: `requestfailed` with ERR_ABORTED, which `watchForProblems` does not count (support.ts) because
            // whether it happens is a matter of timing, not of the page. A real failure of a map file, a 404 or a
            // refused connection, is still a problem. (A map replaced after it had settled is `map.spec.ts`.)
            await page.getByLabel(ZONE).setInputFiles(fixture('two-segments'));
            await expect(status(page)).toContainText('two-segments.gpx');
            // The second map is the one to wait for: closing the page with its files in flight would cancel them.
            await mapReady(page);
            await mapSettled(page);
        }
        await page.waitForLoadState('networkidle');
        await context.close();
        return { paths: requests.entries, problems };
    };

    test('the page asks only for its own assets, and opening files adds the core once and the map', async ({
        browser,
        baseURL,
    }) => {
        // A fresh browser each time (no cache), once without opening a file and once opening two at once.
        const idle = await loadAndOpen(browser, baseURL!, false);
        const busy = await loadAndOpen(browser, baseURL!, true);

        // Loading the page: the document, its build assets (app, page, styles, the worker), the fonts its
        // text is set in, the language flags and the welcome panel's two pictures (contours and thumbnail).
        // No main-thread fallback reader, which is fetched only when the worker cannot run,
        // and not the WebAssembly core, which is fetched when a file is opened and not before.
        // And none of the map: no style, no tiles, none of its code, before a trip is shown.
        // The language menu uses only these three flags from this build.
        const manifest = buildManifest();
        const flags = new Set(
            ['no', 'gb', 'es'].map((name) => `/build/${manifest[`resources/css/flags/${name}.svg`]!.file}`),
        );
        for (const { method, path, body } of idle.paths) {
            expect(method).toBe('GET');
            expect(body).toBeNull();
            if (flags.has(path)) continue;
            expect(path).toMatch(
                /^\/rediger-kart$|^\/build\/assets\/[\w.-]+\.(js|css)$|^\/fonts\/[\w-]+\.woff2$|^\/images\/(contours\.svg|morning-thumb\.webp)$/,
            );
            expect(path).not.toMatch(/\/parse-[\w-]+\.js$/);
        }
        expect(idle.paths.filter(isMapRequest)).toEqual([]);
        expect(idle.paths.filter(isCoreRequest)).toEqual([]);
        // Nor the trip view's code (the map host, the inspector with the editing tools, the graphs): that is fetched
        // when a file begins to open, and the build assets pattern above would let it through unseen.
        expect(idle.paths.filter(isTripViewRequest)).toEqual([]);
        const opened = openingAssets();
        expect(idle.paths.filter(({ path }) => opened.has(path))).toEqual([]);
        expect(idle.paths.filter(isTripViewStyle)).toEqual([]);
        expect(idle.paths.map(({ path }) => path)).toContain('/rediger-kart');
        // The worker is asked for at load, with no file in sight: it is not the file that starts it.
        expect(idle.paths.filter(isWorkerScript)).toHaveLength(1);

        // Opening files straight after load adds the map's own files (it is shown for the first and again for
        // the second) and exactly one request for the core and one for the trip view's code, for the first file and
        // not for the second: nothing else, no other method, no request body.
        const own = (list: typeof idle.paths) =>
            list.filter((entry) => !isMapRequest(entry) && !isCoreRequest(entry) && !opened.has(entry.path));
        expect(busy.paths.filter(isTripViewRequest)).toHaveLength(1);
        // Compare a list to a set so that fetching any shared chunk twice also fails.
        const fetched = busy.paths.map(({ path }) => path).filter((path) => opened.has(path));
        expect(fetched.sort()).toEqual([...opened].sort());
        expect(busy.paths.filter(isTripViewStyle)).toHaveLength(1);
        expect(busy.paths.filter(isTripViewRequest)[0]).toMatchObject({ method: 'GET', body: null });
        const sorted = (list: Array<{ method: string; path: string }>) =>
            list.map(({ method, path }) => `${method} ${path}`).sort();
        expect(sorted(own(busy.paths))).toEqual(sorted(own(idle.paths)));
        expect(busy.paths.filter(isCoreRequest)).toHaveLength(1);
        expect(busy.paths.filter(isCoreRequest)[0]).toMatchObject({ method: 'GET', body: null });
        expect(busy.paths.filter(isMapRequest).length).toBeGreaterThan(0);
        expect(busy.paths.every(({ method, body }) => method === 'GET' && body === null)).toBe(true);
        expect(idle.problems).toEqual([]);
        expect(busy.problems).toEqual([]);
    });

    test('the welcome screen fetches no picture over 20 KB, and never the landing page’s 223 KB photograph', async ({
        page,
    }) => {
        const pictures: Array<{ path: string; bytes: number }> = [];
        page.on('response', async (response) => {
            const path = new URL(response.url()).pathname;
            if (path.startsWith('/images/')) pictures.push({ path, bytes: (await response.body()).length });
        });

        await openPage(page);
        await page.waitForLoadState('networkidle');

        const sizes = Object.fromEntries(pictures.map(({ path, bytes }) => [path, bytes]));
        expect(Object.keys(sizes).sort()).toEqual(['/images/contours.svg', '/images/morning-thumb.webp']);
        // The contour field is text sent compressed (design_sources.test.mjs pins it with Brotli): no raster is large.
        expect(sizes['/images/morning-thumb.webp']).toBeLessThan(20_000);
    });

    test('a second file loading over an open trip keeps the panel out of sight and the trip’s grid in the page: the welcome texts do not flash back', async ({
        page,
    }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));
        await expect(totals(page, 'distance')).toBeVisible();
        // Every change of the panel from here on, as it happens, with whether the welcome texts are in it.
        await page.evaluate(() => {
            const log: Array<{ compact: boolean; welcome: boolean; status: string }> = [];
            (window as unknown as { panelLog: typeof log }).panelLog = log;
            const note = () =>
                log.push({
                    compact:
                        document.querySelector('.open-work')!.classList.contains('compact') &&
                        document.querySelector('.work') !== null,
                    welcome: document.querySelector('.open-panel > .muted-line, .open-panel > .case-note') !== null,
                    status: document.querySelector('[data-viewer="status"]')!.textContent!.trim(),
                });
            new MutationObserver(note).observe(document.querySelector('main')!, {
                subtree: true,
                childList: true,
                attributes: true,
                characterData: true,
            });
        });

        await page.getByLabel(ZONE).setInputFiles(fixture('spikes-timed'));
        await expect(status(page)).toContainText('spikes-timed', { timeout: 30_000 });
        await expect(totals(page, 'distance')).toBeVisible();

        const log = await page.evaluate(
            () =>
                (window as unknown as { panelLog: Array<{ compact: boolean; welcome: boolean; status: string }> })
                    .panelLog,
        );
        expect(
            log.some((entry) => entry.status.startsWith('Leser')),
            'it was seen loading',
        ).toBe(true);
        expect(log.filter((entry) => !entry.compact || entry.welcome)).toEqual([]);
    });

    test('the empty status line of the kept copy takes no room, on the welcome screen or over an open trip', async ({
        page,
    }) => {
        await openPage(page);
        const note = page.locator('[data-keep="announcement"]');
        await expect(note).toHaveText('');
        expect((await note.boundingBox())!.height).toBe(0);

        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));
        await expect(totals(page, 'distance')).toBeVisible();
        // The toolbar, then the trip's grid and nothing between them: no gap above an empty line (the panel is out of sight).
        const gap = await page.evaluate(
            () =>
                document.querySelector('.work')!.getBoundingClientRect().top -
                document.querySelector('.toolbar')!.getBoundingClientRect().bottom,
        );
        expect(gap).toBe(0);
        expect((await note.boundingBox())!.height).toBe(0);
    });

    test('stores nothing about the file, and forgets it on reload', async ({ page, context }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(fixture('loop'));
        await expect(totals(page, 'distance')).toBeVisible();
        // The totals come before the map has read a tile, and the first read draws this device's secret for the tile lanes
        // (`LaneSource`, `docs/map-tiles.md`): only a settled map shows everything the page keeps.
        await mapReady(page);
        await mapSettled(page);

        expect(await context.cookies()).toEqual([]);
        expect(
            await page.evaluate(async () => ({
                local: Object.entries(localStorage),
                session: sessionStorage.length,
                databases: (await indexedDB.databases()).length,
                caches: (await caches.keys()).length,
            })),
        ).toEqual({
            // That secret and nothing else: 16 random bytes, drawn without a look at the file.
            local: [['turlink-tile-salt', expect.stringMatching(/^\d{1,3}(\.\d{1,3}){15}$/)]],
            session: 0,
            databases: 0,
            caches: 0,
        });

        await page.reload();
        await expect(page.getByRole('button', { name: 'Prøv eksempelturen' })).toBeVisible();
        await expect(page.locator('[data-total]')).toHaveCount(0);
        await expect(status(page)).toBeEmpty();
    });
});

test.describe('on a phone', () => {
    // The phone's screen, touch and user agent; the browser stays the suite's own.
    const { defaultBrowserType: _browser, ...phone } = devices['Pixel 7'];
    test.use(phone);

    test('opens the example, fits the screen’s width and answers a finger on the graph', async ({ page, baseURL }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);

        await page.getByRole('button', { name: 'Prøv eksempelturen' }).tap();
        await expect(totals(page, 'distance')).toHaveText('4,13 km');

        // Nothing is wider than the screen, so nothing scrolls sideways.
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

        // The page scrolls (R49): the map has most of the first screen, and the graph is further down.
        const map = (await page.locator('section.map').boundingBox())!;
        expect(map.height).toBeGreaterThan(page.viewportSize()!.height / 2);
        await plot(page).scrollIntoViewIfNeeded();

        const box = (await plot(page).boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
        await page.touchscreen.tap(box.x + box.width * 0.25, box.y + box.height / 2);
        await expect(plot(page)).toHaveAttribute('aria-valuetext', /^Høyde \d/);
        const first = await readout(page).textContent();
        expect(first).toMatch(/^\d.* · \d/);
        await page.touchscreen.tap(box.x + box.width * 0.75, box.y + box.height / 2);
        await expect.poll(() => readout(page).textContent()).not.toBe(first);

        // The touch targets are big enough for a finger.
        for (const control of ['[data-tool="export"]', '[data-tool="files-more"]', '[data-trip="details"]']) {
            const target = (await page.locator(control).boundingBox())!;
            expect(target.height, control).toBeGreaterThanOrEqual(44);
            expect(target.width, control).toBeGreaterThanOrEqual(44);
        }
        expect(problems).toEqual([]);
    });

    test('the zone opens the phone’s file picker', async ({ page }) => {
        await openPage(page);

        const chooser = page.waitForEvent('filechooser');
        // The visible words of the zone (the label), not the hidden input: a finger taps what it sees.
        await page.getByText('eller slipp filen her').tap();
        await (await chooser).setFiles(fixture('loop'));

        await expect(totals(page, 'distance')).toBeVisible();
    });
});
