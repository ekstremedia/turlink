// Looking at a movement of the page halfway, for the specs that run with the motion on.
import { expect, type Locator, type Page } from '@playwright/test';

/** Hold the first frame and optionally measure a width before a slow redraw can outlast the transition. */
export const pressAndHold = (button: Locator, fraction = 0.5, measure?: string) =>
    button.evaluate(
        async (element, { fraction, measure }) => {
            (element as HTMLElement).click();
            await new Promise(requestAnimationFrame);
            for (const animation of document.getAnimations()) {
                animation.pause();
                animation.currentTime = Number(animation.effect!.getComputedTiming().duration) * fraction;
            }
            if (measure) return document.querySelector(measure)!.getBoundingClientRect().width;
        },
        { fraction, measure },
    );

/**
 * Stops every animation of the page at half its length, so that "halfway" is a state and not a race with the machine.
 * `release` lets them run again. Give it the `press` that starts them: the page then holds them itself from their first
 * frame. Without a graphics card a redraw of the map can take longer than the whole movement.
 */
export async function halfway(page: Page, press?: () => Promise<unknown>) {
    if (press) {
        await page.evaluate(() => {
            const hold = () => {
                const running = document.getAnimations();
                for (const animation of running) {
                    animation.pause();
                    animation.currentTime = Number(animation.effect!.getComputedTiming().duration) / 2;
                }
                return running.length > 0;
            };
            const events = ['click', 'keydown'] as const;
            (window as any).held = new Promise<void>((done) => {
                const pressed = () => {
                    for (const event of events) removeEventListener(event, pressed, true);
                    // The button's own colour may move a frame or two before what it opens.
                    let left = 3;
                    const until = performance.now() + 5000;
                    const look = () => {
                        if (hold()) left--;
                        if (left > 0 && performance.now() < until) requestAnimationFrame(() => setTimeout(look));
                        else done();
                    };
                    requestAnimationFrame(() => setTimeout(look));
                };
                for (const event of events) addEventListener(event, pressed, true);
            });
        });
        await press();
        // Nothing may be held any more once `release` has let it go.
        await page.evaluate(() => (window as any).held);
    }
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
