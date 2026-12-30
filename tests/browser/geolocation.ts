// The emulated position of the specs that MOVE it (`context.setGeolocation`). On some hosts (seen with the headless shell on
// macOS 27) every move first fails each running `watchPosition` with POSITION_UNAVAILABLE and then, in the same millisecond,
// delivers the new position. The app rightly takes that error for a gap in the signal and starts a new segment, so a walk
// played into the page never grows. This holds such an error briefly and drops it if a position follows at once; an error no
// position follows is a real loss of signal and reaches the app, as does a refusal at once.
// Playwright's WebKit also gives a position a time in microseconds where the standard, and Safari, say milliseconds: a fix from
// the year 58,000 is no fix, so the time is put right here.
import type { BrowserContext, Page } from '@playwright/test';

/** Longer than the emulator takes from its false error to the position, far shorter than any wait of a test. */
const HOLD_MS = 200;

/** How far behind the real time a walk's page starts: more than any walk here is long, so that no fix is from the future. */
const BEHIND_MS = 10 * 60_000;

declare global {
    interface Window {
        /** The positions the page has been given (`steadyGeolocation`). */
        positionsGiven?: number;
    }
}

/**
 * Has the walks of this context take no time: the page's clock goes as always, and `nextFix` moves it on. Before the page is opened,
 * like `steadyGeolocation`.
 */
export const walkingClock = (context: BrowserContext) => context.clock.install({ time: Date.now() - BEHIND_MS });

/**
 * The next fix of a walk, `gapMs` after the last by the page's clock, and by the wall clock as soon as the page has it. The
 * recorder tells fixes apart by their own time and takes them one by one, so there is nothing to wait for between two.
 */
export async function nextFix(
    page: Page,
    place: { latitude: number; longitude: number; accuracy: number },
    gapMs = 2_000,
) {
    await page.clock.fastForward(gapMs);
    const given = await page.evaluate(() => window.positionsGiven ?? 0);
    await page.context().setGeolocation(place);
    await page.waitForFunction((before) => (window.positionsGiven ?? 0) > before, given);
}

/** Steadies `watchPosition` in every page the context loads from now on; call it before the page is opened. */
export const steadyGeolocation = (context: BrowserContext) =>
    context.addInitScript((holdMs) => {
        const geolocation = navigator.geolocation;
        if (!geolocation) return;
        const watch = geolocation.watchPosition.bind(geolocation);
        const clear = geolocation.clearWatch.bind(geolocation);
        const once = geolocation.getCurrentPosition.bind(geolocation);
        const timed = (position: GeolocationPosition) => {
            const { coords, timestamp } = position;
            const now = Date.now();
            // WebKit's microseconds and walkingClock's offset can apply to the same position.
            const milliseconds = timestamp > now * 100 ? timestamp / 1000 : timestamp;
            const time = milliseconds > now + 60_000 ? now : milliseconds;
            return time === timestamp ? position : ({ coords, timestamp: time } as GeolocationPosition);
        };
        // The recorder asks once as it starts. An answer from the real time would make every later fix of the walk an old one.
        geolocation.getCurrentPosition = (success, error, options) =>
            once((position) => success(timed(position)), error, options);
        /** What drops the error a watch is holding, by the watch's id. */
        const drops = new Map<number, () => void>();
        geolocation.watchPosition = (success, error, options) => {
            let held: number | undefined;
            const drop = () => {
                window.clearTimeout(held);
                held = undefined;
            };
            const id = watch(
                (position) => {
                    drop();
                    success(timed(position));
                    window.positionsGiven = (window.positionsGiven ?? 0) + 1;
                },
                (failure) => {
                    if (failure.code !== failure.POSITION_UNAVAILABLE) {
                        drop();
                        error?.(failure);
                        return;
                    }
                    // A second error while one is held does not push the first one back.
                    held ??= window.setTimeout(() => {
                        held = undefined;
                        error?.(failure);
                    }, holdMs);
                },
                options,
            );
            drops.set(id, drop);
            return id;
        };
        geolocation.clearWatch = (id) => {
            drops.get(id)?.();
            drops.delete(id);
            clear(id);
        };
    }, HOLD_MS);
