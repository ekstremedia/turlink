// A visit with the keyboard alone, from the empty page to the downloaded file: no mouse click, no pointer move.
// This is what the page promises for everything outside the map's canvas: open a trip, read it on the graph, turn
// editing on, nudge a point, undo, accept a suggested fix and export, each reached with Tab and used with Enter,
// Space or the arrow keys.
//
// A native file picker cannot be driven by a test, so the one thing done by other means is the choice of the
// file itself: Playwright puts it into the input the keyboard has focused, which is what the picker would do.
import { expect, test, type Page } from '@playwright/test';
import { fixture, openPage, status, totals, watchForProblems, ZONE } from './support';

test.setTimeout(90_000);

const tool = (page: Page, name: string) => page.locator(`[data-edit="${name}"]`);
const focused = (page: Page) => page.locator(':focus');

/**
 * Presses Tab (Shift+Tab with `back`) until the focus is on an element that matches `selector`, and returns how many
 * presses it took. A page whose control cannot be reached fails here, with the stops that were passed.
 */
async function tabTo(page: Page, selector: string, { back = false, limit = 120 } = {}) {
    const passed: string[] = [];
    for (let presses = 1; presses <= limit; presses++) {
        await page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
        const stop = await page.evaluate((selector) => {
            const element = document.activeElement as HTMLElement | null;
            return {
                matches: Boolean(element?.matches(selector)),
                label: `${element?.tagName.toLowerCase()}${element?.dataset?.edit ? `[${element.dataset.edit}]` : ''}`,
            };
        }, selector);
        if (stop.matches) return presses;
        passed.push(stop.label);
    }
    throw new Error(`${selector} cannot be reached by ${back ? 'Shift+' : ''}Tab. Passed: ${passed.join(', ')}`);
}

test('a trip is opened, read, corrected and exported with the keyboard alone', async ({ page, baseURL }) => {
    const problems = watchForProblems(page, baseURL!);
    await openPage(page);

    // 1. The way past the toolbar comes first, then the toolbar (home, help, language and theme), then the drop zone's own
    // file input, with the zone's name. The profile link is not a stop on a device that has not logged in.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Hopp til innholdet' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'TurLink, hjem' })).toBeFocused();
    expect(await tabTo(page, 'input[type="file"]')).toBe(4);
    await expect(focused(page)).toHaveAttribute('type', 'file');
    await expect(page.getByRole('button', { name: ZONE })).toBeFocused();
    await focused(page).setInputFiles(fixture('spikes-timed'));
    await expect(status(page)).toContainText('spikes-timed', { timeout: 30_000 });
    // The file is open and the keyboard did not lose its place: the next stop is on from the input.
    await expect(totals(page, 'distance')).toBeVisible();
    const distance = await totals(page, 'distance').textContent();

    // 2. The height graph is a slider: the arrow keys move its cursor, and the value is written out as text.
    await tabTo(page, '[data-graph-id="elevation"] [data-graph="plot"]');
    const plot = focused(page);
    const readout = page.locator('[data-graph="readout"]');
    await expect(readout).toHaveText(/\S/);
    const before = Number(await plot.getAttribute('aria-valuenow'));
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    expect(Number(await plot.getAttribute('aria-valuenow'))).toBeGreaterThan(before);
    await expect(plot).toHaveAttribute('aria-valuetext', /\d/);
    // The reading beside the tabs says the same distance and value, in few characters: the sentence is for the slider.
    await expect(readout).toHaveText(/\d.* · .*\d/);
    const sentence = (await plot.getAttribute('aria-valuetext'))!;
    expect(sentence).toContain((await readout.textContent())!.split(' · ')[0]!);

    // 3. Editing is turned on with the switch, by Space.
    await tabTo(page, '[data-edit="toggle"]', { back: true });
    await page.keyboard.press('Space');
    await expect(tool(page, 'toggle')).toHaveAttribute('aria-pressed', 'true');

    // 4. A key on the graph picks the point there (a pointer press would too): forward to the graph and back to the
    // selected point's tools. The graph is after the toolbar and the map in the order of the page.
    await tabTo(page, '[data-graph-id="elevation"] [data-graph="plot"]');
    await page.keyboard.press('ArrowRight');
    await tabTo(page, '[data-edit="point"]', { back: true });
    await expect(tool(page, 'readout')).toContainText(/Punkt \d/);

    // 5. The arrow keys on the point's group nudge it, one metre each; the page says what it did, and the keyboard's
    // place is still on the group when the edit is done.
    const point = tool(page, 'point');
    await page.keyboard.press('ArrowRight');
    await expect(tool(page, 'announcement')).toContainText(/flyttet 1 m øst\./);
    await expect(point).toBeFocused();
    await expect(tool(page, 'undo')).toBeEnabled();

    // 6. Undo is a key, and a button: it takes the nudge back, and the focus stays where it was.
    await page.keyboard.press('Control+z');
    await expect(tool(page, 'announcement')).toContainText('Angret');
    await expect(tool(page, 'undo')).toBeDisabled();
    await expect(point).toBeFocused();

    // 7. The spikes found in the trip are listed, and "Remove" is a button with a name that says which one.
    const accept = page.locator('[data-suggest="item"] [data-suggest="accept"]').first();
    await tabTo(page, '[data-suggest="accept"]');
    await expect(accept).toBeFocused();
    await expect(accept).toHaveAccessibleName(/Fjern punkt/);
    await page.keyboard.press('Enter');
    // The overview's totals are not drawn while editing: the comparison says what the removal did to the distance.
    const compare = page.locator('[data-edit="compare"] [data-compare="distance"]');
    await expect(compare.locator('[data-compare-cell="original"]')).toHaveText(distance!);
    await expect(compare.locator('[data-compare-cell="edited"]')).not.toHaveText(distance!);
    // The suggestion that was used is gone and so is the button the focus was on: the focus did not fall to the top.
    await expect(focused(page)).not.toHaveJSProperty('tagName', 'BODY');
    await expect(tool(page, 'undo')).toBeEnabled();

    // 8. Export: the toolbar's button opens the dialog (Enter), the download button in it is reached by Tab and pressed
    // with Enter, and gives a GPX file.
    await tabTo(page, '[data-tool="export"]', { back: true });
    await page.keyboard.press('Enter');
    await expect(page.locator('dialog[open]')).toBeVisible();
    await tabTo(page, '[data-export="button"]');
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
    expect(download.suggestedFilename()).toMatch(/\.gpx$/);
    await expect(page.locator('[data-export="announcement"]')).toContainText(/\S/);

    expect(problems).toEqual([]);
});
