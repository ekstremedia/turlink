// The hidden `/tech-stack` page (open and locked views): architectural bento card layout,
// accessibility (axe-core, contrast, 44 px keyboard targets in both themes), narrow 320 px
// phone width without sideways scrolling, long Spanish lines staying aligned in the 2-column
// bento grid, and the bottom-line promises (no external hosts, no script/stylesheet files, no cookies).
import { expect, test } from '@playwright/test';
import { TARGET, axeViolations, faults, lowContrast, nameOf, tabThrough } from './accessibility';

const LAYER_IDS = ['frameworks', 'frontend', 'backend', 'database', 'apps'] as const;
// Matches `tests/browser/start-app.sh` so the real POST unlock flow runs end to end.
const UNLOCK_WORD = process.env.TECH_STACK_PASSWORD || 'tech-stack-browser-test';

for (const [label, path, fewest] of [
    ['open page', '/tech-stack', 2],
    ['locked page', '/tech-stack?locked', 4],
] as const) {
    for (const theme of ['dark', 'light'] as const) {
        test(`${label}, ${theme}: axe, contrast and ${TARGET} px keyboard targets pass`, async ({
            page,
            browserName,
        }) => {
            await page.addInitScript((theme) => localStorage.setItem('turlink-theme', theme), theme);
            await page.setViewportSize({ width: 1280, height: 900 });
            await page.goto(path);

            expect(await page.locator('html').getAttribute('data-theme')).toBe(theme);

            // macOS WebKit skips links and buttons on Tab by default; Chromium checks every stop.
            if (browserName !== 'webkit') {
                const stops = await tabThrough(page, { from: 'top' });
                expect(
                    stops.length,
                    stops.map((stop) => `${stop.tag} ${stop.where} ${nameOf(stop)}`).join('\n'),
                ).toBeGreaterThanOrEqual(fewest);
                expect(faults(stops), `${label}, ${theme}`).toEqual([]);
            }
            expect(await lowContrast(page, 'body'), `${label}, ${theme}`).toEqual([]);
            expect(await axeViolations(page), `${label}, ${theme}`).toEqual([]);
        });
    }
}

test('no sideways scrolling at 320 px on open, Spanish and locked pages', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    for (const path of ['/tech-stack', '/es/tech-stack', '/tech-stack?locked']) {
        await page.goto(path);
        const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, `${path} at 320 px`).toBeLessThanOrEqual(0);
    }
});

test('long Spanish lines keep the hiking trail waypoints aligned and free of overflow', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/es/tech-stack');

    const layers = await page.evaluate(() => {
        const sections = [...document.querySelectorAll<HTMLElement>('.stack-layer')];
        return sections.map((section) => {
            const marker = section.querySelector<HTMLElement>('.stack-marker')!;
            const signpost = section.querySelector<HTMLElement>('.stack-signpost')!;
            const stop = section.querySelector<HTMLElement>('.stack-stop')!;
            const markerBox = marker.getBoundingClientRect();
            const signpostBox = signpost.getBoundingClientRect();
            const stopBox = stop.getBoundingClientRect();
            return {
                id: section.dataset.layer,
                markerLeft: markerBox.left,
                markerRight: markerBox.right,
                top: stopBox.top,
                bottom: stopBox.bottom,
                stopLeft: stopBox.left,
                signpostClip: getComputedStyle(signpost).clipPath,
                signpostWidth: signpostBox.width,
                overflows: stop.scrollWidth > stop.clientWidth + 1,
            };
        });
    });

    expect(layers.map((layer) => layer.id)).toEqual([...LAYER_IDS]);

    const firstMarkerLeft = layers[0]!.markerLeft;
    for (let i = 0; i < layers.length; i++) {
        const current = layers[i]!;
        expect(
            Math.abs(current.markerLeft - firstMarkerLeft),
            `stop ${current.id} aligns on trail`,
        ).toBeLessThanOrEqual(1);
        expect(current.stopLeft, `stop ${current.id} sits right of trail spine`).toBeGreaterThan(current.markerRight);
        expect(current.signpostClip, `stop ${current.id} has pointed trail signpost`).toMatch(/^polygon\(/);
        expect(current.signpostWidth, `stop ${current.id} signpost is visible`).toBeGreaterThan(80);
        expect(current.overflows, `stop ${current.id} does not overflow`).toBe(false);
        if (i < layers.length - 1) {
            expect(layers[i + 1]!.top, `stop ${layers[i + 1]!.id} follows ${current.id}`).toBeGreaterThanOrEqual(
                current.bottom - 1,
            );
        }
    }

    const viewportOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(viewportOverflow).toBeLessThanOrEqual(0);
});

test('both open and locked pages make zero external requests, load no script or stylesheet files and set no cookies', async ({
    page,
    baseURL,
}) => {
    const origin = new URL(baseURL!).origin;

    for (const path of ['/tech-stack', '/tech-stack?locked']) {
        const externalRequests: string[] = [];
        const unexpectedLocalRequests: string[] = [];
        const onRequest = (request: import('@playwright/test').Request) => {
            const url = request.url();
            if (url.startsWith('http://') || url.startsWith('https://')) {
                const parsed = new URL(url);
                if (parsed.origin !== origin) {
                    externalRequests.push(url);
                } else if (
                    parsed.pathname !== '/tech-stack' &&
                    !parsed.pathname.startsWith('/fonts/') &&
                    !parsed.pathname.startsWith('/favicon.')
                ) {
                    unexpectedLocalRequests.push(parsed.pathname);
                }
            }
        };
        page.on('request', onRequest);

        const response = await page.goto(path);
        await page.waitForLoadState('networkidle');
        page.off('request', onRequest);

        expect(response?.status(), path).toBe(200);
        expect(externalRequests, `${path} requested external hosts`).toEqual([]);
        expect(unexpectedLocalRequests, `${path} fetched unexpected local assets (e.g. landing photo)`).toEqual([]);

        const audit = await page.evaluate(() => ({
            externalScripts: document.querySelectorAll('script[src]').length,
            stylesheets: document.querySelectorAll('link[rel="stylesheet"]').length,
            cookies: document.cookie,
        }));
        expect(audit, path).toEqual({
            externalScripts: 0,
            stylesheets: 0,
            cookies: '',
        });
    }
});

test.describe('the opening reveal and the wrong-word shake', () => {
    test('POST unlock animates in with text present from the start, and leaves everything readable and pressable', async ({
        page,
    }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto('/tech-stack?locked');

        await page.locator('#lock-word').fill(UNLOCK_WORD);
        const [response] = await Promise.all([
            page.waitForResponse((res) => res.url().endsWith('/tech-stack') && res.request().method() === 'POST'),
            page.locator('.lock-form button[type="submit"]').click(),
        ]);
        expect(response.status()).toBe(200);

        // Text is in the document from the start; reveal overlay is decorative and non-interactive.
        const initial = await page.evaluate(() => ({
            isOpening: document.querySelector('.tech-stack-page')?.classList.contains('is-opening') ?? false,
            revealAriaHidden: document.querySelector('.stack-reveal')?.getAttribute('aria-hidden'),
            revealPointerEvents: getComputedStyle(document.querySelector('.stack-reveal')!).pointerEvents,
            titleText: document.querySelector('.stack-title')?.textContent?.trim() ?? '',
            layerCount: document.querySelectorAll('.stack-layer').length,
            versionCount: document.querySelectorAll('.stack-part-version').length,
            animationCount: document.getAnimations().length,
        }));
        expect(initial.isOpening).toBe(true);
        expect(initial.revealAriaHidden).toBe('true');
        expect(initial.revealPointerEvents).toBe('none');
        expect(initial.titleText.length).toBeGreaterThan(0);
        expect(initial.layerCount).toBe(LAYER_IDS.length);
        expect(initial.versionCount).toBeGreaterThan(0);
        expect(initial.animationCount).toBeGreaterThan(0);

        // Wait for every CSS animation in the opening sequence to finish.
        await page.evaluate(async () => {
            await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {})));
        });

        const settled = await page.evaluate(() => {
            const reveal = document.querySelector<HTMLElement>('.stack-reveal')!;
            const revealStyle = getComputedStyle(reveal);
            const opacities = [
                document.querySelector<HTMLElement>('.stack-title')!,
                ...document.querySelectorAll<HTMLElement>('.stack-layer'),
                ...document.querySelectorAll<HTMLElement>('.stack-part-version'),
                document.querySelector<HTMLElement>('.stack-meta')!,
            ].map((el) => Number(getComputedStyle(el).opacity));
            return {
                revealOpacity: Number(revealStyle.opacity),
                revealPointerEvents: revealStyle.pointerEvents,
                allOpaque: opacities.every((value) => value === 1),
            };
        });
        expect(settled).toEqual({
            revealOpacity: 0,
            revealPointerEvents: 'none',
            allOpaque: true,
        });

        // Controls stay pressable after the opening completes (overlay never blocks clicks).
        const beforeTheme = await page.locator('html').getAttribute('data-theme');
        await page.locator('[data-theme-switch]').click();
        const afterTheme = await page.locator('html').getAttribute('data-theme');
        expect(afterTheme).not.toBe(beforeTheme);
        await expect(page.locator('.brand')).toBeVisible();

        // The unlock is valid for one response. A new language is a fresh GET, with no replay.
        await page.locator('header .lang summary').click();
        const [translation] = await Promise.all([
            page.waitForRequest((request) => request.isNavigationRequest()),
            page.locator('header .lang a[lang="es"]').click(),
        ]);
        expect(translation.method()).toBe('GET');
        await expect(page).toHaveURL('/es/tech-stack?locked');
        await expect(page.locator('#lock-word')).toHaveValue('');
    });

    test('POST unlock with reduced motion draws no reveal overlay and runs no animations', async ({ page }) => {
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto('/tech-stack?locked');

        await page.locator('#lock-word').fill(UNLOCK_WORD);
        const [response] = await Promise.all([
            page.waitForResponse((res) => res.url().endsWith('/tech-stack') && res.request().method() === 'POST'),
            page.locator('.lock-form button[type="submit"]').click(),
        ]);
        expect(response.status()).toBe(200);

        const state = await page.evaluate(() => {
            const reveal = document.querySelector<HTMLElement>('.stack-reveal')!;
            const opacities = [
                document.querySelector<HTMLElement>('.stack-title')!,
                ...document.querySelectorAll<HTMLElement>('.stack-layer'),
                ...document.querySelectorAll<HTMLElement>('.stack-part-version'),
            ].map((el) => Number(getComputedStyle(el).opacity));
            return {
                animations: document.getAnimations().length,
                revealDisplay: getComputedStyle(reveal).display,
                allOpaque: opacities.every((value) => value === 1),
            };
        });
        expect(state).toEqual({
            animations: 0,
            revealDisplay: 'none',
            allOpaque: true,
        });
    });

    test('developer-site GET opens without any reveal overlay or animation', async ({ page }) => {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await page.goto('/tech-stack');

        const state = await page.evaluate(() => ({
            isOpening: document.querySelectorAll('.is-opening').length,
            reveal: document.querySelectorAll('.stack-reveal').length,
            animations: document.getAnimations().length,
        }));
        expect(state).toEqual({ isOpening: 0, reveal: 0, animations: 0 });
    });

    test('wrong-word POST returns 422, focuses the field, shows the error and shakes once (without JS), and stays still under reduced motion', async ({
        browser,
    }) => {
        // Motion allowed, JavaScript disabled: pure HTML form + pure CSS shake.
        const noJsContext = await browser.newContext({
            javaScriptEnabled: false,
            reducedMotion: 'no-preference',
        });
        const noJsPage = await noJsContext.newPage();
        await noJsPage.goto('/tech-stack?locked');
        await noJsPage.locator('#lock-word').fill('definitely-wrong');
        const [wrongResp] = await Promise.all([
            noJsPage.waitForResponse((res) => res.url().endsWith('/tech-stack') && res.request().method() === 'POST'),
            noJsPage.locator('.lock-form button[type="submit"]').click(),
        ]);
        expect(wrongResp.status()).toBe(422);
        await expect(noJsPage.locator('#lock-word')).toBeFocused();
        await expect(noJsPage.locator('#lock-word')).toHaveAttribute('aria-invalid', 'true');
        await expect(noJsPage.locator('#lock-error')).toBeVisible();
        await expect(noJsPage.locator('.lock-emblem')).toHaveClass(/\bis-shaking\b/);
        await noJsContext.close();

        // Motion allowed (JS enabled so we can inspect computed animationName & Web Animations).
        const motionContext = await browser.newContext({ reducedMotion: 'no-preference' });
        const motionPage = await motionContext.newPage();
        await motionPage.goto('/tech-stack?locked');
        await motionPage.locator('#lock-word').fill('definitely-wrong');
        const [motionResp] = await Promise.all([
            motionPage.waitForResponse((res) => res.url().endsWith('/tech-stack') && res.request().method() === 'POST'),
            motionPage.locator('.lock-form button[type="submit"]').click(),
        ]);
        expect(motionResp.status()).toBe(422);
        const shakeInfo = await motionPage.evaluate(() => {
            const emblem = document.querySelector<HTMLElement>('.lock-emblem')!;
            const style = getComputedStyle(emblem);
            return {
                hasClass: emblem.classList.contains('is-shaking'),
                animationName: style.animationName,
                iterationCount: style.animationIterationCount,
            };
        });
        expect(shakeInfo).toEqual({
            hasClass: true,
            animationName: 'lock-shake',
            iterationCount: '1',
        });
        await motionContext.close();

        // Reduced motion: shake class is present, but no animation runs.
        const reducedContext = await browser.newContext({ reducedMotion: 'reduce' });
        const reducedPage = await reducedContext.newPage();
        await reducedPage.goto('/tech-stack?locked');
        await reducedPage.locator('#lock-word').fill('definitely-wrong');
        const [reducedResp] = await Promise.all([
            reducedPage.waitForResponse(
                (res) => res.url().endsWith('/tech-stack') && res.request().method() === 'POST',
            ),
            reducedPage.locator('.lock-form button[type="submit"]').click(),
        ]);
        expect(reducedResp.status()).toBe(422);
        const reducedShake = await reducedPage.evaluate(() => {
            const emblem = document.querySelector<HTMLElement>('.lock-emblem')!;
            return {
                hasClass: emblem.classList.contains('is-shaking'),
                animationName: getComputedStyle(emblem).animationName,
                animations: document.getAnimations().length,
            };
        });
        expect(reducedShake).toEqual({
            hasClass: true,
            animationName: 'none',
            animations: 0,
        });
        await reducedContext.close();
    });
});
