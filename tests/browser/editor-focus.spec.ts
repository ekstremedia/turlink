// Where the focus goes in the GPX tool when the button that was pressed goes away or turns itself off (WCAG 2.4.3), and what is
// said of it (4.1.3), with the keyboard alone. The rules are those of `resources/js/focus.ts`. Each state that is opened on the
// way is judged as the page is (`judge`): its stops, its names, its contrast and axe.
import { expect, test, type Page } from '@playwright/test';
import { axeViolations, faults, judge, tabThrough } from './accessibility';
import { fixture, graph, mapReady, mapStill, openPage, openTrip, plot, showEditing } from './support';

test.setTimeout(90_000);

const edit = (page: Page, name: string) => page.locator(`[data-edit="${name}"]`);
const project = (page: Page, name: string) => page.locator(`[data-project="${name}"]`);
const title = (page: Page) => page.locator('#gpx-trip-title');

/** Presses a button with the keyboard, as somebody does who cannot see where a mouse is. */
async function enter(page: Page, selector: string) {
    const button = page.locator(selector);
    // A button that waits for the work before it takes no focus, and Enter would press the one that has it.
    await expect(button).toBeEnabled();
    await button.focus();
    await expect(button).toBeFocused();
    await page.keyboard.press('Enter');
}

test.describe('opening and the dialogs', () => {
    test('an opened trip takes the focus to its title, from the example and from a new file', async ({ page }) => {
        await openPage(page);
        await enter(page, '[data-open="example"]');
        await mapReady(page);
        await expect(title(page)).toBeFocused();
        // A file chosen from the menu while a trip is open gives the focus back to the menu's button, as the menu does.
        await enter(page, '[data-tool="files"]');
        await expect(page.locator('dialog[open]')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('[data-tool="files"]')).toBeFocused();
    });

    test('Help, opened from the file menu, gives the focus back to the menu’s button', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await enter(page, '[data-tool="files"]');
        await enter(page, 'dialog[open] [data-menu="help"]');
        await expect(page.locator('dialog[open] [data-tool="help-example"]')).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(page.locator('[data-tool="files"]')).toBeFocused();
    });

    test('the pictures of a route take the focus, keep it while one is made, and say that it is ready', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await enter(page, '[data-tool="export"]');
        await enter(page, 'dialog[open] [data-export="more"]');
        const choices = page.getByTestId('route-files');
        await expect(choices.locator('button:focus')).toHaveCount(1);
        await judge(page, 'the pictures of a route', { dialog: true });
        const said = choices.locator('[data-export="done"]');
        await expect(said).toHaveText('');
        const download = page.waitForEvent('download');
        await enter(page, '[data-export="svg"]');
        await download;
        await expect(said).toContainText('Lastet ned');
        await expect(page.locator('[data-export="svg"]')).toBeFocused();
    });

    test('a project is saved with no false word, marked as the open one, and deleted without losing the focus', async ({
        page,
    }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        // Every alert that ever had words, also one that was gone again at once.
        await page.evaluate(() => {
            const heard = ((window as unknown as { heard: string[] }).heard = []) as string[];
            new MutationObserver(() => {
                for (const one of document.querySelectorAll('[role="alert"]'))
                    if (one.checkVisibility() && one.textContent!.trim()) heard.push(one.textContent!.trim());
            }).observe(document.body, { subtree: true, childList: true, characterData: true });
        });
        await enter(page, '[data-tool="files"]');
        await enter(page, 'dialog[open] [data-menu="save-as"]');
        await project(page, 'name').fill('Min tur');
        await page.keyboard.press('Enter');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        expect(await page.evaluate(() => (window as unknown as { heard: string[] }).heard)).toEqual([]);

        await enter(page, '[data-tool="files"]');
        await enter(page, 'dialog[open] [data-menu="open"]');
        await expect(project(page, 'open')).toHaveAttribute('aria-current', 'true');
        await judge(page, 'the projects', { dialog: true, fewest: 1 });
        await enter(page, '[data-project="remove"]');
        await expect(project(page, 'cancel')).toBeFocused();
        await judge(page, 'deleting a project', { dialog: true, fewest: 1 });
        await project(page, 'cancel').focus();
        await page.keyboard.press('Enter');
        await expect(project(page, 'remove')).toBeFocused();
        await page.keyboard.press('Enter');
        await enter(page, '[data-project="confirm-remove"]');
        await expect(project(page, 'pick')).toBeFocused();
    });
});

test.describe('editing', () => {
    test.beforeEach(async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await showEditing(page);
        await mapStill(page);
    });

    /** Chooses the next point with the graph's arrow keys. */
    async function choosePoint(page: Page) {
        await plot(page).focus();
        await page.keyboard.press('ArrowRight');
        await expect(edit(page, 'point')).toBeVisible();
    }

    test('the map alone keeps the focus on its history when the last step is used, and says what was done', async ({
        page,
    }) => {
        await choosePoint(page);
        await enter(page, '[data-edit="delete"]');
        await page.keyboard.press('Control+k');
        await page.getByRole('searchbox').fill('Bare kart');
        await page.keyboard.press('Enter');
        await expect(graph(page)).toBeHidden();
        const said = edit(page, 'map-announcement');
        await enter(page, '[data-edit="map-undo"]');
        await expect(edit(page, 'map-undo')).toBeDisabled();
        await expect(edit(page, 'map-redo')).toBeFocused();
        await expect(said).toHaveText(/Angret/);
        await page.keyboard.press('Enter');
        await expect(edit(page, 'map-redo')).toBeDisabled();
        await expect(edit(page, 'map-undo')).toBeFocused();
        await expect(said).toHaveText(/Gjort om/);
        await judge(page, 'the map alone');
        // The way back goes with its button, and the keyboard moves on to the map's tools.
        await enter(page, '[data-edit="panels"]');
        await expect(graph(page)).toBeVisible();
        await expect(edit(page, 'tool-select')).toBeFocused();
    });

    test('the next and the previous point are said', async ({ page }) => {
        await choosePoint(page);
        const said = edit(page, 'announcement');
        await edit(page, 'point').focus();
        await page.keyboard.press('PageDown');
        const first = (await edit(page, 'point-number').textContent())!.trim();
        await expect(said).toHaveText(first);
        await page.keyboard.press('PageDown');
        await expect(said).not.toHaveText(first);
        await expect(said).toHaveText((await edit(page, 'point-number').textContent())!.trim());
    });

    test('a place is added, moved and removed from the keyboard, and each is said', async ({ page }) => {
        await enter(page, '[data-testid="add-place"]');
        await expect(page.getByTestId('kind-water')).toBeVisible();
        expect(await axeViolations(page)).toEqual([]);
        await enter(page, '[data-testid="kind-water"]');
        const canvas = page.locator('.map-host canvas').first();
        await expect(canvas).toBeFocused();
        await expect(canvas).toHaveAccessibleDescription(/Trykk på kartet/);
        // After the map come its one button, for moving it, and then the bar: nothing of the panel behind it.
        await page.keyboard.press('Tab');
        await expect(page.getByTestId('trip-pad-switch')).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(page.getByTestId('placing-place').locator(':focus')).toHaveCount(1);
        expect(faults(await tabThrough(page, { from: 'top' }))).toEqual([]);
        await canvas.focus();
        await page.keyboard.press('Enter');
        const row = page.getByTestId('manage-water');
        await expect(row).toBeVisible();
        await expect(canvas).toBeFocused();
        const said = edit(page, 'announcement');
        await expect(said).toHaveText('Stedet er lagt til');
        await enter(page, '[data-testid="manage-water"]');
        await judge(page, 'the form of a place');
        await enter(page, '[data-testid="move-place"]');
        await expect(canvas).toBeFocused();
        await page.keyboard.press('ArrowRight');
        await mapStill(page);
        await enter(page, '[data-testid="place-done"]');
        await expect(row).toBeFocused();
        await expect(said).toHaveText('Stedet er flyttet');
        await enter(page, '[data-testid="manage-water"]');
        await enter(page, '[data-testid="remove-place"]');
        await expect(page.getByTestId('manage-water')).toHaveCount(0);
        await expect(page.locator(':focus')).toHaveCount(1);
        await expect(page.locator('body:focus')).toHaveCount(0);
    });

    test('with its movement on, a moved place gives the keyboard back to its row, and one left as it was closes', async ({
        page,
    }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await enter(page, '[data-testid="add-place"]');
        await enter(page, '[data-testid="kind-water"]');
        await page.keyboard.press('Enter');
        const row = page.getByTestId('manage-water');
        await expect(row).toBeVisible();
        await enter(page, '[data-testid="manage-water"]');
        await enter(page, '[data-testid="move-place"]');
        await page.keyboard.press('ArrowRight');
        await mapStill(page);
        await enter(page, '[data-testid="place-done"]');
        await expect(row).toBeFocused();
        await page.keyboard.press('Enter');
        await enter(page, '[data-testid="update-place"]');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
        await expect(row).toBeFocused();
        await expect(page.getByRole('alert').filter({ hasText: /./ })).toHaveCount(0);
    });

    test('the tool search says how many it found, and that it found none', async ({ page }) => {
        await page.keyboard.press('Control+k');
        const found = page.locator('dialog[open] .tool-found');
        await page.getByRole('searchbox').fill('punkt');
        await expect(found).toHaveText(/\d+/);
        await judge(page, 'the tool search', { dialog: true });
        await page.getByRole('searchbox').fill('xyzzy');
        await expect(found).toHaveText(/Ingen/);
    });
});

test.describe('the routes of a drawing', () => {
    test('their menu keeps the focus through copy, paste, back and delete', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'two-segments');
        await showEditing(page);
        await mapStill(page);
        await enter(page, '[data-edit="tool-translate"]');
        await enter(page, '[data-edit="route-menu"]');
        await expect(edit(page, 'route-copy')).toBeVisible();
        await judge(page, 'the routes');
        await enter(page, '[data-edit="route-copy"]');
        await enter(page, '[data-edit="route-paste"]');
        await expect(edit(page, 'route-menu')).toBeFocused();
        await page.keyboard.press('Enter');
        const back = edit(page, 'route-previous');
        await back.focus();
        while (await back.isEnabled()) await page.keyboard.press('Enter');
        await expect(edit(page, 'route-next')).toBeFocused();
        await enter(page, '[data-edit="route-delete"]');
        await expect(page.locator('body:focus')).toHaveCount(0);
        await expect(page.locator('.drawing-dock button:focus')).toHaveCount(1);
    });
});

test.describe('editing on a small phone', () => {
    test.use({ viewport: { width: 320, height: 640 }, hasTouch: true });

    test('nothing that takes the focus is behind "Done" at the foot of the panel', async ({ page }) => {
        await openPage(page);
        await openTrip(page, 'loop');
        await showEditing(page);
        await judge(page, 'editing at 320 px');
    });
});

test('a file with no heights is read and edited with the arrow keys too', async ({ page }) => {
    await openPage(page);
    await page.getByLabel(/Velg GPX-fil/).setInputFiles(fixture('no-heights'));
    await mapReady(page);
    await showEditing(page);
    const slider = page.getByRole('slider', { name: /./ }).first();
    await slider.focus();
    await page.keyboard.press('ArrowRight');
    await expect(edit(page, 'point')).toBeVisible();
});
