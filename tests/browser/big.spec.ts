// Browser tests for the biggest files the viewer accepts: 100,000 points (no warning) and 100,001
// (the warning). They are timing tests, so they run in the `big` project (playwright.config.ts):
// one worker, and only after every other spec has finished, so nothing else on the machine decides
// the numbers. A busy machine can still slow them; the limits have room for that (see below).
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import {
    buildManifest,
    facts,
    generateFixtures,
    graph,
    graphTab,
    inViewer,
    mapReady,
    mapSettled,
    openExport,
    openPage,
    plot,
    pressDownload,
    showOverview,
    status,
    totals,
    watchForProblems,
    ZONE,
} from './support';

type Probe = { worst: number };

/** How many rounds of edits are measured after the warm-up round (`expectSteadyRounds`). */
const ROUNDS = 5;

const IS_GITHUB_ACTIONS = process.env.GITHUB_ACTIONS === 'true';

// The hosted, software-rendered browser is a functional check with a stall watchdog. Local runs pin the measured budgets.
const stallLimit = (localMs: number) => (IS_GITHUB_ACTIONS ? 1_200 : localMs);
// The median of the rounds of one kind of edit; the hosted runner measured medians up to 145 ms.
const MAX_MEDIAN_STALL_MS = IS_GITHUB_ACTIONS ? 500 : 100;
// SwiftShader took nearly four minutes to draw 1,000 points and fell behind the synthetic burst with trace captures off.
// CI checks queued drawing in batches and verifies every exported height. The original benchmark runs locally.
const DRAW_POINTS = IS_GITHUB_ACTIONS ? 100 : 1_000;
const DRAW_BATCH_SIZE = IS_GITHUB_ACTIONS ? 10 : DRAW_POINTS - 1;
const MAX_DRAW_ELAPSED_MS = IS_GITHUB_ACTIONS ? 90_000 : 120_000;
const DRAW_TEST_TIMEOUT_MS = IS_GITHUB_ACTIONS ? 150_000 : 240_000;

/** The most a worker answer to one edit may take, press to the sentence on the page, in the spiked 100,000-point case. */
const MAX_ANSWER_MS = IS_GITHUB_ACTIONS ? 3_000 : 1_000;

/**
 * A probe on the page's own event loop: how long a 10 ms timer waits behind whatever is running, kept as
 * the worst stretch since it started (`window.probe.worst`).
 */
async function startProbe(page: Page) {
    await page.evaluate(() => {
        const probe = { worst: 0, last: performance.now() };
        (window as unknown as { probe: typeof probe }).probe = probe;
        setInterval(() => {
            const now = performance.now();
            probe.worst = Math.max(probe.worst, now - probe.last - 10);
            probe.last = now;
        }, 10);
    });
}

/**
 * The worst stretch so far, read after two more animation frames: whatever task renders the result (the
 * totals and the graph) ends with a timer tick that the probe has not had before the page shows it, so
 * without the wait the biggest task of the path could be missed.
 */
async function worstStall(page: Page) {
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    return page.evaluate(() => (window as unknown as { probe: Probe }).probe.worst);
}

/** The worst stretch each kind of edit blocked the page for, one number for each time it was made. */
type Stalls = Record<string, number[]>;

/**
 * Edits of the open trip, measured: `step` makes one with `act`, waits for the sentence that says it is done, and files
 * the worst stretch of the page's event loop from the press to the result drawn under `name` in `stalls`.
 */
function measuredEdits(page: Page) {
    const stalls: Stalls = {};
    const step = async (name: string, act: () => Promise<void>, text: RegExp) => {
        await page.evaluate(() => ((window as unknown as { probe: Probe }).probe.worst = 0));
        await act();
        await expect(page.locator('[data-edit="announcement"]')).toHaveText(text);
        (stalls[name] ??= []).push(Math.round(await worstStall(page)));
    };
    return { stalls, step };
}

/**
 * Holds the edits of `round` (which files them in `stalls`, and must leave the trip such that it can be made again) to
 * the budget for a repeated edit. One sample cannot tell a slowdown from a bad moment (in Docker the garbage collector
 * or the virtual machine adds 30-70 ms to one edit in a few dozen), so `ROUNDS` rounds are made: the MEDIAN of each
 * kind must stay under `MAX_MEDIAN_STALL_MS`, and no single edit may block for 250 ms.
 *
 * A warm-up round is made before them, reported and held only to the 250 ms: the first edit of a page costs far more
 * than the later ones. A task trace of a first split in Docker (headless shell, no GPU) showed one compositor commit of
 * about 100 ms in the first frame after the key press, native work in the browser, once for each page; nothing in the
 * page makes it cheaper that we know of. The panels, map layers and code paths of an edit also run for the first time.
 */
async function expectSteadyRounds(round: () => Promise<void>, stalls: Stalls) {
    await round();
    const warmUp = structuredClone(stalls);
    for (const name of Object.keys(stalls)) stalls[name] = [];
    for (let i = 0; i < ROUNDS; i++) await round();

    const measured = JSON.stringify({ warmUp, rounds: stalls });
    test.info().annotations.push({ type: 'measured', description: measured });
    for (const [name, rounds] of Object.entries(stalls)) {
        const median = [...rounds].sort((a, b) => a - b)[Math.floor(rounds.length / 2)]!;
        expect(median, `${name}: ${measured}`).toBeLessThan(MAX_MEDIAN_STALL_MS);
        expect(Math.max(...warmUp[name]!, ...rounds), `${name}: ${measured}`).toBeLessThan(stallLimit(250));
    }
}

/** Chooses the point halfway along the trip by pressing the graph, and gives the keyboard to the point's control. */
async function chooseMiddlePoint(page: Page) {
    await plot(page).scrollIntoViewIfNeeded();
    const box = (await plot(page).boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(page.locator('[data-edit="readout"]')).toContainText(/Punkt (49|50)\s\d{3} av/);
    await page.locator('[data-edit="point"]').focus();
}

test.describe('big files', () => {
    // The generated tracks: exactly 100,000 points (no warning) and 100,001 (the warning). Made
    // once, when this file's tests start (not when it is loaded, which every worker does), and
    // removed when they are done.
    let generated: ReturnType<typeof generateFixtures>;
    test.beforeAll(() => void (generated = generateFixtures(['big', 'big-spiked', 'over-limit'])));
    test.afterAll(() => generated.remove());

    for (const pointer of ['mouse', 'touch'] as const) {
        test('100,000 points keep drag previews responsive with ' + pointer, async ({ browser, baseURL }) => {
            const context = await browser.newContext({
                baseURL,
                hasTouch: pointer === 'touch',
                viewport: { width: 1280, height: 850 },
            });
            try {
                const page = await context.newPage();
                await openPage(page);
                await page.getByLabel(ZONE).setInputFiles(generated.path('big'));
                await mapReady(page);
                const button = (name: string) => page.locator('[data-edit="' + name + '"]');
                await button('toggle').click();
                const box = (await plot(page).boundingBox())!;
                await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
                await expect(button('readout')).toContainText('Punkt');
                const point = await inViewer(page, async (v) => {
                    const map = v.getMap();
                    const selected = map
                        .getSource('trip-edit')
                        .serialize()
                        .data.features.find((f: { properties: { role: string } }) => f.properties.role === 'selected');
                    map.jumpTo({ center: selected.geometry.coordinates, zoom: 19 });
                    await new Promise<void>((resolve) => map.once('idle', () => resolve()));
                    const canvas = map.getCanvas(),
                        bounds = canvas.getBoundingClientRect();
                    // From dispatch to the next frame opportunity. This includes input handlers and time waiting for the frame.
                    const times: number[] = [];
                    map.getCanvasContainer().addEventListener(
                        'pointermove',
                        () => {
                            const start = performance.now();
                            requestAnimationFrame(() => times.push(performance.now() - start));
                        },
                        true,
                    );
                    Object.assign(window, { dragSamples: times });
                    return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
                });
                const client = await context.newCDPSession(page);
                for (const mode of ['select', 'translate', 'freehand']) {
                    if (mode === 'translate') await button('tool-translate').click();
                    if (mode === 'freehand') {
                        await button('tool-freehand').click();
                        await expect(button('tool-freehand')).not.toHaveAttribute('aria-busy', 'true');
                        await expect(button('tool-freehand')).toHaveAttribute('aria-pressed', 'true');
                    }
                    const at = async (type: 'touchStart' | 'touchMove' | 'touchEnd', i: number) => {
                        const x = point.x + i * 6,
                            y = point.y - Math.sin(i / 5) * 48;
                        if (pointer === 'touch')
                            await client.send('Input.dispatchTouchEvent', {
                                type,
                                touchPoints: type === 'touchEnd' ? [] : [{ x, y, id: 1 }],
                            });
                        else if (type === 'touchStart') {
                            await page.mouse.move(x, y);
                            await page.mouse.down();
                        } else if (type === 'touchEnd') await page.mouse.up();
                        else await page.mouse.move(x, y);
                    };
                    await at('touchStart', 0);
                    await page.evaluate(() => {
                        (window as unknown as { dragSamples: number[] }).dragSamples.length = 0;
                    });
                    for (let i = 1; i <= 24; i++) await at('touchMove', i);
                    if (mode === 'translate') {
                        const shift = await inViewer(page, (v) =>
                            v.getMap().getPaintProperty('trip-edit-legs', 'line-translate'),
                        );
                        expect(shift[0]).toBeGreaterThan(100);
                    }
                    await page.keyboard.press('Escape');
                    await at('touchEnd', 24);
                    const samples = await page.evaluate(
                        () => (window as unknown as { dragSamples: number[] }).dragSamples,
                    );
                    expect(samples.length).toBeGreaterThan(8);
                    const median = samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
                    console.log(pointer, mode, 'median input to frame', median.toFixed(1), 'ms');
                    expect(median).toBeLessThan(stallLimit(100));
                    await expect(button('undo')).toBeDisabled();
                }
            } finally {
                await context.close();
            }
        });
    }

    test('box selection on 100,000 points keeps the number of drawn handles bounded', async ({ page }) => {
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(generated.path('big'));
        await mapReady(page);
        await page.locator('[data-edit="toggle"]').click();
        // Clear the left edge before starting a full-width box in the corner of the map.
        await page.locator('[data-edit="more"][aria-expanded="true"]').click();
        await expect(page.locator('[data-edit="side"]')).toHaveAttribute('inert', '');
        const bounds = await inViewer(page, (v) => {
            const map = v.getMap();
            const rect = map.getCanvas().getBoundingClientRect();
            const container = map.getCanvasContainer();
            // Measure synchronous pointer work, including the release scan and GeoJSON handoff.
            const samples: number[] = [];
            for (const type of ['pointermove', 'pointerup']) {
                let start = 0;
                container.addEventListener(
                    type,
                    () => {
                        start = performance.now();
                    },
                    true,
                );
                container.addEventListener(type, () => samples.push(performance.now() - start));
            }
            Object.assign(window, { boxSamples: samples });
            return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
        });
        const stalls: Stalls = { move: [], release: [] };
        await expectSteadyRounds(async () => {
            await page.mouse.move(bounds.left + 16, bounds.top + 20);
            await page.mouse.down();
            await page.mouse.move(bounds.right - 12, bounds.bottom - 16, { steps: 20 });
            await expect(page.locator('.selection-box')).toBeVisible();
            await page.mouse.up();
            const summary = page.locator('[data-edit="selection-count"][role="status"]');
            await expect(summary).toBeVisible();
            const picked = Number((await summary.innerText()).replace(/\D/g, ''));
            expect(picked).toBeGreaterThan(1000);
            const handles = await inViewer(
                page,
                (v) => v.getMap().getSource('trip-edit').serialize().data.features.length,
            );
            expect(handles).toBeLessThanOrEqual(304);
            const samples = await page.evaluate(() =>
                (window as unknown as { boxSamples: number[] }).boxSamples.splice(0),
            );
            stalls.release!.push(samples.pop()!);
            stalls.move!.push(Math.max(...samples));
            await page.keyboard.press('Escape');
            await expect(summary).toBeHidden();
        }, stalls);
        console.log('box selection', JSON.stringify(stalls));
    });

    test('two rapid drags on 100,000 points both survive the worker reply', async ({ page }) => {
        // Hold just the first edit reply until the second drag starts, even on a fast machine.
        await page.addInitScript(() => {
            window.Worker = class extends Worker {
                constructor(url: string | URL, options?: WorkerOptions) {
                    super(url, options);
                    if (!String(url).includes('parse.worker')) return;
                    const resume = new Promise<void>((resolve) =>
                        document.addEventListener('second-drag', () => resolve(), { once: true }),
                    );
                    this.addEventListener('message', (event) => {
                        if (!event.data.result?.ok || !event.data.result.track?.edit?.undo) return;
                        event.stopImmediatePropagation();
                        void resume.then(() => this.onmessage?.(event));
                    });
                }
            };
        });
        await openPage(page);
        await page.getByLabel(ZONE).setInputFiles(generated.path('big'));
        await mapReady(page);
        await page.locator('[data-edit="toggle"]').click();
        const box = (await plot(page).boundingBox())!;
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await expect(page.locator('[data-edit="readout"]')).toContainText('Punkt');
        const places = await inViewer(page, async (v) => {
            const map = v.getMap();
            type Point = { properties: { role: string; index: number }; geometry: { coordinates: number[] } };
            const handles = (): Point[] =>
                map
                    .getSource('trip-edit')
                    .serialize()
                    .data.features.filter((p: Point) => p.properties.role);
            const selected = handles().find((p) => p.properties.role === 'selected')!;
            map.jumpTo({ center: selected.geometry.coordinates, zoom: 19 });
            await new Promise<void>((resolve) => map.once('idle', () => resolve()));
            const rect = map.getCanvas().getBoundingClientRect();
            const at = (p: Point) => {
                const position = map.project(p.geometry.coordinates);
                return { x: position.x + rect.left, y: position.y + rect.top, index: p.properties.index };
            };
            const first = at(selected);
            const second = handles()
                .map(at)
                .find((p) => {
                    const distance = Math.hypot(p.x - first.x, p.y - first.y);
                    return distance >= 48 && distance <= 92;
                });
            if (!second) throw new Error('missing nearby handle');
            return [first, second] as const;
        });
        const [a, b] = places;
        await page.mouse.move(a.x, a.y);
        await page.mouse.down();
        await page.mouse.move(a.x + 30, a.y - 30);
        await page.mouse.up();
        await page.mouse.move(b.x, b.y);
        await page.mouse.down();
        await page.mouse.move(b.x - 30, b.y + 30);
        await page.evaluate(() => {
            document.dispatchEvent(new Event('second-drag'));
        });
        // Let the previous edit reach the map while this second point is still held.
        const marked = () =>
            inViewer(page, (v): number[] =>
                v
                    .getMap()
                    .getSource('trip-edit')
                    .serialize()
                    .data.features.flatMap(({ properties: p }: { properties: { marked: number; index: number } }) =>
                        p.marked ? [p.index] : [],
                    ),
            );
        await expect.poll(marked).toContain(a.index);
        await page.mouse.up();
        await expect.poll(marked).toEqual(expect.arrayContaining([a.index, b.index]));
    });

    test('100,000 points open without a warning, and the page stays responsive from the choice to the result', async ({
        page,
        baseURL,
    }) => {
        // The map's code is refused: this is the guarantee about reading and showing the numbers and the
        // graph, which the map must not be able to spoil (its own start is measured in the next test).
        // The trip view needs map-style even when the map itself cannot load.
        const mapScript = `/build/${buildManifest()['resources/js/map/index.ts']!.file}`;
        await page.route(
            (url) => url.pathname === mapScript,
            (route) => route.abort('aborted'),
        );
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await startProbe(page);

        await page.getByLabel(ZONE).setInputFiles(generated.path('big'));

        await expect(status(page)).toContainText('Åpnet big.gpx: 100\u00a0000 punkter.', {
            timeout: 30_000,
        });
        await expect(page.locator('[data-viewer="warning"]')).toHaveCount(0);
        // Distance within the manifest's tolerance (0.1 %), read back from the page's text.
        const km = facts.big!.facts.distanceM / 1000;
        await expect(totals(page, 'distance')).toHaveText(
            `${km.toLocaleString('nb', { maximumFractionDigits: 1 })} km`,
        );
        await expect(plot(page)).toBeVisible();
        // No stretch of the page's event loop was blocked for long, from the choice to the rendered result.
        // Measured here: the worker leaves a worst stretch of 10-25 ms; the same parse on the main thread
        // blocks it for about 170 ms. The limit sits between, with room for a slower machine.
        expect(await worstStall(page)).toBeLessThan(stallLimit(100));
        // The core looked for GPS spikes in the same open (about 4 ms more at 100,000 points, in the worker, so it
        // is inside the stall above) and found none in a clean walk: no panel.
        await expect(page.locator('[data-suggest="panel"]')).toHaveCount(0);
        // The graphs keep every peak but not every point: a few thousand vertices each, not 100,000.
        // The height graph and the speed graph (the file has times) are both there: the height in view, the speed a tab away.
        await expect(graphTab(page, 'speed')).toBeVisible();
        const vertices = await graph(page)
            .locator('path[data-run]')
            .evaluateAll((paths) =>
                paths.reduce((sum, p) => sum + (p.getAttribute('d')!.match(/[ML]/g) ?? []).length, 0),
            );
        expect(vertices).toBeGreaterThan(1000);
        expect(vertices).toBeLessThan(8000);
        // The refused map is said in words, and nothing but the refusal went wrong.
        await expect(page.locator('[data-map="failed"]')).toBeVisible();
        expect(problems.filter((problem) => !problem.includes(mapScript))).toEqual([]);
    });

    test('and the map starts for 100,000 points in one task that stays near what was measured', async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        const problems = watchForProblems(page, baseURL!);

        // kart3d makes its viewer for 100,000 points in one task, once, when a trip is shown. It was about 140 ms while
        // kart3d was given every point; with the route thinned first (`routeOf`), 30 loads on a laptop with
        // its GPU took 55-102 ms, median 65 (the first of a browser context 84-102). Docker, which draws in software,
        // measured 80-330, and 80-220 for the median of three. One sample cannot tell a second such task, or a doubling,
        // from a busy moment, so it is the median of three page loads that is held, with a cap of its own on each.
        const stalls: number[] = [];
        for (let visit = 0; visit < 3; visit++) {
            await openPage(page);
            await startProbe(page);
            await page.getByLabel(ZONE).setInputFiles(generated.path('big'));
            await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', {
                timeout: 30_000,
            });
            stalls.push(Math.round(await worstStall(page)));
            // The next load would cut off what the map still has on its way, which the watcher reports as failures.
            await mapSettled(page);
        }

        const measured = JSON.stringify(stalls);
        test.info().annotations.push({ type: 'measured', description: measured });
        expect([...stalls].sort((a, b) => a - b)[1], measured).toBeLessThan(stallLimit(300));
        expect(Math.max(...stalls), measured).toBeLessThan(stallLimit(600));
        expect(problems).toEqual([]);
    });

    test('every kind of edit of 100,000 points leaves the page responsive, and the map follows', async ({
        page,
        baseURL,
    }) => {
        // Six rounds of eight edits.
        test.setTimeout(120_000);
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await startProbe(page);
        await page.getByLabel(ZONE).setInputFiles(generated.path('big'));
        await mapReady(page);
        // The totals are the overview's: read before the tools take their place.
        const distance = await totals(page, 'distance').innerText();
        await page.locator('[data-edit="toggle"]').click();
        const drawn = () =>
            inViewer(page, (v) =>
                v
                    .getMap()
                    .getSource('kart3d-route')
                    .serialize()
                    .data.features[0].geometry.coordinates.reduce(
                        (sum: number, line: unknown[]) => sum + line.length,
                        0,
                    ),
            );
        // The map is given the track thinned to kart3d's own limit (80 ms a redraw at 100,000 points, 8 at 20,000).
        expect(await drawn()).toBeLessThanOrEqual(20_000);
        // What is measured is an edit, not the map's first tiles and contour lines arriving while it is made.
        await mapSettled(page);

        // Each step is one edit. Measured on a laptop (headless shell), the median of a kind: 7-30 ms with its GPU,
        // 12-98 in Docker, which draws in software. Without the thinning of the map's line it is 100-130 with the GPU for
        // all but the trims and the redo.
        const { stalls, step } = measuredEdits(page);
        const round = async () => {
            // The same point every round: Reset does not put the choice back in the middle.
            await chooseMiddlePoint(page);
            await step('nudge', () => page.keyboard.press('ArrowUp'), /flyttet 1 m nord/);
            await step('insert', () => page.keyboard.press('Insert'), /Nytt punkt/);
            await step('delete', () => page.keyboard.press('Delete'), /slettet/);
            await step('trim end', () => page.locator('[data-edit="trim-end"]').click(), /Slutten er kuttet/);
            await step('undo', () => page.keyboard.press('Control+z'), /Angret/);
            await step('redo', () => page.keyboard.press('Control+Shift+z'), /Gjort om/);
            await step('trim start', () => page.locator('[data-edit="trim-start"]').click(), /Starten er kuttet/);
            await step('reset', () => page.locator('[data-edit="reset"]').click(), /Tilbake til originalen/);
        };
        await expectSteadyRounds(round, stalls);
        // Back to the file as it was opened.
        await expect(page.locator('[data-edit="compare"]')).toHaveCount(0);
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        expect(await drawn()).toBeLessThanOrEqual(20_000);
        expect(problems).toEqual([]);
    });

    test('splitting and merging 100,000 points leaves the page responsive, and merging gives the distance back', async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(90_000);
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await startProbe(page);
        await page.getByLabel(ZONE).setInputFiles(generated.path('big'));
        await mapReady(page);
        const distance = await totals(page, 'distance').innerText();
        await page.locator('[data-edit="toggle"]').click();
        await plot(page).scrollIntoViewIfNeeded();
        const box = (await plot(page).boundingBox())!;
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await expect(page.locator('[data-edit="readout"]')).toContainText('Punkt');
        // The core measured 17 ms for a split and 14 for a merge of 100,000 points (cargo run --release -p turlink-core
        // --example edits); the page adds the answer's totals, graph and sections and, in the next frame, the map redraws
        // the thinned line of two parts. Medians measured on a laptop (headless shell): 14-28 ms with its GPU, 16-60
        // in Docker, which draws in software; 110-125 with the GPU without the thinning.
        const { stalls, step } = measuredEdits(page);
        await page.locator('[data-edit="point"]').focus();
        // The same four edits, ending where they began (the merge joins what the split cut), so a round can be repeated.
        const round = async () => {
            await step('split', () => page.keyboard.press('s'), /Sporet er delt etter punkt/);
            await expect(page.locator('[data-edit="compare"]')).toBeVisible();
            await step('undo split', () => page.keyboard.press('Control+z'), /Angret/);
            await step('split again', () => page.keyboard.press('s'), /Sporet er delt etter punkt/);
            await step('merge', () => page.keyboard.press('m'), /Delene er slått sammen/);
        };
        await expectSteadyRounds(round, stalls);
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        expect(problems).toEqual([]);
    });

    test(`${DRAW_POINTS.toLocaleString('en-US')} points drawn by quick clicks all become points, each with a computed height, and the page stays responsive`, async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(DRAW_TEST_TIMEOUT_MS);
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await startProbe(page);
        await page.getByRole('button', { name: 'Tegn en ny rute' }).click();
        await expect(page.locator('[data-map="host"]')).toHaveAttribute('data-map-phase', 'shown', { timeout: 30_000 });
        await expect
            .poll(() => inViewer(page, (v) => v.getState().ready && Boolean(v.getMap())), { timeout: 30_000 })
            .toBe(true);
        // Over Jotunheimen, where the fixture tiles have terrain, at a zoom where the points fit the map's canvas.
        await page.locator('[data-map="host"]').scrollIntoViewIfNeeded();
        await inViewer(page, (v) => v.getMap().jumpTo({ center: [8.743, 61.5215], zoom: 15 }));
        await inViewer(
            page,
            (v) => new Promise<void>((done) => (v.getMap().loaded() ? done() : v.getMap().once('idle', () => done()))),
        );
        await page.locator('[data-edit="tool-draw"]').click();
        const first = (await page.locator('[data-map="host"] canvas').first().boundingBox())!;
        await page.mouse.click(first.x + first.width / 2, first.y + first.height / 3);
        await expect(page.locator('[data-graphs="chart"]')).toBeVisible();
        await expect(page.locator('[data-viewer="status"]')).toContainText('1 punkt');
        const canvas = (await page.locator('[data-map="host"] canvas').first().boundingBox())!;
        expect(canvas).toEqual(first);
        await page.evaluate(() => ((window as unknown as { probe: Probe }).probe.worst = 0));

        // One click after the other, as fast as the page takes them, in a zigzag a few pixels at a time (so quick clicks
        // are close together: with the draw tool on, that is two points and not a zoom). Only the part of the canvas in the
        // window, and clear of kart3d's rail, compass and dock at its edges: a click on one of those is theirs, not a point.
        const view = page.viewportSize()!;
        const left = canvas.x + 120;
        const top = Math.max(canvas.y, 0) + 80;
        const width = Math.min(canvas.x + canvas.width, view.width) - left - 120;
        const height = Math.min(canvas.y + canvas.height, view.height) - top - 180;
        const started = performance.now();
        for (let firstPoint = 1; firstPoint < DRAW_POINTS; firstPoint += DRAW_BATCH_SIZE) {
            const count = Math.min(firstPoint + DRAW_BATCH_SIZE, DRAW_POINTS);
            for (let i = firstPoint - 1; i < count - 1; i++) {
                const x = left + ((i * 7) % width);
                const y = top + ((i * 5 + Math.floor((i * 7) / width) * 11) % height);
                await page.mouse.click(x, y);
            }
            // Give the hosted renderer a chance to drain the queue between bursts.
            await expect(status(page)).toContainText(`${count.toLocaleString('nb')} punkter`, { timeout: 30_000 });
        }
        const elapsed = performance.now() - started;

        const stall = await worstStall(page);
        // Measured on a laptop (headless shell): 3.1 s and 56–74 ms for 1,000 points.
        test.info().annotations.push({
            type: 'measured',
            description: JSON.stringify({ clicks: DRAW_POINTS, elapsed, stall }),
        });
        // SwiftShader stalled for 2.1 s in the Linux reproduction. CI checks progress at each batch and in total.
        if (!IS_GITHUB_ACTIONS) expect(stall, `worst stall ${stall} ms`).toBeLessThan(500);
        expect(elapsed, `${DRAW_POINTS} clicks in ${elapsed} ms`).toBeLessThan(MAX_DRAW_ELAPSED_MS);
        // EVERY point has a height from the terrain, marked as computed: read from the file the page would give, which is
        // what the core holds (not only that the highest point is known).
        await showOverview(page);
        // A figure, not the dash of an unknown one.
        await expect(totals(page, 'highest')).toContainText(/\d/);
        await expect(page.locator('[data-graph="computed-note"]')).toBeVisible();
        const [download] = await Promise.all([page.waitForEvent('download'), pressDownload(page)]);
        const gpx = readFileSync((await download.path())!, 'utf8');
        expect(gpx.match(/<trkpt /g)).toHaveLength(DRAW_POINTS);
        expect(gpx.match(/<ele>-?[\d.]+<\/ele>/g), 'a height on every point').toHaveLength(DRAW_POINTS);
        expect(gpx.match(/eleComputed="1"/g), 'every height marked as computed').toHaveLength(DRAW_POINTS);
        expect(gpx).not.toContain('<time>');
        // kart3d's hidden profile cannot read a pmtiles:// address; see draw.spec.ts.
        expect(problems.filter((problem) => !/Fetch API cannot load pmtiles:/.test(problem))).toEqual([]);
    });

    test('100,000 points with 20 GPS spikes: every answer carries the suggestions, and the page stays responsive', async ({
        page,
        baseURL,
    }) => {
        test.setTimeout(120_000);
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await startProbe(page);
        await page.getByLabel(ZONE).setInputFiles(generated.path('big-spiked'));
        await mapReady(page);
        const distance = await totals(page, 'distance').innerText();
        await page.locator('[data-edit="toggle"]').click();
        // The core offers at most 20 at a time: exactly 20 planted, so nothing is hidden behind "more".
        await expect(page.locator('[data-suggest="item"]')).toHaveCount(20);
        await expect(page.locator('[data-suggest="more"]')).toHaveCount(0);

        // From the press to the sentence in the live region (the worker's answer is in: edit, numbers, suggestions and
        // columns), beside the stall that `step` measures.
        const { stalls, step } = measuredEdits(page);
        const answers: Record<string, number[]> = {};
        const answered = async (name: string, press: () => Promise<void>, text: RegExp) => {
            const pressed = async () => {
                await page.evaluate(() => {
                    const w = window as unknown as { started: number; answered: number | null };
                    w.answered = null;
                    w.started = performance.now();
                    new MutationObserver((_, observer) => {
                        w.answered = performance.now() - w.started;
                        observer.disconnect();
                    }).observe(document.querySelector('[data-edit="announcement"]')!, {
                        childList: true,
                        characterData: true,
                        subtree: true,
                    });
                });
                await press();
            };
            await step(name, pressed, text);
            const ms = await page.evaluate(() => (window as unknown as { answered: number }).answered);
            (answers[name] ??= []).push(Math.round(ms));
        };

        // Turning one down: the same trip, 19 suggestions to measure again. It is not an edit that can be made again, so
        // it is one sample.
        await answered('turn one down', () => page.locator('[data-suggest="reject"]').first().click(), /Beholder/);
        await expect(page.locator('[data-suggest="item"]')).toHaveCount(19);
        expect(stalls['turn one down']![0], JSON.stringify(stalls)).toBeLessThan(stallLimit(100));
        delete stalls['turn one down'];
        // An edit of the trip itself: every suggestion is measured again against the new trip.
        // Each round ends where it began: the two nudges are one step (they merge), which the undo takes back.
        const round = async () => {
            await chooseMiddlePoint(page);
            await answered('nudge', () => page.keyboard.press('ArrowUp'), /flyttet 1 m nord/);
            await answered('nudge back', () => page.keyboard.press('ArrowDown'), /flyttet 1 m sør/);
            await answered('undo', () => page.keyboard.press('Control+z'), /Angret/);
            await answered(
                'accept all',
                () => page.locator('[data-suggest="accept-all"]').click(),
                /Fjernet alle forslag/,
            );
            await answered('undo accept all', () => page.keyboard.press('Control+z'), /Angret/);
        };
        // The page's own thread: nothing blocks it for long (the work is in the worker).
        await expectSteadyRounds(round, stalls);
        // And the answer comes in a time that a visitor does not notice as waiting.
        test.info().annotations.push({ type: 'measured', description: JSON.stringify(answers) });
        for (const [name, ms] of Object.entries(answers))
            expect(Math.max(...ms), `${name}: ${JSON.stringify(answers)}`).toBeLessThan(MAX_ANSWER_MS);
        // Back to the file as it was opened: every round took its own edits back.
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(distance);
        expect(problems).toEqual([]);
    });

    test('100,000 points: keeping the edits on the device does not stall the page, and they come back after a reload and go out as a file', async ({
        page,
        baseURL,
    }) => {
        const problems = watchForProblems(page, baseURL!);
        await openPage(page);
        await startProbe(page);
        await page.getByLabel(ZONE).setInputFiles(generated.path('big'));
        await mapReady(page);
        const distance = await totals(page, 'distance').innerText();
        await page.locator('[data-edit="toggle"]').click();
        await plot(page).scrollIntoViewIfNeeded();
        const box = (await plot(page).boundingBox())!;
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await expect(page.locator('[data-edit="readout"]')).toContainText('Punkt');
        const state = page.locator('[data-keep="state"]');
        const measured: Record<string, number> = {};

        // The first change of a file: the keeper writes the whole file once (9.6 MB, copied into IndexedDB by
        // the browser) a quarter of a second later. The stall is the worst stretch of the page's event loop over the whole
        // time, the write included; `firstWrite` is from the press to the page saying it is kept.
        const pressed = Date.now();
        await page.locator('[data-edit="trim-end"]').click();
        // The edit itself is measured by the tests above: wait until it is shown, and start the probe again, so that
        // what is measured next is what keeping it costs and not the edit.
        await expect(page.locator('[data-edit="compare"]')).toBeVisible();
        await page.evaluate(() => ((window as unknown as { probe: Probe }).probe.worst = 0));
        await expect(state).toContainText('Lagret på denne enheten', { timeout: 15_000 });
        measured.firstWrite = Date.now() - pressed;
        measured.stallFirstWrite = Math.round(await worstStall(page));

        // Later changes write the journal only: 40 bytes a call. (This stall includes the undo and the redo, which
        // are edits of 100,000 points on their own: 40-60 ms; the write is the 4-7 ms measured above.)
        await page.evaluate(() => ((window as unknown as { probe: Probe }).probe.worst = 0));
        await page.locator('[data-edit="undo"]').click();
        await page.locator('[data-edit="redo"]').click();
        await page.waitForTimeout(1500);
        await expect(state).toContainText('Lagret på denne enheten');
        measured.stallJournal = Math.round(await worstStall(page));
        await showOverview(page);
        const edited = await totals(page, 'distance').innerText();
        expect(edited).not.toBe(distance);

        // Time until the restored journal is usable in Edit, before switching to Overview for the totals.
        await page.reload();
        await expect(page.locator('[data-keep="offer"]')).toBeVisible();
        const restoring = Date.now();
        await page.locator('[data-keep="restore"]').click();
        await expect(page.locator('[data-edit="undo"]')).toBeEnabled({ timeout: 30_000 });
        measured.restore = Date.now() - restoring;
        await mapReady(page);
        await showOverview(page);
        await expect(totals(page, 'distance')).toHaveText(edited);

        // The file: from the press to the browser's download, built from the core's memory. (The dialog is open first, so
        // the time is the file's and not the dialog's.)
        await openExport(page);
        await startProbe(page);
        const writing = Date.now();
        const [download] = await Promise.all([page.waitForEvent('download'), pressDownload(page)]);
        measured.export = Date.now() - writing;
        measured.stallExport = Math.round(await worstStall(page));
        measured.exportBytes = (await import('node:fs')).statSync((await download.path())!).size;

        test.info().annotations.push({ type: 'measured', description: JSON.stringify(measured) });
        // What was measured is in the annotation of the run. The limits have room for a
        // slower machine, and what they pin is that nothing in keeping, restoring or exporting is a freeze.
        expect(measured.stallFirstWrite, JSON.stringify(measured)).toBeLessThan(stallLimit(100));
        expect(measured.stallJournal, JSON.stringify(measured)).toBeLessThan(stallLimit(100));
        expect(measured.stallExport, JSON.stringify(measured)).toBeLessThan(stallLimit(100));
        expect(measured.firstWrite, JSON.stringify(measured)).toBeLessThan(5000);
        expect(measured.restore, JSON.stringify(measured)).toBeLessThan(5000);
        expect(measured.export, JSON.stringify(measured)).toBeLessThan(3000);
        expect(problems).toEqual([]);
    });

    test('100,001 points open with a warning, and are still shown', async ({ page }) => {
        await openPage(page);

        await page.getByLabel(ZONE).setInputFiles(generated.path('over-limit'));

        await expect(page.locator('[data-viewer="warning"]')).toHaveText(
            'Denne filen har mange punkter (100\u00a0001). Den vises, men kan føles treg.',
            { timeout: 30_000 },
        );
        await expect(totals(page, 'distance')).toBeVisible();
        await expect(plot(page)).toBeVisible();
    });
});
