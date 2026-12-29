// The bar and the sheets of a route that is followed (`docs/map-screen.md`, R27), as the specs read and press them.
import { expect, type Page } from '@playwright/test';

/** The bar with the route's half and the walk's. */
export const bar = (page: Page) => page.getByTestId('map-pair');

/** What the route's half says of the person: on it, how far from it, or how far to the goal. */
export const says = async (page: Page) =>
    ((await page.getByTestId('map-follow-state').textContent()) ?? '').replace(/\u00a0/g, ' ').trim();

/** Opens the sheet of a half, if it is not open. */
export async function openHalf(page: Page, half: 'route' | 'walk') {
    if ((await page.getByTestId(`map-${half}-sheet`).count()) === 0) await page.getByTestId(`map-pair-${half}`).click();
    await expect(page.getByTestId(`map-${half}-sheet`)).toBeVisible();
}

/** Metres from "950 m …" or "1,4 km …"; `NaN` for anything else. */
export function metresOf(text: string): number {
    const found = /^([\d,]+)\s(m|km)\b/.exec(text.replace(/\u00a0/g, ' ').trim());
    return found ? Number(found[1]!.replace(',', '.')) * (found[2] === 'km' ? 1000 : 1) : Number.NaN;
}

/** How far it is along the route to its start and to its end, from the route's sheet, which has to be open. */
export async function ends(page: Page): Promise<[number, number]> {
    const read = async (end: 'start' | 'end') =>
        metresOf((await page.getByTestId(`map-goal-${end}`).locator('strong').textContent()) ?? '');
    return [await read('start'), await read('end')];
}

/** Presses Stop following, which is in the route's sheet. */
export async function stopFollowing(page: Page) {
    await openHalf(page, 'route');
    await page.getByTestId('map-follow-stop').click();
    await expect(bar(page)).toHaveCount(0);
}

/** Opens the finder, also where the bar of a followed route has the place of its button: it is in the menu then. */
export async function openFinder(page: Page) {
    const following = (await bar(page).count()) > 0;
    if (following) await page.getByTestId('map-menu').click();
    // The dock's own button may still be on its way out.
    await (following ? page.getByTestId('map-menu-dialog') : page).getByTestId('map-find').click();
}
