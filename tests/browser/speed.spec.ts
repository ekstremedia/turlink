// The speed budget: how long it takes from pressing "Try the example trip" to a usable preview of it.
//
// "Usable" is what a visitor can act on: the totals are written and the height graph's line is drawn (the page's own
// SVG, so no WebGL, which is software-rendered in the test browser and would measure the graphics stack and not the
// page). The press is the click event reaching the page; the end is the animation frame in which both are there. It
// covers the example file's fetch, the WebAssembly module's fetch and compile, the worker reading the file, the spike
// search and the render: everything the page does between a press and a trip it can show. The map's own start is
// reported beside it and not pinned (it is MapLibre's and the GPU's).
//
// Timing tests run in their own project (playwright.config.ts: `speed`), alone and after the others, as `big.spec.ts`
// does, with the median of five visits (each a fresh page in one browser, the files in its cache, as for a visitor who
// comes back; a first visit that is not counted warms the server and the cache). Two limits, and which one `make verify`
// enforces:
//   - by default, and so in `make verify` and CI: three times the pin (174 ms). This is a noise allowance and not the
//     budget: a regression to that fails on any machine, quiet or not, but a smaller one passes.
//   - strict (`TURLINK_BUDGET=strict`): the pin itself, the measure plus a tenth (58 ms, rounded up). A machine that
//     is doing other work moves a number of 50 ms by more than a tenth, so this is for a quiet machine, as the pin was
//     measured on, and is run by hand before a release.
//
// To measure again: `TURLINK_BUDGET=report npx playwright test tests/browser/speed.spec.ts --project=speed --no-deps`
// prints the five numbers and the median of the run; change PIN_MS and the comment under it if the median moved for a
// reason.
import { expect, test } from '@playwright/test';
import { openPage } from './support';

/**
 * The pin, in milliseconds: the median of five, press to usable preview, measured with the release server and the
 * example trip in the Docker stack's headless Chromium on a laptop: 52 ms, and the pin is a tenth above it,
 * ceil(1.1 x 52) = 58. The visits of one run spread by more than a tenth (37 to 59 ms), which is why the median of five
 * is what is compared, and why `make verify` enforces three times the pin (174 ms) and only
 * `TURLINK_BUDGET=strict` the pin itself: see the top of the file.
 *
 * Beside it the same runs timed the map's phase going to `shown` (kart3d's viewer made, 98 to 134 ms after the press);
 * the lab number for the map's 2D preview on a Mac with WebGL on the GPU, which waits for the first drawn frame, was
 * 299 to 347 ms. Those are the map's and are not pinned here.
 */
const PIN_MS = 58;

const RUNS = 5;
const MODE = process.env.TURLINK_BUDGET ?? '';
const LIMIT_MS = MODE === 'strict' ? PIN_MS : PIN_MS * 3;

/** One visit: a fresh page, the example pressed, and the milliseconds until the preview is usable (and the map's own phase). */
async function visit(page: import('@playwright/test').Page) {
    await openPage(page);
    // Everything the page asks for at the start has arrived: the press is then alone, as a visitor's is after reading the page.
    await page.waitForLoadState('networkidle');
    return page.evaluate(
        () =>
            new Promise<{ usable: number; map: number | null }>((resolve) => {
                const button = [...document.querySelectorAll('button')].find((candidate) =>
                    /eksempel/i.test(candidate.textContent ?? ''),
                )!;
                let start = 0;
                let usable: number | null = null;
                const ready = () =>
                    Boolean(document.querySelector('[data-total="distance"] dd')?.textContent?.trim()) &&
                    Boolean(document.querySelector('[data-graph-id="elevation"] path[data-run]')?.getAttribute('d'));
                const poll = () =>
                    requestAnimationFrame(() => {
                        const now = performance.now() - start;
                        if (usable === null && ready()) usable = now;
                        const shown =
                            document.querySelector('[data-map="host"]')?.getAttribute('data-map-phase') === 'shown';
                        if (usable !== null && (shown || now > usable + 5000)) {
                            resolve({ usable, map: shown ? now : null });
                        } else poll();
                    });
                button.addEventListener(
                    'click',
                    () => {
                        start = performance.now();
                        poll();
                    },
                    { capture: true, once: true },
                );
                button.click();
            }),
    );
}

test('from the press on the example to a usable preview takes what it was measured at, plus a tenth', async ({
    browser,
    baseURL,
}) => {
    const usable: number[] = [];
    const map: Array<number | null> = [];
    // One browser context, so the files are in its cache after the first visit, as for a visitor who comes back; the
    // first visit warms the server and the cache and is not counted.
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    for (let i = 0; i <= RUNS; i++) {
        const page = await context.newPage();
        const result = await visit(page);
        await page.close();
        if (i === 0) continue;
        usable.push(Math.round(result.usable));
        map.push(result.map === null ? null : Math.round(result.map));
    }
    await context.close();
    const median = [...usable].sort((a, b) => a - b)[Math.floor(RUNS / 2)]!;
    test.info().annotations.push({
        type: 'budget',
        description: `usable preview ${usable.join(', ')} ms, median ${median} ms (pin ${PIN_MS}); map shown ${map.join(', ')} ms`,
    });
    if (MODE === 'report')
        console.log(`usable preview ${usable.join(', ')} ms, median ${median} ms; map shown ${map.join(', ')} ms`);

    expect(median, `usable preview: ${usable.join(', ')} ms`).toBeLessThan(LIMIT_MS);
});
