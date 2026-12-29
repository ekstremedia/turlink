// Looking at a movement of the page halfway, for the specs that run with the motion on.
import { expect, type Locator, type Page } from '@playwright/test';

/** Hold the very first frame after a press, before a slow map redraw can outlast the whole transition. */
export const pressAndHold = (button: Locator, fraction = 0.5) =>
    button.evaluate(async (element, fraction) => {
        (element as HTMLElement).click();
        await new Promise(requestAnimationFrame);
        for (const animation of document.getAnimations()) {
            animation.pause();
            animation.currentTime = Number(animation.effect!.getComputedTiming().duration) * fraction;
        }
    }, fraction);

/**
 * Stops every animation of the page at half its length, so that "halfway" is a state and not a race with the machine.
 * `release` lets them run again.
 */
export async function halfway(page: Page) {
    await expect
        .poll(() =>
            page.evaluate(() => {
                const running = document.getAnimations();
                for (const animation of running) {
                    animation.pause();
                    animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 2;
                }
                return running.length;
            }),
        )
        .toBeGreaterThan(0);
}
/** Lets what `halfway` stopped run to its end. */
export const release = (page: Page) =>
    page.evaluate(() => document.getAnimations().forEach((animation) => animation.play()));
